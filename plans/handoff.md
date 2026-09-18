# Agent handoff — 2026-09-18, four branches in flight

Work them ONE AT A TIME from the main session (no parallel agents — they
share one Postgres and the scratch-DB names collide). All four branches are
off `main` at c36fbc9/76eea11. Every branch's last commit titled "WIP" is
unfinished work that must be amended or replaced, never shipped as is.

Worktrees live under `.claude/worktrees/<branch>/` (gitignored, each with
`node_modules` symlinked to the main checkout).

Environment: `export PATH="$HOME/.flow/bin:$PATH"` (the local `deno` is
ibrahim's flow runtime), and
`COSMO_TEST_ADMIN_URL=postgres://postgres:postgres@127.0.0.1:5433/postgres`
(the cosmo-postgis container).

## 1. `relay-ha` (also `worktree-agent-a1c8d4a0161eb4a2a`) — CLOSEST TO DONE

7 good commits (d55b992..7ac688f): spec, build, tests, docs, plans, coverage.
All gates passed at 7ac688f. Then a defect turned up on review and the fix
is the WIP commit 0923bdf.

**The defect:** `yieldedTo` is a single instance id, so with TWO stuck
higher-priority standbys the leader ping-pongs — yields to A, which
un-excludes B next cycle, then to B, which un-excludes A, forever, one app
reconnect per `failbackAfterMs`. Measured: the old rule gives 19 hand-overs
in 10 minutes of simulated time, the new one stops at 2.

**The fix in flight:** make the memory a SET of ids, dropped when the peer
disappears or starts leading; when every candidate is in the set the verdict
stays `lead`. Keep `decideRole` pure, take the set through `Self`.

**Still to do:** finish/verify 0923bdf; pin two stuck peers -> exactly two
hand-overs then `lead` forever, a peer that leaves and returns is eligible
again, a peer that takes the slot clears normally; update specs/relay-ha.md
"Why this cannot ping-pong" to state the rule as a set; update its
implementation-state section; re-run gates.

## 2. `drift-fixes` — B58..B63, all six built

7 good commits (c36f1e2..541a04b) incl. the implementation-state section.
HEAD is `11f64ea`, a WIP commit. **B59's runtime half (the publication
re-check in src/client/live.ts) is the only thing blocking the branch.**
Everything else on it (B58, B60, B61, B62, B63 + the implementation-state
section) is committed and believed good.

**Also owed:** the fork diff for B79 (a failed retry reports the triggering
error, `../postgres/src/connection.js:541`) with a repro — never produced.

See "The drift-fixes blocker" below — that is where the live work is.

## 3. `read-intake` — B64..B69, 4 of 6 deliverables

4 good commits (f926fb0..cc2f6cd): the per-verb intake step, pagination +
cursor, selection values, update ops.
WIP commit 844d045 = src/client/where.ts, 93 insertions — deliverable 5,
operator/aggregate value families (B69), unfinished.

**Still to do:** finish B69 (where.ts operator families + agg.ts aggregate
family checks), then deliverable 6 (specs/docs + an implementation-state
section "Wrong input on the read path (2026-09-18)"), then gates.

**File boundaries still apply:** in mutate.ts only compileUpdateMany /
compileDeleteMany / compileRestoreMany; decode/errors/live/read-cache/
transaction/schema/mod/relay and src/cli are off limits (drift-fixes owns
several of them).

## 4. `type-cost` — B73/B75, NOTHING COMMITTED, tree clean

Two measured conclusions worth keeping, both from probes:
- The reversed closure expansion is 2.8x cheaper per round but 2.4x worse at
  the fixed point => keep the `[TranslatedKeys<M>] extends [never]`
  short-circuit only, drop the reversal. (This is B73, still to build.)
- **B75's premise is wrong for the measured schema:** the 200-table fixture
  has 139 Opaque columns, so a `[CustomModels<M>] extends [never]` guard on
  `scalars` never fires. Re-scope B75: either reduce what the scan itself
  costs, or drop the item and record why.
Also owes the `bench/` type-perf regression pin.
Probes/generator were in the session scratchpad (`scratchpad/large/`:
gen-schema.mjs, p50/ p100/ p200/, analyze-trace.py, trace50/, trace200/) —
**that is under /tmp and does not survive a restart; regenerate if gone.**

## Merge order when they are done

drift-fixes -> read-intake (both touch specs/mutations.md and mutate.ts) ->
type-cost -> relay-ha. All four append to plans/implementation-state.md;
expect a trivial conflict there each time.
Run the full coverage gate ONCE on the merged result, serially:
`COSMO_TEST_ADMIN_URL=postgres://postgres:postgres@127.0.0.1:5433/postgres
deno task test:coverage`
Never edit `src/` while `test:coverage` runs — it drops the file from the
lcov and fakes a gate failure.

---

# The drift-fixes blocker — what is established, by measurement

`tests/integration/live_test.ts` fails. The suspect is B59's runtime half,
the publication re-check.

- **At `541a04b`** (no gating, re-check runs async after the transport):
  fails **"tier-1 twins coalesce into one statement (got 2)"**. The i18n step
  PASSES. Cause: the re-check's catalog statement lands wherever the round
  trip finishes, sometimes inside a measured window.
- **At `2146212` and `11f64ea`** (the read is gated on the re-check): the
  twins pin passes, and **"i18n shadow tables are footprint members"** fails
  with `[sub] timed out waiting for 'data' (saw: loading,data)` in 8 s (the
  watch budget). `saw: loading,data` means a SECOND data was awaited — so it
  is the refresh after `update articles_i18n ...`, not an initial read.
- The test counts statements with the **driver's `debug` hook on the
  caller-supplied `sql`, which has `max: 1`** (live_test.ts:217-226). It
  counts *all* traffic on that connection, cosmo's internal catalog queries
  included. There is no "exclude internal statements" lever.
- The old per-table gate map (`2146212`) left gates pending across
  registrations — one catalog statement PER TABLE, serialized on that single
  connection (12 for one registration). `11f64ea` replaces that with ONE
  batched `unpublished(asked)` per registration, gate keyed by `query.id`.
  A real improvement, but it did NOT fix i18n.

## NEW (this session): the mark never arrives

Instrumented `register` / `ensureTransport` / `runNow` / `run` / `consume` /
`markStale` with a `COSMO_DBG=1` console tap and re-ran. The whole i18n step,
verbatim:

```
[DBG] 17244 consume change public.counters xid 174834 trie 3
[DBG] 17244   matched ids 3 for public.counters
[DBG] 17244 markStale 3 xid 174834 state? true running false timer false snapshot set
[DBG] 17285 run start 3
[DBG] 17286 run refresh returned 3 ok true
[DBG] 17288 register 28 tables public.articles,public.articles_i18n
[DBG] 17288 ensureTransport 28 recheck true targets public.articles_i18n tableList true
            streamed public.counters,public.labels,public.page_views,public.comments,
                     public.payments,public.users,public.friend_ships,public.videos,public.articles
[DBG] 17288 runNow 28 pending 1 gate true
[DBG] 17289 register 29 tables public.articles
[DBG] 17289 ensureTransport 29 recheck true targets  tableList true streamed <same>
[DBG] 17289 runNow 29 pending 0 gate false
[DBG] 17289 run start 29
[DBG] 17291 run refresh returned 29 ok true
[DBG] 17292 runNow unblocked 28 still registered true
[DBG] 17292 run start 28
[DBG] 17295 run refresh returned 28 ok true
----- output end -----
  i18n shadow tables are footprint members ... FAILED (8s)
```

Read it as follows.

1. Both registrations behave exactly as designed. Query 28 (`translated`,
   footprint articles + articles_i18n) gets one target, `public.articles_i18n`,
   and one gate; its read is deferred by **3 ms** (17289 -> 17292) and then
   runs and returns fine. Query 29 (`untranslated`, articles only) is not
   gated at all, because `public.articles` has already streamed. **The gate
   works, costs 3 ms, and the initial reads both succeed.**
2. After 17295 there is **nothing at all** for the remaining 8 seconds. No
   `consume change public.articles_i18n`. The `update articles_i18n ...`
   produced **no wire change that reached the engine**, so no `markStale`,
   so no refresh. This is the "mark never arrives" branch of the handoff's
   decision tree — NOT the "mark arrives but no refresh runs" branch. Every
   theory about `runNow`'s deferral corrupting throttle state is dead;
   `state.timer`, `runNowUnblocked` and the share-group paths are innocent.
3. `public.articles_i18n` is in the publication — `recheckTargets` filters
   out anything in `this.missing`, and `verifyPublished` did not throw.
   So the table is published, yet its UPDATE does not decode to the client.

**So the next question is a Postgres one, not a scheduling one:** why does
`update articles_i18n set title = 'Halo!' where article_id = 1 and lang = 'bn'`
produce no logical-replication change on a table that IS in the publication?
Things to check, cheapest first:
- Does the update actually match a row in the scratch DB at that point?
  (The initial read asserted `title === 'Halo'`, so a bn row exists — but
  check `article_id`/`lang` against what the fixture inserted.)
- `relreplident` on `articles_i18n`, and whether the publication's
  `pubupdate` covers it. A table with no replica identity would normally
  make the UPDATE *error*, not vanish — confirm which.
- Whether the shadow table is written through a view/trigger that rewrites
  the target (COSMO_SHADOW_CACHE=1 is set by `deno task test`).
- **Whether this step also passes on `541a04b` for the same reason it looks
  like it passes** — i.e. re-run `541a04b` with the same COSMO_DBG tap and
  confirm a `consume change public.articles_i18n` line really does appear
  there. If it never appears on either commit, the i18n step is passing at
  `541a04b` by luck (some other refresh satisfying the second `data`) and
  the gate merely removed that luck — which changes the fix entirely.

## Caveats on that run

- Two steps failed, not one: **"share groups: late joiners ride the statement
  in flight"** also failed (`count twins: expected +1 refreshes / +1 rides,
  got +2 / +0`). That step turns on `pg_sleep(0.4)` timing and the console
  tap perturbs it; treat it as instrumentation noise until reproduced clean.
- The instrumentation is **uncommitted in the worktree**
  `.claude/worktrees/drift-fixes/src/client/live.ts` (survives a restart; it
  is on disk). It type-checks. Strip it before committing — every tap is a
  `dbg(...)` call plus the `const DBG`/`function dbg` block just under
  `type Rec = ...`. It uses
  `globalThis.Deno?.env.get('COSMO_DBG')`, never `node:process`, because
  `src/client` may not import runtime APIs.
- Full log of that run was `scratchpad/live-dbg.txt` under /tmp — the
  excerpt above is the part that mattered.

## The design choice, if gating cannot be made to work

The two honest options, both acceptable:

1. **Do not gate.** Go back to `541a04b`'s async re-check and fix the twins
   pin instead — it claims "one statement per refresh" but measures all
   connection traffic, so a one-off subscribe-time catalog query is outside
   what it means to pin. Justify it in the test comment.
2. **Keep gating** and fix whatever it breaks.

Prefer 1 if 2 costs more than another pass — the spec sentence only promises
the check happens and fails loudly, not that it precedes the first emit.

**But note what the new measurement does to this choice.** The gate is not
what breaks the refresh; it costs 3 ms and then gets out of the way. If the
i18n change never streams on `541a04b` either, then option 1 does not "fix"
the i18n step — it only restores whatever accident was making it pass, and
the real defect is upstream of both.
