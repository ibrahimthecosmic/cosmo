# Relation aggregates — `_avg` / `_sum` / `_min` / `_max` over a list relation

Status: **built 2026-09-26** (backlog B102), one stage (§ Delivery). The user's
decisions are recorded in § Decisions; the type sketch in § Types landed as
written. § Build notes lists what the build found beyond the spec. **Projection
built 2026-09-27** (backlog B103, § Projection): the same four blocks in
`select` / `include`, read back as values.

## Overview

A relation filter can test that related rows exist (`some` / `none` / `every`)
and how many there are (`_count`, `aggregates.md`, B38). It cannot test **what
the related rows add up to**: "products priced above their category's average",
"authors whose latest post is older than a year", "orders whose lines sum past
the credit limit". Today each of those is `where.$sql` (`raw-sql.md`): no
statement cache, a live footprint widened to every column, nothing checked.

Column references (`column-refs.md`, B99) made the case: once an aggregate can
be compared with a column of the owner row or the row the query filters, the
interesting questions become one filter. `column-refs.md` § Deferred listed this
as "its own spec; references make it worth writing". This is that spec.

```ts
// Products priced above their category's average (the column-refs example):
// the owner is the category, `$root` the product the query filters.
await client.product.findMany({
  where: {
    Category: { Products: { _avg: { price: { lt: { $root: 'price' } } } } },
  },
});

// Authors who have not published in a year, most recent first.
await client.author.findMany({
  where: { Posts: { _max: { publishedAt: { lt: yearAgo } } } },
  orderBy: { Posts: { _max: { publishedAt: { dir: 'desc', nulls: 'last' } } } },
});
```

## Goals

- A list relation's filter object (`HasMany`, `HasManyThrough`, polymorphic
  `HasMany`) takes `_avg`, `_sum`, `_min` and `_max` beside `_count` and `some`
  / `none` / `every`. Each block maps a related column to that column's
  condition, compared with the aggregate of the related rows.
- **`_avg` / `_sum`** take the related model's `Numeric` and `Decimal` columns;
  **`_min` / `_max`** take every comparable scalar (`Numeric`, `Decimal`,
  strings including translated ones, `Date`, `Enum`, `Interval`, `Time`), the
  set `having` and `aggregate()` already use (`MinMaxKey`). UUID, boolean, JSON,
  bytes, geo, vector, range, tsvector and list columns are out, because Postgres
  has no `min` for them. `Custom` and `CustomSql` columns are also out (§
  Deferred).
- The condition is the **column's own operator object**, the one having uses for
  the same block (§ The surface). It adds `where` and the soft-delete flags,
  which pick the aggregated rows as they do in `_count`. It loses `AND` / `OR` /
  `NOT`, because the enclosing filter's logic does that job.
- Operands may be **column references** resolved on the **owner row**, as
  `_count`'s are. The inner `where` sees the related rows as `$ref` and the
  owner as `$outer`.
- `orderBy` takes the same four blocks on a list relation, beside `_count`, with
  `nulls` placement.
- The type layer takes exactly the columns and operand classes the runtime
  compiles. A spelling the runtime refuses is refused by name, before any SQL
  runs.
- A live query's footprint reads only the aggregated column, the join keys, the
  inner `where`'s columns and the soft-delete column. A write to any other
  column of the related table never marks it.

## Non-goals

- **Projecting an aggregate**
  (`include: { _avg: { select: { Products: {
  price: true } } } }` →
  `row._avg.Products.price`). That needs result types, per-transport decoding
  and a projection region. It was deferred by user decision, and **built
  2026-09-27** as B103 (§ Projection).
- **Aggregates over a to-one relation.** A to-one has one row: filter its column
  directly. The runtime refuses with that advice (§ Errors), which also replaces
  today's `unknown column user._count` for `_count` on a to-one.
- **`_count` of a related column** (`count(col)`, non-null values). The relation
  `_count` stays `count(*)` of the matching rows. A non-null count is
  `_count: { where: { col: { isNull: false } } }`.
- **New aggregate functions** (median, `bool_and`, `count(distinct …)`) and
  arithmetic over aggregates. `$sql` remains the escape hatch.
- **One subquery shared by several blocks.** Each operator object compiles to
  its own subquery (§ Compile). Merging blocks that share a rows clause is a
  measured optimization (§ Deferred).
- **An inner `where` on `orderBy` blocks.** `orderBy`'s `_count` has none, and
  Prisma has none. It is a request away (§ Deferred).

## The surface

### Spelling

```ts
type ArrayRelationOperator<Model, S, O> = {
  some?: WhereIn<Model, S>;
  none?: WhereIn<Model, S>;
  every?: WhereIn<Model, S>;
  _count?: RelationCountFilter<Model, S, O>;
  _avg?: { [numericOrDecimalColumn]?: Condition };
  _sum?: { [numericOrDecimalColumn]?: Condition };
  _min?: { [comparableColumn]?: Condition };
  _max?: { [comparableColumn]?: Condition };
};
```

A **condition** is one of:

- **a shorthand value**: equality. `_sum: { qty: 3 }`, `_max: { at: date }`.
- **a reference**: equality with an owner-row column,
  `_avg: { score: { $ref:
  'target' } }`, with `nullsEqual` as anywhere.
- **an operator object**: the column's operators (below) plus the **rows
  clause**:
  - `where?: Where<Related>`: aggregate only the related rows matching it.
  - `withDeleted?: true` / `onlyDeleted?: true`: the related model's soft-delete
    flags. By default only live rows are aggregated, as everywhere.

The rows clause belongs to one operator object. Two blocks can aggregate
different subsets:

```ts
// Posts whose approved comments average 200+ characters, with at least one
// comment still pending.
await client.post.findMany({
  where: {
    Comments: {
      _avg: { bodyLength: { gte: 200, where: { approved: true } } },
      _count: { gte: 1, where: { approved: false } },
    },
  },
});
```

Every key in one relation filter object is ANDed, as today:
`{ some: P, _avg:
{ price: { gt: 10 } } }` means "has a P row, and the average
price is above 10". Blocks and columns within a block are ANDed as well.

### Operators per block

| Block          | Columns                                                            | Operator object                                                                                      | Shorthand / `$ref` class           |
| -------------- | ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- | ---------------------------------- |
| `_avg`, `_sum` | `Numeric` (number or bigint)                                       | `NumberOperators<number>`: `eq neq in notIn lt lte gt gte isNull`                                    | `number` / `numeric`               |
| `_avg`, `_sum` | `Decimal`                                                          | `DecimalOperators`: the same keys over `string \| number`                                            | `string \| number` / `numeric`     |
| `_min`, `_max` | `MinMaxKey`: Numeric, Decimal, strings, Date, Enum, Interval, Time | the column's own `WhereCondition` operators (`StringOperators`, `DateOperators`, `EnumOperators`, …) | the column's shorthand / its class |

These are exactly `having`'s blocks (`inputs.ts#HavingBlocks`). The one
difference is where the operand kit comes from: here it is the **owner** scope
`O`, there it is the group scope. An `_avg` or `_sum` compares as a `number`
even over a bigint column, as `having` does. Its SQL value is `float8` (plain
numerics) or `numeric` (bigint sums, decimals); see § Compile.

`isNull` stays. It is the one operator that matters here and not on `_count` (§
Nulls and empty relations).

### Which row

The rules are the ones `column-refs.md` § "Which row" sets for `_count`:

| Where                          | `$ref`              | `$outer`                  | `$root`                          |
| ------------------------------ | ------------------- | ------------------------- | -------------------------------- |
| an operand (`gt: { $ref: … }`) | the **owner** row   | the owner's enclosing row | the top of the enclosing `where` |
| the rows clause's `where`      | the **related** row | the owner row             | the top of the enclosing `where` |

```ts
// Categories whose cheapest product costs more than the category's floor.
await client.category.findMany({
  where: { Products: { _min: { price: { gt: { $ref: 'floorPrice' } } } } },
});
// Threads where the thread author's own replies outscore everyone else's
// average: the inner where's `$outer` is the thread.
await client.thread.findMany({
  where: {
    Replies: {
      _avg: {
        score: {
          lt: { $ref: 'authorScore' },
          where: { authorId: { neq: { $outer: 'authorId' } } },
        },
      },
    },
  },
});
```

### Nulls and empty relations

An aggregate over **no rows**, or over rows whose column values are all NULL, is
`NULL` in Postgres. This is probed on 18, and the rule has held since 13. cosmo
keeps SQL's rule, **by user decision** (§ Decisions). A comparison with `NULL`
is unknown, so the owner row is in **neither** `P` nor `NOT P`. `column-refs.md`
§ Nulls states the same rule for references, and `aggregate()` types these
results as nullable for the same reason.

- `isNull: true` matches "no rows, or none with a value":
  `_max: { publishedAt: { isNull: true } }` = authors who never published.
- To keep empty relations in a comparison, spell it out:

  ```ts
  // Customers who spent under 100, including those with no orders.
  where: {
    OR: [
      { Orders: { _sum: { total: { lt: 100 } } } },
      { Orders: { none: {} } },
    ],
  }
  ```

- `_sum` over no rows is `NULL`, not `0`. That is Postgres's answer, and
  `aggregate()` already returns it. The guide says so next to the example above.
- `_count` is unchanged: a count is never NULL, so it still takes no `isNull`.
- A condition that holds whatever the value is that constant, empty relation
  included. `in: []` is false (`= any('{}')` is false even for NULL),
  `notIn: []` is true, and so are the logic blocks that fold (`OR: []`,
  `NOT: {}`, `AND: []`). It compiles to the constant with no subquery (B111).
  Built around the constant, the subquery kept no aggregate, so it returned one
  row per related row (`21000`) or NULL for none.

### `orderBy`

```ts
orderBy: {
  Posts: {
    _max: { publishedAt: { dir: 'desc', nulls: 'last' } },
    _count: 'desc',
  },
}
```

- A list relation's order object takes `_count` (as today) and the four blocks.
  Each block maps a column to `'asc' | 'desc' | { dir, nulls }`, over the same
  column sets as the filter.
- Keys are sort keys in object order, as everywhere in `orderBy` ("Ordering is
  one object", `from-prisma.md`): blocks in key order, and columns in key order
  within a block.
- `nulls` matters here. With Postgres's defaults, `desc` puts empty relations
  **first** (probed: `order by avg desc` lists the NULL rows first). The guide
  shows `nulls: 'last'` on the "most recent first" example.
- No rows clause (§ Non-goals). A cursor pages through these keys like any
  nullable order key (§ Cursors).

## Types (`inputs.ts`)

Probed on 2026-09-26 against `tests/models.ts` (`User.Articles`: `version`,
`createdAt`, `slug`, translated `title`, soft-deletable; `User.Comments`:
nullable `parentId`), with `deno check` in both directions. The build lands this
sketch as written, unless a finding during the build says otherwise:

```ts
export type ArrayRelationOperator<
  Model,
  S extends RefScope = TopScope<Model>,
  O extends RefScope = never,
> = {
  some?: WhereIn<Model, S>;
  none?: WhereIn<Model, S>;
  every?: WhereIn<Model, S>;
  _count?: RelationCountFilter<Model, S, O>;
  _avg?: RelationAggNumeric<Model, S, O>;
  _sum?: RelationAggNumeric<Model, S, O>;
  _min?: RelationAggMinMax<Model, S, O>;
  _max?: RelationAggMinMax<Model, S, O>;
};

// Relation aggregates (specs/relation-aggregates.md): `_avg` / `_sum` /
// `_min` / `_max` of one related column, compared through that column's
// operator object — minus its nested logic, plus the `where` and soft-delete
// flags that pick the aggregated rows, as `_count`'s. Operands are the owner
// row's references (`O`); the inner `where` sees the related rows (`S`).
type RelationAggRows<Model, S extends RefScope> =
  & { where?: WhereIn<Model, S> }
  & DeletedFilter<Model>;

// Distributes over a column condition: the operator object takes the rows
// clause; a shorthand value (a primitive, a `Date`) and a reference (a
// `$ref`-keyed arm) stay as they are.
type RelationAggOps<T, Model, S extends RefScope> = T extends Date ? T
  : T extends object ? '$ref' extends keyof T ? T
    : Omit<T, 'AND' | 'OR' | 'NOT'> & RelationAggRows<Model, S>
  : T;

type RelationAggKey<Model> = Exclude<
  keyof Model,
  CustomKey<Model> | CustomSqlKey<Model>
>;

type RelationAggNumeric<Model, S extends RefScope, O extends RefScope> =
  & {
    [K in KeyOfType<Model, Numeric> & RelationAggKey<Model>]?: RelationAggOps<
      | NumberOperators<number, Kit<O, 'numeric'>>
      | number
      | Kit<O, 'numeric'>['eq'],
      Model,
      S
    >;
  }
  & {
    [K in KeyOfType<Model, Decimal> & RelationAggKey<Model>]?: RelationAggOps<
      | DecimalOperators<Kit<O, 'numeric'>>
      | string
      | number
      | Kit<O, 'numeric'>['eq'],
      Model,
      S
    >;
  };

type RelationAggMinMax<Model, S extends RefScope, O extends RefScope> = {
  [K in MinMaxKey<Model> & RelationAggKey<Model>]?: RelationAggOps<
    WhereCondition<Model, O>[K],
    Model,
    S
  >;
};

// OrderBy: the to-many branch.
type RelationAggOrder<Model, Keys> = {
  [K in Keys & RelationAggKey<Model>]?: SortDir | SortInput;
};
//   [Key in keyof _RelationPart]?: _RelationPart[Key] extends Array<infer Ref>
//     ? {
//       _count?: SortDir;
//       _avg?: RelationAggOrder<Ref, KeyOfType<Ref, Numeric | Decimal>>;
//       _sum?: RelationAggOrder<Ref, KeyOfType<Ref, Numeric | Decimal>>;
//       _min?: RelationAggOrder<Ref, MinMaxKey<Ref>>;
//       _max?: RelationAggOrder<Ref, MinMaxKey<Ref>>;
//     }
//     : OrderBy<NonNullable<Unwrap<_RelationPart[Key]>>>;
```

Notes from the probes:

- **`WhereCondition<Related, O>[K]`** provides the `_min` / `_max` operators:
  the related column's family with the **owner's** reference kit. `having` does
  the same with the group scope. `Kit` takes the scope and the class
  independently, so no new kit is needed.
- **`RelationAggOps` must not touch the shorthand.** A `Date` and a reference
  arm are objects too. The first draft added the rows clause to every object
  member, which would have let `{ $ref: 'id', where: {} }` through. The
  `'$ref' extends keyof T` test works because every `RefArm` declares all three
  keys (two as `?: never`) and no operator object has any of them. This is
  pinned: `_sum: { version: { $ref: 'id', where: {} } }` is an error.
- **Nullable columns** (`parentId: FKey<Nullable<Numeric>>`) are accepted in all
  four blocks, as `having` accepts them, and a nullable reference path
  (`'Profile.age'`) is accepted as an operand.
- **Translated strings** (`Article.title`) are in `MinMaxKey` and accepted by
  `_min` / `_max`. The runtime reads them through the lang chain (§ Compile).

Pins for `tests/type-tests.ts`, a new section "Relation aggregates (B102)". All
of these were probed:

- accepted: `_avg: { version: { gt: 2 } }`; `_sum: { version: 3 }`; the rows
  clause with `where` and `withDeleted`; `_max: { createdAt: { gt: date } }` and
  `_max: { createdAt: date }`; `_min: { slug: { startsWith: 'a', where } }`;
  `_min: { title: 'x' }` (translated); `lt: { $ref: 'id' }` and the bare
  `{ $ref: 'id' }` shorthand;
  `_max: { createdAt: { gt: { $ref: 'createdAt' } } }`; `isNull: true`; the
  inner `where` with `$outer`; `$root` through a to-one hop
  (`comment → Article → Comments._max.id > $root.id`); `_count`, `_avg` and
  `some` side by side; `orderBy` with `'desc'`, `{ dir, nulls }`, mixed with
  `_count`, and under a cursor.
- rejected: `_avg` of a text column; `_min` of a JSON column; `AND` inside the
  operator object; an operand of the wrong class (`{ $ref: 'name' }` against a
  numeric); `$outer` when the owner is the top row; `withDeleted` on a model
  without `DeletedAt`; the rows clause beside a reference; `_avg` on a to-one
  relation; an inner `where` naming an unknown column; a `Date` operand to a
  numeric aggregate; `orderBy` `_avg` of text, and on a to-one.

### Type cost

Measured on the probe branch with tsc `--extendedDiagnostics`:

| What                                                      | Instantiations                                          |
| --------------------------------------------------------- | ------------------------------------------------------- |
| `bench:types`, every step                                 | **unchanged** (0.0K)                                    |
| `tests/type-tests.ts` as it stands                        | 1,887,760 → 1,903,092 (+0.8%)                           |
| one `findMany` with a relation `_count` filter (baseline) | 15.5K over an empty file                                |
| the same with `_avg: { version: { gt: 2 } }` instead      | +1.3K over `_count`                                     |
| `_avg` with a `$ref` operand                              | +1.4K over `_count`                                     |
| `_max: { createdAt: { gt: date, where: { slug: 'a' } } }` | +10.4K over `_count` (the inner `where` over `Article`) |

The blocks are object-literal slots, so nothing resolves until a query writes
one: this is the lazy-slot lesson from B99, and it held. The build adds a
`bench/types.ts` step, "a where with relation aggregates" (one `_avg` with an
owner `$ref` plus one `_max` with a rows clause), and sets its ceiling at about
+10% of the measured value, as the B99 steps did.

## Runtime

### Compile (`where.ts`)

`relationPredicate`'s to-many branch gains the four keys beside `_count`.
Everything below reuses `countRelation`'s machinery.

**One subquery per operator object, with the condition inside it.** Today
`_count: { gt: 2, lt: 9 }` renders the whole count subquery **twice** (rendered
2026-09-26):

```sql
(select count(*) from "public"."posts" as "t1" where "t0"."id" = "t1"."author_id" and "t1"."deleted_at" is null) > $1
  and (select count(*) from "public"."posts" as "t1" where … ) < $2
```

Postgres plans two SubPlans. A condition moved **into** the subquery's select
list is evaluated once, over one aggregate. An aggregate with no `GROUP BY`
always yields exactly one row, so the scalar subquery keeps the empty-set
semantics:
`(select avg(p.price) > 1 and avg(p.price) < 100 from prod p where
p.cat_id = c.id)`
is `NULL` for an empty category. That was probed on 18: one SubPlan, and
`t / NULL / NULL` for a full category, an empty one and an all-NULL one. So each
aggregate operator object compiles to:

```sql
(select <condition over agg(t1.col)> from <target [+ through] [+ i18n lateral]>
 where <join> and <soft-delete> and <inner where>)
```

- `<condition>` comes from
  `compileValueCondition(ctx, aggExpr, aggColumn,
  condition, at, ownerKey, { scope: owner })`.
  It is the same call `_count` and `having` make, so every operator, the
  shorthand, `isNull`, `in` and references behave exactly as they do there. The
  operand's scope is the owner (`{ scope }`). The outer alias is visible inside
  the subquery, so a reference, including a hop subquery, correlates as usual.
- **`_count` moves to the same shape** in this stage. Its result doesn't change,
  it drops the duplicate SubPlan, and its unit pins are re-recorded. Its
  `compileValueCondition` call is unchanged; only the fragment's placement
  moves.
- The join, soft-delete, `enclose(target, scope)` (the `$outer` / `$root` chain)
  and the i18n lateral are exactly `countRelation`'s. Extract them into one
  helper that both paths call (`aggregateRows(ctx, scope, relation, rows, at)` →
  `{ source, preds, target }`).

**Splitting the condition from the rows clause.** Only an operator object
carries a rows clause. Strip `where` / `withDeleted` / `onlyDeleted` only when
the value is a **plain object that is not a reference**:
`refKeyOf(value) ===
undefined`, and not a `Date` / `Uint8Array`.
`countRelation` destructures any object, which is harmless for a count (its
shorthand is a number), but for `_max: { at: new Date() }` the spread
`{ ...date }` would be `{}`. A unit pin covers the `Date` shorthand.

**The aggregate expression has one source.** `agg.ts#aggValue` holds the cast
rules: `avg()::float8` for plain numerics, exact `avg()` for decimals, `sum()`
kept at bigint width (Postgres returns `numeric` for `sum(bigint)`, probed), and
`sum()::float8` otherwise. It also refuses non-numerics (`numericOnly`). The
filter and `orderBy` need the **native** half: expression plus the column
descriptor that picks the operator roster. Move that half into `where.ts` as
`aggregateExpr(ctx, scope, block, name) → { expr, column }`, with `numericOnly`
and a new `minMaxOnly` beside it. `aggValue` then wraps it for the JSON
transport (`::text`, `valueExpr`) and the decoder. The helper goes in `where.ts`
because `agg.ts` already imports `where.ts`, and `where.ts` importing `agg.ts`
would cycle through `compile.ts`. For native reads, `valueExpr` is exactly
`colRef` on every `MinMaxKey` family (it diverges only for geo, opaque and
vector, none of which is in the set), so `min(colRef(…))` is correct for the
filter.

**`minMaxOnly`** refuses `_min` / `_max` over a family Postgres cannot order. On
18, `min` exists for number, bigint, decimal, string, date, `enum:*`, interval
and time, and does not exist for uuid, jsonb or ranges (probed, 42883). The
allowed set is those eight. It also reaches `aggregate()` and `groupBy` through
the shared helper: a plain-JS `_min: { id: true }` on a uuid key currently gets
a bare `42883` from Postgres. That fix is found in passing and pinned in
`agg_test.ts`.

**Count reuse.** `ctx.neutral` is set by regions (`compile.ts` sets it around
the ordering and projection, and `agg.ts` around aggregate arguments), never by
an expression helper. A filter aggregate in a root `where` therefore **counts**
(it decides which root rows exist). An `orderBy` aggregate is `'order'`, neutral
like the relation `_count` ordering, and one inside an include's `where` is
neutral like the include. `aggregateExpr` must not touch `ctx.neutral`. A
footprint unit pin covers it: the aggregated column is in the `count` set for a
`where` and not for an `orderBy`.

### `orderBy` (`compile.ts#buildOrder`)

The to-many branch today accepts exactly `{ _count }`. It becomes: every defined
key is `_count` or one of the four blocks, and each block maps columns to an
order value through `orderDirOf` (which already validates `{ dir, nulls
}`).
Each column becomes one item, in key order:

```sql
(select avg("t1"."views")::float8 from "public"."posts" as "t1"
 where "t0"."id" = "t1"."author_id" and "t1"."deleted_at" is null)
```

- Soft-delete: live rows, as the `_count` ordering does. There are no flags (no
  rows clause).
- **i18n**: `_min` / `_max` over a translated column needs the i18n lateral in
  the item's `FROM`, as the to-one branch adds it
  (`source = from + i18nLateral(ctx, target)`). The `_count` ordering never
  needed it because it reads no column.
- **Cursors** work unchanged. `cursorAnchorExpr` rebuilds the same items on an
  anchor scope, `afterAnchor` already handles a nullable key (`nulls` default
  per direction, explicit `nulls` honored), and the keyset's
  `is not distinct
  from` compares NULL aggregates as equal. `flipOrderValue`
  recurses into `{ _avg: { price: 'desc' } }` and flips the leaf. An e2e pins
  paging forward and back over NULL and tied aggregates with no skip or repeat.
- The refusal message for a malformed to-many order object names both forms (§
  Errors).

### Footprint, live queries, relay, read cache

Nothing new. Everything goes through `relationJoin` and `colRef`:

- The footprint records the related table, the join keys, the aggregated column,
  the inner `where`'s columns and the soft-delete column. That is the **level-2
  read set**, so an update to any other column of the related table is
  verifiably unchanged and does not mark. The e2e pins it.
- **Membership / level 3**: floored, like `_count` in `where` or `orderBy`
  (`subscription-membership.md`: it reads the children of every candidate row,
  not of the result). `extractLiveEquality` skips relation keys already.
- A matching **relay** receives the same table registration and needs nothing
  new. The **read cache** tags by footprint tables and needs nothing either.

### Statement cache

Block names, column names, operator keys and the presence of a rows clause are
shape. Values (the operands and the inner `where`'s constants) are parameters
through `compileValueCondition` / `compileWhere` as usual. Nothing new, but one
`cache_test.ts` pin checks that two `_avg` filters differing only in their
operand share one statement.

### Errors

All are thrown before SQL runs, with the query path:

| Input                                                                                               | Message (shape)                                                                                                                                                                                                                    |
| --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `_avg` / `_sum` / `_min` / `_max` / `_count` on a **to-one** relation (and polymorphic `BelongsTo`) | ``cosmo: <model>: `where.author._avg` aggregates a list relation's rows — author is to-one: filter its columns directly, `{ author: { col: … } }` (specs/relation-aggregates.md)`` (replaces today's `unknown column user._count`) |
| a block that is not a plain object (`_avg: 3`, `_avg: []`)                                          | ``… `where.posts._avg` takes { <column>: <condition> }, got 3``                                                                                                                                                                    |
| an unknown column                                                                                   | `columnOf`'s existing `unknown column post.nope`                                                                                                                                                                                   |
| `_avg` / `_sum` of a non-numeric                                                                    | `numericOnly`'s existing message                                                                                                                                                                                                   |
| `_min` / `_max` of a family without `min`                                                           | new `minMaxOnly`: ``… `_min.id` needs a column Postgres can order — it is uuid (specs/relation-aggregates.md)``                                                                                                                    |
| a `Custom` (app) or `CustomSql` column                                                              | ``… `_avg.score` is a custom column — it has no value to aggregate here (specs/relation-aggregates.md § Deferred)``                                                                                                                |
| a rows clause beside a reference                                                                    | the reference shape check's existing message: ``… `where.posts._count.gt` has 'where' beside `$ref` — a reference carries its path, …`` (checked 2026-09-26, reached as-is for the aggregate blocks)                               |
| an unknown operator                                                                                 | `compileValueCondition`'s existing `unknown operator 'almost'`                                                                                                                                                                     |
| `orderBy` to-many object with another key                                                           | ``… `orderBy.posts` is a to-many relation — order by its size or an aggregate of one column, `{ posts: { _count: 'asc' } }` / `{ posts: { _avg: { views: 'desc' } } }`, got …``                                                    |
| `$outer` with nothing enclosing                                                                     | `refs.ts`'s existing message, with "`_count`'s `where`" widened to "`_count`'s or an aggregate's `where`"                                                                                                                          |

Soft-delete flags on a model without `DeletedAt` are ignored at runtime and
refused by the type, the same as `_count` today (`softDeletePredicate`). That is
not changed here.

## Decisions

| Decision                    | Choice                                                                | Why                                                                                                                                                                                                             |
| --------------------------- | --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scope                       | Filters + `orderBy`; projection deferred                              | **User decision (2026-09-26).** `orderBy` reuses the `_count` ordering compiler; projection needs result types and decoding.                                                                                    |
| Where the rows clause lives | In the operator object, beside the operators                          | **User decision (2026-09-26).** The same spelling as `_count` (`{ gt: 3, where }`), so there is one rule across five blocks. A per-block `where` would collide with a column named `where` / `withDeleted`.     |
| Empty / all-NULL relations  | SQL `NULL` for all four; `isNull` spells "no values"                  | **User decision (2026-09-26).** One rule, matching `aggregate()` (typed nullable) and `column-refs.md` § Nulls. `coalesce(sum, 0)` would make `_sum` the only block that departs from `aggregate()` / `having`. |
| Block operators             | `having`'s blocks, with the owner's reference kit                     | The same columns and classes as `aggregate()` / `groupBy`, so users learn one table.                                                                                                                            |
| Nested `AND` / `OR` / `NOT` | Omitted from the operator object                                      | The `_count` precedent: the relation filter's parent carries the logic, and a range is `{ gte, lte }` in one object.                                                                                            |
| `isNull`                    | Kept (dropped only on `_count`)                                       | An aggregate can be NULL, and "no rows or no values" is a real question (`_max.publishedAt isNull` = never published).                                                                                          |
| SQL shape                   | One scalar subquery per operator object, condition in its select list | One SubPlan per object where the obvious shape repeats it per operator. The empty-set semantics are unchanged (an ungrouped aggregate always yields a row), and `_count` benefits too.                          |
| `_avg` / `_sum` compare as  | `number` (or `Decimal`'s `string \| number`), as in `having`          | The same cast rules through one shared helper (`aggregateExpr`), so filter, `having` and `aggregate()` cannot drift.                                                                                            |
| `orderBy` `nulls`           | Accepted (`SortInput`)                                                | Empty relations are NULL, and Postgres's `desc` default puts them first (probed).                                                                                                                               |
| Custom columns              | Out of the key sets                                                   | App (resolver) columns have no SQL value. `CustomSql` targets are deferred in `column-refs.md` too.                                                                                                             |

## Edge cases

- **An empty block** (`_avg: {}`) or one whose columns are all `undefined`
  compiles to no predicate, as an empty `where` does. **An operator object with
  only a rows clause** (`_avg: { price: { where: … } }`) compares nothing and
  also compiles to no predicate. That is what `_count: { where: … }` and
  `_count: {}` already do (both render `true`, checked 2026-09-26). The build
  drops the subquery rather than emitting `(select true from …)`.
- **`gt` and `lt` in one object** give one subquery (§ Compile). The same column
  in two blocks (`_min` and `_max` of `price`) gives two subqueries: one per
  operator object.
- **A related row soft-deleted** leaves the aggregate unless `withDeleted` is
  set, and `onlyDeleted` aggregates the deleted ones. A soft-delete write
  changes the `deleted_at` column, which is in the read set, so live queries
  mark.
- **Through relations** aggregate the far table's column. The join rows carry no
  soft-delete predicate, as in `_count`.
- **A polymorphic `HasMany`** (the reverse of a discriminated `BelongsTo`, e.g.
  `Revisions`) joins with its discriminator conjunct, exactly as `_count` does
  through `relationJoin`.
- **Self-relations** (`Comment.Replies`): the related scope is a second scope on
  the root table, so level-3 narrowing is off for it, as with `_count`.
- **`NOT: { Posts: { _avg: … } }`** excludes owners with no posts too: they are
  in neither. The guide states this next to the `OR … none` idiom.
- **`in` / `notIn` against an aggregate** work. `_count: { in: [1, 2] }` renders
  `(select count(*) …) = any($1::int8[])` today, and inside the subquery it
  becomes `count(*) = any($1::int8[])`. They are rarely meaningful for `_avg`,
  and are not refused.
- **A `Decimal` average** compares exactly (`numeric`). A plain `Numeric`
  average compares as `float8`, so `_avg: { qty: 1.1 }` is subject to float
  equality. The guide says to use `gte` / `lte`.
- **Bigint `_sum`** compares in `numeric`. An operand beyond 2^53 cannot be
  written as a `number`. The type takes `number` as `having` does, and a `$ref`
  to a bigint column compares exactly.
- **A translated `_min` / `_max`** reads each related row's value through the
  query's `lang` fallback chain (the value a read would return), so the
  statement carries the lang parameter as any translated read does.
- **`$raw` sources**: a relation filter from a `$raw` source row should
  aggregate the real target table, as `_count` does. The build confirms this
  with one unit pin (`raw_test.ts`).

## Interactions (docs and specs to update in the build)

- **`specs/aggregates.md`**: in Goals, the relation-filter bullet gains a
  sentence pointing here. In Non-goals, "No aggregation over relation columns"
  becomes "in `include` / `select` (projection): deferred,
  `relation-aggregates.md`". In Approach, the `ArrayRelationOperator` snippet
  gains the four keys, and the compile paragraph describes the
  condition-in-subquery shape `_count` now shares.
- **`specs/column-refs.md`**: in § Deferred, strike "Relation aggregate filters"
  and point here as built. § "Which row" gains the aggregate rows clause beside
  `_count`'s inner `where` (the table row and the `$outer` sentence).
- **`specs/subscription-membership.md`**: the floored list's "a `_count` in
  `where` or `orderBy`" becomes "a `_count` or an aggregate in …".
- **`specs/README.md`**: a new row for this spec (added now, marked specified).
- **`docs/from-prisma.md`**: the operator table row "(no equivalent) `_count`"
  gains the aggregates. § "Filtering by a relation's count" becomes "…count or
  aggregate", with the blog's `Comments._avg.bodyLength` and
  `Posts._max.publishedAt` examples, the NULL rule with the `OR … none` idiom,
  and a `// @ts-expect-error` for `_avg` of a text column. § "Ordering is one
  object" gains
  `Posts: { _max: { publishedAt: { dir: 'desc', nulls: 'last' }
  } }`.
  `check:docs` type-checks all of these against `examples/blog`.
  **`Comments.bodyLength` is `Generated<Nullable<Numeric>>`**, and generated
  columns are filterable, so it is the natural `_avg` example.
- **`docs/column-references.md`**: the "Aggregates and counts" passage gains the
  products-above-category-average example.
- **`docs/live-queries.md`** line ~266: "a `_count` used in `where` or
  `orderBy`" gains "or an aggregate".
- **`plans/backlog.md`**: B102, filled in when it lands.

## Delivery

One stage on branch `relation-aggregates` (the spec commit is its first commit),
gated as `CLAUDE.md` "How work lands here" says: `deno task check`,
`test:coverage` (100% on `src/client`), `pnpm test`, `deno lint`, `deno fmt`,
`pnpm run build`, `check:docs`, `bench:types`. No version-specific SQL is added
(every function used exists on 13), so Postgres 18 is enough. Build order:

1. **Types**: land the § Types sketch, the type-test section and the
   `bench/types.ts` step with its ceiling.
2. **Shared expression**: `aggregateExpr` + `minMaxOnly` in `where.ts`, with
   `agg.ts#aggValue` rebuilt on it. `agg_test.ts` must stay byte-identical
   except for the new uuid `_min` refusal pin.
3. **Filter compile**: the `aggregateRows` helper, `_count` moved to the
   condition-in-subquery shape (re-record its pins in `where_test.ts`,
   `refs_test.ts` and `footprint_test.ts`), the four blocks, the rows-clause
   split, the to-one refusal and the widened `$outer` message.
4. **`orderBy`**: the to-many branch, the i18n lateral, the refusal message.
5. **Tests**:
   - `tests/unit/where_test.ts`: SQL pins per block (numeric `_avg` float8 cast,
     decimal exact, bigint `_sum`, `_max` of a date with a rows clause, a
     translated `_min` with its lateral, a through relation, `_count` + `_avg`
     side by side, the `Date` shorthand not spread), and every row of § Errors.
   - `refs_test.ts`: owner-scope operands, `$outer` in the rows clause, `$root`
     through a to-one hop.
   - `footprint_test.ts`: the read set, and count-neutral for `orderBy` but not
     for `where`.
   - `cache_test.ts`: the shape pin.
   - `agg_test.ts`: the uuid `_min` refusal.
   - **e2e, a new `tests/integration/relation_agg_test.ts`**, beside
     `count_filter_test.ts` and on its fixture where it fits:
     - each block against seeded data;
     - an empty relation in neither `P` nor `NOT P`, and `isNull` finding it;
     - the rows clause and the soft-delete flags;
     - a `$root` comparison through a to-one hop;
     - `orderBy` with `nulls: 'last'`, plus cursor paging both ways across NULLs
       and ties;
     - a live query whose membership moves when an aggregated value changes;
     - a write to an unread column of the related table that **never** marks.
       Use B101's gate pattern, a streaming walsender before writing (memory:
       live e2e streaming gate).
6. **Docs and spec sync**: § Interactions. Then the `plans/backlog.md` B102
   entry and `specs/README.md` status.

## Build notes (2026-09-26)

- **`aggregateRows`** takes a `select` callback rather than returning
  `{ source, preds, target }`: the i18n lateral is decided after the select list
  reads its column, so the helper builds the whole subquery. The `orderBy` keys
  call it too, with an empty rows clause.
- **`minMaxOnly` lets `opaque` through**, as `numericOnly` does: cosmo does not
  know the type, so the database judges it. The refused set is uuid, boolean,
  json, bytes, ranges, geo, tsvector, vector and lists.
- **The JSON transport's `_min` / `_max`** took `max(x::text)` for bigint and
  decimal columns (valueExpr's text form, aggregated), which is lexicographic;
  `aggValue` now takes `max(x)::text`. Opaque columns keep their text form
  inside the aggregate, as before.
- **A float8 aggregate compares through `FLOAT_COLUMN`** (`pgType` float8):
  `NUMBER_COLUMN`'s int8 made `in: [1.5]` against an `_avg` cast to `int8[]` and
  fail — in `having` too, before this.
- **A `having` reference to `_min.<json column>`** keeps its reference message
  ("which has no comparison class"): `refs.ts` checks the class before the
  aggregate is built, so `minMaxOnly` does not answer first.
- **The unit pins** live in a new `tests/unit/relation_agg_test.ts` with its own
  fixture (a decimal, a bigint, an enum, an interval, a translated column, a
  uuid, custom columns and a through relation on one owner), rather than in
  `where_test.ts`, whose fixture has none of the decimal / translated targets.
- **A polymorphic `BelongsTo`** gets the to-one refusal like any to-one.

## Projection (B103, built 2026-09-27)

The deferred half: the four blocks in `select` / `include`, beside `_count`, so
the value a filter or an order key compares can be read back.

### Spelling

```ts
const authors = await client.author.findMany({
  include: {
    _count: { select: { Posts: true } },
    _max: { select: { Posts: { publishedAt: true } } },
    _avg: {
      select: {
        Comments: { bodyLength: { where: { approved: true } } },
      },
    },
  },
});
authors[0]._max.Posts.publishedAt; // Date | null
authors[0]._avg.Comments.bodyLength; // number | null
```

- A block is `{ select: { <list relation>: { <column>: pick } } }`, the shape of
  `_count`'s `{ select: { <relation>: … } }` with one more level for the column.
  There is **no `true` shorthand**: `_count: true` counts every list relation,
  but no column is implied for an average.
- A **pick** is `true` or a **rows clause**:
  `{ where?, withDeleted?,
  onlyDeleted? }`, the `_count` select's filtered
  entry, per column. This follows the filter's decision (the rows clause lives
  with the column's condition), so two columns of one relation can aggregate
  different rows. The inner `where` names the owner row as `$outer`, as an
  include's and a `_count` select's do (`EmbedScope`: no `$root`).
- The **column sets** are the filter's (§ Operators per block): `_avg` / `_sum`
  take `Numeric` and `Decimal` columns; `_min` / `_max` take `MinMaxKey`. Custom
  and `CustomSql` columns are out.
- It works wherever `select` / `include` does: at the top, inside an embed at
  any depth, in a mutation's returned row, on a live query.

### Result types (`results.ts`)

The values `aggregate()` gives over a set that can be empty (its
`Grouped =
false` rules), since a relation can be empty:

| Block           | Value                                                                     |
| --------------- | ------------------------------------------------------------------------- |
| `_avg`          | `number \| null`; a `Decimal` column `string \| null` (exact)             |
| `_sum`          | the column's width: `number`, `bigint`, a `Decimal`'s `string`; `\| null` |
| `_min` / `_max` | the column's type (`Date`, a string, an enum member, …) `\| null`         |

`null` means no rows, or no non-NULL values: § Nulls and empty relations holds
here as in the filter. `_sum` over no rows is `null`, not `0`.

`SelectResult` / `IncludeResult` resolve the four keys beside `_count`
(`ResolveAgg`): block → relation → column, typed from the related model.

### Compile

- `selectionOf` collects each block (`aggregateArg` refuses anything but
  `{ select }`), and `buildProjection` hands them to `buildAggregates` after
  `_count`.
- **One lateral per rows clause.** Per relation, every column picked with `true`
  — across all four blocks — rides **one** lateral:
  `left join lateral (select avg(t.qty)::float8 as v0, max(t.added_at) as v1
  from items t where <join> and <live rows>) as c on true`.
  A column with its own rows clause rides its own lateral. `_count`'s lateral
  and the aggregate laterals now share one builder (`relationLateral`): the
  join, the soft-delete flags, the inner `where`, and the i18n lateral when a
  translated column is read.
- **The cell is `aggregate()`'s.** `compile.ts#aggregateValue` is the one source
  for both (`agg.ts#aggValue` now calls it): `where.ts#aggregateExpr`'s native
  expression and cast rules, the JSON transport's exact text carriers (a bigint
  sum or a decimal as `::text`, taken of the aggregate), the opaque text form,
  and the decoder. With a path it refuses custom columns
  (`where.ts#aggregateOf`), as the filter does.
- **Native** (the top level): each cell is `"c".vN as "__aggN"`, and the plan
  kind `aggregate` rebuilds `block → relation → column`. **JSON** (inside an
  embed): the block is
  `jsonb_build_object(relation, jsonb_build_object(column,
  value))`, decoded
  by the same plan. Keys come out in the order the query names them.
- The projection region is count-neutral (`ctx.neutral = true`), so the
  aggregated columns join the level-2 read set and neither `count` nor `place`.

### Live queries

- Each lateral is one scope on the related table, as a projected `_count` is.
  **Beside its embed** (a direct `hasMany` the same level also includes), it
  shares the embed's scope, by the B92 argument (`subscription-membership.md`
  "Include plus its `_count`"): the same join from the same parent rows, so the
  membership conjunct bounds it; the rows clause's own `where` does not bound
  the embed and is dropped from the equality conjuncts
  (`footprint.ts#relationEntries` lists one reference per lateral, exactly as
  `buildAggregates` groups them).
- It is not a membership hop (it has no rows), so a relation projected with two
  laterals, or without its embed, keeps its table at the level-2 floor — unless
  the root pins it and first-hop propagation narrows it.
- A write to a column the lateral does not read (not the aggregated column, the
  join keys, the rows clause's columns or the soft-delete column) never marks.

### Errors

| Input                                                  | Message (shape)                                                                                                       |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| `_avg: true`, a block that is not `{ select }`         | ``cosmo: shop: `select._avg` must be { select: { <relation>: { <column>: true } } }, got true``                       |
| an option beside `select`                              | ``… `include._max` has no option 'where' — `_max` takes { select }``                                                  |
| a to-one or unknown relation                           | `cosmo: _min needs a list relation, got 'shop.owner'` (`_count`'s message, block named)                               |
| a relation mapped to anything but an object            | ``… `select._sum.select.items` takes { <column>: true }, got true``                                                   |
| a pick that is not `true` or an object (`false`)       | ``… `select._sum.select.items.qty` must be true or { where?, withDeleted?, onlyDeleted? }, got false``                |
| an unknown rows-clause key                             | `… has no option 'wher' (did you mean 'where'?) — an aggregated column takes true or where, withDeleted, onlyDeleted` |
| a non-numeric `_avg` / `_sum`, a `_min` Postgres lacks | the filter's `numericOnly` / `minMaxOnly` messages                                                                    |
| a custom column                                        | the filter's `… is a custom column — it has no value to aggregate here`                                               |
| an unknown column                                      | `cosmo: unknown column item.nope`                                                                                     |

### Type cost

`bench/types.ts` gained "an include with relation aggregates" (an `_avg` and a
`_max` with a rows clause, one value read back): **61.0K**, ceiling 67K. Almost
all of it is reading an include's result at all. The same read over
`include:
{ Children: true }` measures 59.0K on this branch and 56.0K before it:
the four new pseudo-field slots in `Select` / `Include` / their results cost
every include result about 3K (5%), and the aggregates themselves about 2K more.
Three cheaper-looking shapes measured worse and were dropped: one conditional
for every pseudo-field (+0.5K), the four blocks as one mapped type (+1.4K), and
testing model keys first in the result mappers (+8.5K). Every other step is
unchanged.

### Tests

- `tests/type-tests.ts` § "Relation aggregates in the projection": each block in
  `include` and `select`, inside an embed, `$outer` in the rows clause, the
  Decimal and bigint carriers on a synthetic pair; rejected: `true`, a text
  `_avg`, a JSON `_min`, a to-one relation, `withDeleted` without `DeletedAt`,
  an unknown rows-clause column, `false`, an option beside `select`.
- `tests/unit/relation_agg_test.ts`: the native and JSON SQL with their decodes,
  the translated lateral, every row of § Errors, the footprint's scopes
  (count-neutral; shared beside the embed; the propagated conjunct), the
  statement cache.
- `tests/integration/relation_agg_test.ts`: every block on both transports
  against the seed (a bigint sum past 2^53, a decimal sum, an empty relation's
  nulls, a translated min in two langs), rows clauses beside `_count` and an
  embed, an update's returned row, and a live query that refreshes on the
  aggregated column and never marks on an unread one.

## Deferred

Each with what would reopen it:

- **Projection**: **built 2026-09-27** (B103, § Projection).
- **Sharing one lateral across identical rows clauses** in the projection (two
  columns, each `{ where: { a: 1 } }`): reopen on a benchmark. Each rows clause
  has its own lateral today; the `true` picks already share one.
- **One subquery for several blocks** that share a rows clause
  (`(select
  count(*) > 2 and avg(x) > 1 from …)`): reopen on a benchmark where
  several aggregate blocks on one relation cost measurably.
- **A rows clause (`where`) on `orderBy` blocks**: reopen on a request.
- **`CustomSql` columns as aggregate targets** (args would ride the block
  entry): reopen on a request, together with `column-refs.md`'s `CustomSql`
  targets.
- **`_count` of a column** (`count(col)`) and **`count(distinct …)`** in a
  relation filter: reopen on a request. `$sql` spells them today.
