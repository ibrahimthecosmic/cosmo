# cosmo for coding agents

Read this first, then open **one** guide file for the question at hand (each is
about 3k tokens), not a whole directory.

cosmo is a type-first Postgres ORM for TypeScript (Node ≥ 26, Deno, Bun). The
database is the source of truth: SQL migrations → `cosmo pull` (generated base
interfaces) → your entry file (model names, what the database cannot know) →
`cosmo generate` (the artifact the client runs on).

## The files of a cosmo project

- `cosmo.json`, `migrations/*.sql` — yours: the paths and the schema, as SQL.
- `src/models.ts` — yours, the entry file: model names, relations' public names,
  the tags the database cannot know.
- `src/models.base.ts` — `cosmo pull` writes it. Never edit it; grep it for the
  one interface you need (`interface PostsBase`).
- `*.meta.json`, `cosmo.metadata.json` — generated machine data. Do not read
  them.
- `node_modules/cosmo/` — read `docs/` only; the guides answer what `src/` and
  `dist/` would.

## Changing the schema

```sh
pnpm exec cosmo migrate new add_likes   # writes migrations/<timestamp>_add_likes.sql
# write the SQL in it, then:
pnpm exec cosmo migrate                 # applies it, then pulls: models.base.ts follows
# in src/models.ts: `export interface Like extends LikesBase {}` and a Models entry
pnpm exec cosmo generate                # the artifact the client reads
pnpm exec cosmo subscription-setup      # live queries: publishes the new table
pnpm exec cosmo subscription-setup --check  # exit 1: not ready for them
pnpm exec cosmo generate --check        # CI: fails when the artifact is stale
```

Run the CLI as `pnpm exec cosmo` (or a package.json script), never `npx cosmo`:
without a local install it fetches an unrelated npm package.
`cosmo <command> --help` prints one command's usage. The loop in full:
[migrations](migrations/loop.md).

## The client in one screen

```ts
import process from 'node:process';
import {
  createClient,
  ForeignKeyError,
  NotFoundError,
  UniqueViolationError,
} from 'cosmo';
import { metadata, type Models } from './cosmo.metadata.ts';
import { custom } from './custom.ts';

const db = createClient<Models, { langs: 'en' | 'bn'; defaultLang: 'en' }>({
  connection: process.env.DATABASE_URL!,
  metadata,
  custom, // the entry file's `Custom` column resolvers, if any
  defaultLang: 'en',
});

// Reads. `findOne` takes any filter, unique or not.
const post = await db.post.findOne({ where: { slug: 'hello' } });
const recent = await db.post.findMany({
  where: { publishedAt: { isNull: false }, title: { iContains: 'cosmo' } },
  // One object; its key order is the sort order.
  orderBy: { publishedAt: 'desc', id: 'desc' },
  // A token needs the order's keys: select them.
  select: {
    id: true,
    slug: true,
    publishedAt: true,
    Author: { select: { name: true } },
  },
  pageSize: 20,
});
const counted = await db.author.findMany({
  include: { _count: { select: { Posts: true } } },
  orderBy: { Posts: { _count: 'desc' } }, // by a count
  pageSize: 5, // the top 5 (`page` defaults to 1)
});

// Keyset pages: hand out the token, take it back.
const end = recent[recent.length - 1];
const token = db.post.cursorOf({ publishedAt: end.publishedAt, id: end.id });
const next = await db.post.findMany({
  cursor: { after: token },
  take: 20,
  orderBy: { publishedAt: 'desc' },
});

// Live: the same read plus `subscribe: true`; re-runs on change.
const live = db.post.findMany({
  include: { _count: { select: { Comments: true } } },
  orderBy: { publishedAt: 'desc' },
  pageSize: 10,
  subscribe: true,
});
// `count`: the total; `last`: false if another refresh is due.
live.on('data', ({ data, count }, last) => console.log(data, count, last));
live.destroy(); // stop; then `db.$disconnect()` to exit

// Aggregates.
const total = await db.post.count({ where: { authorId: 1 } });
const perAuthor = await db.post.groupBy({ by: ['authorId'], _count: true });

// Writes. A relation's payload nests; `connect` takes `{ where }`.
const created = await db.post.create({
  data: {
    slug: 'nested',
    title: 'Nested',
    body: '…',
    Author: { connect: { where: { id: 1 } } },
  },
});
await db.author.update({
  where: { id: 1 },
  data: {
    Posts: { create: { data: [{ slug: 'p2', title: 'T', body: 'B' }] } },
  },
});
await db.post.update({
  where: { id: created.id },
  data: { title: 'Renamed' },
  ifVersion: created.version, // VersionConflictError if it moved; NotFoundError if gone
});
const added = await db.comment.createMany({
  data: [{ postId: created.id, authorId: 1, body: 'First' }],
  skipDuplicates: true, // insert-if-absent: `added` is 0 if it existed
});
// Bulk verbs return the row count; `where` is required.
await db.comment.deleteMany({ where: { postId: created.id } });

// A transaction: the callback commits on return, rolls back on throw.
await db.$transaction(async (tx) => {
  const author = await tx.author.findOne({ where: { id: 1 } });
  if (author === null) throw new Error('no author'); // rolls back
  await tx.post.update({ where: { id: created.id }, data: { title: 'In tx' } });
}, { retry: { attempts: 3 } });

// Errors are classes with fields, not codes.
try {
  await db.author.create({ data: { email: 'dup@example.com', name: 'D' } });
} catch (error) {
  if (error instanceof UniqueViolationError) error.props; // ['email']
  else if (error instanceof ForeignKeyError) error.kind; // 'missing' | 'referenced'
  else if (error instanceof NotFoundError) error.model;
  else throw error;
}
void post, counted, next, total, perAuthor, added;
```

## Habits from other ORMs that do not compile

Each is a compile error; the comment is cosmo's spelling.

```ts
// @ts-expect-error findFirst → findOne
void db.post.findFirst({ where: { slug: 'x' } });
// @ts-expect-error take/skip without a cursor → page / pageSize
void db.post.findMany({ take: 10, skip: 20 });
// @ts-expect-error null is not a filter value → { isNull: true }
void db.post.findMany({ where: { publishedAt: null } });
// @ts-expect-error orderBy is one object, not an array of them
void db.post.findMany({ orderBy: [{ publishedAt: 'desc' }, { id: 'desc' }] });
void db.post.findMany({
  // @ts-expect-error mode: 'insensitive' → iContains / iEq / iStartsWith
  where: { title: { contains: 'x', mode: 'insensitive' } },
});
void db.post.create({
  data: {
    slug: 's',
    title: 'T',
    body: 'B',
    // @ts-expect-error connect: { id } → connect: { where: { id } }
    Author: { connect: { id: 1 } },
  },
});
void db.author.update({
  where: { id: 1 },
  // @ts-expect-error create: [ … ] → create: { data: [ … ] }
  data: { Posts: { create: [{ slug: 'p', title: 'T', body: 'B' }] } },
});
```

A `select` held in a variable needs `as const`, or every field types as
optional: `const pick = { id: true, title: true } as const`.

## Where to read next

- Every verb and what it returns: [querying/verbs.md](querying/verbs.md)
- Filters, `AND`/`OR`/`NOT`, relation filters:
  [querying/filters.md](querying/filters.md)
- `select` / `include` / `omit` / `_count`, a per-parent report:
  [querying/projection.md](querying/projection.md)
- Offset pages, cursors, an API page with a next token:
  [querying/pagination.md](querying/pagination.md)
- `aggregate`, `groupBy`, `having`:
  [querying/aggregates.md](querying/aggregates.md)
- Nested writes, atomic updates (`increment`):
  [querying/nested-writes.md](querying/nested-writes.md)
- Bulk writes returning rows, bulk upsert:
  [querying/bulk-writes.md](querying/bulk-writes.md)
- Error classes and what they carry: [errors/classes.md](errors/classes.md)
- Transactions, retry, isolation: [transactions/retry.md](transactions/retry.md)
- Row locks, `skipLocked`, queues:
  [transactions/row-locks.md](transactions/row-locks.md), [queues.md](queues.md)
- Live queries (`subscribe: true`):
  [live-queries/prerequisites.md](live-queries/prerequisites.md); what re-runs
  one: [live-queries/refreshes.md](live-queries/refreshes.md)
- `cosmo.json`, `pull`, the entry file:
  [schema-workflow/config.md](schema-workflow/config.md)
- Declaring relations:
  [schema-workflow/relations.md](schema-workflow/relations.md)
- Migrations: [migrations/loop.md](migrations/loop.md)
- Tests, a rollback per test: [testing/transactions.md](testing/transactions.md)
- Naming row and payload types in your code: [typing/rows.md](typing/rows.md)
- JSONB, arrays, enums, ranges, PostGIS:
  [postgres-types/README.md](postgres-types/README.md)
- Soft delete, timestamps, versions: [soft-delete.md](soft-delete.md),
  [timestamps-versions.md](timestamps-versions.md)
- Raw SQL inside a typed query: [raw-sql.md](raw-sql.md)
- Coming from Prisma, Drizzle, Kysely, TypeORM:
  [from-prisma/README.md](from-prisma/README.md),
  [from-drizzle.md](from-drizzle.md), …
- Every other guide: [README.md](README.md)

An error message names its guide file, `(docs/<file>.md)` under
`node_modules/cosmo/`: open that file, not the whole guide.
