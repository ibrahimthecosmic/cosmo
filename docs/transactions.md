# Transactions

cosmo has three transaction forms, and they exist because they answer three
different questions. A **callback** is for work whose steps depend on each other
— read, decide, write — and it is all-or-nothing: resolve and cosmo commits,
throw and cosmo rolls back. A **batch** is for a list of independent queries you
want committed together. The **manual** client is for a workflow whose shape the
code decides as it goes, with savepoints for partial retreat.

On top of the form, `TransactionOptions` carries the four things production asks
for: the isolation level, a `retry` budget for serialization failures,
`statementTimeout` / `lockTimeout` so one statement cannot hold a connection
forever, and a `signal` to abandon the whole thing. The contract is
[`specs/transactions.md`](../specs/transactions.md).

```ts
import process from 'node:process';
import {
  ConcurrencyError,
  createClient,
  LockTimeoutError,
  QueryCancelledError,
} from 'cosmo';
import { metadata, type Models } from './cosmo.metadata.ts';
import { custom } from './custom.ts';

const client = createClient<Models, { langs: 'en' | 'bn'; defaultLang: 'en' }>(
  {
    connection: process.env.DATABASE_URL!,
    metadata,
    custom,
    defaultLang: 'en',
  },
);
```

## The callback form

The parameter is a client of its own — every model, every verb, on the
transaction's connection. Use it, not the outer `client`. A query on the outer
client would run outside the transaction, unable to see its writes, on a second
connection — and once as many requests are inside callbacks as the pool has
connections, every connection is held by a transaction waiting for another, and
nothing ever finishes. So the outer client refuses inside its own callbacks:
`client.user.count()` there throws a `CosmoError` that says to use the
callback's `tx`, and so do `client.$primary`, `client.$execute`, a live query
and a second `client.$transaction`. A different client, over its own pool, is
not refused. (The check needs `AsyncLocalStorage`; on workerd it needs the
`nodejs_compat` flag, and without it nothing is checked.)

```ts
const moved = await client.$transaction(async (tx) => {
  const post = await tx.post.findOne({
    where: { slug: 'hello-cosmo' },
    select: { id: true, authorId: true },
  });
  if (post === null) throw new Error('no such post');
  await tx.comment.create({
    data: { postId: post.id, authorId: post.authorId, body: 'first' },
  });
  return post.id;
});
```

Anything thrown rolls the transaction back and reaches the caller unchanged —
your own error, or a typed one from a statement inside. There is no
`$transaction` on the callback's client: a transaction does not nest, and
savepoints are the honest Postgres spelling of what nesting would mean (the
manual form has them).

Catching a statement's error inside the body does not undo it: Postgres has
already aborted the transaction, and every later statement fails with
`TransactionAbortedError`, whose `cause` is the error you caught. To carry on
past a failure, run the statement inside a savepoint on a manual transaction and
roll the savepoint back.

The one exception is a statement that never reached the server: a
`QueryTimeoutError` whose `started` is `false` timed out waiting behind an
earlier statement of the transaction, so nothing was aborted. Caught, it fails
only itself, and the transaction carries on and commits.

## Isolation, read-only, deferrable

Lowercase SQL spellings, the three levels Postgres actually honors. The options
land in the `BEGIN` itself.

```ts
await client.$transaction(async (tx) => {
  await tx.post.count({ where: { publishedAt: { isNull: false } } });
}, { isolationLevel: 'repeatable read' });

// The safest consistent read Postgres offers: DEFERRABLE is typed to its one
// meaningful combination, so nothing else compiles.
await client.$transaction(async (tx) => {
  await tx.author.findMany({ select: { email: true } });
}, { isolationLevel: 'serializable', readOnly: true, deferrable: true });
```

```ts
// @ts-expect-error deferrable needs serializable + readOnly
await client.$transaction((tx) => tx.post.count(), { deferrable: true });
// @ts-expect-error Postgres accepts the spelling but runs it as read committed
await client.$transaction((tx) => tx.post.count(), {
  isolationLevel: 'read uncommitted',
});
```

`readOnly: true` does not hide the mutation methods — a write inside one fails
with Postgres's own `cannot execute … in a read-only transaction`.

The runtime holds the same line for options the types never saw — a JS caller, a
pre-built variable, a value that came in with a request. The level lands in
`BEGIN` as written, so anything but the three spellings is refused before a
connection is taken, never escaped; the two flags are booleans; `deferrable`
needs its combination; and a misspelled option is named with the nearest one.
`{ isolation: 'serializable' }` used to run at the session's default level, as
if nothing had been asked.

## Retry

Under `serializable` (and `repeatable read`), Postgres refuses to guess: when
two transactions interleave in a way it cannot serialize, one of them is told to
start over with `40001`, and a deadlock ends the same way with `40P01`. cosmo
maps both to `ConcurrencyError`, and `retry` re-runs the callback for you:

```ts
const total = await client.$transaction(async (tx) => {
  const posts = await tx.post.count({ where: { authorId: 1 } });
  await tx.author.update({
    where: { id: 1 },
    data: { name: `author of ${posts}` },
  });
  return posts;
}, { isolationLevel: 'serializable', retry: true });
```

`retry: true` means ten attempts (the first plus nine more), retried on a
`ConcurrencyError` — or on a `ConnectionError` whose `retryable` is true: the
connection was lost (a failover, a terminated backend, an idle-transaction
timeout) before `COMMIT` was sent, so the server rolled the transaction back for
certain ([errors](errors.md#when-the-connection-fails)) — waiting a random time
before each retry that grows with the attempt: anywhere up to
`min(1000, 10 · 2^attempt)` ms — 20 ms after the first failure, 40 ms after the
second, up to a second. The wait matters once more than two transactions
compete: the losers of one round would otherwise restart together and collide
again. Twenty serializable transactions counting and then inserting on one hot
spot lost 16 of 20 with three immediate attempts, half with ten immediate ones,
and none with the default; forty lost none either. The object form sets any of
the three, and takes the defaults for the rest:

```ts
await client.$transaction(async (tx) => {
  await tx.post.updateMany({ where: { authorId: 1 }, data: { tags: [] } });
}, {
  isolationLevel: 'serializable',
  retry: {
    attempts: 5,
    delay: (attempt) => 2 ** attempt * 25, // 50ms, 100ms, 200ms, …
    on: (error) =>
      error instanceof ConcurrencyError || error instanceof LockTimeoutError,
  },
});
```

Every attempt is a whole transaction: its own `BEGIN`, its own client, its own
rollback. Two things follow. **Use the callback's parameter, never a `tx` you
stashed** — attempt 2's client is not attempt 1's. And **the callback has to be
idempotent**: cosmo can roll back the database, not the email you sent from
inside it. Move side effects after the transaction, or make them safe to repeat.

When the budget runs out, the last attempt's error is thrown as it was raised.
`$metrics().transactions` reports the loop: `count` is every attempt that
reached its `BEGIN`, `retries` every attempt after a first, so `retries / count`
is your contention rate. `failed` counts the attempts that did not commit, and
`commitErrors` the ones among them that `COMMIT` itself refused.

To turn retry off in a config object, leave it out or set `attempts: 1`;
`retry: false` is refused rather than read — it used to mean the object form
with every default. `delay: () => 0` retries at once, which is what every retry
did before v0.15.0.

`retry` is the callback form's alone — a batch's queries dispatch once by
contract, and a manual transaction has no callback to re-run:

```ts
// @ts-expect-error retry is callback-form only
await client.$transaction([client.post.count()], { retry: true });
```

## Timeouts

`statementTimeout` and `lockTimeout` are milliseconds, emitted as `SET LOCAL`
immediately after `BEGIN`:

```sql
begin isolation level serializable;
set local statement_timeout = 5000;
set local lock_timeout = 1000;
```

```ts
await client.$transaction(async (tx) => {
  await tx.post.update({
    where: { slug: 'hello' },
    data: { tags: { push: 'edited' } },
  });
}, { statementTimeout: 5000, lockTimeout: 1000 });
```

`SET LOCAL` reverts at `COMMIT`, so the connection goes back to the pool
carrying your session's own values — a plain `SET` would leak the knob into
every later query on it. A statement that runs past `statementTimeout` fails
with `QueryCancelledError` (`57014`); a lock wait past `lockTimeout` fails with
`LockTimeoutError` (`55P03`). Both are the server's decision, which is the
point: a client-side timer cannot stop a backend that has stopped answering.

```ts
try {
  await client.$transaction(async (tx) => {
    await tx.post.findMany({ include: { Comments: true } });
  }, { statementTimeout: 250 });
} catch (error) {
  if (error instanceof QueryCancelledError) {
    error.code; // '57014'
    error.cause?.message; // 'canceling statement due to statement timeout'
  }
}
```

A lock wait counts against `statement_timeout` too, so a `lockTimeout` above it
never fires. `0` means "no limit" and is emitted when you ask for it, which is
how you override a session or role default for one transaction.

## The batch form

An array of not-yet-awaited queries, run sequentially in one transaction, with
the results typed element by element:

```ts
const [posts, author, comment] = await client.$transaction([
  client.post.count({ where: { authorId: 1 } }),
  client.author.findOne({ where: { id: 1 }, select: { email: true } }),
  client.comment.create({
    data: { postId: 1, authorId: 1, body: 'batched' },
    select: { id: true },
  }),
]);
posts; // number
author; // { email: string } | null
comment; // { id: number }
```

This is what cosmo's lazy queries are for: a model method builds a query and
dispatches it on the first `await`, so a batch can adopt one that has not run
yet and re-route it onto the transaction's connection. A `$execute` statement is
lazy the same way, so it can be a member too — Prisma's `$executeRaw` in a
batch:

```ts
const [, touched] = await client.$transaction([
  client.post.update({ where: { id: 1 }, data: { title: 'renamed' } }),
  client.$execute`UPDATE authors SET name = name WHERE id = ${1} RETURNING id`,
]);
```

A plain `Promise` has already started, so it cannot be batched:

```ts
declare const fetched: Promise<number>;
// @ts-expect-error only undispatched cosmo queries are batchable
await client.$transaction([fetched]);
```

Awaiting a query and then batching it is a runtime error for the same reason.
Streams and subscriptions are excluded structurally — both outlive a
transaction.

## The manual form

Options alone (or nothing) return a client with `$commit`, `$rollback` and
`$savepoint`. The options come alone: `$transaction(options, fn)` — the
options-first order some libraries use — is refused, where it used to open a
manual transaction and never run `fn`. You own the lifetime, including on the
error paths:

```ts
const tx = await client.$transaction({ isolationLevel: 'repeatable read' });
try {
  await tx.author.update({ where: { id: 1 }, data: { name: 'renamed' } });
  const savepoint = await tx.$savepoint('import');
  try {
    await tx.comment.createMany({
      data: [{ postId: 1, authorId: 1, body: 'imported' }],
    });
    await savepoint.release(); // fold it into the transaction
  } catch {
    await savepoint.rollback(); // keep the rename, drop the import
  }
  await tx.$commit();
} catch (error) {
  await tx.$rollback();
  throw error;
}
```

The `catch` is safe even when `$commit()` itself fails — a deferred constraint,
a serialization failure. A failed COMMIT has already rolled the transaction
back, so the `$rollback()` after it resolves and sends nothing; so does a second
`$rollback()`. One cancelled at its start (a DBA's `pg_cancel_backend`, a
pooler) leaves the session in its transaction instead; cosmo closes that
connection, which rolls it back, and the `QueryCancelledError` says nothing was
committed.

A savepoint name is yours, quoted as written, up to 63 bytes in UTF-8 — what
Postgres keeps of a name. A longer one is refused rather than cut: two names
sharing their first 63 bytes would be one savepoint.

Once `$commit` or `$rollback` has been called, the transaction is over and its
connection is back in the pool, serving other requests. Everything on the ended
transaction refuses with a `CosmoError` naming how it ended, and sends nothing:
`$commit` again, `$rollback` after a COMMIT that succeeded, `$savepoint`, a
savepoint handle's `release()` / `rollback()`, `$execute`, and every query built
on `tx` (awaited for the first time after the end). The same goes for a
callback-form client that escaped its callback. Before this, such a statement
ran on the pooled connection, inside whichever transaction held it then: a late
`$rollback()` rolled back another request's work.

Savepoints nest by creation order, and rolling back to an earlier one discards
the later ones — Postgres's semantics, which a handle cannot encode. A handle
used after an outer rollback is a Postgres error; one used after `$commit` /
`$rollback` is refused, as above.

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

See [`specs/row-locking.md`](../specs/row-locking.md) for the exact rules, and
[Queues and background work](queues.md) for a worker built from them.

## Cancelling one

`signal` covers every statement the transaction dispatches, in all three forms —
see [Cancellation](cancellation.md):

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
