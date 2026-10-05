# Row locking — `lock` on reads, the claim form of the bulk verbs

## Overview

Two patterns every queue, ledger or booking system reaches for had no typed
spelling: **read-then-write consistency** (`SELECT … FOR UPDATE`, so the rows a
transaction read cannot change under it before it writes) and **claiming work**
(`SELECT … FOR UPDATE SKIP LOCKED LIMIT n`, so a pool of workers takes disjoint
rows without blocking on each other). The only way was `$execute`, which loses
the typed result, the include tree and the read machinery. Drizzle ships
`.for('update', { skipLocked })`; Prisma users write raw SQL.

This spec adds two things. A **`lock` knob on `findOne` / `findMany`** that
exists only on a transaction's clients and appends Postgres's locking clause to
the statement cosmo already compiles. And a **claim form on `updateMany` /
`deleteMany`** — `limit`, an optional `orderBy`, and `lock` for the wait policy
— so one statement picks a bounded, ordered, locked set of rows and acts on it.

## Goals

- **The same statement, locked.** `lock` changes nothing about what a read asks
  — projection, includes, `where`, `orderBy`, pagination, `lang`, soft-delete
  visibility and pruning compile exactly as without it; the clause trails the
  statement.
- **Every mode Postgres has**: `update`, `no key update`, `share`, `key share`;
  the wait policy `skipLocked` or `nowait`.
- **Only where it means something.** A lock outside a transaction is released
  when the statement ends. The knob is typed onto the clients a `$transaction`
  hands out — the callback's parameter and the manual client — and rejected on
  the client itself and on `$primary`, at compile time and at call time.
- **The claim form is one statement**, atomic on any client: the rows are
  picked, locked and written by the same CTE chain, so two claimants can never
  agree on a row.

## Non-goals

- **No lock on `count`, `aggregate`, `groupBy`, `$raw` or a live query.**
  Postgres refuses `FOR UPDATE` with aggregates and `DISTINCT`; `$raw`'s root is
  a subquery with no row to lock; a subscription never locks — it would hold
  every row of every refresh.
- **No table-level locks** (`LOCK TABLE`) and no advisory locks — `$execute`.
- **No lock on the batch `$transaction`.** Its `QueryPromise`s are built on the
  plain client, where `lock` is rejected before adoption can move them.
- **No `mode` on the bulk claim.** A mutation locks its rows `FOR UPDATE`
  regardless; the claim's `lock` only chooses how the pick waits.
- **No `limit` on the singular verbs or `restoreMany`**; no `orderBy` on a bulk
  verb without `limit` — an order without a bound changes nothing, so the pair
  is never-blocked rather than ignored.

## Approach

### Types (`query.ts`, `client.ts`)

```ts
export type LockMode = 'update' | 'no key update' | 'share' | 'key share';
export type LockWait =
  | { skipLocked?: boolean; nowait?: never }
  | { nowait?: boolean; skipLocked?: never };
/** The bare mode locks and waits; the object form adds the wait policy. */
export type LockKnob = LockMode | ({ mode: LockMode } & LockWait);

// Live only on a transaction's clients; never-blocked elsewhere. A locked
// read cannot `subscribe` and cannot `distinct`.
export type Lockable<InTx extends boolean> = InTx extends true
  ? { lock?: never } | { lock: LockKnob; subscribe?: never; distinct?: never }
  : { lock?: never };

// The claim form of updateMany / deleteMany.
export type BulkClaim<Model> =
  & ({ limit?: never; orderBy?: never } | {
    limit: number;
    orderBy?: OrderBy<Model>;
  })
  & { lock?: LockWait };
```

`InTx` is a third parameter of `BaseClient` (default `false`), threaded into
`ModelClient` and intersected with `FindOneQuery` / `FindManyQuery` at the
method: `TransactionClient` is `BaseClient<M, L, true>`, and the callback form's
parameter is typed the same. `Client` and `$primary` stay `false`.
`ReadonlyModelClient` (views, materialized views) does not take the knob.

### Client surface

```ts
// Read-then-write: the rows cannot change under the transaction.
await client.$transaction(async (tx) => {
  const seat = await tx.seat.findOne({ where: { id }, lock: 'update' });
  if (seat?.status !== 'free') throw new Error('taken');
  await tx.seat.update({ where: { id }, data: { status: 'held', holderId } });
});

// A worker claims the next job without blocking on other workers.
const job = await tx.job.findOne({
  where: { status: 'queued' },
  orderBy: { createdAt: 'asc' },
  lock: { mode: 'update', skipLocked: true },
});

// Fail fast instead of waiting on a lock another session holds.
await tx.invoice.findMany({ where: { accountId }, lock: { mode: 'share', nowait: true } });

// The claim form: one statement picks, locks and updates ten jobs, in order,
// skipping any another worker already holds — on any client, no transaction
// needed.
const claimed = await client.job.updateMany({
  where: { status: 'queued' },
  data: { status: 'running', workerId },
  limit: 10,
  orderBy: { createdAt: 'asc' },
  lock: { skipLocked: true },
});
// … or streamed, to see which rows were taken:
client.job.updateMany({ …, limit: 10, lock: { skipLocked: true }, stream: true, select: { id: true } });

// Compile errors:
client.job.findMany({ lock: 'update' }); // not a transaction client
client.$primary.job.findMany({ lock: 'update' }); // nor is $primary
tx.job.findMany({ lock: 'update', subscribe: true }); // a live query never locks
tx.job.findMany({ lock: 'update', distinct: ['status'] }); // FOR UPDATE + DISTINCT
tx.job.findMany({ lock: { mode: 'update', skipLocked: true, nowait: true } }); // one policy
client.job.updateMany({ where, data, orderBy: { id: 'asc' } }); // orderBy needs limit
client.job.deleteMany({ where, lock: { mode: 'update' } }); // the pick is always FOR UPDATE
```

## Runtime

### Reads (`compile.ts#lockClause`)

- `findMany` (both modes) and `findOne` append `for <mode> of <root alias>` plus
  `skip locked` / `nowait` after their limits — Postgres accepts the locking
  clause on either side of `LIMIT`. **Only the root is named**: includes and the
  i18n fallback are `left join lateral` subqueries, the nullable side of an
  outer join, which Postgres refuses to lock. `distinct` wraps the level in an
  outer `select * from (…)` with no root to name, hence the exclusion.
- Every part of the clause is **shape**, not value (`statement-cache.md`): the
  text changes with the mode and the policy, so a locked and an unlocked read
  are different cache entries.
- Guards for untyped callers, all `CosmoError`: an unknown mode, `lock` with a
  non-empty `distinct`, both wait policies, `lock` on `$raw`, and — at the model
  client, before anything compiles — `lock` on a client whose scope is not a
  transaction's (`ClientCore.transaction`, set by `$transaction` on the scopes
  it builds) or together with `subscribe`.
- `stream: true` with `lock` is allowed: the same statement runs through the
  cursor on the transaction's connection, and rows lock as they are fetched.

### The claim form (`mutate.ts#claimClause`)

The bulk verbs already snapshot their rows into a `sel` CTE
(`select tableoid, ctid, * from t where …`) and act on that set by
`(tableoid, ctid)`. The claim appends to that CTE:

```sql
with "w1" as (select … from "public"."jobs" as "t0" where "t0"."status" = $1
              order by "t0"."created_at" asc limit $2 for update of "t0" skip locked),
     "w3" as (update "public"."jobs" as "u2" set … where ("u2".tableoid, "u2".ctid) in
              (select __toid, __tid from "w1") returning "u2".*)
select (select count(*) from "w1") as n
```

- With `limit`, the pick is **always** `for update`: two claimants must not
  agree on the same rows before their updates reach them. `lock` chooses the
  wait policy. `lock` without `limit` still locks the whole pick, so
  `skipLocked` skips rows another transaction holds and `nowait` fails fast;
  neither knob given leaves today's SQL untouched.
- `limit` is a **value** (`$n`, positive integer, checked); `orderBy` and the
  policy are shape. `orderBy` compiles through the read compiler's `buildOrder`
  — relation columns, `_count`, `$sql` expressions included.
- `stream: true` on the bulk verbs runs the same pick as a statement of its own,
  first in the stream's transaction (`stream.ts#matchedKeys`: the `where`, the
  `orderBy` and `limit`, `for update` with the wait policy), then writes the
  picked rows by key, a slice of up to 1,000 per statement (B285 — a 10-row
  claim is two statements; `mutations.md` "Execution contract"). The rows stay
  locked until the stream commits, so a streamed claim reports exactly the rows
  it took, and concurrent streamed claimants take disjoint rows. Without `limit`
  or `lock` the pick still locks (B208: it used to be an unlocked `findMany` of
  `where` alone, so `limit`, `orderBy` and `lock` were dropped and every
  claimant wrote every row).
- The CTE is referenced twice (the action and the count), so Postgres
  materializes it once: the pick happens exactly once per statement.

### Errors

`nowait` on a row another session holds raises SQLSTATE **55P03**, the same code
`lock_timeout` uses — it surfaces as `LockTimeoutError` (`errors.md`).
Postgres's own `FOR UPDATE` rejections (a view that is not updatable, a
set-returning projection) pass through as `DatabaseError` like any server error.

## Decisions

| Decision                       | Choice                                               | Why                                                                                                                                  |
| ------------------------------ | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Where the knob is typed        | Transaction clients only (`InTx` on `BaseClient`)    | A lock that ends with its statement is a bug waiting to be found in production; the type layer says so at the call site.             |
| Spelling                       | `lock: 'update'` or `{ mode, skipLocked \| nowait }` | The bare mode covers the common case; one object for the rest, with the exclusive pair never-blocked.                                |
| What the clause names          | The root alias only                                  | Postgres refuses to lock the nullable side of an outer join, and every include is one.                                               |
| `distinct`                     | Excluded                                             | Postgres refuses `FOR UPDATE` with `DISTINCT`, and the distinct form has no root at the outer level anyway.                          |
| `subscribe`                    | Excluded                                             | A live query would hold every row of every refresh for the life of the subscription.                                                 |
| `stream`                       | Allowed                                              | A cursor over a locked read is how a large batch is walked inside one transaction.                                                   |
| Bulk pick with `limit`         | Always `for update`                                  | Without it two bounded claims can pick the same rows and both update them once the first commits (READ COMMITTED re-checks the row). |
| Bulk `lock` shape              | Wait policy only                                     | The mutation's own lock is `FOR UPDATE`; a weaker pick lock would be overwritten by the write anyway.                                |
| `orderBy` on a bulk verb       | Only with `limit`                                    | An order without a bound picks the same set; a dead knob is rejected, not ignored.                                                   |
| Which clients take the claim   | All of them                                          | One statement is atomic on its own; the claim is the transaction-free way to take work.                                              |
| Batch `$transaction` and locks | No                                                   | Its promises are built on the plain client, and a lock is rejected there at construction.                                            |

## Edge cases

- **`limit` plus `FOR UPDATE` can pick fewer rows than the bound.** Postgres's
  documented behaviour: a row locked and then found not to match its predicate
  (another session changed it) is dropped, not replaced. A worker loop asks
  again.
- **`findOne` is `limit 1 for update`**: with `skipLocked` it is the smallest
  claim there is.
- **The cursor form** locks the page it returns; the anchor row, when included,
  is locked like the rest.
- **Soft-deleted rows** are outside the pick by default, as in any read;
  `withDeleted` widens the pick and the lock alike.
- **A translated model** locks its base row only; the shadow rows the fallback
  chain reads are the lateral's, not named by the clause.
- **`$transaction` retry** re-runs the callback in a fresh transaction, locks
  included; `40001` / `40P01` from a lock conflict under `serializable` is
  exactly what `retry` is for.

## Interactions

- **`transactions.md`**: the clients it hands out are `BaseClient<M, L, true>`;
  `lockTimeout` bounds how long a plain (non-`nowait`) lock waits.
- **`mutations.md`**: the bulk verbs gain the claim form; the singular verbs and
  `restoreMany` do not.
- **`statement-cache.md`**: the clause and the policy are shape; `limit` is a
  value.
- **`streaming-reads.md`**: a locked read streams.
- **`subscriptions.md`**: exclusive with `subscribe`.
- **`errors.md`**: `nowait` failures are `LockTimeoutError`.
- **`raw-sql.md`**: `$raw` does not lock; `orderBy.$sql` orders a claim.
