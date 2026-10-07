// Wrong input refused by name before any SQL (backlog B132, B135, B136): the
// compile-level half of the 2026-09-28 assessment's repros. The e2e half,
// which needs the fixture's xml / json / geo / range columns and a database
// to prove nothing was written, is tests/integration/input_refusals_test.ts.
import { test } from '../runtime.ts';
import type { Sql } from 'postgres';
import {
  assert,
  assertEq,
  assertThrowsMessage,
  ctx,
  METADATA,
  model,
  schemaFor,
} from './util.ts';
import {
  compileFindMany,
  MAX_INCLUDE_DEPTH,
  MAX_RELATION_VALUES,
  orderDirOf,
} from '../../src/client/compile.ts';
import { compileAggregate, compileGroupBy } from '../../src/client/agg.ts';
import {
  compileCreate,
  compileDelete,
  compileUpdate,
  compileUpsert,
} from '../../src/client/mutate.ts';
import { compileWhere } from '../../src/client/where.ts';
import { newScope, PARAM_CEILING } from '../../src/client/context.ts';
import { CosmoError } from '../../src/client/errors.ts';
import { structureKey } from '../../src/client/cache.ts';
import { canonical, shareKey } from '../../src/client/share.ts';
import type { CosmoMetadata } from '../../src/types/metadata.ts';

type Rec = Record<string, unknown>;

const where = (key: string, filter: Rec) => {
  const c = ctx();
  return compileWhere(c, newScope(c, model(key)), filter, ['where']);
};

const nest = (depth: number, leaf: Rec, key = 'AND'): Rec => {
  let value = leaf;
  for (let level = 0; level < depth; level++) value = { [key]: [value] };
  return value;
};

// ---------------------- B132: undefined in a filter ----------------------

test('refusals: undefined in having, a unique where, a cursor, JSON ops (B132)', () => {
  const tail =
    'is undefined — a filter refuses an undefined value instead of dropping the condition';
  assertThrowsMessage(
    () =>
      compileGroupBy(ctx(), model('post'), {
        by: ['authorId'],
        having: { authorId: undefined },
      }),
    `cosmo: post: \`having.authorId\` ${tail}`,
    'a having member',
  );
  assertThrowsMessage(
    () =>
      compileGroupBy(ctx(), model('post'), {
        by: ['authorId'],
        having: { OR: [undefined, { authorId: 1 }] },
      }),
    `cosmo: post: \`having.OR[0]\` ${tail}`,
    'a having logical entry',
  );
  assertThrowsMessage(
    () =>
      compileGroupBy(ctx(), model('post'), {
        by: ['authorId'],
        having: { _count: { id: undefined } },
      }),
    `cosmo: post: \`having._count.id\` ${tail}`,
    'a having aggregate condition',
  );
  assertThrowsMessage(
    () =>
      compileUpdate(ctx(), model('user'), {
        where: { id: undefined },
        data: { name: 'x' },
      }),
    `cosmo: user: \`where.id\` ${tail}`,
    'a unique where',
  );
  assertThrowsMessage(
    () =>
      compileFindMany(ctx(), model('user'), {
        cursor: { id: undefined },
        take: 1,
        orderBy: { id: 'asc' },
      }),
    `cosmo: user: \`cursor.id\` ${tail}`,
    'a cursor',
  );
  assertThrowsMessage(
    () => where('user', { profile: { as: 'string', contains: undefined } }),
    `cosmo: user: \`where.profile.contains\` ${tail}`,
    'a JSON operator',
  );
  assertThrowsMessage(
    () =>
      where('user', {
        profile: { as: 'object', where: { contains: { a: 1 }, eq: undefined } },
      }),
    `cosmo: user: \`where.profile.where.eq\` ${tail}`,
    'a JSON document operator',
  );
  assertThrowsMessage(
    () =>
      where('user', {
        profile: {
          as: 'object',
          where: { filter: { key: 'a', condition: undefined } },
        },
      }),
    `cosmo: user: \`where.profile.where.filter.condition\` ${tail}`,
    'a JSON document condition',
  );
  // A JSON filter's `as` is a modifier, not a condition: undefined is unset.
  assert(
    where('user', { profile: { as: undefined, isNull: true } }) !== undefined,
    'an undefined `as` reads as unset',
  );
});

test('refusals: the cache and share keys keep a nested undefined (B132)', () => {
  assert(
    structureKey('user.count', { where: { id: undefined } }) !==
      structureKey('user.count', { where: {} }),
    'the statement cache cannot serve {} for { id: undefined }',
  );
  const user = model('user');
  const exact = { mode: 'exact' } as const;
  assert(
    shareKey(user, 'list', { where: { id: undefined } }, exact) !==
      shareKey(user, 'list', { where: {} }, exact),
    'nor a running { where: {} } group',
  );
  assertEq(
    shareKey(user, 'list', { where: undefined, take: 1 }, exact),
    shareKey(user, 'list', { take: 1 }, exact),
    'a top-level option left undefined is absent',
  );
  assertEq(
    canonical({ a: 1, b: undefined }),
    canonical({ a: 1 }),
    'a payload hash still skips an absent member',
  );
  // Past the filter depth cap neither walk has a key: the compile runs, and
  // its refusal names the depth instead of the walk overflowing the stack.
  const deep = { where: nest(400, { id: 1 }) };
  assertEq(structureKey('user.findMany', deep), undefined, 'no cache key');
  assertEq(shareKey(user, 'list', deep, exact), undefined, 'no share key');
});

// ---------------------- B353: null in a unique selector -------------------

test('refusals: null in a unique selector names no row, on every verb (B353)', () => {
  const tail =
    'is null — a unique selector names one row by value, and a unique column holds any number of NULLs, so null names none';
  const cases: [string, () => unknown, string][] = [
    [
      'update',
      () =>
        compileUpdate(ctx(), model('user'), {
          where: { email: null },
          data: { name: 'x' },
        }),
      'where.email',
    ],
    [
      'delete',
      () => compileDelete(ctx(), model('user'), { where: { email: null } }),
      'where.email',
    ],
    [
      'upsert',
      () =>
        compileUpsert(ctx(), model('user'), {
          where: { email: null },
          create: { email: 'a@x.com', name: 'a' },
          update: { name: 'b' },
        }),
      'where.email',
    ],
    [
      'connect',
      () =>
        compileCreate(ctx(), model('post'), {
          data: {
            title: 'p',
            views: 1n,
            published: false,
            author: { connect: { where: { email: null } } },
          },
        }),
      'data.author.connect.where.email',
    ],
    [
      'connect-or-create',
      () =>
        compileCreate(ctx(), model('post'), {
          data: {
            title: 'p',
            views: 1n,
            published: false,
            author: {
              connect: {
                where: { email: null },
                create: { email: 'a@x.com', name: 'a' },
              },
            },
          },
        }),
      'data.author.connect.where.email',
    ],
  ];
  for (const [label, run, at] of cases) {
    let thrown: unknown;
    try {
      run();
    } catch (error) {
      thrown = error;
    }
    assert(
      thrown instanceof CosmoError && thrown.reason === 'invalid-query' &&
        thrown.message.includes(`\`${at}\` ${tail}`),
      `${label}: ${String(thrown)}`,
    );
  }
});

// ---------------------- B136: depth cap in every filter walker -----------

test('refusals: the depth cap covers having and JSON filters (B136)', () => {
  assertThrowsMessage(
    () =>
      compileGroupBy(ctx(), model('post'), {
        by: ['authorId'],
        having: nest(200, { authorId: 1 }),
      }),
    'nests deeper than 256 keys',
    'having',
  );
  let json: Rec = { equals: 'x' };
  for (let level = 0; level < 300; level++) json = { NOT: json };
  assertThrowsMessage(
    () => where('user', { profile: { as: 'string', ...json } }),
    'nests deeper than 256 keys',
    'a JSON leaf',
  );
  let doc: Rec = { contains: { a: 1 } };
  for (let level = 0; level < 200; level++) {
    doc = { filter: { key: 'a', condition: doc } };
  }
  assertThrowsMessage(
    () => where('user', { profile: { as: 'object', where: doc } }),
    'nests deeper than 256 keys',
    'a JSON document',
  );
});

// ---------------------- B136: value shapes --------------------------------

test('refusals: a value the driver cannot bind for the column (B136)', () => {
  assertThrowsMessage(
    () => where('user', { id: true }),
    'cosmo: user: `where.id` expects a number value, got true',
    'a boolean against a number',
  );
  assertThrowsMessage(
    () => where('user', { role: { neq: false } }),
    '`where.role.neq` expects an enum value, got false',
    'against an enum',
  );
  assertThrowsMessage(
    () => where('user', { name: new Date(0) }),
    '`where.name` expects a string value',
    'a Date against a string',
  );
  assert(where('user', { active: true }) !== undefined, 'a boolean column');
  for (
    const [value, label] of [
      ['yesterday', 'an unparseable string'],
      [{}, 'an object'],
    ] as [unknown, string][]
  ) {
    assertThrowsMessage(
      () => where('user', { createdAt: { gt: value } }),
      '`where.createdAt.gt` expects a Date or a date string',
      label,
    );
  }
  // An Invalid Date says what it is, and what reads as one (B148): the
  // message was "expects a Date or a date string, got a Date".
  assertThrowsMessage(
    () => where('user', { createdAt: { gt: new Date('nope') } }),
    "`where.createdAt.gt` expects a valid Date (an Invalid Date is what cosmo reads for a date past JavaScript's range), got an Invalid Date",
    'an invalid Date',
  );
  for (
    const value of ['2026-01-02', 0, new Date(0), 'infinity', '-infinity']
  ) {
    assert(
      where('user', { createdAt: { gte: value } }) !== undefined,
      `a date: ${String(value)}`,
    );
  }
  assertThrowsMessage(
    () => where('user', { age: [1, 2] }),
    '`where.age` is an array — a condition is a value or an operator object; `{ in: [...] }` matches any of several values',
    'an array where a condition goes',
  );
});

test('refusals: an unknown operator names its path and the nearest (B136)', () => {
  assertThrowsMessage(
    () => where('user', { name: { contans: 'a' } }),
    "cosmo: user: `where.name.contans`: unknown operator 'contans' (did you mean 'contains'?)",
    'near',
  );
  assertThrowsMessage(
    () => where('user', { name: { frobnicate: 'a' } }),
    "cosmo: user: `where.name.frobnicate`: unknown operator 'frobnicate'",
    'far',
  );
});

// ---------------------- B136: order keys ----------------------------------

test('refusals: order objects are closed (B136)', () => {
  assertThrowsMessage(
    () => orderDirOf({ dir: 'asc', collate: 'C' }, ['orderBy', 'name']),
    "cosmo: `orderBy.name`: unknown order key 'collate' — an order object takes dir and nulls",
    'far',
  );
  assertThrowsMessage(
    () => orderDirOf({ dir: 'asc', null: 'last' }, ['orderBy', 'name']),
    "unknown order key 'null' (did you mean 'nulls'?)",
    'near',
  );
  assertEq(
    orderDirOf({ dir: 'desc', nulls: undefined }, ['orderBy', 'name']),
    { dir: 'desc', nulls: undefined },
    'an undefined member is unset',
  );
  assertThrowsMessage(
    () =>
      compileFindMany(ctx(), model('document'), {
        orderBy: { embedding: { distanceFrom: [1, 2, 3] } },
      }),
    "cosmo: `orderBy.embedding.dir` must be 'asc' or 'desc', got undefined",
    'a distance without dir',
  );
});

// ---------------------- B135: columns Postgres cannot compare ------------

const UNCOMPARABLE: CosmoMetadata = structuredClone(METADATA);
Object.assign(UNCOMPARABLE.models.user.columns, {
  blob: {
    column: 'blob',
    pgType: 'xml',
    decode: 'opaque',
    nullable: true,
    auto: false,
    generated: false,
  },
  doc: {
    column: 'doc',
    pgType: 'json',
    decode: 'json',
    nullable: true,
    auto: false,
    generated: false,
  },
  spots: {
    column: 'spots',
    pgType: 'point[]',
    decode: 'opaque',
    nullable: true,
    auto: false,
    generated: false,
  },
});
const uncomparable = schemaFor(UNCOMPARABLE);
const uctx = () => ctx({ schema: uncomparable });
const uuser = uncomparable.models.user;

test('refusals: order and group by a type Postgres cannot compare (B135)', () => {
  assertThrowsMessage(
    () => compileFindMany(uctx(), uuser, { orderBy: { blob: 'asc' } }),
    'cosmo: `orderBy.blob`: cannot order by user.blob — Postgres has no ordering operator for xml',
    'xml',
  );
  assertThrowsMessage(
    () => compileFindMany(uctx(), uuser, { orderBy: { doc: 'asc' } }),
    'Postgres has no ordering operator for json (order by a path into it, `{ path, dir }`, or make the column jsonb)',
    'json',
  );
  assertThrowsMessage(
    () => compileGroupBy(uctx(), uuser, { by: ['spots'] }),
    'cosmo: `by[0]`: cannot group by user.spots — Postgres has no equality operator for point[]',
    'an array of an unorderable element',
  );
  assertThrowsMessage(
    () => compileGroupBy(uctx(), uuser, { by: ['name', 'doc'] }),
    'cosmo: `by[1]`: cannot group by user.doc — Postgres has no equality operator for json (make the column jsonb)',
    'json in by',
  );
  // A path into plain json orders (it is cast to jsonb).
  compileFindMany(uctx(), uuser, {
    orderBy: { doc: { path: '.a', dir: 'asc' } },
  });
  assertThrowsMessage(
    () => compileAggregate(uctx(), uuser, { _min: { blob: true } }),
    'cosmo: user: `_min.blob` needs a column Postgres can order — it is xml',
    'min over an Opaque names its type',
  );
  assertThrowsMessage(
    () => compileAggregate(uctx(), uuser, { _max: { doc: true } }),
    '`_max.doc` needs a column Postgres can order — it is json',
    'min over json names its family',
  );
});

// ---------------------- B135/B136: CustomSql without its args -------------

const WEIGHTED: CosmoMetadata = structuredClone(METADATA);
for (const name of ['weighted', 'broken', 'strict']) {
  (WEIGHTED.models.user.columns as Rec)[name] = {
    column: '',
    pgType: 'int4',
    decode: 'number',
    nullable: false,
    auto: false,
    generated: false,
    custom: 'sql',
  };
}
const weighted = schemaFor(WEIGHTED, {
  user: {
    expressions: {
      weighted: {
        sql: (sql: unknown, args: unknown) =>
          (sql as Sql)`${(args as { weight: number }).weight} * 2`,
      },
      broken: {
        sql: () => {
          throw new TypeError('builder bug');
        },
      },
      strict: {
        sql: (_sql: unknown, _args: unknown, col: unknown) =>
          (col as (name: string) => unknown)('nope'),
      },
    },
  },
});
const wctx = () => ctx({ schema: weighted });

test('refusals: a CustomSql column read without its args (B135)', () => {
  let caught: unknown;
  try {
    compileGroupBy(wctx(), weighted.models.user, { by: ['weighted'] });
  } catch (error) {
    caught = error;
  }
  assert(caught instanceof CosmoError, 'a CosmoError');
  assert(
    (caught as Error).message.startsWith(
      'cosmo: CustomSql column user.weighted failed to build without arguments (',
    ) &&
      (caught as Error).message.endsWith(
        "— a column that takes arguments needs them at its key, `{ args, … }`, and a groupBy's `by` has nowhere to pass them",
      ),
    (caught as Error).message,
  );
  assert(
    (caught as Error).cause instanceof TypeError,
    'the builder error is the cause',
  );
  // Given args, the builder's own error is the caller's to see as-is.
  assertThrowsMessage(
    () =>
      compileFindMany(wctx(), weighted.models.user, {
        select: { broken: { args: { weight: 1 } } },
      }),
    'builder bug',
    'with args',
  );
  // A CosmoError from inside the builder (a bad `col` name) is already
  // named: it passes through.
  assertThrowsMessage(
    () =>
      compileFindMany(wctx(), weighted.models.user, {
        select: { strict: true },
      }),
    'cosmo: unknown column user.nope',
    'a CosmoError passes through',
  );
});

// ---------------------- B136: unknown keys, with a suggestion ------------

test('refusals: omit keys and a misspelt column or relation (B136)', () => {
  assertThrowsMessage(
    () => compileFindMany(ctx(), model('user'), { omit: { nope: true } }),
    'cosmo: unknown column user.nope',
    'omit',
  );
  // `omit` is a selection, not a filter: an undefined member is unset.
  compileFindMany(ctx(), model('user'), {
    omit: { name: undefined, email: true },
  });
  assertThrowsMessage(
    () => compileFindMany(ctx(), model('user'), { omit: { emial: false } }),
    "cosmo: unknown column user.emial (did you mean 'email'?)",
    'omit, near',
  );
  assertThrowsMessage(
    () => where('user', { post: { some: {} } }),
    "cosmo: unknown column user.post (did you mean 'posts'?)",
    'a relation, near',
  );
  assertThrowsMessage(
    () => compileFindMany(ctx(), model('user'), { include: { postz: true } }),
    "cosmo: unknown relation user.postz (did you mean 'posts'?)",
    'include, near',
  );
  assertThrowsMessage(
    () => compileFindMany(ctx(), model('user'), { include: { zzzzzz: true } }),
    'cosmo: unknown relation user.zzzzzz',
    'include, far',
  );
  // A relation's argument written one level up is a slip, not a stale
  // artifact (B242).
  assertThrowsMessage(
    () =>
      compileFindMany(ctx(), model('user'), { include: { where: { id: 1 } } }),
    "cosmo: unknown relation user.where — `where` belongs one level down, in a relation's own argument: `include: { <relation>: { where: … } }`",
    'include, a misplaced argument',
  );
});

// ---------------------- B159: request-shaped cost ----------------------

test('include nests at most MAX_INCLUDE_DEPTH relations deep (B159)', () => {
  // user.posts → post.author → user.posts …, one relation value per level.
  const chain = (depth: number): Rec => {
    let include: Rec = { posts: true };
    for (let level = 1; level < depth; level++) {
      include = level % 2 === 1
        ? { author: { include } }
        : { posts: { include } };
    }
    return include;
  };
  const read = (depth: number) =>
    compileFindMany(
      ctx(),
      model(depth % 2 === 1 ? 'user' : 'post'),
      { include: chain(depth) },
    );
  read(MAX_INCLUDE_DEPTH);
  assertThrowsMessage(
    () => read(MAX_INCLUDE_DEPTH + 1),
    `levels deep — ${MAX_INCLUDE_DEPTH} is the most one query includes`,
    'one level past the cap',
  );
  // Headed by the query's model, as the path is (B242): a user query whose
  // chain continues through a post self-relation hits the cap on a post
  // level, and the message read `cosmo: post:` for a query on user.
  const metadata: CosmoMetadata = structuredClone(METADATA);
  (metadata.models.post.relations as Rec).next = {
    kind: 'hasMany',
    target: 'post',
    pairs: [['id', 'id']],
  };
  const schema = schemaFor(metadata);
  let nested: Rec = { next: true };
  for (let i = 1; i < MAX_INCLUDE_DEPTH; i++) {
    nested = { next: { include: nested } };
  }
  assertThrowsMessage(
    () =>
      compileFindMany(ctx({ schema }), schema.models.user, {
        include: { posts: { include: nested } },
      }),
    'cosmo: user: `include.posts.include.next.',
    'the root model heads it',
  );
});

test('a statement builds at most MAX_RELATION_VALUES relation values (B159)', () => {
  // Twelve self-relations: 12 + 144 + 1,728 relation values at depth 3.
  const metadata: CosmoMetadata = structuredClone(METADATA);
  const relations = metadata.models.user.relations as Rec;
  for (let i = 0; i < 12; i++) {
    relations[`r${i}`] = {
      kind: 'hasMany',
      target: 'user',
      pairs: [['id', 'id']],
    };
  }
  const schema = schemaFor(metadata);
  const fan = (depth: number): Rec =>
    Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => [
        `r${i}`,
        depth <= 1 ? true : { include: fan(depth - 1) },
      ]),
    );
  compileFindMany(ctx({ schema }), schema.models.user, { include: fan(2) });
  assertThrowsMessage(
    () =>
      compileFindMany(ctx({ schema }), schema.models.user, {
        include: fan(3),
      }),
    `cosmo: user: the query includes more than ${MAX_RELATION_VALUES} relation values`,
    '1,884 relation values',
  );
});

test('a statement past the protocol’s parameter limit is refused while compiling (B159)', () => {
  const wide = (n: number) =>
    compileFindMany(ctx(), model('user'), {
      where: { OR: Array.from({ length: n }, (_, id) => ({ id })) },
    });
  wide(PARAM_CEILING);
  assertThrowsMessage(
    () => wide(PARAM_CEILING + 1),
    "binds more than 65,533 values, the Postgres protocol's limit",
    'one value past the ceiling',
  );
});
