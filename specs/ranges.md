# Ranges — the six built-in Postgres range types, typed bounds, native operators

## Overview

Postgres ships six built-in range types — `int4range`, `int8range`, `numrange`,
`tsrange`, `tstzrange`, `daterange` — and none of them has a spelling in the
type layer: a booking period modeled as two `Date` columns loses the atomic
overlap test (`&&`) that is the entire point of the feature, and gains a class
of half-open/closed off-by-one bugs the range types exist to kill.

This spec is the second object-carrier reuse of the scalar-family recipe
(`scalars.md`), templated directly on `postgis.md`: one parameterized tag
carrying a typed bounds object, six named taggers so declarations read
Postgres-native, and an operator set that is the native roster — including the
positional operators and a distinct `containsElement`.

## Goals

- **Six named taggers over one tag**: `Int4Range`, `Int8Range`, `NumRange`,
  `TsRange`, `TstzRange`, `DateRange` — the declaration names the Postgres type;
  a single `RangeTag<Flavor>` keeps the `Unwrap`/`Scalar`/ `WhereCondition`
  machinery singular.
- **Typed bounds carrier**: reads, writes, and filter arguments speak
  `{ lower, upper, bounds? }` objects — `null` bound = unbounded, omitted
  `bounds` = `'[)'` (Postgres's own default), and `{ empty: true }` is the empty
  range as a distinct variant. `bounds` is one of `[)`, `[]`, `(]`, `()`; any
  other value is refused by path before any SQL exists (B392) — it was spliced
  into the literal, and Postgres's `malformed range literal` quoted a JavaScript
  `undefined`.
- **Element types that follow the families**: `number` for int4, `bigint` for
  int8, `string` for numrange (the Decimal stance — exact numerics are
  string-carried), `Date` for the three date/time flavors. Filter arguments
  widen to each family's own filter convention (`Date | string`,
  `string | number`).
- **The native operator roster**: `overlaps`/`contains`/`containedBy`/
  `adjacent`, the positional four (`strictlyLeft`/`strictlyRight`/
  `notExtendsRight`/`notExtendsLeft`), a separate `containsElement`, and the
  identity quartet — equality is honest on ranges (Postgres compares
  canonicalized values).

## Non-goals

- **No multirange columns** (`int4multirange`, …, Postgres 14+) — _closed
  2026-09-25_. `pull` already maps them to the `Opaque` pass-through
  (`Opaque<'int4multirange'>`: text-carried, identity filters, an optional codec
  — `extensible-scalars.md`), and `where.$sql` spells `&&` / `@>` against them.
  A first-class family would also exist only on 14+, above the supported floor
  of 13. Reopen on a user asking for typed multirange operators.
- **No bound-comparison filters** (`{ period: { lower: { gte: … } } }` compiling
  to `lower(col)`) — _closed 2026-09-25_: the positional operators already are
  bound comparisons, and better ones. See "Bound filters" below.
- **No plain-value shorthand** (the Bytes/geo stance): a naked bounds object has
  no single obvious predicate — `eq`? `overlaps`? `contains`? — so the operator
  name is required.
- **No update operators**: ranges update by whole-value replacement only.
  Postgres has range `+`/`*`/`-`, but partial range mutation is a rare enough
  query to stay in `$execute`.
- **No user-defined range types** (`CREATE TYPE … AS RANGE`) — the six built-ins
  only; a custom range has no principled element mapping without introspection.
- No range aggregates (`range_agg`, `range_intersect_agg`) — the same
  function-expression gap every operator family notes.

## Approach

### Tag, flavor, element (`core.ts`)

One parameterized tag; the flavor names the Postgres type and decides the
element carrier. Wide default, as always, so every concrete tag matches the bare
name in `Tag`/`Scalar` membership checks:

```ts
export type RangeFlavor = 'int4' | 'int8' | 'num' | 'ts' | 'tstz' | 'date';
export type RangeTag<Flavor extends RangeFlavor = RangeFlavor> = {
  __range: true;
  __rangeFlavor: Flavor;
};

export type RangeElement<Flavor extends RangeFlavor = RangeFlavor> =
  Flavor extends 'int4' ? number
    : Flavor extends 'int8' ? bigint
    : Flavor extends 'num' ? string
    : Date;
```

### Carrier (`core.ts`)

```ts
export type RangeBounds = '[)' | '(]' | '[]' | '()';
export type RangeValue<Element> =
  | {
    lower: Element | null; // null = unbounded
    upper: Element | null;
    bounds?: RangeBounds; // omitted = '[)'
    empty?: never;
  }
  | { empty: true; lower?: never; upper?: never; bounds?: never };
```

The empty range is a union variant, not a magic bounds value — bounds on an
empty range are meaningless. Each branch never-blocks the other's fields because
generic inference through the client skips excess-property freshness (the
established caveat).

### Taggers (`core.ts`)

```ts
export type Int4Range = RangeValue<number> & RangeTag<'int4'>;
export type Int8Range = RangeValue<bigint> & RangeTag<'int8'>;
export type NumRange = RangeValue<string> & RangeTag<'num'>;
export type TsRange = RangeValue<Date> & RangeTag<'ts'>;
export type TstzRange = RangeValue<Date> & RangeTag<'tstz'>;
export type DateRange = RangeValue<Date> & RangeTag<'date'>;
```

`RangeTag` joins the `Tag` union, joins `Scalar` via the bare tag (the object
carrier would otherwise classify as a relation — the Bytes rule), and gets the
explicit infer-then-strip `Unwrap` branch beside `UniqueTag`'s (parameterized
tags never match the catch-all):

```ts
: _Wrapped extends RangeTag<infer F>
  ? _Wrapped extends infer U & RangeTag<F> ? Unwrap<U, Till> : _Wrapped
```

### Operators (`operators.ts`)

Filter arguments follow each element family's own filter convention, wider than
the carrier where the family's operators are:

```ts
export type RangeFilterElement<Flavor extends RangeFlavor = RangeFlavor> =
  Flavor extends 'int4' ? number
    : Flavor extends 'int8' ? bigint
    : Flavor extends 'num' ? string | number
    : Date | string;
```

`RangeOperators<E>` — the native roster, house shape (`isNull`, NOT/AND/OR
closers):

| Operator          | Postgres | Argument                 |
| ----------------- | -------- | ------------------------ |
| `eq`/`neq`        | `=`/`<>` | `RangeValue<E>`          |
| `in`/`notIn`      |          | `RangeValue<E>[]`        |
| `overlaps`        | `&&`     | `RangeValue<E>`          |
| `contains`        | `@>`     | `RangeValue<E>`          |
| `containsElement` | `@>`     | `E` — the element itself |
| `containedBy`     | `<@`     | `RangeValue<E>`          |
| `adjacent`        | `-\|-`   | `RangeValue<E>`          |
| `strictlyLeft`    | `<<`     | `RangeValue<E>`          |
| `strictlyRight`   | `>>`     | `RangeValue<E>`          |
| `notExtendsRight` | `&<`     | `RangeValue<E>`          |
| `notExtendsLeft`  | `&>`     | `RangeValue<E>`          |

`containsElement` is a separate operator on purpose: overloading `contains` with
`RangeValue<E> | E` would blur which query was written (and collide for element
types that structurally resemble a bounds object in future families).

### `WhereCondition` branch (`inputs.ts`)

In the tag-check group, bracketed — the carrier is a union (bounds | empty) and
must not distribute; `Till` is the bare tag so the flavor infers off the
concrete column:

```ts
: [Unwrap<T, RangeTag>] extends [RangeTag<infer Flavor>]
  ? RangeOperators<RangeFilterElement<Flavor>>
```

### Ordering, aggregates, payloads

- **`orderBy`**: plain `SortDir | SortInput` stays legal — Postgres btree-
  orders ranges meaningfully (lower bound, then upper). No geo-style restriction
  needed.
- **Aggregates**: `_min`/`_max` key on `Numeric | string | Date`; the object
  carrier doesn't match, so ranges are excluded automatically — correct (no
  `min(int4range)` in Postgres).
- **Payloads**: plain value columns — required on create when non-nullable,
  whole-value replacement on update. No structured update ops.

### Model-author syntax

```ts
interface Booking {
  id: PKey<Auto<Numeric<number>>>;

  period: TstzRange; // tstzrange
  seats: Int4Range; // int4range
  price: Nullable<NumRange>; // numrange — string-carried bounds (Decimal)
  stay: DateRange; // daterange

  createdAt: Auto<Date>;
}
```

### Client-surface examples

```ts
// Overlap test (the point of the feature), element containment, positional
// tests, and filter-element widening:
await client.booking.findMany({
  where: {
    period: { overlaps: { lower: checkIn, upper: checkOut } },
    seats: { strictlyLeft: { lower: 100, upper: null } },
    price: { containedBy: { lower: '1.50', upper: 200 } }, // string | number
  },
});
await client.booking.findMany({
  where: { period: { containsElement: '2026-08-01' } }, // Date | string on tstz
});

// Writes are plain bounds objects
await client.booking.create({
  data: {
    period: { lower: new Date(), upper: null }, // unbounded above, '[)'
    seats: { lower: 1, upper: 5, bounds: '[]' },
    price: { empty: true },
    stay: { lower: start, upper: end },
  },
});

// Compile errors:
client.booking.findMany({
  where: { seats: { contains: { lower: 'a', upper: 'b' } } }, // wrong element
});
client.booking.findMany({
  where: { seats: { containsElement: { lower: 1, upper: 2 } } }, // element, not range
});
client.booking.findMany({
  where: { period: { eq: { empty: true, lower: new Date() } } }, // empty blocks bounds
});
client.booking.findMany({
  where: { period: { lower: new Date(), upper: null } }, // no shorthand
});
client.booking.update({
  where: { id: 1 },
  data: { period: { lower: '2026-01-01', upper: null } }, // carrier is Date — the
  // Date | string widening is filter-only
});
```

The assertions live in the Ranges section of `tests/type-tests.ts`, exercised
through the `Booking` model in `tests/models.ts`.

## Decisions

| Decision          | Choice                                        | Why                                                                                                                                                                  |
| ----------------- | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tag granularity   | Six named taggers, one parameterized core tag | Declarations read Postgres-native (`TstzRange`, not `Range<Date, 'tstz'>`); element type alone can't distinguish ts/tstz/date. One tag keeps the machinery singular. |
| Carrier           | Typed bounds object                           | Honest structural TS with typed bound access; a `'[2024-01-01,)'` string is opaque and throws away the element type.                                                 |
| Bounds default    | `'[)'`                                        | Postgres's own canonical default; the common case writes nothing.                                                                                                    |
| Empty range       | Distinct `{ empty: true }` variant            | Bounds on an empty range are meaningless; a union variant never-blocks them instead of documenting around them.                                                      |
| Unbounded         | `null` bound                                  | Matches Postgres semantics (`[x,)`); a missing-property spelling would collide with "forgot the bound".                                                              |
| numrange element  | `string` carrier, `string \| number` filters  | The Decimal stance: exact numerics are string-carried; comparisons against `number` are well-defined (Postgres promotes).                                            |
| Identity quartet  | Included                                      | Range equality is honest — Postgres canonicalizes before comparing (unlike geometry's serialized-form `=` trap).                                                     |
| `containsElement` | Separate operator                             | Overloading `contains` would union the argument and blur which query was written.                                                                                    |
| Positional four   | Included                                      | Native, index-supported, and the scheduling queries they serve (`&<` "ends before") are the feature's second-most-common use.                                        |
| Multiranges       | Closed: `Opaque` pass-through                 | `pull` maps them already; `$sql` spells their operators; a typed family would be 14+ only, above the floor.                                                          |
| Bound filters     | Closed: the positional operators              | `notExtendsLeft: [X,)` is "starts at or after X", and respects the bound's inclusivity where `lower(col) >= X` does not (probed).                                    |
| Plain sort        | Allowed                                       | Postgres btree-orders ranges meaningfully (lower, then upper) — no geo-style trap to type away.                                                                      |
| Shorthand         | None                                          | The Bytes/geo stance — no single obvious predicate for a naked bounds object.                                                                                        |

## Bound filters

_Settled 2026-09-25._ A comparison on one bound is a positional operator against
an open-ended range — no new syntax:

| Question                  | Spelling                                                   |
| ------------------------- | ---------------------------------------------------------- |
| starts at or after X      | `notExtendsLeft: { lower: X, upper: null }`                |
| starts after X            | `notExtendsLeft: { lower: X, upper: null, bounds: '()' }`  |
| ends at or before X       | `notExtendsRight: { lower: null, upper: X, bounds: '(]' }` |
| ends before X (exclusive) | `notExtendsRight: { lower: null, upper: X }`               |
| entirely before / after X | `strictlyLeft` / `strictlyRight` with the same shapes      |

They are the better spelling, not only the available one: `&>` and `&<` compare
**bounds**, inclusivity included, where `lower(col)` compares a raw value.
Probed on Postgres: for `(12:00, 03:00]`, `lower(x) > '12:00'` is false — the
stored value equals 12:00 — while `x &> '(12:00,)'` is true, because the range
does start after 12:00. An unbounded side extends everywhere and the empty range
nowhere, so neither matches a bound comparison, as `lower()`'s `NULL` would not
either. `lower_inf` / `upper_inf` / `isempty` tests are `where.$sql`. The e2e
pins the first rows of the table against the fixture (`read_test.ts`).

## Edge cases

- **`isNull` vs unbounded vs empty** are three different things: a NULL column
  value (`isNull`), an infinite bound (`lower: null`), and the empty range
  (`{ empty: true }`). The carrier keeps all three spellings distinct.
- **Canonicalization on discrete flavors**: Postgres canonicalizes int4/int8/
  date ranges to `'[)'` — `[1,3]` reads back as
  `{ lower: 1, upper: 4, bounds: '[)' }`-equivalent. `eq` therefore behaves by
  value, and a written `bounds: '[]'` may not round-trip verbatim. Driver
  concern; the types don't pretend otherwise.
- **Setting a nullable range to NULL on update** compiles today
  (`{ price: null }` on `Booking`) — not rejected, and not a range-specific
  concern either way: it's the pre-existing `UpdatePayload` behavior for _every_
  plain nullable scalar.
- **`ScalarList` of a range** (`tstzrange[]` columns): not a `ScalarList` — its
  `PGScalar` bound rejects object carriers, exactly as with geo types — so
  `pull` maps the column to `Opaque<'tstzrange[]'>` (text-carried, identity
  filters, an optional codec). _Closed 2026-09-25_ on that. Range-shaped objects
  inside `Json<Shape>` are just JSON — `JsonOperators`, no range filtering.
- **`PartitionKey<TstzRange>`** is type-legal; Postgres range-partitions on the
  column's btree order, and a range predicate on the key is the typical
  `pruned: true` filter.
- **Tag stacking** (`Unique<TstzRange>`, `Nullable<…>`, `Auto<TstzRange>` for
  trigger-maintained columns) works by intersection like every family; the
  explicit `Unwrap` branch strips in any order relative to the others.
- **Branch order**: mutually exclusive tags — the range branch is order-free
  within the tag-check group; fully unwrapped, the object carrier would fall
  into the relation branch (the geo failure mode), so the
  group-before-fallthrough rule stands.

## Interactions

- **`postgis.md`**: the direct template — `Scalar` membership via the bare tag,
  the explicit `Unwrap` branch, the bracketed `WhereCondition` check all
  transfer verbatim.
- **`partitions.md`**: ranges are the natural partition-key predicates; no new
  machinery needed, the composition just works (see edge cases).
- **`i18n.md`**: range columns are translatable like any value column
  (value-shaping tags transfer to the shadow table by the existing rule).
- **`full-text-search.md` / `custom-columns.md`**: no direct interaction; a
  `CustomSql<…>` expression may of course compute over range columns — that is
  the expression's business, not the range family's.

## Runtime

- Wire-format codec: the driver must parse Postgres range literals (`[1,3)`)
  into `RangeValue` objects on read and serialize the reverse on write — the
  type layer only fixes the object shape.
- Range functions as expressions (`lower()`, `upper()`, `range_merge()`, range
  arithmetic) aren't operators — _closed 2026-09-25_: the expression support
  this waited on exists. A `CustomSql` column (`custom-columns.md`) —
  `periodStart: CustomSql<Date>` over `lower(period)` — selects, filters and
  orders with its value type's operators.
- DDL emission (GiST indexes, `EXCLUDE USING gist` constraints — the killer
  feature pairing) is migration-tooling territory, not this spec's.
