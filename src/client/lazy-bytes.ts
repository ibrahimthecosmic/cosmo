// Lazy bytes (specs/lazy-bytes.md, B403): a `bytea` column a read carries as
// a `BytesHandle` — its size, and its bytes read in chunks on demand, one
// statement each, pinned to the row version (`xmin`) the read saw.
//
// A handle reads through the scope that made it (the client's pool, a
// replica, or a transaction's connection), which a decode plan cannot hold:
// plans are cached per client and shared by every scope. So the decode is
// bound to its scope's reader for the synchronous span of a decode
// (`readingWith`), and each handle captures the reader in effect.
import type { Fragment, Sql } from 'postgres';
import type { BytesHandle } from '../types/core.ts';
import type { ColumnMeta } from '../types/metadata.ts';
import { BytesChangedError, CosmoError } from './errors.ts';
import { UNKNOWN_OID } from './intake.ts';
import { ident, nearestName } from './names.ts';
import { paramCast } from './qualify.ts';
import type { Decoder } from './decode.ts';

/** How a scope runs a handle's chunk statements. */
export interface BytesReader {
  /** The driver the read ran on: chunks are built on it, so they reach the
   * same node, and inside a transaction its connection. */
  sql: Sql;
  /** Run one statement through the scope (`execute.ts#runStatement`):
   * timed, hooked, mapped. */
  run(op: { model: string; verb: string }, statement: Fragment): Promise<
    Record<string, unknown>[]
  >;
  /** The scope is a transaction that has ended. */
  ended(): boolean;
}

/** The reader the decode in progress binds its handles to. */
let active: BytesReader | undefined;

/** Run `decode` with its handles bound to `reader`. Decoding is
 * synchronous, so the binding cannot leak to another call's rows. */
export function readingWith<T>(
  reader: BytesReader | undefined,
  decode: () => T,
): T {
  const previous = active;
  active = reader;
  try {
    return decode();
  } finally {
    active = previous;
  }
}

/** What a handle needs of its column, fixed at compile. */
export interface LazyColumn {
  model: string;
  prop: string;
  schema: string;
  table: string;
  column: string;
  /** The primary key's columns, and the cast each key's text binds to. */
  keys: { column: string; cast: string }[];
}

/** `LazyColumn` for `prop` of a model. */
export function lazyColumn(
  model: {
    key: string;
    meta: {
      schema: string;
      table: string;
      primaryKey: readonly string[];
      columns: Record<string, ColumnMeta>;
    };
  },
  prop: string,
): LazyColumn {
  const { meta } = model;
  return {
    model: model.key,
    prop,
    schema: meta.schema,
    table: meta.table,
    column: meta.columns[prop].column,
    keys: meta.primaryKey.map((key) => ({
      column: meta.columns[key].column,
      cast: paramCast(meta.columns[key]),
    })),
  };
}

/** The decoder of a lazy column's descriptor — `[size, xmin, ...keys]`, the
 * keys as text — into a fresh handle per read, bound to the reader of the
 * decode in progress. */
export function lazyDecoder(column: LazyColumn): Decoder {
  return (value) => {
    if (value === null) return null;
    const [size, xmin, ...keys] = value as [number, string, ...string[]];
    return new LazyBytesHandle(active, column, size, xmin, keys);
  };
}

/** The default `stream()` chunk. */
const DEFAULT_CHUNK = 1024 * 1024;
/** The chunk `bytes()` and `slice()` read in: one statement's value stays
 * far below JavaScript's string limit (a `bytea` arrives as hex). */
const READ_CHUNK = 16 * 1024 * 1024;

class LazyBytesHandle implements BytesHandle {
  readonly size: number;
  readonly #reader: BytesReader | undefined;
  readonly #column: LazyColumn;
  readonly #xmin: string;
  readonly #keys: string[];

  constructor(
    reader: BytesReader | undefined,
    column: LazyColumn,
    size: number,
    xmin: string,
    keys: string[],
  ) {
    this.size = size;
    this.#reader = reader;
    this.#column = column;
    this.#xmin = xmin;
    this.#keys = keys;
  }

  stream(options: { chunk?: number } = {}): ReadableStream<Uint8Array> {
    const chunk = chunkOption(this.#column, options);
    let offset = 0;
    // Pull-driven, nothing read ahead (`highWaterMark: 0`): a chunk is
    // fetched when the consumer asks for one, and no connection is held
    // between them.
    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        if (offset >= this.size) {
          controller.close();
          return;
        }
        const length = Math.min(chunk, this.size - offset);
        const bytes = await this.#read(offset, length);
        offset += length;
        controller.enqueue(bytes);
        if (offset >= this.size) controller.close();
      },
    }, { highWaterMark: 0 });
  }

  async slice(start: number, end: number = this.size): Promise<Uint8Array> {
    const from = clamp(start, this.size);
    const to = clamp(end, this.size);
    const out = new Uint8Array(Math.max(to - from, 0));
    for (let at = 0; at < out.length; at += READ_CHUNK) {
      out.set(
        await this.#read(from + at, Math.min(READ_CHUNK, out.length - at)),
        at,
      );
    }
    return out;
  }

  bytes(...args: unknown[]): Promise<Uint8Array> {
    // It takes nothing: `bytes({ chunk })` read as an option and was
    // ignored (B413).
    if (args.some((arg) => arg !== undefined)) {
      const { model, prop } = this.#column;
      return Promise.reject(
        new CosmoError({
          reason: 'invalid-query',
          message:
            `cosmo: ${model}.${prop}.bytes() takes no arguments — stream({ chunk }) reads in chunks, slice(start, end) reads a range (docs/postgres-types/lazy-bytes.md)`,
        }),
      );
    }
    return this.slice(0, this.size);
  }

  toJSON(): never {
    const { model, prop } = this.#column;
    throw new CosmoError({
      reason: 'invalid-query',
      message:
        `cosmo: ${model}.${prop} is a BytesHandle, which has no JSON form — read its bytes first (\`await row.${prop}.bytes()\`), or leave ${prop} out of the select (docs/postgres-types/lazy-bytes.md)`,
    });
  }

  /** `length` bytes at `offset`: one statement, pinned to the row version
   * the read saw. */
  async #read(offset: number, length: number): Promise<Uint8Array> {
    const reader = this.#reader;
    const { model, prop, schema, table, column, keys } = this.#column;
    if (reader === undefined) {
      throw new CosmoError({
        reason: 'internal',
        message:
          `cosmo: internal: ${model}.${prop}'s handle was decoded with no reader`,
      });
    }
    if (reader.ended()) {
      throw new CosmoError({
        reason: 'invalid-state',
        message:
          `cosmo: ${model}.${prop}: this BytesHandle was read inside a $transaction that has ended — read its bytes before the callback returns, or read the row again outside it (docs/postgres-types/lazy-bytes.md)`,
      });
    }
    const { sql } = reader;
    // Each key's text is bound untyped and parsed by its cast (B404): typed
    // by the cast, the driver would serialize the string as that type — a
    // `bool`'s 'true' as `f`, a timestamp through `Date` (microseconds
    // lost), a `bytea` as the hex of the text's own characters.
    const match = keys.map(({ column: key, cast }, index) =>
      sql`${ident(sql, key)} = ${sql.typed(this.#keys[index], UNKNOWN_OID)}::${
        sql.unsafe(cast)
      }`
    );
    const statement = sql`select substring(${ident(sql, column)} from ${
      offset + 1
    } for ${length}) as b from ${ident(sql, schema)}.${
      ident(sql, table)
    } where ${
      match.reduce((all, one) => sql`${all} and ${one}`)
    } and xmin = ${this.#xmin}::xid`;
    const rows = await reader.run({ model, verb: 'bytes' }, statement);
    if (rows.length === 0) throw new BytesChangedError({ model, prop });
    const bytes = rows[0].b as Uint8Array;
    // A plain view: on Node the driver hands back a `Buffer`.
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
}

/** A `slice()` bound as `Blob.slice` reads it (B412): a negative bound
 * counts from the end, then both clamp to `[0, size]`. */
function clamp(at: number, size: number): number {
  const whole = Math.trunc(at) || 0;
  return whole < 0 ? Math.max(size + whole, 0) : Math.min(whole, size);
}

function chunkOption(column: LazyColumn, options: unknown): number {
  const at = `cosmo: ${column.model}.${column.prop}.stream()`;
  // A closed `{ chunk }` (B413): `stream(null)` read `options.chunk` off
  // null, and `{ chunk, bogus }` was taken.
  if (
    typeof options !== 'object' || options === null || Array.isArray(options)
  ) {
    throw new CosmoError({
      reason: 'invalid-query',
      message: `${at}: the options are an object ({ chunk }), got ${
        options === null
          ? 'null'
          : Array.isArray(options)
          ? 'an array'
          : typeof options
      }`,
    });
  }
  for (const key of Object.keys(options)) {
    if (key === 'chunk') continue;
    throw new CosmoError({
      reason: 'invalid-query',
      message: `${at}: unknown option '${key}'${
        nearestName(key, ['chunk']) === undefined
          ? ''
          : " (did you mean 'chunk'?)"
      } — it takes { chunk }`,
    });
  }
  const chunk = (options as { chunk?: number }).chunk ?? DEFAULT_CHUNK;
  if (Number.isSafeInteger(chunk) && chunk > 0) return chunk;
  throw new CosmoError({
    reason: 'invalid-query',
    message: `${at}: \`chunk\` is a positive integer of bytes, got ${chunk}`,
  });
}

// ---------------------- streamed writes ----------------------

/** A write's source of bytes for a `LazyBytes` column: a web
 * `ReadableStream` or any `AsyncIterable` of `Uint8Array` chunks. */
export type ByteSource =
  | { getReader(): ReadableStreamDefaultReader<Uint8Array> }
  | AsyncIterable<Uint8Array>;

/** Whether `value` is a byte source rather than the bytes themselves. */
export function isByteSource(value: unknown): value is ByteSource {
  if (typeof value !== 'object' || value === null) return false;
  if (value instanceof Uint8Array) return false;
  return typeof (value as { getReader?: unknown }).getReader === 'function' ||
    typeof (value as { [Symbol.asyncIterator]?: unknown })[
        Symbol.asyncIterator
      ] === 'function';
}

/** A source read one chunk at a time, each checked to be bytes. A
 * `ReadableStream` is read through its reader, which every runtime has;
 * anything else is iterated. `close` is the failure path (B407): it cancels
 * a stream with the reason and returns an iterator, neither awaited — a
 * stalled source may never answer. */
interface Pull {
  next(): Promise<{ done: true } | { done: false; value: Uint8Array }>;
  /** The source is done: let go of a stream's reader. */
  release(): void;
  close(reason: unknown): void;
}

function pullOf(source: ByteSource, at: string): Pull {
  const check = (
    result: { done?: boolean; value?: unknown },
  ): { done: true } | { done: false; value: Uint8Array } => {
    if (result.done === true) return { done: true };
    if (result.value instanceof Uint8Array) {
      return { done: false, value: result.value };
    }
    const chunk = result.value;
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: ${at}: a byte source yields Uint8Array chunks, got ${
        chunk === null ? 'null' : typeof chunk
      }`,
    });
  };
  if ('getReader' in source && typeof source.getReader === 'function') {
    const reader = source.getReader();
    return {
      next: () => reader.read().then(check),
      release: () => reader.releaseLock(),
      close: (reason) => void reader.cancel(reason).catch(() => {}),
    };
  }
  const iterator = (source as AsyncIterable<Uint8Array>)[
    Symbol.asyncIterator
  ]();
  return {
    next: () => iterator.next().then(check),
    release: () => {},
    close: () => void Promise.resolve(iterator.return?.()).catch(() => {}),
  };
}

/** Bytes as lowercase hex: `Uint8Array.prototype.toHex` (ES2026) where the
 * host has it, else a table walk. Exported for its unit pins. */
export function hexEncoder(
  host: { toHex?: unknown },
): (bytes: Uint8Array) => string {
  const native = host.toHex;
  return typeof native === 'function'
    ? (bytes) => native.call(bytes) as string
    : hexLoop;
}

const HEX = Array.from(
  { length: 256 },
  (_, byte) => byte.toString(16).padStart(2, '0'),
);

/** `hexEncoder`'s fallback. Exported for its unit pins. */
export function hexLoop(bytes: Uint8Array): string {
  let out = '';
  for (let at = 0; at < bytes.length; at++) out += HEX[bytes[at]];
  return out;
}

const toHex = hexEncoder(
  Uint8Array.prototype as unknown as { toHex?: unknown },
);

/** The longest line one COPY row carries: a source's chunk of any size is
 * cut to it, so no line grows with the source's own chunking. */
const COPY_LINE = 1024 * 1024;

/** The driver's COPY sink (a Node `Writable`): only what this module calls. */
interface CopySink {
  write(chunk: string): boolean;
  end(): void;
  destroy(error?: Error): void;
  once(event: string, listener: (error?: Error) => void): void;
  off(event: string, listener: (error?: Error) => void): void;
}

/** COPY `source`'s bytes into `table (n, b)` on `sql`, one row per line in
 * order (specs/lazy-bytes.md "Writes"): each line `n`, then the chunk as a
 * `bytea` hex literal. Memory stays flat — a line is written, and the sink's
 * backpressure awaited, before the next chunk is read. A source that fails
 * aborts the COPY, and its error is the one thrown. So does `signal` (B407):
 * every wait — on the source, on a drain, on the COPY's end — races it, and
 * an abort destroys the sink (the COPY fails, its transaction with it) and
 * rejects with the signal's reason. Any failure cancels the source. */
export async function copyBytes(
  sql: Sql,
  table: string,
  source: ByteSource,
  at: string,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const sink =
    await (sql`copy ${ident(sql, table)} (n, b) from stdin` as unknown as {
      writable(): Promise<CopySink>;
    }).writable();
  let failed: Error | undefined;
  sink.once('error', (error) => failed ??= error);
  // An abort settles whichever wait is pending: one promise, raced by each.
  let onAbort = () => {};
  const stopped = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal!.reason);
  });
  stopped.catch(() => {});
  signal?.addEventListener('abort', onAbort, { once: true });
  const until = <T>(promise: Promise<T>): Promise<T> =>
    signal === undefined ? promise : Promise.race([promise, stopped]);
  // Whichever comes first settles the wait, and takes the other listener
  // with it: one left behind per drain would pile up over a long source.
  const drained = () =>
    new Promise<void>((resolve) => {
      const settle = () => {
        sink.off('drain', settle);
        sink.off('error', settle);
        resolve();
      };
      sink.once('drain', settle);
      sink.once('error', settle);
    });
  const pull = pullOf(source, at);
  let n = 0;
  let done = false;
  try {
    // An abort that landed before the listener did.
    signal?.throwIfAborted();
    for (;;) {
      const next = await until(pull.next());
      if (next.done === true) break;
      const chunk = next.value;
      for (let from = 0; from < chunk.length; from += COPY_LINE) {
        const line = `${n++}\t\\\\x${
          toHex(chunk.subarray(from, from + COPY_LINE))
        }\n`;
        if (!sink.write(line)) await until(drained());
        if (failed !== undefined) throw failed;
      }
    }
    done = true;
    pull.release();
    if (failed !== undefined) throw failed;
    await until(
      new Promise<void>((resolve, reject) => {
        sink.once('finish', () => resolve());
        sink.once('error', (error) => reject(error));
        sink.end();
      }),
    );
  } catch (error) {
    if (!done) pull.close(error);
    sink.destroy(error as Error);
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}
