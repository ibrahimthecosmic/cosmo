# Column references — `$ref`, `$outer`, `$root`

Status: **specified 2026-09-25; built in five stages, 2026-09-25/26** (backlog
B99) — `$ref` in `where`, the `$outer` / `$root` scope chain, relation `_count`
operands and `having` references, references in `update` data, and the
structured families' operands and order operands (§ Delivery).

## Overview

A filter compares a column with a constant. Comparing it with **another column**
— a post edited after it was published, an order line priced above its product's
list price, a comment written by its own post's author — has had one spelling,
`where.$sql` (`raw-sql.md`), and `$sql` pays for being general:

- the compile **bypasses the statement cache** (a builder function has no
  canonical shape), so the query compiles on every call;
- a live query's footprint **widens to every column** of the table, so writes to
  columns the comparison never reads refresh it anyway;
- **nothing is checked**: a `text` column against a `timestamptz`, a misspelled
  column, a column of another table — all reach Postgres.

Prisma's field references (`prisma.product.fields.cost`) cover the first example
only: two fields of the same model, inside `where`.

This spec adds **column references**: a plain-data operand,
`{ $ref: 'publishedAt' }`, accepted wherever an operator takes a value of the
column's class. Three keys say which row the path starts from:

- **`$ref`** — the row the condition is on, or a row reached from it through
  to-one relations (`'Post.publishedAt'`, `'Order.Customer.creditLimit'`);
- **`$outer`** — the row one level out: the row enclosing a relation filter, or
  the parent row of an include's `where`;
- **`$root`** — the row the enclosing `where` filters at its top level.

References are shape, not values: they cache, they register exact footprints,
and they are typed as literal unions of the paths that can meet the operator — a
misspelled path, an incomparable column, a list relation, or `$outer` where no
outer row exists fails to compile, and the editor completes paths. The runtime
checks the same rules for callers the type layer never saw.

```ts
// Same row: posts edited after they were published.
await client.post.findMany({
  where: { updatedAt: { gt: { $ref: 'publishedAt' } } },
});

// Through a to-one relation: comments written before their post went live.
await client.comment.findMany({
  where: { createdAt: { lt: { $ref: 'Post.publishedAt' } } },
});

// Correlated: posts their own author commented on; and each post with only
// the author's own replies included.
await client.post.findMany({
  where: { Comments: { some: { authorId: { eq: { $outer: 'authorId' } } } } },
  include: {
    Comments: { where: { authorId: { eq: { $outer: 'authorId' } } } },
  },
});

// Writes read the row too: backfill publishedAt from createdAt.
await client.post.updateMany({
  where: { publishedAt: { isNull: true } },
  data: { publishedAt: { $ref: 'createdAt' } },
});
```

## Goals

- **Typed end to end.** A path is a string literal drawn from a union the type
  layer computes per operand position: the model's columns of a **comparable
  class**, and the same through up to two to-one hops. `$outer` / `$root` exist
  only where there is such a row. Completion lists the legal paths; everything
  else is a compile error pointing at the string (probed, § Types).
- **Checked at runtime by the same rules.** A JavaScript caller, a cast, or a
  query built at runtime reaches a `CosmoError` naming the path in the query,
  what arrived, and the nearest legal name — never a Postgres error about an
  alias (`errors.md` "Input the database never sees").
- **One statement.** A reference is a qualified column, an outer correlation, or
  a correlated scalar subquery for a hop — all inside the single statement
  (`query-compilation.md`).
- **Cached.** A reference is a shape bit: queries with the same references share
  one cached statement (`statement-cache.md`), and a read with references keeps
  a canonical key for the read cache.
- **Live queries stay precise.** The footprint records exactly the referenced
  columns (and each hop table's join and referenced columns) in the region the
  reference sits in; never `'all'`, never under-invalidating.
- **Past Prisma**: across to-one relations, correlated inside relation filters
  and include filters, in `update` data, against relation counts, between
  aggregates in `having`, and across ranges, PostGIS, pgvector, lists and
  full-text search.
- **No new metadata.** The artifact already carries relations, decode families,
  `pgType`, SRIDs, dimensions, and the i18n and soft-delete wiring.

## Non-goals

- **No expressions.** `price > cost * 1.2` stays `$sql`, or a `CustomSql` column
  (`custom-columns.md`) when it is worth declaring. A reference is a column,
  never arithmetic on one.
- **No references in `select`.** An ad-hoc computed field is what
  `custom-columns.md` cut; `CustomSql` is the declared form.
- **No ordering by a reference.** Order keys stay columns; a reference appears
  in `orderBy` only as the operand of a distance or rank order (§ Order
  operands).
- **No references across to-many relations.** A list has no single value. The
  comparison moves inside the relation filter:
  `Comments: { some: { … { $outer }
  } }`, `_count`, `every`, `none`.
- **No references where the contract is a plain value**: `create` / `createMany`
  payloads (there is no row to read yet), `UniqueWhere` (the singular verbs,
  `cursor`, `connect` — `unique.md`), `isNull`, pagination members.
- **No references in JSON.** A JSON position — a filter operand, a replacement
  document, a patch value — is a document, and `{ "$ref": "#/definitions/x" }`
  is a legitimate one (JSON Schema writes them). JSON-path operands are deferred
  (§ Deferred).
- **No per-hop visibility flags.** A hop reads the related row the way a
  relation filter does; there is no `withDeleted` inside a reference.
- **`createValidators` accepts no references.** A payload that arrived must not
  choose which column a value is copied from (§ Validators).

## The surface

Examples use `examples/blog`'s schema (authors, posts, comments) where it has
the columns, and small illustrative models (orders, teams, ledgers) where it
does not.

### Spelling

A reference is a plain object with exactly one of `$ref`, `$outer`, `$root`,
whose value is a dotted path; in equality positions it may also carry
`nullsEqual` (§ Nulls):

```ts
{ $ref: 'publishedAt' }
{ $ref: 'Order.Customer.creditLimit' }
{ $outer: 'authorId' }
{ $root: 'publishedAt' }
{ $ref: 'billingAddress', nullsEqual: true }
```

It stands wherever the operator takes a value of the column's class:

- an operator's value: `updatedAt: { gt: { $ref: 'publishedAt' } }`;
- the equality shorthand, wherever a plain-value shorthand exists:
  `authorId: { $ref: 'Post.authorId' }`;
- `in` / `notIn`, as one reference to a **list** column:
  `role: { in: { $ref: 'Team.allowedRoles' } }` (`= any(…)`);
- a nested operand:
  `dWithin: { from: { $ref: 'Store.location' }, distance:
  { $ref: 'Store.radiusM' } }`;
- an `update` value or an update op's operand (§ Writes);
- a `having` operand (§ Aggregates and counts);
- a `distanceFrom` / `rank` operand in `orderBy` (§ Order operands).

Plain data, not a helper function or a Prisma-style `fields` object, for four
reasons, the last one measured:

1. **The statement cache.** A plain object is canonical, so the compiler reads
   the path without binding it and it lands in the shape key as a literal. A
   function or class instance has no canonical form and would bypass the cache,
   as `$sql` does.
2. **Serializable.** A filter DSL, a saved view, a queue message can carry it.
3. **Completion.** The path is a string literal in a contextually typed slot;
   the editor offers the union directly. A generic helper `ref(path)` gets
   completions only through return-type inference.
4. **Errors.** Probed on `tests/models.ts` (a mock of the slot types, § Types):
   the plain form's error is
   `Type '"nonsense"' is not assignable to type
   'PathsOf<User, "string">'`,
   pointing at the string. The helper's names the whole call and prints the full
   union of legal paths three times over.

### Paths

- `'col'` — a column of the row.
- `'Rel.col'`, `'Rel.Rel2.col'` — through **to-one** relations: `BelongsTo`
  (monomorphic), `HasOne`, `HasOneThrough`. Each hop reads the related row the
  way a relation filter reads it: a soft-deleted row is missing
  (`soft-delete.md`), and a missing row makes the value `NULL`.
- The last segment names a **real column**: plain, `Generated`, `Hidden`,
  translated (read in the query's `lang` through the fallback chain, as a filter
  on it would be), key columns, and the cosmo-owned `updatedAt`, `version`,
  `deletedAt`. Not `Custom` (no SQL value), `CustomSql` (needs args; §
  Deferred), `Json` or `TsVector` (no comparison class).
- The type layer offers paths of **up to two hops**; the runtime compiles any
  depth. Deeper reach is spelled by nesting relation filters and naming the far
  row with `$root` / `$outer`, which costs the type layer nothing extra.

A path segment never contains a dot. `pull` keeps a dot a column's name holds
(`"a.b"` becomes the property `a.b`, B157), and such a property, like a
hand-written one, is unreachable by reference; it filters, selects and writes
like any other.

### Which row: `$ref`, `$outer`, `$root`

| Key      | Starts from                                                                                                                                                                                                                                       | Offered                                            |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `$ref`   | the row the condition is on                                                                                                                                                                                                                       | every position that takes a reference              |
| `$outer` | the row one level out: the row enclosing a relation filter (`some` / `every` / `none`, a to-one filter, each polymorphic arm, a relation `_count`'s or aggregate's inner `where`), or the parent row of an include's or `_count` select's `where` | inside those `where`s                              |
| `$root`  | the row the enclosing `where` object filters at its **top level**: the query's own row for the query's `where`, the included row for an include's `where`, the counted row for a `_count` select's `where`                                        | inside a relation filter (at the top it is `$ref`) |

```ts
await client.post.findMany({
  where: {
    // here: $ref → the post
    Comments: {
      some: {
        // here: $ref → a comment · $outer → the post · $root → the post
        Author: {
          // here: $ref → its author · $outer → the comment · $root → the post
          createdAt: { gt: { $root: 'publishedAt' } },
        },
      },
    },
  },
  include: {
    Comments: {
      where: {
        // here: $ref → a comment · $outer → the post · no $root (the top)
        authorId: { eq: { $outer: 'authorId' } },
      },
    },
  },
});
```

The first query reads "posts with a comment by someone who signed up after the
post was published" — `$outer` cannot say it (inside `Author`, the outer row is
the comment), which is what `$root` is for.

`$root` is scoped to one `where` object, not to the whole query: inside an
include's `where` it names the included row, never the query's root. The
narrower scope is what keeps the type layer from threading a root type through
`Include` / `Select` (§ Types); an include's parent is `$outer`.

References are offered in `where`, `having`, `update` data and order operands.
In `having`, data and order operands only `$ref` exists (there is no enclosing
row), and `having`'s `$ref` names a `by` column or an aggregate (§ Aggregates
and counts).

### Classes: which columns can meet

Every column has a **class**; a reference is legal when its target's class is
the one the operator takes. The classes are chosen so that every legal pair has
a Postgres operator, and every pair Postgres refuses is refused first, by name.

| Class              | Columns (decode family)                   | Notes                                                                                       |
| ------------------ | ----------------------------------------- | ------------------------------------------------------------------------------------------- |
| `numeric`          | `number`, `bigint`, `decimal`             | int2/4/8, float4/8, numeric meet through Postgres's cross-type operators and implicit casts |
| `string`           | `string`                                  | text, varchar, char                                                                         |
| `boolean`          | `boolean`                                 |                                                                                             |
| `date`             | `date`                                    | timestamptz, timestamp, date; a mixed comparison converts through the session `TimeZone`    |
| `time`             | `time`                                    | time, timetz                                                                                |
| `interval`         | `interval`                                |                                                                                             |
| `uuid`             | `uuid`                                    | never `string`: Postgres has no `uuid = text`                                               |
| `bytes`            | `bytes`                                   |                                                                                             |
| `enum:<type>`      | `enum:<type>`                             | the same enum type; two enum types never meet (no operator), whatever their labels          |
| `range:<flavor>`   | `range:<flavor>`                          | the same flavor                                                                             |
| `geometry:<srid>`  | `geometry`                                | the same SRID (PostGIS raises on mixed SRIDs)                                               |
| `geography:<srid>` | `geography`                               | the same SRID                                                                               |
| `vector:<dims>`    | `vector`                                  | the same declared dimensions; an undeclared side is left to pgvector at execution           |
| `opaque:<type>`    | `opaque`                                  | the same Postgres type, typmods ignored                                                     |
| `list:<class>`     | `scalarList:*`                            | element classes match                                                                       |
| —                  | `json`, `tsvector`, `Custom`, `CustomSql` | never the target of a reference                                                             |

Verified on Postgres 18.6 and 13.23 (2026-09-25): `uuid = text`,
`mood = feeling` (two enum types, same labels), `int4range @> bigint`,
`integer[] @> bigint[]` and `varchar[] @> text[]` all fail with "operator does
not exist"; `int4 = any(int8[])`, `text = any(varchar[])`, `time < timetz`,
`timestamp < timestamptz`, `date < timestamptz`, `float8 < numeric` and
`int4 is not distinct from numeric` all work. On 13, `array_remove`, `array_cat`
and `array_append` take no mixed element types (14 widened them to
`anycompatible`).

### Operator coverage

A reference is used **uncast** wherever Postgres's operators already take the
pair, and **cast exactly as a constant operand is cast** wherever the constant
path casts (polymorphic operators, which need identical types):

| Subject                                               | Operators                                                                                                                            | Operand class                 | Compiles to                                                                                                    |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------- | -------------------------------------------------------------------------------------------------------------- |
| any family with identity                              | `eq`, `neq`, the shorthand                                                                                                           | the subject's                 | `a = b`, `a <> b`; with `nullsEqual`, `a is not distinct from b`, `a is distinct from b`                       |
| numeric, decimal, date, time, interval, string (B116) | `lt`, `lte`, `gt`, `gte`                                                                                                             | the subject's                 | `a < b` …                                                                                                      |
| any family with identity                              | `in`, `notIn`                                                                                                                        | `list:<subject's class>`      | `a = any(b)`, `not (a = any(b))`                                                                               |
| string                                                | `contains`, `startsWith`, `endsWith`                                                                                                 | `string`                      | `strpos(a, b) > 0`, `starts_with(a, b)`, `right(a, char_length(b)) = b` — `b` is literal text, never a pattern |
| string                                                | `like`, `iLike`, `similarTo`                                                                                                         | `string`                      | `a like b` … — `b` is the pattern                                                                              |
| string, list                                          | `length.*`                                                                                                                           | `numeric`                     | the number operators over `char_length(a)` / `coalesce(cardinality(a), 0)`                                     |
| list                                                  | `eq`, `neq`, `lt`, `lte`, `gt`, `gte`, `contains`, `containedBy`, `overlap`                                                          | the subject's list class      | `a @> b::<a's array type>`                                                                                     |
| range                                                 | `eq`, `neq`, `overlaps`, `contains`, `containedBy`, `adjacent`, `strictlyLeft`, `strictlyRight`, `notExtendsRight`, `notExtendsLeft` | the subject's range class     | `a && b` …                                                                                                     |
| range                                                 | `containsElement`                                                                                                                    | the element's class           | `a @> b::<element type>`                                                                                       |
| range                                                 | `in`, `notIn`                                                                                                                        | a list of the subject's range | `a = any(b)`                                                                                                   |
| geometry, geography                                   | every operator taking a `GeoArg`; `dWithin.from`                                                                                     | the subject's geo class       | `ST_Intersects(a, b)` …, `ST_DWithin(a, b, d)`                                                                 |
| geometry, geography, vector                           | `dWithin.distance`                                                                                                                   | `numeric`                     | the distance argument                                                                                          |
| vector                                                | `dWithin.from`                                                                                                                       | the subject's vector class    | `a <-> b <= d` (per metric)                                                                                    |
| tsvector                                              | `query`                                                                                                                              | `string`                      | `a @@ websearch_to_tsquery(<config>, b)` — a saved search in a column                                          |
| a `CustomSql` subject                                 | its value type's operators                                                                                                           | the value type's class        | the expression against `b`                                                                                     |
| relation `_count`                                     | the number operators, the shorthand                                                                                                  | `numeric`, on the owner row   | `(select count(*) …) > b`                                                                                      |
| `Json`                                                | —                                                                                                                                    | none                          | (§ Non-goals)                                                                                                  |

`in` takes one list reference or a list of values, never a list mixing constants
and references; "equals one of these columns" is an `OR` of `eq`s.

A list's `eq` / `neq` and a range's take `nullsEqual` like any equality. The
structured families have **no equality shorthand** against a column, as they
have none against a value: `{ slot: { $ref: 'other' } }` on a range, a list, a
geo, vector or tsvector column is refused by name ("name the operator"). A
nested operand object (`dWithin`) takes references in its members, never as the
whole: `dWithin: { $ref: … }` is refused, saying it takes `{ from, distance }`.

### Nulls

`eq` / `neq` against a reference follow **SQL's rule**, as they do against a
constant, in Prisma, and in raw SQL: if either side is `NULL` the comparison is
unknown and the row is not returned. `nullsEqual: true` on the reference (or on
the shorthand) switches to the null-safe forms:

```ts
// Orders shipped somewhere other than the billing address, including the
// ones where exactly one of the two is missing.
await client.order.findMany({
  where: {
    shippingAddress: { neq: { $ref: 'billingAddress', nullsEqual: true } },
  },
});
// shipping_address is distinct from billing_address
```

`nullsEqual` exists on the equality positions only — `eq`, `neq` and the
shorthand; `lt` / `gt` / `in` / the rest keep SQL's rule and refuse the key. A
hop to a missing row is `NULL` like any other. `NOT` over an unknown comparison
stays unknown, so a row with a `NULL` side is in neither `P` nor `NOT P` — the
behavior nullable columns already have. (User decision, 2026-09-25: SQL's rule
by default, null-safe by opt-in.)

### Writes: references in `update` data

`update`, `updateMany`, `upsert`'s `update` branch, nested `update` payloads and
a bare belongs-to update payload take references in their values:

```ts
// Replacement: backfill a column from another.
await client.post.updateMany({
  where: { publishedAt: { isNull: true }, createdAt: { lt: cutoff } },
  data: { publishedAt: { $ref: 'createdAt' } },
});

// Numeric ops take a numeric operand: pay out each account's pending credit.
await client.account.updateMany({
  where: { pending: { gt: 0 } },
  data: { balance: { increment: { $ref: 'pending' } }, pending: 0 },
});

// List ops: keep a status history before changing the status.
await client.order.update({
  where: { id },
  data: { history: { push: { $ref: 'status' } }, status: 'shipped' },
});

// Denormalize through a hop.
await client.invoice.updateMany({
  where: { currency: { isNull: true } },
  data: { currency: { $ref: 'Account.currency' } },
});
```

| Position                                       | Operand                                                     | Compiles to                                               |
| ---------------------------------------------- | ----------------------------------------------------------- | --------------------------------------------------------- |
| a replacement value                            | the column's class; a never-null path for a NOT NULL column | `set col = b` — no cast, so the assignment cast applies   |
| `increment`, `decrement`, `multiply`, `divide` | `numeric`                                                   | `set col = ((col + b) …)` in the documented fold order    |
| a list's `set`                                 | the column's list class                                     | `set col = b`                                             |
| a list's `push`                                | the element class, or the list class                        | `array_cat(coalesce(col, '{}'), <b as an array>::<type>)` |
| a list's `remove`                              | the element class                                           | `array_remove(col, b::<element type>)`                    |

- **Every reference reads the row as it was before this `UPDATE`** — Postgres's
  own `SET` semantics. `{ a: { $ref: 'b' }, b: { $ref: 'a' } }` swaps;
  `updatedAt` and `version` read their pre-update values although cosmo writes
  them in the same statement; a hop follows the pre-update foreign key even when
  the same payload re-points it through `connect`.
- **No cast on a replacement.** The constant path casts every parameter to the
  column's declared type, and a cast to `character varying(n)` truncates — the
  documented reason validators exist (`tests/integration/validate_test.ts`, "a
  varchar overflow"). A reference is never cast in a `SET`, so an over-long
  value raises `22001` instead (verified: `update t set v = 'abcdef'` on a
  `varchar(3)` column raises). List-op operands are cast, because the array
  functions on Postgres 13 take no mixed types.
- **Nullability is typed.** A NOT NULL column accepts only paths that cannot be
  `NULL`: a non-nullable column, reached through hops that are neither optional
  nor into a soft-deletable model (a soft-deleted parent reads as missing). A
  numeric op's operand follows its column's rule, since `col + NULL` is `NULL`;
  a list's `push` and `remove` take any path, since neither can null the column.
  What the types cannot see — a JavaScript caller, or a translated column, typed
  like any other though a row with no translation reads `NULL` — meets
  Postgres's `23502` as the typed `NotNullViolationError`.
- **A list's elements are values.** A reference is the whole list (a
  replacement, `set`) or one element of `push` / `remove`, never an element of
  an array: `tags: ['a', { $ref: 'slug' }]` is refused by name, where binding it
  would stringify the object into the literal.
- **Translated columns**: a reference to one reads it in the write's `lang`
  through the fallback chain, the value the matching read would return.
- Not in `create` / `createMany` (no row yet), and no `$outer` / `$root` in data
  (§ Deferred).

### Aggregates and counts

**Relation `_count` filters** take a reference as the count's operand, resolved
on the **owner** row, the row the relation key sits on. The shorthand is
equality, like `_count: 3`:

```ts
// Teams over their seat limit.
await client.team.findMany({
  where: { Members: { _count: { gt: { $ref: 'seatLimit' } } } },
});
// Threads with fewer outside replies than the thread asks for: the operand is
// the thread's column, and the inner where's `$outer` is the thread too.
await client.thread.findMany({
  where: {
    Replies: {
      _count: {
        lt: { $ref: 'minReplies' },
        where: { authorId: { neq: { $outer: 'authorId' } } },
      },
    },
  },
});
```

**`having`** takes `$ref` naming a `by` column or an aggregate of the grouped
rows — `'_count._all'`, `'_count.<col>'`, `'_sum.<col>'`, `'_avg.<col>'`,
`'_min.<col>'`, `'_max.<col>'` — in the class the aggregate produces (`_count`,
`_sum`, `_avg` are `numeric`; `_min` / `_max` keep the column's class). No hops,
no `$outer` / `$root`: a group has no row of its own to hop from.

```ts
// Accounts whose debits exceed their credits.
await client.entry.groupBy({
  by: ['accountId'],
  _sum: { debit: true, credit: true },
  having: { _sum: { debit: { gt: { $ref: '_sum.credit' } } } },
});
```

That closes the commonest case B94 opened `having.$sql` for, typed and cached;
`$sql` stays for `count(distinct …)`, `filter`, and arithmetic.

### Order operands

`distanceFrom` (geometry, geography, vector) and `rank` (tsvector) take a `$ref`
— hops allowed, no `$outer` / `$root`:

```ts
// Longest deliveries first.
await client.delivery.findMany({
  orderBy: { pickup: { distanceFrom: { $ref: 'dropoff' }, dir: 'desc' } },
});
// Items farthest from their category's centroid: the outliers.
await client.item.findMany({
  orderBy: {
    embedding: {
      distanceFrom: { $ref: 'Category.centroid' },
      metric: 'cosine',
      dir: 'desc',
    },
  },
});
```

Cursor pagination keeps working: the anchor recomputes each order expression on
the anchor row (`compile.ts` builds the order items over an anchor scope), so a
reference in an operand resolves to the anchor's own column, which is exactly
the keyset's value.

In a `groupBy`, the operand resolves against the group, as `having` does: a `by`
column or an aggregate (`OrderByGroupBy`'s by-column keys come from
`OrderByScalar` over `GroupScope`). A geo or vector `by` column is grouped by
its projected form (GeoJSON, the vector's text), which a distance cannot read —
`distanceFrom` in a groupBy failed with 42803 for constants too, found building
this stage — so when the order has a distance, those columns group by themselves
as well (`agg.ts#rawGroupKeys`; `geography`, `geometry` and `vector` all have
btree equality).

## Types (`inputs.ts`, `operators.ts`, `query.ts`)

As built, stages 1 to 5 (`src/types/inputs.ts` "Column references" and
"References in data").

```ts
/** The class a column compares in (§ Classes); `never` for a type no
 * reference names (Json, TsVector, Custom, CustomSql). Read off the family
 * tags' marker members, never through `Unwrap` (§ Cost). */
export type RefClass<T> = RefClassOf<NonNullable<T>>;

/** Keys that are not relations: array-ness by element type against
 * primitives, to-one-ness by the tags' `__belongsTo` / `__hasOne` /
 * `__oneThrough` markers — not RelationKey / ScalarKey (§ Cost). */
type ColumnKey<Model> = …;

/** The columns of `Model` whose class is exactly `C` — equal both ways, so an
 * enum whose labels are a subset of another's does not pass for it. */
type RefColumn<Model, C> = …;

/** Each monomorphic to-one relation, mapped to its target, read off the
 * tag's `__belongsToRef` / `__hasOneRef` / `__oneThroughRef` member. */
type RefHops<Model> = …;

/** Dotted paths from `Model` to a column of class `C`, at most two hops. */
export type RefPath<Model, C, Depth extends 0[] = []> =
  | RefColumn<Model, C>
  | (Depth['length'] extends 2 ? never
    : RefHops<Model> extends infer Hops ? {
        [K in keyof Hops & string]: [Hops[K]] extends [never] ? never
          : `${K}.${RefPath<Hops[K], C, [...Depth, 0]> & string}`;
      }[keyof Hops & string]
    : never);

export type RefScope = { self: unknown; outer: unknown; root: unknown };
export type TopScope<Model> = { self: Model; outer: never; root: never };

/** One level into a relation filter from `S` (whose row is `Model`); a
 * position without references (`S = never`) stays without them. */
type Into<S extends RefScope, Target, Model> = [S] extends [never] ? never
  : {
    self: Target;
    outer: Model;
    root: [S['root']] extends [never] ? Model : S['root'];
  };
/** An include's or a `_count` select's `where`: the top of its own tree. */
type EmbedScope<Target, Parent> = { self: Target; outer: Parent; root: never };

/** One key's arm: `never` without a row or a path reaching `C`; the other
 * two keys are blocked, so a reference carries exactly one. */
type RefArm<Key extends RefKeyName, Model, C> = [Model] extends [never] ? never
  : RefPath<Model, C> extends infer Path ? [Path] extends [never] ? never
    : { [K in Key]: Path } & { [K in Exclude<RefKeyName, Key>]?: never }
  : never;

/** `never` when no path reaches class `C` from any row: the operand does
 * not appear. */
export type ColumnRef<S extends RefScope, C> =
  | RefArm<'$ref', S['self'], C>
  | RefArm<'$outer', S['outer'], C>
  | RefArm<'$root', S['root'], C>;

/** The operand kit each operator set is instantiated with (operators.ts):
 * ordering operands, equality operands (`nullsEqual`), list operands. */
export type RefKit = { value: unknown; eq: unknown; list: unknown };
export type NoRefs = { value: never; eq: never; list: never };
/** `NoRefs` when the position takes none (`S = never`) or the column has no
 * class. */
type Kit<S extends RefScope, C> = [S] extends [never] ? NoRefs
  : [C] extends [never] ? NoRefs
  : {
    value: ColumnRef<S, C>;
    eq: ColumnRef<S, C> & { nullsEqual?: boolean };
    list: ColumnRef<S, `list:${C & string}`>;
  };
```

- **Operator sets take the kit** as a defaulted parameter:
  `NumberOperators<Num, R extends RefKit = NoRefs>` with `eq?: Num | R['eq']`,
  `lt?: Num | R['value']`, `in?: Num[] | R['list']`, and the same for every
  family in `operators.ts`. Every existing use keeps `NoRefs` — JSON filters in
  particular, which is how JSON positions refuse references at the type level.
  `StringOperators<R, L>` and `ScalarListOperators<T, L>` take a second kit for
  `length`, whose operands are `numeric`.
- **`WhereCondition<Model, S extends RefScope = TopScope<Model>>`** instantiates
  each key's operator set with `Kit<S, RefClass<Model[Key]>>`, and adds
  `Kit<…>['eq']` to the shorthand where a plain-value shorthand exists. Relation
  keys pass `Into<S, Target, Model>` into the nested `where` (`some` / `every` /
  `none`, to-one, `RelationCountFilter`'s `where`); `RelationCountFilter`'s own
  operators take `Kit<S, 'numeric'>` — the owner's scope.
- **`Where<Model, Unique = false>`** keeps its signature; its non-unique branch
  becomes `WhereIn<Model, TopScope<Model>>`, and `LogicalOperator`'s `AND` /
  `OR` / `NOT` recurse through `WhereIn` with the same scope.
- **Includes**: `NestedManyRead<T, Parent>` and `CountSelect` give their `where`
  the scope `EmbedScope<T, Parent>` = `{ self: T; outer: Parent; root: never }`.
  `Include<Model>` already knows `Parent` — no new parameter on `Include` /
  `Select`. The embedded `OffsetFindManyQuery` (through `FindOneQuery`) gains a
  defaulted scope parameter for its `where` (built:
  `S extends RefScope =
  TopScope<Model>`, after `Lang` and `HasI18n`).
- **`ArrayRelationOperator<Model, S, O>`** and
  **`RelationCountFilter<Model, S, O>`** take the related rows' scope `S`,
  defaulted to `TopScope<Model>`, and the owner row's scope `O` (default
  `never`: no references) for the count's operands and its shorthand, which
  takes `Kit<O, 'numeric'>['eq']` beside a number; `LogicalOperator<Model, S>`
  likewise. `WhereIn<Model, S>` is exported beside `Where` for code that names a
  scoped `where`.
- **`Having<Model, By>`**: operands are
  `{ $ref: (By & RefColumn<Model, C>) |
  AggPath<Model, C> }` (plus
  `nullsEqual` on equality), `AggPath` spelling the aggregate paths of §
  Aggregates and counts. Built as a scope, `GroupScope<Model, By>` (`self`,
  `outer`, `root` all `never`, plus a `group` member), which `Kit` recognizes
  and answers with the group's paths; the by-column conditions are
  `WhereCondition<Model, GroupScope<Model, By>>`, and the aggregate blocks
  instantiate their operator sets with the group's numeric kit.
- **The client's `groupBy`** re-checks `having` against the query's own `by`
  with a check type (`client.ts#HavingByCheck`), not the plain intersection
  member it used before. Found building stage 3: as a contextual type, the
  generic path set (`Q['by'][number] & RefColumn`) widened a reference's literal
  to `string`, `Q` failed its constraint and fell back to the by-wide default —
  a non-`by` reference passed and the result type widened. A conditional on `Q`
  is deferred during inference and resolves after it.
- **`UpdatePayload`** (built in stage 4): each scalar value slot adds
  `ColumnDataRef<Model, Key>` =
  `DataRef<Model, RefClass<Model[Key]>,
  Nullable>`, whose `$ref` is `RefPath`
  for a nullable column and `SolidPath` for a NOT NULL one — `RefPath`'s shape
  over `SolidColumn` (the class's columns without `null`) and `SolidHops`
  (`RefHops` narrowed to required, monomorphic belongs-to hops into models
  without a `DeletedAt` key). Numeric op operands take the column's
  `ColumnDataRef` (its class is `numeric`). List columns pass `ListDataRefs` to
  `ScalarListUpdate<Type, R>`'s new kit: `set` the column's own, `push` an
  element or a list of any nullability, `remove` an element. No `$outer` /
  `$root` arm. `CreatePayload` is unchanged. `DataRef` is an **object type
  literal with the paths inside it**: a conditional on the paths, or an alias
  taking them as a type argument, resolves where the slot is instantiated, so
  every update computed the path unions of the columns it wrote, constants
  included (§ Cost, stage 4).
- **The structured families** (stage 5): `ScalarListOperators<Type, R, L>` (the
  list's own kit `R` before `length`'s `L`), `RangeOperators<E, R, El>` (`El`
  the element class's kit, for `containsElement`: `numeric` for the int and num
  flavors, `date` for the rest), `GeometryOperators<Srid, R, N>` /
  `GeographyOperators<Srid, R, N>` (`N` the numeric kit of `dWithin.distance`),
  `VectorOperators<R, N>` and `TsVectorOperators<R>` (the string kit), every one
  defaulting to `NoRefs`. No shorthand arm is added.
- **Vectors meet by dimensions, loosely**: `RefColumn` sends a vector class to
  `VectorColumn`, where either class may contain the other — the undeclared
  `vector:${number}` meets every vector, as at runtime (`refs.ts#meets`).
  Evaluated once per (model, class), outside the per-key mapped type.
- **`OrderByScalar<Model, _ScalarPart, S = TopScope<Model>>`**: `distanceFrom`
  and `rank` add `Kit<S, C>['value']` — the order key's own row (`$ref` only:
  `TopScope` has no outer or root), and under `OrderByGroupBy` the group's paths
  through `GroupScope<Model, By>`.
- **`PrunedWhere`**: the partition-key conditions take no references
  (`WhereCondition<Model, never>`). Postgres prunes from comparisons with
  constants and parameters; `pruned: true` promises pruning, and a
  column-to-column comparison does not prune.
- **Exports**: `ColumnRef`, `RefPath`, `RefClass` join the barrel for code that
  names query pieces (`docs/typing.md`).

`RefClass` from the tags:

| Column type                                 | Class                                               |
| ------------------------------------------- | --------------------------------------------------- |
| `number`, `bigint`, `Numeric<…>`, `Decimal` | `'numeric'`                                         |
| `string` (no scalar tag)                    | `'string'`                                          |
| `boolean`                                   | `'boolean'`                                         |
| `Date`                                      | `'date'`                                            |
| `Time`, `Interval`, `UUID`, `Bytes`         | `'time'`, `'interval'`, `'uuid'`, `'bytes'`         |
| `Enum<E>`                                   | `` `enum:${E}` `` (a union: one member per label)   |
| the range taggers                           | `` `range:${Flavor}` ``                             |
| `Geometry<…, Srid>`, `Geography<…, Srid>`   | `` `geometry:${Srid}` ``, `` `geography:${Srid}` `` |
| `Vector<Dims>`                              | `` `vector:${Dims}` ``                              |
| `Opaque<PgType, …>`                         | `` `opaque:${PgType}` ``, the typmod stripped       |
| `ScalarList<T>`                             | `` `list:${element}` `` (uuid, enum, string, …)     |
| `Json`, `TsVector`, `Custom`, `CustomSql`   | `never`                                             |

Two differences between the type classes and the runtime classes, both on the
accepting side: two enum types with the same labels are one type-level class,
and `timestamp` / `timestamptz` / `date` are all `Date`. The runtime refuses the
first by enum type name; the second is legal (§ Classes). Vectors agree: an
undeclared side meets any on both.

**Cost, measured on a probe (2026-09-25).** A mock of the slot types over
`tests/models.ts` — classes, paths two hops deep, `$ref` / `$outer`, the helper
spelling beside the plain one — accepted every intended case and rejected
nonsense paths, nonsense `$outer`, `$outer` at the top level, a date column
against a text column, a `Custom` target and a to-many path. It moved a
`Where<User>` check from 74K to 110K instantiations; each extra hop level added
~5K. The fixture is small: path unions grow with each model's to-one fan-out to
the power of the depth, which is why the cap is two hops and why stage 1 adds a
`bench:types` step (§ Delivery).

**Cost, as built (stage 1, 2026-09-25, TypeScript 5.9.3).**
`tests/type-tests.ts` went from 1,584,230 to 1,636,703 instantiations (+3.3%).
On `bench:types` the three query steps together went from 124.9K to 138.2K
(+10.6%), but the cost moved: a where's paths read the members of every to-one
target, so the first query on a model belonging to the 200-relation hub pays the
hub's relation retargeting that "include the hub" used to (first query 10.6K →
50.1K, the include 29.9K → 1.9K; with one translated model, first query 95.2K →
132.8K). The first fallback, one hop instead of two, would not help: the hub is
one hop away. The new step, a two-hop `$ref`, adds 5.2K. What the probes taught:

- **No `Unwrap` in the class.** `Unwrap` is ~28K instantiations for a
  `PKey<Auto<Numeric<number>>>`; the class reads the tags' marker members.
- **No `RelationKey` / `ScalarKey`.** Their `Scalar` test builds a client
  model's to-many members (array intersections) whole — ~140 instantiations per
  relation, for every relation of a model a path passes through.
- **No key-remapping `as`** in the hop map: measured more expensive (108.7K on
  the first query) than filtering the values.
- **`Unwrap` never terminates on the bare `EnumTag`.** The checker substitutes
  the bare tag when it computes a conditional branch's constraint; `Unwrap`
  makes no progress on it and hits the tail-recursion cap (TS2589 at 1000
  iterations, not the depth counter). `EnumClass` refuses the bare tag first.

**Cost, as built (stage 2, 2026-09-25).** Measured in one session against the
stage 1 merge: the stage 1 pins alone went from 1,707,426 to 1,743,028
instantiations (+2.1%) under the scoped types, 1,773,754 with the stage 2 pins
(+3.9%; cold check 13.2 s → 13.5 s). Every existing `bench:types` step is
unchanged within 0.1K. The new step, "a where with $outer / $root" (`$outer`and`
$root` in a `some` and a to-one filter, `$outer`through a hop in an include's`where`), adds 12.8K on a model no step touched before. A relation filter's`where`is a new instantiation per scope, but scopes close quickly —`
$root` is
fixed after one level and `$outer` is the previous model — and the checker only
builds the members a literal touches.

**Cost, as built (stage 3, 2026-09-25).** `tests/type-tests.ts` 1,773,754 →
1,786,990 on the stage 2 pins (+0.7%), 1,801,899 with the stage 3 pins. The
existing `bench:types` steps are unchanged within 0.2K. The new step, "a groupBy
with having references", adds 19.5K; with constants in place of the references
it is 19.2K, and 17.5K on the stage 2 types — the group kit and the `having`
re-check cost +1.7K on any `groupBy`, the references +0.3K.

**Cost, as built (stage 4, 2026-09-25).** `tests/type-tests.ts` 1,801,928 →
1,816,284 on the stage 3 pins (+0.8%) with the first cut of the data types,
1,834,482 as built with the stage 4 pins. On `bench:types`, measured against the
stage 3 merge in the same session: as built, every existing step is flat (within
0.1K), and the new step, "an update with data references", adds 14.0K; the same
update with constants costs 5.7K, as it did on the stage 3 types (5.6K). The
first cut wrapped the reference in
`[Path] extends [never] ? never :
{ $ref: Path }`, which resolves the paths
wherever the slot's type is built: "three more queries" rose 86.3K → 91.4K (its
`update` writes a constant) and the constant update to 12.8K. Spelling the paths
inside an object type literal defers them to a comparison with a value. Routing
them through an alias's type argument (`RefSlot<Path>`) made them eager again —
the argument resolves on instantiation.

**Cost, as built (stage 5, 2026-09-26).** `tests/type-tests.ts` 1,836,711 →
1,857,826 on the stage 4 pins (+1.1%), 1,887,634 with the stage 5 pins. Every
existing `bench:types` step is flat (first query 50.2K → 50.3K). The new step,
"a where with list references" (a list against a list and its `length` against a
hop), adds 7.5K; the same filter with constants is 8.2K, against 6.5K on the
stage 4 types — the list kit costs +1.7K on any list filter, the trade stage 1
made for the scalar kits. The bench schema has no range, geo or vector columns;
their kits are the same mechanism, pinned in `type-tests.ts`.

## Runtime

### Recognizing a reference

In a position that takes a reference, a value is one when it is a **plain
object** (not an array, `Date` or `Uint8Array`) with an own `$ref`, `$outer` or
`$root` key. It must then carry exactly one of the three, with a non-empty
string path, and no other key except a boolean `nullsEqual` in an equality
position — otherwise the refusal names the path and says what a reference looks
like.

Detection runs **before** a family's own reading of the value: `isOpObject`
treats every non-array object on a numeric or list column as an update op
object, and `compileValueCondition` sends every object down the operator path,
so both learn the reference first.

Everywhere outside JSON, the three keys are reserved: a position that takes no
reference (`isNull`, a create payload's value, a `UniqueWhere`, a `$outer` in
data, …) refuses a reference-shaped value by name instead of binding it — a
bound object would stringify into a parameter. JSON positions never read the
keys (§ Non-goals). An `Opaque` codec whose carrier is an object with a lone
`$ref` key cannot be compared by value; `$sql` spells it.

### Resolution (`src/client/refs.ts`)

One resolver turns a reference into a `Fragment` and a class, given the
position's reference environment:

1. **Base row.** `$ref` → the condition's scope; `$outer` → `scope.outer`;
   `$root` → `scope.root`. A missing one is refused (§ Errors).
2. **Walk the path.** Each segment but the last must be a to-one relation of the
   current model (§ Paths); the last must be a column with a class.
3. **Check the class** against the one the operator position wants (§ Operator
   coverage) — with the refinements the metadata can see and the types cannot:
   the enum type name, SRIDs, declared dimensions, the Opaque base type, and a
   `uuid[]` — which `pull` carries as a list of strings — as `list:uuid`.
4. **Build the fragment**: `colRef(ctx, base, prop)` for a one-segment path —
   qualified, i18n-routed, footprint-recording, exactly as a filter on that
   column; a hop subquery otherwise.

`OpEnv` gains the environment (`scope`, and for `having` a resolver over the
`by` columns and aggregates), and every operator builder obtains its operand
through one helper — a reference resolved, anything else through `param` as
today. There is no other way for an operand to reach a fragment, which is what
keeps a reference out of a parameter slot.

### Hops

A path with hops compiles to a correlated scalar subquery per hop, each nested
in the one before — the precedent of a to-one `orderBy` leaf and a to-one
include:

```sql
-- orderLine: price < { $ref: 'Product.listPrice' }
t0.price < (select t1.list_price from public.products as t1
            where t1.id = t0.product_id and t1.deleted_at is null limit 1)

-- two hops: { $ref: 'Order.Customer.creditLimit' }
(select (select t2.credit_limit from public.customers as t2
          where t1.customer_id = t2.id limit 1)
   from public.orders as t1
  where t0.order_id = t1.id limit 1)
```

- Nesting keeps each hop's own visibility and lateral in its own subquery: a
  join would have to carry the soft-delete predicate and the i18n lateral of
  every hop in one `FROM`, and a missing middle row would still have to yield
  `NULL`.
- Each hop is a `relationJoin` from the previous scope, so it is a **new counted
  scope** on its table, with the join-key and referenced columns recorded
  through `colRef`. A through relation adds its join table as the join helper
  already does.
- Every hop target applies the **default soft-delete visibility** (a deleted row
  is missing) and, when translated and read, its own i18n lateral inside the
  subquery.
- **`limit 1`**: a `HasOne` the database does not constrain to one row would
  otherwise raise `21000` (verified: "more than one row returned by a subquery
  used as an expression"). It picks one of them, as `include` does.
- A missing row, anywhere on the path, makes the value `NULL`.
- Two references through the same hop compile to two subqueries; Postgres does
  not share subplans. Each is a primary-key probe. Sharing one join per path is
  deferred until a benchmark asks for it (§ Deferred).

### The scope chain

`Scope` gains `outer?: Scope` and `root?: Scope`, set where scopes are made:

| Site                                                                                         | `outer`             | `root`                                         |
| -------------------------------------------------------------------------------------------- | ------------------- | ---------------------------------------------- |
| a query level, the cursor anchor, a `$raw` source, a mutation's `sel`, a nested write's rows | —                   | —                                              |
| `existsRelation` (`some` / `none` / `every`, to-one, polymorphic arms)                       | the enclosing scope | the enclosing `root`, else the enclosing scope |
| `countRelation` (the `_count` filter's inner `where`)                                        | the owner scope     | the owner's `root`, else the owner             |
| a to-many include lateral, a `_count` select lateral                                         | the parent scope    | —                                              |
| a hop                                                                                        | —                   | —                                              |

The SQL needs nothing new: a correlated subquery may name any enclosing level's
alias, and a lateral any `FROM` item before it (an include's parent row, the
parent's i18n lateral). An `$outer` naming a translated prop of the parent marks
the parent's lateral used, and the parent's `FROM` is assembled after its
`where` and projection have compiled, so the lateral is there. Built as
`where.ts#enclose` (relation filters and the `_count` filter) and the two
lateral builders in `compile.ts` (`buildRelationValue`, `countLateral`); the
resolver picks its base row off the chain (`refs.ts#baseOf`).

### Casts

| Position                                                   | Cast                                    | Why                                                        |
| ---------------------------------------------------------- | --------------------------------------- | ---------------------------------------------------------- |
| comparisons, `in` / `notIn`, string operators, geo, vector | none                                    | Postgres's cross-type operators decide                     |
| list operators in `where`                                  | the operand to the subject's array type | `anyarray` operators need identical types; typmod stripped |
| `containsElement`                                          | the operand to the range's element type | `anyrange @> anyelement` needs the subtype                 |
| list `push` / `remove` in data                             | to the list's type / element type       | Postgres 13's array functions take no mixed types          |
| a `SET` replacement, numeric op operands                   | none                                    | the assignment cast raises where an explicit one truncates |

A cast can fail at execution (`22003`, a bigint element into an `int4range`): a
value, Postgres's to judge.

### Writes

- **Base-table columns** resolve against the `UPDATE`'s own row alias, so a
  reference sees the row version the statement writes, under concurrent writes
  too — Postgres's own `set a = b`. The `sel` CTE's snapshot copy is not used:
  mixing it with the current value (`balance = u.balance + s.pending`) would mix
  two row versions.
- **Translated props** have no lateral in an `UPDATE`: a reference to one
  compiles to a correlated scalar read of the shadow table with the lateral's
  own fallback ranking. A translated column **written** from a reference goes
  through the shadow upsert, whose values are built over `sel` (as its gap-fill
  already is), so it reads the statement's snapshot of the row.
- A hop from the written row correlates to its foreign-key columns as they were
  before the update.
- Nested writes: the nested `mutateRows` call resolves `$ref` against the nested
  row's own `UPDATE` alias. Its payload type is
  `UpdatePayload<Omit<Ref,
  ReverseRel>>`, so its hop set lacks the
  back-reference.
- As built: `payload.ts` takes a `DataRefs` (`{ scope, model }`) in every value
  position — `scope` undefined in a create, which refuses a reference by name —
  and resolves through `refs.ts#dataRef` (the `$ref`-only rule, then
  `resolveRef`, which takes one class or several — `push` — and reports which
  matched). `mutateRows` builds two scopes: the `UPDATE`'s row (its alias, and
  `Scope.shadow` reading a translated prop through `context.ts#shadowRead`, the
  lateral's pick as a correlated scalar) and the shadow upsert's source row
  (`s`, whose `shadow` reads `s.__tr_<column>`). A class-less column — Json, a
  `jsonb[]` — never reads the keys: there they are a document's own.

### Footprint and live queries

Recording is `colRef`'s, in the region the reference sits in (`Ctx.neutral`): a
predicate's references decide rows (`count`), an order operand's place them
(`place`), an include `where`'s shape rows only (`columns`). A hop adds one
counted scope per hop table. Nothing records `'all'`. Three places read the
`where` **object** rather than the compile, and each must learn about
references:

1. **Level-3 extraction** (`footprint.ts#equalityValues`) must treat a reference
   as **not** an equality pin, explicitly. Today it would return `eq`'s value
   and trust `normalizeEq` to fail on an object — which holds for every family
   but one: `uuid` normalizes `String(value).toLowerCase()`, so
   `{ id: { eq: { $ref: 'x' } } }` would pin the column to `"[object object]"`
   and the subscription would **never** match a real change. A pinned regression
   test covers it; the shorthand and `in` spellings the same.
2. **Shadow membership** (`footprint.ts#whereReadsShadow`, `levelReadsShadow`):
   a level reads its i18n shadow table when a reference resolving to one of its
   translated props appears in its `where` — `$ref` at the tree's top, `$outer`
   one relation filter down, `$root` anywhere below — or in its order operands.
   Missing it would narrow the shadow table to the result's keys while a
   translation outside them can move a row in. Treating any reference whose last
   segment names a translated prop of the level's model as a read is sound, and
   is the expected implementation.
3. **Self-hops**: a hop into the query's own table (`'Manager.salary'` on an
   employee) is a second scope there, so level-3 narrowing and keyed refresh
   turn off for that table — the self-relation include rule, applied
   automatically by `recordScope`.

An `$outer` from an include's `where` records the parent's column in the include
region: a change to it re-shapes the included rows, not the root row set.
Membership stays sound — an include's rows still hang off their parent keys.

### Statement cache and read cache

A reference is a **shape bit**: the compiler reads the key, the path and
`nullsEqual` without binding them, so all three are literal in the shape key
(`statement-cache.md`'s two-stage key does this unaided). `gt: 5` and
`gt: { $ref: 'x' }` differ in structure; two paths are two entries; one path
with different constants elsewhere is one entry. The read cache's canonical key
holds, since a reference is plain data. `$metrics` counts references as ordinary
hits and misses, not bypasses.

### Errors

Every refusal is a `CosmoError` with the model, the path in the query as written
(`showPath`), what arrived (`showValue`), and a did-you-mean (`nearestName`)
where the input names something:

| Input                                                                                 | Refused because                                                                                |
| ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| zero or two of `$ref` / `$outer` / `$root`, an empty or non-string path, an extra key | a reference is `{ $ref: 'path' }`, `{ $outer: … }` or `{ $root: … }`                           |
| `nullsEqual` outside `eq` / `neq` / the shorthand, or not a boolean                   | the null-safe forms exist for equality only                                                    |
| an unknown segment                                                                    | names the columns and to-one relations at that step                                            |
| a to-many relation segment                                                            | a list has no single value: compare inside `X: { some: … }` with `$outer`                      |
| a polymorphic relation segment                                                        | its target depends on the row: filter through `X: { … }` with `$outer`                         |
| a segment after a column; a path ending on a relation                                 | a path steps through relations and ends on a column                                            |
| a `Custom`, `CustomSql`, `Json` or `TsVector` target, a list of class-less elements   | no SQL value / needs its args / a document / no comparison class                               |
| a class mismatch                                                                      | names both classes and the operator; the enum type names, SRIDs or dimensions if those differ  |
| `$outer` with no outer row; `$root` at a tree's top                                   | says which rows exist at that point                                                            |
| a reference in a position that takes none                                             | names the position (create payloads, `isNull`, `$outer` in data, JSON is a document)           |
| a reference as an element of an array in data                                         | an array's elements are values; a reference is the whole list or one `push` / `remove` element |
| `having`: a non-`by` column, a hop, `$outer` / `$root`                                | a group's reference names a `by` column or an aggregate (the `groupedOnly` rule)               |
| a `$ref` key in a `where` itself (`where: { $ref: … }`)                               | a reference goes in an operator's value                                                        |

Left to Postgres, as values: a cast overflow (`22003`), an over-long value in a
`SET` (`22001`), a `NULL` into a NOT NULL column (`23502`), an undeclared
vector's dimension mismatch, a bare geometry column holding another SRID.

### Validators

`createValidators` (`validators.md`) refuses a reference in any value or
op-operand position with a `type` issue whose message says why: a payload that
arrived must not choose which column a value is copied from. It matters because
`data` references can read `Hidden` columns:
`{ displayName: { $ref:
'resetToken' } }` in a forwarded request body would copy
a secret into a visible column. A reference in a `where` adds no reach — every
column a reference can name, a relation filter can already test with constants —
and validators do not check filters (their non-goal).

## Decisions

| Decision                      | Choice                                                            | Why                                                                                                                                                               |
| ----------------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Spelling                      | Plain data `{ $ref: 'path' }`                                     | Canonical for the cache, serializable, completed in place, sharper errors (probed). A helper or a `fields` object is a function or instance the cache cannot key. |
| Names                         | `$ref` / `$outer` / `$root`                                       | User decision (2026-09-25). `$outer` is the SQL term; `$parent` misleads in a to-one filter, where the enclosing row is the related row's child.                  |
| Nulls                         | SQL's rule; `nullsEqual: true` opts into `is [not] distinct from` | User decision (2026-09-25): consistent with constants, Prisma and raw SQL; the null-safe form stays one key away.                                                 |
| Paths                         | Dotted, through to-one relations; to-many never                   | A reference is one value. Relation filters plus `$outer` already express every to-many comparison.                                                                |
| Hop SQL                       | Correlated scalar subquery, `limit 1`                             | Works in every expression position — `WHERE`, `SET`, an order item — without `FROM` plumbing per statement kind; the to-one order/include precedent.              |
| Missing or deleted hop target | `NULL`                                                            | The relation filter's visibility; no flag inside a reference.                                                                                                     |
| Type-level depth              | Two hops; the runtime any depth                                   | Path unions grow as fan-out^depth; nesting with `$root` reaches further at no type cost.                                                                          |
| `$root`'s reach               | The top of the enclosing `where`, not the query root              | Keeps a root type out of `Include` / `Select`; an include's parent is `$outer`.                                                                                   |
| Classes                       | By decode family, refined by the metadata                         | Every legal pair has a Postgres operator; every illegal one is refused before SQL, by name.                                                                       |
| Casts                         | Only where the constant path casts, except `SET`                  | Cross-type operators are exact; polymorphic ones need the cast; a `SET` keeps the assignment cast's `22001`.                                                      |
| Writes read                   | The pre-update row, through the `UPDATE`'s own alias              | Postgres's semantics, including under concurrency; the snapshot copy would mix row versions.                                                                      |
| Data nullability              | Typed: NOT NULL columns take never-null paths                     | cosmo already types `null` out of NOT NULL payload slots; a reference is no looser.                                                                               |
| Validators                    | Refuse references                                                 | A request body choosing the copy source can exfiltrate a hidden column.                                                                                           |
| Level 3                       | A reference is never an equality pin                              | A correlation, not a constant; the `uuid` normalizer would otherwise invent a key.                                                                                |
| `pruned`                      | No references on partition keys                                   | A column comparison does not prune; the flag promises that it does.                                                                                               |

## Edge cases

- **`a: { eq: { $ref: 'a' } }`** — legal; true exactly when `a` is not null
  (with `nullsEqual`, always true).
- **A hop to a missing row under `NOT`** — `NULL` either way: the row is in
  neither the predicate nor its negation, as with a nullable column.
- **A self-relation hop** — a second scope on the root table; level-3 narrowing
  and keyed refresh off for it.
- **`$raw` sources** — `where` references resolve against the source's rows; a
  hop joins the real target tables.
- **Views** — references read view columns like any; a view reached as a hop
  target has no soft-delete column and no visibility predicate.
- **A cursor with an order operand reference** — the anchor evaluates the
  operand on itself (§ Order operands).
- **Enum types with identical labels** — typed as one class, refused at runtime.
- **`timestamp` against `timestamptz` or `date`** — legal; the result depends on
  the session `TimeZone`, as the same SQL does. Worth a line in the guide.
- **`nullsEqual: false`** — the SQL rule, the same as leaving it out.
- **A translated reference with no row in any fallback language** — `NULL`.
- **Two references through one hop** — two subqueries (§ Hops).
- **`Omit<Ref, ReverseRel>` in nested payloads** — the back-reference is not a
  hop there.
- **A JSON Schema document stored in a `Json` column** — its `$ref` keys are
  data; filters and writes on the column never read them as references.

## Interactions

- **`raw-sql.md`**: comparing columns no longer needs `$sql`; `$sql` stays for
  expressions, functions, and aggregates the blocks cannot spell.
- **`statement-cache.md`**: a "Values and shape" row — references (key, path,
  `nullsEqual`) are shape bits.
- **`subscriptions.md`**, **`subscription-index.md`**: references record precise
  read sets; level-3 extraction ignores them.
- **`subscription-membership.md`**: the shadow-table rule counts references to
  translated props.
- **`query-compilation.md`**: hop subqueries are inside the single statement;
  nothing is added to the enumerated exceptions.
- **`aggregates.md`**: `_count` filter operands and `having` references.
- **`mutation-payloads.md`**: references as values and op operands.
- **`validators.md`**: references refused.
- **`partitions.md`**: `PrunedWhere` excludes references.
- **`errors.md`**: the "Input the database never sees" table gains the reference
  rows.
- **`soft-delete.md`**, **`i18n.md`**: hops respect visibility; translated
  references read through the fallback chain.
- **`unique.md`**, **`pagination.md`**: no references in `UniqueWhere` or
  `cursor`.
- **`postgis.md`**, **`ranges.md`**, **`extensible-scalars.md`**,
  **`full-text-search.md`**, **`scalars.md`**, **`enums.md`**: operand
  references per family.
- **`polymorphic-relations.md`**: no polymorphic hops; each arm's filter has
  `$outer`.
- **`custom-columns.md`**: a `CustomSql` subject takes references; a `CustomSql`
  target is deferred.
- **Docs**: a new guide, `docs/column-references.md` (the index row in
  `docs/README.md`); in `docs/from-prisma.md`, a row mapping
  `prisma.post.fields.x` to `{ $ref: 'x' }` and a "Not in Prisma" bullet;
  pointers from `docs/raw-sql.md`, `docs/live-queries.md`, `docs/validators.md`,
  `docs/typing.md`.

## Delivery

Five stages, each a branch-sized change gated like any other (`CLAUDE.md` "How
work lands here"): `deno task check`, `test:coverage` (100% line and branch on
`src/client`), `pnpm test`, `deno lint`, `deno fmt`, `pnpm run build`,
`check:docs`, `bench:types`. Stages 4 and 5 add casts whose need is
version-specific, so they also run on Postgres 13
(`.github/start-postgres.sh 13`, beside the 5433 container).

1. **`$ref` in `where`**: the same row and to-one hops; the scalar families'
   identity, ordering, string, `length` and `in`-against-a-list operators; the
   shorthand; `nullsEqual`; the resolver, the errors, the level-3 and shadow
   fixes, the cache shape; types — classes, paths, kits on the scalar operator
   sets, `PrunedWhere`; the guide's first cut and the `from-prisma.md` rows.
   Built 2026-09-25 (backlog B99).
2. **`$outer` / `$root`**: the scope chain; relation filters, polymorphic arms,
   the `_count` filter's `where`, include and `_count` select `where`s; types —
   `RefScope` through `WhereIn`, `NestedManyRead`, `CountSelect`. Built
   2026-09-25 (backlog B99): the to-many and polymorphic hop refusals now name
   `$outer`; a nested write's `where` and a bulk mutation's top have no outer
   row and refuse `$outer` there (§ Deferred).
3. **Counts and groups**: `_count` filter operands; `having` references. Built
   2026-09-25 (backlog B99): the `_count` operand's site is the owner row's
   scope; `having` resolves against a group site (`refs.ts#GroupRefs`: the `by`
   columns and agg.ts's own aggregate compiler, handed in). A `_sum` / `_avg`
   path over a non-numeric column is refused by the aggregate compiler's rule,
   as `_sum: { col }` is.
4. **Writes**: replacements, numeric ops, list ops; `upsert`, nested and bare
   belongs-to payloads; translated reads in `UPDATE`; typed nullability; the
   validators' refusal. Built 2026-09-25 (backlog B99), e2e green on Postgres 18
   and 13 (the list casts): `tests/integration/refs_write_test.ts`. A translated
   column is typed like any column, so a never-null path may reach one whose row
   has no translation (§ Writes); an array element that is a reference is
   refused by name.
5. **Structured families and order operands**: list-against-list, ranges, geo,
   vector, tsvector operands; `distanceFrom` / `rank` references; cursor anchors
   over them. Built 2026-09-26 (backlog B99), e2e green on Postgres 18 and 13:
   `tests/integration/refs_structured_test.ts`. A list operand is cast to the
   subject's array type with its typmod stripped (a `varchar(n)[]` cast would
   truncate the other side); order operands in a `groupBy` resolve against the
   group. **Found:** `distanceFrom` in a groupBy never compiled (§ Order
   operands); and a live query reading a range column is marked by every update
   of its table under a FULL identity — level 2 has no canonical form for a
   range (nor geo, vector, list, json, bytes or interval) and counts it changed,
   which over-invalidates for constants too (backlog B100).

**Pins, per stage**: `tests/type-tests.ts` (accepted and rejected paths per
class, `$outer` / `$root` availability, `nullsEqual` positions, `having`'s
restrictions, data nullability, `PrunedWhere`); unit SQL pins for every operator
family with a reference, hops (one, two, through, soft-deleted, translated), the
scope chain and every refusal; footprint unit tests (the recorded columns and
regions, hop scopes, the `uuid` level-3 regression, the shadow rule); a cache
test (same shape hits, another path misses); e2e results equal to hand-written
SQL on Postgres, per family; live e2e — a write to a referenced column
refreshes, a write to another column does not, a hop table's write refreshes, a
translation outside the result moves a row in.

**Type budget**: `tests/type-tests.ts`'s cold check stays within 20% of the
branch point, measured in the same session (the budget agreed for B1); the
existing `bench:types` steps stay within 20%, and a new step, "where with
references" (a two-hop `$ref`, an `$outer` in `some`, a data reference), gets a
ceiling from its first measurement. If a stage misses the budget, the fallbacks
in order: one hop instead of two in the types; `$root` dropped; untyped data
nullability (Postgres's `23502` as the only check).

## Deferred

Each with what would reopen it:

- **JSON-path operands**
  (`meta: { as: 'object', where: { filter: { key:
  'limit', condition: { gt: { $ref: 'used' } } } } }`):
  a JSON-heavy schema asking for it. The operand's mode would come from the
  referenced column's class instead of the value's JS type.
- **`CustomSql` targets** (`{ $ref: 'score', args }`): a request; the args would
  ride the reference.
- **`$outer` in writes** — a nested write's data or filter naming the parent
  row: a request. The parent rows live in the chain's CTE and each child row
  would have to join it.
- **Shared hop joins** — one join per path instead of one subquery per
  reference: a benchmark where several references through one hop cost
  measurably.
- **Visibility inside a reference** (`withDeleted` for a hop): a request.
- **Create-time hops** through a payload's foreign key
  (`create({ data: {
  accountId, currency: { $ref: 'Account.currency' } } })`):
  a request.
- **Relation aggregate filters** — `_avg` / `_sum` / `_min` / `_max` over a
  to-many relation beside `_count` ("products priced above their category's
  average" is
  `Category: { Products: { _avg: { price: { lt: { $root: 'price'
  } } } } }`):
  its own spec; references make it worth writing. **Built 2026-09-26** in
  [`relation-aggregates.md`](relation-aggregates.md) (B102), together with the
  same blocks in `orderBy`.
- **`$outer` in an include's order operands** (comments ordered by distance from
  their post's location): a request.
