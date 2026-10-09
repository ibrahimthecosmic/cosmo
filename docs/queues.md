# Queues and background work

For most apps, a table of jobs and a few workers is a sufficient job queue.
Postgres provides the parts that make it correct: row locks that let workers
skip each other's jobs, a clock every worker shares, transactions, and
LISTEN/NOTIFY. This guide puts cosmo's pieces of that together, in the order a
worker uses them. Two of the pieces are traps, and the guide says where: session
advisory locks on a pool, and a worker host's clock.

The claim form and row locks are specified in
[`specs/row-locking.md`](../specs/row-locking.md); the
[Transactions](transactions/README.md) guide has the rest of the locking story.

## The table

<!-- docs-check: skip -->

```sql
create table jobs (
  id bigserial primary key,
  queue text not null default 'default',
  status text not null default 'queued',   -- queued | running | done | failed
  payload jsonb not null default '{}',
  attempts int not null default 0,
  run_at timestamptz not null default now(),
  locked_at timestamptz,
  locked_by text,
  last_error text
);
create index jobs_ready on jobs (status, run_at);
```

The examples use this model and a client over it:

<!-- docs-check: no-run -->

```ts
import type {
  Auto,
  Client,
  Json,
  JsonPure,
  ModelEntry,
  Nullable,
  Numeric,
  PKey,
} from 'cosmo';

interface Job {
  id: PKey<Auto<Numeric<number>>>;
  queue: Auto<string>;
  status: Auto<string>;
  payload: Auto<Json<JsonPure>>;
  attempts: Auto<Numeric<number>>;
  runAt: Auto<Date>;
  lockedAt: Nullable<Date>;
  lockedBy: Nullable<string>;
  lastError: Nullable<string>;
}
declare const queue: Client<{ job: ModelEntry<Job> }>;
declare function run(payload: unknown): Promise<void>;
```

## Claiming jobs

A claim picks the next jobs, locks them, and marks them taken, all in one step,
so two workers never take the same job. The **claim form** of `updateMany` does
this in one statement: `limit` bounds the rows, `orderBy` says which ones, and
`lock: { skipLocked: true }` makes a worker pass over the rows another worker
holds instead of waiting for them:

<!-- docs-check: no-run -->

```ts
const taken: number = await queue.job.updateMany({
  where: {
    status: 'queued',
    $sql: (col, sql) => sql`${col('runAt')} <= now()`,
  },
  data: {
    status: 'running',
    lockedAt: { now: true },
    lockedBy: 'worker-1',
    attempts: { increment: 1 },
  },
  limit: 10,
  orderBy: { runAt: 'asc' },
  lock: { skipLocked: true },
});
```

That returns a count. A worker needs the jobs themselves, so add `stream: true`
and await it for the claimed rows. The stream runs two statements: the pick
(`for update skip locked`) and one `UPDATE` that writes the picked rows and
returns them through your `select`:

<!-- docs-check: no-run -->

```ts
const jobs = await queue.job.updateMany({
  where: {
    status: 'queued',
    $sql: (col, sql) => sql`${col('runAt')} <= now()`,
  },
  data: { status: 'running', lockedAt: { now: true }, lockedBy: 'worker-1' },
  limit: 10,
  orderBy: { runAt: 'asc' },
  lock: { skipLocked: true },
  stream: true,
  select: { id: true, payload: true, attempts: true },
});
for (const job of jobs) await run(job.payload);
```

When the claim has to read the jobs before it decides how to write them (routing
by payload, say), do it in a transaction: lock the rows with a read, then write
them by key. The locks hold until the transaction ends.

<!-- docs-check: no-run -->

```ts
const claimed = await queue.$transaction(async (tx) => {
  const next = await tx.job.findMany({
    where: { status: 'queued' },
    orderBy: { runAt: 'asc' },
    pageSize: 10,
    lock: { mode: 'update', skipLocked: true },
  });
  await tx.job.updateMany({
    where: { id: { in: next.map((job) => job.id) } },
    data: { status: 'running', lockedAt: { now: true } },
  });
  return next;
});
```

Every one of these takes each job exactly once, however many workers run them.

**A short claim is not an empty queue.** With `skipLocked`, a claim returns
fewer rows than `limit`, or none, whenever other workers hold the rows it would
have taken. Back off and claim again, or wait for a wake-up (below); do not
conclude the queue is drained.

## Finishing, failing and retrying

A job that ran is marked done. One that failed goes back to the queue with a
later `runAt`, so a retry waits out a backoff. The claim already counted the
attempt:

<!-- docs-check: no-run -->

```ts
declare const job: { id: number; attempts: number };

await queue.job.update({
  where: { id: job.id },
  data: { status: 'done', lockedAt: null, lockedBy: null },
});

// Failed: back in the queue after 2^attempts seconds, or failed for good.
await queue.job.update({
  where: { id: job.id },
  data: job.attempts >= 5
    ? { status: 'failed', lockedAt: null, lastError: 'gave up' }
    : {
      status: 'queued',
      lockedAt: null,
      lockedBy: null,
      lastError: 'timeout',
      runAt: { now: { plus: 2 ** job.attempts * 1_000 } },
    },
});
```

## Reclaiming a crashed worker's jobs

A worker that dies mid-job leaves its rows `running` forever. A **visibility
timeout** puts them back: any job running for longer than a job may take goes
back to the queue.

<!-- docs-check: no-run -->

```ts
const reclaimed: number = await queue.job.updateMany({
  where: {
    status: 'running',
    $sql: (col, sql) => sql`${col('lockedAt')} < now() - interval '5 minutes'`,
  },
  data: { status: 'queued', lockedAt: null, lockedBy: null },
});
```

**Both sides read the database's clock.** The reclaim compares `lockedAt` with
`now()`, so the claim must stamp `lockedAt` with the same clock: `{ now: true }`
writes the server's `now()`
([The database clock](querying/nested-writes.md#the-database-clock)). A
`new Date()` is the worker host's clock instead. On a host running 40 seconds
behind, a fresh claim already looks 40 seconds old, and a timeout shorter than
that hands the job to a second worker while the first is still running it. The
backoff's `runAt` above is stamped the same way for the same reason.

## Deadlocks

Two transactions that lock the same rows in different orders deadlock. Postgres
ends one of them with `40P01`, which cosmo raises as `ConcurrencyError`. The
claim form orders its pick (`orderBy`) and takes rows it can lock without
waiting, so it does not deadlock against itself. A transaction that locks rows
in an order it does not control (two jobs updating the same accounts) should
retry:

<!-- docs-check: no-run -->

```ts
await queue.$transaction(async (tx) => {
  await tx.job.updateMany({
    where: { queue: 'billing', status: 'running' },
    data: { lastError: null },
  });
}, { retry: true });
```

`retry` re-runs the whole callback, so keep its side effects (an email, an HTTP
call) outside it or make them safe to repeat
([Transactions](transactions/retry.md#retry)).

## One worker at a time: advisory locks

Some work must not run twice at once, such as a nightly rollup or a migration of
a queue's own rows. An advisory lock takes a number instead of a row. **Take it
inside a transaction** with `pg_advisory_xact_lock`: it is held by the
transaction's connection and released at commit or rollback, so nothing can
leak.

<!-- docs-check: no-run -->

```ts
await queue.$transaction(async (tx) => {
  await tx.$execute`select pg_advisory_xact_lock(${42})`;
  // Only one transaction at a time gets here.
  await tx.job.updateMany({
    where: { queue: 'rollup', status: 'queued' },
    data: { status: 'running' },
  });
});
```

**Never take a session advisory lock through the client's `$execute`.**
`client.$execute` runs each statement on whichever pooled connection is free.
`pg_try_advisory_lock(7)` and the later `pg_advisory_unlock(7)` land on
different connections: the unlock returns `false` with a WARNING, and the lock
stays held until the connection that took it closes. That may be never, on a
pool that keeps it. When a lock must outlive a transaction, reserve one
connection and take and release the lock on it:

<!-- docs-check: no-run -->

```ts
const connection = await queue.$execute.reserve();
try {
  const [{ locked }] =
    await connection`select pg_try_advisory_lock(${7}) as locked`;
  if (locked) {
    try {
      // … long-running work …
    } finally {
      await connection`select pg_advisory_unlock(${7})`;
    }
  }
} finally {
  connection.release();
}
```

## Waking workers

A worker that polls on an interval picks a job up up to one interval late. To
wake workers sooner, use Postgres's LISTEN/NOTIFY through the driver. The
`$execute` tag is the driver's own, so `listen` is there, and a `pg_notify`
inside the transaction that enqueues is delivered when that transaction commits:

<!-- docs-check: no-run -->

```ts
declare function wake(): void;

const listener = await queue.$execute.listen('jobs', () => wake());

await queue.$transaction(async (tx) => {
  await tx.job.create({ data: { queue: 'mail', payload: { to: 'a@b.c' } } });
  await tx.$execute`select pg_notify('jobs', 'mail')`;
}); // the notification arrives after this commit, never before

await listener.unlisten();
```

Notifications are not durable: one sent while a worker was disconnected is gone.
Keep polling as well, on a longer interval, so a missed wake-up delays a job
rather than losing it. `listen` holds a connection of its own, and a pooler in
transaction mode does not carry it ([Deploying](deployment/README.md)).

A live count is a wake-up that needs no NOTIFY at all: it refreshes whenever a
write changes the jobs it counts.

<!-- docs-check: no-run -->

```ts
declare function wake(): void;

const ready = queue.job.count({
  where: { status: 'queued' },
  subscribe: true,
});
ready.on('data', (n) => {
  if (n > 0) wake();
});
```

It counts `queued` jobs, not _due_ ones, on purpose. A delayed retry's `runAt`
is in the future when it is written, and it becomes due later with no write at
all — so a live count with the claim's `runAt <= now()` condition added never
refreshes when it does, and a worker waiting on it sleeps through the retry. If
the wake-up must follow due-ness, re-run it on an interval too:
`subscribe: { every: 5_000 }`
([Live queries](live-queries/refreshes.md#queries-over-the-clock)).

## Draining on shutdown

On `SIGTERM`, stop claiming, let the jobs in hand finish, then disconnect.
`$disconnect` waits for statements in flight; a timeout bounds the wait:

<!-- docs-check: no-run -->

```ts
let stopping = false;
declare function inFlight(): Promise<void>;

process.on('SIGTERM', async () => {
  stopping = true; // the claim loop checks this before each claim
  await inFlight();
  await queue.$disconnect({ timeout: 10_000 });
});
stopping;
```

A job that was running when the process was killed outright stays `running`
until the reclaim above puts it back.
