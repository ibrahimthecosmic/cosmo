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
B-number in the archive, or in this file (B394 at this writing).

Ordering within a section is by judged value, highest first. Assessment rounds
file their findings as one section each, newest first.

The twenty-second round (B365–B378) landed 2026-10-08, after B364 (found
building round 21), the twenty-first round (B353–B363), the twentieth
(B340–B352) and the nineteenth (B328–B339), which landed 2026-10-07, and the
eighteenth (B318–B327), the seventeenth (B299–B310) and B316/B317, the sixteenth
(B290–B298), the fifteenth (B282–B289), the fourteenth (B263–B278), the
thirteenth (B244–B259, with B262), the twelfth (B233–B242, with B243), the
eleventh (B225–B232) and the tenth (B208–B224); all are archived in
`plans/history/backlog-landed.md`.

## Randomized aggregates, injection fuzz, randomized concurrency, DDL under a warm app, sharing the database, a year compressed, an agent writes the app, the suite mutated (assessment 2026-10-08, twenty-third round)

Eight lenses no round had run, inline, Postgres 18 (`cosmo-postgis`, 5433) as
the referee, plus a throwaway `postgres:18` on 5437 for the xid lens. Probes are
in `probe/round23/` (git-excluded); scratch databases
`cosmo_probe_{agg,inj,conc,ddl,share,agent}` and `xid` on the throwaway server.

**Decided 2026-10-08:** build all 16 in one pass on one branch, in this order —
what corrupts or loses work first, then what fails users silently, then wording:
B381, B380, B379, B387 (the three fork changes ride one fork release, v3.8.16),
B382, B383, B385, B384, B392, B393, B388, B389, B386, B391, B394, B390. B384,
B385, B392 and B393 refuse input accepted today (each one was silently wrong),
B388/B389 reclassify pass-through errors and B393 narrows a type, so this round
cannot ship as a 1.x patch and does not count toward the 1.0 exit rule.

- **Randomized aggregates** (`agg/diff.ts`). A seeded generator of `count`,
  `aggregate` (every picker over int, bigint, numeric, float8, real, text, enum,
  date, timestamptz), `groupBy` (1–2 `by` columns including nullable, NaN and
  enum keys; `having` trees with `AND`/`OR`/`NOT` over by-columns and every
  aggregate block; `orderBy` mixing aggregates and by-columns with `nulls`;
  `page`/`pageSize`), relation aggregates (`_count`/`_avg`/`_sum`/`_min`/`_max`
  in `select` with per-relation `where`, in `where` with nested rows clauses, in
  `orderBy`) and a to-one-filtered aggregate on the child — each against an
  independently written SQL reference, `where` trees three deep with
  `some`/`none`/`every`/`_count`/relation aggregates.
  - **Held:** 1,200 seeds × 5 query kinds on two datasets, ~110,000 compared
    values (decimal strings exact, bigint sums past 2^63, NaN/±Infinity, real's
    shortest text, dates, instants): **zero** mismatches; a fault injected into
    the reference is caught. `distinct` with `orderBy`/paging matches
    `DISTINCT ON`.
  - **The yield:** four intake gaps at the edges (B393).
- **Injection fuzz** (`inj/fuzz.ts`). About 75 user-controlled slots — every
  string operator, enum and enum-array values, JSON filter keys/values/`keys`/
  `contains`/`eq`, JSON `orderBy` paths, `ltree`/`hstore`/`citext`/`inet`/
  `uuid`/`numeric`/`interval` values, `tsvector` query and rank, range values
  and `bounds`, `$ref` names, every object key position (`where`, `select`,
  `include`, `omit`, `orderBy`, `distinct`, `by`, `having`, picker), `orderBy`
  dir/nulls, cursor, `pageSize`, `lang`, `label`, `lock`, and every write path
  (create, createMany, upsert, updateMany, array `push`/`remove`, JSON `patch`
  paths, data keys, `$savepoint` names) — × 84 payloads (quote, comment, dollar
  and escape-string forms, NUL, lone surrogates, the array/range/hstore/ltree/
  json-path/tsquery literal grammars, 70k strings, and seven canaries that
  create a table if they ever execute).
  - **Held:** no canary table was ever created; no payload appeared in SQL text
    except the validated `label`; every write round-trips (`NULL`, `,`, `"` in
    array elements, hostile JSON keys and patch paths).
  - **The yield:** extension-type input errors pass through as "syntax" errors
    (B388), two inputs reach Postgres unvalidated (B392), and `$savepoint` names
    past 63 bytes collide (B384).
- **Randomized concurrency** (`conc/run.ts`, `stray.ts`, `strand.ts`). 13 op
  kinds over every transaction form — callback at each isolation ± `retry`,
  serializable/repeatable-read read-modify-write with `retry`, `lock: 'update'`
  in random order (deadlocks), `ifVersion` loops in manual transactions, manual
  transactions with savepoints rolled back on purpose, the batch form, aborts
  timed inside the callback, statement/lock timeouts, concurrent `upsert`,
  connect-or-create, `createMany skipDuplicates`, repeatable-read snapshot sums
  in both forms — 100 seeds × 80–150 ops on pools of 2, 3, 6 and 20 (~13,000
  ops). Invariants: the ledger rows equal the resolved ops exactly (none from a
  rejected op), balances equal the ledger's replay, upsert tallies and created
  rows equal the resolved calls, snapshot sums are consistent, no connection is
  left in a transaction, no unhandled rejection.
  - **Held:** every invariant, every seed, every pool size. A COMMIT cancelled
    mid-commit (a deferred trigger) and a `pg_cancel_backend` storm against
    short transactions leave nothing behind.
  - **The yield:** the round's worst three. An abort's CancelRequest lands on
    the next borrower of the connection (B379); a cancel that lands on COMMIT
    strands or poisons the connection (B380); any raw error leaving
    `$transaction` becomes a `TypeError` (B381).
- **DDL under a warm app** (`ddl/run.ts`). Six workers over nine cached and
  prepared shapes, a live query, through 16 DDL steps: `int→bigint`, add column,
  numeric precision, `CREATE INDEX CONCURRENTLY`, `text→varchar`, enum
  `ADD VALUE`, rename/drop a column and back, `REPLICA IDENTITY FULL`,
  `bigint→numeric`, `→text`, `text→int`, a table swap and its publication
  re-add.
  - **Held:** reads, plain writes and `retry` transactions ride every compatible
    type change; the live query flows through every compatible change and every
    unrelated column rename/add/drop; the swap behaves as documented (silent
    until re-added; the renamed old table does not mark it); rename/drop of a
    declared column is `SchemaDriftError` naming it.
  - **The yield:** a singular mutation's re-read runs in cosmo's own transaction
    and fails raw after a type change (B383); a type change cosmo's SQL cannot
    run against is a raw `42883`, not drift (B389).
- **Sharing the database** (`share/`). Triggers writing into modelled tables,
  other tools' tables beside cosmo's, a table another consumer put in cosmo's
  publication, replication slots and walsenders taken by other consumers.
  - **Held:** trigger side effects reach live queries from every write path;
    `pull` leaves `_prisma_migrations` and `flyway_schema_history` out;
    `migrate` reconciles the publication add-only; a walsender shortage recovers
    once one frees.
  - **The yield:** slot exhaustion kills live queries for the process's life
    (B382), the fork's reconnect backoff overflows (B387), and two messages
    misdirect (B394).
- **A year compressed** (`xid/`). A throwaway server frozen and
  `pg_resetwal -x 4294966000`, then three live queries (count, filtered
  `findMany`, `_sum`) under external, client and `updateMany` writes with an xid
  burner, across the 32-bit wrap; very long durations; an exhausted sequence.
  - **Held:** 40 quiesced checks from xid 4,294,966,115 to 4,294,969,893:
    **zero** stale results — the snapshot-based mark dedup is correct across the
    epoch.
  - **The yield:** durations past 2^31 ms become 1 ms (B385); sequence
    exhaustion is worded as bad data (B394).
- **An agent writes the app** (`agent/`). Thirteen blog features written first
  in Prisma habits, then fixed only from compiler and runtime errors. Eleven
  type errors over two batches, nine naming their fix (`skip`/`take` → `page`/
  `pageSize`, `unknown query key: mode|take`, `findOne` listed for `findUnique`,
  `connect: { where }`); after them every feature ran correctly the first time.
  - **The yield:** the getting-started guide installs v0.14.0 (B390); a cursor
    that may be `undefined` errors on `where` (B386); a typo'd relation or
    column is told to re-run `generate` (B391); `set` is reported as `connect`
    (B394).
- **The suite mutated** (`mut/mutate.py`). 52 single-site mutants (flipped
  comparisons, `&&`/`||`, boolean literals, `± 1`, dropped `!`) sampled across
  `where`, `compile`, `agg`, `transaction`, `execute`, `mutate`, `decode`,
  `errors`, `matcher`, `footprint`, `payload` and `read-cache`, each run against
  its targeted e2e files and then the unit suite.
  - **Held:** 48 killed outright; of the 4 survivors, one (`execute.ts`'s
    `live: false` on a streamed read's `onQuery` event) is killed by
    `stream_test.ts`, which the sample's target list missed, and three are
    equivalent (a `reversed` flag on a `limit 1` read, a fast timestamp decoder
    whose fallback gives the same value, `columns.length >= 0` where an empty
    list can match nothing). Every non-equivalent mutant is caught: no test gap
    filed.

### B379 — an abort's CancelRequest cancels the next caller's statement on that connection

- **Where from:** the concurrency lens (`conc/run.ts`: a `savepoint` op with no
  signal failed `57014`), isolated in `conc/stray.ts`: worker loops on a pool of
  2 or 4, half the ops aborted shortly after dispatch, half innocent
  transactions with no signal and no timeout.
- **What a user hits:** a request whose client disconnects (an `AbortSignal` on
  a read, a write or a `$transaction`) can fail a _different_ request with
  `QueryCancelledError 57014 canceling statement due to user request`. Measured
  per ~1,000 innocent transactions: aborted reads 1–9 (every one of 61 seeds
  leaks at pool 4), aborted writes 3–6, aborted transactions 1–3; none at pool
  1. A `statementTimeout` never does it, nor does a `pg_cancel_backend` storm —
     only cosmo's own CancelRequest.
- **Cause:** `execute.ts#cancelStatement` fires the driver's `cancel()` and does
  not wait; the read rejects at the abort (B196) and the transaction rolls back,
  so the connection returns to the pool while the CancelRequest — a second TCP
  connection to the postmaster — is still in flight. It arrives once the backend
  runs the next borrower's statement. A cancel that reaches an idle backend is
  discarded (PostgresMain resets it before the next command), so the window is
  exactly "cancel sent, connection reused, signal not yet delivered".
  `specs/cancellation.md`'s "the CancelRequest connection is opened only while
  the query is active" is true and not enough.
- **Candidate fix:** in the driver fork: a connection with a CancelRequest in
  flight runs nothing more until that request's socket has closed (the
  postmaster has signalled the backend by then; an idle backend discards it) —
  gate `execute` on the promise `cancel()` already returns, bounded by
  `cancel_timeout`. cosmo keeps rejecting at the abort. Pin: `stray.ts`'s shape
  as an e2e (pool 2, aborted reads/writes/transactions vs innocent transactions,
  zero innocent failures over a few thousand ops), plus a unit in the fork.
- **Decided (2026-10-08):** Build, in the driver fork: a connection with a
  CancelRequest in flight dispatches nothing more until that request's socket
  has closed (the postmaster has signalled the backend by then, and an idle
  backend discards a late signal), bounded by `cancel_timeout`; past the bound
  the connection is destroyed rather than reused. cosmo keeps rejecting at the
  abort (B196). Not "destroy every connection a cancel touched": that turns
  every client disconnect into a reconnect (and a TLS handshake) on the hot
  path, while waiting for the cancel socket costs one local round trip. Ships in
  one fork release with B380 and B387.

### B380 — a cancel that lands on COMMIT strands the connection (callback, batch) or poisons the pool (manual)

- **Where from:** the concurrency lens: two `stray.ts` runs whose ops all
  settled but whose `sql.end()` never returned (the server showed one session
  `idle in transaction (aborted)`, last statement `commit`); forced with
  `conc/strand.ts` — workers running short transactions while another session
  cancels any backend whose active statement is `COMMIT`.
- **What a user hits:** a COMMIT cancelled at its start (by B379's stray cancel,
  a DBA's `pg_cancel_backend`, a pooler) fails `57014` and leaves the server
  transaction **aborted** (status `E`) instead of ended. Then:
  - callback and batch forms: the driver's `begin()` keeps the connection
    reserved for good — `ReadyForQuery` releases a reserved connection only on
    status `I`. A pool slot is lost; `$disconnect()` / `sql.end()` without a
    timeout hangs forever.
  - manual form: the connection is released into the pool still in the aborted
    transaction. Every later BEGIN on it fails raw `25P02`: one `strand.ts` run
    in six (pool 2) ended with **7,076** consecutive `25P02` failures and both
    connections `idle in transaction (aborted)`, last statement `begin` — the
    pool was unusable until restart.
- **Candidate fix:** treat a failed COMMIT/ROLLBACK as "connection state
  unknown": in the fork's `begin` scope, a COMMIT that rejects is followed by a
  best-effort ROLLBACK, and a reserved connection whose scope has ended with
  status ≠ `I` is closed rather than kept or released; in cosmo's manual form,
  `$commit`/`$rollback` failing at the command itself closes the reserved
  connection (`reserved.release()` only after a clean `I`). Pin
  deterministically: extend the e2e `faultProxy` (`tests/integration/util.ts`,
  today it only stalls) with a hook that answers the client's COMMIT itself with
  `ErrorResponse(57014)` + `ReadyForQuery('E')` while the server's session stays
  in its transaction — for all three forms, assert the next N transactions on a
  pool of 1 succeed and `end()` returns; plus a unit in the fork for
  `ReadyForQuery('E')` after a scope ended.
- **Decided (2026-10-08):** Build. A scope whose COMMIT or ROLLBACK itself
  fails, and whose last `ReadyForQuery` is not `I`, closes its connection — in
  the fork's `begin` and in cosmo's manual form — instead of keeping or
  releasing it. Closing, not a best-effort ROLLBACK: the rollback can be
  cancelled or lost too, while a closed session is rolled back by the server for
  certain, and the reconnect happens only on this rare path. The caller still
  gets the COMMIT's error, worded so it says nothing was committed (status `E`
  proves it). Pinned with the extended `faultProxy` for all three forms.

### B381 — any raw error leaving `$transaction` becomes `TypeError: Cannot assign to read only property 'stack'`

- **Where from:** the concurrency lens (`strand.ts` crashed with it), isolated
  in `conc/rawtx.ts`.
- **What a user hits:** `$transaction(async (tx) => { await tx.$execute\`select
  1/0\` })`rejects with a`TypeError`, not the`PostgresError
  22012`; the code, the
  message and the class are gone, so`catch (e) { if
  (e.code === '23505') …
  }`around raw SQL in a transaction never matches. Same for the batch form, for`retry`, and for every pass-through error (a trigger's`RAISE`, an unmapped
  SQLSTATE, B380's`25P02`).
- **Cause:** B298's `transaction.ts#withCaller` _assigns_ `error.stack`; the
  driver defines a server error's `stack` read-only (`connection.js#queryError`)
  — the case `execute.ts` already handles by redefining the property.
- **Candidate fix:** share `execute.ts`'s `defineProperty` path (leave a stack
  that is neither writable nor configurable alone). Pin: raw `$execute` errors
  through callback, batch and retry forms keep their class and code, with the
  caller frame appended.
- **Decided (2026-10-08):** Build, first: `withCaller` reuses `execute.ts`'s
  `defineProperty` path (one shared helper). A one-line fix with a large blast
  radius — every `$execute` error in a transaction is unusable today.

### B382 — replication slots exhausted by other consumers: live queries are dead for the process's life

- **Where from:** the sharing lens (`share/slots.ts`): every free slot taken by
  idle `pgoutput` slots (Debezium-style consumers), then a live query.
- **What a user hits:** the live query's setup fails with a raw
  `PostgresError all replication slots are in use` (`53400`) — not the
  actionable wording `wal_level` and the REPLICATION grant get — and is never
  retried: after a slot frees, no cosmo slot appears within 60 s, the open query
  stays stale, and a **new** `subscribe` on the same client gets the same cached
  error without trying. Only a restart recovers. A walsender shortage, by
  contrast, retries and recovers.
- **Candidate fix:** treat `53400` at slot creation like the walsender case: an
  actionable `CosmoError` (name `max_replication_slots`, list
  `pg_replication_slots`, suggest a relay or a durable slot), counted in
  `setupFailures`, and retried in the background with the stream's backoff so
  the next free slot is taken; a new `subscribe` retries rather than replaying
  the cached failure. `docs/live-queries.md` "Errors and reconnects" lists it.
- **Decided (2026-10-08):** Build. Slot exhaustion (`53400` at slot creation)
  becomes a `CosmoError` naming `max_replication_slots`, `pg_replication_slots`
  and the relay as the way to need one slot for many apps; it counts in
  `setupFailures` and is retried in the background on the stream's backoff, as a
  walsender shortage already is, and a new `subscribe` retries instead of
  replaying a cached failure. Exhaustion is transient — another consumer frees a
  slot — so it belongs with the conditions that recover, not with "a slot
  another client holds".

### B383 — a singular mutation's re-read fails raw `25P02` after an in-place column type change

- **Where from:** the DDL lens (`ddl/run.ts`: 6–12 per type-changing DDL),
  isolated in `ddl/autocommit.ts` and `ddl/delwire.ts`.
- **What a user hits:** after `ALTER COLUMN … TYPE` under a running app, a plain
  `delete` (any singular mutation whose `compiled.reread` is set) fails once per
  connection and shape with a raw `PostgresError 25P02` (cause
  `0A000 cached plan must not change result type`). The caller opened no
  transaction and has no `retry` to turn on; reads and other writes re-prepare
  transparently.
- **Cause:** `model-client.ts#ownTransaction` wraps the write and its re-read
  (`begin; with … delete …; select …; commit`), and the driver can only re-run a
  stale prepared statement outside a transaction (`transactions.md` "Retry").
- **Candidate fix:** `ownTransaction` retries once when the failure is the
  stale-plan predicate `retry`'s default already has (nothing ran, the plan is
  gone after the rollback); chunked `createMany` shares it. Pin: warm a delete
  (and a chunked createMany), `ALTER COLUMN … TYPE`, run it again — resolves.
- **Decided (2026-10-08):** Build: `ownTransaction` retries once on the
  stale-plan predicate the `retry` knob's default already uses (nothing ran; the
  stale plan is gone after the rollback), shared by the re-read mutations and
  chunked `createMany`. Not "run the re-read unprepared": that gives up prepared
  statements on every singular mutation to cover a once-per-deploy event.

### B384 — `$savepoint` names longer than 63 bytes collide

- **Where from:** the injection lens (`inj/sp.ts`).
- **What a user hits:** Postgres truncates identifiers to 63 bytes, so two
  savepoint names sharing a 63-byte prefix are one savepoint: `spA.rollback()`
  rolled back to B (the row written between A and B survived). Silent wrong
  rollback, plus a NOTICE nobody sees. A NUL in a name reaches the wire raw
  (`08P01 invalid message format`) and aborts the transaction.
- **Candidate fix:** refuse names over 63 UTF-8 bytes and names with NUL at
  intake, as `''` is (`transactions.md` "Intake"). Pin both.
- **Decided (2026-10-08):** Build: refuse names over 63 UTF-8 bytes and names
  containing NUL at intake, with the limit in the message. Not hashing long
  names: the name the user gave would no longer be the name in the SQL or the
  server's NOTICE, and nobody needs 64-byte savepoint names. Refusing narrows
  accepted input, but only input that silently rolled back to the wrong point.

### B385 — durations past 2^31 ms become 1 ms

- **Where from:** the year lens (`xid/timers.ts`).
- **What a user hits:** `queryTimeout: Number.MAX_SAFE_INTEGER` (the natural "no
  limit" spelling once `Infinity` is refused) or 30 days passes validation, then
  every query fails at once with a false `QueryTimeoutError` ("never started: it
  waited queryTimeout (9007199254740991 ms) for a connection (pool … busy 0,
  idle 0, waiting 0)") and a `TimeoutOverflowWarning`; `retry.delay` of 30 days
  retries immediately.
- **Candidate fix:** every ms knob that reaches `setTimeout` (`queryTimeout`,
  `retry.delay` and its function's result, `subscribe.throttle`, relay
  `stallTimeout`, …) is refused above 2,147,483,647 at intake with a message
  that names the bound; `docs/compatibility.md`'s options section states it.
- **Decided (2026-10-08):** Build: every millisecond knob that reaches
  `setTimeout` (`queryTimeout`, `retry.delay` and its function's result,
  `subscribe.throttle`, relay `stallTimeout`, any other a grep finds) is refused
  above 2,147,483,647 at intake; the message says to leave the option out for no
  limit. Not clamping or chaining timers: "no limit" already has a spelling
  (omit it), and a silent clamp is another number that is not the one written.

### B386 — a cursor that may be `undefined` errors on `where`

- **Where from:** the agent lens (`agent/app2.ts`, `agent/tprobe.ts`).
- **What a user hits:** the common "first page has no cursor" shape —
  `findMany({ where, orderBy, take, ...(c ? { cursor: { id: c }, skip: 1 } : {}) })`
  or `cursor: c === undefined ? undefined : { id: c }` — fails with "Types of
  property 'where' are incompatible. Type '{ postId: number }' is not assignable
  to type 'undefined'": it blames `where` and never mentions `cursor` or `take`.
  Without the spread, `take` alone gets the good
  `'take needs a cursor; offset pages are page / pageSize'`.
- **Candidate fix:** make the cursor branch's blocking markers carry a message
  for an optional/undefined `cursor` (or let `cursor: undefined` fall to the
  offset branch's `take` marker); pin the two shapes' error text in
  `tests/type-tests.ts`'s message checks; `docs/querying.md`'s cursor section
  shows the two-call first-page pattern next to it.
- **Decided (2026-10-08):** Build: the offset branch of the pagination union
  admits `cursor?: undefined`, so a maybe-undefined cursor beside `take`
  resolves to the offset branch and the error lands on `take` with its existing
  marker ('take needs a cursor; offset pages are page / pageSize'). Pin both
  shapes' text in `tests/type-tests.ts`, run `bench:types`, and show the
  two-call first-page pattern beside it in `docs/querying.md`.

### B387 — the fork's reconnect backoff overflows after 25 attempts

- **Where from:** the sharing lens (a `TimeoutNegativeWarning` in
  `share/senders.ts`), read in `../postgres/src/subscribe.js`.
- **What a user hits:** `Math.min(1000, 50 << attempt)` is negative for attempts
  26, 27 and 30 and 0 for 31 (then the cycle restarts at 50 ms), so a stream
  outage longer than ~25 s retries four times at once in every 32 attempts and
  prints `TimeoutNegativeWarning`. cosmo's `relay.ts` already bounds the same
  shift.
- **Candidate fix:** bound the shift in the fork (`Math.min(attempt, 5)`), tag a
  fork release, move the pin.
- **Decided (2026-10-08):** Build: bound the shift in the fork
  (`Math.min(attempt, 5)`), in the same fork release as B379/B380.

### B388 — extension-type input errors pass through as "syntax" errors

- **Where from:** the injection lens.
- **What a user hits:** a bad `ltree` or `hstore` value from a request fails
  with a raw `PostgresError 42601` ("ltree syntax error at character 1", "syntax
  error in hstore") or `42622` ("label string is too long"), where every other
  bad value (`uuid`, `inet`, `numeric`, enum, interval) is a mapped `DataError`.
  `errors.md` documents 42601 as passing through as _syntax_ — an app that pages
  on it as "cosmo emitted bad SQL" pages on user input.
- **Candidate fix:** every statement cosmo compiles is syntactically valid (the
  argument behind the 42703/42P01 exception), so a 42601/42622 on one comes from
  a value's input function: map them to `DataError` there (pass-through for
  `$execute` unchanged).
- **Decided (2026-10-08):** Build: on a statement cosmo compiled, `42601` /
  `42622` **without a `position`** map to `DataError` — a syntax error in
  cosmo's own SQL text carries the statement position, an error raised by a
  parameter's input function does not, so a genuine cosmo bug still passes
  through. The builder verifies that `position` rule on Postgres 13 and 18
  before relying on it. `$execute` is unchanged. `errors.md`'s pass-through list
  says so.

### B389 — a type change cosmo's SQL cannot run against is a raw `42883`, not drift

- **Where from:** the DDL lens (`qty int → text`).
- **What a user hits:** every query on the model fails with raw
  `42883 operator does not exist: text > numeric`,
  `function sum(text) does not
  exist`, or
  `42804 UNION types text and integer cannot be matched`, and the live query's
  `error` is the same — while a renamed or dropped column gets
  `SchemaDriftError` naming the column and the fix.
- **Candidate fix:** on a compiled statement, a 42883/42804 means a column's
  type drifted from the artifact (every operator cosmo emits is valid for the
  artifact's types): map to `SchemaDriftError` ("the database's type for
  item.qty no longer matches the artifact — re-run pull + generate"), naming the
  column when the message allows; pass-through for `$execute`.
- **Decided (2026-10-08):** Build, confirmed rather than guessed: on a compiled
  statement's `42883` / `42804`, cosmo looks the model's columns up in the
  catalog (`format_type`, error path only) and, when a column's type differs
  from the artifact's `pgType`, throws `SchemaDriftError` naming the column and
  both types; when none differs the error passes through unchanged. Mapping
  every `42883` to drift would blame the schema for cosmo's own bugs (B374 was
  one). The live query's `error` gets the same class.

### B390 — the getting-started guide installs v0.14.0

- **Where from:** the agent lens.
- **What a user hits:** `docs/getting-started.md` says
  `pnpm add 'cosmo@github:ibrahimthecosmic/cosmo#v0.14.0'` — two releases behind
  (README, examples and CHANGELOG are at v0.16.0), so a newcomer builds on an
  old version and then reads docs for features it lacks.
- **Candidate fix:** bump it, add it to `plans/implementation-state.md`'s
  release ritual (step 4, with the examples' re-pin), and have a unit test hold
  every install line in `docs/` and the README to `package.json#version`'s
  release.
- **Decided (2026-10-08):** Build: bump the line, add `docs/` install lines to
  the release ritual's step 4, and a unit test that holds every install line in
  `docs/` and the README to the newest released version in `CHANGELOG.md` (not
  `package.json`, which is `-dev` between releases).

### B391 — a typo'd relation or column is told to re-run `generate`

- **Where from:** the agent and injection lenses.
- **What a user hits:** at runtime (a JS caller, a cast, a pre-built object),
  `include: { Tags: true }` on a model whose through relation pull named
  `TagsViaPostTag` fails "unknown relation post.Tags — if the table has it, the
  metadata artifact is behind: re-run `cosmo generate`"; a misspelt column
  likewise. The likeliest cause, a wrong name, gets no did-you-mean and no list.
- **Candidate fix:** add the closest known names (the did-you-mean the options
  intake already has) and keep the drift advice as the second sentence.
- **Decided (2026-10-08):** Build: the unknown-relation and unknown-column
  refusals lead with the closest names (the did-you-mean the options intake has)
  and the model's relation list when short; the drift advice stays, second.

### B392 — range `bounds` reach Postgres unvalidated

- **Where from:** the injection lens.
- **What a user hits:** `{ lower: 1, upper: 5, bounds: "'" }` is spliced into
  the literal and fails as
  `DataError … malformed range literal: "'"1","5"undefined"` — a JS `undefined`
  leaking into the message — where every other range shape error is a
  `CosmoError` naming the path.
- **Candidate fix:** refuse anything but `[]`, `[)`, `(]`, `()` at intake.
- **Decided (2026-10-08):** Build: refuse anything but `[]`, `[)`, `(]`, `()` at
  intake, naming the path.

### B393 — four aggregate intake gaps

- **Where from:** the aggregates lens (`agg/edges.ts`).
- **What a user hits:** (1) `groupBy({ by: [] })` from a JS caller fails "cosmo:
  internal: joinFragments over an empty list"; (2) `_avg: { score:
  false }`
  computes `avg(score)` — the types allow only `true`, the runtime reads any
  value as picked (`_count`, `_sum`, `_min`, `_max` too); (3) an unknown block
  in `having` (`_median`) is worded "is not one of the grouped columns"; (4)
  `having: { _count: { _all: { isNull: true } } }` is accepted by the types and
  compiles a constant.
- **Candidate fix:** refuse empty `by`, non-`true` picker values and unknown
  `having` blocks at intake with their own wording; drop `isNull` from the
  `_count` having operators.
- **Decided (2026-10-08):** Build all four: refuse an empty `by`; refuse picker
  values other than `true` (the types allow only `true`, and before 1.0 the
  narrow surface is the one to freeze — admitting `false` later is additive,
  retracting it would break); give an unknown `having` block its own wording;
  drop `isNull` from the `_count` having operators (a count is never NULL — the
  type change removes a spelling that could only compile a constant).

### B394 — four messages that misdirect

- **Where from:** the sharing, year and agent lenses.
- **What a user hits:** (1) sequence exhaustion
  (`2200H nextval: reached
  maximum value`) is `DataError` "invalid data for
  Postgres" — the data is fine, the id space is gone (say so: widen to
  `bigint`); (2) a walsender shortage surfaces first as a raw
  `PostgresError 53300`, then as the CosmoError "replication stream lost"; (3) a
  through-relation `set` naming a missing row says "`connect` on
  post.TagsViaPostTag matched no row"; (4) `subscription-setup` dropping a table
  a non-cosmo consumer put in the publication advises "give each app a `project`
  in cosmo.json", which only helps cosmo apps (a publication of their own, or
  `--add-only`, is the fix).
- **Candidate fix:** reword each; pin the four messages.
- **Decided (2026-10-08):** Build all four rewordings: sequence exhaustion keeps
  `DataError` (no new class) but says the id space is exhausted and to widen to
  `bigint`; the raw `53300` stops reaching the `error` event so only the
  "replication stream lost" `CosmoError` does; a through-relation `set` names
  `set`; the setup advice adds "or give the other consumer its own publication
  (`--add-only` keeps tables you added)".
