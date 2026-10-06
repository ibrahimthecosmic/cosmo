# Soft delete

Tag one nullable timestamp column of a model with `DeletedAt` and that model
becomes soft-deletable: reads exclude deleted rows by default, `delete` sets the
timestamp instead of removing the row, and `restore` clears it. On every other
model the whole surface is absent, so nothing here changes until you opt in.
This guide follows the blog example's `Post`; the contract is
[`specs/soft-delete.md`](../specs/soft-delete.md).

## Electing the column

The column must exist in the database as a nullable timestamp. `pull` emits it
as `deletedAt: Nullable<Date>`; the entry file redeclares it with the tag.
`generate` refuses the tag on anything else: a live row is one whose column
`is null`, so a NOT NULL column would read every row as deleted.

```sql
ALTER TABLE posts ADD COLUMN deleted_at timestamptz;
```

<!-- docs-check: skip -->

```ts
import type { DeletedAt } from 'cosmo';
import type { PostsBase } from './models.base.ts';

export interface Post extends PostsBase {
  deletedAt: DeletedAt<Date>; // NULL = live
}
```

One `DeletedAt` column per model. The tag builds the nullability in, so
`DeletedAt<Date>` is already `Date | null` in results.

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
```

## Reading

Every read (`findOne`, `findMany`, `count`, `aggregate`, `groupBy`) adds an
implicit `deletedAt IS NULL`. Two mutually exclusive flags override it per
query:

```ts
const live = await client.post.findMany(); // deleted rows excluded
const everything = await client.post.findMany({ withDeleted: true });
const trash = await client.post.findMany({
  onlyDeleted: true,
  orderBy: { deletedAt: 'desc' },
  select: { slug: true, deletedAt: true },
});
trash[0]?.deletedAt; // Date | null — the type is not narrowed under onlyDeleted

// @ts-expect-error the two flags are mutually exclusive
client.post.findMany({ withDeleted: true, onlyDeleted: true });
// @ts-expect-error Author has no DeletedAt column, so the flag is rejected
client.author.findMany({ withDeleted: true });
```

The flags exist inside nested reads too, and on a filtered relation `_count`:

```ts
const ada = await client.author.findOne({
  where: { email: 'ada@example.blog' },
  include: {
    Posts: { onlyDeleted: true, select: { slug: true } },
    _count: { select: { Posts: { where: {}, withDeleted: true } } },
  },
});
ada?.Posts.length; // deleted posts only
ada?._count.Posts; // live + deleted
```

A to-one relation to a soft-deletable model reads `null` when its row is
deleted, whatever the foreign key says, so its type is `| null` — the compiler
asks for the check before you read through it. `withDeleted: true` on the
relation reads the row whatever its state, and drops the `null`:

```ts
const comments = await client.comment.findMany({ include: { Post: true } });
comments[0]?.Post?.title; // null when the post is soft-deleted
const withPosts = await client.comment.findMany({
  include: { Post: { withDeleted: true } },
});
withPosts[0]?.Post.title; // the post, deleted or not
```

`deletedAt` stays an ordinary column for `select`, `where` and `orderBy`. An
explicit `where: { deletedAt: … }` composes with the implicit filter rather than
replacing it, so a query about deletion time needs `onlyDeleted: true` next to
it:

```ts
const purgeable = await client.post.findMany({
  onlyDeleted: true,
  where: { deletedAt: { lt: new Date('2026-01-01') } },
});
```

## Deleting

```ts
// Soft: SET deleted_at = now(). Resolves the row like any singular mutation.
const archived = await client.post.delete({ where: { slug: 'hello-cosmo' } });
archived.deletedAt; // Date | null, now set

// Hard: a real DELETE (translation rows and comments follow the FK cascades).
await client.post.delete({ where: { slug: 'drafts-are-fine' }, force: true });

// Purge: hard-delete rows that are already soft-deleted.
const purged: number = await client.post.deleteMany({
  where: { deletedAt: { lt: new Date('2026-01-01') } },
  onlyDeleted: true,
  force: true,
});

// @ts-expect-error `force` only exists on soft-deletable models
client.author.delete({ where: { id: 1 }, force: true });
```

Without flags, `delete`/`deleteMany` address live rows only, and the singular
form reports not-found when its row is already deleted. `withDeleted` /
`onlyDeleted` re-scope which rows a delete addresses (re-deleting a deleted row
is a timestamp no-op). `force: true` alone hard-deletes live rows; `force: true`
plus `withDeleted: true` hard-deletes all rows.

## Restoring

`restore` and `restoreMany` mirror the singular/bulk split of every mutation and
exist only on soft-deletable models. They address deleted rows only; restoring a
live row is a not-found. The blog's slug is unique among live posts only (see
[Uniqueness](#uniqueness-and-cascades)), so a restore finds the row's key first:

```ts
const [gone] = await client.post.findMany({
  onlyDeleted: true,
  where: { slug: 'hello-cosmo' },
  select: { id: true },
});
const back = await client.post.restore({
  where: { id: gone!.id },
  select: { id: true, title: true },
});
back.title;

const restored: number = await client.post.restoreMany({
  where: { authorId: 1 },
});

// @ts-expect-error absent on models without DeletedAt
client.author.restore;
```

## Updates and upserts

Soft-deleted rows are invisible to `update`, `updateMany` and `upsert` by
default. `withDeleted: true` opts in, for example to fix data on archived rows.
For `upsert` the flag decides the branch: without it a deleted row looks missing
and the `create` branch runs.

```ts
await client.post.updateMany({
  where: { tags: { contains: ['legacy'] } },
  withDeleted: true,
  data: { tags: { remove: 'legacy' } },
});
```

`deletedAt` is never writable through `data`: rows are born live, and the
delete/restore verbs own every transition.

```ts
// @ts-expect-error not part of the payload
client.post.update({ where: { id: 1 }, data: { deletedAt: null } });
```

## Uniqueness and cascades

Uniqueness means **among live rows**. Declare unique constraints as partial
indexes so a deleted row's slug is reusable at once:

```sql
CREATE UNIQUE INDEX posts_slug_live ON posts (slug) WHERE deleted_at IS NULL;
```

`cosmo pull` reads such an index — a partial unique whose predicate is exactly
`<column> IS NULL` — as a `Unique` column, so `update`, `upsert` and `connect`
take it as a selector, and `cosmo generate` records it as unique among live rows
(when the predicate's column is the model's `DeletedAt`; on any other column its
key repeats among the other rows, so `generate` leaves it out of the artifact
and says so — tag the column `DeletedAt` if it is your soft delete). Among
deleted rows the key may repeat, so a singular write that reaches them through
it — with `withDeleted` or `onlyDeleted`, or a `restore` — is refused before any
SQL runs: address that row by its primary key, found with `findOne` first. A
bulk upsert (`createMany({ onConflict: { target: 'slug', … } })`) on it
conflicts with the live row alone.

The flip side is documented rather than typed: restoring a row whose slug a live
row has since taken fails with the database's unique-violation error.

There is **no cascade**. Soft-deleting a post leaves its comments live and
reachable; if that is wrong for your model, tag `Comment` too, or filter through
the relation. Likewise `connect` targets live rows only: connecting to a deleted
row is a runtime not-found, and restoring first is the fix.

## Live queries

A soft delete is an `UPDATE`, a restore is another; both invalidate
subscriptions like any write. A live query without flags therefore drops the row
on delete and shows it again on restore, with no special handling.

```ts
await client.$disconnect();
```
