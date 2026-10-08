# Transactions — isolation typing, the batch form, savepoints, retry

## Overview

The transaction surface is two overloads on `Client`:

```ts
$transaction<R>(fn: (client: BaseClient<M>) => Promise<R>): Promise<R>;
$transaction(): Promise<TransactionClient<M>>; // BaseClient + $commit/$rollback
```

This spec completes the surface: a `TransactionOptions` object (typed so invalid
Postgres spellings are unwritable), a batch/array form returning a mapped result
tuple, and `$savepoint` on the manual client. It also introduces the one
prerequisite the batch form forces: **`QueryPromise<R>`**, the branded lazy
promise every model query method returns, without which
`$transaction([client.user.create(…)])` is a type-level lie.

Revised 2026-09-09 (backlog B19) with the three knobs a production transaction
needs and the first pass deferred: **`retry`** on the callback form (re-run the
callback on `40001` / `40P01`), **`statementTimeout` / `lockTimeout`** emitted
as `SET LOCAL` right after `BEGIN`, and **`signal`** — the transaction-wide half
of `cancellation.md`.

Row locks inside a transaction (`lock` on `findOne` / `findMany`) are
`row-locking.md`'s: the clients this spec hands out are
`BaseClient<M, L, true>`, which is where that knob is live.

## Goals

- `TransactionOptions` on all three forms: `isolationLevel` (the three real
  Postgres levels), `readOnly`, `deferrable` — with the
  serializable-read-only-only constraint of `DEFERRABLE` enforced by the type.
- Batch form: `$transaction([q1, q2, …], options?)` resolves a tuple typed
  element-wise (`[R1, R2, …]`), executed sequentially in one transaction,
  all-or-nothing. A `$execute` statement is a member too (B222): the driver's
  pending query is lazy, so the batch re-issues it on the transaction's
  connection in order (`query-promise.ts#adoptStatement`) and settles the
  statement's own promise with that run; a dispatched one, a cursor,
  `describe()` or a COPY stream is refused.
- `QueryPromise<R>`: every Promise-returning `ModelClient` method returns this
  brand instead of bare `Promise<R>` — a thenable that dispatches on first
  `await`/`.then`, or when adopted by a batch `$transaction`. Awaiting works
  exactly as before; the brand exists so the batch form can demand
  not-yet-dispatched queries.
- `$savepoint(name?)` on `TransactionClient`, returning a handle with
  `release()` / `rollback()`.
- `retry` on the callback form: re-run the callback in a fresh transaction on a
  failure a retry can fix — `true` for the defaults, or
  `{ attempts, delay, on }` to set the budget, the backoff and the predicate.
- `statementTimeout` / `lockTimeout` (milliseconds) on all three forms, emitted
  as `SET LOCAL` after `BEGIN` so a pooled connection is handed back with the
  session's own values. They cost no round trip of their own (B203): the manual
  form sends them in `BEGIN`'s pipeline, the callback form sends them without
  waiting, and the callback's first statement queues behind them on the wire. A
  `SET LOCAL` Postgres refuses aborts the transaction; its error, not the
  `25P02` the body's statement then got, is what the caller sees.
- `signal` on all three forms: every statement the transaction dispatches is
  cancellable through the driver, and an abort stops the retry loop
  (`cancellation.md`).

## Non-goals

- **No `read uncommitted`**: Postgres accepts the spelling but runs it as
  `read committed`; offering it would type-bless a lie. Three levels only.
- **No read-only client typing**: `readOnly: true` does not narrow the
  callback's client to `ReadonlyModelClient`s. Rejected — the callback parameter
  precedes the options argument, so its contextual type would need inference
  from a later argument; the ergonomic cost of options-first for every plain
  transaction outweighs catching writes the database rejects anyway (Postgres
  raises `25006`, which reaches the caller as the driver's error with that
  code). _Closed 2026-09-25_ on those grounds.
- **No `maxWait`, no whole-transaction `timeout`** (Prisma has both). `maxWait`
  is pool-acquire tuning, which belongs to the driver's own pool settings; a
  total-elapsed budget is `signal: AbortSignal.timeout(ms)`, which the platform
  already spells and which cosmo honors: on abort the callback form rejects with
  the reason and rolls back at once, whatever the callback is awaiting (B237 —
  it used to reach only a statement in flight, so a callback awaiting an HTTP
  call held its transaction and connection past the deadline), and a statement
  the abandoned callback issues later is refused before dispatch. What cosmo
  emits instead is Postgres's own pair — `statement_timeout` and `lock_timeout`
  — because those are server side: they bound a statement that has stopped
  answering, which no client-side timer can.
- **No retry on the batch or manual form.** A batch's `QueryPromise`s dispatch
  once by contract (re-adoption is already an error), and a manual transaction's
  statements have left the caller's hands one at a time — there is no callback
  to re-run. `retry` is absent from both option types and rejected at runtime.
- **No retry bookkeeping for the caller**: cosmo does not report which attempt
  succeeded, and does not roll back anything outside the database. A callback
  with side effects (an email, a queue publish) must be idempotent or must move
  those effects after the transaction.
- No distributed/two-phase commit (`PREPARE TRANSACTION`), no nested
  `$transaction` on the transaction clients (see Edge cases — its absence is the
  design).
- This spec's execution contracts (lazy dispatch, sequential batch, savepoint
  stacking) bind the runtime implementation.

## Approach

### `QueryPromise` (`src/types/results.ts`)

```ts
export interface QueryPromise<R> extends Promise<R> {
  readonly __queryPromise: true;
}
```

Every `ModelClient` method that returns `Promise<X>` returns `QueryPromise<X>`
instead — conditional returns keep non-Promise branches (`Subscription`,
`MutationStream`, paginated results) untouched. `await client.user.findOne(…)`
reads exactly as before (`QueryPromise` is a `Promise`); what changes is that a
batch can now _demand_ the brand.

Execution contract: construction does not dispatch. Dispatch happens once, on
whichever comes first — `.then`/`await`, or adoption by a batch `$transaction`,
which re-routes the query onto the transaction's connection. Adopting an
already-dispatched query is a runtime error (Prisma's `PrismaPromise` has the
same rule).

`$refresh` (materialized views) and the savepoint/commit/rollback methods stay
plain `Promise` — they are commands, not queries, and the batch form is not for
them.

### `TransactionOptions` (`src/types/client.ts`)

```ts
export type IsolationLevel =
  | 'read committed'
  | 'repeatable read'
  | 'serializable';

export type TransactionOptions =
  & (
    | {
      isolationLevel?: IsolationLevel;
      readOnly?: boolean;
      deferrable?: never;
    }
    | {
      // SET TRANSACTION … DEFERRABLE only means anything on a serializable
      // read-only transaction; every other spelling is unwritable.
      isolationLevel: 'serializable';
      readOnly: true;
      deferrable: true;
    }
  )
  & {
    /** SET LOCAL statement_timeout, milliseconds; 0 = no limit. */
    statementTimeout?: number;
    /** SET LOCAL lock_timeout, milliseconds; 0 = no limit. */
    lockTimeout?: number;
    /** Cancels every statement this transaction dispatches, and stops the
     * retry loop (cancellation.md). */
    signal?: AbortSignal;
  };

// Callback form only — the batch and manual overloads take the options type
// above, so a fresh literal carrying `retry` is a compile error there.
export type RetryKnob = true | {
  /** Total attempts including the first; integer ≥ 1, default 10. */
  attempts?: number;
  /** Milliseconds before the nth retry (1-based); default the full-jitter
   * `random() · min(1000, 10 · 2^n)`. */
  delay?: number | ((attempt: number) => number);
  /** Which failures to retry; default: a ConcurrencyError, or a cached plan
   * a column's type change invalidated (`0A000`/`RevalidateCachedQuery`). */
  on?: (error: unknown, attempt: number) => boolean;
};
```

Lowercase spellings are the SQL ones (`BEGIN ISOLATION LEVEL REPEATABLE
READ`),
matching the repo's Postgres-native posture over Prisma's PascalCase enum. The
three members shared by both branches sit in an intersection rather than being
repeated: the union stays weak (every member of its first branch optional), so
the batch form's array argument still cannot fall through to the options
overload.

### Retry (callback form)

`retry: true` takes the defaults; the object form sets any of the three:

- **`attempts`** — total attempts including the first, default 10 (B210; 3
  before). An integer ≥ 1; `1` is a legal way to spell "no retry".
- **`delay`** — milliseconds to wait before the *n*th retry (`delay(1)` runs
  before the first one), a number or a function of the attempt number. Default
  full-jitter exponential backoff, `random() · min(1000, 10 · 2^n)`
  (`transaction.ts#jitteredDelay`), for both `retry: true` and an object form
  that leaves `delay` out. The old default, 0, reasoned that the transaction
  this one lost to has already ended — true of two transactions; N losers that
  restart together collide again. Measured on one serializable hot spot (count,
  20 ms of work, insert): three immediate attempts lost 16 of 20 at N=20 and 35
  of 40 at N=40; ten immediate attempts half; five jittered attempts 8 of 20;
  ten jittered attempts none at either N. `delay: () => 0` restores immediate
  retries.
- **`on(error, attempt)`** — the predicate, default: a `ConcurrencyError` (the
  two SQLSTATEs `errors.md` marks `retryable`), a `ConnectionError` whose
  `retryable` is true — the connection lost before `COMMIT`, so the server
  rolled the transaction back (B343) — **or a stale cached plan** — `0A000`
  raised by `RevalidateCachedQuery`, which is what Postgres says when a prepared
  statement's result type changed under it (`ALTER COLUMN … TYPE`, an ordinary
  migration). Outside a transaction the driver re-prepares and retries that
  invisibly; inside one it cannot, because the server aborts the transaction
  first, so the body has to run again — and it is sound to: the statement never
  executed, nothing committed, and the stale plan is gone from the connection by
  then. The driver's failed retry is what reaches the caller, and it reports the
  error _it_ hit — `25P02`, the aborted block — with the plan-cache error as
  `cause` (`../postgres/FORK.md`, fork 3.8.3). The predicate reads both
  spellings: at the top, which is what an unprepared statement raises, and one
  level down under `cause`. `attempt` is the 1-based number of the attempt that
  just failed, so a predicate can narrow with the budget it has left. Without
  `retry`, a transaction is one attempt and the error surfaces as the driver's —
  a deploy that alters a column's type while instances are running is the case
  for turning `retry` on.

  The transactions cosmo opens itself — a singular write that re-reads its
  returned tree after a foreign-key action, a `createMany` past one statement's
  slice — have no `retry` for the caller to turn on, so they run again on the
  same predicate by themselves (B383; `model-client.ts#ownTransaction`): once
  per stale statement, because each attempt drops only the plan it failed on — a
  write and its re-read are two — up to three more attempts.

Every attempt is a whole transaction: its own `BEGIN` with the same options, its
own `SET LOCAL` timeouts, a fresh `BaseClient` over the connection `sql.begin`
reserved for it, and its own self-write image buffer — a failed attempt's images
are dropped with its rollback, so only the attempt that committed marks live
queries (`subscription-selfwrite.md`). When the predicate says no, or the budget
runs out, that attempt's error is thrown as is; cosmo never wraps it and never
reports the retries in the error.

### Timeouts

`statementTimeout` and `lockTimeout` are milliseconds — every cosmo knob is, and
`statement_timeout` / `lock_timeout` themselves take a bare integer as
milliseconds. They are emitted immediately after `BEGIN`, before any statement
of the transaction:

```sql
begin isolation level serializable;
set local statement_timeout = 5000;
set local lock_timeout = 1000;
```

`SET LOCAL` and not `SET`: the window Postgres reverts at COMMIT is exactly the
transaction's, so the connection goes back to the pool carrying the session's
own values — a plain `SET` would leak the knob into every later query on that
connection. Each is validated as a non-negative integer and interpolated into
the statement, because `SET` takes no parameters; `0` is Postgres's own spelling
for "no limit" and is emitted when asked for (it overrides a session or role
default). A statement that exceeds `statementTimeout` fails with `57014` →
`QueryCancelledError`; a lock wait that exceeds `lockTimeout` fails with `55P03`
→ `LockTimeoutError` (`errors.md`).

### The three overloads (`src/types/client.ts`)

```ts
export type Client<M extends ModelsCombined> = BaseClient<M> & {
  $transaction<R>(
    fn: (client: BaseClient<M>) => Promise<R>,
    options?: TransactionOptions & { retry?: RetryKnob },
  ): Promise<R>;
  $transaction<P extends readonly QueryPromise<unknown>[]>(
    ops: [...P],
    options?: TransactionOptions,
  ): Promise<{ -readonly [K in keyof P]: Awaited<P[K]> }>;
  $transaction(options?: TransactionOptions): Promise<TransactionClient<M>>;
};
```

`$execute: Sql` lives on `BaseClient` itself, so both transaction clients
inherit it too (see edge cases).

- Overload order is load-bearing: function, then array, then bare-options manual
  form as the catch-all.
- The variadic `[...P]` keeps per-element inference, so
  `$transaction([qNumber, qString])` resolves `Promise<[number, string]>`, not
  `Promise<(number | string)[]>`.
- A plain `Promise` in the ops array is rejected, and does not fall through to
  match the options overload — TypeScript's weak-type rule refuses an array
  against the all-optional options object. No `never`-blocking needed.
- `retry` rides only the callback overload's options type, so
  `$transaction([q], { retry: true })` and `$transaction({ retry: true })` are
  excess-property errors. The runtime rejects it too, for the untyped caller:
  the type layer's excess-property check does not fire on a pre-built options
  variable.

### Intake

The types make a wrong option unwritable; the runtime refuses it for the caller
the types never saw — a JS consumer, a pre-built options variable, a value that
arrived over HTTP — before a connection is reserved or anything begun (backlog
B72). Each member that becomes SQL is checked by the function that writes it
(`beginOptions`, `timeoutStatements`, `retryPlan`), and none is quoted or
stripped into shape:

- **The first argument picks the form.** A function is the callback form, an
  array the batch, nothing or a plain object the manual form; anything else is
  refused. It used to open a manual transaction — `$transaction(5)` did, and so
  did the options-first `$transaction(options, fn)`, which reserved a
  connection, began, and never ran the callback. The manual form takes one
  argument.
- **The options are a plain object with a closed key set**, with a did-you-mean:
  `{ isolation: 'serializable' }` ran at the session's default level.
- **`isolationLevel` is one of the three spellings.** It is interpolated into
  `BEGIN`, and the manual form sends `BEGIN` over the simple protocol, where a
  semicolon starts a second statement: `'serializable; drop table t; commit'`
  dropped the table (probed). The callback and batch forms go through the
  driver's `begin`, which strips everything but letters, so there the same value
  was a `42601`. A near miss is named (`'SERIALIZABLE'`), and
  `'read uncommitted'` says why it is not offered.
- **`readOnly` and `deferrable` are booleans, and `deferrable: true` needs
  `isolationLevel: 'serializable'` and `readOnly: true`** — the type's union
  branch, held at runtime, because Postgres ignores `DEFERRABLE` on any other
  transaction. `readOnly: 'yes'` was not read only, and the write went through.
- **`signal` is an `AbortSignal`**; a string died in `throwIfAborted`.
- **`retry` is `true` or `{ attempts, delay, on }`**, closed. `retry: false`
  read as the object form with every default and retried three times, and
  `{ attemps: 5 }` retried three; `attempts: 1` is the spelling for one attempt.
  `delay` is a non-negative number of milliseconds or a function, `on` a
  function — a string there died as `retry.on is not a function`, in place of
  the error the transaction had hit. A `delay`, or what its function returns for
  an attempt, is at most 2,147,483,647 ms (B385): past it the runtime's timer
  fires at once, and a 30-day backoff retried immediately.
- **A savepoint name is a non-empty string of at most 63 UTF-8 bytes, with no
  NUL.** Quoting makes any string safe; a number died in `replaceAll`, and `''`
  is Postgres's zero-length identifier error. Postgres keeps 63 bytes of a name,
  so two names sharing those were one savepoint and `rollback()` on one rolled
  back to the other, silently; a NUL broke the protocol message and aborted the
  transaction (B384).

A refused transaction never reached `BEGIN`, so `$metrics().transactions` does
not count it.

### Savepoints (`src/types/client.ts`)

```ts
export type Savepoint = {
  release(): Promise<void>; // RELEASE SAVEPOINT — folds into the transaction
  rollback(): Promise<void>; // ROLLBACK TO SAVEPOINT — discards work since
};

export type TransactionClient<M extends ModelsCombined> = BaseClient<M> & {
  $commit: () => Promise<void>;
  $rollback: () => Promise<void>;
  $savepoint: (name?: string) => Promise<Savepoint>;
};
```

Savepoints are manual-client-only: the callback form is all-or-nothing by design
(resolve → `COMMIT`, throw → `ROLLBACK`), and a workflow needing partial retreat
is precisely what the manual client is for. Names are optional — the runtime
generates one when omitted; a supplied name lands in the SQL verbatim.

### Client-surface examples

```ts
// Callback form, now with isolation
await client.$transaction(async (tx) => {
  const from = await tx.user.findOne({ where: { id: a } });
  await tx.user.update({ where: { id: b }, data: { name: from!.name } });
}, { isolationLevel: 'serializable' });

// The safest consistent backup Postgres offers
await client.$transaction(work, {
  isolationLevel: 'serializable',
  readOnly: true,
  deferrable: true,
});

// Batch: sequential, atomic, tuple-typed
const [user, count] = await client.$transaction([
  client.user.create({ data: userPayload }),
  client.article.count({ where: { published: true } }),
]); // user: the created row; count: number

// Manual form with a savepoint
const tx = await client.$transaction({ isolationLevel: 'repeatable read' });
await tx.user.create({ data: a });
const sp = await tx.$savepoint('before_import');
try {
  await tx.article.createMany({ data: rows });
  await sp.release();
} catch {
  await sp.rollback(); // keep the user, drop the import
}
await tx.$commit();

// Retry: the serializable workhorse — read, decide, write, retry the lot
const moved = await client.$transaction(async (tx) => {
  const from = await tx.account.findOne({ where: { id: a } });
  await tx.account.update({
    where: { id: a },
    data: { cents: { decrement: n } },
  });
  await tx.account.update({
    where: { id: b },
    data: { cents: { increment: n } },
  });
  return from!.cents - n;
}, { isolationLevel: 'serializable', retry: true });

// Retry with a budget, backoff and a wider predicate
await client.$transaction(work, {
  isolationLevel: 'serializable',
  retry: {
    attempts: 5,
    delay: (attempt) => 2 ** attempt * 25,
    on: (error) =>
      error instanceof ConcurrencyError || error instanceof LockTimeoutError,
  },
});

// Timeouts and a deadline for the whole thing
await client.$transaction(work, {
  statementTimeout: 5000,
  lockTimeout: 1000,
  signal: AbortSignal.timeout(30_000),
});

// Compile errors:
client.$transaction(fn, { deferrable: true }); // deferrable needs serializable + readOnly
client.$transaction(fn, { isolationLevel: 'read uncommitted' }); // not a real level
client.$transaction([somePlainPromise]); // only undispatched QueryPromises are batchable
client.$transaction([q], { retry: true }); // retry is callback-form only
client.$transaction({ retry: true }); // …on the manual form too
```

## Decisions

| Decision              | Choice                                                                         | Why                                                                                                                                                                                                                                                   |
| --------------------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Isolation spellings   | Lowercase SQL strings, three levels                                            | Postgres-native posture; `'read uncommitted'` excluded because Postgres itself doesn't honor it.                                                                                                                                                      |
| `deferrable` typing   | Union branch pinning it to `serializable` + `readOnly: true`                   | House move (cursor modes, bulk `stream`): make invalid combinations unwritable instead of documented.                                                                                                                                                 |
| Batch element type    | New `QueryPromise<R>` brand on all query methods                               | A bare `Promise` has already executed by construction; adopting one into a transaction would be a lie. Prisma's `PrismaPromise` is the precedent.                                                                                                     |
| Batch result          | Mapped tuple via `[...P]`                                                      | Element-wise types are the entire value of a typed batch.                                                                                                                                                                                             |
| Batch semantics       | Sequential, in order, all-or-nothing                                           | Matches Prisma and the obvious mental model; parallel execution inside one connection is fiction anyway.                                                                                                                                              |
| Options position      | Trailing optional argument on all three forms                                  | The common case (`$transaction(fn)`) stays pristine; options-first was rejected along with read-only client narrowing.                                                                                                                                |
| Savepoint surface     | `$savepoint(name?) → { release, rollback }` handle                             | A handle scopes the pair of legal follow-ups; string-keyed `ROLLBACK TO` on the client would allow rolling back to names never created.                                                                                                               |
| Savepoint scope       | Manual client only                                                             | The callback form's throw-to-rollback is its contract; mixing partial retreat into it blurs both forms.                                                                                                                                               |
| Nested `$transaction` | Still absent from both transaction clients                                     | `BaseClient` not having `$transaction` already prevents it at the type level; savepoints are the honest Postgres spelling of "nested" anyway.                                                                                                         |
| `$refresh` & co.      | Stay plain `Promise`                                                           | Commands, not queries: nothing to adopt into a batch; keeps the brand meaningful ("undispatched query").                                                                                                                                              |
| Retry scope           | Callback form only, opt-in                                                     | The only form with something to re-run. Opt-in because a retry is sound only when the callback is idempotent, which cosmo cannot know.                                                                                                                |
| Retry default set     | `ConcurrencyError` (`40001` / `40P01`), a `retryable` `ConnectionError` (B343) | The failures a re-run is sound for: the two Postgres itself says to retry unchanged, and a connection lost before `COMMIT`, rolled back for certain — a failover mid-transaction is the case `retry` exists for. Anything wider is the caller's `on`. |
| Retry default delay   | Full-jitter exponential, 10 ms base, 1 s cap (B210)                            | "Nothing to wait for" holds for two transactions; N losers restarting together collide again. Measured: no delay lost 16 of 20 at N=20.                                                                                                               |
| `attempts` counting   | Total attempts, not extra ones; default 10                                     | "3 attempts" needs no arithmetic to read, and `attempts: 1` spells "no retry" without a second flag.                                                                                                                                                  |
| Timeout units         | Milliseconds, integers                                                         | Every cosmo knob is ms, and both GUCs already take a bare integer as ms. `'5s'` strings would need a parser and a validation story.                                                                                                                   |
| Timeout emission      | `SET LOCAL` after `BEGIN`                                                      | `SET LOCAL` reverts at COMMIT, so a pooled connection cannot inherit the knob; interpolated, since `SET` takes no parameters (validated integer).                                                                                                     |
| Timeout scope         | `TransactionOptions`, not per query                                            | Outside a transaction there is no window Postgres reverts on its own; a per-query `SET` would mutate pooled connection state — `signal` is that.                                                                                                      |
| `signal` scope        | All three forms, every statement inside                                        | The transaction is the unit a caller abandons; threading one signal into every query of a callback by hand is exactly the noise it removes.                                                                                                           |

## Edge cases

- **The outer client inside a callback** (B213; `callback-scope.ts`): a callback
  runs inside an `AsyncLocalStorage` context marked with its client (the
  counters every scope of one client shares). While the mark is on, the client's
  own scopes refuse with `CosmoError` — "`client.user.count()` inside a
  `$transaction` callback runs outside the transaction and can deadlock the pool
  — use the callback's `tx`": every model-client verb at the call (so no lazy
  query, stream or live query is built), `client.$execute`, a nested
  `client.$transaction` of any form, and `runStatement` for a query built
  outside the callback and awaited inside. Such a statement cannot see the
  transaction's writes and holds a second connection: at pool-size concurrency
  every connection is held by a transaction waiting for another, forever
  (`{"max":10,"busy":10,"waiting":10}` in the round-10 probe). The transaction's
  own scopes pass; another client passes. The mark goes off when the callback
  settles: a timer it started that fires after the commit inherits the context
  but is not refused. A live query the callback's `tx` opens rides the client
  scope, so it is built outside the mark (`AsyncLocalStorage#exit`) and its
  refreshes, during the transaction or after it, are not the outer client inside
  a callback. The context comes from
  `process.getBuiltinModule('node:async_hooks')`
  (`src/runtime/async-context.ts`) — Node, Deno, Bun, workerd under
  `nodejs_compat`; without it nothing is refused. No acquire timeout: it would
  treat the symptom.

- **Dispatch-on-construction is gone**: building a query and never awaiting it
  now (by contract) never hits the database. Fire-and-forget
  `client.user.update(…)` without `await` was already a bug factory; the
  contract makes it explicit — the one observable runtime behavior change.
- **Adopting a dispatched query**
  (`const q = client.user.count(); await q; client.$transaction([q])`):
  type-legal (the brand can't track dispatch), runtime error by contract.
- **Batch with queries from another client instance**: type-indistinguishable;
  runtime contract says adoption re-routes onto the batch's connection
  regardless of origin client.
- **Empty batch** (`$transaction([])`): `Promise<[]>`, a no-op transaction —
  same tolerance as `createMany`'s empty `data`.
- **Streams and subscriptions in a batch**: excluded structurally —
  `MutationStream`/`Subscription`/paginated returns aren't `QueryPromise`s, so
  `stream: true` bulk mutations and `subscribe: true` reads can't be batched.
  Correct, not incidental: both outlive a transaction's lifetime.
- **Savepoint stacking**: savepoints nest by creation order; `rollback()` to an
  earlier savepoint implicitly discards later ones (Postgres semantics). Handles
  can't encode the stack discipline — using a dead handle (`release` after an
  outer `rollback`) is a runtime error, documented not typed.
- **Savepoint handles after `$commit`/`$rollback`**: dead for the same reason,
  and refused (B186): `release()` / `rollback()` reject with a `CosmoError` ("a
  savepoint's rollback() on a $transaction that has already committed") and send
  nothing.
- **A manual transaction's handles after it ended** (B186): its connection is
  back in the pool, so a statement sent through them ran inside whichever
  transaction held that connection next — a second `ROLLBACK` rolled back
  another request's transaction, a late `COMMIT` committed its half-done work.
  Now nothing reaches the connection. `$rollback` on a transaction already
  rolled back — a second call, or the documented `catch` after a `COMMIT` that
  failed (which rolled back) — resolves as a no-op; after a `COMMIT` that
  succeeded it rejects, as Prisma's interactive transactions do. `$commit` after
  either end, and `$savepoint`, reject with a `CosmoError` naming the end. A
  second `$commit` / `$rollback` called while the first is in flight waits for
  it, then applies the same rule. A no-op `$rollback` is not counted as a failed
  transaction a second time.
- **`$execute` on a transaction client after the end** (B186): refused with a
  `CosmoError`, on the manual form and on a callback-form client that escaped
  its callback — `$execute` there is a thin wrapper over the driver's tagged
  template (and its `unsafe` / `file`) that checks first. A statement built
  through it before the end and first awaited after is refused by the driver
  (fork v3.8.8: a released reservation rejects with `RESERVATION_RELEASED`, an
  ended `begin` scope with `TRANSACTION_ENDED`), so it never reaches the pooled
  connection either.
- **A query built on a transaction client and first awaited after the
  transaction ended** (B126): a `QueryPromise` dispatches on its first `await`,
  and by then the transaction's connection is back in the pool — the statement
  used to run there, autocommitted, outside the transaction. The transaction
  client marks itself ended when the callback form commits or rolls back, and on
  `$commit`/`$rollback` in the manual form; a dispatch after that rejects with a
  `CosmoError` ("this query was created inside a $transaction that has
  already committed"). A query created inside and first awaited inside behaves
  as before, and so does one already dispatched when the transaction ended.
  The batch form adopts queries built on the outer client, so it has nothing
  to mark. `$execute`is covered since B186 (below). The manual form marks the
  scope from the moment`$commit`
  is called, so a query awaited while the COMMIT is in flight is refused rather
  than pipelined after it.
- **`$commit` on a transaction a caught failure aborted** (B328): Postgres
  answers `COMMIT` in an aborted transaction with a `ROLLBACK` tag, not an
  error, so a caller that caught a failed statement (a helper that logs and
  swallows) and then called `$commit` saw it resolve while nothing was written.
  `$commit` reads the tag: on `ROLLBACK` it rejects with
  `TransactionAbortedError` whose `cause` is the statement failure that aborted
  the transaction, counts a commit error, and drops the transaction's self-write
  marks. The transaction is over (`$rollback` after it is the usual no-op). The
  callback form already rethrew the swallowed failure. To carry on past a
  failure, catch it inside a `$savepoint`.
- **Options on the manual form** apply at `BEGIN`/`SET TRANSACTION` — before any
  statement runs, the only window Postgres allows. `$transaction({ … })`
  resolves the manual overload, not batch or callback.
- **`readOnly` transactions still expose mutation methods** (see Non-goals): a
  write inside one fails at runtime with Postgres's
  `cannot execute … in a
  read-only transaction` — the honest error, just not a
  compile-time one.
- **`$execute` inside transactions**: lives on `BaseClient` itself, so both
  transaction clients (and the manual form) carry it — raw SQL can ride a typed
  transaction. It is the driver's own tagged template, so neither the mapped
  errors nor `signal` reach it; `SET LOCAL` does, because the server applies it
  to every statement of the transaction whoever wrote it.
- **A retried callback sees a new client.** The `tx` of attempt 2 is not the
  `tx` of attempt 1: a callback that closed over the first one (stashed it in a
  variable outside) would write on a rolled-back connection. Use the parameter.
- **Retry and `$metrics()`**: `transactions.count` counts every attempt that
  reached `BEGIN`, `transactions.retries` every attempt after the first, so
  `retries / count` is the contention rate (`observability.md`).
- **A retried transaction's statement counters** likewise count every attempt —
  the work really did happen twice.
- **`attempts: 1`** runs the callback once and rethrows: legal, and the way to
  turn retry off in a config object without a second flag.
- **Timeout of 0** is emitted, not skipped: `statementTimeout: 0` is how a
  caller overrides a session or role `statement_timeout` for one transaction.
  Omitting the option emits nothing at all.
- **A non-integer or negative timeout** (`5.5`, `-1`) is a `CosmoError` before
  `BEGIN`, not a Postgres syntax error mid-transaction: the value is
  interpolated, so it is validated first.
- **A timeout Postgres refuses** (past `2147483647`, its range) fails at the
  `SET LOCAL`, after `BEGIN`, inside an aborted transaction. The manual form
  rolls back before it hands the connection back to the pool; it used to release
  it aborted, and every later query on that connection answered `25P02` (backlog
  B72, probed). The callback and batch forms were never exposed: the driver's
  `begin` rolls back.
- **`lockTimeout` and `statementTimeout` together**: both are emitted, lock
  first at the wire level being irrelevant — they are independent GUCs. A lock
  wait counts against `statement_timeout` too, so a `lockTimeout` above it never
  fires.
- **An abort mid-transaction** cancels the statement in flight; the callback
  form then rolls back and rejects with the abort reason, and the manual form
  leaves the transaction aborted for the caller's `$rollback()` (Postgres
  refuses every further statement until then, as it does after any error).
- **Control statements are never cancelled**: `BEGIN`, `COMMIT`, `ROLLBACK`,
  `SAVEPOINT` and the `SET LOCAL`s ignore the signal. An abort is checked before
  `BEGIN` — cheap, and it keeps a doomed transaction off the wire — but
  cancelling a `COMMIT` in flight would leave the caller unable to say whether
  the transaction committed, which is strictly worse than waiting for it.
- **An abort during a retry delay** rejects immediately with the reason; the
  timer is cleared.

## Runtime

- Connection/pool mechanics, advisory locks and `LOCK TABLE` are not modeled
  here. Retry-on-serialization-failure is, as of the B19 revision above.
- RLS/session context (`$withContext`) is not planned: it was brainstormed and
  kept closed (2026-09-27) — policy tables are invisible to live footprints, a
  per-request setting would split the statement cache, and it costs a
  transaction per read. `SET LOCAL` through `$execute` inside a transaction
  remains the spelling.
- Dispatch (lazy `QueryPromise`, sequential batch execution, savepoint SQL) is
  implemented against our postgres.js fork's transaction events (see CLAUDE.md).
