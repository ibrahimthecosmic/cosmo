# Backlog

Open items that are not milestone work: friction, gaps and ideas found while
using cosmo, with enough context to pick one up cold. Each item names where it
came from, what a user hits, and the candidate fix.

**When an item lands**, record what the build did in its entry (the commit, what
the fix turned out to be, what it found on the way), mark its heading
`(landed <date>)`, and move the entry — with its section intro, once the whole
section has landed — to the top of `plans/history/backlog-landed.md`. An item
decided against moves there too, with the reason in the entry and, where it
settles a contract, in the relevant spec. Numbering continues from the highest
B-number in the archive, or in this file (B433 at this writing).

Ordering within a section is by judged value, highest first. Assessment rounds
file their findings as one section each, newest first.

The twenty-sixth round (B413–B423, the last before 1.0) landed 2026-10-09, after
the twenty-fifth (B404–B412), which landed the same day, the twenty-fourth
(B395–B402) and B403 (`LazyBytes`, requested), which landed the same day, the
twenty-third (B379–B394) and the twenty-second (B365–B378), which landed
2026-10-08, B364 (found building round 21), the twenty-first round (B353–B363),
the twentieth (B340–B352) and the nineteenth (B328–B339), which landed
2026-10-07, and the eighteenth (B318–B327), the seventeenth (B299–B310) and
B316/B317, the sixteenth (B290–B298), the fifteenth (B282–B289), the fourteenth
(B263–B278), the thirteenth (B244–B259, with B262), the twelfth (B233–B242, with
B243), the eleventh (B225–B232) and the tenth (B208–B224); all are archived in
`plans/history/backlog-landed.md`.

## Agents as the users, context economy, going public (assessment 2026-10-09, twenty-seventh round)

Requested 2026-10-09: cosmo's main users will be coding agents (Claude Code and
others), and both repositories (cosmo and the driver fork) go public with 1.0.
Three lenses, inline, Postgres 18 (`cosmo-postgis`, 5433) as the referee:

- **An agent as the user.** `pnpm pack` of `main` (what a git install ships:
  `dist/`, `src/`, `README.md`, `package.json`) installed into a copy of
  `examples/blog` outside the repo, one project and database per task
  (`cosmo_probe_agent_t1`–`t4`). Four fresh agents, each told to stay inside its
  project and given a task worded as a developer would word it, with no cosmo
  hints: likes (a migration, a model, idempotent insert, top-N by relation
  count), a live homepage feed, optimistic-lock publish plus a foreign-key
  outcome, an author report plus comment paging. **All four succeeded**; tokens
  per task **86k, 95k, 89k, 113k** (14–31 tool calls) — the baseline the build
  re-measures. Every agent named the same top cost unprompted: no guides in the
  package, so each read `src/types/*.ts` in ranges to learn the API (B426).
- **Context economy.** What an agent pays to read: `docs/` is 584 KB (~145k
  tokens; `querying.md` alone ~11k), `specs/` 1.35 MB (~340k); 20 guides are
  over 3k tokens. Held: type errors for the common Prisma habits are short and
  name their fix (five mistakes ≈ 350 tokens through `tsc`); CLI output is one
  line per command; generated `.ts` files carry a "generated — do not edit"
  header.
- **Going public.** Both histories scanned (`git log --all -p`) for tokens, keys
  and credentials: only local test URLs and placeholders; khidmat's address
  never appears. The fork keeps the Unlicense (upstream's); cosmo has no license
  at all (B429). `ci.yml` runs `pull_request` jobs on khidmat (B428).

**Decided 2026-10-09:** build all ten in one pass on branch `round27`, then cut
1.0.0 — the two bugs first (B424, B425), then the license and CI (B429, B428),
then the agent-facing docs (B426, B427, B430, B431, B432), then the front doors
(B433); re-run the four agent tasks and report tokens per task. B424 takes the
**opaque token** (`cursorOf(row)` → string, `cursor: { after: token }`). B427
**splits** the large guides into topic files before 1.0, while links are not yet
shared. Ask before any push.

### B424 — a value cursor that went through JSON never leaves rows sharing a millisecond

- **Where from:** agent task 4 (comment paging) reported repeats; reproduced.
- **What a user hits:** the paginated API every app writes — hand the client
  `{ createdAt, id }` of the last row, take it back on the next request, pass it
  as `cursor: { after }`. `JSON.stringify` drops the microseconds a
  `default now()` column holds (cosmo keeps them on the `Date` it returns,
  B146), so `after.createdAt` sits _before_ every row in its millisecond. Three
  comments at `.000100`, `.000200`, `.000300`, one per page: in memory the walk
  is `57,58,59`; through JSON it is `57,57,57,…` — **forever**. Any bulk insert
  (several rows per millisecond) makes this an infinite pagination loop. The
  guides teach exactly this shape (`from-kysely.md` "Keyset tokens",
  `querying.md` "Pagination") and say nothing of it.
- **Candidate fix:** a token that round-trips: e.g.
  `client.post.cursorOf(row,
  orderBy)` → an opaque string carrying the keys at
  full precision, accepted by `cursor: { after: token }`, plus a
  `Date`-with-microseconds text form that `after` accepts (intake already
  renders one, `intake.ts`, B146). Decide the surface; whatever lands, the
  guides' keyset examples use it, and a test walks a page boundary inside one
  millisecond through `JSON.parse(JSON.stringify())`.

### B425 — `delete({ force: true })` on a translated row returns its translated columns as `null`

- **Where from:** agent task 2's cleanup printed a warning; reproduced.
- **What a user hits:** `post.delete({ where, force: true })` returns
  `title:
  null, body: null` (typed `string`) and prints
  `post.title read null, but it
  is a required translated column and its row has no translation row — rows
  written outside cosmo … must carry one`,
  which blames the data. A soft delete returns them correctly.
- **Cause (to confirm):** the returning read joins `posts_i18n` after the
  `ON DELETE CASCADE` has removed the translation rows in the same statement.
- **Candidate fix:** read the translated columns before the delete (a CTE over
  the i18n rows ahead of the cascade), so the returned row is the row as it was;
  a pin per verb that hard-deletes (`delete`, `deleteMany` streamed, nested
  `delete`).

### B426 — the installed package carries no guides; messages cite files it does not have

- **Where from:** all four agents; the context-economy lens.
- **What a user hits:** `node_modules/cosmo` has `README.md`, `dist/`, `src/` —
  no `docs/`, no `specs/`. The README links ~40 guides that are not there, so an
  agent reads `src/types/*.ts` by line range (each agent 6–11 such reads).
  Runtime and CLI messages cite `(specs/<file>.md)` in **87** places and a guide
  without a section in 20 (9 name a section); the most-cited specs cost 5k–19k
  tokens to open (`subscriptions.md` 13.6k, `column-refs.md` 19k, `relay-ha.md`
  15.4k). Searching the package also returns every hit twice (`src/x.ts` and
  `dist/x.js`).
- **Candidate fix:** `package.json#files` gains `docs` (not `specs`: 340k tokens
  is a trap for an agent that greps). Every message cites a guide _section_ that
  exists in the package (`docs/x.md "Heading"`), never a spec; a unit test
  resolves each cited file and heading against the shipped `docs/`. Specs stay
  linked from the guides by GitHub URL at the tag (public with 1.0).

### B427 — no entry point for an agent: one guide costs up to 11k tokens to answer one question

- **Where from:** the context-economy lens; the agents' "what would have saved
  the most" answers (an API cheat sheet, the adding-a-table steps, paging
  first/next, errors and outcomes).
- **What a user hits:** an agent has nothing sized for it: the README (4k
  tokens) is a tour, a guide is read whole (Claude Code's Read loads a file),
  and nothing tells it what not to read (`cosmo.metadata.json`,
  `models.base.meta.json` grow with the schema; `src/` vs `dist/`).
- **Candidate fix:** three layers, each loaded only when needed —
  1. a ~20-line project snippet for the user's own `CLAUDE.md` / `AGENTS.md`
     (`getting-started.md` shows it): what cosmo is, the `migrate new` → SQL →
     `migrate` → `models.ts` → `generate` → `subscription-setup` loop,
     `generate
     --check` after a schema change, where to read next, what
     never to read;
  2. `AGENTS.md` at the package root (≤ ~3k tokens): the mental model, the verbs
     and options as one cheat sheet (`findOne` not `findFirst`, `orderBy` one
     object, `pageSize` / value cursors, `skipDuplicates`, `_count`), question →
     guide-section map, the habits from other ORMs that fail;
  3. guides split so no file passes a budget (~3k tokens; `querying.md`,
     `postgres-types.md`, `relay.md`, `live-queries.md`, `errors.md`, … become
     topic files). A unit test holds each layer to its budget. **Re-measure:**
     the four tasks above, same prompts, fresh agents — tokens per task is the
     number the build reports against 86k / 95k / 89k / 113k.

### B428 — CI moves to GitHub's runners: `pull_request` jobs run on khidmat

- **Where from:** the going-public lens. **Decided 2026-10-09:** GitHub-hosted
  runners from now on.
- **What a user hits:** `ci.yml` runs on `pull_request` with
  `runs-on:
  self-hosted` (static, Bun, workerd, consumer jobs) and
  `[self-hosted,
  postgres]` (Node e2e). Once the repository is public, a
  stranger's pull request runs its code on khidmat, a machine that also hosts
  unrelated services. Public repositories get GitHub-hosted minutes free, which
  removes the reason for the machine.
- **Candidate fix:** every job
  `runs-on: ${{ vars.RUNS_ON || 'ubuntu-latest' }}`; drop the khidmat notes in
  the workflow headers, `.github/start-postgres.sh`'s persistence remarks,
  `plans/implementation-state.md` and the routing rule (one e2e suite per
  machine no longer applies; re-check the live-query throttle pins on hosted
  cores). Removing the three runners from the repository and their services from
  khidmat is the user's step.

### B429 — cosmo has no license

- **Where from:** the going-public lens. **Decided 2026-10-09 (interview):**
  widest adoption, no commercial plans, the user personally as holder,
  contributions inbound = outbound.
- **What a user hits:** no `LICENSE`, no `package.json#license`: public code
  with no grant is all rights reserved — nobody may use it.
- **Fix:** `LICENSE` with the Apache-2.0 text, `Copyright 2026 MD. Ibrahim`;
  `"license": "Apache-2.0"`; no NOTICE file; no CLA or DCO (§5). Code in `docs/`
  and everything under `examples/` is **0BSD** (pasted snippets carry no
  obligation): one sentence in `docs/README.md` and the README's new License
  section, `"license": "0BSD"` in each example's `package.json`. Lands before
  the 1.0.0 tag; earlier tags stay unlicensed. The fork keeps the Unlicense.

### B430 — four habits whose compiler error names no fix

- **Where from:** agents 2 and 4 (array `orderBy`, `findFirst`, a hoisted
  `select`); a probe (`createClient` without `custom`).
- **What a user hits:** unlike `skip`/`take`
  (`take needs a cursor; offset
  pages are page / pageSize`), these say nothing
  usable:
  - `orderBy: [{ publishedAt: 'desc' }, { id: 'desc' }]` → TS2322 against a
    four-member union of `OrderBy<ResolveMembers<…>>`; and the read's result
    type falls back, so `.on` then fails too (TS2339).
  - `findFirst` → TS2339 "does not exist on type ModelClient<…>"; at runtime
    `TypeError: client.author.findFirst is not a function`.
  - `createClient<Models>({ connection, metadata })` on a schema with Custom
    columns → TS2345 against
    `ClientOptionsBase<…> & { scalars?… } & { codecs?…
    } & { ...; }` —
    `custom` is never named.
  - a `select` held in a `const` without `as const` → every field optional
    (`number | undefined`); no guide mentions it.
- **Candidate fix:** branded refusals in the house style — an array `orderBy` →
  `'orderBy is one object; its key order is the sort order'`; `findFirst` /
  `findUnique` as `never`-typed members whose text names `findOne` (and a
  runtime `CosmoError` saying the same, not a `TypeError`); a missing `custom`
  names the models that need resolvers. `typing.md` gains the `as const` note.
  Pins in `type-tests.ts`.

### B431 — `cosmo <command> --help` prints the whole 8.3 KB help

- **Where from:** agent task 1.
- **What a user hits:** `cosmo migrate --help` prints every command's options
  (~2k tokens) — the same text as `cosmo --help`. An agent asks for one
  command's help and pays for all of it.
- **Candidate fix:** per-command help (usage, its options, one example; a few
  hundred bytes); `cosmo --help` lists commands with one line each and says
  `cosmo <command> --help`. A unit test holds each block to a budget.

### B432 — backlog numbers in user-facing messages

- **What a user hits:**
  `cosmo generate: the introspection cache predates
  foreign-key actions — re-run cosmo pull, … (B320)`;
  `pull`'s kept-name note ends `(B318)`. A B-number resolves only in this
  repository's archive; to a user or an agent it is noise or a dead end.
- **Candidate fix:** drop B-numbers from every message (they stay in comments),
  cite a guide section instead (B426); a unit test refuses `\(B[0-9]+\)` in
  string literals under `src/`.

### B433 — the public repositories' front doors

- **Where from:** the going-public lens.
- **What a user hits:** a visitor to the fork sees postgres.js's README
  (`npm install postgres`, upstream's Gitter and Twitter) with nothing saying
  what the fork is or that it exists for cosmo (`FORK.md` is not linked). cosmo
  has no `SECURITY.md` (how to report a vulnerability privately) and no
  `CONTRIBUTING.md` (the gate in `CLAUDE.md`, the e2e Postgres, one item at a
  time); `plans/implementation-state.md`'s bootstrap reads as one person's
  machine ("On ibrahim's machine 5432 is …").
- **Candidate fix:** a header on the fork's README (what it adds, link to
  `FORK.md`, "used by cosmo; for general use prefer upstream"); `SECURITY.md`
  (GitHub private vulnerability reporting); `CONTRIBUTING.md` pointing at
  `CLAUDE.md`'s gate; the bootstrap's machine-specific lines generalised (they
  move to local notes).
