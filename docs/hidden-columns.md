# Hidden columns

Some columns should never ride along by accident: a password hash, an API
secret, an internal note. The usual defence is discipline — every read of that
model spells out a `select`, forever — and the one place someone forgets is the
place the value lands in a log, a JSON response or a cache.

Tag the column `Hidden<…>` and the default projection stops carrying it. It is
still a first-class column: it filters, it sorts, it aggregates, you write it on
create and update, and a query that names it in `select` gets it. What changes
is the default: nothing reads it unless it was asked for. This guide follows the
blog example's `Author`; the contract is
[`specs/hidden-columns.md`](../specs/hidden-columns.md).

## Declaring one

The column is an ordinary column in the database. `pull` emits it as it finds
it; the entry file redeclares it with the tag.

```sql
ALTER TABLE authors ADD COLUMN password_hash text;
```

<!-- docs-check: skip -->

```ts
import type { Hidden, Nullable } from 'cosmo';
import type { AuthorsBase } from './models.base.ts';

export interface Author extends AuthorsBase {
  passwordHash: Nullable<Hidden<string>>;
}
```

Two details worth getting right the first time:

- **Nullability composes either way.** `Nullable<Hidden<string>>` and
  `Hidden<Nullable<string>>` are the same column — tagging keeps the null arm
  outside the intersection, so the order you write the tags in never decides
  whether a column is nullable. (`pull` emits `Nullable` innermost; entry files
  usually read better with it outermost.)
- **The tag composes.** `Hidden` says nothing about the column's family, so it
  stacks: `Hidden<Unique<string>>` is still the unique the lookups use,
  `Hidden<Json<Secrets>>` still drives the JSON operators from its shape,
  `Nullable<Hidden<Date>>` still filters with the date operators.

`generate` rejects the tag where it would be a no-op or a hazard: on a
primary-key column (row identity has to ride every projection — the live cursor
surface and app resolvers read it), and on a `Custom`, `CustomSql`, `TsVector`
column or a relation, all of which are already out of every default read.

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

## What a read carries

A default read has no such property — not at runtime, and not in the type, which
is what keeps it honest:

```ts
const author = await client.author.findOne({ where: { id: 1 } });
// @ts-expect-error no default projection reads a hidden column
author?.passwordHash;
```

That covers every surface built on the default row: `findMany`, `findOne`,
`$raw`, streams, the rows `create` / `update` / `delete` / `upsert` return, and
a relation included with `include: { Posts: true }`. `omit` narrows the default
row further, so a hidden column is out of those rows too.

Naming it in `select` is the way to it, at the root or through a relation:

```ts
const credentials = await client.author.findOne({
  where: { email: 'ada@example.blog' },
  select: { name: true, passwordHash: true },
});
const hash: string | null | undefined = credentials?.passwordHash;

const withOwner = await client.post.findMany({
  select: { slug: true, Author: { select: { passwordHash: true } } },
});
```

## Everything else is unchanged

Filters, ordering, aggregates and writes treat the column like any other — the
tag is about projection, not access:

```ts
await client.author.update({
  where: { email: 'ada@example.blog' },
  data: { passwordHash: 'argon2id$stub' },
});
const unset = await client.author.count({
  where: { passwordHash: { isNull: true } },
});
const ordered = await client.author.findMany({
  where: { passwordHash: { startsWith: 'argon2id$' } },
  orderBy: { passwordHash: 'asc' },
  select: { id: true },
});
```

A non-nullable hidden column is still a required column on create — cosmo hides
it from reads, it does not fill it in:

```ts
await client.author.create({
  data: { email: 'grace@example.blog', name: 'Grace', passwordHash: 'stub' },
});
```

## Live queries

A subscription reads what its statement reads. Since a default projection never
touches a hidden column, that column is not in the statement's dependency
footprint: a transaction that changes only hidden columns does not mark the
subscription and does not refresh it. Selecting the column puts it back in the
read set, and a subscription that does so refreshes on its changes like any
other.

```ts
const sub = client.author.findMany({
  orderBy: { id: 'asc' },
  subscribe: true,
});
sub.on('data', (page) => {
  // rows without the hidden column; a password rotation elsewhere in the
  // table will not wake this subscription
  page.data.length;
});
sub.destroy();
```

## When to reach for something else

- **A column only some callers may read.** `Hidden` is a schema-level default,
  not authorization: any caller that writes `select` reaches the column. Keep
  the privilege check where it belongs — in the code that decides to ask.
- **A column no application code should touch.** Leave it out of the entry model
  entirely; a column the entry does not declare is not part of the client's
  surface at all.
- **A computed value you want on demand.** That is a `Custom` / `CustomSql`
  column ([custom columns](custom-columns/README.md)) — opt-in for the same
  reason, but computed rather than stored.
