# Opaque columns and vectors

Postgres has more column types than any ORM has families for: `citext`, `ltree`,
`hstore`, `xml`, `inet`, domains, composites, arrays of most of these — and
pgvector's `vector`. cosmo handles the whole class two ways:

- **`Opaque<PgType, T>`** is the pass-through. `pull` emits it for every type it
  has no family for. The value crosses the wire as Postgres's own text form, the
  only operators are identity (`eq`, `neq`, `in`, `notIn`, `isNull` — `isNull`
  alone on a type Postgres has no `=` for: the geometric types and `xml`), and a
  codec registered on the client can turn the text into any carrier you declare.
  An array of `inet`, `citext` or another type a list can carry is a
  `ScalarList` instead ([Arrays](postgres-types.md#arrays-scalarlist)).
- **`Vector<Dims>`** is a real family for `vector(n)`: `number[]` in and out,
  distance filters and distance ordering under pgvector's four metrics, and a
  runtime check that every vector you pass has the declared dimensions.

And a column of an ordinary type that holds an encoding — a list in `text`, a
money class's cents in an `integer` — takes a per-column codec,
[`Codec<Name, Carrier>`](#columns-stored-as-an-encoding-codec).

The contract is [`specs/extensible-scalars.md`](../specs/extensible-scalars.md).
The snippets below declare their own small schema rather than the blog
example's, because the blog has no such columns.

## What `pull` emits

Given a table with a case-insensitive handle, a label path and an embedding:

<!-- docs-check: skip -->

```sql
CREATE EXTENSION citext; CREATE EXTENSION ltree; CREATE EXTENSION vector;
CREATE TABLE documents (
  id serial PRIMARY KEY,
  handle citext NOT NULL UNIQUE,
  path ltree NOT NULL,
  spans int4range[],
  embedding vector(3)
);
```

`pull` writes the base interface with no `unknown` and no comment to act on:

```ts
import type {
  Auto,
  ModelEntry,
  Nullable,
  Numeric,
  Opaque,
  PKey,
  Unique,
  Vector,
} from 'cosmo';

export interface DocumentsBase {
  id: PKey<Auto<Numeric<number>>>;
  handle: Unique<Opaque<'citext'>>;
  path: Opaque<'ltree'>;
  spans: Nullable<Opaque<'int4range[]'>>; // an array no list carries: whole
  embedding: Nullable<Vector<3>>;
}
```

The string inside `Opaque<…>` is the type exactly as Postgres spells it. It is
what the column is cast to in SQL and the key the codec registry uses below. An
`Opaque` column with no second parameter reads and writes `string` — the text
form — so a freshly pulled schema is usable as is.

## Declaring a carrier

An entry file can give an `Opaque` column a real carrier by re-declaring it with
a second type parameter. `path` becomes a `string[]`:

```ts
export interface Document extends DocumentsBase {
  path: Opaque<'ltree', string[]>;
}

export type Models = { document: ModelEntry<Document> };
```

Once a column carries anything but `string`, `createClient` **requires** a codec
for that Postgres type in its `scalars` option — a declared carrier with no
parser behind it would make the type lie. Codecs are keyed by the type string
and typed on the carrier you declared:

<!-- docs-check: no-run -->

```ts
import { type Client, createClient } from 'cosmo';
import type { CosmoMetadata } from 'cosmo';
declare const metadata: CosmoMetadata;

const client: Client<Models> = createClient<Models>({
  connection: 'postgres://…',
  metadata,
  scalars: {
    ltree: {
      parse: (text) => text.split('.'), // Postgres text → string[]
      serialize: (path) => path.join('.'), // string[] → Postgres text
    },
  },
});
```

`citext` and `int4range[]` need nothing: their carriers are still `string`. A
codec for a type no model declares is rejected at `createClient`, so a typo in
the key fails at startup rather than silently passing text through. Leaving out
a required codec is a compile error on the options object.

## Reading, writing and filtering Opaque columns

Values round-trip through the codec, or as text where there is none:

<!-- docs-check: no-run -->

```ts
const doc = await client.document.create({
  data: {
    handle: 'Readme',
    path: ['docs', 'guide'], // the string[] carrier
    spans: '{"[1,3)",empty}', // text form: a Postgres array literal
  },
});
doc.path satisfies string[];
doc.handle satisfies string;
doc.spans satisfies string | null;
```

Filters are identity only, over the carrier. Primitive carriers keep the plain
value shorthand; an object carrier does not (its literal would be read as an
operator object):

<!-- docs-check: no-run -->

```ts
await client.document.findMany({
  where: {
    handle: 'readme', // citext: Postgres compares case-insensitively
    path: { in: [['docs', 'guide'], ['docs', 'api']] },
    spans: { isNull: false },
  },
});

await client.document.findMany({
  where: {
    // @ts-expect-error identity operators only — the database decides what
    // `citext` equality means; it does not have string operators here
    handle: { contains: 'read' },
  },
});
```

`orderBy` on an `Opaque` column is a plain `'asc' | 'desc'`: Postgres sorts it
by the type's own ordering.

## Vectors

A `Vector<3>` column reads and writes `number[]`. Filtering is by distance only
(`dWithin`, the same shape PostGIS uses), and ordering is by distance only — a
plain `asc`/`desc` on an embedding is typed away because it compares nothing
meaningful:

<!-- docs-check: no-run -->

```ts
const query = [0.1, 0.2, 0.3];

const nearest = await client.document.findMany({
  where: {
    embedding: { dWithin: { from: query, distance: 0.5, metric: 'cosine' } },
  },
  orderBy: { embedding: { distanceFrom: query, dir: 'asc', metric: 'cosine' } },
  pageSize: 10,
});
nearest[0].embedding satisfies number[] | null;

await client.document.findMany({
  // @ts-expect-error vectors order by distance only
  orderBy: { embedding: 'asc' },
});
```

The metric picks pgvector's operator: `'l2'` (`<->`, the default), `'cosine'`
(`<=>`), `'innerProduct'` (`<#>`, which is the **negative** inner product, so
ascending order is most similar first), `'l1'` (`<+>`). `dWithin.distance` is
compared against that operator's value.

The type layer cannot count the elements of a `number[]`, so the dimension check
is a runtime one: a write or a filter argument whose length differs from the
column's declared `n` throws a `CosmoError` before any SQL runs. A bare `vector`
column (no `n`) skips the check and lets Postgres decide.

### Filtered nearest neighbours return fewer rows than asked

An HNSW index
(`create index on documents using hnsw (embedding vector_cosine_ops)`) serves
the distance order above: a KNN over 200k rows is a few milliseconds. But it
finds `hnsw.ef_search` candidates (40 by default) **first** and applies your
`where` to those, so a filter the nearest candidates mostly fail returns fewer
rows than `pageSize` — often none. Measured: `where: { orgId: 7 }` beside a
cosine order and `pageSize: 10` returned 0 rows while org 7 held 2,000.

pgvector 0.8 can keep scanning until the page is full. Turn it on for the role
or the database the app connects as:

<!-- docs-check: skip -->

```sql
alter role app set hnsw.iterative_scan = relaxed_order;
-- or: alter database app set hnsw.iterative_scan = relaxed_order;
```

or for one pool, on the `postgres()` instance you hand to `createClient` (with
the two settings cosmo pins on a pool it opens itself —
[deployment](deployment.md)):

```ts
import postgres from 'postgres';

const knnSql = postgres(process.env.DATABASE_URL!, {
  connection: {
    DateStyle: 'ISO, MDY',
    IntervalStyle: 'postgres',
    'hnsw.iterative_scan': 'relaxed_order',
  },
});
void knnSql;
```

`relaxed_order` may return a page slightly out of distance order; re-sort it in
the app, or use `strict_order`, which is slower. An IVFFlat index has the same
shape of problem, with `ivfflat.iterative_scan` and `ivfflat.probes`.

### The distance as a value

Ordering by distance does not put the distance in the result. Declare it as a
`CustomSql` column and select it beside the order, which the index still serves
(order by the column's `distanceFrom`, not by the custom column: the index
matches the operator only where it orders):

<!-- docs-check: no-run -->

```ts
import type { CustomSql, Hidden } from 'cosmo';
import { defineCustom } from 'cosmo';

interface Chunk {
  id: PKey<Auto<Numeric<number>>>;
  body: string;
  // A vector is wide (6 KB at 1536 dimensions) and a list rarely wants it:
  // `Hidden` keeps it out of every default read; `select` still reads it.
  embedding: Hidden<Vector<3>>;
  distance: CustomSql<number, { to: number[] }>;
}
type ChunkModels = { chunk: ModelEntry<Chunk> };

const chunkCustom = {
  chunk: defineCustom<ChunkModels>()('chunk', {
    expressions: {
      distance: {
        pure: true,
        // `::float8[]::vector`: the driver binds a JS array as a Postgres
        // array literal (`{…}`), which `::vector` alone refuses (22P02).
        sql: (sql, { to }) => sql`(embedding <=> ${to}::float8[]::vector)`,
      },
    },
  }),
};
void chunkCustom;

declare const rag: Client<ChunkModels>;
const to = [0.1, 0.2, 0.3];
const context = await rag.chunk.findMany({
  select: { id: true, body: true, distance: { args: { to } } },
  orderBy: { embedding: { distanceFrom: to, metric: 'cosine', dir: 'asc' } },
  pageSize: 5,
});
context[0].distance satisfies number;
const plain = await rag.chunk.findMany({ pageSize: 5 });
// @ts-expect-error a Hidden column is out of the default read
plain[0].embedding;
```

The metric operators are `<->` (l2), `<=>` (cosine), `<#>` (negative inner
product) and `<+>` (l1); spell the same one the order uses.
`${JSON.stringify(to)}::vector` works too, but takes the expression out of
`pure`. Over 100 rows of `vector(1536)`, reading the embedding costs 20.9 ms
against 0.6 ms for the rest of the row, so a new table's stub from `pull`
declares each vector column `Hidden` already (delete the line to read it by
default), and `pull` names a vector column a migration adds to a modelled table.

## Columns stored as an encoding: `Codec`

Some columns hold a value in an encoding of the application's choosing: a comma
list in `text` (TypeORM's `simple-array`), JSON in `text` (`simple-json`), cents
in an `integer` behind a money class (any TypeORM `ValueTransformer`), a
document wrapped in an object. `Codec<Name, Carrier, Raw>` keeps the pulled type
as the stored form (`Raw`, `string` by default) and gives the column a carrier,
read and written through the `codecs` entry `Name`:

<!-- docs-check: no-run -->

```ts
import type { Codec } from 'cosmo';

class Money {
  readonly cents: number;
  constructor(cents: number) {
    this.cents = cents;
  }
}

interface OrdersBase {
  id: PKey<Auto<Numeric<number>>>;
  labels: string; // text
  total: Numeric<number>; // integer
  extra: Nullable<string>; // text
  tags: Auto<string>; // text DEFAULT ''
}

interface Order extends OrdersBase {
  labels: Codec<'simpleArray', string[]>;
  total: Codec<'money', Money, Numeric<number>>;
  extra: Nullable<Codec<'simpleJson', { gift: boolean }>>;
  tags: Auto<Codec<'simpleArray', string[]>>;
}

// @ts-expect-error the codec replaces `string` inside the pulled wrappers,
// never the wrappers: `Auto` stays outside it
interface Unwrapped extends OrdersBase {
  tags: Codec<'simpleArray', string[]>;
}

type OrderModels = { order: ModelEntry<Order> };
declare const orderMetadata: CosmoMetadata;

const shop = createClient<OrderModels>({
  connection: 'postgres://…',
  metadata: orderMetadata,
  codecs: {
    simpleArray: {
      parse: (text) => (text === '' ? [] : text.split(',')),
      serialize: (labels) => labels.join(','),
    },
    money: {
      parse: (cents) => new Money(cents),
      serialize: (money) => money.cents,
    },
    simpleJson: {
      parse: (text) => JSON.parse(text),
      serialize: (value) => JSON.stringify(value),
    },
  },
});

await shop.order.create({
  data: { labels: ['gift', 'rush'], total: new Money(1250) },
}); // stores 'gift,rush' and 1250
const rush = await shop.order.findMany({
  where: { labels: { eq: ['rush'] }, total: { in: [new Money(1250)] } },
});
rush[0]?.total satisfies Money | undefined;
// @ts-expect-error a codec column has no sort: the stored form orders by
// its encoding
await shop.order.findMany({ orderBy: { total: 'asc' } });
```

A codec takes the place of the stored type inside the wrappers `pull` put on the
column, never the wrappers themselves: a column with a default is
`Auto<Codec<…>>`, a nullable one `Nullable<Codec<…>>`. `Codec<…>` alone over an
`Auto<string>` fails `generate`'s check with `Property '__auto' is missing`.

`parse` receives the stored value as the column's family reads it (a string, a
number, a JSON document) and is never called with SQL `NULL`; `serialize`
returns that stored value, `null` for SQL `NULL`, and over a json column whose
document may be `null`, `JsonNull` for that document. Every name a column
declares is required in `codecs`, and a name no column declares is rejected at
`createClient`. `generate` refuses a codec on a primary key, a tenant column,
the columns cosmo maintains (`DeletedAt`, `UpdatedAt`, `Version`), a geometry
and a Custom column.

A codec column filters by identity only — `eq`, `neq`, `in`, `notIn`, `isNull`,
each operand passed through `serialize` — with the plain-value shorthand for a
primitive carrier. It has no sort, no aggregate, no `groupBy` and no update ops:
the stored form would order, sum or group by its encoding, and an object carrier
is a value, never an op object. A live query filtering on one refreshes
correctly but cannot use it as an equality key, as for `Opaque`. `--classes`
types the field `unknown`.

## A type's own operators

`Opaque` columns filter by identity only. The operators a type brings with it —
`ltree`'s `<@`, `hstore`'s `?`, `inet`'s `<<`, `citext`'s case-insensitive
`like` — are a [`$sql` predicate](raw-sql.md), with `col()` naming the column:

<!-- docs-check: no-run -->

```ts
const underDocs = await client.document.findMany({
  where: { $sql: (col, sql) => sql`${col('path')} <@ ${'docs'}::ltree` },
});
underDocs[0].path satisfies string[];
```

## What this is not

- **Not a family per contrib type.** A type's own operators are a `$sql`
  predicate (above). `citext` keeps `eq` and `in`, which compare
  case-insensitively in the database; a typed string family on it is left out
  because live queries could not narrow on it without folding case exactly as
  Postgres does.
- **Not vector equality.** `=` on embeddings is a trap; reach for `$execute` if
  you really mean it.
- **Not a computed distance in results.** Select it as a `CustomSql<number>`
  expression ([above](#the-distance-as-a-value)); a geography distance in metres
  is in [Postgres types](postgres-types.md#postgis-geometry-and-geography).
- **Not level-3 live-query narrowing.** Live queries filtering on `Opaque` or
  `Vector` columns still refresh correctly; they just cannot use equality keys
  to skip unrelated changes, so they behave like a table-level or column-level
  subscription on those columns.
