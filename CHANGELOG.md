# Changelog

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
