# Live queries: Errors and reconnects

Part of [Live queries](README.md).

## Keyed refreshes

When a live query is invalidated, cosmo normally re-runs its whole statement.
For the most common write in a live application — editing a row the result
already shows — it does something cheaper instead. If every change behind the
refresh was an update to a row the last emission held, and none of the columns
that changed decide **which** rows the query returns or **in what order**, then
the row set cannot have moved. cosmo re-reads just those rows by primary key and
splices them into the result it already had.

You do not ask for this; it happens when it is provably safe. What you see is a
much smaller statement:

```sql
-- instead of the whole page, its includes and its count(*):
select … from "posts" as "t0" … where ("t0"."author_id" = $1) and "t0"."id" = any($2)
```

`$metrics().live.keyed` counts the refreshes that took this path.

### When it applies

- **The surface is `findOne` or an offset `findMany`.** Cursor windows are
  excluded, because `hasNext` and the window edges depend on rows just outside
  the window that a splice never sees. `count`, `aggregate` and `groupBy` have
  no rows to splice.
- **The changed columns are display columns.** A column your query filters on,
  sorts by, or counts through is a _placing_ column; changing one may move the
  row, so the full statement runs. Editing a title while the list filters on
  `authorId` and sorts by `createdAt` is the case this was built for.
- **cosmo can see what changed.** That needs both row images, which replication
  carries only under `REPLICA IDENTITY FULL`:

  ```sh
  pnpm exec cosmo subscription-setup --replica-identity-full posts \
    --replica-identity-full comments
  ```

  Writes through this client ship whole images of their own, but replication
  delivers the same transaction moments later and a refresh answers every change
  pending when it starts — so on a table without a full identity that second
  copy still forces the whole statement. In practice this is a full-identity
  feature.

- **The row is on the current page.** A marked row the result did not hold falls
  back to the full statement rather than guessing whether it could enter.
- **The query has no `distinct`**, where which row represents a group is not a
  property of that row alone.

Anything else — an insert, a delete, a truncate, a change on an included table,
a `reload()`, a reconnect — runs the full statement, as before.

### What it costs

cosmo holds the rows of the last emission for a query that could use this path.
That is the one place the live machinery keeps rows, and it is bounded:

```ts
const bounded = createClient<Models, { langs: 'en' | 'bn'; defaultLang: 'en' }>(
  {
    connection: process.env.DATABASE_URL!,
    metadata,
    custom,
    defaultLang: 'en',
    subscribe: { keyedRefreshCap: 200 }, // rows; 0 turns keyed refreshes off
  },
);
bounded.$metrics().live.keyed;
```

The default is 1000 rows per subscription. A result larger than the cap is not
retained and always refreshes in full, so an unbounded `findMany` over a big
table costs nothing extra.

## Errors and reconnects

Two kinds of failure reach the `error` event, and neither is terminal:

- **A refresh failed** (a bad expression, a lost connection mid-statement, a
  server `statement_timeout`). The subscription stays stale and retries: after
  one window at first, then waiting twice as long after each consecutive
  failure, up to 30 seconds. `error` fires once for the streak (again only if
  the error changes), and the `data` that follows a successful retry ends it.
  `patch()` starts over; `$metrics().live.refreshErrors` counts every attempt.
  One failure is not retried on a timer, because waiting cannot fix it: a result
  past the 256 MB cap below (`CosmoError`, reason `result-too-large`). The query
  runs again on the next write to its tables (which may have shrunk it),
  `patch()`, a page move or `reload()`.
- **The replication stream was lost.** Every registered subscription gets
  exactly one `error` per outage, worded
  `cosmo: replication stream lost (…) — reconnecting; live results lag until the stream is back`
  with the driver's error as `cause`. Recovery is signalled by `data`, not by a
  second event.

What happens after a reconnect depends on the replication slot. By default the
slot is temporary, so transactions committed during the outage are gone and
**every** subscription is marked stale and refreshed. A named slot keeps them
and replays only what was missed; see [Durable slots](../durable-slots.md). A
client in relay mode gets the same two outcomes from the relay — replay from its
buffer, or a reset when history is gone — with the error worded
`cosmo: relay connection lost (…)`; see [The relay](../relay/README.md).

Setup failures are different: a missing publication, a slot another client
holds, or a subscribe on a disconnected client throw or emit with an actionable
message and are not retried automatically. The two a server refuses for a
setting or a grant are said once too, and counted in
`$metrics().live.setupFailures`:

- `wal_level` below `logical` — the message names the setting and its managed
  spellings (`rds.logical_replication` on RDS and Aurora,
  `cloudsql.logical_decoding` on Cloud SQL); it takes a server restart.
- a role without `REPLICATION` — the message names `ALTER ROLE … REPLICATION`,
  or a [relay](../relay/README.md), which streams for apps that hold no such
  grant.

cosmo keeps trying the stream quietly in the background; once the setting or
grant is fixed, the next attempt gets through and every live query refreshes,
with no restart of the app. `cosmo subscription-setup` refuses a server whose
`wal_level` is not `logical`, so the first of these shows up at setup time.

Two more pass on their own, and cosmo retries them in the background on the
stream's backoff (50 ms doubling to 1 s) while any live query is open, counting
each failed start in `setupFailures`:

- every replication slot in use (`max_replication_slots`) — other consumers
  (Debezium, another app's stream, an idle slot nobody dropped) hold them all;
  `pg_replication_slots` lists them. The stream starts on the next one freed. A
  [relay](../relay/README.md) lets many apps share one slot.
- no walsender free (`max_wal_senders`), or a lost connection — worded as
  `replication stream lost`.

A new `subscribe` meanwhile tries the start again at once; it never replays the
earlier failure.

If nothing listens for `error`, the first one per live query is printed with
`console.error`, and every one is counted in `$metrics().live.unheardErrors`. A
one-process test sees its own writes refresh even when the stream never started,
so listen for `error` in anything you deploy.
