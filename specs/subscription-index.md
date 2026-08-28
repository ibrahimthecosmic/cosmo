# Subscription index — the predicate trie and shared refreshes

## Overview

Internals-v2 for `specs/subscriptions.md`: the registration index becomes a
**per-table discrimination trie** over extracted equality predicates, and
refreshes are **shared across subscriptions whose queries answer with the same
statement** (identical queries, or queries differing only in scalar/custom
projection). The observable contract of `subscriptions.md` — emit events,
per-subscription throttle windows, invalidation fan-out — is unchanged; what
changes is cost: candidate matching per change drops from O(registrations on
the table) to O(trie paths touched), and N same-shape subscriptions execute one
statement per refresh instead of N.

Two invariants bound everything here:

1. **Never under-invalidate** (inherited): the trie is a pre-filter that must
   yield a superset of the v1 matcher's candidates; the v1 matcher then re-runs
   on that subset, so the final fan-out is byte-identical to v1.
2. **No result caching**: sharing means one *execution* fanned out at refresh
   time — no rows are retained between refreshes, no member ever reads another
   member's emitted objects. The IVM non-goal of `subscriptions.md` stands.

## The trie

### Structure

One trie per table key (`schema.table`), owned by the LiveEngine, replacing the
flat `table → Map<id, TableReg>`:

```
TableTrie {
  regs: Map<id, TableReg>          // source of truth, feeds rebuilds + truncate
  discriminants: string[]          // DB column names, ordered (see below)
  root: TrieNode
}
TrieNode {
  members: Set<id>                 // regs that discriminate no further below here
  branches: Map<canonKey, TrieNode>  // canonKey from footprint.ts#normalizeEq
  wildcard?: TrieNode              // regs with no equality conjunct on this column
}
```

- **Discriminant order is runtime-adaptive**: the columns appearing in the
  table's registered equality predicates, ordered by descending registration
  count, ties broken by column name ascending (determinism). Any registration
  change (register / swap / unregister) rebuilds the table's trie outright —
  registrations are few and rebuilds are O(regs × discriminants × values).
- **Insertion**: a registration walks the discriminant list; at a column it has
  an equality conjunct on, it descends into one branch per normalized key (an
  `in` fans out to several branches — membership is duplicated, which is fine);
  at a column it doesn't constrain, it descends the wildcard. It stores its id
  at the node reached after its **deepest** constrained column — never chaining
  trailing wildcards. A registration with `eq: null` sits in `root.members`.
  If a registration somehow carries two conjuncts on one column, their key sets
  intersect (conjunction — sound).
- The trie holds ids only. `TableReg` (columns read-set + eq conjuncts) stays
  as-is and stays authoritative.

### Routing a change

For one wire change, per trie level (column `c`), compute the **candidate key
set** — the branch keys the changed row might live under:

- **insert**: `{normalizeEq(new[c])}`; the value missing/undefined or
  non-canonicalizable ⇒ **all** (every branch + wildcard).
- **delete**: the delivered row is the old image; `c` visible (identity column,
  or FULL) ⇒ `{normalizeEq(row[c])}`, else **all**.
- **update**: `{normalizeEq(new[c])} ∪ {normalizeEq(old[c])}` where the old
  side follows `matcher.ts#oldValue` visibility; either side unknown ⇒ **all**.

Descend: collect `members` at every node visited; at each level follow the
candidate-key branches that exist plus the wildcard; **all** ⇒ every child.
This is a per-column union of the two row images, so it over-approximates the
v1 "new side matches ∨ old side matches" conjunction test (a mixed-side path
can survive routing) — which is why the routed subset is then passed through
the unchanged `matchChange` (level-2 read-set filtering and the exact per-side
level-3 check) before any subscription is marked stale. Trie ⊇ v1 candidates
is the proof obligation; matchChange restores exactness.

Bypasses (return all regs, letting `matchChange` handle warning/degrading):

- table has no `TableInfo` (out-of-artifact, i18n shadow tables);
- replica-identity drift (artifact FULL, stream not — same detection as
  `matchChange`; the identity/drift computation is shared, not duplicated);
- `truncate` (all regs of every listed relation, straight from `trie.regs`).

The consumer path stays awaitless and SQL-free: routing is pure map walks.

## Shared refreshes

### The share group

Every live subscription joins a **share group** keyed by:

```
(model key, surface kind, canonical(query minus select/omit/subscribe))
```

with one carve-out: when a member's `select`/`omit` references anything other
than the model's scalar and custom props (i.e. relation keys inside a
projection), its projection is folded verbatim into the key — such members
share only with byte-identical queries. `count`/`aggregate`/`groupBy` queries
have no free projection, so their whole query lands in the key: they share
exactly (tier 1). `findOne`/list/cursor members whose projections touch only
scalars/customs share across differing projections (tier 2).

`canonical()` is a total, deterministic serialization: object keys sorted,
arrays in order, `Date` → tagged ISO string, `BigInt`/`Uint8Array` tagged,
`undefined` entries skipped. A value it cannot serialize deterministically
(functions/symbols — unreachable from the typed surface) makes the
subscription **unshareable**: a group of one, never a wrong group.

Membership follows the query: `start()` joins, `patch()`/page navigation
re-keys (leave + join), `destroy()` leaves. Groups exist per client
(`LiveContext`), die when empty.

### The superset statement

A group executes one query per refresh: the shared base query with the
projection widened to the **union of member projections** —

- select-mode groups (no `include` can coexist with `select`): the union of
  the members' selected scalar/custom props;
- omit-mode / projectionless groups (identical `include` is part of the key):
  the intersection of the members' omit sets (empty ⇒ no omit);
- any projectionless member ⇒ no projection at all.

Deterministic compilation (`query-compilation.md`) is the enabler: every
member compiling the same superset query produces the identical statement and
an identical decode plan, so any member's compile can be executed and any
member's plan can decode the raw rows.

### Execution flow

When the walker grants a member a refresh (window expiry, initial run,
`reload()`, page move — all of them):

1. The refreshing member (the **leader**) collects **riders**: every other
   group member that is currently stale with an open window and not already
   mid-refresh. Joining a ride atomically clears the rider's window and flags
   it running (engine bookkeeping identical to its own refresh); fresh members
   and members already refreshing are skipped — a subscription only ever emits
   because it was stale.
2. The leader compiles the superset query and executes it **once** (one
   concurrency-cap slot).
3. Each rider gets a `structuredClone` of the raw rows (cloned before any
   finish runs — finishes may mutate); the leader uses the raw rows directly.
   Every participant then runs its **own** finish on its own copy with its own
   plan (compiled from the same superset query): decode, custom resolvers,
   per-surface state (pagination counts, cursors), then **projection** — the
   payload is narrowed to the member's own prop set (member-selected
   scalars/customs plus every include-derived prop; identity for tier-1
   members) — then its `data` emit with its own settled flag.
4. Failure of the shared execution emits `error` on the leader and every
   rider; all of them reschedule their own windows (retry by construction,
   per member). A member invalidated mid-ride reschedules its own window
   afterwards (the `rerun` semantics of `live.ts`, applied to riders too).
   A member destroyed mid-ride is skipped at emit, like a destroyed leader.

Per-subscription throttles are honored, not merged: sharing is opportunistic
coalescing at the moment a refresh was going to run anyway. Two members with
different windows share only when both happen to be stale when one fires.

### What sharing deliberately does not do

- **No cross-shape sharing**: different `where`/`orderBy`/`take`/`cursor`/
  `page`/`by`/aggregate shapes are different questions — different groups.
- **No emit-object sharing**: riders decode from clones; no two members ever
  hold references into the same result graph.
- **No retained rows**: a group holds queries and member ids, never data.

## Decisions

| Decision            | Choice                                                   | Why                                                                                     |
| ------------------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Trie exactness      | Route ⊇ v1, then re-run matchChange on the subset        | Fan-out stays byte-identical to v1; the trie needs no proof beyond "superset".          |
| Discriminant order  | Adaptive: frequency desc, name asc; rebuild on change    | Order affects cost only, never correctness; observed workload beats static guesses.     |
| Early membership    | Store at deepest constrained column                      | No trailing-wildcard chains; members collected on the way down.                          |
| Update routing      | Per-column union of both images                          | Over-approximates either-side-matches; exact recheck restores precision.                 |
| Share key           | Query minus scalar/custom projection; else verbatim      | Row selection identity is what makes one execution answer many subscriptions.           |
| Superset projection | Union select / intersection omit                         | Every member's props ride one statement; extras stripped per member at emit.            |
| Fan-out mechanics   | Riders clone raw, run own finish + plan                  | Per-member surface state and resolver runs with zero cross-member aliasing.             |
| Scheduling          | Opportunistic ride-along, per-sub windows kept           | Honors per-subscription throttle contract; no group-level cadence.                      |
| Unserializable keys | Unshareable (group of one)                               | A wrong group could cross-talk results; a lonely group only loses an optimization.      |

## Edge cases

- **Two identical subscriptions** (the v1 edge case): now one execution per
  coalesced refresh, two emits. Supersedes the "independent registrations and
  refreshes" bullet of `subscriptions.md`.
- **Custom resolvers under tier-2**: the superset selects the union of custom
  props, so a member may compute a custom it didn't select; the value is
  stripped by its projection. Resolver cost stays per-member-per-emit
  (`custom-columns.md`), with the union as the upper bound of *which* customs
  run.
- **Cursor members**: cursors/`hasNext`/`hasPrev` are per-member finish state;
  after navigation the cursor value re-keys the group, so only same-anchor
  windows share.
- **Initial runs racing**: a subscription created while its twin's initial
  refresh is already in flight runs its own initial statement (riders must be
  stale-with-open-window; an in-flight run is not joinable). Same behavior as
  v1.
- **Drift / unknown tables**: trie bypass keeps them level-1 exactly as v1.
- **`in` fan-out**: one registration under several branches; routing may reach
  it through any of them; the id-set dedupes.

## Interactions

- **`subscriptions.md`**: the outer contract; this spec replaces its
  registration-index internals and its identical-queries edge case.
- **`query-compilation.md`**: deterministic statements are what make "same
  query" ⇒ "same statement + same plan" — the foundation of sharing.
- **`custom-columns.md`**: per-emit resolver cost now has the tier-2 union
  caveat above.
- **`pagination.md`**: pagination/cursor state is computed per member in its
  own finish; navigation re-keys.

## Runtime notes

- No type-layer changes: sharing and the trie are invisible to the typed
  surface.
- Modules: `src/client/trie.ts` (structure + routing), `src/client/share.ts`
  (canonicalization, groups, superset construction, projection); `live.ts`
  gains ride bookkeeping (`beginRide`/`endRide`); `subscription.ts` threads
  the query through `compile(ctx, query)` and drives the ride in `refresh`.
- Acceptance: existing `live_test.ts` invalidation matrix passes unchanged
  (exactness); new steps pin — routing through multi-column discriminants and
  wildcard paths, adaptive-order rebuild, one-statement-per-window for twin
  subscriptions (driver debug hook), tier-2 superset + per-member projection,
  shared-failure retry per member, patch/navigation re-keying, destroy
  mid-group. Coverage gate unchanged: 100% line+branch on `src/client/`.
