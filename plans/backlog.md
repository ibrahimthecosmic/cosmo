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
B-number in the archive, or in this file (B310 at this writing).

Ordering within a section is by judged value, highest first. Assessment rounds
file their findings as one section each, newest first.

The sixteenth round (B290–B298) landed 2026-10-06, after the fifteenth
(B282–B289), the fourteenth (B263–B278), the thirteenth (B244–B259, with B262),
the twelfth (B233–B242, with B243), the eleventh (B225–B232) and the tenth
(B208–B224); all are archived in `plans/history/backlog-landed.md`.

## Text beyond ASCII, time passing, a primary and a replica (assessment 2026-10-06, seventeenth round)

Three lenses, run inline. Probes are in `probe/round17/` (git-excluded). The
scratch databases are `cosmo_probe_r17_*` on `cosmo-postgis` (PG 18). The
replica lens ran on a throwaway pair: `r17-primary` (5440) and a streaming
standby, `r17-standby` (5441), both `postgis/postgis:18-3.6`.

- **Text beyond ASCII.** Every `String` operator, ordering, cursor walks in both
  directions, `distinct` and `groupBy` were compared against hand-written SQL
  (`text1.ts`). The rows covered ICU (`und-u-ks-level2` and `und`, both
  nondeterministic), `tr-x-icu`, `C`, the en_US default and `citext`. The values
  covered Turkish dotted/dotless i, `ß`/`SS`, NFC vs NFD, ligatures, titlecase
  digraphs and emoji. Live queries and the read cache were checked against
  case-different and normalization-different writes (`text_live.ts`). Then
  LATIN1, WIN1252 and SQL_ASCII databases, and JSON keys.
  - **Held:**
    - every compiled comparison, `iEq`/`iContains`, `length`, ordering and
      cursor walk agrees with Postgres, under every collation;
    - live narrowing and read-cache invalidation stay sound on nondeterministic
      columns, a domain over one, `citext`, `varchar` and `char(n)`;
    - `varchar(n)` and `char(n)` count code points, as Postgres does;
    - client-side reads and writes work on a LATIN1 / WIN1252 database;
    - an invalid UTF-8 row in a SQL_ASCII database costs one stream outage, then
      the stream recovers.
  - **The yield:** `groupBy` on opaque columns (B302), JSON patch paths (B307),
    lone surrogates (B308), case-insensitive operators under a nondeterministic
    collation (B309), `pull` on a LATIN1 database (B310).
- **Time passing.** Live queries and the read cache over queries that read the
  database clock (`time1.ts`, `time2.ts`). Wall-clock steps under the read cache
  (`time3.ts`). The client under Vitest's `vi.useFakeTimers()` and Deno's
  `FakeTime` (`vt/`). Also where cosmo measures time, and `lagMs`.
  - **Held:**
    - relay HA judges peer health on the server's clock
      (`now() −
      state_change`), so host clock skew cannot split
      leadership;
    - `$sql` reads bypass the read cache;
    - the server `TimeZone` was already covered (B107, B138, B212) and was not
      re-run.
  - **The yield:** fake timers (B300), the clock in a query (B303), durations on
    the wall clock (B305), `lagMs` (B306).
- **A primary and a replica.** `connection: { primary, replicas }` against a
  real streaming standby (`rep/`). Lag was made with `pg_wal_replay_pause()`.
  The standby was frozen exactly before a commit record with
  `recovery_target_lsn` (`inclusive = off`). Recovery conflicts were made with
  `max_standby_streaming_delay = 1s`. Then a promotion while the primary was
  still up.
  - **Held:**
    - plain reads route to the standby;
    - `$primary` reads its own writes;
    - a live refresh waits on the replay LSN and falls back to the primary
      inside `lsnTimeout`;
    - `lsnFallbacks` counts the fallback.
  - **The yield:** the barrier one record early (B299), promotion (B301),
    recovery conflicts (B304).
  - **Note:** until now the e2e suite has run replicas only against a primary
    listed as a replica (`replicas_test.ts`), so nothing had read a real
    standby.

### B299 — a live refresh can read a standby that has not replayed its cause's commit

- **Where from:** the replica lens (`probe/round17/rep/r2.ts`).
- **What a user hits:** the barrier is `info.lsn` from the fork, the commit
  record's _start_ LSN (`live.ts`, "Iterator end is COMMIT"). The standby
  reports `pg_last_wal_replay_lsn()`, which is the _end_ of the last record it
  replayed. A standby that has replayed everything up to the commit record, but
  not the commit itself, reports exactly the commit's start LSN.
  `replicas.ts#caughtUp` (`replayed >= barrier`) calls that caught up.
  Reproduced on PG 18:
  - The standby was frozen just before the commit of `insert … (400)` with
    `recovery_target_lsn = <commit start>`.
  - It reported `pg_last_wal_replay_lsn() = 0/9000358`, the commit's start.
  - `ReplicaRouter#pickFor(0/9000358)` returned the standby, where
    `count(*) where id = 400` was 0.

  A live refresh landing there emits the rows from before the change, then sits
  quiet until an unrelated write. That is the silent staleness
  `read-replicas.md` exists to rule out. In normal streaming the window opens
  whenever the standby has received WAL up to a commit's start but not the
  commit record itself: earlier records flushed by the WAL writer or another
  commit, with the commit's own bytes still in flight when cosmo polls.

  Relay mode is not affected: its frames carry `info.end` (`relay/mod.ts`).
- **Candidate fix:** key the barrier on the commit's end LSN, `info.end`. Then
  `replayed >= end` holds only once the commit record is replayed.
  `markMissed`'s `pg_current_wal_lsn()` is already an end position.
  - **Pins:** a unit pin that the mark carries `end`. The e2e is a decision: CI
    has no standby. `.github/start-postgres.sh` could start a second container
    from a `pg_basebackup` of the first, and `replicas_test.ts` could gain a
    real-standby step that freezes replay before a commit with
    `recovery_target_lsn` (about 10 s of container work per run).
- **Decision for the user:** add a real standby to CI (and to the `pg-matrix`),
  or pin with the unit alone.

### B300 — every cosmo call hangs under the test runners' fake timers

- **Where from:** the time lens (`probe/round17/vt/ft.test.ts`, `ft2.test.ts`,
  `denofake.ts`).
- **What a user hits:** a test that fakes the clock to exercise "the job becomes
  due in an hour" hangs at its first database call. On Vitest 3,
  `vi.useFakeTimers()` with its defaults fakes `setTimeout`, `setImmediate`,
  `setInterval` and `Date`:
  - `findMany`, `count`, `create` and `$transaction` hang, even on a pool warmed
    before the timers were faked.
  - The raw driver hangs the same way.

  By API:
  - Faking `setImmediate` alone hangs every query: the fork's `connection.js`
    batches writes with `setImmediate(nextWrite)`.
  - Faking `setTimeout` alone hangs every new connection
    (`setTimeout(connect,
    0)`).
  - Deno's `FakeTime`: warm queries pass, a new connection hangs.

  cosmo's own timers would stall next, even with the driver fixed:
  - a live query's refresh window (`live.ts#schedule`, `setTimeout`);
  - `loading` (`queueMicrotask`, which Jest fakes by default);
  - the query timeout and `$disconnect`'s report.

  `docs/testing.md` says nothing about fake timers.
- **Candidate fix:** in the fork and in cosmo, take the timer functions once at
  module load
  (`const { setTimeout, clearTimeout, setImmediate } =
  globalThis`), so a
  runner that swaps the globals later cannot reach the driver's own scheduling.
  Then a database call runs in real time while the test's code sees fake time.
  cosmo's copies would live in one module (`src/runtime/timers.ts`).
  - **Docs:** a "Fake timers" section in `docs/testing.md`. It covers what keeps
    real time (the driver, live refresh windows, timeouts) and what follows the
    fake clock: `Date.now()`, which `{ now: … }` does not use.
  - **Pins:** a unit test that replaces the globals with inert fakes after
    import and runs a query, a transaction and a live refresh. On Node also
    under `@sinonjs/fake-timers`, which Vitest and Jest both use.
- **Decision for the user:** confirm that database work keeps real time under a
  faked clock. The alternative is documenting
  `vi.useFakeTimers({ toFake: ['Date'] })`.

### B301 — a promoted standby keeps serving every read, silently

- **Where from:** the replica lens (`probe/round17/rep/r4.ts`).
- **What a user hits:** `pg_promote()` on the standby while the primary stays
  up, then five creates through cosmo:
  - The primary holds 5 rows. Every ordinary read through cosmo returned 0, and
    went on doing so.
  - A row written to the promoted node was returned by `findOne`, while
    `$primary` said null.
  - `$metrics().replicas` showed only climbing `reads`, with no warning.

  Live refreshes fall back correctly (the null replay LSN). Ordinary reads never
  ask. `read-replicas.md` decided this ("No promotion detection — a promoted
  standby is still a perfectly good read target"). That premise holds only when
  the promoted node _is_ the primary cosmo writes to: a primary listed as a
  replica by mistake, or a DNS switch. A node promoted beside a live primary has
  forked history, through a failover drill, a split brain, or an orchestrator
  promoting during a partition. Reading it is permanent divergence.
- **Candidate fix:** when a replica answers `pg_is_in_recovery() = false` (the
  poll already sees a null replay LSN), compare it with the primary. If its
  `(system_identifier, timeline_id)` (`pg_control_system()`,
  `pg_control_checkpoint()`) differs from the primary's, it is not the primary.
  Then:
  - park it until it is a standby again;
  - warn once through `onWarning`;
  - count it, as `$metrics().replicas.nodes[i].diverged`.

  A node that matches the primary keeps today's behaviour (reads yes, barriers
  no).

  This needs an ordinary-read path that checks too: a cheap periodic
  `pg_is_in_recovery()` per node, at most one per `cooldown`, piggybacked on
  selection.
- **Decision for the user:** reopen the closed non-goal (park a diverged node),
  or keep it and document the failure in `docs/read-replicas.md`.

### B302 — `groupBy` on an opaque column: `orderBy` on it fails, and `citext` groups case-sensitively

- **Where from:** the text lens (`probe/round17/text3.ts`).
- **What a user hits:** a column read through a cast (`citext`, `ltree`,
  `hstore`, `inet`, `money`: every `Opaque` with `cast` or a text carrier) is
  grouped by its text: `group by "t0"."c"::text`.
  - **The crash:** `orderBy` on the grouped column orders by the bare column, so
    `groupBy({ by: ['c'], orderBy: { c: 'asc' } })` fails with Postgres 42803
    ("column t0.c must appear in the GROUP BY clause") on all five types.
  - **The wrong groups:** grouping by text splits values the type deems equal.
    Over `citext` values `Alice` / `alice` / `ALICE`, Postgres makes 1 group and
    `findMany({ distinct: ['c'] })` returns 1 row, while `groupBy` returns 3.
- **Candidate fix:** group by the column itself and cast only in the projection:
  `select "t0"."c"::text … group by "t0"."c"`. `orderBy` and `having` then name
  the grouped column. The text a group shows is then one member's spelling, as
  with `distinct`.
  - **Pins:** each opaque family with `orderBy` in `shapes_test.ts`, and the
    `citext` case collision.

### B303 — a query that reads the clock never refreshes as time passes

- **Where from:** the time lens (`probe/round17/time1.ts`, `time2.ts`).
- **What a user hits:** queries that read the clock:
  - a `$sql` fragment over `now()`, as in the queue guide's
    `${col('runAt')} <= now()`;
  - a view defined over `now()` (`due_job`);
  - a `CustomSql` expression reading it (`isDue: run_at <= now()`).

  Their answer changes with no write. Probed with a job scheduled 3 s ahead
  (`runAt: { now: { plusMs: 3000 } }`):
  - **Live:** a live `count` over the `$sql`, and one over the view, stayed at 0
    after the job came due.
  - **Read cache:** it served the view's count and the `CustomSql`'s
    `isDue:
    false` stale for the whole TTL. `$sql` reads bypass it.

  Nothing in the docs says so:
  - `raw-sql.md` explains `reads` for fragments over other tables but not the
    clock;
  - `queues.md` offers a live `count` as a wake-up. A natural edit adds the
    `runAt` condition, which would never wake a worker for a delayed retry.
- **Candidate fix:**
  - **Docs, in any case:** `live-queries.md`, `read-cache.md`, `raw-sql.md` and
    `queues.md` (with the `runAt` trap).
  - **And, if wanted, a timer:** `subscribe: { every: ms }` re-runs a live query
    on an interval as well as on change (emit suppression keeps an unchanged
    result quiet).
  - **And, if wanted, detection:** `pull` reads each view's function
    dependencies (`pg_depend` from its rewrite rule to `now`,
    `statement_timestamp`, `clock_timestamp`, `transaction_timestamp`, the
    `current_date` / `current_time` / `localtime*` family) and records
    `clock: true`. The read cache then refuses those models, and a live query
    over one without `every` warns once. A `CustomSql` can declare `clock: true`
    itself.
- **Decision for the user:** docs only, docs + `every`, or docs + `every` +
  detection.

### B304 — a standby's recovery conflict reads as "retry the transaction", and does not fail over

- **Where from:** the replica lens (`probe/round17/rep/r3.ts`, with
  `max_standby_streaming_delay = 1s`).
- **What a user hits:** a replica read cancelled by replay is rejected as
  `ConcurrencyError`, 40001, "transaction failed on a concurrent write
  (serialization failure) — retry the transaction". The read was cancelled
  either because a `VACUUM` removed rows its snapshot sees, or because an
  `ALTER TABLE` needed its lock. Its cause, "canceling statement due to conflict
  with recovery", is visible only in `cause`.
  - The read was in no transaction, and nothing wrote concurrently from its
    point of view.
  - The failure belongs to the node, and the primary would have answered. But
    `read-replicas.md` fails over only on connection-level errors ("A server
    error never fails over … the same on every node"), and a recovery conflict
    is the exception to that premise.
- **Candidate fix:** classify the recovery-conflict SQLSTATEs on a statement a
  replica served:
  - 40001 / 40P01 with "conflict with recovery";
  - 57P04 for a dropped database.

  Retry such a statement once on the primary, as a failover (the node is not
  parked: the conflict is the statement's, not the node's health). Count it as
  `$metrics().replicas.conflicts`. If the retry also fails, the mapped error
  names the conflict, not a transaction. The `stream` form keeps its "before the
  first row only" rule.
- **Decision for the user:** retry on the primary, or only re-word the error.

### B305 — durations measured on the wall clock

- **Where from:** the time lens (`probe/round17/time3.ts`).
- **What a user hits:** with `Date.now` stepped back an hour (an NTP step, a VM
  resume) after admission, a read-cache entry with `ttl: 1000` is still a hit
  2.5 s later (`expired: 0`). The TTL is documented as the ceiling "if
  invalidation somehow cannot reach it", which is exactly B303's case. More
  sites do the same `Date.now()` arithmetic:
  - `replicas.ts`: the `lsnTimeout` deadline, `cooldown` and `notStandbyUntil`.
    A backward step makes a live refresh wait past `lsnTimeout`, and keeps a
    parked replica parked.
  - `relay.ts` (client): `heard`, the relay-silence check. A backward step hides
    a silent relay for the step's length.
  - `relay/mod.ts`: `positionDelay` and `lastSent`.
  - `cli/relay.ts`: `holdUntil`.
- **Candidate fix:** take durations from `performance.now()` (monotonic). The
  read cache's comment chose wall time on purpose, so a suspended laptop's
  entries still age (Linux's monotonic clock stops in suspend). Keep both there
  and expire when either clock says so. `lagMs` stays wall-clock: it compares
  against the server's commit time (B306).
  - **Pins:** unit tests with `Date.now` stepped backwards for the cache TTL,
    the LSN deadline and the relay silence check.

### B306 — `lagMs` freezes between transactions, so a stalled stream is invisible

- **Where from:** the time lens, reading `live.ts` and `docs/observability.md`
  (`probe/round17/time1.ts`: `lagMs` read 16, then 16 again 3 s later).
- **What a user hits:** the guide says "`lagMs` growing while `transactions`
  stands still means the stream is stalled". `lagMs` is assigned only when a
  transaction is consumed. A stalled stream consumes none, so its `lagMs` holds
  its last value exactly like a healthy idle one, and the advertised alert
  cannot fire. The spec says the value "stays at its last value between
  transactions", so the docs contradict the spec. It is also host clock minus
  the server's commit time, so clock skew shows up as lag (negative when the
  host runs behind).
- **Candidate fix:**
  - correct the guide;
  - add `$metrics().live.quietMs`: time since the stream last delivered
    anything, keepalives included. The fork sees each keepalive, so a stall is
    `quietMs` growing past `wal_sender_timeout` while an idle stream's keepalive
    keeps resetting it;
  - say in the docs that `lagMs` includes clock skew.

  Relay mode has the same pair (`relay.lagMs`, its frames' heartbeats).
- **Decision for the user:** add `quietMs` (name open), or only fix the guide.

### B307 — a JSON `patch` path splits on every dot, including the dots inside a key

- **Where from:** the text lens (`probe/round17/jsonkeys.ts`, `jk/use.ts`,
  `jtype.ts`).
- **What a user hits:** `patch` paths are dotted strings (`'.a.b'`), split on
  `.` at runtime (`payload.ts#jsonPatch`):
  - **Keys with a dot.** A shape key that contains a dot (a domain, an email, a
    `com.example.flag` setting) is typed as `'.a.b'`. The type layer accepts it,
    and the write lands at `{ a: { b } }`, a document that no longer matches its
    declared shape. With both `'a.b'` and `a.b` in the shape, one path names
    both.
  - **Number-like keys.** Each missing parent is created as an array when the
    next segment looks numeric (`/^-?\d+$/`). So the object key `'0'` under a
    missing parent (`.c.0` for `c?: { '0'?: number }`) creates `c` as `[]`.
  - **An optional number-like key fails the type layer.**
    `Json<{ '404'?:
    string }>` does not satisfy the `JsonPure` constraint
    (TS2344), while `Json<{ a?: string }>` does.
- **Candidate fix:**
  - **Paths:** accept a segment tuple, `path: ['a.b']`, typed from the same
    shape walk. Keep the dotted string for keys without dots, and refuse at the
    type level a dotted path whose key contains a dot.
  - **Parents:** decide each missing parent's kind from the shape (an array
    element vs an object key), which the runtime gets from the path form, not a
    regex.
  - **Types:** find why an optional number-like key fails `JsonPure` (an
    interaction with `JsonArray`'s numeric index) and pin it in `type-tests.ts`.
- **Decision for the user:** the path spelling (a tuple beside the string, or
  escaping in the string).

### B308 — a lone surrogate is stored as U+FFFD, and a filter with one matches it

- **Where from:** the text lens (`probe/round17/text1.ts`).
- **What a user hits:** a JS string can hold an unpaired surrogate
  (`'x\uD800y'`), for example from a request body cut mid-character:
  - A text column stores it as U+FFFD (`78efbfbd79`), silently.
  - `where: { name: 'x\uD800y' }` then returns that row, which holds a different
    string.
  - In `jsonb` the same value fails as 22P02 "invalid input syntax for type
    json", which names no cause.
- **Candidate fix:** intake refuses an ill-formed string (`!s.isWellFormed()`,
  present on Node 20+, Deno and Bun) in values, `where` operands, list elements
  and JSON (keys included), with the path and the offset. This is the same
  family of refusal as NUL, which Postgres already refuses for text.

### B309 — `iEq` / `iContains` on a nondeterministic collation fail as a raw 0A000

- **Where from:** the text lens (`probe/round17/text1.ts`, `text2.ts`; PG 17 by
  hand).
- **What a user hits:** on a column whose collation is nondeterministic, every
  `ILIKE` operator (`iEq`, `iContains`, `iStartsWith`, `iEndsWith`, `iLike`)
  fails with a bare `PostgresError` 0A000 ("nondeterministic collations are not
  supported for ILIKE"). On PG 13–17 so do the `LIKE` ones (`contains`,
  `startsWith`, `endsWith`, `like`); PG 18 allows `LIKE`. The artifact already
  records the column as `nondeterministic`.
- **Candidate fix:** refuse the `ILIKE` operators at compile time on a
  nondeterministic column. The message should say that `eq` already compares
  under the column's collation, and that `$sql` with an explicit `collate` is
  the escape hatch. Leave `LIKE` to the server: refusing it would need the
  server version.
  - **Pins:** a unit compile refusal; e2e against the fixture's nondeterministic
    column.

### B310 — `cosmo pull` fails on a database whose encoding has no em dash

- **Where from:** the text lens (`probe/round17/enc.ts`).
- **What a user hits:** on a LATIN1 database, `cosmo pull` exits 4 with
  "character with byte sequence 0xe2 0x80 0x94 in encoding "UTF8" has no
  equivalent in encoding "LATIN1"". The introspection query's SQL comments
  (`introspect.ts`) carry em dashes, and the server converts the whole statement
  text, comments included. The client side works on such a database: reads,
  writes and live queries.
- **Candidate fix:** keep every statement cosmo sends ASCII. Turn the comments'
  dashes into `--`, and add a unit pin that scans the introspection and
  migration-ledger SQL for non-ASCII. A LATIN1 database in the e2e is optional.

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
  - **Regenerate:** run `cosmo pull` and `cosmo generate`. Since round 15,
    `generate` also warns for each tenant table's FK into another that leaves
    `workspace_id` out (B283): make those keys composite in the same migration
    (`docs/tenancy.md`), and check the artifact records `workspaces` as the
    tenant root (B284).
  - **Code:** replace `src/tenancy.ts`'s bound helpers with `db.$scope(...)` in
    `server.ts` and `drive.ts`. `seed.ts` writes through `$unscoped` or a
    `$scope` per workspace, which is the worked example `specs/tenant-scopes.md`
    names.
  - **README:** say what replaced the helpers.
- **Until then:** both examples' artifacts are at format 3 (63e693d), ahead of
  their `#v0.15.0` pin, which refuses format 3. They run at the commit under
  test, as CI runs them, and not at the pin. The re-pin puts them back in step,
  the blog's included, as B226's bump did.
