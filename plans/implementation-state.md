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
contract, extension workloads, the 3am incident; B233–B242) and the thirteenth
(app patterns under races, porting from Drizzle, bulk data, Postgres beyond
plain tables; B244–B259) are built and merged, unreleased.
`docs/compatibility.md` is the draft of what 1.0 promises, held by
`tests/unit/surface_test.ts`.

- **Latest release:** v0.14.0 (2026-10-01; B151–B205, rounds five to nine).
  `CHANGELOG.md` is the record.
- **Unreleased on `main`:** B206 and B207 (two test timing assumptions), and the
  tenth to thirteenth rounds, B208–B259 (with B243), toward **v0.15.0** (B210,
  B213, B218, B226, B230, B231, B234, B235, B236, B237, B239, B250, B251 and
  B252 change behaviour; `CHANGELOG.md` carries their upgrading notes, and every
  artifact needs one `cosmo pull` + `cosmo generate`). It needs driver fork
  v3.8.13, which is pushed and tagged.
- **Support floor:** Postgres 13; CI runs 18 on every push, `pg-matrix.yml` runs
  13–17. Node ≥ 26, Deno ≥ 2.9, Bun and workerd for the client. TypeScript 5.9
  through 7.x with `strictNullChecks` (`tests/consumer/`, its own CI job).
- **Distribution:** GitHub install only, never npm (decided 2026-09-30).

## In flight

Round 13 (B244–B259) is **merged into the local `main`** (`3df9e03`), which also
holds rounds ten to twelve — **not pushed**; the user reviews and pushes. Gate
at the merge: `test:coverage` (843 tests, 76 files 100%), `pnpm test` 1651/1651,
`check`, `build`, `check:docs` (298 snippets), `bench:types`, Bun 720/720,
`test:workers`, the consumer compilers (TypeScript 5.9 + 7; `028dadd` fixed
three 5.9 pins and tracks `tests/consumer/pnpm-lock.yaml`, which the CI job's
`--frozen-lockfile` needs), upstream-Deno lint + fmt clean; the new e2e files
also pass on PG 13. B262 (a domain over an enum compares as its enum) landed
after it (`667dc84`; `test:coverage` 843 tests, 76 files 100%, `pnpm test`
1652/1652, `build`, upstream-Deno lint + fmt), also unpushed. Open: B260 (tenant
scopes — **specified**, `specs/tenant-scopes.md`, with the user's decisions;
built in a fresh session) and B261 (the blog's partial slug index, at the
v0.15.0 re-pin). After the push: pg-matrix, then v0.15.0. The round probes stay
until the push: `probe/round10/`, `probe/round12/`
(`cosmo_probe_r12_{plans,ext,spec}`) and `probe/round13/`
(`cosmo_probe_r13_{app,drz,drz2,bulk,pg}`).

The fourteenth round (randomized differential, porting from Kysely, many
databases in one process, the docs executed) is **filed, not decided**:
B263–B278 in `plans/backlog.md`, awaiting the user's contract calls (B263, B267,
B275 and the rest's build order). Its probes are `probe/round14/` with
`cosmo_probe_r14_{diff,ky,ma,mb,docs}`.

## Next

Push `main`, then cut v0.15.0 (below; run `pg-matrix` first — round 13's new e2e
files ran on 13 and 18 locally). The re-pin commit after the tag carries B261.
After the push, drop `probe/round10/`, `probe/round12/` and `probe/round13/`
with their scratch databases (`cosmo_probe_r10_{evo,sq,prisma}`,
`cosmo_probe_r12_{plans,ext,spec}`, `cosmo_probe_r13_{app,drz,drz2,bulk,pg}`).
Then B260's four-stage build (`specs/tenant-scopes.md` "Build plan"), toward
v0.16.0 (it bumps the artifact to format 3). Before 1.0, confirm the policy
lines `docs/compatibility.md` states on the user's behalf (a support window
narrows only in a major).

## Cutting a release

1. The gate from `CLAUDE.md` green on `main`, plus `deno task check:docs` and
   `deno task bench:types`.
2. `gh workflow run pg-matrix.yml --ref main` and wait for green — it only runs
   on its own for tags, a weekly cron and pushes touching version-sensitive
   files, so a batch can otherwise reach a tag never having run on 13–17.
3. Move `CHANGELOG.md`'s `Unreleased` into the version (with an upgrading note
   for anything breaking), bump `package.json#version` and `src/version.ts` (a
   unit test holds them equal; the artifacts' `generatedBy` need no regenerate —
   `generate --check` does not compare it), commit, annotated tag, push both; CI
   must go green on the tag.
4. Re-pin `examples/blog` to the tag in the **next** commit — pnpm resolves the
   ref from the remote, so the pin cannot ride the release commit.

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
- **Bun** for the unit suite: `bun test --timeout 30000 tests/unit/`.
- Deno and Node runs share the `cosmo_e2e_*` names, and so do two agents on one
  container — run gates one after another, never side by side.
- CI runs mostly on `khidmat`, a self-hosted machine (the header of
  `.github/workflows/ci.yml` says which job runs where); set the repository
  variable `RUNS_ON=ubuntu-latest` when it is down. The `gh` CLI's default
  account here is not the repo owner — use
  `GH_TOKEN=$(gh auth token --user ibrahimthecosmic)`.
