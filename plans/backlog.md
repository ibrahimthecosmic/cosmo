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
B-number in the archive, or in this file (B242 at this writing).

Ordering within a section is by judged value, highest first. Assessment rounds
file their findings as one section each, newest first.

The eleventh round (B225–B232) landed 2026-10-01, after the tenth (B208–B224);
both are archived in `plans/history/backlog-landed.md`.

## Query plans at volume, specs as the 1.0 contract, extension workloads, the 3am incident (assessment 2026-10-02, twelfth round)

**Decided 2026-10-02** (each item's `Decided` line); B237, B238, B240 and B242
need no decision. Four lenses no round had used, run inline in one session, no
agents, Postgres 18 (`cosmo-postgis`, 5433) as the referee. Probes in the
git-excluded `probe/round12/` (`findings.md` is the raw log):

- `plans/` — `cosmo_probe_r12_plans`: 1,000 orgs, 200k users, 1M posts, 4M
  comments, 2M `post_tags`, the indexes a careful app has (FKs,
  `(org_id, created_at desc)`, a partial `created_at where deleted_at is null`,
  GIN on `tags`, `meta jsonb_path_ops` and a trigram `title`). `src/plan.ts`
  runs a case through cosmo, captures the statement with `onQuery`, and
  `EXPLAIN (ANALYZE, BUFFERS)`es the same text and params beside a hand-written
  query. `cases1.ts`/`cases2.ts` (reads, writes), `live1.ts`/`live2.ts`,
  `ties.ts`, `jbad.ts`, `generic.ts`, `app-loop.ts` + `migrations/`, `hung*.ts`.
- `ext/` — `cosmo_probe_r12_ext`: 200k places with `vector(64)` (HNSW cosine),
  `geography(Point)` (GiST), a weighted generated `tsvector` (GIN), trigram
  `title`, `ltree` path; `emb` with 2,000 `vector(1536)` rows. `cases.ts`,
  `live.ts`, `emb.ts`.
- `spec/` — `cosmo_probe_r12_spec`: the blog example migrated and seeded.

Four lenses:

1. **Query plans at volume.** 36 read shapes and 11 write shapes, each beside
   its hand-written equivalent, then the live surfaces. Filed **B233**,
   **B234**, **B235**, **B240**. What held: FK lookups, includes (one lateral
   per parent, on `(post_id, created_at)`), `_count`, `some`/`none`/`every` (the
   same `EXISTS` plan as hand SQL), to-one filters, citext equality
   (`operator(public.=) $1::public.citext` uses the unique index), `ScalarList`
   `contains` (`@>`, GIN), `Json` `contains` (`@>`, GIN), `iContains` (trigram
   GIN), offset pages, `count`/`aggregate`/`groupBy`, the write chains (`sel`
   CTE + primary-key addressing takes the same index paths as a plain `UPDATE`),
   and no generic-plan regression over 12 executions of 11 shapes.
2. **Extension workloads.** pgvector KNN with and without a filter, PostGIS
   `dWithin` and nearest, full-text query and rank, trigram and `ltree` through
   `$sql`, all as reads and as live queries inside and outside `$transaction`.
   Filed **B241**, and found B233 again (live KNN). What held: HNSW serves the
   KNN order (`operator(public.<=>) $1::public.vector(64)`); `dWithin` and
   nearest use the GiST index; full-text uses the `'english'` regconfig `pull`
   recovered from the generation expression; `$sql` trigram and `ltree`
   predicates use their indexes; six live queries (KNN, full-text, `$sql`
   trigram, geo, `ltree`, a `CustomSql` score) all re-emitted on one insert.
3. **The 3am incident.** A deploy migration behind a long transaction, a slow
   statement traced back to code, a pool starved by hung transactions, WAL held
   by a slot. Filed **B236**, **B238**, **B239**. What held: slot retention and
   `--drop-slot` are documented (`durable-slots.md`, `relay.md`), lost slots
   were round four's; live refreshes are capped (`subscribe.concurrency`, 8);
   `$metrics().pool` shows a starved pool; `$disconnect({ timeout })` settles
   with transactions hung.
4. **Specs as the 1.0 contract.** Every `file.ts#symbol` reference in `specs/`
   and `docs/` (91) checked against the source, every named constant and stated
   default against the code, every `CosmoErrorReason` against the docs and the
   raise sites, then the behavioural claims of `timestamps-versions.md` (14
   write paths, four `ifVersion` cases), `read-cache.md` (read-your-writes after
   a plain, a transactional, a nested and a raw write), `pagination.md`,
   `transactions.md`, `errors.md` and `compatibility.md`. Filed **B237**,
   **B242**. What held: every one of those behavioural claims except B237's; the
   constants, defaults, reasons and `cosmo.json` keys; 90 of the 91 references.

### B233 — a live offset or cursor query builds JSON for every matching row before it takes the page

- **What a user hits:** the feed every app has, live:
  `post.findMany({ orderBy: { createdAt: 'desc' }, pageSize: 20, subscribe: true })`
  over 1M posts takes **9.2 s** per run — the initial run and every refresh a
  write to `posts` causes. The same read awaited takes 0.06 ms. Over one org's
  982 posts it is 14 ms against 0.14 ms. A live KNN
  (`orderBy: { embedding: { distanceFrom } }`, `pageSize: 5`) over 200k rows
  takes 1.6–1.8 s per refresh against 2.7 ms: the HNSW order is lost. A refresh
  holds one of the pool's connections for that long, and up to
  `subscribe.concurrency` (8) of them run at once.
- **Why:** the live statement is
  `with q as (select jsonb_build_object(…) as j, … from posts … order by …)
  select (select jsonb_agg(p.j) from (select * from q … limit $n) p), (select
  count(*) from q), pg_current_snapshot()`.
  `q` is read twice, so Postgres materializes it: every matching row is
  projected to JSON (includes and all) before the limit. Hand-reshaped — the
  window first, JSON only for the page, the count over the bare `where` — the
  same feed is **108 ms**, and **0.27 ms** without the count.
- **The count is the rest of it.** An offset `PaginatedResult` re-counts on
  every refresh an insert or delete causes (count reuse, `subscriptions.md`,
  covers updates only). At 1M rows that is ~100 ms a refresh, which
  `query-compilation.md`'s "acceptable cost at page sizes" did not measure.
- **Where:** `src/client/compile.ts#liveListStatement` / `compileLiveList` (and
  `agg.ts`'s live groupBy, the same `q` shape); `specs/subscriptions.md` "Count
  reuse".
- **Candidate fix:** compile the window inside, the projection outside:
  `select … from (select <keys + order cols> from … where … order by … limit
  $n) w`
  with the JSON built over `w`, and the count as its own
  `(select count(*) from <table> where …)` that never touches the projection.
  Pin it with a plan test on a generated table (a row-count-independent shape
  assertion), and add the feed to `bench/`.
- **Decision needed:** whether a live offset surface may skip the total: a
  `count: false` (or `count: 'once'`) knob, with `pages`/`last()` typed away
  when it is off — or keep the count always and document its cost.
- **Decided (2026-10-02):** a count opt-out on the live offset surface
  (`count: false`): with it off, `count`/`pages`/`last()` are typed away and no
  refresh counts. Default unchanged (counts).
- **Repro:** `probe/round12/plans/src/live2.ts feed` (9,224 ms to first data),
  `live1.ts --sql` (the statements), `ext/src/live.ts` (KNN).

### B234 — cursor pagination scans to the cursor, and over a non-unique order never ends

- **What a user hits:**
  - **Every cursor page costs as much as everything before it.**
    `post.findMany({ cursor: { id: 500000n }, take: 20, orderBy: { id: 'asc' } })`
    takes 223 ms; the plan walks `posts_pkey` from the start and _filters_
    500,000 rows. `id >= 500000` by hand is 0.05 ms.
    `orderBy: { createdAt:
    'desc' }` is the same (214 ms vs 0.08 ms for a
    row comparison on `(created_at, id)`), and so is `take: -20`. The live
    cursor surface inherits it (309 ms).
  - **A cursor walk over an order with ties loops.** The documented idiom
    (`cursor: endCursor, skip: 1`) over `orderBy: { k: 'asc' }` with 20 rows in
    four `k` values visits 90 rows in 30 pages and only ever sees 4 distinct
    ones: the anchor's ties sort in any order, so the next page restarts inside
    them. A nullable key (`{ n: 'asc' }`) sees 17 of 20 and repeats; a two-key
    order `{ k, n }` with a nullable `n` duplicates rows 6 and 15. A
    `while (page.length)` loop never terminates.
- **Why:** the keyset is
  `(t0.id > (sub) or (t0.id is null and (sub) is not null)) or t0.id is not
  distinct from (sub)`
  — a disjunction that handles NULLs for a column that cannot be NULL, which no
  index condition can use. And the cursor is the primary key, but the order the
  keyset compares on is only the caller's `orderBy`.
- **Spec drift:** `pagination.md` says cursor queries "compile to keyset
  predicates on the PK (`(id) > (42)` style)", and lists ties as "can still
  skip/duplicate rows; recommend appending the PK". Neither describes this;
  `docs/querying.md` does not mention ties at all.
- **Candidate fix:** in cursor mode append the primary key to the order as the
  final tiebreaker (the cursor already names it, so the keyset is total), and
  compile the keyset from metadata nullability: all-NOT-NULL keys with one
  direction become a row comparison `(a, id) > ((sub).a, (sub).id)`; mixed
  directions or nullable keys the expanded form with a sargable leading
  `a >= (sub).a`. Rewrite `pagination.md`'s edge case and runtime paragraph to
  match, and pin both with the ties table and a plan-shape test.
- **Decision needed:** the tiebreaker changes which rows a page returns when the
  caller's order has ties (today arbitrary). Fine pre-1.0, breaking after; say
  so in the changelog.
- **Decided (2026-10-02):** append the primary key as the cursor mode's final
  tiebreaker, with an upgrading note; build the sargable keyset with it.
- **Repro:** `probe/round12/plans/src/ties.ts`; `cases1.ts cursor --sql`.

### B235 — a typed JSON key filter throws on one malformed row, matches across types, and never uses an index

- **What a user hits:**
  `meta: { as: 'object', where: { filter: { key:
  'featured', condition: true } } }`
  — the form `docs/querying.md` leads with:
  - one row whose `featured` is `"maybe"` makes **every** such query on the
    table fail with `DataError` (`22P02`, invalid input syntax for type
    boolean); a number filter on a key one row holds as `"five"` the same. Under
    a `limit`, whether it fails depends on the scan order.
  - `as: 'boolean'` `true` also matches the string `"true"` and the number `1`;
    `as: 'number'` `5` matches the string `"5"`; a string `'5'` matches the
    number `5`.
  - it cannot use a GIN index: a rare value is a 415 ms seq scan over 1M rows,
    where `where: { contains: { lang: 'xx' } }` (`@>`) is 0.03 ms on the
    `jsonb_path_ops` index. Nothing tells the reader which form an index serves.
- **Why:** `where.ts#jsonPredicate` compares `(x #>> '{}')::boolean`,
  `::numeric` or the text, with no check of the JSON type first.
- **Candidate fix:** type-exact leaves —
  `case when jsonb_typeof(x) = 'number' then (x #>> '{}')::numeric end` (and
  `'boolean'`, `'string'`), which never throws and matches only the declared
  type; then an `eq` on a scalar key directly under the column compiles to
  `col @> jsonb_build_object($key, $value)` as well, which is equivalent under
  type-exact semantics and is what the index serves. `docs/querying.md` /
  `postgres-types.md`: say which spelling a GIN index serves.
- **Decision needed:** type-exact matching is a behaviour change (`"true"` stops
  matching `true`). Pre-1.0 is the time.
- **Decided (2026-10-02):** type-exact JSON leaves, and `eq` on a scalar key
  also compiles to `@>`; upgrading note for `"true"` no longer matching `true`.
- **Repro:** `probe/round12/plans/src/jbad.ts` (table `jprobe`);
  `cases2.ts json`.

### B236 — `cosmo migrate` waits for a table lock with no timeout and no word, and the app queues behind it

- **What a user hits:** the deploy outage. A 10 s transaction has read `posts`;
  `cosmo migrate` runs `ALTER TABLE posts ADD COLUMN flag int` (metadata-only,
  instant on its own). migrate waits 7.3 s for its `ACCESS EXCLUSIVE` lock and
  prints nothing until "applied … 7347 ms". Every app read of `posts` issued in
  that window queues behind migrate's lock request: primary-key lookups took 0.4
  to 6.9 s, and all 10 pool connections were held. Behind a ten-minute report
  query, the outage is ten minutes, and nothing on screen says why.
- **Where:** `src/cli/migrate/` sets no `lock_timeout`; `docs/migrations.md` and
  `specs/migrations.md` never mention lock waits.
- **Candidate fix:** run each migration statement under a `lock_timeout` (a few
  seconds), retry the file with backoff when it trips (the file is one
  transaction, so a retry is clean), and while waiting print the blocker
  (`pg_blocking_pids` → pid, `application_name`, state, how long its transaction
  has been open). A `cosmo.json` knob (`migrations.lockTimeout`, `0` = wait
  forever) and a per-file directive for the migration that must wait.
  `-- cosmo: no-transaction` files take the timeout too, without the retry.
- **Decision needed:** the default timeout and retry budget (proposed: 5 s, 5
  attempts, jittered) — it changes what an unchanged deploy does under load.
- **Decided (2026-10-02):** `lock_timeout` 5 s per statement, the file retried
  up to 5 attempts with jittered backoff, the blocker printed while waiting;
  `migrations.lockTimeout` in `cosmo.json` (`0` = wait forever) and a per-file
  directive.
- **Repro:** `probe/round12/plans/` — `app-loop.ts` + the migration in
  `migrations/` (the command is in `findings.md`).

### B237 — a transaction's `signal` is not the deadline `transactions.md` says it is

- **What a user hits:** `transactions.md` closes the whole-transaction `timeout`
  because "a total-elapsed budget is `signal: AbortSignal.timeout(ms)`", and its
  example calls that "a deadline for the whole thing". It is not one when the
  callback is waiting on something that is not a statement — an HTTP call, a
  lock in the app. With `max=1` and a callback that awaits a promise that never
  settles, `signal: AbortSignal.timeout(1000)` fires and nothing happens: three
  seconds later `$transaction` is still pending, the transaction is still open,
  the pool's one connection is still busy, and the next read queues forever.
- **Where:** `src/client/transaction.ts` (the callback form): the abort only
  reaches a statement in flight.
- **Candidate fix:** on abort the callback form rejects with the reason and
  rolls back at once — race the callback against the signal, end the `begin` —
  and the transaction client refuses any statement the abandoned callback issues
  later (`invalid-state`). Pin it with exactly this probe.
- **Repro:** `probe/round12/plans/src/hung2.ts`.

### B238 — a query starved of a connection is reported as a slow query

- **What a user hits:** two `$transaction` callbacks hang (B237's shape) on a
  pool of two; the next `post.findOne` with `queryTimeout: 2000` fails with
  `QueryTimeoutError`: "did not settle within queryTimeout (2000 ms) and was
  cancelled — raise the option, or give this query a signal". It never reached
  the server: it waited 2 s for a connection (`$metrics().pool` busy 2, idle 0).
  The advice points at the query when the cause is the pool. Nothing in the docs
  mentions `idle_in_transaction_session_timeout`, the server's guard for exactly
  this.
- **Candidate fix:** `QueryTimeoutError` carries whether the statement ran or
  only queued, and how long each (the `onQuery` event already splits
  `queuedMs`/`durationMs`); a queued timeout says so and prints the pool's
  numbers at that moment. `docs/transactions.md` / `deployment.md`: the server
  setting, and `signal` once B237 makes it a deadline.
- **Repro:** `probe/round12/plans/src/hung.ts`.

### B239 — a statement cannot be traced back to the code that issued it

- **What a user hits:** at 3am, `pg_stat_activity` shows a slow statement with
  `application_name = postgres.js` — every cosmo session looks the same, and
  `?application_name=api-web` on the URL works but is never mentioned. The
  `onQuery` event names the model and verb, and two call sites with one shape
  are indistinguishable (so are the live refreshes behind them). Having found
  the statement, the guides never show how to EXPLAIN it, though the event's
  `sql` and `params` go straight into
  `client.$execute.unsafe('explain (analyze, buffers) ' + sql, params)` (this
  round's harness does exactly that).
- **Candidate fix:** a default `application_name` of `cosmo` (the URL's wins); a
  `label` query option, static per call site, that rides as a leading
  `/* label */` comment (so `pg_stat_activity`, `pg_stat_statements` and the
  slow log show it; the statement cache keys on it) and on the event; an
  "explain a slow statement" section in `docs/observability.md`.
- **Decision needed:** whether to add `label` (a new key on every verb's query
  type) or stop at the docs and `application_name`.
- **Decided (2026-10-02):** build the `label` query option (leading
  `/* label */` comment + the event field), the default `application_name`
  `cosmo`, and the observability recipe.
- **Repro:** `probe/round12/plans/src/slow.ts`.

### B240 — `nulls: 'last'` on a NOT NULL column turns an index read into a full sort

- **What a user hits:** `orderBy: { createdAt: { dir: 'desc', nulls: 'last' } }`
  on a `NOT NULL` column takes 316 ms (seq scan of 1M rows + sort) where `desc`
  alone takes 0.06 ms on the index. The NULLS clause changes nothing for a
  column that has no NULLs, but Postgres matches an index on it. And
  `docs/querying.md` says `nulls: 'last'` "is usually what you want".
- **Candidate fix:** drop the NULLS clause when the column is `NOT NULL` and
  nothing on the path can null it (a direct column; not an optional to-one, not
  an aggregate). Keep it everywhere else. Say in the guide that the advice is
  for nullable columns and aggregates.
- **Repro:** `probe/round12/plans/src/cases1.ts nullsLast`.

### B241 — the extension guides leave out the three things a vector or geo app hits first

- **What a user hits:**
  - **Filtered KNN returns fewer rows than asked, often none.**
    `where: { orgId: 7 }` +
    `orderBy: { embedding: { distanceFrom, metric:
    'cosine' } }` +
    `pageSize: 10` returns **0** rows; org 7 holds 2,000. That is pgvector's
    HNSW (`ef_search` candidates, then the filter), and
    `hnsw.iterative_scan = relaxed_order` returns all 10, but no guide mentions
    HNSW at all. It can be set today with `ALTER ROLE … SET`, or a `postgres()`
    instance with `connection: { 'hnsw.iterative_scan': 'relaxed_order' }`.
  - **"The distance as a value" has no working example.**
    `extensible-scalars.md` sends the reader to "the way the PostGIS guide
    handles `ST_Distance`", which sends them to custom columns, which has no
    vector or geo example. The natural spelling, `sql\`(embedding <=>
    ${to}::vector)\`` with `to: number[]`, fails with
    `22P02` (the driver binds a JS array as `{…}`). What works:
    `${to}::float8[]::vector`(and keeps`pure`) or`${JSON.stringify(to)}::vector`.
    A GeoJSON argument has the same problem.
  - **Every default read carries the embedding.** 100 rows of `vector(1536)`
    take 20.9 ms to read, against 0.6 ms for `id, title`; `Hidden<Vector<1536>>`
    works, and no guide suggests it.
- **Candidate fix:** checked `docs/extensible-scalars.md` sections for each (KNN
  with a filter and the setting; KNN with its score; nearest places with metres
  via `ST_Distance`; `Hidden` for embeddings), with the circular references
  replaced by the examples.
- **Decision needed:** whether `pull` should emit `Hidden<…>` on `vector`
  columns by default (they are rarely wanted in a list read).
- **Decided (2026-10-02):** not in the base file — `Hidden` there cannot be
  undone (an entry re-declaring `embedding: Vector<64>` over a base
  `Hidden<Vector<64>>` fails TS2430: a tag can be added in the entry, never
  removed), and a re-pull would change every existing model's default read.
  Instead: the entry stub `pull` scaffolds for a **new** table declares each
  vector column `Hidden<Vector<N>>` with a one-line comment saying why (one line
  to delete to opt back in); and when `pull` finds a vector column in an
  existing model's default projection (a column added later, which no stub
  covers), it prints a one-line hint naming the column and the `Hidden`
  spelling. Plus the docs sections above.
- **Repro:** `probe/round12/ext/src/cases.ts`, `emb.ts`.

### B242 — specs and guides that say something the code no longer does

Each a sentence-level fix; together they are what a 1.0 reader would trip on:

- `query-compilation.md` "Deep nesting: no fixed depth limit", while the same
  spec states `MAX_INCLUDE_DEPTH` (16, B159).
- `pagination.md` "`take: 0` … runtime should reject it" — it does ("cursor
  `take` must be a non-zero integer"); "reconciling live updates with an open
  cursor window … is an open runtime-design question" — settled since
  (`subscriptions.md`); the keyset paragraph is B234's.
- `transactions.md` Runtime: "RLS/session context (`$withContext`) is a future
  spec" — RLS was kept closed (2026-09-27).
- `timestamps-versions.md` Non-goals: "a retry policy is `transactions.md`'s
  open item (backlog B19)" — B19 built it.
- `scalars.md` names `intake.ts#wallClockParam`; the function is
  `wallClockText`.
- `errors.md` and the message (`errors.ts`, `context.ts`): "binds more than
  65,534 values" — the driver refuses 65,534 itself, so the limit is "more than
  65,533" (`PARAM_CEILING`).
- `compatibility.md` "the `onQuery` event's `text`" — the field is `sql`.
- The include-depth refusal heads its message with the model where the cap was
  hit (`author: \`include.Comments.…\``) for a query on`post`; B224's rule is
  the root model first.
- A stray key in an `include` map (`include: { where: … }`) is "unknown relation
  comment.where — the metadata artifact is behind: re-run `cosmo generate`":
  advice for a stale artifact, given for a typo. A did-you-mean against the
  model's relations first.
- **Repro:** `probe/round12/spec/src/p1.ts`, `p2.ts`; `probe/round12/refs.py`
  (the reference check, worth keeping as a test).
