# Querying and writing: Projection: select, include, omit, _count

Part of [Querying and writing](README.md).

## Projection: `select`, `include`, `omit`, `_count`

`select` picks exactly the columns and relations named; `include` starts from
the default row and adds relations on top; the two are mutually exclusive.
`omit` removes named columns from the default row. Two things are never in a
default read regardless: [custom columns](../custom-columns/README.md) and
columns tagged [`Hidden`](../hidden-columns.md) — `Author.avatarUrl` and
`Author.passwordHash` here.

```ts
const bySelect = await client.post.findOne({
  where: { id: 1 },
  select: { title: true, Author: { select: { name: true } } },
});
bySelect?.title;
// @ts-expect-error select is exclusive with include
client.post.findOne({ select: { title: true }, include: { Author: true } });

const byOmit = await client.author.findMany({ omit: { createdAt: true } });
byOmit[0].email; // everything else stays
```

A pick can be conditional. `false` leaves the key out, and a key whose value is
a `boolean` — or that a conditional spread may leave out — is optional in the
row, so the compiler asks for the check the runtime needs:

```ts
declare const withBody: boolean;
const picked = await client.post.findMany({
  select: { title: true, body: withBody },
});
picked[0].title; // string
// @ts-expect-error `body` is there only when `withBody` was true
picked[0].body.length;
picked[0].body?.length; // number | undefined

const spread = await client.post.findMany({
  include: { ...(withBody ? { Author: true } : {}) },
});
spread[0].Author?.name; // the relation is optional too
```

The same holds for `include` and `omit`, and for a wide `Select<Model>` a helper
takes as a parameter: every key it may name is optional in the row.

`_count` is a pseudo-field beside the real columns, counting a model's list
relations — `true` for every one, or
`{ select: { <relation>: true | { where } } }` per relation:

```ts
const withCounts = await client.author.findOne({
  where: { id: 1 },
  include: {
    _count: {
      select: { Posts: { where: { publishedAt: { isNull: false } } } },
    },
  },
});
withCounts?._count.Posts; // number
```

`_avg`/`_sum`/`_min`/`_max` project the same aggregates `where` can filter by,
read back as values — one block per aggregate,
`{ select: { <relation>: { <column>: true | { where } } } }`:

```ts
const withAgg = await client.author.findMany({
  include: {
    _max: { select: { Posts: { publishedAt: true } } },
    _avg: {
      select: {
        Comments: { bodyLength: { where: { body: { contains: '!' } } } },
      },
    },
  },
});
const latest: Date | null = withAgg[0]._max.Posts.publishedAt;
const average: number | null = withAgg[0]._avg.Comments.bodyLength;
// @ts-expect-error no `true` shorthand — an average needs a column
client.author.findMany({ include: { _avg: true } });
```

Every aggregate value is nullable: a relation with no matching rows aggregates
to `null` (`_sum` included — that is Postgres's answer, not `0`).

Over a soft-deletable relation, counts and aggregates take its live rows, as
every read does; `withDeleted: true` beside `where` takes the deleted ones too
([soft delete](../soft-delete.md)).

The blocks reach one relation, and so does `orderBy`. Two away — the comments on
each author's published posts — nest the count under the first relation, add it
up and sort in code. A per-author report is one statement, a row per post:

```ts
const published = { publishedAt: { isNull: false } } as const;
const authorRows = await client.author.findMany({
  select: {
    id: true,
    name: true,
    Posts: {
      where: published,
      select: { _count: { select: { Comments: true } } },
    },
    _max: { select: { Posts: { publishedAt: { where: published } } } },
  },
});
const authorStats = authorRows.map((author) => ({
  name: author.name,
  posts: author.Posts.length,
  comments: author.Posts.reduce((sum, p) => sum + p._count.Comments, 0),
  latest: author._max.Posts.publishedAt, // null: nothing published
})).sort((a, b) => b.comments - a.comments);
```

For one author, count from the far end through a relation filter:

```ts
const onOnesPosts = await client.comment.count({
  where: { Post: { authorId: 1, publishedAt: { isNull: false } } },
});
void authorStats, onOnesPosts;
```

## `orderBy`

`orderBy` is one object; key order is sort order — there is no array form.
Sorting through a to-one relation nests the same way filtering does; a list
relation sorts by `_count` or one of the four aggregate blocks. A nullable
column, a to-one hop with no row and an empty relation's aggregate are `NULL`,
which Postgres's `desc` puts **first** by default — `nulls: 'last'` is usually
what you want there. On a `NOT NULL` column the clause would change nothing, so
cosmo leaves it out of the statement: Postgres matches an index on the NULLS
placement too, and `desc nulls last` over a `NOT NULL` column would sort the
table where `desc` reads the index.

```ts
await client.post.findMany({
  orderBy: {
    publishedAt: { dir: 'desc', nulls: 'last' },
    Author: { name: 'asc' },
  },
});
await client.author.findMany({ orderBy: { Posts: { _count: 'desc' } } });
await client.author.findMany({
  orderBy: { Posts: { _max: { publishedAt: { dir: 'desc', nulls: 'last' } } } },
});
```
