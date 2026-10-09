# Opaque columns and vectors: Declaring a carrier

Part of [Opaque columns and vectors](README.md).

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
