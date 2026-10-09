# cosmo for coding agents

The map for an agent working in a project that uses cosmo. Read this first, then
open **one** guide file for the question at hand: each is about 3k tokens or
less, so open the one named for the question, not a whole directory.

cosmo is a type-first Postgres ORM for TypeScript (Node ≥ 26, Deno, Bun). The
database is the source of truth: you write SQL migrations, `cosmo pull` turns
the schema into generated base interfaces, you name the models and add what the
database cannot know in an entry file, and `cosmo generate` writes the artifact
the client runs on.

## The files of a cosmo project

- `cosmo.json`, `migrations/*.sql` — yours: the paths and the schema, as SQL.
- `src/models.ts` — yours, the entry file: model names, relations' public names,
  the tags the database cannot know.
- `src/models.base.ts` — `cosmo pull` writes it. Never edit it; grep it for one
  interface (`interface PostsBase`) rather than reading it whole.
- `*.meta.json`, `cosmo.metadata.json` — generated machine data that grows with
  the schema. Do not read them.
- `node_modules/cosmo/` — read `docs/` only. `src/` and `dist/` hold the same
  code twice, and the guides answer what the types would.

## Changing the schema

```sh
pnpm exec cosmo migrate new add_likes   # writes migrations/<timestamp>_add_likes.sql
# write the SQL in it, then:
pnpm exec cosmo migrate                 # applies it, then pulls: models.base.ts follows
# in src/models.ts: `export interface Like extends LikesBase {}` and a Models entry
pnpm exec cosmo generate                # the artifact the client reads
pnpm exec cosmo subscription-setup      # only if the app uses live queries
pnpm exec cosmo generate --check        # CI: fails when the artifact is stale
```

Run the CLI through the local install — `pnpm exec cosmo` or a package.json
script — never `npx cosmo`: without one, it fetches an unrelated npm package.
`cosmo <command> --help` prints one command's usage. The loop in full:
[schema workflow](schema-workflow/README.md) and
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
  custom, // resolvers for the entry file's `Custom` columns, when it has any
  defaultLang: 'en',
});

// Reads. `findOne` takes any filter; a unique `where` is still `findOne`.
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
  page: 1,
  pageSize: 20,
});
const counted = await db.author.findMany({
  include: { _count: { select: { Posts: true } } },
  orderBy: { Posts: { _count: 'desc' } }, // by a relation's count
});

// Keyset pages: hand out the token, take it back.
const end = recent[recent.length - 1];
const token = db.post.cursorOf({ publishedAt: end.publishedAt, id: end.id });
const next = await db.post.findMany({
  cursor: { after: token },
  take: 20,
  orderBy: { publishedAt: 'desc' },
});

// Live: the same read plus `subscribe: true`, re-emitted on change.
const live = db.post.findMany({
  include: { _count: { select: { Comments: true } } },
  orderBy: { publishedAt: 'desc' },
  pageSize: 10,
  subscribe: true,
});
live.on('data', ({ data }) => console.log(data.length));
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
  ifVersion: created.version, // optimistic lock: VersionConflictError on a miss
});
await db.comment.createMany({
  data: [{ postId: created.id, authorId: 1, body: 'First' }],
  skipDuplicates: true,
});
await db.comment.deleteMany({ where: { postId: created.id } }); // `where` required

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
void post, counted, next, total, perAuthor;
```

## Habits from other ORMs that do not compile

Each line below is refused by the compiler; the comment is cosmo's spelling.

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
- `select` / `include` / `omit` / `_count`:
  [querying/projection.md](querying/projection.md)
- Offset pages, cursors, tokens:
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
  [live-queries/prerequisites.md](live-queries/prerequisites.md)
- `cosmo.json`, `pull`, the entry file:
  [schema-workflow/config.md](schema-workflow/config.md)
- Declaring relations:
  [schema-workflow/relations.md](schema-workflow/relations.md)
- Migrations: [migrations/loop.md](migrations/loop.md)
- Tests: a database per suite, a rollback per test:
  [testing/transactions.md](testing/transactions.md)
- Naming row and payload types in your code: [typing/rows.md](typing/rows.md)
- JSONB, arrays, enums, ranges, PostGIS:
  [postgres-types/README.md](postgres-types/README.md)
- Soft delete, timestamps, versions: [soft-delete.md](soft-delete.md),
  [timestamps-versions.md](timestamps-versions.md)
- Raw SQL inside a typed query: [raw-sql.md](raw-sql.md)
- Coming from Prisma, Drizzle, Kysely, TypeORM:
  [from-prisma/README.md](from-prisma/README.md),
  [from-drizzle.md](from-drizzle.md), …
- Everything else: [README.md](README.md) — the index of every guide

An error message names the guide file that explains it — `(docs/<file>.md)` —
under `node_modules/cosmo/`: open that file, not the whole guide.
