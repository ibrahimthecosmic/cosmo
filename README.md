# cosmo

A type‑first, Postgres‑native ORM for **TypeScript**, running on both **Node.js
and Deno**. The API is deliberately close to [Prisma](https://www.prisma.io/) —
`findMany`, `where`, `select`, `include`, `create`, nested writes — but the
schema is the TypeScript `interface`s you already write (no DSL, no codegen step
for the types), and it treats a set of features Prisma doesn't cover natively as
first‑class:

- **🌐 Built‑in I18n** — translatable columns with per‑language values and
  fallback chains.
- **🗺️ PostGIS** — geometry/geography columns, spatial filtering and distance
  ordering.
- **🗑️ Soft deletion** — `DeletedAt` semantics with automatic exclusion,
  `withDeleted` / `onlyDeleted` / `restore`.
- **📦 Partitioned tables** — partition‑aware querying with opt‑in pruning
  enforcement.
- **👁️ Views & materialized views** — registered as read‑only models.
- **🔍 Full‑text search**, **ranges**, **enums**, **typed JSONB** — modeled in
  the type system, not bolted on.
- **🔔 Live queries** — `subscribe: true` turns any query into a subscription;
  paginated results are first‑class objects with `next()` / `prev()`.

> **Status: implementation phase.** The type layer (`src/types/`) is complete
> and regression‑tested; the specs (`specs/`) define the semantics. The runtime
> query builder and the model‑generating CLI are being built now.

## Schema as plain TypeScript

A model is an `interface`; column semantics are branded type tags:

```ts
interface User {
  id: PKey<Auto<Numeric<number>>>;
  name: string;
  email: Unique<string>;
  tags: ScalarList<string>; // text[]
  settings: Json<{ theme: string; notifications: boolean }>; // typed JSONB
  createdAt: Auto<Date>;
  deletedAt: DeletedAt<Nullable<Date>>;

  Profile: HasOne<Nullable<Profile>, 'User'>;
  Articles: HasMany<Article, 'User'>;
}
```

## Querying

```ts
import { createClient } from 'cosmo';

const client = createClient<Models>({ connection: DATABASE_URL });

// Nested relational filter + typed include — inferred end to end
const video = await client.video.findOne({
  where: { Author: { Profile: { bio: { contains: 'hello' } } } },
  include: { Author: { select: { email: true } } },
});
video?.Author?.email; // string

// findMany returns a live, paginated result object
const page = client.article.findMany({
  where: { tags: { overlap: ['postgres'] } },
  orderBy: { createdAt: 'desc' },
  pageSize: 20,
});
page.next();

// Live query
const sub = client.comment.findMany({
  where: { articleId: 1 },
  subscribe: true,
});
sub.on('data', ({ data, count }) => {/* … */});
```

Aggregates, `groupBy`, cursor pagination, nested writes, atomic updates,
transactions with savepoints, and raw `$execute` round out the surface — see
[`specs/`](specs/README.md) for every feature's contract.

## Install (from GitHub — not published to npm)

```sh
pnpm add 'cosmo@github:ibrahimthecosmic/cosmo'   # or npm/yarn
```

The `prepare` script compiles `dist/` at install time, so git installs work
directly on Node. Deno projects use the same `package.json` dependency (Deno
resolves `node_modules`), or import the TypeScript source in
`node_modules/cosmo/src/mod.ts` directly.

## CLI

For now the CLI only generates models by introspecting an existing database:

```sh
# Node
npx cosmo generate --url postgres://… --out models.ts

# Deno
deno run -A node_modules/cosmo/src/cli/main.ts generate --out models.ts
```

It reads tables, views, materialized views, partitions, primary/foreign keys,
enums, and domains, and emits tagged model interfaces.

## Repository layout

```
cosmo/
├── src/
│   ├── mod.ts       # public entry point
│   ├── types/       # the type layer (complete)
│   ├── client/      # runtime query builder (in progress)
│   ├── cli/         # `cosmo generate` — DB introspection → models
│   └── runtime/     # Node/Deno adapters (env, args)
├── specs/           # per-feature contracts; README.md = roadmap
├── tests/           # type-level regression suite + fixtures
└── CLAUDE.md        # working guide: toolchain, conventions, module map
```

The driver is our fork of
[postgres.js](https://github.com/ibrahimthecosmic/postgres), which adds
transaction‑level logical replication events (`sql.subscribe('transaction')`)
that power live queries.
