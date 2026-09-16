# Changelog

## v0.6.0 — 2026-09-16

Two pieces of relay work, neither of which changes what a live query does: the
last thing a matching client matched for itself moves into the relay, and the
three operator endpoints the relay specs had left in their future work land. The
gate is unchanged — 100 % line/branch e2e coverage against a real Postgres, on
Deno and on Node, plus the Bun unit suite and the workerd smoke test.

### Live queries

- **Dynamic membership matches in the relay** (`specs/relay-membership.md`,
  [guide](docs/relay.md)). A matching client's include tables used to ride "rows
  mode": their key sets change after every refresh, which is lifecycle the relay
  could not see, so their row images kept crossing the wire and every app
  matched them itself — and in the shape membership exists for, that is the busy
  table. The keys now travel with the registration in their own `eqDyn` field,
  and the relay matches them like any other conjunct.
  - **The exposure window costs no round trip.** Between a refresh being issued
    and the relay holding the key set it produced, the relay answers that
    subscription at its **floor** — the same registration minus the keys, which
    it registers alongside them — as an _exposure mark_ the app applies only for
    that window. The window closes on the registration acknowledgement instead
    of on the app's own resync, so the app never trusts a key set the relay does
    not have yet.
  - **Negotiated, and safe in both directions.** A relay that does not take key
    sets keeps those tables in the previous behaviour; because the keys live in
    their own field, an older relay matches on the static conjuncts alone, which
    over-invalidates rather than under-invalidates. No configuration, no
    decision.
  - `$metrics().live.relay` gains `exposed`; `/metrics`'s `matching` block gains
    `membership` and `exposures`.

### Relay

- **`POST /v1/step-down`** (`specs/relay-ha.md` "Step-down") hands the slot to
  the standby on purpose — the fence's own teardown, then a hold-off
  (`stepDownHoldMs` / `--step-down-hold`, default 10 s) so the standby's poll is
  the one that takes it. The listener stays up in the standby's role, so an app
  that knows only that URL is told to look elsewhere. Refused `409` without
  `--ha` and on a process that is already standing by.
- **`POST /v1/clients/<id>/disconnect`** closes one connection: the app
  reconnects and resumes from the replay buffer, so a kick costs a handshake and
  invalidates nothing.
- **`GET /metrics` answers Prometheus** when the request's `Accept` names a text
  format; anything else keeps the JSON it always answered with. Names are
  prefixed `cosmo_relay_`, counters end in `_total`, and `disconnects` and the
  decode union become one series each per reason and per table.

## v0.5.0 — 2026-09-16

Relay HA — two relay processes take turns on one replication slot, so the relay
stops being the one component a deployment cannot lose. The slot _is_ the lock:
Postgres allows exactly one walsender on it and refuses the second with `55006`,
so one process leads, the other stands by, and split brain is impossible by
construction — no coordinator, no quorum, no lease. `specs/relay-ha.md` is the
contract; the guide is [docs/relay.md](docs/relay.md) "Running a pair
(failover)". The gate is unchanged — 100 % line/branch e2e coverage against a
real Postgres, on Deno and on Node, plus the Bun unit suite and the workerd
smoke test.

### Relay

- **`cosmo relay --ha`** (`specs/relay-ha.md`, [guide](docs/relay.md)) — a
  process that finds the slot held becomes a **standby**: it polls for the slot,
  serves probes, and promotes itself the moment the slot clears. Two processes
  with the same config are interchangeable, and neither needs to know the other
  exists.
  - **A handover keeps history.** The relay acks the slot on fan-out, so
    `confirmed_flush_lsn` never runs ahead of what every connected app has
    received: the gap is WAL the slot still retains, which the new leader
    re-decodes under `takeoverGraceMs` and replays from each app's own `since`.
    A client that was connected and current **does not reset** — that is the e2e
    acceptance, asserted alongside a write committed during the gap still
    invalidating.
  - **A blind leader stops serving.** Losing the stream sends every app a
    `stalled` frame, and then the fence — the `55006` its own reconnect hits, or
    `stallTimeoutMs` with no stream at all — closes every connection with close
    code 1012 `failover`, ends the driver instance and returns the process to
    standby, where it competes for the slot again. A `streaming` frame ends a
    stall that healed without a demotion.
  - **A standby is visibly not the leader.** `/healthz` answers `503` with
    `role` and the leader's pid, `/v1/stream` is refused with
    `503 {"error":"not leader"}` **after** authentication, and a database error
    never exits the process. A pair therefore works behind one load-balanced URL
    as well as behind two.
  - New config keys and flags: `relay.ha` / `--ha`, `acquireIntervalMs`,
    `graceMs`, `takeoverGraceMs`, `stallTimeoutMs`. `--ha` requires a durable
    slot and is refused with `--temporary`.
  - `/metrics` and `/healthz` gain `role`, `roleSince`, `leaderPid`,
    `promotions`, `demotions` and `stalls`.
  - The real failover bound is Postgres's `wal_sender_timeout` (60 s by
    default), not the poll interval: a host that vanishes without closing TCP
    holds `active_pid` until the walsender times out.

### Live queries

- **`subscribe.relay.url` takes a list.** Every attempt walks the whole list
  once, in order, with no favourite and no stickiness, and backs off only after
  a full round — so a client survives the leader moving whether or not the pair
  sits behind a load balancer. A single string still works unchanged.
- **`stalled` reaches the app as one outage**, not a reconnect storm: the error
  says the relay's replication stream is down, the latch holds until `streaming`
  or a reconnect, and the read cache stops admitting for its duration.
- `$metrics().live.relay` gains `url` (the entry currently connected),
  `failovers` and `stalls`.

### Fixed

- **A relay whose own stream was down told nobody.** An app could not tell "no
  writes" from "no invalidation", so its read cache kept admitting entries that
  no mark could ever evict and served them for a full TTL. The `stalled` frame
  ships in **both** modes, HA or not, because of this.
- **The relay client's reconnect backoff overflowed.** `50 << attempt` goes
  negative at attempt 26, so roughly 25 s of outage turned the reconnect into a
  hot loop; the shift is now bounded.

## v0.4.0 — 2026-09-14

One feature: an invalidation-backed read cache (backlog B30, the last open
item). The gate is unchanged — 100 % line/branch e2e coverage against a real
Postgres, on Deno and on Node, plus the Bun unit suite and the workerd smoke
test.

### Client

- **An invalidation-backed read cache** (`cache: { reads: { ttl, models } }`,
  backlog B30, `specs/read-cache.md`, [guide](docs/read-cache.md)): a non-live
  read's rows are held per client and evicted the moment a write touches them,
  using the same footprints, trie and marks that drive live queries. Opt-in per
  model; `ttl` is the ceiling on what invalidation could not prove, not the
  freshness you get.
  - A hit is never knowingly stale: marks evict immediately, an outage or reset
    empties the store, and a read that raced a commit is refused rather than
    stored. The store switches itself off rather than lower the promise.
  - Your own writes evict at commit through the self-write path, so
    read-your-writes holds without waiting for replication.
  - `findOne` / `findMany` / `count` / `aggregate` / `groupBy` participate;
    transactions, `$sql` / `$raw`, streams and locking reads never do, and a
    cacheable read runs on the primary.
  - An entry holds the raw driver rows: decode and custom resolvers run per hit,
    so every caller gets its own mutable result and resolver semantics are
    unchanged.
  - `$metrics().readCache` reports entries, hits, misses, admissions, refusals,
    evictions, expiries and single-flight rides; `client.$cache.clear()` is the
    escape hatch for changes replication cannot see.

## v0.3.0 — 2026-09-14

Relay matching — the trie moves into the relay. Backlog B22's third and last
step, opt-in per client and negotiated on the wire, so a shipped relay's
invalidation path does not change under anyone on upgrade.
`specs/relay-matching.md` is the contract; `docs/relay.md` gains "Letting the
relay do the matching".

### Live queries

- **`subscribe.relay.matching`** — a relay-mode client registers its
  subscriptions' footprints instead of a bare table list, and the relay runs one
  trie per table for the whole database, sending **stale marks** (subscription
  ids, count neutrality, the keyed-refresh rows) in place of row images.
  Matching cost stops scaling with app instances: registrations dedupe by
  content hash, so twelve instances of one dashboard query cost one trie path
  and one match. An app that watches a hot table but subscribes to nothing it
  touches now receives an empty mark list instead of every row.
- **Nothing above the transport changes.** The throttle windows, share groups,
  refreshes, the snapshot test that drops redundant marks, count reuse, keyed
  refresh, self-writes, emit suppression and every event a consumer sees are
  untouched — the acceptance is the whole live invalidation matrix passing
  unchanged against a matching-mode client.
- **One matcher, one implementation.** The relay imports the client's own
  `TableTrie` and `matchChange`, and canonicalizes with the client's own
  `parseValue` + `normalizeEq` over the driver's parser table, so the two sides
  cannot reach different verdicts.
- **It degrades loudly, never silently.** An older relay answers
  `matching: false` and the client matches in-process after one `console.warn`.
  So does a client that built its own `postgres()` instance with custom `types`:
  that driver parses those OIDs its own way, so the connection keeps full
  precision in transport mode rather than risk a different verdict.
- **Include tables with dynamic membership stay in rows mode**, decided per
  table and per epoch rather than up front — their key sets turn over on every
  refresh, which the relay cannot see — so M7's include precision is unchanged.
- **Metrics**: `$metrics().live.relay` gains `marksIn`, `marked` and
  `registrations`; the relay's `/metrics` gains a `matching` block (connections,
  tables, registrations, subscriptions, matched, marks, floored).

## v0.2.0 — 2026-09-14

Everything two assessments turned up after v0.1.0 — the feature gaps against
Prisma and Drizzle, and the subscription-efficiency levers (`plans/backlog.md`
B1–B41) — plus migrations, seeding and the relay. The gate is unchanged: 100 %
line/branch e2e coverage against a real Postgres, now with the suite running on
Node as well as Deno, the unit suite on Bun, and a workerd smoke test.

### CLI

- **`cosmo migrate`** — hand-written SQL files applied in order against a
  checksummed ledger, one transaction per file (`-- cosmo: no-transaction` opts
  out), with `new` / `status` / `baseline`, `--dry-run`, and an automatic `pull`
  plus reported `generate --check` afterwards. `status` exits non-zero when
  anything is pending or modified, so CI can gate on it.
- **`cosmo seed`** — a module run against a client the command builds from
  `cosmo.json`, typed through `defineSeed<Models>`; no implicit transaction.
- **`cosmo relay`** — one durable replication slot per database, fanned out to
  many app instances (below).
- **`cosmo subscription-setup`** now reconciles a `FOR TABLE` publication from
  the metadata artifact (`--all-tables` keeps the old `FOR ALL TABLES` form,
  `--narrow` converts one), and the runtime checks membership when the transport
  starts.
- **`cosmo pull`** renders `COMMENT ON TABLE / COLUMN / TYPE` as JSDoc above the
  base interface, the property and the enum alias; `generate --classes` re-emits
  every JSDoc the checker sees onto the class and its fields.
- **`cosmo generate`**'s `sourceHash` fingerprints the extracted metadata and no
  longer depends on the checkout path, so the artifact stops churning.

### Types

- **Relation targets resolve to entry models**, so a relation reaches the entry
  file's model (tags, custom columns and all) without redeclaring it.
- **`lang` is live on any model that reaches a translated one** through
  relations, not only on the translated model itself.
- **New column tags**: `Hidden<T>` (no default projection reads it),
  `UpdatedAt<T>` / `Version<T>` (optimistic locking through `ifVersion`),
  `Opaque<T>` and typed codecs for extensible scalars, `Vector<Dims>` for
  pgvector.
- The `Json` shape rule — tags strip before a shape drives its operators — is
  written into the spec and pinned.

### Client

- **Typed errors**: `DatabaseError` subclasses mapped from SQLSTATE
  (`UniqueViolationError`, `LockTimeoutError`, …) on every surface.
- **Observability**: an `onQuery` hook, `toSQL()` on any query, and `$metrics()`
  counters for statements, cache and live queries.
- **Transactions** gained retry with backoff, `SET LOCAL` statement and lock
  timeouts, and an `AbortSignal` on every query shape.
- **Streaming reads**: `findMany({ stream })` over the driver's cursor.
- **Raw SQL inside typed queries**: `$sql` builders in `where` / `orderBy` and
  `model.$raw` sources.
- **Payload validators**: `createValidators` over the metadata artifact,
  Standard Schema v1, no codegen and no Zod dependency.
- **Read replicas**: `connection: { primary, replicas }` with round-robin reads,
  `client.$primary` for read-your-writes, failover with a cooldown park, and a
  commit-LSN barrier a live refresh proves before it reads a standby.
- **Row locking**: `lock` on `findOne` / `findMany` inside a transaction, and
  the claim form of `updateMany` / `deleteMany` (`limit` + `orderBy` + `lock`).
- **Filter by a relation's count**: `Comments: { _count: { gte: 3 } }`.

### Live queries

- **The relay** — `cosmo relay` holds one durable slot per database, decodes the
  stream once and fans it out over WebSocket to clients configured with
  `subscribe.relay`, which hold no slot and need no `REPLICATION` grant. Bounded
  replay keyed by the commit record's end LSN, per-connection table filtering, a
  position watermark, `/healthz` and `/metrics`, a bearer token.
- **Delta emissions**: a `delta` of `{ added, changed, removed }` beside every
  `data` on the row surfaces, opt-in per listener; what is retained is one key
  and one payload hash per row, never rows.
- **Keyed refresh**: when every mark behind a refresh is an update to a root row
  the last result held and no changed column decides membership or placement,
  the refresh re-reads those rows alone and splices them into the rows it kept
  (`subscribe.keyedRefreshCap`).
- **Transport filtering**: the replication connection decodes only the tables
  the trie watches, in direct mode as well as through the relay.
- **Cheaper invalidation**: redundant marks deduped by snapshot visibility,
  count reuse on paginated results, late joiners riding an in-flight refresh, a
  raw-hash fast path, copy-on-share decode instead of per-rider clones, and
  self-write images treated as complete on any replica identity.

### Docs, example, CI

- **`docs/`** — 21 task-oriented guides whose 161 snippets are type-checked
  against `examples/blog`'s schema by `deno task check:docs`, so a guide cannot
  drift from the types.
- **`examples/blog/`** — a consumer project installed from GitHub, whose schema
  arrives through migration files and whose script runs unchanged on Node, Deno
  and Bun in CI, `cosmo seed` included.
- **CI** runs the whole milestone-close checklist on every push, tag and PR:
  format, lint, type-check, the Node build, the coverage gate on Deno and on
  Node, the Bun unit suite, the workerd smoke test and the example.

### Driver

- The postgres.js fork moves **v3.7.2 → v3.8.2**: `sql.end()` settles after a
  refused connection, `query.cancel()` returns the CancelRequest's promise, a
  query cancelled mid-handshake no longer strands its connection, a query
  cancelled while parked in a scope's queue no longer stalls that scope, a
  `subscribe_tables` predicate that can widen at runtime, and — for the relay —
  `subscribe_raw`, `TransactionInfo.end` and `SubscriptionHandle.position`.

## v0.1.0 — 2026-09-03

First tagged release: every spec in `specs/` implemented and gated at 100 %
line/branch e2e coverage.

- Type layer: tagged interfaces as the schema; `Select`/`Include`/`Where`/
  `OrderBy`/mutation payloads/results inferred end to end.
- Runtime client: single‑statement reads (LATERAL + jsonb), CTE‑chain mutations,
  transactions (callback, batch, manual; savepoints), soft delete, i18n fallback
  chains, PostGIS, ranges, full‑text search, custom columns (app resolvers and
  SQL expressions, also as class statics), compiled‑ statement cache.
- Live queries: invalidation + re‑query over the driver fork's transaction
  events; predicate trie with adaptive discriminants, shared refreshes, emit
  suppression, include precision, dynamic membership, self‑write fast path,
  durable (named) replication slots, `client.$disconnect()`.
- CLI: `cosmo pull`, `cosmo generate` (`--check`, `--classes`),
  `cosmo subscription-setup` (`--tenant-key`, `--replica-identity-full`,
  `--drop-slot`).
- Driver: postgres.js fork v3.7.2 (transaction events, durable slots with
  consumer‑driven acks, NULL array elements decode as null).
