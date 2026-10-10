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
in v0.16.0. Rounds eighteen to twenty-seven (B316–B436) are released in v1.0.0,
the first stable release: `docs/compatibility.md` is what every 1.x keeps, held
by `tests/unit/surface_test.ts`.

- **Latest release:** v1.0.1 (2026-10-10; B437, what cutting 1.0 found), after
  v1.0.0 the same day (rounds eighteen to twenty-seven, B316–B436).
  `CHANGELOG.md` is the record; it needs driver fork v3.8.18 and writes artifact
  format 4 (introspection cache version 3).
- **Support floor:** Postgres 18, the only major CI runs (decided 2026-10-10:
  the 13–17 `pg-matrix.yml` is gone, and `os-smoke.yml` runs by hand only). Node
  ≥ 26, Deno ≥ 2.9, Bun and workerd for the client. TypeScript 5.9 through 7.x
  with `strictNullChecks` (`tests/consumer/`, its own CI job).
- **Distribution:** GitHub install only, never npm (decided 2026-09-30).
- **CI runners:** while the repository is private, every job runs on khidmat
  (2026-10-10: the account's hosted minutes ran out): the light jobs on the
  runners labelled `light` (all three; ci.yml's comment says two — khidmat
  itself gained the label after it was written), then both e2e suites, one at a
  time, on its `postgres` runner. Public, every job is hosted with no commit;
  the repository variable `HOSTED_ONLY` does the same while khidmat is down. CI
  runs on pushes to `main` and pull requests, not on tags nor on `plans/`-only
  changes.

## In flight

Nothing is on a branch. v1.0.0 and v1.0.1 are tagged (2026-10-10); the examples
are pinned to v1.0.1. Both repositories stay **private** for now (the user's
call, 2026-10-10): never change their visibility. The driver fork is public
already (a fork of a public repository), and its README header linking to cosmo
(b886b73) stays unpushed until cosmo is public. Going public is the user's step:
CI then leaves khidmat on its own, and private vulnerability reporting needs
enabling.

**Next:** one open item, B438 (an e2e relay step that hung once on khidmat;
watch for a recurrence). One gap left open by the round: the compatibility
page's Deno ≥ 2.9 floor has no CI job at it (CI runs `v2.x`).

## Cutting a release

1. The gate from `CLAUDE.md` green on `main`, plus `deno task check:docs` and
   `deno task bench:types`.
2. CI green on the commit to be tagged (`gh run list --commit <full sha>`).
3. Move `CHANGELOG.md`'s `Unreleased` into the version (with an upgrading note
   for anything breaking), bump `package.json#version` and `src/version.ts` from
   the `-dev` to the release (a unit test holds them equal; the artifacts'
   `generatedBy` need no regenerate — `generate --check` does not compare it),
   and move every install line in `docs/` and the README to the new tag (a unit
   test holds them to the newest release in `CHANGELOG.md`, B390); commit,
   annotated tag, push both. A tag runs no CI: `main`'s run on the release
   commit is the check, and it must be green. Then a GitHub Release for the tag,
   its changelog section as the notes (relative links made absolute to the tag's
   files), marked latest:
   `gh release create vX.Y.Z --verify-tag --notes-file <section> --latest`. The
   repository page shows the newest Release, not the newest tag (v0.14.0 to
   v0.16.0 have none).
4. Re-pin both examples to the tag in the **next** commit — pnpm resolves the
   ref from the remote, so the pin cannot ride the release commit.
5. The first commit after it that changes `src/` bumps `package.json#version`
   and `src/version.ts` to the next `-dev` prerelease (B363): an artifact from
   unreleased code must not claim the release, which refuses it as newer. Until
   then `main` keeps the release's version — the user releases finished work the
   same day (2026-10-10), and the re-pin changes no code.

## Environment bootstrap (fresh machine / session)

- **Postgres**: 18 or newer, a superuser, **PostGIS**, **pgvector** (contrib
  `citext` / `ltree` ship with the image) and `wal_level=logical`.
  `.github/start-postgres.sh <tag>` (e.g. `18-3.6`) starts one the way CI does,
  pgvector included. Tests read `COSMO_TEST_ADMIN_URL` (default
  `postgres://postgres:postgres@127.0.0.1:5432/postgres`) and create and drop
  `cosmo_e2e_*` scratch databases.
  - If 5432 is another Postgres (one without PostGIS), run the suite's on
    another port (`PG_PORT=5433 .github/start-postgres.sh 18-3.6`) and export
    `COSMO_TEST_ADMIN_URL` to match. A container does not restart with the
    machine: every e2e file failing within a minute on `ECONNREFUSED` is the
    server being down, not a regression.
  - A streaming standby of it for `tests/integration/standby_test.ts` (B299):
    `PG_NAME=<primary's container> STANDBY_PORT=<port> .github/start-standby.sh 18-3.6`
    (needs the `cosmo-postgres:18-3.6` image `start-postgres.sh` builds), then
    export the `COSMO_TEST_STANDBY_*` lines it prints. Without them that file
    skips; the test promotes the standby and rebuilds it through
    `COSMO_TEST_STANDBY_REBUILD`.
  - The suite drops only its own `cosmo_e2e_*` databases; anything else on the
    server (the examples' data, a relay's slot) is left alone.
- **Deno** ≥ 2.9 (CI runs upstream Deno).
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
- CI runs on GitHub's hosted runners, every job (B428: the repository is public,
  and a pull request's code must not reach a machine of ours).
- **A machine's own facts** (which port its container is on, a custom `deno`,
  which `gh` account owns the repository) live in `CLAUDE.local.md`, which git
  ignores; Claude Code reads it beside `CLAUDE.md`.
