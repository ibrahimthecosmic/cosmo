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
index cannot see, see [live queries](live-queries.md)). `lagMs` growing while
`transactions` stands still means the stream is stalled.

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
    }),
  );
}, 10_000).unref();
```

`$metrics()` keeps working after `$disconnect()` for a final scrape.

```ts
await client.$disconnect();
```
