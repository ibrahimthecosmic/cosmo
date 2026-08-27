// Footprint unit suite (src/client/footprint.ts): the normalizeEq canonical
// forms (parser parity between query parameters and replication-decoded
// values), level-3 equality extraction from a top-level where, and the
// table/column read-sets a subscription compile records.
import { assertEq, ctx, model } from './util.ts';
import {
  extractEquality,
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
