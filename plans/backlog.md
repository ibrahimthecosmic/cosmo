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

## CLI

### B4 — `generate --check` goes stale after a formatter pass

- **Found:** 2026-09-03, `examples/blog/` (twice, by the author).
- **What a user hits:** `sourceHash` covers the bytes of the entry and base
  files, so Prettier or `deno fmt` over them makes the committed artifact stale
  even though nothing semantic changed.
- **Spec state:** `specs/cli.md` — content hash, by design.
- **Options:** hash a normalized form (the checker's view of the models — the
  extracted metadata itself — rather than the source bytes), or keep the design
  and document "run `generate` after formatting" (done in the example README).
  Hashing the extracted metadata also makes `--check` report _semantic_ drift
  only, which is what CI wants. Medium.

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
