# specs/

Per-feature contracts for cosmo. Each spec defines the **type surface** and
**query/API semantics** for one capability; the runtime and CLI are implemented
against these. The type layer (`src/types/`) already encodes every written spec
not marked **not built** below, pinned by `tests/type-tests.ts`.

These were ported (compacted) from the original design repo. Two reading rules:

- **Non-goals are product decisions.** A rejected shape ("no cascade", "no
  standalone `take`/`skip` offset mode") binds the implementation — don't build
  it.
- **"Runtime:" notes are implementation obligations** — behavior the type layer
  can't express that the query builder / CLI must provide.

## Specs

| Spec                                                       | Covers                                                                                                                                                                                                                                                                                                                                            |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`pagination.md`](pagination.md)                           | cursor pagination on `findMany` (`cursor`/`take`/`skip`), `CursorPaginatedResult`, the `UniqueWhere` helper.                                                                                                                                                                                                                                      |
| [`views.md`](views.md)                                     | `View`/`MaterializedView` brands, read-only client surface, matview `$refresh`.                                                                                                                                                                                                                                                                   |
| [`partitions.md`](partitions.md)                           | `PartitionKey` tag; opt-in `pruned: true` strict mode requiring the partition key in `where`.                                                                                                                                                                                                                                                     |
| [`mutations.md`](mutations.md)                             | singular/bulk mutation split, count-returning bulk forms, opt-in `stream: true` → `MutationStream`.                                                                                                                                                                                                                                               |
| [`unique.md`](unique.md)                                   | `Unique<T>` with group-labeled compound uniques, exactly-one-selector `UniqueWhere`, unique-keyed `connect`.                                                                                                                                                                                                                                      |
| [`mutation-payloads.md`](mutation-payloads.md)             | `ScalarList` update ops (`push`/`remove`/`set`), shape-driven JSON `patch` (`jsonb_set`).                                                                                                                                                                                                                                                         |
| [`scalars.md`](scalars.md)                                 | `Decimal`/`UUID`/`Bytes`/`Interval`/`Time` families, the add-a-scalar-family recipe, `Numeric<bigint>`.                                                                                                                                                                                                                                           |
| [`enums.md`](enums.md)                                     | `Enum<T>` for native Postgres enums; identity-only, member-typed filtering.                                                                                                                                                                                                                                                                       |
| [`transactions.md`](transactions.md)                       | `TransactionOptions` (isolation/read-only/deferrable, `statementTimeout`/`lockTimeout`, `signal`), tuple-typed batch form, `$savepoint`, callback-form `retry`.                                                                                                                                                                                   |
| [`aggregates.md`](aggregates.md)                           | relation `_count` in `include`/`select` and as a `where` filter (`Comments: { _count: { gte: 3 } }`), `having` restricted to `by` columns, precise result nullability.                                                                                                                                                                            |
| [`soft-delete.md`](soft-delete.md)                         | `DeletedAt<T>`, default exclusion + `withDeleted`/`onlyDeleted`, soft-by-default `delete` + `force`, `restore`.                                                                                                                                                                                                                                   |
| [`i18n.md`](i18n.md)                                       | shadow `${Table}I18n` tables via `I18nTable`, typed `lang` with fallback-chain reads, lang-scoped writes, `$translations`.                                                                                                                                                                                                                        |
| [`postgis.md`](postgis.md)                                 | `Geometry`/`Geography` with typed GeoJSON carriers, SRID checking, per-family operator sets, distance-only `orderBy`.                                                                                                                                                                                                                             |
| [`ranges.md`](ranges.md)                                   | six named range taggers over one `RangeTag`, bounds-object carrier, native operator roster.                                                                                                                                                                                                                                                       |
| [`full-text-search.md`](full-text-search.md)               | `TsVector<Model, Weights>` with compile-checked source keys, websearch-only `search.query`, rank-based `orderBy`.                                                                                                                                                                                                                                 |
| [`custom-columns.md`](custom-columns.md)                   | `Custom<T, Args>` app resolvers (batched, blocked in where/orderBy) and `CustomSql<T, Args>` expressions, `CustomConfig` registry.                                                                                                                                                                                                                |
| [`polymorphic-relations.md`](polymorphic-relations.md)     | `BelongsTo` discriminator (`DiscKey`/`DiscMap`); `Result` rebuilds rows as discriminated unions.                                                                                                                                                                                                                                                  |
| [`metadata.md`](metadata.md)                               | the value-level schema: the `CosmoMetadata` artifact `generate` emits and `createClient` consumes; version + source-hash drift defense.                                                                                                                                                                                                           |
| [`cli.md`](cli.md)                                         | the `pull` (DB → base interfaces) / `generate` (models → metadata) split, split-file round-trip, `cosmo.json`, subscription setup.                                                                                                                                                                                                                |
| [`decorated-classes.md`](decorated-classes.md)             | `generate --classes`: framework-neutral shape classes (unwrapped carriers, optional relations) for GraphQL/NestJS sharing.                                                                                                                                                                                                                        |
| [`query-compilation.md`](query-compilation.md)             | the single-statement contract: LATERAL+jsonb reads, CTE-chain mutations, enumerated exceptions, dependency footprints.                                                                                                                                                                                                                            |
| [`subscriptions.md`](subscriptions.md)                     | live queries by invalidation + re-query over the fork's transaction events: layered matching, throttle walker, emit contract.                                                                                                                                                                                                                     |
| [`subscription-index.md`](subscription-index.md)           | subscriptions.md internals v2: the per-table predicate trie (adaptive discriminants, exact recheck) and shared refresh executions.                                                                                                                                                                                                                |
| [`subscription-membership.md`](subscription-membership.md) | dynamic parent-key conjuncts on include tables (all hops, polymorphic arms, i18n shadows), cap + warn, running-floor race rule.                                                                                                                                                                                                                   |
| [`subscription-selfwrite.md`](subscription-selfwrite.md)   | self-write fast path: mutation-chain row images routed at commit through the same trie/matcher, buffered per transaction, watched-only.                                                                                                                                                                                                           |
| [`statement-cache.md`](statement-cache.md)                 | compile once per query shape: `ctx.value` placeholders + extraction paths, shape-bit key, per-client LRU, shadow-mode equivalence proof.                                                                                                                                                                                                          |
| [`class-statics.md`](class-statics.md)                     | custom-column config as class statics: emitted `cosmoModel`, `defineCustom` typing, `customFrom` assembling `CustomConfig` with checks.                                                                                                                                                                                                           |
| [`durable-slots.md`](durable-slots.md)                     | opt-in named replication slot: at-least-once delivery, the consumer's promise as the ack, reset only when the slot was recreated, `--drop-slot`.                                                                                                                                                                                                  |
| [`client-lifecycle.md`](client-lifecycle.md)               | `client.$disconnect()` — end what cosmo created, keep a durable slot, never the caller's instance; one `error` per replication outage.                                                                                                                                                                                                            |
| [`migrations.md`](migrations.md)                           | `cosmo migrate`: hand-written SQL files applied in order with a checksummed ledger, per-file transactions, `status`/`new`/`baseline`, then `pull`.                                                                                                                                                                                                |
| [`errors.md`](errors.md)                                   | typed errors: `DatabaseError` subclasses per SQLSTATE class with model vocabulary (unique, FK, not-null, check, exclusion, concurrency, data), `NotFoundError`; the pass-through rule.                                                                                                                                                            |
| [`observability.md`](observability.md)                     | the read-only `onQuery` hook, `toSQL()` on every lazy query, `$metrics()` counters for statements, cache and the live engine.                                                                                                                                                                                                                     |
| [`extensible-scalars.md`](extensible-scalars.md)           | `Opaque<PgType, T>` pass-through for types with no family (text by default, typed `scalars` codecs), pgvector `Vector<Dims>` with distance filters/ordering and a runtime dimension check.                                                                                                                                                        |
| [`raw-sql.md`](raw-sql.md)                                 | `where.$sql` / `orderBy.$sql` fragment builders with qualified column refs (cache bypass, table-level footprint), `model.$raw(source, query)` typed reads over a hand-written `SELECT`.                                                                                                                                                           |
| [`timestamps-versions.md`](timestamps-versions.md)         | `UpdatedAt<Date>` / `Version<number>`: cosmo-owned columns written on every create and update-kind mutation, `ifVersion` optimistic locking on the singular verbs, `VersionConflictError`.                                                                                                                                                        |
| [`streaming-reads.md`](streaming-reads.md)                 | `findMany({ stream: true \| { chunk } })`: the same statement through the driver's server-side cursor, an async iterable of decoded rows with `toSQL()`, exclusive with pages and `subscribe`.                                                                                                                                                    |
| [`generated-columns.md`](generated-columns.md)             | `Generated<T>`: a column the database computes — read, filtered and sorted like any other, refused by every write payload and by the compiler.                                                                                                                                                                                                    |
| [`hidden-columns.md`](hidden-columns.md)                   | `Hidden<T>`: a column out of every default projection, reachable by naming it in `select`; rejected on primary keys and already-opt-in columns.                                                                                                                                                                                                   |
| [`relay.md`](relay.md)                                     | narrow `FOR TABLE` publication reconciled from metadata; `cosmo relay`, one durable slot per database fanned out over WebSocket to relay-mode clients that hold no slot (both landed).                                                                                                                                                            |
| [`relay-matching.md`](relay-matching.md)                   | the trie in the relay: self-describing registrations on the wire, one match per database, stale marks instead of rows; opt-in per client, rows mode for membership tables (landed).                                                                                                                                                               |
| [`relay-membership.md`](relay-membership.md)               | dynamic key sets upstream: `eqDyn` beside the static conjuncts, the floor registered with them, and the exposure window as a second kind of mark (landed).                                                                                                                                                                                        |
| [`relay-ha.md`](relay-ha.md)                               | a pair of relays taking turns on one slot: `--ha`, the slot itself as the lock, a standby that refuses upgrades, a stall frame and a fence, clients with a list of relay URLs (landed).                                                                                                                                                           |
| [`cancellation.md`](cancellation.md)                       | `signal?: AbortSignal` on every query shape: no round trip once aborted, the driver's `CancelRequest` in flight, the signal's `reason` as the rejection, streams and subscriptions included.                                                                                                                                                      |
| [`validators.md`](validators.md)                           | `createValidators(metadata)`: Standard Schema v1 validators for create/update payloads derived from the artifact — PG-exact value checks, JSON coercion, update ops, nested writes.                                                                                                                                                               |
| [`seeding.md`](seeding.md)                                 | `cosmo seed`: one module run against a client the command builds from the config — `defineSeed` typing, `options` for models that need them, no implicit transaction.                                                                                                                                                                             |
| [`read-replicas.md`](read-replicas.md)                     | `connection: { primary, replicas }`: round-robin reads, `$primary`, the commit-LSN barrier a live refresh proves before reading a standby, connection-level failover.                                                                                                                                                                             |
| [`row-locking.md`](row-locking.md)                         | `lock` on `findOne` / `findMany` inside a transaction (`for update` / `share`, `skipLocked` / `nowait`, root-only clause); the claim form of the bulk verbs (`limit` / `orderBy` / `lock`).                                                                                                                                                       |
| [`read-cache.md`](read-cache.md)                           | `cache: { reads: { ttl, models } }`: non-live read results held per client and evicted by the same marks the live trie produces — opt-in per model, doubt clears the store, TTL only a ceiling (landed).                                                                                                                                          |
| [`column-refs.md`](column-refs.md)                         | `{ $ref: 'path' }` / `$outer` / `$root` column references as operands: typed paths through to-one hops, correlated filters, update data, `having`, order operands (**built**, five stages: `$ref` in `where`, the `$outer` / `$root` scope chain, `_count` operands and `having`, update data, the structured families and order operands — B99). |
| [`relation-aggregates.md`](relation-aggregates.md)         | `_avg` / `_sum` / `_min` / `_max` of a list relation's column as a `where` filter beside `_count` (operator object + rows clause, owner-row references) and as an `orderBy` key (**built** 2026-09-26, B102), and projected in `select`/`include` (**built** 2026-09-27, B103).                                                                   |

Cut by decision (not omission): first-class **revisions** ("Revision is just a
table" is the supported modeling — see `tests/models.ts`) and **RLS/session
context**.

## Notes for the runtime

Carried over from the pre-implementation audit (2026-07) — structural facts the
build must plan around:

- **The value-level schema is generated metadata** (settled 2026-07, was open
  decision 1). Models are `interface`s; every runtime-critical fact
  (table/column names, relation join metadata, PK/FK/unique groups, enum
  members, SRIDs, range flavors, TsVector sources, partition keys, soft-delete
  column, i18n wiring) rides branded tags that erase at compile time —
  `cosmo generate` extracts them into the `CosmoMetadata` artifact
  (`metadata.md`) that `createClient` consumes; the value-level inputs are that
  artifact plus `CustomConfig`. The previously unconsumed `base`/`unwrapped`
  slots in `ModelsCombined` are the codegen surface, filled by `generate`.
- **`QueryPromise` is lazy-dispatch by contract**: construction must not
  execute; dispatch happens on first `.then` or on `$transaction` adoption
  (`src/types/results.ts`). The tuple-typed `$transaction` batch form depends on
  this.
- **Re-validate `Subscription.patch`ed queries at runtime.** `patch`'s
  `Omit<Query, …>` over union-carrying query types likely collapses the
  mutually-exclusive never-blocks (e.g. `withDeleted` + `onlyDeleted` together
  could slip through the types) — now an explicit obligation in
  `subscriptions.md`.
- `Scalar` includes `null` — load-bearing (nullable scalar selection), guarded
  in `tests/type-tests.ts`; do not "fix".
- Live queries ride on the postgres.js fork's `sql.subscribe('transaction')`
  (see `../postgres` FORK.md and its `specs/transaction-events.md`, normative
  for `subscriptions.md`); per-row subscribe events are disabled there. The
  fork's durable (named) slots are the transport behind `durable-slots.md`.

## Settled decisions (2026-07 interview)

The former "Open decisions" are closed; `plans/implementation-plan.md` carries
the milestone roadmap:

1. **Schema source** → codegen: `pull` emits base interfaces from the DB,
   `generate` extracts the metadata artifact from the final interfaces
   (`cli.md`, `metadata.md`). Nothing else executes without it — the metadata
   pipeline is implementation step one.
2. **`subscriptions.md`** is written; the read path implements against it
   (surfaces land findMany/findOne/count → paginate/cursor → groupBy/aggregate).
3. **Introspection SQL gaps** (unique constraints/indexes, generated columns,
   replica identity) are obligations of `pull` in `cli.md`.
4. **Backend only** (2026-09-13). cosmo runs where the database connection lives
   — Node, Deno, Bun, workerd — and nowhere else. No browser build, no
   UI-framework bindings (`useLiveQuery`, Svelte / Vue stores): a `Subscription`
   is an emitter of full results, and how an application turns that into a UI
   update is the application's concern. `relay.md`'s "no browser consumers"
   non-goal is the same decision seen from the transport.

## Writing a new spec

1. State the tag(s)/type(s) added and where they slot in the `src/types/` module
   map (see `CLAUDE.md`).
2. Show the model-author's syntax, then the client surface it enables, with
   typed examples.
3. Include a `deno check`-verified snippet proving the types behave; pin it in
   `tests/type-tests.ts` when it lands.
4. Note interactions with other specs and any "Runtime:" obligations.
