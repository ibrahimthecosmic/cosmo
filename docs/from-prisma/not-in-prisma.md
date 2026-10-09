# Coming from Prisma: Not in Prisma

Part of [Coming from Prisma](README.md).

## Transactions

The three forms exist: callback, batch (a tuple of not-yet-awaited queries), and
manual (`$commit`/`$rollback`/`$savepoint`). Isolation levels are the SQL
spellings in lowercase, and `read uncommitted` is not offered because Postgres
does not implement it.

```ts
const [count, first] = await client.$transaction([
  client.comment.count({ where: { postId: 1 } }),
  client.post.findOne({ where: { id: 1 } }),
], { isolationLevel: 'repeatable read' });
count;
first?.slug;
```

Queries are lazy: constructing `client.comment.count(…)` runs nothing until it
is awaited or adopted by a batch. A fire-and-forget mutation without `await`
therefore never executes.

## Not in cosmo

- Generated migrations: `cosmo migrate` applies SQL you wrote; nothing is diffed
  from the models, and there are no down migrations.
- `findUnique`, `findFirst`, `*OrThrow` variants (use `findOne`).
- `$extends`, middleware, `$use` (query rewriting). Logging is the read-only
  `onQuery` hook ([observability](../observability/README.md)).
- `createManyAndReturn`, `updateManyAndReturn` (use `stream: true`).
- Relation mode / emulated foreign keys; cosmo derives relations from real
  foreign keys.
- Array `orderBy`, `take`/`skip` without a cursor, `cursor` as a filter.
- Implicit batching of same-tick `findUnique` calls (see above).

## Not in Prisma

- [Live queries](../live-queries/README.md) on any read, with page navigation.
- [Translated columns](../i18n.md) with fallback chains.
- [Soft delete](../soft-delete.md) as a first-class verb set.
- [Custom columns](../custom-columns/README.md): batched app resolvers and SQL
  expressions.
- [Column references](../column-references/README.md) that reach through to-one
  relations (`{ $ref: 'Post.Author.createdAt' }`) and correlate a relation
  filter or an include with the row around it (`{ $outer: 'authorId' }`,
  `{ $root: … }`), and write one column from another in update data
  (`{ publishedAt: { $ref: 'createdAt' } }`) — Prisma's field references compare
  fields of the same model, in filters only.
- Row locks: `lock` on reads inside a transaction (`FOR UPDATE` / `SHARE`,
  `skipLocked`, `nowait`) and a claim form on `updateMany` / `deleteMany`
  (`limit`, `orderBy`, `lock`) — see [Transactions](../transactions/README.md).
- Typed PostGIS, ranges, full-text search, views and materialized views,
  partition pruning; see [`specs/`](../../specs/README.md).

```ts
await client.$disconnect();
```
