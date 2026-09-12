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

## Feature gaps (assessment 2026-09-12, vs Prisma / Drizzle)

Second pass, after the 2026-09-05 list (B11–B21) landed in full. Found by
reading the specs' non-goals, `docs/from-prisma.md`, `src/types/query.ts` /
`inputs.ts` and the guides against what Prisma and Drizzle ship. Each item below
was checked absent in the type layer **and** absent from every spec's non-goals,
so none re-opens a decision. Checked and found present (not gaps): `distinct`,
multi-schema `pull`, compound keys, `generate --check`, `migrate --dry-run`,
defaulted columns optional on `create` (`Auto`), driver options through a
caller-supplied `Sql`. Checked and found decided: bulk and nested `upsert`,
`maxWait` / whole-transaction timeout, aggregates over relation columns,
`$connect` / health checks, `$raw` with `subscribe`.

### B37 — Row locking: `lock` on reads inside a transaction

- **What a user hits:** the claim-a-job pattern
  (`SELECT … FOR UPDATE SKIP LOCKED`) and read-then-write consistency
  (`FOR UPDATE` / `FOR SHARE`, `NOWAIT`) have no spelling; the only way is
  `$execute`, which loses the typed result and the include tree. Drizzle ships
  `.for('update', { skipLocked })`; Prisma users write raw SQL for it. Nothing
  in `transactions.md` or `query-compilation.md` rules it out.
- **Candidate fix:**
  `lock?: { mode: 'update' | 'no key update' | 'share' | 'key share'; skipLocked?: boolean; nowait?: boolean }`
  on `FindOneQuery` / `FindManyQuery` (`src/types/query.ts`), accepted only on a
  `TransactionClient` — a lock outside a transaction is released at statement
  end, so the plain client rejects it at the type level the way `stream` +
  `subscribe` is rejected. Compiles to `FOR <mode> OF <root alias>` on the outer
  statement: includes are `LEFT JOIN LATERAL` subqueries and Postgres refuses
  `FOR UPDATE` on the nullable side of an outer join, so the clause names the
  root only; `distinct` and `subscribe` are exclusive with it. The claim form
  for bulk mutations (`updateMany({ where, limit, lock })` →
  `WHERE pk IN (SELECT pk … ORDER BY … LIMIT n FOR UPDATE SKIP LOCKED)`) is the
  second half — Prisma 6 added `limit` on `updateMany` / `deleteMany` without
  the lock, which is the less useful half. Own spec (`specs/row-locking.md`); a
  live query never locks.

### B38 — Filtering by a relation's count

- **What a user hits:** "posts with at least three comments" has no `where`
  spelling. `some` / `every` / `none` (`src/types/inputs.ts`) test existence;
  `_count` exists only in `select` / `include` and `orderBy`. The escape is a
  `$sql` predicate with a hand-written correlated subquery, which also widens
  the live footprint to the whole child table. Prisma cannot do it either;
  Drizzle does it with a subquery.
- **Candidate fix:** `Comments: { _count: { gte: 3 }, where? }` inside a
  relation filter, compiled as
  `(SELECT count(*) FROM comments c WHERE c.post_id = root.id AND <where>) >= 3`
  — the same correlated shape `some` already emits with `EXISTS`. The inner
  `where` is the filtered count `_count` in `include` already accepts.
  Footprint: a child-table predicate, which the membership machinery already
  handles for `some` / `none`. `specs/aggregates.md` gains the operator and its
  live-query rule.

### B39 — Two missing guides: testing, and typing app code

- **What a user hits:** no guide covers testing an application that uses cosmo —
  the transaction-per-test pattern (`$transaction()` manual form, `$rollback` at
  the end, so no commit ever reaches the live engine), fixtures through
  `cosmo seed`, a scratch database per suite the way `tests/integration/` does
  it, or asserting SQL with `toSQL()` instead of a database. Nor does one show
  how to type app code around queries: `Result`, `CreatePayload`, `Where` are
  exported (`src/types/results.ts`, `inputs.ts`) and `CreatePayload` appears
  once (`docs/validators.md`), but a component prop typed as "the row
  `findMany({ include })` returns" — Prisma's `PostGetPayload`, Drizzle's
  `$inferSelect` — is demonstrated nowhere.
- **Candidate fix:** `docs/testing.md` and `docs/typing.md` (or one section in
  `from-prisma.md` for the payload types), snippets checked against
  `examples/blog/` by `deno task check:docs` like every other guide.

### B40 — Comments from the database as JSDoc

- **What a user hits:** `COMMENT ON TABLE` / `COMMENT ON COLUMN` is where teams
  document a schema; `pull` already reads both (`obj_description` /
  `col_description` in `src/cli/introspect.ts`,
  `IntrospectedColumn.description`) and then drops them — the emitted base
  interfaces carry no doc comments, so hover in an editor shows only the tag.
- **Candidate fix:** render `description` as a `/** … */` block above the
  interface and each property in `src/cli/emit.ts` (and on `--classes` output),
  escaped for `*/`. A changed comment shows up in the re-pull diff like any
  other change and never reaches the metadata artifact or `sourceHash`. Small.

### B41 — `groupBy` offset pagination

- **What a user hits:** a `groupBy` over a high-cardinality key (per-author
  totals) returns every group; Prisma's `groupBy` takes `take` / `skip`.
  `GroupByQuery` (`src/types/query.ts`) has `orderBy` and `having` but no `page`
  / `pageSize`; `pagination.md` rules out cursors on `groupBy`, not the offset
  spelling.
- **Candidate fix:** `page` / `pageSize` on `GroupByQuery` with the `findMany`
  rule (`orderBy` required to paginate), `LIMIT` / `OFFSET` after `HAVING`. Low
  value; listed because it is the one Prisma `groupBy` knob missing.

Needs a decision, not buildable as written: **live-query framework bindings** (a
`useLiveQuery` for React, a store for Svelte / Vue). A `Subscription` is an
emitter of full results (`docs/live-queries.md`), enough to write a hook in ten
lines, but shipping one means a second package, an SSR story and a position on
B29 (deltas) — ask before building.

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
  bounded replay buffer, per-connection table filtering). **Its fork half is
  done**: `subscribe_tables` and `subscribe_raw` shipped in fork **3.8.0**
  (issues [#4][relay-tables] / [#5][relay-raw], pinned here 2026-09-12) and
  **3.8.1** made the predicate form a per-change question, which the relay's
  moving watch-set union needs as much as B36 did, so step 2 waits only on a
  deployment that needs it — one that passes ~10 live-query instances per
  database, needs serverless consumers, or must keep `REPLICATION` off app
  roles. Step 3 (matching inside the relay) stays future work in that spec.

[relay-tables]: https://github.com/ibrahimthecosmic/postgres/issues/4
[relay-raw]: https://github.com/ibrahimthecosmic/postgres/issues/5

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

Suggested order: the B22 relay waits for a deployment that needs it, and B28–B30
need a product decision before anything can be built — nothing here is buildable
today. Landed 2026-09-12: **B36** (direct-mode `subscribe_tables` — cosmo
narrows its own replication connection to the trie's table set, so a change to
an unwatched table is dropped before its row is parsed; `specs/subscriptions.md`
"Transport filtering". The candidate fix's hazard was real and was confirmed by
probe: the fork took a relation's verdict when pgoutput announced it and
remembered it, so a table registered later could never be decoded again on that
connection — silent staleness. Rather than reconnect on every widen, the fork
now asks a _predicate_ per change and remembers only the array form's verdict,
which is what its own README already promised ("change what you watch at
runtime"); fixed as `43737f1` / **v3.8.1**), **B21** (read replicas —
`connection: { primary, replicas }`, round-robin reads, `client.$primary` for
read-your-writes, connection-level failover with a cooldown park, and the
commit-LSN barrier a live refresh proves before it will read a standby;
`specs/read-replicas.md`, `docs/read-replicas.md`, `src/client/replicas.ts`. The
failover discriminator is `syscall`, not the driver's `CONNECTION_*` codes — a
host that is down raises a raw Node socket error, which a probe caught and the
first draft would have missed), **B35** (a query cancelled while parked in a
`begin` / `reserve` scope's local queue stalled that scope forever — reproduced
from a cursor inside the scope, which is all it takes to park the connection in
`full`; fixed in the fork as `8f173fe` and released as **v3.8.0** with the
relay's two subscribe options, no cosmo code change,
[issues #3–#5][fork-issues]), and with it the fork half of the relay. Landed
2026-09-10: B16 (payload validators — `createValidators` over the metadata
artifact, Standard Schema v1, no codegen and no Zod dependency;
`specs/validators.md`, `docs/validators.md`), B33 (the fork's `query.cancel()`
returns the CancelRequest's promise, release v3.7.4, and cosmo swallows it in
`execute.ts`) — which opened B34. Landed 2026-09-11: B20 (`cosmo seed` — a
module run against a client the command builds from `cosmo.json`, `defineSeed`
typing, no implicit transaction; `specs/seeding.md`, `docs/seeding.md` — plus
Bun and Cloudflare Workers coverage: the example and `cosmo seed` run on Bun
unchanged, the unit suite runs there too as a CI job, and a workerd smoke worker
in `tests/workers/` bundles `src/mod.ts` for the `workerd` condition and
executes it over the fork's `cf/` build. The backlog's "unit suite on Workers"
was ruled out with cause — `tests/unit/util.ts` imports the driver's `types.js`
**by path**, bypassing the export map, so the suite cannot exercise the `cf/`
build at all), B34 (a query cancelled while its connection was still handshaking
stranded that connection — a lost pool slot per occurrence and a hung
`sql.end()`; upstream behaviour, fixed in the fork as `27ff466` / **v3.7.5** and
pinned here, no cosmo code change), which in turn recorded B35 — landed a day
later, above. Landed 2026-09-09: B19 (transaction retry / `SET LOCAL`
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

[fork-issues]: https://github.com/ibrahimthecosmic/postgres/issues?q=is%3Aissue+is%3Aclosed
