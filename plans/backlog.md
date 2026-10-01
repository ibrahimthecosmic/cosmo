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
B-number in the archive, or in this file (B232 at this writing).

Ordering within a section is by judged value, highest first. Assessment rounds
file their findings as one section each, newest first.

The tenth round (B208–B224) landed 2026-10-01, after the ninth (B195–B204) and
B205–B207 (test races found around v0.14.0); all are archived in
`plans/history/backlog-landed.md`.

## The 1.0 surface, the consumer's compiler (assessment 2026-10-01, eleventh round)

Asked how many rounds stand between here and 1.0.0, the answer was an exit
condition, not a count: two rounds in a row with no breaking change and no
silent wrong result, after a review that freezes what 1.0 promises. This round
is that review, plus the lens that it needs beside it. One session, no agents.
Probes in the git-excluded `probe/round11/`:

- `surface/` — `types.txt` (every exported type name), `undoc.txt`,
  `internal.txt`, `emitted.txt` (the names `pull`/`generate` write).
- `consumer/` — the blog example's `src/` against the local build (symlinked
  `node_modules/cosmo`), database `cosmo_probe_r11_blog` (a template copy of
  `cosmo_example_blog`); `src/lib.ts`/`lib2.ts` are the declaration-emit probe,
  `src/nonstrict.ts` the non-strict one, `tsconfig.p*.json` the variants.
- `art/` — a one-table project with an enum in schema `app`
  (`cosmo_probe_r11_art`), for the artifact and CLI probes.
- `cjs/` — a CommonJS consumer.
- `tsconfig.tt.json` — `tests/type-tests.ts` under a plain `tsc`. The other
  compilers came from `npm i typescript@{5.5.4,5.8.3,5.9.2,6.0.3,7.0.2}` in a
  scratch directory; `deno` 2.20 bundles TypeScript 6.0.3.

Two lenses:

1. **The 1.0 surface.** Everything a consumer's code, scripts or files can
   depend on: the runtime exports of `cosmo` and `cosmo/migrate`, every exported
   type name, every key on a live client, model client, query promise and
   transaction client, the error classes, `ClientOptions` and the per-verb
   options, the CLI's commands, flags, output and exit codes, `cosmo.json`, and
   the on-disk formats (metadata artifact, base files, pull cache). Filed
   **B225**, **B226**, **B230**, **B231**. What held:
   - Every duration knob is milliseconds (`queryTimeout`, `statementTimeout`,
     `lockTimeout`, `$disconnect({ timeout })`, `subscribe.throttle`); the one
     driver knob in seconds is converted at the boundary.
   - `limit` on the claim form is Prisma's own spelling for a bulk bound, so
     `take` (reads) beside `limit` (bulk writes) is not a wart.
   - `cosmo.json` refuses an unknown key with its nearest match; the pull cache
     is versioned (`cacheVersion: 2`) and an older CLI refuses a newer cache.
   - The documented typing names (`Client`, `ClientModel`, `TransactionClient`,
     `ModelClient`, `Result`, `FindManyArgs`, `Where`, `Subscription`,
     `SubscriptionData`, `RowStream`, `QueryPromise`) are all exported.
2. **The consumer's compiler.** The blog's `main.ts`/`seed.ts`, a library-style
   `lib.ts`, and `tests/type-tests.ts` under the settings real projects use:
   TypeScript 5.5, 5.8, 5.9, 6.0 and 7.0 (`typescript@latest` is 7.0.2 as of
   this round); `strict` off, `strictNullChecks` off,
   `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`,
   `noPropertyAccessFromIndexSignature`, `skipLibCheck: false`; `declaration`;
   `moduleResolution` `nodenext`/`bundler`/`preserve`; an emitting `tsc → dist`
   build; and a CommonJS consumer. Filed **B227**, **B228**, **B229**, **B232**.
   What held:
   - `exactOptionalPropertyTypes` and `noPropertyAccessFromIndexSignature`: no
     error inside cosmo's types or the generated files.
     `noUncheckedIndexedAccess` errors only on the user's own `rows[0]`.
   - `skipLibCheck: false` is clean on 5.8 and newer (5.5's errors are in
     `@types/node`).
   - `bundler` and `preserve` resolution check clean. The generated files' `.ts`
     imports are all type-only, so they need no `allowImportingTsExtensions`.
   - An emitting build (`nodenext` + `rewriteRelativeImportExtensions`)
     compiles, copies `cosmo.metadata.json` to `outDir`, and runs `main.ts` end
     to end against Postgres.
   - Declaration emit of 14 verbs (selects, includes, `_count`, pages, streams,
     mutation streams, transactions, `groupBy`, translated reads) references
     only `import("cosmo")`, no deep path.
   - TS 7.0.2 checks the whole regression suite clean, in 5.6 s against 19.9 s
     for 5.9.

No decisions yet: each item's candidate fix waits for the user.

### B225 — nothing says what 1.0 promises, and 310 type names would be frozen by default

- **What a user hits:** nothing yet, which is the point. Today every release may
  break anything (0.x). At 1.0 the promise has to name what it covers, and the
  default is everything reachable:
  - `src/types/mod.ts` re-exports all eight modules with `export *`, and
    `src/mod.ts` re-exports that with `export type *`. That is **310 public type
    names**. 78 appear in `docs/`, the README or the example, and 35 more are
    names `pull`/`generate` write into a user's files. The rest are machinery:
    tag interfaces (`AutoTag`, `FKeyTag`, `HasManyThroughTag`, …), key selectors
    (`FKeyKey`, `NullableKey`, `TsVectorKey`), `*Part` picks, `KeyNotOfType`,
    `UnorderablePgType`, the Standard Schema plumbing (`StandardSchemaSuccess`,
    `StandardSchemaSyncProps`, …). 29 of them are named in no guide, spec or
    emitted file. A rename of any of them after 1.0 breaks someone who imported
    it.
  - Nothing pins the export set. A name added, removed or renamed by a refactor
    shows up in no test and no diff a reviewer reads.
  - Every query promise carries a string-keyed `__queryPromise: true`, at
    runtime and in its type (`src/types/results.ts:38`), so it shows in
    autocomplete beside `then` and `toSQL`.
  - The driver is part of the surface without being named as such: `connection`
    takes the fork's `Sql`, `$execute` _is_ the fork's tagged template, and
    errors cosmo does not map "keep the driver's shape". A major of the fork is
    then a major of cosmo.
  - No support window is written as a promise: Node ≥ 26, Deno ≥ 2.9 and
    Postgres ≥ 13 are stated as facts, TypeScript not at all (B229).
- **Where:** `src/mod.ts`, `src/types/mod.ts`, `src/client/query-promise.ts:39`;
  no document holds a compatibility policy.
- **Candidate fix:** write the 1.0 contract as one document
  (`docs/compatibility.md` or a section of the README). It lists what is
  covered: runtime exports; a named list of public types; `ClientOptions` and
  the per-verb options; the error classes and their fields (B231); the CLI's
  commands, flags and exit codes (B230); `cosmo.json` keys; the artifact, base
  file and cache formats (B226); the driver surface reached through `$execute`
  and `connection`; and the support windows. It also lists what is _not_
  covered: error message text, SQL text, `toSQL()` output, `$metrics` key
  additions. Then make the code match:
  - Split the type barrel into a public list and the rest. Machinery stays
    exported, so declaration emit can name it (B228). It moves behind a
    clearly-internal entry or is marked `@internal`, and the policy excludes it.
  - Add a surface snapshot: a checked-in list of every runtime and type export
    name of both entries, and a test that fails on any difference. Changing the
    surface then means editing that file, which a reviewer sees.
  - Make `__queryPromise` a symbol brand.
  - Decide whether `$execute` stays the driver's template, so that the fork's
    API is in the contract, or becomes a cosmo-owned type covering only what
    cosmo promises.
- **Repro:** `probe/round11/surface/` (the lists);
  `probe/round11/consumer/src/surface.ts` prints the runtime exports and every
  key on a client, model client, query promise and transaction client.

### B226 — the metadata artifact does not say which cosmo wrote it, so version skew is never detected

- **What a user hits:** the last two releases' upgrading notes start "re-run
  `cosmo pull` and `cosmo generate`". A user who upgrades and skips that gets no
  error. Instead:
  - **Older artifact, newer runtime:** members added since then are optional,
    and their absence means the old behaviour. An artifact from before B142 has
    no `cast`/`extensions`, so the compiler casts through the unqualified
    `pgType` again. One from before B106 has no `nondeterministic`, so live
    queries give a nondeterministic-collation column an equality key again. Both
    are fixed bugs silently returning, and the comments in
    `src/types/metadata.ts:42` and `:187` say so.
  - **Newer artifact, older runtime** (a monorepo with two cosmo versions, or a
    CI generate step that is ahead of a deploy): unknown members are ignored at
    every level. The probe added an unknown member to the envelope, to a model
    and to a column, and the query ran and returned rows. A fact the newer
    generator recorded so the runtime would act on it is dropped.
  - `"version": 1` has not moved through all the additive changes, while the
    pull cache bumped its own version and refuses a mismatch.
- **Where:** `src/cli/generate.ts` (what the artifact records),
  `src/client/schema.ts:490` (the version gate) and its member tables.
- **Candidate fix:** `generate` records the cosmo version that wrote the
  artifact (`generatedBy`) and the artifact format's minor version. The runtime
  then checks both:
  - It refuses an artifact older than the oldest format it trusts. The message
    names both versions and says to re-run `cosmo generate`. A release whose fix
    needs a regenerate bumps that floor, which turns its upgrading note into the
    error itself.
  - It refuses an artifact from a newer format, rather than dropping members it
    does not know. Or it refuses only unknown members, if additive minors should
    stay readable by older runtimes. That choice is the contract question.
  - `$verify` reports the same skew.
- **Repro:** `probe/round11/art/` — `src/q.ts` with three unknown members added
  to `src/cosmo.metadata.json` (re-run `generate` to restore it); the
  `metadata.ts` comments cited above for the older-artifact direction.

### B227 — without `strictNullChecks` the type layer collapses: `findMany` types as a stream and rows as `{}`

- **What a user hits:** a project with `"strict": false`, or with
  `strictNullChecks` turned off (common in codebases migrating from JS),
  compiles the blog's `main.ts` with **50 errors**, every one inside correct
  cosmo usage:
  - `findMany({...})` resolves to the `RowStream` overload, so the result cannot
    be indexed (`TS7053 … can't be used to index type
    'RowStream<…>'`).
  - Selected and included rows are `{}`
    (`Property 'id' does not exist on type '{}'`).
  - Callback parameters fall back to implicit `any`.

  With `strict: false` but `strictNullChecks: true`, there are 0 errors, so
  `strictNullChecks` alone does it. Without it, `undefined` is assignable to
  everything, so the overloads keyed on `stream?: true` / `subscribe?: true` and
  the `undefined`-defaulted select/include parameters all match the wrong
  branch. The README's tsconfig has `"strict": true` as "known to work", but
  nothing says it is required, and nothing refuses the setting. A Prisma user
  porting a non-strict project meets a wall of errors that point at cosmo's
  types.
- **Where:** the overload sets in `src/types/client.ts`; README §tsconfig;
  `docs/getting-started.md`.
- **Candidate fix:** state the requirement (`strictNullChecks`, hence `strict`),
  the way Zod and tRPC do, and add a tripwire. When `undefined extends string`
  (strictNullChecks off), `createClient`'s options type demands an impossible
  member whose name is the message
  (`'cosmo requires strictNullChecks (or strict) in tsconfig.json'`), so the
  first error a user reads says what to change instead of 50 lines about
  `RowStream`. Pin it with a probe file checked under `--strictNullChecks false`
  that expects exactly that one error.
- **Repro:** `probe/round11/consumer`, `tsc -p` with `"strict": false`, or
  `--strict --strictNullChecks false` over `src/main.ts src/seed.ts`;
  `tsconfig.p1.json` is the `strict: false` + `strictNullChecks: true` control.

### B228 — declaration emit fails on a live query or an aggregate: `ResolveMembers` cannot be named

- **What a user hits:** a package in a monorepo, or any project with
  `"declaration": true`, that exports a helper returning a live query or an
  aggregate fails to build:
  `TS4023: Exported variable 'live' has or is using name 'ResolveMembers' from
  external module ".../types/client" but cannot be named.`
  This hits `findMany({ subscribe: true })`, `findOne({ …, subscribe: true })`
  and `aggregate(...)`, on TS 5.9 and on 7.0.2 alike. Fourteen other verb shapes
  emit cleanly. The same error appears under `strictNullChecks: false` for a
  plain `findOne`. The user has to annotate the return type by hand, with types
  they cannot name either.
- **Where:** `src/types/client.ts:270` — `type ResolveMembers` is not exported,
  and the subscription and aggregate result types expose it unevaluated.
- **Candidate fix:** export `ResolveMembers` (as machinery, B225), or have those
  result types go through an exported alias (`ClientModel`) so the emitted
  `.d.ts` can write them. Pin it with a declaration-emit test: a fixture
  exporting one helper per verb and option shape (the 17 in
  `probe/round11/consumer/src/lib*.ts`), compiled with
  `declaration: true, emitDeclarationOnly: true`, expecting zero errors and only
  `import("cosmo")` references. That test is also what keeps B225's
  internal/public split honest.
- **Repro:** `probe/round11/consumer`, `tsc -p tsconfig.p2.json` (TS 5.9) and
  the same with TS 7.0.2.

### B229 — the type layer is verified under one compiler, TypeScript 6.0 via Deno, and the supported range is unstated

- **What a user hits:**
  - `deno task check` and CI check `tests/type-tests.ts` with the TypeScript
    bundled in Deno (6.0.3 in Deno 2.20). Under a plain **`tsc` 5.9.2 or
    5.9.3**, the suite fails 6 pins (lines 1311/1313, 2908/2910, 5965/5968). The
    shape is still refused, but the error lands on the call's argument instead
    of the property the `@ts-expect-error` sits above, so the directive is
    unused and the next line errors. 5.9 is the version `package.json` depends
    on and the example pins.
  - 5.5 and 5.8 pass the suite, but fail the generated `cosmo.metadata.ts`
    (`TS2732 … Consider using '--resolveJsonModule'`). The README's "known to
    work" tsconfig omits that flag; 5.9 and newer infer it under `nodenext`.
  - TypeScript 7.0.2 is `typescript@latest` and passes everything, 3.5× faster,
    but nothing in CI runs it, so a regression there would ship.
  - No document states which TypeScript versions cosmo supports.
- **Where:** `deno.json` tasks, `.github/workflows/ci.yml`, README §Install,
  `tests/type-tests.ts` at the three pins.
- **Candidate fix:** state a range, for example "TypeScript 5.9 through 7.x" (or
  5.5+ with `resolveJsonModule` in the README tsconfig). Add a CI job that
  checks `tests/type-tests.ts`, the example and B228's emit fixture with plain
  `tsc` at the floor and with TS 7 (`typescript@7`). Rewrite the six pins so the
  directive covers the whole call; a one-line call makes the error position
  compiler-independent.
- **Repro:** `tsc -p probe/round11/tsconfig.tt.json` with each compiler;
  `probe/round11/consumer/tsconfig.probe.json` for the example.

### B230 — the CLI's exit codes cannot tell "found something" from "failed", and there is no `--version`

- **What a user hits:**
  - Every failure exits **1**: pending migrations (`migrate status`), drift
    (`generate --check`), a refused connection, a missing entry file, an unknown
    command, an unknown flag. A CI step
    `cosmo migrate status || ./apply-migrations.sh` reads a database outage as
    "migrations pending", and a `generate --check` gate cannot tell a stale
    artifact from a broken config. At 1.0 these codes are contract that scripts
    have been written against.
  - `cosmo --version` is an unknown option. With B226 in mind, "which cosmo
    wrote this" has no answer from the command line either.
  - An unknown option prints node's raw `parseArgs` text
    (`Unknown option '--version'. To specify a positional argument starting with
    a '-', place it at the end of the command after '--', as in '-- "--version"`)
    and then the whole 100-line help on stderr, where the near-miss hint
    `cosmo.json` gives for its own keys would do.
- **Where:** `src/cli/main.ts` (argument parsing, help, exit paths),
  `src/runtime/` (the exit adapter).
- **Candidate fix:** give the exit codes meaning, and write them in
  `specs/cli.md` and `--help`. A common shape:
  - 0: ok
  - 1: the check found something (pending, drift, modified)
  - 2: usage or config error
  - 3: could not reach the database
  - 130: interrupted (already in use)

  Add `--version` / `-v`, printing the package version. Map `parseArgs` errors
  to cosmo's own line with the nearest flag, and print the help only on `--help`
  or a bare `cosmo`.
- **Repro:** `probe/round11/art/exit-codes.sh` runs every case above and prints
  each exit code.

### B231 — the error classes' constructors are public and positional, and a refusal carries no code

- **What a user hits:**
  - All 21 error classes are exported, so their constructors are public API.
    Their signatures are internal and inconsistent:
    `NotFoundError(message, model, verb)`,
    `VersionConflictError(model, verb, expected)`,
    `QueryTimeoutError(model, verb, timeoutMs)`, `DatabaseError(message, info)`.
    `new UniqueViolationError('x')` throws a `TypeError` inside the constructor
    (`reading 'cause'`). A user's tests that stub a repository to throw
    `NotFoundError` (round 8's lens) will be written against these orders, and
    then every reorder is breaking. No guide shows constructing one.
  - 208 `new CosmoError(...)` sites raise a bare `CosmoError` that has only a
    message. `docs/errors.md` says one with no `code` and no `cause` is a
    refused query shape, but a program that wants to tell "misspelled option"
    from "unsupported surface" from "invalid metadata" can only match on message
    text, which B225 would exclude from the contract.
- **Where:** `src/client/errors.ts`; `docs/errors.md` §"Queries cosmo refuses
  itself".
- **Candidate fix:** pick one of two contracts.
  - **Constructors are not API:** document that cosmo constructs its errors,
    mark the constructors `@internal`, and offer test doubles another way (for
    example `NotFoundError.for({ model, verb })`).
  - **Constructors are API:** give each class one options-object constructor
    (`new NotFoundError({ model, verb, message? })`), with `message` derived
    when omitted.

  Either way, give cosmo-raised refusals a stable machine field
  (`error.reason: 'unknown-option' | 'invalid-metadata' | …`, a short closed
  set), so message text can stay out of the contract.
- **Repro:** `probe/round11/consumer/src/surface.ts` (its last three lines);
  `grep -rc 'new CosmoError(' src`.

### B232 — `require('cosmo')` fails, though `tsc` accepts it and the code would load

- **What a user hits:** a CommonJS project on Node 26 (`"type": "commonjs"`, or
  a `.cts` file) calls `require('cosmo')` and gets
  `ERR_PACKAGE_PATH_NOT_EXPORTED: No "exports" main defined`, and the same for
  `cosmo/migrate`. Two things make this worse than an ESM-only package:
  - `tsc` accepts `import { createClient } from 'cosmo'` in a `.cts` file under
    `nodenext` with no error, because the `types` condition is unconditional, so
    the failure only appears at runtime.
  - `require()` of `dist/mod.js` and `dist/migrate.js` directly works (Node 26's
    `require(esm)`; the graph has no top-level await). Only the exports map is
    in the way.
- **Where:** `package.json#exports`: each entry has only `types` and `import`.
- **Candidate fix:** either support it, by adding `"default"` beside `import` on
  both entries plus a smoke test that `require`s both from a `.cjs` file in CI,
  or refuse it in types too, by nesting `types` under `import` so a `.cts`
  import fails at compile time. Supporting it costs one line, and it is what
  Node 26's `require(esm)` exists for. Keeping the graph free of top-level await
  then becomes a rule the smoke test holds.
- **Repro:** `probe/round11/cjs/a.cjs` (runtime) and `b.cts`
  (`tsc --module
  nodenext`, 0 errors).
