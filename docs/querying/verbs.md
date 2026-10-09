# Querying and writing: The client and its verbs

Part of [Querying and writing](README.md).

## The client and its verbs

`client.<model>` exposes one method per verb. Every read is lazy: building the
call runs nothing until it is awaited (or adopted by a `$transaction` batch).

| Verb         | Shape                                     | Returns                                        |
| ------------ | ----------------------------------------- | ---------------------------------------------- |
| `findOne`    | `{ where?, orderBy?, … }`                 | `Result \| null`                               |
| `findMany`   | `{ where?, orderBy?, … }`                 | `Result[]` (or a paginated/live surface below) |
| `count`      | `{ where? }`                              | `number`                                       |
| `aggregate`  | `{ _count?, _avg?, _sum?, _min?, _max? }` | one row of the requested aggregates            |
| `groupBy`    | `{ by, having?, … }`                      | one row per group                              |
| `create`     | `{ data }`                                | the created row                                |
| `createMany` | `{ data: [] }`                            | affected-row `number` (or a stream, below)     |
| `update`     | `{ where, data }`                         | the updated row                                |
| `updateMany` | `{ where, data }`                         | affected-row `number` (or a stream)            |
| `upsert`     | `{ where, update, create }`               | the settled row                                |
| `delete`     | `{ where }`                               | the deleted row                                |
| `deleteMany` | `{ where }`                               | affected-row `number` (or a stream)            |

`findOne` is the only point read — there is no `findFirst`/`findUnique` split.
It takes any `where`, not just a unique one:

```ts
const bySlug = await client.post.findOne({ where: { slug: 'hello-cosmo' } });
const newest = await client.post.findOne({
  where: { publishedAt: { isNull: false } },
  orderBy: { publishedAt: 'desc' },
});
bySlug?.title;
newest?.slug;
```

Bulk `updateMany`/`deleteMany` require `where` — touching every row is the
explicit `where: {}`, never an omission:

```ts
const touched: number = await client.comment.updateMany({
  where: { body: { contains: 'spam' } },
  data: { body: '[removed]' },
});
// @ts-expect-error `where` is required on a bulk mutation
client.comment.deleteMany({});
```

The same goes for a value you meant to set and didn't. An `undefined` anywhere
in a filter is refused, naming its path, instead of being dropped: dropping it
would turn the ordinary request-handler shape below into "every comment". Leave
the key out, or write `{}`, when no condition is what you mean. `where` itself
stays optional (`findMany({ where: undefined })` reads everything), and an
`undefined` member of `data` still means "leave this column alone".

```ts
declare const authorId: number | undefined; // from a query string
// cosmo: comment: `where.authorId` is undefined — a filter refuses an
// undefined value instead of dropping the condition, which would match
// every row
await client.comment.deleteMany({ where: { authorId } }).catch(() => {});
// Say which you mean:
if (authorId !== undefined) {
  await client.comment.deleteMany({ where: { authorId } });
}
```

`update`, `delete` and `upsert` address exactly one row: `where` is a
`UniqueWhere` — the full primary key, a `Unique` column, or every column of one
compound unique group, spelled flat and plain (no operators). A `where` that
doesn't identify a unique row is a compile error, and a stale one — a unique the
database has since lost — fails at runtime rather than silently touching more
than one row.

```ts
await client.post.update({
  where: { slug: 'hello-cosmo' },
  data: { tags: ['orm'] },
});
// @ts-expect-error `authorId` is not a unique column
client.post.update({ where: { authorId: 1 }, data: {} });
```

`create` returns the row `Promise<Result>` — not `null` — because it always
succeeds or throws; `update`/`delete`/`upsert` likewise throw `NotFoundError`
when their `where` matches nothing ([errors](../errors/README.md)).
