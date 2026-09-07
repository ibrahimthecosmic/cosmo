# Subscription self-writes — direct invalidation at commit

## Overview

Writes through a cosmo client reach that client's own subscriptions the way
everyone else's do: through the replication stream. That is one invalidation
source and one proof, but it ties the writer's own view to replication health —
a slow consumer pauses the single stream for all (head-of-line blocking), a
reconnect drops everything in flight, and every self-write pays the WAL round
trip before its author sees it. `subscriptions.md` reserved the upgrade: direct
invalidation at mutation commit, feeding the **same stale-marking entry point**,
no contract change. This spec binds that upgrade.

The mutation CTE chain already returns full row images: every write CTE ends in
`returning *`, and the `sel` CTE that addresses updates and deletes carries the
pre-image rows. The fast path ships those images back with the statement (for
watched tables only, bounded), holds them until the transaction commits, and
routes each as if it had arrived from the wire — the trie, `matchChange`, and
the walker are untouched. Replication keeps delivering the same transaction
later; the trailing-edge window coalesces the two marks in the common case.

## Goals

- After `await client.model.<mutation>()` resolves outside a transaction, every
  subscription on this client that the write affects is already marked stale —
  independent of the replication stream's state.
- Inside `$transaction` (callback, batch, manual) and `MutationStream`, marks
  land exactly at commit, never before; a rollback discards them.
- Precision equal to or better than replication for the same change: inserts
  route on the new image, deletes on the full old image, updates on both images
  where the chain has a pre-image, and with explicit doubt where it does not.
- Zero cost when nothing listens: images are projected only for tables that
  currently hold a registration on this client.
- Bounded cost when something does: a per-table row cap; beyond it the table is
  marked at the floor instead of shipping images.

## Non-goals

- **No suppression of the replicated copy at the source.** Both sources mark;
  the throttle window coalesces them when replication is within one window (the
  normal case). When it is not, the copy is dropped by the general
  redundant-mark rule (`subscriptions.md` "Redundant marks": its transaction was
  visible to the refresh the fast-path mark caused) — nothing
  self-write-specific, and the wire path's precision (FULL identity) is
  untouched.
- **No marks for raw SQL** (`$execute`) or for `$deleteTranslation` /
  `$translations` — replication covers them.
- **No cross-client fan-out.** A write marks the subscriptions of the client
  that performed it; other clients (other processes) rely on replication.
- **No pre-commit marks.** Statements inside an open transaction are invisible
  to other snapshots until commit; marking early would refresh into stale data.

## Approach

### Images in the chain

`Ctx.selfWrite` is a predicate `(schema, table) => boolean` the model client
sets from the engine's registration index when the fast path is on. When the
closing `SELECT` of a mutation (`closeSingular`, `closeCount`) assembles, every
written table the predicate accepts gets **image columns**, grouped so their
count is bounded by tables, not by writes:

| Write kinds on the table      | Column        | Content                                                                    |
| ----------------------------- | ------------- | -------------------------------------------------------------------------- |
| insert / upsert (new images)  | `__sw<n>`     | `jsonb_agg(to_jsonb(w))` over `union all` of the write CTEs, `limit cap+1` |
| update-style with a `sel` CTE | `__sw<n>_old` | the same over the `sel` CTEs that addressed those updates                  |
| delete (old images)           | `__sw<n>_del` | the same over the delete CTEs (`returning *` of a delete is the old row)   |

`CompiledMutation.images` lists them: `{ schema, table, alias, kind, key }` with
`key` the table's key columns (PK, else first unique group) used to pair old and
new images. `to_jsonb` of a `sel` row carries its `__toid`/`__tid`/`__tr_*`
extras — ignored. Images ride the JSON transport: values normalize with
`normalizeEq` exactly as JSON-transported nested rows do.

Writes without a pre-image — `insert … on conflict do update`, a `connect`'s FK
re-point on an already-existing row — contribute new images only; their old side
is **doubt**.

### At commit

`executeSingular`/`executeCount` return the decoded result **and** the images
read off the result row. The model client hands them to the core's **self-write
sink**:

- The top-level client's sink dispatches to the engine immediately — a statement
  outside a transaction is committed when it resolves.
- A transaction-scoped client (callback and batch `$transaction`, the manual
  client, `MutationStream`'s transaction) gets a buffering sink; the wrapper
  flushes it after `COMMIT` succeeds and drops it on rollback/failure. Batch
  adoption threads the sink through `QueryPromise` adoption alongside the
  connection. A `rollback to savepoint` inside a manual transaction does not
  unbuffer — marks for undone writes over-route, never under.

### Routing

`LiveEngine.selfWrite(images)` turns each image into a `WireRowChange` and
routes it through `trie.route` + `matchChange` with a synthesized `RelationInfo`
whose `columns` and `keys` are **every** column of the table's `TableInfo` — the
images are complete, so the change behaves as REPLICA IDENTITY FULL regardless
of the artifact's recorded identity. `identityOf` decides "full" from the
relation alone (keys covering every column), never from the artifact, so level-2
read-set filtering and count neutrality apply to self-write images on
default-identity tables exactly as they do on FULL ones:

- insert: `{ command: 'insert', row: new }`.
- delete: `{ command: 'delete', row: old }`.
- update with a pre-image: `{ command: 'update', row: new, old }` paired by the
  key columns (an unpaired new image — a key changed — routes as insert and its
  orphaned old image as delete).
- update without a pre-image: `{ command: 'update', row: new, old: {} }` — an
  empty old object reads `undefined` for every column, which every consumer
  (trie `candidateKeys`, `matchChange` level 2 and level 3) treats as doubt.

A table over the cap (`cap + 1` rows came back) or one without a `TableInfo`
marks every registration on it (`markTableStale`). Routed ids are marked
directly — no per-xid buffering; the images are the committed transaction. Marks
obey the walker as any mark does (throttle window, rerun-while-running, exposure
floor on membership tables — the fast path is exactly the "consumed while
exposed" case the M7 race rule was built for).

### Knobs

`createClient({ subscribe: { selfWrite (true), selfWriteCap (256) } })`. Off,
the predicate is never set: mutation SQL is byte-identical to M3's, sinks are
inert.

## Decisions

| Decision                 | Choice                                 | Why                                                                                    |
| ------------------------ | -------------------------------------- | -------------------------------------------------------------------------------------- |
| Source of images         | The chain's own `returning *` / `sel`  | Already computed; no second read, no race with later writers.                          |
| Grouping                 | Per table × kind, `union all`          | Column count bounded by tables; `createMany` with N rows adds one column, not N.       |
| Old side without pre-img | `old: {}` (doubt)                      | One encoding every existing consumer already reads as "unknown".                       |
| Identity for images      | All columns, always                    | Complete images ⇒ FULL semantics; never a spurious drift warning.                      |
| Watched-tables predicate | Registration index at compile time     | Zero overhead for write-heavy processes with no live queries on those tables.          |
| Cap                      | 256 rows per table per statement, knob | A bulk write past it is table-wide anyway; shipping 100k images would dwarf the write. |
| Dedupe with replication  | Generic snapshot rule, nothing here    | The window coalesces; past it, `subscriptions.md` "Redundant marks" drops the copy.    |
| Transaction marks        | Buffered, flushed after COMMIT         | Pre-commit marks refresh into stale snapshots.                                         |
| Savepoint rollback       | Marks stay                             | Over-routes; tracking savepoint scopes buys little.                                    |

## Edge cases

- **Mutation matched nothing** (`__found` false, count 0): image lists are empty
  — nothing marks.
- **Soft delete / restore**: an update on `deleted_at` with a pre-image — both
  images route, so a subscription filtering `deletedAt: null` sees the row leave
  or return precisely.
- **Nested writes** (`create` with children, `connect`, through join rows, i18n
  shadow upserts): each written table is its own image group; shadow tables
  route through their synthesized `TableInfo` (M7).
- **Upsert**: the update branch has a pre-image, the create branch is an insert
  — two groups on one table.
- **`createMany` with `skipDuplicates`**: skipped rows return nothing from their
  CTE — no image, no mark.
- **Stream with `continueOnError`**: failed rows' statements produced no images;
  survivors flush at the stream's commit.
- **Subscription registered after the statement compiled** but before commit:
  its table had no watcher at compile time ⇒ no images ⇒ replication covers it.
  Sound; only the latency benefit is lost for that one write.
- **Transport down** (publication missing, reconnecting): self-writes still
  refresh their author's subscriptions — the acceptance suite runs on a client
  whose publication does not exist.
- **The same client also receives the replicated change**: a second mark; if the
  first refresh already ran (or is in flight with a snapshot that saw the
  transaction), the mark is redundant and dropped (`subscriptions.md` "Redundant
  marks") — no second SELECT.

## Out of scope

- Cross-process fast paths (a shared bus) — replication is that bus.
- Marks from `$execute`.
- A self-write-specific dedup of the replicated copy — the general rule covers
  it.

## Runtime notes

- Modules: `mutate.ts` (`Ctx.selfWrite` predicate, image columns in the closers,
  `CompiledMutation.images`), `execute.ts` (images read off the result row;
  `SelfWriteSink`, `ClientCore.sink`), `model-client.ts` (predicate from the
  engine, dispatch after execute), `transaction.ts` / `stream.ts` (buffering
  sinks flushed at commit), `query-promise.ts` (sink threaded through adoption),
  `live.ts` (`watches(key)`, `selfWrite(images)`), `mod.ts` (`selfWrite`,
  `selfWriteCap`). No type-layer changes.
- Acceptance (e2e, on a client whose publication does not exist so replication
  cannot help): create/update/delete/restore/upsert refresh the author's
  subscriptions; nested create marks child tables; membership precision holds (a
  self-write for a parent outside the result does not refresh); an update moving
  a row between parents refreshes both old and new parent lists (the pre-image);
  `updateMany`/`deleteMany`/`createMany` route per image; past the cap the table
  floors; `$transaction` callback marks at commit and not on throw; batch form
  and manual `$commit`/`$rollback`; `MutationStream` marks at finish;
  `selfWrite: false` leaves the author unrefreshed. With replication live: one
  statement per coalesced self-write (debug-hook count). Unit: image-column SQL
  pins (predicate on/off), old/new pairing including a key change, the `old: {}`
  doubt encoding through `matchChange`. Coverage gate unchanged.
