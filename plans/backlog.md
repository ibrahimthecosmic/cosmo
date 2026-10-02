# Backlog

Open items that are not milestone work: friction, gaps and ideas found while
using cosmo, with enough context to pick one up cold. Each item names where it
came from, what a user hits, and the candidate fix.

**When an item lands**, record what the build did in its entry (the commit, what
the fix turned out to be, what it found on the way), mark its heading
`(landed <date>)`, and move the entry — with its section intro, once the whole
section has landed — to the top of `plans/history/backlog-landed.md`. An item
decided against moves there too, with the reason in the entry and, where it
settles a contract, in the relevant spec. Numbering continues from the highest
B-number in the archive, or in this file (B259 at this writing).

Ordering within a section is by judged value, highest first. Assessment rounds
file their findings as one section each, newest first.

The twelfth round (B233–B242) landed 2026-10-02, after the eleventh (B225–B232)
and the tenth (B208–B224), and so did B243, found building it; all are archived
in `plans/history/backlog-landed.md`. The thirteenth round (B244–B259) is open
below.

## App patterns, porting from Drizzle, bulk data, Postgres beyond plain tables (assessment 2026-10-02, thirteenth round)

Four lenses no round had used, run inline in one session, no agents, Postgres 18
(`cosmo-postgis`, 5433) as the referee. Probes in the git-excluded
`probe/round13/` (`findings.md` is the raw log), one database each:
`cosmo_probe_r13_{app,drz,bulk,pg}` (and an empty `_drz2`).

1. **App patterns** (`app/`): a SaaS schema — orgs, soft-deleted users with a
   live-only unique email, versioned tasks, a job queue, idempotency keys,
   stock, likes, many-to-many tags — and the patterns every product writes, each
   raced 20 ways on a 20-connection pool. Filed **B249**, **B251**, **B258**.
   What held: `upsert` on a primary key, a partial unique and a compound unique
   (B122's re-run: one row, no errors); a `BelongsTo` connect-or-create;
   `createMany({ skipDuplicates })`; a guarded decrement (`updateMany` where
   `stock >= 1`: exactly 5 of 20 win); increment counters and a per-org invoice
   number; the claim form (8 workers × 200 jobs, no duplicates) and its
   `stream: true` form (a locked pick, then per-row updates in one transaction);
   the transaction form with `skipLocked`; a racing through-relation `set`; soft
   delete (re-create, upsert after delete, restore conflict, connect to a
   deleted row); `update({ data: {} })` and `upsert({ update: {} })` send no
   write; a cursor whose anchor was deleted or moved behaves as
   `specs/pagination.md` says.
2. **Porting from Drizzle** (`drizzle/`): drizzle-orm 0.45.3 and drizzle-kit
   0.31.11 against the same rows (29 column types), every value diffed, then the
   queries a Drizzle app writes. Filed **B244**, **B253**, **B254**, **B259**.
   What held: every value difference is Drizzle's own (a `text[]` NULL element
   read as the string `"NULL"`, `timestamp 'infinity'` as 1999-12-31,
   `-infinity` as an Invalid Date, `bytea` unparsed by `drizzle-kit pull`);
   `include` with `where`/`orderBy`/`pageSize`; relation `_sum`; `some` through
   a relation; `distinct`; `in: []` (nothing) and `notIn: []` (everything).
3. **Bulk data movement** (`bulk/`): 1M items (nine columns, `jsonb`, `text[]`),
   imported, updated, deleted, streamed, with and without live queries
   subscribed. Filed **B245**, **B246**, **B255**, **B256**. What held:
   `updateMany` over 1M rows takes the server time of a bare `UPDATE` (21.0 s vs
   22.2 s on this disk; the CTE and semi-join cost about 0.9 s) with flat client
   memory; the same with two live queries open (1M changes consumed in ~10 s,
   peak rss 159 MB, both refreshed); `deleteMany` of 100k rows in 1.7 s; a
   streaming read of 1M rows in flat memory; a 5,000-update `$transaction` batch
   in 2.0 s.
4. **Postgres beyond plain tables** (`pg/`): domains, an enum in another schema,
   one table name in two schemas, triggers that rewrite or cancel rows, an audit
   trigger into a third schema, range/hash/list partitions with a default and a
   sub-level, views and a materialized view, table inheritance, an exclusion
   constraint and a deferrable unique. Filed **B247**, **B248**, **B250**,
   **B252**, **B257**. What held: `RETURNING` carries a `BEFORE` trigger's
   rewrite on create, update, upsert and a create stream; a domain check is a
   `CheckViolationError` naming it; the other-schema enum filters, orders by
   declaration and groups; cross-partition updates move the row; `pruned`,
   composite-key cursors and upserts on a partitioned table; a live query on it
   follows inserts into a sub-partition, a row moving between partitions, a
   partition created after `subscription-setup` (the parent is in the
   publication) and a `TRUNCATE` of the parent; `ExclusionViolationError`;
   `upsert` on a deferrable unique (cosmo's upsert is not `ON CONFLICT`) and a
   deferred violation at `COMMIT` as `UniqueViolationError`; a view's nullable
   columns narrow in the entry file, and cursor mode then works; `$refresh` (and
   `concurrently`) refreshes a live materialized-view query.

### B244 — every `CustomSql<Date>` reads as an Invalid Date

- **What a user hits:** an argless expression column `when: CustomSql<Date>`
  whose SQL is `published_at` — the column itself — reads as an Invalid Date
  (`null` through `JSON.stringify`), and so does
  `date_trunc('day',
  published_at)`. The statement is right
  (`… ::text as "when"` returns `2026-10-01 00:00:00+00`); a `CustomSql<string>`
  of the same expression and a `CustomSql<number>` decode fine. Silent wrong
  data, on the first date expression anyone writes.
- **Why:** `compile.ts#valueDecoder` picks the date parser by the column's
  Postgres type (`dateParser(typesOf(ctx.schema)(column))`); a custom column's
  `pgType` in the artifact is `""`, which `dateParser` reads as a `date`
  (`dayText`) and hands a timestamp's text. Nothing covers a date-valued
  `CustomSql`: no test, guide or example has one.
- **Where:** `src/client/compile.ts#valueDecoder`,
  `src/client/decode.ts#dateParser`; `src/cli/generate.ts` (what a custom
  column's `pgType` records).
- **Candidate fix:** a custom date column decodes with the shape-sniffing parser
  `decode.ts`'s bare `'date'` family already has (a day has no colon), or
  `generate` records the carrier's kind so the instant parser is chosen. Pin
  `CustomSql<Date>` over a `timestamptz`, a naive `timestamp` and a `date` in
  the e2e suite, on both transports (a live query projects JSON).
- **Repro:** `probe/round13/drizzle/src/port4.ts`.

### B245 — `createMany` overflows the stack past ~100k rows, and costs 6 KB of heap a row on the way

- **What a user hits:** an import of 120,000 rows through `createMany` throws
  `RangeError: Maximum call stack size exceeded` (120k, 150k, 200k and 1M all
  do; 100k succeeds). Under the ceiling it is slow and heavy: 100k rows take 4.0
  s and peak rss climbs ~600 MB, where the same
  `insert … select … from
  unnest(…)` through `$execute` takes 2.0 s and ~110
  MB.
- **Why:** the batch path (B108) builds each column's array with
  `context.ts#params`, which calls `transform(...values)` — one spread argument
  per row, so the engine's argument limit is the row ceiling. B108's "100,000
  parts" bound the fragment nesting, not this spread. The cost is the shape
  recorder: `params` records a value node per leaf (390k `Map`s for 30k rows)
  for a statement the cache then bypasses (`$metrics().cache.bypasses`).
- **Where:** `src/client/context.ts#params`, `src/client/mutate.ts#batchInsert`.
- **Candidate fix:** `params` takes the values as one array (no spread); the
  batch path records nothing for a statement that never caches (or records the
  column set, not every value). Pin a 250k-row `createMany` in the e2e suite and
  a `bench/` case for 100k with its heap.
- **Repro:** `probe/round13/bulk/src/b1.ts`, `b3.ts`, `b4.ts`.

### B246 — the driver pins the first call of every statement shape, arguments and all, for the life of the process

- **What a user hits:** after one 100k-row `createMany` and a forced GC, the
  heap stays at 404 MB (31 MB before). More batches of the same shape do not
  grow it, a later 10-row batch does not free it, nor does `$disconnect()`.
  Every statement shape's first call is retained the same way; ordinary queries
  pin little, a bulk batch hundreds of MB.
- **Why:** a heap snapshot's shortest path from the GC roots is the driver's
  module-level `originCache` `Map` → an `Error` → its `CallSiteInfo`s → the
  closure contexts of the frames that built the query → `Query.args` → the
  100k-element `text[]` strings (and cosmo's shape recorder). `cachedError`
  (`../postgres/src/query.js:192`) creates one `Error` per template-strings
  array and never formats its stack, and an unformatted V8 stack keeps its call
  sites' functions and receivers alive. cosmo's synthetic strings arrays (B108,
  memoized per separator and width) are such keys. Upstream postgres.js has the
  same code.
- **Where:** the fork, `../postgres/src/query.js#cachedError` (and the
  `originStackCache` beside it).
- **Decided (2026-10-02):** push and tag the fork as v3.8.12.
- **Candidate fix:** in the fork, read `.stack` once at capture so V8 formats it
  and releases the call sites; a fork version bump here. Pin it in the fork's
  suite (a `WeakRef` to a large argument is collected after a GC) and with a
  heap assertion here beside B245's test.
- **Repro:** `probe/round13/bulk/src/b4.ts`, `b5.ts` (writes the snapshot); the
  scratchpad's `heap.py` walked it.

### B247 — retiring a partition leaves live queries on the partitioned model stale, indefinitely

- **What a user hits:** a live `event.count({ subscribe: true })` reads 4 and
  stays 4 through the retention job every partitioned table has —
  `TRUNCATE events_2026_09` (a leaf), `DROP TABLE events_2026_11`,
  `ALTER TABLE events DETACH PARTITION events_default` — while the table holds 1
  row. No error, no reset; the next unrelated write repairs it. A `TRUNCATE` of
  the parent, and of a plain table, refresh as they should.
- **Why:** under `publish_via_partition_root` pgoutput drops a leaf's `TRUNCATE`
  (it publishes partitions only as the root), and `DROP`/`DETACH` are DDL, which
  logical replication never carries.
- **And the guide says otherwise:** `docs/views-and-partitions.md` "Live queries
  over partitions" says `subscription-setup` "publishes the **leaf** partitions
  individually …, not the parent". `pg_publication_rel` holds the parent (which
  is why a partition created later is covered).
- **Where:** `src/cli/subscription.ts` (what setup installs);
  `src/client/wire.ts` (the `'m'` frame, "doubt on a whole table travels as a
  truncate", which the relay already sends); `docs/views-and-partitions.md`,
  `specs/partitions.md`.
- **Candidate fix:** `subscription-setup` installs an event trigger on
  `ddl_command_end` for `ALTER TABLE … DETACH PARTITION` / `DROP TABLE` of a
  partition that emits `pg_logical_emit_message(true, 'cosmo', <parent>)`, and a
  statement-level `TRUNCATE` trigger on each leaf that does the same; the client
  reads the message as the whole-table mark it already has. Failing that,
  document the gap with `reload()` as the remedy. Correct the guide's sentence
  either way.
- **Decided (2026-10-02): install, degrading.** Setup installs the event
  trigger (DROP/DETACH, and the leaf TRUNCATE trigger on a partition created
  later) and a statement-level TRUNCATE trigger on each leaf, both emitting a
  logical message the client reads as a whole-table mark; a role that may not
  create event triggers gets a warning and the leaf triggers only, and the
  guide names `reload()` for the rest.
- **Repro:** `probe/round13/pg/src/p4.ts`.

### B248 — `in` / `notIn` on a domain column validate the filter values against the domain

- **What a user hits:**
  `account.findMany({ where: { email: { in: ['nope',
  'a@x.io'] } } })` over an
  `email_addr` domain (`CHECK (value ~ '@')`) throws
  `CheckViolationError: check constraint "email_addr_check" violated on the
  database`
  instead of returning a@x.io. `notIn`, and an `int` domain's
  `seats: { in: [0, 1] }`, the same. `eq` with the bad value matches nothing, as
  it should. A lookup by a list from a request fails whole on one malformed
  value, with a message that says a constraint was violated.
- **Why:** the list binds as `= any($1::public.email_addr[])`: a cast to the
  domain's array runs its check on each element. `eq` binds uncast.
- **Where:** `src/client/where.ts` (the `in`/`notIn` array cast;
  `qualify.ts#paramCast`).
- **Candidate fix:** cast a filter list to the domain's base type array
  (`text[]`, `integer[]`); writes keep the domain cast. `pull`/the artifact
  already resolve a domain to its base for decoding (`typesOf`).
- **Repro:** `probe/round13/pg/src/p6.ts`, `p7.ts`.

### B249 — connecting an already-linked row through a many-to-many throws

- **What a user hits:**
  `task.update({ where: { id: 5 }, data: { TagsViaTaskTags:
  { connect: { where: [{ id: 1 }] } } } })`
  when task 5 already has tag 1 throws `UniqueViolationError` on the join
  table's key, every time. Twelve concurrent "tag this task" requests: 1
  succeeds, 11 throw; a connect-or-create on the through relation the same. A
  double-click or a retried request fails. `set` on the same relation is
  idempotent and race-safe.
- **Why:** `set` connects with `on conflict do nothing` (`mutate.ts`, the
  comment at its `set` branch); `connect` inserts the join rows plain
  (`insert into task_tags … select … from w1, w4`).
- **Where:** `src/client/mutate.ts` (the through-relation `connect` and
  connect-or-create inserts).
- **Candidate fix:** the join insert of a through `connect` takes
  `on conflict do nothing` on the join key, as `set` does; the `__chk` count
  still fails a selector that matched no target. Pin "connect twice" and a
  concurrent connect in the e2e suite.
- **Repro:** `probe/round13/app/src/m2m.ts`, `m2m2.ts`.

### B250 — `subscription-setup` breaks writes to an inheritance child it never modelled

- **What a user hits:** with a `vehicles` table and
  `cars (…) INHERITS
  (vehicles)`, `pull` skips `cars` ("cosmo models
  declarative partitions, not table inheritance"), but after
  `cosmo subscription-setup` every `UPDATE` and `DELETE` on `cars` fails, for
  every application on the database:
  `cannot
  update table "cars" because it does not have a replica identity and publishes
  updates`.
  Through cosmo it surfaces as a raw `PostgresError` 55000 (`vehicle.update` of
  a car row).
- **Why:** `ALTER PUBLICATION … ADD TABLE vehicles` without `ONLY` adds the
  inheritance children too, and `cars` has no primary key (keys are not
  inherited), so no replica identity.
- **Where:** `src/cli/subscription.ts` (the `CREATE`/`ALTER PUBLICATION` table
  lists); `src/client/errors.ts` (55000 outside a materialized view).
- **Candidate fix:** publish model tables with `ONLY`, and have `pull` /
  `subscription-setup` name an inheritance parent's skipped children. Map 55000
  "does not have a replica identity" to a `DatabaseError` whose message names
  the table and `REPLICA IDENTITY`.
- **Repro:** `probe/round13/pg/src/p6.ts` (`vehicle update car row`).

### B251 — soft delete's recommended uniqueness costs the column its `Unique`

- **What a user hits:** `docs/soft-delete.md` says to declare unique constraints
  as partial indexes (`… WHERE deleted_at IS NULL`) so a deleted row's email is
  reusable. `pull` emits such a column as a plain `string`, so
  `update`/`upsert`/`connect` by email stop compiling, and no guide says to tag
  it `Unique<…>` in the entry file. Tagged by hand it works for live rows (and
  holds under a 20-way upsert race). But once two deleted rows share the email,
  a `withDeleted`/`onlyDeleted` singular verb by it fails with "addressed 2 rows
  through `email`, which the metadata artifact records as unique — the database
  does not (a dropped constraint or index) … Re-run `cosmo pull` +
  `cosmo generate`" — the index is exactly as designed. The blog example uses a
  full `UNIQUE` on `posts.slug`, against its own guide.
- **Where:** `src/cli/introspect.ts` / `pull` (unique indexes with a predicate),
  the artifact's `uniques`, `src/client/execute.ts` (the stale-unique message);
  `docs/soft-delete.md`, `examples/blog`.
- **Candidate fix:** `pull` recognizes a partial unique index whose predicate is
  exactly `<the DeletedAt column> IS NULL` and emits `Unique`; the artifact
  records the group as live-scoped; a selector by it under
  `withDeleted`/`onlyDeleted` is refused at compile time (or at runtime with a
  message that says why). The guide shows the tag; the blog's slug index goes
  partial.
- **Decided (2026-10-02): runtime refusal, always** — a selector by a
  live-scoped unique under `withDeleted`/`onlyDeleted` is refused before any
  SQL, whether or not duplicates exist, naming the partial index and pointing
  at `findFirst`. No type-layer change.
- **Repro:** `probe/round13/app/src/sd.ts`, `sd2.ts`.

### B252 — three messages that name the wrong cause

- **What a user hits:**
  1. An insert with no partition to take it — next month's partition not yet
     created, the 3am case — reads
     `CheckViolationError: cosmo: check constraint
     "?" violated on doc`.
     Postgres said `no partition of relation "docs" found
     for row` with
     `DETAIL: Partition key of the failing row contains (tenant) =
     (c).`;
     the error has no `constraint_name`, and the message prints `"?"` and drops
     the server's text (`errors.ts`, the `23514` case; `23P01` the same).
  2. A `BEFORE` trigger that returns `NULL` turns `note.create` into
     `NotFoundError: note.create matched no row (missing, or hidden by
     soft-delete visibility)`
     — a create "matched no row", and the third cause (a trigger suppressed the
     write) goes unnamed; `update`/`upsert` the same.
  3. `orderBy: { $sql: { expr } }` without `dir` is refused with "`orderBy.$sql`
     must be 'asc', 'desc' or { dir, nulls }, got an object" — the valid object
     form is `{ expr, dir }`.
- **Where:** `src/client/errors.ts` (23514/23P01 without a constraint name),
  `src/client/execute.ts` (the not-found message), the `$sql` order check.
- **Candidate fix:** a check violation without a constraint name carries the
  server's message and detail; a singular write that matched its row
  (`__matched` = 1) but returned none names the trigger possibility; the `$sql`
  order message names `{ expr, dir }`.
- **Repro:** `probe/round13/pg/src/p1.ts`, `p2.ts`; `drizzle/src/port.ts`.

### B253 — no typed spelling for grouping by an expression, though one already half-works

- **What a user hits:** the dashboard query — counts per day,
  `group by date_trunc('day', created_at)`, Drizzle's `groupBy(sql…)` — has no
  typed form: `by` takes columns and `$sql` reaches only `having` and `orderBy`
  (`docs/raw-sql.md`), so it is `$raw`. But an argless `CustomSql` in `by`
  already compiles and runs
  (`select date_trunc(…)::text as "day", count(*) … group by date_trunc(…)`),
  where `specs/custom-columns.md` says "grouping by a computed column is a
  runtime rejection". With B244 fixed it returns the right groups.
- **Where:** `src/types/query.ts` (`by`), `src/client/agg.ts`;
  `specs/custom-columns.md`, `specs/aggregates.md`, `docs/raw-sql.md`.
- **Candidate fix:** support it: `by` accepts argless `CustomSql` columns
  (typed, pinned, the result key typed from the carrier), the spec says so, and
  the guide shows a per-day count. An argumented one stays out (its args have
  nowhere to go in `by`).
- **Decided (2026-10-02): support it** (argless only; argumented stays
  rejected).
- **Repro:** `probe/round13/drizzle/src/port.ts`, `port2.ts`.

### B254 — an arbitrary offset cannot be expressed

- **What a user hits:** `?offset=37&limit=5` — the REST convention, Drizzle and
  Kysely's `.offset().limit()`, infinite scroll by count — has no spelling:
  offset pages are `page`/`pageSize` (`page: 8.4` is refused), and a standalone
  `take`/`skip` is rejected. `specs/pagination.md` rejects it as "would
  duplicate `page`/`pageSize`; one offset spelling", but an offset that is not a
  multiple of the page size is not a page. Porting such an API means reading two
  pages and slicing.
- **Where:** `specs/pagination.md` (the take/skip row), `src/types/query.ts`
  (the offset arm), `src/client/compile.ts`.
- **Candidate fix:** an `offset` beside `pageSize` on the offset arm (exclusive
  with `page`), `pageSize` as the limit; plain reads and includes; on a live
  query, navigation stays page-based or is refused.
- **Decided (2026-10-02): add `offset`** beside `pageSize`, exclusive with
  `page`; plain reads and includes; allowed on a live query, `next()`/`prev()`
  move by `pageSize`.
- **Repro:** `probe/round13/drizzle/src/port.ts` (`offset 37 limit 5?`).

### B255 — no bulk upsert, so a sync by natural key costs one statement a row

- **What a user hits:** syncing 5,000 products by SKU takes 1.5 s as 5,000
  `upsert`s over the pool, 2.6 s as one `$transaction` batch, against 165 ms for
  one `insert … select … from unnest(…) on conflict (sku) do update`. Drizzle's
  `insert().values([...]).onConflictDoUpdate()` is the port's starting point.
  `specs/mutations.md` decided "No bulk upsert".
- **Where:** `specs/mutations.md`, `src/client/mutate.ts#batchInsert` (the batch
  path already emits `on conflict do nothing`).
- **Candidate fix:**
  `createMany({ data, onConflict: { target: <unique group>,
  update: { … } | 'excluded' } })`
  on the batch path only (no nested writes), counting inserted plus updated
  rows; soft-delete visibility and `UpdatedAt` / `Version` decide the update
  set; a partial unique target needs its predicate (B251).
- **Decided (2026-10-02): reopen, as**
  `createMany({ data, onConflict: { target, update: 'all' | [columns] } })`
  on the batch path only; `'all'` takes every provided column from the
  incoming row; the count is inserted + updated; `UpdatedAt`/`Version` stamp,
  soft-delete visibility applies; a live-scoped target carries its predicate.
- **Repro:** `probe/round13/bulk/src/b8.ts`.

### B256 — `stream: true` on a bulk write is one statement per row, and nothing says the price

- **What a user hits:** `createMany({ data: 10k rows, stream: true, select })`
  takes 4.4 s and `updateMany({ …, stream: true })` 4.2 s (≈0.43 ms a row, so
  100k ≈ 45 s), against 0.4 s for the counting form of the same write. It is how
  a Drizzle `.returning()` ports. `docs/querying.md` says rows "mutate one by
  one inside a single transaction", not what that costs.
- **Where:** `src/client/mutate.ts` (the stream path), `docs/querying.md` "Row-
  returning bulk writes".
- **Candidate fix:** without `continueOnError`, a stream runs the batch insert
  (or one `update … returning`) and emits its rows in input order
  (`with
  ordinality`); `continueOnError` keeps the per-row path. Measure both
  in `bench/` and state the cost in the guide either way.
- **Repro:** `probe/round13/bulk/src/b7.ts`.

### B257 — a live query on a plain view never refreshes

- **What a user hits:** `activeAccount.count({ subscribe: true })` over
  `create view active_accounts as select … from accounts where plan <> 'free'`
  answers once and never moves when an account turns `pro` — the documented
  limitation ("subscribe to the underlying tables directly").
- **Where:** `src/cli/introspect.ts` (views), the artifact, `src/client/live.ts`
  (footprints); `docs/views-and-partitions.md`, `specs/views.md`.
- **Candidate fix:** `pull` reads a view's base tables from `pg_depend` /
  `pg_rewrite` into the artifact; a live query on the view gets a whole-table
  footprint on each (any write to them marks it), coarse but correct.
  Materialized views keep `$refresh`.
- **Decided (2026-10-02): build coarse live views.**
- **Repro:** `probe/round13/pg/src/p5.ts`.

### B258 — tenant scoping is every call site's job, and the example's helper has its comment backwards

- **What a user hits:** with no middleware and RLS kept closed (2026-09-27), a
  multi-tenant app writes the tenant `where` at every call site.
  `examples/tasks/src/tenancy.ts` concentrates it, and says "The scope comes
  first in each spread so a caller's `workspaceId` cannot overwrite it" — but in
  `{ workspaceId, ...where }` the later key wins; only the `Omit<…>` type guards
  it, and a `where` from request JSON is exactly what is not typed.
- **Where:** `examples/tasks/src/tenancy.ts`.
- **Candidate fix:** the example spreads the scope last (needs no decision). The
  feature is the "scopes" alternative the RLS brainstorm floated: a client-side
  default `where` per model plus a column stamped on create (like soft delete),
  with exact live matching and no transaction per read, but not enforced by the
  database.
- **Decided (2026-10-02): fix the example only**; tenancy stays by hand and
  scopes is filed as its own future spec item.
- **Repro:** read `tenancy.ts`; `{ a: 1, ...{ a: 2 } }` is `{ a: 2 }`.

### B259 — coming from Drizzle has no guide, and its migrations folder is refused whole

- **What a user hits:** drizzle-kit's `0000_naive_doomsday.sql` fails "file name
  must be <YYYYMMDDHHMMSS>_<slug>.sql", and since every file is validated before
  connecting, the whole folder is refused. `docs/from-prisma.md` exists; nothing
  covers the Drizzle reflexes this round met: `undefined` inside `and()` (cosmo
  refuses it), `.offset()` (B254), `.returning()` (B256), `onConflictDoUpdate`
  (B255), `groupBy(sql…)` (B253), `mode: 'string'` dates.
- **Where:** `docs/`, `src/cli/migrate/`.
- **Candidate fix:** a short `docs/from-drizzle.md` (the rename-and-baseline
  recipe and the reflex table), linked from the guide index; the file naming
  rule stays.
- **Repro:** `probe/round13/drizzle/` (`drz/`, the scratchpad's `dz/`).
