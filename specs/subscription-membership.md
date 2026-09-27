# Subscription membership — dynamic parent-key predicates on include tables

## Overview

After M6, a live query's **root** table routes precisely and its include tables
narrow only where a conjunct is static (a nested `where`, or a join key pinned
by the root `where`). The common list shape —
`user.findMany({ where: { orgId }, include: { Articles: true }, subscribe })` —
still sits at the level-1 floor on `articles`: any article write anywhere
refreshes it. The rows that belong in that include are exactly the children of
the parents in the current result, and the runtime learns that set on every
refresh. This spec registers it: after each refresh, every include hop's
**parent-key set** becomes an equality conjunct on the child table
(`author_id ∈ {3, 17, 42}`), re-synced whenever it changes. Registrations become
data-dependent for the first time; the rest of this document is the proof that
they stay sound.

## Goals

- A child write for a parent outside the result never refreshes the result.
- Every include shape participates: hasMany/hasOne, belongsTo, through (join
  table and far target), polymorphic arms (per arm table), nested hops at any
  depth, and i18n shadow tables.
- Bounded cost: a cap on keys per registration, resync only on change,
  incremental trie maintenance — a refresh must not rebuild a hot table's trie.
- Provably never under-invalidates, including under the snapshot/resync race.

## Non-goals

- **No result retention**: only key sets are kept, never rows.
- **No membership for non-embed scopes**: a table also read by a relation filter
  (`some`/`none`/`every`), a relation `_count`, or a relation-aggregate ordering
  stays at the floor — a child write there can move a root row into or out of
  the window.
- **No global (cross-subscription) key index**: keys register per subscription;
  sharing is the share group's job.

## Approach

### Key extraction

The live compilers (`compileFindOne`, `compileLiveList`, `compileLiveCursor`)
**inject the join-key columns of every include hop as internal props** (the
existing internals facility: projected, stripped after resolvers) when
membership is enabled, so the keys survive any user projection:

| Hop kind                | Registered table(s)       | Conjunct                                                                    | Key source (per parent-level row)                               |
| ----------------------- | ------------------------- | --------------------------------------------------------------------------- | --------------------------------------------------------------- |
| hasMany / hasOne        | target                    | `far FK ∈ {near values}`                                                    | parent's near column (usually its PK)                           |
| belongsTo               | target                    | `target PK ∈ {FK values}`                                                   | parent's FK column                                              |
| hasManyThrough / hasOne | join table **and** target | join: `near ∈ {parent near}`; target: `far col ∈ {join rows' far values}`   | parent near col; a per-parent lateral over the join table alone |
| polymorphic belongsTo   | one target per arm        | per arm: `target col ∈ {FK values of parents whose discriminator picks it}` | parent's FK + parent's discriminator column                     |
| i18n shadow of a level  | shadow table              | `parent FK ∈ {row PKs}`                                                     | the translated level's rows' PKs (root level included)          |

Keys are extracted from the **raw rows** (before decode/customs/projection),
walking the include tree level by level; nested hops use the nested rows as
their parent level, polymorphic children recurse per arm plan. Every relation
read at a level is a hop — `include`/`select` entries and a Custom resolver's
relation deps alike; `_count` entries and relation filters are not (they are
scopes without rows). A hop whose parent level is empty registers an **empty key
set**: a conjunct that matches nothing (the trie stores the id under no branch
and creates none; `matchChange` is never reached) — root changes still route via
the root table, and truncate still marks via `trie.regs`. A `NULL` join key
contributes no key (it never satisfies an equality join).

**Through far targets key on the join rows, not the surviving target rows.** The
target level's own `where`, soft-delete filter, window or `limit 1` can hide a
target row that a later target write brings back; its key must already be
registered. So the parent level projects, per parent row, `jsonb_agg(far)` over
the join table (an extra lateral, no target join, no filters — like the relation
join it applies no soft-delete to the join model), and the far target's conjunct
is `far col ∈` that flattened set. With FK-backed join tables (what `pull`
derives) that set is exactly the reachable targets.

**Polymorphic arms are chosen by the parent's discriminator**, injected as an
internal alongside the FK, not by the child's `__arm` tag: a parent whose arm
row is missing (null child) must still key its target table, or the row's later
insert is missed. Discriminator values sharing a target model union into one
conjunct on that table.

**i18n shadow membership applies to any level whose row set and window are
independent of the shadow** — no `where` conjunct (at any nesting), `orderBy` or
`distinct` over a translated prop at that level; a column reference ending on
one (`{ $ref: 'title' }`, specs/column-refs.md) counts as such a conjunct,
wherever in the level's `where` it sits. Shadow rows then only project, and the
level's PKs bound exactly the shadow rows that can matter. A level that filters
or orders on translated props leaves its shadow table at the floor (an outside
parent's translation can move it into the window). The shadow table is one scope
per model scope that reads it, so the single-scope rule applies to it too.

Values normalize with `normalizeEq` against the **child column's** meta; a value
with no canonical form makes that hop fall back to the floor (doubt). A join
pair whose columns decode under different families contributes nothing (the M6
mismatch rule); the table keeps whatever other conjuncts it has, else its floor.
Membership rides the row surfaces (`findOne`, offset and cursor `findMany`);
`count`/`aggregate`/`groupBy` have no include hops.

### Registration and resync

- `buildTables()` (start, `patch()`, page/cursor navigation) registers include
  tables **at the floor** (plus any static M6 conjuncts) — there is no result
  yet.
- Each refresh, after the statement returns and before any finish or emit
  (finishes may mutate the raw rows), every participant (leader and riders
  alike; they hold identical rows) extracts its key sets, compares them to the
  currently registered ones (as canonical sorted key lists), and on any
  difference **swaps its registration** with the new membership conjuncts —
  locally, and (2026-09-16) upstream to a matching relay, which is the one place
  the swap is not instantaneous. Unchanged sets do not touch the engine — the
  common case for a busy list is zero trie work per refresh. A refresh compiled
  before a `patch()`/navigation re-registered the query never resyncs the newer
  registration (the swap bumps an epoch the refresh compares against); the
  immediate refresh the move scheduled resyncs it.
- Membership conjuncts **concatenate** (AND) with nested-where conjuncts on the
  same table; a membership conjunct on a column the registration already pins
  statically (M6 propagation, or a nested `where` on the join column) is skipped
  — the static conjunct is sound alone and identical in the common case, so
  there is no churn.
- The **single-scope rule** stands: a table with more than one scope in the
  footprint gets no conjuncts of any kind (two includes of one table,
  self-relations, an include beside a `_count` filter or order on its relation).
  An include plus its own **projected** `_count` is one scope — see below.
- Emit suppression does not affect resync: a suppressed emit still resyncs (the
  comparison is on key sets, not payload hashes).

### Include plus its `_count`

_Added 2026-09-25 (B92)._
`include: { Comments: { take: 3 }, _count: { select:
{ Comments: true } } }` —
the latest few children and how many there are — is among the commonest list
shapes, and it used to put two scopes on the child table, so the single-scope
rule floored it: every child write anywhere refreshed every such subscription.
The proof the Decisions row deferred:

- The embed and the count read the child table **through the same join from the
  same parent rows** — the level's result rows. A child row whose join key is
  not among those parents' keys is in neither the embedded rows nor the count,
  before or after any change to it; so the **membership conjunct** (and a root
  pin's first-hop propagation) bounds both, with the same soundness argument the
  embed alone has, exposure window included.
- The two sides' **own `where`s do not** bound each other: a comment the embed's
  filter excludes still counts, and vice versa. In the shared case the table
  keeps join-key conjuncts only; both `where`s drop
  (`footprint.ts#extractLiveEquality`). Their columns stay in the level-2 read
  set, so a change to them still marks.

The rule, as built: a projected `_count` (in `select` / `include`, `true`
included) — or a projected relation aggregate (`_avg`, `_max`, …, B103, every
lateral of it) — of a relation the **same level also embeds** compiles its
lateral without a scope of its own (`relationJoin`'s `countScope: false`, the
polymorphic repeated-arm precedent), when the relation is a **direct `hasMany`**
(`footprint.ts#sharesEmbedScope`). Not shared, and still floored when a second
scope exists:

- a `_count` or a relation aggregate (`_avg`, `_max`, …,
  `relation-aggregates.md`) in **`where`** or **`orderBy`** — it reads the
  children of every candidate row, not of the result, so result-parent keys
  cannot bound it;
- a **through** relation — its count and embed reach the far table through join
  rows the proof has not been extended to;
- a polymorphic relation — its arms' membership is data-dependent.

A matching relay needs nothing new: it receives the same table registration, now
with a conjunct where it used to get the floor.

### The cap

A registration's key set may hold at most `membershipCap` keys (default **256**,
`createClient({ subscribe: { membershipCap } })`). Beyond the cap the hop
registers at the floor and the runtime `console.warn`s **once per subscription**
naming the model, the include path, the set size and the knob. The cap counts
keys per registered table (an `in`-style fan-out of that many trie branches),
not rows — summed over the table's membership conjuncts when a composite join
yields several. A set that later shrinks back under the cap regains membership
silently.

### Soundness

**Invariant**: the registered key set for a hop equals the parent keys of the
most recently _executed_ result, or is the floor. A child change that matters
either (a) concerns a parent in that set — routed by the conjunct — or (b)
concerns a parent that entered the result after that execution, in which case a
**root-table** (or upper-hop) change committed at or after that entry already
marked the subscription, and its refresh re-syncs the set.

**The race** — a child change committed _after_ the refresh's snapshot but
delivered to the consumer _before_ the new keys are registered would be routed
against the stale set and missed. _Amended 2026-09-16
([`relay-membership.md`](relay-membership.md)):_ where a matching relay holds
the key sets, "registered" means registered **there**, so the window closes on
that relay's acknowledgement rather than on the resync, and the floor arrives as
the relay's exposure marks instead of from the local trie. Nothing else changes
— the window still opens before the statement is issued, and a direct-mode or
disconnected client still closes it at the resync. Therefore: **from the moment
a refresh statement is issued until its rows resync the sets, every participant
(leader and riders) is _exposed_: its membership registrations are treated as
the floor** — every change on a table where it holds a membership conjunct
routes to it with its static registration only, marking it (`rerun`), and the
follow-up refresh resyncs. This costs nothing on the trie (no re-registration):
the engine keeps, per table, the subscriptions holding membership conjuncts
there with their floor registrations, and unions the exposed ones into the
routed set at consume time. The exposure window is a sub-window of `running` (a
queued-for-a-slot refresh is not exposed): a change consumed before the
statement was issued committed before its snapshot and is visible to it, so only
the issue→resync interval needs the floor. A failed statement and the end of the
refresh both close the window.

Reconnect's mark-all-stale still covers lost events; membership sets are
re-synced by the refreshes that follow.

### Trie maintenance

Registrations now change on refreshes, not only on subscribe/destroy, so
`TableTrie` gains **incremental** `set`/`delete`: remove the id's memberships
along the paths it entered on (pruning nodes left empty, so a hot table never
accumulates dead branches) and insert the new ones without rebuilding,
re-deriving the discriminant order (and rebuilding) only when the set of
predicate columns or their frequency order actually changes — membership
conjuncts on a table all use the same FK column, so steady-state resyncs are
pure branch edits. An empty key set creates no nodes. `regs` stays the source of
truth; a fresh rebuild and the incremental result are structurally identical
(unit-pinned).

### i18n shadow tables

The engine synthesizes a `TableInfo` for each translated model's shadow table
from the artifact (`meta.i18n`: table, parent-FK — the parent PK's meta under
the shadow column name — lang as a string column, and the shadow-resident props'
metas including translated tsvectors) so the trie can route on it; `metaFull` is
false and the identity comes from the wire keys (the shadow PK is
`(parent FK, lang)`, so the parent FK is identity-visible — deletes and updates
route precisely for free). Level-2 narrowing stays off (never FULL); drift
handling is unchanged.

## Decisions

| Decision           | Choice                                         | Why                                                                                      |
| ------------------ | ---------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Cap                | 256 keys per registration, per-client knob     | Covers list pages with headroom; beyond it precision costs more trie than it saves.      |
| Degrade signal     | `console.warn` once per subscription           | Drift-warning precedent: discoverable, silent in steady state.                           |
| Depth              | All hops, each capped independently            | Nested rows are in hand; deeper floors would leak the same way the first hop did.        |
| Polymorphic        | Per-arm key sets, arm from the parent's disc.  | Closes the last include shape; a null child still needs its arm table keyed.             |
| Through far target | Join rows' far values, extra lateral           | Surviving target rows under-approximate (filters, windows, `limit 1`); join rows do not. |
| i18n shadows       | Synthesized TableInfo, membership by parent FK | Translation edits are frequent in translated apps; identity makes them precise for free. |
| Shadow eligibility | Level reads no translated prop in filters      | Filtering/ordering on the shadow lets an outside parent's translation move rows in.      |
| Multi-scope tables | Single-scope rule kept                         | Provably safe. An include plus its projected `_count` is one scope (B92, proof above).   |
| Opt-out            | `subscribe: { membership: false }`             | Same runtime-only pattern as `emitUnchanged`; matrix compares precise vs floor.          |
| Race handling      | Issued→resynced ⇒ floor on membership tables   | Closes the snapshot/resync window with zero trie churn; queued refreshes stay precise.   |
| Key source         | Raw rows via injected internals                | Independent of user projection, customs and tier-2 superset projection.                  |
| Resync trigger     | Only when the key set differs                  | Busy lists with stable parents cost nothing per refresh.                                 |
| Empty parent set   | Explicit matches-nothing conjunct              | Floor would over-route every child write of an empty list; root/truncate still mark.     |
| Cursor peek row    | Excluded from parent keys                      | Its children never affect the emitted window or `hasNext`.                               |

## Edge cases

- **Root pinned (M6 static) and dynamic both available**: static wins, the hop
  skips membership — identical keys, no churn.
- **Parent set changes but visible payload does not** (a parent swapped for an
  identical-looking row): emit suppressed, keys resynced — the two mechanisms
  are independent.
- **Share-group riders**: each member resyncs its own registration from the same
  rows; equal sets, one swap each, no cross-member state.
- **Destroy mid-refresh**: `unregister` removes every registration including
  membership; a late resync finds no state and does nothing.
- **Reconnect**: membership sets are stale but harmless — every subscription is
  marked, refreshes resync.
- **Family mismatch / non-canonical key** (e.g. a json-family FK): that hop
  floors, others keep their sets.
- **Very large `in` on the root plus includes**: root conjuncts and membership
  conjuncts are capped independently; only the membership cap applies here.
- **Through relations with the join table also declared as a model and included
  on its own**: two scopes on the join table ⇒ floor there; the far target keeps
  membership.
- **Through target hidden by its own filter** (nested `where`, soft-delete,
  `pageSize`, hasOneThrough's `limit 1`): its key is in the join-row far set, so
  a write that un-hides it routes.
- **Polymorphic parent with a null child** (FK points at nothing, or the
  discriminator names no arm): the FK still keys its arm table; a discriminator
  outside the map keys nothing.
- **Two discriminator values mapping to one target model** (`Comment` and
  `legacy-note` → comments): two arm laterals, but one footprint scope on the
  target — the hop's single conjunct unions the parents of both arms, so the
  single-scope rule is not violated (`newScope(…, countScope: false)` for the
  repeated arm).
- **Updates under a non-FULL identity**: an update's old image hides the join
  column unless it is part of the replica identity, so the trie doubts the old
  side and routes every update on the child table — membership then narrows
  inserts and deletes only. `REPLICA IDENTITY FULL` or `--tenant-key` (M6) makes
  updates precise; the acceptance suite sets FULL on the tables whose updates it
  asserts quiet.
- **Translated include with `include: { Articles: true }`**: the default
  projection reads the shadow, so the shadow table gets membership by the
  articles' PKs; a `select` without translated props leaves the shadow out of
  the footprint entirely.
- **Patch during an in-flight refresh**: the old compile's rows never touch the
  new registration; the move's own refresh resyncs.

## Out of scope

- Membership for relation filters / relation aggregates in `where`/`orderBy`.
- Cross-subscription key sharing or a global per-table value index.
- Adaptive cap (raising it when trie size is small) — _closed 2026-09-25_, the
  knob stays fixed. The cap is a per-registration bound other contracts lean on:
  `relay-membership.md` sends at most `membershipCap` keys per registration ("No
  new cap"), and the delta frames are sized by it. A cap that moved with the
  trie's size would make one subscription's precision depend on every other
  subscription in the process — the same query floored or narrowed by what else
  happens to be live — and the relay would see registrations grow with no knob
  bounding them. Crossing the cap floors that hop, which is correct
  over-invalidation, and the once-per-subscription warning names the knob, so
  raising it is a decision made on evidence.
- ~~The self-write fast path~~ — built as M8
  ([`subscription-selfwrite.md`](subscription-selfwrite.md)); its marks obey the
  exposure floor on membership tables like any other mark.

## Runtime notes

- Modules: `compile.ts` (`ctx.membership`: join-key/discriminator/PK internals
  injection per hop, the through far-set lateral, `RowPlan.membership` key
  sources), `decode.ts` (`KeySource` on `RowPlan`), `footprint.ts`
  (`extractMembership` over raw rows per level, `membershipSignature`,
  `levelReadsShadow`), `subscription.ts` (post-statement resync before any
  finish; static-pin skip, single-scope rule, cap + warn, epoch guard),
  `live.ts` (`expose`/`resync`, per-table floor holders unioned at consume;
  `RegChange`), `matcher.ts` (`buildTableInfos` synthesizes shadow-table infos),
  `context.ts` (shadow scope recording), `trie.ts` (incremental set/delete with
  pruning), `mod.ts` (`membership`, `membershipCap`). No type-layer changes.
- Acceptance (`tests/integration/membership_test.ts`, statement-count proofs via
  the driver debug hook, stream barrier per client): unrelated-parent child
  insert does not refresh a findMany+include; related does; static pin / two
  scopes / `pageSize: 0` stay at their M6 behavior; belongsTo, through (join and
  far, far set following new join rows), polymorphic per arm (empty arm set),
  nested two-hop, i18n shadow edit for an out-of-result parent (and the floor
  when the level filters on a translated prop, and no registration when the
  shadow is unread); empty list ignores all child writes until a parent appears;
  cap crossed on growth ⇒ warn once + floor; `membership: false` ⇒ floor; the
  race — a child write committed during a slow _statement_ (CustomSql
  `pg_sleep`, so it lands after the snapshot and before the rows) marks a rerun
  and the follow-up shows it; patch during the in-flight statement; page
  navigation / patch re-floor then resync; unchanged-payload-but-changed-parents
  resyncs under suppression. The M4–M6 matrix (`live_test.ts`) runs with
  `membership: false` so its static floors stay pinned. Unit: incremental trie ≡
  fresh rebuild (structure + routing parity, empty sets included), same-column
  resync never rebuilds, extraction per hop kind and per source shape, compile
  injection per hop kind, shadow eligibility. Coverage gate unchanged (one
  coverage-ignore: the extractor's doubt path in `subscription.ts`,
  typed-surface-unreachable).
