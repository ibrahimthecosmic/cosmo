# Implementation state

The living status ledger for `plans/implementation-plan.md`. A fresh session
starts here: what's done, what's next, the decisions the specs don't pin, and
what a machine needs before the suite runs. **Update this file at every
milestone close** (and mid-milestone if you stop with work in flight — add a
"work in flight" section and delete it when the milestone closes).

## Status

| Milestone                 | State                                        |
| ------------------------- | -------------------------------------------- |
| Type layer (`src/types/`) | ✅ complete, pinned by `tests/type-tests.ts` |
| M1 — schema pipeline      | ✅ closed 2026-08-21 (`737b5d0`)             |
| M2 — read path            | ✅ closed 2026-08-21                         |
| M3 — mutations            | ⬜ next                                      |
| M4 — subscriptions        | ⬜                                           |

## What M1 delivered

- `cosmo pull` / `generate` / `subscription-setup` + `cosmo.json` (`src/cli/`),
  verified on Deno and on Node (`node dist/cli/main.js`).
- `CosmoMetadata` (`src/types/metadata.ts`) and the `ModelEntry` registration
  sugar (`src/types/client.ts`).
- The e2e suite: `tests/integration/` (fixture.sql + in-process CLI harness
  `util.ts#runCli` + roundtrip/cli/config/pull/generate/subscription tests) and
  `tests/coverage_gate.ts` — `flow task test:coverage` enforces **100%
  line+branch** on `src/cli/` + `src/runtime/`. The only coverage-ignore
  annotations are the four Node-only ranges in `src/runtime/env.ts`.

## What M2 delivered

- The read path in `src/client/`: `createClient` (metadata validation + cached
  lookups), the single-statement read compiler (LATERAL+jsonb relation embeds,
  per-family operator matrix, soft-delete/i18n/polymorphic/full-text/ CustomSql
  composition), transport-aware decode plans, lazy `QueryPromise`, batched
  app-resolver Custom columns, and the five surfaces (`findOne`/`findMany` incl.
  cursor mode/`count`/`aggregate`/`groupBy`) plus matview `$refresh`. Modules:
  `mod` (factory) / `schema` (metadata intake) / `context` (scopes, colRef, i18n
  lateral, joins) / `where` (operators + relation predicates) / `compile`
  (projection/laterals/orderBy/cursor) / `agg` / `decode` / `query-promise` /
  `model-client` / `errors`.
- `tests/integration/read_test.ts` (36 steps): every operator and decode family
  end-to-end, **statement count == 1 asserted per operation** via the driver's
  `debug` hook (pool pinned to `max: 1` — the array-type catalog fetch is per
  connection), parity vs. a naive multi-query reference, and the
  misuse/validation error surface. Coverage gate now includes `src/client/` at
  100% line+branch; no new coverage-ignore annotations.
- Node verified end-to-end: `dist/cli/main.js` pull/generate + `dist/mod.js`
  `createClient` reads against the fixture DB (Node 26 type-stripping imports
  the generated `.ts` metadata artifact directly).
- Fixture additions: `payments`/`places`/`bookings` gained a `user_id` FK so
  nested reads exercise every JSON-transport decode family; the fixture DB pins
  `default_text_search_config = 'simple'` to match its generated tsvectors.

## Decisions the specs don't pin (made in M2 — flag in review if disliked)

- **Footprint emission deferred to M4**: plan §M2 item 2 wanted it behind a
  flag, but a flag no public surface reaches cannot hit 100% e2e coverage; the
  walk lands with its consumer (subscriptions).
- **`subscribe: true` throws** a clear "not implemented (lands in M4)" error on
  every read surface; mutations/`$transaction`/`$translations`/
  `$deleteTranslation` throw the M3 equivalent. Every throw is e2e-tested. The
  cursor take+1 peek (`hasNext`/`hasPrev`) belongs to the reactive surfaces and
  lands with them in M4.
- **i18n "oldest translation row" tiebreak**: shadow tables have no timestamp;
  the chain's third step orders by `lang` ascending (deterministic). With
  neither a query `lang` nor a client `defaultLang`, the chain is just that
  ordering.
- **`page` without `pageSize` is a runtime error** (`pageSize` alone means page
  1). Plain (non-subscribe) findMany with `page`/`pageSize` compiles to
  LIMIT/OFFSET; `count(*) OVER ()` waits for the reactive PaginatedResult.
- **`distinct` row order**: DISTINCT ON picks the representative row via
  distinct-keys-then-user-order; an outer wrapper restores the user's requested
  order and applies limits post-dedup — all one statement.
- **Relation-filter subqueries (`some`/`none`/`every`, to-one conditions) and
  relation `_count` default to live rows** on soft-deletable targets (the
  `_count` filter object carries the visibility flags; the filter operators
  don't — no typed spelling exists there).
- **Decimal `_avg`/`_sum` keep Postgres's text output verbatim**
  (`8.6725000000000000`, trailing zeros included); plain numerics cast to float8
  for the JS number carrier; `sum(bigint)` decodes BigInt.
- **CustomSql expressions see unqualified column names**: the expression
  interpolates into scopes where the model's table is the only unaliased name
  source; a fragment referencing other tables' columns is on the config author.
- **Compiled-statement caching** (decode plan per (model, select shape)) is
  deferred — correctness first; `query-compilation.md`'s runtime notes allow
  adding the cache later.
- **jsonb_build_object arity**: nested rows build one `jsonb_build_object` call
  — models are capped at 50 projected props per nesting level until chunking is
  needed (fixture max is ~20).

## Decisions the specs don't pin (made in M1 — flag in review if disliked)

- **Relation naming**: to-one props use the target model name verbatim, to-many
  pluralize; `pluralize` passes already-plural names through (`Users` stays
  `Users`, so with plural table names a HasOneThrough reads
  `UsersViaAssignments`). Ambiguous inverses get `Via<belongsToProp>` suffixes;
  self-join throughs append the near belongsTo prop.
- **i18n shadow tables are not scaffolded**: the entry scaffold and re-pull
  appendix skip `<Parent>I18n` models (specs/i18n.md: not a client model); they
  stay in the base file and cache.
- `ModelEntry<Model, I18n = never>` lives in `src/types/client.ts`; views
  register as `ModelEntry<View<X>>` / `ModelEntry<MaterializedView<X>>`.
- The metadata module ends with `export type { Models } from '<entry>';` — that
  plus ModelEntry is the "Models wiring" of `specs/cli.md` §generate.
- Emitted-file import specifier is configurable (`--import` /
  `cosmo.json#import`, default `'cosmo'`); tests pass a relative path into
  `src/types/mod.ts`; `hashSources` skips exactly that specifier.
- Relation extraction prefers the pull cache; tag parameters are the fallback
  for entry-authored relations. Authored through-relations must have exactly one
  near + one far column (union order through the checker is not trustworthy).
  Relations targeting unregistered models are silently dropped; a model whose
  base interface isn't in the cache is an error.
- Unique groups/PK membership come from authored tags; ordering comes from the
  cache when the member sets agree. Single-column unique label = prop name;
  compound label = camelCased constraint name.
- Bare `geometry`/`geography` records assumed SRID 4326 in metadata.
- `pull`/`generate` without output paths print to stdout (ad-hoc mode);
  `generate` creates the metadata directory if missing.
- Zero-member enums emit `export type X = never;`; PascalCase collisions: tables
  claim names first (`FooBar_` on collision), enums dodge with `FooBarEnum`.
- `carrierDecode`: unions decode as their members when all agree (that is how
  `Custom<boolean>` works — `boolean & brand` distributes into a union).

## Environment bootstrap (fresh machine / session)

- **Postgres**: 16.x superuser **with PostGIS** (fixture runs
  `CREATE EXTENSION postgis`). Tests default to
  `postgres://postgres:postgres@127.0.0.1:5432/postgres`; override with
  `COSMO_TEST_ADMIN_URL`. The suite creates/drops `cosmo_e2e_*` scratch DBs. On
  ibrahim's machine the main `postgres` container has no PostGIS — use the
  dedicated `cosmo-postgis` container (postgis/postgis:16-3.4, **port 5433**,
  password `postgres`, `wal_level=logical`):
  `COSMO_TEST_ADMIN_URL=postgres://postgres:postgres@127.0.0.1:5433/postgres`.
  If stopped: `docker start cosmo-postgis`.
- **flow/deno**: any Deno ≥ 2.9 works (`npm i -g deno@2` + symlink as `flow` was
  enough on a bare box).
- **pnpm install** needs the git-hosted postgres fork's build script allowed —
  `pnpm-workspace.yaml` (`allowBuilds: postgres: true`) is committed. Stale
  `node_modules` with typescript@7 breaks `extract.ts` (TS7 has no JS compiler
  API); typescript is a **runtime dep pinned ^5.9** — re-run `pnpm install` if
  `deno check` shows typescript namespace errors.
- Milestone-close checklist: `flow task check` + `flow task test:coverage` +
  `flow lint` + `flow fmt --check` + `pnpm run build` green; review
  coverage-ignore annotations; update this file; push.
