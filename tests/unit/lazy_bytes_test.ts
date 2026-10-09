// LazyBytes unit suite (src/client/lazy-bytes.ts, specs/lazy-bytes.md): the
// handle's chunk statement and its failures, the decode binding, and the
// streamed write's pieces — the hex encoder, the byte-source test and the
// COPY loop over a fake sink. The e2e (tests/integration/lazy_bytes_test.ts)
// runs them against Postgres; these pin the branches it cannot reach.
import { EventEmitter } from 'node:events';
import type { Fragment, Sql } from 'postgres';
import { test } from '../runtime.ts';
import {
  assert,
  assertEq,
  assertThrowsMessage,
  ctx,
  METADATA,
  render,
  schemaFor,
  sql,
} from './util.ts';
import { compileFindMany, compileRaw } from '../../src/client/compile.ts';
import { compileReread } from '../../src/client/mutate.ts';
import type { CosmoMetadata } from '../../src/types/metadata.ts';
import {
  type BytesReader,
  copyBytes,
  hexEncoder,
  hexLoop,
  isByteSource,
  type LazyColumn,
  lazyDecoder,
  readingWith,
} from '../../src/client/lazy-bytes.ts';
import { BytesChangedError, CosmoError } from '../../src/client/errors.ts';
import type { BytesHandle } from '../../src/types/core.ts';

const column: LazyColumn = {
  model: 'upload',
  prop: 'picture',
  schema: 'public',
  table: 'uploads',
  column: 'picture',
  keys: [{ column: 'id', cast: 'integer' }, { column: 'kind', cast: 'text' }],
};

/** A reader over `rows`, recording each statement it runs. */
function readerOf(
  rows: (statement: Fragment) => Record<string, unknown>[],
  ended = false,
): BytesReader & { ran: Fragment[] } {
  const ran: Fragment[] = [];
  return {
    sql: sql as unknown as Sql,
    ran,
    run: (_op, statement) => {
      ran.push(statement);
      return Promise.resolve(rows(statement));
    },
    ended: () => ended,
  };
}

/** A handle of `size` bytes decoded under `reader`. */
function handle(
  reader: BytesReader | undefined,
  size: number,
): BytesHandle {
  return readingWith(
    reader,
    () => lazyDecoder(column)([size, '42', '7', 'a']),
  ) as BytesHandle;
}

async function rejects(
  promise: Promise<unknown>,
  check: (error: unknown) => boolean,
  label: string,
) {
  try {
    await promise;
  } catch (error) {
    assert(check(error), `${label}: ${String(error)}`);
    return;
  }
  throw new Error(`${label}: resolved`);
}

test('lazy bytes: a null descriptor reads null', () => {
  assertEq(lazyDecoder(column)(null), null, 'null');
});

test('lazy bytes: a chunk is one statement pinned to key and xmin', async () => {
  // The driver hands back a Buffer on Node: the handle returns a plain view.
  const stored = new Uint8Array([9, 1, 2, 3, 4, 5, 9]).subarray(1, 6);
  const reader = readerOf((statement) => {
    const [from, length] = render(statement).params as number[];
    return [{ b: stored.subarray(from - 1, from - 1 + length) }];
  });
  const bytes = await handle(reader, 5).slice(0, 99);
  assertEq([...bytes], [1, 2, 3, 4, 5], 'clamped to [0, size]');
  assert(bytes.constructor === Uint8Array, 'a plain Uint8Array');
  const { text, params, types } = render(reader.ran[0]);
  assertEq(
    text,
    'select substring("picture" from $1 for $2) as b from "public"."uploads" where "id" = $3::integer and "kind" = $4::text and xmin = $5::xid',
    'the chunk statement',
  );
  assertEq(params, [1, 5, '7', 'a', '42'], 'its parameters');
  // Each key's text binds untyped, parsed by its cast (B404): typed by the
  // cast, the driver would serialize it as that type.
  assertEq(types.slice(2, 4), [705, 705], 'the keys bind as unknown');
  // Bounds as Blob.slice reads them (B412): a negative one counts from the
  // end, then both clamp.
  for (
    const [start, end, want] of [
      [-3, undefined, [3, 4, 5]],
      [-3, 99, [3, 4, 5]],
      [0, -1, [1, 2, 3, 4]],
      [-99, 2, [1, 2]],
      [1, -99, []],
      [-1, -2, []],
      [-Infinity, Infinity, [1, 2, 3, 4, 5]],
    ] as [number, number | undefined, number[]][]
  ) {
    assertEq(
      [...await handle(reader, 5).slice(start, end)],
      want,
      `slice(${start}, ${end})`,
    );
  }
  const ran = reader.ran.length;
  // A range past the end, or backwards, reads nothing and runs nothing.
  assertEq((await handle(reader, 5).slice(4, 2)).length, 0, 'backwards');
  assertEq((await handle(reader, 5).slice(NaN, 0)).length, 0, 'NaN start');
  assertEq(reader.ran.length, ran, 'no statement for an empty range');
});

test('lazy bytes: the failures a read names', async () => {
  await rejects(
    handle(undefined, 3).bytes(),
    (error) =>
      error instanceof CosmoError && error.reason === 'internal' &&
      error.message.includes('upload.picture'),
    'no reader',
  );
  await rejects(
    handle(readerOf(() => [], true), 3).bytes(),
    (error) =>
      error instanceof CosmoError && error.reason === 'invalid-state' &&
      error.message.includes('$transaction that has ended'),
    'an ended transaction',
  );
  await rejects(
    handle(readerOf(() => []), 3).bytes(),
    (error) =>
      error instanceof BytesChangedError && error.model === 'upload' &&
      error.prop === 'picture' && error.message.includes('read the row again'),
    'a moved row',
  );
  for (const chunk of [0, -1, 1.5, Number.NaN]) {
    let thrown: unknown;
    try {
      handle(readerOf(() => []), 3).stream({ chunk });
    } catch (error) {
      thrown = error;
    }
    assert(
      thrown instanceof CosmoError && thrown.reason === 'invalid-query' &&
        thrown.message.includes('`chunk` is a positive integer'),
      `chunk ${chunk}`,
    );
  }
  let json: unknown;
  try {
    JSON.stringify({ row: handle(readerOf(() => []), 3) });
  } catch (error) {
    json = error;
  }
  assert(
    json instanceof CosmoError && json.reason === 'invalid-query' &&
      json.message.includes('upload.picture is a BytesHandle'),
    'toJSON',
  );
  const custom = new BytesChangedError({
    model: 'm',
    prop: 'p',
    message: 'custom',
  });
  assertEq(custom.message, 'custom', 'a given message');
});

test('lazy bytes: stream() and bytes() take a closed argument (B413)', async () => {
  const cases: [unknown, string][] = [
    [null, 'stream(): the options are an object ({ chunk }), got null'],
    [[4], 'stream(): the options are an object ({ chunk }), got an array'],
    [4, 'stream(): the options are an object ({ chunk }), got number'],
    [
      { chunk: 4, bogus: 1 },
      "stream(): unknown option 'bogus' — it takes { chunk }",
    ],
    [{ chnk: 4 }, "stream(): unknown option 'chnk' (did you mean 'chunk'?)"],
  ];
  for (const [options, expected] of cases) {
    let thrown: unknown;
    try {
      handle(readerOf(() => []), 3).stream(options as never);
    } catch (error) {
      thrown = error;
    }
    assert(
      thrown instanceof CosmoError && thrown.reason === 'invalid-query' &&
        thrown.message.includes(`upload.picture.${expected}`),
      `stream(${JSON.stringify(options)}): ${String(thrown)}`,
    );
  }
  const reader = readerOf(() => []);
  await rejects(
    (handle(reader, 3) as unknown as {
      bytes(arg: unknown): Promise<Uint8Array>;
    }).bytes({ chunk: 1 }),
    (error) =>
      error instanceof CosmoError && error.reason === 'invalid-query' &&
      error.message.includes('upload.picture.bytes() takes no arguments'),
    'bytes({ chunk })',
  );
  assertEq(reader.ran.length, 0, 'a refused bytes() runs nothing');
});

test('lazy bytes: stream() pulls one chunk per read', async () => {
  const value = new Uint8Array(10).map((_, at) => at);
  const reader = readerOf((statement) => {
    const [from, length] = render(statement).params as number[];
    return [{ b: value.slice(from - 1, from - 1 + length) }];
  });
  const stream = handle(reader, 10).stream({ chunk: 4 });
  assertEq(reader.ran.length, 0, 'nothing read ahead');
  const got: number[][] = [];
  for await (const chunk of stream) got.push([...chunk]);
  assertEq(got, [[0, 1, 2, 3], [4, 5, 6, 7], [8, 9]], 'the chunks');
  assertEq(reader.ran.length, 3, 'one statement per chunk');
  const empty: Uint8Array[] = [];
  for await (const chunk of handle(reader, 0).stream()) empty.push(chunk);
  assertEq(empty.length, 0, 'size 0 is an empty stream');
});

test('lazy bytes: hex, the host encoder or the table walk', () => {
  const bytes = new Uint8Array([0, 1, 15, 16, 171, 255]);
  assertEq(hexLoop(bytes), '00010f10abff', 'the loop');
  assert(hexEncoder({}) === hexLoop, 'no toHex: the loop');
  const host = {
    toHex(this: Uint8Array) {
      return `host:${this.length}`;
    },
  };
  assertEq(hexEncoder(host)(bytes), 'host:6', 'the host encoder, on the bytes');
});

test('lazy bytes: what counts as a byte source', () => {
  const stream = new ReadableStream<Uint8Array>();
  async function* generator() {}
  assert(isByteSource(stream), 'a ReadableStream');
  assert(isByteSource(generator()), 'an async iterable');
  for (
    const value of [null, undefined, 3, 'x', new Uint8Array(2), {}, [1, 2]]
  ) {
    assert(!isByteSource(value), `not: ${String(value)}`);
  }
});

/** A COPY sink: a writable that takes `room` lines before asking for a
 * drain, and fails on line `failAt` if given. */
class Sink extends EventEmitter {
  lines: string[] = [];
  ended = false;
  destroyed: Error | undefined;
  readonly room: number;
  readonly failAt: number | undefined;
  constructor(room: number, failAt?: number) {
    super();
    this.room = room;
    this.failAt = failAt;
  }
  write(line: string): boolean {
    this.lines.push(line);
    if (this.lines.length === this.failAt) {
      queueMicrotask(() => this.emit('error', new Error('sink broke')));
      return false;
    }
    if (this.lines.length % this.room !== 0) return true;
    queueMicrotask(() => this.emit('drain'));
    return false;
  }
  end(): void {
    this.ended = true;
    queueMicrotask(() => this.emit('finish'));
  }
  destroy(error?: Error): void {
    this.destroyed = error;
  }
}

/** A driver whose COPY statement opens `sink`. */
function copyDriver(sink: Sink): Sql {
  const query = { writable: () => Promise.resolve(sink) };
  return (() => query) as unknown as Sql;
}

async function* chunks(...values: unknown[]): AsyncGenerator<Uint8Array> {
  for (const value of values) yield value as Uint8Array;
}

test('lazy bytes: COPY writes one line per chunk, awaiting drains', async () => {
  const sink = new Sink(2);
  const big = new Uint8Array(1024 * 1024 + 2).fill(0xab);
  await copyBytes(
    copyDriver(sink),
    'cosmo_lazy_1',
    chunks(new Uint8Array([1, 2]), new Uint8Array(0), big),
    'upload.create',
  );
  assertEq(sink.lines.length, 3, 'a chunk past a line is cut in two');
  assertEq(sink.lines[0], '0\t\\\\x0102\n', 'n, tab, the hex literal');
  assertEq(sink.lines[2], '2\t\\\\xabab\n', 'the remainder');
  assert(sink.ended, 'ended');
  // A ReadableStream goes through its reader, released at the end.
  const streamed = new Sink(10);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([7]));
      controller.close();
    },
  });
  await copyBytes(copyDriver(streamed), 't', stream, 'upload.update');
  assertEq(streamed.lines, ['0\t\\\\x07\n'], 'the stream');
  assert(!stream.locked, 'the reader released');
});

test('lazy bytes: COPY aborts on a bad chunk or a broken sink', async () => {
  const sink = new Sink(10);
  await rejects(
    copyBytes(
      copyDriver(sink),
      't',
      chunks(new Uint8Array([1]), 'text'),
      'upload.create',
    ),
    (error) =>
      error instanceof CosmoError && error.reason === 'invalid-query' &&
      error.message ===
        'cosmo: upload.create: a byte source yields Uint8Array chunks, got string',
    'a string chunk',
  );
  assert(sink.destroyed instanceof CosmoError, 'the COPY aborted');
  await rejects(
    copyBytes(copyDriver(new Sink(10)), 't', chunks(null), 'x'),
    (error) =>
      error instanceof CosmoError && error.message.endsWith('got null'),
    'a null chunk',
  );
  // The sink fails while a drain is awaited: its error is the one thrown.
  const broken = new Sink(10, 1);
  await rejects(
    copyBytes(copyDriver(broken), 't', chunks(new Uint8Array([1])), 'x'),
    (error) => error instanceof Error && error.message === 'sink broke',
    'a broken sink',
  );
  assert(!broken.ended, 'never ended');
  // It fails after the last line was taken: the error is still the one
  // thrown, and the COPY is never ended.
  const quiet = new Sink(10);
  quiet.write = (line) => {
    quiet.lines.push(line);
    queueMicrotask(() => quiet.emit('error', new Error('quiet')));
    return true;
  };
  await rejects(
    copyBytes(copyDriver(quiet), 't', chunks(new Uint8Array([1])), 'x'),
    (error) => error instanceof Error && error.message === 'quiet',
    'a failure after the last line',
  );
  assert(!quiet.ended, 'not ended');
  // It fails on `end`: the finish never comes, the error rejects.
  const late = new Sink(10);
  late.end = () => queueMicrotask(() => late.emit('error', new Error('late')));
  await rejects(
    copyBytes(copyDriver(late), 't', chunks(new Uint8Array([1])), 'x'),
    (error) => error instanceof Error && error.message === 'late',
    'a failed end',
  );
});

test('lazy bytes: a signal aborts the COPY at any wait (B407)', async () => {
  const reason = new Error('withdrawn');
  // Already aborted: nothing opens.
  let opened = false;
  const never = (() => ({
    writable: () => {
      opened = true;
      return Promise.resolve(new Sink(10));
    },
  })) as unknown as Sql;
  await rejects(
    copyBytes(never, 't', chunks(), 'x', AbortSignal.abort(reason)),
    (error) => error === reason,
    'aborted before',
  );
  assert(!opened, 'no COPY for an aborted call');
  // A stream that stalls: the abort settles the pending read, cancels the
  // stream with the reason and destroys the sink.
  const stalled = new Sink(10);
  let cancelled: unknown;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1]));
    },
    cancel(why) {
      cancelled = why;
    },
  });
  const controller = new AbortController();
  const pending = copyBytes(
    copyDriver(stalled),
    't',
    stream,
    'x',
    controller.signal,
  );
  await new Promise((resolve) => setTimeout(resolve, 5));
  controller.abort(reason);
  await rejects(pending, (error) => error === reason, 'a stalled stream');
  assertEq(cancelled, reason, 'the stream cancelled with the reason');
  assertEq(stalled.destroyed, reason, 'the COPY aborted');
  assertEq(stalled.lines.length, 1, 'what came before was written');
  // A drain that never comes.
  const full = new Sink(10);
  full.write = (line) => (full.lines.push(line), false);
  const drain = new AbortController();
  let returned = false;
  const source = (async function* () {
    try {
      yield new Uint8Array([1]);
      yield new Uint8Array([2]);
    } finally {
      returned = true;
    }
  })();
  const waiting = copyBytes(copyDriver(full), 't', source, 'x', drain.signal);
  await new Promise((resolve) => setTimeout(resolve, 5));
  drain.abort(reason);
  await rejects(waiting, (error) => error === reason, 'a drain');
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert(returned, 'the iterator returned');
  // An end that never finishes.
  const stuck = new Sink(10);
  stuck.end = () => {};
  const ending = new AbortController();
  const finishing = copyBytes(
    copyDriver(stuck),
    't',
    chunks(new Uint8Array([1])),
    'x',
    ending.signal,
  );
  await new Promise((resolve) => setTimeout(resolve, 5));
  ending.abort(reason);
  await rejects(finishing, (error) => error === reason, 'the end');
  assertEq(stuck.destroyed, reason, 'destroyed at the end too');
  // A failure cancels a stream source, and an iterable with no `return`
  // is left as it is.
  let streamCancelled: unknown;
  const bad = new ReadableStream<unknown>({
    start(controller) {
      controller.enqueue('text');
    },
    cancel(why) {
      streamCancelled = why;
    },
  });
  await rejects(
    copyBytes(
      copyDriver(new Sink(10)),
      't',
      bad as ReadableStream<Uint8Array>,
      'x',
    ),
    (error) => error instanceof CosmoError,
    'a bad chunk from a stream',
  );
  assert(streamCancelled instanceof CosmoError, 'the stream cancelled');
  const bare: AsyncIterable<Uint8Array> = {
    [Symbol.asyncIterator]: () => ({
      next: () => Promise.resolve({ done: false, value: 'x' as never }),
    }),
  };
  await rejects(
    copyBytes(copyDriver(new Sink(10)), 't', bare, 'x'),
    (error) => error instanceof CosmoError,
    'an iterator without return',
  );
});

/** The fixture with `user.avatar` a LazyBytes column. */
function lazyMetadata(avatar: Record<string, unknown> = {}): CosmoMetadata {
  const user = METADATA.models.user;
  return {
    ...METADATA,
    models: {
      ...METADATA.models,
      user: {
        ...user,
        columns: {
          ...user.columns,
          avatar: {
            column: 'avatar',
            pgType: 'bytea',
            decode: 'bytes',
            nullable: true,
            auto: false,
            generated: false,
            lazy: true,
            ...avatar,
          },
        },
      },
    },
  } as CosmoMetadata;
}

test('lazy bytes: the descriptor rides every read shape', () => {
  const schema = schemaFor(lazyMetadata());
  const user = schema.models.user;
  const on = () => ctx({ schema });
  // A `$raw` source's rows carry no xmin: the descriptor reads it by key.
  const raw = render(
    compileRaw(on(), user, sql`select * from users`, {
      include: { posts: true },
    }).statement,
  ).text;
  assert(
    raw.includes(
      'jsonb_build_array(octet_length("t0"."avatar"), (select x.xmin from "public"."users" as x where x."id" = "t0"."id")::text, "t0"."id"::text)',
    ),
    `$raw: ${raw}`,
  );
  const plain = render(compileFindMany(on(), user, {}).statement).text;
  assert(
    plain.includes(
      'case when "t0"."avatar" is null then null else jsonb_build_array(octet_length("t0"."avatar"), "t0".xmin::text, "t0"."id"::text) end as "avatar"',
    ),
    `the descriptor: ${plain}`,
  );
  // `isNull` is the filter; an empty condition filters nothing.
  const filtered = render(
    compileFindMany(on(), user, {
      where: { avatar: {}, AND: [{ avatar: { isNull: false } }] },
    }).statement,
  ).text;
  assert(
    filtered.endsWith(' where ("t0"."avatar" is not null)'),
    `filters: ${filtered}`,
  );
  // A re-read root (an FK action moved it) reads xmin from the table, or
  // none for a root that is gone.
  const image = Object.keys(user.meta.columns).map(() => null);
  const reread = render(
    compileReread(on(), user, {}, image).statement,
  ).text;
  assert(
    reread.includes(', t.xmin from "public"."users" as t join') &&
      reread.includes(', null::xid as xmin from (select'),
    `reread: ${reread}`,
  );
});

test('lazy bytes: the artifact intake checks the column', () => {
  assertThrowsMessage(
    () => schemaFor(lazyMetadata({ decode: 'string', pgType: 'text' })),
    'user.avatar is lazy, which needs a bytes column of a model with a primary key',
    'not bytes',
  );
  const lazy = lazyMetadata();
  const keyless = {
    ...lazy,
    models: { ...lazy.models, user: { ...lazy.models.user, primaryKey: [] } },
  };
  assertThrowsMessage(
    () => schemaFor(keyless),
    'user.avatar is lazy',
    'no primary key',
  );
});
