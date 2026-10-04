# Timestamps and versions

Two columns most tables carry have usually been the database's problem: an
`updated_at` stamp kept by a trigger (or forgotten on one update path), and a
`version` counter for optimistic locking, guarded by hand with
`where version = $n`. Tag them with `UpdatedAt` and `Version` and cosmo owns
them: they disappear from payloads, every create and update cosmo compiles
writes them, and `Version` becomes a guard the singular verbs can fail on with a
typed error. This guide follows the blog example's `Post`; the contract is
[`specs/timestamps-versions.md`](../specs/timestamps-versions.md).

## Electing the columns

Both columns must exist in the database: a timestamp and an integer. `pull`
emits them as plain `Auto<…>` columns when they carry defaults; the entry file
redeclares them with the tags.

```sql
ALTER TABLE posts
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN version integer NOT NULL DEFAULT 1;
```

<!-- docs-check: skip -->

```ts
import type { UpdatedAt, Version } from 'cosmo';
import type { PostsBase } from './models.base.ts';

export interface Post extends PostsBase {
  updatedAt: UpdatedAt<Date>;
  version: Version<number>;
}
```

The defaults are for rows written outside cosmo. On every path cosmo compiles
its own values win: `now()` and `1` on create, `now()` and `version + 1` on
update. `generate` refuses an `UpdatedAt` on anything but a timestamp column and
a `Version` on anything but an integer column — and on a nullable one, since
`version + 1` is `NULL` on a `NULL` row and `ifVersion` would then match
nothing.

```ts
import process from 'node:process';
import { createClient, VersionConflictError } from 'cosmo';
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

## What cosmo writes

A created row is born at version 1 with a fresh stamp. Every update-kind
mutation bumps both: `update` and `updateMany`, the update branch of `upsert`,
soft `delete` and `restore` (and their bulk forms), and updates that only touch
translated columns — the model changed, so the parent row records it.

```ts
const post = await client.post.create({
  data: { authorId: 1, slug: 'versioned', title: 'v1', body: '…' },
  select: { id: true, version: true, updatedAt: true },
});
post.version; // 1
post.updatedAt; // Date

const bumped = await client.post.update({
  where: { id: post.id },
  data: { tags: { push: 'edited' } },
  select: { version: true },
});
bumped.version; // 2

await client.post.delete({ where: { id: post.id } }); // version 3
await client.post.restore({ where: { id: post.id } }); // version 4
```

Both columns stay ordinary columns for reading: select them, filter on them,
sort by them. What you cannot do is write them.

```ts
await client.post.findMany({
  where: { updatedAt: { gt: new Date('2026-01-01') } },
  orderBy: { version: 'desc' },
  select: { slug: true, version: true, updatedAt: true },
});

await client.post.create({
  // @ts-expect-error cosmo owns version
  data: { authorId: 1, slug: 'x', title: 't', body: 'b', version: 5 },
});
await client.post.update({
  where: { slug: 'x' },
  // @ts-expect-error cosmo owns updatedAt
  data: { updatedAt: new Date() },
});
```

## Optimistic locking with `ifVersion`

The singular verbs (`update`, `upsert`, `delete`, `restore`) take `ifVersion`
beside `where`. It joins the row addressing, so a row whose version moved on is
simply not matched — and because cosmo can tell "not there" from "there, but
changed" inside the same statement, the failure is a `VersionConflictError`
rather than a `NotFoundError`.

```ts
const current = await client.post.findOne({
  where: { slug: 'versioned' },
  select: { id: true, version: true, title: true },
});

try {
  await client.post.update({
    where: { id: current!.id },
    ifVersion: current!.version,
    data: { title: `${current!.title} (edited)` },
  });
} catch (error) {
  if (error instanceof VersionConflictError) {
    error.model; // 'post'
    error.verb; // 'update'
    error.expected; // the ifVersion you passed
    // reload, merge, retry — a blind retry would clobber the other writer
  } else {
    throw error;
  }
}
```

The guard follows soft-delete visibility: a soft-deleted row is invisible to
`update` without `withDeleted`, so the answer is `NotFoundError`, exactly as
without the guard. `restore` addresses deleted rows only; a live row is
not-found there too.

`upsert` uses the guard to pick its branch: no row means the create branch runs
(born at version 1, no error); a row with the expected version updates; a row
with any other version creates nothing and throws.

```ts
await client.post.upsert({
  where: { slug: 'versioned' },
  ifVersion: 5, // the edit above made it 5
  update: { title: 'v5' },
  create: { authorId: 1, slug: 'versioned', title: 'v1', body: '…' },
});
```

`ifVersion` is rejected where it cannot mean anything: on a model without a
`Version` column, and on the bulk verbs, where there is no single row to
conflict on. For a set of rows, the ordinary filter is the honest spelling and
the count says how many rows still had the version you expected.

```ts
await client.author.update({
  where: { id: 1 },
  // @ts-expect-error Author has no Version column
  ifVersion: 1,
  data: { name: 'x' },
});
await client.post.updateMany({
  where: { authorId: 1 },
  // @ts-expect-error singular verbs only
  ifVersion: 1,
  data: { tags: [] },
});

const stillFresh = await client.post.updateMany({
  where: { authorId: 1, version: 1 },
  data: { tags: { push: 'bulk' } },
}); // rows that were still at version 1
```

## What is not covered

- **Writes outside cosmo.** A raw `UPDATE` through `$execute`, or another
  application, neither stamps nor bumps. That is what a trigger is for, and the
  two compose: a trigger writing `now()` agrees with cosmo's `now()` in the same
  transaction.
- **A `createdAt` tag.** `Auto<Date>` over a `default now()` column already says
  everything there is to say.
- **Retry.** `VersionConflictError` tells the caller to reload; it is not marked
  retryable, and cosmo does not retry it.
