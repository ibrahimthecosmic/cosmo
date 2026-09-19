# Agent handoff — cosmo, updated 2026-09-20

Work the branches ONE AT A TIME from the main session (no parallel agents — they
share one Postgres and the scratch-DB names collide).

**`main` is at the merge of `drift-fixes`, B79, `read-intake` and `type-cost`.**
The whole gate last ran on the read-intake merge: `deno task test:coverage` 497
passed / 0 failed with all 56 gated files covered, the Node suite 1016 passed,
`check:docs` 178 snippets in 23 guides, `test:workers`, `bun test tests/unit/`
425, `tsc`, lint, fmt. `type-cost` changed no runtime file — the type layer,
`bench/`, CI, docs — so it ran the type-level gates (`deno task check`,
`deno check tests/`, `check:docs`, the Node build, lint, fmt, and the new
`bench:types`), and the runtime suites stand as they were. **It is not pushed**:
`origin/main` is **35 commits** behind on purpose, so main goes up as one
coherent state rather than CI running on intermediate ones. The fork
(`../postgres`) **is** pushed, at `52ef1bd` / tag `v3.8.3`.

| branch        | state                                                             |
| ------------- | ----------------------------------------------------------------- |
| `drift-fixes` | **merged** (`cfd1bf2`); B79 followed (`2b2d4ca`)                  |
| `read-intake` | **merged** (`f4bb035`) — B64–B69, minus the two items named below |
| `type-cost`   | **merged** (`1b2682f`) — B73 landed, B75 closed, B74 re-scoped    |
| `relay-ha`    | **next**; off `082ca96` (pre-v0.9.0), 8 commits, last is WIP      |

`relay-ha` still predates the v0.9.0 release commit, so **rebase it onto main
before finishing it** — that is what made `read-intake` tractable (its file
boundaries had been written around drift-fixes owning `mutate.ts`, and those
boundaries are void now that drift-fixes is merged).

Worktrees live under `.claude/worktrees/<branch>/` (gitignored, each with
`node_modules` symlinked to the main checkout). **`relay-ha` is two branch names
at one commit** (`0923bdf`): the branch `relay-ha` is not checked out anywhere,
and the worktree `.claude/worktrees/agent-a1c8d4a0161eb4a2a` holds the twin
branch `worktree-agent-a1c8d4a0161eb4a2a`. Work in that worktree and delete the
twin when it merges, or the next reader sees two heads. **`pnpm test` and
`pnpm run build` cannot run in a worktree** — pnpm tries to purge the symlinked
`node_modules` and aborts with `ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY`. Run
the underlying commands instead: `node_modules/.bin/tsc -p
tsconfig.build.json`,
and for the Node suite the `test` script's own body
(`COSMO_SHADOW_CACHE=1 node --test --test-concurrency=1 --test-timeout=300000
'tests/unit/*_test.ts' 'tests/integration/*_test.ts'`).
Do **not** set `CI=true` to get past it — that lets pnpm proceed with the
removal, and the thing it would remove is the symlink to the main checkout's
modules.

Environment: `export PATH="$HOME/.flow/bin:$PATH"` (the local `deno` is
ibrahim's flow runtime), and
`COSMO_TEST_ADMIN_URL=postgres://postgres:postgres@127.0.0.1:5433/postgres` (the
cosmo-postgis container).

## `read-intake` — MERGED, and what it left open

Merged as `f4bb035`. The contract it settled is `specs/errors.md` "Input the
database never sees"; the round is written up in `plans/implementation-state.md`
as "Wrong input on the read path".

Two items are deliberately still open, both in `plans/backlog.md`:

- **B68's relation-payload half.** `mutate.ts`'s nested-write walkers —
  `connect: { id: 1 }` (cosmo's shape is `connect: { where }`), `set: 5`,
  `create: 'x'`, `author: null`, a bare `posts: true`. A separate surface with
  its own nesting; it was outside this pass's file boundary.
- **B80**, filed on the way: `OrderByGroupBy<Model>` takes no `By`, so the type
  layer still accepts a `groupBy` ordered by an ungrouped column although
  `Having<Model, By>` blocks the same thing in HAVING. The **runtime** refuses
  both now, so this is the type layer catching up, not an open hole — but it is
  a `src/types/` change and needs the probe → fix → pin loop.

Two things worth carrying forward about how it went:

- **The "WIP" commit was not finished work, whatever the last handoff said.**
  Its code was complete and type-checked, but it shipped no pins for any of the
  eight refusals it added, and it had broken three test files it never updated
  (it gave `compileValueCondition` a sixth parameter and left the callers
  behind, so the unit suite did not type-check at that commit). The pins and the
  caller fixes are folded into it now. **Check a handed-over commit against the
  suite before believing a claim that it is done.**
- **The first full e2e run found three things no other gate did**, all from
  B65's `take`/`skip` rule meeting code that predates it. Run the e2e suite on a
  branch before believing the unit suite.

## `type-cost` — MERGED, and what it left open

Merged as `1b2682f`. The round is written up in `plans/implementation-state.md`
as "What the type layer costs, measured". Its lasting product is
**`bench/types.ts`** (`deno task bench:types`), the first bench that gates:
instantiation ceilings on a generated 200-table schema, run by CI's check job.
`--tables=N --translated=T` measures one schema ad hoc; `--emit=DIR --step=S`
writes the fixture out for a `tsc --generateTrace` run. Nobody has to rebuild a
generator in /tmp again.

- **B73 landed** for every schema without a translated model: the first query on
  200 tables went 346K -> 34K instantiations.
- **B75 closed without a change**: linear, paid once per program, and the guard
  it proposed cannot skip the scan it was meant to avoid.
- **B74 is the open item, and now the cap risk.** Two costs are the same
  structural `RegisteredKey` scan: including a hub (4.56M instantiations at 800
  tables) and the `lang` closure of any schema with a translated model (4.78M at
  800 — 4 % under the 5M cap, in a 64-second check). The fix on file is nominal
  matching: `pull` emits a table-identity brand on each base, and `Registered` /
  `Adjacent` read a reverse index built once per registry. Medium effort; it
  changes every emitted base file. When it lands, lower the ceilings — the
  report flags one that sits far above its count.

## `relay-ha` — 7 good commits + a WIP fix, NEXT

All gates passed at `7ac688f`. Then a defect turned up on review and the fix is
the WIP commit `0923bdf`.

**The defect:** `yieldedTo` is a single instance id, so with TWO stuck
higher-priority standbys the leader ping-pongs — yields to A, which un-excludes
B next cycle, then to B, which un-excludes A, forever, one app reconnect per
`failbackAfterMs`. Measured: the old rule gives 19 hand-overs in 10 minutes of
simulated time, the new one stops at 2.

**The fix in flight:** make the memory a SET of ids, dropped when the peer
disappears or starts leading; when every candidate is in the set the verdict
stays `lead`. Keep `decideRole` pure, take the set through `Self`.

**Still to do:** rebase onto main first; finish/verify `0923bdf`; pin two stuck
peers -> exactly two hand-overs then `lead` forever, a peer that leaves and
returns is eligible again, a peer that takes the slot clears normally; update
specs/relay-ha.md "Why this cannot ping-pong" to state the rule as a set; update
its implementation-state section; re-run gates.

## Merge order for what is left

Only relay-ha is left. It appends to plans/implementation-state.md; expect a
trivial conflict there. Then run the full coverage gate ONCE on the merged
result, serially — the first full runtime gate since read-intake's merge:
`COSMO_TEST_ADMIN_URL=postgres://postgres:postgres@127.0.0.1:5433/postgres
deno task test:coverage`
Never edit `src/` while `test:coverage` runs — it drops the file from the lcov
and fakes a gate failure.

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
