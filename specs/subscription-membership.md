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

| Hop kind                | Registered table(s)       | Conjunct                                                   | Key source (per parent-level row)          |
| ----------------------- | ------------------------- | ---------------------------------------------------------- | ------------------------------------------ |
| hasMany / hasOne        | target                    | `far FK ∈ {near values}`                                   | parent's near column (usually its PK)      |
| belongsTo               | target                    | `target PK ∈ {FK values}`                                  | parent's FK column                         |
| hasManyThrough / hasOne | join table **and** target | join: `near ∈ {parent near}`; target: `PK ∈ {far row PKs}` | parent near col; far rows' PKs             |
| polymorphic belongsTo   | one target per arm        | per arm: `PK ∈ {FK values of rows in arm}`                 | parent's FK + `__arm` (captured pre-strip) |
| i18n shadow of a model  | shadow table              | `parent FK ∈ {row PKs}`                                    | the translated model's rows' PKs           |

Keys are extracted from the **raw rows** (before decode/customs/projection),
walking the include tree level by level; nested hops use the nested rows as
their parent level. A hop whose parent level is empty registers an **empty key
set**: a conjunct that matches nothing (the trie stores the id under no branch;
`matchChange` rejects on the visible side) — root changes still route via the
root table, and truncate still marks via `trie.regs`.

Values normalize with `normalizeEq` against the **child column's** meta; a value
with no canonical form makes that hop fall back to the floor (doubt).

### Registration and resync

- `buildTables()` (start, `patch()`, page/cursor navigation) registers include
  tables **at the floor** (plus any static M6 conjuncts) — there is no result
  yet.
- Each refresh, after the statement returns and before any emit, every
  participant (leader and riders alike; they hold identical rows) extracts its
  key sets, compares them to the currently registered ones (as canonical sorted
  key lists), and on any difference **swaps its registration** with the new
  membership conjuncts. Unchanged sets do not touch the engine — the common case
  for a busy list is zero trie work per refresh.
- Membership conjuncts **concatenate** (AND) with nested-where conjuncts on the
  same table; when M6 static propagation already pins the hop (root pinned the
  near column), membership adds nothing and is skipped for that hop.
- The **single-scope rule** stands: a table with more than one scope in the
  footprint gets no conjuncts of any kind (`include` + `_count` on one table,
  two includes of one table, self-relations).
- Emit suppression does not affect resync: a suppressed emit still resyncs (the
  comparison is on key sets, not payload hashes).

### The cap

A registration's key set may hold at most `membershipCap` keys (default **256**,
`createClient({ subscribe: { membershipCap } })`). Beyond the cap the hop
registers at the floor and the runtime `console.warn`s **once per subscription**
naming the model, the include path, the set size and the knob. The cap counts
keys per registered table (an `in`-style fan-out of that many trie branches),
not rows.

### Soundness

**Invariant**: the registered key set for a hop equals the parent keys of the
most recently _executed_ result, or is the floor. A child change that matters
either (a) concerns a parent in that set — routed by the conjunct — or (b)
concerns a parent that entered the result after that execution, in which case a
**root-table** (or upper-hop) change committed at or after that entry already
marked the subscription, and its refresh re-syncs the set.

**The race** — a child change committed _after_ the refresh's snapshot but
delivered to the consumer _before_ the new keys are registered would be routed
against the stale set and missed. Therefore: **while a subscription is
mid-refresh (`running`, whether as leader or rider), its membership
registrations are treated as the floor** — every change on a table where it
holds a membership conjunct marks it (`rerun`), and the follow-up refresh
resyncs. This costs nothing on the trie (no re-registration): the engine keeps,
per table, the running subscriptions holding membership conjuncts there and
unions them into the routed set at consume time. The window between snapshot and
resync is exactly the `running` window, so the rule closes it.

Reconnect's mark-all-stale still covers lost events; membership sets are
re-synced by the refreshes that follow.

### Trie maintenance

Registrations now change on refreshes, not only on subscribe/destroy, so
`TableTrie` gains **incremental** `set`/`delete`: remove the id's memberships
and insert the new ones without rebuilding, re-deriving the discriminant order
(and rebuilding) only when the set of predicate columns or their frequency order
actually changes — membership conjuncts on a table all use the same FK column,
so steady-state resyncs are pure branch edits. `regs` stays the source of truth.

### i18n shadow tables

The engine synthesizes a `TableInfo` for each translated model's shadow table
from the artifact (`meta.i18n`: table, parent-FK, lang, translated columns'
metas) so the trie can route on it; `metaFull` is false and the identity comes
from the wire keys (the shadow PK is `(parent FK, lang)`, so the parent FK is
identity-visible — deletes and updates route precisely for free). Drift handling
is unchanged.

## Decisions

| Decision           | Choice                                         | Why                                                                                      |
| ------------------ | ---------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Cap                | 256 keys per registration, per-client knob     | Covers list pages with headroom; beyond it precision costs more trie than it saves.      |
| Degrade signal     | `console.warn` once per subscription           | Drift-warning precedent: discoverable, silent in steady state.                           |
| Depth              | All hops, each capped independently            | Nested rows are in hand; deeper floors would leak the same way the first hop did.        |
| Polymorphic        | Per-arm key sets                               | Closes the last include shape; arm tag is in the raw jsonb.                              |
| i18n shadows       | Synthesized TableInfo, membership by parent FK | Translation edits are frequent in translated apps; identity makes them precise for free. |
| Multi-scope tables | Single-scope rule kept                         | Provably safe; shared-parent proof for `include + _count` deferred until data demands.   |
| Opt-out            | `subscribe: { membership: false }`             | Same runtime-only pattern as `emitUnchanged`; matrix compares precise vs floor.          |
| Race handling      | Running ⇒ floor on membership tables           | Closes the snapshot/resync window with zero trie churn.                                  |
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

## Out of scope

- Membership for relation filters / relation aggregates in `where`/`orderBy`.
- Cross-subscription key sharing or a global per-table value index.
- Adaptive cap (raising it when trie size is small) — a fixed knob for now.
- The self-write fast path (deferred; it will feed the same marks).

## Runtime notes

- Modules: `footprint.ts` (membership key extraction from raw rows per hop;
  conjunct merge), `subscription.ts` (post-statement resync before emit; the
  cap + warn), `live.ts` (running-floor union at consume; `TableInfo` synthesis
  for shadow tables in `buildTableInfos`), `trie.ts` (incremental set/delete),
  `compile.ts` (join-key internals injection for live compiles), `mod.ts`
  (`membership`, `membershipCap` options). No type-layer changes.
- Acceptance (e2e, statement-count proofs via the driver debug hook):
  unrelated-parent child insert does not refresh a findMany+include; related
  does; belongsTo, through (join and far), polymorphic per arm, nested two-hop,
  i18n shadow edit for an out-of-result parent; empty list ignores all child
  writes; cap exceeded ⇒ warn once + floor; `membership: false` ⇒ floor; the
  race — a child write committed during a slow refresh (slow resolver) marks a
  rerun and the follow-up shows it; resync skipped when the parent set is
  unchanged (trie untouched — unit-pinned); patch/navigation re-floors then
  resyncs; unchanged-payload-but-changed-parents resyncs under suppression.
  Unit: incremental trie ≡ rebuild (parity), extraction per hop kind. Coverage
  gate unchanged.
