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

## Type layer

### B1 — Authored semantics do not cross relations at the type level

- **Found:** 2026-09-03, `examples/blog/` (first typed consumer).
- **What a user hits:** `pull` emits relations that target `*Base` interfaces
  (`Posts: HasMany<PostsBase, 'Author'>`). Members added or narrowed in the
  entry file — translated columns from `I18nTable`, a narrowed `Json<Shape>`, a
  `DeletedAt` election, `Custom` columns — are not visible through `include`,
  nested writes or relation filters. Concretely,
  `include: { Posts: { select: { title: true } } }` fails to type-check when
  `title` is a translated column declared on `Post`.
- **Why the suite missed it:** the e2e client runs untyped (`Loose`), and
  `tests/type-tests.ts` uses hand-written models, not the pull/entry split.
- **Spec state:** `specs/cli.md` "Relation properties in base interfaces
  reference `*Base` types; … `generate` resolves relation targets to their
  entry-file models" — true for the runtime, silent about the types.
- **Workaround (in the example):** redeclare each affected relation in the entry
  file: `Posts: HasMany<Post, 'Author'>`,
  `Post: BelongsTo<Post, 'id', 'Comments', Comment, 'postId'>`.
- **Candidate fixes:**
  1. _Scaffold emits the redeclarations._ `pull` knows the entry names it
     scaffolds, so each stub could carry its relations retargeted to entry
     models. Cheap; but stubs are append-only, so after the user renames
     `Authors` → `Author` the emitted lines go stale and become the user's to
     maintain — the redeclaration then is just documented convention.
  2. _Type-level resolution through the `Models` registration._ Every
     relation-traversing type (`Include`, `IncludeResult`, `Where` relation
     arms, `CreatePayload`/`UpdatePayload` relation ops, `OrderBy` relation
     arms) maps a relation's target `T` to the registered model assignable to it
     (`{ [K in keyof M]: M[K]['withRelations'] extends T ? … }[keyof M]`),
     falling back to `T` when none matches. Makes the spec sentence true for the
     types; touches the whole pinned type layer and threads `M` through types
     that today take only `Model`. Needs an interview and the probe → fix → pin
     loop.
- **Recommendation:** interview first; (2) is the right end state, (1) or the
  documented convention is the stopgap. Either way, add a split-file model set
  to `tests/type-tests.ts` so the gap is pinned.

### B2 — A `SubscriptionData<S>` utility type

- **Found:** 2026-09-03, `examples/blog/src/main.ts#DataOf`.
- **What a user hits:** extracting a subscription's `data` payload type needs
  `S extends Subscription<any, infer R>`: `Q` sits in a contravariant position
  (`patch(query)`), so `unknown` never matches, and `PaginatedResult` has to be
  special-cased to `{ data: R[]; count: number }`.
- **Fix:** export `SubscriptionData<S>` (and maybe `SubscriptionQuery<S>`) from
  `src/types/results.ts`, pinned in `type-tests.ts`. Small.

## CLI

### B3 — Singularize scaffolded model names

- **Found:** 2026-09-03, `examples/blog/`.
- **What a user hits:** `pull` scaffolds `Authors extends AuthorsBase` and
  registers `authors: ModelEntry<Authors>`; every consumer renames to
  `Author`/`author` by hand, and the base file's relation names (`PostsI18ns`)
  inherit the plural.
- **Fix:** an English singularizer in `src/cli/naming.ts` for the scaffolded
  entry names and the `Models` keys (base interface names can stay table-literal
  — they are generated and never typed by hand). Irregulars and uncountables
  need a small table; a wrong guess is only a stub the user edits once. Pin in
  `pull_test.ts`.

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

## Testing

### B8 — Verify the Deno leg on upstream Deno

- **Found:** 2026-09-03. The local `deno` is a compatible runtime, not upstream
  Deno; the example's Deno run is verified locally only there.
- **Fix:** the CI `example` job runs it on `denoland/setup-deno@v2` — closes on
  the first green run. If it fails, the likely causes are a missing permission
  flag (`--allow-sys` is already passed) or `nodeModulesDir: manual` resolution
  of the `cosmo` bare specifier.
