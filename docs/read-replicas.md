# Read replicas

A cosmo client talks to one pool on one host. If your database is already one
primary with streaming standbys behind it, the primary is still absorbing every
read — which is the load you scaled out of.

Give `connection` a `{ primary, replicas }` object and reads go to the standbys.
Writes, transactions and the replication stream never leave the primary. This
guide covers what routes where, the one rule that makes live queries safe on a
lagging standby, and what to do about read-your-writes. The contract is
[`specs/read-replicas.md`](../specs/read-replicas.md).

## Configuring

<!-- docs-check: no-run -->

```ts
import process from 'node:process';
import { createClient } from 'cosmo';
import { metadata, type Models } from './cosmo.metadata.ts';
import { custom } from './custom.ts';

const client = createClient<Models, { langs: 'en' | 'bn'; defaultLang: 'en' }>(
  {
    connection: {
      primary: process.env.DATABASE_URL!,
      replicas: [
        process.env.REPLICA_A_URL!,
        process.env.REPLICA_B_URL!,
      ],
    },
    metadata,
    custom,
    defaultLang: 'en',
  },
);
```

Each entry is a URL or a postgres.js `Sql` instance you built yourself, in any
mix — the same rule the single-connection form follows. cosmo ends only the
pools it opened from a URL; an instance you pass in is yours to end.

An empty `replicas: []` is the same as not configuring replicas at all, which
makes a single code path easy to keep across environments:

```ts
const replicas = (process.env.REPLICA_URLS ?? '')
  .split(',')
  .filter((url) => url.length > 0);

const staged = createClient<Models, { langs: 'en' | 'bn'; defaultLang: 'en' }>({
  connection: { primary: process.env.DATABASE_URL!, replicas },
  metadata,
  custom,
  defaultLang: 'en',
});
```

## What routes, and what does not

Reads round-robin across the replicas: `findOne`, `findMany` (including the
`stream` form), `count`, `aggregate`, `groupBy` and `$raw`.

Everything else stays on the primary, and not by heuristic — by construction:

- every mutation, `restore`, and a materialized view's `$refresh`;
- **everything inside `$transaction`**, its reads included: a transaction is one
  connection, and it may write;
- the replication stream behind live queries;
- any read through `client.$primary` (below).

<!-- docs-check: no-run -->

```ts
// A replica answers this one.
const posts = await client.post.findMany({
  where: { publishedAt: { lte: new Date() } },
  orderBy: { publishedAt: 'desc' },
  page: 1,
  pageSize: 20,
});

// The primary answers all three of these.
const created = await client.post.create({
  data: { title: 'Hello', slug: 'hello', authorId: 1, body: 'x' },
});
await client.$transaction(async (tx) => {
  const count = await tx.post.count(); // a read, but inside a transaction
  await tx.author.update({ where: { id: 1 }, data: { name: `n${count}` } });
});
```

## Read-your-writes: `client.$primary`

A standby lags. The write you just made may not be there yet, so a read that has
to see it must say so:

<!-- docs-check: no-run -->

```ts
await client.post.update({
  where: { id: created.id },
  data: { title: 'Hello again' },
});

// A replica might still have the old title. The primary will not.
const fresh = await client.$primary.post.findOne({ where: { id: created.id } });
```

`$primary` is the same model surface with the same types — it just dispatches on
the primary. Use it for the read after a write, for anything a user is about to
be shown as the result of their own action, and for a check whose answer you are
about to write back. Everything else can take the replica.

It is a `BaseClient`, so the client-scope members are not on it — reach for
those on the client itself:

```ts
// @ts-expect-error $primary is a BaseClient: no $transaction on it
client.$primary.$transaction;
```

Without replicas configured, `client.$primary` _is_ the client, so writing it is
free and a code path that uses it works unchanged in every environment.

## Live queries on a lagging standby

This is the part worth understanding, because getting it wrong would be worse
than not routing at all.

A live query promises that what you last received converges on what the database
holds. Suppose a row changes, the invalidation reaches your client, and the
refresh reads a standby that has not replayed that change yet. You would receive
the **old** rows — and then nothing, because the mark has been answered. A live
query silently stuck on stale data is a worse failure than a slow one.

So cosmo refreshes from a standby only when it can prove that standby already
has the change. Every invalidation that arrives over replication carries the
position where its transaction's commit record ends; before refreshing on a
replica, cosmo waits for that node's `pg_last_wal_replay_lsn()` to reach it.
(The end, not the start: a standby that has replayed everything up to a commit
but not the commit itself reports exactly the commit's start.) If the node does
not catch up quickly (250 ms by default), the refresh reads the **primary**
instead. Waiting is never an error and never delays a refresh beyond that
budget.

Some refreshes have no LSN to wait for, and those always read the primary:

- the initial run, `reload()`, `patch()` and page navigation — you asked, there
  is no commit behind it;
- a **self-write** — your own mutation, which cosmo marks at commit without
  going through replication;
- a refresh after a replication outage, where the mark says "everything is
  stale" rather than naming a transaction.

Nothing about your code changes; `subscribe: true` works exactly as it did:

<!-- docs-check: no-run -->

```ts
const live = client.post.findMany({
  where: { publishedAt: { lte: new Date() } },
  subscribe: true,
});
live.on('data', ({ data }) => {
  console.log(`${data.length} posts`);
});
```

## When a replica goes down

A read that cannot reach its replica — the host refused the connection, DNS
failed, the socket died, the connect timed out — is retried once on the primary
and returns normally. That node is then **parked** for a cooldown (10 s by
default) so the next reads skip it instead of paying for a failed connect each
time. After the cooldown it is eligible again, and the next read is the probe.

A read the standby itself cancels is retried on the primary too. Replay cannot
wait forever for a long read: when it needs rows the read's snapshot still sees
(a `VACUUM` on the primary removed them) or a lock the read holds (an
`ALTER TABLE`), the standby cancels the read after `max_standby_streaming_delay`
— "canceling statement due to conflict with recovery". The primary would have
answered, so cosmo asks it, once; the node stays in service, and the retry is
counted as `conflicts`. Only where no retry is possible (a `stream` walk past
its first row) does the error reach you, as a `ConcurrencyError` that says it
was a recovery conflict.

Two things this deliberately does _not_ do:

- **No other server error fails over.** A syntax error, a permission error, a
  statement timeout — the server answered, and it answers the same way on every
  node. Retrying it elsewhere buys a second failure and hides which node
  replied.
- **A `stream` walk only fails over before its first row.** A cursor that has
  already handed you rows cannot be restarted without delivering them twice, so
  a connection lost mid-walk surfaces to your `for await` instead.

## Watching it work

`$metrics().replicas` is `null` when no replicas are configured and a routing
summary when they are:

<!-- docs-check: no-run -->

```ts
const metrics = client.$metrics();
if (metrics.replicas !== null) {
  console.log({
    reads: metrics.replicas.reads, // statements a replica served
    failovers: metrics.replicas.failovers, // retried on the primary
    conflicts: metrics.replicas.conflicts, // cancelled by recovery, retried
    lsnWaits: metrics.replicas.lsnWaits, // refreshes that waited
    lsnWaitMs: metrics.replicas.lsnWaitMs, // total ms spent waiting
    lsnFallbacks: metrics.replicas.lsnFallbacks, // refreshes sent to primary
    nodes: metrics.replicas.nodes, // per replica: reads, failovers, conflicts,
    // parked, diverged, pool
  });
}
```

The `onQuery` hook names the node for every statement — the replica's index, or
`null` for the primary:

```ts
const watched = createClient<Models, { langs: 'en' | 'bn'; defaultLang: 'en' }>(
  {
    connection: { primary: process.env.DATABASE_URL!, replicas: [] },
    metadata,
    custom,
    defaultLang: 'en',
    onQuery(event) {
      const node = event.replica === null
        ? 'primary'
        : `replica[${event.replica}]`;
      console.log(`${node} ${event.verb} ${event.durationMs.toFixed(1)}ms`);
    },
  },
);
```

Two numbers worth an alert:

- **`failovers` climbing steadily** — a replica is unreachable and every
  cooldown expiry re-probes it.
- **`lsnFallbacks` climbing in lockstep with `reads`** — the node is answering
  reads but reports no replay position, so it is not a standby at all. A primary
  listed by mistake, a pooler routing to the primary, or a standby that has been
  promoted. If it is the primary itself (same cluster, same timeline), ordinary
  reads are still correct; live queries just never get the benefit. cosmo
  re-checks once per cooldown, so a standby rebuilt behind the same URL starts
  serving refreshes again without a restart.
- **`nodes[i].diverged`**, with a `replica-diverged` warning — the node is out
  of recovery and is _not_ the primary: a standby promoted while the primary
  stayed up (a failover drill, a split brain, an orchestrator acting during a
  partition). Its history forked at the promotion, so cosmo sends it no reads
  until it is a standby again. It finds out within a cooldown of the promotion
  (10 s by default); reads in that window still went there.

## Tuning

The three knobs live on the connection object, next to the nodes they govern:

<!-- docs-check: no-run -->

```ts
const tuned = createClient<Models, { langs: 'en' | 'bn'; defaultLang: 'en' }>({
  connection: {
    primary: process.env.DATABASE_URL!,
    replicas: [process.env.REPLICA_A_URL!],
    /** ms a node is skipped after a connection-level failure. */
    cooldown: 30_000,
    /** ms a refresh waits for a node to replay past its cause. */
    lsnTimeout: 500,
    /** ms between replay-LSN polls while waiting. */
    lsnInterval: 25,
  },
  metadata,
  custom,
  defaultLang: 'en',
});
```

Raise `lsnTimeout` when your replicas lag more than a few hundred milliseconds
and you would rather wait than send refreshes to the primary; lower it when
refresh latency matters more than where the read lands. `lsnInterval` is a
polling cost, not a correctness knob — waiters on one node share a single poll,
so a client with hundreds of live queries waking on the same commit issues one
statement per interval, not hundreds.

## What this does not do

- **No write routing and no multi-primary.** `replicas` is a read fan-out.
- **No automatic read-your-writes.** cosmo does not track a session watermark
  and quietly send post-write reads to the primary; that would make replicas
  useless for any workload that writes. `$primary` is explicit.
- **No latency- or load-based choice.** Round-robin only: a client sees its own
  traffic, not the node's, so anything cleverer would be guessing. Put a pooler
  in front if you need more.
