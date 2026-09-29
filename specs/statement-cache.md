# Statement cache — compile once per query shape

## Overview

Every cosmo operation compiles its query object into one SQL statement on every
call. Compilation is deterministic per **shape** — the same query with different
values yields the same SQL text with only parameter values varying
(`query-compilation.md`, pinned e2e) — so the driver's prepared-statement cache
already spares Postgres the re-plan. The application side still pays the walk:
building the fragment tree for a three-level `findMany` costs ~620µs and a
singular `update` ~170µs on the development machine, of which the driver's own
serialization is ~65µs. Live queries pay it on every refresh (the share group's
superset compiles per execution), busy servers pay it per request.

This spec makes the compile a **per-shape** cost: the compiler runs once for a
shape, its output is kept as statement text plus a **value extraction list**
(how to read each parameter from a query object of that shape) plus the decode
plan and live-query byproducts, and later queries of the same shape execute by
extraction alone. The invariant is exact equivalence: for any query, the cached
path must produce the statement text, parameter list, and plan a fresh compile
would.

## Goals

- A cache hit executes a read or mutation with **no compiler work** beyond
  computing the shape key and extracting values: O(size of the query object),
  never O(size of the SQL).
- **Bit-identical output**: text, parameters (values and order), decode plan,
  footprint and membership sources equal a fresh compile's for every query.
- Every surface participates: `findOne`/`findMany` (offset and cursor),
  `count`/`aggregate`/`groupBy`, all mutation verbs, `$translations`, and the
  live compiles (`compileFindOne`, `compileLiveList`, `compileLiveCursor`,
  `compileGroupByLive`) including the share group's superset.
- Bounded memory: an LRU per client with a configurable entry cap; off switch.
- The cache is invisible: no public API beyond the knob; misses behave exactly
  as today.

## Non-goals

- **No result caching** and no plan-level (Postgres) tuning — the driver's
  prepared statements remain the server-side cache.
- **No cross-client sharing.** Keys embed the artifact identity anyway; a
  process with several clients keeps several caches.
- **No caching through a CustomSql expression that is not `pure`.** A
  `CustomSql` expression is user code that builds a fragment per call; its text
  may depend on its args in ways the shape key cannot see. Queries that reach
  such a column bypass the cache (compile as today). The opt-in "pure
  expression" declaration this bullet deferred is **built** (B96,
  `custom-columns.md` "Pure expressions"): `pure: true` hands the builder its
  args as parameters recorded at their query paths, and the compile is kept.
- **No change to SQL text.** Cached and fresh statements are the same
  statements; the existing SQL pins stay valid.

## Approach

### Values and shape

Every interpolated query value passes through one compiler primitive,
`ctx.value(path, value)`, where `path` is the value's location in the query
object (`['where', 'posts', 'some', 'title', 'contains']`) — the compiler knows
it at every site because it reaches values by walking the query. Outside cache
mode the primitive returns the value and the fragment embeds it as today. In
**recording** mode it returns a `Placeholder` (a fragment-level sentinel the
driver serializes as the next `$n` parameter) and appends `path` to the
compile's extraction list; the compile's rendered text then carries `$1…$n` in
extraction order.

Not every value is a parameter. Some are **shape bits** — they select SQL text
rather than fill a parameter — and the shape key must carry them:

| Shape bit                                                                                                        | Why it is text, not a parameter                            |
| ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Object structure: present keys, nesting, arrays' presence                                                        | Chooses which conjuncts, laterals and CTEs exist           |
| `undefined` entries                                                                                              | Skipped everywhere (`Object.entries` + `undefined` guards) |
| Nullness of a where shorthand / `eq: null`                                                                       | Compiles to `is null`                                      |
| `isNull: true/false`                                                                                             | `is null` / `is not null`                                  |
| `orderBy` directions and `nulls`                                                                                 | Spliced with `sql.unsafe`                                  |
| `distinct` prop list                                                                                             | `distinct on (…)` expression list                          |
| `take` sign; `skip`/`page` being zero or absent                                                                  | Reversal, presence of `offset`                             |
| Boolean flags: `withDeleted`, `onlyDeleted`, `force`, `skipDuplicates`, `stream`, `continueOnError`, `pruned`    | Branch selection                                           |
| `lang` presence (not its value)                                                                                  | The fallback chain's CASE arms                             |
| Mutation payload op keys (`increment`, `push`, `patch` object structure, relation op keys, `connect.where` keys) | Choose the CTE shape                                       |
| JSON `patch` paths, `path` arrays in JSON filters                                                                | Spliced as text paths                                      |
| Custom column args (resolver `args`)                                                                             | Not SQL, but part of the decode plan; kept in the key      |

Everything else — comparison operands, `in` lists (already one text parameter
via `arrayLiteral`), range and geo literals, payload scalars, `lang`'s value,
`pageSize`, `take`'s magnitude, `skip`, cursor values, aggregate `having`
operands — is a **value**.

The **shape key** is the canonical serialization (`share.ts#canonical`'s rules
for leaves and `undefined` entries, but object keys in **insertion order** — the
compiler emits conjuncts in that order, so key order is shape) of the query with
every value leaf replaced by a marker — its type class, and for numbers the sign
/ zero / one classes the compiler's reversal and offset decisions read —
prefixed by the operation (`user.findMany`, `post.update`,
`article.$translations`, `live:list`, …) and, for live compiles, the surface
kind. Two queries with the same key compile to the same text: that is the
theorem the acceptance suite tests, not an assumption.

The runtime computes it in two stages, because which leaves are values is known
only after a compile: a _structure key_ (every leaf masked) selects a bucket,
and each entry in the bucket carries the value paths its compile recorded; the
query's shape key against those paths must equal the entry's. Whatever the
compiler read without binding is therefore literal in the key — an unbound value
site fragments the cache but can never produce a wrong hit.

### The cache

Per client: `Map<key, Entry>` in LRU order, capped (default **512** entries,
`createClient({ cache: { statements } })`; `false` disables). An entry holds the
statement text, the extraction list, the decode plan (immutable — plans are
never mutated after compile), `reversed`/`fetch` style byproducts, and for live
compiles the footprint the registration reads and the membership key sources
(they are shape-derived). Mutations additionally keep `checks`, `images` and the
`cap`.

Execution on a hit: extract values along the recorded paths (a missing path is
impossible for a same-key query; `undefined` where a value is expected is a
contract violation and throws), then dispatch `sql.unsafe(text, values)` on the
scope's connection with the driver's normal type inference — the same inference
`handleValue` applies to interpolated values, so serialization is identical
(explicit casts already ride the text wherever inference would fall short).

Execution on a miss: compile in recording mode, render once to text + extraction
list, store, then execute through the same `sql.unsafe` path — so hits and
misses run the same code after compilation and cannot diverge.

Entries are keyed under the client's artifact and custom config identity; a
client never sees another's entries. `patch()`/navigation on a live query
re-keys like any other compile.

### Bounded by bytes, prepared on second use (B158)

A request-shaped workload — a filter UI, a GraphQL layer — makes a new shape per
distinct `OR` width, nesting or key set. Measured on one connection at 4,000
distinct shapes: the 512-entry LRU held ~350 MB of client heap (~600 KB per
heavy entry — a count bounds entries, not what they hold), and every dispatch
prepared a named statement, which the driver's per-connection map and the server
both keep for the connection's life: 4,003 prepared statements, 132 MB of
backend memory, multiplied by the pool size.

- **Bytes.** Each entry carries an estimate (`cache.ts#entryBytes`, calibrated
  on V8 against a full cache of heavy entries): its value-tree nodes (an object
  and a Map each, the dominant term), keys, text, and extraction paths. The LRU
  evicts until both the count and `cache.maxBytes` (default 64 MiB) hold; an
  entry past the bound alone is compiled, run and not kept (a bypass). The same
  4,000 shapes now hold 86 MB of heap, flat.
- **Prepared on second use, within a budget.** A shape's first dispatch runs
  unprepared — an unnamed statement on the extended protocol, which the server
  forgets at the next one. From its second use it prepares, as before, while the
  client has prepared fewer than `cache.preparedShapes` (default 512) distinct
  shapes; past the budget, new shapes stay unprepared. The same workload: 42
  prepared statements, 4 MB of backend memory. An application with a steady set
  of shapes sees one extra parse per shape.
- **What stays unbounded.** A compile the cache bypasses (`$sql`, a non-`pure`
  `CustomSql`) and a client with the cache off dispatch as a tagged fragment
  does — prepared by the driver's default. Request-shaped traffic through them
  takes `?prepare=false` (`deployment.md` "Taking request JSON").

Evicting the server's statements when an entry leaves the LRU (a `DEALLOCATE`
hook in the fork) would bound the rest; it was not needed once one-off shapes
stopped preparing.

### Correctness proof obligations

1. **Shape-completeness**: every compiler decision that changes SQL text is a
   function of the shape key. Proven by the differential suite below, and
   guarded structurally: `ctx.value` is the only way a query value reaches a
   fragment (a lint rule / grep gate over `sql\`${` sites in the compiler
   directories forbids raw value interpolation).
2. **Extraction fidelity**: the values extracted for a hit are exactly the
   values the compiler would have interpolated, in order. Proven by the
   differential suite; structurally, extraction paths are recorded at the
   interpolation site, so they cannot drift from the compiler's traversal.
3. **Plan immutability**: a cached decode plan is shared by every hit;
   `runCustoms` and the live surfaces must not mutate plans (they mutate rows).
   Guarded by freezing plans in the cache (dev assertion) and by the
   differential suite comparing plans structurally.

### Differential ("shadow") mode

`createClient({ cache: { statements, shadow: true } })` compiles **both** ways
on every hit — the cached extraction and a fresh compile — and throws
`CosmoError` on any difference in text, parameter list, plan, footprint, images
or membership sources, naming the operation and the first differing position.
The e2e suites run once with shadow mode on (a `COSMO_SHADOW_CACHE=1` switch in
the harness), which turns every existing test into a cache-equivalence test.
Shadow mode is the acceptance mechanism, kept in the runtime for users to turn
on in staging.

### Knobs

`createClient({ cache: { statements?: number | false, maxBytes?: number, preparedShapes?: number, shadow?: boolean } })`
— defaults `512`, 64 MiB, `512` and `false`.

## Decisions

| Decision                 | Choice                                            | Why                                                                                     |
| ------------------------ | ------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Cache unit               | (operation, shape key) → text + extraction + plan | Values are the only per-call variation once shape bits are in the key.                  |
| Value primitive          | `ctx.value(path, value)` at every site            | Paths recorded where the compiler already knows them; no mirror walker to keep in sync. |
| Execution on hit         | `sql.unsafe(text, values)`                        | Same driver inference and serialization as interpolated values; no second code path.    |
| Miss executes like a hit | Compile → text → `sql.unsafe`                     | One execution path; the compile is only ever a producer of cache entries.               |
| CustomSql                | Bypass, unless `pure` (B96)                       | User-built fragments have no shape contract; `pure` is the author's promise of one.     |
| `$sql` / `$raw`          | Bypass                                            | The same: a fragment builder is user code per call (`raw-sql.md`).                      |
| Key canonicalization     | `share.ts#canonical` leaf rules, insertion order  | Total and deterministic; key order is the compiler's traversal order, so it is shape.   |
| Arrays                   | Values (one text parameter)                       | `arrayLiteral` already renders them as a single `$n::type[]`; length is not shape.      |
| Proof                    | Shadow mode over the whole e2e suite              | Turns the existing corpus into thousands of equivalence checks at zero authoring cost.  |
| Eviction                 | LRU, 512 entries and 64 MiB by estimate           | Shapes are few per application; the caps guard request-shaped key generation (B158).    |
| Prepare                  | From a shape's second use, 512 shapes a client    | The driver and the server keep a prepared statement for the connection's life (B158).   |
| Plans                    | Shared, frozen                                    | Plans are read-only after compile today; freezing makes the assumption checkable.       |

## Edge cases

- **`in: []`** — the marker distinguishes the empty list (a `false` conjunct or
  an empty array literal, whichever the compiler emits) from a non-empty one.
- **`null` inside `in`** — inside the array literal text, a value.
- **Batch `$transaction` adoption** — the adopted query dispatches on the
  transaction's connection: extraction is connection-independent; only the
  `sql.unsafe` target changes.
- **Live compiles**: the registration compile (with footprint) and the refresh
  compile (superset, no footprint) are different operations and different keys;
  both cache. A superset query is itself a query object with a shape.
- **Self-write images** (M8): `Ctx.selfWrite`'s watched-table set is part of the
  mutation's key (it changes which image columns exist) — encoded as the sorted
  list of written tables that were watched. The cap is a parameter already.
- **Key collision by structure but not by type** (`where: { id: 1 }` vs
  `where: { id: 'a' }`): same key, same text (`$1`), the driver infers the
  parameter type per value — which is also what happens today.
- **A value whose JS type changes serialization** (`Date` vs ISO string for a
  timestamp): same text; inference handles each as today. Bigint vs number for
  an int8 column: both serialize to digits.
- **JSON values**: a `json` column's value is a parameter (serialized via the
  driver's json type) — but a JSON _filter path_ is a shape bit; the canonical
  form distinguishes the two by position.
- **`lang`**: value; its presence a shape bit (fallback-chain arms).
- **`stream`** (`streaming-reads.md`): not shape — stripped before the compile,
  so the array and streaming forms of one query share an entry.
- **`signal`** (`cancellation.md`): not shape — the key walk skips it at the top
  level, so signalled and unsignalled queries of one shape share an entry. It
  cannot be treated as an ordinary value either: an `AbortSignal`'s interface
  members are enumerable on the prototype, so the walk would find functions
  there and the query would have no canonical form at all (every such query a
  fresh compile, counted as a bypass).
- **Cache full**: evict least recently used; a miss is just a compile.
- **`shadow: true` mismatch**: throws before executing anything — a wrong cache
  entry must never reach the database.

## Out of scope

- ~~Caching CustomSql-bearing queries (opt-in purity declaration later)~~ —
  built 2026-09-25 (B96, `pure: true`).
- Cross-process or persistent caches.
- Pre-warming.

## Runtime notes

- Naming in the runtime: `ctx.value(path, value)` is `param(ctx, path, value)`
  in `context.ts`, with an optional `transform` (`params` for a composite such
  as `offset`, `constant` for shape constants, `langParam`/`markLang` for the
  resolved lang and its extra shape markers); the raw-interpolation gate is
  `tests/unit/param_gate_test.ts` (type-checker based, not a grep).
- Modules: `context.ts` (`param`, recording state), `where.ts` / `compile.ts` /
  `agg.ts` / `mutate.ts` / `payload.ts` (every value site through `ctx.value`
  with its path), a new `cache.ts` (shape key, LRU, entry shape, shadow
  compare), `execute.ts` / `model-client.ts` / `subscription.ts` (dispatch
  through the cache), `mod.ts` (`cache` option). No type-layer changes.
- Build order for M9: (1) `ctx.value` at every site with a grep gate that no raw
  value interpolation remains in the compiler directories; (2) recording mode +
  text rendering + extraction, shadow mode; (3) the LRU and the dispatch switch;
  (4) run the whole e2e corpus under `COSMO_SHADOW_CACHE=1` — zero mismatches is
  the acceptance bar; (5) a unit microbenchmark pinning that a hit costs less
  than 10% of a miss for the three-level `findMany`.
- Acceptance: shadow-mode e2e pass over every existing suite; unit: shape-key
  canonicalization (markers, `undefined`, order-independence), extraction order
  equals interpolation order on a nested where, LRU eviction, `false` disables,
  CustomSql bypass, the mutation key includes watched tables; e2e: a live
  subscription's refreshes hit the cache after the first (statement text
  identical, compile counter unchanged — a debug hook on the compiler). Coverage
  gate unchanged.
