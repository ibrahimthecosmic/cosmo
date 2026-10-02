# Partitions

## Overview

Introspection surfaces partition children (`pg_inherits` aggregated into a
`partitions` array per table), but the type layer has no notion of a partitioned
table. Postgres prunes partitions from `WHERE`; a query that forgets to
constrain the partition key silently scans every partition.

This spec adds a **`PartitionKey<T>` column tag** and an **opt-in strict mode**:
a query-level `pruned: true` flag that makes the partition-key column(s)
_required_ in `where` at compile time. Default behavior is unchanged —
cross-partition scans stay legal and unannotated. Prisma has no partition
support at all; this design is our own.

## Goals

- Declare partition-key columns with a tag, like `PKey`/`FKey`; key selectors
  (`PartitionKeyKey`, `PartitionKeyPart`) fall out of `KeyOfType` for free.
- `pruned: true` on where-bearing reads (`findOne`, `findMany`, `count`,
  `aggregate`, `groupBy`) and bulk mutations (`updateMany`, `deleteMany`,
  `restoreMany`) turns the partition-key entries of `where` from optional to
  required. Singular mutation forms are unique-keyed and pruning is bulk-only
  (specs/mutations.md) — they tombstone the flag (`pruned?: never`).
- On models with no `PartitionKey` column, `pruned` is rejected outright.
- Composite partition keys require **all** tagged columns under `pruned: true`.

## Non-goals

- **No explicit partition targeting** (`partition: 'events_2025'`): Postgres
  prunes from `WHERE`; naming physical children couples app code to partition
  names that churn monthly.
- No modeling of partition _strategy_ (RANGE/LIST/HASH) or bounds — the tag
  marks which columns partition the table, nothing more.
- No child-partition models: children are transparent through the parent, as in
  Postgres.
- No enforcement by default — `pruned` is opt-in per call site.

## Approach

### The tag (`src/types/core.ts`)

```ts
export type PartitionKeyTag = { __partitionKey: true };
export type PartitionKey<Type> = Type & PartitionKeyTag;

export type PartitionKeyKey<Model> = KeyOfType<Model, PartitionKeyTag>;
export type PartitionKeyPart<Model> = Pick<Model, PartitionKeyKey<Model>>;
```

Joins the `Tag` union so `Unwrap`/`UnwrapModel` strip it like any tag. It
composes with existing tags — on a partitioned table whose PK must contain the
partition key (a real Postgres rule for unique constraints), the column is
tagged twice:

```ts
interface PageView {
  id: PKey<Auto<Numeric<number>>>;
  occurredAt: PKey<PartitionKey<Date>>; // in the PK *and* the partition key
  path: string;
  userId: Nullable<Numeric<number>>;
}
```

### The strict flag (`src/types/inputs.ts` + `src/types/query.ts`)

```ts
// inputs.ts
export type PrunedWhere<Model> = {
  [Key in PartitionKeyKey<Model>]-?: NonNullable<WhereCondition<Model>[Key]>;
};

export type PartitionPruning<Model> = [PartitionKeyKey<Model>] extends [never]
  ? { pruned?: never } // not partitioned: flag rejected
  : { pruned?: false } | { pruned: true; where: PrunedWhere<Model> };
```

Intersected onto every where-bearing query type, e.g.:

```ts
export type FindOneQuery<Model> =
  & QueryCommon<Model>
  & PartitionPruning<Model>
  & { where?: Where<Model>; orderBy?: OrderBy<Model>; subscribe?: true };
```

With `pruned: true`, the branch's required `where` intersects the base optional
`where` — `where` becomes required and must include every partition-key column
(operators allowed: a range like `{ gte, lt }` is the typical pruning
predicate). Both `findMany` pagination branches get the fragment, so pruning
composes with cursor pagination.

### Client-surface examples

```ts
// unannotated cross-partition scan — legal, as today
client.pageView.findMany({ where: { path: '/home' } });

// strict: partition key must appear in where
client.pageView.findMany({
  pruned: true,
  where: {
    occurredAt: { gte: new Date('2026-01-01'), lt: new Date('2026-02-01') },
    path: '/home',
  },
  page: 1,
  pageSize: 50,
});

void client.pageView.deleteMany({
  pruned: true,
  where: { occurredAt: { lt: new Date('2025-01-01') } }, // retention job
});

// compile errors:
client.pageView.findMany({ pruned: true, where: { path: '/home' } }); // key missing
client.user.findMany({ pruned: true, where: { id: 1 } }); // user isn't partitioned
client.pageView.update({
  where: { id: 1, occurredAt: new Date('2026-01-01') },
  data: { path: '/x' },
  pruned: true, // singular forms tombstone pruned — bulk-only
});
```

## Decisions

| Decision           | Choice                                     | Why                                                                                                                                |
| ------------------ | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| Declaration        | Column tag (`PartitionKey<T>`)             | Consistent with `PKey`/`FKey`; selectors fall out of existing `KeyOfType` machinery.                                               |
| Enforcement        | Advisory by default, `pruned: true` opt-in | Hard requirement fights legitimate cross-partition scans (admin jobs, global aggregates); advisory-only has no compile-time story. |
| Flag scope         | Where-bearing reads + bulk mutations       | Unpruned bulk `update`/`delete` are the costliest mistakes; singular forms are unique-keyed, so bulk-only there.                   |
| Explicit targeting | Rejected                                   | `WHERE`-based pruning is the Postgres model; partition names churn.                                                                |
| Composite keys     | All tagged columns required under `pruned` | Falls out of the mapped type; matches multi-column partition keys.                                                                 |
| Flag name          | `pruned`                                   | Short; only inhabitable on partitioned models, so context is unambiguous.                                                          |

## Edge cases

- **`pruned: true` requires the key at the top level of `where`** — a predicate
  buried in `OR` branches doesn't count (mirrors what the planner can reliably
  prune); the mapped type naturally enforces this.
- **Non-partitioned models**: `pruned` is `never`-typed, so even `pruned: false`
  on `client.user.findMany` is a compile error.
- **`PKey<PartitionKey<T>>` composition**: both selectors see the column;
  `UniqueWhere` (cursor pagination, `upsert`) then includes the partition column
  — consistent with Postgres requiring unique constraints to contain the
  partition key.
- **Nested relation reads** don't carry `pruned` (they ride
  `OffsetFindManyQuery`, which gets the fragment for its own model).
- **`Auto` + `PartitionKey`** compose like any tags; `Unwrap` order is
  irrelevant.
- **Foreign keys declared on partitions, not on the parent** (backlog B115; user
  decision 2026-09-27: lift). Before Postgres 11 a partitioned table could not
  carry a foreign key, so schemas from then declare it on each partition, and
  dump and restore keep that shape. Pagila's `payment` has its three on 6 of 55
  partitions. `pull` reads the direct partitions' own foreign keys
  (`conparentid = 0`, not copies of the parent's) and lifts each onto the parent
  as a relation with its inverse. The key is one fact about the column,
  whichever partitions enforce it. It is not lifted when the parent's own
  foreign key covers those columns (that one is the relation), or when the
  partitions point the same columns at more than one target. A lifted relation
  carries a JSDoc line in the base file,
  `From a foreign key declared on partitions of public.payment (6 of 55), not on the table itself.`,
  and is otherwise an ordinary relation: include, filters, aggregates and live
  queries all work, because cosmo joins on the columns and never needs the
  constraint. A sub-partitioned partition counts through its own declared keys,
  not through its leaves'.

- **Live queries and retention** (B247; user decision 2026-10-02: install,
  degrading). The publication holds the parent with
  `publish_via_partition_root`, which covers every partition (one created later
  too) but drops a leaf's `TRUNCATE`, and DDL never travels.
  `subscription-setup` installs, per schema holding a partitioned model, a
  `__cosmo_marks` table (published; each insert names a table, which the client
  — direct stream and relay alike, `wire.ts#markOf` — reads as the whole-table
  mark a truncate is), a `SECURITY DEFINER` function writing to it, an
  `AFTER TRUNCATE … FOR EACH
  STATEMENT` trigger on every leaf named
  `__cosmo_mark_<root oid>`, and two event triggers: `ddl_command_end` on
  `ALTER TABLE` / `CREATE TABLE` (an alter of a partitioned table — `DETACH` /
  `ATTACH` — marks its root; any leaf without the trigger gets it) and
  `sql_drop` on `DROP TABLE` (a dropped leaf trigger's name carries the root's
  oid, the one fact `sql_drop` still reports). Every function swallows its own
  failure as a `WARNING`: retention DDL must never fail because of cosmo. Marks
  older than a day are deleted as new ones are written. A logical message would
  need no table, but pgoutput delivers one only from Postgres 14 on (the floor
  is 13). Event triggers take a superuser: without one setup logs the gap
  (DETACH / ATTACH / DROP unseen, `reload()` is the remedy) and installs the
  rest.

## Runtime

- Planner-level guarantees are not typed: `pruned: true` proves the predicate
  _exists_, not that Postgres can prune with it (a non-sargable expression still
  scans).
