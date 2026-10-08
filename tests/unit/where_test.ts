// WHERE compiler unit suite: pins the exact SQL text + parameter list each
// filter shape produces (src/client/where.ts). Rendering goes through the
// driver's own serializer (tests/unit/util.ts#render), so a pin here is the
// statement the wire would carry.
import { test } from '../runtime.ts';
import {
  assert,
  assertEq,
  assertSql,
  assertThrowsMessage,
  ctx,
  model,
  render,
  sql,
} from './util.ts';
import {
  arrayLiteral,
  compileFieldCondition,
  compileValueCondition,
  compileWhere,
  jsonElement,
  rangeLiteral,
  tsQuery,
} from '../../src/client/where.ts';
import { JsonNull } from '../../src/client/json-null.ts';
import {
  joinFragments,
  jsonObject,
  newScope,
  showValue,
} from '../../src/client/context.ts';
import type { ColumnMeta } from '../../src/types/metadata.ts';
import type { Fragment } from 'postgres';

type Rec = Record<string, unknown>;

function whereSql(modelKey: string, where: Rec): Fragment {
  const c = ctx();
  const scope = newScope(c, model(modelKey));
  const compiled = compileWhere(c, scope, where, ['where']);
  if (compiled === undefined) throw new Error('expected a predicate');
  return compiled;
}

/** A where that folds to TRUE: no clause at all (the caller skips it). */
function assertNoClause(modelKey: string, where: Rec, label: string): void {
  const c = ctx();
  const compiled = compileWhere(c, newScope(c, model(modelKey)), where, [
    'where',
  ]);
  if (compiled !== undefined) throw new Error(`${label}: expected no clause`);
}

test('where: text orders by the column collation (B116)', () => {
  assertSql(
    whereSql('user', { name: { gte: 'm', lt: { $ref: 'email' } } }),
    '"t0"."name" >= $1 and "t0"."name" < "t0"."email"',
    ['m'],
    'a value and a column',
  );
  assertThrowsMessage(
    () => whereSql('user', { name: { gt: 5 } }),
    '`where.name.gt` expects a string, got 5',
    'a number is refused',
  );
});

test('where: a condition that folds to TRUE is the literal true to a caller that needs a clause', () => {
  // `having` and the cursor anchor take a fragment, never "no clause".
  const c = ctx();
  assertSql(
    compileValueCondition(
      c,
      sql`sum("t0"."age")`,
      model('user').meta.columns.age,
      { notIn: [] },
      ['having', '_sum', 'age'],
      'user',
      { refused: '' },
    ),
    'true',
    [],
    'a value condition',
  );
  assertSql(
    compileFieldCondition(
      c,
      newScope(c, model('user')),
      'age',
      { AND: [] },
      ['where', 'age'],
      { refused: '' },
    ),
    'true',
    [],
    'a field condition',
  );
});

test('where: shorthand value means equality', () => {
  assertSql(
    whereSql('user', { name: 'ada' }),
    '"t0"."name" = $1',
    ['ada'],
    'shorthand eq',
  );
});

test('where: null shorthand means IS NULL', () => {
  assertSql(
    whereSql('user', { name: null }),
    '"t0"."name" is null',
    [],
    'null shorthand',
  );
});

test('where: operator objects across families', () => {
  assertSql(
    whereSql('user', {
      age: { gte: 18, lt: 65 },
      name: { contains: 'a_b%c' },
      email: { in: ['a@x.com', 'b@x.com'] },
      active: true,
      role: 'admin',
    }),
    '"t0"."age" >= $1 and "t0"."age" < $2 and "t0"."name" like $3 and ' +
      '"t0"."email" = any($4::text[]) and "t0"."active" = $5 and "t0"."role" = $6',
    [18, 65, '%a\\_b\\%c%', '{"a@x.com","b@x.com"}', true, 'admin'],
    'operator matrix',
  );
});

test('where: LIKE metacharacters are escaped in contains/startsWith/endsWith only', () => {
  assertSql(
    whereSql('user', { name: { startsWith: '50%' } }),
    '"t0"."name" like $1',
    ['50\\%%'],
    'startsWith escapes',
  );
  assertSql(
    whereSql('user', { name: { like: '50%' } }),
    '"t0"."name" like $1',
    ['50%'],
    'raw like does not escape',
  );
  // The case-insensitive three escape too (B166).
  assertSql(
    whereSql('user', {
      name: { iContains: 'a_b', iStartsWith: '50%', iEndsWith: 'x\\' },
    }),
    '"t0"."name" ilike $1 and "t0"."name" ilike $2 and "t0"."name" ilike $3',
    ['%a\\_b%', '50\\%%', '%x\\\\'],
    'iContains / iStartsWith / iEndsWith escape',
  );
  assertSql(
    whereSql('user', {
      name: {
        iContains: { $ref: 'email' },
        iStartsWith: { $ref: 'email' },
        iEndsWith: { $ref: 'email' },
      },
    }),
    'strpos(lower("t0"."name"), lower("t0"."email")) > 0 and ' +
      'starts_with(lower("t0"."name"), lower("t0"."email")) and ' +
      'right(lower("t0"."name"), char_length("t0"."email")) = lower("t0"."email")',
    [],
    'against a column',
  );
  // Case-insensitive equality (B217): escaped, no wildcard around it.
  assertSql(
    whereSql('user', { name: { iEq: '50%_x' } }),
    '"t0"."name" ilike $1',
    ['50\\%\\_x'],
    'iEq escapes',
  );
  assertSql(
    whereSql('user', { name: { iEq: { $ref: 'email' } } }),
    'lower("t0"."name") = lower("t0"."email")',
    [],
    'iEq against a column',
  );
});

test('where: string length delegates to the numeric roster', () => {
  assertSql(
    whereSql('user', { name: { length: { gte: 3, lte: 10 } } }),
    'char_length("t0"."name") >= $1 and char_length("t0"."name") <= $2',
    [3, 10],
    'length',
  );
});

test('where: empty in/notIn short-circuit to constants', () => {
  assertSql(whereSql('user', { age: { in: [] } }), 'false', [], 'empty in');
  assertNoClause('user', { age: { notIn: [] } }, 'empty notIn');
});

test('where: notIn wraps the ANY in a negation', () => {
  assertSql(
    whereSql('user', { age: { notIn: [1, 2] } }),
    'not ("t0"."age" = any($1::integer[]))',
    ['{"1","2"}'],
    'notIn',
  );
});

test('where: logical closers nest and parenthesize', () => {
  assertSql(
    whereSql('user', { OR: [{ name: null }, { NOT: { age: { lte: 30 } } }] }),
    '("t0"."name" is null or not ("t0"."age" <= $1))',
    [30],
    'OR/NOT',
  );
  assertSql(
    whereSql('user', {
      AND: [{ active: true }, { OR: [{ age: 1 }, { age: 2 }] }],
    }),
    '("t0"."active" = $1 and ("t0"."age" = $2 or "t0"."age" = $3))',
    [true, 1, 2],
    'AND over OR',
  );
});

// specs/query-compilation.md "Logical blocks" (B109): boolean algebra with
// `{}` as true. `undefined` from compileWhere is TRUE (no clause).
test('where: logical blocks fold by boolean algebra', () => {
  const clause = (where: Rec) => {
    const c = ctx();
    return compileWhere(c, newScope(c, model('user')), where, ['where']);
  };
  for (
    const [where, label] of [
      [{}, 'where {}'],
      [{ AND: [] }, 'AND []'],
      [{ AND: [{}] }, 'AND [{}]'],
      [{ OR: [{}, { name: 'a' }] }, 'OR with an empty entry'],
      [{ NOT: { OR: [] } }, 'NOT of false'],
      [{ OR: { AND: [] } }, 'OR over one true object'],
    ] as [Rec, string][]
  ) {
    assertEq(clause(where), undefined, label);
  }
  for (
    const [where, label] of [
      [{ OR: [] }, 'OR []'],
      [{ NOT: {} }, 'NOT {}'],
      [{ AND: [{ OR: [] }, { name: 'a' }] }, 'AND absorbs a false'],
      [{ name: 'a', OR: [] }, 'a false entry beside a field'],
      [{ OR: [{ OR: [] }, { NOT: {} }] }, 'OR of falses'],
    ] as [Rec, string][]
  ) {
    assertSql(clause(where)!, 'false', [], label);
  }
  assertSql(
    whereSql('user', { OR: [{ OR: [] }, { name: 'a' }] }),
    '("t0"."name" = $1)',
    ['a'],
    'a false part drops out of an OR',
  );
  assertSql(
    whereSql('user', { AND: [{}, { name: 'a' }] }),
    '("t0"."name" = $1)',
    ['a'],
    'a true part drops out of an AND',
  );
});

// B132: an `undefined` value anywhere a filter is read is refused by path.
// It used to drop the condition, so an unset variable widened the filter to
// every row; `{}` stays the spelling of "no condition".
test('where: an undefined filter value is refused, at any depth', () => {
  // The path runs from the root, so the root model heads the message and a
  // nested condition names its own model beside it (B224).
  const refused = (where: Rec, path: string, owner = 'user') =>
    assertThrowsMessage(
      () => whereSql('user', where),
      `cosmo: user: \`${path}\`${
        owner === 'user' ? '' : ` (on ${owner})`
      } is undefined — a filter refuses an undefined value`,
      path,
    );
  refused({ name: undefined }, 'where.name');
  refused({ name: 'a', age: undefined }, 'where.age');
  refused({ OR: [{ name: undefined }, { name: 'a' }] }, 'where.OR[0].name');
  refused({ OR: [undefined, { name: 'a' }] }, 'where.OR[0]');
  refused({ AND: undefined }, 'where.AND');
  refused({ NOT: undefined }, 'where.NOT');
  refused({ NOT: { name: undefined } }, 'where.NOT.name');
  refused({ name: { equals: undefined } }, 'where.name.equals');
  refused(
    { name: { contains: 'a', startsWith: undefined } },
    'where.name.startsWith',
  );
  refused({ name: { NOT: { eq: undefined } } }, 'where.name.NOT.eq');
  refused({ name: { OR: [undefined] } }, 'where.name.OR[0]');
  refused({ posts: undefined }, 'where.posts');
  refused({ posts: { some: undefined } }, 'where.posts.some');
  refused(
    { posts: { some: { title: undefined } } },
    'where.posts.some.title',
    'post',
  );
  refused({ posts: { _count: { gt: undefined } } }, 'where.posts._count.gt');
  // The query's own `where` is an option, and stays optional.
  assertEq(
    compileWhere(ctx(), newScope(ctx(), model('user')), undefined, ['where']),
    undefined,
    'no where',
  );
});

test('where: a filter nested past the depth cap is refused by name (B136)', () => {
  let where: Rec = { name: 'a' };
  for (let level = 0; level < 200; level++) where = { AND: [where] };
  assertThrowsMessage(
    () => whereSql('user', where),
    'cosmo: user: `where.AND[0].AND[0].AND…` nests deeper than 256 keys',
    'AND nesting',
  );
  let ops: Rec = { eq: 'a' };
  for (let level = 0; level < 300; level++) ops = { NOT: ops };
  assertThrowsMessage(
    () => whereSql('user', { name: ops }),
    'nests deeper than 256 keys',
    'operator NOT nesting',
  );
  let shallow: Rec = { name: 'a' };
  for (let level = 0; level < 100; level++) shallow = { AND: [shallow] };
  whereSql('user', shallow); // 201 segments: under the cap
});

test('where: operator-level logical blocks follow the same algebra', () => {
  assertSql(
    whereSql('user', { name: { OR: [] } }),
    'false',
    [],
    'operator OR []',
  );
  assertSql(
    whereSql('user', { name: { NOT: {} } }),
    'false',
    [],
    'operator NOT {}',
  );
  assertNoClause('user', { name: {} }, 'an empty operator object');
  assertNoClause(
    'user',
    { name: { OR: [{}, { eq: 'a' }] } },
    'operator OR with an empty entry',
  );
  assertSql(
    whereSql('user', { name: { OR: [{ OR: [] }, { eq: 'a' }] } }),
    '("t0"."name" = $1)',
    ['a'],
    'operator OR drops a false part',
  );
  assertSql(
    whereSql('user', { name: { eq: 'a', NOT: { OR: [] } } }),
    '"t0"."name" = $1',
    ['a'],
    'operator NOT of false is true',
  );
  assertSql(
    whereSql('user', { profile: { OR: [] } }),
    'false',
    [],
    'JSON OR []',
  );
  assertSql(
    whereSql('user', { profile: { NOT: {}, isNull: false } }),
    'false',
    [],
    'JSON NOT {}',
  );
  assertNoClause('user', { profile: {} }, 'an empty JSON operator object');
});

test('where: relation filters wrap a false or true inner block', () => {
  assertSql(
    whereSql('user', { posts: { some: { OR: [] } } }),
    'exists (select 1 from "public"."posts" as "t1" where "t0"."id" = "t1"."author_id" and "t1"."deleted_at" is null and false)',
    [],
    'some over OR []',
  );
  assertSql(
    whereSql('user', { posts: { every: { NOT: {} } } }),
    'not exists (select 1 from "public"."posts" as "t1" where "t0"."id" = "t1"."author_id" and "t1"."deleted_at" is null and (false) is not true)',
    [],
    'every over NOT {}',
  );
});

// A refusal inside a relation filter has a path from the query's root, so
// the root model heads it and the related model stands beside (B278): it
// read `post: where.posts.some.views…`, a path post does not have.
test('where: a nested refusal names the root model', () => {
  assertThrowsMessage(
    () => whereSql('user', { posts: { some: { views: { notIn: [1.5] } } } }),
    'cosmo: user: `where.posts.some.views.notIn[0]` (on post) expects',
    'nested',
  );
  assertThrowsMessage(
    () => whereSql('user', { posts: { some: { NOT: [{}] } } }),
    'cosmo: user: `where.posts.some.NOT` (on post) takes one condition object',
    'nested NOT',
  );
});

test('where: NOT takes one object, never an array', () => {
  for (
    const [where, at] of [
      [{ NOT: [{ name: 'a' }, { name: 'b' }] }, 'where.NOT'],
      [{ name: { NOT: [{ eq: 'a' }] } }, 'where.name.NOT'],
      [{ profile: { NOT: [] } }, 'where.profile.NOT'],
    ] as [Rec, string][]
  ) {
    assertThrowsMessage(
      () => whereSql('user', where),
      `\`${at}\` takes one condition object, got an array — for "none of these" write NOT: { OR: [a, b] }`,
      at,
    );
  }
});

test('where: isNull operator in both directions', () => {
  assertSql(
    whereSql('user', { age: { isNull: true } }),
    '"t0"."age" is null',
    [],
    'isNull true',
  );
  assertSql(
    whereSql('user', { age: { isNull: false } }),
    '"t0"."age" is not null',
    [],
    'isNull false',
  );
});

test('where: hasMany some/none become EXISTS with soft-delete applied', () => {
  assertSql(
    whereSql('user', {
      posts: { some: { published: true }, none: { title: 'x' } },
    }),
    'exists (select 1 from "public"."posts" as "t1" where "t0"."id" = "t1"."author_id" and ' +
      '"t1"."deleted_at" is null and "t1"."published" = $1) and ' +
      'not exists (select 1 from "public"."posts" as "t2" where "t0"."id" = "t2"."author_id" and ' +
      '"t2"."deleted_at" is null and "t2"."title" = $2)',
    [true, 'x'],
    'some/none',
  );
});

// A row whose condition is NULL violates it (B267): `is not true`, not
// `not (…)`, which is NULL for that row and so let it satisfy `every`.
test('where: every is NOT EXISTS over the violating rows', () => {
  assertSql(
    whereSql('user', { posts: { every: { published: true } } }),
    'not exists (select 1 from "public"."posts" as "t1" where "t0"."id" = "t1"."author_id" and ' +
      '"t1"."deleted_at" is null and ("t1"."published" = $1) is not true)',
    [true],
    'every',
  );
});

test('where: belongsTo condition and through-relation join geometry', () => {
  assertSql(
    whereSql('post', {
      author: { email: 'a@x.com' },
      tags: { every: { label: 't' } },
    }),
    'exists (select 1 from "public"."users" as "t1" where "t0"."author_id" = "t1"."id" and ' +
      '"t1"."email" = $1) and ' +
      'not exists (select 1 from "public"."post_tags" as "t3" join "public"."tags" as "t2" on ' +
      '"t3"."tag_id" = "t2"."id" where "t0"."id" = "t3"."post_id" and ("t2"."label" = $2) is not true)',
    ['a@x.com', 't'],
    'belongsTo + through',
  );
});

test('where: to-one null means no related row', () => {
  assertSql(
    whereSql('post', { author: null }),
    'not exists (select 1 from "public"."users" as "t1" where "t0"."author_id" = "t1"."id")',
    [],
    'author: null',
  );
});

test('where: scalar-list operators ride as array literals with casts', () => {
  assertSql(
    whereSql('user', { tags: { contains: ['a', 'b'], length: { gt: 1 } } }),
    '"t0"."tags" @> $1::text[] and coalesce(cardinality("t0"."tags"), 0) > $2',
    ['{"a","b"}', 1],
    'scalar list',
  );
});

test('where: json object filter drills with -> and compares as text', () => {
  // The key's equality also compiles to containment on the column, which a
  // GIN index serves (B235).
  assertSql(
    whereSql('user', {
      profile: {
        where: { filter: { key: 'theme', condition: { eq: 'dark' } } },
      },
    }),
    '("t0"."profile")::jsonb @> $1::jsonb and ' +
      'case when jsonb_typeof(("t0"."profile")::jsonb -> $2::text) = \'string\' ' +
      'then ("t0"."profile")::jsonb -> $3::text #>> \'{}\' end = $4',
    [{ theme: 'dark' }, 'theme', 'theme', 'dark'],
    'json key filter',
  );
});

test('where: json numeric leaf casts through ::numeric', () => {
  assertSql(
    whereSql('user', { profile: { where: { gt: 5 } } }),
    'case when jsonb_typeof(("t0"."profile")::jsonb) = \'number\' ' +
      'then (("t0"."profile")::jsonb #>> \'{}\')::numeric end > $1',
    [5],
    'json number',
  );
});

test('where: a json leaf compares only the type it names (B235)', () => {
  const key = (condition: unknown, as?: string) =>
    render(
      whereSql('user', {
        profile: {
          where: { filter: { key: 'k', condition, ...(as ? { as } : {}) } },
        },
      }),
    );
  // The boolean shorthand: containment, then the type-checked leaf.
  const flag = key(true);
  assertEq(
    flag.text,
    '("t0"."profile")::jsonb @> $1::jsonb and ' +
      'case when jsonb_typeof(("t0"."profile")::jsonb -> $2::text) = \'boolean\' ' +
      'then (("t0"."profile")::jsonb -> $3::text #>> \'{}\')::boolean end = $4',
    'boolean shorthand',
  );
  assertEq(flag.params[0], { k: true }, 'the key document');
  // A number equality with a bound beside it: containment of the equality.
  const n = key({ eq: 5, lt: 9 });
  assert(
    n.text.startsWith('("t0"."profile")::jsonb @> $1::jsonb and ') &&
      n.text.includes("= 'number'"),
    `number: ${n.text}`,
  );
  assertEq(n.params[0], { k: 5 }, 'number document');
  // No equality, no containment.
  assert(!key({ gt: 1 }).text.includes('@>'), 'a range has none');
  // Under a NOT the leaf is NULL where the key is missing and containment
  // FALSE, so negating them disagrees: there is none.
  const negated = render(
    whereSql('user', {
      NOT: {
        profile: { where: { filter: { key: 'k', condition: true } } },
      },
    }),
  ).text;
  assert(!negated.includes('@>'), `negated: ${negated}`);
  const jsonNot = render(
    whereSql('user', {
      profile: {
        NOT: { where: { filter: { key: 'k', condition: true } } },
      },
    }),
  ).text;
  assert(!jsonNot.includes('@>'), `json NOT: ${jsonNot}`);
  // A key below the first level has no column document to contain it.
  const deep = render(
    whereSql('user', {
      profile: {
        where: {
          filter: {
            key: 'a',
            condition: { filter: { key: 'b', condition: { eq: 1 } } },
          },
        },
      },
    }),
  ).text;
  assert(!deep.includes('@>'), `nested: ${deep}`);
});

test('where: json array mode via length and containment', () => {
  assertSql(
    whereSql('user', {
      profile: { where: { contains: [1], length: { gte: 2 } } },
    }),
    '("t0"."profile")::jsonb @> $1::jsonb and case when jsonb_typeof(("t0"."profile")::jsonb) = \'array\' then jsonb_array_length(("t0"."profile")::jsonb) end >= $2',
    [[1], 2],
    'json array',
  );
});

// B265: a set or array function on another JSON type is `22023` for the
// whole query, so each is guarded by the type; a `length` alone reads a
// string's length too; `neq` compares only the mode's type; and `isNull`
// tests the key — missing or JSON `null` — not the typed leaf.
test('where: json conditions on a row holding another type (B265)', () => {
  const doc = '("t0"."profile")::jsonb';
  const key = (n = 1) => `${doc} -> $${n}::text`;
  assertSql(
    whereSql('user', {
      profile: {
        where: { filter: { key: 'title', condition: { length: { gt: 3 } } } },
      },
    }),
    `case jsonb_typeof(${key()}) when 'array' then jsonb_array_length(${
      key(2)
    }) when 'string' then char_length(${key(3)} #>> '{}') end > $4`,
    ['title', 'title', 'title', 3],
    'length alone reads either',
  );
  assertSql(
    whereSql('user', {
      profile: { as: 'array', where: { length: { gt: 3 } } },
    }),
    `case when jsonb_typeof(${doc}) = 'array' then jsonb_array_length(${doc}) end > $1`,
    [3],
    'an explicit array length',
  );
  assertSql(
    whereSql('user', { profile: { where: { keys: { contains: ['a'] } } } }),
    `case when jsonb_typeof(${doc}) = 'object' then array(select jsonb_object_keys(${doc})) end @> $1::text[]`,
    ['{"a"}'],
    'keys',
  );
  assertSql(
    whereSql('user', { profile: { as: 'object', where: { neq: { a: 1 } } } }),
    `jsonb_typeof(${doc}) = 'object' and ${doc} <> $1::jsonb`,
    [{ a: 1 }],
    'neq',
  );
  for (
    const [isNull, sql] of [
      [true, `coalesce(jsonb_typeof(${key()}), 'null') = 'null'`],
      [false, `jsonb_typeof(${key()}) <> 'null'`],
    ] as const
  ) {
    assertSql(
      whereSql('user', {
        profile: {
          where: { filter: { key: 'votes', condition: { isNull } } },
        },
      }),
      sql,
      ['votes'],
      `isNull ${isNull}`,
    );
  }
});

test('where: json isNull tests the column itself', () => {
  assertSql(
    whereSql('user', { profile: { isNull: true } }),
    '"t0"."profile" is null',
    [],
    'json isNull',
  );
});

// ---------------------- family rosters via compileValueCondition ----------

const GEOMETRY_COLUMN: ColumnMeta = {
  column: 'geom',
  pgType: 'geometry(Point,4326)',
  decode: 'geometry',
  nullable: false,
  auto: false,
  generated: false,
  srid: 4326,
};

test('where: geometry operators build PostGIS calls with SRID anchoring', () => {
  const c = ctx();
  const point = { type: 'Point', coordinates: [1, 2] };
  assertSql(
    compileValueCondition(
      c,
      sql`"g"."geom"`,
      GEOMETRY_COLUMN,
      {
        within: point,
      },
      ['c'],
      'place',
      { refused: '' },
    ),
    'ST_Within("g"."geom", ST_SetSRID(ST_GeomFromGeoJSON($1), $2))',
    ['{"type":"Point","coordinates":[1,2]}', 4326],
    'within',
  );
  assertSql(
    compileValueCondition(
      c,
      sql`"g"."geom"`,
      GEOMETRY_COLUMN,
      {
        dWithin: { from: { ...point, srid: 3857 }, distance: 100 },
      },
      ['c'],
      'place',
      { refused: '' },
    ),
    'ST_DWithin("g"."geom", ST_SetSRID(ST_GeomFromGeoJSON($1), $2), $3)',
    ['{"type":"Point","coordinates":[1,2]}', 3857, 100],
    'dWithin with explicit srid',
  );
});

const RANGE_COLUMN: ColumnMeta = {
  column: 'span',
  pgType: 'int4range',
  decode: 'range:int4',
  nullable: false,
  auto: false,
  generated: false,
};

test('where: range operators render range literals with casts', () => {
  const c = ctx();
  assertSql(
    compileValueCondition(
      c,
      sql`"r"."span"`,
      RANGE_COLUMN,
      {
        overlaps: { lower: 1, upper: 10, bounds: '[)' },
        containsElement: 5,
      },
      ['c'],
      'booking',
      { refused: '' },
    ),
    '"r"."span" && $1::int4range and "r"."span" @> $2::int4',
    ['["1","10")', 5],
    'range ops',
  );
});

const TSVECTOR_COLUMN: ColumnMeta = {
  column: 'search',
  pgType: 'tsvector',
  decode: 'tsvector',
  nullable: false,
  auto: false,
  generated: false,
  config: 'english',
  configs: { de: 'german' },
};

test('where: tsvector query picks the regconfig from lang, then config', () => {
  assertSql(
    compileValueCondition(
      ctx(),
      sql`"d"."search"`,
      TSVECTOR_COLUMN,
      {
        query: 'hello',
      },
      ['c'],
      'doc',
      { refused: '' },
    ),
    '"d"."search" @@ websearch_to_tsquery($1::regconfig, $2)',
    ['english', 'hello'],
    'default config',
  );
  assertSql(
    tsQuery(ctx({ lang: 'de' }), TSVECTOR_COLUMN, 'hallo', ['q']),
    'websearch_to_tsquery($1::regconfig, $2)',
    ['german', 'hallo'],
    'lang-mapped config',
  );
  assertSql(
    tsQuery(
      ctx(),
      {
        ...TSVECTOR_COLUMN,
        config: undefined,
        configs: undefined,
      },
      'x',
      ['q'],
    ),
    'websearch_to_tsquery($1)',
    ['x'],
    'no recorded config',
  );
});

// ---------------------- literal builders ----------------------

test('arrayLiteral: quoting, escaping, NULL, Date and bytes forms', () => {
  const literal = arrayLiteral([
    'plain',
    'has"quote',
    'back\\slash',
    null,
    new Date('2026-01-02T03:04:05.000Z'),
    new Uint8Array([0, 255, 16]),
  ]);
  if (
    literal !==
      '{"plain","has\\"quote","back\\\\slash",NULL,"2026-01-02T03:04:05.000Z","\\\\x00ff10"}'
  ) {
    throw new Error(`unexpected array literal: ${literal}`);
  }
});

test('rangeLiteral: bounds, open ends, empty, and element escaping', () => {
  const cases: [unknown, string][] = [
    [{ lower: 1, upper: 5, bounds: '[)' }, '["1","5")'],
    [{ lower: 1, upper: 5, bounds: '(]' }, '("1","5"]'],
    [{ lower: null, upper: 5, bounds: '[)' }, '[,"5")'],
    [{ lower: 1, upper: null, bounds: '[)' }, '["1",)'],
    [{ empty: true }, 'empty'],
    [
      {
        lower: new Date('2026-01-01T00:00:00.000Z'),
        upper: null,
        bounds: '[)',
      },
      '["2026-01-01T00:00:00.000Z",)',
    ],
    [{ lower: 'a"b', upper: null, bounds: '[)' }, '["a\\"b",)'],
  ];
  for (const [value, expected] of cases) {
    const actual = rangeLiteral(value);
    if (actual !== expected) {
      throw new Error(`rangeLiteral(${JSON.stringify(value)}): ${actual}`);
    }
  }
});

// ---------------------- rejection paths ----------------------

test('where: unknown operator, column, and relation filter throw', () => {
  assertThrowsMessage(
    () => whereSql('user', { age: { almost: 3 } }),
    "unknown operator 'almost'",
    'unknown operator',
  );
  assertThrowsMessage(
    () => whereSql('user', { nope: 1 }),
    'unknown column user.nope',
    'unknown column',
  );
  assertThrowsMessage(
    () => whereSql('user', { posts: { all: {} } }),
    "unknown relation filter 'all'",
    'unknown relation filter',
  );
});

test('where: JSON rejects unknown operators and empty filter conditions', () => {
  assertThrowsMessage(
    () => whereSql('user', { profile: { query: 'x' } }),
    "unknown JSON operator 'query'",
    'unknown json operator',
  );
  // Object mode (inferred from the `in` sample) with no supported operator.
  assertThrowsMessage(
    () => whereSql('user', { profile: { where: { in: [{}] } } }),
    'empty JSON filter condition',
    'empty json filter',
  );
  // An all-empty condition object is vacuous, not an error.
  assertSql(
    whereSql('user', { profile: { where: {} } }),
    'true',
    [],
    'vacuous json filter',
  );
});

test('where: a relation _count is a correlated count compared through the number roster', () => {
  // specs/aggregates.md: the `some` join geometry with count(*) in place of
  // exists; a plain number is equality; the counted relation keeps its
  // soft-delete guard unless the filter's flags say otherwise. The
  // condition sits in the subquery's select list: one SubPlan however many
  // operators (specs/relation-aggregates.md "Compile").
  assertSql(
    whereSql('user', { posts: { _count: { gte: 3 } } }),
    '(select count(*) >= $1 from "public"."posts" as "t1" where "t0"."id" = "t1"."author_id" and ' +
      '"t1"."deleted_at" is null)',
    [3],
    'gte',
  );
  assertSql(
    whereSql('user', { posts: { _count: 2 } }),
    '(select count(*) = $1 from "public"."posts" as "t1" where "t0"."id" = "t1"."author_id" and ' +
      '"t1"."deleted_at" is null)',
    [2],
    'plain number is equality',
  );
  assertSql(
    whereSql('user', {
      posts: {
        _count: { lt: 5, where: { published: true }, withDeleted: true },
        some: { title: 'x' },
      },
    }),
    '(select count(*) < $1 from "public"."posts" as "t1" where "t0"."id" = "t1"."author_id" and ' +
      '"t1"."published" = $2) and ' +
      'exists (select 1 from "public"."posts" as "t2" where "t0"."id" = "t2"."author_id" and ' +
      '"t2"."deleted_at" is null and "t2"."title" = $3)',
    [5, true, 'x'],
    'inner where, withDeleted, beside some',
  );
  assertSql(
    whereSql('post', { tags: { _count: { gt: 0 } } }),
    '(select count(*) > $1 from "public"."post_tags" as "t2" join "public"."tags" as "t1" on ' +
      '"t2"."tag_id" = "t1"."id" where "t0"."id" = "t2"."post_id")',
    [0],
    'through relation',
  );
});

test('where: an operator takes the shape its own compilation needs — B69', () => {
  // The roster handed whatever arrived straight to the helper, so a wrong
  // shape surfaced as a TypeError from inside cosmo with no path in it.
  // These values never reach the database, so this is not the exception
  // specs/errors.md carves out for Postgres to judge.
  const rows: [label: string, where: Rec, expected: string][] = [
    [
      '`in` took a scalar and died in values.map',
      { age: { in: 5 } },
      'cosmo: user: `where.age.in` expects an array, got 5',
    ],
    [
      'so did `notIn`',
      { age: { notIn: 5 } },
      'cosmo: user: `where.age.notIn` expects an array, got 5',
    ],
    [
      '`contains: null` died in replaceAll',
      { name: { contains: null } },
      'cosmo: user: `where.name.contains` expects a string, got null',
    ],
    [
      'and a number did too',
      { name: { startsWith: 5 } },
      'cosmo: user: `where.name.startsWith` expects a string, got 5',
    ],
    [
      'the whole LIKE family reads the same way',
      { name: { iLike: [] } },
      'cosmo: user: `where.name.iLike` expects a string, got an array',
    ],
    [
      'a scalar-list compare takes the list',
      { tags: { eq: 'news' } },
      'cosmo: user: `where.tags.eq` expects an array, got "news"',
    ],
    [
      // Anything but `true` meant "not null", so this filtered the
      // opposite way and returned rows (specs/scalars.md).
      '`isNull` is a boolean, and a truthy string used to invert it',
      { name: { isNull: 'yes' } },
      'cosmo: user: `where.name.isNull` expects true or false, got "yes"',
    ],
    [
      '`$sql` takes the builder, not the SQL',
      { $sql: 'age > 3' },
      'cosmo: user: `$sql` takes a fragment builder — (col, sql) => sql`…` — or { expr, reads }, got "age > 3"',
    ],
  ];
  for (const [label, where, expected] of rows) {
    assertThrowsMessage(() => whereSql('user', where), expected, label);
  }
  // The shapes each operator does take still compile.
  assertSql(
    whereSql('user', {
      age: { in: [1, 2] },
      name: { contains: 'a', isNull: false },
      tags: { eq: ['x'] },
    }),
    '"t0"."age" = any($1::integer[]) and "t0"."name" like $2 and ' +
      '"t0"."name" is not null and "t0"."tags" = $3::text[]',
    ['{"1","2"}', '%a%', '{"x"}'],
    'the accepted shapes are unchanged',
  );
});

// specs/query-compilation.md "Writes": lists are flat (B108).
test('joinFragments: long lists render flat, byte for byte as a fold would', () => {
  const c = ctx();
  const parts = (count: number) =>
    Array.from({ length: count }, (_, index) => c.sql`${index}`);
  const huge = render(joinFragments(c, parts(100_000), ' or '));
  assertEq(huge.params.length, 100_000, '100,000 parameters');
  assert(huge.text.startsWith('$1 or $2 or $3 or '), 'head');
  assert(huge.text.endsWith(' or $99999 or $100000'), 'tail');
  // 33 parts: a full group of 32 and a group of one, joined again.
  assertSql(
    joinFragments(c, parts(33), ', '),
    Array.from({ length: 33 }, (_, index) => `$${index + 1}`).join(', '),
    Array.from({ length: 33 }, (_, index) => index),
    '33 parts',
  );
  assertSql(joinFragments(c, parts(1), ' and '), '$1', [0], 'one part');
  assertThrowsMessage(
    () => joinFragments(c, [], ' and '),
    'joinFragments over an empty list',
    'empty',
  );
});

// B365: Postgres caps a call at 100 arguments, so a row object past 50 keys
// is built in 50-pair calls joined by `||` — the same object.
test('jsonObject: past 50 pairs, chunks joined by ||', () => {
  const c = ctx();
  const pairs = (count: number) =>
    Array.from(
      { length: count },
      (_, index) => c.sql`'k${c.sql.unsafe(String(index))}', ${index}`,
    );
  assertSql(jsonObject(c, []), "'{}'::jsonb", [], 'no pairs');
  const fifty = render(jsonObject(c, pairs(50)));
  assert(
    fifty.text.startsWith('jsonb_build_object(') &&
      !fifty.text.includes('||'),
    'fifty pairs are one call',
  );
  const wide = render(jsonObject(c, pairs(120)));
  assertEq(
    wide.text.match(/jsonb_build_object\(/g)?.length,
    3,
    '120 pairs are three calls',
  );
  assert(
    wide.text.startsWith('(jsonb_build_object(') &&
      wide.text.includes(") || jsonb_build_object('k50', $51"),
    `joined by || at pair 50: ${wide.text.slice(0, 80)}`,
  );
  assertEq(wide.params.length, 120, 'every value bound once');
});

// B377: a refusal echoes a string up to 64 characters, then its length.
test('showValue: a long string is cut, with its length', () => {
  assertEq(showValue('a'.repeat(64)), JSON.stringify('a'.repeat(64)), '64');
  assertEq(
    showValue('a'.repeat(1_000_000)),
    `${JSON.stringify(`${'a'.repeat(64)}…`)} (1000000 characters)`,
    'a megabyte',
  );
});

// B368: a json list's element is its document text — the JsonNull sentinel
// the document `null`, a bare `null` the SQL NULL element.
test('jsonElement: documents, the document null and the SQL NULL', () => {
  assertEq(jsonElement({ a: [1] }, ['docs', 0]), '{"a":[1]}', 'a document');
  assertEq(jsonElement([1, 2], ['docs', 1]), '[1,2]', 'an array document');
  assertEq(jsonElement(JsonNull, ['docs', 2]), 'null', 'the document null');
  assertEq(jsonElement(null, ['docs', 3]), null, 'the SQL NULL');
});
