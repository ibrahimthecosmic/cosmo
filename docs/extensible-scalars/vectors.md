# Opaque columns and vectors: Vectors

Part of [Opaque columns and vectors](README.md).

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
[deployment](../deployment/README.md)):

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
