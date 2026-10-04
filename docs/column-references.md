# Column references

Most filters compare a column with a value. Some compare it with another column:
posts edited after they were published, comments written before their post went
out, an order total above the account's credit limit. SQL writes these as
`a > b`; cosmo writes them as a value that names a column:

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

// Posts edited after they were published.
await client.post.findMany({
  where: { updatedAt: { gt: { $ref: 'publishedAt' } } },
});
// updated_at > published_at
```

`{ $ref: 'publishedAt' }` is plain data: it goes wherever the operator takes a
value, the path is checked against the model (the editor completes it), and it
compiles to the column itself, never to a parameter. The contract is
[`specs/column-refs.md`](../specs/column-refs.md); the snippets run against
[`examples/blog/`](../examples/blog/).

## Reaching through relations

A path steps through **to-one** relations — `BelongsTo`, `HasOne`,
`HasOneThrough` — and ends on a column:

```ts
// Comments written before their post was published.
await client.comment.findMany({
  where: { createdAt: { lt: { $ref: 'Post.publishedAt' } } },
});

// Comments dated before the post's author even signed up: imported data
// worth a look. Two hops, comment → post → author.
await client.comment.findMany({
  where: { createdAt: { lt: { $ref: 'Post.Author.createdAt' } } },
});
```

`$ref` starts from the row the condition is on. Inside a relation filter that is
the related row:

```ts
// Authors who commented on some post before it was published: `$ref` names
// the comment's columns here, not the author's.
await client.author.findMany({
  where: {
    Comments: { some: { createdAt: { lt: { $ref: 'Post.publishedAt' } } } },
  },
});
```

Each hop reads the related row the way a relation filter reads it:

- a **soft-deleted** row is missing, so a comment on a deleted post has no
  `Post.publishedAt`;
- a **translated** column reads in the query's `lang`, through the fallback
  chain, exactly as a filter on it would;
- a **missing** row anywhere on the path makes the value `NULL`, and the
  comparison is unknown (see [Nulls](#nulls)).

It compiles to a correlated subquery per hop, inside the one statement:

<!-- docs-check: skip -->

```sql
-- comment: createdAt < { $ref: 'Post.publishedAt' }
"t0"."created_at" < (select "t1"."published_at" from "public"."posts" as "t1"
  where "t0"."post_id" = "t1"."id" and "t1"."deleted_at" is null limit 1)
```

The types offer paths of up to two hops. A to-many relation is no hop — a list
has no single value; compare inside `Comments: { some: … }` with
[`$outer`](#the-enclosing-row-outer-and-root) instead — and neither is a
polymorphic one, whose target depends on the row.

## The enclosing row: `$outer` and `$root`

Inside a relation filter, `$ref` is the related row. Two more keys name the rows
around it:

- **`$outer`** — the row one level out: the row a relation filter sits on
  (`some`, `none`, `every`, a to-one filter, each polymorphic arm, a `_count`
  filter's `where`), or the parent row of an include's `where`;
- **`$root`** — the row the `where` filters at its top level, however deep the
  reference sits.

```ts
// Posts their own author commented on.
await client.post.findMany({
  where: { Comments: { some: { authorId: { eq: { $outer: 'authorId' } } } } },
});
// exists (select 1 from comments c where c.post_id = p.id
//            and c.author_id = p.author_id)

// Posts with a comment by someone who signed up after the post went out.
// Inside `Author` the outer row is the comment — `$root` is the post.
await client.post.findMany({
  where: {
    Comments: {
      some: { Author: { createdAt: { gt: { $root: 'publishedAt' } } } },
    },
  },
});

// Posts the author replied to at least twice.
await client.post.findMany({
  where: {
    Comments: {
      _count: { where: { authorId: { $outer: 'authorId' } }, gte: 2 },
    },
  },
});
```

An include's `where`, and a `_count` select's, name their parent row as
`$outer`, and are the top of their own tree — inside a relation filter there,
`$root` is the included row, never the query's:

```ts
// Each post, with only its author's own comments.
await client.post.findMany({
  include: {
    Comments: { where: { authorId: { eq: { $outer: 'authorId' } } } },
    _count: {
      select: {
        Comments: { where: { authorId: { neq: { $outer: 'authorId' } } } },
      },
    },
  },
});
```

A path from `$outer` or `$root` reaches through to-one relations like any other
(`{ $outer: 'Author.createdAt' }`), and a translated column of the outer row
reads in the query's `lang`. Where there is no such row, the reference is a
compile error — and a runtime refusal that says which rows exist there:

```ts
await client.post.findMany({
  where: {
    // @ts-expect-error no row encloses a where's top
    authorId: { eq: { $outer: 'authorId' } },
  },
});
await client.post.findMany({
  include: {
    Comments: {
      where: {
        // @ts-expect-error an include's where is the top of its own tree
        authorId: { eq: { $root: 'authorId' } },
      },
    },
  },
});
```

A nested write's `where` has no outer row either: `$outer` in writes is deferred
([the spec](../specs/column-refs.md#deferred)).

## Counts and groups

A relation `_count` filter takes a reference as its operand, resolved on the row
the relation sits on. The shorthand is equality, as `_count: 3` is:

```ts
// Posts revised more times than they have comments.
await client.post.findMany({
  where: { Comments: { _count: { lt: { $ref: 'version' } } } },
});
// (select count(*) from comments c where c.post_id = p.id) < p.version

// The count's own `where` names the post as `$outer`; the operand is the
// post's column too.
await client.post.findMany({
  where: {
    Comments: {
      _count: {
        where: { authorId: { neq: { $outer: 'authorId' } } },
        gte: { $ref: 'version' },
      },
    },
  },
});
```

The relation aggregates (`_avg`, `_sum`, `_min`, `_max`) take references the
same way: the operand is the owner row's, and the aggregate's own `where` sees
the related rows, the owner as `$outer`
([relation aggregates](../specs/relation-aggregates.md)).

```ts
// Comments longer than their post's average comment: the owner is the post,
// `$root` the comment the query filters.
await client.comment.findMany({
  where: {
    Post: {
      Comments: { _avg: { bodyLength: { lt: { $root: 'bodyLength' } } } },
    },
  },
});
// (select avg(c2.body_length)::float8 < c.body_length from comments c2
//  where c2.post_id = p.id)
```

In a `groupBy`'s `having`, a group has no row of its own: `$ref` names a `by`
column or an aggregate of the group's rows — `'_count._all'`,
`'_count.<column>'`, `'_sum.<column>'`, `'_avg.<column>'`, `'_min.<column>'`,
`'_max.<column>'`. Counts, sums and averages compare as numbers; `_min` and
`_max` keep their column's class. There are no hops and no `$outer` / `$root`.

```ts
// Posts with a comment whose body length is not known yet: count(*) counts
// every comment, count(body_length) only the known ones.
await client.comment.groupBy({
  by: ['postId'],
  having: { _count: { _all: { gt: { $ref: '_count.bodyLength' } } } },
});
// having count(*) > count(body_length)

await client.comment.groupBy({
  by: ['postId'],
  having: {
    // @ts-expect-error not a grouped column
    postId: { eq: { $ref: 'authorId' } },
  },
});
```

`$sql` stays for what a reference cannot spell in `having`: arithmetic,
`count(distinct …)`, an aggregate `filter`.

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

## Where references go

References go in a `where`: the query's own, a relation filter's, an include's,
a `_count` select's, and the `where` of `updateMany`, `deleteMany` and the other
bulk verbs. They do not go where a position names one row or one value:

```ts
await client.comment.updateMany({
  where: { createdAt: { lt: { $ref: 'Post.publishedAt' } } },
  data: { body: '[removed: posted before the article]' },
});

await client.post.update({
  // @ts-expect-error a unique selector names one row by value
  where: { id: { $ref: 'authorId' } },
  data: { slug: 'x' },
});
```

Nor in a `cursor`, a JSON filter (a document's `$ref` keys are its own — a JSON
Schema stored in a `Json` column stays data), or a `pruned` query's `where`. In
a unique selector or a cursor, a reference-shaped value that got past the types
is refused at runtime by name, never bound as a parameter. A relation `_count`'s
operand and `having` take them ([Counts and groups](#counts-and-groups)), and so
does update data ([Writes](#writes)).

## Writes

An `update` value may name a column of the row it writes — `update`,
`updateMany`, `upsert`'s `update` branch, and nested and belongs-to payloads:

```ts
// Backfill: publish the drafts at the time they were written.
await client.post.updateMany({
  where: { publishedAt: { isNull: true } },
  data: { publishedAt: { $ref: 'createdAt' } },
});
// set published_at = created_at

// Denormalize through a to-one relation: sign each comment with its author.
await client.comment.updateMany({
  where: {},
  data: { body: { $ref: 'Author.name' } },
});
// set body = (select a.name from authors a where a.id = c.author_id limit 1)

// Lists: `push` takes an element or a list, `remove` an element, `set` (or
// the bare value) a whole list.
await client.post.update({
  where: { slug: 'hello' },
  data: { tags: { push: { $ref: 'slug' } } },
});
```

Numeric ops take a numeric column as their operand:
`balance: { increment: { $ref: 'pending' } }` is `balance = balance + pending`.

Every reference reads the row **as it was before the update** — Postgres's own
`SET` rule. `{ a: { $ref: 'b' }, b: { $ref: 'a' } }` swaps two columns;
`updatedAt` and `version` read their old values although cosmo writes them in
the same statement; a hop follows the old foreign key even when the payload
re-points it with `connect`. A translated column reads in the write's `lang`
through the fallback chain, the value a read would return:

```ts
// A slug from each post's Bengali title (its English one where it has none).
await client.post.updateMany({
  where: {},
  data: { slug: { $ref: 'title' } },
  lang: 'bn',
});
```

A NOT NULL column takes only paths that cannot be `NULL`: a non-nullable column,
through required belongs-to relations into models without soft delete — a
soft-deleted parent reads as missing, and a `HasOne` may have no row. The rest
is a compile error; what the types cannot see (a translated column with no
translation, a caller without types) reaches Postgres's `23502` as a
`NotNullViolationError`.

```ts
await client.comment.updateMany({
  where: {},
  // @ts-expect-error a soft-deleted post reads as missing: NULL
  data: { body: { $ref: 'Post.slug' } },
});
```

Data reads its own row only — no `$outer` / `$root` — and a create has no row to
read yet:

```ts
await client.author.create({
  // @ts-expect-error a create is written from values
  data: { email: 'a@example.com', name: { $ref: 'email' } },
});
```

A reference is assigned, not cast: an over-long value for a `varchar(n)` column
raises Postgres's `22001` instead of being truncated the way a cast constant is.
[Validators](validators.md) refuse references in payloads — a request body must
not choose which column a value is copied from.

## Live queries and the cache

A reference is a read like any other: both columns join the subscription's
footprint, and each hop's table joins it as one more table the predicate reads.
An update to either column, or to a hop target's key or column, refreshes the
query; an update to a column nothing reads does not. An `$outer` in an include's
`where` reads the parent's column for the included rows' shape: an update to it
re-shapes the include without being counted as moving a parent row. A reference
to a translated column counts as reading the shadow table, so a translation
written for a row outside the result can still move that row in
([live queries](live-queries.md#what-triggers-a-refresh)).

In the [statement cache](../specs/statement-cache.md) a reference is part of the
query's shape: `gt: 5` and `gt: { $ref: 'x' }` are two statements, two paths are
two statements, and one path with different constants elsewhere is one.

## Coming from `$sql`

Before references, comparing two columns meant a [raw predicate](raw-sql.md):

```ts
await client.post.findMany({
  where: {
    $sql: (col, sql) => sql`${col('updatedAt')} > ${col('publishedAt')}`,
  },
});
```

The reference is checked, completed, reaches through relations, keeps the
statement cache and keeps a live query's footprint precise — a `$sql` predicate
counts every column of its table as read. `$sql` stays for what the blocks
cannot spell: expressions, functions, aggregates.

```ts
await client.$disconnect();
```
