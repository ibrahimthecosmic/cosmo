// Footprint unit suite (src/client/footprint.ts): the normalizeEq canonical
// forms (parser parity between query parameters and replication-decoded
// values), level-3 equality extraction from a top-level where, and the
// table/column read-sets a subscription compile records.
import { assertEq, ctx, METADATA, model, SCHEMA, schemaFor } from './util.ts';
import {
  extractEquality,
  extractLiveEquality,
  type Footprint,
  normalizeEq,
} from '../../src/client/footprint.ts';
import { compileFindMany } from '../../src/client/compile.ts';
import type { ColumnMeta } from '../../src/types/metadata.ts';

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

Deno.test('normalizeEq: null and undefined', () => {
  assertEq(normalizeEq(column('number'), null), '\u0000null', 'null key');
  assertEq(normalizeEq(column('number'), undefined), undefined, 'undefined');
});

Deno.test('normalizeEq: numeric families parse both sides to one key', () => {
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

Deno.test('normalizeEq: strings, uuids, booleans, enums', () => {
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

Deno.test('normalizeEq: timestamps key by epoch, date columns by day', () => {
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

Deno.test('normalizeEq: families without a canonical form yield undefined', () => {
  assertEq(normalizeEq(column('json'), { a: 1 }), undefined, 'json');
  assertEq(
    normalizeEq(column('geometry'), { type: 'Point' }),
    undefined,
    'geo',
  );
  assertEq(normalizeEq(column('scalarList:string'), ['a']), undefined, 'list');
});

Deno.test('extractEquality: shorthand, eq, in and isNull conjuncts', () => {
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

Deno.test('extractEquality: extra operator keys keep the equality conjunct', () => {
  const predicates = extractEquality(model('user'), {
    age: { eq: 5, lt: 100 },
  });
  assertEq(
    predicates?.map((p) => ({ column: p.column, keys: [...p.keys] })),
    [{ column: 'age', keys: ['n:5'] }],
    'eq survives alongside lt',
  );
});

Deno.test('extractEquality: non-extractable conjuncts are ignored, not fatal', () => {
  const predicates = extractEquality(model('user'), {
    id: 7,
    name: { contains: 'a' }, // not an equality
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

Deno.test('extractEquality: shadow-table props never index the root table', () => {
  const predicates = extractEquality(model('article'), {
    slug: 'a',
    title: 'übersetzt', // lives on article_i18n, not articles
  });
  assertEq(predicates?.map((p) => p.column), ['slug'], 'title skipped');
});

Deno.test('extractEquality: returns null when nothing is extractable', () => {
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

Deno.test('footprint: a compile records tables, columns and scope counts', () => {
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

Deno.test('footprint: a second scope on the same table is counted', () => {
  const footprint: Footprint = new Map();
  // The cursor anchor opens a second scope over the root table.
  compileFindMany(ctx({ footprint }), model('user'), {
    cursor: { id: 5 },
    take: 1,
    orderBy: { id: 'asc' },
  });
  assertEq(footprint.get('public.users')!.scopes, 2, 'root + anchor scope');
});

Deno.test('footprint: i18n reads record the shadow table columns', () => {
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

Deno.test('extractLiveEquality: pinned root propagates to hasMany + nested where', () => {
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

Deno.test('extractLiveEquality: belongsTo pins the target PK; a pinned root PK does not', () => {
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

Deno.test('extractLiveEquality: through relations narrow the join table only', () => {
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

Deno.test('extractLiveEquality: propagation is first-hop only, nested wheres recurse', () => {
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

Deno.test('extractLiveEquality: a second reference to a table drops its conjuncts', () => {
  assertEq(
    shape(extractLiveEquality(SCHEMA, model('user'), {
      where: { id: 5 },
      include: {
        posts: { where: { published: true } },
        _count: { select: { posts: true } },
      },
    })),
    {
      'public.users': [{ column: 'id', keys: ['n:5'] }],
      'public.posts': null,
    },
    'include + _count on one table ⇒ floor',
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

Deno.test('extractLiveEquality: a decode-family mismatch blocks propagation', () => {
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

Deno.test('extractLiveEquality: unpinned root and no where give nulls', () => {
  assertEq(
    shape(extractLiveEquality(SCHEMA, model('user'), {
      where: { name: { contains: 'a' } },
      include: { posts: true },
    })),
    { 'public.users': null, 'public.posts': null },
    'nothing extractable anywhere',
  );
});
