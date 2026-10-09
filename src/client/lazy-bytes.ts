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
import { ident } from './names.ts';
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

  bytes(): Promise<Uint8Array> {
    return this.slice(0, this.size);
  }

  toJSON(): never {
    const { model, prop } = this.#column;
    throw new CosmoError({
      reason: 'invalid-query',
      message:
        `cosmo: ${model}.${prop} is a BytesHandle, which has no JSON form — read its bytes first (\`await row.${prop}.bytes()\`), or leave ${prop} out of the select (specs/lazy-bytes.md)`,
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
          `cosmo: ${model}.${prop}: this BytesHandle was read inside a $transaction that has ended — read its bytes before the callback returns, or read the row again outside it (specs/lazy-bytes.md)`,
      });
    }
    const { sql } = reader;
    const match = keys.map(({ column: key, cast }, index) =>
      sql`${ident(sql, key)} = ${this.#keys[index]}::${sql.unsafe(cast)}`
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

function clamp(at: number, size: number): number {
  return Math.min(Math.max(Math.trunc(at) || 0, 0), size);
}

function chunkOption(column: LazyColumn, options: { chunk?: number }): number {
  const chunk = options.chunk ?? DEFAULT_CHUNK;
  if (Number.isSafeInteger(chunk) && chunk > 0) return chunk;
  throw new CosmoError({
    reason: 'invalid-query',
    message:
      `cosmo: ${column.model}.${column.prop}.stream(): \`chunk\` is a positive integer of bytes, got ${chunk}`,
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

/** The source's chunks, each checked to be bytes. A `ReadableStream` is
 * read through its reader, which every runtime has; anything else is
 * iterated. */
async function* chunksOf(
  source: ByteSource,
  at: string,
): AsyncGenerator<Uint8Array, void, undefined> {
  const check = (chunk: unknown): Uint8Array => {
    if (chunk instanceof Uint8Array) return chunk;
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: ${at}: a byte source yields Uint8Array chunks, got ${
        chunk === null ? 'null' : typeof chunk
      }`,
    });
  };
  if ('getReader' in source && typeof source.getReader === 'function') {
    const reader = source.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        yield check(value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  for await (const chunk of source as AsyncIterable<Uint8Array>) {
    yield check(chunk);
  }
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
 * aborts the COPY, and its error is the one thrown. */
export async function copyBytes(
  sql: Sql,
  table: string,
  source: ByteSource,
  at: string,
): Promise<void> {
  const sink =
    await (sql`copy ${ident(sql, table)} (n, b) from stdin` as unknown as {
      writable(): Promise<CopySink>;
    }).writable();
  let failed: Error | undefined;
  sink.once('error', (error) => failed ??= error);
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
  let n = 0;
  try {
    for await (const chunk of chunksOf(source, at)) {
      for (let from = 0; from < chunk.length; from += COPY_LINE) {
        const line = `${n++}\t\\\\x${
          toHex(chunk.subarray(from, from + COPY_LINE))
        }\n`;
        if (!sink.write(line)) await drained();
        if (failed !== undefined) throw failed;
      }
    }
  } catch (error) {
    sink.destroy(error as Error);
    throw error;
  }
  if (failed !== undefined) throw failed;
  await new Promise<void>((resolve, reject) => {
    sink.once('finish', () => resolve());
    sink.once('error', (error) => reject(error));
    sink.end();
  });
}
