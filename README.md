# cosmo

[![CI](https://github.com/ibrahimthecosmic/cosmo/actions/workflows/ci.yml/badge.svg)](https://github.com/ibrahimthecosmic/cosmo/actions/workflows/ci.yml)

> **Coding agents:** read [`docs/agents.md`](docs/agents.md) — one page — before
> this file, then the one guide file it names for the task.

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
- **⚡ An invalidation‑backed read cache** — `cache.reads` holds a read's result
  until a write actually touches it, off the same index live queries use.

> **Status: v0.16.0 — feature‑complete against the specs.** The type layer, the
> runtime client (reads, mutations, transactions, streaming, read replicas,
> tenant scopes, live queries with durable replication slots and a fan‑out relay
> that matches for every instance at once — dynamic include‑table key sets
> included — runs as a failover set with priorities and failback and hands over
> on request, statement and read caches), and the schema CLI (`pull`,
> `generate`, `subscription-setup`, `migrate`, `seed`, `relay`) are implemented
> and gated at 100 % line/branch e2e coverage against a real Postgres, on Node
> and Deno alike, with every performance claim they make measured by
> [`bench/`](bench/README.md) rather than asserted. Every feature's contract
> lives in [`specs/`](specs/README.md); where the work stands in
> [`plans/implementation-state.md`](plans/implementation-state.md), and what
> changed in [`CHANGELOG.md`](CHANGELOG.md). Not on npm — install from GitHub
> (below).

## Schema as plain TypeScript

A model is an `interface`; column semantics are branded type tags:

<!-- docs-check: skip -->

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
import process from 'node:process';
import { createClient } from 'cosmo';
import { metadata, type Models } from './cosmo.metadata.ts';
import { custom } from './custom.ts';

const client = createClient<Models, { langs: 'en' | 'bn'; defaultLang: 'en' }>(
  {
    connection: process.env.DATABASE_URL!,
    metadata,
    custom, // the example schema has custom columns; without them, leave it out
    defaultLang: 'en',
  },
);

// Nested relational filter + typed include — inferred end to end
const post = await client.post.findOne({
  where: { Author: { Comments: { some: { body: { contains: 'hello' } } } } },
  include: { Author: { select: { email: true } } },
});
post?.Author?.email; // string

// findMany without `subscribe` is a plain awaitable array.
const recent = await client.post.findMany({
  where: { tags: { overlap: ['postgres'] } },
  orderBy: { createdAt: 'desc' },
  pageSize: 20,
});
recent.length;

// Add `subscribe: true` and it becomes a live, paginated result object.
const page = client.post.findMany({
  where: { tags: { overlap: ['postgres'] } },
  orderBy: { createdAt: 'desc' },
  pageSize: 20,
  subscribe: true,
});
page.next();

// Live query
const sub = client.comment.findMany({
  where: { postId: 1 },
  subscribe: true,
});
sub.on('data', ({ data, count }) => {/* … */});
// A live query that cannot stream — no publication, `wal_level` below
// `logical`, a role without REPLICATION — says so here; unlistened, cosmo
// prints the first such error and counts the rest (docs/live-queries.md).
sub.on('error', (error) => console.error(error.message));

// Shutdown: destroys subscriptions, ends the stream and the pool it created
await client.$disconnect();
```

Aggregates, `groupBy`, cursor pagination, nested writes, atomic updates,
transactions with savepoints, and raw `$execute` round out the surface — see
[Querying and writing](docs/querying/README.md) for the full read/write surface
and [`specs/`](specs/README.md) for every feature's contract.

## Guides

[`docs/`](docs/README.md) holds task-oriented guides whose snippets are
type-checked against the example schema:
[coming from Prisma](docs/from-prisma/README.md),
[from Kysely](docs/from-kysely.md),
[querying and writing](docs/querying/README.md),
[live queries](docs/live-queries/README.md), [translated columns](docs/i18n.md),
[soft delete](docs/soft-delete.md), [durable slots](docs/durable-slots.md),
[the relay](docs/relay/README.md),
[custom columns](docs/custom-columns/README.md),
[schema workflow](docs/schema-workflow/README.md),
[migrations](docs/migrations/README.md), [errors](docs/errors/README.md),
[observability](docs/observability/README.md),
[column references](docs/column-references/README.md),
[raw SQL](docs/raw-sql.md),
[opaque columns and vectors](docs/extensible-scalars/README.md),
[timestamps and versions](docs/timestamps-versions.md),
[generated columns](docs/generated-columns.md),
[hidden columns](docs/hidden-columns.md),
[streaming reads](docs/streaming-reads.md),
[transactions](docs/transactions/README.md),
[cancelling queries](docs/cancellation.md),
[validating payloads](docs/validators.md),
[seeding a database](docs/seeding.md), [read replicas](docs/read-replicas.md),
[caching reads](docs/read-cache.md),
[typing application code](docs/typing/README.md),
[testing](docs/testing/README.md),
[views and partitions](docs/views-and-partitions.md) and
[Postgres types](docs/postgres-types/README.md) (PostGIS, full-text search,
ranges, enums, JSON, arrays).

## Install (from GitHub — not published to npm)

New to cosmo? [Getting started](docs/getting-started.md) goes from an empty
directory to a live query in about sixty lines.

```sh
pnpm add 'cosmo@github:ibrahimthecosmic/cosmo#v0.16.0'
pnpm add -D typescript @types/node
```

Install with **pnpm**. npm and yarn can fetch the git dependency, but its
`prepare` script runs `pnpm run build`, so without pnpm on `PATH` the install
fails with `git dep preparation failed … pnpm: not found`. Deno's own
`deno install` cannot fetch `github:` dependencies at all (it warns
`Not implemented scheme 'github'` and carries on), so a Deno project installs
with pnpm too.

cosmo is ESM. A CommonJS project loads it too: `require('cosmo')` and
`require('cosmo/migrate')` go through Node's `require(esm)`, which works because
cosmo's module graph has no top-level await (CI requires both entries from a
`.cjs` file, so that stays true). It is tested on Node 26; Node 24 runs it as
well.

| devDependency | Why                                                                                                                                                        |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `typescript`  | `tsc` for your own checks; `cosmo generate` brings its own copy.                                                                                           |
| `@types/node` | cosmo's types name `node:` modules. TypeScript 7 needs `"types": ["node"]` below, and `deno check` with `nodeModulesDir: manual` needs it in package.json. |

A `tsconfig.json` known to work with the generated files:

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "allowImportingTsExtensions": true,
    "verbatimModuleSyntax": true,
    "strict": true,
    "noEmit": true,
    "skipLibCheck": true,
    "types": ["node"]
  },
  "include": ["src"]
}
```

**TypeScript 5.9 through 7.x** is the supported range. CI checks the type suite,
the example, declaration emit and the settings below with plain `tsc` at both
ends (5.9.3 and 7), not only with the compiler Deno bundles. **`strict` is
required** — `strictNullChecks` specifically: without it `undefined` is
assignable to everything, the overloads keyed on `stream` and `subscribe` pick
the wrong branch, and rows type as `{}`. `createClient` says so in one error
(`cosmo requires strictNullChecks (or strict) in tsconfig.json`) rather than
fifty pointing into cosmo. `exactOptionalPropertyTypes`,
`noPropertyAccessFromIndexSignature`, `skipLibCheck: false`, `declaration: true`
and bundler resolution all work.

What 1.0 will promise, and what it leaves out (message text, SQL text, the
machinery types), is [docs/compatibility.md](docs/compatibility.md).

cosmo supports **Postgres 13 or newer**: the whole suite has run on every major
from 13 to 18: CI runs it on 18 on every push, and on 13–17 weekly and for every
release tag. Live queries also need `wal_level = logical`.

Pin a tag; `main` moves. Two pnpm settings are needed in the consuming project's
`pnpm-workspace.yaml`, because cosmo and its postgres driver fork are both
git‑hosted and both build on install (verified against pnpm 11):

```yaml
blockExoticSubdeps: false # the driver fork is a git-hosted subdependency
allowBuilds:
  cosmo: true # `prepare` compiles dist/
  postgres: true # the fork regenerates its cjs/deno/cf outputs
```

The repository is private, so pnpm cannot take the codeload tarball path it uses
for public git dependencies — it sends no credentials to that URL — and clones
with git instead, over SSH by default. Your git therefore needs access to the
repo: an SSH key, or GitHub routed over HTTPS with a token, which works the same
on a developer machine as it does in CI (the `example` job in
[`.github/workflows/ci.yml`](.github/workflows/ci.yml) shows the three
`insteadOf` rewrites). Committing a prebuilt `dist/` would not change this: the
clone follows from the repo being private, not from the `prepare` script.

The `prepare` script compiles `dist/` at install time, so git installs work
directly on Node (≥ 26). Deno projects use the same `package.json` dependency
with `"nodeModulesDir": "manual"` (Deno resolves `node_modules`) and import
`cosmo` as usual, or import the TypeScript source at
`node_modules/cosmo/src/mod.ts` directly.

The artifact `cosmo generate` writes imports its data as a JSON module
(`with { type: 'json' }`), which `tsc` accepts when `module` is `nodenext` (or
`node18`/`node20`), `esnext` with bundler resolution, or `preserve` — `es2022`
and older reject import attributes (TS2823). `deno check` needs nothing.

A complete consumer — schema, generated files, and a script that runs unchanged
on Node and Deno — lives in [`examples/blog/`](examples/blog/README.md).

## CLI

Six commands, driven by flags or a `cosmo.json` (`specs/cli.md`,
`specs/migrations.md`, `specs/seeding.md`). Run them through the local install —
`pnpm exec cosmo`, or a package.json script. Not `npx cosmo` or
`deno run npm:cosmo`: when the local install is missing, both reach for the npm
registry, where the name `cosmo` is an unrelated package. `cosmo --help` lists
the commands; `cosmo <command> --help` prints one command's options.

```sh
# 1. Introspect the database → generated base interfaces + introspection cache
pnpm exec cosmo pull --url postgres://… --base models.base.ts --entry models.ts

# 2. Your entry file extends the base interfaces with tags (relations, i18n,
#    custom columns…); extract the runtime metadata artifact from it — the
#    module you import, and its data beside it as cosmo.metadata.json
pnpm exec cosmo generate --entry models.ts --metadata cosmo.metadata.ts
pnpm exec cosmo generate --check          # CI: fail if the artifact is stale
# …or re-run it on every save, with the runtime's own watcher
node --watch-path=src node_modules/cosmo/dist/cli/main.js generate

# 3. Live queries need a publication over the model tables (and, optionally,
#    replica identities); re-run after adding a model
pnpm exec cosmo subscription-setup --url postgres://… [--tenant-key org_id]
pnpm exec cosmo subscription-setup --url postgres://… --drop-slot my_consumer

# 4. Schema changes: SQL files in migrations/, applied in order with a ledger,
#    then `pull` follows the database
pnpm exec cosmo migrate new add_tags      # scaffold migrations/<timestamp>_add_tags.sql
pnpm exec cosmo migrate                   # apply pending files, then pull + generate --check
pnpm exec cosmo migrate status            # CI: exit 1 if anything is pending or modified

# 5. Rows: run a module against a client cosmo builds from the config
pnpm exec cosmo seed                      # the module cosmo.json#seed names
pnpm exec cosmo seed dev/demo.ts          # or any module

# 6. Many instances: one replication slot per database, fanned out over
#    WebSocket to clients configured with subscribe.relay (docs/relay/README.md)
COSMO_RELAY_TOKEN=… pnpm exec cosmo relay --listen 0.0.0.0:7433 --token env:COSMO_RELAY_TOKEN

# Deno: the same commands through the installed build, as a deno.json task
#   "tasks": { "cosmo": "deno run -A ./node_modules/cosmo/dist/cli/main.js" }
deno task cosmo pull --url postgres://…
deno run -A --watch=src ./node_modules/cosmo/dist/cli/main.js generate
```

`pull` reads tables, views, materialized views, partitions, primary/foreign
keys, unique constraints, enums, domains, replica identities, PostGIS / tsvector
details and `COMMENT ON` text (emitted as JSDoc, so hover shows the schema's own
documentation); `generate` emits the `CosmoMetadata` artifact that
`createClient` consumes — JSON data behind a small module, so every runtime
parses it natively rather than transpiling it on start (and, with `--classes`,
framework‑neutral shape classes for GraphQL/NestJS); `migrate` runs hand‑written
SQL files one transaction each (`-- cosmo: no-transaction` opts a file out),
checksums them into a ledger, and refuses edited or out‑of‑order history
([guide](docs/migrations/README.md)); `seed` imports a module and hands its
default export the client — URL, artifact and `$disconnect` included
([guide](docs/seeding.md)); `relay` owns one durable replication slot and fans
its transactions out to app instances that then hold no slot and need no
`REPLICATION` privilege ([guide](docs/relay/README.md)).

## Repository layout

```
cosmo/
├── src/
│   ├── mod.ts       # public entry point
│   ├── types/       # the type layer
│   ├── client/      # runtime client: compiler, decode, mutations, live engine
│   ├── cli/         # pull / generate / subscription-setup / migrate / seed / relay
│   ├── relay/       # the relay core: replay buffer, connections, fan-out
│   └── runtime/     # Node/Deno adapters (env, args, exit, signals, the relay listener)
├── specs/           # per-feature contracts; README.md = index + reading guide
├── docs/            # user guides; every snippet type-checked by `deno task check:docs`
├── plans/           # implementation plan + the milestone ledger
├── examples/blog/   # a consumer installed from GitHub; runs on Node and Deno
├── tests/           # type-level suite, unit SQL pins, e2e against Postgres (Deno + Node),
│                   #   workers/ = the workerd smoke test
├── bench/           # the benchmark suite; README.md maps each group to the claim it measures
├── CLAUDE.md        # working guide: toolchain, conventions, module map
├── CONTRIBUTING.md  # the gate a pull request passes
└── SECURITY.md      # reporting a vulnerability privately
```

The driver is our fork of
[postgres.js](https://github.com/ibrahimthecosmic/postgres), which adds
transaction‑level logical replication events (`sql.subscribe('transaction')`)
that power live queries.

## License

cosmo is licensed under the [Apache License 2.0](LICENSE), copyright 2026 MD.
Ibrahim. Contributions are accepted under the same license (its section 5).

The code you are meant to copy carries no obligations: everything under
[`examples/`](examples) and every code block in [`docs/`](docs) is under the
Zero-Clause BSD license ([0BSD](examples/LICENSE)) — paste it into your app
without keeping a notice. The driver fork keeps postgres.js's
[Unlicense](https://github.com/ibrahimthecosmic/postgres/blob/main/UNLICENSE).
