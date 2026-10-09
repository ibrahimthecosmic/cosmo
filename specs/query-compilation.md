# Query compilation — the single-statement contract

## Overview

Every cosmo operation compiles to **one SQL statement** unless this spec
explicitly says otherwise. This is a contract, not an optimization note: the
enumerated exceptions below are closed — a new read or write shape that can't
compile to a single statement needs a spec change, not a quiet extra round-trip.
Relation loading never becomes N+1, and nested mutations never become non-atomic
multi-statement sequences.

A deliberate byproduct: compiling a query yields its **dependency footprint**
(every table the statement touches), which is exactly what the subscription
invalidation index needs (`subscriptions.md`). One compiler, two consumers.

## Goals

- **Reads**: `findOne`/`findMany`/`count`/`aggregate`/`groupBy`, at any
  `include`/`select` nesting depth, are one `SELECT`.
- **Writes**: singular and bulk mutations, including nested creates/connects
  (`mutations.md`, `mutation-payloads.md`), are one statement via data-modifying
  CTE chains — atomic even outside an explicit transaction.
- **Determinism**: same query object + metadata ⇒ same SQL text with only
  parameter values varying, so statements hit the driver's prepared-statement
  cache.
- **Footprint emission**: `{ tables, columnsPerTable, equalityPredicates }`
  produced during compilation, at zero extra cost, for the subscription
  registry.

## Non-goals

- **No query-plan tuning surface** (hints, join-strategy knobs). The contract is
  statement _count_, not plan shape; Postgres owns the plan.
- **No cross-query batching** — two `findMany` calls are two statements
  (`$transaction`'s tuple batch pipelines them but doesn't merge SQL).
- **No raw-SQL analysis**: `$execute` escapes the contract entirely. `$sql`
  fragments and `$raw` sources (`raw-sql.md`) compile _inside_ the single
  statement, but their text is never parsed — a `$sql` table's read set is every
  column, and a `$raw` source has no footprint (not subscribable).
- **No emulation of missing SQL features**: anything Postgres can't express in
  one statement is either an enumerated exception or unsupported.

## Approach

### Intake: the query is read once, at the edge

Every verb runs one intake step (`model-client.ts#INTAKE`) before any compiler
sees the query. The compilers behind it — fifteen call sites across `compile`,
`where`, `agg`, `mutate` — then read members that are known to exist and known
to be the right container, and carry no guard of their own. This is the shape
B50 settled for unknown columns, applied to the query object itself.

The step checks, in order:

1. **The query is a plain object.** `findMany(null)` died on a property read;
   `findMany('x')` was a silent full-table read.
2. **Its top-level key set is the verb's own, closed**, with a did-you-mean for
   a near miss. A misspelled `wher` was ignored, which is a full-table read
   wearing a typo; `includes`, `orderby` and `pageSize`-alikes the same. The
   table is a `Map`, not an object literal, so `constructor` and `__proto__` are
   unknown names like any other.
3. **Each member present carries the container its key means** — `where` an
   object, `distinct`/`by` arrays, `data` an object (an array of objects on
   `createMany`), `withDeleted` a boolean, `lang` a non-empty tag, `signal` an
   `AbortSignal`.
4. **The verb's required members are there** (`mutations.md` for the bulk verbs'
   `where`).
5. **The window and the cursor are legal** (`pagination.md`).
6. **The bulk-verb combinations hold**: `select`/`omit`/`include`/
   `continueOnError` need `stream: true`, since a count cannot be projected, and
   a bulk `stream` is `true`, not findMany's `{ chunk }`.

A selection is checked where it is read, because it recurses:

- a selection value is exactly `true` or an argument object.
  `select: { id:
  false }` — Prisma's spelling for "leave this out" — used to
  select the column, and so did `5`, `'yes'`, `{}` and `null`.
- `select` refuses `include`/`omit` beside it. The three are mutually exclusive
  by contract (`SelectOmitInclude`); the runtime used to drop the loser
  silently, so a query that asked for both quietly got one.
- an `omit` flag is a boolean; anything else read as "keep it".
- `_count` is `true` or `{ select }`.
- a relation argument's keys are checked against the fixed set its **kind**
  takes, spelled out in the message: a to-many embed is an offset findMany over
  the target, a to-one is a row reached through a join and has no window at all.
  `limit: -1`, `take: 5` and a nested `lang` were dropped silently, so the embed
  read something other than what was asked for.

A relation op in a mutation payload is checked where the payload is split
(`mutate.ts#partitionData`, `relation-ops.ts`), because it recurses too, and
both walkers reach their relations through that split:

- the value is an object of the ops its **kind** takes in the **verb** — a
  belongsTo update takes `connect` or the related row's own fields — with a
  did-you-mean, and at least one of them. `posts: true`, `author: null` and
  `set: 5` were TypeErrors inside the walkers; an unknown op (`createMany`,
  `connectOrCreate`) and an empty `{}` were dropped, and the write reported
  success.
- each op's container is the documented one: `connect` is `{ where, create? }`
  with a list `where` on a to-many, a to-many `create` is
  `{ data: [ … ], skipDuplicates? }`, a to-many `update` names its rows with
  `where`. Prisma's spellings are translated in the message (`connect: { id }`,
  `create: [ … ]`, a belongsTo's `disconnect: true` and nested `update`), since
  they are the likely cause (`docs/from-prisma.md`).
- a to-many connect-or-create pairs `create[i]` with `where[i]`: an entry may be
  left out (that `where` only connects), but a create past the last `where` is
  refused rather than dropped.
- **a foreign key is written one way per payload (B295).** A `create` naming
  `authorId` beside `Author` was always refused ("sets column 'author_id' both
  directly and through a relation"); an `update` / `upsert` now refuses the same
  pair, beside the relation's `connect` (two assignments to one column, which
  used to reach Postgres as a raw `42601`) and beside its bare update (whose row
  the column decides: it updated the _new_ parent, or raised `NotFoundError` on
  `null`).
- a `BelongsTo` `create` under a row `skipDuplicates` may skip is refused (B290,
  "Writes: CTE chains" below).

The shapes are one table in `relation-ops.ts`, shared with the payload
validators (`validators.md`), so a payload the validators pass is one the
compiler takes. It stops where a row payload or a filter begins; the walkers'
own intake reads those.

Two refusals sit outside the walkers, because the value — not its shape — breaks
before Postgres can judge it:

- **A lone surrogate** (B308). A JS string can hold an unpaired surrogate (a
  request body cut mid-character); Postgres cannot, and stored it as U+FFFD —
  after which a filter with the same string matched a row holding a different
  one — or, in `jsonb`, failed as a causeless 22P02. Every bound value is
  checked where the statement cache reads it off the query (`cache.ts#extract`,
  the one place a hit and a miss both pass), so values, filter operands, list
  elements and JSON documents (keys included) are covered with the caller's path
  and the offset (`intake.ts#illFormedAt`). `String.prototype.isWellFormed`
  keeps it O(1) for one-byte strings.
- **`ILIKE` under a nondeterministic collation** (B309). The artifact records
  the collation (`ColumnMeta.nondeterministic`), and Postgres has no `ILIKE`
  there on any version, so `iEq`, `iContains`, `iStartsWith`, `iEndsWith` and
  `iLike` are refused at compile time, naming `eq` (which already compares under
  the column's collation) and `$sql` with an explicit `COLLATE`. `LIKE` stays
  the server's to judge: 18 runs it, 13–17 refuse it, and the compiler does not
  know the server's version.

`showValue`, `showPath` and `nearestName` live in `context.ts` so every refusal
names the model, the verb, the path as the caller wrote it and what arrived.
`errors.md` "Input the database never sees" states the general line between what
cosmo refuses and what Postgres judges.

### Reads: nested JSON projection

Relations compile to `LEFT JOIN LATERAL (…) ON true` subqueries projected as
JSON, one lateral per relation property, recursively:

- **to-many** (`HasMany`, `HasManyThrough`): the lateral applies the embed's
  `where`/`orderBy`/`pageSize`/`offset`/`distinct` **per parent row** (this is
  what LATERAL exists for) and aggregates with
  `coalesce(jsonb_agg(… order by …), '[]')`.
- **to-one** (`HasOne`, `BelongsTo`): the lateral is `LIMIT 1` projecting a
  single `jsonb` (or SQL `NULL` for a missing row — distinguishing "no row" from
  a null column).
- **Polymorphic `BelongsTo`**: one lateral per discriminator arm over the arm's
  table, `CASE` on the discriminator column selecting which arm's JSON survives
  (`polymorphic-relations.md` union rebuild happens at decode).
- **relation `_count`** rides the same lateral as a `count(*)` scalar
  (`aggregates.md`).
- Scalar columns project at the top level (not through JSON) so top-level decode
  uses the driver's native parsers; only nested rows ride JSON, with the decode
  plan from metadata (`decode` families) rehydrating types the JSON transport
  flattens (dates, bigints, decimals, bytes).
- **A bounded root with laterals is chosen first** (B282): when an awaited
  read's root level has a limit (`pageSize`, `offset`, a cursor's `take`,
  `findOne`'s `limit 1`) and a lateral (an include, `_count`, relation
  aggregates, the i18n fallback), it compiles as
  `select <projection> from (select <root>.*, <order keys> from <root> where …
  order by … limit …) as <root> <laterals> order by <order keys>`
  (`compile.ts#windowFirst`, the live window's shape from B233). The laterals
  then run once per page row: built the other way round, Postgres ran them for
  every matching row under the sort and the limit discarded all but a page — 53
  ms against 1.85 ms for 20 rows of 2,000 — whenever the order was not
  index-provided. A level without a limit or a lateral keeps the single-level
  text, and so does a `lock`ed read (its `for update of <root>` names the table)
  and a `distinct` level (already two layers).

Query-level machinery composes into the same single statement:

- **soft-delete** default exclusion / `withDeleted` / `onlyDeleted` predicates
  applied at every depth (`soft-delete.md`);
- **i18n** fallback-chain resolution as a lateral over the shadow table with
  `ORDER BY` on the configured chain, `LIMIT 1` per translated column set
  (`i18n.md`);
- **partition pruning strict mode** is purely compile-time validation
  (`partitions.md`) — no SQL shape change;
- **`CustomSql`** fragments interpolate where the value is used (select list,
  `WHERE`, `ORDER BY`) with their args parameterized (`custom-columns.md`);
- **full-text `search.query`** compiles to `websearch_to_tsquery` predicates and
  rank expressions (`full-text-search.md`);
- **cursor pagination** fetches `take + 1` rows in the same statement (the
  `hasNext`/`hasPrev` peek obligation from `pagination.md`) — over-fetch, not a
  second query;
- **offset `paginate`** (`PaginatedResult`) includes `count(*) OVER ()` so
  data + total arrive together.

### Logical blocks (B109, specified 2026-09-27)

Contract (user decision 2026-09-27): **boolean algebra, with `{}` as true.** A
condition object with nothing in it (`{}`) means "no constraint", and the
logical keys combine the way their identity elements say:

| Spelling                   | Means                                     | Before                                      |
| -------------------------- | ----------------------------------------- | ------------------------------------------- |
| `where: {}`, `{ col: {} }` | true (every row)                          | same                                        |
| `AND: []`, `AND: [{}]`     | true                                      | same                                        |
| `OR: []`                   | **false** (no row), as in Prisma          | every row                                   |
| `OR: [{}, x]`              | **true**: an empty entry satisfies the OR | `x` alone                                   |
| `NOT: {}`                  | **false**                                 | every row                                   |
| `{ col: { OR: [] } }`      | false                                     | a raw `TypeError` (`Reduce of empty array`) |
| `{ col: { NOT: {} } }`     | false                                     | every row                                   |

**`undefined` is not "no constraint"** (B132, user decision 2026-09-28). B109
first let an object of only `undefined` members read as `{}`, which made an
unset variable a widening: `updateMany({ where: { userId } })` with no `userId`
rewrote every row, and `findOne({ where: { token } })` returned an arbitrary
one. An `undefined` value anywhere a filter is read — a `where` at any depth,
its operator objects, logical blocks and their entries, relation filters and
relation aggregates, `having`, `cursor`, a unique `where`, and the `where` of
nested reads and writes — is a `CosmoError` naming its path
(`context.ts#undefinedFilter`). The path runs from the query's root, so the root
model heads the message, and a condition nested in a relation names its own
model beside it: `post: \`where.Author.email\` (on user) is
undefined`(B224). "No constraint" is spelled by leaving the key
out, or`{}`. The query's own options stay optional
(`findMany({
where: undefined })`is no`where`, as is an include's`where:
undefined`), and`data`is not a filter: an`undefined` member there still means
"leave it".

The statement cache and the live share key both keep an `undefined` member below
the top level as part of the shape (`cache.ts#walk`, `share.ts#canonical` with
`keepUndefined`). A key that dropped it would let a warm `{ where: {} }` entry —
or a running `{ where: {} }` subscription group — answer
`{ where: { id: undefined } }` without compiling it, and the refusal would never
run.

A filter nests at most `MAX_FILTER_DEPTH` (256) path segments
(`context.ts#filterDepth`, B136). Past it the query has no cache or share key
and the compiler refuses it by name: 10,000 nested `AND`s were a raw stack
overflow, and a relation filter 1,000 hops deep exhausts the Postgres parser. An
app that passes request JSON through as a filter gets the refusal, the
`undefined` rule above, and the value checks of `errors.md` for free. It still
owns what the filter may reach: a filter from a request can read any column the
model has.

Projections are capped the same way (B159, `compile.ts#relationBudget`): an
`include`/`select` nests at most `MAX_INCLUDE_DEPTH` (16) relation levels, and
one statement builds at most `MAX_RELATION_VALUES` (1,000) relation values.
Every relation included at every level grew ~2.2× per level, and 14 levels (a
2.2 MB request) took 8 s of synchronous compile and 3.3 GB before the statement
was refused. And the compile counts the query values it binds as it goes
(`context.ts#countParam`, in `param` and `params`): past `PARAM_CEILING`
(65,533, the most the driver sends) it refuses at once, where the driver's own
refusal came only after the whole statement was built — 2 s for a 300,000-entry
`OR`. The count is per statement: `createMany`'s chunks compile apart.

- **Compile:** `compileWhere`, the operator-level `compileOps`, and `having`'s
  `agg.ts` logic each fold a block's parts into one of three results: a
  fragment, `TRUE` (no constraint, the fragment `undefined` today) or `FALSE`
  (the literal `false`). `OR` over parts: any `TRUE` makes it `TRUE`, `FALSE`
  parts drop, and no parts left makes it `FALSE`. `AND` is the mirror. `NOT`
  flips `TRUE`/`FALSE`. A `FALSE` at the top of a `where` compiles to
  `where false`: one statement, no special case in the executor. Relation
  filters (`some`/`every`/`none`) wrap their inner result as today. An empty
  `in` / `notIn` list is the same kind of constant (B111): `in: []` is `FALSE`,
  `notIn: []` is `TRUE`, so it folds with its neighbours instead of rendering
  `false and …`.
- **`NOT` takes one object**, which is its type (`WhereIn`, `Having`). An array
  there compiled as an empty object (true), so `NOT: [a, b]` read as `NOT {}`.
  It is now refused at the walker with a message naming both readings
  (`NOT: { OR: [a, b] }` / `NOT: { AND: [a, b] }`). That is `errors.md`'s one
  new refusal.
- **Nothing else moves.** The footprint and level-3 extraction already skip
  logical blocks (`footprint.ts#pinnedValues`), and a `false` query can only
  over-invalidate. `joinFragments` no longer sees an empty list (B108 makes it
  refuse one outright with an internal error, which is a compiler bug, never
  user input).
- **Breaking, in the changelog:** any caller relying on `OR: []` meaning every
  row gets none. The access-control shape
  (`OR: allowed.map((id) => ({ projectId: id }))`) was the reason to decide this
  way.
- **Docs:** `docs/from-prisma.md`'s `AND`/`OR`/`NOT` row becomes accurate ("same
  semantics, `{}` is true"), and `errors.md` lists the `NOT`-array refusal.
- **Pins:** the table as a `where_test.ts` block (SQL) and a `read_test.ts` step
  against the ops fixture (row sets), plus `having` and a relation `some`
  wrapping each shape.

### Writes: CTE chains

- Singular `create` with nested writes: the root `INSERT … RETURNING` is a CTE;
  dependent inserts/connects reference it; the final `SELECT` projects the
  mutation's read shape (which reuses the read compiler above).
- `update`/`delete`/`restore` singular forms: one statement with `RETURNING`,
  soft-delete rewriting `delete` → `UPDATE … SET deletedAt` unless `force`
  (`soft-delete.md`).
- Bulk count-returning forms: one statement, `RETURNING` only the count.
- **The database's own foreign-key actions** (B320, decided 2026-10-06). Every
  CTE reads one snapshot, and the chain's own writes reach the projection
  through the table overrides — but `ON DELETE CASCADE` / `SET NULL` /
  `SET DEFAULT` and `ON UPDATE` actions run at statement end, where the
  projection cannot see them:
  `author.update({ data: { Posts: { delete: {} } },
  include: { Comments: true } })`
  returned the comment the cascade from its post had removed. The artifact
  records the actions (`metadata.md`); a singular write whose chain deletes a
  row an `onDelete` key references, or sets a column an `onUpdate` key follows
  (`mutate.ts#setsOffActions`), carries its root out as text (`__row`) and the
  runtime re-reads the returned tree in a second statement
  (`mutate.ts#compileReread`): the root by primary key — or, when it is gone (a
  delete, or a cascade reaching it), its image, so a deleted row is returned as
  it was and its relations as the database now has them. Inside the caller's
  transaction it is the next statement; outside one the two run in a transaction
  of cosmo's own. A write that sets nothing off stays one statement. A mutation
  stream's batched slice sets the same test, and runs such a slice row by row,
  each row re-read. A trigger is invisible to the compiler, so what one does in
  the same statement is still not in the returned rows.
- **Row addressing (B120).** A write that reaches existing rows reads them in a
  `sel` CTE (the full read machinery: visibility, relation filters, i18n), then
  targets them **by primary key**, with the addressing — the unique `where`, the
  parent joins, the visibility scope, the caller's `where`, the version guard —
  compiled a second time against the write's own row:
  `update t as u set … where (u.pk…) in (select pk… from sel) and <addressing
  over u>`.
  In READ COMMITTED, a row another transaction updated while this statement
  waited for its lock is then found by identity and re-checked on its new
  version, exactly as a plain `UPDATE … WHERE` is: a row that still matches is
  written, one that stopped matching is skipped. The first cut addressed by
  `(tableoid, ctid)`, and a concurrently updated row has a new `ctid`, so it was
  silently skipped: lost increments, a false `NotFoundError` on a singular verb,
  a `deleteMany` that deleted nothing. Locking the pick does not fix that
  (measured). A **bulk count is the rows the write changed** (`count(*)` over
  the write CTE), never the rows `sel` matched, so a row a concurrent
  transaction moved out of the filter is not counted. A model with **no primary
  key** keeps `(tableoid, ctid)` plus the re-applied addressing: a concurrent
  update there skips the row, and the count says so. `sel` stays the source of
  the cardinality guard, `__matched` and the self-write pre-images.
- **Checks raise inside the statement (B121).** A chain holding more than one
  write raises its must-match checks — every `connect` and `set` target, a
  to-one nested `update`'s row (B128), the root's not-found (with the stale
  unique and `ifVersion` conflict it can stand for) and the overlap refusal
  below — in its final select:
  `case when <failed> then (select
  'cosmo:check:<n>')::int end`. The `22P02`
  aborts the statement, and every write it made rolls back with it; the executor
  maps the marker back to the error the check stands for, with the same class
  and message as before. The marker sits in a sub-select because the planner
  folds a constant cast in a `CASE` arm at plan time. A chain holding one write
  projects its checks and the runtime throws, as before: nothing was written
  either way. Before this, the checks ran in JS after the statement had
  autocommitted, so a failed `connect` kept every other write in the payload.
- **Two writes to one row refuse (B123).** Postgres applies one modification per
  row per statement, and which one wins is the plan's choice. When two write
  CTEs of a chain can reach the same table (a keyed model; inserts excepted — a
  statement cannot see its own inserts), the close checks each pair for a shared
  key and raises a `CosmoError` naming both ops and the key. The pair is
  compared on the rows each write _meant_ to reach — its `sel`, or a re-read of
  a direct write's `where` — not their `RETURNING`: the losing write's
  `RETURNING` silently lacks the row. Ops that filter (`disconnect`, `update`,
  `delete`, `set`'s detach) see the rows as they were before the statement, so a
  row created in the same payload is out of their reach. Three refinements
  (2026-10-06):
  - **A link is a write to the link it meets (B291).** A through relation's
    `set` or `connect` is an `insert … on conflict do nothing` into the join
    table; against a join row that already exists it changes nothing, so beside
    an update of that row it is no overlap — but beside a delete of it
    (`disconnect`, `delete`, `set`'s detach) whether the link survives is the
    plan's choice, and the pair refuses as on a `HasMany`. Its pick is the
    existing join rows from this parent to the resolved target.
  - **One listed op is one change (B296).** The entries of one `connect` / `set`
    list naming one row twice (two selectors, or one written twice) apply once:
    they share an overlap group, no pair within it is checked, and each entry's
    must-match check reads the union of the list's `RETURNING`s, since Postgres
    applies one of the two updates. A connect-or-create entry stays out of its
    list's group — its create would run beside the update that lost.
  - **Writes that cannot both run are no pair.** The two branches of an
    `upsert`, and a write whose parent row was not written: a connect's pick
    holds its rows only where its parent CTE has a row.
- **Every write runs where its parent row was written (B290).** A payload has
  halves that may not run — `upsert`'s branches, a connect-or-create's `create`
  (only when the connect misses), a `skipDuplicates` row (skipped on a conflict)
  — and everything nested under such a half holds under the same condition. A
  child that copies a key from its parent's CTE is conditioned by construction;
  the writes that copy none say so outright: a through relation's far row
  (`exists (select 1 from <parent cte>)`), a `BelongsTo` parent created before
  its child (the child's guards and a row in each CTE it copies keys from), a
  connect's must-match check (gated, as `connectByFk`'s always was), and on the
  update side a `BelongsTo` connect-or-create (resolved after `sel`, under a row
  in it). The one shape a single statement cannot condition — a `BelongsTo`
  `create` under a row `skipDuplicates` may skip, inserted before the row that
  conflicts — is refused at intake; connect-or-create says "find it or create
  it" and keeps the parent on purpose.
- Ordering within a chain follows FK dependency order, computed from metadata's
  relation graph at compile time.
- Lists are flat. A joined list of any length (`joinFragments`: `and`, `or`,
  `,`, `union all`) is one fragment, never a nest of pairs, and a count over N
  CTEs is a VALUES sum, never an N-deep `+`. `createMany`'s batch path
  (`mutations.md` "`createMany` at scale", B108) is the one bulk insert that is
  not a chain per row.

### Enumerated exceptions (the closed list)

1. **App-resolver `Custom` columns**: still one SQL statement (deps are merged
   into the select, deduplicated, never leaked), plus the resolver calls after
   rows arrive — external calls, not extra SQL (`custom-columns.md`).
2. **`$refresh`** on materialized views: `REFRESH MATERIALIZED VIEW` is its own
   statement by nature (`views.md`).
3. **Mutation streaming** (`stream: true`): row-by-row delivery inside one
   transaction — a create in slices of 1,000 rows a statement (B256), the other
   verbs a statement per row (`mutations.md` owns semantics).
4. **`$transaction`**: multiple statements by definition; each member query
   individually honors this spec.
5. **Subscription refresh**: a re-run of the compiled single statement — the
   exception is that it runs again, not that it splits.

### The footprint

Compilation walks every table reference it emits; the footprint records:

- `tables`: every `(schema, table)` in the statement — root, laterals,
  through-join tables, i18n shadow tables, polymorphic arms (all arms — the
  discriminator is data, not schema);
- `columnsPerTable`: columns read (select + where + orderBy + join keys), for
  column-level invalidation;
- `equalityPredicates`: top-level-`AND`-reachable `col = $param` /
  `col IN ($params)` predicates with their parameter values, per table — the
  subscription index's branch keys. Anything else (ranges, `ilike`, `OR`,
  subquery predicates, `CustomSql`) is recorded as `opaque: true` for that
  table, degrading that table to level-1/2 matching (`subscriptions.md`).

Footprints are computed for subscribed queries only (the walk is cheap, but
there's no consumer otherwise).

## Decisions

| Decision             | Choice                                 | Why                                                                                                                                             |
| -------------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Relation strategy    | LATERAL + jsonb, always                | Per-parent limits/ordering work naturally; no N+1 cliff; one strategy to test and cache.                                                        |
| Contract scope       | Statement count, enumerated exceptions | "Whenever possible" rots; a closed list keeps the promise checkable.                                                                            |
| Top-level scalars    | Native columns, JSON only when nested  | Full driver parser fidelity where it's free; decode plan covers the JSON-flattened rest.                                                        |
| Nested mutations     | Data-modifying CTEs                    | Single-statement atomicity without wrapping every create in a transaction.                                                                      |
| Total count (offset) | `count(*)` over the bare `where`       | One statement beats a second COUNT query; it never reads the projection (B233), and a live surface can opt out (`subscribe: { count: false }`). |
| Footprint            | Byproduct of compilation               | The compiler is the only component that authoritatively knows what SQL touches.                                                                 |
| Prepared statements  | Deterministic SQL text                 | Same shape ⇒ cache hit; parameter values never change the text.                                                                                 |

## Edge cases

- **Deep nesting**: capped at `MAX_INCLUDE_DEPTH` (16) relation levels, with
  `MAX_RELATION_VALUES` (1,000) relation values per statement (B159); below the
  caps statement size grows linearly with the query object the user wrote.
- **`nulls` on a column that holds none**: a `NOT NULL` column of the row itself
  (not through a to-one hop, not translated, not CustomSql) drops the NULLS
  clause (B240). It changes no order there, but Postgres matches an index on it:
  `desc nulls last` over 1M rows was a seq scan and a sort (316 ms) where `desc`
  reads the index (0.06 ms).
- **`pageSize: 0`** embeds: compile to `'[]'::jsonb` without a lateral (skip the
  join entirely); footprint still records the table (the shape depends on it — a
  `patch` could raise `pageSize`). An embed takes `pageSize` / `offset`, and
  refuses `take` / `skip` by name (they are a cursor's).
- **Aggregates over empty groups / nullability**: decode honors
  `aggregates.md`'s precise result nullability; no SQL-shape impact.
- **`jsonb` size limits**: a nested result past Postgres's `jsonb` cap — 256 MB
  (268,435,455 bytes) for one string, and for an array's or object's elements
  together — fails the query loudly, not worked around. The cap was written here
  as 1 GB (the `text`/`bytea` field limit) until B399 measured it. A read's
  `54000` with the server's `jsonb` cap message maps to a `CosmoError` of reason
  `result-too-large` naming the way out (`errors.ts#resultTooLarge`): only
  cosmo's JSON projection builds `jsonb` in a read. Every live query rides its
  whole result as one `jsonb_agg`, so the cap bounds it as a whole; a live query
  failing with it is not retried on a timer (`live.ts#LiveQuery.futile`), only
  on a new stale mark, `patch()`, a page move or `reload()`.
- **Identical relation included twice** (via different selects): two laterals —
  deduplication is a future optimization, correctness first.

## Interactions

- **`subscriptions.md`**: consumes footprints; refresh re-runs compiled
  statements as-is.
- **`custom-columns.md`**: deps merge + resolver batching sit on top of the
  single statement; `CustomSql` interpolates inside it.
- **`pagination.md` / `aggregates.md` / `soft-delete.md` / `i18n.md` /
  `polymorphic-relations.md` / `full-text-search.md`**: their runtime
  obligations compile as described above, inside the one statement.
- **`transactions.md`**: member queries adopt the transaction connection;
  compilation is identical.
- **`metadata.md`**: name mappings, relation graph, decode families, and
  soft-delete/i18n/partition wiring all read from the cached metadata.

## Runtime notes

- SQL is built on the postgres.js fork's tagged-template/fragment API —
  fragments compose the laterals; no string concatenation of identifiers outside
  the driver's escaping.
- Compilation is deterministic per query shape: the alias counter is per
  statement, so identical shapes yield identical SQL text (pinned by an e2e
  text-equality test) and the driver's prepared-statement cache does the
  caching. The app-side per-shape cache is specified in `statement-cache.md`
  (M9): values route through `ctx.value(path, value)` placeholders so a shape
  compiles once and later queries execute by extraction; the SQL text is
  unchanged by it.
- M2's acceptance gate: an integration suite asserting **statement count == 1**
  per contract operation (driver-level statement counter), plus result parity
  against naive multi-query reference implementations for nested reads.
