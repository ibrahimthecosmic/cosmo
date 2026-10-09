# Column references: Lists, ranges, PostGIS, vectors and search

Part of [Column references](README.md).

## Which columns can meet

A reference is legal when its column compares the way the operator's column
does. Numbers meet numbers (`integer`, `bigint`, `numeric`, `double`), text
meets text, timestamps meet timestamps and dates, and each other family meets
itself: booleans, times, intervals, UUIDs, bytes, the same enum type, the same
Opaque type. A mismatch is a compile error that names the path:

```ts
await client.post.findMany({
  where: {
    // @ts-expect-error a timestamp against text
    publishedAt: { gt: { $ref: 'slug' } },
  },
});
await client.author.findMany({
  where: {
    // @ts-expect-error a list of comments has no single value
    createdAt: { gt: { $ref: 'Comments.createdAt' } },
  },
});
```

A `Json`, `TsVector`, `Custom` or `CustomSql` column is never the target of a
reference. A `CustomSql` column can be the subject — its expression is compared
with the other column.

The operators that take one:

| Operators                            | Against a column                                                                  |
| ------------------------------------ | --------------------------------------------------------------------------------- |
| `eq`, `neq`, the shorthand           | `a = b`, `a <> b`; with `nullsEqual`, `is not distinct from` / `is distinct from` |
| `lt`, `lte`, `gt`, `gte`             | `a < b` … (numbers, dates, times, intervals)                                      |
| `in`, `notIn`                        | a **list** column: `a = any(b)`                                                   |
| `contains`, `startsWith`, `endsWith` | the other column as literal text — no `%` or `_` in it is a wildcard              |
| `like`, `iLike`, `similarTo`         | the other column as the pattern                                                   |
| `length`                             | a number column: `char_length(a) > b`, or a list's length                         |

```ts
// The shorthand is equality: comments the post's author left on it.
await client.comment.findMany({
  where: { authorId: { $ref: 'Post.authorId' } },
});

// Posts one of whose tags is their own slug.
await client.post.findMany({ where: { slug: { in: { $ref: 'tags' } } } });

// Comments that quote their post's title, in the reader's language.
await client.comment.findMany({
  where: { body: { contains: { $ref: 'Post.title' } } },
  lang: 'bn',
});
```

## Lists, ranges, PostGIS, vectors and search

The structured families take references too, each against its own kind of
column. The blog has no such columns, so these snippets use a small schema of
their own:

<!-- docs-check: no-run -->

```ts
import type {
  Client,
  Geography,
  Geometry,
  Int4Range,
  ModelEntry,
  Numeric,
  PKey,
  ScalarList,
  TstzRange,
  TsVector,
  Vector,
} from 'cosmo';

interface Store {
  id: PKey<Numeric<number>>;
  tags: ScalarList<string>;
  featured: ScalarList<string>;
  hours: TstzRange;
  holiday: TstzRange;
  seats: Int4Range;
  booked: Numeric<number>;
  openedAt: Date;
  location: Geography<'Point'>;
  depot: Geography<'Point'>;
  radiusM: Numeric<number>;
  lot: Geometry<'Polygon', 3857>;
  entrance: Geometry<'Point', 3857>;
  embedding: Vector<3>;
  centroid: Vector<3>;
  savedSearch: string;
  search: TsVector<Store, { savedSearch: 'A' }>;
}

declare const shops: Client<{ store: ModelEntry<Store> }>;

await shops.store.findMany({
  where: {
    // Lists: a list of the same element class; the other list is cast to
    // this column's array type (`text[] @> varchar[]` has no operator).
    tags: { contains: { $ref: 'featured' } },
    // Ranges: a range of the same flavor; `containsElement` an element.
    hours: {
      NOT: { overlaps: { $ref: 'holiday' } },
      containsElement: { $ref: 'openedAt' },
    },
    seats: { containsElement: { $ref: 'booked' } },
    // PostGIS: the same family and SRID; `dWithin`'s distance may be a
    // number column.
    location: {
      dWithin: { from: { $ref: 'depot' }, distance: { $ref: 'radiusM' } },
    },
    lot: { covers: { $ref: 'entrance' } },
    // Vectors: the same dimensions (an undeclared `vector` meets any).
    embedding: {
      dWithin: { from: { $ref: 'centroid' }, distance: 0.2, metric: 'cosine' },
    },
    // Full-text search: a text column holding the query — a saved search.
    search: { query: { $ref: 'savedSearch' } },
  },
});
// tags @> featured::text[] and not (hours && holiday)
//   and hours @> opened_at::timestamptz and seats @> booked::int4
//   and ST_DWithin(location, depot, radius_m) and ST_Covers(lot, entrance)
//   and embedding <=> centroid <= $1
//   and search @@ websearch_to_tsquery(saved_search)

await shops.store.findMany({
  where: {
    // @ts-expect-error another SRID: PostGIS raises on mixed SRIDs
    location: { dWithin: { from: { $ref: 'entrance' }, distance: 5 } },
  },
});
await shops.store.findMany({
  // @ts-expect-error no shorthand: a bare range names no one predicate
  where: { hours: { $ref: 'holiday' } },
});
```

A list's `eq` / `neq` take `nullsEqual` like any equality. Ranges, PostGIS and
vectors have no plain-value shorthand, so none against a column either — name
the operator.

## Order operands

A distance or rank order takes a reference as its operand: the row being
ordered, through to-one hops, never `$outer` / `$root`.

<!-- docs-check: no-run -->

```ts
// Farthest from their depot first; then by how well each matches its own
// saved search.
await shops.store.findMany({
  orderBy: {
    location: { distanceFrom: { $ref: 'depot' }, dir: 'desc' },
    search: { rank: { $ref: 'savedSearch' }, dir: 'desc' },
  },
});
// order by location <-> depot desc,
//   ts_rank(search, websearch_to_tsquery(saved_search)) desc
```

Cursor pagination over such an order works as over any other: the anchor row
computes the operand from its own columns. In a `groupBy` the operand names a
`by` column (or an aggregate), as `having`'s references do.

## Nulls

A comparison with a reference follows SQL's rule, as a comparison with a
constant does: if either side is `NULL` the row is not returned. With
`nullsEqual: true` on the reference, `eq` and `neq` take the null-safe forms:

```ts
// Posts whose publish time is not their creation time — including the
// unpublished ones, where publishedAt is NULL.
await client.post.findMany({
  where: { publishedAt: { neq: { $ref: 'createdAt', nullsEqual: true } } },
});
// published_at is distinct from created_at
```

`nullsEqual` exists on `eq`, `neq` and the shorthand only; the ordering
operators and `in` keep SQL's rule.

```ts
await client.post.findMany({
  where: {
    // @ts-expect-error null-safe comparison is equality's
    publishedAt: { gt: { $ref: 'createdAt', nullsEqual: true } },
  },
});
```

`NOT` over an unknown comparison stays unknown, so a post with a `NULL` side is
in neither `P` nor `NOT P` — the behavior nullable columns already have.
