# Postgres types: Ranges and multiranges

Part of [Postgres types](README.md).

## Ranges and multiranges

The contract is [`specs/ranges.md`](../../specs/ranges.md). Six named taggers —
`Int4Range`, `Int8Range`, `NumRange`, `TsRange`, `TstzRange`, `DateRange` — each
carry a typed bounds object: `{ lower, upper, bounds? } | { empty: true }`,
where a `null` bound is unbounded, an omitted `bounds` defaults to Postgres's
own `'[)'`, and the empty range is a distinct variant (bounds on an empty range
are meaningless). The element type follows the flavor: `number` for `int4`,
`bigint` for `int8`, `string` for `num` (the `Decimal` stance — exact numerics
are string-carried), `Date` for the three date/time flavors.

`pull` maps a range column to the matching flavor directly. The decode family is
`range:<flavor>`.

```ts
import type { DateRange, Int4Range, NumRange, TstzRange } from 'cosmo';

interface Booking {
  id: PKey<Auto<Numeric<number>>>;
  period: TstzRange; // tstzrange
  seats: Int4Range; // int4range
  price: Nullable<NumRange>; // numrange — string-carried bounds
  stay: DateRange; // daterange
}

declare const stays: Client<{ booking: ModelEntry<Booking> }>;
```

The operator set is the native roster: the identity quartet (equality is honest
here — Postgres compares canonicalized values, unlike geometry's serialized-form
trap), `overlaps` (`&&`), `contains`/`containedBy` (`@>`/ `<@`), a separate
`containsElement` (`@>` against a bare element — kept apart from `contains` so
the argument shape stays unambiguous), `adjacent` (`-|-`), and the positional
four — `strictlyLeft`/`strictlyRight`/ `notExtendsRight`/`notExtendsLeft`
(`<<`/`>>`/`&<`/`&>`). Filter arguments widen to each element family's own
filter convention (`Date | string` for the date-ish flavors, `string | number`
for `num`).

<!-- docs-check: no-run -->

```ts
await stays.booking.findMany({
  where: {
    period: {
      overlaps: {
        lower: new Date('2026-08-01'),
        upper: new Date('2026-08-05'),
      },
    },
    seats: { strictlyLeft: { lower: 100, upper: null } },
    price: { containedBy: { lower: '1.50', upper: 200 } }, // string | number
  },
});
await stays.booking.findMany({
  where: { period: { containsElement: '2026-08-01' } }, // Date | string on tstz
});

await stays.booking.create({
  data: {
    period: { lower: new Date(), upper: null }, // unbounded above, '[)'
    seats: { lower: 1, upper: 5, bounds: '[]' },
    price: { empty: true },
    stay: { lower: new Date('2026-01-01'), upper: new Date('2026-01-08') },
  },
});
```

Ranges have no plain-value shorthand (the same stance as geometry — a naked
bounds object has no single obvious predicate) but, unlike geometry and search,
**plain `orderBy` is allowed**: Postgres btree-orders ranges meaningfully, lower
bound then upper, so there is no bbox-style trap to type away.

<!-- docs-check: no-run -->

```ts
await stays.booking.findMany({ orderBy: { period: 'asc' } });
await stays.booking.findMany({
  where: {
    // @ts-expect-error no plain-value shorthand — name the operator
    period: { lower: new Date(), upper: null },
  },
});
```

There are no structured update operators: a range column updates only by
whole-value replacement (Postgres has range `+`/`*`/`-`, but partial range
mutation is rare enough to stay in `$execute`). A bound comparison is spelled as
a positional operator against an open-ended range, because it respects the
bound's inclusivity where `lower(col) >= X` does not: "starts at or after X" is
`notExtendsLeft: { lower: X, upper: null }`; "ends before X" is
`notExtendsRight: { lower: null, upper: X }` — see `specs/ranges.md` "Bound
filters" for the full table.

**Multiranges** (`int4multirange`, …, Postgres 14+) have no typed family: `pull`
maps them to the `Opaque` pass-through — see
[Opaque columns and vectors](../extensible-scalars/README.md) — and `where.$sql`
spells `&&` / `@>` against them directly.
