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

Closed 2026-09-12: **B5** (private-repo installs). The distribution story is
decided — cosmo stays private, so the two public options (a public repository,
an npm publish) are out, and a consumer needing git access to the repo is a
property of the distribution rather than a defect. The third option, a prebuilt
`dist/` on a release branch, was **measured and dropped**: B5's premise was
wrong. It read pnpm's git clone as a consequence of the `prepare` script ("no
codeload tarball"), but a probe against pnpm 11.5.2 shows the determinant is
public vs private, not `prepare` and not the kind of ref:

- The **private** repo on a branch with `dist/` committed and no `prepare` still
  resolved to `git+https://…` — a clone. Removing `prepare` moved nothing.
- The **public** driver fork resolved to
  `https://codeload.github.com/…/tar.gz/<sha>` — a tarball — on a tag _and_ on a
  branch ref, **despite having its own `prepare`**, which pnpm simply runs after
  extracting.

So while cosmo is private the codeload path is unreachable whatever the package
looks like: pnpm does not send credentials to that URL, and git is the only
fetch it can authenticate. A release branch would therefore buy no credential
simplification at all — only the install-time `tsc` (a cold install measured
21.2 s with the build, 9.2 s from a prebuilt branch) and one of the three
`pnpm-workspace.yaml` lines consumers add. The other two are the driver fork's,
not cosmo's: it is a git-hosted subdependency that builds on install, so
`blockExoticSubdeps: false` and `allowBuilds: postgres: true` stay regardless.
Not worth a release process that commits build output per tag and can go stale;
reopen if cold-install time ever matters. Also verified in the same probe: a
token over HTTPS (three `insteadOf` rewrites, no SSH key) installs the private
repo on a developer machine exactly as it does in CI — the credential
requirement is a token _or_ a key, not a key, and the README now says why the
clone happens.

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

Closed 2026-09-13 without code: **B41** (`groupBy` offset pagination) was filed
in error — the assessment read `GroupByQuery` as lacking `page` / `pageSize`,
but the type inherits both through `AggregateFields` (only `orderBy` is omitted
and re-added), `agg.ts` renders `limit` / `offset` after `having` in the plain
and the live form, and unit, e2e (`read_test` "grouped paging", the live
`groupBy` page) and type pins already cover it. The one gap was documentation:
the Prisma guide's pagination section now shows the `groupBy` page form beside
`findMany`'s.

Landed 2026-09-12: **B39** (two guides — `docs/typing.md`: the rule that
everything handed to the client or crossing a relation is typed through
`ClientModel<Models, K>`, then `Result` / `CreatePayload` / `UpdatePayload` /
`Where` / `OrderBy` / `Select` / `FindManyQuery` and the three client types;
`docs/testing.md`: a scratch database per suite via `cosmo migrate --no-pull`,
the seed module run in-process as the fixture, a manual transaction per test
rolled back in `finally`, savepoints around expected errors, factories over
`CreatePayload`, `toSQL()` against an unreachable URL; the testing guide's
blocks were also run as a real `node --test` file against Postgres), **B40**
(database comments as JSDoc — `pull` renders `COMMENT ON TABLE / COLUMN / TYPE`
as `/** … */` above the base interface, the property and the enum alias, `*/`
escaped; `generate --classes` re-emits every JSDoc the checker sees on the entry
file's interfaces onto the class and its fields, the database comments inherited
through `extends` and the user's own alike, through a `docs` side channel of the
extraction that never touches the artifact or `sourceHash`; `specs/cli.md`
"pull" step 4, `decorated-classes.md`), **B38** (relation `_count` in `where` —
`Comments: { _count: { gte: 3, where?, withDeleted? } }` or a plain number,
compiled as the `some` join geometry with `count(*)` in place of `exists` and
compared through the `having` compiler's number roster; the footprint and the
live matcher needed nothing new, as predicted: the subquery reads the counted
table through the same scope machinery, and a live e2e shows membership moving
when the counted table changes; `specs/aggregates.md`, the Prisma guide),
**B37** (row locking — `lock` on `findOne` / `findMany`, typed onto a
transaction's clients through an `InTx` parameter on `BaseClient`, compiled as a
root-only `for <mode> of "t0"` after the limits; and the claim form of
`updateMany` / `deleteMany`: `limit` + `orderBy` + `lock` on the sel CTE, always
`for update` when bounded; `specs/row-locking.md`, the Transactions guide.
Probed against Postgres rather than assumed: `for update` inside the snapshot
CTE, after `limit … offset`, beside `left join lateral` includes and through the
driver's cursor all execute; `nowait` raises 55P03, so it is
`LockTimeoutError`).

Decided against 2026-09-13: **live-query framework bindings** — cosmo is
backend-only (`specs/README.md` "Settled decisions" 4); a `Subscription` is an
emitter the application adapts to its own UI transport.

Cut by decision, not gaps (users will still ask): RLS / session context,
`findFirst` / `*OrThrow`, `$extends` / middleware, generated migrations, a split
relation-load strategy.

## Subscription efficiency (assessment 2026-09-05)

Ordered by where the cost goes. Items marked **spec-neutral** fit the current
contracts; the last group needs a product decision because it touches the "the
index holds no rows" non-goal of `subscriptions.md`.

### B22 — Transport scales per process: the relay (closed 2026-09-14, all three steps)

- **What a user hit:** every client instance held its own slot — N app instances
  were N logical decoders; nothing serverless could subscribe; every app role
  needed `REPLICATION`.
- **Step 1 (2026-09-06):** `subscription-setup` reconciles a `FOR TABLE`
  publication from the metadata artifact (`publish_via_partition_root` on), and
  the runtime checks membership at transport start (`specs/relay.md` "Step 1").
- **Step 2 (2026-09-14):** `cosmo relay` — one durable slot per database, the
  stream decoded once (fork `subscribe_raw` + a `subscribe_tables` predicate
  over the union of the connections' watch sets), fanned out over WebSocket to
  relay-mode clients (`subscribe.relay: { url, token }`), which hold no slot and
  need no `REPLICATION`. Bounded replay buffer keyed by the commit record's end
  LSN, per-connection table filtering with a `watching` acknowledgement, a
  position watermark, `reset` on a recreated slot, a per-connection backlog cap,
  `/healthz` + `/metrics`, a bearer token. Fork **3.8.2** added
  `TransactionInfo.end` and `SubscriptionHandle.position` for it. Details and
  the build-time deviations: `specs/relay.md`; the guide: `docs/relay.md`;
  `plans/implementation-state.md` "The relay".
- **Step 3 (2026-09-14):** matching in the relay — `subscribe.relay.matching`
  registers each subscription's footprint, the relay runs one trie per table for
  the whole database and sends stale marks (ids + neutrality + keyed rows)
  instead of rows, deduplicated so N instances of one query cost one match.
  Opt-in and negotiated, so `tx` mode is untouched for everyone else. The relay
  runs the client's own `TableTrie`/`matchChange` and canonicalizes with the
  client's own `parseValue` + `normalizeEq` on the driver's parser table —
  parity by construction, probed per family. Tables carrying dynamic membership
  conjuncts ride "rows mode" and are matched in-process, so opting in costs no
  include precision. `specs/relay-matching.md`, `docs/relay.md`,
  `plans/implementation-state.md` "Relay matching".

### B30 — Invalidation-backed read cache (closed 2026-09-14)

Built as `specs/read-cache.md`. `cache: { reads: { ttl, models } }` holds a
non-live read's raw rows per client and evicts the entry the moment a mark
touches it — Prisma Accelerate's paid feature, on machinery cosmo already owned.

The four product decisions the item was parked on, taken the same day the build
landed (the spec's table carries the reasoning):

- **Opt-in per model** under a client default, on the existing `cache` option
  beside the statement cache's `statements` / `shadow`.
- **In-process, per client, bounded LRU.** A shared store stays future work, and
  the blocker is admission rather than the adapter: one instance's pre-commit
  rows written back after another evicted them stay stale for a full TTL with no
  mark left to evict them. LSN-stamped entries and evictions would fix it.
- **A hit is never knowingly stale.** Marks evict immediately, doubt refuses
  admission, an outage or reset clears the store, and `ttl` is only the ceiling
  on what invalidation could not prove.
- **It needs a transport**, and configuring it opens one with the client.

Three things the build settled differently, all recorded as _built_ paragraphs
in the spec: admission is enforced by **ordering** (the footprint registers
before the statement dispatches; any mark while it runs refuses it) rather than
by a snapshot on the wire, which keeps a cached read running _exactly_ the
statement an uncached one runs — probed, including includes; a cacheable read
**runs on the primary**, because the standby barrier is keyed to a mark's LSN
and an admission has none; and "requires a transport" **cannot be a config
error**, since `subscribe` is optional and defaulted — instead a stream that
cannot be established empties the store, warns once, and leaves reads uncached.

Suggested order: nothing is open. What remains is named in the specs' own
future-work sections, and **v0.5.0 and v0.6.0 closed most of what was there** —
relay HA, the persistent replay buffer (closed rather than deferred), the
Prometheus exposition, the kick endpoint, the step-down endpoint, and membership
in the relay. Still open: `relay.md` (browser consumers, which need a per-user
authorization story cosmo does not have), `relay-ha.md` (a warm mirror standby,
failback and leadership preference, three or more relays), `relay-matching.md`
(relay-side coalescing, registration compression, cross-app share groups),
`relay-membership.md` (suppressing exposure marks with an unacknowledged hint,
membership for relation filters and aggregates, a cross-app key-set union) and
`read-cache.md` (a shared store — blocked on an admission rule, not an adapter —
a relay-hosted cache, stale-while-revalidate, byte-accounted bounds). Nothing
there is load-bearing; the ones worth measuring first are the two compression
items, and the honest gap outside all of them is that the repo has **no
benchmark suite** — every performance claim in the specs is an argument, not a
number. Landed 2026-09-13: **B28** (keyed refresh — when every mark behind a
refresh is an update to a root row the last result held, and none of the changed
columns decide which rows the page holds or where they sit, the refresh re-reads
those rows alone and splices them into the rows it kept. The footprint gained a
_placement_ region for this: `count`'s columns plus the ordering's, so an order
column is count-neutral but not placement-neutral. The retained rows are the one
place the live machinery keeps rows — a member's own, read by nothing else,
bounded by `subscribe.keyedRefreshCap` (default 1000, `0` disables). A keyed
refresh deliberately never observes its snapshot (a partial read proves nothing
about the rest) and never shares. `specs/subscriptions.md` "Keyed refresh",
`docs/live-queries.md`, `$metrics().live.keyed`. Found by building it: a
self-write ships whole images, but replication delivers the same transaction
moments later and a refresh answers every pending mark — so on a table without a
complete identity that second copy still forces the full statement, and the path
is in practice a FULL-identity feature), **B29** (delta emissions — the two row
surfaces emit a `delta` beside every `data`: `{ added, changed, removed }`, rows
for the first two and primary keys for the third, with the same settled flag.
Opt-in by listener, so a consumer that never asks pays one boolean per emit;
what is retained is one key and one payload hash per row, never rows, which is
what keeps the "index holds no rows" non-goal intact. Live list statements now
project the primary key whether or not the caller selected it — injected under
the plan's internals and stripped after resolvers, as the cursor surface always
did — so the key never depends on the projection. A suppressed `data` reports no
delta and moves no baseline; navigation reads as a swap. Surfaces with no row
membership (`findOne`, `count`, `aggregate`, `groupBy`) carry no event at all,
and neither does a model with no primary key: the delta key is
`PrimaryKeyWhere<Model>`, which is `never` there. `specs/subscriptions.md`
"Delta emissions", `docs/live-queries.md`. Probed rather than assumed: threading
the key type through the surfaces made `SubscriptionData` an excessively deep
instantiation on the cursor branch, so the extractor now guards each branch on a
member only that surface has). Landed 2026-09-12: **B36** (direct-mode
`subscribe_tables` — cosmo narrows its own replication connection to the trie's
table set, so a change to an unwatched table is dropped before its row is
parsed; `specs/subscriptions.md` "Transport filtering". The candidate fix's
hazard was real and was confirmed by probe: the fork took a relation's verdict
when pgoutput announced it and remembered it, so a table registered later could
never be decoded again on that connection — silent staleness. Rather than
reconnect on every widen, the fork now asks a _predicate_ per change and
remembers only the array form's verdict, which is what its own README already
promised ("change what you watch at runtime"); fixed as `43737f1` / **v3.8.1**),
**B21** (read replicas — `connection: { primary, replicas }`, round-robin reads,
`client.$primary` for read-your-writes, connection-level failover with a
cooldown park, and the commit-LSN barrier a live refresh proves before it will
read a standby; `specs/read-replicas.md`, `docs/read-replicas.md`,
`src/client/replicas.ts`. The failover discriminator is `syscall`, not the
driver's `CONNECTION_*` codes — a host that is down raises a raw Node socket
error, which a probe caught and the first draft would have missed), **B35** (a
query cancelled while parked in a `begin` / `reserve` scope's local queue
stalled that scope forever — reproduced from a cursor inside the scope, which is
all it takes to park the connection in `full`; fixed in the fork as `8f173fe`
and released as **v3.8.0** with the relay's two subscribe options, no cosmo code
change, [issues #3–#5][fork-issues]), and with it the fork half of the relay.
Landed 2026-09-10: B16 (payload validators — `createValidators` over the
metadata artifact, Standard Schema v1, no codegen and no Zod dependency;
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
