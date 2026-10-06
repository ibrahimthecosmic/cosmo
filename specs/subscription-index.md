# Subscription index — the predicate trie and shared refreshes

## Overview

Internals-v2 for `specs/subscriptions.md`: the registration index becomes a
**per-table discrimination trie** over extracted equality predicates, and
refreshes are **shared across subscriptions whose queries answer with the same
statement** (identical queries, or queries differing only in scalar/custom
projection). The observable contract of `subscriptions.md` — emit events,
per-subscription throttle windows, invalidation fan-out — is unchanged; what
changes is cost: candidate matching per change drops from O(registrations on the
table) to O(trie paths touched), and N same-shape subscriptions execute one
statement per refresh instead of N.

Two invariants bound everything here:

1. **Never under-invalidate** (inherited): the trie is a pre-filter that must
   yield a superset of the v1 matcher's candidates; the v1 matcher then re-runs
   on that subset, so the final fan-out is byte-identical to v1.
2. **No result caching**: sharing means one _execution_ fanned out at refresh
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
  trailing wildcards. A registration with `eq: null` sits in `root.members`. If
  a registration somehow carries two conjuncts on one column, their key sets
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
- **update**: `{normalizeEq(new[c])} ∪ {normalizeEq(old[c])}` where the old side
  follows `matcher.ts#oldValue` visibility; either side unknown ⇒ **all**.

Descend: collect `members` at every node visited; at each level follow the
candidate-key branches that exist plus the wildcard; **all** ⇒ every child. This
is a per-column union of the two row images, so it over-approximates the v1 "new
side matches ∨ old side matches" conjunction test (a mixed-side path can survive
routing) — which is why the routed subset is then passed through the unchanged
`matchChange` (level-2 read-set filtering and the exact per-side level-3 check)
before any subscription is marked stale. Trie ⊇ v1 candidates is the proof
obligation; matchChange restores exactness.

Bypasses (return all regs, letting `matchChange` handle warning/degrading):

- table has no `TableInfo` (out-of-artifact, i18n shadow tables);
- replica-identity drift (artifact FULL, stream not — same detection as
  `matchChange`; the identity/drift computation is shared, not duplicated);
- `truncate` (all regs of every listed relation, straight from `trie.regs`).

The consumer path stays awaitless and SQL-free: routing is pure map walks.

### Canonical keys (B106, built 2026-09-27)

A level-3 key has one job: two values Postgres `=` calls equal must get the same
key. Unequal values may share a key, which only over-invalidates. The first
version keyed by decode family, so the `string` family was `s:${value}` (byte
equality). The differential probe of 2026-09-27 (a live
`findMany({ where: { col: param } })`, then an insert Postgres calls equal)
found seven column kinds where that fails, and each one is permanent staleness
for live queries and the read cache:

| Column                                 | Query value                 | What Postgres stores / streams      |
| -------------------------------------- | --------------------------- | ----------------------------------- |
| `char(4)`                              | `'ab'`                      | `'ab  '` (bpchar pads)              |
| text with a nondeterministic collation | `'Ab'`                      | `'aB'`                              |
| `time`                                 | `'12:00'`, `'12:00:00.000'` | `'12:00:00'`                        |
| `timetz`                               | `'12:00+00'`                | `'12:00:00+00'`                     |
| `real`                                 | `0.1000000001`, `16777217`  | `0.1`, `1.6777216e+07`              |
| `uuid`                                 | unhyphenated, `{…}`         | canonical text                      |
| `timestamp` (no tz), host not UTC      | a `Date`                    | parsed as host-local (`scalars.md`) |

**The rule: a query value's key is the key of the text Postgres would print for
the stored value it equals.** The wire side, both the replication image and a
result row's join key, is already Postgres's own output text, so `normalizeEq`
over a wire value is unchanged. Only the query-value side is rendered. That is
what keeps an old relay compatible: the relay canonicalizes wire values with its
own `normalizeEq`, whose output does not move, and an app's registration keys
now simply agree with it more often. No wire field and no negotiation is needed.
The rendering lives in `footprint.ts#queryEqKey`, keyed on `ColumnMeta.pgType`
(which the relay's `WireColumnMeta` already ships) with a domain resolved to its
base type through the artifact's `enums` record. Only `extractEquality`,
`extractLiveEquality` and `propagate` call it; the trie, `matchChange` and
membership extraction keep calling `normalizeEq`, which is unchanged. A pin
`propagate` carries onto a far column renders that column's own keys, and a far
column with none (`real`, or a different `character(n)` width that no longer
agrees) is simply not pinned. Membership keys are doubt for a nondeterministic
or naive join column: the join pairs rows whose texts differ, or keys depend on
the parsing host.

| `pgType`                                      | Query-value rendering                                                                                                                                                                                                                                                    | Doubt (no pin)                                                                                                                                                                                                                                                                  |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `character(n)`                                | strip trailing spaces, then right-pad with spaces to `n`. A value longer than `n` after stripping keys as-is: no stored value can equal it.                                                                                                                              | bare `bpchar` (it streams unpadded text with trailing spaces kept but compares without them, so the wire side would need changing too)                                                                                                                                          |
| `time [(p)] without time zone`                | parse `^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?$` (hour ≤ 24, and `24` only as `24:00:00`), render `HH:MM:SS` plus `.` and the fraction with trailing zeros trimmed when non-zero: Postgres's output in every `DateStyle` (probed on `SQL, DMY`, `German`, `ISO`) | anything else Postgres also accepts (`'1200'`, `'12:00 PM'`, `allballs`, 7+ fraction digits, which Postgres rounds)                                                                                                                                                             |
| `time [(p)] with time zone`                   | the same, plus an offset `Z` or `±HH[[:]MM[[:]SS]]`, rendered as Postgres does: `+00`, `+05:30`, `+00:00:30` (probed). Equality needs the same zone: `'12:00+00' = '14:00+02'` is false, so the offset is part of the key.                                               | as for `time`                                                                                                                                                                                                                                                                   |
| `uuid`                                        | drop `{`/`}` and every `-`, require 32 hex digits, lowercase, re-hyphenate 8-4-4-4-12                                                                                                                                                                                    | not 32 hex digits after stripping                                                                                                                                                                                                                                               |
| `real`                                        | none                                                                                                                                                                                                                                                                     | always. A query `number` reaches Postgres as its shortest decimal and is rounded to float4 there. `Math.fround` agrees except on exact float4 midpoints, where the two roundings can split, and float4 equality is too rare in a live `where` to earn a rule with a hole in it. |
| `timestamp [(p)] without time zone`           | none                                                                                                                                                                                                                                                                     | always: the stream parses it through the instance's parsers, which may be host-local (`scalars.md` "Naive timestamps"), while the query value is UTC wall clock                                                                                                                 |
| any column with `ColumnMeta.nondeterministic` | none                                                                                                                                                                                                                                                                     | always: `=` under the collation is not an equality of any text form                                                                                                                                                                                                             |

Families not in the table keep today's keys. The probe showed varchar, text,
numeric, int, int8, float8 (-0 included), bool, enum, domains over those, `date`
and `timestamptz` agreeing, and citext never pins (it maps to `opaque`).

**Nondeterministic collations need a new column fact.** `pull` reads
`pg_attribute.attcollation` joined to `pg_collation.collisdeterministic`
(probed: a column's own `COLLATE` and a domain's collation both surface there;
the database default collation is always deterministic) and records
`nondeterministic: true` in the pull cache. `generate` carries it into the
artifact's `ColumnMeta`, so a new cosmo reports the old artifact as stale on
`generate --check`. `$verify()` (B78) gains a drift row, `SchemaDifference` kind
`'collation'`: a column nondeterministic in the database but not in the
artifact. An old artifact keeps pinning such a column until it is regenerated,
and verify is where that surfaces.

Pins: a unit table in `footprint_test.ts` (every row above, both sides), and an
e2e `canonical_test.ts` that replays the differential. It runs one live query
and one cached read per row, inserts a value Postgres calls equal, and asserts
both refreshed or evicted. Include a FULL-identity table, so update moves are
covered, not just inserts. (Built: the e2e also asserts each pinned subscription
saw only its own write, so a pin that silently fell back to doubt fails too.)

## Shared refreshes

### The share group

Every live subscription joins a **share group** keyed by:

```
(model key, surface kind, canonical(query minus select/omit/subscribe))
```

with one carve-out: when a member's `select`/`omit` references anything other
than the model's scalar and custom props (i.e. relation keys inside a
projection), its projection is folded verbatim into the key — such members share
only with byte-identical queries. `count`/`aggregate`/`groupBy` queries have no
free projection, so their whole query lands in the key: they share exactly (tier
1). `findOne`/list/cursor members whose projections touch only scalars/customs
share across differing projections (tier 2).

`canonical()` is a total, deterministic serialization: object keys sorted,
arrays in order, `Date` → tagged epoch milliseconds (total — invalid dates
serialize where ISO would throw), `BigInt`/`Uint8Array` tagged, `undefined`
entries skipped. A value it cannot serialize deterministically
(functions/symbols — unreachable from the typed surface) makes the subscription
**unshareable**: a group of one, never a wrong group.

Membership follows the query: `start()` joins, `patch()`/page navigation re-keys
(leave + join), `destroy()` leaves. Groups exist per client (`LiveContext`), die
when empty.

### The superset statement

A group executes one query per refresh: the shared base query with the
projection widened to the **union of member projections** —

- select-mode groups (no `include` can coexist with `select`): the union of the
  members' selected scalar/custom props;
- omit-mode / projectionless groups (identical `include` is part of the key):
  the intersection of the members' omit sets (empty ⇒ no omit);
- any projectionless member ⇒ no projection at all.

Deterministic compilation (`query-compilation.md`) is the enabler: every member
compiling the same superset query produces the identical statement and an
identical decode plan, so any member's compile can be executed and any member's
plan can decode the raw rows.

### Execution flow

When the walker grants a member a refresh (window expiry, initial run,
`reload()`, page move — all of them):

1. The refreshing member (the **leader**) collects **riders**: every other group
   member that is currently stale with an open window and not already
   mid-refresh. Joining a ride atomically clears the rider's window and flags it
   running (engine bookkeeping identical to its own refresh); fresh members and
   members already refreshing are skipped — a subscription only ever emits
   because it was stale.
2. The leader compiles the superset query and executes it **once** (one
   concurrency-cap slot).
3. Every participant runs its **own** finish over the **shared** raw rows with
   its own plan (compiled from the same superset query): decode, custom
   resolvers, per-surface state (pagination counts, cursors), then
   **projection** — the payload is narrowed to the member's own prop set
   (member-selected scalars/customs plus every include-derived prop; identity
   for tier-1 members) — then its `data` emit with its own settled flag. No
   finish mutates the raw rows: decode builds a fresh result graph, and the only
   values it would hand through by reference — object carriers such as json,
   GeoJSON, an undecoded scalar list, a native `Date` or `bytea` — are flagged
   in the plan and **copied per participant** whenever the rows have more than
   one reader (never for a lone refresh). Nothing is cloned wholesale.

   Runtime: each carrier is copied **by its own kind** (`decode.ts#copyShared`)
   — a `Date` through its epoch, a byte array through the base `Uint8Array`
   constructor (a Node `Buffer`'s own `slice` is a view, not a copy), a json
   value by structural recursion. `structuredClone` would do all four in one
   call, and did until 2026-09-16; it costs microseconds per call against the
   tens of nanoseconds the copy itself takes, and this path pays it once per
   carrier per row, which made copy-on-share slower than the whole-row clone it
   had replaced (backlog B42, `bench/decode_bench.ts` group `carrier`: 5–45× per
   carrier).
4. Failure of the shared execution is a failure for the leader and every rider:
   each emits `error` (once per failure streak) and reschedules its own
   backed-off window (retry by construction, per member; `subscriptions.md`
   "Retry backoff"). A member invalidated mid-ride by a transaction the shared
   statement's snapshot did not see reschedules its own window afterwards (the
   pending-mark semantics of `live.ts`, applied to riders too —
   `subscriptions.md` "Redundant marks"); the shared snapshot is observed for
   every participant. A member destroyed mid-ride is skipped at emit, like a
   destroyed leader. For paginated groups the leader runs the count-less
   statement only when its own marks and every rider's are count-neutral
   (`subscriptions.md` "Count reuse"); riders finish against the same variant.

Per-subscription throttles are honored, not merged: sharing is opportunistic
coalescing at the moment a refresh was going to run anyway. Two members with
different windows share only when both happen to be stale when one fires — or
when one's refresh starts while the other's statement is still in flight:

### Late joiners

A leader's statement is recorded on the group from issue to delivery (the
superset it compiled, whether it carried the paginated total, the props it
projects, the promise of its rows). A member whose own refresh begins in that
interval — the page-load fan-in of N identical subscriptions, a `reload()`
racing a window, two windows of different lengths — **joins** the statement in
flight instead of issuing its own, when the flight covers it:

- its projection is covered — always, in exact groups; in union groups the
  member's props must be among the ones the flight projects (a member that
  selects a prop the flight lacks leads its own statement, which later arrivals
  may join in turn);
- a paginated member never takes a count-less statement: the leader chose it for
  the members it proved count-neutral, and a joiner's total was not among them
  (it leads a counting statement of its own);
- the leader is still registered (a leader destroyed mid-flight took the marks a
  joiner would inherit with it).

A joiner is a rider that arrived late: `rides` counts it, it decodes the shared
rows with copies, it fails when the shared statement fails and retries at its
own window. What differs is what the rows _answer_. A regular rider was stale
before the leader chose its statement, so the statement's snapshot follows its
marks; a joiner's marks may postdate the snapshot. Its marks therefore fall back
to the mid-flight rule of `subscriptions.md` "Redundant marks": the marks it was
refreshing for and the leader's own mid-flight marks are re-queued as pending
and pruned by the delivered snapshot — those the statement saw are answered, the
rest open a fresh window. The one exception is the **explicit ask** (the initial
run, `reload()`, `patch()`, navigation, a failed refresh's retry): it asks for
the current state, which the statement in flight is — it is answered outright
and does not travel. Anonymous marks (a self-write, a matview refresh, a
reconnect reset) have no transaction to test and survive, costing at most one
follow-up refresh when such a change raced the flight.

Why the leader's mid-flight marks: a transaction that committed after the
statement's snapshot may already have been consumed before the joiner
registered, so only the leader was marked for it. Same group means same
row-selecting query, so any change that matters to the joiner marked the leader
too — either before its statement (answered by the snapshot) or after (in its
pending set, now inherited).

### What sharing deliberately does not do

- **No cross-shape sharing**: different `where`/`orderBy`/`take`/`cursor`/
  `page`/`by`/aggregate shapes are different questions — different groups.
- **No emit-object sharing**: every participant decodes its own result graph and
  copies the object carriers it would otherwise alias; no two members ever hold
  references into the same result graph.
- **No retained rows**: a group holds queries and member ids, never data.

## Include precision (M6)

Today only the root table's `where` yields equality conjuncts; every other table
in a footprint (include targets, through tables) registers with `eq: null` and
sits at the level-1 floor — any committed change on an included table
invalidates every subscription that includes it. Two extensions narrow that,
both by the same argument that justifies root extraction: **predicates AND
together, so indexing on any conjunct subset can only over-invalidate.**

### Nested-where conjuncts

An include's own `where` block
(`include: { Articles: { where: { published:
true } } }`) contributes equality
conjuncts to the **target table's** registration, extracted with the same rules
as the root (`eq` / `isNull: true` / `in`, canonicalizable families only, shadow
props and customs skipped). An insert that fails a nested conjunct provably
never enters the include; an update flipping it is caught by the two-image
union. Nested includes recurse: each level's `where` feeds its own target table.

### Join-key propagation

When the root `where` **pins the join's near column** with an equality conjunct,
the include set is statically known on the far side and registers as an equality
conjunct on the target table:

- `hasMany` / `hasOne`: root conjunct on the relation's near column (usually the
  PK) ⇒ `far FK column ∈ keys` on the target table
  (`user.findOne({ where: { id: 5 }, include: { Articles: true } })` ⇒
  `articles.author_id = 5`).
- `belongsTo`: root conjunct on the FK column ⇒ `target PK ∈ keys`
  (`where: { authorId: 5 }, include: { Author: true }` ⇒ `users.id = 5`).
- `hasManyThrough` / `hasOneThrough`: root conjunct on the near column ⇒ the
  **join table's** near column; the far target stays unconstrained (its
  membership is dynamic).
- Polymorphic arms and belongsTo-via-pinned-root-PK: no propagation (the far
  value is data-dependent).

Keys are re-normalized against the **far column's** `ColumnMeta` (same family by
FK construction; a family mismatch ⇒ no propagation). Propagation reaches **the
first hop only** — a to-many level yields a set, not a value (that is the
dynamic-membership follow-up, out of scope here). `subscription-membership.md`
supplies the dynamic sets.

Both extensions obey the existing **single-scope rule**: a table's equality
conjuncts register only while it plays exactly one role in the footprint
(`scopes === 1`); two includes targeting the same table, or a self-relation,
drop that table to `eq: null`. Nested-where and join-key conjuncts on one table
concatenate (AND).

### Tenant-key replica identity

Routing precision on updates is bounded by old-side visibility, and the
per-column candidate set is `'all'` for a non-identity column under a default
identity. `cosmo subscription-setup --tenant-key <column>` (`cli.md`) provisions
`REPLICA IDENTITY USING INDEX` over `(pk…, <column>)` on every table carrying
that column (reusing a unique the schema already has on those columns, B316),
making the tenant key old-side-visible — update routing collapses to at most two
branches at that trie level. The index is built `CONCURRENTLY`, so provisioning
a live tenant table does not block its writes (B184). The runtime needs nothing
new: the wire's `relation.keys` already drive `oldValue`, and `pull` records
`index:<name>`.

## Emit suppression

A refresh whose payload is **unchanged** since this subscription's last `data`
emit does not emit again. The comparison is a content hash of the member's final
payload (post decode, resolvers, projection) via the canonical serialization of
`share.ts` — so over-invalidation degrades to one redundant SELECT, never to a
redundant render.

That comparison is **not** the raw hash's competition, which is worth being
precise about because the arithmetic looks the other way at first. A member the
raw hash does not suppress pays its decode _and then hashes its own payload
anyway_ — measured over 50 rows at **198 µs** and **865 µs**. So one raw hash
(**813 µs**) replaces both, and pays from **one member up**: 1.33× against a
single member, **10.7×** against eight (`bench/decode_bench.ts`, "suppress").
Reading the decode alone as what suppression saves is what made the claim look
like it needed four members to break even (B45); it does not.

Before the finish even runs there is a cheaper test. A shared execution hashes
its **raw rows** once (the snapshot column excluded — it differs on every run)
whenever the participants' finish is a **pure function of the rows**: no app
resolver anywhere in the plan (a `CustomSql` column is SQL, hence pure; decode,
pagination totals, cursors and projection are deterministic). A participant
whose last settled emit was built from rows with the same hash skips its finish
entirely — same rows, same plan, same projection ⇒ same payload — and counts the
skip under `suppressed`. The payload hash stays the arbiter for everything else:
rows that differ (the superset may carry a column the member does not keep, an
internal join key may have moved) still decode and still hash. Resolver-bearing
members never take the fast path; their payload is not a function of the rows.

Rules:

- **Settled-marker guarantee**: suppression applies only when the previous emit
  carried `last: true`. Both hashes reset together. If the previous emit was
  non-settled (`last: false`), the next refresh emits even when unchanged, so a
  UI that waits for the settled marker always receives it.
- **Explicit asks always emit**: the initial run, `reload()`, `patch()` and
  page/cursor navigation reset the hash — their `data` is unconditional.
- **Errors reset the hash**: the first successful refresh after an `error`
  emits.
- Per member: riders and leaders hash their own payloads; the hash lives on the
  subscription, not the share group.
- **The hash never builds the string.** Both hashes fold two 32-bit FNV
  accumulators over `share.ts`'s canonical walk in place. Serializing first and
  folding the characters was what shipped, and on a payload the serialization
  _is_ the payload again in characters: `bench/decode_bench.ts` ("hash") puts
  the in-place walk at **1.25–1.36×** faster on a 50-row wrapper, its decoded
  payload and a single row alike. The digest is compared only against another
  digest this client computed — never persisted, never sent — so it is free to
  use a cheaper encoding than `canonical`, which has to produce readable text
  for the share key. Where `canonical` has no form, the hash is null and the
  subscription simply never suppresses; the two walks can only disagree in that
  direction, which is why the duplication is safe.
- **Per-client opt-out**: `createClient({ subscribe: { emitUnchanged: true } })`
  disables suppression for that client — every refresh emits `data` again,
  restoring the per-refresh observable that tests, debugging and
  refresh-counting UIs rely on. Runtime option only (`ClientOptions`), no
  type-layer change; the acceptance matrix runs its precision assertions on an
  opted-out client and its suppression assertions on a default one.

## Decisions

| Decision                | Choice                                                | Why                                                                                                                        |
| ----------------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Trie exactness          | Route ⊇ v1, then re-run matchChange on the subset     | Fan-out stays byte-identical to v1; the trie needs no proof beyond "superset".                                             |
| Discriminant order      | Adaptive: frequency desc, name asc; rebuild on change | Order affects cost only, never correctness; observed workload beats static guesses.                                        |
| Early membership        | Store at deepest constrained column                   | No trailing-wildcard chains; members collected on the way down.                                                            |
| Update routing          | Per-column union of both images                       | Over-approximates either-side-matches; exact recheck restores precision.                                                   |
| Share key               | Query minus scalar/custom projection; else verbatim   | Row selection identity is what makes one execution answer many subscriptions.                                              |
| Superset projection     | Union select / intersection omit                      | Every member's props ride one statement; extras stripped per member at emit.                                               |
| Fan-out mechanics       | Shared raw rows, own finish + plan, copied carriers   | Decode never mutates; only json-like values could alias, so only they are copied.                                          |
| Late joiners            | Join the flight when covered; marks wait for snapshot | Page-load fan-in becomes one statement; correctness rests on the snapshot rule.                                            |
| Explicit asks           | Answered by any execution, never inherited            | An ask wants the current state; the flight is it. Inheriting one would re-run idly.                                        |
| Raw-hash fast path      | Pure finishes skip on identical rows                  | Unchanged rows cost one hash, not N decodes; resolvers keep the payload hash.                                              |
| Scheduling              | Opportunistic ride-along, per-sub windows kept        | Honors per-subscription throttle contract; no group-level cadence.                                                         |
| Unserializable keys     | Unshareable (group of one)                            | A wrong group could cross-talk results; a lonely group only loses an optimization.                                         |
| Nested-where extraction | Per include target, same extractor                    | Predicates AND — any conjunct subset is a sound narrowing on the include table.                                            |
| Join-key propagation    | First hop only, near column pinned by eq              | Statically known far value; deeper hops are sets — built as dynamic membership (`subscription-membership.md`).             |
| Tenant identity         | `USING INDEX (pk…, tenant)` via the CLI               | Old-side visibility without FULL's write amplification; runtime unchanged.                                                 |
| Emit suppression        | Hash of final payload; settled-guarded                | Over-invalidation costs a SELECT, not a render; UIs still get `last: true`.                                                |
| The hash itself         | FNV folded over the canonical walk, no string built   | The digest is per-process, so it need not be readable; on a payload the string is the payload again. 1.25–1.36×, measured. |

## Edge cases

- **Two identical subscriptions** (the v1 edge case): now one execution per
  coalesced refresh, two emits. Supersedes the "independent registrations and
  refreshes" bullet of `subscriptions.md`.
- **Custom resolvers under tier-2**: the superset selects the union of custom
  props, so a member may compute a custom it didn't select; the value is
  stripped by its projection. Resolver cost stays per-member-per-emit
  (`custom-columns.md`), with the union as the upper bound of _which_ customs
  run.
- **Cursor members**: cursors/`hasNext`/`hasPrev` are per-member finish state;
  after navigation the cursor value re-keys the group, so only same-anchor
  windows share.
- **Initial runs racing**: a subscription created while its twin's initial
  refresh is already in flight joins it (late joiners): one statement, two
  answers. A twin arriving after delivery leads its own.
- **Two flights in one group**: a member the flight does not cover leads its own
  statement, which replaces the recorded flight; each leader clears only the
  record it made. Later arrivals join whichever is recorded.
- **Joiner and a slim statement**: never joined — a paginated member whose
  refresh finds only a count-less flight leads a counting statement of its own
  (which later arrivals may join). Unreachable in practice anyway: a slim
  statement follows count-neutral marks, which mark every group member at once;
  a member that could arrive late is mid-flight itself, and the leader joins
  that flight instead.
- **Drift / unknown tables**: trie bypass keeps them level-1 exactly as v1.
- **`in` fan-out**: one registration under several branches; routing may reach
  it through any of them; the id-set dedupes.
- **Nested where on a through relation**: the conjunct lands on the far target
  table (where the where applies), the join-key propagation on the join table.
- **Root pins the PK and the include is belongsTo**: the far row is the root
  row's FK value — data-dependent, no propagation (floor).
- **Unchanged payload but a resolver with side effects**: still runs (the
  refresh happens); only the emit is suppressed.

## Interactions

- **`subscriptions.md`**: the outer contract; this spec replaces its
  registration-index internals and its identical-queries edge case.
- **`query-compilation.md`**: deterministic statements are what make "same
  query" ⇒ "same statement + same plan" — the foundation of sharing.
- **`custom-columns.md`**: per-emit resolver cost now has the tier-2 union
  caveat above.
- **`pagination.md`**: pagination/cursor state is computed per member in its own
  finish; navigation re-keys.
- **`relay-matching.md`**: the trie and `matchChange` gain a second host — a
  relay that matches for many apps at once runs these exact modules over
  registrations sent on the wire. Share groups stay per client; nothing in this
  spec changes.

## Runtime notes

- No type-layer changes: sharing and the trie are invisible to the typed
  surface.
- Modules: `src/client/trie.ts` (structure + routing), `src/client/share.ts`
  (canonicalization, groups, superset construction, projection); `live.ts` gains
  ride bookkeeping (`beginRide`/`endRide`); `subscription.ts` threads the query
  through `compile(ctx, query)` and drives the ride in `refresh`.
- Acceptance: existing `live_test.ts` invalidation matrix passes unchanged
  (exactness); new steps pin — routing through multi-column discriminants and
  wildcard paths, adaptive-order rebuild, one-statement-per-window for twin
  subscriptions (driver debug hook), tier-2 superset + per-member projection,
  shared-failure retry per member, patch/navigation re-keying, destroy
  mid-group. Coverage gate unchanged: 100% line+branch on `src/client/`.
- M6 acceptance: include-table routing — nested-where insert miss/hit, join-key
  propagation per relation kind (hasMany, belongsTo, through join table,
  polymorphic no-op), single-scope demotion with two includes on one table;
  `--tenant-key` provisioning idempotent + pull records `index:`; emit
  suppression — unchanged refresh silent, settled-marker guarantee,
  reload/patch/navigation unconditional, error reset. Coverage gate unchanged.
- Late-joiner acceptance (`live_test.ts`): initial fan-in of list and count
  twins is one statement; an uncovered projection leads and is then joined; a
  paginated member leads past a slim flight; a destroyed leader's flight is not
  joined; a failing flight fails its joiner; json/array values of shared rows
  are per-participant copies. `observability_test.ts` pins `refreshes`/`rides`
  of a shared initial run; `decode_test.ts` pins copy-on-share and `hasCustoms`;
  `snapshot_test.ts` pins asks and `absorb`.
