# Transactions: Locking rows

Part of [Transactions](README.md).

## Locking rows

Inside a transaction, a read can lock the rows it returns with `lock`: the bare
mode (`'update'`, `'no key update'`, `'share'`, `'key share'`), or an object
adding one wait policy — `skipLocked` to leave out rows another transaction
holds, `nowait` to fail instead of waiting. The knob exists only on the clients
a transaction hands out; on the client itself it does not compile, because a
lock outside a transaction ends with the statement.

```ts
await client.$transaction(async (tx) => {
  const post = await tx.post.findOne({ where: { id: 1 }, lock: 'update' });
  if (post !== null) {
    await tx.post.update({
      where: { id: 1 },
      data: { tags: [...post.tags, 'reviewed'] },
    });
  }
});

// A worker takes the next unclaimed row without blocking on other workers.
await client.$transaction(async (tx) => {
  const next = await tx.comment.findOne({
    where: { body: { startsWith: 'todo:' } },
    orderBy: { id: 'asc' },
    lock: { mode: 'update', skipLocked: true },
  });
  next?.id;
});

// @ts-expect-error a lock needs a transaction client
client.post.findMany({ lock: 'update' });
```

`nowait` on a row another session holds raises `LockTimeoutError`, the same
class a `lockTimeout` produces. Includes ride along — only the root rows are
locked, never the related rows a lateral join reads — and a locked read can
`stream`. It cannot `subscribe` (a live query never locks) or `distinct`.

The **claim form** does the whole pick-lock-write in one statement, on any
client: `limit` bounds the rows `updateMany` or `deleteMany` touch, `orderBy`
says which ones, and `lock` sets the wait policy on the pick — the pick is
always `for update`, so two claimants never take the same rows.

```ts
const claimed: number = await client.comment.updateMany({
  where: { body: { startsWith: 'todo:' } },
  data: { body: 'in progress' },
  limit: 10,
  orderBy: { id: 'asc' },
  lock: { skipLocked: true },
});
claimed;
// @ts-expect-error orderBy on a bulk verb needs limit
client.comment.deleteMany({ where: {}, orderBy: { id: 'asc' } });
```

See [`specs/row-locking.md`](../../specs/row-locking.md) for the exact rules,
and [Queues and background work](../queues.md) for a worker built from them.

## Cancelling one

`signal` covers every statement the transaction dispatches, in all three forms —
see [Cancellation](../cancellation.md):

```ts
await client.$transaction(async (tx) => {
  await tx.post.findMany({ where: { authorId: 1 } });
}, { signal: AbortSignal.timeout(30_000) });
```

An abort cancels the statement in flight, and the callback form rejects with the
signal's reason and rolls back at once — even when the callback is not running a
statement but waiting on something else, an HTTP call or a lock in your app. So
`AbortSignal.timeout(ms)` is a deadline for the whole callback: past it the
connection is back in the pool. The callback itself cannot be stopped and runs
on; every statement it issues after the abort is refused before it reaches a
connection. The control statements — `BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT`
— are never cancelled: an interrupted `COMMIT` would leave you unable to say
whether the transaction committed.

## A transaction that never ends

A callback that awaits something which never settles holds its connection for as
long as it waits. Two of them on a pool of two, and every other query waits for
a connection — with `queryTimeout` set, each fails with a `QueryTimeoutError`
whose `started` is `false` and whose message prints the pool
(`busy 2, idle 0, waiting 1`): the query never ran, so raising the timeout only
lengthens the wait. Three guards, from the nearest:

- **A `signal` on the transaction** (above): the deadline the callback cannot
  outlive.
- **`$metrics().pool`**: `busy` at `max` with `waiting` callers is a starved
  pool, whatever the queries are.
- **`idle_in_transaction_session_timeout`** on the server: Postgres ends a
  session that has sat inside a transaction, idle, for longer than it — the
  guard for a process that hung or a callback without a signal. Set it for the
  role the app connects as
  (`alter role app set
  idle_in_transaction_session_timeout = '60s'`); the
  transaction's next statement then fails and the connection is replaced.

## What a transaction does not change

Live queries still see the work exactly once, at `COMMIT`: a mutation inside a
transaction buffers its row images and marks subscriptions when the transaction
commits, so a rolled-back write never triggers a refresh. `$execute` lives on
every client, transaction clients included, so raw SQL can ride a typed
transaction — it is the driver's own tagged template, so the typed error classes
and `signal` do not reach it, but `SET LOCAL` does.
