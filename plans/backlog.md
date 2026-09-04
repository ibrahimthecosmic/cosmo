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

## Docs

### B6 — Guides for the Prisma-shaped guesses the spec rejects

- **Found:** 2026-09-03, `examples/blog/` type errors on first draft.
- **What a user hits** (all by decision, none bugs): bulk mutations require
  `where` (`where: {}` for all rows); nested has-many create is
  `create: { data: [...] }`; connect is `connect: { where }` with optional
  `create`; null tests are `isNull: boolean`, not `not: null`; scalar-list
  membership is `contains: [x]`, not `has`; JSON updates are path-addressed
  `patch: [{ path: '.key', value }]`.
- **Fix:** a "coming from Prisma" page plus the per-feature guides already
  listed as next-steps item 4 in `plans/implementation-state.md`.
