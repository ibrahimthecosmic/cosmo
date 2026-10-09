# Raw SQL inside typed queries

Sooner or later a query needs an operator cosmo does not have: a trigram
similarity, an `ltree` ancestor test, a `jsonb_path_exists`, a window predicate.
Rather than dropping to `client.$execute` and losing the typed result, the
decoding and the live-query wiring, cosmo lets raw SQL in at two places:

- **`$sql`**: a raw predicate in `where`, or a raw expression in `orderBy`. You
  write a fragment builder; cosmo hands it qualified references to the model's
  columns and ANDs the result with everything else in the query.
- **`$raw`**: a raw row **source** for one model. You write the `SELECT`; cosmo
  projects it through the model's decode plan and lets `select`, `include`,
  `where`, `orderBy` and pagination compose on top.

Comparing one column with another needs neither: a
[column reference](column-references/README.md) (`{ $ref: 'publishedAt' }`) says
it in the typed blocks, through relations too.

The contract is [`specs/raw-sql.md`](../specs/raw-sql.md); the snippets run
against [`examples/blog/`](../examples/blog).

```ts
import process from 'node:process';
import { createClient } from 'cosmo';
import { metadata, type Models } from './cosmo.metadata.ts';
import { custom } from './custom.ts';

const client = createClient<Models, { langs: 'en' | 'bn'; defaultLang: 'en' }>(
  {
    connection: process.env.DATABASE_URL!,
    metadata,
    custom,
    defaultLang: 'en',
  },
);
```

## `$sql` in `where`

The builder receives two arguments: `col`, which turns a property name into the
correctly qualified column reference for the table the predicate is compiled
against, and `sql`, the driver's tag for building the fragment. Values you
interpolate become bound parameters, as with any `postgres.js` fragment.

```ts
const term = 'helo cosmo'; // a typo still finds "Hello, cosmo"

const fuzzy = await client.post.findMany({
  where: {
    publishedAt: { isNull: false },
    // pg_trgm: titles similar to the term
    $sql: (col, sql) => sql`${col('title')} % ${term}`,
  },
});
fuzzy[0].title; // typed as before — $sql adds a predicate, not a column
```

Use `col()` rather than typing column names by hand. It picks the alias the
compiler chose for this table, and for a translated column it points at the
language lateral, so the predicate sees the same value the result will show.
Several predicates can be passed as an array; each is ANDed:

```ts
await client.post.findMany({
  where: {
    $sql: [
      (col, sql) => sql`${col('publishedAt')} < now() - interval '30 days'`,
      (col, sql) => sql`char_length(${col('body')}) > ${2000}`,
    ],
  },
});
```

`$sql` is a logical key like `AND`, `OR` and `NOT`, so it works wherever a
`where` does: inside `OR` blocks, inside relation filters (with the related
model's columns), and in bulk mutations.

```ts
await client.author.findMany({
  where: {
    Posts: {
      some: { $sql: (col, sql) => sql`${col('body')} ~* ${'^draft'}` },
    },
  },
});

await client.post.deleteMany({
  where: {
    $sql: (col, sql) => sql`${col('publishedAt')} < now() - interval '5 years'`,
  },
});
```

Only real columns are offered to `col()`. An app-resolved `Custom` column has no
SQL to point at, and a `CustomSql` column needs its arguments, so both are
compile errors:

```ts
await client.author.findMany({
  where: {
    // @ts-expect-error avatarUrl is resolved in the application
    $sql: (col, sql) => sql`${col('avatarUrl')} is not null`,
  },
});
```

### A predicate that reads another table

A fragment may read more than its own table — an `exists`, a subquery. cosmo
cannot see into the text, so a live query or a cached read over it hears only
about writes to the model's own table unless you say which models the fragment
reads. Write the entry as `{ expr, reads }`:

```ts
await client.author.findMany({
  where: {
    $sql: {
      expr: (col, sql) =>
        sql`exists (select 1 from comments c where c.author_id = ${col('id')})`,
      reads: ['comment'],
    },
  },
  subscribe: true,
});
```

`reads` takes model keys, not table names, and they are checked when the query
compiles. Without it the query is still correct as a plain read; what it loses
is invalidation on `comments`, so the subscription above would never refresh for
a new comment. Bare builders and `{ expr, reads }` entries mix in one array.

### A predicate that reads the clock

`reads` covers other tables; nothing covers time. A fragment over `now()`
(`${col('runAt')} <= now()`) changes its answer as the clock passes a row's
value, with no write for a live query to hear, so a subscription over it keeps
its first answer until something else marks it. Give such a subscription
`subscribe: { every: ms }` to re-run it on an interval as well
([Live queries](live-queries/refreshes.md#queries-over-the-clock)). A plain read
is unaffected, and a `$sql` read never enters the read cache.

## `$sql` in `orderBy`

An order key with a raw expression takes the same builder plus a direction:

```ts
const ranked = await client.post.findMany({
  where: { $sql: (col, sql) => sql`${col('title')} % ${term}` },
  orderBy: {
    $sql: {
      expr: (col, sql) => sql`similarity(${col('title')}, ${term})`,
      dir: 'desc',
    },
    id: 'asc', // a tie-breaker, like any other key
  },
  pageSize: 20,
});
```

An order expression that reads another table takes the same `reads` key beside
`dir`:

```ts
await client.author.findMany({
  orderBy: {
    $sql: {
      expr: (col, sql) =>
        sql`(select count(*) from comments c where c.author_id = ${col('id')})`,
      dir: 'desc',
      reads: ['comment'],
    },
  },
});
```

Cursor pagination cannot use a raw order key: the keyset needs to read the
anchor row's value for every order expression, and a raw expression has none the
compiler can read back. The call is rejected (the error says `cursor` is not
allowed, since no cursor query matches the `orderBy`):

```ts
// @ts-expect-error cursor pagination orders by real columns only
await client.post.findMany({
  cursor: { id: 10 },
  take: 10,
  orderBy: { $sql: { expr: (col, sql) => sql`random()`, dir: 'asc' } },
});
```

## `$sql` in `groupBy`

`having` and `orderBy` on a `groupBy` take `$sql` too, for the aggregates the
blocks cannot spell: two aggregates compared, a `count(distinct …)`, an
aggregate `filter`. The builder is the same; what you write is an aggregate
expression, and `col()` offers every column, since inside an aggregate any
column is legal.

```ts
const regulars = await client.post.groupBy({
  by: ['authorId'],
  _count: true,
  having: {
    // authors with more published posts than drafts
    $sql: (col, sql) =>
      sql`count(*) filter (where ${col('publishedAt')} is not null)
          > count(*) filter (where ${col('publishedAt')} is null)`,
  },
  orderBy: {
    $sql: {
      expr: (col, sql) => sql`max(${col('publishedAt')})`,
      dir: 'desc',
      nulls: 'last',
    },
  },
});
regulars[0]?._count; // the typed blocks and `$sql` mix freely
```

Outside an aggregate, a column must be one of the `by` columns, as everywhere in
a grouped query; Postgres enforces that one (`42803`). To group by an expression
— counts per day, `group by date_trunc('day', created_at)` — declare it as an
argless `CustomSql` column and put that in `by`
([custom columns](custom-columns/sql-expressions.md#sql-expressions)); no `$sql`
is needed. `reads` works here as it does in `where`, and a live `groupBy` treats
a raw `having` like a raw `where`: every column of the table counts as read.

## `$raw`: a typed result from your own `SELECT`

When the shape of the query itself is the problem, write the `SELECT` and let
cosmo do the rest. The source must yield the model's columns under their
database names, which `select * from <table>` always does:

```ts
const posts = await client.post.$raw(
  (sql) =>
    sql`select * from posts
        where published_at is not null and cardinality(tags) > ${1}`,
  {
    include: { Author: true },
    orderBy: { publishedAt: 'desc' },
    pageSize: 10,
  },
);
posts[0].Author.name; // relations, decoding and typing as in findMany
```

Everything on the second argument compiles as it would in `findMany`:
`select`/`include`/`omit`, `where` (with or without `$sql`), `orderBy`,
`page`/`pageSize`, `lang`. The raw text only replaces the root table. Includes,
through-tables and language laterals read their real tables.

A source that returns more rows than you want in memory streams like a
`findMany` does ([Streaming reads](streaming-reads.md)): `stream: true` or
`{ chunk }` walks the same statement through a server-side cursor, and `page` /
`pageSize` are rejected beside it.

```ts
for await (
  const post of client.post.$raw(
    (sql) => sql`select * from posts where cardinality(tags) > ${1}`,
    { select: { id: true, slug: true }, orderBy: { id: 'asc' }, stream: true },
  )
) {
  post.slug;
}
```

Cursor (keyset) pagination is not offered on `$raw`. If the source only filters
the model's table, write the filter as a `where.$sql` on `findMany`, which has
cursor mode; for any other source, `where` composes on top, so the keyset can be
written out against the last row you saw.

Two things `$raw` deliberately does **not** do:

- It does not filter soft-deleted rows. You wrote the row set; cosmo adds no
  predicate you did not. Add `deleted_at is null` yourself if you want it.
- It does not subscribe. A source cosmo did not compile has no footprint to
  register, so `subscribe` is not on the options.

```ts
await client.post.$raw((sql) => sql`select * from posts`, {
  // @ts-expect-error raw sources cannot subscribe
  subscribe: true,
});
```

## What it costs

- **Statement cache.** A fragment builder is your code, run on every call, so a
  query carrying `$sql` or `$raw` is compiled fresh each time instead of being
  served from the cache. Everything else in the same query still compiles as
  usual.
- **Live queries.** A subscription whose `where` carries `$sql` stays correct,
  but cosmo cannot know which columns the raw text reads, so it treats every
  column of that table as read: any update to the table triggers a refresh.
  Equality narrowing on the other conjuncts still applies. A table the fragment
  reads beyond its own is watched only when `reads` names it — see
  [A predicate that reads another table](#a-predicate-that-reads-another-table).

## Still `$execute`

`client.$execute` remains the driver's tag for statements that are not one
model's rows: DDL, maintenance, multi-row inserts from a file, reports over
several tables. It is untyped and undecoded, on purpose. That includes a
`timestamp without time zone`, which the driver parses as host-local time where
cosmo's own reads, `$raw` among them, read it as UTC
([Naive timestamps](typing/rows.md#naive-timestamps)).
