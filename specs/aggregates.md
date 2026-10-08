# Aggregates — relation `_count`, aggregate-aware `having`, precise results

Status: implemented in `src/types/`, pinned in `tests/type-tests.ts`.

## Overview

The aggregate surface exists but is shallow. `AggregateQuery` offers
`_count`/`_avg`/`_sum`/`_min`/`_max` and `groupBy` reuses it, but three
capabilities are missing:

1. **Relation `_count` in `include`/`select`** — there is no way to read "this
   article has 12 comments" alongside a row; `OrderBy` can already sort by a
   relation `_count`, but the count itself is unreadable.
2. **Aggregate-aware `having`** — `GroupByQuery['having']` is a plain
   `Where<Model>`, so `HAVING avg(x) > 5` is inexpressible, while SQL-invalid
   filters on ungrouped columns type-check today.
3. **`Date` in `_min`/`_max`** — the field pickers stop at `Numeric | string`,
   and `AggregateResult` maps every value to `number`, which is wrong for string
   and Date columns and ignores SQL's NULL-on-empty-set behavior.

This spec fixes all three: a Prisma-style `_count` (with per-relation `where`
filters) inside `include`/`select`, a `Having` type that accepts aggregate
blocks plus plain conditions on the `by` columns only, and result types that
return each column's own unwrapped type with **precise nullability** — nullable
in `aggregate()` (the set can be empty), non-null in `groupBy()` (a group always
has at least one row) unless the column itself is nullable.

## Goals

- `include`/`select` accept a `_count` pseudo-field:
  `_count: { select: { Comments: true | { where: Where<Comment> } } }`, or the
  `_count: true` shorthand counting every list relation. The result carries
  `_count: { Comments: number }`.
- `having` on `groupBy` accepts `_count`/`_avg`/`_sum`/`_min`/`_max` operator
  blocks and plain column conditions **restricted to the columns listed in
  `by`** — `HAVING content ILIKE …` with `by: ['articleId']` is a compile error,
  as it is in SQL.
- `_min`/`_max` accept `Date` columns; every aggregate result value is typed
  from the column (`_max.createdAt: Date | null`, `_sum` of a `bigint` column is
  `bigint`), not blanket `number`.
- `aggregate()` results are nullable for `_avg`/`_sum`/`_min`/`_max` (empty set
  ⇒ SQL NULL); `groupBy()` results are non-null unless the column is `Nullable`
  (a group exists only if it has rows). `_count` is never null.
- A **relation filter takes `_count`** (added 2026-09-12, backlog B38): "posts
  with at least three comments" is `where: { Comments: { _count: { gte: 3 } } }`
  — a plain number for equality, the number operators otherwise, an inner
  `where` to count only matching rows, and the counted relation's soft-delete
  flags. Compiled as a correlated `(select count(*) >= $n from …)`, the shape
  `some` already emits with `exists`. Beside it, `_avg` / `_sum` / `_min` /
  `_max` test what the related rows add up to, in `where` and `orderBy`
  ([`relation-aggregates.md`](relation-aggregates.md), B102).

## Non-goals

- **No scalar-column `_count` in `include`/`select`** — counting non-null values
  of a column belongs to `aggregate()`'s `_count` field picker, unchanged.
- **No `_count` on to-one relations** (matches Prisma): counting a
  `HasOne`/`BelongsTo` is 0/1 and better expressed as a null check.
- **Aggregation over relation columns** (`_avg` of `Comments.score`) lives in
  [`relation-aggregates.md`](relation-aggregates.md): filters and `orderBy`
  (B102), and projection in `include` / `select` beside `_count` (B103).
- **No new aggregate functions** (median, percentile, bool_and, …) and no window
  functions.
- **No `having` on `aggregate()`** — SQL requires GROUP BY for HAVING to be
  meaningful; conditions on a global aggregate belong in application code.
- `AggregateQuery` does not carry `orderBy`/`page`/`pageSize` (meaningless on a
  one-row result); `GroupByQuery` keeps them (meaningful over groups).

## Approach

### Relation `_count` in `include`/`select` (`inputs.ts`)

A picker over the model's **list relations only** (`HasMany`, `HasManyThrough`),
each countable outright or through a filter:

```ts
export type CountSelect<Model, _RelPart = RelationPart<Model>> = {
  [
    Key in keyof _RelPart as _RelPart[Key] extends Array<unknown> ? Key : never
  ]?: _RelPart[Key] extends Array<infer Ref>
    ? true | ({ where: Where<Ref> } & DeletedFilter<Ref>)
    : never;
};

export type CountArg<Model> = true | { select: CountSelect<Model> };
```

`Include<Model>` and `Select<Model>` each gain the pseudo-field by intersection
(it cannot ride the mapped type — `_count` is not a model key):

```ts
export type Include<Model, Part = RelationPart<Model>> =
  & {/* existing mapped relations */}
  & { _count?: CountArg<Model> };
```

`_count` obeys the existing `select` XOR `include` rule by living inside both:
in `select` it is one of the picked fields; in `include` it augments the default
selection. No new combination rules.

### Filtering by a relation's count (`inputs.ts`, `where.ts`)

`ArrayRelationOperator` — the filter object a list relation takes in `where`,
beside `some` / `none` / `every` — gains the pseudo-operator:

```ts
export type RelationCountFilter<Ref> =
  | number // exactly n
  | (
    & Omit<NumberOperators<number>, 'isNull' | 'AND' | 'OR' | 'NOT'>
    & { where?: Where<Ref> } // count only the related rows matching this
    & DeletedFilter<Ref> // live rows by default, as everywhere
  );

export type ArrayRelationOperator<Model> = {
  some?: Where<Model>;
  none?: Where<Model>;
  every?: Where<Model>;
  _count?: RelationCountFilter<Model>;
  // specs/relation-aggregates.md (B102): one related column each, compared
  // through its own operators plus the same rows clause.
  _avg?: RelationAggNumeric<Model>;
  _sum?: RelationAggNumeric<Model>;
  _min?: RelationAggMinMax<Model>;
  _max?: RelationAggMinMax<Model>;
};
```

A count is never null and needs no nested logic (`AND`/`OR`/`NOT` on the
relation filter's parent do that), so those keys are omitted. `_count` composes
with the existence operators in one object: `{ some: P, _count: { lt: 10 } }` is
"has a P row and fewer than ten rows".

**Compile** (`where.ts#relationPredicate`): the same join geometry as `some` —
`relationJoin` for the target (or the through table and target), the target's
soft-delete predicate unless the flags say otherwise, the inner `where` — but
`(select <condition over count(*)> from … where …)` instead of
`exists (select 1 …)`: the condition goes through `compileValueCondition` with
the count column descriptor the `having` compiler uses, so every number operator
and the plain-value shorthand behave exactly as in `having._count._all`. It sits
in the subquery's select list (since B102;
`(select count(*) …) > $1 and (…) <
$2` planned one SubPlan per operator), and
an ungrouped aggregate always yields one row, so the answer is unchanged. The
relation aggregates share this shape (`where.ts#aggregateRows`). Polymorphic
`BelongsTo` is to-one and does not take it.

**Live queries**: the subquery reads the target table through the same scope
machinery, so the footprint records its table and columns as it does for `some`,
and the equality-pin walker skips it like every relation predicate — a change on
the counted table marks the subscription; nothing new to index.

### `_count` in results (`results.ts`)

```ts
type ListRelationKey<Model, _RelPart = RelationPart<Model>> = {
  [K in keyof _RelPart]: _RelPart[K] extends Array<unknown> ? K : never;
}[keyof _RelPart];

type ResolveCount<Model, Arg> = Arg extends true
  ? { [K in ListRelationKey<Model>]: number }
  : Arg extends { select: infer S } ? { [K in keyof S]: number }
  : never;
```

`SelectResult` and `IncludeResult` resolve the pseudo-field inside their mapped
types (a `Key extends '_count'` branch ahead of the `keyof Model` check), so
`_count` lands in the row exactly where it was requested; filtered entries
(`{ where: … }`) produce the same `number` — the filter narrows the counted
rows, not the type.

### `Date` in `_min`/`_max`, `Decimal` in `_avg`/`_sum` (`query.ts`)

```ts
_avg?: AggNumericFields<Model>; // Numeric | Decimal, + numeric CustomSql (B349)
_sum?: AggNumericFields<Model>;
_min?: MinMaxFields<Model>; // Numeric | string | Date, minus UUID keys
_max?: MinMaxFields<Model>;
```

`Auto<Date>`/`DeletedAt<Date>` columns satisfy `Date` through their
intersections; `KeyOfType`'s `infer T | undefined` branch rescues optional
columns as usual. `Decimal` joins `_avg`/`_sum`; UUID is excluded from
`_min`/`_max` (the `scalars.md` deferral) — Postgres defines min/max for
interval and time but has no `min(uuid)`/`max(uuid)`. `MinMaxFields`
(`inputs.ts`) is the shared key set, reused by `having` and the groupBy
`orderBy` blocks.

### Precise result types (`results.ts`)

`AggregateResult` gains a `Grouped` flag and types every value off the model:

```ts
// null-augmentation: aggregate() can see an empty set; a groupBy group cannot,
// so only the column's own nullability survives there.
type AggNull<Model, K extends keyof Model, Grouped> = Grouped extends true
  ? (null extends Unwrap<Model[K]> ? null : never)
  : null;

export type AggregateResult<Model, Query, Grouped = false> = {
  [Key in keyof Query]: Key extends '_count' ? Query[Key] extends true ? number
    : { [K in keyof Query[Key]]: number } // per-column counts and `_all`
    : Key extends '_avg' ? {
        [K in keyof Query[Key] & keyof Model]:
          // avg() of any numeric is numeric/double — surfaced as number —
          // except over Decimal columns, whose exact numeric result keeps
          // the string carrier (scalars.md).
          | (NonNullable<Model[K]> extends DecimalTag ? string : number)
          | AggNull<Model, K, Grouped>;
      }
    : Key extends '_sum' ? {
        [K in keyof Query[Key] & keyof Model]:
          | NonNullable<Unwrap<Model[K]>> // bigint stays bigint
          | AggNull<Model, K, Grouped>;
      }
    : Key extends '_min' | '_max' ? {
        [K in keyof Query[Key] & keyof Model]:
          | NonNullable<Unwrap<Model[K]>> // Date ⇒ Date, string ⇒ string
          | AggNull<Model, K, Grouped>;
      }
    : never;
};
```

`client.ts`: `aggregate` keeps `AggregateResult<Model, Q>` (Grouped=false);
`GroupByResult` passes `Grouped=true` to its `AggregateResult` half. The
`by`-column half of `GroupByResult` is already precisely typed via `Unwrap`.

### Aggregate-aware `having` (`inputs.ts`, `query.ts`)

`GroupByQuery` becomes generic over the `by` **element union** (not a tuple —
literal element types are preserved by the `ScalarKey` constraint, which is all
`having` needs), defaulting wide. The aggregate members move to a plain
`AggregateFields<Model>` object so this `Omit` never runs over a union (the
`PartitionPruning`/`DeletedFilter` intersections would collapse):

```ts
export type GroupByQuery<
  Model,
  By extends ScalarKey<Model> = ScalarKey<Model>,
> =
  & PartitionPruning<Model>
  & DeletedFilter<Model>
  & Omit<AggregateFields<Model>, 'orderBy'>
  & {
    by: [By, ...By[]]; // non-empty: GROUP BY () is aggregate()'s job
    having?: Having<Model, By>;
    orderBy?: OrderByGroupBy<Model, By>;
  };
```

```ts
type HavingAggOps<Model, Keys extends keyof Model, Value> = {
  [K in Keys]?: Value extends 'column' ? WhereCondition<Model>[K] // _min/_max compare in the column's own type
    : Value extends 'decimal' ? DecimalOperators | string | number
    : NumberOperators<number> | number;
};

export type Having<Model, By extends keyof Model = never> =
  & Pick<WhereCondition<Model>, By & keyof WhereCondition<Model>>
  // Pick alone does NOT reject non-`by` columns through the client — generic
  // inference skips excess-property freshness (the established caveat), so
  // the non-`by` scalars must be never-blocked.
  & { [K in Exclude<ScalarKey<Model>, By>]?: never }
  & {
    _count?:
      // A count is never NULL: no `isNull` (B393).
      & { _all?: CountOperators | number }
      & HavingCountOps<Model, ScalarKey<Model>>;
    // Decimal keys compare Decimal-style (avg/sum of numeric is numeric);
    // UUID keys are excluded from _min/_max like the pickers.
    _avg?:
      & HavingAggOps<Model, KeyOfType<Model, Numeric>, 'number'>
      & HavingAggOps<Model, KeyOfType<Model, Decimal>, 'decimal'>;
    _sum?:
      & HavingAggOps<Model, KeyOfType<Model, Numeric>, 'number'>
      & HavingAggOps<Model, KeyOfType<Model, Decimal>, 'decimal'>;
    // MinMaxKey is spec shorthand, not an exported type — the key set of
    // `MinMaxFields` (src/types/inputs.ts), spelled inline in the real code:
    // Exclude<KeyOfType<Model, Numeric | string | Date>, KeyOfType<Model, UuidTag>>
    _min?: HavingAggOps<Model, MinMaxKey<Model>, 'column'>;
    _max?: HavingAggOps<Model, MinMaxKey<Model>, 'column'>;
  }
  & {
    // Single-or-array like every other closer.
    AND?: Having<Model, By>[] | Having<Model, By>;
    OR?: Having<Model, By>[] | Having<Model, By>;
    NOT?: Having<Model, By>;
  };
```

`client.ts`'s `groupBy` re-checks `having` against the query's actual `by`
columns via an intersection on the parameter type — the two-type-parameter
inference risk is avoided entirely: literal `by` elements survive inference into
`Q`, so `Q['by'][number]` is exactly the grouped keys:

```ts
groupBy: (<Q extends GroupByQuery<Model> = GroupByQuery<Model>>(
  query: Q & { having?: Having<Model, Q['by'][number]> },
) => Q['subscribe'] extends true
  ? PaginatedResult<GroupByQuery<Model>, GroupByResult<Model, Q>>
  : QueryPromise<GroupByResult<Model, Q>[]>);
```

`subscribe` discriminates the return type, the same pattern `findMany` uses:
omitted resolves a plain awaitable array of groups; `subscribe: true` returns
the reactive `PaginatedResult` shown below. (`GroupByResult` is constrained by
shape — `{ by: readonly (keyof Model)[] }` — rather than
`extends
GroupByQuery<Model>`, since the client instantiates `GroupByQuery` with
the i18n `Lang`/`HasI18n` parameters; `i18n.md`.)

### Client-surface examples

```ts
// Relation _count: filtered per relation, or `true` for every list relation.
const article = await client.article.findOne({
  where: { id: 1 },
  include: {
    _count: {
      select: {
        Comments: { where: { parentId: { isNull: true } } }, // top-level only
        Revisions: true,
      },
    },
  },
});
article._count.Comments; // number
const user = await client.user.findOne({ include: { _count: true } });
user._count.Articles; // number

// Date in _min/_max, nullable aggregate() results:
const agg = await client.article.aggregate({
  _avg: { userId: true },
  _max: { createdAt: true },
});
agg._avg.userId; // number | null (empty table ⇒ null)
agg._max.createdAt; // Date | null

// groupBy, awaited: non-null aggregates, aggregate-aware having:
const groups = await client.comment.groupBy({
  by: ['articleId'],
  _count: true,
  _max: { createdAt: true },
  having: {
    articleId: { gt: 10 }, // ok: grouped column
    _count: { _all: { gt: 5 } },
    _max: { createdAt: { gt: new Date('2026-01-01') } },
  },
});
groups[0]._max.createdAt; // Date — a group is never empty

// groupBy with `subscribe: true` returns a reactive PaginatedResult instead.
const live = client.comment.groupBy({
  by: ['articleId'],
  _count: true,
  page: 1,
  pageSize: 20,
  subscribe: true,
});
live.on('data', (d) => d.data[0]._count); // number

// Compile errors:
client.article.findOne({
  include: { _count: { select: { User: true } } }, // to-one: not countable
});
client.comment.groupBy({
  by: ['articleId'],
  having: { content: { contains: 'x' } }, // not in `by`
});
client.comment.groupBy({ by: [] }); // empty `by`
client.article.aggregate({ _avg: { title: true } }); // _avg needs Numeric
```

The assertions live in the "Aggregates" section of `tests/type-tests.ts`:

- `_count` result key set equals the picked relations (`true` shorthand ⇒ all
  list relations); to-one keys rejected in `CountSelect`; `_count` works in both
  `select` and `include`.
- `_max.createdAt` is `Date | null` from `aggregate()` and `Date` from
  `groupBy()`; `_max` over a `Nullable` column stays nullable in `groupBy()`.
- Non-aggregate query members (`where`, …) don't leak into the result (the
  mapped type intersects `keyof Query` with the aggregate ops).
- `having` rejects non-`by` plain columns (via the never-blocks) and accepts
  every aggregate block; logical closers recurse; empty `by` is rejected; `by`
  literal inference holds through the client generic.

## Decisions

| Decision                    | Choice                                                                      | Why                                                                                                                                                    |
| --------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `_count` surface            | Prisma-style `_count.select`, plus filtered counts and the `true` shorthand | Matches the audience's Prisma habits; filtered counts are the feature's real value. Rejected a flat-only `_count: true`.                               |
| Countable relations         | List relations only                                                         | Counting a to-one is a null check; Prisma agrees.                                                                                                      |
| `having` column scope       | Aggregate blocks + plain conditions on `by` columns only                    | Faithful to SQL's HAVING rule; catching ungrouped-column filters at compile time is the point. Rejected unrestricted columns.                          |
| `having` logic closers      | `AND`/`OR`/`NOT` over `Having` itself                                       | Same shape as `Where`'s `LogicalOperator`; HAVING composes in SQL.                                                                                     |
| `having` / `orderBy` `$sql` | A raw aggregate predicate / order expression, as `where`'s (B94)            | The blocks compare one aggregate with a constant; `sum(a) > sum(b)`, `count(distinct …)` and `filter` had no spelling. Contract in `raw-sql.md`.       |
| Result nullability          | `aggregate()` nullable; `groupBy()` nullable only for `Nullable` columns    | SQL-faithful both ways: an empty set nulls global aggregates, but a group can't be empty. Rejected Prisma's blanket `\| null` and a never-null result. |
| `_min`/`_max` values        | `NonNullable<Unwrap<column>>` (+ null augmentation)                         | min/max return a value from the column; `number`-for-everything was simply wrong for string/Date.                                                      |
| `_avg` value                | Always `number`                                                             | Postgres `avg()` returns numeric/double regardless of input width; surfacing `bigint` would be false precision.                                        |
| `_sum` value                | The column's unwrapped type                                                 | `sum(bigint)` overflows `number` silently; keep `bigint` columns `bigint`.                                                                             |
| `by` arity                  | Non-empty tuple, `const`-inferred                                           | `GROUP BY ()` is meaningless here (that's `aggregate()`); the literal tuple powers both `having` and the result's grouped-key half.                    |
| `aggregate()` `having`      | Not added                                                                   | No GROUP BY, no HAVING.                                                                                                                                |

| Relation `_count` in `where` | A pseudo-operator beside `some`/`none`/`every`,
a correlated `count(*)` | Existence operators cannot say "at least three"; the
escape was a `$sql` subquery that also widened the live footprint to the whole
child table. Prisma cannot do it; Drizzle needs a subquery. |

## Edge cases

- **Grouping by an expression** (B253): `by` takes an argless `CustomSql` column
  (`GroupByKey` admits it; app `Custom` and argumented `CustomSql` are
  excluded). The `GROUP BY` and the projection both use its expression, the key
  decodes by its carrier (a `CustomSql<Date>` is a `Date`, B244), and `orderBy`
  / `having` reach it as a `by` column. A live `groupBy` over it reads every
  column of the table (`custom-columns.md`).

- **Aggregating an expression** (B349): the pickers take an argless `CustomSql`
  too — `_avg` / `_sum` a `number` or `bigint` carrier (`AggNumericFields`),
  `_min` / `_max` also `string` and `Date` (`MinMaxFields`) — and so do `having`
  and `orderBy` over them. The aggregate wraps the parenthesised expression with
  the carrier's rules (`avg`/`sum` of a `number` read as `float8`, a `bigint`
  sum exact, `min`/`max` of a `Date` through its text), and the result is typed
  like a real column of the carrier. Not in relation aggregates.

- **Grouping by a column read through a cast** (B302): a date-family column and
  every `opaque` one (`citext`, `ltree`, `hstore`, `inet`, `money`, …) project
  their text (`compile.ts#valueExpr`) but `GROUP BY` the column itself, which
  `orderBy` and `having` then name. Grouped by its text, an opaque column split
  values its type deems equal — `citext`'s `Alice` / `alice` / `ALICE` were
  three groups where `distinct` made one row — and an `orderBy` on it named an
  ungrouped column (42803). A group shows one member's spelling, as `distinct`
  does. Geometry, geography and vector keep grouping by their projection (the
  distance-order exception in `agg.ts#rawGroupKeys`). The live `groupBy` always
  grouped on the column.

- **Empty table, `aggregate()`**: `_avg`/`_sum`/`_min`/`_max` all `null`;
  `_count` is `0`. The types force the null check exactly once, at the global
  aggregate — never per group.
- **`_count` with a filter that matches nothing** is `0`, not null — count never
  nulls.
- **`having` on an aggregate not requested in the output** (e.g. filter on
  `_avg` while selecting only `_count`) is legal SQL and legal here — the blocks
  in `having` are independent of the selection.
- **A model column literally named `_count`** would collide with the
  pseudo-field in `select`/`include` and in `OrderByGroupBy`. `_`-prefixed
  column names are declared reserved (already implicitly true for `orderBy`).
- **Soft-delete interplay** (`soft-delete.md`): relation `_count` counts live
  rows only on soft-deletable relations; the nested `withDeleted`/ `onlyDeleted`
  flags are needed to resurrect deleted rows in a filtered count — its `where`
  carries the same `DeletedFilter` surface as nested reads.
- **i18n interplay** (`i18n.md`): aggregating a translated column
  (`_min: { title: true }`) sees fallback-resolved values, like any other read.
- **`groupBy` on a `Nullable` column**: NULL forms its own group (SQL
  semantics); the result's `by`-half types the key as `Unwrap<Model[K]>`, which
  retains `| null` for nullable columns.
- **`distinct` vs `groupBy`**: unchanged and unrelated; `distinct` stays a
  `findMany` concern.
- **Generic-inference caveat**: `never`-blocks do the work excess-property
  freshness can't through the client's generics; the `having` by-restriction
  relies on `Pick`, not freshness, so it holds under inference.

## Runtime

### What the runtime refuses before compiling

Two claims this spec makes about columns are enforced by the compiler as well as
by the types, because the type layer only reaches callers it can see — a cast, a
generic inference gap, or plain JS gets past it, and the database's own answer
names neither the clause nor the reason.

- **`_sum` and `_avg` need a numeric column.**
  `SelectScalarFields<Model,
  Numeric | Decimal>` says so; the compiler built
  `sum("t0"."name")` anyway and the database answered a bare `42883`. The
  families allowed are `number`, `bigint`, `decimal` and `opaque`. Two edges,
  both measured against Postgres 16 rather than assumed: `interval` is excluded
  although `avg(interval)` exists, because this compiler casts a non-decimal
  average to `float8` and `interval` has no such cast — so it is cosmo's limit
  and reads better as a rejection than as
  `cannot cast type interval to double precision`. An `opaque` column passes
  through, because cosmo does not know its type and the database is the only
  thing that can judge it.
- **`having` and `orderBy` stay inside `by`.** SQL admits a plain column in
  either clause only where it is grouped, and answers `42803` naming the column
  with nothing to say that `by` is the list it is missing from — or which of the
  two clauses produced it. One `by` set now threads through the `having`
  compiler, including its `AND`/`OR`/`NOT` recursion so a nested condition is
  caught at its own path, and through the group ordering. A relation in
  `orderBy` falls out of the same check: it is not in `by`, and a `groupBy` has
  no row to reach through. The live `groupBy` compiler groups identically and
  refuses identically.
- **Four shapes only plain JS reached** (B393). An empty `by` is refused by name
  (it was "internal: joinFragments over an empty list"); a picker value other
  than `true` is refused (`_avg: { score: false }` computed the average —
  admitting `false` later is additive, retracting it would not be); a key in
  `having` that is neither a block nor a column is "not an aggregate block or a
  column", with a did-you-mean over both, where it was "not one of the grouped
  columns"; and `isNull` under a `_count` in `having` is refused through `NOT` /
  `AND` / `OR` — a count is never NULL, so it compiled a constant. The types
  drop `isNull` from the count operators too (`CountOperators`).

The type layer covers both clauses. `Having<Model, By>` is
`Pick<WhereCondition<Model>, By>` plus a `never` for every other scalar, and
`OrderByGroupBy<Model, By>` (B80, 2026-09-20) is
`Pick<OrderByScalar<Model>, By>` plus a blocking marker for every other scalar,
the aggregate blocks untouched. The client re-checks both against the query's
actual `by` through its parameter intersection. _Probed:_ the marker cannot be
`never` there. While the client infers Q, a key of that block reads its property
type, and under `never` the `'asc'` literal widens to `string`, so the candidate
fails Q's constraint. Q then falls back to the constraint, with every column
grouped, and the check passes whatever was written. `having`'s values are
operator objects and survive the widening.

`errors.md` "Input the database never sees" states the general line.

- SQL generation for filtered relation `_count` (LATERAL vs correlated subquery)
  and HAVING pushdown are runtime query-builder concerns, not typed here.
- Aggregates inside nested relation reads (`include: { Comments: { _avg: … } }`)
  are not modeled — _closed 2026-09-25_. Prisma's only nested aggregate is the
  relation `_count`, which cosmo has (select, where, orderBy); anything else is
  a `groupBy` on the child keyed by the parent's FK (live-capable), or a
  `CustomSql` column over a subquery that names its `reads` (B90) when it must
  ride the parent row.
- `subscribe` semantics for aggregate/groupBy are unchanged, owned by
  `subscriptions.md`.
