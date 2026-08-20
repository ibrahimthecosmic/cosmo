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
| M2 — read path            | ⬜ next                                      |
| M3 — mutations            | ⬜                                           |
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

## Starting M2 (read path)

Contract: `plans/implementation-plan.md` §M2 + `specs/query-compilation.md`.
Work lands in `src/client/`; the coverage gate must extend to every read-path
module there before M2 closes (see §"Testing & coverage" in the plan). Reuse the
M1 substrate: the fixture DB already exercises every scalar family, relations,
i18n, soft-delete, polymorphic, PostGIS, ranges, views; the metadata artifact
for it round-trips in `tests/integration/roundtrip_test.ts`. A driver-level
statement counter is needed for the "one statement per operation" acceptance —
the postgres fork (`../postgres`) is ours, so add a hook there if
`sql.options.debug` doesn't suffice.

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
