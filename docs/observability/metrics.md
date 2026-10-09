# Observability: $metrics()

Part of [Observability](README.md).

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
index cannot see, see [live queries](../live-queries/README.md)).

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
