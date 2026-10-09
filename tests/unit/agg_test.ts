// Aggregate/groupBy compiler unit suite (src/client/agg.ts): pins the
// statement text and exercises the assemble step's per-family decode wiring
// (avg → float8 except Decimal, bigint sums staying bigint).
import { test } from '../runtime.ts';
import {
  assertEq,
  assertSql,
  assertThrowsMessage,
  ctx,
  METADATA,
  model,
  schemaFor,
} from './util.ts';
import {
  compileAggregate,
  compileGroupBy,
  compileGroupByLive,
} from '../../src/client/agg.ts';
import type { CosmoMetadata } from '../../src/types/metadata.ts';

test('aggregate: blocks compile to one SELECT with per-family casts', () => {
  const compiled = compileAggregate(ctx(), model('post'), {
    _count: true,
    _avg: { views: true },
    _sum: { views: true },
    _max: { title: true },
    where: { published: true },
  });
  assertSql(
    compiled.statement,
    'select count(*) as "__a0", avg("t0"."views")::float8 as "__a1", sum("t0"."views") as "__a2", ' +
      'max("t0"."title") as "__a3" from "public"."posts" as "t0" ' +
      'where "t0"."deleted_at" is null and "t0"."published" = $1',
    [true],
    'aggregate',
  );
  // assemble: count decodes to number, bigint sum stays bigint, the rest
  // pass through.
  assertEq(
    compiled.assemble({ __a0: '3', __a1: 2.5, __a2: '9', __a3: 'zeta' }),
    {
      _count: 3,
      _avg: { views: 2.5 },
      _sum: { views: 9n },
      _max: { title: 'zeta' },
    },
    'assemble decode',
  );
});

test('aggregate: decimal avg/sum keep the exact string carrier (no float8 cast)', () => {
  const metadata: CosmoMetadata = {
    ...METADATA,
    models: {
      account: {
        table: 'accounts',
        schema: 'public',
        kind: 'table',
        columns: {
          id: {
            column: 'id',
            pgType: 'integer',
            decode: 'number',
            nullable: false,
            auto: true,
            generated: false,
          },
          balance: {
            column: 'balance',
            pgType: 'numeric',
            decode: 'decimal',
            nullable: false,
            auto: false,
            generated: false,
          },
        },
        primaryKey: ['id'],
        uniques: {},
        relations: {},
        replicaIdentity: 'default',
      },
    },
  };
  const schema = schemaFor(metadata);
  const compiled = compileAggregate(ctx({ schema }), schema.models.account, {
    _avg: { balance: true },
    _sum: { balance: true },
  });
  assertSql(
    compiled.statement,
    'select avg("t0"."balance") as "__a0", sum("t0"."balance") as "__a1" ' +
      'from "public"."accounts" as "t0"',
    [],
    'decimal aggregate',
  );
  assertEq(
    compiled.assemble({ __a0: '12.50', __a1: '25.00' }),
    { _avg: { balance: '12.50' }, _sum: { balance: '25.00' } },
    'exact carriers pass through',
  );
});

test('aggregate: at least one block is required', () => {
  assertThrowsMessage(
    () =>
      compileAggregate(ctx(), model('post'), { where: { published: true } }),
    'aggregate() needs at least one aggregate block',
    'no blocks',
  );
});

test('groupBy: by + having + aggregate ordering + limit compose', () => {
  const compiled = compileGroupBy(ctx(), model('post'), {
    by: ['authorId'],
    _count: true,
    having: { _count: { _all: { gt: 1 } } },
    orderBy: { _count: { _all: 'desc' }, authorId: 'asc' },
    pageSize: 5,
  });
  assertSql(
    compiled.statement,
    'select "t0"."author_id" as "authorId", count(*) as "__a0" from "public"."posts" as "t0" ' +
      'where "t0"."deleted_at" is null group by "t0"."author_id" having count(*) > $1 ' +
      'order by count(*) desc, "t0"."author_id" asc limit $2',
    [1, 5],
    'groupBy',
  );
  assertEq(
    compiled.assemble({ authorId: 7, __a0: '2' }),
    { _count: 2, authorId: 7 },
    'group assemble',
  );
});

test('groupBy: having can also filter on grouped scalar columns', () => {
  assertSql(
    compileGroupBy(ctx(), model('post'), {
      by: ['authorId'],
      _count: true,
      having: { authorId: { gt: 10 } },
    }).statement,
    'select "t0"."author_id" as "authorId", count(*) as "__a0" from "public"."posts" as "t0" ' +
      'where "t0"."deleted_at" is null group by "t0"."author_id" having "t0"."author_id" > $1',
    [10],
    'scalar having',
  );
});

// specs/query-compilation.md "Logical blocks" (B109).
test('groupBy: having folds logical blocks by boolean algebra', () => {
  const having = (having: Record<string, unknown>) =>
    compileGroupBy(ctx(), model('post'), {
      by: ['authorId'],
      _count: true,
      having,
    }).statement;
  const base =
    'select "t0"."author_id" as "authorId", count(*) as "__a0" from "public"."posts" as "t0" ' +
    'where "t0"."deleted_at" is null group by "t0"."author_id"';
  assertSql(having({ OR: [] }), `${base} having false`, [], 'OR []');
  assertSql(having({ NOT: {} }), `${base} having false`, [], 'NOT {}');
  assertSql(
    having({ OR: [{}, { authorId: { gt: 10 } }] }),
    base,
    [],
    'OR with an empty entry',
  );
  assertSql(
    having({ OR: [{ OR: [] }, { authorId: { gt: 10 } }] }),
    `${base} having ("t0"."author_id" > $1)`,
    [10],
    'a false part drops',
  );
  assertThrowsMessage(
    () => having({ NOT: [{ authorId: 1 }] }),
    '`having.NOT` takes one condition object, got an array',
    'NOT array',
  );
  // An operator straight under the block read as a column named `gt`, and
  // the message blamed the artifact (B278).
  assertThrowsMessage(
    () => having({ _count: { gt: 9 } }),
    'cosmo: post: `having._count.gt`: `_count` in `having` takes `_all` or a column, each with its own condition — write `_count: { _all: { gt: … } }`',
    '_count with an operator',
  );
  assertThrowsMessage(
    () => having({ _sum: { lte: 9 } }),
    '`_sum` in `having` takes a column, each with its own condition — write `_sum: { <column>: { lte: … } }`',
    '_sum with an operator',
  );
});

test('groupBy: page requires pageSize', () => {
  assertThrowsMessage(
    () =>
      compileGroupBy(ctx(), model('post'), {
        by: ['authorId'],
        _count: true,
        page: 2,
      }),
    '`page` requires `pageSize`',
    'page without pageSize',
  );
});

test('aggregate: _sum and _avg need a numeric column — B69', () => {
  // The type layer already says `SelectScalarFields<Model, Numeric |
  // Decimal>` (specs/aggregates.md). This is the runtime half, for the
  // caller who got past it through `as never` or from plain JS: the SQL
  // cosmo built was `sum("t0"."name")`, and the database answered 42883.
  for (const block of ['_sum', '_avg']) {
    assertThrowsMessage(
      () => compileAggregate(ctx(), model('user'), { [block]: { name: true } }),
      `\`${block}.name\` needs a numeric column — it is string`,
      `${block} on text`,
    );
  }
  // …and the numeric families still compile.
  assertEq(
    typeof compileAggregate(ctx(), model('user'), { _sum: { id: true } })
      .statement,
    'object',
    '_sum on a numeric column compiles',
  );
});

test('groupBy: having and orderBy stay inside `by` — B69', () => {
  // SQL admits a plain column in HAVING or ORDER BY only where it is
  // grouped; anything else is a bare 42803 naming the column, with nothing
  // to say that `by` is the list it is missing from. `Having` blocks
  // non-`by` scalars in the type layer; `OrderByGroupBy` does not, and
  // neither reaches a caller coming through plain JS.
  const rows: [label: string, query: Record<string, unknown>, at: string][] = [
    [
      'having on an ungrouped column',
      { by: ['authorId'], _count: true, having: { title: { contains: 'x' } } },
      'having.title',
    ],
    [
      'the same, nested under a logical closer',
      {
        by: ['authorId'],
        _count: true,
        having: { OR: [{ title: { contains: 'x' } }] },
      },
      'having.OR[0].title',
    ],
    [
      'and under NOT',
      { by: ['authorId'], _count: true, having: { NOT: { title: null } } },
      'having.NOT.title',
    ],
    [
      'orderBy on an ungrouped column',
      { by: ['authorId'], _count: true, orderBy: { title: 'asc' } },
      'orderBy.title',
    ],
    [
      'orderBy on a relation — a groupBy has no row to reach through',
      { by: ['authorId'], _count: true, orderBy: { author: { name: 'asc' } } },
      'orderBy.author',
    ],
  ];
  for (const [label, query, at] of rows) {
    assertThrowsMessage(
      () => compileGroupBy(ctx(), model('post'), query),
      `cosmo: post: \`${at}\` is not one of the grouped columns (authorId)`,
      label,
    );
    // The live compiler groups the same way, so it refuses the same shapes.
    assertThrowsMessage(
      () => compileGroupByLive(ctx(), model('post'), query),
      `cosmo: post: \`${at}\` is not one of the grouped columns (authorId)`,
      `${label} (live)`,
    );
  }
  // A grouped column is still free in both positions.
  assertEq(
    typeof compileGroupBy(ctx(), model('post'), {
      by: ['authorId', 'title'],
      _count: true,
      having: { title: { contains: 'x' } },
      orderBy: { title: 'asc' },
    }).statement,
    'object',
    'grouped columns compile in both positions',
  );
});

test('aggregates: four intake gaps a JS caller reached (B393)', () => {
  const post = model('post');
  // An empty `by` reached the compiler as an internal error.
  assertThrowsMessage(
    () => compileGroupBy(ctx(), post, { by: [], _count: true }),
    "cosmo: post.groupBy: `by` names at least one column — for the whole table's aggregates, use aggregate() (docs/querying/aggregates.md)",
    'empty by',
  );
  // A picker other than `true` was read as picked.
  for (
    const [query, at, shown] of [
      [{ _avg: { id: false } }, '_avg.id', 'false'],
      [{ _count: { _all: 1 } }, '_count._all', '1'],
      [{ _max: { id: 'yes' } }, '_max.id', '"yes"'],
    ] as const
  ) {
    assertThrowsMessage(
      () => compileAggregate(ctx(), post, query),
      `cosmo: post: \`${at}\` picks a column with true, got ${shown} — leave it out to not compute it`,
      at,
    );
  }
  assertThrowsMessage(
    () =>
      compileGroupBy(ctx(), post, { by: ['authorId'], _sum: { id: false } }),
    'cosmo: post: `_sum.id` picks a column with true, got false',
    'in a groupBy too',
  );
  // An unknown block in `having` was "not one of the grouped columns".
  assertThrowsMessage(
    () =>
      compileGroupBy(ctx(), post, {
        by: ['authorId'],
        _count: true,
        having: { _mx: { id: { gt: 1 } } },
      }),
    'cosmo: post: `having._mx` is not an aggregate block or a column (did you mean `_max`?) — `having` takes the aggregate blocks (_count, _avg, _sum, _min, _max), the grouped columns, AND / OR / NOT and $sql (docs/querying/aggregates.md)',
    'a typo of a block',
  );
  assertThrowsMessage(
    () =>
      compileGroupBy(ctx(), post, {
        by: ['authorId'],
        _count: true,
        having: { _median: { id: 1 } },
      }),
    'cosmo: post: `having._median` is not an aggregate block or a column — `having`',
    'nothing near',
  );
  // A count is never null: `isNull` compiled a constant.
  for (
    const [having, at] of [
      [{ _count: { _all: { isNull: true } } }, 'having._count._all.isNull'],
      [
        { _count: { id: { NOT: { isNull: false } } } },
        'having._count.id.NOT.isNull',
      ],
      [
        { _count: { _all: { OR: [{ gt: 1 }, { isNull: true }] } } },
        'having._count._all.OR[1].isNull',
      ],
    ] as const
  ) {
    assertThrowsMessage(
      () =>
        compileGroupBy(ctx(), post, { by: ['authorId'], _count: true, having }),
      `cosmo: post: \`${at}\`: a count is never null — compare it (\`eq: 0\`) instead (docs/querying/aggregates.md)`,
      at,
    );
  }
  // A plain count condition still compiles, and so does `isNull` on a block
  // that can be null.
  compileGroupBy(ctx(), post, {
    by: ['authorId'],
    _count: true,
    having: { _count: { _all: 3 }, _max: { id: { isNull: false } } },
  });
});

test('groupBy live: a grouped column with no decoder passes through', () => {
  // A json column rides the JSON transport as itself: no guard, no decode
  // (strings and booleans are guarded since B396; json is the carrier).
  const compiled = compileGroupByLive(ctx(), model('user'), {
    by: ['profile', 'name'],
    _count: true,
  });
  const profile = { theme: 'dark' };
  assertEq(
    compiled.assemble({ profile, name: 'ann', __a0: 2 }),
    { _count: 2, profile, name: 'ann' },
    'json as it arrived, the string guarded',
  );
});
