# Postgres types

Beyond the plain scalars (`string`, `number`, `boolean`, `Date`) and the branded
scalar families (`Decimal`, `UUID`, `Bytes`, `Interval`, `Time`), cosmo models
six more Postgres column kinds with their own tag, their own operator set, and —
for two of them — their own `orderBy` shape: PostGIS geometry/geography,
full-text search, ranges, native enums, typed JSONB, and arrays. None of these
exist in [`examples/blog/`](../examples/blog/)'s schema, so each section below
declares a small schema of its own, the way
[Column references](column-references.md) (`Store`) and
[Opaque columns and vectors](extensible-scalars.md) (`Document`) do. The arrays
section is the exception — the blog's `Post.tags` already is one.

## PostGIS: `Geometry` and `Geography`

The contract is [`specs/postgis.md`](../specs/postgis.md). Two tags mirror
Postgres's planar/geodetic split, `Geometry<Sub, Srid>` and
`Geography<Sub, Srid>`: `Sub` is one of the seven RFC 7946 GeoJSON subtypes
(defaulting to the union of all of them, for a mixed-geometry column) and `Srid`
a number literal defaulting to `4326`. Reads, writes and filter arguments all
speak the same typed GeoJSON object —
`{ type: 'Point'; coordinates: [13.4, 52.5] }` — and every value position
carries an optional `srid` property, literal-checked against the column's own
SRID when present.

`pull` reads the column's type spelling (`geometry(Point,4326)`) for the subtype
and the SRID from `geometry_columns`, emitting `Geometry<'Point', 4326>` /
`Geography<'Point', 4326>` directly — no `unknown` to narrow, unlike `Json`. The
decode family is `geometry` / `geography`.

```ts
import type {
  Auto,
  Client,
  Geography,
  Geometry,
  ModelEntry,
  Nullable,
  Numeric,
  PKey,
} from 'cosmo';

interface Place {
  id: PKey<Auto<Numeric<number>>>;
  name: string;
  location: Geography<'Point'>; // geography(Point, 4326)
  footprint: Nullable<Geometry<'Polygon', 3857>>; // geometry(Polygon, 3857)
}

declare const geo: Client<{ place: ModelEntry<Place> }>;
```

`geometry` gets the full DE-9IM roster (`intersects`, `contains`, `within`,
`covers`, `coveredBy`, `touches`, `crosses`, `overlaps`, `disjoint`, `equals`)
plus `dWithin` and the index-only `bboxIntersects`; `geography` is restricted to
its **native** set (`dWithin`, `intersects`, `covers`, `coveredBy`,
`bboxIntersects`) — the rest exists only through a `::geometry` cast that
silently defeats the index, so the types refuse to imply it. Arguments accept
any subtype (point-in-polygon is the point of the feature), as long as the SRID
agrees. Neither family has the identity quartet (`eq`/`neq`/`in`/`notIn`) or a
plain-value shorthand: `=` on geometry compares serialized forms, not spatial
equality, so `equals` (`ST_Equals`) is the honest spelling, geometry-only.

<!-- docs-check: no-run -->

```ts
const nearby = await geo.place.findMany({
  where: {
    location: {
      dWithin: {
        from: { type: 'Point', coordinates: [13.4, 52.5] },
        distance: 5000, // geography: meters
      },
    },
  },
  orderBy: {
    location: {
      distanceFrom: { type: 'Point', coordinates: [13.4, 52.5] },
      dir: 'asc',
    },
  },
});
nearby[0].location.coordinates; // [number, number] | [number, number, number]

// Cross-subtype: point-in-polygon on the geometry column.
await geo.place.findMany({
  where: { footprint: { contains: { type: 'Point', coordinates: [1, 2] } } },
});

await geo.place.create({
  data: {
    name: 'Berlin HQ',
    location: { type: 'Point', coordinates: [13.4, 52.5] },
    footprint: {
      type: 'Polygon',
      coordinates: [[[0, 0], [0, 1], [1, 1], [0, 0]]],
      srid: 3857,
    },
  },
});
```

Ordering by distance is a column-keyed object, `{ distanceFrom, dir }` — a plain
`'asc' | 'desc'` on a geo column is rejected, because a bare `ORDER BY` on
geometry compares bounding boxes, which looks meaningful and isn't:

```ts
await geo.place.findMany({
  where: {
    // @ts-expect-error geography lacks the full DE-9IM set — contains needs geometry
    location: { contains: { type: 'Point', coordinates: [1, 2] } },
  },
});
await geo.place.findMany({
  // @ts-expect-error geo columns reject plain sort — bbox comparison, not distance
  orderBy: { location: 'asc' },
});
await geo.place.create({
  data: {
    name: 'x',
    // @ts-expect-error SRID mismatch — the column is 4326
    location: { type: 'Point', coordinates: [1, 2], srid: 3857 },
  },
});
```

The distance itself, in metres, is a [`CustomSql`](custom-columns.md) column
selected beside the order, which a GiST index on the column still serves (it
matches `<->` in `ORDER BY`, so order by `distanceFrom`, not by the custom
column). A GeoJSON argument of a `pure` expression is bound as its JSON text,
ready for `ST_GeomFromGeoJSON`:

<!-- docs-check: no-run -->

```ts
import type { CustomSql } from 'cosmo';
import { defineCustom } from 'cosmo';

type Point = { type: 'Point'; coordinates: [number, number] };

interface Shop {
  id: PKey<Auto<Numeric<number>>>;
  name: string;
  location: Geography<'Point'>;
  metres: CustomSql<number, { from: Point }>;
}
type ShopModels = { shop: ModelEntry<Shop> };

const shopCustom = {
  shop: defineCustom<ShopModels>()('shop', {
    expressions: {
      metres: {
        pure: true,
        sql: (sql, { from }) =>
          sql`ST_Distance(location, ST_GeomFromGeoJSON(${from})::geography)::float8`,
      },
    },
  }),
};
void shopCustom;

declare const shops: Client<ShopModels>;
const here: Point = { type: 'Point', coordinates: [13.4, 52.5] };
const closest = await shops.shop.findMany({
  select: { name: true, metres: { args: { from: here } } },
  where: { location: { dWithin: { from: here, distance: 2000 } } },
  orderBy: { location: { distanceFrom: here, dir: 'asc' } },
  pageSize: 5,
});
closest[0].metres satisfies number;
```

`dWithin` on a geography column is in metres too, and uses the same index.

## Full-text search: `TsVector`

The contract is [`specs/full-text-search.md`](../specs/full-text-search.md).
`TsVector<Model, Weights>` is declared over the model that contains it —
compile-checked, the same self-reference relations already use — and `Weights`
maps source column keys (string-valued or `Json` columns only) to a tsvector
weight, `'A' | 'B' | 'C' | 'D'`. The column is **filter/order-only**: it is
never in a default read, never `select`able, `omit`-able or writable — its
serialized lexeme form is useless to an application.

For a stored generated column, `pull` reads the
`setweight(to_tsvector(…), 'A') || …` generation expression to recover each
source column and its weight, and emits
`TsVector<Model, { <source>: '<weight>', … }>`. A plain `tsvector` column (no
generation expression) is emitted with no weights. The decode family is
`tsvector`.

<!-- docs-check: no-run -->

```ts
import type { TsVector } from 'cosmo';

interface Article {
  id: PKey<Auto<Numeric<number>>>;
  title: string;
  body: string;
  search: TsVector<Article, { title: 'A'; body: 'B' }>;
}

declare const cms: Client<{ article: ModelEntry<Article> }>;

const hits = await cms.article.findMany({
  where: { search: { query: 'sailing -boats' } }, // websearch_to_tsquery
  orderBy: { search: { rank: 'sailing -boats', dir: 'desc' } }, // ts_rank
});
// @ts-expect-error a search column is filter/order-only — never in a result
hits[0].search;

await cms.article.findMany({
  // @ts-expect-error rank ordering only — a search column has no plain sort
  orderBy: { search: 'asc' },
});
await cms.article.findMany({
  where: {
    // @ts-expect-error one query flavor: `query`, websearch_to_tsquery semantics
    search: { contains: 'sailing' },
  },
});
await cms.article.findOne({
  // @ts-expect-error a search column is never in a select
  select: { search: true },
});
```

There is one query flavor — `websearch_to_tsquery` semantics, safe on raw user
input, with quoted phrases, `OR` and `-negation` built in. Other tsquery
constructors, and selecting a headline or the rank itself as a value, are
`$sql`/`CustomSql` territory (see [Raw SQL](raw-sql.md)). `orderBy`'s `rank`
carries its own query text rather than reusing `where`'s, so rank-without-
filter stays expressible. On a translated model whose sources are all translated
columns, the tsvector rides the shadow table, one row per translation, stemmed
by each row's language — see [Translated columns](i18n.md).

## Ranges and multiranges

The contract is [`specs/ranges.md`](../specs/ranges.md). Six named taggers —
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
[Opaque columns and vectors](extensible-scalars.md) — and `where.$sql` spells
`&&` / `@>` against them directly.

## Enums

The contract is [`specs/enums.md`](../specs/enums.md). `Enum<T>` declares a
native `CREATE TYPE … AS ENUM` column over either spelling of a TS enum: a
`string` enum (`Enum<ArticleStatus>`) or a literal union
(`Enum<'happy' | 'grumpy'>`). Filtering is identity-only — an enum member is a
name, not a quantity or a text, so substring/pattern/comparison filters would be
bugs — and every value position is typed to the real member type, never widened
to `string`.

`pull` emits the enum's members as a TS union (or reuses a native TS enum where
one matches) alongside the base interface, in the enum's own declaration order,
and tags the column `Enum<T>` over it. The decode family is `enum:<name>`.

<!-- docs-check: no-run -->

```ts
import type { Enum } from 'cosmo';

type Mood = 'happy' | 'sad' | 'neutral';

interface Ticket {
  id: PKey<Auto<Numeric<number>>>;
  mood: Enum<Mood>;
}

declare const helpdesk: Client<{ ticket: ModelEntry<Ticket> }>;

await helpdesk.ticket.findMany({
  where: { mood: { in: ['happy', 'sad'] } },
});
await helpdesk.ticket.findMany({
  where: { mood: 'happy' }, // plain-member shorthand
  orderBy: { mood: 'asc' }, // Postgres declaration order, not alphabetical
});

await helpdesk.ticket.findMany({
  where: {
    // @ts-expect-error identity only — no substring/pattern operators
    mood: { contains: 'ha' },
  },
});
await helpdesk.ticket.findMany({
  where: {
    // @ts-expect-error members only — impossible in Postgres, rejected here too
    mood: 'furious',
  },
});
```

There are no comparison operators (`lt`/`gt`): Postgres does order enum members
by declaration position, and comparison filters would be implementable, but
"status < Published" is a riddle, not a query. `orderBy` covers the real need
(sorting), and `in` spells a range of members by naming them.

## Typed JSONB: `Json<Shape>`

`Json<Shape>` (`src/types/operators.ts`, the `Json` filter/update section)
drives a structure-aware filter and update tree off the shape you declare,
rather than an opaque `JsonObject`. `pull` emits an unnarrowed `Json<JsonPure>`
for a `jsonb` column — the entry file narrows it to a real `Shape` (see the
blog's `Post.meta`, which does exactly this). The decode family is `json`.

```ts
import type { Json } from 'cosmo';

type Settings = {
  theme: string;
  notifications: boolean;
  keywords: string[];
};

interface Account {
  id: PKey<Auto<Numeric<number>>>;
  settings: Json<Settings>;
}

declare const app: Client<{ account: ModelEntry<Account> }>;
```

A JSON filter first declares how to read the value (`as`, one of
`'string' | 'number' | 'boolean' | 'array' | 'object'`, checked against the
declared shape), then applies a filter through `where` appropriate to that
shape. For an object, `filter.key` and `filter.condition` are a correlated pair
— `key` picks a property of `Shape`, and `condition` is typed exactly against
that property's type, so a mismatched pair (a string operator on a `boolean`
key) is rejected:

<!-- docs-check: no-run -->

```ts
await app.account.findMany({
  where: {
    settings: {
      as: 'object',
      where: { filter: { key: 'theme', condition: { eq: 'dark' } } },
    },
  },
});
await app.account.findMany({
  where: {
    settings: {
      as: 'object',
      where: { eq: { theme: 'dark', notifications: false, keywords: [] } },
    },
  },
});

await app.account.findMany({
  where: {
    settings: {
      // @ts-expect-error `as` must match the column's declared shape
      as: 'string',
    },
  },
});
await app.account.findMany({
  where: {
    settings: {
      as: 'object',
      where: {
        filter: {
          key: 'notifications',
          // @ts-expect-error a boolean key takes a boolean condition, not string operators
          condition: { contains: 'x' },
        },
      },
    },
  },
});
```

Besides `filter`, an object accepts `eq`/`neq`/`contains` against the whole
shape and `keys` (`ScalarListOperators<string>`) against its own key set; an
array accepts `eq`/`neq`/`contains`/`length` and a `filter` keyed by numeric
`index` instead of a property name.

A leaf compares only the JSON type it reads as: `condition: { eq: 5 }` matches
the number `5` (and `5.0`), never the string `"5"`; `true` never matches
`"true"` or `1`. A row whose key holds another type is simply not a match — it
does not make the query fail, as a cast would. The same holds for the document
operators: `keys` on a row that holds no object, an array's `length` on one that
holds no array, and `neq` under `as: 'object'` against an array are no match. A
`length` with nothing else beside it, on a key, is the length of a string or of
an array, whichever the row holds. A missing key, and a key holding another
type, reads as SQL `NULL`, so a `NOT` around a leaf leaves those rows out, as it
leaves out a `NULL` column.

`isNull` on a key tests the key itself: `isNull: true` matches a key holding
JSON `null` and a missing key (a document that is not an object has none);
`isNull: false`, a key holding any other value. The column's own `isNull` (and
`isJsonNull`, for a document that is JSON `null` whole) sit beside `where`.

**Which spelling an index serves.** A GIN index on the column
(`using gin (settings jsonb_path_ops)`, or the default `jsonb_ops`) serves
containment, `@>`: `where: { contains: { theme: 'dark' } }`, and an equality on
a key directly under the column —
`filter: { key: 'theme', condition: { eq:
'dark' } }` also compiles to
`settings @> '{"theme":"dark"}'` beside the typed comparison, outside a `NOT`. A
range (`gt`, `lte`), a string operator (`startsWith`) or a key two levels down
reads every row unless an expression index covers it
(`create index on accounts (((settings ->> 'theme')))` for a text key, matched
only by a hand-written `$sql` predicate). Over 1M rows a rare value through the
containment index is 0.03 ms; a sequential scan, 415 ms.

Updates take the whole shape (replacement) or `{ patch: […] }` — an ordered list
of `{ path, value }` pairs compiled to chained `jsonb_set` calls, where `path`
is **computed from `Shape`** and `value` is typed against exactly what lives
there. A path is a dotted string (an array element is a numeric segment, e.g.
`.keywords.0`) or a list of segments (`['keywords', 0]`: a key is a string, an
index a number). The list names any key; the dotted string only keys with no dot
in them that do not look like a number — `'.com.example.flag'` would split into
three levels, and `.codes.404` would read `404` as an index — so a key like
those is reached as `['com.example.flag']` or `['codes', '404']`, and the type
layer refuses the dotted spelling for it. There is no key-deletion op: `Shape`
is a closed contract, so deleting a key would make the stored value violate it.

<!-- docs-check: no-run -->

```ts
await app.account.update({
  where: { id: 1 },
  data: { settings: { patch: [{ path: '.theme', value: 'light' }] } },
});
await app.account.update({
  where: { id: 1 },
  data: {
    settings: {
      // @ts-expect-error unknown path — patch paths are computed from Shape
      patch: [{ path: '.nope', value: 'x' }],
    },
  },
});
```

**JSON `null` and SQL `NULL`.** In a payload, `null` is SQL `NULL`, which only a
`Nullable<Json<…>>` column takes. To store the JSON document `null` — on a
column whose shape admits it, such as the `Json<JsonPure>` that `pull` emits —
write `JsonNull`:

<!-- docs-check: no-run -->

```ts
import { JsonNull } from 'cosmo';
import type { JsonPure } from 'cosmo';

interface Event {
  id: PKey<Auto<Numeric<number>>>;
  payload: Json<JsonPure>; // NOT NULL
}
declare const events: Client<{ event: ModelEntry<Event> }>;

// The document null: 'null'::jsonb.
await events.event.update({ where: { id: 1 }, data: { payload: JsonNull } });
// @ts-expect-error null is SQL NULL, and the column is NOT NULL
await events.event.update({ where: { id: 1 }, data: { payload: null } });
```

It reads back as `null`, and `isJsonNull: true` finds it.

One sharp edge: `Json<T>` itself refuses a `Shape` with a top-level `patch` key
— it collides with the update op's own discriminant (`{ patch: […] }}` vs.
whole-shape replacement), so `Json<{ patch: string[] }>` collapses to `never`
rather than leaving the ambiguity to a runtime guess. Name the column's field
something else.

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
[Opaque columns and vectors](extensible-scalars.md). An element of a `json[]`
list compares with nothing (`json` has no `=`): only `jsonb[]` filters.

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
[`specs/scalars.md`](../specs/scalars.md): `Numeric<N>` defaults `N` to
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
[Typing application code](typing.md#naive-timestamps) for the UTC-wall-clock
rule, and [Timestamps and versions](timestamps-versions.md) for the
`UpdatedAt`/`Version` tags cosmo writes on every create and update. A timestamp
read through cosmo keeps its microseconds, and `infinity` reads as the latest
`Date`: see [Microseconds](typing.md#microseconds) and
[`infinity`](typing.md#infinity).

A parameter meets a column with a typmod (`varchar(3)`, `numeric(4,2)`,
`timestamp(0)`, `bit(3)`, …) cast to the type without it, so a filter compares
the value you gave, and a write gets Postgres's own assignment rules: an
over-long string or bit string raises a `DataError` (`22001`, `22026`), and
`numeric` and `timestamp` round.

`-0` in a float column reads as `-0` on the native transport and as `0` through
an include, a mutation's returned row or a live query: Postgres's own
`to_jsonb(-0::float8)` is `0`.

## Large values

One value of any size Postgres stores reads and writes through cosmo, up to the
ceilings below. They are the runtime's and the transport's, not cosmo's:

| Where                                      | Ceiling                                       | Past it                                                    |
| ------------------------------------------ | --------------------------------------------- | ---------------------------------------------------------- |
| a field on the server (`text`, `bytea`, …) | 1 GB                                          | the server refuses the write                               |
| an include, or a live query's whole result | 256 MB as JSON (one `jsonb` value)            | `CosmoError`, reason `result-too-large`                    |
| one value read into JavaScript             | ~512 MiB of text; a `bytea` ~256 MiB (as hex) | `CosmoError`, reason `limit`, naming the candidate columns |
| `createMany`, one column's values together | none: split into statements of 64 MiB         | — (one transaction, still atomic)                          |

Top-level columns of an awaited read ride the native transport and stop only at
JavaScript's own limit; the same values nested in an include, or in any live
query, ride `jsonb` and stop at its cap. For a `bytea` too large to hold in
memory at once, tag the column `LazyBytes`: a read carries a handle that streams
the bytes in chunks ([Large binary values](#large-binary-values-lazybytes)). For
text, read it in parts with a `$sql` column of `substring(…)`.

## Large binary values: `LazyBytes`

The contract is [`specs/lazy-bytes.md`](../specs/lazy-bytes.md). Tag a pulled
`bytea` column `LazyBytes` on the entry model and a read never carries its
value. The row holds a `BytesHandle` instead: the value's `size`, and its bytes
read on demand in chunks, one statement each. That holds for every read: a
default row, a `select`, an include, `stream: true`, a live query, and the row a
write returns.

<!-- docs-check: no-run -->

```ts
import type { LazyBytes } from 'cosmo';
import { BytesChangedError } from 'cosmo';

interface Upload {
  id: PKey<Auto<Numeric<number>>>;
  name: string;
  picture: LazyBytes;
  thumbnail: Nullable<LazyBytes>; // reads `BytesHandle | null`
}

declare const files: Client<{ upload: ModelEntry<Upload> }>;
declare const body: ReadableStream<Uint8Array>; // a request body, a file

const row = await files.upload.findOne({ where: { id: 1 } });
if (row !== null) {
  row.picture.size; // bytes, from the read; nothing else was fetched
  const head = await row.picture.slice(0, 16); // [start, end), as Blob.slice
  const tail = await row.picture.slice(-16); // a negative bound counts from the end
  const whole = await row.picture.bytes();
  // Pull-driven: a chunk is read when the consumer asks for one.
  const chunks = row.picture.stream({ chunk: 4 * 1024 * 1024 });
  void [head, tail, whole, chunks];
}

// A write takes a Uint8Array, or streams one in with flat client memory.
await files.upload.create({ data: { name: 'scan', picture: body } });

try {
  await row?.picture.bytes();
} catch (error) {
  if (error instanceof BytesChangedError) {
    // the row was updated or deleted since the read: read it again
  }
}

// Filters take `isNull` only; the column never orders, groups or aggregates.
await files.upload.findMany({ where: { thumbnail: { isNull: false } } });
await files.upload.findMany({
  // @ts-expect-error no value to compare
  orderBy: { picture: 'asc' },
});
```

- **One row version.** The read pins the row version it saw (`xmin`). A chunk
  read after the row has changed raises `BytesChangedError` (`model`, `prop`)
  rather than returning bytes from two versions. Any update of the row counts,
  even one that left this column alone.
- **Inside a `$transaction`** the handle reads on the transaction's connection
  and snapshot. It closes when the transaction ends, and a read after that is a
  `CosmoError` (`invalid-state`). A read routed to a replica reads its chunks
  from that replica.
- **A handle is not data.** `JSON.stringify` of a row holding one throws a
  `CosmoError` (`invalid-query`) naming the field. Read the bytes first, or
  leave the column out of the `select`. `structuredClone`, and so `postMessage`
  to a worker, cannot refuse it the same way: the handle arrives as a bare
  `{ size }` that cannot read its bytes.
- **Writes** take a `Uint8Array` anywhere, as any `bytea` column does. A
  `ReadableStream<Uint8Array>` or an `AsyncIterable<Uint8Array>` is taken by a
  top-level `create` or `update`, which writes the row and then `COPY`s the
  bytes in, all in one transaction. `createMany`, `upsert` and nested writes
  refuse a stream by name. The server's 1 GB field limit still applies.
- **Triggers fire twice on a streamed write.** The row is written first (a
  `create` with the column empty), then its bytes set by an `UPDATE`: row
  triggers see `INSERT` with an empty value, then `UPDATE` with the bytes, and a
  trigger that bumps `updated_at` or a version bumps it twice. No other session
  sees the empty value; both statements share one transaction.
- **A stalled source is cancelled.** The call's `signal` and `queryTimeout`
  cover the whole streamed write, the `COPY` included: an abort or the deadline
  aborts the `COPY`, rolls its transaction back and rejects with the signal's
  reason or a `QueryTimeoutError`. Any failure cancels a `ReadableStream` source
  and closes an `AsyncIterable`'s iterator.
- **Concurrency in a `$transaction`.** A statement issued on the transaction
  while a streamed write copies (a `Promise.all` beside it, a second streamed
  write) waits for the `COPY` to end and then runs.
- **Storage.** Chunked reads are cheap only on uncompressed out-of-line storage.
  `generate` warns when a `LazyBytes` column is not `STORAGE EXTERNAL` and names
  the `ALTER TABLE … ALTER COLUMN … SET STORAGE EXTERNAL` that fixes it for new
  writes. `generate` refuses the tag on anything but a `bytea` column of a table
  with a primary key, on a primary-key column, and on a translated column.

## What this doesn't cover

Types with no family of their own — `citext`, `ltree`, `hstore`, `inet`,
domains, pgvector's `vector` — are
[Opaque columns and vectors](extensible-scalars.md): the `Opaque` pass-through
plus codecs, and the real `Vector<Dims>` family for embeddings. Comparing two
columns of any of the families above — `{ $ref: 'otherColumn' }` in a filter, an
order operand, an update value — is [Column references](column-references.md).
