# Caching reads

A dashboard asks the same five questions on every page load. A product page
reads the same row for every visitor. The rows behind them change a few times an
hour, and your database answers the question thousands of times in between.

The usual fix is a TTL cache in front of the ORM, and the usual price is
staleness: pick 30 seconds and every edit is invisible for 30 seconds, pick one
second and the cache stops paying for itself. cosmo already knows, per committed
transaction, which queries a change concerns — that is what makes live queries
work — so it can do better. Turn on `cache.reads` and a read's result is held
until a write actually touches it.

The contract is [`specs/read-cache.md`](../specs/read-cache.md).

## Turning it on

```ts
import process from 'node:process';
import { createClient } from 'cosmo';
import { metadata, type Models } from './cosmo.metadata.ts';
import { custom } from './custom.ts';

const client = createClient<Models, { langs: 'en' | 'bn'; defaultLang: 'en' }>(
  {
    connection: process.env.DATABASE_URL!,
    metadata,
    custom,
    defaultLang: 'en',
    cache: {
      reads: {
        // The ceiling on an entry's life. Not the freshness you get — the
        // freshness you are guaranteed if invalidation somehow cannot reach
        // it.
        ttl: 30_000,
        // Only these models cache. Nothing else does, ever.
        models: ['post'],
      },
    },
  },
);

// The cache admits nothing until the replication stream is up — the first
// few hundred milliseconds after `createClient`. `$ready()` waits for it.
await client.$ready();

// One statement.
await client.post.findMany({
  where: { publishedAt: { isNull: false } },
  orderBy: { publishedAt: 'desc' },
});
// None.
await client.post.findMany({
  where: { publishedAt: { isNull: false } },
  orderBy: { publishedAt: 'desc' },
});
```

Admission waits for the replication stream, at start-up as after an outage: a
result read before the stream is live could miss a write the stream would have
evicted it for. For the first ~0.3–0.8 s after `createClient` every read is a
miss. `await client.$ready()` resolves once the stream is live — what a test
that asserts a hit, or a short-lived process (a serverless handler) that wants
hits at all, awaits first; it rejects when the stream cannot be opened.

`cache` is the same option the compiled-statement cache uses (`statements`,
`shadow`); `reads` is this one. They are independent, and a hit here skips both
the compile and the round trip.

## What a hit promises

An entry is served only while no commit cosmo has seen touches it. In practice
that means a write is reflected about as fast as a live query would see it —
replication lag, typically milliseconds — not after `ttl`.

Four things end an entry's life:

- **A write that touches it.** A change to a row the read's tables hold, in a
  column the read actually looked at. Eviction is immediate: there is no window
  to wait out, because nothing is going to re-read it.
- **Your own write, at commit.** A mutation through this client marks its own
  rows before replication delivers the copy, so read-your-writes holds.
- **The TTL.** The ceiling. It is also the only thing that ends an entry over a
  query whose answer moves with the clock rather than with writes — a view
  defined over `now()`, a `CustomSql` column such as `run_at <= now()` — so such
  an entry is served stale for up to `ttl`. Leave those models out of `models`,
  or give them a TTL you can live with. (A `$sql` fragment never caches, so a
  `now()` there is safe.) The TTL runs on the monotonic clock, and on the wall
  clock too, whichever ends first: a host clock stepped back cannot stretch it.
- **Doubt.** If the replication stream drops, resets, or loses history, the
  whole store is emptied and nothing is admitted until the stream is healthy
  again. Reads keep working; they just run.

That last one is the rule worth internalizing: the cache would rather serve
nothing than serve something it cannot vouch for.

## Choosing what caches

`models` is a list, or a record when a model wants its own TTL:

```ts
const perModel = {
  ttl: 30_000,
  models: {
    post: { ttl: 5 * 60_000 }, // rarely edited; hold it longer
    author: true, // the shared ttl
    comment: false, // never (the same as leaving it out)
  },
  maxEntries: 5_000, // LRU beyond this; default 1000
};
```

Cache what is read far more often than it is written. A model whose rows change
on nearly every read gains nothing and pays an eviction per write.

## How much memory it may use

Two bounds, both evicting least-recently-used first, whichever binds first:

```ts
const bounded = {
  ttl: 30_000,
  models: ['post'],
  maxEntries: 1_000, // the default
  maxBytes: 64 * 1024 * 1024, // the default
};
```

`maxEntries` is the cheap one, and on its own it says very little: a thousand
entries is 3 MB of ten-row pages or 1.2 GB of thousand-row ones — the same
number bounding memory that differs by 437×. `maxBytes` is the one that means
the same thing for every shape. Cosmo estimates what an entry retains by pricing
each value the way the runtime does — a string by its length, a `bytea` by its
buffer, a `Date` and a `bigint` by their own allocations — and holds the total
under the bound.

A single result larger than `maxBytes` is never held at all (it would empty the
store to keep one answer); `$metrics().readCache.oversized` counts those, and
raising `maxBytes` is the fix. Set `maxBytes: 0` to remove the byte bound and go
back to the count alone.

One bound for the whole store lets one model crowd out the rest: a model whose
answers are large and rarely read again still pushes out a small one that is hit
constantly, because least-recently-used goes by age, not size. A model can take
its own `maxBytes`:

```ts
const shared = {
  ttl: 30_000,
  models: {
    post: { maxBytes: 16 * 1024 * 1024 }, // big pages; at most 16 MB of them
    author: true, // small and hot; never evicted to make room for posts
  },
  maxBytes: 64 * 1024 * 1024,
};
```

It is a ceiling, not a reservation. A model over its own `maxBytes` evicts its
own least-recently-used entries and nobody else's; nothing is set aside for it,
so room it does not use stays available to every other model, and the store-wide
`maxBytes` still applies on top. A result larger than its model's ceiling is not
held, and counts in `oversized` like one larger than the store's.

```ts
const { bytes, entries } = client.$metrics().readCache!;
console.log(`${(bytes / 1024 / 1024).toFixed(1)} MB across ${entries} entries`);
```

## What never caches

None of these are errors — the read just runs, as it did before:

- **Anything inside `$transaction`**, which has its own snapshot.
- **A model you did not name.**
- **Reads carrying a `$sql` fragment or `$raw`**, which have no canonical key.
- **Streaming reads** (`stream: true`) and **locking reads** (`lock`).
- **`ttl: 0`** on a model, which is how you turn one off without editing the
  list.

Cacheable reads run on the primary even when you have replicas configured: a
standby can be behind a commit cosmo has already marked, and an entry read there
could be stale in a way no later mark would fix. These are the reads that hit
the database once per write, so the primary carries them cheaply.

## Watching it

```ts
const stats = client.$metrics().readCache;
if (stats !== null) {
  const rate = stats.hits / (stats.hits + stats.misses);
  console.log(`hit rate ${(rate * 100).toFixed(1)}%, ${stats.entries} entries`);
  console.log(`evicted ${stats.evicted}, expired ${stats.expired}`);
}
```

`evicted` climbing far faster than `hits` means the models you picked are
write-heavy — cache something else. `expired` dominating means your TTL is
shorter than the read interval, and the entries are dying of old age before
anyone uses them. `refused` counts reads the admission rule turned away: a write
landed while they ran, or the stream was not live. `bytes` is what the held
entries are estimated to retain, and `oversized` counts results too large for
`maxBytes` (or their model's own) to hold at all — if that is climbing, the
bound is below the size of the answers you are asking it to keep.

A cache hit runs no statement, so it appears in `readCache` and nowhere in
`$metrics().statements` — a sudden drop in statement count with steady traffic
is the cache working.

## Clearing it by hand

```ts
client.$cache.clear();
```

Writes evict themselves, so this is for changes the replication stream cannot
see: a restore from backup, a migration run out of band, a bulk load applied
with replication off. It is a no-op when `cache.reads` was not configured.

## Requirements

The cache is the invalidation index pointed at a second consumer, so it needs
the same things live queries need: `wal_level = logical`, a publication covering
the tables (`cosmo subscription-setup`), and a role that may replicate — or a
[relay](relay/README.md), which needs neither of the last two on the app's own
role. Configuring `cache.reads` opens that stream with the client rather than
waiting for a first subscription. Over a relay with `matching: true`, a miss
first waits for the relay to take the read's registration — one round trip to
the relay, so that a write committed during the read cannot slip past it.

If the stream cannot be established, cosmo says so once on `console.warn` and
every read runs uncached. You lose the latency, never the correctness. The same
holds while a stream that was established is down — including when it is the
_relay's_ own replication stream rather than the app's connection to it: the
relay reports that outage, so the store empties and admits nothing until
invalidation can reach it again ([the relay](relay/README.md)).
