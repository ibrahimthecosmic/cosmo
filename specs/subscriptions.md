# Subscriptions — live queries by invalidation + re-query

## Overview

`subscribe: true` on a read turns it into a **live query**: the runtime keeps
the query registered, watches committed database transactions through the
postgres fork's `sql.subscribe('transaction')` stream, marks affected queries
**stale**, and — on a throttled schedule — **re-runs their compiled single
statement** and re-emits full results. The database re-answers every question;
the live machinery only decides _which_ queries to re-ask and _when_.

This is deliberately not incremental view maintenance. The invalidation
structure (the "tree") is an **index over registered queries, not a data
structure holding rows** — no shared partial results, no patching of cached
data. Correctness therefore reduces to one invariant: **never
under-invalidate**. Over-invalidation costs a redundant refresh; missing an
invalidation shows a user stale data indefinitely — so every uncertain case
below resolves to "mark stale".

## Goals

- **Transaction-atomic invalidation**: staleness is computed from whole
  committed transactions (the fork's event unit), never from uncommitted or
  rolled-back changes.
- **Precise fan-out where it's cheap**: the multi-tenant case —
  `where: { orgId: 1 }` vs `orgId: 2` — routes a change to exactly the affected
  subscriptions via an equality-predicate index.
- **Bounded staleness under load**: a stale query refreshes at most once per
  throttle window, and _at least_ once per window while stale — sustained writes
  delay freshness by one window, never indefinitely.
- **Robust by reset**: every failure mode (reconnect, missed events, unmatchable
  predicates) degrades to broader invalidation or a full refresh, never to
  silence.

## Non-goals

- **No incremental view maintenance / result caching.** Queries sharing a table
  (or a whole predicate) share index nodes, not result rows. Same-shape
  subscriptions may share one statement _execution_ per refresh
  (`subscription-index.md`), and no subscription ever reads another's emitted
  objects. One subscription does hold its **own** last rows, for its own next
  refresh ("Keyed refresh" below) — a bounded, per-subscription buffer that no
  matching decision and no other subscription ever reads. The invalidation index
  itself still holds no rows, which is the part correctness rests on.
- **No per-row events.** The fork disables them (`../postgres/FORK.md`); the
  transaction stream is the only transport.
- **Self-writes are not a second contract.** Writes through this client reach
  its subscriptions via replication like everyone else's; the M8 fast path
  (`subscription-selfwrite.md`) additionally marks them at commit through the
  same stale-marking entry point — an additive latency bound, not a different
  invalidation source.
- **No durable delivery by default.** The fork's default slot is TEMPORARY
  (at-most-once); we build correctness on "reset on doubt", not on replay. A
  named slot (`durable-slots.md`, opt-in) makes delivery at-least-once and
  shrinks the reset to the genuinely lost cases; nothing below changes for it.
- **No delta-only emissions.** `data` always carries the full result (the
  existing `SubscriptionEvents` contract). The row surfaces additionally
  _describe_ the move on a second event ("Delta emissions" below) — a
  description of two payloads cosmo already produced, never a replacement for
  either, and never a reason to retain rows.

## Approach

### Transport (the fork's contract)

`../postgres/specs/transaction-events.md` is normative. Facts this spec builds
on:

- One async-iterable event per transaction; changes are
  `{ command: insert|update|delete, row, old, relation, xid }`, plus `truncate`
  (with `relations`) and subtransaction `abort` markers; `relation` carries
  schema/table/columns/replica-identity keys, and values arrive parsed by the
  driver's own parsers — or, under `subscribe_raw`, as their text, for the
  consumer to parse (see "Wire text").
- Iterator end = COMMIT; iterator rejection = whole-transaction abort or
  connection loss. Streamed transactions (> `logical_decoding_work_mem`) yield
  changes **before** commit is known.
- Old images: `old` is null unless a replica-identity column changed (then
  key-only) or the table has `REPLICA IDENTITY FULL` (then complete). Unchanged
  TOASTed columns arrive as `undefined` (distinct from `null`).
- Reconnect is at-most-once: on stream close all iterators reject; the slot is
  recreated at the current WAL position — intervening events are lost. With a
  durable (named) slot the stream resumes from the confirmed position instead
  and the transactions committed in between are delivered (`durable-slots.md`).
- One slow consumer pauses the single replication stream for all (head-of-line
  blocking).

**Two sources, one shape.** The engine consumes this shape through a transport
seam (`src/client/transport.ts`): the **direct transport** is the fork's stream
on the client's own slot, described above; the **relay transport** (`relay.md`)
is a WebSocket to a `cosmo relay` process, whose frames the client decodes back
into the fork's own `TransactionChange` objects — values parsed by the client's
driver instance, so parser parity holds in both modes. The engine does not know
which transport it has; it publishes its table set through the seam (`watch`)
and, in relay mode, defers the first read on a newly watched table until the
relay acknowledges it. Everything below the transport — matching, walker, emit,
redundant marks, count reuse — is identical in both modes, and the relay mode's
own pins live in `relay_test.ts`.

A relay-mode client may also hand the **matching** itself upstream
(`relay-matching.md`): the transport then delivers the relay's stale marks
alongside whatever changes the app still matches for itself, and they merge into
one per-transaction buffer. That is opt-in, and it changes nothing below this
seam either — the marks a relay produces are the marks this engine's own matcher
would have produced from the same transaction, because it is the same matcher.

### Wire text

An instance cosmo builds streams with the fork's `subscribe_raw`: values arrive
as pgoutput text, and the direct transport parses them itself
(`wire.ts#parseChange`) through the instance's own `options.parsers` — the
function the fork would have called, so the engine sees the same values; the
relay path already worked this way on both of its sides. What that buys is the
text itself: an update's two images keep theirs beside the parsed rows, and
level 2 compares it (backlog B101). Only updates keep text, and only while the
change lives (a weak map keyed by the old image). A caller's own `Sql` is left
alone — `subscribe_raw` changes the whole stream, subscribers of its own
included — so on one the fork parses and level 2 compares carriers, a `Date` to
the millisecond. Pin: `precision_test.ts` (a `timestamptz` moved by 100 µs on a
FULL table leaves a `gt` result; without raw text it never refreshed).

### The publication name

One name, configured once: `cosmo.json#publication` (default `cosmo`), which
`generate` records in the artifact and `createClient` reads, with
`subscribe.publication` as the override. It is **lowercase letters, digits and
underscores, 1–63 characters**, checked everywhere it enters — the option, the
artifact's member, `cosmo.json`, `--publication` — because two readings of it
have to agree and nothing else makes them. The fork writes the name into
`START_REPLICATION`'s `publication_names` option unquoted, where Postgres splits
the list at commas and folds each name to lower case; every statement cosmo
issues about it (`subscription-setup`'s `CREATE` and `ALTER PUBLICATION`, the
client's catalog checks) quotes it or binds it. A name the two readings disagree
on passed every check and then streamed nothing: `MyPub` was created as `MyPub`
and looked for as `mypub`, and the fork reconnected in a loop while the
subscription sat on its first result; `a,b` was read as the publications `a` and
`b`; a quote ended the option's string (backlog B72, probed on PG 16). 63 is
Postgres's identifier limit: `CREATE` truncates a longer name, and no lookup by
the full one finds it. The rule is the fork's own slot-name rule, which is
exactly the set both readings agree on.

### Transport filtering

The publication is server state shared by every consumer of the slot: it covers
every model table, which on a write-heavy database is far more than the tables
any one process is watching. The stream is narrowed **per connection** instead,
with the fork's `subscribe_tables` — cosmo hands it a predicate over the
registration index (`byTable`, the trie's table set), so a change to a table no
live query watches is dropped as its relation id is read, before a single tuple
is decoded.

- **It changes no behaviour.** The predicate is exactly the test the consumer
  already applies to every change ("routed through the trie, or dropped"), moved
  ahead of decoding. A transaction whose changes were all filtered still fires
  with an empty iterator, so commit `lsn`, `xid` and the durable slot's ack are
  unaffected; `changes` counts trie hits either way. One measured nuance: from
  **PostgreSQL 15** the server drops a transaction with no changes for the
  publication before it reaches the wire, but **14 and older send every
  `BEGIN`/`COMMIT`**, and the fork surfaces those as empty events whenever a
  filter is set — so on such a server `transactions` and `lagMs` also count
  transactions that touched nothing cosmo publishes. A counter widening, not a
  behaviour change.
- **The predicate is asked per change, not once per relation.** pgoutput
  announces each relation once per walsender session. A verdict taken at
  announcement time and remembered would mean a table registered _later_ — the
  normal case, since live queries come and go as an app runs — could never be
  decoded again on that connection: the mark would never arrive and the query
  would sit on the rows it first read. That is silent staleness, so it is a
  requirement on the driver, not an optimization: fork **≥ 3.8.1**, where an
  array is a constant (resolved once per relation) and a predicate is a live
  question. Narrowing, when the last query on a table is destroyed, is free and
  equally immediate.
- **Only instances cosmo builds are narrowed** — the `connection: '<url>'` form
  and the `{ primary }` of a replica set. A caller's own `Sql` may carry
  subscribers of its own, and `subscribe_tables` narrows the whole stream; on
  such an instance the transport decodes everything the publication sends, as
  before, and the consumer drops what the trie does not route.
- **In relay mode the same narrowing happens once, relay-side**: the relay's
  predicate is the union of its connections' watch sets, and each connection
  receives only the transactions touching its tables (`relay.md` "Filtering").
  The client's instance carries no `publications` and no predicate.

### Registration

Creating a subscription compiles the query (`query-compilation.md`) and
registers its **footprint**: tables, columns per table, equality predicates per
table (or `opaque` where the compiler couldn't extract them). The index:

```
table → { subscriptions… }                          // level 1: table set
table → column → { subscriptions reading it }       // level 2: column sets
table → column → value → { subscriptions }          // level 3: equality index
```

The three levels are the logical contract; the physical structure is the
per-table discrimination trie of `subscription-index.md`, which must produce the
same fan-out.

`patch()`/`reload()` re-compile and atomically swap the registration;
`destroy()` removes it. Includes, through-join tables, i18n shadow tables and
every polymorphic arm are all in `tables` — a change to any of them can
invalidate.

### Matching a change to subscriptions

For each change in a committed transaction, candidate subscriptions are the
table's level-1 set, then narrowed **only when narrowing is provably safe**:

1. **Insert** — full new row available. A level-3 subscription survives only if
   its equality predicates match the new row; opaque-predicate and level-1/2
   subscriptions stay candidates.
2. **Delete** — the delivered row is the old key tuple (or the full old row
   under `REPLICA IDENTITY FULL`). Predicates over identity columns match
   precisely; predicates over other columns can only be evaluated under FULL —
   otherwise the subscription stays a candidate (table-level).
3. **Update** — new row always available; the old side follows the identity
   rules:
   - `old` absent ⇒ **no replica-identity column changed** — identity-keyed
     predicates are precise on both sides for free;
   - non-identity predicate columns (the `orgId` case): precise only under
     `REPLICA IDENTITY FULL` — otherwise the row may have _left_ a predicate's
     match set invisibly, so those subscriptions stay candidates;
   - a column-level (level-2) narrowing may drop subscriptions that read none of
     the columns that verifiably changed — computable only where old values are
     visible; `undefined` (TOAST) counts as unknown ⇒ changed, and so does a
     column the stream does not carry at all. "Complete" covers the columns the
     relation streams, not every column the table has: a generated column is
     never streamed before Postgres 18, and on 18 only a stored one, only by a
     publication with `publish_generated_columns = stored` (backlog B82). The
     same rule holds for the count and placement sets below — a query ordered
     by, or counting over, an unstreamed column is never proved unmoved.
     "Verifiably unchanged" is a change test on the two images, not the level-3
     equality key (which may merge distinct values — a numeric through `Number`
     — and so would under-invalidate here). Where the transport kept the images'
     **wire text** — the direct stream of an instance cosmo built, and the relay
     in both modes (see "Wire text" below) — it compares that: equal output text
     is one value in every family, and anything else is changed. That is exact
     where a parsed carrier is not: a `Date` keeps milliseconds only, so a
     `timestamptz` moved by a microsecond parsed to equal images and a
     sub-millisecond `gt` went stale (backlog B101); a JSON parse merges
     `jsonb`'s `1.0` and `1`. Without text (a caller's own instance, self-write
     images) it compares the decoded carriers: equal text in every family the
     driver leaves unparsed (numeric, int8, ranges, geometry, vectors,
     intervals, opaque), numbers only in the number families, bytes and lists
     element by element, `jsonb` structurally with its numbers doubtful, a
     parsed `json` never (backlog B100), and a `Date` to the millisecond — the
     one residual hole, closed wherever text is available.
4. **Truncate** — all subscriptions on every listed relation.

Metadata's recorded `replicaIdentity` (per `metadata.md`, from `pull`) selects
the strategy per table up front; the matcher also self-corrects from the live
`relation.keys` if they disagree (catalog changed since pull — and the mismatch
is surfaced as a dev warning).

The rule that makes all of this safe: **any doubt keeps the subscription in the
candidate set.** Narrowing is an optimization with a proof obligation; the floor
is level 1.

### Commit discipline (streamed transactions)

Changes can arrive before their transaction commits, and subtransactions can
roll back. The consumer therefore:

- accumulates each in-flight transaction's candidate set in a buffer keyed by
  the change's (sub)xid — subscription IDs only, no rows retained;
- on an `abort` marker, discards that subxid's contribution;
- on iterator end (COMMIT), merges the surviving buffer into the global stale
  set and starts/joins the throttle window;
- on iterator rejection (transaction abort or connection loss), discards the
  buffer entirely.

The consumer never awaits and never runs SQL — pure in-memory marking — so it
can't trigger the fork's head-of-line blocking (`transaction-events.md` §7)
regardless of refresh load.

### The walker (throttled refresh)

- **Trailing-edge throttle**: a subscription's first invalidation starts its
  window (default **1000ms**); at window end the walker refreshes it once,
  covering all invalidations coalesced meanwhile. If it was invalidated again
  during its own refresh, a new window starts — bounded staleness, no starvation
  under sustained writes (the reason this is a throttle and not the sketched
  debounce).
- Configurable per client (`createClient({ subscribe: { throttle } })`) and per
  subscription — the query knob widens from `subscribe?: true` to
  `subscribe?: true | { throttle?: number }`. **Type-layer obligation**: the
  client methods discriminate on `Q['subscribe'] extends true`
  (`src/types/client.ts`); the widening updates those conditionals and the
  pinned tests (probe → fix → pin loop).
- **`every`** (B303): `subscribe: { every: ms }` also marks the subscription
  stale on an interval, for a query that reads the clock (`now()` in a `$sql`
  fragment, a view over `now()`, a `CustomSql` expression) — its answer moves
  with no write, so no change ever marks it. A tick is an ordinary non-neutral
  mark with no transaction (`LiveEngine#markStale(id, null, false)`, the matview
  `$refresh` path): it opens or joins the throttle window, coalesces, counts in
  `marks`, and emit suppression keeps an unchanged result quiet. A positive
  finite number, else refused at subscribe time; the interval is unref'd and
  cleared by `destroy()`. Not detected: cosmo does not find clock-reading views
  or expressions on its own (decided 2026-10-06 — docs plus the knob; detection
  through `pg_depend` was the rejected third option).
- Refresh = re-run the compiled statement (app resolvers re-run too —
  `custom-columns.md` documents the per-emit cost; the throttle window is the
  cost lever). A refresh that fails leaves the subscription stale and retries
  it, backed off (retry by construction; "Retry backoff" below).
- Concurrency cap (default: small, e.g. 8 concurrent refreshes per client) so a
  hot table can't stampede the pool; excess stale queries wait for the next
  slot, still ordered by window expiry.

### Retry backoff

A refresh that fails is retried, and consecutive failures back off (B149). After
the nth consecutive failed refresh of one subscription, the next attempt waits
`min(window × 2^(n−1), 30 s)`, where `window` is the subscription's effective
throttle, floored at 100 ms (`live.ts#retryDelay`). The first failure waits one
window, as before; a refresh that keeps exceeding a server `statement_timeout`
drops to one statement every 30 s instead of one per window, on the database the
timeout was protecting.

- New stale marks during the wait coalesce into it and do not bring it forward.
  A stream-loss reset marks the subscription as usual, and still waits.
- The first success resets the streak, and so does a new query (`patch()`, page
  navigation). An explicit ask (`reload()`) runs at once, as ever; a failure
  there extends the streak.
- `error` fires on the first failure of a streak, and again only when the
  error's class or message changes. The recovering `data` event ends the streak,
  as it ends an outage. `$metrics().live.refreshErrors` still counts every
  attempt.
- A shared execution's failure is a failure for every participant: each backs
  off on its own streak.

### Redundant marks

A stale mark is a claim that a refresh may be needed. Two marks are redundant by
construction and are dropped instead of scheduling a refresh:

- **A transaction the last refresh already saw.** Every live statement reports
  the MVCC snapshot it ran under (`pg_current_snapshot()`, one extra column on
  the one-row wrapper every live surface shares); every mark from the
  replication stream carries its transaction's xid. A wire mark whose
  transaction was visible to the subscription's last completed refresh is
  already reflected in the result that refresh emitted — dropped. A mark that
  lands while a refresh is in flight waits for that refresh's snapshot: those it
  saw are dropped, the rest start the follow-up window (this replaces the older
  "any mark mid-refresh reruns" rule). Visibility is the snapshot test itself
  (xmin/xmax/xip, the wire's 32-bit xid placed against the 64-bit snapshot by
  signed distance) — never an LSN or timestamp heuristic.
- The main beneficiaries: the replicated copy of a **self-write** (the fast path
  marked at commit; when replication lags past the window, the copy used to cost
  a second refresh — `subscription-selfwrite.md`), a **durable-slot replay**
  after a restart (`durable-slots.md`: the initial run already read the replayed
  transactions), and any change committing just before a refresh whose mark
  arrives just after it started.

Marks without a transaction (self-writes, reconnect resets, matview refreshes)
are never dropped. An **explicit ask** (`reload()`/`patch()`/navigation, the
initial run, a failed refresh's retry) is answered by whichever execution runs
next — including a statement already in flight for the subscription's share
group, which it may join instead of issuing its own (`subscription-index.md`
"Late joiners"). Dropped marks count under `$metrics().live.deduped`
(`observability.md`).

### Count reuse

A `PaginatedResult` refresh normally re-runs the total with the page (one
statement: the page's window and a `count(*)` over the bare `where`). It skips
the count and carries the previous total forward when every mark behind the
refresh is **count-neutral**: an update (complete old image, i.e.
`REPLICA IDENTITY FULL` or a self-write pre-image) whose verifiably-changed
columns miss every column that decides which root rows exist — or any change on
a table the root row set never depends on (read only through an include,
`_count`, or a relation ordering). The footprint records that column set per
table (`count`) alongside the level-2 read set: the compiler marks the
projection, the ordering, include laterals and aggregate arguments as
**count-neutral regions**, and everything else (root `where`, relation
predicates, `distinct`, soft-delete guards, groupBy's `by`/`having`) counts.
Doubt — inserts, deletes, truncates, incomplete identities, an unknowable read
set — re-counts. A shared refresh reuses the total only when the leader and
every rider qualify; the count-less statement is a distinct cache operation.
`groupBy` reuses its group total under the same rule (aggregate arguments are
neutral; `by`, `where`, `having` are not). Reused counts show as
`$metrics().live.countsReused`.

Reuse covers updates only, so a table that takes inserts re-counts on every
refresh they cause, and over 1M rows that count is ~100 ms. A surface that can
do without the total opts out: `subscribe: { count: false }` on an offset
`findMany` (B233, decided 2026-10-02) opens a `PaginatedResult` with no `count`,
`pages` or `last()` (typed away; `UncountedPaginatedResult`), whose `data`
emission is `{ data }` and whose refreshes never count. `hasNext` reads one row
the statement peeks past the page, which never reaches `data`, the delta or
membership. `jump(n)`, `next()`, `prev()` and `first()` navigate as before. The
key is the offset list's alone: the other live surfaces have no total, and
refuse it.

### The live statement (B233)

A live row surface (the offset list, `findOne`, the cursor window) chooses its
window over the bare rows and builds JSON for the window alone
(`compile.ts#buildLiveWindow`): `select <root>.*, <order keys>` under the
query's `where`, ordered and limited where the root's indexes serve it, then the
projection — include laterals, CustomSql, translated columns — over that window
under the root's own alias; the total (or the cursor's "any row" probe) reads
the bare `where` and never touches the projection. The shape before it projected
every matching row into a CTE that both the page slice and the count read, so
Postgres materialized it: a feed of 20 over 1M posts took 9.2 s a refresh (0.06
ms awaited), and a live KNN lost its HNSW order (1.7 s against 2.7 ms). Measured
after: 112 ms with the count, 6.6 ms with `count: false`; the KNN 5 ms plus its
count. `groupBy` keeps its CTE: a group total needs every group anyway.

A refresh that reused its total also prunes **less**. "Redundant marks" drops a
mark whose transaction the statement's snapshot saw, on the grounds that the
result about to be emitted already reflects it — true of the rows, but not of a
total the statement never recomputed. So a count-reusing refresh retires only
the count-neutral marks it saw; a count-moving one that committed mid-flight
survives and recounts in the next window. Without that, a delete landing between
such a refresh's start and its snapshot would leave the total one too high until
the next count-moving change happened along.

### Emit contract

For plain `Subscription` (findOne and non-paginated shapes):

- On subscribe: `loading`, then the initial `data` from a first run (the initial
  emit is unconditional — a live query always answers first, then stays live).
- On refresh: `data` with the **full result**. The `last` flag is the **settled
  marker**: `true` when no further refresh is scheduled for this subscription at
  emit time; `false` when another window is already pending (a UI may skip
  rendering non-settled emissions).
- `patch(query)`: re-validates the patched query at runtime (the type-level
  `Omit` can collapse mutually-exclusive never-blocks — `README.md` note),
  re-compiles, re-registers, `loading` + fresh `data`. A patch is for filter and
  order, so paging it leaves out carries over (B130): an offset surface keeps
  its `pageSize` and returns to page 1; a cursor surface keeps its `take` and,
  when the patch has no `cursor`, restarts from the cursor it was opened on. A
  new filter or order makes the old position meaningless, so the position never
  carries. Passing `page`/`pageSize` or `cursor`/`take` sets them. Before this,
  a patch on a paginated list dropped `pageSize` and the next `jump()` threw
  "`page` requires `pageSize`".
- A refresh whose result is unchanged since the last emit is **suppressed**
  unless that emit was non-settled (`subscription-index.md` "Emit suppression");
  the initial run, `reload()`, `patch()` and navigation always emit.
  `createClient({ subscribe: { emitUnchanged: true } })` opts a client out of
  suppression.
- `reload()`: manual immediate refresh, bypassing the window.
- `destroy()`: deregisters, emits `destroy`, no further events.
- `error`: refresh/transport failures. Transport loss is not terminal — see
  reconnect.

`PaginatedResult` refreshes the current page (`data` + `count` together — they
ride one statement, `query-compilation.md` — unless the refresh qualifies for
"Count reuse" above, in which case the slice runs alone and `count` is carried
over); page navigation (`jump`/`next`/`prev`) is an immediate query outside the
throttle window, and re-registration follows the page. `CursorPaginatedResult`
refreshes the current window and recomputes `hasNext`/`hasPrev`/cursors; a
deleted cursor row surfaces as the spec'd null-cursor state (`pagination.md`),
not an error. `count`/`aggregate` subscriptions are plain `Subscription`s over
their result shapes; a live `groupBy` rides `PaginatedResult` (groups stay
offset-only — `pagination.md`), degenerating to one page without `pageSize`.

Two utility types read a surface's parameters back out: `SubscriptionData<S>` is
the type of a `data` emission (`{ data; count }` for `PaginatedResult`,
`{ data }` for `CursorPaginatedResult`, the result itself for a plain
`Subscription`; `never` for a non-reactive promise) and `SubscriptionQuery<S>`
the query the surface was opened with (what `patch` takes). They are the
supported way to name a payload in application code — the query slot is
invariant, so ad-hoc `S extends Subscription<unknown, infer R>` never matches.

Implementation order (product decision): findMany/findOne/count first,
paginate/cursor second, groupBy/aggregate last — the contract above covers all
of them now so later milestones add no spec work.

### Keyed refresh

A refresh re-runs the whole compiled statement because, in general, a change
could have moved which rows the query yields. Sometimes it provably could not:
every mark behind the refresh is an **update to a root-table row already in the
result**, delivered with a complete old image, whose verifiably-changed columns
are read only where they shape rows rather than choose them. Then the row set
and its order are unmoved, and the only thing that can differ is the content of
those rows — so the refresh **re-reads exactly them, by key, and splices**.

The eligibility test is the conjunction of six facts, and any doubt falls back
to the full statement:

1. **The surface holds rows with identity** — `findOne` and the offset
   `findMany`. Cursor windows are excluded: `hasNext`/`hasPrev` and the window
   edges are decided by rows _beyond_ the window, which a splice never sees. The
   row-less kinds (`count`, `aggregate`, `groupBy`) have nothing to splice.
2. **The query has no `distinct`** — `DISTINCT ON` picks one row per group by
   the ordering, so which row represents a group is not a property of that row
   alone.
3. **The last emitted rows are still held** — the raw rows the previous
   statement returned, with their keys, under `subscribe.keyedRefreshCap` rows
   (default 1000; `0` turns keyed refresh off).
4. **Every mark is keyed.** An explicit ask, a reconnect reset, a matview
   refresh, a truncate, an insert, a delete, a change on any table but the
   query's root, or a root update whose old image is incomplete — each is a mark
   that names no row, and one of them is enough to force the full statement.
5. **No changed column places a row.** The footprint records, per table, the
   columns read outside the _placement_-neutral regions: `count`'s columns (root
   `where`, relation predicates, soft-delete guards, partition pruning) plus the
   ordering's. A change touching none of them leaves both the row set and its
   order alone. Reads inside the projection, the include laterals and the
   aggregate arguments are placement-neutral — which is what lets an edit to a
   displayed column take this path.
6. **Every key is in the result.** A keyed mark whose row the last emission did
   not hold is a row the page does not show; rather than reason about whether it
   could enter, the refresh falls back.

A mark names its row by an **exact row identity** (B405), never by the matcher's
equality-index key, which is built to over-match (`Number` for a `numeric`,
milliseconds for a timestamp): two rows sharing an identity would be spliced as
one, and the result would stop following the row actually updated. Each key
column is spelled exactly or not at all — a `numeric` by its text, scale
included; an `int8` as a bigint, a string or a safe integer; a timestamp parsed
from its text by cosmo's own parser (microseconds kept), or as a `Date` cosmo
decoded; a `date` by its day. On the wire side a timestamp key is read from the
update's wire text where the transport kept it (every cosmo-built instance
does); a `Date` some other parser made names no row. A key column with no exact
spelling names no row, which is fact 4's doubt: the refresh runs in full.

Fact 4 carries the same replica-identity requirement "Count reuse" already has,
for the same reason: "verifiably changed" needs both images, so a wire update
qualifies only under `REPLICA IDENTITY FULL` (or an all-columns primary key) —
`cosmo subscription-setup --replica-identity-full <tables>` provisions it. A
**self-write** always qualifies without it: the mutation compiler ships whole
row images, so this client's own edits take the keyed path on any table.

The statement is the query's own compiled shape with the `where` ANDed against
the keys (`{ AND: [<original where>, <pk in>] }`) and the page bounds dropped —
the same builder, so the projection, the include laterals and the decode plan
are identical and the rows splice in place. Keeping the original `where` is the
safety net: a row that comes back missing means the prediction was wrong, and
the refresh re-runs in full rather than emitting a spliced result.

What follows the splice is the ordinary finish: the spliced raw rows decode
through the same plan, resolvers re-run, membership resyncs from them
(`subscription-membership.md` — an FK that moved is placement-neutral, so the
hop's parent keys must be re-extracted, and the spliced rows are exactly the
right input), emit suppression applies, and the delta reports the change.

Two things a keyed refresh deliberately does **not** do:

- **It does not observe its snapshot.** A full statement's snapshot proves what
  the whole result reflects; a keyed one read only some rows, so a mark landing
  mid-flight from a transaction that snapshot saw is _not_ answered by it
  (`subscriptions.md` "Redundant marks" would otherwise drop it). Such marks
  stay pending and open a new window — one extra refresh, never staleness.
- **It does not share.** The keys, the retained rows and the splice are a
  member's own; a keyed refresh takes no riders and records no in-flight
  statement for late joiners. Group mates keep their windows and refresh
  normally.

The total of a paginated surface is carried over unconditionally: placement
neutrality implies count neutrality, so "Count reuse" is subsumed here.
`$metrics().live.keyed` counts the refreshes that took this path.

### Delta emissions

`data` is the whole result; what a consumer fanning that result out to its own
clients wants next is what _moved_. The two row surfaces — offset `findMany` and
cursor `findMany` — therefore emit a **`delta`** right after every `data`:

```ts
{
  added: (Row & PrimaryKey)[];
  changed: (Row & PrimaryKey)[];
  removed: PrimaryKey[];
}
```

with the same settled flag as the `data` it follows. Rows are the member's own
emitted objects (post projection); `removed` names departed rows by primary key
alone, as a unique selector. A projection that leaves the key out gets it back
in `added` and `changed` (B370): two identical projected rows were otherwise
indistinguishable, and a `changed` entry could not say which copy it replaced.
`data` stays exactly the projection.

- **Opt-in by listener.** Nothing is computed or retained until something calls
  `on('delta')`; a subscription whose consumer never asked pays one boolean per
  emit. The first delta a listener sees therefore lists every row as `added` —
  there is no earlier baseline to diff against — and a listener that detaches
  drops the baseline with it.
- **What is retained is not rows.** Per reported emission the surface keeps one
  entry per row: its primary key, and a hash of its emitted payload
  (`subscription-index.md` "Emit suppression" builds the same hash). That is
  what makes `changed` decidable without the previous rows, and it is why the
  "index holds no rows" non-goal still stands.
- **The key never depends on the projection.** Live list statements project the
  primary key whether or not the caller selected it — injected under the plan's
  internals and stripped after resolvers, exactly as the cursor surface has
  always done — so `select: { name: true }` still yields keyed `removed`
  entries, and the emitted rows still carry only `name`.
- **A suppressed `data` reports no delta and moves no baseline.** An unchanged
  payload is not a move. Explicit asks (`reload()`, `patch()`, navigation) emit
  unconditionally, so they report a delta: a page move reads as the old page
  `removed` and the new page `added`, which is exactly the splice a consumer
  must apply.
- **Surfaces without a row membership carry no event at all**, at the type
  level: `findOne` (one row), `count`, `aggregate`, and `groupBy` (groups have
  no row identity — `pagination.md` keeps cursors off them for the same reason).
  A model with no primary key has no key to name a departed row by, so
  `PrimaryKeyWhere<Model>` is `never` and the event disappears with it.

### Reconnect and verification

- On replication-stream loss: every in-flight buffer is discarded, **every
  registered subscription is marked stale**, and refreshes run as the stream
  re-establishes — required for correctness under at-most-once delivery, and the
  universal answer to "did we miss something?". A client on a durable slot skips
  the reset when the slot resumed (the gap replays as ordinary invalidation) and
  keeps it when the slot had to be recreated (`durable-slots.md`). A stream loss
  reaches each registered subscription as **one** `error` (cosmo-worded, the
  driver's error as `cause`) for the whole outage, however many reconnect
  attempts it takes; recovery is signalled by data, not by a second event
  (`client-lifecycle.md`). In relay mode the same rules apply to the app↔relay
  link: one `error` per outage (`relay connection lost`), reset only when the
  relay reports history gone (`ready.resumed: false`, or a `reset` frame),
  replay otherwise (`relay.md` "Resumability").
- First `subscribe()` on a client lazily verifies the publication exists (name
  from metadata/config) and, for a table-list publication (`relay.md` "Step 1"),
  reads which publishable model tables it lacks; a live query on such a table
  re-checks once and fails with a loud error naming the exact
  `cosmo subscription-setup` command (`cli.md`) while it is still missing. Other
  queries are unaffected. A subscription on a publishable table the stream has
  not named since transport start re-checks its membership as well (one catalog
  statement; none once a change on the table has streamed, none for a read-cache
  footprint) — a table dropped and recreated has left the publication, and
  nothing on the wire says so. No auto-create — that needs privileges a runtime
  shouldn't hold.
- **Coverage, again** (B263): once the stream is up, a table-list publication's
  coverage of the tables the client watches (live queries and read-cache
  footprints) is read again every `subscribe.publicationCheck` ms (default
  30000; `0` never; an unref'd timer). A watched table gone from it — another
  project's `subscription-setup` on a shared publication, a hand
  `ALTER PUBLICATION` — is an outage on that table: the read cache faults (one
  `read-cache-disabled` warning) and admits nothing while any watched table is
  uncovered, and every live query reading it gets one `server-setup` error
  naming the fix (`cli.md` "`cosmo subscription-setup`"). When the publication
  covers it again every live query refreshes: its writes in between were never
  streamed. A failed read is no verdict; the next one answers.
- Parser parity: predicate matching compares replication-decoded values against
  query parameters — both sides must come from the same driver type
  configuration. Using the client's own `sql` instance for the subscribe
  connection makes this hold by construction; custom type parsers apply to both
  or neither. In relay mode values cross the wire as pgoutput text with the type
  OID and the client parses them with the same instance's parsers — the same
  guarantee, the same way.

## Decisions

| Decision          | Choice                                           | Why                                                                                                                            |
| ----------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| Architecture      | Invalidate + re-query, DB re-answers             | IVM is a research project; re-query is correct by construction and rides the single-statement compiler.                        |
| The tree          | Index over queries, holds no rows                | Sharing results couples subscriptions and imports IVM's hardest problems for marginal wins.                                    |
| Safety invariant  | Never under-invalidate; doubt ⇒ candidate        | Over-refresh costs a query; under-refresh shows stale data forever.                                                            |
| Precision levels  | Table floor → column → equality index            | Ships correct at level 1; levels 2–3 are proof-gated optimizations, `REPLICA IDENTITY FULL` the opt-in for full precision.     |
| Pacing            | Trailing-edge throttle, 1s default               | Pure debounce starves under sustained writes; throttle bounds staleness with one knob.                                         |
| Knob surface      | Per-client default + per-subscription object     | `subscribe: { throttle }` — one obvious place at each scope.                                                                   |
| Commit discipline | Buffer per (sub)xid, apply at iterator end       | Streamed transactions deliver pre-commit; invalidating early acts on data that may roll back.                                  |
| Self-writes       | Replication + commit-time fast path (M8)         | One matching path; the fast path only feeds it earlier (`subscription-selfwrite.md`).                                          |
| Reconnect         | Mark all stale (temporary slot)                  | At-most-once transport makes this the only correct answer; cheap relative to its guarantee. Durable slots: `durable-slots.md`. |
| `last` flag       | Settled marker (no refresh pending)              | Gives UIs a skip-render signal; "final before destroy" duplicated the `destroy` event.                                         |
| Emissions         | Full results, plus a `delta` describing the move | `data` stays the contract; the diff is derived from two payloads cosmo already built, so it imports none of IVM's problems.    |
| Delta cost        | Opt-in by listener; keys + hashes, never rows    | A consumer that never asks pays nothing, and what is kept cannot become a result cache.                                        |
| Delta key         | The primary-key branch of `UniqueWhere` alone    | The runtime keys rows by the primary key; a wider type would promise an identity it cannot produce.                            |
| Keyed refresh     | Re-read the marked rows, splice, keep the order  | The row set is provably unmoved, so the page is the old page with fresh rows — the DB work collapses to the rows that changed. |
| Keyed eligibility | Six conjoined facts; any doubt runs in full      | Under-invalidation is permanent staleness, a wasted full statement costs one query.                                            |
| Keyed snapshot    | Never observed                                   | A partial read proves nothing about the rest of the result, so its snapshot must not retire another transaction's mark.        |
| Keyed retention   | The member's own last rows, capped               | Bounded by `keyedRefreshCap`; a result over the cap refreshes in full, so a large list costs nothing extra.                    |
| Redundant marks   | Dropped by snapshot visibility                   | The statement's own snapshot + the wire xid is an exact test; LSN/timestamp comparisons only approximate it.                   |
| Paginated total   | Re-counted unless every mark is neutral          | Column-level facts the matcher already has; the count-less statement halves the work of the common "edit a row" refresh.       |
| Publication setup | CLI provisions, runtime verifies lazily          | Privilege separation; loud failure with the fix in the message.                                                                |

## Edge cases

- **Empty transactions** never fire (fork's lazy-fire) — no walker work.
- **A subscription created mid-transaction** (after the fork snapshotted
  subscribers): its initial run reflects whatever is committed at query time; it
  joins invalidation at the next transaction. No gap: anything the initial query
  couldn't see commits later and invalidates normally.
- **`take`-windowed lists**: a change matching the predicate but outside the
  window still refreshes (the window's membership may shift) — level-3 matching
  keys on predicates only, never on `take`/`skip`/`orderBy`.
- **`IN` predicates** join the equality index with one branch per value.
- **Null predicate values** (`{ col: null }` ⇒ `IS NULL`): indexable — `null` is
  a legal branch key; TOAST's `undefined` is not (unknown ⇒ candidate).
- **Schema drift while live** (live `relation.keys` ≠ metadata): matcher
  degrades that table to level 1 and warns; `pull`+`generate` is the fix.
- **A table dropped and recreated while live** leaves a table-list publication
  (membership follows the OID). Its existing subscriptions receive nothing — the
  stream has nothing to deliver — while plain reads keep working; a new
  `subscribe()` on it re-checks membership (the table has not streamed since
  start) and fails loudly with the `subscription-setup` command. The re-check is
  one batched catalog statement per registration, keyed by relation OID so it
  costs the same at 1,000 tables as at 50, and shared: a registration joins the
  check already in flight for a table rather than asking again (B173). It rides
  _alongside_ the first read rather than ahead of it, so a doomed subscription
  may emit one `data` before the error lands: ordering the read behind the round
  trip would put each new subscription in its own tick and stop identical ones
  from sharing a statement (`subscription-index.md` "Late joiners").
  `cosmo migrate` reconciles the publication in its hand-off (`migrations.md`
  step 8) and `subscription-setup` does by hand; the existing subscriptions
  resume with the next change once it is back. A table that streamed before it
  was recreated is not re-checked — the hand-off is the repair for that case.
- **Resolver-bearing queries** under rapid refresh: the throttle window is the
  resolver-cost lever; a per-subscription `throttle` raise is the documented
  mitigation (`custom-columns.md` edge case honored).
- **Backpressure**: marking is O(candidates) in memory; even a paused stream
  (fork HWM) only delays events — and delay resolves as ordinary invalidation
  lag, never lost staleness (or, on disconnect, as reset).
- **Two subscriptions, identical query objects**: independent registrations and
  emit streams, but coalesced refreshes execute one shared statement
  (`subscription-index.md`).
- **A delta listener attached mid-stream**: its first delta lists the whole
  current result as `added` — the baseline starts at the moment somebody asks,
  not at the subscription's first emit.
- **A keyed refresh whose statement returns fewer rows than it asked for**: the
  prediction was wrong (a row left the `where` after all), so nothing is spliced
  and the full statement runs instead.
- **A keyed refresh on a query whose root table plays two roles** (a
  self-relation include, a polymorphic self-arm): the root registration carries
  no key, because a mark there may name an include row rather than a root row.
  Full statement, as before.
- **A subscription destroyed while its refresh waits or runs** (B104, specified
  2026-09-27). `destroy()` can land at three points in a refresh, and none of
  them may throw, emit, or count as a refresh error:
  1. **Queued behind the concurrency cap.** `LiveEngine.run` calls `begin` and
     then awaits a slot. After the slot, it re-checks `byId`; a query that is no
     longer registered releases the slot and returns without calling
     `refresh()`. Today the refresh runs anyway and
     `keyedMarks`/`countNeutral`/`barrier` dereference the missing state with
     `!`, and the `TypeError` escapes through `void this.run(state)` as an
     unhandled rejection. Both Deno and Node exit the process on one (every
     queued refresh past `concurrency` produced one when 40 marked queries were
     destroyed together).
  2. **Before its statement is issued.** `refresh()` checks `this.destroyed`
     after every await (a keyed statement that fell back, the replica pick, a
     joined flight) and returns `false` without dispatching. Riders the leader
     took along end their ride as failed and refresh in their own windows.
  3. **After its statement returned.** `settle` checks `this.destroyed` before
     `compiled.finish`, so no decode, no app resolver and no projection runs for
     a subscription nobody reads. Today `projectPayload` → `keepSet` →
     `ShareGroup.supersetQuery()` throws on the group the member just left. The
     throw is swallowed but counted in `refreshErrors`: eight phantom errors in
     the same repro. The engine accessors `keyedMarks`, `countNeutral` and
     `barrier` stay non-null. The contract is that no caller reaches them for a
     destroyed query, and a unit test pins it. As a backstop, both
     `void this.run(…)` sites (`schedule`, `runNowUnblocked`) chain a `.catch`
     that routes an escaped error to the subscription's `error` event (or drops
     it for a destroyed one), so a future bug in the engine can never again
     surface as an unhandled rejection. A refresh abandoned this way counts as
     neither a refresh nor an error; `$metrics().live.refreshes` counts
     statements dispatched. Pins: a unit test on `LiveEngine` with
     `concurrency: 1` and two marked queries, destroying the queued one (no
     rejection, one statement), and one destroying an in-flight query between
     its dispatch and its rows (no `finish`, no `refreshErrors`). An e2e step in
     `live_test.ts` reproduces the 40-query burst under an `unhandledrejection`
     listener that fails the test.
- **A `changed` row whose payload has no canonical form** (an app resolver
  returned something unserializable): reported changed on every emit, the same
  doubt-favouring stance emit suppression takes.

## Interactions

- **`subscription-index.md`**: the registration index's physical structure (the
  predicate trie) and shared refresh execution across same-shape subscriptions.
- **`durable-slots.md`**: the opt-in named replication slot — at-least-once
  delivery, the consumer's promise as the ack, reset only on a recreated slot.
- **`relay.md`**: the second transport — one slot per database, fanned out to
  relay-mode clients over WebSocket through the transport seam; the narrow
  publication `subscription-setup` reconciles.
- **`client-lifecycle.md`**: `$disconnect` destroys every live subscription and
  ends what cosmo created; one `error` per outage.
- **`query-compilation.md`**: footprints in, compiled statements re-run on
  refresh.
- **`metadata.md`**: table/schema mapping and `replicaIdentity` drive the
  matcher.
- **`cli.md`**: `subscription-setup` provisions publication + replica identity;
  runtime verifies and instructs.
- **`custom-columns.md`**: resolvers re-run per emit; cost documented there,
  throttle is the lever here.
- **`pagination.md`**: Paginated/CursorPaginated refresh semantics above;
  null-cursor state reused.
- **`soft-delete.md` / `i18n.md` / `views.md`**: their tables (shadow tables
  included) are ordinary footprint members. Matview subscriptions invalidate on
  `$refresh` of the matview (replication doesn't cover matviews — `$refresh`
  through this client marks them stale; external refreshes are invisible,
  documented limitation).
- **`transactions.md`**: a subscription never adopts a transaction connection;
  live queries are client-scope. `subscribe` on a transaction's client throws
  (`invalid-state`, B373): it used to open a client-scope subscription whose
  first read raced the transaction's own uncommitted state.

## Runtime notes

- The type-layer widening (`subscribe?: true | { throttle?: number }`) and the
  `SubscriptionEvents.data` settled-flag semantics are the only type changes
  this spec induces; both go through the probe → fix → pin loop.
- Internal walker/scheduler structure (timer wheel vs. sorted deadlines, refresh
  queue) is unconstrained; only the pacing contract is.
- Async context (B292): the stream and every refresh a change schedules run in
  the `createClient` call's async context, and each subscription's events in the
  context it was created in (`observability.md` "Async context and call sites").
- Delta emissions add no statement and no round trip: the diff is computed from
  the payload the finish just produced and the keys captured before `runCustoms`
  stripped the injected ones. `src/client/subscription.ts` owns it
  (`captureKeys`/`emitDelta` on `BaseLive`, `deltaSurface` on the two row
  surfaces); `compile.ts#compileLiveList` injects the key; the type layer adds
  `Delta`/`DeltaEvents` (`results.ts`) and `PrimaryKeyWhere` (`inputs.ts`).
- Live queries need Postgres 18 or newer, the supported floor since 1.0 (it was
  13, the major `pg_current_snapshot()` needs; nothing checks the version, but
  only 18 is tested — CI runs it on every push; the 13–17 matrix of B83 was
  retired 2026-10-10). Postgres 18 is the one major with a publication rule
  cosmo has to answer: `UPDATE`/`DELETE` are refused on a table whose replica
  identity holds a generated column a covering publication does not publish, so
  `subscription-setup` publishes stored generated columns there and never sets
  FULL on a table it would lock (`cli.md`, backlog B82). Modules: `snapshot.ts`
  (snapshot parse + visibility, the `Marks` set), `live.ts`
  (`markStale(id, xid, neutral)`, `observe`, `countNeutral`), `footprint.ts`
  (`counted`/`count` per entry, `Ctx.neutral` regions), `matcher.ts` (the
  neutral collector), `compile.ts`/`agg.ts` (`__snap` column, count-less
  variants, `compileLiveOne`/`compileLiveCount`/`compileLiveAggregate`).
- M4's acceptance matrix: invalidation correctness per command ×
  replica-identity mode (default/FULL/index), streamed-transaction abort
  handling, reconnect reset, throttle bounds under sustained write load, and
  head-of-line safety (consumer never blocks) — all against the fork on a real
  Postgres.
