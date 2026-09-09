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

### B33 — `Query.cancel()` discards the CancelRequest's promise

- **Found:** 2026-09-09, implementing B19's `signal` against
  `PendingQuery.cancel()`.
- **What a user hits:** nothing, until the cancel itself fails. The fork's
  `Query.cancel()` is
  `return this.canceller && (this.canceller(this), this.canceller = null)` — the
  comma operator drops the promise `canceller` returns, and that promise rejects
  when the second connection the CancelRequest needs cannot be opened. A
  rejected promise with no handler is an `unhandledRejection`, which Node makes
  fatal by default. Narrow (the main query is usually failing too), but the
  failure mode is a crashed process.
- **Candidate fix:** in `../postgres/src/query.js`, hold the promise in a local
  and return it instead of dropping it on the comma operator — upstream types
  `cancel()` as `void`, so returning a promise is compatible — then swallow it
  with a `.catch()` in `src/client/execute.ts#awaitStatement`. Costs a fork
  commit and a dependency bump.

## Feature gaps (assessment 2026-09-05, vs Prisma / Drizzle)

Found by reading the specs, `docs/from-prisma.md` and the client against what
Prisma and Drizzle ship. None is planned yet; each is a candidate for its own
spec or a small change. To be picked up one at a time.

### B16 — Generated validators

- **What a user hits:** Create/Update payloads have types but no runtime
  validation for untrusted input; drizzle-zod / zod-prisma fill this elsewhere.
- **Candidate fix:** `generate --validators` emitting Zod (or Standard Schema)
  objects per model from the metadata artifact, alongside `--classes`.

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

Suggested order: the B22 relay waits for a deployment that needs it; B16 is the
next user-visible gap. Landed 2026-09-09: B19 (transaction retry / `SET LOCAL`
statement + lock timeouts / `signal` on every query shape;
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
