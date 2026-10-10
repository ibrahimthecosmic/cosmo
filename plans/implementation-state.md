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
- **Support floor:** Postgres 18, the only major CI runs (decided 2026-10-10:
  the 13–17 `pg-matrix.yml` is gone, and `os-smoke.yml` runs by hand only). Node
  ≥ 26, Deno ≥ 2.9, Bun and workerd for the client. TypeScript 5.9 through 7.x
  with `strictNullChecks` (`tests/consumer/`, its own CI job).
- **Distribution:** GitHub install only, never npm (decided 2026-09-30).
- **CI runners:** GitHub-hosted (B428), except the two e2e jobs, which run on
  khidmat's `postgres` runner while the repository is private (2026-10-10);
  going public sends them back with no commit, and the repository variable
  `E2E_HOSTED` does so while khidmat is down.

## In flight

Nothing is on a branch. The twenty-seventh round (agents as the users, context
economy, going public; B424–B433) merged on `main` 2026-10-09: cursor tokens,
the guides split into parts that ship in the package with `docs/agents.md` as
the map, messages citing those parts, one help page per command, GitHub's
runners, Apache-2.0 (0BSD snippets), `SECURITY.md` / `CONTRIBUTING.md`. The four
agent tasks re-measured at 82k / 78k / 82k / 86k tokens (was 86k / 95k / 89k /
113k; −31% above a no-op agent's 50.6k). What they still looked for, B434,
landed 2026-10-10 (the answers on the map and in the parts,
`subscription-setup --check`), and what its re-measure still asked, B436, the
same day. B435 (a relay-matched read-cache eviction that missed its 10 s once in
a full run) landed 2026-10-10: a registration made between the relay `hello` and
its `ready` was never sent, and the read cache did not wait for the relay to
hold its registration. Both repositories go public with 1.0 (decided
2026-10-09); the fork's README header is committed there (b886b73), unpushed.
The twenty-sixth round (the 1.0 surface swept again, formats that must last
through 1.x, the upgrade to 1.0 executed, defaults and config fuzzed;
B413–B423), the last before 1.0, merged on `main` 2026-10-09, after the
twenty-fifth (B404–B412), the twenty-fourth (B395–B402) and B403 (`LazyBytes`,
`specs/lazy-bytes.md`), the twenty-third (B379–B394), the twenty-second
(B365–B378), the twenty-first (B353–B363), B364, the twentieth (B340–B352), the
nineteenth (B328–B339), the eighteenth (B318–B327) and B316/B317 — all under
`CHANGELOG.md`'s `Unreleased`. The driver pin is fork **v3.8.18**.

**Next: cut 1.0.0** by the ritual below, straight from `0.17.0-dev` with no
v0.17.0 (decided 2026-10-09; the two-clean-rounds exit rule is retired). The
user said go on 2026-10-10, with both repositories staying private for now;
`main` is on GitHub, and CI there went green before the tag. macOS and Windows
are outside the 1.0 promise (B421), and `os-smoke.yml` runs by hand only until a
later minor covers them. The release ships a format 4 artifact and cache version
3 (its upgrading note says to re-run `pull` then `generate`); the examples'
re-pin must regenerate them with it and move their lockfiles to fork v3.8.18.
The bump goes to `1.1.0-dev` after 1.0.0. One gap left open by the round: the
compatibility page's Deno ≥ 2.9 floor has no CI job at it (CI runs `v2.x`).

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
   annotated tag, push both; CI must go green on the tag.
4. Re-pin `examples/blog` to the tag in the **next** commit — pnpm resolves the
   ref from the remote, so the pin cannot ride the release commit.
5. In that commit too, bump `package.json#version` and `src/version.ts` to the
   next `-dev` prerelease (`1.1.0-dev` after 1.0.0; B363): an artifact from an
   unreleased commit must not claim the release, which refuses it as newer.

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
