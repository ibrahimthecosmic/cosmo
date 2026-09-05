# Backlog

Open items that are not milestone work: friction, gaps and ideas found while
using cosmo, with enough context to pick one up cold. Each item names where it
came from, what a user hits, and the candidate fix. Remove an item when it lands
(note the commit) or when it is decided against (note why in `specs/README.md`
or the relevant spec).

Ordering within a section is by judged value, highest first.
`plans/
implementation-state.md` stays the milestone ledger; this file is what
comes after the milestones.

## Install and distribution

### B5 — Private repo: pnpm installs need SSH or a token

- **Found:** 2026-09-03, isolated install with SSH disabled.
- **What a user hits:** `pnpm add cosmo@github:…` fails on any machine without
  GitHub credentials: cosmo's `prepare` script forces pnpm to clone with git (no
  codeload tarball), the private repo rejects the anonymous HTTPS probe, and
  pnpm falls back to — and records in the lockfile — `git@github.com:`.
- **Done:** README states the requirement; the CI `example` job routes GitHub
  over HTTPS with the workflow token via three `insteadOf` rewrites.
- **Open:** decide the distribution story — make the repo public, publish to npm
  (which also removes the `prepare`-at-install build and the two pnpm workspace
  settings consumers must add), or ship a prebuilt `dist/` on a release branch
  so the tarball path works. Product decision.

## Feature gaps (assessment 2026-09-05, vs Prisma / Drizzle)

Found by reading the specs, `docs/from-prisma.md` and the client against what
Prisma and Drizzle ship. None is planned yet; each is a candidate for its own
spec or a small change. To be picked up one at a time.

### B11 — Typed errors

- **What a user hits:** `src/client/errors.ts` is one `CosmoError`; driver
  errors pass through raw, so `catch` blocks match on Postgres SQLSTATE strings.
  Prisma users expect distinct classes (its `P2002`/`P2003`/`P2025`).
- **Candidate fix:** map at the execute boundary using metadata: `23505` →
  `UniqueViolationError` naming the model and the unique group's props, `23503`
  → `ForeignKeyError` naming the relation, `23514` check, `23P01` exclusion,
  `40001`/`40P01` serialization/deadlock, and the existing not-found throw as
  `NotFoundError`. All extend `CosmoError`; the driver error stays as `cause`.

### B12 — Observability: query hook, `toSQL()`, live-query metrics

- **What a user hits:** no way to log statements, time them, or trace them; no
  view into the live engine (how many refreshes, how often the trie floors).
- **Candidate fix:** a read-only
  `onQuery({ sql, params, durationMs, model,
  verb })` client option (not
  middleware — it cannot alter the query, so the `$extends` non-goal stands);
  `toSQL()` on `QueryPromise` (the unit suite already renders fragments through
  the driver's serializer); a `$metrics()` snapshot with stale marks, refreshes,
  share ratio, suppression ratio, floor hits per table, and replication lag
  (walEnd vs applied, from the fork). OpenTelemetry spans can sit on the same
  hook.

### B13 — SQL fragments inside typed queries, typed raw reads

- **What a user hits:** anything the operators do not express means leaving the
  model for `$execute`, which is untyped and outside subscriptions.
- **Candidate fix:** a `$sql` escape in `where` / `orderBy` / `select` taking a
  postgres.js fragment; the footprint registers the table as `opaque` (the
  matcher already has that concept), so live queries stay correct at the floor.
  Plus `client.model.$raw` sql`…` decoding rows through the model's plan for a
  typed `Result`. Needs a spec: `query-compilation.md` currently says raw SQL
  never participates in subscriptions.

### B14 — Extensible scalars (`Unsupported`-style pass-through, pgvector)

- **What a user hits:** a column of an unmapped type makes `generate` reject the
  schema (`pgtypes.ts` emits `unknown`). Domains, composites, `citext`, `ltree`,
  `hstore`, `vector` all hit this.
- **Candidate fix:** a pass-through tag (`Raw<T>` / `Opaque<T>`) that `pull`
  emits for unmapped types, decoded as text unless the user registers a parser
  in client config; and a first-class `Vector<N>` family (`<->`, `<=>` distance
  in `orderBy`, dimension check) following the PostGIS recipe in `scalars.md`.

### B15 — Streaming reads

- **What a user hits:** a large `findMany` materializes every row; exports and
  batch jobs have no cursor-based iteration (mutations have `stream: true`,
  reads do not).
- **Candidate fix:** `stream: true` on `findMany` returning an async iterable
  (or the same emitter shape as `MutationStream`) over the driver's `.cursor()`;
  same compiled statement, chunked decode. Exclusive with `subscribe`.

### B16 — Generated validators

- **What a user hits:** Create/Update payloads have types but no runtime
  validation for untrusted input; drizzle-zod / zod-prisma fill this elsewhere.
- **Candidate fix:** `generate --validators` emitting Zod (or Standard Schema)
  objects per model from the metadata artifact, alongside `--classes`.

### B17 — `UpdatedAt` and `Version` column tags

- **What a user hits:** no `@updatedAt` analogue (the column must be trigger-
  maintained); no optimistic locking.
- **Candidate fix:** `UpdatedAt<Date>` — the update compiler sets `now()` on
  every update touching the row; `Version<number>` — updates add
  `version = version + 1` and a `where version = $given` guard, throwing a typed
  `ConflictError` (B11) when zero rows match. Both erase to tags the extractor
  records.

### B18 — Client-level default `omit`

- **What a user hits:** columns like password hashes must be omitted on every
  read by hand. Prisma offers a global `omit` in client options.
- **Candidate fix:** `createClient({ omit: { user: { passwordHash: true } } })`
  applied to every default projection; an explicit `select` still reaches the
  column. Type-layer change: default `Result` drops the omitted keys.

### B19 — Transaction ergonomics: retry, timeouts, cancellation

- **What a user hits:** no retry on `40001`/`40P01`, no per-transaction
  statement or lock timeout, no `AbortSignal` on a query.
- **Candidate fix:** `$transaction(fn, { retry: { attempts, on } })` re-running
  the callback on serialization failure / deadlock; `statementTimeout` /
  `lockTimeout` options emitted as `SET LOCAL` after `BEGIN`; `signal` on
  `QueryCommon` cancelling through the driver. `transactions.md` lists retry as
  out of scope today — reopen with a paragraph, not a new spec.

### B20 — Seeding, and Bun / Cloudflare Workers coverage

- **What a user hits:** no `cosmo seed`; Node and Deno are the only tested
  runtimes although the fork ships a `cf/` build.
- **Candidate fix:** `cosmo seed` running a configured TS file with a client
  (`cosmo.json#seed`); CI jobs running the example on Bun and, if the driver
  allows, the unit suite on Workers (`workerd`).

### B21 — Read replicas

- **What a user hits:** every read, including live refreshes, hits the primary.
- **Candidate fix:** `connection: { primary, replicas }` routing reads (not
  transactions, not mutations) to replicas. For live refreshes, wait until the
  replica's `pg_last_wal_replay_lsn()` passes the marking transaction's commit
  LSN (the fork parses it; exposing it on the event is a fork change), so a
  refresh never reads a snapshot older than the change that triggered it.

Cut by decision, not gaps (users will still ask): RLS / session context,
`findFirst` / `*OrThrow`, `$extends` / middleware, generated migrations, a split
relation-load strategy.

## Subscription efficiency (assessment 2026-09-05)

Ordered by where the cost goes. Items marked **spec-neutral** fit the current
contracts; the last group needs a product decision because it touches the "the
index holds no rows" non-goal of `subscriptions.md`.

### B22 — Transport scales per process: narrow the publication, relay

- **What a user hits:** every client instance holds its own slot on a
  `FOR ALL TABLES` publication — N app instances are N logical decoders each
  decoding the whole WAL and each receiving every row change of every table,
  watched or not. This is the scaling ceiling; it also rules out serverless
  (nothing can hold a slot).
- **Candidate fix, in steps:** (1) `subscription-setup` creates the publication
  over the tables models cover instead of `FOR ALL TABLES`, and the fork takes a
  watched-table predicate so unregistered tables are not parsed; (2)
  `cosmo relay` — one process owns the slot and fans committed transactions out
  to app instances over a socket; `LiveEngine.consume()` already takes one async
  iterable per transaction, so the relay reproduces that shape (self-hosted
  Prisma Pulse; also removes head-of-line coupling between instances and lets
  serverless consumers subscribe); (3) later, move the trie into the relay so
  matching runs once per transaction for all instances. Own spec.

### B23 — LSN dedup of redundant refreshes (spec-neutral)

- **What a user hits:** a mark landing while a refresh runs always sets `rerun`,
  even when its transaction committed before the refresh's snapshot and is
  already visible in the result being emitted. The self-write fast path plus
  replication is the common case: two marks, two refreshes when lag exceeds the
  window (`subscription-selfwrite.md` "No deduplication").
- **Candidate fix:** capture the WAL position at refresh start (one extra
  `pg_current_wal_lsn()` column, or `pg_current_snapshot()`), carry the commit
  LSN on each wire change (fork event field), and drop `rerun` for marks whose
  commit LSN ≤ the in-flight refresh's position. Roughly halves refreshes under
  sustained writes. The membership `exposed` window reasons about the same race
  and can use the same fact.

### B24 — Skip `count(*)` on paginated refreshes (spec-neutral)

- **What a user hits:** every refresh of a `PaginatedResult` re-counts the whole
  filtered table (`compile.ts` rides count and page in one statement).
- **Candidate fix:** when every mark that caused the refresh was an update
  touching no predicate column (column-level info the matcher already has), the
  count cannot have moved — compile the page slice only and reuse the last
  count. Add `count: 'estimate'` (planner estimate) as an opt-in for very large
  tables.

### B25 — Dedup in-flight initial runs (spec-neutral)

- **What a user hits:** a subscription created while its share-group twin's
  initial run is in flight executes its own statement (`subscription-index.md`
  "Initial runs racing") — the page-load fan-in of many identical subscriptions
  is N statements.
- **Candidate fix:** share the in-flight execution's promise with a late joiner
  whose superset projection is covered; it becomes a rider of that run.

### B26 — Group-level raw hash before finish (spec-neutral)

- **What a user hits:** emit suppression hashes the _final_ payload, so an
  unchanged result still pays clone + decode + resolvers for every rider.
- **Candidate fix:** hash the raw rows once per execution; a rider without app
  resolvers whose raw hash and projection are unchanged skips its finish
  entirely. The final-payload hash stays for resolver-bearing members.

### B27 — Emit-path costs: per-rider `structuredClone`, timer per subscription

- **What a user hits:** `refresh()` deep-clones the whole raw result once per
  rider before any finish runs; with many riders of one large list this is the
  dominant cost. `markStale` holds one `setTimeout` per subscription and the
  concurrency waiters are an array with `shift()`.
- **Candidate fix:** make decode/finish non-mutating (or flag plans that mutate
  and clone only for those); a bucketed timer wheel keyed by window length (most
  subscriptions share the 1000 ms default) and a ring-buffer waiter queue once
  counts reach thousands.

### B28 — Keyed partial refresh (needs a decision)

- **What it would give:** when every mark is an update to rows already in the
  result (identity visible) and nothing could enter or leave (no insert, no
  delete, no predicate-column change), refetch only those rows by primary key
  and splice — instead of re-running the whole statement.
- **Why it is a decision:** it retains the last result's key set across
  refreshes; the spec's "index holds no rows" and "no IVM" non-goals draw the
  line at key sets (membership already keeps them) — this keeps rows.

### B29 — Delta emissions (needs a decision)

- **What it would give:** `{ added, removed, changed }` by primary key next to
  (or instead of) the full result — what browser and React consumers want for
  large lists over the network.
- **Why it is a decision:** requires the previous payload retained per
  subscription; `subscriptions.md` "Emissions: full results".

### B30 — Invalidation-backed read cache (needs a decision)

- **What it would give:** `cache: { ttl }` on non-live reads whose entries are
  evicted by the same stale marks the trie produces — Prisma Accelerate's paid
  feature, using machinery cosmo already owns.
- **Why it is a decision:** a cache holds rows; own spec, separate from the
  live-query contract.

Suggested order: B11 + B12 first (small, and tuning needs the metrics), then
B23 + B24 (measurable, no spec change), then the B22 relay spec (the only item
that changes which deployments cosmo can serve).
