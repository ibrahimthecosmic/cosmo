# Observability

Three read-only windows into what a client does: a per-statement **query hook**,
**`toSQL()`** on every lazy query, and a **`$metrics()`** snapshot. None of them
can change a query. The contract is
[`specs/observability.md`](../specs/observability.md); the snippets run against
[`examples/blog/`](../examples/blog/).

## The query hook

`createClient({ onQuery })` is called once per statement cosmo dispatches, after
it settles, with the model, the verb, the SQL text and parameters, the duration,
the row count and — when it failed — the same typed error the caller receives
([errors](errors.md)).

```ts
import process from 'node:process';
import { createClient, type QueryEvent } from 'cosmo';
import { metadata, type Models } from './cosmo.metadata.ts';
import { custom } from './custom.ts';

const slow: QueryEvent[] = [];

const client = createClient<Models, { langs: 'en' | 'bn'; defaultLang: 'en' }>(
  {
    connection: process.env.DATABASE_URL!,
    metadata,
    custom,
    defaultLang: 'en',
    onQuery(event) {
      if (event.error !== undefined) {
        // The message and code, not the error object: see "What the events
        // carry" below.
        const { name, message } = event.error;
        const code = (event.error as { code?: string }).code;
        console.error(`${event.model}.${event.verb} failed: ${name} ${code}`);
        void message; // row values can appear here too — log it with care
      } else if (event.durationMs > 200) {
        slow.push(event);
      }
    },
  },
);
```

| Field        | Meaning                                                                                                 |
| ------------ | ------------------------------------------------------------------------------------------------------- |
| `model`      | Model key (`post`).                                                                                     |
| `verb`       | The method that ran the statement: `findMany`, `create`, `updateMany`, `$translations`, `$refresh`, …   |
| `label`      | The query's `label` ([below](#tracing-a-statement-to-its-code)); `undefined` when it has none.          |
| `live`       | `true` when the statement refreshed a live query (initial run, window refresh, `reload()`, navigation). |
| `sql`        | Statement text as dispatched, with `$n` parameters.                                                     |
| `params`     | Parameter values in `$n` order.                                                                         |
| `durationMs` | Time on the connection: from when the statement started running to when it settled.                     |
| `queuedMs`   | Time before that: waiting for a pool connection, or behind another statement on the same connection.    |
| `rows`       | Rows the statement returned; `undefined` when it failed.                                                |
| `error`      | The error the caller receives, already mapped to its class; `undefined` on success.                     |

### What the events carry

`params` are the statement's values — the rows a write sends, the value a filter
compares against — so an event is user data, and 6 of 7 failing events carry the
failing value in `params`. Errors carry values too (see
[errors](errors.md#what-errors-contain)): logging `event` or `event.error`
whole, or `JSON.stringify`-ing it, writes a customer's email or a password hash
into your logs. Log `model`, `verb`, `durationMs`, `error.name` and
`error.code`; add `sql` (it holds `$n` placeholders, never values) when you need
the statement.

What is **not** reported: `$execute` (it is the driver's tagged template),
`BEGIN`/`COMMIT`/`SAVEPOINT`, the replication commands, and connection setup.
The driver's `debug` option remains the wire-level view of every statement on
the pool.

A `MutationStream` reports its matched-keys read as `findMany` and each row
statement under the bulk verb the caller invoked. A shared live refresh reports
one event, on the model and read verb of the member that led it.

An exception thrown by the hook propagates to the caller of the query. A broken
hook is a bug; hiding it in the one place meant to make things visible would be
worse.

## Tracing a statement to its code

At 3am the slow statement is a row in `pg_stat_activity`, and the first question
is which code sent it. Two things answer it.

**`application_name`.** Every session a pool cosmo opens from a URL names itself
`cosmo` (it used to read `postgres.js`, like every other client of the driver).
Name each service instead with the URL — `?application_name=api-web` — or
`PGAPPNAME`; both win over the default. A `postgres()` instance you pass in
keeps its own.

**`label`.** Every verb takes a `label`: the statement carries it as a leading
comment, and the hook event as `label`. Postgres keeps the comment in the text
`pg_stat_activity` and the slow-query log show; `pg_stat_statements` groups by
the statement without it, and shows the text of the first one it saw.

```ts
await client.post.findMany({
  where: { publishedAt: { isNull: false } },
  orderBy: { publishedAt: 'desc' },
  pageSize: 20,
  label: 'home.feed',
});
// /* home.feed */ select "t0"."id" as "id", … from "public"."posts" as "t0" …
```

A label names a call site, not a request: each one is its own statement text,
prepared on its own, so a request id or a user id there would prepare a
statement per request. It is 1–128 printable ASCII characters without `*` (the
comment cannot be ended from inside it); anything else is refused before the
query runs. A live query's refreshes carry the label it subscribed with.

**Explaining it.** The hook event's `sql` and `params` are the statement as it
ran, so the plan is one call away. `EXPLAIN ANALYZE` runs the statement: point
it at a read, or wrap a write in a transaction you roll back.

```ts
const explained = createClient<
  Models,
  { langs: 'en' | 'bn'; defaultLang: 'en' }
>(
  {
    connection: process.env.DATABASE_URL!,
    metadata,
    custom,
    defaultLang: 'en',
    onQuery(event) {
      if (event.durationMs < 500 || event.error !== undefined) return;
      void explained.$execute
        .unsafe(
          `explain (analyze, buffers, format text) ${event.sql}`,
          event.params as never[],
        )
        .then((plan) =>
          console.warn(
            `${
              event.label ?? `${event.model}.${event.verb}`
            }: ${event.durationMs} ms\n` +
              plan.map((line) => line['QUERY PLAN']).join('\n'),
          )
        );
    },
  },
);
await explained.$disconnect();
```

What to look for in the plan: a `Seq Scan` over a large table with a `Filter`
that removes most of its rows (an index is missing, or the predicate cannot use
one — [querying](querying.md) says which spellings an index serves), a `Sort`
over every matching row ahead of a `Limit` (no index in the order's columns and
directions), and `loops=` in the thousands on a lateral (an include running per
row of a set larger than the page).

## Request context, traces and stacks

Tracing and request-scoped logging read the current request from
`AsyncLocalStorage` (OpenTelemetry's Node context manager does). cosmo keeps
each piece of work in the context it belongs to:

- A query's hook event and its error belong to the code that awaited it, and the
  error's stack names that code — a connection failure too, as a
  `ConnectionError` ([errors](errors.md)), where the driver's own error had only
  socket frames.
- A live query's refreshes are the client's work: they run in the context of the
  `createClient` call, not in that of whichever request subscribed first.
- A subscription's listeners run in the context it was created in: a `data`
  listener that asks "who is the current user?" gets the subscriber.
- A failure inside `$transaction` carries the frames of the code that called
  `$transaction`, beside the callback's own.

Create the client at startup, outside any request, and its refreshes start no
span of any request's.

## Server notices

Postgres sends `NOTICE` and `WARNING` messages alongside results:
`drop … if
exists` on something missing, a trigger's `RAISE NOTICE`, a
`ROLLBACK` with no transaction open. By default each is one line on stderr:

```
cosmo: server NOTICE: table "tmp_import" does not exist, skipping
```

`onNotice` routes them instead: into your logger, or nowhere at all.

```ts
const quiet = createClient({
  connection: process.env.DATABASE_URL!,
  metadata,
  custom,
  onNotice(notice) {
    // severity, code (the SQLSTATE), message, and detail / hint / where when sent
    if (notice.severity === 'WARNING') console.warn(notice.message);
  },
});
await quiet.$disconnect();
```

`onNotice: () => {}` drops them. The option applies to every pool cosmo builds
from a URL (the primary's and the replicas'). A `postgres()` instance you pass
in keeps its own `onnotice`.

## Client warnings

A client also speaks for itself: the read cache switching itself off (no
publication, the stream refused), a table's replica identity drifting from the
artifact, an include hop past `subscribe.membershipCap`, a live query failing
with no `error` listener, `$disconnect` waiting on a transaction never
committed, a relay declining this client's registrations. By default each is one
line on stderr. Give the client a `name` and every line says which client it was
— and so does every `QueryEvent`, as `client`:

```
cosmo [orders]: read cache disabled — cosmo: publication "cosmo" does not exist in this database …
```

`onWarning` routes them, with a stable `code` to switch on:

```ts
const named = createClient({
  connection: process.env.DATABASE_URL!,
  metadata,
  custom,
  name: 'orders',
  onWarning(warning) {
    // code: 'read-cache-disabled' | 'replica-identity-drift' | 'membership-cap'
    //     | 'unheard-live-error' | 'open-transactions' | 'relay-matching-declined'
    //     | 'replica-diverged' | 'missing-translation'
    //     | 'unpublished-generated-columns'
    // message: the line the default prints; client: 'orders'; error, when one caused it
    console.warn(
      JSON.stringify({ code: warning.code, client: warning.client }),
    );
  },
});
await named.$disconnect();
```

`onWarning: () => {}` drops them. A graceful `$disconnect` prints nothing.

## `toSQL()`

Every lazy query — reads, aggregates, singular and count-returning mutations,
`restore`, `$translations`, `$deleteTranslation` — exposes the statement it
would send, compiled through the statement cache and never executed:

```ts
const query = client.post.findMany({
  where: { authorId: 1, publishedAt: { isNull: false } },
  orderBy: { publishedAt: 'desc' },
  pageSize: 10,
});

const { text, params } = query.toSQL();
console.log(text); // select … from "public"."posts" … where … $1 … limit $2
console.log(params); // [1, 10]

const rows = await query; // still dispatches once, unchanged
rows.length;
```

`toSQL()` does not dispatch, so a described query is still adoptable by a batch
`$transaction`. Streams and subscriptions have no `toSQL()`: a stream runs many
statements and a subscription's refresh may be the share group's superset — the
hook reports what actually ran.

## `$metrics()`

A fresh snapshot of the client's counters, cumulative since `createClient`
except where noted:

```ts
const m = client.$metrics();

m.statements; // { count, errors, totalMs, queuedMs }
m.transactions; // { count, retries, failed, commitErrors }
m.pool; // { max, open, busy, idle, waiting } — the connection pool right now
m.cache; // { hits, compiles, bypasses, size, bytes, prepared } — null when the cache is off
m.live.subscriptions; // registered live queries right now
m.live.transactions; // committed transactions consumed from the stream
m.live.changes; // row changes on watched tables matched against the index
m.live.marks; // stale marks placed
m.live.refreshes; // statements run on behalf of live queries
m.live.refreshErrors;
m.live.rides; // members served by another member's statement (riders and late joiners)
m.live.suppressed; // data emits skipped as unchanged
m.live.deduped; // stale marks dropped as already visible to a refresh
m.live.countsReused; // paginated refreshes that skipped count(*)
m.live.keyed; // refreshes that re-read only the rows a change touched
m.live.outages; // replication stream losses
m.live.setupFailures; // streams refused for a setting or grant (wal_level, REPLICATION, no publication)
m.live.unheardErrors; // `error` events no listener heard (the first per live query is printed)
m.live.lagMs; // now − commit time of the last consumed transaction; null before the first
m.live.quietMs; // ms since the stream last delivered anything, keepalives included
m.live.relay; // relay mode only, else null: { reconnects, resumed, resets, url, failovers, stalls, framesIn, positionLsn }
```

`durationMs` counts only the time a statement ran, so the `> 200` example above
flags slow statements, not a busy pool. A pool that is too small shows as
`queuedMs` on the events and in `statements.queuedMs`, and as `pool.waiting`
above zero. Look at those before the query plans.

A transaction that fails at `COMMIT` (a deferred foreign key, a serialization
failure under `serializable`) rejects the caller's `$transaction` with the
mapped error. No statement failed, so no `onQuery` event carries it. It is
counted in `transactions.failed`, which counts every transaction that did not
commit, and in `transactions.commitErrors`.

Two ratios are worth watching on a live-query deployment: `rides / refreshes`
(how much the share groups save) and `suppressed / refreshes` (how often an
invalidation cost a query but not a render — high values point at predicates the
index cannot see, see [live queries](live-queries.md)).

For a stalled stream, watch `quietMs`, not `lagMs`. `lagMs` is set only when a
transaction is consumed, so it holds its last value on a stalled stream exactly
as on an idle one — and it is the host's clock minus the server's, so clock skew
reads as lag. `quietMs` counts from the last thing the stream delivered,
keepalives included: an idle healthy stream's keepalives keep it under about 10
s (the driver asks for one every 10 s by default), while a stalled one's climbs
until the driver replaces the stream at 30 s, which `outages` then counts. In
relay mode it times the relay connection, heartbeats included.

Exporting is the application's few lines:

```ts
setInterval(() => {
  const { statements, live } = client.$metrics();
  console.log(
    JSON.stringify({
      qps_total: statements.count,
      q_errors: statements.errors,
      q_mean_ms: statements.count === 0
        ? 0
        : statements.totalMs / statements.count,
      live_subs: live.subscriptions,
      live_lag_ms: live.lagMs,
      live_quiet_ms: live.quietMs,
    }),
  );
}, 10_000).unref();
```

`$metrics()` keeps working after `$disconnect()` for a final scrape.

```ts
await client.$disconnect();
```
