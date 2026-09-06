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
  `ConflictError` (an `errors.md` class) when zero rows match. Both erase to
  tags the extractor records.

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

Suggested order: B14 / B13 are the user-facing gaps most likely to bite first;
the B22 relay waits for a deployment that needs it. Landed: B11 (typed errors)
and B12 (observability) 2026-09-05 — `specs/errors.md`,
`specs/observability.md`; B23 (redundant-mark dedup, by snapshot visibility
rather than LSN) and B24 (count reuse) 2026-09-06 — `specs/subscriptions.md`
"Redundant marks" / "Count reuse"; B25 (late joiners), B26 (raw-hash fast path)
and B27 (copy-on-share decode instead of per-rider `structuredClone`) 2026-09-06
— `specs/subscription-index.md` "Late joiners" / "Emit suppression" / "Execution
flow". B27's timer-wheel and waiter-queue ideas were measured and dropped
(`plans/implementation-state.md`).

## Subscription correctness

### B31 — Self-write images lose level 2 on tables without `REPLICA IDENTITY FULL`

- **Found:** 2026-09-06, writing the late-joiner acceptance test: a self-write
  `update` of a projection-only column on `places` (default identity) was never
  count-neutral.
- **What a user hits:** `subscription-selfwrite.md` promises that self-write
  images "behave as REPLICA IDENTITY FULL regardless of the artifact's recorded
  identity". `matcher.ts#identityOf` returns `'full'` only when the artifact
  records FULL; for any other table it returns the key set — complete for a
  self-write (every column), but `matchChange` computes the changed-column set
  only for the literal `'full'`. So on a default-identity table a self-write
  update skips level-2 read-set filtering (every subscription reading the table
  is marked) and is never count-neutral (no slim refresh).
- **Candidate fix:** `identityOf` returns `'full'` whenever `relation.keys`
  covers every `relation.column` (which a wire relation does only under FULL,
  and a self-write relation always does); pin with a selfwrite_test step on a
  default-identity table: a projection-only self-write update leaves an
  unrelated-column subscription silent and reuses the paginated total.
