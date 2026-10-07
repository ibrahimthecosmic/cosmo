# Durable slots — at-least-once replication for live queries

## Overview

`subscriptions.md` builds live-query correctness on "reset on doubt": the fork's
replication slot is `TEMPORARY`, so a dropped stream loses every transaction
committed before it re-establishes, and the only correct answer is to mark every
registered subscription stale and refresh it. That is cheap relative to its
guarantee, but it is a refresh storm on every network blip, and its size grows
with the number of live subscriptions, not with the number of affected rows.

The fork's 3.7.0 release (`../postgres` issue #1) adds **durable (named)
replication slots**: the slot is created without `TEMPORARY`, the server retains
WAL while the consumer is away, streaming resumes from the slot's confirmed
position on reconnect, and the slot advances only as the consumer acknowledges
each transaction. Delivery becomes at-least-once. This spec adopts that mode as
an **opt-in** on the client: a named slot turns the reconnect reset into
ordinary invalidation — the transactions committed during the gap arrive and
mark exactly the subscriptions they affect — while keeping the reset for the one
case where history is genuinely gone (the slot no longer exists).

Nothing in the matching, throttling, or emit contracts changes. This is a
transport upgrade behind the same stale-marking entry point, the same posture
`subscription-selfwrite.md` took.

## Goals

- **Reconnect without reset**: with a durable slot, a replication-stream loss
  marks only the subscriptions the missed transactions affect, exactly as if the
  stream had never dropped. An unaffected subscription does not refresh.
- **Never under-invalidate**: the slot must not advance past a transaction
  before its stale marks are placed. A crash between delivery and marking
  redelivers.
- **Loud lifecycle**: a durable slot retains WAL indefinitely if abandoned. Its
  creation, reuse, replacement, and removal are visible and operator-driven
  where they have a cost.
- **Unchanged default**: a client without a `slot` behaves exactly as today
  (temporary slot, mark-all-stale on reconnect). Every existing pin stays.

## Non-goals

- **No exactly-once.** Redelivery after a crash re-marks subscriptions that a
  fresh process would refresh anyway; over-refresh is the safe direction. In
  practice the replayed marks are redundant — the initial run already read the
  replayed transactions — and are dropped by snapshot visibility
  (`subscriptions.md` "Redundant marks"), so the replay costs no query.
- **No default slot name.** Deriving one (from the publication, the process, the
  host) would leak a WAL-pinning slot from every ad-hoc client and test run.
  Durability is a deliberate operator commitment. The rule is for clients:
  `cosmo relay` (`relay.md`) defaults its slot to `cosmo_relay_<publication>`,
  because exactly one operator-run process owns it and the leak cannot happen.
- **No slot pre-provisioning in the CLI.** The runtime creates the slot on first
  connect — `CREATE_REPLICATION_SLOT` needs the same `REPLICATION` privilege the
  temporary slot and `START_REPLICATION` already require, so a CLI step would
  buy no privilege separation. Removal is the operator action (below).
- **No result-level replay.** The replayed transactions feed the matcher; they
  are never applied to cached rows (there are none — `subscriptions.md`).
- **No cross-client slot sharing.** A slot is one consumer's position; two
  clients on one slot is a configuration error, not a feature. The sanctioned
  way to share one slot's stream is the relay (`relay.md`): one process owns the
  slot and fans its transactions out; the apps hold no slot at all.

## Approach

### Transport (the fork's contract)

`../postgres/specs/transaction-events.md` §15 is normative. Facts this spec
builds on, all shipped in **fork 3.7.0**:

- `postgres({ slot })`, or `{ slot }` as `sql.subscribe`'s fifth argument. The
  slot is created if missing (`42710` on create is the resume case);
  `START_REPLICATION` passes `0/0` so the server resumes from
  `confirmed_flush_lsn`; reconnects keep the name.
- **The handler's promise is the ack.** A transaction is confirmed once every
  handler's returned promise has resolved (or on `info.ack()`), and only in
  commit order — one pending transaction holds back all later ones. The
  confirmed position is the commit's `end_lsn`, so a handled transaction is not
  redelivered.
- A rejecting handler does **not** ack: the slot stalls, loudly, rather than
  dropping the transaction.
- On stream close every live iterator still rejects (as today); a transaction
  that had not committed by then was never tracked, so a handler resolving after
  its iterator rejected confirms nothing.
- Keepalives advance the confirmed position only when nothing is outstanding, so
  an idle slot does not pin WAL for unpublished writes.
- `sql.end()` keeps the slot. The subscription handle's `drop()` ends the stream
  and `DROP_REPLICATION_SLOT … WAIT`s it. Names are validated against
  `[a-z0-9_]{1,63}`.

Two additions this spec needs from the fork (**fork 3.7.1**, tracked there):

1. **`onsubscribe` reports how the slot was obtained**:
   `onsubscribe({ slot, resumed })`, `resumed: false` when this (re)connect
   created the slot, `true` when it resumed an existing one. Temporary slots
   report `resumed: false` on every connect. Without it the consumer cannot tell
   a resumed stream from a fresh one, and the reset decision below has nothing
   to stand on.
2. **An invalidated slot is recreated, not retried forever.** When
   `START_REPLICATION` fails because the slot exceeded `max_slot_wal_keep_size`
   (`wal_status = 'lost'`, SQLSTATE `55000` "can no longer get changes from
   replication slot"), the reestablish loop drops the slot and creates it afresh
   at the current position, reporting `resumed: false`. Retrying an
   unrecoverable slot is silence; recreation is loud and degrades to the
   temporary guarantee, which the consumer handles by reset.

### Configuration

`createClient`'s `subscribe` block gains one knob:

```ts
const client = createClient({
  connection: url,
  metadata,
  subscribe: { publication: 'cosmo', slot: 'cosmo_orders_api' },
});
```

- **Absent** (default): a temporary slot, behavior unchanged.
- **Present**: the runtime passes `{ slot }` to `sql.subscribe` (per call, so a
  URL connection and a hand-constructed instance behave alike). The effective
  slot is `subscribe.slot ?? sql.options.slot`; when both are set and differ,
  `createClient` throws a `CosmoError` naming both — the fork would refuse the
  rename too, but later and less clearly.
- The name is validated at `createClient` (synchronous, no connection) against
  the fork's `[a-z0-9_]{1,63}` with a `CosmoError` stating the rule. The
  documented convention is `cosmo_<consumer>`.

No type-layer change: `ClientOptions` lives in `src/client/mod.ts`.

### Ack discipline

The engine's transaction consumer already has the right shape: it buffers
candidate ids per (sub)xid, and on iterator end (COMMIT) it places the stale
marks and only then does its promise resolve. **That resolution is the ack** —
no extra plumbing. The obligations:

- **Mark before resolve.** Every stale mark for a transaction is placed
  synchronously before the consumer's promise settles. Refreshing is _not_ part
  of the ack: a process that dies after marking restarts with new subscriptions
  whose initial queries read the committed state, so nothing is lost by
  confirming at mark time. Waiting for refreshes would tie WAL retention to the
  throttle window and the refresh queue for no gain.
- **The consumer never rejects.** Connection loss and whole-transaction abort
  are swallowed (as today); with a durable slot neither case has a tracked
  commit, so the resolution confirms nothing. A throw from the marking path
  itself would be a cosmo bug, and the fork's stall behavior is the right
  response to it: the slot stops advancing and `pg_replication_slots` shows it.
- **No `info.ack()` calls**: cosmo never skips a transaction on purpose.

### Reconnect semantics

`onsubscribe({ resumed })` decides the reset:

| Connect              | Slot      | `resumed` | Engine action                                                                     |
| -------------------- | --------- | --------- | --------------------------------------------------------------------------------- |
| First on this engine | any       | `false`   | Mark every registration that may have missed a commit stale (B194, below).        |
| First on this engine | durable   | `true`    | **Nothing.** The replay covers the window (below).                                |
| Re-establish         | temporary | `false`   | Mark all stale (unchanged).                                                       |
| Re-establish         | durable   | `true`    | **Nothing.** The gap replays as transactions.                                     |
| Re-establish         | durable   | `false`   | Mark all stale — the slot was dropped or invalidated while away; history is gone. |

**Rewound history (B340).** The fork's `resumed: true` means the slot existed,
not that it holds this consumer's history. A database restored from a
data-directory snapshot (an EBS / ZFS / volume snapshot, a VM image), or a
failover onto a standby whose synced slot lagged, keeps its system identifier,
its timeline and its slot — at the older position. Resumed there, every new
transaction reuses an xid the subscriptions' snapshots already count as visible,
so each is deduped and every live query freezes on rows that no longer exist
(measured: an app showing 34 rows against the database's 7, no error, until 37
more writes pushed xids past the old horizon). So the direct transport keeps the
end LSN of the newest transaction the engine finished with, and at a resumed
reconnect compares the slot's confirmed position the fork just read
(`handle.position`): below it, the stream is reported **not resumed** — every
registration is marked stale once and refreshes on snapshots of the restored
database, after which xid dedup is sound again. An ack the server had not
received when the stream dropped reads the same and costs one refresh: the check
leans toward resetting, because a missed rewind is wrong data on screen with no
error. The relay makes the same check on its own reconnect (relay.md).

In-flight buffers are still discarded on stream loss (the iterators reject);
with a durable slot those transactions were never acked and arrive again whole.

**Process restart** is the first-connect row: the slot resumes from where the
previous process confirmed, and every transaction committed since replays
against the new process's registrations. For subscriptions that just ran their
initial query those marks are redundant (the query's snapshot saw the replayed
transactions) and are dropped; a transaction the initial query missed — one
committing between it and the stream's establishment — marks as usual. The
replay thus closes that window at no refresh cost when nothing was missed. A
stream that did not resume — a temporary slot, a durable slot's first creation —
has no replay. Its first connect takes one snapshot on the primary
(`pg_current_snapshot()`, with `pg_current_wal_lsn()` beside it): every commit
in the window completed before it. A registration whose last snapshot already
covers it (sees every transaction it saw complete) missed nothing; any other is
marked stale with that snapshot as its floor — a refresh already in flight
answers the mark when its snapshot covers the floor — and with that position as
its read barrier (B194). On a quiet database no query re-reads; emit suppression
hides a re-read that finds nothing changed.

### Lifecycle

- **Creation**: by the runtime, on the first `subscribe()` of a client, inside
  the fork. Reuse on every later connect and every later process. The slot
  becomes the server's to keep only as `CREATE_REPLICATION_SLOT` returns —
  Postgres creates it ephemeral and persists it there — so a client that
  disconnects, or a process that exits, while that command is in flight leaves
  no slot behind. A `pg_replication_slots` row is not proof of the contrary: the
  ephemeral slot is already in the view, held by its walsender, and
  `confirmed_flush_lsn` is already set.
- **One consumer per slot**: before subscribing, the runtime reads
  `pg_replication_slots` for the configured name; an `active_pid` means another
  consumer holds it, and the transport fails with a `CosmoError` naming the pid
  and the rule (each client instance needs its own slot). This is the same lazy,
  loud verification the publication gets.
- **Removal**: `cosmo subscription-setup --drop-slot <name>` runs
  `pg_drop_replication_slot` and nothing else — no publication or identity
  changes ride along in that invocation. A missing slot is reported and is not
  an error (idempotent, like the publication); an active slot is an error naming
  the holder's pid — stop the consumer first. No runtime drop surface: the
  client has no shutdown method today, and dropping a slot an app still depends
  on is the dangerous half of the lifecycle, so it stays an explicit operator
  action.
- **Retention**: an abandoned durable slot pins WAL until dropped. Operators set
  `max_slot_wal_keep_size`; when the server invalidates the slot the fork
  recreates it and the engine resets (row 4 above). The runtime does not monitor
  slot lag.

## Decisions

| Decision                  | Choice                                         | Why                                                                                                                                   |
| ------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Default                   | Temporary slot, durability opt-in              | WAL retention is an operator commitment; a default name would leak slots from every ad-hoc client.                                    |
| Naming                    | Explicit `subscribe.slot`, no derivation       | A slot is one consumer's position; a derived name cannot be both stable across restarts and unique per consumer.                      |
| Ack point                 | Stale marks placed, not refreshes done         | A process dying after marking restarts with fresh initial queries; tying acks to refreshes would pin WAL to the throttle for nothing. |
| Reset rule                | Only when `resumed: false` on a reconnect      | At-least-once makes replay the answer; a recreated slot is the only genuine loss.                                                     |
| Where slot mechanics live | The fork (create/resume/recreate/ack)          | One owner for the reestablish loop; cosmo consumes one bit (`resumed`) and one promise (the ack).                                     |
| Invalidated slot          | Fork recreates; engine resets                  | Retrying a lost slot forever is silence; recreation degrades to today's guarantee and says so.                                        |
| Removal                   | CLI `--drop-slot`, no runtime method           | Mirrors publication provisioning: the runtime holds only what streaming already requires; removal is operator-owned.                  |
| Sharing                   | One client per slot, verified before subscribe | Two consumers cannot share a position; the fork's `55006` on `START_REPLICATION` is late and retries forever.                         |

## Edge cases

- **Stream loss, durable slot, writes during the gap**: after reconnect, only
  subscriptions the gap's transactions affect refresh; an unaffected
  subscription sees no `data` emit. This is the observable difference from the
  temporary mode and the headline acceptance test.
- **Slot dropped by an operator while the client is disconnected**: the fork
  recreates it, `resumed: false`, the engine marks all stale. Same for
  invalidation by `max_slot_wal_keep_size`.
- **Two clients, same slot**: the second client's transport fails at
  verification with the holder's pid. Two clients sharing one `Sql` instance
  must configure the same slot (or none) — the fork refuses to rename a
  connected subscription's slot, and cosmo's `createClient` check catches the
  instance-level mismatch before that.
- **Large replay after a long outage**: marks are O(candidates) per transaction
  and acks flow as the consumer keeps up; the refresh side is bounded by the
  throttle window and the concurrency cap as under any write burst.
- **Streamed (large) transaction interrupted by stream loss**: its iterator
  rejects, its buffer is discarded, it was never tracked; it replays whole after
  reconnect.
- **`max_replication_slots` exhausted**: `CREATE_REPLICATION_SLOT` fails
  (`53400`); the fork forwards it to `onerror` and the engine surfaces it as a
  transport error on every subscription, message verbatim (it names the
  setting).
- **Slot name invalid** (uppercase, hyphen, > 63 chars): `createClient` throws
  before any connection.
- **Test databases**: `DROP DATABASE` drops the database's _inactive_ logical
  slots and fails on active ones; the e2e harness ends the client's stream
  before dropping, and `WITH (FORCE)` terminates a lingering walsender.
- **Temporary-slot clients are untouched**: `onsubscribe` reports
  `resumed: false`, which on a reconnect is exactly today's mark-all-stale.

## Interactions

- **`subscriptions.md`**: the "no durable delivery" non-goal and the "mark all
  stale" reconnect rule become the temporary-slot case; the reconnect section
  and decisions table point here.
- **`subscription-selfwrite.md`**: unchanged; self-write images and replayed
  transactions coalesce in the same trailing-edge window.
- **`subscription-index.md`** / **`subscription-membership.md`**: unchanged —
  replayed transactions route through the same trie and matcher.
- **`cli.md`**: `subscription-setup` gains `--drop-slot <name>`.
- **`relay.md`**: the relay's slot is durable by default and the one exception
  to the no-default-name rule; a relay-mode client keeps this spec's reconnect
  table with the relay's `ready.resumed` in place of the fork's
  `onsubscribe.resumed`, and the frame key is the commit record's end LSN — the
  position this spec's ack discipline confirms (fork 3.8.2 `info.end`).
- **`client-lifecycle.md`**: `$disconnect` keeps the slot; a stream loss is one
  `error` per subscription per outage, resumed or not.
- **`metadata.md`**: no artifact change; the slot is client configuration, not
  schema.

## Out of scope

- Slot-lag monitoring or alerts from the runtime.
- Dropping the slot from the runtime: `client.$disconnect()`
  (`client-lifecycle.md`) ends the stream and keeps the slot.
- Multiple slots per client, or per-subscription slots.
- Exactly-once processing.

## Runtime notes

- Modules: `src/client/mod.ts` (`subscribe.slot`, name validation, the
  instance-mismatch `CosmoError`), `src/client/live.ts` (`{ slot }` on
  `sql.subscribe`, active-holder verification in `start()`, `onSubscribed`
  driven by `resumed`), `src/cli/subscription.ts` + `src/cli/main.ts`
  (`--drop-slot`). `package.json` pins the fork at **v3.7.1** (bump the
  lockfile; `deno task check` and `pnpm run build` both green before engine work
  starts).
- Fork prerequisites (`../postgres`, v3.7.1): `onsubscribe({ slot, resumed })`
  and invalidated-slot recreation, each with a regression test upstream, the way
  v3.6.1's reconnect fix was landed.
- Acceptance (e2e, `live_test.ts`, durable variants beside the existing
  reconnect step): (a) terminate the walsender, write to table A during the gap,
  reconnect ⇒ the A subscription refreshes and a table-B subscription emits
  nothing; (b) terminate and drop the slot ⇒ both refresh (reset) and the stream
  keeps delivering; (c) the same-slot second client fails at verification with
  the pid; (d) invalid name rejected at `createClient`, URL and instance forms,
  and the instance-mismatch error; (e) process-restart shape: end the client,
  write, start a new client on the same slot ⇒ its subscriptions refresh from
  the replay after their initial emit; (f) `subscription-setup --drop-slot`:
  missing (reported, exit 0), inactive (dropped), active (error names the pid).
  Temporary-mode steps stay untouched. Coverage gate unchanged (100 %
  line+branch over `src/cli`, `src/runtime`, `src/client`).
- Node verified end-to-end as at every milestone: `dist/mod.js` with a durable
  slot survives `pg_terminate_backend` of its walsender without a mark-all-stale
  refresh.
