# Querying and writing: Aggregates and groupBy

Part of [Querying and writing](README.md).

## Aggregates and `groupBy`

`aggregate()` takes `_count`/`_avg`/`_sum`/`_min`/`_max` field pickers and
returns one row. An empty table nulls every aggregate except `_count`:

```ts
const totals = await client.post.aggregate({
  _count: true,
  _avg: { version: true },
  _max: { publishedAt: true },
});
totals._avg.version; // number | null — null over an empty table
totals._max.publishedAt; // Date | null
// @ts-expect-error `_avg` needs a numeric column
client.post.aggregate({ _avg: { title: true } });
```

`groupBy` reuses the same field pickers plus `by` (non-empty) and `having`. A
group is never empty, so its aggregate results are non-null (unless the column
itself is nullable):

```ts
const perAuthor = await client.post.groupBy({
  by: ['authorId'],
  _count: true,
  _max: { publishedAt: true },
  having: {
    _count: { _all: { gt: 5 } },
    _max: { publishedAt: { gt: new Date('2026-01-01') } },
  },
  orderBy: { _count: { authorId: 'desc' } },
  page: 1,
  pageSize: 10,
});
for (const group of perAuthor) {
  group._max.publishedAt; // Date — a group always has rows
}
```

`having` only accepts aggregate blocks and plain conditions on the columns
listed in `by` — the SQL rule, enforced at compile time:

```ts
// @ts-expect-error `title` is not a `by` column
client.post.groupBy({ by: ['authorId'], having: { title: { contains: 'x' } } });
```
