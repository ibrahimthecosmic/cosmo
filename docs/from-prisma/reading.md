# Coming from Prisma: Reading

Part of [Coming from Prisma](README.md).

## Reading

### `findOne` is the only point read

There is no `findUnique`, `findFirst` or `findUniqueOrThrow`. `findOne` takes
any `where` and returns `Result | null`.

```ts
const bySlug = await client.post.findOne({ where: { slug: 'hello-cosmo' } });
const newest = await client.post.findOne({
  where: { publishedAt: { isNull: false } },
  orderBy: { publishedAt: 'desc' },
});
bySlug?.title;
newest?.slug;
```

Prisma batches the `findUnique` calls of one tick into one query; cosmo does
not, so a resolver that calls `findOne` per row is one statement per row. The
batch is a `findMany` with `in`, usually behind DataLoader
([Batching point reads](../querying/bulk-writes.md#batching-point-reads-n1)).

### Null tests are `isNull`

`where: { publishedAt: null }` and `{ not: null }` are rejected; a null test is
an operator.

```ts
await client.post.findMany({ where: { publishedAt: { isNull: false } } });
// @ts-expect-error not a filter
client.post.findMany({ where: { publishedAt: null } });
```

### `undefined` in a filter is an error, not "skip this"

Prisma drops a filter key whose value is `undefined`, so an unset variable
quietly widens the query. cosmo refuses it with a `CosmoError` naming the path
(`where.authorId`). Build an optional condition by leaving the key out:

```ts
declare const authorId: number | undefined;
await client.post.findMany({
  where: authorId === undefined ? {} : { authorId },
});
```

### Operator names

| Prisma                                              | cosmo                                                                                                                                                                                                                                   |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `equals`, `not`                                     | `eq`, `neq` (`NOT: { … }` negates a whole operator object)                                                                                                                                                                              |
| `lt` / `lte` / `gt` / `gte` on a string             | same, compared under the column's collation (the order `orderBy` gives it)                                                                                                                                                              |
| `equals` + `mode: 'insensitive'`                    | `iEq: x` — `ilike` over the escaped value, so `%` and `_` in `x` are characters (a login by email); `NOT: { iEq: x }` negates it                                                                                                        |
| `contains` + `mode: 'insensitive'`                  | `iContains: x` (and `iStartsWith`, `iEndsWith`) — escaped like Prisma's, so a `%` in `x` is a character; `iLike` takes a pattern and must never get request text                                                                        |
| `has`, `hasEvery`, `hasSome`, `isEmpty` (lists)     | `contains: [x]`, `contains: [...]`, `overlap: [...]`, `length: { eq: 0 }`                                                                                                                                                               |
| `path: ['a', 'b'], equals: 1` (JSON)                | `{ as: 'object', where: { filter: { key: 'a', condition: … } } }`, typed from the column's declared shape                                                                                                                               |
| `is` / `isNot` on a to-one relation                 | nest the filter directly; `null` tests absence                                                                                                                                                                                          |
| `some` / `every` / `none`                           | same, except that a related row whose condition is `NULL` counts against `every` (Prisma counts it as satisfying)                                                                                                                       |
| (no equivalent)                                     | `Comments: { _count: { gte: 3 } }` filters by how many related rows match — a number, the number operators, an inner `where`; `_avg` / `_sum` / `_min` / `_max` filter by what they add up to                                           |
| `AND` / `OR` / `NOT`                                | same semantics, `{}` is true: `OR: []` matches nothing, `NOT: {}` matches nothing; `AND`/`OR` take one object or an array, `NOT` one object                                                                                             |
| `prisma.post.fields.publishedAt` (field references) | `{ $ref: 'publishedAt' }` — plain data, also through to-one relations (`'Post.publishedAt'`), the enclosing row with `$outer` / `$root`, with `nullsEqual` for null-safe equality ([column references](../column-references/README.md)) |

```ts
await client.post.findMany({
  where: {
    tags: { contains: ['postgres'] }, // Prisma: has
    title: { iContains: 'cosmo' }, // Prisma: contains + mode: 'insensitive'
    meta: {
      as: 'object',
      where: { filter: { key: 'readingMinutes', condition: { gte: 3 } } },
    },
    Author: { name: { neq: 'Bot' } }, // Prisma: Author: { is: { name: { not: 'Bot' } } }
    Comments: { none: { body: { contains: 'spam' } } },
    updatedAt: { gt: { $ref: 'publishedAt' } }, // Prisma: { gt: prisma.post.fields.publishedAt }
  },
});
```

### Filtering by a relation's count or aggregate

Prisma can test that related rows exist (`some`) or do not (`none`); it cannot
say "at least three". cosmo's relation filter takes `_count`: a number for
exactly that many, the number operators otherwise, and an inner `where` to count
only the rows that match it.

```ts
await client.post.findMany({
  where: {
    Comments: { _count: { gte: 3, where: { body: { contains: '?' } } } },
  },
});
await client.author.findMany({ where: { Posts: { _count: 0 } } }); // no posts at all
// @ts-expect-error a count is never null
client.post.findMany({ where: { Comments: { _count: { isNull: true } } } });
```

Beside `_count`, a list relation takes `_avg` and `_sum` (numeric columns) and
`_min` and `_max` (any column Postgres can order: numbers, strings, dates,
enums, intervals, times). Each maps a related column to that column's own
operators, compared with the aggregate of the related rows; the same object
takes a `where` and the soft-delete flags to pick which rows are aggregated
([the spec](../../specs/relation-aggregates.md)).

```ts
// Posts whose exclamatory comments average 200+ characters.
await client.post.findMany({
  where: {
    Comments: {
      _avg: { bodyLength: { gte: 200, where: { body: { contains: '!' } } } },
    },
  },
});
// Authors who have not published since the start of the year.
await client.author.findMany({
  where: { Posts: { _max: { publishedAt: { lt: new Date('2026-01-01') } } } },
});
// @ts-expect-error `_avg` needs a numeric column
client.post.findMany({ where: { Comments: { _avg: { body: { gt: 1 } } } } });
```

An aggregate over no rows is `NULL`, as in SQL and as `aggregate()` returns it —
`_sum` too, not `0`. A comparison with `NULL` matches nothing, so an author with
no posts is in neither `P` nor `NOT: P`. `isNull: true` finds them
(`_max: { publishedAt: { isNull: true } }` is "never published"), and a
comparison that should keep them says so:

```ts
// Authors whose comments total under 3,000 characters, or who never commented.
await client.author.findMany({
  where: {
    OR: [
      { Comments: { _sum: { bodyLength: { lt: 3000 } } } },
      { Comments: { none: {} } },
    ],
  },
});
```

A plain numeric average compares as a float, so prefer `gte` / `lte` to equality
on `_avg`.

### Ordering is one object

`orderBy` takes an object; its key order is the sort order. There is no array
form. Sorting on a to-one relation nests; `_count` sorts a list relation by its
count, and `_avg` / `_sum` / `_min` / `_max` by an aggregate of one column. An
author with no posts has a `NULL` aggregate, which Postgres sorts first under
`desc`: say `nulls: 'last'`.

```ts
await client.post.findMany({
  orderBy: {
    publishedAt: { dir: 'desc', nulls: 'last' },
    Author: { name: 'asc' },
  },
});
await client.author.findMany({ orderBy: { Posts: { _count: 'desc' } } });
// Most recently published authors first, the unpublished last.
await client.author.findMany({
  orderBy: {
    Posts: { _max: { publishedAt: { dir: 'desc', nulls: 'last' } } },
  },
});
```

### Pagination

Offset pagination is `page`/`pageSize` — or `offset`/`pageSize` for a start that
is not a page boundary — not `take`/`skip`. `take`/`skip` exist only next to
`cursor`, where `orderBy` is required; the cursor is a unique selector, not a
filter.

```ts
const second = await client.post.findMany({
  page: 2,
  pageSize: 20,
  orderBy: { id: 'asc' },
});
const after = await client.post.findMany({
  cursor: { id: 42 },
  take: 20,
  // Exclude the cursor row, as in Prisma. If that row has since been
  // soft-deleted or no longer matches `where`, nothing is skipped.
  skip: 1,
  orderBy: { id: 'asc' },
});
second.length + after.length;

// @ts-expect-error `take` without `cursor`
client.post.findMany({ take: 20 });

// groupBy pages the same way — Prisma's groupBy `take`/`skip`. Groups have no
// row identity, so there is no cursor form.
const topAuthors = await client.post.groupBy({
  by: ['authorId'],
  _count: true,
  orderBy: { _count: { authorId: 'desc' } },
  page: 1,
  pageSize: 10,
});
topAuthors[0]?._count;
```

A `findMany` is awaited as a plain array. Add `subscribe: true` and it becomes a
[live](../live-queries/README.md), page-navigable result object instead.

### `select` vs `include`, `omit`, `_count`

These behave as in Prisma: `select` is exclusive with `include`/`omit`; `_count`
counts list relations, optionally filtered. Two additions are never in a default
read and must be selected explicitly: custom columns, and columns tagged
[`Hidden`](../hidden-columns.md) — cosmo's answer to Prisma's client-level
`omit`.

Beside `_count`, `select` and `include` take `_avg`, `_sum`, `_min` and `_max`
of a list relation's columns — the values the filters above compare. Each column
is `true` or picks its rows with a `where` and the soft-delete flags. Every
value is nullable: a relation with no rows (or no values) aggregates to `null`,
`_sum` included.

```ts
const authors = await client.author.findMany({
  include: {
    _count: { select: { Posts: true } },
    _max: { select: { Posts: { publishedAt: true } } },
    _avg: {
      select: {
        Comments: { bodyLength: { where: { body: { contains: '!' } } } },
      },
    },
  },
});
const latest: Date | null = authors[0]._max.Posts.publishedAt;
const average: number | null = authors[0]._avg.Comments.bodyLength;
client.author.findMany({
  // @ts-expect-error no `true` shorthand: name the columns
  include: { _max: true },
});
```
