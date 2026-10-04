// Relation aggregates unit suite (specs/relation-aggregates.md, backlog
// B102, B103): the SQL each `_avg` / `_sum` / `_min` / `_max` filter, order
// key and projected value compiles to, the refusals, the decode, the
// footprint, the statement cache. Its own
// fixture: a shop lists items (one column of each aggregate family, a
// translated name, soft-deletable) and tags through a join table.
import type { Fragment, Sql } from 'postgres';
import { test } from '../runtime.ts';
import { assert, assertEq, assertSql, ctx, render, schemaFor } from './util.ts';
import { compileWhere } from '../../src/client/where.ts';
import { type Ctx, newScope } from '../../src/client/context.ts';
import { compileFindMany, compileLiveList } from '../../src/client/compile.ts';
import { decodeRow } from '../../src/client/decode.ts';
import {
  compileAggregate,
  compileGroupBy,
  compileGroupByLive,
} from '../../src/client/agg.ts';
import { CosmoError } from '../../src/client/errors.ts';
import {
  extractLiveEquality,
  type Footprint,
} from '../../src/client/footprint.ts';
import type {
  ColumnMeta,
  CosmoMetadata,
  DecodeFamily,
  RelationMeta,
} from '../../src/types/metadata.ts';

type Rec = Record<string, unknown>;

const STALE =
  ' — if the table has it, the metadata artifact is behind: re-run `cosmo generate` (and register any new model in `Models`)';

function col(
  column: string,
  pgType: string,
  decode: DecodeFamily,
  extra: Partial<ColumnMeta> = {},
): ColumnMeta {
  return {
    column,
    pgType,
    decode,
    nullable: true,
    auto: false,
    generated: false,
    ...extra,
  };
}

const hasMany = (target: string, remote: string): RelationMeta => ({
  kind: 'hasMany',
  target,
  pairs: [['id', remote]],
});

const AGG: CosmoMetadata = {
  version: 2,
  generatedBy: 'test',
  sourceHash: 'relation-agg-fixture',
  models: {
    shop: {
      table: 'shops',
      schema: 'public',
      kind: 'table',
      columns: {
        id: col('id', 'integer', 'number', { nullable: false }),
        floor: col('floor', 'numeric(12,2)', 'decimal'),
        rating: col('rating', 'integer', 'number'),
        openedAt: col('opened_at', 'timestamp with time zone', 'date'),
        ownerId: col('owner_id', 'integer', 'number'),
      },
      primaryKey: ['id'],
      uniques: {},
      relations: {
        items: hasMany('item', 'shopId'),
        tags: {
          kind: 'hasManyThrough',
          target: 'tag',
          through: 'shopTag',
          pairs: [['id', 'shopId']],
          targetPairs: [['tagId', 'id']],
        },
        owner: {
          kind: 'belongsTo',
          target: 'shop',
          pairs: [['ownerId', 'id']],
        },
      },
      replicaIdentity: 'default',
    },
    item: {
      table: 'items',
      schema: 'public',
      kind: 'table',
      columns: {
        id: col('id', 'integer', 'number', { nullable: false }),
        shopId: col('shop_id', 'integer', 'number'),
        qty: col('qty', 'integer', 'number'),
        views: col('views', 'bigint', 'bigint'),
        price: col('price', 'numeric(12,2)', 'decimal'),
        name: col('name', 'text', 'string'),
        sku: col('sku', 'text', 'string'),
        addedAt: col('added_at', 'timestamp with time zone', 'date'),
        status: col('status', 'item_status', 'enum:status'),
        lead: col('lead', 'interval', 'interval'),
        token: col('token', 'uuid', 'uuid'),
        meta: col('meta', 'jsonb', 'json'),
        slot: col('slot', 'int4range', 'range:int4'),
        flags: col('flags', 'bit(8)', 'opaque'),
        deletedAt: col('deleted_at', 'timestamp with time zone', 'date'),
        friends: col('', 'integer', 'number', { custom: 'app' }),
        rank: col('', 'integer', 'number', { custom: 'sql' }),
      },
      primaryKey: ['id'],
      uniques: {},
      deletedAt: 'deletedAt',
      relations: {
        shop: { kind: 'belongsTo', target: 'shop', pairs: [['shopId', 'id']] },
      },
      i18n: {
        table: 'item_i18n',
        schema: 'public',
        langColumn: 'lang',
        parentColumn: 'item_id',
        columns: ['name'],
      },
      replicaIdentity: 'default',
    },
    tag: {
      table: 'tags',
      schema: 'public',
      kind: 'table',
      columns: {
        id: col('id', 'integer', 'number', { nullable: false }),
        weight: col('weight', 'integer', 'number'),
      },
      primaryKey: ['id'],
      uniques: {},
      relations: {},
      replicaIdentity: 'default',
    },
    shopTag: {
      table: 'shop_tags',
      schema: 'public',
      kind: 'table',
      columns: {
        shopId: col('shop_id', 'integer', 'number', { nullable: false }),
        tagId: col('tag_id', 'integer', 'number', { nullable: false }),
      },
      primaryKey: ['shopId', 'tagId'],
      uniques: {},
      relations: {},
      replicaIdentity: 'default',
    },
  },
  enums: {
    status: {
      kind: 'enum',
      pgName: 'item_status',
      schema: 'public',
      members: ['new', 'sold'],
    },
  },
};

const SCHEMA = schemaFor(AGG, {
  item: {
    resolvers: { friends: { resolve: (rows) => rows.map(() => 0) } },
    expressions: {
      rank: {
        sql: (sql, _args, col) => (sql as Sql)`${col('qty') as Fragment} * 2`,
      },
    },
  },
});

const aggCtx = (overrides: Partial<Ctx> = {}): Ctx =>
  ctx({ schema: SCHEMA, ...overrides });

const modelOf = (key: string) => SCHEMA.models[key];

function whereSql(where: Rec, modelKey = 'shop', lang?: string): Fragment {
  const c = aggCtx({ lang });
  const compiled = compileWhere(
    c,
    newScope(c, modelOf(modelKey)),
    where,
    ['where'],
  );
  if (compiled === undefined) throw new Error('expected a predicate');
  return compiled;
}

/** A where that folds to TRUE: no clause at all (the caller skips it). */
function assertNoClause(where: Rec, label: string): void {
  const c = aggCtx({});
  const compiled = compileWhere(c, newScope(c, modelOf('shop')), where, [
    'where',
  ]);
  if (compiled !== undefined) throw new Error(`${label}: expected no clause`);
}

function findText(query: Rec, modelKey = 'shop', lang?: string): string {
  return render(
    compileFindMany(aggCtx({ lang }), modelOf(modelKey), {
      select: { id: true },
      ...query,
    }).statement,
  ).text;
}

/** The exact refusal `run` throws: a CosmoError, message and all. */
function refusal(run: () => unknown, message: string, label: string): void {
  try {
    run();
  } catch (error) {
    assert(error instanceof CosmoError, `${label}: not a CosmoError: ${error}`);
    assertEq(error.message, message, label);
    return;
  }
  throw new Error(`${label}: expected a refusal, got none`);
}

const items = (test: string, alias = 't1', extra = '') =>
  `(select ${test} from "public"."items" as "${alias}" where "t0"."id" = "${alias}"."shop_id" and "${alias}"."deleted_at" is null${extra})`;

test('relation aggregates: each block compiles to one subquery per operator object', () => {
  // The condition sits in the select list: `gt` and `lt` read one
  // aggregate, one SubPlan, and an empty relation's NULL stays NULL.
  assertSql(
    whereSql({ items: { _avg: { qty: { gt: 2, lt: 9 } } } }),
    items('avg("t1"."qty")::float8 > $1 and avg("t1"."qty")::float8 < $2'),
    [2, 9],
    'a plain numeric average is float8',
  );
  assertSql(
    whereSql({ items: { _avg: { price: { gte: '1.5' } } } }),
    items('avg("t1"."price") >= $1'),
    ['1.5'],
    'a decimal average is exact',
  );
  assertSql(
    whereSql({ items: { _sum: { views: 3 } } }),
    items('sum("t1"."views") = $1'),
    [3],
    'a bigint sum keeps its width; a number is equality',
  );
  assertSql(
    whereSql({ items: { _sum: { qty: { in: [1, 2] } } } }),
    items('sum("t1"."qty")::float8 = any($1::float8[])'),
    ['{"1","2"}'],
    'in against a float8 sum',
  );
  assertSql(
    whereSql({ items: { _max: { addedAt: new Date(0) } } }),
    items('max("t1"."added_at") = $1::timestamp with time zone'),
    ['1970-01-01T00:00:00.000Z'],
    'a Date shorthand is equality, never spread into an operator object',
  );
  assertSql(
    whereSql({
      items: {
        _max: {
          addedAt: { gt: new Date(0), where: { qty: 1 }, withDeleted: true },
        },
      },
    }),
    '(select max("t1"."added_at") > $1::timestamp with time zone from "public"."items" as "t1" where "t0"."id" = "t1"."shop_id" and "t1"."qty" = $2)',
    ['1970-01-01T00:00:00.000Z', 1],
    'the rows clause: an inner where, withDeleted',
  );
  assertSql(
    whereSql({ items: { _min: { qty: { isNull: true, onlyDeleted: true } } } }),
    '(select min("t1"."qty") is null from "public"."items" as "t1" where "t0"."id" = "t1"."shop_id" and "t1"."deleted_at" is not null)',
    [],
    'isNull: no rows, or none with a value; onlyDeleted',
  );
  assertSql(
    whereSql({ items: { _min: { status: 'new', lead: { gt: '1 day' } } } }),
    items('min("t1"."status") = $1') + ' and ' +
      items('min("t2"."lead") > $2', 't2'),
    ['new', '1 day'],
    'an enum and an interval; two columns, two subqueries',
  );
  assertSql(
    whereSql({ items: { _min: { name: 'x' } } }, 'shop', 'de'),
    '(select min("t1_i18n"."name") = $1 from "public"."items" as "t1" ' +
      'left join lateral (select s.* from "public"."item_i18n" as s where s."item_id" = "t1"."id" ' +
      'order by case when s."lang" = $2 then 0 else 1 end, s."lang" limit 1) as "t1_i18n" on true ' +
      'where "t0"."id" = "t1"."shop_id" and "t1"."deleted_at" is null)',
    ['x', 'de'],
    'a translated column reads through the lang chain',
  );
  assertSql(
    whereSql({ tags: { _sum: { weight: { gt: 1 } } } }),
    '(select sum("t1"."weight")::float8 > $1 from "public"."shop_tags" as "t2" join "public"."tags" as "t1" ' +
      'on "t2"."tag_id" = "t1"."id" where "t0"."id" = "t2"."shop_id")',
    [1],
    "a through relation aggregates the far table's column",
  );
  assertSql(
    whereSql({
      items: {
        _count: { gte: 1 },
        _avg: { qty: { gt: 0 } },
        some: { qty: 1 },
      },
    }),
    items('count(*) >= $1') + ' and ' +
      items('avg("t2"."qty")::float8 > $2', 't2') + ' and ' +
      'exists (select 1 from "public"."items" as "t3" where "t0"."id" = "t3"."shop_id" and "t3"."deleted_at" is null and "t3"."qty" = $3)',
    [1, 0, 1],
    '_count, _avg and some side by side, ANDed',
  );
});

test('relation aggregates: a condition that compares nothing compiles to nothing', () => {
  assertNoClause(
    {
      items: {
        _avg: {},
        _max: { qty: { where: { qty: 1 } } },
        _count: {},
      },
    },
    'an empty block, a rows clause alone, an empty _count',
  );
  assertSql(
    whereSql({ items: { _count: { where: { qty: 1 } }, _min: { qty: 1 } } }),
    items('min("t1"."qty") = $1'),
    [1],
    'only the comparing block renders',
  );
});

test('relation aggregates: a condition that folds to a constant is the constant, with no subquery (B111)', () => {
  // Built around the constant, the subquery's select list had no aggregate
  // left: one row per related row (21000), or NULL for none.
  for (
    const [where, label] of [
      [{ items: { _max: { qty: { in: [] } } } }, '_max in []'],
      [{ items: { _count: { in: [] } } }, '_count in []'],
      [{ items: { _count: { OR: [] } } }, '_count OR []'],
      [{ items: { _sum: { qty: { NOT: {} } } } }, '_sum NOT {}'],
      [{ items: { _avg: { qty: { gt: 1, in: [] } } } }, 'false beside a test'],
      [
        { items: { _min: { qty: { in: [], where: { qty: 1 } } } } },
        'a rows clause beside it',
      ],
    ] as [Rec, string][]
  ) {
    assertSql(whereSql(where), 'false', [], label);
  }
  assertNoClause({ items: { _max: { qty: { notIn: [] } } } }, '_max notIn []');
  assertNoClause({ items: { _count: { AND: [] } } }, '_count AND []');
  assertSql(
    whereSql({ items: { _count: { notIn: [] }, _min: { qty: 1 } } }),
    // The folded block's join was built before its condition folded.
    items('min("t2"."qty") = $1', 't2'),
    [1],
    'a true block drops beside a comparing one',
  );
});

test("relation aggregates: operands are the owner row's; the rows clause sees the related rows", () => {
  assertSql(
    whereSql({ items: { _sum: { qty: { $ref: 'rating' } } } }),
    items('sum("t1"."qty")::float8 = "t0"."rating"'),
    [],
    'the reference shorthand is equality with an owner column',
  );
  assertSql(
    whereSql({
      items: {
        _avg: {
          qty: {
            gt: { $ref: 'owner.rating' },
            where: { qty: { neq: { $outer: 'rating' } } },
          },
        },
      },
    }),
    '(select avg("t1"."qty")::float8 > (select "t2"."rating" from "public"."shops" as "t2" ' +
      'where "t0"."owner_id" = "t2"."id" limit 1) from "public"."items" as "t1" ' +
      'where "t0"."id" = "t1"."shop_id" and "t1"."deleted_at" is null and "t1"."qty" <> "t0"."rating")',
    [],
    "a hop from the owner; the inner where's $outer is the owner",
  );
  assertSql(
    whereSql(
      { shop: { items: { _max: { qty: { gt: { $root: 'qty' } } } } } },
      'item',
    ),
    'exists (select 1 from "public"."shops" as "t1" where "t0"."shop_id" = "t1"."id" and ' +
      '(select max("t2"."qty") > "t0"."qty" from "public"."items" as "t2" ' +
      'where "t1"."id" = "t2"."shop_id" and "t2"."deleted_at" is null))',
    [],
    '$root through a to-one hop: the item the query filters',
  );
});

test('relation aggregates: order keys, in object order, with nulls placement', () => {
  assertEq(
    findText({
      orderBy: {
        items: {
          _max: { addedAt: { dir: 'desc', nulls: 'last' } },
          _count: 'desc',
          _avg: { price: 'asc' },
        },
      },
    }),
    'select "t0"."id" as "id" from "public"."shops" as "t0" order by ' +
      '(select max("t1"."added_at") from "public"."items" as "t1" where "t0"."id" = "t1"."shop_id" and "t1"."deleted_at" is null) desc nulls last, ' +
      '(select count(*) from "public"."items" as "t2" where "t0"."id" = "t2"."shop_id" and "t2"."deleted_at" is null) desc, ' +
      '(select avg("t3"."price") from "public"."items" as "t3" where "t0"."id" = "t3"."shop_id" and "t3"."deleted_at" is null) asc',
    'blocks in key order, beside _count',
  );
  assertEq(
    findText({ orderBy: { items: { _min: { name: 'asc' } } } }, 'shop', 'de'),
    'select "t0"."id" as "id" from "public"."shops" as "t0" order by ' +
      '(select min("t1_i18n"."name") from "public"."items" as "t1" left join lateral ' +
      '(select s.* from "public"."item_i18n" as s where s."item_id" = "t1"."id" ' +
      'order by case when s."lang" = $1 then 0 else 1 end, s."lang" limit 1) as "t1_i18n" on true ' +
      'where "t0"."id" = "t1"."shop_id" and "t1"."deleted_at" is null) asc',
    'a translated order key takes the i18n lateral',
  );
  assertEq(
    findText({
      orderBy: { items: { _max: { qty: undefined, views: 'asc' } } },
    }),
    'select "t0"."id" as "id" from "public"."shops" as "t0" order by ' +
      '(select max("t1"."views") from "public"."items" as "t1" where "t0"."id" = "t1"."shop_id" and "t1"."deleted_at" is null) asc',
    'an undefined column is skipped',
  );
  const paged = findText({
    orderBy: { items: { _avg: { qty: 'desc' } } },
    cursor: { id: 1 },
    take: 10,
  });
  assert(
    paged.includes(
      'is not distinct from (select (select avg("t3"."qty")::float8',
    ) &&
      paged.includes('is null and (select avg("t1"."qty")::float8'),
    `a cursor anchors the aggregate, nulls and all: ${paged}`,
  );
});

test('relation aggregates: refusals, before any SQL', () => {
  const refusedWhere = (where: Rec, message: string, modelKey = 'shop') =>
    refusal(() => whereSql(where, modelKey), message, message);
  refusedWhere(
    { shop: { _avg: { rating: 1 } } },
    "cosmo: item: `where.shop._avg` aggregates a list relation's rows — shop is to-one: filter its columns directly, `{ shop: { col: … } }` (specs/relation-aggregates.md)",
    'item',
  );
  refusedWhere(
    { shop: { _count: 1 } },
    "cosmo: item: `where.shop._count` aggregates a list relation's rows — shop is to-one: filter its columns directly, `{ shop: { col: … } }` (specs/relation-aggregates.md)",
    'item',
  );
  refusedWhere(
    { items: { _avg: 3 } },
    'cosmo: shop: `where.items._avg` takes { <column>: <condition> }, got 3',
  );
  refusedWhere(
    { items: { _max: [] } },
    'cosmo: shop: `where.items._max` takes { <column>: <condition> }, got an array',
  );
  refusedWhere(
    { items: { _avg: { nope: 1 } } },
    `cosmo: unknown column item.nope${STALE}`,
  );
  refusedWhere(
    { items: { _avg: { sku: 1 } } },
    'cosmo: item: `_avg.sku` needs a numeric column — it is string (specs/aggregates.md)',
  );
  for (
    const [prop, family] of [['token', 'uuid'], ['meta', 'json'], [
      'slot',
      'range:int4',
    ]]
  ) {
    refusedWhere(
      { items: { _min: { [prop]: 'x' } } },
      `cosmo: item: \`_min.${prop}\` needs a column Postgres can order — it is ${family} (specs/relation-aggregates.md)`,
    );
  }
  refusedWhere(
    { items: { _avg: { friends: 1 } } },
    'cosmo: shop: `where.items._avg.friends` (on item) is a custom column — it has no value to aggregate here (specs/relation-aggregates.md § Deferred)',
  );
  refusedWhere(
    { items: { _max: { rank: 1 } } },
    'cosmo: shop: `where.items._max.rank` (on item) is a custom column — it has no value to aggregate here (specs/relation-aggregates.md § Deferred)',
  );
  refusedWhere(
    { items: { _sum: { qty: { $ref: 'rating', where: {} } } } },
    "cosmo: shop: `where.items._sum.qty` has 'where' beside `$ref` — a reference carries its path and `nullsEqual`, and an operator takes it as its value (specs/column-refs.md)",
  );
  refusedWhere(
    { items: { _avg: { qty: { almost: 1 } } } },
    "cosmo: shop: `where.items._avg.qty.almost`: unknown operator 'almost'",
  );
  // An undefined column or operator is refused, not dropped (B132).
  refusedWhere(
    { items: { _sum: { qty: undefined } } },
    'cosmo: shop: `where.items._sum.qty` is undefined — a filter refuses an undefined value instead of dropping the condition, which would match every row; leave the key out, or write {} for no condition (specs/query-compilation.md)',
  );
  refusedWhere(
    { items: { _sum: { qty: { gt: undefined } } } },
    'cosmo: shop: `where.items._sum.qty.gt` is undefined — a filter refuses an undefined value instead of dropping the condition, which would match every row; leave the key out, or write {} for no condition (specs/query-compilation.md)',
  );
  refusedWhere(
    { items: { _avg: { qty: { gt: { $outer: 'rating' } } } } },
    "cosmo: shop: `where.items._avg.qty.gt` references the enclosing row with `$outer`, but no row encloses this `where` — `$outer` exists inside a relation filter (`X: { some: … }`, a to-one `X: { … }`, `_count`'s or an aggregate's `where`) and in an include's or a `_count` select's `where` (specs/column-refs.md)",
  );
  const refusedOrder = (orderBy: Rec, message: string) =>
    refusal(() => findText({ orderBy }), message, message);
  const toMany = (got: string) =>
    "cosmo: `orderBy.items` is a to-many relation — order by its size or an aggregate of one column, `{ items: { _count: 'asc' } }` / `{ items: { _avg: { <column>: 'desc' } } }`, got " +
    got;
  refusedOrder(
    { items: { _avg: { qty: 'asc' }, sku: 'asc' } },
    toMany('an object'),
  );
  refusedOrder({ items: { _avg: 'asc' } }, toMany('an object'));
  refusedOrder({ items: {} }, toMany('an object'));
  refusedOrder(
    { items: { _avg: { sku: 'asc' } } },
    'cosmo: item: `_avg.sku` needs a numeric column — it is string (specs/aggregates.md)',
  );
  refusedOrder(
    { items: { _max: { addedAt: 'up' } } },
    "cosmo: `orderBy.items._max.addedAt` must be 'asc', 'desc' or { dir, nulls }, got \"up\"",
  );
});

test('relation aggregates: aggregate() refuses a min Postgres does not have', () => {
  // Found in passing (specs/relation-aggregates.md "minMaxOnly"): a plain-JS
  // `_min` over a uuid reached Postgres and came back a bare 42883.
  refusal(
    () =>
      compileAggregate(aggCtx(), modelOf('item'), { _min: { token: true } }),
    'cosmo: item: `_min.token` needs a column Postgres can order — it is uuid (specs/relation-aggregates.md)',
    'uuid _min',
  );
});

function countSets(footprint: Footprint) {
  return [...footprint].map(([key, entry]) => [key, {
    scopes: entry.scopes,
    count: entry.count === 'all' ? 'all' : [...entry.count].sort(),
    columns: entry.columns === 'all' ? 'all' : [...entry.columns].sort(),
  }]);
}

test('relation aggregates: the footprint reads the aggregated column; a filter counts, an order does not', () => {
  const filtered: Footprint = new Map();
  compileLiveList(aggCtx({ footprint: filtered }), modelOf('shop'), {
    select: { id: true },
    where: { items: { _avg: { qty: { gt: 1, where: { views: 0 } } } } },
    pageSize: 10,
  });
  assertEq(countSets(filtered), [
    ['public.shops', { scopes: 1, count: ['id'], columns: ['id'] }],
    ['public.items', {
      scopes: 1,
      count: ['deleted_at', 'qty', 'shop_id', 'views'],
      columns: ['deleted_at', 'qty', 'shop_id', 'views'],
    }],
  ], 'a filter aggregate decides which rows exist');
  const ordered: Footprint = new Map();
  compileLiveList(aggCtx({ footprint: ordered }), modelOf('shop'), {
    select: { id: true },
    orderBy: { items: { _max: { addedAt: 'desc' } } },
    pageSize: 10,
  });
  assertEq(countSets(ordered), [
    ['public.shops', { scopes: 1, count: [], columns: ['id'] }],
    ['public.items', {
      scopes: 1,
      count: [],
      columns: ['added_at', 'deleted_at', 'shop_id'],
    }],
  ], 'an order aggregate is count-neutral');
});

test('relation aggregates: the shared expression fixes two aggregate() casts in passing', () => {
  // A live groupBy page (the JSON transport) takes the text of the
  // aggregate, never the aggregate of the text: `max(views::text)` was '9'
  // over 9 and 10.
  const live = render(
    compileGroupByLive(aggCtx(), modelOf('item'), {
      by: ['shopId'],
      _max: { views: true, price: true, qty: true },
      pageSize: 5,
    }).statement,
  ).text;
  assert(
    live.includes('max("t0"."views")::text') &&
      live.includes('max("t0"."price")::text') &&
      live.includes('max("t0"."qty")') && !live.includes('::text)'),
    `exact carriers ride as the aggregate's text: ${live}`,
  );
  // An opaque column keeps its text form inside the aggregate.
  const opaque = render(
    compileAggregate(aggCtx(), modelOf('item'), {
      _min: { flags: true },
      _max: { flags: true },
    }).statement,
  ).text;
  assert(
    opaque.includes('min("t0"."flags"::text)') &&
      opaque.includes('max("t0"."flags"::text)'),
    `opaque min / max: ${opaque}`,
  );
  // A float8 average's `in` list casts to float8[], not int8[].
  const having = render(
    compileGroupBy(aggCtx(), modelOf('item'), {
      by: ['shopId'],
      having: { _avg: { qty: { in: [1.5, 2] } } },
    }).statement,
  );
  assert(
    having.text.includes('avg("t0"."qty")::float8 = any($1::float8[])'),
    `float8 list: ${having.text}`,
  );
});

// ---------------------- projection (B103) ----------------------

const lateral = (alias: string, list: string, target = 't1', extra = '') =>
  `left join lateral (select ${list} from "public"."items" as "${target}" where "t0"."id" = "${target}"."shop_id"${extra}) as "${alias}" on true`;

test('aggregate projection: the true picks of a relation share one lateral; a rows clause has its own', () => {
  const { statement, plan } = compileFindMany(aggCtx(), modelOf('shop'), {
    select: {
      id: true,
      _avg: {
        select: {
          items: { qty: true, price: { where: undefined }, sku: undefined },
          tags: undefined,
        },
      },
      _sum: {
        select: {
          items: {
            views: true,
            qty: { where: { sku: 'a' }, withDeleted: true },
          },
        },
      },
      _max: { select: { items: { addedAt: true }, tags: { weight: true } } },
      _min: { select: { items: { status: {}, lead: undefined } } },
    },
  });
  assertSql(
    statement,
    'select "t0"."id" as "id", "c2"."v0" as "__agg0", "c2"."v1" as "__agg1", ' +
      '"c2"."v2" as "__agg2", "c4"."v0" as "__agg3", "c2"."v3" as "__agg4", ' +
      '"c7"."v0" as "__agg5", "c2"."v4" as "__agg6" from "public"."shops" as "t0" ' +
      lateral(
        'c2',
        'avg("t1"."qty")::float8 as "v0", avg("t1"."price") as "v1", sum("t1"."views") as "v2", max("t1"."added_at")::text as "v3", min("t1"."status") as "v4"',
        't1',
        ' and "t1"."deleted_at" is null',
      ) + ' ' +
      lateral(
        'c4',
        'sum("t3"."qty")::float8 as "v0"',
        't3',
        ' and "t3"."sku" = $1',
      ) +
      ' left join lateral (select max("t5"."weight") as "v0" from "public"."shop_tags" as "t6" ' +
      'join "public"."tags" as "t5" on "t6"."tag_id" = "t5"."id" where "t0"."id" = "t6"."shop_id") as "c7" on true',
    ['a'],
    'native: one aliased value per cell, blocks and relations in query order',
  );
  // The native row: float8 numbers, a decimal string, a bigint sum as the
  // numeric text Postgres returns for sum(int8), an empty relation's NULLs.
  assertEq(
    decodeRow(plan, {
      id: 1,
      __agg0: 2.5,
      __agg1: '10.25',
      __agg2: '9007199254740993',
      __agg3: null,
      __agg4: '1970-01-01 00:00:00+00',
      __agg5: 4,
      __agg6: 'new',
    }),
    {
      id: 1,
      _avg: { items: { qty: 2.5, price: '10.25' } },
      _sum: { items: { views: 9007199254740993n, qty: null } },
      _max: { items: { addedAt: new Date(0) }, tags: { weight: 4 } },
      _min: { items: { status: 'new' } },
    },
    'decoded into block → relation → column',
  );
});

test('aggregate projection: a nested level rides the JSON transport with exact text carriers', () => {
  const { statement, plan } = compileFindMany(aggCtx(), modelOf('shop'), {
    select: {
      id: true,
      owner: {
        select: {
          _sum: { select: { items: { views: true, price: true } } },
          _min: { select: { items: { addedAt: { withDeleted: true } } } },
        },
      },
    },
  });
  assertSql(
    statement,
    'select "t0"."id" as "id", "r6".v as "owner" from "public"."shops" as "t0" left join lateral ' +
      '(select jsonb_build_object($1::text, jsonb_build_object($2::text, jsonb_build_object($3::text, "c3"."v0", $4::text, "c3"."v1")), ' +
      '$5::text, jsonb_build_object($6::text, jsonb_build_object($7::text, "c5"."v0"))) as v from "public"."shops" as "t1" ' +
      'left join lateral (select sum("t2"."views")::text as "v0", sum("t2"."price")::text as "v1" from "public"."items" as "t2" ' +
      'where "t1"."id" = "t2"."shop_id" and "t2"."deleted_at" is null) as "c3" on true ' +
      'left join lateral (select min("t4"."added_at")::text as "v0" from "public"."items" as "t4" where "t1"."id" = "t4"."shop_id") as "c5" on true ' +
      'where "t0"."owner_id" = "t1"."id" limit 1) as "r6" on true',
    ['_sum', 'items', 'views', 'price', '_min', 'items', 'addedAt'],
    'json: the block is an object of relation objects',
  );
  assertEq(
    decodeRow(plan, {
      id: 1,
      owner: {
        _sum: { items: { views: '12', price: '3.50' } },
        _min: { items: { addedAt: '1970-01-01T00:00:00+00:00' } },
      },
    }),
    {
      id: 1,
      owner: {
        _sum: { items: { views: 12n, price: '3.50' } },
        _min: { items: { addedAt: new Date(0) } },
      },
    },
    'the text carriers rehydrate; a JSON timestamp becomes a Date',
  );
});

test('aggregate projection: a translated column reads through the lang chain', () => {
  const text = render(
    compileFindMany(aggCtx({ lang: 'de' }), modelOf('shop'), {
      select: { _max: { select: { items: { name: true } } } },
    }).statement,
  ).text;
  assert(
    text.includes('max("t1_i18n"."name") as "v0"') &&
      text.includes('left join lateral (select s.* from "public"."item_i18n"'),
    `the i18n lateral rides the aggregate's lateral: ${text}`,
  );
});

test('aggregate projection: refusals, before any SQL', () => {
  const find = (select: Rec) => () =>
    compileFindMany(aggCtx(), modelOf('shop'), { select });
  refusal(
    find({ _avg: true }),
    'cosmo: shop: `select._avg` must be { select: { <relation>: { <column>: true } } }, got true (specs/relation-aggregates.md)',
    'no true shorthand',
  );
  refusal(
    () =>
      compileFindMany(aggCtx(), modelOf('shop'), {
        include: { _max: { select: { items: { qty: true } }, where: {} } },
      }),
    "cosmo: shop: `include._max` has no option 'where' — `_max` takes { select }",
    'an option beside select',
  );
  refusal(
    find({ _min: { select: { owner: { rating: true } } } }),
    "cosmo: _min needs a list relation, got 'shop.owner'",
    'a to-one relation',
  );
  refusal(
    find({ _min: { select: { nope: { qty: true } } } }),
    "cosmo: _min needs a list relation, got 'shop.nope'",
    'an unknown relation',
  );
  refusal(
    find({ _sum: { select: { items: true } } }),
    'cosmo: shop: `select._sum.select.items` takes { <column>: true }, got true',
    'a relation without columns',
  );
  refusal(
    find({ _sum: { select: { items: { qty: false } } } }),
    'cosmo: shop: `select._sum.select.items.qty` must be true or { where?, withDeleted?, onlyDeleted? }, got false (specs/relation-aggregates.md)',
    'false is not a pick',
  );
  refusal(
    find({ _sum: { select: { items: { qty: { wher: {} } } } } }),
    "cosmo: shop: `select._sum.select.items.qty` has no option 'wher' (did you mean 'where'?) — an aggregated column takes true or where, withDeleted, onlyDeleted",
    'an unknown rows-clause key',
  );
  refusal(
    find({ _sum: { select: { items: { qty: { zzzzzz: 1 } } } } }),
    "cosmo: shop: `select._sum.select.items.qty` has no option 'zzzzzz' — an aggregated column takes true or where, withDeleted, onlyDeleted",
    'an unknown rows-clause key, nothing near it',
  );
  refusal(
    find({ _avg: { select: { items: { sku: true } } } }),
    'cosmo: item: `_avg.sku` needs a numeric column — it is string (specs/aggregates.md)',
    'avg of text',
  );
  refusal(
    find({ _max: { select: { items: { token: true } } } }),
    'cosmo: item: `_max.token` needs a column Postgres can order — it is uuid (specs/relation-aggregates.md)',
    'max of uuid',
  );
  refusal(
    find({ _sum: { select: { items: { rank: true } } } }),
    'cosmo: shop: `select._sum.select.items.rank` (on item) is a custom column — it has no value to aggregate here (specs/relation-aggregates.md § Deferred)',
    'a CustomSql column',
  );
  refusal(
    find({ _max: { select: { items: { nope: true } } } }),
    `cosmo: unknown column item.nope${STALE}`,
    'an unknown column',
  );
});

test('aggregate projection: count-neutral scopes; one beside its embed shares the scope (B92)', () => {
  const alone: Footprint = new Map();
  compileLiveList(aggCtx({ footprint: alone }), modelOf('shop'), {
    select: {
      id: true,
      _avg: { select: { items: { qty: true } } },
      _max: {
        select: { items: { addedAt: true, views: { where: { sku: 'a' } } } },
      },
    },
    pageSize: 10,
  });
  assertEq(countSets(alone), [
    ['public.shops', { scopes: 1, count: [], columns: ['id'] }],
    ['public.items', {
      scopes: 2,
      count: [],
      columns: ['added_at', 'deleted_at', 'qty', 'shop_id', 'sku', 'views'],
    }],
  ], 'one scope per lateral, none of them deciding rows');
  const embedded: Footprint = new Map();
  const query = {
    where: { id: 3 },
    include: {
      items: { pageSize: 3 },
      _avg: {
        select: { items: { qty: true, views: { where: { sku: 'a' } } } },
      },
    },
    pageSize: 10,
  };
  compileLiveList(aggCtx({ footprint: embedded }), modelOf('shop'), query);
  assertEq(
    embedded.get('public.items')!.scopes,
    1,
    'the embed carries the one scope',
  );
  const equality = extractLiveEquality(SCHEMA, modelOf('shop'), query);
  assertEq(
    equality.get('public.items')?.map((p) => [p.column, [...p.keys]]),
    [['shop_id', ['n:3']]],
    "the pinned root propagates; the rows clause's where does not",
  );
  const unshared = extractLiveEquality(SCHEMA, modelOf('shop'), {
    where: { id: 3 },
    include: {
      _avg: {
        select: {
          items: {
            qty: true,
            sku: undefined,
            price: { where: undefined },
            views: { where: { sku: 'a' } },
          },
          tags: undefined,
        },
      },
    },
  });
  assertEq(
    unshared.get('public.items'),
    null,
    'two laterals, two references: the floor',
  );
});

test('aggregate projection: values are parameters, picks are shape', () => {
  const text = (sku: string) =>
    render(
      compileFindMany(aggCtx(), modelOf('shop'), {
        select: { _avg: { select: { items: { qty: { where: { sku } } } } } },
      }).statement,
    );
  const a = text('a');
  const b = text('b');
  assertEq(a.text, b.text, 'one statement');
  assertEq([a.params, b.params], [['a'], ['b']], 'the rows clause binds');
});
