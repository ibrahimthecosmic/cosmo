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

## Types

### B9 — `lang` is rejected on an untranslated parent that includes a translated relation

- **Found:** 2026-09-04, writing `docs/i18n.md` against `examples/blog/`.
- **What a user hits:**
  `client.author.findOne({ lang: 'bn', include: { Posts: true } })` fails to
  compile — `Author` has no `i18n` entry, so `QueryCommon` never-blocks `lang` —
  yet the included `Posts` carry translated columns. Nested reads inherit the
  top-level lang (`specs/i18n.md`, "top-level only"), so the only way to read
  posts in Bengali is to query `post` directly; through the author they always
  resolve in `defaultLang`. The runtime would honor a top-level `lang` on any
  model; the block is type-side only. Documented as a limitation in
  `docs/i18n.md`.
- **Candidate fix:** compute `HasI18n` for a query as "this model or any model
  reachable through its relations has an `i18n` entry" (a registry-level boolean
  per model, computed once in `BaseClient` — the reachability closure is over
  the registered `Models`, not per query, so it should not touch the check-time
  budget), or simply allow `lang` on every model once the client's `L['langs']`
  is narrower than `string`. Spec amendment either way; the never-block on
  untranslated models was meant to catch a dead knob, and a translated include
  makes the knob live.
