# Implementation state

Where the project stands now. A fresh session starts here: status, what is in
flight, what is next, how a release is cut, and what a machine needs before the
suite runs. Keep it current and short — a section that stops being true is
deleted or moved, not annotated.

The history lives in `plans/history/`:

- `journal.md` — the dated section this file used to grow per milestone and per
  backlog item, the release notes as cut, and M1–M12's "decisions the specs
  don't pin". Dated records; the specs are the current contract.
- `backlog-landed.md` — every landed or closed backlog item, word for word. A
  B-number in a comment resolves there.
- `implementation-plan.md` — the milestone plan M1–M12 were built from.

## Status

Every milestone is closed (M1–M13, 2026-08-21 → 2026-09-04; the type layer is
complete and pinned by `tests/type-tests.ts`). Since then the work has been the
backlog: feature items through B103, then assessment rounds (B104–B204), each
filing its findings as one backlog section and building them in one pass. The
tenth round (a schema over time, porting from Prisma, contention, one option
across every verb; B208–B224), the eleventh (the 1.0 surface, the consumer's
compiler; B225–B232), the twelfth (query plans at volume, specs as the 1.0
contract, extension workloads, the 3am incident; B233–B242), the thirteenth (app
patterns under races, porting from Drizzle, bulk data, Postgres beyond plain
tables; B244–B259) and the fourteenth (randomized differential, porting from
Kysely, many databases in one process, the docs executed; B263–B278) are
released in v0.15.0. Tenant scopes (B260), the fifteenth round (tenant scopes
attacked, job queues, the hot path under a profiler; B282–B289), the sixteenth
(randomized writes, a team on one schema, observability in production;
B290–B298) and the seventeenth (text beyond ASCII, time passing, a primary and a
real standby; B299–B311), with what shipping it found (B312–B315), are released
in v0.16.0. `docs/compatibility.md` is the draft of what 1.0 promises, held by
`tests/unit/surface_test.ts`.

- **Latest release:** v0.16.0 (2026-10-06; B260 and B282–B315, rounds fifteen to
  seventeen and what shipping found). `CHANGELOG.md` is the record; it needs
  driver fork v3.8.14 and writes artifact format 3.
- **Support floor:** Postgres 13; CI runs 18 on every push, `pg-matrix.yml` runs
  13–17. Node ≥ 26, Deno ≥ 2.9, Bun and workerd for the client. TypeScript 5.9
  through 7.x with `strictNullChecks` (`tests/consumer/`, its own CI job).
- **Distribution:** GitHub install only, never npm (decided 2026-09-30).

## In flight

Nothing. The twenty-fifth round (`LazyBytes` attacked, values JS and Postgres
disagree on, the migration pipeline fuzzed; B404–B412) merged on `main`
2026-10-09, after the twenty-fourth (B395–B402) and B403 (`LazyBytes`,
`specs/lazy-bytes.md`), the twenty-third (B379–B394), the twenty-second
(B365–B378), the twenty-first (B353–B363), B364, the twentieth (B340–B352), the
nineteenth (B328–B339), the eighteenth (B318–B327) and B316/B317 — all under
`CHANGELOG.md`'s `Unreleased`. The driver pin is fork **v3.8.18** (round 25,
B408: a statement issued during a COPY waits for it). `os-smoke.yml` (B352: the
unit suite and a CLI smoke on macOS and Windows) first runs when `main` reaches
GitHub (the user's call, 2026-10-09: no push yet; the jobs stay, but macOS and
Windows leave the 1.0 promise, B421, to be supported in a later minor). The
release is **1.0.0**, cut straight from `0.17.0-dev` with no v0.17.0 (decided
2026-10-09): the twenty-sixth round (the 1.0 surface swept again, formats that
must last through 1.x, the upgrade to 1.0 executed, defaults and config fuzzed;
B413–B423) is the last before it. It is filed in `plans/backlog.md` and decided
(the section's **Decided** paragraph gives the build order; B414, B416 and B421
carry their own decisions), and is next, from a fresh session: build all eleven
in one pass on the `round26` branch (it holds the filing), run the full gate,
then cut 1.0.0 by the ritual below. It ships a format 4 artifact and cache
version 3 (its upgrading note says to re-run `pull` then `generate`), and the
examples' re-pin must regenerate them with it (and moves their lockfiles to fork
v3.8.18). The two-clean-rounds exit rule is retired by that decision. The policy
lines `docs/compatibility.md` states (a support window narrows only in a major;
derived names stick to the committed cache) were confirmed as written the same
day (the round's "Settled" paragraph).

## Cutting a release

1. The gate from `CLAUDE.md` green on `main`, plus `deno task check:docs` and
   `deno task bench:types`.
2. `gh workflow run pg-matrix.yml --ref main` and wait for green — it only runs
   on its own for tags, a weekly cron and pushes touching version-sensitive
   files, so a batch can otherwise reach a tag never having run on 13–17.
3. Move `CHANGELOG.md`'s `Unreleased` into the version (with an upgrading note
   for anything breaking), bump `package.json#version` and `src/version.ts` from
   the `-dev` to the release (a unit test holds them equal; the artifacts'
   `generatedBy` need no regenerate — `generate --check` does not compare it),
   and move every install line in `docs/` and the README to the new tag (a unit
   test holds them to the newest release in `CHANGELOG.md`, B390); commit,
   annotated tag, push both; CI must go green on the tag.
4. Re-pin `examples/blog` to the tag in the **next** commit — pnpm resolves the
   ref from the remote, so the pin cannot ride the release commit.
5. In that commit too, bump `package.json#version` and `src/version.ts` to the
   next `-dev` prerelease (`0.18.0-dev` after v0.17.0; B363): an artifact from
   an unreleased commit must not claim the release, which refuses it as newer.

## Environment bootstrap (fresh machine / session)

- **Postgres**: any major from 13, a superuser, **PostGIS**, **pgvector**
  (contrib `citext` / `ltree` ship with the image) and `wal_level=logical`.
  `.github/start-postgres.sh <tag>` (e.g. `18-3.6`) starts one the way CI does,
  pgvector included. Tests read `COSMO_TEST_ADMIN_URL` (default
  `postgres://postgres:postgres@127.0.0.1:5432/postgres`) and create and drop
  `cosmo_e2e_*` scratch databases.
  - On ibrahim's machine 5432 is an unrelated Postgres without PostGIS. The
    suite's server is the `cosmo-postgis` container (`postgis/postgis:18-3.6`,
    **port 5433**): export
    `COSMO_TEST_ADMIN_URL=postgres://postgres:postgres@127.0.0.1:5433/postgres`.
    It does not restart with the machine (`docker start cosmo-postgis`) — every
    e2e file failing within a minute on `ECONNREFUSED 127.0.0.1:5433` is the
    container being down, not a regression.
  - A streaming standby of it for `tests/integration/standby_test.ts` (B299):
    `PG_NAME=cosmo-postgis STANDBY_PORT=5436 .github/start-standby.sh 18-3.6`
    (needs the `cosmo-postgres:18-3.6` image `start-postgres.sh` builds), then
    export the `COSMO_TEST_STANDBY_*` lines it prints. Without them that file
    skips; the test promotes the standby and rebuilds it through
    `COSMO_TEST_STANDBY_REBUILD`.
  - Leave the non-`cosmo_e2e_*` databases in it (the examples' dogfood data, and
    a `cosmo_relay_cosmo_tasks` slot in `cosmo_example_tasks`); the suite drops
    only its own.
- **Deno** ≥ 2.9. On ibrahim's machine the `deno` on PATH is his own flow
  runtime; `export PATH="$HOME/.flow/bin:$PATH"` makes `deno task …` resolve. CI
  runs upstream Deno.
- **pnpm** (version from `package.json#packageManager`). The git-hosted fork's
  build script is allowed in `pnpm-workspace.yaml`. `typescript` is a runtime
  dependency pinned `^5.9` (`extract.ts` needs its JS compiler API, which TS 7
  lacks) — re-run `pnpm install` if `deno check` shows typescript namespace
  errors.
- **Node** ≥ 26 (`node --test` over `.ts` with default type stripping).
  `pnpm test` needs the same Postgres and `deno` on PATH (emitted-code checks).
- **Bun** for the unit suite: `bun test --timeout 120000 tests/unit/`.
- Deno and Node runs share the `cosmo_e2e_*` names, and so do two agents on one
  container — run gates one after another, never side by side.
- CI runs mostly on `khidmat`, a self-hosted machine (the header of
  `.github/workflows/ci.yml` says which job runs where); set the repository
  variable `RUNS_ON=ubuntu-latest` when it is down. The `gh` CLI's default
  account here is not the repo owner — use
  `GH_TOKEN=$(gh auth token --user ibrahimthecosmic)`.
