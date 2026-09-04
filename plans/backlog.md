# Backlog

Open items that are not milestone work: friction, gaps and ideas found while
using cosmo, with enough context to pick one up cold. Each item names where it
came from, what a user hits, and the candidate fix. Remove an item when it lands
(note the commit) or when it is decided against (note why in `specs/README.md`
or the relevant spec).

Ordering within a section is by judged value, highest first.
`plans/
implementation-state.md` stays the milestone ledger; this file is what
comes after the milestones.

## Install and distribution

### B5 — Private repo: pnpm installs need SSH or a token

- **Found:** 2026-09-03, isolated install with SSH disabled.
- **What a user hits:** `pnpm add cosmo@github:…` fails on any machine without
  GitHub credentials: cosmo's `prepare` script forces pnpm to clone with git (no
  codeload tarball), the private repo rejects the anonymous HTTPS probe, and
  pnpm falls back to — and records in the lockfile — `git@github.com:`.
- **Done:** README states the requirement; the CI `example` job routes GitHub
  over HTTPS with the workflow token via three `insteadOf` rewrites.
- **Open:** decide the distribution story — make the repo public, publish to npm
  (which also removes the `prepare`-at-install build and the two pnpm workspace
  settings consumers must add), or ship a prebuilt `dist/` on a release branch
  so the tarball path works. Product decision.

## Tests

### B10 — `lifecycle_test.ts` "durable slot kept" is flaky

- **Found:** 2026-09-04, running the coverage gate for M13 (twice in one
  session: one full-gate failure, then one failure and one pass of the file
  alone, with no change to `src/client/` or the test).
- **What a developer hits:**
  `M12 client lifecycle › URL client: destroys,
  unsubscribes, ends the pool, keeps the slot`
  fails at `tests/integration/lifecycle_test.ts:160`: right after
  `$disconnect()` resolves and the slot reads as released (`active_pid` null),
  `slotState(SLOT)` returns `undefined` — the durable slot is gone, although the
  contract (`specs/client-lifecycle.md`) keeps it. A rerun passes.
- **Candidate fix:** find who drops the slot. Two suspects: the previous test
  file's `DROP DATABASE … WITH (FORCE)` teardown racing a walsender that still
  holds a slot on the cluster (the harness already retries 55006 there), or the
  disconnect path itself when the stream ends while the slot is still being
  created. Pin whichever it is with a step that polls `pg_replication_slots`
  across the boundary, then fix the runtime or the harness accordingly.
