# Transactions — isolation typing, the batch form, savepoints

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

## Goals

- `TransactionOptions` on all three forms: `isolationLevel` (the three real
  Postgres levels), `readOnly`, `deferrable` — with the
  serializable-read-only-only constraint of `DEFERRABLE` enforced by the type.
- Batch form: `$transaction([q1, q2, …], options?)` resolves a tuple typed
  element-wise (`[R1, R2, …]`), executed sequentially in one transaction,
  all-or-nothing.
- `QueryPromise<R>`: every Promise-returning `ModelClient` method returns this
  brand instead of bare `Promise<R>` — a thenable that dispatches on first
  `await`/`.then`, or when adopted by a batch `$transaction`. Awaiting works
  exactly as before; the brand exists so the batch form can demand
  not-yet-dispatched queries.
- `$savepoint(name?)` on `TransactionClient`, returning a handle with
  `release()` / `rollback()`.

## Non-goals

- **No `read uncommitted`**: Postgres accepts the spelling but runs it as
  `read committed`; offering it would type-bless a lie. Three levels only.
- **No read-only client typing**: `readOnly: true` does not narrow the
  callback's client to `ReadonlyModelClient`s. Rejected — the callback parameter
  precedes the options argument, so its contextual type would need inference
  from a later argument; the ergonomic cost of options-first for every plain
  transaction outweighs catching writes the database rejects anyway. Revisit
  only with evidence.
- No `maxWait`/`timeout` knobs (Prisma has them): runtime pool tuning, not
  transaction semantics; can ride into `TransactionOptions` later.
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
  | { isolationLevel?: IsolationLevel; readOnly?: boolean; deferrable?: never }
  | {
    // SET TRANSACTION … DEFERRABLE only means anything on a serializable
    // read-only transaction; every other spelling is unwritable.
    isolationLevel: 'serializable';
    readOnly: true;
    deferrable: true;
  };
```

Lowercase spellings are the SQL ones (`BEGIN ISOLATION LEVEL REPEATABLE
READ`),
matching the repo's Postgres-native posture over Prisma's PascalCase enum.

### The three overloads (`src/types/client.ts`)

```ts
export type Client<M extends ModelsCombined> = BaseClient<M> & {
  $transaction<R>(
    fn: (client: BaseClient<M>) => Promise<R>,
    options?: TransactionOptions,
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

// Compile errors:
client.$transaction(fn, { deferrable: true }); // deferrable needs serializable + readOnly
client.$transaction(fn, { isolationLevel: 'read uncommitted' }); // not a real level
client.$transaction([somePlainPromise]); // only undispatched QueryPromises are batchable
```

## Decisions

| Decision              | Choice                                                       | Why                                                                                                                                               |
| --------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Isolation spellings   | Lowercase SQL strings, three levels                          | Postgres-native posture; `'read uncommitted'` excluded because Postgres itself doesn't honor it.                                                  |
| `deferrable` typing   | Union branch pinning it to `serializable` + `readOnly: true` | House move (cursor modes, bulk `stream`): make invalid combinations unwritable instead of documented.                                             |
| Batch element type    | New `QueryPromise<R>` brand on all query methods             | A bare `Promise` has already executed by construction; adopting one into a transaction would be a lie. Prisma's `PrismaPromise` is the precedent. |
| Batch result          | Mapped tuple via `[...P]`                                    | Element-wise types are the entire value of a typed batch.                                                                                         |
| Batch semantics       | Sequential, in order, all-or-nothing                         | Matches Prisma and the obvious mental model; parallel execution inside one connection is fiction anyway.                                          |
| Options position      | Trailing optional argument on all three forms                | The common case (`$transaction(fn)`) stays pristine; options-first was rejected along with read-only client narrowing.                            |
| Savepoint surface     | `$savepoint(name?) → { release, rollback }` handle           | A handle scopes the pair of legal follow-ups; string-keyed `ROLLBACK TO` on the client would allow rolling back to names never created.           |
| Savepoint scope       | Manual client only                                           | The callback form's throw-to-rollback is its contract; mixing partial retreat into it blurs both forms.                                           |
| Nested `$transaction` | Still absent from both transaction clients                   | `BaseClient` not having `$transaction` already prevents it at the type level; savepoints are the honest Postgres spelling of "nested" anyway.     |
| `$refresh` & co.      | Stay plain `Promise`                                         | Commands, not queries: nothing to adopt into a batch; keeps the brand meaningful ("undispatched query").                                          |

## Edge cases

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
- **Savepoint handles after `$commit`/`$rollback`**: dead for the same reason.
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
  transaction.

## Runtime

- Connection/pool mechanics, retry-on-serialization-failure helpers (`40001`),
  advisory locks, `LOCK TABLE` are not modeled here.
- RLS/session context (`$withContext`) is a future spec building on these
  transaction clients.
- Dispatch (lazy `QueryPromise`, sequential batch execution, savepoint SQL) is
  implemented against our postgres.js fork's transaction events (see CLAUDE.md).
