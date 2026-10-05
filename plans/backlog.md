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
B-number in the archive, or in this file (B289 at this writing).

Ordering within a section is by judged value, highest first. Assessment rounds
file their findings as one section each, newest first.

The fourteenth round (B263–B278) landed 2026-10-05, after the thirteenth
(B244–B259, with B262), the twelfth (B233–B242, with B243), the eleventh
(B225–B232) and the tenth (B208–B224); all are archived in
`plans/history/backlog-landed.md`.

## Tenant scopes attacked, job queues, the hot path under a profiler (assessment 2026-10-05, fifteenth round)

Three lenses, run inline against the `cosmo-postgis` container (PG 18). Probes
are in `probe/round15/` (git-excluded); the scratch databases are
`cosmo_probe_tenant` and `cosmo_probe_queue`.

- **Tenant scopes attacked.** The probes tried to read or write another tenant's
  rows from a scoped client. They covered every read surface the leak matrix
  misses: relation aggregates, `orderBy` relation counts, through relations from
  an untagged root, `$ref` / `$outer` hops, `withDeleted`, `distinct`,
  `groupBy`, and `$scope` smuggled into nested query keys. They also covered
  every nested write from an untagged parent: `update`, `delete`, `set` and
  `disconnect` under `workspace(2)`, through-relation `connect`, `disconnect`
  and `set`, and `upsert` with the tenant key omitted. Then the root client's
  refusal at each of those sites, the `$scope` value validation, the statement
  cache across tenants 2/1/0/−1, and live queries plus the read cache across
  tenants, including a row moved between tenants by SQL under the default
  replica identity.
  - **Held:** all of it, except the two holes below (B283, B284) and two small
    edges (B289).
- **Job queues.** Up to 8 workers claimed 2,000–5,000 jobs, using three
  spellings: the streamed claim, the transaction locked read, and hand SQL. Also
  probed:
  - xact and session advisory locks;
  - deadlock with and without `retry`;
  - `nowait`;
  - a slow consumer on a stream under `idle_in_transaction_session_timeout`;
  - breaking out of streams;
  - LISTEN/NOTIFY from a transaction;
  - a reclaim against the database clock.

  **Held:** exactly-once claims on every spelling, `ConcurrencyError` then
  `retry` on a deadlock, `LockTimeoutError` on `nowait`, streams surviving a
  paused consumer, and no connection leaked by `break`. The yield is cost and
  missing pieces (B285–B287).
- **The hot path.** cosmo against the raw driver running the exact statement
  cosmo sent (captured by `onQuery`), sequentially and at concurrency 32, then
  `node --cpu-prof` on the outliers.
  - **Steady state:** a PK `findOne` costs 1.15–1.34× the raw driver, `count`
    1.07×, an increment `update` 1.02×.
  - **Warm-up:** the first ~3,000 calls run at up to 1.8×. That is JIT, not
    actionable.
  - **The yield:** the plan of an awaited paged include (B282) and the decode
    loop (B288).

### B282 — an awaited page with an include builds the include for every matching row, not the page

- **Where from:** the hot-path lens. The include scenarios were 4–7 ms where the
  raw read was 0.3 ms, and `EXPLAIN` said why.
- **What a user hits:** the most ordinary list endpoint, for example
  `task.findMany({ include: { Comments: true }, orderBy: { points: 'desc' }, pageSize: 20 })`
  in a scope matching 2,000 tasks.
  - **Timings:** **53 ms** through cosmo. The same page without the include
    takes 1.8 ms, and hand-reshaped with the window first it takes **1.85 ms**.
    `include: { _count: true }` and an offset page (`page: 50`) are the same 54
    ms.
  - **The plan:** `Aggregate … loops=2000` under the `Sort` → `Limit`. The
    lateral (JSON build, `jsonb_agg`) runs once per matching row, and the limit
    then throws all but 20 away. The cost grows with the matching set, not the
    page.
  - **When it fires:** whenever the order is not index-provided. An
    index-provided order streams through the nested loop and stops at the limit,
    which is why the e2e plan pins (`plans_test.ts`) never saw it.
- **Why:** B233 fixed exactly this shape for the **live** surfaces
  (`compile.ts#buildLiveWindow`). It selects the window under the bare `where`,
  ordered and limited, and builds the projection over it. The awaited read
  (`buildLevelCore`) still compiles
  `select <proj>, r.v from t left join lateral (…) r on true where … order by … limit $n offset $m`.
- **Candidate fix:**
  - **Shape:** compile the awaited root level window-first whenever it has a
    `limit`/`offset` and a lateral (includes, `_count`, relation aggregates, an
    i18n fallback).
  - **Reuse:** `buildLiveWindow` already keeps every column reference, lateral
    and CustomSql reading the window's row under the root alias, so the awaited
    path can share it.
  - **Unchanged:** a level without a limit or without laterals keeps today's
    text, so the change touches no cache key it does not have to.
  - **Pins:** extend `plans_test.ts` with a sort-ordered page (the lateral at ≤
    pageSize loops), and add the page to `bench/` or a plan pin.
- **Repro:** `probe/round15/hot/page.ts` (the four timings),
  `probe/round15/hot/explain.ts` (the plan), `probe/round15/hot/reshape.sql`
  (today's shape against window first, 43.6 ms vs 1.85 ms in
  `EXPLAIN
  ANALYZE`). Seed: `probe/round15/tenant/schema.sql`, then
  `probe/round15/hot/seed.sql`.

### B283 — a scalar foreign key writes a cross-tenant reference that `connect` would refuse

- **Where from:** the tenant lens.
- **What a user hits:** a scoped client refuses
  `comment.update({ data: { Task: { connect: { where: { id } } } } })` to
  another tenant's task (`NotFoundError … or another tenant's`). But it accepts
  the same reference spelled as the column:
  - `a.comment.create({ data: { body, taskId: <B's task> } })`;
  - `a.task.update({ where: { number: 1 }, data: { projectId: <B's project> } })`
    and `updateMany`;
  - `a.taskLabel.create({ data: { taskId, labelId: <B's label> } })`.

  Each writes a tenant-A row pointing into tenant B. Nothing of B's is read or
  changed, but the data is now wrong in a way the types deny:
  - A reads the comment with `include: { Task: true }` as `Task: null` on a
    required `BelongsTo` (typed non-null).
  - A `where: { Task: { … } }` never matches it.
  - B's task carries a comment B never sees.

  An id taken from a request body is all it takes. That is exactly the call site
  B260 exists to make safe.
- **Why:** the scope stamps and filters the tenant column, and checks the
  targets of `connect` / `set` / `connectOrCreate` through the predicate
  (`mutate.ts`). A scalar FK in `data` is a plain column value, so no lookup
  runs.
- **Candidate fix (two halves):**
  1. **Runtime guard.** In a scoped client, a scalar FK written into a column
     whose relation targets a tagged model carries the in-statement guard the
     nested create already uses. The guard is "the referenced row exists in the
     scope", raised like the cardinality guard as `invalid-query`. It applies to
     every write that takes the column: `create`, `createMany`, `update`,
     `updateMany`, `upsert`, and `onConflict` updates. The cost is one `exists`
     per FK column written, only when the column is in the payload.
  2. **Schema-level backstop.** `generate` warns when a foreign key from a
     tagged table into a tagged table does not include the tenant column, and
     `docs/tenancy.md` shows the composite FK
     (`foreign key (workspace_id, task_id) references tasks (workspace_id, id)`,
     with a unique on `tasks (workspace_id, id)`) under which Postgres itself
     refuses the reference on every path, `$execute` included.
- **Decision needed:** the guard, the warning, or both. I recommend both: the
  guard closes the hole for every schema as it is, and the composite FK is the
  only spelling that holds against raw SQL.
- **Decided (2026-10-05):** both — the runtime guard in scoped clients, and
  `generate`'s warning plus the composite-FK form in `docs/tenancy.md`.
- **Repro:** `probe/round15/tenant/attack.ts writes` (the three `scalar … = B …`
  lines), then `follow.ts` (the `Task: null` reads).

### B284 — the tenant root model is writable and deletable from every scope

- **Where from:** the tenant lens.
- **What a user hits:** `workspace` (keyed `id`, no `workspace_id`) is untagged,
  so it is on every scoped client.
  - `db.$scope({ workspaceId: 1 }).workspace.update({ where: { id: 2 }, data: { name: 'pwned' } })`
    renames tenant B's workspace.
  - `.workspace.delete({ where: { id: 2 } })` deletes it. Under the usual
    `on delete cascade` from every tenant table, that deletes **all of B's
    data**.
  - `specs/tenant-scopes.md` "Edge cases" says a scoped client "can read every
    workspace", and the docs show `where: { id }` for "my" workspace. Writes are
    not mentioned anywhere. The root is the one table where a forgotten `where`
    is catastrophic, and it is the one table the scope does not cover.
- **Why:** the spec scoped the tenant column, not the table it references. It
  named tagging the root by its primary key as "a possible follow-up".
- **Candidate fixes:**
  - **(a)** Detect the root: the one table every tagged tenant column references
    by foreign key (`generate` knows it from the relations), recorded as
    `tenantKey.root` in the artifact. A scoped client then addresses the root's
    writes (`update`, `delete`, `upsert`, the bulk verbs, nested writes reaching
    it) by `id = scope`, and leaves its reads open.
  - **(b)** As (a), and scope the root's reads too. `findMany` returns the one
    workspace, and listing every workspace (a switcher) goes through
    `$unscoped`.
  - **(c)** Document only.
- **Decision needed:** (a), (b) or (c). I recommend (a). The switcher read is
  real, and a cross-tenant write to the root never is.
- **Decided (2026-10-05):** (a) — `generate` detects the root and records it; a
  scoped client addresses the root's writes by `id = scope`, reads stay open.
- **Repro:** `probe/round15/tenant/attack.ts writes` (the
  `workspace(2).update name` and `workspace(2).delete (cascade)` lines).

### B285 — a streamed `updateMany` / `deleteMany` runs one statement per row, so the claim that says what it took is 3–8× slower

- **Where from:** the job-queue lens.
- **What a user hits:** the claim form's non-streamed `updateMany` returns a
  count. The only spelling that returns _which_ jobs a worker took is
  `stream: true` (`row-locking.md`, `mutations.md` non-goals). That runs the
  pick and then one `update` per row by key: **1 + N statements per claim**.
  - **8 workers over 2,000 jobs, batch 10:** 474–911 ms streamed, 257–269 ms for
    a `$transaction` with a locked `findMany` plus `updateMany` by id, and
    190–198 ms for the one-statement hand SQL
    (`update … where id in (select … limit n for update skip locked) returning id`).
  - **Batch 100, 5,000 jobs:** 934–1,267 ms against 114–140 ms. Many more empty
    claims too (52–145), because each worker holds its locks for 100 round trips
    while the others skip.
  - **Correct throughout:** exactly once on every spelling.
- **Why:** every stream except an all-or-nothing `createMany` mutates one row
  per statement (`mutations.md` "Execution contract"). B256 batched
  `createMany`'s stream into 1,000-row savepointed slices with a row-by-row
  fallback that keeps a failure's index exact. The other bulk streams never got
  the same treatment.
- **Candidate fix:** B256's slice model for the `updateMany` / `deleteMany` /
  `restoreMany` streams.
  - **Statements:** the pick as today, then one statement per slice of picked
    keys (`… where (tableoid, ctid) in (…) returning <projection>`), rows
    emitted in pick order.
  - **Failure:** a slice that fails or whose returned rows do not pair with its
    keys is undone (savepoint) and run row by row. `continueOnError` and the
    exact failing index are unchanged.
  - **Cost:** a 10-row claim becomes 2 statements.
  - **Docs:** `docs/querying.md`'s "about 0.4 ms a row" changes.
- **Repro:** `probe/round15/queue/workers.ts 2000 8 10` and `… 5000 8 100`.

### B286 — a write payload cannot use the database clock, so a reclaim compares two clocks

- **Where from:** the job-queue lens.
- **What a user hits:** a visibility timeout
  (`lockedAt < now() - interval '30
  seconds'` puts a crashed worker's jobs
  back) needs `lockedAt` written by the same clock the reclaim reads.
  - **The reclaim** can use the database's: `where.$sql` takes `now()`.
  - **The claim** cannot. `data: { lockedAt: … }` takes a value, so it is each
    worker host's `new Date()`. An object is refused
    (`a timestamp with time
    zone column takes a single value`).
  - **The result:** a worker whose clock runs 40 s behind has its fresh claims
    reclaimed at once, and two workers run the job. The same goes for
    `runAt: now + backoff` on a retry, and any "stamp when it happened" column
    that is not `UpdatedAt`.
- **Why:** `UpdatedAt` and the soft-delete stamp write the server's `now()`
  internally (B138's decision), but no payload spelling reaches it.
- **Candidate fix:** a date/timestamp payload op in the existing "plain value or
  ops object, per column" pattern (`mutation-payloads.md`). For example
  `{ now: true }`, with an optional offset `{ now: { plus: '30 seconds' } }` or
  `{ now: true, plusMs: 30_000 }`. It compiles to `now()` (or B138's
  naive-timestamp / date form) plus a parameterized interval. Typed on `Date`
  columns in `UpdatePayload` and `CreatePayload`. It also works in `createMany`
  and the claim form.
- **Decision needed:** whether to add it, and the spelling (the offset form
  especially). I recommend `{ now: true }` plus `{ now: { plusMs: n } }`.
  Milliseconds match the rest of the API's durations, and a string interval
  would be a second unit vocabulary.
- **Decided (2026-10-05):** add it as `{ now: true }` and
  `{ now: { plusMs: n } }` on date/timestamp columns, in create and update
  payloads (`createMany` and the claim form included).
- **Repro:** `probe/round15/queue/around.ts clock`.

### B287 — no guide for queues and background work

- **Where from:** the job-queue lens. Everything a worker needs exists, spread
  across `row-locking.md`, `transactions.md` and the driver. Two of the pieces
  are traps:
  - **Session advisory locks on a pool.** `db.$execute` runs on any pooled
    connection. `pg_try_advisory_lock(7)` and then `pg_advisory_unlock(7)` land
    on different backends: the unlock returns `false` with a WARNING, and the
    lock stays held until that connection dies (probed: `stillHeld: 1`). The
    working spellings are `pg_advisory_xact_lock` inside `$transaction` (probed:
    it serializes) or `db.$execute.reserve()`.
  - **Wake-ups.** `db.$execute.listen(channel, fn)` plus `tx.$execute\`select
    pg_notify(…)\``works (probed: delivered after commit),
    but nothing in`docs/`
    says so.
- **Fix:** `docs/queues.md`, type-checked by `check:docs`, covering:
  - the claim (non-streamed count vs streamed rows, after B285);
  - the read-then-write transaction form;
  - `skipLocked` returning short or empty while others hold rows;
  - the reclaim (after B286);
  - `attempts: { increment: 1 }` with backoff;
  - `retry` on deadlocks;
  - xact advisory locks vs the pool trap above;
  - LISTEN/NOTIFY wake-ups, or a live `count` as the wake-up;
  - draining on shutdown (`$disconnect({ timeout })`).

  Link it from `transactions.md` and the README index.
- **Repro:** `probe/round15/queue/around.ts advisory`.

### B288 — decode walks every row twice when there is nothing to resolve

- **Where from:** the hot-path lens.
- **What a user hits:** a 200-row `findMany` runs at **1.78×** the raw driver's
  cost at steady state (1,217 vs 2,166 ops/s at concurrency 32; +423 µs per call
  sequentially). A 50-row read with three includes runs at 1.5×.
- **The profile** (`node --cpu-prof`):
  - **`runCustoms` (7.1%):** walks every row's `Object.entries(plan.props)` to
    find nested rows and strip internals, on a plan with no resolvers, no
    internals and no nested rows.
  - **`decodeRow` (8.9%) and `decodeJsonRow` (6.3% on the include read):** each
    builds `Object.entries(plan.props)` once per row.
- **Measured fix:** a temporary local patch, reverted, with no change in the
  tree. It cached the entries per plan (`WeakMap`) and returned early from
  `runCustoms` for a plan that needs no post-pass. That took the 200-row read
  from 1.78× to **1.27×** (1,709 ops/s, about 40% more throughput), and the
  sequential overhead from 423 µs to 95–171 µs.
- **Candidate fix:** precompute on the `RowPlan` when it is built:
  - the props as an array;
  - a `needsPostPass` flag (customs or internals anywhere in the tree, or arms).
    `hasCustoms` already walks the same tree.

  `runCustoms` skips the walk when the flag is off. `decodeRow` and
  `decodeJsonRow` iterate the array. Pin the gain in `bench/decode_bench.ts` (a
  200-row decode plus post-pass group).
- **Repro:** `probe/round15/hot/overhead.ts findMany200 6000` and
  `incFast50 6000`; `analyze.py` over a `--cpu-prof` run.

### B289 — tenant-scope edges: an int4 overflow passes `$scope`, and one not-found message omits the tenant

- **Where from:** the tenant lens.
- **`$scope({ workspaceId: 2 ** 31 })`** passes the "whole number" check. It
  then fails at the first query as a Postgres `22003`
  (`out of range for type integer`), not as a `$scope` refusal. The check knows
  the column's family, so it can know `int2` / `int4` / `int8` ranges (and that
  `int8` wants a bigint past 2^53).
- **`$scope(Object.create({ workspaceId: 2 }))`** is accepted through an
  inherited key. That is harmless (the value is read once), but every other
  intake reads own keys only.
- **A nested belongsTo update** that misses because the target is another
  tenant's says
  `` `update` on comment.Task matched no row (missing, or soft-deleted) ``.
  Every other scoped miss adds "or another tenant's".
- **Fix:** range-check by column type in `model-client.ts#scopeValue`, read own
  keys only, and use the shared not-found wording.
- **Repro:** `probe/round15/tenant/attack.ts value`, `follow.ts`.

## Filed while building B260 (2026-10-05)

### B280 — `examples/tasks` moves to `$scope` at the re-pin after B260's tag

- **Where from:** stage 4 of B260's build plan. The user decided on 2026-10-05
  to defer it to a re-pin item, as B261 was.
- **Why not now:** the example installs cosmo `#v0.15.0`, which has no `Tenant`
  tag, no `tenantKey` and no `$scope`. Its CI would fail on a migrated example
  until a tag carries B260.
- **Fix:** do it in the re-pin commit after that tag:
  - **Config:** in `cosmo.json`, move `subscription.tenantKey` to a top-level
    `tenantKey: "workspace_id"`.
  - **Migration:** add `workspace_id` to `comments` and `task_labels`. Backfill
    it from `tasks`, then make it NOT NULL with a foreign key; B260's `generate`
    warns about both tables until this lands.
  - **Regenerate:** run `cosmo pull` and `cosmo generate`.
  - **Code:** replace `src/tenancy.ts`'s bound helpers with `db.$scope(...)` in
    `server.ts` and `drive.ts`. `seed.ts` writes through `$unscoped` or a
    `$scope` per workspace, which is the worked example `specs/tenant-scopes.md`
    names.
  - **README:** say what replaced the helpers.
- **Until then:** both examples' artifacts are at format 3 (63e693d), ahead of
  their `#v0.15.0` pin, which refuses format 3. They run at the commit under
  test, as CI runs them, and not at the pin. The re-pin puts them back in step,
  the blog's included, as B226's bump did.
