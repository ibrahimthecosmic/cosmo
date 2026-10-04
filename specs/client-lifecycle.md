# Client lifecycle — `$disconnect` and one error per outage

## Overview

A cosmo client has had no end. `createClient` given a URL constructs a
connection pool and, on the first live query, a replication stream — and nothing
on the client can close either, so a process that used live queries cannot exit
without `process.exit`, tests reach past the client into the driver instance to
end it, and `durable-slots.md` had to legislate for a shutdown method that did
not exist ("must not drop the slot"). This spec adds that method,
`client.$disconnect()`, with one ownership rule: **cosmo ends what cosmo
created**.

It also tightens one corner of the live-query transport contract that
`durable-slots.md` made visible: a single replication-stream loss currently
surfaces as _two_ raw driver errors on every subscription (the stream's own
`CONNECTION_CLOSED` and the reconnect attempt's `terminating connection …`),
even when a durable slot then resumes with nothing lost. An outage is one event:
**at most one `error` per outage per subscription**, worded by cosmo, with the
cause attached.

## Goals

- `await client.$disconnect()` leaves nothing of the client's behind: every
  subscription is destroyed, no timer or refresh is pending, the replication
  consumer is gone, and — for a URL connection — the pool is ended. A Node
  process with nothing else open exits.
- A durable replication slot survives `$disconnect` (that is what makes it
  durable); `subscription-setup --drop-slot` remains the only removal.
- A hand-constructed driver instance is the caller's: `$disconnect` never ends
  it, and the caller's own `sql.end()` stays the way to close it.
- One `error` per outage per subscription, with a cosmo message and the driver's
  error as `cause`; the recovery is signalled by data, not by a second event.
- Idempotent and loud: a second `$disconnect` is a no-op; a live query
  registered after it is a `CosmoError`.

## Non-goals

- **No graceful drain of subscriptions.** Destroying a subscription is the
  existing `destroy()`; `$disconnect` calls it for every live one. Refreshes in
  flight complete against the pool and their results are dropped (the
  subscription is already destroyed).
- **No `$connect`.** Connections are lazy (the driver's) and the transport
  starts on the first live query; there is nothing to warm that a first query
  does not.
- **No reuse after `$disconnect`.** A disconnected client is finished; make a
  new one. Plain queries on a URL client fail with the driver's own
  `CONNECTION_ENDED` — not wrapped: it is not one of the SQLSTATE classes
  `errors.md` maps, so it passes through like every other driver error.
- **No suppression of the first error.** An outage still degrades liveness
  (results lag until the stream is back), so it is still reported — once.

## Approach

### `$disconnect`

```ts
const client = createClient<Models>({ connection: url, metadata });
// …
await client.$disconnect(); // subscriptions destroyed, stream ended, pool ended
```

`Client<M, L>` (`src/types/client.ts`) gains

```ts
$disconnect(options?: { timeout?: number }): Promise<void>;
```

on the top-level client only — not on `TransactionClient` (a transaction's
connection belongs to the transaction) and not on the model clients.

Order of operations, always the same:

1. **Subscriptions**: every live subscription of this client is `destroy()`ed —
   each emits `destroy`, leaves its share group, and is unregistered (its
   throttle timer cleared). New registrations from here on throw
   `CosmoError("cosmo: subscribe on a disconnected client")` synchronously, the
   way a cursor on a PK-less model does.
2. **Engine**: stops. Pending stale marks are dropped, the refresh queue is
   abandoned, and the transaction consumer is **unsubscribed** from the fork's
   stream (the fork's `unsubscribe()`, which removes this consumer and leaves
   the stream to its other subscribers, if any).
3. **Connection**, by ownership:
   - **URL connection** (cosmo constructed the `postgres()` instance):
     `sql.end()` — which also ends the fork's replication stream and its
     connection. `options.timeout` (milliseconds) is forwarded to the driver's
     `end({ timeout })` (converted to its seconds) so a hung statement cannot
     hang shutdown; without it the driver waits for in-flight statements.
   - **Instance connection** (the caller passed a `Sql`): nothing. The pool, and
     the replication stream the fork attached to it, stay open until the
     caller's own `sql.end()`; `timeout` is ignored. Documented shutdown
     sequence for that form: `await client.$disconnect(); await sql.end();`.

A durable slot is never dropped: the stream ends (URL) or is left running
(instance), and the slot keeps its position either way — that is the
`durable-slots.md` contract, now with the method it anticipated. "Never dropped"
is about slots that exist; the edge cases below say when one does.

Resolution: after step 3 completes. Idempotent — a second call resolves at once
with no effect.

### Ready

`client.$ready()` (B268) resolves once the replication stream is live — the
moment the read cache starts admitting and a live query's stream covers every
commit after it. It opens the stream if nothing has yet (with `cache.reads` the
stream opens with the client anyway). It rejects with the stream's own error
when it cannot be opened (no publication, `wal_level` not `logical`, a missing
grant), and with an `invalid-state` `CosmoError` on a disconnected client or
when `$disconnect` runs before the stream came up. During an outage it waits for
the stream to return. It is the read cache's start-up window made awaitable:
admission waits for the stream at start-up exactly as it does after an outage
(specs/read-cache.md "Admission").

### One error per outage

The engine forwards replication-stream failures to every subscription as `error`
events (`SubscriptionEvents.error`, `results.ts`: "never terminal by itself").
The fork reports a stream loss twice — the stream's `error`, then each failed
reestablish attempt via `onerror` — and every one of those reached every
subscription verbatim.

The rule now: between a stream loss and the next successful `onsubscribe`, an
engine is **in an outage**. The first failure of an outage is forwarded to every
registered subscription as

```
CosmoError: cosmo: replication stream lost (<driver message>) — reconnecting; live results lag until the stream is back
```

with the driver's error as `cause`. Every further failure of the same outage is
dropped. The outage ends when the stream re-establishes; what follows is data —
a refresh of everything (temporary or recreated slot) or of exactly what the
replayed gap touched (durable, resumed). No "recovered" event: the emit contract
has no such kind and `data` is the recovery.

**A stream that stops delivering is an outage too** (B195). A link that goes
quiet without closing — a failover that moved the address, a NAT dropping state,
a partition — used to leave every live result stale with no `error` at all,
until TCP gave up retransmitting (a quarter of an hour on Linux defaults); the
server dropped the walsender at `wal_sender_timeout` and the client never
learned. The fork (v3.8.9 `subscribe_timeout`, 30 s) sends a status update
asking for a reply every third of the timeout — a walsender answers at once —
and loses the stream's connection when nothing at all arrived for the whole of
it, reported as `SUBSCRIPTION_TIMEOUT`. That is the loss above: one `error` per
subscription, then the refresh when the stream is back. A paused stream
(backpressure) is not watched. The relay transport has the same check on its own
heartbeat (`relay.md` "Heartbeat", B197).

Transport _setup_ failures (publication missing, misconfigured `publications`, a
held durable slot) are not outages: they surface as today, once per attempt,
with their actionable messages, and the next subscribe or reload retries.

Two setup failures come from the stream itself (B153, `live.ts#setupError`):
`wal_level` below `logical` (`55000`) and a role without `REPLICATION` (`42501`
on the walsender). Neither is an outage — the old wording promised a reconnect
that could never succeed. Each is reported once, naming the fix, and counted in
`live.setupFailures`, whether it arrives as the first start's rejection or as a
loss after a revoke. The fork keeps re-establishing the stream in the background
(its retry loop outlives any subscriber), so the engine does not call
`subscribe` again — that would stack consumers on the same retry — and drops the
retries' repeats of the same refusal. When a retry gets through (the grant or
setting was fixed), `onsubscribe` ends the refusal: the transport counts as
started, and every registration is marked stale.

An `error` with no listener is not dropped (B153, `subscription.ts#emitError`):
tseep discards an unlistened event, so a live query whose stream never started
emitted one `data` and then nothing, and a one-process test — which sees its own
writes through the self-write path — could not tell. The first unheard error of
each live query goes to `console.error` with a hint to listen; every one counts
in `live.unheardErrors`. Throwing, as Node's `EventEmitter` does, was rejected:
the emit runs on the engine's async paths, where a throw is an unhandled
rejection that ends a server process for a condition it can recover from.

## Decisions

| Decision          | Choice                                             | Why                                                                                                       |
| ----------------- | -------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Name              | `$disconnect(options?)`                            | The `$` prefix is the client's non-model namespace; `durable-slots.md` already referred to it.            |
| Ownership         | End what cosmo created, never the caller's         | A caller's instance may serve their own queries and subscribers; the URL form is the only one cosmo owns. |
| Instance stream   | Unsubscribe, do not end                            | The fork's stream belongs to the instance; ending it would break the caller's later `subscribe`.          |
| Durable slot      | Kept                                               | Durability is the point; removal is an operator action (`--drop-slot`).                                   |
| After disconnect  | New live queries throw; plain queries pass through | One loud cosmo rule where cosmo is the actor; the driver's `CONNECTION_ENDED` where the pool is.          |
| `timeout`         | Milliseconds, forwarded to `end({ timeout })`      | Every cosmo knob is milliseconds; a hung statement must not hang shutdown.                                |
| Errors per outage | Exactly one, cosmo-worded, `cause` attached        | Two raw driver messages per blip is noise; zero hides degraded liveness; the cause keeps the diagnosis.   |
| Recovery signal   | `data`, no new event kind                          | The emit contract is closed (`subscriptions.md`); a refresh is what recovery means.                       |

## Edge cases

- **`$disconnect` with a refresh in flight**: the statement completes on the
  pool (URL: `end()` waits for it unless `timeout` says otherwise); its result
  reaches a destroyed subscription and is dropped.
- **`$disconnect` inside `$transaction`**: not offered — `TransactionClient` has
  no `$disconnect`. Calling the top-level client's while a transaction is open:
  URL — `end()` waits for the transaction's connection (or the timeout);
  instance — nothing to wait for. A manual transaction never committed or rolled
  back (a test that failed before its `$rollback`) used to hang it silently,
  with no default timeout. The wait is unchanged, but after
  `DISCONNECT_REPORT_MS` (3 s) with one still open, `$disconnect` prints one
  stderr line naming how many and where each was opened: the caller's frames,
  captured when `$transaction()` was called (B188). The client tracks its open
  manual transactions for this; nothing else reads the set.
- **A client never `$disconnect`ed**: an idle pool does not keep the process
  alive (fork v3.8.8, B189). A connection's socket is unref'd while it sits idle
  in the pool and ref'd again the moment work is queued on it, so a script that
  returns from its top level exits at once, while a server (which has its own
  listener) and a live query's replication stream, which is always streaming,
  are unaffected. A leaked manual transaction still holds its connection, and
  with it the process. So does a pool whose `end()` has begun: every socket is
  ref'd again so that `end()` settles. Idle and lifetime timers never hold the
  process either. A LISTEN connection stays ref'd (cosmo does not use one).
- **Two clients on one instance**: each `$disconnect` unsubscribes its own
  consumer; the stream stays for the other; the caller's `sql.end()` closes it.
- **`$disconnect` before any live query**: no transport was ever started — steps
  1–2 are empty, step 3 runs.
- **`$disconnect` during an outage**: the fork's reestablish loop is ended by
  `sql.end()` (URL) or keeps running for the instance's other subscribers; no
  further `error` reaches the destroyed subscriptions.
- **Outage with no registered subscriptions**: nothing to report; the outage
  flag still resets on `onsubscribe`.
- **Durable slot after `$disconnect`**: present, inactive (URL) or still active
  under the caller's stream (instance); `pg_replication_slots` shows which — for
  a slot that exists. One is kept from the moment its holder streams, not from
  the moment its row appears: a `$disconnect` while the fork's
  `CREATE_REPLICATION_SLOT` is still in flight takes the still-ephemeral slot
  with the session (`durable-slots.md` "Creation"), which is the case above one
  step later. `$disconnect` does not wait for a transport to finish coming up —
  slot creation waits on the server for every running transaction, and a
  shutdown that can block for minutes is worse than a slot the next start
  recreates.
- **Deno test sanitizers**: a suite that ends its clients through `$disconnect`
  leaves no open resources — the reason the method exists.

## Interactions

- **`durable-slots.md`**: the "out of scope" `$disconnect` now exists and keeps
  the slot; its Interactions gain this spec.
- **`subscriptions.md`**: the reconnect section gains the one-error-per-outage
  rule; the `error` event's semantics in `results.ts` are unchanged (never
  terminal).
- **`transactions.md`**: `TransactionClient` deliberately lacks `$disconnect`.
- **`relay.md`**: in relay mode the stream is the app↔relay WebSocket. One error
  per outage covers it with the same flag (`relay connection lost`, the socket
  close as `cause`); `$disconnect` closes the socket — cosmo opened it — and the
  relay drops the connection's watch set. A first connect that fails is a setup
  failure, not an outage: one error to the registering query, retried by the
  next `subscribe()`.
- **`metadata.md`**: `createClient` samples may show the shutdown line; no
  artifact change.
- **`errors.md`**: the pass-through rule for unmapped driver errors covers
  `CONNECTION_ENDED` after disconnect.

## Out of scope

- Draining or pausing subscriptions; a `reconnecting`/`recovered` event kind.
- Connection warm-up or health checks.
- Ending a caller-supplied instance on their behalf.

## Runtime notes

- Type layer: `Client<M, L>` gains `$disconnect` (probe → fix → pin in
  `tests/type-tests.ts`: present on `Client`, absent on `TransactionClient`).
- Modules: `src/client/mod.ts` (`$disconnect`: destroy the client's
  subscriptions, `engine.stop()`, then `sql.end({ timeout })` when cosmo owns
  the instance), `src/client/live.ts` (keep the fork's subscription handle;
  `stop()` clears timers, drops the queue, unsubscribes, and makes `register`
  throw; the outage flag in `onStreamError` / `onSubscribed`),
  `src/client/subscription.ts` (a registry of live subscriptions per client for
  step 1 — the `LiveContext` is the natural home).
- Acceptance (e2e, `lifecycle_test.ts`): URL client — subscriptions emit
  `destroy`, a durable slot stays in `pg_replication_slots` and goes inactive, a
  plain query afterwards fails with the driver's `CONNECTION_ENDED`, a live
  query afterwards throws the cosmo error, a second `$disconnect` is a no-op,
  `timeout` is accepted; instance client — after `$disconnect` the caller's pool
  still answers a plain query and the slot stays active until the caller's
  `sql.end()`; `$disconnect` before any live query. One error per outage: the
  existing walsender-kill steps (live and durable suites) assert exactly one
  `error` per subscription, the cosmo wording, and the driver error as `cause`.
  Coverage gate unchanged.
- Node smoke: a script that subscribes, disconnects, and returns from its top
  level exits on its own — no `process.exit`.
