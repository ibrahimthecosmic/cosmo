# Custom columns: SQL expressions

Part of [Custom columns](README.md).

## SQL expressions

The fragment returned by `sql(sql, args)` is interpolated wherever the column is
used: in the projection, in `WHERE`, in `ORDER BY`. Arguments are required at
every site.

```ts
const asOf = new Date('2026-09-04T00:00:00Z');

const byAge = await client.post.findMany({
  select: { slug: true, ageDays: { args: { asOf } } },
  where: { ageDays: { args: { asOf }, gte: 7 } },
  orderBy: { ageDays: { args: { asOf }, dir: 'asc' } },
});
byAge[0]?.ageDays; // number

// @ts-expect-error args are required beside the operators
client.post.findMany({ where: { ageDays: { gte: 7 } } });
```

Rules for writing the fragment:

- It sees the model's own columns **unqualified**, by their database names
  (`created_at`, not `createdAt`). Do not write a table alias: the fragment is
  placed inside cosmo's own subqueries and the alias is not yours to know. When
  you need a qualified reference, the third argument `col` gives one (see
  [Reading other tables](#reading-other-tables)).
- It must evaluate to the declared carrier. Postgres returns `numeric` for
  `extract`, `count` and division, which the driver delivers as a string, so
  cast: `::int` or `::float8` for a `number`, `::text` for a `string`.
- Interpolated values are parameters, never string concatenation. Give a
  parameter a type when Postgres cannot infer one (`${asOf}::timestamptz`).
- Filtering uses the operators of the value type (`NumberOperators` for a
  `number`, `StringOperators` for a `string`, and so on), `in` / `notIn`
  included. An argless expression also takes the plain-value shorthand a column
  does (`year: 2012` for `{ eq: 2012 }`), and orders with a plain
  `'asc'`/`'desc'`.
- The expression is parenthesised wherever cosmo uses it, so an operator
  expression (`starttime + slots * interval '30 minutes'`) projects, compares
  and groups as a whole. A filter value is cast to the carrier's type (`text`,
  `float8`, `int8`, `bool`); a `Date` value is not cast at all: Postgres reads
  it as the expression's own type, so a `Date` compares as its instant against a
  `timestamptz`, its UTC wall clock against a naive `timestamp` and its UTC day
  against a `date` — the way each reads back. A date string is the expression's
  own parse.

An expression that yields a date is declared `CustomSql<Date>` and reads as a
`Date` — over a `timestamptz`, a naive `timestamp` (its UTC wall clock, as the
column itself reads) or a `date` alike. An argless one also groups: `by` takes
it, and the group is the expression. The dashboard's per-day count, with
`day: CustomSql<Date>` configured as `date_trunc('day', created_at)`:

<!-- docs-check: skip -->

```ts
const perDay = await client.post.groupBy({
  by: ['day'],
  _count: true,
  orderBy: { day: 'asc' },
});
perDay[0]?.day; // Date
```

An expression with arguments cannot group (`by` has nowhere to pass them), nor
can an app resolver's column, which never reaches SQL.

An argless expression aggregates, too: `_sum` and `_avg` take one whose carrier
is a `number` or a `bigint`, `_min` and `_max` also a `string` or a `Date`, and
the result is typed like a real column of that carrier — in `aggregate()`,
`groupBy`, its `having` and its `orderBy`. Revenue per facility, with
`revenue: CustomSql<number>` configured as `slots * price`:

<!-- docs-check: skip -->

```ts
const revenue = await client.booking.groupBy({
  by: ['facilityId'],
  _sum: { revenue: true },
  having: { _sum: { revenue: { gt: 1000 } } },
  orderBy: { _sum: { revenue: 'desc' } },
});
revenue[0]?._sum.revenue; // number
```

A relation aggregate (`_sum` inside an `include`) still takes real columns only.
An exact sum over a `numeric` expression wants a
[generated column](../generated-columns.md): an expression's carrier is a plain
`number`, summed as `float8`.

Two costs to know about. A statement that uses a `CustomSql` column **bypasses
the statement cache** unless the expression is `pure` (below): the fragment is
user-built per call, so there is no shape to cache by. And a live query over
such a statement loses **column-level narrowing** on the model's table: the
expression's read set is unknowable, so an update to any column of that table
refreshes the subscription (equality predicates on other columns still narrow as
usual).

### Caching an expression: `pure`

A query that reaches a `CustomSql` column compiles fresh on every call, which
costs tens to hundreds of microseconds against a few for a cache hit. When the
fragment's text depends only on **which** args are present, never on their
values, say so with `pure: true`. Each arg then arrives as a bound parameter
rather than as its value, and the compiled statement is kept and re-bound for
the next call:

```ts
import { defineCustom } from 'cosmo';
import type { Models } from './models.ts';

const definePure = defineCustom<Models>();

const pureCustom = {
  post: definePure('post', {
    expressions: {
      ageDays: {
        pure: true,
        sql: (sql, { asOf }) =>
          sql`floor(extract(epoch from (${asOf}::timestamptz - created_at)) / 86400)::int`,
      },
    },
  }),
};
void pureCustom;
```

A bound arg is only for interpolating: the builder runs once per statement
shape, so nothing may be computed from an arg's value, and the types reject it
(`args.from.coordinates` is not there to read). A plain-object arg, such as a
GeoJSON point, is bound as its JSON text, ready for `ST_GeomFromGeoJSON(…)` or a
`::jsonb` cast. Branching on whether an optional arg is present is fine:
presence is part of the shape. An expression whose text does depend on a value,
such as choosing a SQL function by an arg, stays un-`pure` and compiles fresh
every time, as before.

### Reading other tables

A fragment that reads another table — a subquery, a lookup — must say so, or a
live query or cached read over the column will not hear about that table's
writes: cosmo sees the model's own table and nothing past the fragment text.
`reads` names the models, typed against your registry:

```ts
import type { CustomSqlResolver } from 'cosmo';

// Every row carries the site-wide comment total, so a new comment must reach
// any subscription that selects it.
const commentTotal: CustomSqlResolver<never, 'comment'> = {
  sql: (sql) => sql`(select count(*)::int from comments)`,
  reads: ['comment'],
};
void commentTotal;
```

Each named model's table then counts as read in full: any write to it refreshes
a subscription over the column.

Inside a subquery, an unqualified name the inner table also has (`id`,
`created_at`) resolves to the inner table, not to your row. A subquery
correlated to the row names the row's columns through `col`, the third argument,
which qualifies them to the alias cosmo gives the row's table, the same helper
[`$sql`](../raw-sql.md) fragments get. It takes property names, and offers only
real columns:

```ts
// A per-post comment count. Inside the subquery `id` is the comment's own;
// `col('id')` is the post's.
const commentCount: CustomSqlResolver<never, 'comment', 'id'> = {
  sql: (sql, _args, col) =>
    sql`(select count(*)::int from comments where post_id = ${col('id')})`,
  reads: ['comment'],
};
void commentCount;
```

Written inside `custom` (or through `define`), `col` is typed from the model
with no annotation; standalone, its third type argument lists the props it may
name.
