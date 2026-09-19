# Mutations — singular / bulk split

Status: **implemented** — `src/types/query.ts`, `src/types/results.ts`,
`src/types/client.ts`.

## Overview

The mutation surface is organized into the shape Prisma users expect — singular
methods return the mutated row directly, bulk methods return a count, and a
per-row streaming mode is opt-in rather than the default:

| Method       | Query shape                              | Returns                                            |
| ------------ | ---------------------------------------- | -------------------------------------------------- |
| `create`     | `{ data }` (single payload)              | `Promise<R>`                                       |
| `update`     | `{ where: UniqueWhere, data }`           | `Promise<R>`                                       |
| `upsert`     | `{ where: UniqueWhere, update, create }` | `Promise<R>`                                       |
| `delete`     | `{ where: UniqueWhere, soft? }`          | `Promise<R>`                                       |
| `createMany` | `{ data: [], skipDuplicates?, … }`       | `Promise<number>` — or `MutationStream<R>` (below) |
| `updateMany` | `{ where, data, … }`                     | `Promise<number>` — or `MutationStream<R>`         |
| `deleteMany` | `{ where, soft?, … }`                    | `Promise<number>` — or `MutationStream<R>`         |

The row-by-row-inside-a-transaction execution model survives as an **opt-in**:
`stream: true` on any bulk method switches its return type from
`Promise<number>` to a `MutationStream<R>` emitter. The default bulk path fires
the statement and returns an affected-row count without materializing rows.
(Reads have their own `stream` since `streaming-reads.md`: an async iterable
over a server-side cursor, not an emitter.)

## Goals

- Singular `create`/`update`/`upsert`/`delete` return the mutated row directly
  as `Promise<R>` (projected through `select`/`omit`/`include` as reads are).
- Singular `update`/`delete` take `where: UniqueWhere<Model>` — targeting
  exactly one row is enforced at the type level, not by convention, **and
  defended at runtime**: the statement carries a cardinality guard, so a unique
  the database no longer has cannot turn one write into many (see "Singular
  cardinality").
- Bulk `createMany`/`updateMany`/`deleteMany` resolve to `Promise<number>` (the
  affected-row count, unwrapped — not Prisma's `{ count }` object).
- `stream: true` on a bulk method returns `MutationStream<R>`: per-row `data`
  events from the one-by-one-in-a-transaction execution model.
- Projections (`select`/`omit`/`include`) on bulk methods are **rejected unless
  `stream: true`** — they'd be dead weight on a count.
- Method is named `upsert` (Prisma's name; the goal is Prisma-compatibility in
  spirit).

## Non-goals

- No `ScalarList` update operators (`push`/`remove`) and no JSON path updates —
  payload-level features, owned by specs/mutation-payloads.md.
  `CreatePayload`/`UpdatePayload` are untouched here.
- No `createManyAndReturn`-style row-returning bulk Promise forms —
  `stream: true` is this ORM's one row-returning bulk spelling.
- No bulk upsert.
- The bulk verbs' claim form (`limit` / `orderBy` / `lock` on `updateMany` /
  `deleteMany`) is `row-locking.md`'s; the singular verbs take none of it.
- No nested-write changes (relation `create`/`connect`/`set` branches inside
  payloads stay exactly as they are).

## Approach

### Query shapes (`query.ts`)

Singular forms are `QueryCommon` (projection + `lang`) plus their payload.
`stream`/`continueOnError`/`skipDuplicates` are `never`-blocked because the
client's generic constraint checking skips excess-property freshness (the
established `CreateQuery.skipDuplicates` caveat):

```ts
export type CreateQuery<Model> = QueryCommon<Model> & {
  data: CreatePayload<Model>;
  skipDuplicates?: never; // belongs to createMany
  stream?: never; // bulk-only
  continueOnError?: never;
};

export type UpdateQuery<Model> = QueryCommon<Model> & {
  where: UniqueWhere<Model>;
  data: UpdatePayload<Model>;
  stream?: never;
  continueOnError?: never;
};
```

`UpsertQuery` follows the same shape with `update: UpdatePayload<Model>` and
`create: CreatePayload<Model>` in place of `data`; `DeleteQuery` replaces `data`
with `soft?: boolean` (placeholder — specs/soft-delete.md owns the real
semantics).

Bulk forms share a two-branch mode union. The default (counting) branch
`never`-blocks the projection and streaming fields; the streaming branch is the
only place they're legal:

```ts
export type BulkMutationMode<Model> =
  | {
    stream?: never;
    continueOnError?: never;
    select?: never;
    omit?: never;
    include?: never;
  }
  | (SelectOmitInclude<Model> & {
    stream: true;
    continueOnError?: boolean; // default false: abort + roll back
  });

export type CreateManyQuery<Model> = BulkMutationMode<Model> & {
  data: CreatePayload<Model>[];
  skipDuplicates?: boolean;
  lang?: string;
};
```

`UpdateManyQuery`/`DeleteManyQuery` follow the same `BulkMutationMode` base,
adding `PartitionPruning<Model>` and a **required** `where: Where<Model>`
(all-rows must be an explicit `where: {}`), plus `data`/`soft` respectively.

`PartitionPruning` (specs/partitions.md) applies to the bulk forms only. A
singular mutation resolves one row by its full PK; when the partition key is
part of the PK (the common design, and the only PK Postgres allows on a
partitioned table) the row's partition is already pinned, so a `pruned` flag has
nothing to add. The singular forms (including singular `restore`) tombstone the
flag — `pruned?: never` — so a stray `pruned: true` fails to compile instead of
silently no-oping.

### `MutationStream` (`results.ts`)

The prior `MutationEvents` (a per-row emitter every mutation returned by
default, with a vestigial `loading` event) is replaced:

```ts
export type MutationStreamEvents<R> = {
  data: (row: R, index: number) => void;
  error: (error: Error, index?: number) => void;
  finish: (count: number, committed: boolean) => void;
};

export type MutationStream<R> = IEventEmitter<MutationStreamEvents<R>>;
```

- **`loading` dropped** — a mutation emitter starts working the moment it's
  created; there's no pre-query idle state to signal.
- **`data` carries `(row, index)`** — the index into the submitted batch. The
  old `last: boolean` is subsumed by `finish`.
- **`error` carries the failing index** where one exists (a per-row failure);
  absent for whole-statement failures (connection loss, serialization failure).
- **`finish` carries `(count, committed)`** — rows actually applied, and whether
  the enclosing transaction committed. The streaming path's version of the count
  the Promise path returns.

Execution contract for a runtime: rows mutate one-by-one inside a single
transaction, emitting `data` per row.

- **default (`continueOnError` absent/false):** `error` fires once with the
  row's index, the transaction rolls back, `finish(0, false)` fires. Rows
  already emitted via `data` were never committed — all-or-nothing.
- **`continueOnError: true`:** `error` fires per failed row, remaining rows
  proceed, the transaction commits what succeeded, `finish(n, true)` fires with
  the applied count.

`finish` always fires exactly once, last.

### Client surface (`client.ts`)

Singular methods return plain Promises of the projected row. Bulk methods pick
their return type off the query, the same conditional trick `findMany` uses for
cursor mode:

```ts
create: <Q extends CreateQuery<Model> = CreateQuery<Model>>(
  query: Q,
) => Promise<Result<Model, /* Q's select/omit/include */>>;

createMany: <Q extends CreateManyQuery<Model> = CreateManyQuery<Model>>(
  query: Q,
) => Q extends { stream: true }
  ? MutationStream<Result<Model, /* Q's select/omit/include */>>
  : Promise<number>;

// update/updateMany, delete/deleteMany identical in structure; upsert as create.
```

`ReadonlyModelClient` (views) is untouched: it `Pick`s the read methods, so the
new mutation names never appear on views.

### Client-surface examples

```ts
// Singular — plain awaited rows.
const user = await client.user.create({ data: userPayload });
const renamed = await client.user.update({
  where: { id: 1 }, // UniqueWhere: full PK (or any unique.md selector), plain values
  data: { name: 'x' },
});
const settled = await client.user.upsert({
  where: { id: 1 },
  update: { name: 'x' },
  create: userPayload,
});

// Bulk — affected-row counts.
const inserted: number = await client.user.createMany({
  data: [a, b, c],
  skipDuplicates: true,
});
const touched: number = await client.article.updateMany({
  where: { published: false },
  data: { tags: [] },
});

// Bulk, streaming — the one-by-one transaction, row by row.
const stream = client.user.createMany({
  data: [a, b, c],
  stream: true,
  select: { id: true },
});
stream.on('data', (row, i) => console.log(i, row.id));
stream.on('finish', (count, committed) => console.log({ count, committed }));

// Compile errors:
client.user.update({ where: { email: 'a@b.c' }, data: {} }); // not a unique where
client.user.updateMany({ data: { name: 'x' } }); // where required
client.user.createMany({ data: [a], select: { id: true } }); // projection needs stream: true
client.user.create({ data: a, stream: true }); // stream is bulk-only
client.user.createMany({ data: a }); // bulk data must be an array
```

## Decisions

| Decision                | Choice                                                                                  | Why                                                                                                                                                                        |
| ----------------------- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Names                   | Prisma's: `create`/`createMany`, `update`/`updateMany`, `delete`/`deleteMany`, `upsert` | Repo goal is Prisma-compatibility in spirit; `updateOrCreate` → `upsert` accordingly.                                                                                      |
| Singular return         | `Promise<R>`, throws when no row matches                                                | Prisma semantics; `R \| null` would force null-checks on the overwhelmingly common "I know the row exists" path.                                                           |
| Singular `where`        | `UniqueWhere<Model>` (full PK, plain values)                                            | "Update one" with a non-unique filter is a lie the type system can prevent. specs/unique.md widens `UniqueWhere` in place — this spec inherits it.                         |
| Bulk return             | Bare `Promise<number>`                                                                  | Simpler than Prisma's `{ count }` wrapper; rows go through `stream` instead.                                                                                               |
| `MutationEvents` fate   | Replaced by opt-in `MutationStream` via `stream: true`                                  | The one-by-one transactional emit was worth keeping; making it the _default_ return of every mutation was the mistake.                                                     |
| Stream opt-in spelling  | A `stream: true` query flag flipping the conditional return                             | Mirrors the established `subscribe: true`/`cursor` patterns; avoids three extra method names.                                                                              |
| Stream error contract   | Configurable: abort + rollback by default, `continueOnError: true` to commit survivors  | All-or-nothing is the safe default inside a transaction; skip-and-continue is real for imports, so it's a flag rather than a second method.                                |
| `loading` event         | Dropped                                                                                 | No idle phase exists for a mutation emitter; it was symmetry with `SubscriptionEvents`, never used by design.                                                              |
| Projections on bulk     | `never`-blocked unless `stream: true`                                                   | A count can't be projected; silently ignoring `select` would be a standing lie in the types.                                                                               |
| `where` on bulk         | Required; all-rows is an explicit `where: {}`                                           | An accidental table-wide update from an omitted key is the worst default in an ORM. Deliberately stricter than Prisma.                                                     |
| `skipDuplicates`/`soft` | Carried over unchanged (`createMany`; `delete`/`deleteMany`)                            | `skipDuplicates` is settled Prisma surface; `soft` remains a placeholder that specs/soft-delete.md owns.                                                                   |
| Singular cardinality    | In-statement `count(*) = 1` guard + `__matched` on the close                            | The type layer cannot see a dropped constraint; a guard in the statement costs one uncorrelated count and makes "exactly one row" true of the write, not just of the type. |
| `PartitionPruning`      | Bulk forms only                                                                         | A singular mutation pins its partition through the PK (partition key ⊆ PK on any partitioned Postgres table with a PK); nothing left to prune.                             |

## Edge cases

- **`where` on the bulk verbs is enforced at intake, not by the types alone.**
  The Decisions table above has said "required; all-rows is an explicit
  `where: {}`" since M4, but the runtime compiled `updateMany({ data })` exactly
  like `where: {}` and rewrote the table — the contract held only for callers
  the type layer could reach. `model-client.ts` now requires it on `updateMany`,
  `deleteMany` and `restoreMany` before compiling (`query-compilation.md`
  "Intake"). `where: {}` is unchanged and still means every row.
- **Singular no-match**: `update`/`delete`/`upsert`-update with a valid PK that
  matches nothing → runtime throws `NotFoundError` (`errors.md`; Prisma's
  `P2025` analogue). The types promise `R`, not `R | null`, which is exactly the
  contract that makes the throw mandatory.
- **Singular cardinality** (the type promise's runtime defense): `UniqueWhere`
  is a statement about the database, and a dropped constraint or index breaks it
  without breaking the query — the same `where` then addresses several rows. The
  four singular row verbs (`update`, `delete`, `upsert`'s update branch,
  `restore`) therefore write through `… and (select count(*) from <sel>) = 1`,
  where `sel` is the CTE the addressing already built: one uncorrelated count,
  no extra round trip, and the action reaches one row or none. The same guard
  gates the i18n shadow upsert, which reads the same CTE. The close reports that
  count as `__matched`, so the executor tells a stale unique from a plain miss:
  more than one row raises a `CosmoError` naming the model, the verb, the count
  and the properties the selector used, with the `cosmo pull` + `cosmo generate`
  hint — **before** the `ifVersion` conflict, because a selector that no longer
  identifies a row is the more fundamental failure and nothing was written
  either way. Bulk verbs are unguarded by construction, and nested relation ops
  keep their existing must-match checks.
- **`skipDuplicates` under `stream: true`**: skipped conflict rows emit no
  `data` event and don't count toward `finish`'s `count`; their indices are
  simply absent from the emitted sequence (not errors).
- **`continueOnError` + rollback overlap**: `finish(count, committed)` keeps the
  two failure shapes distinguishable — `(0, false)` is an aborted default run;
  `(n, true)` with prior `error` events is a partial `continueOnError` commit.
- **Streamed rows are pre-commit**: under the default mode, `data` events are
  provisional until `finish(…, true)` — acting on rows before `finish` means
  acting inside an uncommitted transaction, an inherent sharp edge.
- **Models with no PK** (`UniqueWhere = never`, e.g. view-shaped tables):
  singular `update`/`delete`/`upsert` become uncallable (`where: never`) while
  `create` and all bulk forms still work.
- **`stream: true` inference** keys off `Q extends { stream: true }`, so the
  flag must be written literally in the call (same constraint
  `subscribe:
  true`/`cursor` already have).

## Out of scope

- Read-side `Subscription` semantics — specs/subscriptions.md still owns
  `subscribe: true`, `SubscriptionEvents`, and the paginated live surfaces.
  `MutationStream` is defined here, not there.
