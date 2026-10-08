# Scalar families — `Decimal`, `UUID`, `Bytes`, `Interval`, `Time` (and the `bigint` story)

## Overview

The type layer knows five scalar shapes today: strings, numbers (`Numeric`),
booleans, `Date`, plus the structured `Json`/`ScalarList` families. Every other
Postgres column type a model needs — `numeric`, `uuid`, `bytea`, `interval`,
`time` — has no honest spelling: modeling a uuid as `string` leaks
`contains`/`like` filters, modeling money as `number` lies about precision, and
`bytea` has no spelling at all.

This spec adds five branded scalar families and — more importantly — writes down
the **add-a-scalar-family recipe** they all follow, which `enums.md`, PostGIS,
full-text search, and `ranges.md` reuse verbatim. Each family is a tag

- tagger, a `Tag`-union entry, an operator set, and one `WhereCondition` branch;
  everything downstream (payloads, results, `orderBy`, key selectors, `Auto`)
  rides on `Unwrap` and needs no per-family work.

## Goals

- `Decimal` (Postgres `numeric`): exact decimals carried as **strings** in reads
  and writes; comparison operators accept `string | number`.
- `UUID` (`uuid`): string-carried, **identity operators only**
  (`eq`/`neq`/`in`/`notIn`/`isNull`) — no substring or comparison filters.
  `Auto<UUID>` marks a DB-generated id (`gen_random_uuid()`).
- `Bytes` (`bytea`): carried as `Uint8Array` (runtime-agnostic — native in both
  Node and Deno); identity operators only.
- `Interval` (`interval`) and `Time` (`time without time zone`): string-carried
  with comparison operators.
- The recipe itself, documented once: what a new scalar family must touch and —
  the sharp edge — why its `WhereCondition` branch must be tag-checked _before_
  the plain-unwrap branches.
- **`bigint` (Postgres `bigint`/`int8`): no new family** — already first-class
  as `Numeric<bigint>`. `NumericPure` is `number | bigint` by construction and
  `WhereCondition` carries a dedicated `[U] extends [bigint]` branch, so the
  spelling exists; this spec documents it as the bigint story (see Approach)
  rather than duplicating it as a tag.

## Non-goals

- **No value validation**: `UUID` is `string`-based, not a
  template-literal-validated UUID shape — pattern types wreck inference and
  literal assignment for a check the database performs anyway. Same for
  `Interval`/`Time`/`Decimal` string contents.
- **No precision/scale parameters** (`Decimal<10, 2>`): the type system cannot
  check arithmetic against them; they'd be decoration pretending to be
  enforcement.
- No `timetz` (widely discouraged in Postgres itself), no `timestamp` changes
  (`Date` already covers it), no `money` (numeric is the honest type).
- No decimal-arithmetic helper library binding (Prisma's `Decimal.js` surface) —
  `string` is the runtime-neutral carrier.
- No aggregate changes here: `_min`/`_max` stayed `Numeric`-keyed —
  `aggregates.md` owns widening `_avg`/`_sum` to `Decimal` (see Interactions).

## Approach

### `bigint` — no work, just the spelling

Postgres `bigint` overflows JS `number` past 2⁵³, so an honest column type must
carry JS `bigint` — and the layer already does. `Numeric<Num>` is parameterized
over `NumericPure = number | bigint`, and every consumer honors the parameter:

```ts
interface Ledger {
  balance: Numeric<bigint>; // bigint / int8
}

// reads and creates carry `bigint`; filters and the atomic update ops are
// bigint-typed and reject `number`:
client.ledger.findMany({ where: { balance: { gt: 100n } } });
client.ledger.update({ where: { id }, data: { balance: { increment: 10n } } });
client.ledger.update({
  where: { id },
  // @ts-expect-error increment takes bigint, not number
  data: { balance: { increment: 10 } },
});
// _sum keeps the column's width (bigint stays bigint, per aggregates.md):
const agg = await client.ledger.aggregate({ _sum: { balance: true } });
agg._sum.balance satisfies bigint | null;
```

Prisma needs a separate `BigInt` scalar because its `Int` is fixed at `number`;
here the width is `Numeric`'s parameter, so a separate family would duplicate
the numeric machinery for nothing (and shadow the global `BigInt`).

### Tags and taggers (`core.ts`)

```ts
export type DecimalTag = { __decimal: true };
export type UuidTag = { __uuid: true };
export type BytesTag = { __bytes: true };
export type IntervalTag = { __interval: true };
export type TimeTag = { __time: true };

export type Decimal = string & DecimalTag;
export type UUID = string & UuidTag;
export type Bytes = Uint8Array & BytesTag;
export type Interval = string & IntervalTag;
export type Time = string & TimeTag;
```

Unlike `Numeric<N>`/`Json<Shape>` these taggers take no parameter, so tag and
tagger collapse into one intersection alias each. All five join the `Tag` union;
the existing `infer U & Tag` catch-all in `Unwrap` strips them unparameterized
(the `UniqueTag` parameterized-tag trap doesn't apply) — `Unwrap` recovers
`string` from `Auto<UUID>` and `Uint8Array | null` from `Nullable<Bytes>`.

### `Scalar` membership — the subtle step

`Scalar` is how the layer distinguishes columns from relations
(`ScalarKey`/`RelationKey`) and scalars from models on the result path.
Membership is by assignability, which splits the families:

- **String-carried families** (`Decimal`, `UUID`, `Interval`, `Time`) are
  already inside: `string & SomeTag` extends the `string` member of
  `JsonScalar`. Nothing to add.
- **`Bytes` is not**: `Uint8Array` matches no `Scalar` member, so a non-nullable
  `Bytes` column would classify as a _relation_. Note the trap: a
  `Nullable<Bytes>` column slips through the _key selectors_ because `KeyOfType`
  distributes over the union and the `null` member matches, but the result path
  tests `extends Scalar` with no such rescue. `Bytes` joins the `Scalar` union
  explicitly:

```ts
export type Scalar =
  | Numeric
  | JsonScalar
  | Date
  | Bytes
  | Json<JsonPure>
  | ScalarListTag; // every list, by its bare tag (B368)
```

**Recipe rule:** a new family whose carrier is `string`, `number`, or `boolean`
rides on `JsonScalar` for free; any other carrier (typed arrays here; geometry
objects, range objects later) must join `Scalar` explicitly, or it silently
becomes a "relation".

### Operator sets (`operators.ts`)

House shape across all five: optional members, `isNull`, and the
`NOT`/`AND`/`OR` closers. One full example (`Decimal`, the richest):

```ts
export interface DecimalOperators {
  eq?: string | number;
  neq?: string | number;
  in?: (string | number)[];
  notIn?: (string | number)[];
  lt?: string | number;
  lte?: string | number;
  gt?: string | number;
  gte?: string | number;
  isNull?: boolean;

  NOT?: Omit<DecimalOperators, 'NOT'>;
  AND?: DecimalOperators[] | DecimalOperators;
  OR?: DecimalOperators[] | DecimalOperators;
}
```

The other four follow the identical shape, varying only in value type and
whether the comparison members (`lt`/`lte`/`gt`/`gte`) are present:

| Family     | Value type   | Comparisons            |
| ---------- | ------------ | ---------------------- |
| `UUID`     | `string`     | absent (identity only) |
| `Bytes`    | `Uint8Array` | absent (identity only) |
| `Interval` | `string`     | present                |
| `Time`     | `string`     | present                |

### `WhereCondition` branches (`inputs.ts`) — order is the whole game

Each family gets one branch in the **tag-check group** — the group that runs
_before_ the plain-unwrap fallthrough, using `Unwrap`'s `Till` parameter to stop
stripping at the family's own tag (the established `ScalarList`/`Json`
maneuver):

```ts
: Unwrap<T, UUID> extends UUID ? UuidOperators | string
: Unwrap<T, Decimal> extends Decimal ? DecimalOperators | string | number
: Unwrap<T, Bytes> extends Bytes ? BytesOperators
: Unwrap<T, Interval> extends Interval ? IntervalOperators | string
: Unwrap<T, Time> extends Time ? TimeOperators | string
// …then the existing plain-unwrap branches ([U] extends [string] → StringOperators, …)
```

Placed after the full unwrap, `Decimal`/`UUID`/`Interval`/`Time` would have
unwrapped to bare `string` and fallen into the `StringOperators` branch —
exactly the leak enum columns exhibit without `enums.md`. The shorthands
(`| string`, `| string | number`) follow the existing `StringOperators |
string`
convention; `Bytes` deliberately has none (see Decisions). Everything else is
automatic: `orderBy` sorts the families as plain scalars, payloads/results see
the unwrapped carrier, and `Auto`/`PKey`/`Unique`/`FKey` stack as intersections
exactly as they do on `Numeric`.

### Model-author syntax

```ts
interface Payment {
  id: PKey<Auto<UUID>>; // uuid PRIMARY KEY DEFAULT gen_random_uuid()
  invoiceId: FKey<UUID>;

  amount: Decimal; // numeric — exact, string-carried
  receipt: Nullable<Bytes>; // bytea
  processingTime: Interval; // interval
  settlesAt: Time; // time without time zone

  createdAt: Auto<Date>;
}
```

### Client-surface examples

```ts
// Decimal writes as strings; comparisons take strings or numbers; reads are strings
await client.payment.create({
  data: {
    invoiceId,
    amount: '19.99',
    processingTime: '2h',
    settlesAt: '14:30',
  },
});
const big = await client.payment.findMany({
  where: { amount: { gte: 100, lt: '10000.00' } },
});
big[0].amount satisfies string;

// UUID/Bytes: identity only (Bytes is Uint8Array-carried). Interval/Time: comparisons.
await client.payment.findMany({ where: { id: { in: [idA, idB] } } });
await client.payment.update({
  where: { id },
  data: { receipt: new Uint8Array([0x25, 0x50]) },
});
await client.payment.findMany({
  where: { processingTime: { gt: '1 hour' }, settlesAt: { lt: '17:00:00' } },
});

// Compile errors:
client.payment.findMany({ where: { id: { contains: '4f' } } }); // no string ops on UUID
client.payment.findMany({ where: { id: { gt: '4f' } } }); // no comparisons on UUID
client.payment.findMany({ where: { amount: { contains: '9' } } }); // no string ops on Decimal
client.payment.findMany({ where: { receipt: { eq: 'abc' } } }); // bytes are not strings
client.payment.create({ data: { /* … */ amount: 19.99 } }); // writes are string-only
```

The assertions live in `tests/type-tests.ts`, exercised through the `Payment`
model in `tests/models.ts`.

### Naive timestamps (B107, specified 2026-09-27)

A `timestamp without time zone` column carries a `Date` (decode family `date`).
Until now its two directions disagreed:

- **Writes and filters** send the `Date` through the driver's serializer,
  `toISOString()`, as `$n::timestamp without time zone`. Postgres drops the
  zone, so the stored wall clock is the `Date`'s **UTC** wall clock.
- **Reads** go through the driver's parser for oid 1114,
  `new Date('2024-01-01 00:00:00')`, and ECMAScript parses a date-time without
  an offset as **host-local** time. The JSON transport does the same with
  jsonb's `"2024-01-01T00:00:00"`, and so does the `ts` range flavor
  (`decode.ts#timestampText` on a bound without an offset).

On a host with `TZ=America/New_York`,
`create({ data: { ts: new
Date('2024-01-01T00:00:00Z') } })` stores
`2024-01-01 00:00:00` and reads back `2024-01-01T05:00:00.000Z`. A
`where: { ts: row.ts }` built from the value just read finds nothing, and a
cursor over the column skips or repeats rows. CI only ever runs in UTC, where
the two agree. `read_test.ts` pins the local reading, and `mutation_test.ts`
compares a create with its re-read, never with its input.

**Contract (user decision 2026-09-27): UTC wall clock both ways.** A naive
timestamp's wall clock is the `Date`'s UTC wall clock, on every host, for every
value cosmo reads or writes. Writes already do this. Reads change:

- **Native transport:** `compile.ts#valueExpr` projects a column whose `pgType`
  starts with `timestamp` and says `without time zone` as `<ref>::text`, beside
  the `opaque`/`vector` precedent, and `valueDecoder` parses it as
  `new Date(text.replace(' ', 'T') + 'Z')`. The driver's 1114 parser is never
  reached, so the fix does not depend on who built the `Sql` instance. That
  matters because a caller's own instance is supported (`client-lifecycle.md`)
  and keeps the driver's local parser. The same holds for installing a `types`
  override on cosmo-built instances: the relay treats any `types` entry as a
  parser override and refuses matching (`relay-matching.md` "The one way parity
  could break").
- **JSON transport:** the decoder takes the column's `pgType` and appends `Z` to
  a naive value. `timestamptz` text already carries its offset.
- **Ranges:** the `ts` flavor appends `Z` to a bound without an offset.
- **Every other place a naive value leaves the database through cosmo:**
  mutation results, `groupBy` keys, `aggregate()` and relation-aggregate
  `_min`/`_max` all reach the value through `valueExpr` / `aggregateValue`. The
  build greps for `decode === 'date'` and checks each site.
- `infinity` and `-infinity` decode to `new Date(±8.64e15)`, JavaScript's
  extremes, on every date family and both transports, and bind back as
  `infinity` (B148, `docs/typing.md` "infinity").
- **Every year JavaScript holds** (B191), on every date family, both transports
  and in ranges and lists: a BC value decodes to astronomical year `1 - y`
  (`0044-03-15 BC` is year -43), a year past 9999 through the same UTC
  arithmetic as a four-digit one, never the host's zone. A bound `Date` before
  year 1 renders with Postgres's era suffix (`0044-03-15 12:00:00 BC`), one past
  9999 unpadded and without ISO's `+`. Only an instant outside JavaScript's
  range (before 271822 BC, after 275760) decodes to an Invalid Date, which
  intake refuses by name, on a range bound too; a `Date` Postgres cannot store
  (before 4713 BC) is the server's refusal.

**What stays on the host's parser, and why that is sound.** The replication
stream (and a relay's matching) parses naive values with the instance's parsers,
which may be local. Level 2 compares wire text (cosmo-built instances) or two
values from the same parser (a caller's instance), so it is consistent either
way. Level 3 never pins a naive timestamp (`subscription-index.md` "Canonical
keys"), because a query-side UTC key cannot be compared with a possibly-local
stream value. A keyed refresh on a naive-timestamp primary key falls back to the
full statement when the keys disagree, which the existing "not on this page"
rule already does. `$raw` projects through `valueExpr` like `findMany`, so it
reads as UTC too (corrected while building). `$execute` returns the driver's own
parse; that is the caller's configuration, and `docs/raw-sql.md` says so.

Built 2026-09-27: `valueExpr` / `valueDecoder` key on
`decode.ts#isNaiveTimestamp` (a `timestamp…without time zone` pgType), and a
`groupBy` key on such a column groups by the column and projects its text, so
`orderBy` and `having` on it read a grouped column. A `timestamp[]` column is a
`ScalarList<Date>` as `pull` maps it since B368 (it was `opaque` before), read
through the `scalarList:date` branch.

**Breaking, in the changelog:** a non-UTC deployment reading naive timestamps
sees every value move by its offset, to the value it wrote. Docs:
`docs/typing.md` gets a "Naive timestamps" note (the UTC-wall-clock rule, and
`timestamptz` as the recommended type for instants).

**Pins:**

- flip `read_test.ts` "naive ts" to `new Date('2026-03-01T10:00:00Z')`;
- a round-trip step (write a `Date`, read it natively, read it through an
  include, read it as a `tsrange` bound, filter by the read value, page a cursor
  over it);
- a CI step that runs that file under `TZ=America/New_York` on Node and on Deno.
  The process zone cannot be changed mid-run portably, so it gets its own step.

### Zone-free date binding (B138, built 2026-09-28)

B107 held on a UTC server only. The driver types every JS `Date` parameter as
`timestamptz` (oid 1184), so `$n::date`, `$n::timestamp without time zone` and a
bare `"paid_on" = $n` converted timestamptz → date/timestamp **in the session's
`TimeZone`**: at −03:30 a `Date` for `2026-07-01T00:00:00Z` stored `2026-06-30`,
and a filter built from a read value found nothing. An offset-less string took
the driver's date serializer (`new Date(x)`, the host's zone) — the "string
half". `in` lists (text literals) never shifted, so `in: [d]` and `eq: d`
disagreed.

**Contract:** a value for a `date` or naive `timestamp` column (a domain over
one included) binds as zone-free text typed `text` and cast to the column's type
(`intake.ts#wallClockText`): a `Date` (or epoch milliseconds) as its UTC fields,
`YYYY-MM-DD` / `YYYY-MM-DD HH:MM:SS.sss`; a string verbatim — the wall clock it
spells, Postgres's own reading, host-independent (an offset in it is ignored, as
Postgres ignores it). Every site: filters (`eq`/`neq`/ordering, the cursor
anchor and relation filters through them), `in` lists and list literals (already
text), range bounds and `containsElement`, writes, list `push`/`remove`, and
`createMany`'s batch arrays. `timestamptz` is unchanged: a `Date` there is an
instant. A date string's parse check (junk refused) runs in the parameter
transform, so a statement-cache hit re-checks it. The live index keys a string
on a `date` column by its leading `YYYY-MM-DD` (`footprint.ts#normalizeEq`),
which is what Postgres stores.

Pinned by `tests/integration/server_settings_test.ts` (a −03:30 and a +05:45
server; CI also runs it on a `TZ=America/New_York` host) and
`tests/unit/family_intake_test.ts`.

### Carriers by family (B139, B144, built 2026-09-28)

The driver's serializers accept anything: the boolean one is
`x === true ? 't' : 'f'`, so `'true'` bound `false`, and the text one is
`'' + x`, so `true`, `5n` and a function stored their source text. One check
(`intake.ts#expectedOf`) serves filters and writes: the numeric families take a
number, a bigint or a string (Postgres judges the string); the text-carried ones
(text, interval, time, uuid, enum, an Opaque without a codec) a string; boolean
`true`/`false`; bytes a `Uint8Array` only; the date family a `Date`, a parseable
date string or epoch milliseconds. Anything else is a `CosmoError` naming the
path, never coerced. List elements (`in`, a `scalarList` value, `push`/`remove`)
are checked per element inside the parameter transform, because the statement
cache keys a list as one value; a JSON value is walked for bigints and functions
the same way.

## Decisions

| Decision              | Choice                                                   | Why                                                                                                                                                                                                               |
| --------------------- | -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Decimal carrier       | `string`, reads and writes                               | A `number` literal has already lost precision before the ORM sees it — exactness is the entire point of `numeric`. Runtime-neutral (no Decimal.js dependency).                                                    |
| Decimal filter values | `string \| number`                                       | Comparison against a double is well-defined (Postgres promotes); requiring `{ gt: '100' }` for every threshold is ergonomic loss with no safety gain. Equality on a fractional `number` is the caller's own risk. |
| UUID operators        | Identity set only (`eq`/`neq`/`in`/`notIn`/`isNull`)     | A uuid is a name, not a quantity or a text: `contains`/`gt` queries are bugs. `orderBy` stays available (stable pagination order needs it).                                                                       |
| UUID carrier          | Plain `string`, no template-literal shape                | Pattern types break inference and literal ergonomics to duplicate a check `::uuid` performs authoritatively.                                                                                                      |
| Bytes carrier         | `Uint8Array`                                             | The one binary type native to Node, Deno, and the browser; `Buffer` is Node-only.                                                                                                                                 |
| Bytes shorthand       | None — operators object only                             | `where: { receipt: bytes }` equality-by-content on a binary blob is almost never a real query; keeping only the explicit form leaves room to reconsider.                                                          |
| Interval/Time carrier | `string`                                                 | No cross-runtime native type exists (`Temporal` not yet ubiquitous); Postgres's own literal syntax is the least-opinionated carrier.                                                                              |
| `bigint` spelling     | Existing `Numeric<bigint>`, no new tag                   | `NumericPure` already spans `number \| bigint` and every consumer (filters, atomic ops, `_sum` width) honors it; a `BigInt` family would duplicate the numeric machinery.                                         |
| Tag placement         | Five separate tags, no shared "branded scalar" super-tag | Each `WhereCondition` branch keys on its own tag; a super-tag would save nothing and blur the recipe.                                                                                                             |
| `Scalar` change       | Add `Bytes` only                                         | String-carried families are already members by subtyping; touching `Scalar` minimally keeps the load-bearing `null` invariant undisturbed.                                                                        |
| Aggregates            | Untouched here                                           | `_min`/`_max` (keyed `Numeric \| string`) already admit the string-carried families; widening `_avg`/`_sum` to `Decimal` is `aggregates.md`'s job.                                                                |

## Edge cases

- **`Nullable<Bytes>` vs `Scalar` membership**: without the `Scalar` addition
  the nullable spelling half-works (key selectors pass via `null` distribution,
  result path breaks) — the worst kind of gap. The membership rule in the recipe
  exists because of this.
- **`Auto<UUID>`/`FKey<UUID>` stacking**: works exactly like the `Numeric` case
  — `PKey<Auto<UUID>>` is optional on create and plain `string` in
  `UniqueWhere`; uuid-keyed relations need no relation-machinery changes.
- **Decimal `in: [100, '100']`**: mixed arrays are legal (`(string | number)[]`)
  — consistent with the per-operator widening, harmless in SQL.
- **`_min`/`_max` on `UUID`/`Interval`/`Time`**: UUID keys are excluded
  (`MinMaxFields`, `inputs.ts`) — Postgres has no `min(uuid)`; Interval and Time
  stay admitted on purpose, Postgres defines min/max for both.
- **`ScalarList` of a new family** (`ScalarList<UUID>` for `uuid[]`): accepted
  (`UUID extends string` satisfies the `PGScalar` bound). Element unwrap on both
  sides (`WhereCondition`'s `ScalarListOperators<Unwrap<Type>>`,
  `UpdatePayload`'s `ScalarListUpdate<Unwrap<Type>>`) runs the full, untargeted
  `Unwrap`, stripping the brand completely — element operators and payloads take
  plain strings.
- **`Json` shapes containing these families**: not supported — a uuid inside a
  JSON document is just a `string` there (`JsonPure` has no tagged members).
- **Branch order**: mutually exclusive tags make the five branches
  order-independent among themselves; the group as a whole must still precede
  the plain-unwrap branches (the leak) — the recipe's one ordering rule.

- **`isNull` is a boolean, and only `true` used to be read as one.** The
  operator is `isNull?: boolean` in every operator set, but the compiler tested
  `value === true` and took every other value as "not null" — so `isNull: 'yes'`
  filtered the opposite way and returned rows. It is now refused unless it is a
  boolean (`errors.md` "Input the database never sees").

## Interactions

- **`enums.md`**: `Enum<T>` is this recipe's first reuse — tag + `Tag` entry +
  identity-operator set + one pre-unwrap branch; carrier rides on `JsonScalar`
  like the string families here.
- **`aggregates.md`**: owns `Decimal` in `_avg`/`_sum` and the `_min`/`_max`
  key-selection UUID exclusion noted above.
- **`postgis.md` / `full-text-search.md` / `ranges.md`**: non-string carriers →
  each must join `Scalar` (the `Bytes` rule).
- **`extensible-scalars.md`**: the pass-through family for every type with no
  recipe instance (`Opaque`, carrier on the tag as a phantom so entries can
  narrow it) and pgvector's `Vector` (an array carrier, the `Bytes` rule).
- **`i18n.md`**: rides on whatever scalar family a translatable column carries;
  no coupling beyond the recipe.
- **`mutation-payloads.md`**: `Decimal` takes the numeric op object (`increment`
  / `decrement` / `multiply` / `divide`) with decimal-string operands — B91,
  2026-09-25. The note this replaced deferred it because "exact string
  arithmetic" was out of the type layer's reach; no such arithmetic is needed —
  the compiler emits `col + $1::numeric` and Postgres computes it exactly, and
  the runtime had compiled and validated the ops all along. Only the type was
  missing. The other string-carried scalars (uuid, interval, time) have no
  arithmetic ops.

## Out of scope

Runtime: the `cosmo generate` introspection step must map `numeric(p,s)`
precision/scale, `uuid` column defaults (`gen_random_uuid()`), and `bytea`
encoding onto these tags — none of that is carried in the type itself.
