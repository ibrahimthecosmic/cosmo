# Agent handoff — 2026-09-18, four branches in flight

Work them ONE AT A TIME from the main session (no parallel agents — they share
one Postgres and the scratch-DB names collide). Every branch's last commit
titled "WIP" is unfinished work that must be amended or replaced, never shipped
as is.

**They do not all fork from the same place** (measured 2026-09-19; an earlier
note here said they did):

| branch                                                       | forks from             | ahead |
| ------------------------------------------------------------ | ---------------------- | ----- |
| `drift-fixes`                                                | `082ca96` (pre-v0.9.0) | 8     |
| `relay-ha` (= `worktree-agent-a1c8d4a0161eb4a2a`, same head) | `082ca96`              | 8     |
| `read-intake`                                                | `c36fbc9`              | 5     |
| `type-cost`                                                  | `c36fbc9`              | 0     |

So `drift-fixes` and `relay-ha` predate the v0.9.0 release commit, the B58–B79
backlog commit and the examples re-pin, and merging them replays over all three.
`plans/implementation-state.md` is the expected conflict (the branch appends a
section; v0.9.0 appended one too). Neither touches `plans/backlog.md`, so
B58–B79 do not conflict — but that also means **nothing has pruned the landed
items from the backlog yet**; do that at merge time.

Worktrees live under `.claude/worktrees/<branch>/` (gitignored, each with
`node_modules` symlinked to the main checkout).

Environment: `export PATH="$HOME/.flow/bin:$PATH"` (the local `deno` is
ibrahim's flow runtime), and
`COSMO_TEST_ADMIN_URL=postgres://postgres:postgres@127.0.0.1:5433/postgres` (the
cosmo-postgis container).

## 1. `relay-ha` (also `worktree-agent-a1c8d4a0161eb4a2a`) — CLOSEST TO DONE

7 good commits (d55b992..7ac688f): spec, build, tests, docs, plans, coverage.
All gates passed at 7ac688f. Then a defect turned up on review and the fix is
the WIP commit 0923bdf.

**The defect:** `yieldedTo` is a single instance id, so with TWO stuck
higher-priority standbys the leader ping-pongs — yields to A, which un-excludes
B next cycle, then to B, which un-excludes A, forever, one app reconnect per
`failbackAfterMs`. Measured: the old rule gives 19 hand-overs in 10 minutes of
simulated time, the new one stops at 2.

**The fix in flight:** make the memory a SET of ids, dropped when the peer
disappears or starts leading; when every candidate is in the set the verdict
stays `lead`. Keep `decideRole` pure, take the set through `Self`.

**Still to do:** finish/verify 0923bdf; pin two stuck peers -> exactly two
hand-overs then `lead` forever, a peer that leaves and returns is eligible
again, a peer that takes the slot clears normally; update specs/relay-ha.md "Why
this cannot ping-pong" to state the rule as a set; update its
implementation-state section; re-run gates.

## 2. `drift-fixes` — B58..B63, all six built — **BLOCKER RESOLVED**

8 commits (c36f1e2..81c31fb). `live_test.ts` is green (35 steps). The two WIP
commits are gone, squashed into `81c31fb` "The publication re-check rides the
first read instead of gating it".

**Still owed before merge:** the remaining gates — `pnpm test` (Node),
`deno task test:workers`, `bun test tests/unit/`, `deno task check:docs`. (`tsc`
passes: run it as `node_modules/.bin/tsc -p tsconfig.build.json`, **not**
`pnpm run build` — pnpm's dependency check tries to purge the worktree's
`node_modules`, which is a symlink to the main checkout.)

**B79 is half done and blocked on a push — see its own section at the end.**

What settled the blocker is recorded below and in
`plans/implementation-state.md`; keep it, because the losing option looks
attractive on paper and someone will propose it again.

## 3. `read-intake` — B64..B69, 4 of 6 deliverables

4 good commits (f926fb0..cc2f6cd): the per-verb intake step, pagination +
cursor, selection values, update ops. WIP commit 844d045 = src/client/where.ts,
93 insertions — deliverable 5, operator/aggregate value families (B69),
unfinished.

**Still to do:** finish B69 (where.ts operator families + agg.ts aggregate
family checks), then deliverable 6 (specs/docs + an implementation-state section
"Wrong input on the read path (2026-09-18)"), then gates.

**File boundaries still apply:** in mutate.ts only compileUpdateMany /
compileDeleteMany / compileRestoreMany; decode/errors/live/read-cache/
transaction/schema/mod/relay and src/cli are off limits (drift-fixes owns
several of them).

## 4. `type-cost` — B73/B75, NOTHING COMMITTED, tree clean

Two measured conclusions worth keeping, both from probes:

- The reversed closure expansion is 2.8x cheaper per round but 2.4x worse at the
  fixed point => keep the `[TranslatedKeys<M>] extends [never]` short-circuit
  only, drop the reversal. (This is B73, still to build.)
- **B75's premise is wrong for the measured schema:** the 200-table fixture has
  139 Opaque columns, so a `[CustomModels<M>] extends [never]` guard on
  `scalars` never fires. Re-scope B75: either reduce what the scan itself costs,
  or drop the item and record why. Also owes the `bench/` type-perf regression
  pin. Probes/generator were in the session scratchpad (`scratchpad/large/`:
  gen-schema.mjs, p50/ p100/ p200/, analyze-trace.py, trace50/, trace200/) —
  **that is under /tmp and does not survive a restart; regenerate if gone.**

## Merge order when they are done

drift-fixes -> read-intake (both touch specs/mutations.md and mutate.ts) ->
type-cost -> relay-ha. All four append to plans/implementation-state.md; expect
a trivial conflict there each time. Run the full coverage gate ONCE on the
merged result, serially:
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

## Why the rest is blocked

cosmo installs the fork from GitHub (`package.json`:
`github:ibrahimthecosmic/postgres#v3.8.2`), so the tag must be **pushed** before
the pin can move. And the predicate cannot be taught to read `cause` _before_
the upgrade: the coverage gate wants 100% branch coverage on `src/client`, and
against 3.8.2 the `cause` branch is never exercised.

Order, once the push is authorised:

1. `git -C ../postgres push origin main --follow-tags` (or push `v3.8.3`).
2. Bump cosmo's pin to `#v3.8.3`, `pnpm install`.
3. Teach `staleCachedPlan()` to read `error.cause`, update the B63 pin to expect
   `25P02` with the `0A000` cause, re-run the gate.
4. Then B79 is done and can leave `plans/backlog.md`.

The repro and the interaction probe are throwaway scripts in the session
scratchpad (`b79/repro.mjs`, `b79/tx-interaction.mjs`); both are short enough to
rewrite from this section if /tmp is gone.
