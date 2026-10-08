# Cancellation — `signal` on every query

## Overview

Every statement cosmo dispatches is awaited to completion. A request that was
abandoned — the HTTP client hung up, a React effect was torn down, a user-facing
search box moved on — keeps a connection busy and a backend working until the
database answers, and a slow query on a small pool is how one abandoned request
becomes a queue.

This spec adds `signal?: AbortSignal` to every query shape and to
`TransactionOptions` (`transactions.md`). An abort before dispatch keeps the
statement off the wire; an abort in flight sends Postgres a **CancelRequest**
through the driver, so the backend stops working, not just the client waiting.
The rejection is the signal's own `reason`, which is what makes
`AbortSignal.timeout(ms)` a per-query deadline with no cosmo knob at all.

## Goals

- `signal` on every query and mutation shape — reads, `count`/`aggregate`/
  `groupBy`, singular and bulk mutations, `restore`, `$raw`, the `stream: true`
  forms, and `subscribe: true` reads.
- An already-aborted signal costs no round trip: the query rejects before the
  statement is built.
- An abort in flight **cancels server side** (the driver's
  `PendingQuery.cancel()` → `CancelRequest` on a second connection), not just
  client side.
- The rejection is `signal.reason`, verbatim: a `DOMException` named
  `AbortError` by default, `TimeoutError` from `AbortSignal.timeout`, or
  whatever the caller passed to `controller.abort(reason)`.
- `signal` on `TransactionOptions` covers every statement inside the
  transaction, in all three forms, without the callback threading it by hand.
- A `signal` never fragments the statement cache: it is a per-call value, not
  part of a statement's shape.
- `subscribe: true` + `signal`: the abort destroys the subscription — the
  lifetime knob a component tear-down already has.

## Non-goals

- **No per-query server-side timeout knob.** `signal:
  AbortSignal.timeout(ms)`
  is the client-side deadline and needs nothing from cosmo; a server-side one
  outside a transaction would mean `SET
  statement_timeout` on a pooled
  connection, which leaks into every later query on it. Inside a transaction it
  exists and is called `statementTimeout` (`transactions.md`).
- **No `CancelledError` class of cosmo's own.** Rejecting with the signal's
  reason is the platform contract (`AbortSignal.throwIfAborted`), it is what
  `fetch` does, and it is the only way `abort(myError)` and
  `AbortSignal.timeout` stay distinguishable. `errors.md`'s "every deliberate
  cosmo failure is a `CosmoError`" is untouched: cosmo did not fail here, the
  caller withdrew the request.
- **No cancellation of a committed mutation.** A write that already succeeded
  resolves, even if the abort raced in behind it — see Edge cases. Nothing rolls
  back a `COMMIT` because a signal fired late.
- **No `signal` on live refreshes.** The engine owns refresh statements
  (`subscriptions.md`); a subscription's `signal` ends the subscription, it does
  not reach into a refresh in flight.
- **No `signal` on `$execute`**, `$disconnect`, `$refresh` or the savepoint /
  commit / rollback commands. `$execute` is the driver's own tagged template,
  which has `.cancel()` on it already; `$disconnect` has `timeout`; the rest are
  control statements (`transactions.md`: never cancelled).
- **No abort of the app-side work around a statement.** Custom resolvers
  (`custom-columns.md`) receive no signal; they are the caller's own functions,
  invoked between statements.

## Approach

### The type surface

One optional member, on `QueryCommon` (which every read and singular-mutation
shape already intersects) and on the four shapes that do not carry it —
`CountQuery`, the aggregate field set, `GroupByQuery` and `BulkMutationMode`:

```ts
export type Cancellable = { signal?: AbortSignal };
```

`Strict` (`src/types/query.ts`) gets `AbortSignal` beside `Date` in its
class-instance escape: without it, passing an `AbortSignal` **subclass** makes
the strictness walker recurse into the instance's own members and reject them as
unknown query keys.

### What a cancel does

```ts
// In the runner, before the timer and the counters: an aborted query never
// becomes a statement at all.
signal?.throwIfAborted();
// …then, around the await:
const statement = compiled.statement; // a driver PendingQuery
const onAbort = () => cancelStatement(statement);
signal.addEventListener('abort', onAbort, { once: true });
try {
  return await statement;
} catch (error) {
  signal.throwIfAborted(); // the abort is the real cause
  throw mapError(schema, error);
} finally {
  signal.removeEventListener('abort', onAbort);
}
```

The driver's `cancel()` is two behaviors in one call, both wanted: a query still
queued (pool saturated, connection busy) is removed from the queue and rejected
without ever being sent; a query already sent gets a `CancelRequest` on a fresh
connection, and the backend raises `57014` on it. Either way the statement's
promise rejects, and the `throwIfAborted` in the catch replaces that rejection
with the caller's reason — `57014` never surfaces from a cancel cosmo asked for.

`cancel()` hands back the promise for that second connection (driver fork
v3.7.4+), and cosmo swallows it — `cancelStatement` is
`Promise.resolve(statement.cancel()).catch(() => {})`. It rejects when the
CancelRequest's connection cannot be opened, and a dropped rejection is an
`unhandledRejection`, fatal on Node by default: a cancel that could not be
delivered would crash the process instead of surfacing as the abort the caller
already gets. A failed CancelRequest is not reported separately — the abort is
the caller's answer, and the statement it could not cancel still rejects or
resolves on its own.

### Where it is honored

| Surface                                    | An abort…                                                                                       |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| Any awaited query or mutation              | cancels the statement; the `QueryPromise` rejects with the reason                               |
| `findMany({ stream })`                     | cancels the fetch in flight and ends the iteration — `next()` rejects with the reason           |
| bulk `{ stream: true }` (`MutationStream`) | cancels the row statement; default mode rolls back, `continueOnError` stops and keeps survivors |
| `subscribe: true`                          | destroys the subscription (idempotent with `destroy()`); the `destroy` event fires as usual     |
| `$transaction` (all three forms)           | cancels the statement in flight; the callback form rolls back (`transactions.md`)               |

A `QueryPromise` that is never awaited never dispatches, so an abort on its
signal is a no-op — as it is for an aborted signal on a query that was never
built.

### When the rejection comes (B196)

A read rejects with the reason **at the abort**: its result is worth nothing to
a caller who withdrew, and the statement may never settle at all — on a
connection that stopped answering without closing (a partition, a NAT dropping
state, a failover that moved the address) the `CancelRequest` reaches a backend
that is running nothing, and the statement waits for TCP to give up, a quarter
of an hour on Linux defaults. Before B196 the caller waited with it: a query
under `AbortSignal.timeout(1500)` on such a connection was still pending at 6 s.

A write waits up to `WRITE_GRACE_MS` (2 s) after the abort for its real outcome:
a committed write resolves, so the late-success rule below holds for every
mutation a server can answer; anything else rejects with the reason when the
grace is out. Either way the statement is left to settle on its own, with a
handler attached.

The driver bounds the connection itself (fork v3.8.9 `cancel_timeout`, the same
2 s): a statement still unsettled that long after its `CancelRequest` is on a
connection that stopped answering, so the driver destroys its socket — what it
held fails with `CONNECTION_CLOSED` and the pool replaces it, instead of routing
every later statement to the dead connection. A statement pipelined behind the
cancelled one fails with it rather than hanging; the one after runs on a fresh
connection.

Rejecting at the abort hands the connection back while the CancelRequest — a
second TCP connection to the postmaster — may still be in flight, and its signal
lands on whatever the backend runs when it arrives: the next borrower's
statement (B379; 1–9 innocent transactions per thousand failed `57014` beside
aborted ones). The driver closes that window (fork v3.8.16): a connection with a
CancelRequest in flight sends nothing more until the request's socket has closed
— the postmaster has signalled the backend by then, and a backend idle when the
signal lands discards it — and one still open after `cancel_timeout` loses the
connection. A connection running a `cancellable()` statement is full, never
busy, so nothing is written behind it either: a statement pipelined there went
out before its cancel existed. The wait is one local round trip, on the abort
path only.

A cancel that lands at the start of a `COMMIT` (or a `ROLLBACK`) fails it with
`57014` and leaves the session in its transaction, aborted (B380). The driver
closes such a connection — `begin`'s at the end of its scope, a `reserve()`d one
when it is released inside a transaction — so the server rolls the transaction
back, rather than keeping it reserved for good or pooling it to fail every later
statement with `25P02`. cosmo's `$transaction` rejects with a
`QueryCancelledError` that says nothing was committed.

### A client-wide deadline (`queryTimeout`)

`createClient({ queryTimeout: ms })` gives every statement that has no signal of
its own a deadline: past it, the statement is cancelled exactly as an aborted
one is (a read at the deadline, a write after the grace) and the query rejects
with **`QueryTimeoutError`** (`errors.md`), a `CosmoError` carrying `timeoutMs`
— cosmo's own deadline, not a caller's withdrawal, so not the signal-reason
contract. It also says which wait it was (B238): `started: false` when the
statement never reached a backend — it waited the whole deadline for a pool
connection, or inside a transaction behind an earlier statement on the
transaction's own — and then `pool` holds the pool's gauges at that moment and
the message names a starved pool instead of advising a longer timeout. A hung
transaction on a full pool used to read as a slow query. Inside a transaction a
statement that never started fails only itself: the server never saw it, so the
transaction is not aborted, and a callback that catches the error carries on and
commits (B243; driver fork v3.8.11 leaves a statement it dequeued out of its
transaction's outcome, where it used to fail the transaction with a raw
`57014`). A query's own `signal`, or a transaction's, replaces it. It covers
live refreshes, which take no signal; not `stream: true` walks (a walk is as
long as its consumer makes it), transaction control statements, or `$refresh` (a
view takes as long as it takes to build). Off by default.

What it is for is the half-open connection above: without any signal, a
statement on one hangs until TCP gives up. A statement under a deadline is
marked `cancellable()`, like a signalled one, so it waits in the pool queue
rather than pipelining behind a busy connection. This is a client-side deadline
and changes nothing on the server; the non-goal above (no server-side
`statement_timeout` outside a transaction) stands.

### Two signals

A query inside a `$transaction(fn, { signal })` can carry a `signal` of its own.
Both are honored: the effective signal is `AbortSignal.any([own, scope])` —
whichever fires first cancels, and the reason is that signal's. The same
combination covers the batch form, where the adopted `QueryPromise` was built
against the outer client: adoption hands the transaction's signal in beside the
connection.

### The statement cache

`signal` is skipped at the top level of both cache keys (`statement-cache.md`).
It is not merely value-like — an `AbortSignal`'s interface members are
enumerable on the prototype, so a walk over the query object would find
functions there, and a query containing a function has no canonical form: every
signalled query would compile fresh and count as a bypass. Skipping the key
keeps one cache entry per shape whether the caller passes a signal or not.

## Decisions

| Decision           | Choice                                                      | Why                                                                                                                                                                                                                               |
| ------------------ | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The knob           | `signal?: AbortSignal` on the query object                  | The platform's cancellation type; already threaded through server frameworks, `fetch` and React tear-downs. No cosmo vocabulary to learn.                                                                                         |
| The rejection      | `signal.reason`, verbatim                                   | `throwIfAborted()`'s contract. Preserves `TimeoutError` vs `AbortError` vs a caller's own error class, which a wrapper would flatten.                                                                                             |
| Server-side cancel | The driver's `CancelRequest`, not just an unhooked await    | Freeing the client while the backend keeps scanning is the bug, not the fix.                                                                                                                                                      |
| Late success       | A write resolves within a 2 s grace; a read rejects at once | A mutation that committed must not be reported as cancelled — the caller can ignore a result, it cannot un-commit a row. A read's late result is worth nothing, and waiting for it on a dead connection was without bound (B196). |
| Client deadline    | `queryTimeout`, opt-in, `QueryTimeoutError`                 | The bound a statement without a signal otherwise lacks on a half-open connection (B196); cosmo's own failure, so a `CosmoError`.                                                                                                  |
| Cache key          | `signal` skipped                                            | A per-call value, and (being function-bearing) one that would otherwise make every signalled query uncacheable.                                                                                                                   |
| Subscriptions      | Abort → `destroy()`                                         | A live query's unit of cancellation is its lifetime; the alternative (cancel one refresh) leaves a subscription that immediately refreshes again.                                                                                 |
| Streams            | Abort ends the iteration with the reason                    | An async iterable's cancellation is a rejected `next()`; `break` is the consumer's own spelling and already worked.                                                                                                               |
| Custom resolvers   | No signal                                                   | They are app functions between statements, not statements. A resolver that wants a deadline closes over the signal it was given.                                                                                                  |

## Edge cases

- **The abort races a successful statement**: a write's rows resolve if they
  arrive within the grace; a read rejects with the reason (B196). `cancel()` on
  a settled query is a no-op in the driver, and the listener is removed when the
  statement settles, so nothing leaks.
- **A connection that stopped answering**: see "When the rejection comes". The
  read rejects at the abort, the write after the grace, and the driver loses the
  connection 2 s after the `CancelRequest`; a `$disconnect()` without a timeout
  no longer waits on the dead statement past that.
- **The abort races an unrelated failure** (a unique violation raised at the
  same moment): the caller sees the abort reason, because `throwIfAborted` runs
  first in the catch. Unresolvable in principle — the platform makes the same
  trade — and the driver's error is not lost, it just isn't the one thrown.
- **The hook and the counters** (`observability.md`): a statement cancelled _in
  flight_ fires `onQuery` like any failure, with the abort reason as `error` and
  `rows: undefined`, and counts in `statements.count` / `statements.errors`; the
  duration is real, being how long it ran before the cancel. A query aborted
  _before_ dispatch fires nothing and counts nothing — it never became a
  statement, and `statements.count` means statements cosmo dispatched.
- **An abort while the pool is saturated**: the statement is dequeued, never
  sent. This is the case a client-side-only timeout cannot fix at all, and the
  one that matters most under load. It holds because a statement under a signal
  is marked `cancellable()` (driver fork v3.8.6): the driver no longer pipelines
  it onto a busy connection, where it would be on the wire but not running, and
  a cancel could only mark it — the CancelRequest went out once the statement
  ahead of it had finished, so a fast query resolved past its deadline and a
  queued write could commit (B169). It waits in the pool queue instead, which
  costs a signalled statement the pipelining an unsignalled one still gets. The
  transaction forms wait for a connection before BEGIN (`sql.begin`,
  `sql.reserve`), with no signal of their own: cosmo races that wait against the
  transaction's signal and rejects with its reason at the abort. A connection
  handed over after that goes straight back — the callback never runs and the
  empty transaction rolls back, and the manual form releases what it reserved.
  "Control statements are never cancelled" is about BEGIN on the wire, not the
  wait before it.
- **A cancel that arrives after the statement's own failure** is a no-op; the
  `CancelRequest` connection is opened only while the query is active.
- **`57014` from anything but our own cancel** — a role-level
  `statement_timeout`, another session's `pg_cancel_backend`, a recovery
  conflict — is mapped to `QueryCancelledError` (`errors.md`), because no signal
  aborted and the failure is the server's.
- **An aborted signal on a `subscribe: true` read**: the subscription is created
  and destroyed synchronously, so `data` never fires and the surface is already
  dead (`reload()` throws) — the `destroy` event has no listener yet to hear it.
  The alternative (throwing from a method whose return type is a `Subscription`,
  not a promise) would be a synchronous throw where callers expect an object.
- **A subscription's signal is read at subscribe time.** `patch({ signal })`
  compiles a new query but does not re-wire the lifetime: the signal the
  subscription was created with is the one that destroys it. Re-wiring would
  mean either leaking the old listener or silently dropping a lifetime the
  caller still holds.
- **The same signal on many queries** is the normal case (one per request); each
  registers and removes its own listener, so nothing accumulates on a long-lived
  signal. A subscription's listener goes when it is destroyed, by hand or by the
  abort (B172).
- **Reads sharing one read-cache flight** (`read-cache.md` "Single flight") each
  answer to their own signal: one reader's abort rejects that reader only, and
  the shared statement is cancelled when every reader has left (B170).
- **`AbortSignal.any` with a transaction signal** produces a signal per
  statement; it is garbage as soon as the statement settles.

## Interactions

- **`transactions.md`**: `signal` on `TransactionOptions`, and the rule that
  control statements are never cancelled. An abort also stops the retry loop —
  the default `on` predicate matches `ConcurrencyError` only, so an abort reason
  ends it without a special case.
- **`errors.md`**: two classes join the mapped set — `QueryCancelledError`
  (`57014`) and `LockTimeoutError` (`55P03`) — for the cancels and lock waits
  cosmo did _not_ ask for.
- **`statement-cache.md`**: `signal` is skipped at the top level of the
  structure and shape keys.
- **`subscription-index.md`**: the share-group key skips `signal` the way it
  skips `subscribe` — it is the member's own lifetime, not part of the query a
  group shares. (An `AbortSignal` has no own enumerable members, so leaving it
  in would canonicalize to `{}` and split a signalled subscription off the
  identical unsignalled group for nothing.)
- **`streaming-reads.md`** / **`mutations.md`**: the stream contracts gain the
  abort row above; nothing else about them changes.
- **`subscriptions.md`**: abort → `destroy()`, no new event.
- **`observability.md`**: no new counter — a cancelled statement is a failed
  statement.

## Runtime notes

- `src/client/execute.ts` owns both paths, which is where every statement
  already goes (`errors.md` "Where mapping happens"): `runStatement` wraps its
  await in one helper, and `runCursor` spells the same contract inline — being a
  generator, it also re-checks the signal before each chunk, so a walk stops
  promptly even if the CancelRequest has not landed.
- `queryPromise` (`src/client/query-promise.ts`) takes the query's own signal
  and hands `run` the effective one, so adoption is the single place the two
  sources combine.
- Acceptance: unit — `anySignal`'s three combinations, and both cache keys'
  indifference to a signal; e2e (`tests/integration/cancel_test.ts`) — the
  pre-dispatch throw counting no statement, a real `pg_sleep` cancelled
  mid-flight with `pg_stat_activity` proving the backend stopped, the reason
  preserved for `AbortController` / `AbortSignal.timeout` / a caller's own
  class, an unrelated failure under a signal still being itself, the
  late-success rule, a `stream` walk aborted between chunks, a `MutationStream`
  aborted in both modes, a subscription destroyed by its signal, and the
  transaction-wide signal in all three forms beside a query's own.
