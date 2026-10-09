# Transactions: The manual form

Part of [Transactions](README.md).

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
