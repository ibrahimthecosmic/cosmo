# Read replicas — `connection: { primary, replicas }`

## Overview

Every statement cosmo dispatches today goes to one pool, on one host. A
deployment that has already scaled its database horizontally — one primary and
some number of streaming standbys — has no way to tell cosmo about them, so the
primary absorbs the whole read volume it was scaled out of.

This spec routes **reads** to standbys and leaves everything that writes, or
that must observe a write, on the primary. The hard part is not the routing; it
is that a standby lags. A live query is a promise that the result converges on
what the database holds, and a refresh served from a standby that has not yet
replayed the change that triggered the refresh would emit the **old** rows and
then sit quiet — the silent staleness `subscription-index.md` treats as the
worst failure available to this codebase. So a live refresh reads a standby only
when cosmo can prove that standby has replayed past the commit that marked it:
the fork reports where each transaction's commit record ends
(`TransactionInfo.end`), and `pg_last_wal_replay_lsn()` on the standby says what
it has replayed.

## Goals

- `connection: { primary, replicas }` beside today's `string | Sql`, each entry
  a URL or an `Sql` instance the caller built.
- Ordinary reads — `findOne`, `findMany`, `count`, `aggregate`, `groupBy`,
  `$raw`, and the `stream` form — round-robin across the replicas.
- Mutations, every form of `$transaction`, the replication stream and the
  self-write path stay on the primary, unconditionally.
- `client.$primary` — the same model surface, dispatching on the primary — for
  read-your-writes after a mutation.
- **A live refresh never reads a standby that could be behind its cause.** It
  waits for the standby's replay LSN to pass the maximum commit LSN among the
  marks it answers, and falls back to the primary rather than wait too long.
- A refresh whose marks carry no LSN — a self-write, a reconnect reset, an
  explicit `reload()`, the initial run — reads the **primary**. There is no LSN
  to wait for, so there is nothing to prove.
- A replica that is unreachable costs one failed connect, not a broken read:
  connection-level failures fail over to the primary and park that replica.
- `$metrics()` reports the routing — reads served, failovers, LSN waits — so a
  misconfigured replicas list is visible rather than merely slow.

## Non-goals

- **No write routing, no multi-primary.** `replicas` is a read fan-out. A
  mutation, a transaction, or anything inside one, is on the primary.
- **No per-query `primary: true` knob.** `client.$primary` is the escape hatch;
  it costs the type layer one member on `Client` instead of a knob on every
  query shape, and a run of reads-after-write is the actual unit callers reach
  for. (Decided 2026-09-12; revisit only with a use case a client surface cannot
  express.)
- **No load metric.** Round-robin, not least-outstanding or latency-weighted:
  cosmo sees its own traffic only, so a "smart" policy would be guessing from a
  fraction of the picture. A caller who needs more puts a pooler in front.
- **No server-side wait — closed 2026-09-25, on Postgres 19's own spelling.**
  The `pg_wal_replay_wait()` procedure proposed for this wait never shipped
  (probed: absent on 17.5 and 18.6); Postgres 19 ships a statement instead,
  `WAIT FOR LSN 'X/Y' WITH (MODE 'standby_replay', TIMEOUT …)` (probed on
  19beta1: it runs inside a transaction block, and as a utility statement it
  cannot be prepared, so the LSN would be inlined — the `primary_flush` mode was
  exercised on a primary; the standby modes were not run against a standby).
  Polling stays, even where 19 is available. A poll is one statement per replica
  per `lsnInterval` whatever the number of waiters, and its answer is cached
  ("Live refreshes"); `WAIT FOR` blocks the connection it runs on, so 200
  refreshes waiting on one commit would hold 200 pool connections for the length
  of the wait, or be coalesced into one wait on the maximum barrier — which is
  the shared poll again, minus up to one interval of latency. And while the
  floor is Postgres 13 (`subscriptions.md`), it would be a second code path for
  one major. **Reopen when** the floor reaches 19 and a deployment's
  `lsnInterval` is the latency it is trying to shed.
- **No read-your-writes by default.** Routing every read that follows a mutation
  to the primary would need a session-wide LSN watermark and would make the
  replicas useless for exactly the workload that has writes in it. `$primary` is
  explicit.
- **No standby-only failover.** cosmo never promotes anything or redirects
  writes. It does notice a promoted standby (B301, reopening the earlier "no
  promotion detection" non-goal): one that turns out to be the primary under
  another name keeps serving reads, one promoted _beside_ the live primary is
  parked (see "A replica that is not in recovery").

## Type surface

```ts
export interface ReplicaConnection {
  /** The writable node: every mutation, every transaction, the replication
   * stream. */
  primary: string | Sql;
  /** Standbys reads round-robin across. An empty array is the same as no
   * replicas at all. */
  replicas: readonly (string | Sql)[];
  /** ms a replica is parked after a connection-level failure (default
   * 10_000). */
  cooldown?: number;
  /** ms a live refresh waits for a replica to replay past its cause before
   * giving up and reading the primary (default 250). */
  lsnTimeout?: number;
  /** ms between replay-LSN polls while waiting (default 20). */
  lsnInterval?: number;
}

connection: string | Sql | ReplicaConnection;
```

`Client` gains one member:

```ts
/** The same models, dispatching on the primary: read-your-writes after a
 * mutation. Identical to the client itself when no replicas are configured. */
$primary: BaseClient<M, L>;
```

`Metrics` gains one member, present only when replicas are configured:

```ts
interface ReplicaMetrics {
  /** Statements served by a replica. */
  reads: number;
  /** Reads that hit a connection-level failure and were retried on the
   * primary. */
  failovers: number;
  /** Live refreshes that waited for a replay LSN. */
  lsnWaits: number;
  /** Total ms spent in those waits. */
  lsnWaitMs: number;
  /** Live refreshes sent to the primary because no replica could be proven
   * caught up in time — including every replica reporting no replay LSN. */
  lsnFallbacks: number;
  /** Per replica, in configuration order. */
  nodes: readonly {
    reads: number;
    failovers: number;
    parked: boolean;
    pool: PoolMetrics; // the replica's pool, as `$metrics().pool` (B181)
  }[];
}
```

## Routing

**Reads that route.** The read verbs on the client's own scope: `findOne`,
`findMany` (array and `stream` forms), `count`, `aggregate`, `groupBy`, and
`$raw`. The statement is identical — only the dispatching `Sql` differs, which
is exactly what the statement cache already tolerates (`statement-cache.md`:
extraction is connection-independent, the entry renders text and the dispatch
binds it to a connection).

**Reads that do not.**

| Path                                   | Why                                                        |
| -------------------------------------- | ---------------------------------------------------------- |
| Anything inside `$transaction`         | One scope, one connection, and it may write.               |
| `client.$primary.*`                    | The point of it.                                           |
| Every mutation, `restore`, `$refresh`  | Writes.                                                    |
| The replication stream, the slot probe | The stream is the primary's; a standby has no slot for us. |
| Live refresh without a provable cause  | See "Live refreshes" — no LSN, no proof.                   |

**Selection** is round-robin over the replicas that are not parked, from a
counter shared by the whole client. No healthy replica — all parked, or the list
is empty — means the primary.

## Failover

A statement dispatched to a replica that rejects with a **connection-level**
error is retried once on the primary, and that replica is parked for `cooldown`
ms.

- Connection-level means one of exactly three shapes. **The socket or DNS never
  got there**: Node stamps the failed `syscall` on `ECONNREFUSED`, `ENOTFOUND`,
  `ECONNRESET` and the rest, and the driver passes those through unchanged —
  which is what a replica whose host is down actually raises (verified against
  the fork, 2026-09-12; it is _not_ a `CONNECTION_*` code). The same failure can
  arrive with no `syscall` — upstream Deno handed the driver a bare
  `{ code: 'EPIPE' }` for a backend killed under a cursor, twice on CI
  (2026-09-23) — so a socket errno `code` (`EPIPE`, `ECONNRESET`,
  `ECONNREFUSED`, `ETIMEDOUT`, the unreachable family, `ENOTFOUND`, `EAI_AGAIN`)
  counts on its own; no SQLSTATE class begins with `E`. Or **the driver's own
  loss**, from `Errors.connection`: `code` is `CONNECT_TIMEOUT` or begins
  `CONNECTION_` (`CONNECTION_CLOSED`, `CONNECTION_DESTROYED`,
  `CONNECTION_ENDED`). Or **the server saying the node is going**: SQLSTATE
  class `08` (connection exception) or `57P01` / `57P02` / `57P03` (admin
  shutdown, crash shutdown, not accepting connections). These describe the node,
  never the statement. From driver fork 3.8.4 a backend terminated under a
  statement (a restart, a failover, `pg_terminate_backend`) hands that statement
  the server's `57P01`, where it used to get `CONNECTION_CLOSED` (backlog B110),
  so without this shape a replica going down mid-read would stop failing over.
- Every other server answer is excluded: a `PostgresError` (and the cosmo class
  `errors.md` maps it to) carries a five-character SQLSTATE and no `syscall`.
- **A server error never fails over** — with one exception, below. A syntax
  error, a permission error, a statement timeout is the same on every node;
  retrying it on the primary buys a second failure and hides which node
  answered.
- **A recovery conflict fails over (B304).** A standby cancels a read when
  replay needs what the read holds — rows a `VACUUM` on the primary removed
  under its snapshot, a lock an `ALTER` needs — after
  `max_standby_streaming_delay`: 40001 or 40P01 "canceling statement due to
  conflict with recovery", or 57P04 when its database was dropped. That answer
  belongs to the node, not the statement (the primary would have answered), so
  the statement is retried once on the primary and counted as `conflicts`
  (top-level and per node). The node is **not** parked: the conflict was the
  statement's, not the node's health. Where no retry is possible (a stream past
  its first row) the error is still a `ConcurrencyError` (retryable), worded as
  the conflict it is — "a standby cancelled the read on a conflict with
  recovery" — not as a transaction's serialization failure.
- A parked replica is skipped by selection until its cooldown elapses, then
  becomes eligible again with no probe — the next read is the probe, and a
  failure parks it afresh.
- **The `stream` form fails over only before its first row.** A cursor that has
  already yielded rows cannot be restarted without delivering duplicates, so a
  connection loss mid-walk surfaces to the consumer (mapped like any statement's
  error, `errors.md`) instead of silently re-running.
- A failover is counted (`failovers`) and the retry's own failure is the
  caller's error — cosmo retries once, never in a loop.

## Live refreshes

Each stale mark that came from the replication stream carries the **end** of its
transaction's commit record beside the xid it already carries
(`subscriptions.md` "Redundant marks"). The `Marks` set tracks the maximum, and
that maximum is the refresh's **read barrier**.

- **The end, not the start (B299).** A standby reports
  `pg_last_wal_replay_lsn()` as the end of the last record it replayed. Keyed on
  the commit's start (`TransactionInfo.lsn`), a standby that had replayed every
  record up to the commit but not the commit itself reported exactly the barrier
  and read as caught up, while the rows were still invisible there — reproduced
  by freezing a real standby with `recovery_target_lsn` at the commit
  (`tests/integration/standby_test.ts`). In streaming the window opens whenever
  the commit's own bytes are still in flight when cosmo polls. Relay frames
  carry the end already, and `markMissed`'s `pg_current_wal_lsn()` is an end
  position.

- A set that contains any **anonymous** mark — a self-write, a reconnect reset,
  a matview refresh — or an explicit **ask** (initial run, `reload()`,
  `patch()`, navigation, a failed refresh's retry) has **no barrier**: that
  refresh reads the primary. An anonymous mark is precisely a change cosmo
  learned about without replication, so there is no LSN that proves a standby
  has it.
- A shared execution's barrier is the maximum over every participant — the
  leader and every rider `beginRide` accepted — and one participant without a
  barrier sends the whole execution to the primary. The rows a rider finishes
  over are the leader's statement's rows; they must satisfy the strictest
  requirement present.
- With a barrier `L`, selection picks a replica as usual and then waits for
  `pg_last_wal_replay_lsn() >= L` on it, polling every `lsnInterval` ms up to
  `lsnTimeout` ms. Caught up: the refresh dispatches there. Timed out: the
  refresh dispatches on the **primary** and `lsnFallbacks` is counted. Waiting
  is never an error and never delays a refresh past `lsnTimeout`.
- Waiters on one replica share one poll in flight: a client with 200 live
  queries refreshing off one commit issues one `pg_last_wal_replay_lsn()` per
  interval, not 200.
- The replay LSN a poll returns is cached on that replica and answers later
  barriers at or below it with no round trip at all. It only moves forward.

### A replica that is not in recovery

`pg_last_wal_replay_lsn()` returns `NULL` on a node that is not replaying WAL —
a primary listed as a replica by mistake, a pooler that routes to the primary,
or a standby that has since been promoted. It cannot satisfy a barrier, so every
LSN-gated refresh that lands on it falls back to the primary, counted in
`lsnFallbacks`. The answer is remembered for one `cooldown` — long enough that a
misconfigured node is not re-probed per refresh, short enough that a standby
rebuilt under the same URL starts serving refreshes again without a client
restart.

Whether it may still serve **ordinary** reads depends on what it is (B301). Two
cases look identical from `pg_is_in_recovery()`:

- **The primary under another name** — listed as a replica by mistake, a DNS
  switch after a failover: the same cluster (`pg_control_system()`'s
  `system_identifier`) on the same timeline (read off
  `pg_walfile_name(pg_current_wal_lsn())`; `pg_control_checkpoint()` lags a fast
  promotion until its first checkpoint). It answers reads exactly as the primary
  would, so it keeps serving them; only barriers skip it.
- **Promoted beside the live primary** — a failover drill, a split brain, an
  orchestrator promoting during a partition: a different timeline, or another
  cluster entirely. Its history forked at the promotion, and every read there
  sees writes the primary never had and misses the primary's since. It is
  **parked as diverged**: no read goes there, `onWarning` hears it once
  (`replica-diverged`, naming both identities), and
  `$metrics().replicas.nodes[i].diverged` is true, until an identity check finds
  it in recovery again (a rebuilt standby rejoins on its own).

The identity check runs off selection, at most once per `cooldown` per node —
parked and diverged nodes included — and never delays the read in hand: a node
promoted beside the primary can serve reads for up to one `cooldown` plus a
round trip before it is parked. A poll that finds no replay LSN asks for the
identity at once. A check that cannot be made (a node or the primary
unreachable, a function refused) changes nothing; unreachable nodes are found by
their own reads.

A permanently misconfigured list is therefore visible in `$metrics()` — reads
climbing on the node while `lsnFallbacks` climbs in lockstep — rather than
either silently stale (unacceptable) or a hard failure on a deployment that is
otherwise serving traffic (too loud for a promotion that a failover just did on
purpose). A diverged node is the one case loud enough to act on alone.

## Lifecycle

- `createClient` builds a pool per replica URL, exactly as it does for the
  primary; an `Sql` instance passed in is the caller's and is never constructed
  here.
- `$disconnect` ends every pool cosmo built — the primary's and the replicas' —
  and leaves every instance the caller passed in, per `client-lifecycle.md`. A
  mixed list (URL primary, instance replica) ends only the URL's.
- `$disconnect` is still idempotent through the one shared promise, and the
  replica pools are ended concurrently with the primary's, under the same
  `timeout`.
- `toSQL()` renders on the primary's instance, always: the text is
  node-independent and a describer must not depend on which replica the
  round-robin would have picked.

## Runtime obligations

- **The connection is resolved once**, in `createClient`. `ClientCore` carries
  the primary `Sql` it always carried, plus an optional reader the read verbs
  consult; nothing downstream of the verbs knows replicas exist.
- **The statement cache is untouched.** One entry per shape, dispatched onto
  whichever connection the router returned — the same mechanism `$transaction`
  already uses to run a cached shape on a scoped connection.
- **`onQuery` reports the node.** A `replica` field on `QueryEvent` — the
  replica's index, or `null` for the primary — so a hook can attribute latency.
  Absent (`null`) whenever no replicas are configured.
- **Counters are shared**, like every other counter on the client: a
  `$metrics()` snapshot reads them, it does not own them.
- A replica list containing the primary's own URL is not an error; it is a
  deployment's choice. The identity check tells it apart from a promoted standby
  and leaves it serving reads.
- **Durations are monotonic** (B305): `cooldown`, `lsnTimeout` and the
  not-a-standby memory read `performance.now()`, so a host clock stepped back
  can neither stretch a refresh's wait nor keep a parked node parked.

## Test plan

Unit (no Postgres):

- LSN parse and compare: `'X/XXXXXXXX'` halves, unpadded hex, an epoch-crossing
  pair, `null`.
- Round-robin order across three replicas; parked nodes skipped; all parked ⇒
  primary; empty list ⇒ primary.
- Cooldown expiry re-admits a node.
- Failover classification: `CONNECTION_*` and `CONNECT_TIMEOUT` fail over, a
  `PostgresError` does not.
- `Marks` barrier: max over wire marks, poisoned by an anonymous mark and by an
  ask, carried by `absorb`.
- The shared poll: N waiters on one replica produce one poll per interval.

E2E against a real streaming standby (`tests/integration/standby_test.ts`,
`.github/start-standby.sh`; CI starts one beside the primary, on 18 and across
the `pg-matrix`, and the file skips without one): plain reads served there; a
read cancelled by a lock conflict retried on the primary (B304); a standby
frozen by `recovery_target_lsn` exactly before a commit reports the commit's
start and does not hold its rows, so only the end is a sound barrier (B299);
`pg_promote()` beside the primary parks the node as diverged and warns once
(B301) — then the file rebuilds the standby.

E2E (the scratch database, which is a primary):

- `connection: { primary, replicas: [<same server>] }` — reads dispatch on the
  replica connection (asserted through `onQuery`'s `replica` field), results are
  identical, and mutations and `$transaction` stay on the primary.
- `pg_last_wal_replay_lsn()` is NULL there, so every live refresh with a barrier
  falls back to the primary: `lsnFallbacks` climbs, results stay correct, no
  staleness.
- A replica URL pointing at a closed port: first read fails over to the primary
  and returns rows, `failovers` is 1, the node shows `parked`, and the next read
  skips it without a second connect attempt.
- `client.$primary` reads immediately after a mutation, on the primary.
- `$disconnect` ends the replica pools it built and leaves a caller's instance
  open.
