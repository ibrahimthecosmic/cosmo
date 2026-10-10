# Read cache — the invalidation index pointed at a second consumer

> **Status (2026-09-14).** **Implemented.** Backlog **B30**, unparked: the
> product decisions this spec records are what it was waiting on. The paragraphs
> marked _built_ record where the build settled a detail differently from the
> design. _Amended 2026-09-24:_ per-model byte ceilings (**B88**, "Bounds"), and
> the future work re-assessed — two items closed, the rest parked on the
> evidence that would reopen each.

## Overview

A live query is an invalidation index plus a re-query. The index — the trie of
`subscription-index.md`, the matcher of `subscriptions.md`, the marks they
produce — answers one question per committed transaction: _which registered
queries does this change concern?_ Every piece of it is already built, gated and
running in two places (in-process, and inside the relay since
`relay-matching.md`).

This spec points that index at a second consumer. A **read cache** holds the
result of a non-live read and serves it again; an entry dies the moment a mark
touches it. The cache issues no queries of its own, emits no events and keeps no
windows — it registers a footprint, waits to be told the answer changed, and
throws the entry away when it is.

`ttl` is the ceiling, not the contract. In normal operation an entry's staleness
is one replication lag, not one TTL; the TTL bounds only what invalidation could
not prove — the window before the transport is live, a read the admission rule
refused to vouch for, an entry nobody ever read again — and what invalidation
cannot see at all: an answer that moves with the clock (a view over `now()`, a
`CustomSql` reading it), which no write marks (B303; a `$sql` read never
caches). The TTL is measured on both clocks and ends on whichever says so first
(B305): the monotonic one, so a host clock stepped back cannot stretch it, and
the wall one, so an entry still ages while the host is suspended (when Linux's
monotonic clock stops).

It is **opt-in per model**, per client:

```ts
const client = createClient<Models>({
  connection: process.env.DATABASE_URL,
  subscribe: { publication: 'cosmo' },
  cache: { reads: { ttl: 30_000, models: ['Post', 'Tag'] } },
});

await client.post.findMany({ where: { published: true } }); // miss: one statement
await client.post.findMany({ where: { published: true } }); // hit: no statement
await client.post.update({ where: { id }, data: { title } }); // both entries die
```

## Goals

- **A hit answers a read with no database round trip** — no statement, no
  network, no planning, no execution.
- **A hit is never knowingly stale.** An entry is served only while no commit
  the client has seen touches it. Anything else — a doubtful mark, a gap in the
  stream, a read the client cannot place against the marks it has applied — is a
  miss, never a hedge.
- **Bounded and in-process.** A known cap on entries, per client, with no new
  dependency, no serialization contract and no second store to operate.
- **Opt-in, and narrow by default.** A model caches because it was named. No
  client-wide default turns caching on for a table whose staleness matters.
- **It composes rather than special-cases.** Direct transport or relay, matching
  mode on or off, primary or replica, statement cache warm or cold: the cache
  registers the footprint the compiler already produced and reads the marks the
  engine already delivers.

## Non-goals

- **No shared or fleet-wide cache.** Entries live in one process. A shared store
  is future work and needs an admission rule this spec does not have: two
  instances racing a read against each other's evictions can write back rows
  that were stale before they landed ("Out of scope").
- **No stale-while-revalidate.** Serving rows known to be stale while a refresh
  runs is a different contract; this one says a hit is as good as a read.
- **No incremental maintenance.** Entries are evicted, never patched. Keyed
  refresh (`subscriptions.md`) splices rows because a subscription owns its
  result and will re-read anyway; a cache entry has no owner waiting on it, so
  the cheapest correct thing is to forget it.
- **Not a subscription.** No events, no throttle window, no refresh, no share
  group. The cache never issues a statement the caller did not ask for.
- **Nothing cached inside a transaction.** A transaction has its own snapshot;
  see "Edge cases".

## Approach

### What an entry holds

The **raw rows the driver returned**, plus the statement's snapshot and the
footprint it registered — not decoded rows, and not the objects a caller
received.

A hit decodes those rows through the same plan and runs the custom resolvers
exactly as a fresh read does. Three things follow, and they are the reason for
the choice:

- **It is the cheaper half to keep.** `subscription-index.md`'s execution flow
  makes the same choice: when N consumers share one statement's rows, each
  decodes for itself rather than taking a clone of the rows first. A cache hit
  is that same shape — one stored row set, many consumers over time — so it
  inherits the same answer. Measured rather than argued since 2026-09-16
  (`bench/decode_bench.ts`, group `share`): decode-per-consumer runs 1.7–2.6×
  faster than clone-then-decode over 50 rows at 2 and 8 consumers. The margin is
  the copier's, not the shape's — copying a carrier by its own kind instead of
  through `structuredClone` is what made it true (backlog B42), and before that
  fix the same benchmark had the comparison the other way up.
- **Every caller gets its own mutable result.** No frozen objects, no shared
  graph, no rule about not mutating what a read returned. The cache is invisible
  in the shape of what comes back.
- **Resolver semantics do not change.** `CustomExec.resolve` runs once per read
  with that read's own arguments, cached or not, so a resolver that reads
  request-scoped state or hits another service behaves as it always did. The
  cache never replays one caller's resolver output to another.

### The key

An entry is keyed by everything that can change the rows the statement returns:
the compiled statement text, its parameter values, the decode plan's identity,
the model and operation, the client's `lang` (`i18n.md`), and the soft-delete
disposition (`withDeleted`). Parameter values canonicalize through the statement
cache's own value discipline (`markerOf`), so the two caches agree about when
two queries are the same query.

Because the statement text already encodes the shape — `query-compilation.md`
pins that same shape yields the same SQL — the key needs no separate walk of the
query object.

### Registration and eviction

An admitted entry registers its footprint in the trie the way a live query does,
minus everything a live query does afterwards: no throttle, no refresh, no
emission. One registration per key, deduplicated; the registration is dropped
when the entry is.

Any mark that reaches the entry **evicts it, immediately**. There are no windows
to wait out, because there is nothing to re-read: the next caller pays a normal
read. This is also why the cache needs no precision beyond what the matcher
already gives — an over-eager mark costs one round trip, which is exactly what
the cache was saving, and never shows stale rows.

In relay-matching mode the registration rides the same wire as any other
(`relay-matching.md`): the relay matches it and sends a mark, and never needs to
know a cache is behind it.

### Admission

A result is admitted only when all three hold:

1. **The transport is live.** Not connecting, not resyncing after a reset —
   live, with a position the client trusts.
2. **The read's snapshot is at or past every mark the client has already applied
   to that entry's tables.** On the primary this is free. On a replica
   (`read-replicas.md`) it is the same commit-LSN barrier a live refresh proves
   before it will read a standby.
3. **No mark touching the entry arrived between the statement's start and its
   rows landing** — unless the statement's own snapshot saw that transaction,
   which is the redundant-mark test `subscriptions.md` already defines.

Doubt refuses admission. The asymmetry is the same one the whole live layer is
built on: refusing to cache costs one future round trip, admitting wrongly shows
stale rows until the TTL expires.

_Built: no snapshot rides a cached read, and clause 3 is enforced by ordering
instead._ The footprint is registered **before** the statement is dispatched,
and any mark reaching that registration while the read is in flight refuses it —
with no `unless`. What made the weaker rule worth taking is what the plain rule
buys: a cached read runs **exactly the statement an uncached one runs**. Asking
the compiler for a footprint was probed to change no SQL at all (text and
parameters identical, includes included), where projecting
`pg_current_snapshot()` the way a live refresh does would have made caching
change the statement, and `toSQL()` with it. What it costs is a refusal where
the snapshot would have proved the mark redundant — a read that raced a commit
it already saw — which costs one round trip on the next read and nothing else.
The snapshot refinement stays available; it is an admission-rate optimization,
not a correctness one.

_Built (B435): two orderings the rule above leans on, made explicit._ Over a
matching relay, registering first is not enough — the relay must **hold** the
registration before the statement takes its snapshot, or a commit it decoded
first is matched against registrations without this one and marked for nobody.
So the statement waits for the same acknowledgements a live query's first read
waits for (`relay-matching.md` "Ordering"): one round trip to the relay per
miss, none in direct mode. Doubt (a mark, a clear, every reader leaving) ends
the wait, and the rows are refused. And clause 1 holds at **both ends**: a
statement sent before the stream was live is refused even if the stream is up
when its rows land, since a commit between its snapshot and the stream's start
is on no stream.

_Built: clause 2 is met by routing, not by proving._ A cacheable read runs on
the primary even when the client has replicas. The barrier `read-replicas.md`
gives a live refresh is keyed to the LSN of the mark it answers, and a cache
admission has no mark to key on — proving a standby is current enough would need
a "caught up to now" probe per admission, which is its own design. Routing these
reads to the primary is sound by construction and nearly free: they reach the
database once per TTL or per invalidation, which is the whole point of caching
them.

### Doubt clears the store

A transport outage, a slot reset, history gone from a relay's buffer, a
publication that stopped covering a table — every case where `subscriptions.md`
marks every registered query stale — **clears the cache and suspends admission**
until the stream is live again. A subscription answers that rule with a refresh;
a store answers it by being empty.

Reads keep working throughout, uncached. The cache is a latency feature, and it
switches itself off rather than lower its promise.

_Built: "requires a transport" cannot be a configuration error._ `subscribe` is
optional and defaulted (`publication: 'cosmo'`), so no config shape means "no
transport" — live queries work on a client that never spelled the key. What
configuring `cache.reads` does instead is **open the stream with the client**
rather than at the first subscription, and a stream that cannot be established
(no publication, no `REPLICATION`, no relay) empties the store, says so once on
`console.warn`, and leaves every read running uncached. The promise is kept by
admitting nothing, which is the same rule as an outage.

### Single flight

Concurrent misses on one key share one execution: the first read runs the
statement, the others wait on it, and all of them decode their own rows from the
one result. A cache that lets a hot key start N identical statements the moment
it expires has given back what it saved. A flight whose statement fails rejects
every reader that joined it and admits nothing; the shared promise carries its
own handler, so a failing read nobody joined is the caller's error alone, never
an unhandled rejection.

The statement runs under the flight's own signal, never a reader's (B170). Each
reader waits with its own `signal` (`cancellation.md`): its abort rejects that
reader, with its reason, and nobody else. A reader whose signal is already
aborted rejects at once, a hit included. When the last reader leaves, the flight
is abandoned: its statement is cancelled, its key is free at once for the next
read, which starts a flight of its own, and whatever the abandoned statement
returns late is not admitted. A reader without a signal never leaves, so its
flight always runs to the end.

### Self-writes

A mutation through this client marks at commit through the M8 path
(`subscription-selfwrite.md`), so entries it touches die before the replication
copy arrives. Read-your-writes holds for this client's own writes without
waiting on the stream.

### Knobs

`cache` is the client's existing cache key (`statement-cache.md` owns
`statements` and `shadow` there); the read cache is its `reads` member, so one
option names both caches and neither has to be spelled to get the other:

```ts
cache: {
  // statements: 512, shadow: false   — the compile cache, unchanged
  reads: {
    ttl: 30_000,                 // ceiling, ms; required
    models: ['Post', 'Tag'],     // or per-model overrides:
    // models: { Post: { ttl: 60_000, maxBytes: 16 << 20 }, Tag: true },
    maxEntries: 1000,            // default; LRU beyond it
    maxBytes: 64 * 1024 * 1024,  // default; LRU beyond it. `0` disables
  },
}
```

`client.$cache.clear()` empties it; `$metrics().readCache` reports `entries`,
`bytes`, `hits`, `misses`, `admitted`, `refused`, `evicted`, `oversized`,
`expired`, `cleared` and `inflight`.

### Bounds

Two bounds, both LRU, whichever binds first. `maxEntries` is the cheap one and
on its own it bounds nothing anyone can reason about: `bench/sizes.ts` measured
retained heap per entry from **2,764 bytes** (10 rows × 5 columns) to
**1,207,420** (1,000 × 20), a **437× spread**, so one default is a 3 MB cache
for one application and a 1,151 MB one for another. `maxBytes` is the bound that
means the same thing for every row shape.

An entry's size is **estimated, not measured**: `estimateBytes` samples up to 16
rows at a stride across the result and prices each value by kind — a string by
its length, a `bytea` by its buffer, a `Date`, a `bigint` and a non-Smi number
by their own allocations, a `null` or a boolean at nothing beyond the slot the
row already paid for, lists and json structurally. The constants are V8's under
pointer compression, and `bench/sizes.ts` holds them against measured retained
heap shape by shape and carrier by carrier: every one lands within
**0.88–1.10×** of what holding it costs. The stride matters — a page whose heavy
rows are last must not be priced as if they were not there.

Serialized size was the candidate the item was filed with (a measured 1.3–1.6×
of JSON), and it is **wrong**: that ratio held only for the text-only corpus it
was measured on. JSON is **0.01×** a `bytea`'s real cost — the backing store is
not on the JS heap and not in the serialization either — and **4.8×** a
`bigint`'s, and `JSON.stringify` throws on a `bigint` outright. The estimator
prices carriers instead, for the same reason `copyShared` copies them (B42).

The estimate is taken **once, at admission**, and held on the entry: the rows
are never mutated afterwards (a hit copies), so the figure cannot go stale.

A result whose own estimate exceeds `maxBytes` is **not admitted at all**.
Storing it would evict every other entry and still not fit, leaving the store
empty and holding one answer; `oversized` counts these, and the read is
otherwise unaffected. `maxBytes: 0` removes the byte bound and leaves
`maxEntries` alone.

**Per-model ceilings** (B88, 2026-09-24). One store-wide bound lets one model
crowd out every other: LRU orders by recency, not by cost, so a model whose
entries are large and rarely re-read still pushes out a small one hit
constantly. A model may take its own `maxBytes`, and it is a **ceiling, not a
reservation** — which is what removes the question the future work used to park
it on, what happens when one model's share is free and another's is full.
Nothing is set aside, so there is no share to borrow from:

- a model over its own ceiling evicts **its own** least recently used entries,
  and only those — another model's entries are never the price of its growth;
- the store-wide `maxBytes` and `maxEntries` still apply on top, across every
  model, exactly as before;
- a result whose estimate exceeds its model's ceiling is not admitted, and
  counts in `oversized`, for the same reason one over the store's is not;
- `0` (the default) sets no ceiling, as the store-wide `0` removes that bound.

_Built:_ each capped model keeps its own LRU order beside the store's (a hit
touches both), so the model's victim is found without a scan; a model with no
ceiling pays nothing for the feature.

### Which reads cache

`findOne`, `findMany` (offset and cursor pages alike), `count`, `aggregate` and
`groupBy`, on a model named in `models`.

Never: a streaming read (`streaming-reads.md` — there is no result to hold), a
locking read (`row-locking.md` — it exists for its side effect), `$raw` or any
query carrying a `$sql` fragment (`raw-sql.md` — uncanonical for a key, the same
reason the statement cache bypasses them), and any read inside `$transaction` or
a `reserve` scope.

## Decisions

| Decision           | Choice                                                                                                               | Why                                                                                                                                                                            |
| ------------------ | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Placement          | In-process, per client, bounded LRU                                                                                  | No serialization contract, no second system to operate, and the admission rule stays a local ordering question. A shared store needs a distributed one — future work.          |
| The promise        | Marks evict; doubt refuses or clears; TTL is the ceiling                                                             | "Never knowingly stale" is the only promise worth the machinery; TTL alone would be a different, weaker product.                                                               |
| Requires transport | Yes, operationally: the stream opens with the client, and a transport it cannot establish leaves every read uncached | The feature _is_ the invalidation index. Degrading silently to TTL-only would hand back a staleness story the caller never chose.                                              |
| Transport start    | Eager when `cache.reads` is configured                                                                               | Entries are only admitted while the stream is live; waiting for a first subscription would mean a cache that does nothing until one exists.                                    |
| Opt-in surface     | Client default, opt-in per model                                                                                     | A hot catalogue caches without touching call sites; the accounts table cannot start caching because someone changed a default.                                                 |
| Entry contents     | Raw driver rows; decode and resolvers run per hit                                                                    | Decode-per-consumer measures 1.7–2.6× cheaper than clone-per-consumer (B27, remeasured under B42); every caller gets a fresh mutable result; resolver semantics are unchanged. |
| Eviction           | Throw the entry away; never patch it                                                                                 | Nobody is waiting on a cache entry, so a re-read is strictly cheaper than maintaining one.                                                                                     |
| On doubt           | Clear the store, suspend admission                                                                                   | The store's form of "every registered query is stale". Reads keep working, uncached.                                                                                           |
| Misses             | Single-flight per key                                                                                                | An expiring hot key must not start N identical statements.                                                                                                                     |
| Per-model bound    | A ceiling per model, never a reservation                                                                             | Stops one model crowding out the rest without a borrowing policy: room a model does not use stays everyone's.                                                                  |
| `onQuery`          | Does not fire on a hit                                                                                               | No statement ran; `$metrics().statements` must stay a count of statements. Hits are visible in `$metrics().readCache`.                                                         |

## Edge cases

- **A hit and `toSQL()`.** `toSQL()` reports the statement the query _would_
  run, cached or not — it is a compile-time surface and never consults the
  cache.
- **An empty result is a result.** Zero rows is cached like any other answer; a
  query whose answer is "nothing yet" is exactly the one worth not re-asking.
- **A failed statement admits nothing.** An error is not an answer.
- **Includes and polymorphic arms.** The footprint already spans every table the
  read touched, including each arm's (`polymorphic-relations.md`); a change to
  any of them evicts. Coarse by construction, and correct.
- **Cursor pages** are separate entries with separate parameters. A write in the
  middle of a paged walk evicts the pages it touches and no others.
- **A model with no primary key** caches normally: eviction is whole-entry, so
  nothing here needs a key.
- **Two clients in one process** hold two caches. Entries never cross a client,
  because `lang`, resolvers and the connection can all differ.
- **`ttl: 0`** on a model disables caching for it — the same shape as
  `keyedRefreshCap: 0`.
- **A read on a replica that has not caught up** is served normally and simply
  not admitted; the barrier decides, and a lagging standby costs cache
  admissions rather than correctness.
- **`$cache.clear()` during an in-flight miss** clears what exists; the
  in-flight read is admitted or refused on its own merits when it lands, since
  its admission rule already accounts for marks that arrived while it ran.

## Interactions

- **Statement cache** (`statement-cache.md`): orthogonal and complementary, and
  they share the `cache` option — `statements` / `shadow` are the compile
  cache's, `reads` is this one's. That cache removes the compile; this one
  removes the round trip. A hit here skips both. A read compiled for the cache
  asks for a footprint, so it keys into the statement cache under its own mode,
  exactly as a live registration compile does.
- **Live queries**: a subscription and a cache entry over the same query are two
  registrations of one footprint, deduplicated in the trie exactly as two
  subscriptions are. The subscription refreshes; the entry dies.
- **Relay matching**: registrations are already the wire format; the relay
  matches a cache's footprint without knowing it is one.
- **Read replicas**: admission rides the existing barrier.
- **Validators, soft delete, i18n**: all upstream of the key, all part of it.

## Out of scope / future work

- **A shared store** (Redis, Memcached, a KV). The blocker is not the adapter,
  it is admission: instance A reads at T₀, a write commits at T₁, instance B
  evicts at T₂, and A writes its pre-T₁ rows back at T₃ — an entry stale for a
  full TTL that no mark will ever evict again. The fix is to stamp every entry
  with the read's snapshot LSN and every eviction with the commit's, and refuse
  a write back that is older than the last eviction for those tables; that is a
  spec of its own — unless the store is the relay, below, where the admission
  rule needs no stamps.
- **A relay-hosted cache — parked on evidence.** (Assessed 2026-09-24.) The
  relay would hold the rows apps push to it and serve them to every instance, a
  second tier behind this one. What it buys is **database offload, not
  latency**: a relay hit is a WebSocket round trip plus a serialization, about
  what an indexed read costs, so the win is the expensive read (an aggregate, a
  deep include) that N instances each re-run after every eviction and the fleet
  would then run once. What it costs:
  - **Read-your-writes.** A self-write evicts this client's entries at commit
    (M8); the relay's copy dies only when the WAL reaches it. A client reading
    through the relay after its own write needs a fence — skip the relay for
    those tables until its commit LSN comes back on the stream, or an eviction
    request on the wire.
  - **A serialization contract.** An entry is the driver's parsed rows (`Date`,
    `bigint`, `Buffer`); "Placement" chose in-process partly to have no wire
    format for them.
  - **The relay moves onto the read path.** Its load follows writes today; a
    cache makes it follow reads, on the one leader a set has (`relay-ha.md`). A
    failover empties it — correct, one burst of misses.
  - **Matching mode only.** A table the relay cannot match (rows mode, dynamic
    membership) cannot be hosted.
  - **Apps push, the relay never reads.** The relay's role holds `REPLICATION`
    and not the app's grants or row-level security, so running the statement
    itself would widen what a read can see.

  What it gets right is the admission problem the shared store above is blocked
  on: the relay is the one place marks are produced, so this spec's own rule
  carries over unchanged. The client registers the footprint, waits for the
  registration's acknowledgement, runs the statement, then pushes the rows on
  the same connection; the relay refuses the push if any mark reached that
  registration in between. A commit at or before the relay's position at the
  acknowledgement is in the read's snapshot, and every later one is matched
  against the registration, so no pre-commit rows can land after their eviction.
  A push that arrives on another connection (a failover in between) finds no
  pending registration and is refused. A fleet-wide cache, if one is ever built,
  belongs here rather than in a KV. **Reopen when** the fleet's
  `$metrics().readCache.misses`, summed across instances, approach instance
  count × one instance's `evicted` — every eviction re-read on every instance —
  on reads the database measurably spends its time on.
- **Stale-while-revalidate — closed, not deferred** (2026-09-24). Serving an
  entry a mark has reached is the one thing "A hit is never knowingly stale"
  rules out, and the Non-goals already say so. The variant that keeps the
  promise — an entry whose **TTL** ran out with no mark is not known to be
  stale, so serve it while a background read refreshes it — breaks the other
  Non-goal instead: the cache would issue a statement no caller asked for, and
  the TTL would stop being a ceiling. What it would save is one read's latency
  on an expiring hot key, and single flight already holds that key to one
  statement.
- **Negative caching with a shorter TTL — closed** (2026-09-24). An empty result
  is already cached ("Edge cases"), and already evicted correctly: a commit that
  would put a row into the answer matches the footprint like any other change. A
  shorter TTL for empties would only guard against a mark that never arrives,
  which is what the TTL ceiling is for whatever the result's size.
- ~~**Per-model byte bounds**~~ — **landed 2026-09-24** (B88, "Bounds"): a
  ceiling per model, never a reservation, so no borrowing policy is needed.
- **The snapshot refinement of admission — parked on its counter.** "Admission"
  enforces clause 3 by ordering and refuses a read that raced a commit its own
  snapshot already saw. Projecting the snapshot would admit those, at the cost
  of caching changing the statement. **Reopen when** `refused` is a visible
  share of `misses` on a model whose writes are rare enough that the refusals
  are races, not churn.
- **Admitting reads a replica served — parked.** Cacheable reads route to the
  primary because a standby has no barrier to key on without a mark ("Admission"
  _built_). A "caught up to now" probe per admission is its own design. **Reopen
  when** the primary's share of cacheable misses is what a deployment is trying
  to shed — the cache already cuts those to one per write or TTL.

## Runtime notes

- New: `src/client/read-cache.ts` (the store, the key, admission, single
  flight). Hooks: the read path in `model-client.ts` (`cached()` beside
  `routed()`, and `shapeRows` — decode plus resolvers — shared by both),
  footprint registration through `live.ts`, counters in `metrics.ts`, config
  intake in `mod.ts`. The key is `literalKey` in `cache.ts`: the statement
  cache's own canonicalizing walk with nothing masked.
- _Built: the engine's registration interface was narrowed_, which the design
  called the cleaner of the two options. `LiveQuery` now extends a
  `Registration` (`id` + `tables`) that the trie, the transport's watch set and
  a matching relay's registration all take; a cache entry is a `Registration`
  and nothing more, so there is no `refresh()` that never runs. `markStale`
  checks the cache registrations first and evicts synchronously — an eviction
  deferred to a throttle window would serve stale rows for the length of it.
- _Built: a hit decodes with `copy: true`_, the flag B27 added for riders on a
  shared refresh. A cached row set has exactly that shape — many readers over
  one raw result — so object carriers are cloned per hit and no caller can reach
  into another's rows.
- Coverage: `src/client/` is gated at 100 % line and branch; the new module
  joins it.
- Tests. Unit: key canonicalization across value families, the admission rule
  (each of its three clauses refused in isolation), LRU and cap, eviction on a
  mark, single flight, clear-on-doubt. E2e: **the invalidation matrix of
  `live_test.ts` re-run against a cached client**, asserting through
  `$metrics().statements.count` that a hit issued no statement and that every
  write which should evict did — the same acceptance relay matching used, for
  the same reason.
