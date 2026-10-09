# Cancelling queries

A request that was abandoned — the browser navigated away, the HTTP client hung
up, a React effect was torn down — leaves cosmo waiting for a database that is
still working. On a small pool that is how one abandoned request becomes a
queue.

Every query and mutation takes a `signal`. An abort before the statement is
dispatched keeps it off the wire entirely; an abort while it is running sends
Postgres a cancel request, so the _backend_ stops, not just the client waiting
on it. The contract is [`specs/cancellation.md`](../specs/cancellation.md).

```ts
import process from 'node:process';
import { createClient, QueryCancelledError } from 'cosmo';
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

## A signal on any query

Pass the one your framework already gives you — `request.signal` in a fetch
handler, an `AbortController` you own in a component:

```ts
async function search(term: string, signal: AbortSignal) {
  return await client.post.findMany({
    where: { slug: { contains: term } },
    select: { id: true, slug: true },
    orderBy: { createdAt: 'desc' },
    signal,
  });
}
```

It works the same on every shape: `findOne`, both `findMany` modes, `count`,
`aggregate`, `groupBy`, `$raw`, the singular and bulk mutations, `restore`, the
`stream: true` forms, and `subscribe: true` reads.

```ts
const controller = new AbortController();
const signal = controller.signal;

await client.author.count({ signal });
await client.post.aggregate({ _count: true, signal });
await client.post.groupBy({ by: ['authorId'], _count: true, signal });
await client.comment.createMany({
  data: [{ postId: 1, authorId: 1, body: 'a' }],
  signal,
});
```

## Deadlines come free

`AbortSignal.timeout(ms)` is the standard way to say "not longer than this", and
cosmo needs no knob of its own for it:

```ts
const recent = await client.post.findMany({
  where: { publishedAt: { isNull: false } },
  take: 20,
  orderBy: { publishedAt: 'desc' },
  cursor: { id: 1 },
  signal: AbortSignal.timeout(2000),
});
```

That is a client-side deadline: it stops cosmo waiting and cancels the
statement. For a bound the _server_ enforces on a long statement, use a
transaction's `statementTimeout` ([Transactions](transactions/README.md)), which
is Postgres's own `statement_timeout`.

## A connection that stopped answering

A network path can stop delivering without closing: a failover that moves the
address, a NAT or firewall dropping its state, a partition. A statement on such
a connection gets no answer and no error — on Linux defaults TCP gives up after
about a quarter of an hour. A deadline is what bounds it:

- an aborted **read** rejects with your reason at the abort;
- an aborted **write** waits up to 2 s for its real outcome — one that committed
  resolves — and then rejects;
- 2 s after the cancel the driver gives up on the connection: what it still held
  fails with `CONNECTION_CLOSED`, and the pool opens a new one for what comes
  next.

To give every statement a deadline without threading signals, set `queryTimeout`
(milliseconds) on the client. A statement with no signal of its own is cancelled
past it and rejects with `QueryTimeoutError`; one with a signal keeps its own.
It covers live refreshes too, but not `stream: true` walks (signal those
yourself), transaction control statements or `$refresh`:

```ts
import { QueryTimeoutError } from 'cosmo';

const bounded = createClient<Models, { langs: 'en' | 'bn'; defaultLang: 'en' }>(
  {
    connection: process.env.DATABASE_URL!,
    metadata,
    custom,
    defaultLang: 'en',
    queryTimeout: 5000,
  },
);

async function countOrGiveUp(): Promise<number | null> {
  try {
    return await bounded.post.count();
  } catch (error) {
    if (error instanceof QueryTimeoutError) return null; // error.timeoutMs
    throw error;
  }
}
```

Pick it above your slowest legitimate statement: it is a deadline, not a hint.
Statements under a deadline (or a signal) wait for a free connection rather than
pipelining behind a busy one, which is what lets a cancel dequeue them.

## The rejection is your reason

cosmo rejects with the signal's own `reason`, so nothing is flattened: an
`AbortController` gives you the platform's `AbortError`, `AbortSignal.timeout`
gives a `TimeoutError`, and `controller.abort(yourError)` gives back exactly
`yourError`.

```ts
class Withdrawn extends Error {}

async function readOrGiveUp() {
  const controller = new AbortController();
  const pending = client.post.count({ signal: controller.signal });
  controller.abort(new Withdrawn('the reader left'));
  try {
    return await pending;
  } catch (error) {
    if (error instanceof Withdrawn) return 0;
    if (error instanceof DOMException && error.name === 'TimeoutError') {
      return 0; // AbortSignal.timeout fired
    }
    throw error;
  }
}
```

There is no `CancelledError` class: you withdrew the request, cosmo did not
fail. `QueryCancelledError` is the other direction — the _server_ stopping a
statement (a `statement_timeout`, someone's `pg_cancel_backend`) — and a cancel
cosmo performed for your signal never surfaces as that class.

## What is not cancelled

**A write that already succeeded.** If the abort loses the race, a mutation
resolves: a row that committed must not be reported as cancelled, because cosmo
cannot un-commit it. cosmo waits up to 2 s after the abort for that answer; a
read rejects at once, its result being of no use to you. Treat a cancelled
mutation as "unknown, probably not applied" and check, rather than assuming
nothing happened.

**A query you never awaited.** cosmo's queries are lazy — building one does not
touch the database — so aborting a signal on a query nobody awaited is a no-op.

**Anything through `$execute`.** Raw SQL is the driver's own tagged template; it
has a `.cancel()` of its own.

## A whole transaction

`signal` on `TransactionOptions` reaches every statement inside, in all three
forms, so a callback does not have to thread it into each query:

```ts
await client.$transaction(async (tx) => {
  const post = await tx.post.findOne({
    where: { id: 1 },
    select: { id: true },
  });
  if (post !== null) {
    await tx.comment.create({
      data: { postId: post.id, authorId: 1, body: 'in time' },
    });
  }
}, { signal: AbortSignal.timeout(5000) });
```

An abort cancels the statement in flight; the callback form then rolls back and
rejects with your reason. A query inside can still carry a `signal` of its own —
both apply, and whichever fires first wins. `BEGIN`, `COMMIT`, `ROLLBACK` and
`SAVEPOINT` are never cancelled.

## Streams and live queries

A `stream: true` read ends at the abort: the fetch in flight is cancelled and
the iteration throws your reason, which `for await` propagates like any other
failure.

```ts
async function copyPosts(signal: AbortSignal) {
  for await (
    const post of client.post.findMany({
      stream: { chunk: 500 },
      select: { id: true, slug: true },
      signal,
    })
  ) {
    void post;
  }
}
```

A bulk mutation stream stops too, and the mode decides what survives: the
default rolls the whole stream back, `continueOnError: true` stops the loop and
commits the rows that already applied.

For a subscription, the signal is its **lifetime** — an abort destroys it, which
is exactly what a component tear-down wants:

```ts
function watchPosts(signal: AbortSignal) {
  const posts = client.post.findMany({
    where: { authorId: 1 },
    subscribe: true,
    signal,
  });
  posts.on('data', (rows) => void rows);
  return posts; // destroy() still works; the abort just does it for you
}
```

That signal is read when the subscription is created: `patch()` recompiles the
query, it does not re-wire the lifetime.

## Observability

A statement cancelled in flight is a failed statement: `onQuery` fires with your
reason as `error`, and `$metrics().statements.errors` counts it. A query aborted
before dispatch fires nothing and counts nothing — it never became a statement.
A `signal` never affects which statement is compiled, so signalled and
unsignalled queries of the same shape share one statement-cache entry.
