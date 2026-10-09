// Footprint unit suite (src/client/footprint.ts): the normalizeEq canonical
// forms (parser parity between query parameters and replication-decoded
// values), level-3 equality extraction from a top-level where, and the
// table/column read-sets a subscription compile records.
import { test } from '../runtime.ts';
import {
  assert,
  assertEq,
  ctx,
  METADATA,
  model,
  render,
  SCHEMA,
  schemaFor,
} from './util.ts';
import {
  extractEquality,
  extractLiveEquality,
  extractMembership,
  type Footprint,
  levelReadsShadow,
  membershipSignature,
  normalizeEq,
  queryEqKey,
} from '../../src/client/footprint.ts';
import {
  compileFindMany,
  compileFindOne,
  compileLiveList,
} from '../../src/client/compile.ts';
import { compileGroupByLive } from '../../src/client/agg.ts';
import type { RowPlan } from '../../src/client/decode.ts';
import type { ColumnMeta, CosmoMetadata } from '../../src/types/metadata.ts';

function column(decode: ColumnMeta['decode'], pgType = 'x'): ColumnMeta {
  return {
    column: 'c',
    pgType,
    decode,
    nullable: true,
    auto: false,
    generated: false,
  };
}

test('normalizeEq: null and undefined', () => {
  assertEq(normalizeEq(column('number'), null), '\u0000null', 'null key');
  assertEq(normalizeEq(column('number'), undefined), undefined, 'undefined');
});

test('normalizeEq: numeric families parse both sides to one key', () => {
  assertEq(normalizeEq(column('number'), 5), 'n:5', 'number');
  assertEq(normalizeEq(column('number'), '5'), 'n:5', 'wire string number');
  assertEq(normalizeEq(column('number'), 'abc'), undefined, 'NaN');
  assertEq(normalizeEq(column('decimal'), '1.50'), 'n:1.5', 'decimal trims');
  assertEq(
    normalizeEq(column('bigint'), '9007199254740993'),
    'n:9007199254740993',
    'bigint beyond 2^53 stays exact',
  );
  assertEq(normalizeEq(column('bigint'), 12), 'n:12', 'bigint from number');
  assertEq(
    normalizeEq(column('bigint'), 'x'),
    undefined,
    'bigint parse failure',
  );
  assertEq(
    normalizeEq(column('bigint'), 1.5),
    undefined,
    'non-integral bigint',
  );
});

test('normalizeEq: strings, uuids, booleans, enums', () => {
  assertEq(normalizeEq(column('string'), 'a'), 's:a', 'string');
  assertEq(normalizeEq(column('string'), { x: 1 }), undefined, 'object string');
  assertEq(normalizeEq(column('time'), '12:00:00'), 's:12:00:00', 'time');
  assertEq(
    normalizeEq(column('uuid'), '00000000-0000-0000-0000-0000000000AB'),
    's:00000000-0000-0000-0000-0000000000ab',
    'uuid lowercases',
  );
  assertEq(normalizeEq(column('boolean'), true), 'b:true', 'boolean');
  assertEq(normalizeEq(column('boolean'), 't'), undefined, 'non-boolean');
  assertEq(normalizeEq(column('enum:role'), 'admin'), 's:admin', 'enum');
  assertEq(normalizeEq(column('enum:role'), {}), undefined, 'enum object');
});

test('normalizeEq: timestamps key by epoch, date columns by day', () => {
  const instant = new Date('2026-01-02T15:00:00.000Z');
  const timestamptz = column('date', 'timestamp with time zone');
  assertEq(
    normalizeEq(timestamptz, instant),
    `d:${instant.getTime()}`,
    'timestamptz Date',
  );
  assertEq(
    normalizeEq(timestamptz, '2026-01-02T15:00:00.000Z'),
    `d:${instant.getTime()}`,
    'timestamptz wire string',
  );
  assertEq(
    normalizeEq(column('date', 'date'), instant),
    'd:2026-01-02',
    'date column truncates to the day',
  );
  assertEq(normalizeEq(timestamptz, 'nope'), undefined, 'invalid date');
});

test('normalizeEq: families without a canonical form yield undefined', () => {
  assertEq(normalizeEq(column('json'), { a: 1 }), undefined, 'json');
  assertEq(
    normalizeEq(column('geometry'), { type: 'Point' }),
    undefined,
    'geo',
  );
  assertEq(normalizeEq(column('scalarList:string'), ['a']), undefined, 'list');
});

test('extractEquality: shorthand, eq, in and isNull conjuncts', () => {
  const predicates = extractEquality(model('user'), {
    id: 7,
    email: { eq: 'a@x.com' },
    age: { in: [1, 2] },
    name: { isNull: true },
  });
  assertEq(
    predicates?.map((p) => ({ column: p.column, keys: [...p.keys].sort() })),
    [
      { column: 'id', keys: ['n:7'] },
      { column: 'email', keys: ['s:a@x.com'] },
      { column: 'age', keys: ['n:1', 'n:2'] },
      { column: 'name', keys: ['\u0000null'] },
    ],
    'extracted predicates',
  );
});

test('extractEquality: extra operator keys keep the equality conjunct', () => {
  const predicates = extractEquality(model('user'), {
    age: { eq: 5, lt: 100 },
  });
  assertEq(
    predicates?.map((p) => ({ column: p.column, keys: [...p.keys] })),
    [{ column: 'age', keys: ['n:5'] }],
    'eq survives alongside lt',
  );
});

test('extractEquality: non-extractable conjuncts are ignored, not fatal', () => {
  const predicates = extractEquality(model('user'), {
    id: 7,
    name: { contains: 'a' }, // not an equality
    email: { iEq: 'A@B' }, // case-insensitive: 'a@b' matches too (B217)
    posts: { some: {} }, // relation predicate
    OR: [{ age: 1 }], // logical block
    profile: { eq: { a: 1 } }, // no canonical form
  });
  assertEq(
    predicates?.map((p) => p.column),
    ['id'],
    'only the plain equality survives',
  );
});

test('extractEquality: shadow-table props never index the root table', () => {
  const predicates = extractEquality(model('article'), {
    slug: 'a',
    title: 'übersetzt', // lives on article_i18n, not articles
  });
  assertEq(predicates?.map((p) => p.column), ['slug'], 'title skipped');
});

test('extractEquality: returns null when nothing is extractable', () => {
  assertEq(extractEquality(model('user'), undefined), null, 'no where');
  assertEq(
    extractEquality(model('user'), { name: { contains: 'a' } }),
    null,
    'no equality conjunct',
  );
  assertEq(
    extractEquality(model('user'), { age: { in: [1, 'oops'] } }),
    null,
    'one non-canonical member drops the whole predicate',
  );
});

test('footprint: a compile records tables, columns and scope counts', () => {
  const footprint: Footprint = new Map();
  compileFindMany(ctx({ footprint }), model('user'), {
    select: { id: true, posts: { select: { title: true } } },
    where: { email: 'a@x.com' },
  });
  const users = footprint.get('public.users')!;
  const posts = footprint.get('public.posts')!;
  assertEq(users.scopes, 1, 'users read by one scope');
  assertEq(posts.scopes, 1, 'posts read by one scope');
  assertEq(
    [...(users.columns as Set<string>)].sort(),
    ['email', 'id'],
    'users column read-set',
  );
  assertEq(
    [...(posts.columns as Set<string>)].sort(),
    ['author_id', 'deleted_at', 'title'],
    'posts column read-set (join key + soft-delete + projection)',
  );
});

test("footprint: a projected _count shares its embed's scope; a filter or order _count does not (B92)", () => {
  const scopesOf = (query: Record<string, unknown>, table: string) => {
    const footprint: Footprint = new Map();
    compileFindMany(ctx({ footprint }), model('user'), query);
    return footprint.get(table)!;
  };
  const shared = scopesOf({
    select: {
      id: true,
      posts: { select: { title: true } },
      _count: { select: { posts: { where: { views: 0 } } } },
    },
  }, 'public.posts');
  assertEq(shared.scopes, 1, 'embed + its _count: one scope');
  assert(
    (shared.columns as Set<string>).has('views'),
    "the count's where columns still join the read set",
  );
  assertEq(
    scopesOf({
      select: { id: true, _count: { select: { posts: true } } },
    }, 'public.posts').scopes,
    1,
    'a lone _count is its own one scope',
  );
  assertEq(
    scopesOf({
      select: { id: true, posts: true },
      where: { posts: { _count: { gte: 1 } } },
    }, 'public.posts').scopes,
    2,
    "a _count filter reads every candidate row's children: a second scope",
  );
  assertEq(
    scopesOf({
      select: { id: true, posts: true },
      orderBy: { posts: { _count: 'desc' } },
    }, 'public.posts').scopes,
    2,
    'so does a _count order',
  );
  const through: Footprint = new Map();
  compileFindMany(ctx({ footprint: through }), model('post'), {
    select: { id: true, tags: true, _count: { select: { tags: true } } },
  });
  assertEq(
    through.get('public.tags')!.scopes,
    2,
    'a through count is not shared',
  );
});

test('footprint: a second scope on the same table is counted', () => {
  const footprint: Footprint = new Map();
  // The cursor anchor opens a second scope over the root table, and its
  // existence check a third (B397).
  compileFindMany(ctx({ footprint }), model('user'), {
    cursor: { id: 5 },
    take: 1,
    orderBy: { id: 'asc' },
  });
  assertEq(
    footprint.get('public.users')!.scopes,
    3,
    'root + anchor scopes',
  );
});

test('footprint: i18n reads record the shadow table columns', () => {
  const footprint: Footprint = new Map();
  compileFindMany(ctx({ footprint, lang: 'de' }), model('article'), {
    select: { id: true, title: true },
  });
  const shadow = footprint.get('public.article_i18n')!;
  assertEq(
    [...(shadow.columns as Set<string>)].sort(),
    ['article_id', 'lang', 'title'],
    'shadow read-set includes join and rank columns',
  );
});

// ---------------------- include precision (M6) ----------------------

function shape(map: Map<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of map) {
    out[key] = value === null
      ? null
      : (value as { column: string; keys: Set<string> }[])
        .map((p) => ({ column: p.column, keys: [...p.keys].sort() }));
  }
  return out;
}

test('extractLiveEquality: pinned root propagates to hasMany + nested where', () => {
  const result = extractLiveEquality(SCHEMA, model('user'), {
    where: { id: 5 },
    include: { posts: { where: { published: true } } },
  });
  assertEq(shape(result), {
    'public.users': [{ column: 'id', keys: ['n:5'] }],
    'public.posts': [
      { column: 'author_id', keys: ['n:5'] },
      { column: 'published', keys: ['b:true'] },
    ],
  }, 'join key + nested conjunct concatenate on the target');
});

test('extractLiveEquality: belongsTo pins the target PK; a pinned root PK does not', () => {
  assertEq(
    shape(extractLiveEquality(SCHEMA, model('post'), {
      where: { authorId: { in: [3, 4] } },
      include: { author: true },
    })),
    {
      'public.posts': [{ column: 'author_id', keys: ['n:3', 'n:4'] }],
      'public.users': [{ column: 'id', keys: ['n:3', 'n:4'] }],
    },
    'FK pin reaches the target PK',
  );
  assertEq(
    shape(extractLiveEquality(SCHEMA, model('post'), {
      where: { id: 1 },
      include: { author: true },
    })),
    {
      'public.posts': [{ column: 'id', keys: ['n:1'] }],
      'public.users': null,
    },
    'the far value is data-dependent',
  );
});

test('extractLiveEquality: through relations narrow the join table only', () => {
  assertEq(
    shape(extractLiveEquality(SCHEMA, model('post'), {
      where: { id: 1 },
      select: { id: true, tags: { where: { label: 'x' } } },
    })),
    {
      'public.posts': [{ column: 'id', keys: ['n:1'] }],
      'public.post_tags': [{ column: 'post_id', keys: ['n:1'] }],
      'public.tags': [{ column: 'label', keys: ['s:x'] }],
    },
    'near pairs on the join table, nested where on the far target',
  );
});

test('extractLiveEquality: propagation is first-hop only, nested wheres recurse', () => {
  assertEq(
    shape(extractLiveEquality(SCHEMA, model('user'), {
      where: { id: 5 },
      include: { posts: { include: { tags: { where: { label: 'x' } } } } },
    })),
    {
      'public.users': [{ column: 'id', keys: ['n:5'] }],
      'public.posts': [{ column: 'author_id', keys: ['n:5'] }],
      'public.post_tags': null,
      'public.tags': [{ column: 'label', keys: ['s:x'] }],
    },
    'depth-2 join table unconstrained, depth-2 where extracted',
  );
});

test('extractLiveEquality: an embed plus its own _count is one reference, join keys only (B92)', () => {
  // Both read posts through the same join from the same parent rows, so
  // the propagated join key bounds both; neither side's where bounds the
  // other's rows, so the embed's `published` and the count's `views` drop.
  assertEq(
    shape(extractLiveEquality(SCHEMA, model('user'), {
      where: { id: 5 },
      include: {
        posts: { where: { published: true } },
        _count: { select: { posts: { where: { views: 0 } } } },
      },
    })),
    {
      'public.users': [{ column: 'id', keys: ['n:5'] }],
      'public.posts': [{ column: 'author_id', keys: ['n:5'] }],
    },
    'include + its _count: the join key, nothing else',
  );
  assertEq(
    shape(extractLiveEquality(SCHEMA, model('user'), {
      where: { id: 5 },
      select: { id: true, posts: true, _count: true },
    })),
    {
      'public.users': [{ column: 'id', keys: ['n:5'] }],
      'public.posts': [{ column: 'author_id', keys: ['n:5'] }],
    },
    '`_count: true` beside the embed shares the same way',
  );
  // A through relation is not shared: the embed and the count each open
  // their own scope on the join table.
  assertEq(
    shape(extractLiveEquality(SCHEMA, model('post'), {
      where: { id: 1 },
      include: { tags: true, _count: { select: { tags: true } } },
    })),
    {
      'public.posts': [{ column: 'id', keys: ['n:1'] }],
      'public.post_tags': null,
      'public.tags': null,
    },
    'a through embed plus its count stays at the floor',
  );
  // A lone _count still propagates and takes its own where.
  assertEq(
    shape(extractLiveEquality(SCHEMA, model('user'), {
      where: { id: 5 },
      select: {
        id: true,
        _count: { select: { posts: { where: { views: 0 } } } },
      },
    })),
    {
      'public.users': [{ column: 'id', keys: ['n:5'] }],
      'public.posts': [
        { column: 'author_id', keys: ['n:5'] },
        { column: 'views', keys: ['n:0'] },
      ],
    },
    'count reference alone is one reference',
  );
});

test('extractLiveEquality: a decode-family mismatch blocks propagation', () => {
  const metadata = structuredClone(METADATA);
  // An int8 FK onto the int4 users.id: canonical forms would still agree
  // numerically, but the families differ ⇒ conservative no-propagation.
  metadata.models.post.columns.authorId.decode = 'bigint';
  const schema = schemaFor(metadata);
  assertEq(
    shape(extractLiveEquality(schema, schema.models.post, {
      where: { authorId: 3 },
      include: { author: true },
    })),
    {
      'public.posts': [{ column: 'author_id', keys: ['n:3'] }],
      'public.users': null,
    },
    'mismatched families stay at the floor',
  );
});

test('extractLiveEquality: unpinned root and no where give nulls', () => {
  assertEq(
    shape(extractLiveEquality(SCHEMA, model('user'), {
      where: { name: { contains: 'a' } },
      include: { posts: true },
    })),
    { 'public.users': null, 'public.posts': null },
    'nothing extractable anywhere',
  );
});

// ---------------------- dynamic membership (M7) ----------------------

test('extractMembership: direct hops key on the parent rows, skipping NULL joins', () => {
  const plan: RowPlan = {
    props: {
      id: { kind: 'value', alias: 'id', decode: undefined },
      __i1: { kind: 'value', alias: '__i1', decode: undefined },
      posts: {
        kind: 'row',
        alias: 'posts',
        many: true,
        row: { props: {}, customs: [], internals: [] },
      },
    },
    customs: [],
    internals: ['__i1'],
    membership: [{
      table: 'public.posts',
      column: model('post').meta.columns.authorId,
      alias: '__i1',
      list: false,
      path: 'posts',
    }],
  };
  const sets = extractMembership(plan, [
    { id: 1, __i1: 1, posts: [] },
    { id: 2, __i1: '2', posts: [] }, // JSON-transported text still keys
    { id: 3, __i1: null, posts: [] }, // NULL never joins
  ]);
  assertEq(
    [...sets.get('public.posts')![0].keys!].sort(),
    ['n:1', 'n:2'],
    'parent keys normalized against the child column',
  );
  assertEq(sets.get('public.posts')![0].column, 'author_id', 'db column');
  const doubt = extractMembership(plan, [{ id: 1, __i1: 'abc', posts: [] }]);
  assertEq(doubt.get('public.posts')![0].keys, null, 'non-canonical ⇒ doubt');
  assertEq(
    [...extractMembership(plan, []).get('public.posts')![0].keys!],
    [],
    'an empty parent level registers an empty set',
  );
});

test('extractMembership: lists flatten, arms filter by discriminator, nested hops recurse', () => {
  const user = model('user');
  const post = model('post');
  const armPlan = (table: string): RowPlan => ({
    props: {},
    customs: [],
    internals: [],
    membership: [{
      table,
      column: post.meta.columns.authorId,
      alias: 'k',
      list: false,
      path: 'deep',
    }],
  });
  const plan: RowPlan = {
    props: {
      subject: {
        kind: 'row',
        alias: 'subject',
        many: false,
        row: {
          props: {},
          customs: [],
          internals: [],
          arms: {
            user: armPlan('public.a'),
            post: armPlan('public.b'),
            legacy: armPlan('public.b'),
          },
        },
      },
      tags: {
        kind: 'row',
        alias: 'tags',
        many: true,
        row: {
          props: {},
          customs: [],
          internals: [],
          membership: [{
            table: 'public.nested',
            column: user.meta.columns.id,
            alias: 'n',
            list: false,
            path: 'inner',
          }],
        },
      },
    },
    customs: [],
    internals: [],
    membership: [
      {
        table: 'public.users',
        column: user.meta.columns.id,
        alias: 'fk',
        list: false,
        arm: { alias: 'kind', values: ['user'] },
        path: 'subject',
      },
      {
        table: 'public.posts',
        column: post.meta.columns.id,
        alias: 'fk',
        list: false,
        arm: { alias: 'kind', values: ['post', 'legacy'] },
        path: 'subject',
      },
      {
        table: 'public.tags',
        column: user.meta.columns.id,
        alias: 'fars',
        list: true,
        path: 'tags',
      },
    ],
  };
  const sets = extractMembership(plan, [
    {
      kind: 'user',
      fk: 7,
      fars: [1, 2],
      subject: { __arm: 'user', k: 70 },
      tags: [{ n: 100 }],
    },
    {
      kind: 'legacy',
      fk: 8,
      fars: null,
      subject: { __arm: 'legacy', k: 80 },
      tags: [],
    },
    { kind: 'post', fk: 9, fars: [2, null, 3], subject: null, tags: [] },
    { kind: 'other', fk: 10, fars: [], subject: null, tags: [] },
  ]);
  const keys = (table: string) => [...sets.get(table)![0].keys!].sort();
  assertEq(keys('public.users'), ['n:7'], 'user arm rows only');
  assertEq(keys('public.posts'), ['n:8', 'n:9'], 'two disc values, one arm');
  assertEq(
    keys('public.tags'),
    ['n:1', 'n:2', 'n:3'],
    'lists flatten, no null',
  );
  assertEq(keys('public.nested'), ['n:100'], 'nested level uses nested rows');
  assertEq(keys('public.a'), ['n:70'], 'arm plans recurse per arm');
  assertEq(keys('public.b'), ['n:80'], 'the legacy child fed the shared arm');
});

test('membershipSignature: order-free, column-scoped', () => {
  const a = membershipSignature([
    { column: 'x', keys: new Set(['n:2', 'n:1']) },
    { column: 'y', keys: new Set(['s:a']) },
  ]);
  const b = membershipSignature([
    { column: 'x', keys: new Set(['n:1', 'n:2']) },
    { column: 'y', keys: new Set(['s:a']) },
  ]);
  assertEq(a, b, 'set order is irrelevant');
  assertEq(a, 'x=n:1,n:2;y=s:a', 'canonical text');
});

test('levelReadsShadow: where (nested), orderBy and distinct over translated props', () => {
  const article = model('article');
  assertEq(levelReadsShadow(article, {}), false, 'nothing');
  assertEq(
    levelReadsShadow(article, { where: { slug: 'x' } }),
    false,
    'untranslated where',
  );
  assertEq(
    levelReadsShadow(article, { where: { title: 'x' } }),
    true,
    'translated where',
  );
  assertEq(
    levelReadsShadow(article, {
      where: { OR: [{ slug: 'x' }, { NOT: { title: 'y' } }] },
    }),
    true,
    'nested logical',
  );
  assertEq(
    levelReadsShadow(article, { where: { AND: { slug: 'x' } } }),
    false,
    'object-form AND without shadow',
  );
  assertEq(
    levelReadsShadow(article, { where: { title: undefined, slug: 'x' } }),
    false,
    'an undefined entry is no read',
  );
  assertEq(
    levelReadsShadow(article, { orderBy: { title: 'asc' } }),
    true,
    'orderBy',
  );
  assertEq(
    levelReadsShadow(article, { distinct: ['title'] }),
    true,
    'distinct',
  );
  assertEq(
    levelReadsShadow(model('user'), { where: { name: 'x' } }),
    false,
    'untranslated model never reads a shadow',
  );
});

test('compile: membership injects join keys as internals and emits sources', () => {
  const live = ctx({ membership: true });
  const users = compileFindOne(live, model('user'), {
    where: { id: 1 },
    select: { email: true, posts: { select: { title: true, author: true } } },
  });
  const root = users.plan;
  const [source] = root.membership!;
  assertEq(source.table, 'public.posts', 'hasMany registers the target');
  assertEq(source.column.column, 'author_id', 'on the far FK');
  assert(source.alias.startsWith('__i'), 'the parent PK rides as an internal');
  assertEq(root.internals, [source.alias], 'stripped after resolvers');
  const posts = (root.props.posts as { row: RowPlan }).row;
  const [back] = posts.membership!;
  assertEq(back.table, 'public.users', 'belongsTo registers the target');
  assertEq(back.column.column, 'id', 'on the target PK');
  assertEq(back.path, 'author', 'hop path');
  assert(back.alias.startsWith('__i'), 'the FK rides as an internal');
  // Same selection with the FK selected: no injection, alias reuse.
  const explicit = compileFindOne(live, model('post'), {
    select: { authorId: true, author: true },
  });
  assertEq(explicit.plan.membership![0].alias, 'authorId', 'reused prop');
  assertEq(explicit.plan.internals, [], 'nothing injected');
  // Without the flag nothing changes.
  const plain = compileFindOne(ctx(), model('user'), {
    include: { posts: true },
  });
  assertEq(plain.plan.membership, undefined, 'plain compiles carry no sources');
});

test("compile: through hops project the join rows' far set per parent", () => {
  const live = ctx({ membership: true });
  const compiled = compileFindOne(live, model('post'), {
    select: { id: true, tags: { where: { label: 'x' } } },
  });
  const [near, far] = compiled.plan.membership!;
  assertEq(near.table, 'public.post_tags', 'join table narrows on near');
  assertEq(near.column.column, 'post_id', 'the near column');
  assertEq(near.alias, 'id', 'parent PK already selected');
  assertEq(far.table, 'public.tags', 'far target');
  assertEq(far.column.column, 'id', 'on the target join column');
  assertEq(far.list, true, 'a list of far values');
  const { text } = render(compiled.statement);
  assert(
    text.includes(
      `left join lateral (select jsonb_agg("t4"."tag_id") as v from "public"."post_tags" as "t4" where "t0"."id" = "t4"."post_id") as "m5" on true`,
    ),
    `far-set lateral over the join table alone:\n${text}`,
  );
  assertEq(compiled.plan.internals, [far.alias], 'the far set is internal');
});

test('compile: polymorphic hops key each arm from the discriminator', () => {
  const live = ctx({ membership: true });
  const compiled = compileFindOne(live, model('note'), {
    select: { id: true, subject: true },
  });
  const sources = compiled.plan.membership!;
  assertEq(sources.length, 2, 'one source per arm table');
  const [users, posts] = sources;
  assertEq(users.table, 'public.users', 'user arm');
  assertEq(users.arm!.values, ['user'], 'user disc values');
  assertEq(posts.table, 'public.posts', 'post arm');
  assertEq(posts.arm!.values, ['post', 'legacy'], 'two values share an arm');
  assertEq(users.arm!.alias, posts.arm!.alias, 'one discriminator alias');
  assertEq(
    compiled.plan.internals.sort(),
    [users.alias, users.arm!.alias].sort(),
    'FK + discriminator ride as internals',
  );
});

test('compile: i18n shadow source unless the level filters on the shadow', () => {
  const live = ctx({ membership: true });
  const clean = compileFindOne(live, model('article'), {
    select: { title: true },
    where: { slug: 'x' },
  });
  const [shadow] = clean.plan.membership!;
  assertEq(shadow.table, 'public.article_i18n', 'the shadow table');
  assertEq(shadow.column.column, 'article_id', 'parent FK column');
  assertEq(shadow.column.decode, 'number', 'PK family');
  assertEq(shadow.path, '$i18n', 'path marker');
  const filtered = compileFindOne(ctx({ membership: true }), model('article'), {
    select: { title: true },
    where: { title: 'x' },
  });
  assertEq(filtered.plan.membership, undefined, 'shadow where ⇒ no source');
});

test('compile: pageSize 0 embeds and family mismatches emit no source', () => {
  const live = ctx({ membership: true });
  const empty = compileFindOne(live, model('user'), {
    include: { posts: { pageSize: 0 } },
  });
  assertEq(empty.plan.membership, undefined, 'constant [] reads nothing');
  const mismatch: CosmoMetadata = structuredClone(METADATA);
  (mismatch.models.post.columns.authorId as { decode: string }).decode =
    'bigint';
  const schema = schemaFor(mismatch);
  const compiled = compileFindOne(
    ctx({ membership: true, schema }),
    schema.models.user,
    { include: { posts: true } },
  );
  assertEq(compiled.plan.membership, undefined, 'int8 FK onto int4 PK');
  // A through hop whose far pair mismatches keeps the join-table source.
  const farMismatch: CosmoMetadata = structuredClone(METADATA);
  (farMismatch.models.postTag.columns.tagId as { decode: string }).decode =
    'bigint';
  const farSchema = schemaFor(farMismatch);
  const through = compileFindOne(
    ctx({ membership: true, schema: farSchema }),
    farSchema.models.post,
    { include: { tags: true } },
  );
  assertEq(
    through.plan.membership!.map((source) => source.table),
    ['public.post_tags'],
    'near source only',
  );
});

test("compile: a resolver's relation dep is a hop too", () => {
  const withDep: CosmoMetadata = structuredClone(METADATA);
  (withDep.models.user.columns as Record<string, ColumnMeta>).postCount = {
    column: 'post_count',
    pgType: 'integer',
    decode: 'number',
    nullable: false,
    auto: false,
    generated: false,
    custom: 'app',
  };
  const schema = schemaFor(withDep, {
    user: {
      resolvers: {
        postCount: {
          deps: { posts: { select: { id: true } } },
          resolve: (rows: unknown[]) => rows.map(() => 0),
        },
      },
    },
  });
  const compiled = compileFindOne(
    ctx({ membership: true, schema }),
    schema.models.user,
    { select: { postCount: true } },
  );
  const [source] = compiled.plan.membership!;
  assertEq(source.table, 'public.posts', 'the dep relation registers');
  assertEq(source.path, 'posts', 'named after the dep');
  const depAlias = Object.keys(compiled.plan.props).find((key) =>
    compiled.plan.props[key].kind === 'row'
  )!;
  assert(depAlias.startsWith('__i'), 'the dep rows ride an internal alias');
  const keys = extractMembership(compiled.plan, [
    { [source.alias]: 4, [depAlias]: [] },
  ]);
  assertEq([...keys.get('public.posts')![0].keys!], ['n:4'], 'keys extract');
});

// ---------------------- count sets (specs/pagination.md "Count reuse") -----

function countSets(footprint: Footprint) {
  return [...footprint].map(([key, entry]) => [key, {
    counted: entry.counted,
    count: entry.count === 'all' ? 'all' : [...entry.count].sort(),
  }]);
}

test('footprint: projection, ordering and includes are count-neutral regions', () => {
  const footprint: Footprint = new Map();
  compileLiveList(ctx({ footprint }), model('user'), {
    select: { id: true, name: true, posts: { select: { title: true } } },
    where: { email: 'a@x.com' },
    orderBy: { age: 'asc' },
    pageSize: 10,
  });
  assertEq(countSets(footprint), [
    // `id`/`name` (projection) and `age` (ordering) are read but cannot
    // move the count; `email` filters.
    ['public.users', { counted: true, count: ['email'] }],
    // Read only through the include lateral: no change here moves the
    // users count, inserts and deletes included.
    ['public.posts', { counted: false, count: [] }],
  ], 'list footprint');
  const counts: Footprint = new Map();
  compileLiveList(ctx({ footprint: counts }), model('user'), {
    select: { id: true, _count: { select: { posts: true } } },
    orderBy: { posts: { _count: 'desc' } },
    pageSize: 10,
  });
  assertEq(countSets(counts), [
    // No where: only inserts and deletes on users move the count.
    ['public.users', { counted: true, count: [] }],
    ['public.posts', { counted: false, count: [] }],
  ], '_count projection and relation ordering are neutral too');
});

test('footprint: relation filters and distinct keep their tables counted', () => {
  const footprint: Footprint = new Map();
  compileLiveList(ctx({ footprint }), model('user'), {
    where: { posts: { some: { published: true } } },
    distinct: ['name'],
    pageSize: 10,
  });
  assertEq(countSets(footprint), [
    // `id` is the join key the relation predicate reads; `name` decides
    // which rows survive DISTINCT ON.
    ['public.users', { counted: true, count: ['id', 'name'] }],
    // The predicate's subquery: join key, soft-delete guard, the filter.
    ['public.posts', {
      counted: true,
      count: ['author_id', 'deleted_at', 'published'],
    }],
  ], 'where-side tables');
});

test('footprint: groupBy counts by/where/having, not aggregate arguments', () => {
  const footprint: Footprint = new Map();
  compileGroupByLive(ctx({ footprint }), model('post'), {
    by: ['authorId'],
    _sum: { views: true },
    where: { published: true },
    having: { _count: { _all: { gt: 1 } } },
    orderBy: { _sum: { views: 'desc' } },
    pageSize: 5,
  });
  assertEq(countSets(footprint), [
    ['public.posts', {
      counted: true,
      count: ['author_id', 'deleted_at', 'published'],
    }],
  ], 'views only feeds sum()');
});

test('footprint: a relation _count filter reads the counted table like some', () => {
  const footprint: Footprint = new Map();
  compileLiveList(ctx({ footprint }), model('user'), {
    where: { posts: { _count: { gte: 1 } } },
    pageSize: 10,
  });
  assertEq(countSets(footprint), [
    ['public.users', { counted: true, count: ['id'] }],
    // The count subquery: join key and soft-delete guard, both counted —
    // a post appearing or vanishing moves the parent in or out.
    ['public.posts', { counted: true, count: ['author_id', 'deleted_at'] }],
  ], 'count filter tables');
});

// ---------------------- canonical keys (B106) ----------------------
//
// specs/subscription-index.md "Canonical keys": a query value's key is the
// key of the text Postgres prints for the stored value it equals, and the
// wire value's `normalizeEq` key is unchanged.

const typed = (pgType: string, decode: string, extra = {}): ColumnMeta =>
  ({
    column: 'c',
    pgType,
    decode,
    nullable: true,
    auto: false,
    generated: false,
    ...extra,
  }) as ColumnMeta;

test('queryEqKey: each query value meets the text Postgres streams', () => {
  const rows: [ColumnMeta, unknown, string][] = [
    // bpchar pads to the declared width.
    [typed('character(4)', 'string'), 'ab', 'ab  '],
    [typed('character(4)', 'string'), 'ab   ', 'ab  '],
    [typed('character(2)', 'string'), 'US', 'US'],
    [typed('character(3)', 'string'), 'é', 'é  '],
    // Times render as Postgres prints them.
    [typed('time without time zone', 'time'), '12:00', '12:00:00'],
    [typed('time without time zone', 'time'), '12:00:00.000', '12:00:00'],
    [typed('time without time zone', 'time'), '9:05:07.250', '09:05:07.25'],
    [typed('time(3) without time zone', 'time'), '24:00', '24:00:00'],
    [typed('time with time zone', 'time'), '12:00+00', '12:00:00+00'],
    [typed('time with time zone', 'time'), '12:00Z', '12:00:00+00'],
    [typed('time with time zone', 'time'), '12:00-00:00', '12:00:00+00'],
    [typed('time with time zone', 'time'), '12:00:01+0530', '12:00:01+05:30'],
    [typed('time with time zone', 'time'), '12:00-05:00', '12:00:00-05'],
    [
      typed('time with time zone', 'time'),
      '12:00+00:00:30',
      '12:00:00+00:00:30',
    ],
    // uuids render canonical.
    [
      typed('uuid', 'uuid'),
      'A0EEBC999C0B4EF8BB6D6BB9BD380A11',
      'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
    ],
    [
      typed('uuid', 'uuid'),
      '{a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11}',
      'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
    ],
    [
      typed('uuid', 'uuid'),
      'a0ee-bc99-9c0b-4ef8-bb6d-6bb9-bd38-0a11',
      'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
    ],
  ];
  for (const [column, query, wire] of rows) {
    const label = `${column.pgType} ${JSON.stringify(query)}`;
    const key = queryEqKey(column, query);
    assert(key !== undefined, `${label}: pins`);
    assertEq(key, normalizeEq(column, wire), `${label} meets ${wire}`);
  }
  // A value longer than the column after stripping keys as-is: no stored
  // value can equal it.
  assertEq(
    queryEqKey(typed('character(2)', 'string'), 'abc'),
    's:abc',
    'too long',
  );
  assertEq(queryEqKey(typed('uuid', 'uuid'), null), '\0null', 'NULL');
  // Families outside the table keep today's keys.
  for (
    const [column, value] of [
      [typed('text', 'string'), 'Ab'],
      [typed('character varying(10)', 'string'), 'ab '],
      [typed('integer', 'number'), 5],
      [typed('double precision', 'number'), -0],
      [typed('timestamp with time zone', 'date'), new Date(0)],
      [typed('date', 'date'), '2026-01-01'],
    ] as [ColumnMeta, unknown][]
  ) {
    assertEq(
      queryEqKey(column, value),
      normalizeEq(column, value),
      column.pgType,
    );
  }
});

test('queryEqKey: no pin where no rendering is sound', () => {
  const doubts: [ColumnMeta, unknown, string][] = [
    [typed('real', 'number'), 0.1000000001, 'float4 rounds on the server'],
    [typed('real', 'number'), 16777217, 'past float4 precision'],
    [
      typed('timestamp without time zone', 'date'),
      new Date(0),
      'naive timestamp',
    ],
    [
      typed('timestamp(3) without time zone', 'date'),
      new Date(0),
      'naive timestamp with a precision',
    ],
    [typed('bpchar', 'string'), 'ab', 'bare bpchar'],
    [
      typed('text', 'string', { nondeterministic: true }),
      'Ab',
      'nondeterministic collation',
    ],
    [typed('character(4)', 'string'), 4, 'not a string'],
    [typed('time with time zone', 'time'), 4, 'timetz not a string'],
    [typed('time without time zone', 'time'), '1200', 'compact time'],
    [typed('time without time zone', 'time'), '12:00 PM', 'meridiem'],
    [typed('time without time zone', 'time'), 'allballs', 'allballs'],
    [typed('time without time zone', 'time'), '12:00:00.1234567', '7 digits'],
    [typed('time without time zone', 'time'), '12:60', 'minute 60'],
    [typed('time without time zone', 'time'), '12:00:60', 'second 60'],
    [typed('time without time zone', 'time'), '25:00', 'hour 25'],
    [typed('time without time zone', 'time'), '24:00:01', 'past 24:00'],
    [typed('time without time zone', 'time'), 1200, 'a number'],
    [typed('time with time zone', 'time'), '12:00', 'no offset'],
    [typed('time with time zone', 'time'), '12:00+5', 'one-digit offset'],
    [typed('time with time zone', 'time'), 'x+00', 'bad time'],
    [typed('uuid', 'uuid'), 'not-a-uuid', 'not 32 hex digits'],
    [typed('uuid', 'uuid'), 42, 'a number'],
  ];
  for (const [column, value, label] of doubts) {
    assertEq(queryEqKey(column, value), undefined, label);
  }
});

test('extractEquality: a domain renders through its base type', () => {
  const metadata = {
    ...METADATA,
    models: {
      ...METADATA.models,
      tag: {
        ...METADATA.models.tag,
        columns: {
          ...METADATA.models.tag.columns,
          label: {
            ...METADATA.models.tag.columns.label,
            pgType: 'code4',
          },
        },
      },
    },
    enums: {
      ...METADATA.enums,
      code4: {
        kind: 'domain',
        pgName: 'code4',
        schema: 'public',
        baseType: 'short_code',
      },
      short_code: {
        kind: 'domain',
        pgName: 'short_code',
        schema: 'public',
        baseType: 'character(4)',
      },
    },
  } as unknown as CosmoMetadata;
  const schema = schemaFor(metadata);
  assertEq(
    [...extractEquality(schema.models.tag, { label: 'ab' }, schema)![0].keys],
    ['s:ab  '],
    'a domain over a domain over character(4) pads',
  );
  assertEq(
    [...extractEquality(schema.models.tag, { label: 'ab' })![0].keys],
    ['s:ab'],
    'without the schema, the recorded type',
  );
});

test('extractLiveEquality: propagation renders against the far column', () => {
  // A number pin propagates onto a `real` far key: no sound key there.
  const metadata = {
    ...METADATA,
    models: {
      ...METADATA.models,
      post: {
        ...METADATA.models.post,
        columns: {
          ...METADATA.models.post.columns,
          authorId: {
            ...METADATA.models.post.columns.authorId,
            pgType: 'real',
          },
        },
      },
    },
  } as unknown as CosmoMetadata;
  const schema = schemaFor(metadata);
  const equality = extractLiveEquality(schema, schema.models.user, {
    where: { id: 1 },
    include: { posts: true },
  });
  assertEq(equality.get('public.posts'), null, 'no propagated pin');
  assertEq(
    [...equality.get('public.users')![0].keys],
    ['n:1'],
    'the root keeps its own',
  );
});

test('extractMembership: nondeterministic and naive join keys are doubt', () => {
  for (
    const column of [
      typed('text', 'string', { nondeterministic: true, column: 'k' }),
      typed('timestamp without time zone', 'date', { column: 'k' }),
    ]
  ) {
    const plan: RowPlan = {
      props: { __i1: { kind: 'value', alias: '__i1', decode: undefined } },
      customs: [],
      internals: ['__i1'],
      membership: [{
        table: 'public.children',
        column,
        alias: '__i1',
        list: false,
        path: 'children',
      }],
    };
    assertEq(
      extractMembership(plan, [{ __i1: 'Ab' }]).get('public.children')![0]
        .keys,
      null,
      column.pgType,
    );
  }
});
