# Raw SQL inside typed queries — `$sql` fragments and `$raw` sources

## Overview

Anything the operator sets do not express — a `similarity()` threshold, an
`ltree` ancestor test, a window predicate, a `jsonb_path_exists` — has meant
leaving the model: `client.$execute` is the driver's own tag, untyped,
undecoded, and outside every other cosmo surface. This spec brings raw SQL
**inside** the typed query in two places, without weakening the contracts around
it:

- **`$sql`** — a raw **predicate** in `where` and a raw **expression** in
  `orderBy`, written as a fragment builder that receives qualified references to
  the model's columns. Composes with every other conjunct and order key, works
  in nested relation filters, in bulk mutations' `where`, and in live queries
  (at the level the footprint can still prove).
- **`$raw`** — a raw **row source** for one model: the caller's own `SELECT`
  becomes the root `FROM`; the rows decode through the model's plan and
  `select`/`include`/`omit`/`where`/`orderBy`/pagination compose on top, so a
  hand-written query still yields a typed `Result<Post>`.

`$execute` stays as the escape for everything else (DDL, multi-statement
scripts, results that are not one model's rows).

## Goals

- **Typed where it can be**: a `$sql` predicate is opaque SQL, but the columns
  it reaches are handed to it by cosmo — qualified by the right alias, routed to
  the i18n lateral for translated props — so the fragment cannot name the wrong
  table and does not care what alias the compiler chose.
- **One statement, still**: `$sql` and `$raw` compile into the same single
  statement as the rest of the query (`query-compilation.md`).
- **Live queries stay correct**: a `$sql` predicate never under-invalidates. The
  table's read set widens to every column; equality narrowing on the _other_
  conjuncts still applies (predicates are ANDed, so narrowing on any subset is
  sound).
- **`$raw` is a real read**: lazy `QueryPromise`, transaction-adoptable,
  `toSQL()`-describable, decoded through the model's plan (dates, bigints,
  bytes, geo, ranges, opaque codecs, custom app resolvers).

## Non-goals

- **No `$sql` in `select`.** An ad-hoc computed field is exactly what
  `custom-columns.md` cut ("every custom column is declared in the model");
  declare a `CustomSql` column instead — it gets typing, args and a place in the
  plan.
- **No SQL analysis.** cosmo never parses a fragment: it cannot know which
  columns raw text reads (hence the read-set widening) or whether it is pure
  (hence the cache bypass).
- **No `$sql` in the singular verbs' `UniqueWhere`.** _Closed 2026-09-25._
  `UniqueWhere` is a plain value object by design (`unique.md`: no operators, no
  extra filters) because it is also the cursor anchor, the `connect` target and
  the identity a live delta reports — a `$sql` key would have to be carved back
  out of each. What the key would buy, "this row, only if", is spelled already:
  `updateMany` / `deleteMany` with `where: { id, $sql }` address at most the one
  row (the unique conjunct bounds it) and count 0 or 1, `stream:
  true` returns
  the row, and `ifVersion` is the optimistic-lock form. `$sql` in `having` and
  `groupBy.orderBy`, deferred in the same bullet, is **built** (B94, "`$sql` in
  `groupBy`" below).
- **No cursor pagination over a `$sql` order key.** The keyset needs the anchor
  row's value of every order expression; a raw expression has none the compiler
  can read back. Typed away at the top level, runtime-rejected when nested.
- **No `$raw` subscriptions, mutations, counts or aggregates.** A raw source has
  no footprint to register and no CTE chain to image.
- **No soft-delete filtering on a `$raw` source.** The source is the truth;
  cosmo adds no predicate the caller did not write (see Decisions).

## Approach

### Types (`inputs.ts`, `client.ts`)

```ts
/** Qualified reference to one of the model's real columns (Custom and
 * CustomSql props excluded — the first has no SQL, the second needs args). */
export type RawColumnRef<Model> = (
  prop: Exclude<ScalarKey<Model>, CustomKey<Model> | CustomSqlKey<Model>>,
) => Fragment; // the driver's, so it interpolates into the tag
/** A fragment builder: `(col, sql) => sql\`${col('title')} % ${term}\``. */
export type RawFragment<Model> = (col: RawColumnRef<Model>, sql: Sql) => Fragment;
export type RawOrder<Model> = {
  expr: RawFragment<Model>;
  dir: SortDir;
  nulls?: 'first' | 'last';
};

// where: one more logical key beside AND / OR / NOT.
export type LogicalOperator<Model> = {
  AND?: …;
  OR?: …;
  NOT?: …;
  $sql?: RawFragment<Model> | RawFragment<Model>[];
};

// orderBy: one more key beside the columns and relations.
export type OrderBy<Model> = OrderByScalar<Model> & { …relations } & {
  $sql?: RawOrder<Model> | RawOrder<Model>[];
};
// Cursor pagination keeps the keyset readable:
//   CursorFindManyQuery.orderBy: Omit<OrderBy<Model>, '$sql'>

// groupBy (B94): the same two keys, over aggregate expressions.
//   Having<Model, By>.$sql?: RawPredicate<Model> | RawPredicate<Model>[]
//   OrderByGroupBy<Model, By>.$sql?: RawOrder<Model> | RawOrder<Model>[]

// $raw
export type RawSource = (sql: Sql) => Fragment;
export type RawQuery<Model, Lang, HasI18n> =
  & QueryCommon<Model, Lang, HasI18n> // select | include/omit, lang
  & StreamMode // B95: `stream` never-blocks page / pageSize
  & { where?: Where<Model>; orderBy?: OrderBy<Model>; page?: number; pageSize?: number };

// on ModelClient, ReadonlyModelClient and MaterializedViewClient:
$raw: {
  (source: RawSource): QueryPromise<Result<Model>[]>;
  <Q extends RawQuery<Model, Lang, HasI18n>, R = Result<Model, Q['select'], Q['omit'], Q['include']>>(
    source: RawSource,
    query: Q & Strict<Q, RawQuery<Model, Lang, HasI18n>>,
  ): Q['stream'] extends StreamKnob ? RowStream<R> : QueryPromise<R[]>;
};
```

The builder's own result is the driver's `Fragment`, as
`CustomSqlResolver.sql`'s is (B161). It was `unknown`, on the argument that only
the compiler consumes it, and a builder that forgot the tag —
`` (col) => `${col('name')} = x` `` — type-checked and returned a string the
compiler bound as one parameter: `where ($1)` reads a non-empty string as
`false`, so the predicate matched nothing, and under `NOT` everything (a
`deleteMany` written that way removes every row). The compiler refuses a
non-fragment result with a `CosmoError` as well — for plain JS, and for an
`orderBy` entry whose `expr` is not a function — naming the key.

### Client surface

```ts
// A predicate the operators cannot spell, ANDed with the typed ones.
const fuzzy = await client.post.findMany({
  where: {
    published: true,
    $sql: (col, sql) => sql`${col('title')} % ${term}`, // pg_trgm similarity
  },
  orderBy: {
    $sql: { expr: (col, sql) => sql`similarity(${col('title')}, ${term})`, dir: 'desc' },
    id: 'asc',
  },
  pageSize: 20,
});

// Several predicates; nested in a relation filter; in a bulk mutation.
await client.author.findMany({
  where: {
    Posts: { some: { $sql: [(col, sql) => sql`${col('body')} ~* ${re}`] } },
  },
});
await client.post.updateMany({
  where: { $sql: (col, sql) => sql`${col('publishedAt')} < now() - interval '1 year'` },
  data: { archived: true },
});

// A raw source, typed on the way out; include/select/where compose on top.
const rows = await client.post.$raw(
  (sql) => sql`select * from posts where to_tsvector(body) @@ plainto_tsquery(${q})`,
  { include: { Author: true }, orderBy: { publishedAt: 'desc' }, pageSize: 10 },
);
rows[0].Author.name; // typed

// Compile errors:
client.post.findMany({ select: { $sql: … } }); // no raw select — declare a CustomSql column
client.post.findMany({ cursor: { id: 1 }, take: 10, orderBy: { $sql: … } }); // keyset needs a real column
client.post.findMany({ where: { $sql: (col) => col('avatarUrl') } }); // Custom prop: no SQL
client.post.$raw(src, { subscribe: true }); // raw sources do not subscribe
```

## Runtime

### `$sql` (`where.ts#compileWhere`, `compile.ts#buildOrder`)

- The key `$sql` is handled beside `AND`/`OR`/`NOT`: each builder is called once
  per compile with `col = (prop) => colRef(ctx, scope, prop)` and the compile's
  `sql`; the returned fragment is wrapped in parentheses and ANDed (where) or
  pushed as an order item with its `dir`/`nulls` (orderBy). Nested
  `orderBy.$sql` under a to-one relation compiles like any leaf: a correlated
  scalar subquery over the target scope.
- **Footprint**: the scope's table is recorded with `columns: 'all'`
  (`recordAllColumns`, inside the count-neutral region for `orderBy`) — the
  fragment may name columns without `col()`. Level-3 extraction ignores the
  `$sql` key (it is not a column), which is sound because the conjunct only
  makes the predicate stricter.
- **A builder is checked before it is called.** `$sql: 'age > 3'` — the SQL
  itself where the builder belongs — died as `build is not a function`, a
  TypeError from inside cosmo naming nothing. Each entry must be a function
  before any of them runs, so a list with one bad entry fails before the good
  ones have compiled (`errors.md` "Input the database never sees").
- **Statement cache**: a builder is a function inside the query object, which
  the shape key treats as uncanonical (`statement-cache.md`) — the compile runs
  fresh and is never stored. No flag is set in the compiler.
- **Cursor mode**: `compileCursorFind` walks the `orderBy` (to-one nesting
  included) for a `$sql` key and throws `CosmoError` — the top-level type
  already forbids it; this catches the nested spelling.
- Mutations reach `$sql` through the same `compileWhere` (`updateMany`,
  `deleteMany`, `restoreMany`, the bulk snapshot CTE); self-write images are
  unaffected (they come from the written rows, not the predicate).

### Reading other tables

_Added 2026-09-25 (B90)._ The footprint rule above widens the **scope's own**
table; it cannot see past the fragment text. A predicate that reads another
table — `exists (select 1 from comments …)` — therefore registered nothing for
it, and a live query or cached read over it never heard of that table's writes:
the "never under-invalidate" invariant broken without a word. Reproduced against
Postgres: a subscription over a `CustomSql` column counting `comments` kept
showing the old count after an insert that a fresh read reported.

A fragment that reads other tables names them, by model key:

- **`where.$sql`** entries may be `{ expr, reads }` beside bare builders
  (`RawPredicate<Model>`); an object entry must carry both, and every entry is
  checked before any builder runs.
- **`orderBy.$sql`** entries take an optional `reads` beside `dir` / `nulls` (a
  single key or a list).
- **`CustomSql` expressions** take `reads` in the client config
  (`custom-columns.md` "Reading other tables"), typed against the registry and
  checked at `createClient`.

Each named model's table joins the footprint as **one more scope reading every
column**, in the region where the fragment sits (`context.ts#recordReads`): a
predicate's reads decide rows, an order expression's only place them, a
projected column's neither. The extra scope turns equality narrowing off on that
table — the fragment reads rows no indexed conjunct filtered — so a write there
always marks. Keys are model keys, not table names: `Where<Model>` cannot see
the registry, so a `$sql` entry's keys are checked when the query compiles, and
an unknown one is a `CosmoError` naming the entry. The default is unchanged: a
fragment without `reads` is taken at the documented contract, that it reads its
own table.

### `$sql` in `groupBy` (`agg.ts#compileHaving`, `agg.ts#groupOrder`)

_Added 2026-09-25 (B94)._ The aggregate blocks compare one aggregate of one
column with a constant. What they cannot spell — two aggregates compared
(`sum(a) > sum(b)`), `count(distinct …)`, an aggregate `filter`, an ordered-set
aggregate — was the gap; ordering groups by such an expression was the other
half. Both keys take exactly what `where` and `orderBy` take:

- `having.$sql` compiles through `rawFragments`, ANDed with the other conjuncts
  and legal inside `AND` / `OR` / `NOT`; `orderBy.$sql` through `buildOrder`, so
  direction, `nulls` and `reads` are validated and recorded as for findMany.
- `col()` offers every real column, as elsewhere. Inside an aggregate any column
  is legal; outside one only a `by` column is, and **Postgres enforces that**
  (`42803`): cosmo does not parse the fragment, and the `groupedOnly` check
  guards the typed keys only.
- **Footprint** (live `groupBy`): a raw `having` decides which groups exist, so
  it records the table with every column **counted**; a raw order places groups
  only, so it records inside the `'order'` neutral region, like the typed order
  keys. `reads` joins as in `where`.

### `$raw` (`compile.ts#compileRaw`, `model-client.ts`)

- `compileRaw(ctx, model, source, query)`: `newScope` for the model, then
  `buildLevelCore` with `baseFrom = (${source(ctx.sql)}) as "t0"` — only the
  **root** level reads the source; includes, through tables and i18n laterals
  reference their real tables (unlike the mutation read-back's `tableOverrides`,
  which must redirect every reference). The soft-delete predicate is skipped
  (`withDeleted` forced); `where`, `orderBy`, `page` / `pageSize`,
  `select`/`include`/`omit`, `lang` compile exactly as in `findMany`.
  `rec.bypass` is set.
- The source must yield the model's columns under their **database** names —
  `select * from <table> …`, or any query with the same column set (a missing
  column the projection or a join needs is a `CosmoError` naming it, below). A
  translated model's shadow lateral joins on the source's primary-key column.
- Dispatch: a `QueryPromise` like `findMany` (`fetchRows`: statement, plan,
  custom resolvers), op `$raw` for the query hook and metrics; adopted by
  `$transaction` like any lazy query.
- **`stream`** (B95, added 2026-09-25): `stream: true | { chunk }` returns a
  `RowStream` over the same statement — `model-client.ts#rowStream`, the walk
  `findMany({ stream })` uses (`streaming-reads.md`): chunked decode, resolvers
  per chunk, one hook event under op `$raw`, replica routing with the first-row
  failover rule, the transaction callback form. `page` / `pageSize` are rejected
  beside it, typed and at runtime; the source itself is the caller's to bound. A
  source that returns more rows than a caller holds in memory was the demand —
  an export over a CTE or a `union`, which `where.$sql` cannot express.

## Decisions

| Decision               | Choice                                        | Why                                                                                                                                                                                                              |
| ---------------------- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fragment shape         | Builder `(col, sql) => fragment`, not a value | Aliases are compiler-chosen and i18n props live on a lateral; only the compiler can hand out a correct reference. A prebuilt fragment could not.                                                                 |
| Column helper scope    | Real columns only                             | `Custom` has no SQL; `CustomSql` needs args — spell it as a typed `where` key instead.                                                                                                                           |
| `$sql` in `select`     | No                                            | `custom-columns.md` cut ad-hoc computed fields deliberately; `CustomSql` is the typed, declared form.                                                                                                            |
| Footprint on `$sql`    | Table's columns → `'all'`                     | The fragment can read anything; `col()` is for correctness, not a promise of completeness.                                                                                                                       |
| Other tables (B90)     | Named by `reads` (model keys), else unwatched | The text cannot be parsed for its tables; watching every published table by default would refresh on every write for the common own-table case.                                                                  |
| Level 3 with `$sql`    | Ignore the key                                | ANDed conjuncts: narrowing on the others can only over-invalidate.                                                                                                                                               |
| Cache                  | Bypass                                        | User code per call, no shape contract — the CustomSql precedent.                                                                                                                                                 |
| `$raw` source position | Root `FROM` only (`baseFrom`)                 | Includes must read their own tables; redirecting every reference is the read-back's need, not this one's.                                                                                                        |
| `$raw` soft delete     | Not applied                                   | The caller wrote the row set; a silent extra predicate would surprise more than the missing one.                                                                                                                 |
| `$raw` and `subscribe` | Not offered                                   | No footprint can be computed for a source cosmo did not compile.                                                                                                                                                 |
| `$raw` pagination      | `page`/`pageSize` only; `stream` (B95)        | Closed 2026-09-25: the anchor read would re-run the source once per order key; a filtering source is `findMany`'s `where.$sql`, which has cursor mode, and `where` composes on `$raw` for a hand-written keyset. |
| `$sql` in `groupBy`    | `having` and `orderBy` (B94)                  | The blocks cover one aggregate against a constant; comparing aggregates, `distinct` and `filter` had no spelling. Grouped discipline stays Postgres's.                                                           |
| `$execute`             | Unchanged                                     | Still the honest escape for statements that are not one model's rows.                                                                                                                                            |

## Edge cases

- **`$sql: []`** — no predicate, no order item (an empty array is a no-op).
- **A builder returning nothing SQL-like** — the driver rejects it at
  serialization; not cosmo's to validate.
- **`col()` of a translated prop** marks the i18n lateral used, so the join
  appears exactly as it would for a typed filter on that prop.
- **`$raw` source that yields extra columns** — ignored (the projection picks by
  name); **fewer** columns than the projection needs — a plain `CosmoError`
  (B183), the driver's `42703` its `cause`:
  `cosmo: post.$raw: the source yields no column "meta", which the query reads — select it (or select *), or narrow the query with select; if the table itself lost the column, that is drift ($verify() tells)`.
  Postgres names such a column on the alias the source is wrapped under
  (`column t0.meta does not exist`), which is how it is told apart. It used to
  be a `SchemaDriftError` sending the user to re-run `pull` + `generate` over an
  artifact that was right. A `42703` from inside the source (a column its own
  text names) stays drift's, where a missing column really is ambiguous — as it
  is for `$sql` fragments.
- **`$raw` on a view / materialized view** — allowed (the readonly clients carry
  it).

## Interactions

- **`query-compilation.md`**: the "no raw-SQL analysis" non-goal now reads:
  `$execute` escapes the contract; `$sql`/`$raw` are inside it, with unknown
  read sets.
- **`statement-cache.md`**: `$sql` and `$raw` join CustomSql in the bypass row.
- **`subscriptions.md`**: `$sql` predicates are opaque for level 3 and widen
  level 2 to the table.
- **`custom-columns.md`**: `$sql` is the one-off predicate; `CustomSql` the
  declared, selectable expression.
- **`pagination.md`**: cursor mode excludes `$sql` order keys.
- **`aggregates.md`**: `having` and `groupBy`'s `orderBy` take `$sql` (B94).
- **`streaming-reads.md`**: `$raw` streams (B95).
