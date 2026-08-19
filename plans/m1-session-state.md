# M1 session state — handoff notes (2026-08-19)

Working state for continuing the M1 build (schema pipeline) from another
machine. Read alongside `plans/implementation-plan.md` (the milestone contract)
and `specs/cli.md` / `specs/metadata.md`. Delete this file when M1 closes.

## Where things stand

Done and verified (commits `6ae2664`, `4774b8b`, `acbf9b6`):

- **M1.1** `CosmoMetadata` (`src/types/metadata.ts`), exported from the barrel;
  sample-artifact + rejection pins in `tests/type-tests.ts`. Also added
  `ModelEntry` (the entry-file registration sugar `specs/cli.md` shows), pinned
  equal to `tests/models.ts`'s hand-written entries.
- **M1.2** introspection gaps closed (`src/cli/introspect.ts`): uniques
  (ordered; PK/partial/expression excluded), `attgenerated`, `attidentity`,
  `relreplident` + identity index name, ordered PKs, partition keys,
  view/matview/partitioned kinds, FK target schemas, extension-owned
  relations/types excluded (PostGIS leaks otherwise).
- **M1.3–M1.6** `cosmo pull` / `generate` / `subscription-setup` / `cosmo.json`
  are implemented (`src/cli/`: `pull.ts`, `emit.ts`, `relations.ts`,
  `pgtypes.ts`, `naming.ts`, `cache.ts`, `extract.ts`, `generate.ts`,
  `subscription.ts`, `config.ts`, `main.ts`) and verified by hand on a smoke
  schema on **both** runtimes (deno + `node dist/cli/main.js`).
- **M1.7 (in progress)**: `tests/integration/` has the fixture SQL, the
  in-process CLI harness (`util.ts` — drives `main()` so coverage sees every
  line), and the acceptance round-trip test. **6 of 9 steps green.**

## Remaining work (M1.7 + close-out)

1. **Fix the 3 failing round-trip steps** (all diagnosed, none deep):
   - Two assertions in `roundtrip_test.ts` use wrong generated names. The
     fixture's plural table names make `pluralize('Articles')` = `'Articleses'`;
     actual emitted props are e.g. `UsersViaAssignments` (on Articles),
     `ArticlesesViaAssignments` (on Users),
     `FriendShipsesViaFriend`/`...ViaUser` (direct inverses on Users), and the
     self-join through props follow
     `${pluralize('Users')}ViaFriendShips<far
     belongsTo prop>` → run a
     debug pull and read the real spellings (recipe below), then either pin
     those or first improve `pluralize`/through naming in `src/cli/relations.ts`
     if the `eses` names are judged too ugly to ship. Naming is settled nowhere
     in the specs — implementer's choice.
   - "re-pull after a migration" step: expected `appended 1 entry stub(s)`;
     actual output not yet inspected (likely the badges table name or an
     earlier-step interaction — reproduce and read `result.out`/`result.err`).
2. **Write the remaining e2e test files** (planned split):
   - `cli_test.ts`: help/no-args/unknown-command/bad-flag paths; no-URL and
     bad-URL errors; `DATABASE_URL` fallback via env; pull stdout mode (no
     `--base`); generate stdout mode (no `--metadata`); plus one subprocess test
     spawning
     `Deno.execPath() run [--coverage=$COSMO_COVERAGE_DIR]
     src/cli/main.ts …`
     to cover the `isMain` block / `exit` / `getArgs` (verified:
     `deno run --coverage=dir` works and merges into the same coverage dir; pass
     the dir via env `COSMO_COVERAGE_DIR` from the task).
   - `config_test.ts`: upward search from a nested cwd; `--config` explicit +
     missing; invalid JSON / non-object / bad key types / bad `models` shape;
     `env:` indirection set + unset; literal url; flag-over-config; absolute
     config paths.
   - `pull_test.ts`: `--split` (files + barrel + cache inside dir; emitted split
     files fmt-clean + check-clean; generate finds the split cache),
     `--no-scaffold`, `--schema` filtering, base-only (no entry) pull.
   - `generate_test.ts`: every `CliError` in `extract.ts`/`generate.ts` — no
     `Models` export; entry without `withRelations`; non-interface registration;
     not extending a pulled base; column not in cache; still-`unknown` column;
     cache missing / bad `cacheVersion`; missing entry file; `--check` without
     metadata path; i18n errors (no shadow table in cache, unidentifiable parent
     key, translated column missing); authored-relation failures (unregistered
     target, reverse relation not found, compound through without cache entry).
   - `subscription_test.ts`: create-publication branch, already-exists branch,
     `--replica-identity-full` applied (assert `relreplident='f'`),
     schema-qualified table names.
3. **Coverage gate**: add `tests/coverage_gate.ts` (parse lcov; require 100%
   line+branch for files under `src/cli/` + `src/runtime/`; print misses) and
   deno tasks: `"test": "deno test --allow-all tests/"` and
   `"test:coverage": "rm -rf .coverage && COSMO_COVERAGE_DIR=.coverage deno test --allow-all --coverage=.coverage tests/ && deno coverage .coverage --lcov --output=.coverage/lcov.info && deno run --allow-read tests/coverage_gate.ts .coverage/lcov.info"`.
   Add `.coverage/` to `deno.json` `exclude` + `.gitignore`. Then iterate: run
   the gate, drive or delete every miss. Only sanctioned annotations so far: the
   Node-only ranges in `src/runtime/env.ts` (already marked
   `deno-coverage-ignore-start/stop` with reasons; ignore comments verified to
   also drop branch counters on Deno 2.9).
4. **Close-out**: `flow task check` + `flow task test` + `flow lint` +
   `flow fmt --check` + `pnpm run build` green; update `CLAUDE.md`'s stale line
   about the CLI ("Currently one command: generate") to the
   pull/generate/subscription-setup reality + the test/coverage tasks; review
   coverage-ignore annotations (plan requires it at milestone close); push.

## Environment bootstrap (what the remote box needed)

- **flow**: no binary was available; `npm i -g deno@2` (2.9.3) +
  `ln -s $(which deno) /usr/local/bin/flow` was fully adequate (repo targets
  flow = Deno 2.13; nothing used depends on >2.9). Locally you likely have the
  real `flow` — skip.
- **pnpm install**: needs the git-hosted postgres fork allowed to run its build
  script — `pnpm-workspace.yaml` with `allowBuilds: postgres: true` is now
  committed.
- **typescript is now a runtime dependency at ^5.9** (was devDep ^7):
  typescript@7 is the native compiler and exposes **no JS compiler API**
  (`ts.createProgram` undefined), which `src/cli/extract.ts` requires. 5.9.3
  also does the `tsc -p tsconfig.build.json` build fine. If TS7's API package
  matures later, migrating is a contained change inside `extract.ts`.
- **Postgres**: any 16.x with superuser works. Tests default to
  `postgres://postgres:postgres@127.0.0.1:5432/postgres` — override with
  `COSMO_TEST_ADMIN_URL`. The suite creates/drops `cosmo_e2e_*` scratch
  databases per test file. **PostGIS must be installed** (fixture runs
  `CREATE EXTENSION postgis`) — remote box used `postgresql-16-postgis-3`.
  `wal_level=logical` set for good measure (only needed from M4 on; publications
  create fine without it, modulo a warning).

## Decisions made here that the specs don't pin (flag in review if disliked)

- `ModelEntry<Model, I18n = never>` lives in `src/types/client.ts`; the scaffold
  registers views as `ModelEntry<View<X>>` / `ModelEntry<MaterializedView<X>>`.
- The metadata module ends with `export type { Models } from '<entry>';` — that
  plus ModelEntry is the "Models/ModelsCombined wiring" of `specs/cli.md`
  §generate step 4.
- Emitted-file import specifier for the cosmo type layer is configurable:
  `--import` flag / `"import"` key in `cosmo.json`, default `'cosmo'`. Tests
  pass a relative path into `src/types/mod.ts` (package-name resolution doesn't
  exist inside the repo); `hashSources` skips exactly the configured specifier
  so the type layer never taints `sourceHash`.
- Relation extraction prefers the pull cache (names + ordered pairs); tag
  parameters are the fallback for entry-authored relations (polymorphic
  `BelongsTo`, hand-added `HasMany`), where compound through-relations without a
  cache entry are rejected (union order of `ThroughCal` literals is not
  trustworthy through the checker).
- Relations targeting models not registered in `Models` are silently dropped
  (that's how the i18n shadow table stays out); a model whose base interface
  isn't in the cache is an error.
- Unique groups/PK membership come from the authored tags; ordering comes from
  the cache when the member sets agree (DB constraint order wins).
- A bare `geometry`/`geography` column records the tagger's assumed default SRID
  4326 in metadata (specs/postgis.md posture).
- Single-column unique label = property name; compound label = camelCased
  constraint name (fixture: `author_title` → `authorTitle`).
- `cosmo pull` with no base path prints the base file to stdout and writes
  nothing (the ad-hoc mode `specs/cli.md` keeps).

## Debug recipe used throughout

```sh
# scratch DB with the fixture
psql -U postgres -c 'CREATE DATABASE cosmo_dbg'
psql -U postgres -d cosmo_dbg -f tests/integration/fixture.sql
# run the CLI from source, keep output in dbg/ for inspection
flow run --allow-all src/cli/main.ts pull \
  --url postgres://postgres:postgres@127.0.0.1:5432/cosmo_dbg \
  --base dbg/models.base.ts --entry dbg/models.ts --import ../src/types/mod.ts
flow check dbg/models.ts; flow fmt --check --config deno.json dbg/*.ts
```

The round-trip test's hand-authored entry file lives in `entrySource()` in
`tests/integration/roundtrip_test.ts`; the emitted-code fmt/check assertions run
`deno fmt --check --config <repo deno.json>` via subprocess (`util.ts#denoTool`)
because fmt settings (singleQuote) don't apply to files outside the repo
otherwise.
