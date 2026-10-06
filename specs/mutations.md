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
- No bulk upsert beyond `createMany({ onConflict })` (B255, "Bulk upsert"
  below): no nested writes in it, no stream of it. (Decided against until
  2026-10-02; a sync by natural key cost one statement a row.)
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

export type MutationStream<R> =
  & IEventEmitter<MutationStreamEvents<R>>
  & PromiseLike<R[]>
  & AsyncIterable<R>;
```

- **Awaitable and iterable (B274)** — beside the events, the stream is a promise
  of the rows `data` carried, settled by `finish`: a committed stream resolves
  (with `continueOnError`, the survivors), a rolled-back one rejects with the
  first `error`; and an async iterable of the same rows, which throws that error
  at its end. Nothing is buffered until `then` or the iterator is first used, so
  a stream consumed through its events alone holds no rows; either used after an
  event went by rejects (`invalid-state`) rather than answer with only the rows
  after it.

- **`loading` dropped** — a mutation emitter starts working the moment it's
  created; there's no pre-query idle state to signal.
- **`data` carries `(row, index)`** — the index into the submitted batch. The
  old `last: boolean` is subsumed by `finish`.
- **`error` carries the failing index** where one exists (a per-row failure);
  absent for whole-statement failures (connection loss, serialization failure).
- **`finish` carries `(count, committed)`** — rows actually applied, and whether
  the stream's transaction committed (always `false` for a stream inside a
  `$transaction`, whose rows commit with it — below). The streaming path's
  version of the count the Promise path returns.

Execution contract for a runtime: the rows mutate inside a single transaction,
emitting `data` per row in input order with its index. An all-or-nothing stream
batches: BATCH_ROWS (1,000) rows per statement.

- **`createMany`** (B256): the batch path's insert, its rows read back through
  the projection in insert order, which is the input's
  (`mutate.ts#compileCreateRows`, one numbering per column set).
- **`updateMany` / `deleteMany` / `restore`** (B285): after the pick (below),
  each slice of picked keys is one statement — the write addressed by
  `(<primary key>) in (…)`, its rows read back through the projection, the key
  props injected when the projection leaves them out and stripped after
  (`mutate.ts#compileStreamRows`) — and the runtime pairs each row with its key
  and emits them in pick order. A write carrying a check a row's statement
  reports per row (a nested `connect`, a to-one nested update) is not batched.
- **The fallback:** each slice runs in a savepoint; one whose returned rows do
  not pair with its input (a `skipDuplicates` conflict, a trigger that
  suppressed a row, a picked row this stream already removed) or that fails is
  undone and runs row by row, so a failure's index stays exact. The next slice
  batches again.
- **One statement per slice** writes the slice's rows together, as the counting
  form would: a trigger or cascade one row fires that removes another row of the
  same slice runs after both were written, so that row is emitted (row by row,
  it was skipped). Rows in later slices keep the skip.

A `continueOnError` stream mutates one row per statement, each in a savepoint
(about 0.8 ms a row; `docs/querying.md` states the prices).

- **The pick** (`updateMany`/`deleteMany`; B208): the stream's transaction first
  selects the rows' keys with the claim form's own pick (`row-locking.md` "The
  claim form") — `where`, then `orderBy` and `limit` when given, primary-key
  order otherwise — **always `for update`**, with `lock`'s wait policy. The rows
  emitted are exactly the rows picked, in that order: a row a concurrent writer
  moved out of `where` before the lock is re-checked by Postgres and left out,
  and none can move afterwards. Each slice (or row) is then written by key. A
  picked row this stream's own earlier slices or rows removed (a cascade, a
  trigger) is skipped: no `data`, not counted, not an error.

- **default (`continueOnError` absent/false):** `error` fires once with the
  row's index, the transaction rolls back, `finish(0, false)` fires. Rows
  already emitted via `data` were never committed — all-or-nothing.
- **`continueOnError: true`:** `error` fires per failed row, remaining rows
  proceed, the transaction commits what succeeded, `finish(n, true)` fires with
  the applied count.

`finish` always fires exactly once, last.

**Inside a transaction** (B329): a stream on a transaction client (either
`$transaction` form) runs on the transaction's own connection, inside one
savepoint of it, instead of a transaction of its own — it used to send a BEGIN
of its own and never settle. A failure rolls back to that savepoint, so it
undoes the stream alone and the enclosing transaction carries on;
`continueOnError` keeps its per-row savepoints inside it. Nothing commits until
the enclosing transaction does, so `finish` reports `committed: false` on
success too (the count is the rows applied, `0` after a failure), and the
stream's promise and iterator settle on whether the stream succeeded. Await or
drain the stream before the transaction's next statement: a statement
interleaved on the connection while the stream runs lands inside its savepoint,
and the stream's failure would undo it.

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

### `createMany` at scale (B108, specified 2026-09-27)

`compileCreateMany` compiles each element as its own create chain, so each
element may carry nested writes. It sums the per-element counts as
`(select count(*) from w0) + (select count(*) from w1) + …`. Measured at 5
columns × N rows:

| Rows  | Result                                                      |
| ----- | ----------------------------------------------------------- |
| 250   | 102 ms                                                      |
| 1,000 | 363 ms                                                      |
| 2,000 | 1,020 ms                                                    |
| 4,000 | Postgres `stack depth limit exceeded`                       |
| 6,000 | the client's `RangeError: Maximum call stack size exceeded` |

Three causes, each fixed on its own:

1. **Nesting.** `context.ts#joinFragments` folds a list with `reduce` into a
   left-deep fragment tree: N parts become N levels of nesting, which the
   driver's `stringify` and cosmo's `cache.ts` walk/render both recurse through.
   The count sum is N levels deep in SQL as well. **Fix:** flat fragments.
   `joinFragments` calls the tag once over up to 32 parts with a synthetic
   `TemplateStringsArray` (`['', sep, …, sep, '']`, with `raw`), and a longer
   list joins 32-wide groups, so 100,000 parts nest four levels deep. The
   synthetic strings are memoized per separator and width, never built per call:
   the driver keys an origin-stack cache on each tagged call's strings array in
   a module-level `Map`, so a fresh array per call would be held forever (found
   while building). The rendered text is byte-identical to the fold's, so no SQL
   pin moved. The same fix covers every long `and`/`or`/`,`/`union all` list:
   the old fold overflowed the render at 5,000 parts. A 10,000-entry `OR` now
   runs, and a 70,000-entry one (past the parameter ceiling) meets the driver's
   own `MAX_PARAMETERS_EXCEEDED` (pinned in `mutation_test.ts`). An empty list
   is an internal error: the logical blocks fold to true/false first (B109).
   `mutate.ts`'s own `unions.reduce` (table overrides) goes flat the same way.
   The count becomes one flat
   `select sum(c) from (values ((select count(*) from w0)), …) v(c)`, because
   Postgres's own set-operation tree is left-deep too: a flat 8,000-branch
   `union all` still hits its stack limit, while a VALUES list and a 30,000-term
   `OR`/`AND` do not (probed).
2. **One CTE per row is slow to plan.** Even flat, 8,000 per-row CTEs took 20.9
   s in Postgres. The same 8,000 rows as one
   `insert … select … from
   unnest(…)` took 52 ms. **Fix: the batch path.**
   Elements that carry no nested writes, belong to an untranslated model (a
   translated create always writes its shadow row), set at least one column, and
   whose every column's write is `param(transform) + cast` (every family but
   geometry/geography, which build `geoExpr`), compile as one insert per
   **column set**:

   ```sql
   insert into "public"."items" ("a", "b", "j")
   select u.c0::text, u.c1::integer, u.c2::jsonb
   from unnest($1::text[], $2::text[], $3::text[]) as u(c0, c1, c2)
   [on conflict do nothing]
   returning *
   ```

   Each column ships as one `text[]` of the family's text form (the transform
   `writeValue` already applies, then the driver's text serialization: ISO for a
   `Date`, `String` for a bigint, `\x…` for bytes, `JSON.stringify` for json,
   the array literal for a scalar list). It is cast back per column, which was
   probed for jsonb, enum, bytea, `int[]`, timestamp, numeric and NULLs.
   Elements that omit a column (to take its default) form their own column set:
   one statement for each distinct set. cosmo-maintained columns (`UpdatedAt`,
   `Version`) are the same expressions the per-row path writes, outside the
   arrays. The insert CTE registers in `chain.writes` like any other, so
   self-write images and the returned count work unchanged. The SQL text depends
   on the column set alone, never on the row count: one prepared statement for
   any batch size, where the per-row form gave one per distinct length.
3. **The per-row path has no ceiling.** Elements that cannot batch keep the
   per-row chain (nested writes, i18n rows, geometry). **Fix (user decision
   2026-09-27): split, atomically.** Elements are chunked so that no statement
   exceeds `PARAM_CEILING` bind parameters (65,533: the driver refuses 65,534
   and up) or `PER_ROW_CHUNK` elements. The parameter count is bounded from
   above before compiling (one per leaf value plus one per object). The chunk is
   100, measured while building: per element, a statement of 50 took 2.0 ms, 100
   took 1.5, 200 took 1.6 and 500 took 2.0, since planning grows past about a
   hundred chained elements. The chunks run inside the caller's `$transaction`
   when there is one, and otherwise inside one that `createMany` opens, so the
   call stays all-or-nothing. The result is the sum of the chunks' counts. A
   batch-path statement past the ceiling is impossible (it binds one array per
   column), so only the per-row path chunks.

The order of statements follows the order of first appearance (a column set's
batch statement runs where its first element sits), which only matters for
constraint timing, and deferred constraints see the whole call at commit.
`skipDuplicates` rides every statement. The streamed form (`stream: true`)
batches on its own (B256, "`MutationStream`" above). `toSQL()` on a call that
splits describes the first slice's statement.

Past `UNCACHED_ROWS` (1,000) rows a statement compiles outside the statement
cache (B245): its shape records a value per row and column, which no other
call's row count would hit, and recording, extracting and comparing it for an
entry too big to keep cost more than the insert. Each column binds as one array
argument — the parameter transform takes the values as an array, never a spread,
so no row count reaches the engine's argument limit (a 120,000-row call
overflowed the stack). A cached shape's transforms close over the column's
encoder and row indexes alone, never the call's `data`.

### Bulk upsert (B255, specified and built 2026-10-02)

`createMany({ data, onConflict: { target, update } })` is the batch path with
`ON CONFLICT (<target>) DO UPDATE`:

- `target` is the primary key's property or a unique group's properties — a
  property or a list, matching one key exactly (the runtime refuses any other
  set, naming the keys). A live-scoped unique (B251, a partial index
  `WHERE <the
  DeletedAt column> IS NULL`) carries its predicate, so Postgres
  infers that index and a soft-deleted twin does not conflict.
- `update` is `'all'` — every column the rows set beyond the target — or a
  non-empty list of columns, each of which every row must set (a column a row
  leaves out would take its default). Nothing to update is refused, naming
  `skipDuplicates`.
- The set also advances `UpdatedAt` and `Version`. On a soft-delete model the
  update applies only to a live row (`DO UPDATE … WHERE <deletedAt> IS NULL`): a
  deleted row holding the key is left alone and not counted.
- The count is the rows inserted plus the rows updated (the CTE's `RETURNING`).
  The self-write image is the `upsert` kind — changed, not inserted.
- Refused: a row the batch cannot take (a nested write, a geometry, a translated
  model's row), `skipDuplicates` beside it, `stream` beside it. Two rows with
  one key in one call are Postgres's `21000`, mapped to a `DatabaseError` that
  says so.

Pins:

- `mutate_test.ts` SQL for a batch column set, two column sets, a mixed batch +
  per-row call, and the chunk boundary.
- An e2e `createMany` of 50,000 rows with a count and a live subscription that
  sees it (self-write images).
- A mixed call with nested writes across a chunk boundary rolling back as one.
- `bench/` gains `createMany` at 1k / 10k / 50k rows.
- A `joinFragments` unit test at 100,000 parts.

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
- **A to-one nested `update` must reach its row** (B128): a hasOne or
  hasOneThrough `update`, or a belongsTo's bare update payload, that finds no
  related row under a parent row it ran for — none there, a null FK, or a parent
  soft-delete hides — throws `NotFoundError` ("`update` on author.Profile
  matched no row (missing, or soft-deleted)"), as `connect` does and Prisma's
  nested update does. It is checked per parent row, inside the statement
  (`query-compilation.md` "Checks raise inside the statement"), so nothing else
  in the payload commits. A hasMany `update: { where, data }` is a filter, and
  matching zero rows is fine.
- **A `connect` under a missing root** (found fixing B121): a to-many or hasOne
  `connect` re-points the child's FK at the root's key. With no root row, the FK
  used to be set to NULL and the write committed; the attach now requires the
  root row, and the root reports its own not-found.
- **`skipDuplicates` under `stream: true`**: skipped conflict rows emit no
  `data` event and don't count toward `finish`'s `count`; their indices are
  simply absent from the emitted sequence (not errors).
- **`continueOnError` + rollback overlap**: `finish(count, committed)` keeps the
  two failure shapes distinguishable — `(0, false)` is an aborted default run;
  `(n, true)` with prior `error` events is a partial `continueOnError` commit.
- **`skipDuplicates` and the writes under a row** (B290): a skipped row writes
  nothing nested under it — its children, its through relations' far rows and
  join rows, its checks. The `BelongsTo` parent a row `create`s is inserted
  before the row, and one statement cannot take it back when the row conflicts,
  so `skipDuplicates` refuses a `BelongsTo` `create` (on `createMany` and on a
  nested `HasMany` / `HasManyThrough` create alike);
  `connect: { where, create }` finds the parent or creates it, keeping it either
  way. `query-compilation.md` "Writes: CTE chains" states the rule for every
  half of a payload that may not run.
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
