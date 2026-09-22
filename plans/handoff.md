# Agent handoff — cosmo, updated 2026-09-22

Work ONE item at a time from the main session (no parallel agents — they share
one Postgres and the scratch-DB names collide). Short-lived branches in the
**main checkout** (`git switch -c <branch>`, merge `--no-ff`, delete the
branch); worktrees are only for parallel work, which this is not.

**Every branch of the 2026-09-18 round has landed**, all three items it left
open, and **B71**, **B70**, **B72**, **B76+B77** and **B78** after them: `main`
carries drift-fixes, B79, read-intake, type-cost, **relay-ha** (`d505d59`),
**B80** (`9d750fb`), **B68's relation half** (`5fc9c75`), **B74** (`4e972fd`),
**B71** (`bc40d8c`), **B70** (`83dd8d1`), **B72** (`f41085a`), **B76+B77**
(`217f2a7`) and **B78** (this branch). **It is not pushed**: `origin/main` is
67+ commits behind, on purpose — pushing is the user's call (below). The fork
(`../postgres`) **is** pushed, at `52ef1bd` / tag `v3.8.3`.

| item               | state                                                              |
| ------------------ | ------------------------------------------------------------------ |
| `relay-ha`         | **merged** `d505d59` — the yieldedTo set fix, gated in full        |
| B80                | **merged** `9d750fb` — groupBy `orderBy` narrowed to `by` in types |
| B68 relation half  | **merged** `5fc9c75` — Node 1045/0 and workers both run since      |
| B74 (the type cap) | **landed** — the table brand and its index; see below              |
| B71 (bad entry)    | **landed** — `generate` reads its own diagnostics; see below       |
| B70 (bad options)  | **landed** — `createClient` checks its options and the artifact    |
| B72 (CLI + tx)     | **landed** — the last of the intake family; see below              |
| B76 + B77 (sizes)  | **landed** — the artifact's data and the cache as JSON; see below  |
| B78 (verify)       | **landed** — `$verify()` + `verifySchema`; see below               |

Environment: `export PATH="$HOME/.flow/bin:$PATH"` (the local `deno` is
ibrahim's flow runtime), and
`COSMO_TEST_ADMIN_URL=postgres://postgres:postgres@127.0.0.1:5433/postgres`.
**The `cosmo-postgis` container does not restart with the machine** — if a suite
dies with `ECONNREFUSED 127.0.0.1:5433`, `docker start cosmo-postgis`. It also
holds a leftover `cosmo_relay_cosmo_tasks` slot in `cosmo_example_tasks` (the
dogfood); leave it.

**Open decisions for the user** (ask, do not act): push `main` now that it is
one gated state; delete the merged worktrees (`.claude/worktrees/drift-fixes`,
`read-intake`, `type-cost`, `agent-a1c8d4a0161eb4a2a` = relay-ha) and their
branches (`drift-fixes`, `read-intake`, `type-cost`, `relay-ha`).

## What's next — nothing is in flight

The intake family is closed: `read-intake`, B80, B68, B71, B70 and B72 checked
everything that comes _in_ — the query, the client's options, the artifact, the
entry file, `cosmo.json`, the command line and `$transaction`'s arguments — the
artifact-size pair (B76 + B77) landed after it, and **B78** (the schema check at
the door) after that. **One item remains open in `plans/backlog.md`**, the one
the B71 branch filed.

**Next, and only if someone wants the shape: B81**, filed by the B71 branch. A
discriminator cannot be added to a relation `pull` emitted — the override is
TS2430 because `BelongsTo`'s two discriminator slots default to `never` — so
single-table inheritance over a real foreign key is not expressible. The
polymorphic-FK case (no constraint, relation authored whole) works and is what
the roundtrip suite exercises. The candidate fix moves the slots into a
contravariant position and touches the read path's narrowing, so it is a
type-layer branch with its own probe → fix → pin loop.

## The last full gate

On B78 (2026-09-22): `test:coverage` **571 passed (551 steps), 0 failed, 62
gated files fully covered** (the new one is `src/client/verify.ts`), Node **1122
/ 0**, Bun unit **485 / 0**, workers smoke ok, `check:docs` **181 snippets in 23
guides**, `bench:types` ok on all five steps, plus lint, `deno fmt --check`,
`deno check tests/unit tests/integration tests/*.ts`, and `pnpm run build`. The
examples were **not** re-pulled or regenerated, deliberately: B78 changes no CLI
output and no artifact field, and `check:docs` already type-checks the new
surface (`$verify()`, `verifySchema`, `SchemaMismatchError`) against
`examples/blog`'s schema. A gate run that dies in every e2e file within a minute
is the `cosmo-postgis` container being down again —
`docker start
cosmo-postgis`, which this branch needed twice.

Before it, on B76 + B77 (2026-09-22): `test:coverage` **558 passed (547 steps),
0 failed, 61 gated files fully covered** (the two new ones are `src/cli/json.ts`
and `src/cli/cache.ts`, which holds code now), Node **1105 / 0**, Bun unit **475
/ 0**, workers smoke ok (loading its fixture as a JSON module), `check:docs`
**179 snippets in 23 guides**, `bench:types` ok on all five steps, plus lint,
`deno fmt --check`, `deno check bench/`, `bench:sizes`, `pnpm run build`, and
both examples re-pulled (base files byte-identical), regenerated (values
identical), `generate --check` current, `tsc` clean, and run on Node, Deno and
Bun.

Before it, on B72 (2026-09-21): `test:coverage` **548 passed (545 steps), 0
failed, 59 gated files fully covered**, Node **1093 / 0**, Bun unit **465 / 0**,
workers smoke ok, `check:docs` **179 snippets in 23 guides**, `bench:types` ok
on all five steps, plus lint, `deno fmt --check`, `pnpm run build`,
`generate --check` current on both examples, and `pull` re-run against both
example databases byte-identical.

Before it, on B70 (2026-09-20): `test:coverage` **529 passed (541 steps), 0
failed, 59 gated files fully covered** (the new file is
`src/client/options.ts`), Node **1070 / 0**, Bun unit **456 / 0**, workers smoke
ok, `check:docs` **179 snippets in 23 guides**, `bench:types` ok on all five
steps, plus lint, `deno fmt --check`, `pnpm run build`, and `generate --check`
green on both examples with their metadata artifacts unchanged.

Before it, on B71: `test:coverage` **514 passed (541 steps), 0 failed, 58 gated
files fully covered** (the ten new steps are B71's), Node **1055 / 0**, Bun unit
**441 / 0**, workers smoke ok, `check:docs` 178, `bench:types` ok, plus lint,
`deno fmt --check`, `pnpm run build`, and both examples' artifacts unchanged.

`lifecycle_test.ts`'s "registered and disconnected before the transport came up"
step is a **race**, and losing it fails the coverage gate rather than the test:
the step waits a fixed 400 ms for the in-flight transport start to settle, and
under a full-suite load B70's first gate run did not get there, so `live.ts:958`
and `transport.ts:139-141` — the "stop() arrived while the transport was coming
up" release — went uncovered while every test passed. Run alone the file covers
them; a re-run covered them. If a gate run misses exactly those three lines,
that is what it is.

`deno check tests/` **fails on `tests/workers/worker.ts` and did before this
branch** — that file belongs to the workers pnpm workspace, whose deps the root
check cannot see, and `deno task check` does not include it. Check the rest with
`deno check tests/unit tests/integration tests/*.ts`, which is clean.

Before it, on B74: `test:coverage` **514 passed (531 steps), 0 failed, 58 gated
files fully covered**, Node **1045 / 0**, Bun unit **441 / 0**, workers smoke
ok, `check:docs` 178, `bench:types` ok against the lowered ceilings, plus lint,
`deno fmt --check`, `pnpm run build`, and both examples re-pulled and checking.

Before it, on the relay-ha merge (the tree B80 and B68 built on):
`test:coverage` **507 passed (531 steps), 57 gated files fully covered**, Node
**1038**, Bun unit **434**, `check:docs` 178. B80 was type-only (check,
`deno check tests/`, check:docs, bench:types, lint, fmt, build). B68's own full
gate is recorded in its section below.

## B78 — the schema check at the door

The full account is in `plans/implementation-state.md` ("The schema check at the
door") and `plans/backlog.md` B78; the short version:

- **Two surfaces.** `client.$verify()` runs the check on demand (what a boot
  sequence or readiness probe awaits — `createClient` is synchronous and cannot
  throw the answer), and `createClient({ verifySchema: true })` runs it once at
  construction with **every statement waiting on it** (the gate sits in
  `execute.ts#runStatement` and `runCursor`). Off by default, and deliberately
  never switched on by an environment variable: `src/client` reads no runtime
  APIs by design, and workerd has no ambient environment to read.
- **`SchemaMismatchError`, a new `CosmoError`** carrying `differences` — put to
  the user as a choice, because `SchemaDriftError` is a `DatabaseError` whose
  `code` and `cause` are both required and neither exists when cosmo read the
  catalog itself. `specs/errors.md`'s future-work promise of "the same
  `SchemaDriftError`" is superseded there, with the reason in its Decisions
  table.
- **Probed, not assumed:** `information_schema.columns` reports no
  materialized-view columns at all and is privilege-filtered — both would be
  false "dropped" reports — so the check reads `pg_attribute`, the catalog
  `pull` itself read. Nullability is not compared because `extract.ts` records a
  generated `TsVector` column as non-null and the catalog says nullable;
  comparing it would fire on the repo's own fixture. Type **is** compared (the
  `ALTER COLUMN … TYPE` case no 42703 raises), with `format_type()`'s
  search_path qualification compared away.
- **A failed check is not a mismatch**: only `SchemaMismatchError` holds the
  gate shut, so a boot-time connection blip cannot poison a client for its whole
  life. `tests/integration/verify_test.ts` proves it by building a client
  against a database that does not exist yet and then creating it.

## B76 + B77 — the artifact's data and the cache, as JSON

The full account is in `plans/implementation-state.md` ("The artifact's data and
the cache, as JSON") and `plans/backlog.md` B76/B77; the short version:

- **`generate` writes `cosmo.metadata.json` beside `cosmo.metadata.ts`**, and
  the module imports it with `with { type: 'json' }` and casts it. At 200 tables
  the import fell from 128–180 ms to 8–10 ms on Deno cold, ~75 → ~5 ms on Node
  (above Node's fixed ~48 ms for a first `.ts`), 34 → 4–9 ms on Bun. The
  type-check half was smaller than filed: ~100 instantiations, 0.2–0.3 s.
- **Both filed fixes said "compact"; `deno fmt` undoes compact JSON** (it runs
  over `examples/` in CI). The user chose the fmt-stable layout
  (`src/cli/json.ts`, dprint's own rules, probed at 80/81 columns) plus trimming
  the cache's `false` column flags (`cacheVersion: 2`, v1 still read): cache 804
  → 577 KB.
- Both examples were re-pulled and regenerated through the symlink recipe (base
  files byte-identical, artifact values identical) and run on Node, Deno and
  Bun; the workers smoke fixture is a JSON module now, so workerd's half is a CI
  job. `deno task check` inside an example **fails through the symlink and
  passes against the pinned install** — Deno's npm `.d.ts` resolution does not
  apply to a symlink target outside `node_modules`; not a regression.

## B72 — what the CLI and `$transaction` took on trust

The last of the intake family. The full account is in
`plans/implementation-state.md` ("What the CLI and `$transaction` took on
trust") and `plans/backlog.md` B72; the short version:

- **Two of the filed items were worse than filed, both probed.**
  `isolationLevel` was a working injection on the manual form (a parameterless
  `unsafe()` is the simple protocol: `'serializable; drop table t; commit'`
  dropped the table), and a publication name with a capital letter **streamed
  nothing** — created quoted, read unquoted by the stream and folded to lower
  case, with the fork reconnecting in a loop and no `error` event.
- **Rules**: `$transaction`'s options are checked by the function that writes
  each one, before anything is reserved; the publication is `[a-z0-9_]{1,63}`
  (the fork's slot-name rule) at every entry — the option, the artifact,
  `cosmo.json`, `--publication`; `cosmo.json` key sets are closed; each command
  refuses flags it does not read (`--url`/`--config` excepted —
  `migrate --check` used to apply everything), repeated single-value flags and
  stray positionals; a URL must be `postgres://`/`postgresql://`, never echoed;
  database and network failures read as message plus code.
- **Found on the way and fixed**: `pull` never read a user schema named `pgboss`
  (`LIKE 'pg_%'`'s `_` is a wildcard); `pull --base x` without `.ts` wrote the
  cache over the base, and `--base` equal to `--entry` overwrote the user's
  models; the manual form's failed `SET LOCAL` released its connection inside an
  aborted transaction (every later query on it: `25P02`); two of B70's messages
  quoted connection strings, passwords included; and `docs/live-queries.md`
  printed `--replica-identity-full comments posts`, which set `comments` and
  silently dropped `posts` — the positional check now refuses it with "repeat it
  for each", and the guide repeats the flag.
- **Decided against**: a proxy naming an unknown model (`client.nope`) —
  Fastify's `decorate` reads `.getter`/`.setter` off the value it is handed, and
  a thenable check `.then`; a throwing trap crashes them. `specs/errors.md`
  Decisions has the row.
- **A coverage-merge trap, for next time**: a `for…of` with `continue` and
  `return` inside had its zero-iteration branch taken in the unit suite alone
  and counted zero in the full run's merged lcov. It became a `findIndex`. If
  the gate misses a branch the file covers alone, compare `deno test --coverage`
  on that one file before hunting for a missing test.

## B70 — `createClient` checks its options and the artifact

Two steps at the edge, both before a pool is opened or a timer armed.
`src/client/options.ts` is the options step: a plain object, `connection` and
`metadata` present, every key set closed at every depth with a did-you-mean
(`subscribe: { throtle: 50 }` was a knob that read as configured and was not),
and each member the container its key means — `connection` one of its three
forms, a millisecond window a finite non-negative number, a cap a whole number.
`buildSchema` is the artifact step: the members the client reads are there and
are their kind, every member that names a column names a declared one, every
`decode` is a family this library knows, and each `schema.table` is claimed by
one model.

**What a value means stays with its owner** — the slot name with the fork's
regex, the relay's URLs with `validateRelayOptions`, `cache.reads`'s values with
`resolveReadCache`, the artifact's referential checks with their own messages.
That is what kept every existing message reachable; it is B71's lesson applied
on purpose instead of discovered. One branch did go dead: `where.ts#rosterFor`'s
"no operators for decode family" was the only thing that ever noticed a bogus
`decode`, and only if you filtered on that column — it is now a
`deno-coverage-ignore` range, and the e2e case that pinned it pins the refusal
at `createClient` instead.

Measured, once per client: the options walk is **3 µs**; the artifact pass takes
`buildSchema` from **0.77 ms to 1.57 ms at 200 tables / 2,400 columns** and from
49 µs to 123 µs at ten. Docs: `specs/metadata.md` "Runtime intake" (both steps
and the numbers) and its unknown-`decode` edge case (which claimed the version
gate caught it — it never did), `specs/errors.md`'s refusal table,
`docs/errors.md` "The client's own options".

## B71 — `generate` reads its own diagnostics

`extract.ts` refuses the program's **syntactic** diagnostics before extraction
and the entry's and base's **semantic** ones after it — the order matters: the
extractor's own messages name the model, the property and the rule, and an entry
that does not type-check is exactly the file they are for, so the compiler
speaks only for what it alone knows. Either way nothing is written. Scoped to
those two files because whole-program semantics cost 1.0 s against 0.71 s on a
project that imports cosmo as source, all of it re-checking cosmo. Also landed:
`DeletedAt` needs a nullable timestamp column, `Version` a NOT NULL integer one,
and `--metadata` / `--classes` refuse the entry file, the base file, each other
and any non-`.ts` path. Docs: `specs/cli.md` (the generate steps and the
override bullet), `specs/soft-delete.md`, `specs/timestamps-versions.md`,
`specs/metadata.md`, `docs/soft-delete.md`, `docs/timestamps-versions.md`,
`docs/testing.md`.

One capability came out and is filed as **B81**: the extractor's branch that
read a discriminator off a cache-derived relation was reachable only from an
entry file that cannot type-check, so it is gone.

## B68's relation half — relation ops at intake

`src/client/relation-ops.ts` (new): the documented op shapes per relation kind
and verb (moved out of `validate.ts`, which now imports them — one table for the
validators and the compiler), plus `checkRelationOp`, called from
`mutate.ts#partitionData` — the one split both walkers reach their relations
through. Pins: `tests/unit/relation_ops_test.ts` (every kind, both verbs, whole
messages), `tests/unit/mutate_test.ts` (through the compilers),
`tests/unit/validate_test.ts` (the validators refuse an empty nested write in an
update too). Docs: `docs/errors.md`, `specs/errors.md` (table row),
`specs/query-compilation.md` (intake). Decided:
`connect.create: [undefined,
{ … }]` (index-aligned) stays legal; a
single-object `where` on a to-many connect in an update is refused
(undocumented, unused).

Merged `5fc9c75` (code `5c164b9`). **Its full gate:** `test:coverage` 514 passed
(531 steps), 0 failed; the gate's one finding — two `shape.required ?? []`
fallbacks no shape reaches — was fixed by making a fields shape's `required`
mandatory, then re-measured from the unit suite: `relation-ops.ts` 222/222
branches, `validate.ts` 577/577. Both later ran clean on `main`: Node **1045
passed / 0 failed** (1038 before B68), and `test:workers`. Known:
`cache: a hit costs less than 10% of a
miss` is timing-based and can fail under
coverage instrumentation when the unit suite runs alone (11.9 % once); it passed
in the full run.

## B74 — the nominal registry index, landed

`pull` writes each base's table into it as a call signature —
`(table: never): 'public.posts'` — and `RegisteredKey` reads it through
`TableIndex`, a table -> key map built once per registry, instead of comparing
every registered model against the target. Unbranded targets keep the structural
scan, so hand-written models and bases pulled before this still resolve. The
full story, the numbers and the two wrong turns are in
`plans/implementation-state.md` ("B74 — the nominal registry index") and
`plans/backlog.md` B74; the short version:

- including a hub went **23K / 301K / 1.16M / 4.56M -> 7.9K / 29.9K / 59.3K /
  118.1K** at 50 / 200 / 400 / 800 tables, quadratic to linear;
- **the lookup's spelling was the whole cost** — keeping an indexed access total
  walks the key union once per lookup (1.06M, or 2.03M the other way, on the
  200-table translated first query), where `Index extends Record<Id, infer
  K>`
  does not (95.6K);
- the brand cannot be written as an arrow type; the return swallows the
  conditional's `?`. It goes in braces:
  `{ (table: never): infer Id extends
  string }`.

---

# The drift-fixes blocker — how it resolved (2026-09-19)

B59's runtime half is the publication re-check in `src/client/live.ts`: a table
dropped and recreated leaves a table-list publication silently, so a
subscription on a table the stream has not named since transport start re-checks
`pg_publication_rel` and fails loudly.

Three separate defects were tangled together; all three are fixed.

1. **The check issued one catalog statement per table**, serialized on the
   caller's pool — twelve round trips for a twelve-table registration. Now one
   batched statement per registration.
2. **Gating the first read on the check was built, measured, and rejected.** It
   buys a guarantee (a subscription can never emit before being told it cannot
   watch its table) at a real cost: it puts every first subscription on a fresh
   client in its own tick, so identical subscriptions created together stop
   sharing one statement. `live_test.ts`'s late-joiner step measured it — `+3`
   refreshes / `+1` ride against the pinned `+2`/`+2`, and which pair lost the
   ride varied run to run. The check now rides alongside the read, which is all
   `specs/subscriptions.md` ever promised: that it happens and that it fails
   loudly. The spec now also states that the error may land one `data` after the
   fact, and why. The price: the catalog statement lands wherever its round trip
   finishes, sometimes inside a window a statement-count pin is measuring. The
   live matrix drops it in the driver's `debug` hook, exactly as it already
   warms the array-type fetch away — those pins are about the read path's
   statement economy, and `subscription_test.ts` owns the check's own behaviour.
3. **An unrelated test fragility the gate exposed.** The i18n step waited for
   the second of two subscriptions with `next()`, which by design only sees
   emissions _after_ the call. Two first reads race on the pool, so the step had
   been passing on whatever order the engine happened to produce; the gate
   reversed that order and the step hung on an emission that had already fired.
   It uses `seen()` now, which cannot miss one.

**How it was found**, for the next time something like this comes up: a
`COSMO_DBG=1` console tap on `register` / `ensureTransport` / `runNow` / `run` /
`consume` / `markStale` (using `globalThis.Deno?.env.get(...)` — `src/client`
may not import runtime APIs). Two readings settled it. The first showed the
gated read was deferred by only 3 ms and then succeeded, and that _nothing at
all_ arrived for the next 8 seconds — which killed every theory about the
deferral corrupting throttle state. The second added a probe inside the test
after the write; it never printed, which proved the step had hung _before_ the
write, on the wait, not on the engine.

---

# B79 — the fork's failed-retry error (2026-09-19)

**The fork half is built, committed and tagged locally; it is NOT pushed.**
`../postgres` (`/home/ibrahim/Projects/postgres`) is at `52ef1bd`, tagged
`v3.8.3`. `ReadyForQuery` answered a failed retry with `query.retried`, the
error that _triggered_ the retry; it now reports the retry's own error and keeps
the trigger as `error.cause`. FORK.md documents it, the version is bumped, the
generated `cjs/`/`deno/`/`cf/` trees are rebuilt, and the fork suite is **278
passed / 0 failed** (9 ignored, the usual local skips).

The regression test drives the real sequence — cache a plan with
`insert ... returning *`, invalidate it with `add column`, re-run with a value
the column cannot hold. Without the fix it reads
`'22001 0A000' != '0A000 undefined'`.

## What it does to cosmo, measured

**This changes B63's behaviour and cosmo cannot adopt it silently.** Inside a
transaction the driver's own retry cannot succeed (the server has already
aborted), so the retry fails — which is exactly the path B79 changed. Measured
against the local fork:

```
top-level code   : 25P02  exec_parse_message
                   current transaction is aborted, commands ignored ...
cause[0]         : 0A000  RevalidateCachedQuery - cached plan must not change result type
```

`src/client/transaction.ts`'s `staleCachedPlan()` matches
`code === '0A000' && routine === 'RevalidateCachedQuery'` on the **top-level**
error, so under 3.8.3 it stops matching and `retry: true` stops retrying a
migration-invalidated plan. `tests/integration/transaction_test.ts:513`
(`assertSame(raw.code, '0A000', ...)`) fails for the same reason.

## How it closed

1. Fork `52ef1bd`, tagged and **pushed** as `v3.8.3`.
2. cosmo's pin moved to `#v3.8.3` in the same commit as the predicate, because
   the two cannot be separated: bumping the pin alone turns B63's retry off.
3. `staleCachedPlan()` reads `error.cause` as well as the top-level error, the
   e2e pin expects `25P02` with the `0A000` cause, and `specs/transactions.md`
   "Retry" states both spellings.

The repro and the interaction probe were throwaway scripts in the session
scratchpad; both are short enough to rewrite from this section.
