# Observability — the query hook, `toSQL()`, `$metrics()`

## Overview

cosmo has had no window into what it does. The only way to see a statement was
the driver's `debug` option, which reports every wire statement of the pool
without cosmo's vocabulary (which model, which verb, was it a live refresh); the
statement cache exposed its counters through a test-only registry; and the live
engine — the part whose cost an operator most needs to watch — counted nothing.

This spec adds three read-only surfaces: a per-statement **query hook** on the
client, **`toSQL()`** on every lazy query promise, and a **`$metrics()`**
snapshot. None of them can change a query — this is not the `$extends` /
middleware surface `custom-columns.md` and `from-prisma.md` decline.

## Goals

- `createClient({ onQuery })` receives one event per statement cosmo dispatches,
  after it settles, with the model, the verb, the SQL text and parameters, the
  duration, the row count, and the (mapped, `errors.md`) error if it failed.
- `client.user.findMany({ … }).toSQL()` returns the exact statement text and
  parameter list the query would send, without connecting or executing.
- `client.$metrics()` returns counters an operator can scrape: statements run,
  cache hits and compiles, and for live queries the transactions and changes
  consumed, stale marks, refreshes, shared rides, suppressed emits, outages and
  replication lag.
- Zero cost when unused: no text is rendered and no event object is built unless
  a hook is set; counters are plain integer increments.

## Non-goals

- **No query rewriting.** The hook sees a statement after it ran; it cannot
  alter, veto or replace one. (`$extends`/middleware: `from-prisma.md`.)
- **No driver-level events.** `BEGIN`/`COMMIT`/`SAVEPOINT`, the replication
  commands, connection setup and `$execute` are not reported — they are not
  cosmo statements. The driver's `debug` option remains the wire-level view.
- **No built-in exporter.** `$metrics()` is a snapshot; wiring it to Prometheus,
  OpenTelemetry or a log line is the application's few lines.
- **No histograms.** `statements.totalMs` and `count` give a mean; percentiles
  belong in the application's metrics library, fed from the hook.
- **No `toSQL()` on streams or subscriptions.** A `MutationStream` runs many
  statements and a subscription's statement is the share group's superset; the
  hook reports what actually ran.

## Approach

### The query hook

```ts
const client = createClient<Models>({
  connection,
  metadata,
  onQuery(event) {
    log.debug(
      { model: event.model, verb: event.verb, ms: event.durationMs },
      event.sql,
    );
  },
});
```

`QueryEvent` (`src/types/client.ts`):

| Field        | Type                  | Meaning                                                                                                                                                                                                                |
| ------------ | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`      | `string`              | Model key (`user`).                                                                                                                                                                                                    |
| `verb`       | `string`              | `findOne`, `findMany`, `count`, `aggregate`, `groupBy`, `create`, `update`, `upsert`, `delete`, `restore`, `createMany`, `updateMany`, `deleteMany`, `restoreMany`, `$translations`, `$deleteTranslation`, `$refresh`. |
| `label`      | `string \| undefined` | The query's `label` ("Tracing a statement" below); `undefined` on an unlabelled query.                                                                                                                                 |
| `live`       | `boolean`             | The statement was a live-query refresh (initial run, window refresh, reload, navigation).                                                                                                                              |
| `sql`        | `string`              | Statement text as dispatched (`$n` parameters).                                                                                                                                                                        |
| `params`     | `readonly unknown[]`  | Parameter values in `$n` order, unwrapped from the driver's typed-parameter wrappers.                                                                                                                                  |
| `durationMs` | `number`              | Time on the connection: from the moment the statement became the one its connection's backend works on (fork v3.8.7's `query.startedAt`) to settle. 0 for a statement aborted before it started (B181).                |
| `queuedMs`   | `number`              | Time from dispatch to that start: waiting for a pool connection, or behind another statement pipelined on the same connection. `durationMs + queuedMs` is the old dispatch-to-settle wall time.                        |
| `rows`       | `number \| undefined` | Rows the statement returned; `undefined` on failure.                                                                                                                                                                   |
| `error`      | `Error \| undefined`  | The error the caller receives (already mapped by `errors.md`); `undefined` on success.                                                                                                                                 |
| `client`     | `string \| undefined` | The client's `name` (B269, "Client warnings" below); `undefined` on an unnamed client.                                                                                                                                 |

Delivery: synchronously after the statement settles, before the result is
decoded or the error rethrown, once per statement. A `MutationStream` reports
its matched-keys read as `findMany` and one event per row statement under the
bulk verb the caller invoked (`updateMany`). A shared live refresh reports one
event, on the leader's model and read verb. Exceptions thrown by the hook
propagate to the caller of the query — a broken hook is a bug, not something to
swallow.

Verb names are the model-client method names; live refreshes carry the surface's
read verb (`findMany` for list and cursor surfaces) with `live: true`.

### Tracing a statement (B239, decided 2026-10-02)

A slow statement found in `pg_stat_activity` named no code: every cosmo session
read `application_name = postgres.js`, and two call sites of one shape sent the
same text. Two additions:

- **`application_name`** defaults to `cosmo` on every pool cosmo opens from a
  URL (primary and replicas). The URL's `?application_name=` and `PGAPPNAME`
  win; a caller's `postgres()` instance keeps its own.
- **`label`**, a per-call option on every verb (typed beside `signal`,
  `Cancellable`), rides the statement as a leading `/* label */` comment and the
  event as `label`. It is added at dispatch (`cache.ts#compileThrough` and the
  cache's `dispatch`), so it is not part of the shape key: labelled and
  unlabelled calls of one shape share an entry, and each label is its own
  statement text to the driver's prepared-statement cache. Intake refuses any
  label that is not 1–128 printable ASCII characters without `*`, so nothing
  inside it ends the comment. A live query's refreshes carry its subscription's
  label; a share group's members are keyed on it, so the leader's label is every
  member's.

`docs/observability.md` "Tracing a statement to its code" carries the EXPLAIN
recipe over an event's `sql` and `params`.

### Async context and call sites (B292, B298; decided 2026-10-06)

Tracing (OpenTelemetry's Node context manager), request loggers and "current
user / tenant" helpers read the request from `AsyncLocalStorage`. The contract:

- **A direct call's hook event and error** run in the caller's context: the
  statement is awaited inside the caller's async chain. A mapped error is built
  there (`runStatement`), so its stack carries the caller's frame.
- **Live work runs in the client's context.** The replication stream starts on
  the first subscription and outlives it; it is started in the async context of
  the `createClient` call (captured by `AsyncLocalStorage.snapshot()`,
  `src/runtime/async-context.ts#captureContext`, a pass-through where the
  runtime has none). Every refresh a change schedules — one this client's own
  write caused included — enters that context, so its hook event is the
  client's, never the request's that subscribed first (which, before, parented
  every refresh in a trace and kept that request's context alive for the
  stream's lifetime). A refresh the subscriber asks for (the initial run,
  `reload()`, `patch()`, page navigation) runs in the asker's.
- **A subscription's listeners run in its subscriber's context**: every event it
  emits (`data`, `delta`, `patch`, `loading`, `error`, `destroy`) enters the
  context the subscription was created in, whichever context the refresh behind
  it ran in. The subscription keeps that context reachable while it lives.
- **A connection failure is a `ConnectionError`** (`errors.md` "Connection
  failures"), built at the call: the driver's socket error has only `node:net`
  frames, and grouped every outage as one issue with no call site.
- **`$transaction` keeps its caller.** The callback runs inside the driver's
  `BEGIN`, so an error's async chain leads back to the driver; the callback and
  batch forms append the frames of the code that called `$transaction` to a
  failure's stack (captured at entry, rendered only on a failure, once per error
  object). A non-`Error` rejection is left alone.

### `toSQL()`

`QueryPromise<R>` gains

```ts
toSQL(): { text: string; params: readonly unknown[] };
```

It compiles the query through the statement cache exactly as dispatch would (a
cache miss populates the cache; shadow mode verifies as usual) and renders the
statement the driver would send, without executing it. Calling `toSQL()` does
not dispatch the query, and awaiting afterwards still dispatches once. It is
available on every lazy query: reads, aggregates, singular and count-returning
mutations, `restore`, `$translations`, `$deleteTranslation`.

`params` are the bound values in `$n` order, unwrapped like the hook's. A
`createMany` too large for one statement (`mutations.md` "`createMany` at
scale") describes its first slice's statement.

### `$metrics()`

```ts
const m = client.$metrics();
```

`Metrics` (`src/types/client.ts`):

```ts
{
  statements: { count: number; errors: number; totalMs: number; queuedMs: number };
  transactions: { count: number; retries: number; failed: number; commitErrors: number };
  pool: { max: number; open: number; busy: number; idle: number; waiting: number };
  cache: {
    hits: number; compiles: number; bypasses: number; size: number;
    bytes: number;           // the kept shapes' estimated bytes (cache.maxBytes)
    prepared: number;        // distinct shapes dispatched prepared (cache.preparedShapes)
  } | null;
  live: {
    subscriptions: number;   // currently registered
    transactions: number;    // committed transactions consumed from the stream
    changes: number;         // row changes matched (watched tables only)
    marks: number;           // stale marks placed (wire + self-write + reconnect)
    refreshes: number;       // statements executed on behalf of live queries
    refreshErrors: number;
    rides: number;           // members served by another member's execution (riders, late joiners)
    suppressed: number;      // data emits skipped as unchanged
    deduped: number;         // marks dropped: transaction already visible to a refresh
    countsReused: number;    // paginated refreshes that skipped count(*)
    keyed: number;           // refreshes that re-read only the rows a change touched
    outages: number;         // replication stream losses
    setupFailures: number;   // stream setups refused for a setting or grant (B153)
    unheardErrors: number;   // `error` emits no listener heard; the first per query is printed
    lagMs: number | null;    // now − commit time of the last consumed transaction
    quietMs: number | null;  // since the stream last delivered anything (B306)
    relay: {                 // relay mode only (relay.md); null on a direct stream
      reconnects: number;    // relay connections re-established after the first
      resumed: number;       // reconnects the relay resumed from its replay buffer
      resets: number;        // `reset` frames: the relay lost history, everything marked
      url: string | null;    // the relay URL connected (relay-ha.md); null while down
      failovers: number;     // connects that landed on a different URL than the last
      stalls: number;        // `stalled` frames: the relay's own stream went down
      framesIn: number;      // transaction frames received
      positionLsn: string | null; // the stream position the client would resume from
      marksIn: number;       // mark frames received (relay-matching.md); 0 in tx mode
      marked: number;        // stale marks those frames carried
      registrations: number; // registrations the relay holds for this client
    } | null;
  };
}
```

`transactions.count` counts every `$transaction` that reached its `BEGIN` — all
three forms, and every attempt of a retried callback; `transactions.retries`
counts the attempts after the first, so `retries / count` is the contention rate
of a `retry`-ing workload (`transactions.md`). A retried transaction's
statements are counted per attempt too: the work really did happen twice.
`transactions.failed` counts the attempts that did not commit, for any reason —
a body that threw, a failed statement, a cancel, a manual `$rollback()`,
COMMIT's own error — and `transactions.commitErrors` the ones among them that
COMMIT itself refused: a deferred constraint, a serialization failure at commit
(B182). Those reach the caller as the mapped error of its `$transaction` (or
`$commit()`), and no statement event sees them: `QueryEvent.model` is a model
key and a COMMIT has none, so there is no hook event for it. An `errors / count`
dashboard adds `commitErrors` to see every failure.

`statements.totalMs` sums the events' `durationMs` (time on the connection) and
`statements.queuedMs` their `queuedMs` (B181): a saturated pool shows as queue
time, not as slow statements. `pool` is the primary's connection pool at the
moment of the call, read from the driver's queues (fork v3.8.7's `sql.stats()`):
its size (`max`), the connections `open` (or opening), `busy` (serving a
statement, a transaction or a reservation) and `idle`, and the statements (and
transactions) `waiting` with no connection yet. A statement pipelined onto a
busy connection is not waiting: it has its connection, and its wait shows in
`queuedMs`. A caller-supplied `Sql` reports its own pool. Each
`replicas.nodes[i]` carries the same `pool` for its replica.

Counters are cumulative since `createClient`; `subscriptions`, `cache.size`,
`lagMs` and `quietMs` are instantaneous. `cache` is `null` when the statement
cache is off. `lagMs` is computed from the fork's `TransactionInfo.date` (the
commit timestamp) at the moment the transaction's marks were placed; it is
`null` until the first transaction is consumed and stays at its last value
between transactions (an idle stream has no lag to report). So it cannot tell a
stalled stream from an idle one — both consume nothing — and, as host clock
minus the server's, it carries clock skew (negative when the host runs behind).
`quietMs` is the stall signal (B306): milliseconds since the stream last
delivered anything, keepalives included, on the monotonic clock — the fork's
`SubscriptionHandle.quietMs` (v3.8.14) on a direct stream, the relay
connection's last frame (its heartbeats included) in relay mode; `null` before a
stream is established and after `$disconnect`. The fork's watchdog asks the
walsender for a keepalive every third of `subscribe_timeout` (30 s by default),
so a healthy idle stream stays under ~10 s; one growing past that is stalled,
and the watchdog replaces it at `subscribe_timeout`. A `cosmo relay`'s own
`metrics()` carries the same `quietMs` for its replication stream (`null` while
standing by). The snapshot is a fresh object; mutating it changes nothing.

### Server notices

_Built 2026-09-30 (B187)._
`createClient({ onNotice?: (notice: ServerNotice) =>
void })` receives every
`NOTICE` / `WARNING` the server sends on a pool cosmo builds from a URL (primary
and replicas); `ServerNotice` is the driver's parsed message (`severity`,
`code`, `message`, and the optional fields by name). The default prints one line
on stderr, `cosmo: server <SEVERITY>: <message>`, the form
`cosmo subscription-setup` prints. The driver's own default was `console.log` of
the parsed object: nine lines on stdout, which broke a server's JSON log stream
and was printed by the testing guide's own `drop database if
exists`. A caller's
`postgres()` instance is left alone (its `onnotice` is its own). Notices are not
counted in `$metrics()` and do not reach `onQuery`: they are not statements, and
a hook that wants them takes the option.

### Client warnings

The client's own warnings (B269) go through one function (`client/warnings.ts`):
each has a stable `code` (`CosmoWarningCode`: `read-cache-disabled`,
`replica-identity-drift`, `membership-cap`, `unheard-live-error`,
`open-transactions`, `relay-matching-declined`, `replica-diverged`,
`missing-translation` — B339, `unpublished-generated-columns` — B345), a
`message` — the line the default prints, headed `cosmo:` or, on a client created
with `name`, `cosmo [<name>]:` — the client's `name`, and the `error` behind it
when there is one. `onWarning` receives them; without it each is one line on
stderr (`console.error` for the two that report a failure —
`unheard-live-error`, `open-transactions` — `console.warn` for the rest). The
default `onNotice` line carries the same head, and every `QueryEvent` carries
the name as `client` (`undefined` on an unnamed client). A stream ending because
`$disconnect` ended it is no fault and raises nothing (B270).

### Implementation shape

One runner, `execute.ts#runStatement(core, op, statement)`, is the single place
a cosmo statement is awaited: it times, counts, maps the error (`errors.md`) and
fires the hook. Every dispatch site (model client, mutation execution, streams,
live refreshes) goes through it. The hook's text and params come from the
dispatched query object: a cache dispatch is `sql.unsafe(text, values)` whose
text is known; a cache-off dispatch is a tagged fragment rendered with the
cache's own renderer (already pinned equal to the driver's serializer).
Rendering happens only when a hook is set or `toSQL()` is called.

Counters live in one per-client object shared by the core, the live engine and
the subscriptions; `$metrics()` copies it and reads the cache's stats and the
subscription set's size.

## Decisions

| Decision              | Choice                                  | Why                                                                                         |
| --------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------- |
| Hook shape            | One `onQuery` callback, read-only event | Logging/tracing need exactly this; anything that can rewrite is the declined middleware.    |
| Delivery              | After settle, synchronous               | Duration and outcome are known; ordering relative to the caller's `await` is deterministic. |
| Hook errors           | Propagate                               | Swallowing would hide a bug in the one place meant to make things visible.                  |
| `toSQL()` compiles    | Through the cache, no dispatch          | The text must be what would run — the cached text is exactly that.                          |
| `$metrics()` scope    | Statements, cache, live                 | The three cost centres; each counter names a specific tuning question.                      |
| No histograms         | Mean only from `count`/`totalMs`        | Percentiles need the app's library; the hook feeds it per event.                            |
| Wire-level statements | Not reported                            | They are the driver's; its `debug` hook already exists.                                     |

## Edge cases

- **Hook on a shared refresh**: one event, `live: true`, the leader's model and
  verb, `rows` the superset's row count; riders and late joiners report nothing
  (nothing ran for them).
- **`toSQL()` then `$transaction([q])`**: allowed — `toSQL()` does not dispatch,
  so the query is still adoptable.
- **`toSQL()` on a query with a Custom app resolver**: the statement text is
  what runs before resolvers; resolvers are not SQL.
- **CustomSql (uncacheable) queries**: `toSQL()` compiles fresh (the cache
  bypasses them as always) and renders the fragment.
- **Hook throws**: the query's caller sees the hook's exception; the statement
  already ran (a mutation is committed if it was outside a transaction).
  Counters were updated before the hook fired.
- **`durationMs` under the concurrency cap**: measured from when the statement
  started on its connection — waiting for a walker slot is not query time, and
  neither is waiting for a pool connection or behind a pipelined statement,
  which is `queuedMs` (measured from dispatch, after the slot was granted).
- **The start is the client's observation**: a pipelined statement starts on the
  server as soon as the one ahead finishes, but the client marks it when it
  reads that one's `ReadyForQuery`. Event-loop lag at that moment moves
  milliseconds from `durationMs` into `queuedMs`; their sum is unchanged (B207).
- **`lagMs` on a client that never subscribed**: `null`.

## Interactions

- **`errors.md`**: the hook's `error` is the mapped error.
- **`statement-cache.md`**: `toSQL()` and the hook read the cached text; the
  cache's `stats` become public through `$metrics().cache`.
- **`transactions.md`**: `transactions.count` / `transactions.retries` are the
  retry loop's only report — the error an exhausted budget throws says nothing
  about the attempts.
- **`subscriptions.md` / `subscription-index.md`**: the live counters name the
  spec's own concepts (marks, refreshes, rides, suppression, outages).
- **`relay.md`**: `live.relay` is the client's half; the relay process itself
  answers `/metrics` (transactions, frames, bytes, connections, disconnects by
  reason, replay buffer, the decode union, per-connection backlog).
- **`relay-ha.md`**: `live.relay.url` says which relay of a pair is leading,
  `failovers` counts the handovers this client followed, and `stalls` counts the
  times its relay reported its own replication stream down — the one outage an
  app cannot see from the socket.
- **`relay-matching.md`**: `live.relay`'s last three counters are the matching
  half — mark frames in, marks they carried, registrations held; the relay's
  `/metrics` gains a `matching` block (connections, tables, deduplicated
  registrations, the subscriptions behind them, changes routed, marks produced,
  changes that reached the floor).
- **`client-lifecycle.md`**: `$metrics()` keeps working after `$disconnect` (a
  final scrape); `subscriptions` is then 0.
- **`from-prisma.md`**: the `$extends`/middleware row gains the hook as the
  logging answer.
- **`streaming-reads.md`**: a `findMany({ stream })` walk is one statement — one
  `onQuery` event at close (`rows` = rows delivered) and one `statements` count.

## Runtime notes

- Type-layer changes: `QueryPromise.toSQL()`, `Client.$metrics()`,
  `ClientOptions.onQuery`, the `QueryEvent`/`Metrics`/`CompiledSql` types —
  probe → fix → pin in `tests/type-tests.ts`.
- `queryPromise(run, describe)` takes the describer alongside the runner; every
  construction site supplies one.
- Acceptance: e2e — hook events for a read, a mutation, a failing statement
  (mapped error), a stream and a live refresh; `toSQL()` text and params equal
  what the driver's `debug` hook then sees executing, and `toSQL()` alone
  executes nothing; `$metrics()` counters after a known sequence of operations,
  with the cache on and off, and `lagMs` after a consumed transaction.
