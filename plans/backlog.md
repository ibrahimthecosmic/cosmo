# Backlog

Open items that are not milestone work: friction, gaps and ideas found while
using cosmo, with enough context to pick one up cold. Each item names where it
came from, what a user hits, and the candidate fix. Remove an item when it lands
(note the commit) or when it is decided against (note why in `specs/README.md`
or the relevant spec).

Ordering within a section is by judged value, highest first.
`plans/implementation-state.md` stays the milestone ledger; this file is what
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

## The driver fork

### B35 — a cancel can still stall a `begin` / `reserve` scope

- **Found:** 2026-09-11, recorded by the fork while fixing B34
  ([ibrahimthecosmic/postgres#2][b34-issue]) — documented there, deliberately
  not fixed.
- **What a user hits:** a query already sitting in a `begin` / `reserve`
  **local** queue when it is cancelled still reaches `c.execute()`, which writes
  nothing, so no `ReadyForQuery` arrives and that scope never finishes.
  `cancel()`'s `queries.remove(query)` only knows the pool's queue.
- **Reachability from cosmo is unproven.** Two attempts against v3.7.5 both
  failed to get a query into that local queue: concurrent statements inside one
  `sql.begin` scope, and a 32 MB parameter to force socket backpressure — each
  went through `c.execute()` with `state` set (so the cancel takes the
  `{ resolve, reject }` path the `sent[]` drain already handles). Reaching it
  needs `c.queue === full` at the moment the query is handled.
- **Candidate fix** (fork side): skip cancelled entries at the two local drains
  — `sql.begin`'s `c.reserved` and `reserve()`'s handler in
  `../postgres/src/index.js`. Low priority until something reaches it.

[b34-issue]: https://github.com/ibrahimthecosmic/postgres/issues/2

## Feature gaps (assessment 2026-09-05, vs Prisma / Drizzle)

Found by reading the specs, `docs/from-prisma.md` and the client against what
Prisma and Drizzle ship. None is planned yet; each is a candidate for its own
spec or a small change. To be picked up one at a time.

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

### B22 — Transport scales per process: the relay (deferred)

- **What a user hits:** every client instance holds its own slot — N app
  instances are N logical decoders; nothing serverless can subscribe; every app
  role needs `REPLICATION`.
- **Done (2026-09-06):** step 1 — `subscription-setup` reconciles a `FOR TABLE`
  publication from the metadata artifact (`publish_via_partition_root` on, which
  also fixed partitioned models never seeing leaf changes), and the runtime
  checks membership at transport start (`specs/relay.md` "Step 1").
- **Deferred:** step 2, `cosmo relay` — fully designed in `specs/relay.md`
  (WebSocket fan-out, text+OID values decoded by the app, ack on fan-out,
  bounded replay buffer, per-connection table filtering, two fork options).
  Worth building once a deployment passes ~10 live-query instances per database,
  needs serverless consumers, or must keep `REPLICATION` off app roles. Step 3
  (matching inside the relay) stays future work in that spec.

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

Suggested order: the B22 relay waits for a deployment that needs it; B21 (read
replicas) is the next user-visible gap. Landed 2026-09-10: B16 (payload
validators — `createValidators` over the metadata artifact, Standard Schema v1,
no codegen and no Zod dependency; `specs/validators.md`, `docs/validators.md`),
B33 (the fork's `query.cancel()` returns the CancelRequest's promise, release
v3.7.4, and cosmo swallows it in `execute.ts`) — which opened B34. Landed
2026-09-11: B20 (`cosmo seed` — a module run against a client the command builds
from `cosmo.json`, `defineSeed` typing, no implicit transaction;
`specs/seeding.md`, `docs/seeding.md` — plus Bun and Cloudflare Workers
coverage: the example and `cosmo seed` run on Bun unchanged, the unit suite runs
there too as a CI job, and a workerd smoke worker in `tests/workers/` bundles
`src/mod.ts` for the `workerd` condition and executes it over the fork's `cf/`
build. The backlog's "unit suite on Workers" was ruled out with cause —
`tests/unit/util.ts` imports the driver's `types.js` **by path**, bypassing the
export map, so the suite cannot exercise the `cf/` build at all), B34 (a query
cancelled while its connection was still handshaking stranded that connection —
a lost pool slot per occurrence and a hung `sql.end()`; upstream behaviour,
fixed in the fork as `27ff466` / **v3.7.5** and pinned here, no cosmo code
change), which in turn recorded B35 above. Landed 2026-09-09: B19 (transaction
retry / `SET LOCAL` statement + lock timeouts / `signal` on every query shape;
`specs/transactions.md` revised, `specs/cancellation.md` added), B18 (hidden
columns — a `Hidden<T>` column tag instead of a client-level `omit` map, which
TypeScript cannot infer beside an explicit `Models`; `specs/hidden-columns.md`),
B32 (the two share-group live steps wait on causes, not the clock — `atLeast()`
count waits, the resolver hook as the in-flight signal, a metrics drain for the
throttle windows). Landed 2026-09-07: B15 (streaming reads —
`findMany({ stream })` over the driver's cursor; `specs/streaming-reads.md`),
B17 (`UpdatedAt` / `Version` tags with `ifVersion`;
`specs/timestamps-versions.md`), B14 (extensible scalars — `Opaque`
pass-through + typed codecs, pgvector `Vector`; `specs/extensible-scalars.md`),
B13 (raw SQL inside typed queries — `where.$sql` / `orderBy.$sql` builders and
`$raw` sources; `specs/raw-sql.md`), B31 (self-write images on default-identity
tables). Landed: B11 (typed errors) and B12 (observability) 2026-09-05 —
`specs/errors.md`, `specs/observability.md`; B23 (redundant-mark dedup, by
snapshot visibility rather than LSN) and B24 (count reuse) 2026-09-06 —
`specs/subscriptions.md` "Redundant marks" / "Count reuse"; B25 (late joiners),
B26 (raw-hash fast path) and B27 (copy-on-share decode instead of per-rider
`structuredClone`) 2026-09-06 — `specs/subscription-index.md` "Late joiners" /
"Emit suppression" / "Execution flow". B27's timer-wheel and waiter-queue ideas
were measured and dropped (`plans/implementation-state.md`).
