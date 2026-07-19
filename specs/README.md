# specs/

Per-feature contracts for cosmo. Each spec defines the **type surface** and
**query/API semantics** for one capability; the runtime and CLI are implemented
against these. The type layer (`src/types/`) already encodes every written spec,
pinned by `tests/type-tests.ts`.

These were ported (compacted) from the original design repo. Two reading rules:

- **Non-goals are product decisions.** A rejected shape ("no cascade", "no
  standalone `take`/`skip` offset mode") binds the implementation — don't build
  it.
- **"Runtime:" notes are implementation obligations** — behavior the type layer
  can't express that the query builder / CLI must provide.

## Specs

| Spec                                                   | Covers                                                                                                                             |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| [`pagination.md`](pagination.md)                       | cursor pagination on `findMany` (`cursor`/`take`/`skip`), `CursorPaginatedResult`, the `UniqueWhere` helper.                       |
| [`views.md`](views.md)                                 | `View`/`MaterializedView` brands, read-only client surface, matview `$refresh`.                                                    |
| [`partitions.md`](partitions.md)                       | `PartitionKey` tag; opt-in `pruned: true` strict mode requiring the partition key in `where`.                                      |
| [`mutations.md`](mutations.md)                         | singular/bulk mutation split, count-returning bulk forms, opt-in `stream: true` → `MutationStream`.                                |
| [`unique.md`](unique.md)                               | `Unique<T>` with group-labeled compound uniques, exactly-one-selector `UniqueWhere`, unique-keyed `connect`.                       |
| [`mutation-payloads.md`](mutation-payloads.md)         | `ScalarList` update ops (`push`/`remove`/`set`), shape-driven JSON `patch` (`jsonb_set`).                                          |
| [`scalars.md`](scalars.md)                             | `Decimal`/`UUID`/`Bytes`/`Interval`/`Time` families, the add-a-scalar-family recipe, `Numeric<bigint>`.                            |
| [`enums.md`](enums.md)                                 | `Enum<T>` for native Postgres enums; identity-only, member-typed filtering.                                                        |
| [`transactions.md`](transactions.md)                   | `TransactionOptions` (isolation/read-only/deferrable), tuple-typed batch form, `$savepoint`.                                       |
| [`aggregates.md`](aggregates.md)                       | relation `_count` in `include`/`select`, `having` restricted to `by` columns, precise result nullability.                          |
| [`soft-delete.md`](soft-delete.md)                     | `DeletedAt<T>`, default exclusion + `withDeleted`/`onlyDeleted`, soft-by-default `delete` + `force`, `restore`.                    |
| [`i18n.md`](i18n.md)                                   | shadow `${Table}I18n` tables via `I18nTable`, typed `lang` with fallback-chain reads, lang-scoped writes, `$translations`.         |
| [`postgis.md`](postgis.md)                             | `Geometry`/`Geography` with typed GeoJSON carriers, SRID checking, per-family operator sets, distance-only `orderBy`.              |
| [`ranges.md`](ranges.md)                               | six named range taggers over one `RangeTag`, bounds-object carrier, native operator roster.                                        |
| [`full-text-search.md`](full-text-search.md)           | `TsVector<Model, Weights>` with compile-checked source keys, websearch-only `search.query`, rank-based `orderBy`.                  |
| [`custom-columns.md`](custom-columns.md)               | `Custom<T, Args>` app resolvers (batched, blocked in where/orderBy) and `CustomSql<T, Args>` expressions, `CustomConfig` registry. |
| [`polymorphic-relations.md`](polymorphic-relations.md) | `BelongsTo` discriminator (`DiscKey`/`DiscMap`); `Result` rebuilds rows as discriminated unions.                                   |

## To be written

| Spec               | What it must define                                                                                                                                                                                                                                                         |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `subscriptions.md` | the read-side live-query contract: what `subscribe: true` returns per operation, `Subscription` semantics (initial emit, re-query, resolver-bearing queries), what the transport must honor. Until then, earlier specs reference the existing `Subscription` typings as-is. |

Cut by decision (not omission): first-class **revisions** ("Revision is just a
table" is the supported modeling — see `tests/models.ts`) and **RLS/session
context**.

## Notes for the runtime

Carried over from the pre-implementation audit (2026-07) — structural facts the
build must plan around:

- **There is no value-level schema.** Models are `interface`s; every
  runtime-critical fact (table/column names, relation join metadata, PK/FK/
  unique groups, enum members, SRIDs, range flavors, TsVector sources, partition
  keys, soft-delete column, i18n wiring) rides branded tags that erase at
  compile time. The only value-level input is `CustomConfig`. The runtime cannot
  execute anything without either **codegen from the interfaces** or a **runtime
  schema DSL** — see Open decisions below. The unconsumed `base`/`unwrapped`
  slots in `ModelsCombined` (the client types read only `withRelations`) are the
  natural codegen surface.
- **`QueryPromise` is lazy-dispatch by contract**: construction must not
  execute; dispatch happens on first `.then` or on `$transaction` adoption
  (`src/types/results.ts`). The tuple-typed `$transaction` batch form depends on
  this.
- **Re-validate `Subscription.patch`ed queries at runtime.** `patch`'s
  `Omit<Query, …>` over union-carrying query types likely collapses the
  mutually-exclusive never-blocks (e.g. `withDeleted` + `onlyDeleted` together
  could slip through the types).
- `Scalar` includes `null` — load-bearing (nullable scalar selection), guarded
  in `tests/type-tests.ts`; do not "fix".
- Live queries ride on the postgres.js fork's `sql.subscribe('transaction')`
  (see `../postgres` FORK.md); per-row subscribe events are disabled there.

## Open decisions (settle before the affected code)

1. **Schema source** — codegen from the interfaces vs. a runtime schema DSL
   (feeding `base`/`unwrapped`). Nothing else can execute without this; the
   schema layer is implementation step one.
2. **Write `subscriptions.md` before the read path?** `findMany`/`groupBy` with
   `subscribe: true` return the reactive surface; its initial-emit and re-query
   semantics are the one unwritten contract.
3. **Introspection SQL gaps** (`src/cli/introspect.ts`, inherited from the
   playground): extracts no unique constraints/indexes — yet `unique.md` is
   central to the model layer (`UniqueWhere`, `connect`) — and doesn't flag
   generated columns (`pg_attribute.attgenerated`), needed to emit stored
   `TsVector` columns correctly.

## Writing a new spec

1. State the tag(s)/type(s) added and where they slot in the `src/types/` module
   map (see `CLAUDE.md`).
2. Show the model-author's syntax, then the client surface it enables, with
   typed examples.
3. Include a `flow check`-verified snippet proving the types behave; pin it in
   `tests/type-tests.ts` when it lands.
4. Note interactions with other specs and any "Runtime:" obligations.
