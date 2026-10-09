# Transactions: Retry

Part of [Transactions](README.md).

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
certain ([errors](../errors/refusals.md#when-the-connection-fails)) — waiting a
random time before each retry that grows with the attempt: anywhere up to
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
