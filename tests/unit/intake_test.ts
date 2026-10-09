// Query intake (src/client/model-client.ts): the per-verb step that runs
// before any member is read — the query a plain object, the verb's required
// members present, each member the container its key means, and the
// top-level key set closed with a did-you-mean. Backlog B64/B66/B67.
//
// Everything here is a refusal at construction: the client is built over the
// unit fixture against a driver instance that never connects, and no case
// awaits the query it builds, so nothing dispatches.
import { test } from '../runtime.ts';
import { assert, assertEq, assertThrowsMessage, METADATA } from './util.ts';
import { illFormedAt } from '../../src/client/intake.ts';
import { createClient } from '../../src/client/mod.ts';

/** The untyped view of the client: every case here is input the type layer
 * already rejects, so the suite reaches the runtime the way a JS consumer
 * or an unvalidated HTTP payload does. */
type Untyped = Record<
  string,
  Record<
    string,
    (...args: unknown[]) => { toSQL(): { text: string; params: unknown[] } }
  >
>;

const client = createClient({
  connection: 'postgres://unit:unit@127.0.0.1:1/unit',
  metadata: METADATA,
} as never) as unknown as Untyped;

/** One row of an input table: what a caller passes, and the fragment the
 * refusal must carry. */
type Row = [label: string, run: () => unknown, expected: string];

function table(name: string, rows: Row[]): void {
  for (const [label, run, expected] of rows) {
    assertThrowsMessage(run, expected, `${name}: ${label}`);
  }
}

test('intake: the query itself must be a plain object', () => {
  table('query container', [
    [
      'findMany(null)',
      () => client.user.findMany(null),
      'cosmo: user.findMany: the query must be an object, got null',
    ],
    [
      "findMany('x')",
      () => client.user.findMany('x'),
      'cosmo: user.findMany: the query must be an object, got "x"',
    ],
    [
      'findMany([])',
      () => client.user.findMany([]),
      'cosmo: user.findMany: the query must be an object, got an array',
    ],
    [
      'findOne(5)',
      () => client.user.findOne(5),
      'cosmo: user.findOne: the query must be an object, got 5',
    ],
    [
      'count(new Date())',
      () => client.user.count(new Date()),
      'cosmo: user.count: the query must be an object, got a Date',
    ],
    [
      'create() — no argument at all',
      () => client.tag.create(),
      'cosmo: tag.create: the query must be an object, got undefined',
    ],
    [
      'groupBy() — no argument at all',
      () => client.user.groupBy(),
      'cosmo: user.groupBy: the query must be an object, got undefined',
    ],
  ]);
});

test('intake: an unknown top-level key is named, with the nearest option', () => {
  table('unknown option', [
    [
      'wher — the typo that used to read the whole table',
      () => client.user.findMany({ wher: { id: 1 } }),
      "cosmo: user.findMany: unknown option 'wher' (did you mean 'where'?)",
    ],
    [
      'includes',
      () => client.user.findMany({ includes: { posts: true } }),
      "cosmo: user.findMany: unknown option 'includes' (did you mean 'include'?)",
    ],
    [
      'limit on a read',
      () => client.user.findMany({ limit: 5 }),
      "cosmo: user.findMany: unknown option 'limit'",
    ],
    [
      'Prisma orderby casing',
      () => client.user.findMany({ orderby: { id: 'asc' } }),
      "cosmo: user.findMany: unknown option 'orderby' (did you mean 'orderBy'?)",
    ],
    [
      'a prototype name is a name like any other',
      () => client.user.findMany({ constructor: 1 }),
      "cosmo: user.findMany: unknown option 'constructor'",
    ],
    [
      'distinct is not a count knob',
      () => client.user.count({ distinct: ['id'] }),
      "cosmo: user.count: unknown option 'distinct'",
    ],
    [
      'select is not a count knob',
      () => client.user.count({ select: { id: true } }),
      "cosmo: user.count: unknown option 'select'",
    ],
    [
      'soft is a retired delete spelling (docs/querying/bulk-writes.md)',
      () => client.post.deleteMany({ where: {}, soft: true }),
      "cosmo: post.deleteMany: unknown option 'soft'",
    ],
    [
      'orderBy is meaningless on aggregate()',
      () => client.user.aggregate({ _count: true, orderBy: { id: 'asc' } }),
      "cosmo: user.aggregate: unknown option 'orderBy'",
    ],
    [
      'cursor pagination is findMany-only',
      () =>
        client.user.groupBy({ by: ['role'], _count: true, cursor: { id: 1 } }),
      "cosmo: user.groupBy: unknown option 'cursor'",
    ],
  ]);
});

test('intake: every member carries the container its key means', () => {
  table('containers', [
    [
      'where: null',
      () => client.user.findMany({ where: null }),
      'cosmo: user.findMany: `where` must be an object, got null',
    ],
    [
      "where: 'x' — a string used to walk as an array",
      () => client.user.findMany({ where: 'x' }),
      'cosmo: user.findMany: `where` must be an object, got "x"',
    ],
    [
      'select: null',
      () => client.user.findMany({ select: null }),
      'cosmo: user.findMany: `select` must be an object, got null',
    ],
    [
      "orderBy: 'id'",
      () => client.user.findMany({ orderBy: 'id' }),
      'cosmo: user.findMany: `orderBy` must be an object, got "id"',
    ],
    [
      "include: 'posts'",
      () => client.user.findMany({ include: 'posts' }),
      'cosmo: user.findMany: `include` must be an object, got "posts"',
    ],
    [
      "distinct: 'id'",
      () => client.user.findMany({ distinct: 'id' }),
      'cosmo: user.findMany: `distinct` must be an array, got "id"',
    ],
    [
      "by: 'role'",
      () => client.user.groupBy({ by: 'role', _count: true }),
      'cosmo: user.groupBy: `by` must be an array, got "role"',
    ],
    [
      'data: null on create',
      () => client.tag.create({ data: null }),
      'cosmo: tag.create: `data` must be an object, got null',
    ],
    [
      "data: 'x' on update",
      () => client.tag.update({ where: { id: 1 }, data: 'x' }),
      'cosmo: tag.update: `data` must be an object, got "x"',
    ],
    [
      'createMany data: {} is not a list of rows',
      () => client.tag.createMany({ data: {} }),
      'cosmo: tag.createMany: `data` must be an array of objects, got an object',
    ],
    [
      'createMany data: [null]',
      () => client.tag.createMany({ data: [null] }),
      'cosmo: tag.createMany: `data` must be an array of objects, got an array',
    ],
    [
      "withDeleted: 'yes' used to read as true",
      () => client.post.findMany({ withDeleted: 'yes' }),
      'cosmo: post.findMany: `withDeleted` must be true or false, got "yes"',
    ],
    [
      'lang: 5 on a translated model',
      () => client.article.findMany({ lang: 5 }),
      'cosmo: article.findMany: `lang` must be a non-empty language tag, got 5',
    ],
    [
      "lang: '' on a translated model",
      () => client.article.findMany({ lang: '' }),
      'cosmo: article.findMany: `lang` must be a non-empty language tag, got ""',
    ],
    [
      "signal: 'x' used to fail at dispatch, not construction",
      () => client.user.findMany({ signal: 'x' }),
      'cosmo: user.findMany: `signal` must be an AbortSignal, got "x"',
    ],
    [
      'signal: {}',
      () => client.user.findMany({ signal: {} }),
      'cosmo: user.findMany: `signal` must be an AbortSignal, got an object',
    ],
    [
      'having: 5 on groupBy',
      () => client.user.groupBy({ by: ['role'], _count: true, having: 5 }),
      'cosmo: user.groupBy: `having` must be an object, got 5',
    ],
    [
      '_sum: true is not an aggregate block',
      () => client.post.aggregate({ _sum: true }),
      'cosmo: post.aggregate: `_sum` must be an object, got true',
    ],
  ]);
});

test('intake: a verb states the members it cannot run without', () => {
  table('required members', [
    [
      'create({})',
      () => client.tag.create({}),
      'cosmo: tag.create: `data` is required',
    ],
    [
      'update without data',
      () => client.tag.update({ where: { id: 1 } }),
      'cosmo: tag.update: `data` is required',
    ],
    [
      'update without where',
      () => client.tag.update({ data: { label: 'x' } }),
      'cosmo: tag.update: `where` is required',
    ],
    [
      'delete({})',
      () => client.tag.delete({}),
      'cosmo: tag.delete: `where` is required',
    ],
    [
      'upsert without create',
      () => client.tag.upsert({ where: { id: 1 }, update: {} }),
      'cosmo: tag.upsert: `create` is required',
    ],
    [
      'upsert without update',
      () => client.tag.upsert({ where: { id: 1 }, create: { label: 'x' } }),
      'cosmo: tag.upsert: `update` is required',
    ],
    [
      'createMany without data',
      () => client.tag.createMany({}),
      'cosmo: tag.createMany: `data` is required',
    ],
    [
      'groupBy without by',
      () => client.user.groupBy({ _count: true }),
      'cosmo: user.groupBy: `by` is required',
    ],
    [
      '$deleteTranslation without lang — used to surface as a cache invariant',
      () => client.article.$deleteTranslation({ where: { id: 1 } }),
      'cosmo: article.$deleteTranslation: `lang` is required',
    ],
    [
      '$translations without where',
      () => client.article.$translations({}),
      'cosmo: article.$translations: `where` is required',
    ],
  ]);
});

test('intake: a bulk verb refuses an omitted `where` — B64', () => {
  // specs/mutations.md: "`where` on bulk — required; all-rows is an explicit
  // `where: {}`". The runtime read the key as optional and compiled the
  // table-wide statement.
  const explicit =
    '`where: {}` is the explicit spelling for every row; an omitted key never means the whole table (docs/querying/verbs.md)';
  table('bulk where', [
    [
      'updateMany without where',
      () => client.tag.updateMany({ data: { label: 'x' } }),
      'cosmo: tag.updateMany: `where` is required — ' + explicit,
    ],
    [
      'updateMany with where: undefined',
      () => client.tag.updateMany({ where: undefined, data: { label: 'x' } }),
      'cosmo: tag.updateMany: `where` is required — ' + explicit,
    ],
    [
      'updateMany streaming without where',
      () => client.tag.updateMany({ data: { label: 'x' }, stream: true }),
      'cosmo: tag.updateMany: `where` is required — ' + explicit,
    ],
    [
      'deleteMany({})',
      () => client.tag.deleteMany({}),
      'cosmo: tag.deleteMany: `where` is required — ' + explicit,
    ],
    [
      'deleteMany()',
      () => client.tag.deleteMany(),
      'cosmo: tag.deleteMany: the query must be an object, got undefined',
    ],
    [
      'restoreMany without where',
      () => client.post.restoreMany({}),
      'cosmo: post.restoreMany: `where` is required — ' + explicit,
    ],
  ]);
  // `where: {}` stays the spelling for every row: it compiles.
  assert(
    client.tag.updateMany({ where: {}, data: { label: 'x' } }).toSQL().text
      .includes('update'),
    'where: {} still means every row',
  );
  assert(
    client.tag.deleteMany({ where: {} }).toSQL().text.includes('delete'),
    'deleteMany where: {} still means every row',
  );
});

test('intake: a bulk count cannot be projected without `stream`', () => {
  // specs/mutations.md: "Projections on bulk — `never`-blocked unless
  // `stream: true`"; the runtime dropped them.
  table('bulk projection', [
    [
      'select without stream',
      () => client.tag.deleteMany({ where: {}, select: { id: true } }),
      'cosmo: tag.deleteMany: `select` needs `stream: true`',
    ],
    [
      'include without stream',
      () => client.tag.createMany({ data: [{ label: 'x' }], include: {} }),
      'cosmo: tag.createMany: `include` needs `stream: true`',
    ],
    [
      'continueOnError without stream',
      () =>
        client.tag.createMany({
          data: [{ label: 'x' }],
          continueOnError: true,
        }),
      'cosmo: tag.createMany: `continueOnError` needs `stream: true`',
    ],
    [
      "stream: { chunk } is findMany's form, not a mutation stream's",
      () => client.tag.deleteMany({ where: {}, stream: { chunk: 5 } }),
      'cosmo: tag.deleteMany: `stream` must be true, got an object',
    ],
    [
      'stream: 5',
      () => client.tag.deleteMany({ where: {}, stream: 5 }),
      'cosmo: tag.deleteMany: `stream` must be true, got 5',
    ],
  ]);
});

test('intake: the values a good query carries pass straight through', () => {
  const signal = new AbortController().signal;
  assert(
    client.user.findMany({ signal, where: { id: 1 } }).toSQL().params.length ===
      1,
    'a real AbortSignal is a signal',
  );
  assert(
    client.article.findMany({ lang: 'fr' }).toSQL().text.includes('fr'),
    'a language tag is a non-empty string',
  );
  assert(
    client.post.findMany({ withDeleted: true }).toSQL().text.includes('posts'),
    'a boolean flag is a boolean',
  );
});

test('intake: what arrived is named by kind when printing it would be noise', () => {
  table('showValue', [
    [
      'a function where an object belongs',
      () => client.user.findMany({ where: () => 1 }),
      'cosmo: user.findMany: `where` must be an object, got a function',
    ],
    [
      'a bigint page',
      () => client.user.findMany({ page: 1n, pageSize: 2 }),
      'cosmo: user.findMany: `page` must be a positive integer, got 1n',
    ],
    [
      'bytes where an object belongs',
      () => client.user.findMany({ where: new Uint8Array([1]) }),
      'cosmo: user.findMany: `where` must be an object, got bytes',
    ],
    [
      'a null signal',
      () => client.user.findMany({ signal: null }),
      'cosmo: user.findMany: `signal` must be an AbortSignal, got null',
    ],
    [
      'an Infinity page',
      () => client.user.findMany({ page: Infinity, pageSize: 2 }),
      'cosmo: user.findMany: `page` must be a positive integer, got Infinity',
    ],
  ]);
});

test('intake: the two pagination modes stay alternatives', () => {
  table('pagination modes', [
    [
      'take without cursor',
      () => client.user.findMany({ take: 10 }),
      'cosmo: user.findMany: `take` needs a `cursor`',
    ],
    [
      'skip without cursor',
      () => client.user.findMany({ skip: 5 }),
      'cosmo: user.findMany: `skip` needs a `cursor`',
    ],
    [
      'cursor beside page',
      () =>
        client.user.findMany({
          cursor: { id: 1 },
          take: 5,
          page: 1,
          pageSize: 5,
          orderBy: { id: 'asc' },
        }),
      'cosmo: user.findMany: `cursor` cannot be combined with `page`',
    ],
    [
      'cursor beside pageSize',
      () =>
        client.user.findMany({
          cursor: { id: 1 },
          take: 5,
          pageSize: 5,
          orderBy: { id: 'asc' },
        }),
      'cosmo: user.findMany: `cursor` cannot be combined with `pageSize`',
    ],
  ]);
});

test('intake: page and pageSize are integers in range', () => {
  table('pagination values', [
    [
      'page: 1.5 used to read page 1.5 (offset 5)',
      () => client.user.findMany({ page: 1.5, pageSize: 10 }),
      'cosmo: user.findMany: `page` must be a positive integer, got 1.5',
    ],
    [
      'page: 0 reached the driver as a negative OFFSET',
      () => client.user.findMany({ page: 0, pageSize: 10 }),
      'cosmo: user.findMany: `page` must be a positive integer, got 0',
    ],
    [
      'page: -1',
      () => client.user.findMany({ page: -1, pageSize: 10 }),
      'cosmo: user.findMany: `page` must be a positive integer, got -1',
    ],
    [
      'page: null',
      () => client.user.findMany({ page: null, pageSize: 10 }),
      'cosmo: user.findMany: `page` must be a positive integer, got null',
    ],
    [
      "page: '1'",
      () => client.user.findMany({ page: '1', pageSize: 10 }),
      'cosmo: user.findMany: `page` must be a positive integer, got "1"',
    ],
    [
      'page: 1e15 loses integer precision in the offset',
      () => client.user.findMany({ page: 1e15, pageSize: 100 }),
      'cosmo: user.findMany: `page` 1000000000000000 × `pageSize` 100 overflows an exact offset',
    ],
    [
      'pageSize: -5 reached the driver as a negative LIMIT',
      () => client.user.findMany({ page: 1, pageSize: -5 }),
      'cosmo: user.findMany: `pageSize` must be a non-negative integer, got -5',
    ],
    [
      'pageSize: NaN',
      () => client.user.findMany({ page: 1, pageSize: NaN }),
      'cosmo: user.findMany: `pageSize` must be a non-negative integer, got NaN',
    ],
    [
      'skip: -1 beside a cursor',
      () =>
        client.user.findMany({
          cursor: { id: 1 },
          take: 5,
          skip: -1,
          orderBy: { id: 'asc' },
        }),
      'cosmo: user.findMany: `skip` must be a non-negative integer, got -1',
    ],
    [
      'skip: 1.5 beside a cursor',
      () =>
        client.user.findMany({
          cursor: { id: 1 },
          take: 5,
          skip: 1.5,
          orderBy: { id: 'asc' },
        }),
      'cosmo: user.findMany: `skip` must be a non-negative integer, got 1.5',
    ],
    [
      'groupBy page: 0',
      () =>
        client.user.groupBy({
          by: ['role'],
          _count: true,
          page: 0,
          pageSize: 10,
        }),
      'cosmo: user.groupBy: `page` must be a positive integer, got 0',
    ],
  ]);
  // pageSize alone is the first page — the spelling every embed uses.
  assert(
    client.user.findMany({ pageSize: 10 }).toSQL().text.endsWith('limit $1'),
    'pageSize without page still means page one',
  );
  assert(
    client.user.findMany({ page: 1, pageSize: 0 }).toSQL().params[0] === 0,
    'pageSize 0 is a legal empty window',
  );
});

test('intake: $raw needs a builder, $refresh keeps its own guards', () => {
  assertThrowsMessage(
    () => client.user.$raw('select 1'),
    'cosmo: user.$raw: the source must be a function',
    '$raw source',
  );
  assertThrowsMessage(
    () => client.user.$raw(() => 1, { page: 0, pageSize: 2 }),
    'cosmo: user.$raw: `page` must be a positive integer, got 0',
    '$raw pagination',
  );
  assertThrowsMessage(
    () => client.user.$raw(() => 1, { subscribe: true }),
    "cosmo: user.$raw: unknown option 'subscribe'",
    '$raw has no live form',
  );
});

test('intake: illFormedAt finds a lone surrogate by path and offset (B308)', () => {
  assertEq(illFormedAt('plain'), undefined, 'ASCII');
  assertEq(illFormedAt('a\u{1F600}b'), undefined, 'a pair');
  assertEq(illFormedAt('x\uD800y'), { at: [], offset: 1 }, 'a lone high');
  assertEq(illFormedAt('\u{1F600}\uDC00'), { at: [], offset: 2 }, 'a lone low');
  assertEq(illFormedAt('ab\uD800'), { at: [], offset: 2 }, 'a high at the end');
  assertEq(
    illFormedAt({ a: [1, 'ok', { b: '\uDFFF' }] }, ['data']),
    { at: ['data', 'a', 2, 'b'], offset: 0 },
    'deep in a document',
  );
  assertEq(
    illFormedAt({ ['k\uD801']: 1 }),
    { at: ['k\uD801'], offset: 1 },
    'a key',
  );
  assertEq(
    illFormedAt([new Date(0), new Uint8Array(1), null, 5]),
    undefined,
    'carriers',
  );
});

test('intake: nested option objects are closed too (B319)', () => {
  // The top level of every verb was closed, the objects inside it open: an
  // unknown key was ignored, so Drizzle's `onConflict: { where }` ran the
  // upsert without its condition and `subscribe: { throtle }` unthrottled.
  table('nested options', [
    [
      'onConflict.where (Drizzle)',
      () =>
        client.tag.createMany({
          data: [{ name: 'a' }],
          onConflict: { target: 'name', update: 'all', where: {} },
        }),
      "cosmo: tag.createMany: unknown option 'onConflict.where' — a bulk upsert has no condition",
    ],
    [
      'onConflict.set',
      () =>
        client.tag.createMany({
          data: [{ name: 'a' }],
          onConflict: { target: 'name', set: { name: 'b' } },
        }),
      "cosmo: tag.createMany: unknown option 'onConflict.set' — `onConflict.update` names what to set",
    ],
    [
      'onConflict typo',
      () =>
        client.tag.createMany({
          data: [{ name: 'a' }],
          onConflict: { target: 'name', updates: 'all' },
        }),
      "cosmo: tag.createMany: unknown option 'onConflict.updates' (did you mean 'onConflict.update'?)",
    ],
    [
      'subscribe.throtle',
      () => client.user.findMany({ subscribe: { throtle: 100 } }),
      "cosmo: user.findMany: unknown option 'subscribe.throtle' (did you mean 'subscribe.throttle'?)",
    ],
    [
      'subscribe on count',
      () => client.user.count({ subscribe: { debounce: 100 } }),
      "cosmo: user.count: unknown option 'subscribe.debounce' — `subscribe` takes throttle, every, count",
    ],
    [
      'stream.chunkSize',
      () => client.user.findMany({ stream: { chunkSize: 10 } }),
      "cosmo: user.findMany: unknown option 'stream.chunkSize' — `stream` takes chunk",
    ],
    [
      'lock.skip_locked',
      () =>
        client.user.findMany({
          lock: { mode: 'update', skip_locked: true },
        }),
      "cosmo: user.findMany: unknown option 'lock.skip_locked'",
    ],
    [
      'a claim lock has no mode',
      () =>
        client.user.updateMany({
          where: {},
          data: { name: 'x' },
          lock: { mode: 'update' },
        }),
      "cosmo: user.updateMany: unknown option 'lock.mode' — `lock` takes skipLocked, nowait",
    ],
    [
      '_count.select entry',
      () =>
        client.user.findMany({
          select: { _count: { select: { Posts: { wher: {} } } } },
        }).toSQL(),
      "unknown option 'select._count.select.Posts.wher' (did you mean 'select._count.select.Posts.where'?)",
    ],
    [
      '_count.select entry false',
      () =>
        client.user.findMany({
          select: { _count: { select: { Posts: false } } },
        }).toSQL(),
      '`select._count.select.Posts` must be true or { where, withDeleted?, onlyDeleted? }, got false',
    ],
  ]);
});

test("intake: another ORM's habits are refused with cosmo's spelling (B430)", () => {
  const sort =
    " — its key order is the sort order: { createdAt: 'desc', id: 'desc' } (docs/querying/projection.md)";
  const listed = [{ title: 'desc' }, { id: 'asc' }];
  table('habits', [
    [
      'findFirst',
      () => client.user.findFirst({ where: { id: 1 } }),
      'cosmo: user.findFirst does not exist — use user.findOne, which takes any where (docs/querying/verbs.md)',
    ],
    [
      'findUnique',
      () => client.user.findUnique({ where: { id: 1 } }),
      'cosmo: user.findUnique does not exist — use user.findOne, which takes a unique where too',
    ],
    [
      'findFirstOrThrow',
      () => client.user.findFirstOrThrow({}),
      'use user.findOne, which returns null for no row',
    ],
    [
      'findUniqueOrThrow',
      () => client.user.findUniqueOrThrow({ where: { id: 1 } }),
      'use user.findOne, which returns null for no row',
    ],
    [
      'an orderBy list',
      () => client.post.findMany({ orderBy: listed }),
      `cosmo: post.findMany: \`orderBy\` must be an object, got an array${sort}`,
    ],
    [
      'an orderBy list under a cursor',
      () =>
        client.post.findMany({
          orderBy: listed,
          cursor: { after: { title: 'a', id: 1 } },
          take: 2,
        }),
      `\`orderBy\` must be an object, got an array${sort}`,
    ],
    [
      "groupBy's orderBy list",
      () =>
        client.post.groupBy({
          by: ['authorId'],
          orderBy: [{ authorId: 'asc' }],
        }),
      `cosmo: post.groupBy: \`orderBy\` must be an object, got an array${sort}`,
    ],
    [
      "an include's orderBy list",
      () =>
        client.user.findMany({ include: { posts: { orderBy: listed } } })
          .toSQL(),
      `cosmo: post: \`include.posts.orderBy\` is one object, not an array${sort}`,
    ],
    [
      "a relation's orderBy list",
      () =>
        client.post.findMany({ orderBy: { author: [{ name: 'asc' }] } })
          .toSQL(),
      `cosmo: user: \`orderBy.author\` is one object, not an array${sort}`,
    ],
    [
      "mode: 'insensitive'",
      () =>
        client.user.findMany({
          where: { name: { contains: 'a', mode: 'insensitive' } },
        }).toSQL(),
      "cosmo: user: `where.name.mode`: unknown operator 'mode' — case-insensitive matching is iContains / iEq / iStartsWith / iEndsWith (docs/querying/filters.md)",
    ],
    [
      'equals',
      () => client.user.findMany({ where: { id: { equals: 1 } } }).toSQL(),
      "unknown operator 'equals' — cosmo spells it eq (docs/querying/filters.md)",
    ],
    [
      'has',
      () => client.user.findMany({ where: { tags: { has: 'a' } } }).toSQL(),
      "unknown operator 'has' — a list filter is contains: [x]",
    ],
  ]);
});

test('intake: $disconnect takes { timeout } and nothing else (B319)', async () => {
  const db = createClient({
    connection: 'postgres://unit:unit@127.0.0.1:1/unit',
    metadata: METADATA,
  } as never) as unknown as {
    $disconnect(options?: unknown): Promise<void>;
  };
  for (
    const [options, expected] of [
      [
        { timout: 5 },
        "unknown option 'options.timout' (did you mean 'options.timeout'?)",
      ],
      [
        { timeout: -1 },
        '`timeout` is milliseconds, a non-negative number at most 2147483647 (about 24.8 days, the longest a timer runs) — leave it out to wait without limit — got -1',
      ],
      [
        { timeout: 2_592_000_000 },
        '— got 2592000000',
      ],
      ['5s', 'cosmo: $disconnect takes { timeout? }, got "5s"'],
    ] as const
  ) {
    let message = '';
    await db.$disconnect(options).catch((error: Error) => {
      message = error.message;
    });
    assert(
      message.includes(expected),
      `${JSON.stringify(options)}: ${message}`,
    );
  }
  await db.$disconnect({ timeout: 0 });
});
