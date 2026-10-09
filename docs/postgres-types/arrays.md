# Postgres types: Arrays: ScalarList

Part of [Postgres types](README.md).

## Arrays: `ScalarList`

`ScalarList<T>` is a Postgres array, and what the blog's own `Post.tags` already
is (`Auto<ScalarList<string>>` in `models.base.ts`). The decode family is
`scalarList:<inner>`, and each element reads as the scalar column of its type
would:

| Element type                                 | `pull` writes                    | Reads as                      |
| -------------------------------------------- | -------------------------------- | ----------------------------- |
| `text`, `varchar`, `char`, `uuid`            | `ScalarList<string>`             | `string[]`                    |
| `inet`, `cidr`, `macaddr`, `citext`          | `ScalarList<string>`             | `string[]` (the type's text)  |
| the integers and floats; `bigint`; `boolean` | `ScalarList<number>` / `bigint`… | `number[]` / `bigint[]` / …   |
| an enum                                      | `ScalarList<Enum<Mood>>`         | `Mood[]` (the labels)         |
| `date`, `timestamp`, `timestamptz`           | `ScalarList<Date>`               | `Date[]` (the scalar's rules) |
| `numeric`                                    | `ScalarList<Decimal>`            | `string[]` (exact)            |
| `interval`; `time`, `timetz`                 | `ScalarList<Interval>` / `Time`  | `string[]`                    |
| `bytea`                                      | `ScalarList<Bytes>`              | `Uint8Array[]`                |
| `json`, `jsonb`                              | `ScalarList<JsonPure>`           | the parsed documents          |
| a domain over any of these (`posint[]`)      | its base's list                  | its base's elements           |

Before B368 every element type past the first four rows was `Opaque<'x[]'>` and
read as the array literal (`"{red,NULL}"`); a re-pull changes those columns'
types. Arrays of a type no list carries (a composite, a range, a geometry, an
`Opaque` type) stay the `Opaque` pass-through — see
[Opaque columns and vectors](../extensible-scalars/README.md). An element of a
`json[]` list compares with nothing (`json` has no `=`): only `jsonb[]` filters.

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

Filtering: `contains` (every listed element is present — Postgres `@>`),
`containedBy` (`<@`), `overlap` (at least one element in common — `&&`), and
`length` (a `NumberOperators` on the array's cardinality), beside the
lexical/array comparisons `eq`/`neq`/`lt`/`lte`/`gt`/`gte` and `isNull`:

```ts
await client.post.findMany({ where: { tags: { contains: ['news'] } } });
await client.post.findMany({
  where: { tags: { overlap: ['news', 'sports'] } },
});
await client.post.findMany({ where: { tags: { length: { gt: 3 } } } });
```

A column declared with more than one dimension (`int[][]`) pulls as a list of
arrays, `ScalarList<number[]>` (B376): `pull` reads the dimensions the DDL
wrote. Postgres does not enforce them, though: an `int[]` also holds
`{{1,2},{3,4}}`, and any array may carry a lower bound other than 1
(`[0:1]={7,8}`). Such a value reads as nested JS arrays whatever the type says,
and a write or a list filter takes one back as long as it is rectangular. A
lower bound is dropped on read, as `to_jsonb` drops it, so `[0:1]={7,8}` reads
as `[7, 8]` and a copy stores `{7,8}`.

Updates take a whole-array replacement, or an ops object: `push` (append —
`array_cat`, one element or many), `remove` (drop all occurrences —
`array_remove`), `set` (the explicit replacement spelling, for symmetry).
`remove` and `push` compose in one call; `remove` applies first.

```ts
await client.post.update({
  where: { slug: 'hello-cosmo' },
  data: { tags: { push: 'breaking' } },
});
await client.post.update({
  where: { slug: 'hello-cosmo' },
  data: { tags: { remove: 'stale' } },
});
await client.post.update({
  where: { slug: 'hello-cosmo' },
  data: { tags: ['fresh', 'start'] }, // whole replacement
});

await client.$disconnect();
```

## Numeric, decimal, bigint and timestamps

The narrower numeric/decimal/temporal story lives in
[`specs/scalars.md`](../../specs/scalars.md): `Numeric<N>` defaults `N` to
`number`, and `Numeric<bigint>` is the whole `bigint` story — no separate tag,
and filters and atomic update ops (`increment`/`decrement`) are `bigint`-typed
on such a column. `Decimal` (Postgres `numeric`) is string-carried in both
directions — exactness is the point of the type — with comparison operators
widened to accept `string | number` and an
`increment`/`decrement`/`multiply`/`divide` update form taking decimal-string
operands.

`timestamp with time zone` decodes as an instant, mapping exactly to `Date`. A
`timestamp without time zone` column has no zone to decode against, so cosmo
fixes a contract for it: see
[Typing application code](../typing/rows.md#naive-timestamps) for the
UTC-wall-clock rule, and [Timestamps and versions](../timestamps-versions.md)
for the `UpdatedAt`/`Version` tags cosmo writes on every create and update. A
timestamp read through cosmo keeps its microseconds, and `infinity` reads as the
latest `Date`: see [Microseconds](../typing/rows.md#microseconds) and
[`infinity`](../typing/rows.md#infinity).

A parameter meets a column with a typmod (`varchar(3)`, `numeric(4,2)`,
`timestamp(0)`, `bit(3)`, …) cast to the type without it, so a filter compares
the value you gave, and a write gets Postgres's own assignment rules: an
over-long string or bit string raises a `DataError` (`22001`, `22026`), and
`numeric` and `timestamp` round.

`-0` in a float column reads as `-0` on the native transport and as `0` through
an include, a mutation's returned row or a live query: Postgres's own
`to_jsonb(-0::float8)` is `0`.
