# Backlog — landed and closed items

Every backlog item that has landed or been closed, word for word as it stood at
the close: what a user hit, the fix, and what the build found. The B-numbers in
code comments, specs and the changelog point here — `grep -n '### B82'` finds
one. Newest round first; `plans/backlog.md` holds the open items, and an item
moves here when it lands.

Entries are dated records. Where one disagrees with a spec, the spec is the
current contract.

## Randomized aggregates, injection fuzz, randomized concurrency, DDL under a warm app, sharing the database, a year compressed, an agent writes the app, the suite mutated (assessment 2026-10-08, twenty-third round; landed 2026-10-08)

Eight lenses no round had run, inline, Postgres 18 (`cosmo-postgis`, 5433) as
the referee, plus a throwaway `postgres:18` on 5437 for the xid lens. Probes
were in `probe/round23/` (git-excluded, dropped after the build); scratch
databases `cosmo_probe_{agg,inj,conc,ddl,share,agent}` and `xid` on the
throwaway server.

**Landed 2026-10-08**, in the decided order, with two driver fork releases
rather than one: v3.8.16 (B379, B380, B387) and v3.8.17 (B382, whose fix turned
out to need the fork too).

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

### B379 — an abort's CancelRequest cancels the next caller's statement on that connection (landed 2026-10-08)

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

- **Landed:** in the driver fork, v3.8.16 (`7a58f4b`, tagged and pushed).
  `connection.js#cancelling` sends the CancelRequest and holds every statement
  the connection is asked to send (`held`) until the request's socket closes,
  then flushes them; still open after `cancel_timeout`, the connection is lost.
  The pool's `cancel` and the pipelined-cancel path both go through it. The
  build found a second window the probe isolated with a debug line: the
  CancelRequest always targeted the statement it was for, but a non-cancellable
  statement (an innocent `BEGIN`) pipelined behind a running cancellable one was
  on the wire before the cancel existed — a connection running a `cancellable()`
  statement now reports itself full, never busy. `stray.ts`: 0 innocent failures
  across reads, writes and transactions, pools 2 and 4, six seeds (was 1–9 per
  thousand). Pins: two fork tests (a late CancelRequest through a socket factory
  that opens every connection after the pool's 300 ms late; a held statement
  cancelled itself), both failing without the fix; `cancel_reuse_test.ts` (pool
  2, 3,000 ops, aborted reads / writes / transactions beside innocent
  transactions: zero innocent failures; it fails with `57014` on v3.8.15).

### B380 — a cancel that lands on COMMIT strands the connection (callback, batch) or poisons the pool (manual) (landed 2026-10-08)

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

- **Landed:** in the fork, v3.8.16: `begin`'s scope closes a connection still in
  a transaction when it ends (its COMMIT or ROLLBACK failed), and `release()` of
  a `reserve()`d connection whose last `ReadyForQuery` is not `I` closes it —
  which covers cosmo's manual form with no change in cosmo. Closing more often
  exposed an older fork hole: a `reserve()` waiting when a connection closed was
  shifted off the queue it is resolved from to be the reconnect's initial query,
  and never resolved (manual-form ops hung 10 s in `strand.ts`); fixed in the
  same release. cosmo: `transaction.ts#transactionLost` words a cancelled COMMIT
  as `QueryCancelledError` "COMMIT was cancelled — … — nothing in the
  transaction was committed". Pins: fork tests (the COMMIT swapped on the wire
  for a self-cancelling statement by a rewriting socket; a reserved connection
  released inside a failed transaction; a waiting `reserve()`); e2e
  `cancel_reuse_test.ts` — `faultProxy` gained `rewrite`, and the COMMIT is
  replaced by `select pg_cancel_backend(pg_backend_pid())`, a real `57014` and
  status `E` (deterministic: 20/20), for all three forms: the pool of one serves
  five more callback and manual transactions, the insert never committed,
  `end()` returns (the callback form hangs on v3.8.15). `strand.ts`, six runs
  per form: no strand, no `25P02`.

### B381 — any raw error leaving `$transaction` becomes `TypeError: Cannot assign to read only property 'stack'` (landed 2026-10-08)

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

- **Landed:** as decided: `execute.ts#appendFrames` is the one helper —
  `appendCaller` and `transaction.ts#withCaller` both redefine the stack. Pin:
  `transaction_test.ts` "a raw error leaving $transaction keeps its class and
  code": `select 1/0` through the callback, `retry` and batch forms stays a
  `PostgresError` `22012` with the caller's frame.

### B382 — replication slots exhausted by other consumers: live queries are dead for the process's life (landed 2026-10-08)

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

- **Landed:** with fork v3.8.17 (`834ada8`, tagged and pushed — a second fork
  release, asked for during the build): a failed `subscribe()` no longer caches
  its rejection as the stream nor leaves its subscriber registered; one that
  arrives while a lost replication connection is being re-established joins that
  attempt (`establishing`), and the re-establish loop stops once a `subscribe()`
  brought a stream up. The fork used to retry a setting or grant refusal for the
  retained subscriber; with `subscribe()` atomic, cosmo drives every retry:
  `live.ts#startTransport` resets the transport on any start failure, and a
  transient one (`transientSetup`: `53400` → a `CosmoError` naming
  `max_replication_slots`, `pg_replication_slots` and the relay; `53300` or a
  lost connection → "replication stream lost") or a setup refusal schedules a
  background start on the stream's backoff (`scheduleRestart`), dropped by
  `stop()` or when no live query is left. A refusal is said and counted once,
  and a registration made while the retry waits hears it a microtask later.
  Pins: `live_setup_test.ts` (every slot filled; the message; a client whose
  only live query is gone stops asking; background starts counted; a freed slot
  streams a write), a unit for `transientSetup`, the B153 grant step unchanged;
  a fork test (slots exhausted → `53400` → a slot frees → the next `subscribe()`
  succeeds; it replays `53400` without the fix).

### B383 — a singular mutation's re-read fails raw `25P02` after an in-place column type change (landed 2026-10-08)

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

- **Landed:** `model-client.ts#ownTransaction` runs again on
  `transaction.ts#staleCachedPlan` — up to three more times, not once: the build
  found that a write and its re-read are two prepared statements and each
  attempt drops only the plan it failed on, so a single retry still failed
  (`ddl/autocommit.ts`). Pins: `fk_actions_test.ts` (a cascading delete with an
  include warmed on one connection, `title` altered to `varchar`, the delete and
  its re-read resolve; it fails `25P02` without the fix) and a unit in
  `execute_test.ts` (two stale attempts → three calls; always stale → four, then
  the mapped error; any other failure once). A chunked `createMany` does not
  project the altered column in any fixture shape tried, so it rides the shared
  helper's unit pin.

### B384 — `$savepoint` names longer than 63 bytes collide (landed 2026-10-08)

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

- **Landed:** as decided, in `$savepoint`'s intake; the message names the byte
  count. Unit pins: 64 bytes (`é` last) refused, 63 accepted, NUL refused.

### B385 — durations past 2^31 ms become 1 ms (landed 2026-10-08)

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

- **Landed:** `runtime/timers.ts#MAX_TIMER_MS` and the one wording
  (`TIMER_BOUND`). Bounded: the options kind `ms` (`subscribe.throttle`,
  `publicationCheck`, `connection.cooldown`, `lsnTimeout`); `queryTimeout` gets
  its own kind with "leave it out for no limit"; `retry.delay` and its
  function's answer (`boundedDelay`, checked when asked); a per-query
  `subscribe.throttle` — not checked at all before, `'100'` reached the timer —
  and `every`; the `$disconnect` timeout; the relay's duration flags (`msFlag`)
  and `cosmo.json` keys, `failbackAfter` included. Not bounded:
  `statementTimeout` / `lockTimeout` (a `SET LOCAL`, Postgres's own range) and
  the read cache's `ttl` (compared with a clock, no timer).
  `docs/compatibility.md` states the bound. Pins in the client-options,
  transaction and intake units, and the `clock_live`, `config` and `relay` e2e
  files.

### B386 — a cursor that may be `undefined` errors on `where` (landed 2026-10-08)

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

- **Landed:** the decided outcome by another route: an offset arm admitting
  `cursor?: undefined` cannot take a `{ id } | undefined` cursor (no arm takes a
  property's union). `FindManyArgs` gained a third arm — the cursor mode with an
  optional, maybe-undefined cursor (`CursorPaging`, the mode minus its cursor) —
  so both shapes match it and `CursorlessPaging` lands the existing `take`
  marker; the arm keeps the mode's rules (a required `orderBy` without `$sql`,
  no `page`), pinned. Pins: `type-tests.ts`, `type_text_test.ts` (both
  messages), `docs/querying.md`'s two-call snippet. `bench:types`: +0.1K
  instantiations a step, every ceiling held.

### B387 — the fork's reconnect backoff overflows after 25 attempts (landed 2026-10-08)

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

- **Landed:** fork v3.8.16, `subscribe.js#reconnectDelay`; a fork test holds the
  ceiling over 64 attempts.

### B388 — extension-type input errors pass through as "syntax" errors (landed 2026-10-08)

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

- **Landed:** as decided. The `position` rule was verified on 13.23 and 18.6
  before relying on it: `ltree`, `lquery`, `hstore` and `tsquery` input errors
  carry none, a syntax error in the text carries one. On 13 a bad `hstore`
  raises `XX000`, which still passes through. Pins: a unit in `errors_test.ts`
  and `scalars_test.ts` (an `ltree` of `['docs', '']` is a `DataError` `42601`).

### B389 — a type change cosmo's SQL cannot run against is a raw `42883`, not drift (landed 2026-10-08)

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

- **Landed:** `errors.ts#typeDrift`, called from `execute.ts#runStatement`
  through `core.catalog` (the client's pool, on every core). The build found a
  deadlock the decision did not foresee: inside a transaction the catalog read
  waited for a connection the failed transaction held — a pool of one hung, and
  a pool held entirely by transactions that hit the change would too. The read
  now runs only while `catalog.stats().idle > 0` (it takes that connection
  synchronously) and passes the error through otherwise; batch-adopted queries
  run on the root core, so "inside a transaction" could not be read off the
  core. It compares `format_type` with `pgType` and `cast` over the op's model
  and its relations' targets. A stream's fetch keeps the raw error. Pins:
  `errors_test.ts` e2e (`sum(text)`; an `increment` in a transaction on a pool
  of three; a pool of one passing raw; a live aggregate's `error`; a `$sql`
  calling a missing function passing raw) and a unit (the `cast` spelling, a
  failed read, nothing idle, an unknown model, another code).

### B390 — the getting-started guide installs v0.14.0 (landed 2026-10-08)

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

- **Landed:** as decided; `artifact_format_test.ts` holds every `cosmo#v…` line
  in the README and `docs/` to the newest `## vX.Y.Z —` heading. The release
  ritual moves them in step 3, the release commit itself: the test reads the
  changelog, which that commit changes.

### B391 — a typo'd relation or column is told to re-run `generate` (landed 2026-10-08)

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

- **Landed:** `schema.ts#unknownTail` — the did-you-mean when a typo away;
  otherwise the names that contain it (or that it contains) and the model's
  names when twelve or fewer, then the stale-artifact advice. Unit pins.

### B392 — range `bounds` reach Postgres unvalidated (landed 2026-10-08)

- **Where from:** the injection lens.
- **What a user hits:** `{ lower: 1, upper: 5, bounds: "'" }` is spliced into
  the literal and fails as
  `DataError … malformed range literal: "'"1","5"undefined"` — a JS `undefined`
  leaking into the message — where every other range shape error is a
  `CosmoError` naming the path.
- **Candidate fix:** refuse anything but `[]`, `[)`, `(]`, `()` at intake.
- **Decided (2026-10-08):** Build: refuse anything but `[]`, `[)`, `(]`, `()` at
  intake, naming the path.

- **Landed:** as decided, in `where.ts#rangeLiteral`, the one path filters and
  payloads share. Unit pins (a write and a filter).

### B393 — four aggregate intake gaps (landed 2026-10-08)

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

- **Landed:** as decided in `agg.ts` (`groupedColumns`, `aggEntries`,
  `notABlock`, `countIsNull` through `NOT` / `AND` / `OR`); the types' count
  operators are `CountOperators` / `HavingCountOps` in `inputs.ts`. Pins: a unit
  in `agg_test.ts`, `type-tests.ts`.

### B394 — four messages that misdirect (landed 2026-10-08)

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
- **Landed:** (1) `mapError`'s `2200H` case; (2) through B382's
  `transientSetup`; (3) a connect check carries `op: 'set'` from the through
  relation's `set` (`resolveConnect`, `addCheck`) and `checkError` names it; (4)
  `subscription-setup`'s line. Pins: an errors unit, `write_integrity_test` for
  `set`, `shared_database_test` for the line.

## Randomized live queries, runtime error messages, a memory-starved host, every Postgres type (assessment 2026-10-08, twenty-second round; landed 2026-10-08)

Four lenses no round had run, inline, Postgres 18 (`cosmo-postgis`, 5433) as the
referee. Probes are in `probe/round22/` (git-excluded); scratch databases
`cosmo_probe_r22_{live,err,mem,big,types,wide,match}`.

**Decided 2026-10-08:** build all 14 in one pass on one branch, in this order —
the live blockers first, then error mapping, then the type surface: B365, B366,
B367, B369, B373, B374, B372, B371, B377, B370, B368, B375, B376, B378. B368 and
B370 change public types (B368 breaking for re-pulled columns), so this round
cannot ship as a 1.x patch.

- **Randomized live queries** (`live/run.ts`). A seeded generator of live-query
  shapes over seven related tables (to-one, to-many, self, many-to-many through
  a join table): `where` trees with `some`/`every`/`none`/`_count` and to-one
  filters, nested `include`/`select` with per-embed `where`/`orderBy`/
  `pageSize`/`offset`, `_count` and `_max`/`_min`/`_sum` projections, relation
  `orderBy`, offset/`count: false`/cursor pages, `distinct`, `findOne`, `count`,
  `aggregate`, `groupBy` with `having`. 60 subscriptions per seed, then 30
  rounds of 1–3 random write transactions (raw SQL through replication, client
  writes, nested creates, rolled-back transactions, primary-key changes,
  cascades) with `patch()` and page navigation mixed in. After every round each
  subscription's `current` must equal a fresh read, its replayed `delta` stream
  must equal `current`'s rows, and its last emission must be settled. A run with
  30% of subscriptions throttled to 60 s must fail (it does: 5 stale).
  - **Held:** 30 seeds on a direct slot (`DEFAULT` identity on five tables), 15
    with `FULL` identity everywhere (keyed refreshes 3–18 per seed), 10 through
    a relay — about 100,000 subscription checks, **zero** stale results, zero
    delta replays that disagree, every last emission settled. Deleting or
    re-keying a cursor's anchor row empties the window the same way a fresh read
    does.
  - **The yield:** a `patch()` that is refused still installs the refused query
    (B366). A `delta` on a projection without the key cannot be applied (B370).
- **Runtime error messages** (`err/p1.ts`). About 90 failures triggered from
  user code: every constraint kind (a partial unique index, an expression index,
  compound, primary key, `createMany`, nested, upsert; missing, referenced,
  composite and deferred foreign keys; not-null; column, named, table and domain
  checks; exclusion; trigger-raised SQLSTATEs), data errors, not-found,
  versions, every transaction failure, drift, views, pass-through, connection,
  intake refusals and options. Each was read for the model, the field, the fix,
  the call site in its stack, and whether a sentinel value leaked.
  - **Held:** every mapped class names the model, the properties and the
    constraint, and most name the fix. `TransactionAbortedError` names the
    earlier statement that aborted the transaction. A deferred FK failing at
    `COMMIT` maps with its model. Drift names the column and `pull` +
    `generate`. The connection errors name the query. No constraint message
    carries a value.
  - **The yield:** `ON DELETE RESTRICT` is unmapped (B367). Refusals and
    pass-through errors carry no caller frame (B371). A `DataError` names no
    model (B372). `subscribe` inside a transaction opens a live query anyway
    (B373). An `eq` on a type with no `=` leaks a raw `42883` (B374). Refusals
    echo the value they got, at any length (B377).
- **A memory-starved host** (`mem/`). Node 26 under `systemd-run` cgroup caps
  (`MemoryMax`, `CPUQuota`) against a 500k-row table and 1,000 boards × 50
  cards. Cosmo's array read peaks at 1.3× the raw driver (550 MB vs 415 MB for
  500k rows); `stream: true` reads all 500k in a 96 MB cap; offset pages in 160
  MB. A 500k-row `UPDATE` on a watched table leaves the live client flat (109
  MB) and refreshes within a second. 3,000 live subscriptions cost ~20 KB of
  heap each and a write touching all of them settles in 2.9 s (45 s at 10% of a
  CPU, no errors). `createMany` of 300k rows fits a 512 MB cap. An unbounded
  live `findMany` over 100k rows peaks at 1.6× the plain read (old and new
  result during a refresh). The built `dist/` adds 13 MB RSS over the bare
  driver. Everything held; the one sharp edge is `generate` on 1,000 models in a
  512 MB container (B378).
- **Every Postgres type** (`types/run.ts`, `wide/`, `match/`). One table with 87
  columns, one per type: every numeric, text, temporal, network, bit, geometric,
  range and multirange type, `oid`/`regclass`/`pg_lsn`/`int2vector`, json, xml,
  `ltree`/`hstore`/`vector`/PostGIS, an enum, a composite, domains, and 17 array
  types. Seeded rows of edge literals (NaN, ±Infinity, −0, `infinity` dates,
  microseconds, BC dates, 24:00, empty ranges, array NULLs, quoted array
  elements). Per value: the raw driver, a direct read, the same row through an
  `include`, a live query and a mutation's returned row; writing back what was
  read must store the same server text; `eq` on the read value must find the
  row. Then `orderBy`/`groupBy`/`distinct`/`_min`/`in` on every column, and a
  live-matcher matrix of 30 pairs Postgres calls equal but spells differently.
  - **Held:** the four decode paths agree on every type, apart from the
    documented `-0` through JSON. Write-back is identity everywhere except JS's
    own limits (−0, JSON numbers past 2^53, `json` text formatting). Every
    unorderable or ungroupable type is refused by name. The live matcher
    refreshes on all 30 pairs: `numeric` 1.1 vs 1.10, `-0`, `char(n)` padding,
    `yes` for true, `Jan 1 2026`, `+05:30` instants, `24:00`, `timetz`
    spellings, uuid case and braces, `interval` 1 day vs 24:00, citext.
  - **The yield:** a model read with more than 50 columns cannot be included or
    subscribed live at all (B365). Arrays of enums, dates, numerics and nine
    more element types are text in and out (B368). A domain over an array cannot
    be written (B369). Opaque `inet` gains a netmask (B375). `int[][]` is typed
    flat (B376).

### B365 — a model read with more than 50 columns cannot be included or subscribed live (landed 2026-10-08)

- **Where from:** the types lens (`types/run.ts`, every row), isolated in
  `wide/p.ts` on a 61-column table.
- **What a user hits:** a table with more than 50 columns — common in real
  schemas (round 19's GitLab dump has hundreds) — reads fine directly, but every
  live query on it (`findOne`, `findMany`, any surface, default projection)
  fails with a raw `PostgresError 54023`, "cannot pass more than 100 arguments
  to a function". So does a to-one `include` of it from another model, and any
  `select` naming 51+ columns there. Measured: `select` of 50 columns works, 51
  fails. Direct reads, mutations' returned rows, the to-many embed and
  `stream: true` all work, so the failure appears only once an app goes live or
  adds the include.
- **Cause:** the JSON row is built with one `jsonb_build_object(k1, v1, …)`, two
  arguments per column, and Postgres caps a function call at 100
  (`FUNC_MAX_ARGS`).
- **Candidate fix:** build rows wider than 50 keys as
  `jsonb_build_object(…50 pairs…) || jsonb_build_object(…)` (every site that
  builds a row object: the to-one lateral, the live row shape, anything else a
  grep finds); pin a 120-column model through include, live (every surface),
  keyed refresh and delta in e2e.
- **Decided (2026-10-08):** Build. Chunk every row-object build site into
  `jsonb_build_object(≤50 pairs) || …` (grep every `jsonb_build_object` /
  `json_build_object` emitter: to-one lateral, live row shape, keyed refresh,
  delta, mutation return). Pin a 120-column model through include, every live
  surface, keyed refresh and delta. First in the build: it blocks live queries
  outright on real schemas.
- **Landed:** as decided. `context.ts#jsonObject` is the one row-object builder:
  up to 50 pairs it is one `jsonb_build_object`, past that
  `(jsonb_build_object(…50…) || jsonb_build_object(…))`, the same object. The
  to-one lateral, the live row shape and the `_count` projection (whose own copy
  of the helper was folded in) all build through it, so keyed refreshes, deltas
  and mutation returns inherit it. Pins: a unit SQL pin on the chunking
  (`tests/unit/where_test.ts`), and a 120-column model in the new
  `tests/integration/column_types_test.ts` read directly, through a to-one
  include (whole and with 119 columns selected), the to-many side, live
  `findOne` / offset page / cursor page / a live include of it, then a write: a
  keyed refresh and a delta's `changed` row, with no `error` on any.

### B366 — a refused `patch()` installs the refused query; the live query fails every refresh after (landed 2026-10-08)

- **Where from:** the live lens: 1–3 stale subscriptions in 13 of the first 30
  seeds, every one with an `error` and a refused patch. Isolated in
  `live/patchfail.ts`.
- **What a user hits:** `sub.patch(q)` with a query the runtime refuses (an
  unknown column, `in: 3`, a cursor surface patched without `orderBy`) throws,
  as documented. But the subscription now holds the refused query: every refresh
  recompiles it and emits the same `error` with backoff, and `current` never
  moves again — on cursor, offset and `findOne` surfaces alike. An app that
  catches the throw, as it should, keeps a subscription that is silently dead.
- **Cause:** `move()` assigns `this.query` and leaves the share group before
  `buildTables()` compiles the new query (`src/client/subscription.ts`).
- **Candidate fix:** compile (and validate) the patched query fully before
  touching any state, so a refused patch throws and leaves the subscription on
  its old query, still refreshing. Check page navigation (`jump`, `next`/`prev`
  on cursor surfaces) for the same order. Pin: refused patch → write → the old
  query's fresh data arrives, with no `error`.
- **Decided (2026-10-08):** Build. `patch()` and navigation compile + validate
  the new query into locals first and only then swap state; a refusal throws and
  the subscription keeps refreshing its old query. Pin it on offset, cursor and
  `findOne` surfaces, plus `jump()` to an invalid page.
- **Landed:** as decided. `subscription.ts#move` assigns the new query only for
  the compile (`buildTables()`), restores the old one if it throws, and only
  then sends the `patch` event and swaps `tables`; kind-specific state that
  followed a move (an offset page's `page`) moved into a `moved()` hook that
  runs after acceptance, so `jump` / `next` / `prev` take the same path. Pin
  (`tests/integration/live_test.ts`): a refused patch on offset, cursor and
  `findOne` surfaces throws, emits no `patch`, and a write afterwards reaches
  each with fresh data and no `error`; `jump(0)` throws the same way.

### B367 — `ON DELETE RESTRICT` (SQLSTATE 23001) passes through unmapped (landed 2026-10-08)

- **Where from:** the errors lens (`err/p1.ts` "fk/composite referenced";
  single-column confirmed in `err/p2.ts`).
- **What a user hits:** deleting a row still referenced through a foreign key
  declared `ON DELETE RESTRICT` gets a raw `PostgresError` with code `23001`,
  not a `ForeignKeyError { kind: 'referenced' }`. There's no model, no relation,
  and no caller frame in its stack. `NO ACTION` (the default) maps fine.
  `RESTRICT` is what Prisma emits for every required relation, so every schema
  migrated from Prisma hits it (and `docs/from-prisma.md` sends those users
  here).
- **Candidate fix:** map `23001` like `23503`'s referenced case (the message
  names the constraint and the child table the same way); add it to
  `specs/errors.md` and the class table in `docs/errors.md`; pin single and
  composite.
- **Decided (2026-10-08):** Build. `23001` maps to
  `ForeignKeyError { kind: 'referenced' }`, exactly like `23503`'s referenced
  case; documented in both errors files; pinned single and composite.
- **Landed:** as decided. `errors.ts#mapError` treats `23001` as the referenced
  direction of `23503` (same detail parsing, same message, same
  `ForeignKeyError { kind: 'referenced' }`). `specs/errors.md` and the class
  table in `docs/errors.md` list it. Pins: a unit mapping test, a single-column
  `ON DELETE RESTRICT` step in `tests/integration/errors_test.ts`, a composite
  key in `column_types_test.ts`.

### B368 — arrays of enums, dates, timestamps, numerics and nine more element types are text in and out (landed 2026-10-08)

- **Where from:** the types lens (`types/run.ts` carriers; writes in
  `types/c.ts`).
- **What a user hits:** `pull` emits `ScalarList` only for text, varchar, char,
  the integers, the floats, bool and uuid elements
  (`src/cli/pgtypes.ts#ARRAY_ELEMENTS`); every other `elem[]` is `Opaque`.
  `color[]`, `date[]`, `timestamptz[]`, `numeric[]`, `jsonb[]`, `bytea[]`,
  `interval[]`, `inet[]`, `citext[]`, a composite's array, a domain's array and
  a range's array are `Opaque<'color[]'>`. They read as the Postgres array
  literal (`"{red,NULL}"`, `"{\"2026-01-01 00:00:00.123456+00\",infinity}"`),
  and a write must be a hand-quoted literal (`aEnum: ['red']` is refused,
  `'{red}'` works). The raw driver parses all of them into arrays. Enum lists
  especially are an everyday column (Prisma has them as `Color[]`).
- **Candidate fix (contract decision):** grow `ScalarList` to the element
  families cosmo already decodes. An enum array is `ScalarList<Color>`, with
  enum-typed `has`/`contains` filters. `date[]`/`timestamptz[]` give `Date[]`
  under the same decode rules (infinity, microseconds, naive). `numeric[]` gives
  `string[]` (Decimal). `jsonb[]` gives parsed values. `bytea[]` gives
  `Uint8Array[]`. `interval[]`/`inet[]`/`citext[]` give `string[]`. Composite,
  domain and range arrays stay `Opaque` or get decoded per element. Writes
  serialize element-wise. Pinned against the raw driver. The alternative is to
  keep `Opaque` but decode its arrays to `string[]` of element text.
- **Decided (2026-10-08):** Grow `ScalarList` (not Opaque → `string[]`).
  Elements: enum (`ScalarList<Color>`, enum-typed operators),
  `date`/`timestamptz`/`timestamp` (`Date[]` under the same infinity /
  microsecond / naive rules as the scalar), `numeric` (`string[]`, the Decimal
  carrier), `jsonb`/`json` (parsed values), `bytea` (`Uint8Array[]`),
  `interval`/`time`/`timetz`/`inet`/`cidr`/`citext`/`macaddr` (`string[]`), and
  a domain array resolves to its base element (`posint[]` → `number[]`).
  Composite, range and geometric arrays stay `Opaque`. Writes serialize
  element-wise; reads go through the four decode paths (direct, include, live,
  mutation) and are pinned against the raw driver with the round's edge values.
  A re-pull changes these columns' types: an upgrading note in `CHANGELOG.md`.
- **Landed:** as decided. `pgtypes.ts` maps a list element as the scalar it is
  (`listElement`: an enum by name, a domain through its base) and keeps a list
  when the element family is one `LIST_ELEMENTS` carries (string, uuid, number,
  bigint, boolean, date, decimal, bytes, json, interval, time) or a text-only
  type (`inet`, `cidr`, `macaddr`, `macaddr8`, `citext`); composite, range and
  geometric arrays stay `Opaque`. `ScalarList`'s bound is now
  `JsonPure | Date | Uint8Array`, `Unwrap` unwraps a list element by element (an
  enum list is a union of tagged members), and `ScalarKey` joins lists by the
  bare `ScalarListTag`. Reads: `decimal` lists ride as `text[]`, `bytea` lists
  as base64 per element, dates through the scalar's rules. Writes and `push`
  serialize element-wise through `payload.ts#listLiteral` (a JSON element is its
  document text; an array there is one document, not a dimension), and filters
  bind the same literal. Pins: `column_types_test.ts` (every family read on the
  four decode paths and against the raw driver with the round's edge values,
  written back, filtered; a JSON-transport step), older pins in `scalars_test`,
  `read_test`, `mutation_test` and `shapes_test` moved to the new types, type
  pins in `tests/type-tests.ts`. `CHANGELOG.md`'s upgrading note names the
  re-pull.
- **Found on the way:** `generate --classes` crashed on an enum list, and the
  artifact left out an enum used only by a list (`extract.ts` and `classes.ts`
  now take a list's element family); `schema.ts`'s intake checks an enum list's
  enum exists.

### B369 — a domain over an array is typed and read as a list, but every write is refused (landed 2026-10-08)

- **Where from:** the types lens (`types/run.ts` "roundtrip-throws c_ilist";
  `types/c.ts`).
- **What a user hits:** `create domain intlist as int[]`; `pull` emits
  `ScalarList<number>`, and reads return `[1, 2]`. But `create`/`update` with
  `[1, 2]` — which the types accept — throws "a `intlist` column takes a single
  value, got an array — it would be stringified into the column". The payload
  check reads the column's declared type (the domain), not its base type.
- **Candidate fix:** resolve a domain to its base type in the write-side family
  check (the read side and the type layer already do); pin create, update and
  `push` on a domain-over-array column.
- **Decided (2026-10-08):** Build. The write-side family check resolves a domain
  to its base type, as the read side and types already do; pin create, update
  and `push`.
- **Landed:** as decided. `payload.ts` takes a column as a list when its family
  is `scalarList:*` or its resolved type (`typesOf`, which sees through a
  domain) is an array, and casts a domain-over-array's elements to the base's
  element type. Pin: create, update and `push` on a domain over `int[]` in
  `column_types_test.ts`.

### B370 — a `delta` on a projection without the key cannot be applied (landed 2026-10-08)

- **Where from:** the live lens (`live/run.ts` skips such subscriptions;
  isolated in `err/delta.ts`).
- **What a user hits:** `docs/live-queries.md` says `removed` carries primary
  keys "even when your projection leaves it out", and that applying a delta
  keeps a copy correct. With `select: { name: true }`, `added` and `changed`
  carry rows without the key. Two identical rows are added; then
  `removed: [{ id: 3 }]` and `changed: [{ name: 'renamed' }]` arrive, and the
  consumer cannot tell which of its two copies either refers to.
- **Candidate fix (contract decision):** give every `added`/`changed` entry its
  key. Either always include the key columns in delta rows (they're typed as the
  projection, so this widens the row), or keep the rows and add parallel
  `addedKeys`/`changedKeys`, or make each entry `{ key, row }` (breaking for the
  documented shape). Or document that a delta needs the key in the projection
  and refuse a `delta` listener on a key-less projection.
- **Decided (2026-10-08):** Delta rows carry the key: every `added`/`changed`
  row includes the primary-key columns even when the projection leaves them out,
  and the type says so (`Row & PrimaryKey<M>`, the shape `removed` already
  uses). Additive, no index coupling, and a consumer applies a delta with
  `map.set(row.id, row)`. Measure `bench:types` (the delta event type grows).
  `data` rows stay exactly the projection.
- **Landed:** as decided. `subscription.ts`'s delta builder spreads the row's
  key under an `added` / `changed` entry when the projection left the key out
  (`data` is untouched); `results.ts` types the entries `KeyedRow<Row, Key>`.
  `docs/live-queries.md` and `specs/subscriptions.md` say so. Pins:
  `tests/integration/delta_test.ts` (two identical projected rows enter under
  their own keys, and a change names the one it changed) and
  `tests/type-tests.ts`. `bench:types` stayed flat.

### B371 — refusals and pass-through errors carry no caller frame in their stack (landed 2026-10-08)

- **Where from:** the errors lens: `site: NONE` across `err/p1.ts`.
- **What a user hits:** a mapped database error (unique, FK, drift, …) has the
  awaiting user frame in its stack (`at async handler (routes.ts:42)`), because
  it is built inside the awaited statement. Three kinds don't. Every intake
  refusal (`invalid-query`: unknown column, bad operator, a cursor without
  `orderBy`, an Invalid Date, …) is thrown from the thenable's `then`, so its
  stack is cosmo-internal only. Every driver pass-through (`P0001` from a
  trigger, `42883`, `42501`, `3D000`, `28P01`) keeps the driver's socket frames.
  And `QueryTimeoutError` is built in a timer. An error tracker groups all of
  them by cosmo's internal frame or the driver's, and the user cannot find the
  call. A trigger's `RAISE EXCEPTION` is the usual way business rules reach an
  app. A pass-through also names no model or verb.
- **Candidate fix:** run intake inside the same awaited path the statement runs
  in, so the async stack reaches the caller. Rethrow pass-throughs and timeouts
  from inside that await: the same object, with the caller's frames appended
  (the `transaction.ts` splice is the precedent), plus `model`/`verb` as
  properties. The driver's shape stays (`name`, `code`, fields), which is the
  pass-through contract. Live `error` events could carry the `subscribe` call
  site the same way. Measure the cost on the hot path (round 15's harness)
  before keeping any per-call capture.
- **Decided (2026-10-08):** Build, error path only — no per-call capture. (a)
  Intake runs inside the async function that awaits the statement, so V8's async
  stack trace reaches the caller for free. (b) A pass-through error gets the
  caller's frames appended in `runStatement`'s catch (an
  `Error.captureStackTrace` taken there includes the async frames; cost only on
  failure), plus `model`/`verb` properties; class, `name`, `code` and fields
  stay the driver's. (c) `QueryTimeoutError` is built in the awaiting function,
  not the timer. Live `error` events stay as they are. Verify (a) on the
  round-15 hot-path harness: no regression is allowed.
- **Landed:** as decided, error path only. (a) A refusal is raised while the
  query compiles inside the first `then`; `query-promise.ts#dispatch` catches it
  (and any rejection) with a `catch` reaction, `atCaller`, that awaits twice and
  appends the caller's frames to a `CosmoError`'s stack — an async wrapper
  around every dispatch was tried first and cost a hot read-cache hit 11 %. (b)
  `execute.ts#passThrough` gives an unmapped `PostgresError` `model` / `verb`
  and appends the caller's frames (`appendCaller` redefines the driver's
  read-only but configurable `stack`, skipping frames it already holds); class,
  `name`, `code` and fields stay the driver's. (c) A `queryTimeout` aborts with
  the facts only, and `runStatement` builds the `QueryTimeoutError` inside the
  caller's await. The round-15 hot-path harness (`hot/h.ts`, 100k read-cache
  hits × 5) measured 8.0 µs/query on the branch and on `main`. Pins:
  `appendCaller` units in `tests/unit/errors_test.ts`; an e2e step
  (`errors_test.ts`) asserting the awaiting handler's frame in the stack of a
  refusal, a trigger's `RAISE` and a `queryTimeout`.

### B372 — a `DataError`, and a constraint error the server names no table for, carry no model (landed 2026-10-08)

- **Where from:** the errors lens (`err/p1.ts` data/*, check/domain,
  check/trigger, unique/trigger).
- **What a user hits:** "cosmo: invalid data for Postgres — value too long for
  type character varying(5) (SQLSTATE 22001)" says which type but not which
  model, verb or column, and `DataError` has no `model` field at all. A wide
  payload leaves the user guessing. A domain's check and a trigger-raised
  `23514`/`23505` say "violated on the database" with no model, although the
  statement that failed was `account.update`. (Also: "references a org row" —
  the article is always "a".)
- **Candidate fix:** fill `model` and `verb` from the statement on every mapped
  error the server did not attribute. When a typmod error names a type that
  exactly one column of the payload has, name that column ("account.name
  (varchar(5))"). Fix the article.
- **Decided (2026-10-08):** Build. Every mapped error the server did not
  attribute gets `model`/`verb` from the statement; `DataError` gains both
  fields. A typmod error (22001/22003/22026) names the column when exactly one
  payload column has that type. Fix the article ("an org").
- **Landed:** as decided. `mapError` takes the statement (`StatementOp`: model,
  verb, a write's query); a failure the server named no table for is labelled
  `model.verb` and carries the statement's `model`, and every mapped error
  carries `verb`. A `DataError` names the one payload column whose type (or
  domain base) the message names — 22001, 22026, 22003 including
  `numeric
  field overflow`'s precision from the detail — as
  `invalid data for
  account.name (character varying(5))`, prefixed with
  `model.verb:`; under a translated `lc_messages` it keeps the plain wording.
  `errors.ts#article` fixes "a org". Pins: unit (`tests/unit/errors_test.ts`)
  and e2e (`errors_test.ts`).

### B373 — `subscribe: true` on a transaction client opens a live query anyway (landed 2026-10-08)

- **Where from:** the errors lens (`err/p2.ts`).
- **What a user hits:** `docs/live-queries.md`: "a live query never runs inside
  `$transaction`". But `tx.org.findMany({ subscribe: true })` inside a callback
  returns a working subscription. It emits `data` and outlives the transaction,
  with no error and no warning. Its first read's connection and snapshot are
  unclear (the transaction's, possibly uncommitted state).
- **Candidate fix:** refuse `subscribe` on a transaction-bound client
  (`invalid-state`, naming the root client as the place to open it), on every
  read verb; pin it.
- **Decided (2026-10-08):** Build. `subscribe` on a transaction-bound client is
  refused (`invalid-state`) on every read verb, naming the root client.
- **Landed:** as decided. `model-client.ts` routes every read verb's
  `subscribe: true` through one guard that throws `invalid-state` on a
  transaction-bound client, naming
  `client.<model>.<verb>({ …, subscribe: true
  })` as the place to open it.
  Pin: `live_test.ts`, every read verb inside `$transaction`.

### B374 — `eq` / `neq` / `in` on a type with no `=` reaches Postgres as a raw `42883` (landed 2026-10-08)

- **Where from:** the types lens (`types/run.ts` eq-throws; `types/agg.ts`).
- **What a user hits:** `where: { location: { eq: '(1,2)' } }` on a `point`
  (also `polygon`, `box`, `path`, `line`, `lseg`, `circle`, `xml`) is accepted
  by the types and fails with a raw `PostgresError` "operator does not exist:
  point = point", with no model and no caller frame. `groupBy`, `orderBy` and
  `distinct` on the same columns are refused by name ("Postgres has no equality
  operator for point").
- **Candidate fix:** apply the `groupBy` equality check to the equality
  operators (`eq`, `neq`, `in`, `notIn`) at intake; narrow the Opaque operator
  set at the type level for those pg types if `pull` can tell (it knows the
  type).
- **Decided (2026-10-08):** Build. Runtime: `eq`/`neq`/`in`/`notIn` on a type
  with no equality operator is refused at intake with the `groupBy` wording.
  Types: the Opaque operator set drops those operators for the built-in
  no-equality types (`point`, `line`, `lseg`, `box`, `path`, `polygon`,
  `circle`, `xml`) if `bench:types` stays flat; otherwise runtime only.
- **Landed:** as decided, both halves. Runtime: `where.ts#refuseNoEquality`
  refuses `eq` / `neq` / `in` / `notIn` on any unorderable type (the geometric
  types, `xml`, or an array of one) with `groupBy`'s "Postgres has no equality
  operator for point" wording; plain `json` keeps its own message. Types: the
  Opaque operator set drops those four operators for the built-in no-equality
  types; `bench:types` stayed flat. Pins: `column_types_test.ts`,
  `tests/type-tests.ts`.
- **Found on the way:** any filter on a `json[]` list reached Postgres as a raw
  `42883` too; a JSON list's elements now bind as documents.

### B375 — an `Opaque` `inet` reads with its netmask (`10.0.0.1/32`) (landed 2026-10-08)

- **Where from:** the types lens (`types/c.ts`).
- **What a user hits:** an IP stored as `'10.0.0.1'` reads as `'10.0.0.1/32'`
  (`'::1'` as `'::1/128'`), while `psql`, the raw driver and Postgres's own
  output print `10.0.0.1`. The opaque read goes through `::text`, and for `inet`
  that cast is `text(inet)`, which always appends the mask. An audit log that
  displays the IP shows the suffix.
- **Candidate fix:** read opaque columns through the type's output function
  (e.g. `format('%s', col)`, or `inet` → `host`-style only when the mask is full
  — check `cidr` stays as is), or map `inet` specially; pin both types.
- **Decided (2026-10-08):** Build. Opaque values render through the type's
  output function (`format('%s', col)` or equivalent) on every path, not the
  `::text` cast. Pin `inet`/`cidr` and that every Opaque type still reads as
  before.
- **Landed:** as decided, narrowed to the one type it affects. `::text` is the
  output text for every type an Opaque column holds except `inet`, whose cast is
  `text(inet)`; `context.ts` reads an Opaque `inet` as
  `case when c is
  not null then format('%s', c) end` (`format` turns NULL into
  `''`). Pin: `inet` and `cidr` read and aggregated in `column_types_test.ts`;
  every other Opaque type reads as before (the type-zoo step).

### B376 — `int[][]` is typed as a flat list and reads nested (landed 2026-10-08)

- **Where from:** the types lens (`types/run.ts` carriers, `a_int2d`).
- **What a user hits:** a multi-dimensional array column pulls as
  `ScalarList<number>` (`number[]`), but reads `[[1, 2], [3, 4]]`. Code typed
  from the model indexes into what it thinks are numbers. Postgres does not
  record dimensions in the type, so `pull` cannot know from `int[]` alone, but
  `int[][]` written in DDL is recorded as `attndims = 2`.
- **Candidate fix:** use `pg_attribute.attndims` (> 1) to emit a nested type, or
  `Opaque` with a note. Decide whether `ScalarList` operators apply.
- **Decided (2026-10-08):** Build, last. `pull` reads `attndims`: > 1 emits a
  nested carrier (`ScalarList<E, 2>`-style dims parameter, or the nested array
  type with only `eq`/`neq`/`isNull`). The doc notes that Postgres does not
  enforce dimensions, so `int[]` can still hold a nested value.
- **Landed:** as decided. `introspect.ts` reads `attndims` (> 1) into the
  column's `dims`; `pgtypes.ts` emits `ScalarList<number[]>` for `int[][]`, the
  artifact records `dims`, and `emit.ts` / `classes.ts` carry the nested
  carrier. `docs/postgres-types.md` notes that Postgres does not enforce
  dimensions. Pins: `column_types_test.ts` (pull's emitted type and a nested
  read).

### B377 — a refusal echoes the value it got, at any length (landed 2026-10-08)

- **Where from:** the errors lens (`err/p1.ts` "intake/in not a list").
- **What a user hits:** `where: { email: { in: req.body.email } }` with a string
  gets "expects an array, got "<the whole string>"" — a request value in the
  message, at any length (a 1 MB body is a 1 MB message), and in logs.
  `docs/errors.md` "What errors contain" lists where values go and doesn't list
  this.
- **Candidate fix:** `showValue` truncates strings (say 40 characters, then `…`)
  and names the type with the length beyond that. List it under "What errors
  contain".
- **Decided (2026-10-08):** Build. `showValue` caps strings at 64 characters
  (then `…` and the length); `docs/errors.md` "What errors contain" lists
  refusal messages.
- **Landed:** as decided. `where.ts#showValue` echoes a string past 64
  characters as its first 64, `…`, and `(N characters)`; `docs/errors.md` "What
  errors contain" lists refusal messages. Pin: `tests/unit/where_test.ts`.

### B378 — loose ends: `generate`'s memory on 1,000 models, stale embed prose (landed 2026-10-08)

- **Where from:** the memory lens (`mem/big/`) and the live lens.
- **What a user hits:** `cosmo generate` on 1,000 models peaks at 554 MB RSS,
  and in a 512 MB container Node sizes its heap to ~256 MB and aborts with
  "JavaScript heap out of memory". That's the TypeScript checker: `tsc` on the
  entry file alone takes 495 MB, and type-checking a one-line client file takes
  912 MB. Separately, `specs/query-compilation.md` says a to-many embed applies
  `take`/`skip` (and "`take: 0` embeds"), while the runtime takes
  `pageSize`/`offset` and refuses `take` with a clear message.
- **Candidate fix:** a "large schemas" note in `docs/schema-workflow.md` (and
  `deployment.md`'s CI section): memory at 1,000 models, and
  `NODE_OPTIONS=--max-old-space-size=…`. Fix the spec prose to the embed's real
  options.
- **Decided (2026-10-08):** Docs only: the large-schemas note (`generate` ≈
  `tsc` memory, `NODE_OPTIONS=--max-old-space-size`) and the spec prose fix.
- **Landed:** docs only, as decided. `docs/schema-workflow.md` "Large schemas"
  gives the 1,000-model figures and the `NODE_OPTIONS=--max-old-space-size`
  line; `specs/query-compilation.md` describes the embed's `pageSize` / `offset`
  and its refusal of `take` / `skip`.

## Found building round 21 (2026-10-07; landed 2026-10-07)

### B364 — `patch` on an untyped `Json<JsonPure>` column is TS2589 (landed 2026-10-07)

- **Where from:** building B360 (`probe/round21b/p.ts`); `main` before round 21
  fails the same way.
- **What a user hits:** a model with `any: Json<JsonPure>` (what `pull` emits
  for every `json` / `jsonb` column until the entry narrows it), and
  `update({ where: { id: 1 }, data: { any: { patch: [] } } })` fails to compile
  with "Type instantiation is excessively deep and possibly infinite" on the
  whole call. A narrowed shape (`Json<{ a: number }>`) patches fine; the
  recursive `JsonPure` union is what `JsonUpdate`'s path machinery expands
  without a bound.
- **Candidate fix:** give `JsonUpdate` (and the patch path types under it) a
  fast branch for an unnarrowed document: when the shape is `JsonPure` itself, a
  patch op's path is `readonly (string | number)[]` and its value `JsonPure`,
  with no shape walk. Pin the call in `tests/type-tests.ts` and measure it in
  `bench:types`.
- **Landed:** as the candidate fix, one level more general. `JsonPatch` asks
  `[JsonPure] extends [T]` before walking: an unnarrowed subtree — the column's
  whole document, or a `meta: JsonPure` / `Record<string, JsonPure>` inside a
  narrowed shape — offers `` `${P}.${string}` `` or a non-empty segment list
  below its prefix, with `JsonPure` as the value; a narrowed part beside it
  keeps its typed paths. The probe (`probe/b364/p.ts`) went from TS2589 in 35 s
  to a clean check in 7 s.
- **Found on the way:** with the patch compiling, the rejections did not — on an
  open document `{ patch: [{ path: 'a', … }] }` (no leading dot, an empty
  segment list, a non-segment) still type-checked as a whole-document
  replacement, because `JsonPure`'s string index admits any object. The runtime
  reads every top-level `patch` key on a json column as the op form
  (`isOpObject`) and `create` refuses it, so types and runtime disagreed.
  `core.ts#JsonDocument` gives a write payload's whole document — `WriteValue`
  for creates, `JsonUpdate`'s replacement arm for updates — `patch?: never` when
  the top-level object has a string index (`JsonPure`, a `Record`); a `patch`
  key deeper in the document is only a key.
- **Pins:** `tests/type-tests.ts` "Patching an unnarrowed document (B364)" —
  open paths both spellings, a nested open key beside narrowed ones, `patch`
  below the top; refused: no leading dot, an empty list, a non-JSON value, a
  wrong value or unknown key on the narrowed part, a top-level `patch` in a
  create and on a `Record` shape (2× TS2589 and 7 unused directives on the old
  types). The runtime was unchanged and already covered open paths
  (`mutation_test.ts` `plainJson`, `write_integrity_test.ts` B127/B307).
- **Cost:** `bench:types` step "a patch on an open document" (two patches on
  `t004.meta: Auto<Json<JsonPure>>`): 15.2K, of which a whole-document write in
  its place is 10.5K; ceiling 16.8K. `JsonDocument` moved the other steps by
  under 0.1K. `specs/mutation-payloads.md` carries the open branch, the
  `JsonDocument` rule and an edge case.

## Randomized schemas, upgrading from v0.16.0, porting from TypeORM (assessment 2026-10-07, twenty-first round; landed 2026-10-07)

Three lenses no round had run, inline, judged against the 1.0 bar. Probes are in
`probe/round21/` (git-excluded); scratch databases `cosmo_probe_rs_*`,
`cosmo_probe_up_tasks` and `cosmo_probe_torm` on `cosmo-postgis`.

- **Randomized schemas.** A seeded generator (`rs/gen.py`) writes 3–8 tables per
  seed: every primary-key shape (serial, bigserial, both identities, uuid,
  natural text, composite, none, a key that is also a foreign key), foreign keys
  to primary keys and to unique columns (composite, self, several to one target,
  nullable, every `ON DELETE`), join tables, generated columns, enums, domains,
  45 column types, and table and column names drawn from reserved words,
  irregular plurals and `Object.prototype` members. Per seed: `pull`,
  `generate`, a runtime differential against the raw driver (`rs/ex.ts`: creates
  with scalar FKs and `connect`, the returned row against the stored one,
  `findMany` including every relation, `some`/`none`/`_count` per list relation,
  to-one filters, `findOne` by every unique group, updates, deletes in a
  rolled-back transaction), a typed file emitted from the artifact (`rs/use.py`)
  through `deno check`, and a re-pull. 150 seeds.
  - **Held:** every include, relation filter, `_count`, unique lookup, update
    and delete matched the reference on every seed that pulled. Re-pull is
    byte-identical and `generate --check` stays green on all of them. Models
    keyed `constructor` and `hasOwnProperty` read, write and stream live.
    Case-only column collisions (`name`, `Name`, `NAME`) get distinct
    properties.
  - **The yield:** `null` in a unique selector picks or misreports rows at
    runtime (B353). A column named after an `Object.prototype` member breaks
    every literal on its model (B354). Prototype-named tables and types crash or
    corrupt `pull` (B355; 9 of 150 seeds). A plain `tsvector` is unwritable, and
    a payload naming one is written anyway (B359). JSON `null` can be filtered
    but not written (B360).
- **Upgrading from v0.16.0.** `examples/tasks` (tenant scopes, a relay, two
  instances, migrations, seed) brought up on v0.16.0, then pointed at `main`:
  type-check, the old format-3 artifact under the new runtime, `pull` +
  `generate`, then every version-skew combination of relay and instances, a
  relay restarted across versions both ways mid-stream, both versions'
  `subscription-setup` alternating, and both versions' `migrate` on one ledger
  (`up/`). `examples/blog` type-checked against `main`.
  - **Held:** both examples compile unchanged. The format-3 artifact runs the
    whole fleet scenario. `pull` keeps every relation name, and the only diff is
    the FK actions. All four relay/instance skews and both cross-version relay
    restarts pass, including the write made in the dark. The two versions'
    `subscription-setup` converge.
  - **The yield:** `main` rewrites a ledger row that the older version then
    refuses (B356). A cache from a newer cosmo gets the wrong advice and an
    older `pull` silently downgrades it (B357). Unreleased `main` calls itself
    0.16.0 (B363).
- **Porting from TypeORM.** A TypeORM 0.3.31 app (EntitySchema, which writes the
  same DDL as decorators) on `synchronize`: uuid users with soft delete,
  `@VersionColumn` and a one-to-one profile, posts with many-to-many categories,
  a self tree, a composite-key order line, enums, `simple-array`, `simple-json`;
  19 typical queries (find options, `relations`, `ILike`, `Between`, `In`,
  `IsNull`, `Not`, skip/take, a QueryBuilder `groupBy`) ported and diffed, plus
  writes and a closure table (`torm/`).
  - **Held:** all 19 match on values. The writes hold: `Version` on a column
    with no default (cosmo writes 1), `UpdatedAt` on `timestamp`, soft delete
    and restore, a nested one-to-one create, a many-to-many `connect`, a
    composite-key update. TypeORM reads cosmo's writes. The self-closure through
    relations go the right way.
  - **The yield:** no per-column transform for `simple-array` / `simple-json` /
    `ValueTransformer` columns (B358); no porting guide (B361); `id_`-prefixed
    keys get their target's name (B362).

### B353 — `null` in a unique selector picks a row, misreports, or leaks a raw error (landed 2026-10-07)

- **Where from:** the randomized-schema lens (`rs/m2/t.ts`; seeds 26, 50, 51 hit
  it through `connect`).
- **What a user hits:** a unique column may hold any number of NULLs, so
  `{ slug: null }` identifies no row. The types refuse `null` in a unique
  selector, but a JS caller, an `as any`, or a selector built from request input
  (`where: { slug: req.query.slug ?? null }`) reaches the runtime, which answers
  four ways. Measured with two NULL rows:
  - `update` / `delete` refuse, but say the database dropped the constraint
    ("re-run `cosmo pull`"). That is the wrong diagnosis.
  - `upsert` silently takes one of the NULL rows and applies its `update` to it.
  - `connect` fails with the raw `PostgresError` "more than one row returned by
    a subquery". With one NULL row it connects to that row.
  - With no NULL row, `connect` writes NULL and fails on the not-null check, not
    with `NotFoundError`.
- **Candidate fix:** refuse a `null` (or `undefined`-valued) member of a unique
  selector at intake, as `invalid-query` naming the column, on every verb that
  takes one (`update`, `delete`, `upsert`, `connect`, connect-or-create, the
  singular verbs' `where`). Pin each verb with the two-NULL fixture.
  - **Decide** whether `UNIQUE NULLS NOT DISTINCT` (PG 15+) is introspected, so
    `null` is accepted for exactly those groups. Postgres treats NULL as a key
    there, and `pull` does not record it today; `specs/unique.md` lists it as a
    non-goal.
- **Decision (2026-10-07, the user):** refuse `null` in every unique selector;
  `NULLS NOT DISTINCT` stays a non-goal (`specs/unique.md`).
- **Landed:** as decided. `mutate.ts#uniquePredicate` — the one path every
  unique selector compiles through (`update`, `delete`, `upsert`, `connect` on a
  to-one and a to-many, `connect` with `create`, the to-many `set`) — refuses a
  `null` member as `invalid-query` before any statement runs: "`where.email` is
  null — a unique selector names one row by value, and a unique column holds any
  number of NULLs, so null names none; find such rows with findMany(...)".
  `findOne` is untouched: it takes any `where`, and `null` there is `IS NULL`.
  Pins: `tests/unit/input_refusals_test.ts` (every verb), and an e2e step in
  `tests/integration/input_refusals_test.ts` asserting each verb refuses and
  nothing is written. `specs/unique.md` states the rule beside the
  `NULLS NOT DISTINCT` non-goal.

### B354 — a column named after an `Object.prototype` member breaks every literal on its model (landed 2026-10-07)

- **Where from:** the randomized-schema lens (`rs/use.py` over 150 seeds;
  minimal repro `rs/m3/t.ts`, a `cars."constructor"` column).
- **What a user hits:** with a column `constructor` (`toString`, `valueOf`,
  `hasOwnProperty`, `isPrototypeOf`, `propertyIsEnumerable`, `toLocaleString`),
  `findMany({ where: { id: 1 } })`, `select: { model: true }` and
  `orderBy: { model: 'asc' }` are compile errors. A nested `some: {}` through a
  relation to the model fails the same way. TypeScript checks an optional
  property of the target against the literal's inherited `Object` member
  (`constructor: Function`, `valueOf: () => Object`) when the literal does not
  name it (`tsq/a.ts`, `b.ts`: plain TS, no cosmo). The runtime is fine. A
  `constructor` column is plausible (a vehicle or aircraft maker,
  `constructeur`).
- **Candidate fix — decide:**
  - (a) `pull` treats these seven names as taken and emits `constructor_`, as it
    already does for `user_id` beside `userId`. The DB spelling stays in the
    mapping. It changes the row key for code that reads the column, but every
    filter on such a model fails to compile today.
  - (b) The type layer widens those keys' operand types with the inherited
    member's type (`| Function`, `| (() => Object)`). That keeps the name but
    opens a hole the runtime must refuse.
  - **Recommend (a),** pinned by an e2e pull and a type test of a literal on
    such a model.
- **Decision (2026-10-07, the user):** (a) — `pull` emits a suffixed property
  for the seven `Object.prototype` names; the DB spelling stays in the mapping.
- **Landed:** (a). `emit.ts` exports `INHERITED_MEMBERS` (the seven names) and
  seeds each model's taken-property set with them, so a column `constructor`
  emits `constructor_` through the same suffixing `user_id` beside `userId`
  gets; the mapping keeps the database spelling. Column names do not stick to
  the cache, so the next `pull` renames such a column — accepted in the
  decision, since every filter on such a model failed to compile. Pins: the e2e
  pull in `pull_test.ts` ("tables and columns named after Object members") of a
  `cars` table with `constructor`, `toString` and `valueOf` columns: the base
  file says `constructor_` and the rest, literals that name none of them
  (`where`, `orderBy`, a nested `some`) type-check, and a create reads back
  under the suffixed keys and is stored under the database spelling;
  `specs/cli.md`'s naming paragraph.

### B355 — `Object.prototype` names crash `pull` or corrupt the base file (landed 2026-10-07)

- **Where from:** the randomized-schema lens (seeds 21, 33, 57, 106, 107, 113,
  115, 129 crash; 44, 85, 105 emit code that fails `generate`; repro
  `rs/proto/`).
- **What a user hits:**
  - A table named `constructor` crashes `pull` with
    `TypeError: Cannot read properties of undefined (reading 'toUpperCase')`.
    `naming.ts#singularWord` reads `IRREGULAR[lower]` from a plain object and
    gets `Object.prototype.constructor`.
  - An array of an enum or type named `constructor` emits
    `ScalarList<undefined>` (`pgtypes.ts#ARRAY_ELEMENTS`), and `generate`
    refuses the base file.
  - A `tsvector` with no parsed sources beside a string column named `toString`
    / `valueOf` emits `TsVector<M, Record<PropertyKey, never>>`. That fails
    TS2344 against `Partial<Record<TsSourceKey<M>, TsWeight>>`, the B354 rule
    again.
- **Candidate fix:** null-prototype lookups (`Object.hasOwn`, or a `Map`) across
  the CLI's and the runtime's constant tables (`IRREGULAR`, `ARRAY_ELEMENTS`,
  `RANGES`, `classes.ts#RANGE_ELEMENTS`, `INT_RANGE` and the rest), and a
  weights spelling for "no sources" that has no inherited members. Pin with a
  pull of each name.
- **Landed:** `src/client/lookup.ts#lookup` builds a null-prototype table from a
  literal, and every constant table keyed by user-supplied names goes through
  it: `naming.ts#IRREGULAR`, `pgtypes.ts#ARRAY_ELEMENTS`/`RANGES`,
  `classes.ts#RANGE_ELEMENTS`, `decode.ts#RANGE_ELEMENTS`, `validate.ts`'s four,
  `where.ts`'s operator and range rosters, `qualify.ts#CARRIER_CASTS`,
  `refs.ts#FAMILY_CLASSES`, `model-client.ts`'s two hint tables,
  `introspect.ts#FK_ACTIONS`, `migrate/mod.ts`'s two. `TsVector<Model, Weights>`
  takes one argument now (`Weights` defaults to `never`), `pull` emits
  `TsVector<ModelBase>` for a column with no parsed sources, and
  `extract.ts#aliasWeights` reads the one-argument form. Pins:
  `tests/unit/proto_keys_test.ts` (`singularize` and `mapPgType` over every
  inherited name), and the e2e pull above, which pulls a table named
  `constructor` and a sourceless `tsvector` beside the inherited-name columns.

### B356 — `main` re-records a BOM-hashed ledger row, and an older cosmo on the database then refuses to migrate (landed 2026-10-07)

- **Where from:** the upgrade lens (`up/tasks016`, `up/tasks`; the BOM migration
  `20261007000000_bom.sql`).
- **What a user hits:** B348 made `migrate` hash a migration past its BOM, and
  "re-record quietly" a ledger row an older cosmo hashed over the BOM. Once
  `main`'s `migrate` has run, v0.16.0's `migrate` on the same database fails:
  `integrity check failed: …_bom.sql was modified after it was applied`. That
  hits a rollback of the deploy, and any second service, CI job or developer
  still on the older release. The file never changed.
- **Candidate fix:** never rewrite a ledger row to change its checksum. On read,
  accept either hash of a file (with and without its BOM) as the recorded one,
  and leave the row as written. `--repair` stays the explicit way to re-record.
  Pin: a row hashed over a BOM survives a `migrate` byte for byte.
- **Landed:** as proposed. `planMigrations` no longer re-records: the
  `Plan.rechecked` field and its `updateChecksum` loop are gone, a row hashed
  over a BOM is accepted against either hash and left as written, and the rename
  check matches a file by either hash too. `--repair` stays the explicit
  re-record. Pins: a `split_test.ts` case over a legacy-hashed row, and the e2e
  BOM step in `migrate_test.ts`, which now asserts the row survives a `migrate`
  byte for byte. `specs/migrations.md` and `docs/migrations.md` updated.

### B357 — a cache from a newer cosmo gets the wrong advice, and an older `pull` silently downgrades it (landed 2026-10-07)

- **Where from:** the upgrade lens (`up/mix`, `up/fut`).
- **What a user hits:** in a team mid-upgrade, one developer's `pull` writes
  cache version 3 and commits it. Another, still on v0.16.0, runs `generate` and
  is told `unsupported introspection cache version … — re-run cosmo pull`. Doing
  that rewrites the committed cache down to version 2, dropping the FK actions;
  the next `generate` on the new version warns that the cache predates them.
  `main` gives the same message for a cache from its own future (version 4), and
  its `pull` overwrites a version-4 cache without a word. The artifact already
  gets this right: "written by cosmo X, newer than this one (reads format 2–4) —
  run the cosmo version that generated it".
- **Candidate fix:** name the versions in the cache refusal ("written by a newer
  cosmo: cache version 4, this one reads 1–3 — upgrade cosmo"). `pull` refuses
  to replace a cache newer than its own unless `--force`. Record `generatedBy`
  in the cache, as the artifact does, so the message can name the release. Pin
  both.
- **Landed:** as proposed. The cache records `generatedBy` (cosmo's version) and
  `CACHE_VERSION` 3; `cache.ts#parseCache` refuses a newer cache naming both
  sides ("is newer than this cosmo (cache version 4, written by cosmo 9.0.0;
  cosmo X reads versions 1–3) — upgrade cosmo to the release that wrote it"),
  and an unknown older one by its version. `pull` refuses to replace a newer
  cache ("rewriting it would drop what that release recorded; upgrade cosmo, or
  pass --force to replace it"); `cosmo pull --force` does. CI's examples diff
  ignores the `generatedBy` line. Pins: `tests/unit/pull_cache_test.ts`, an e2e
  step in `pull_test.ts`; `specs/cli.md` and `docs/schema-workflow.md`. The
  committed examples' caches are version 2 until the release re-pin regenerates
  them.

### B358 — no per-column value transform: `simple-array`, `simple-json` and `ValueTransformer` columns read as raw text (landed 2026-10-07)

- **Where from:** the TypeORM lens (`torm/c2`).
- **What a user hits:** TypeORM stores `simple-array` (`'math,poetry'`),
  `simple-json` and any `ValueTransformer` column as `text`. A cosmo port reads
  the raw string. Codecs are keyed by Postgres type, so one for `text` would hit
  every text column. Declaring the column `Opaque<'text', string[]>` in the
  entry fails TS2430 against the base's `string`, and `scalars: { text }` is
  refused ("matches no Opaque column"). The only way out is a migration to
  `text[]` / `jsonb`. During an incremental port, that breaks the TypeORM side
  still writing the column. Drizzle's `customType` and Prisma's string-encoded
  fields end the same way.
- **Candidate fix — decide:**
  - (a) A per-column codec: an entry tag (`Codec<'tagList', string[]>` over the
    pulled type), and `codecs: { tagList: { parse, serialize } }` on
    `createClient`, typed like `scalars`. Filters are identity-only over the
    carrier, as for `Opaque`.
  - (b) Docs only: the port migrates the column, with a recipe that keeps both
    ORMs working through a generated column.
  - **Recommend (a):** additive, and it closes a gap every ORM port meets.
- **Decision (2026-10-07, the user):** (a) — a per-column codec: an entry tag
  and a `codecs` option on `createClient`, typed like `scalars`.
- **Landed:** (a), with the user's two build decisions (2026-10-07): a codec
  goes over **any** pulled column (`Codec<Name, Carrier, Raw = string>`, `Raw`
  restating a non-text family), and it is **identity-only** — no `orderBy`,
  aggregate, `groupBy` key, cursor or update op. Types: `CodecTag` (phantom
  carrier and raw), `Codec`, `CodecKey`; `Unwrap` reads the carrier first;
  `ColumnCodec` / `CodecsConfig` / `CodecsOption` type the new `codecs` option
  of `createClient` and of the seed client (`SeedClientOptions`), required
  exactly when a column declares a name. `generate` records `ColumnMeta.codec`
  and refuses a codec on a primary key, a tenant column, `DeletedAt` /
  `UpdatedAt` / `Version`, a geometry or a Custom column; `--classes` types it
  `unknown`. The runtime validates the registry at `createClient` (missing,
  unknown, half a codec), decodes through the stored family then `parse`
  (copying an object-shaped stored value; a throw is `unexpected-value`), writes
  through `serialize` then the stored family's checks and cast (per execution in
  a cached statement; the batch path per row), filters with `eq` / `neq` / `in`
  / `notIn` / `isNull` over serialized operands, and refuses the rest naming
  `specs/extensible-scalars.md`. Live queries: no level-3 key on a codec column,
  and `share.ts` treats class instances as uncanonical. Pins: `Cd*` in
  `tests/type-tests.ts`, `tests/unit/codec_test.ts`,
  `tests/integration/codec_test.ts` (pull → entry → generate → round trips on
  both transports, and the refusals). Contract: `specs/extensible-scalars.md`
  "`Codec`"; guide: `docs/extensible-scalars.md`, and `docs/from-typeorm.md` for
  the TypeORM encodings. Type cost: requiring `codecs` through a mapped type
  over every column put `createClient` at 131.8K instantiations on the 200-table
  bench (ceiling 100K); asking the shared `ClientTagged` union instead costs
  2.8K, and with `Unwrap`'s two new branches the step is 100.6K — the ceiling
  moved to 110K and the registry's assignability ceiling to 44K, each with its
  note in `bench/types.ts`. The gate also caught the tests' `Money` classes
  using parameter properties, which Node's type stripping refuses.

### B359 — a plain `tsvector` cannot be written, and a payload naming one is written anyway (landed 2026-10-07)

- **Where from:** the randomized-schema lens (seeds 7, 26, 121, 133, 149; repro
  `rs/m1/t.ts`).
- **What a user hits:** `full-text-search.md` covers a generated `tsvector`.
  `pull` emits the same `TsVector<M, Record<PropertyKey, never>>` for a plain
  one, which apps fill themselves: a trigger, Django's `SearchVectorField`, an
  `UPDATE … SET search = to_tsvector(…)`.
  - A `NOT NULL` one with no default and no trigger makes every `create` on the
    model fail at runtime with `NotNullViolationError`. The create type does not
    ask for it and cannot take it.
  - A trigger-maintained one works.
  - A JS caller passing `{ fts: 'a b' }` in `create` has it written (`'a' 'b'`).
    B335 made the runtime refuse a search column in `select` and `omit`, but
    payloads were not covered.
- **Candidate fix:** refuse a `tsvector` key in any payload (`invalid-query`,
  naming the spec), completing B335. `pull` warns about a non-generated
  `NOT NULL` `tsvector` with no default (cosmo can never insert a row), naming
  the trigger and generated-column ways out. Pin both.
- **Landed:** as proposed. `mutate.ts#partitionData` refuses a `tsvector` key in
  any payload ("is a search column — … filled by the database: a generated
  column or a trigger"), completing B335. Introspection records whether a table
  has a row-level insert trigger, and `pull` warns about a `NOT NULL` `tsvector`
  with no default, generated expression or insert trigger ("cosmo never writes a
  search column, so every create on this table fails"). Pins: the B335 e2e step
  extended to a plain search column, and the e2e pull's `notes` (warned) /
  `memos` (trigger-filled, quiet) tables; `specs/full-text-search.md`'s edge
  case.

### B360 — JSON `null` can be filtered but not written (landed 2026-10-07)

- **Where from:** the randomized-schema lens (`rs/m1/t.ts`).
- **What a user hits:** `null` in a payload is always SQL NULL. On a `NOT NULL`
  json column the types accept it (`JsonPure` includes `null`) and the runtime
  throws `NotNullViolationError`. A nullable column can never be given the JSON
  document `null`, though `isJsonNull` (B222) exists to find such rows when
  another writer stored them.
- **Candidate fix — decide:**
  - (a) Top-level `null` leaves a `NOT NULL` json column's payload type, so the
    error is at compile time.
  - (b) An exported sentinel (`JsonNull`, as Prisma has) writes `'null'::jsonb`.
  - (c) Document that cosmo never writes a JSON-null document.
  - **Recommend (a) + (b).**
- **Decision (2026-10-07, the user):** (a) + (b) — top-level `null` leaves a
  `NOT NULL` json column's payload type, and an exported `JsonNull` sentinel
  writes `'null'::jsonb`.
- **Landed:** (a) + (b). `Json<T>` maps a shape that is `null` to
  `JsonNullTag & JsonTag`, which `Unwrap` reads as `null`, and payloads go
  through `WriteValue` / `WriteModel`: on a `NOT NULL` json column a top-level
  `null` is a compile error, and `JsonNull` (a `Symbol.for('cosmo.JsonNull')`
  exported from `cosmo`) is the JSON `null` document. The runtime writes it as
  `'null'` (`payload.ts#jsonText`, `where.ts#jsonParam`), refuses it nested
  inside a document and on a non-json column, and the validators accept it on
  json columns. Pins: `JnDoc` in `tests/type-tests.ts`, a `mutate_test.ts` case,
  and the e2e step "JsonNull writes the JSON null document" in `read_test.ts`
  (`json_typeof` says `null` and the column is not SQL NULL, it reads back as
  `null`, `null` still writes SQL NULL, and the `createMany` batch path writes
  the document into a `NOT NULL` column). `specs/mutation-payloads.md`,
  `docs/postgres-types.md`, `docs/from-prisma.md`. Found on the way: `patch` on
  an untyped `Json<JsonPure>` column is TS2589, on `main` before this round too
  (filed as B364).

### B361 — `docs/from-typeorm.md` (landed 2026-10-07)

- **Where from:** the TypeORM lens (`torm/app.mjs`, `c/port.ts`, `cmp.py`).
- **What a user hits:** Prisma, Drizzle and Kysely have porting guides; the most
  common TypeORM shapes have none. These are the decorator mapping
  (`CreateDateColumn` → `Auto`, `UpdateDateColumn` → `UpdatedAt`,
  `VersionColumn` → `Version`, `DeleteDateColumn` → `DeletedAt`, `withDeleted`),
  find options (`ILike` → `iContains`, `Between`, `In`, `IsNull`, `Not`,
  skip/take → `offset`/`pageSize`), `relations` → `include`, QueryBuilder
  `groupBy`, and the join-table naming (`post_categories_category` gives
  `CategoriesViaPostCategoriesCategory`, shortened by the entry recipe). Also:
  the hashed constraint names, TypeORM's `migrations` table (`pull.exclude`),
  `date` read as `Date`, and B358's columns.
- **Candidate fix:** write the guide from the lens's verified port: 19 queries,
  each matched on values. Its snippets are type-checked by `check:docs`.
- **Landed:** `docs/from-typeorm.md`, linked from `docs/README.md`: the
  decorator map (what `pull` brings, what the entry adds — `UpdatedAt`,
  `Version`, `DeletedAt`), the date and decimal differences, the join-table name
  and its shorter alias, TypeORM's `migrations` table through `pull.exclude` and
  adopting cosmo migrations, the find-option reflexes, and `simple-array` /
  `simple-json` through a `Codec` (B358). Its snippets type-check and run
  (`check:docs --run`).

### B362 — a foreign key spelled `id_<name>` takes its target's name (landed 2026-10-07)

- **Where from:** the TypeORM lens (a closure table's `id_ancestor` /
  `id_descendant`).
- **What a user hits:** a single-column key's relation name drops a trailing
  `_id`, but not a leading `id_` or `fk_`. TypeORM's closure tables use those,
  and so do many codebases (`id_cliente`, `fk_customer`). Such keys fall back to
  the target: `Category` and `CategoryRef`. Their through relations are
  `CategoriesViaCategoryClosureCategory` / `…CategoryRef`, and nothing in either
  name says ancestors from descendants. The data is right; the names are opaque.
- **Candidate fix:** also strip a leading `id_` / `fk_` (and a trailing `_fk`)
  when deriving a single-column key's name: `Ancestor`, `Descendant`. Only for
  names the cache does not hold (B318), so committed code keeps its names. Pin
  in the naming unit suite.
- **Landed:** as proposed. `relations.ts#belongsToName` strips a trailing `_id`
  / `Id` / `_fk` or `_<target>`, then a leading `id_` / `fk_`, before the target
  fallback; a name the cache holds sticks (B318). Pins:
  `tests/unit/relations_test.ts` (`id_ancestor` / `id_descendant` → `Ancestor` /
  `Descendant`, `fk_customer` → `Customer`); `specs/cli.md`.

### B363 — between releases, `main` calls itself the last release (landed 2026-10-07)

- **Where from:** the upgrade lens (`up/mix/rt.ts`).
- **What a user hits:** `src/version.ts` stays 0.16.0 after the release, so an
  artifact from `main` is format 4 with `generatedBy: 0.16.0`. v0.16.0 refuses
  it as "written by cosmo 0.16.0, newer than this one (cosmo 0.16.0 …)". It
  affects anyone installing a commit, which the README's GitHub install allows.
- **Candidate fix:** the release ritual's next step bumps `version.ts` and
  `package.json` to the next `-dev` prerelease (`0.17.0-dev`). The unit test
  holding the two equal accepts a prerelease.
- **Landed:** as proposed. `src/version.ts` and `package.json` say `0.17.0-dev`;
  `tests/unit/artifact_format_test.ts` holds them equal and to semver form with
  an optional prerelease. The release ritual in `plans/implementation-state.md`
  gained the post-release bump to the next `-dev`.

## Generic user code, the database's own history, a frozen process, real hand-written queries, libraries around cosmo, files from another OS (assessment 2026-10-07, twentieth round; landed 2026-10-07)

Six lenses no round had run, inline, judged against the 1.0 bar. Probes are in
`probe/round20/` (git-excluded). Scratch databases `blog`, `exercises`, `ostest`
live on a throwaway container `cosmo-r20-hist` (`cosmo-postgres:18-3.6`, port
5470, data on the docker volume `cosmo-r20-hist`, snapshot copy in
`cosmo-r20-hist-snap`); a 17 and an 18 container served the major move and are
gone.

- **Generic user code.** A repository and service layer over the blog schema:
  select / include / where / whole query / payloads passed through type
  parameters, a `Repo<K extends keyof Models>`, `$transaction` wrappers, code
  generic over `Lang` and `Models`, `any` as the query (`generic/p1–p7.ts`).
  - **Held:** `$transaction` wrappers generic in their result, a client typed
    `BaseClient<Models, L extends LangConfig>`, a timing wrapper over
    `QueryPromise<T>`, no-argument calls on `db[model]`, a structural delegate.
  - **The yield:** no generic pass-through compiles (B347); an optional select
    or include key is typed present (B342, a runtime crash); `any` as the query
    trips TS2589 / TS2615 (B347).
- **The database's own history.** A data-directory snapshot restored under a
  running app, on a direct durable slot, through the relay and on the default
  temporary slot (`history/`); a database cosmo set up on 17 moved to 18 by dump
  and restore (`upgrade/`); type OIDs shifted under a running driver.
  - **Held:** the temporary slot resets and is correct; the driver re-reads type
    OIDs after a reconnect; nothing cosmo writes stores an OID.
  - **The yield:** a durable slot or the relay resumes across rewound history
    and every live query freezes on rows that no longer exist (B340); a 17→18
    move refuses every UPDATE/DELETE on a FULL-identity table with a stored
    generated column, and nothing in cosmo says why (B345).
- **A frozen process.** The event loop blocked past `queryTimeout` during
  writes; the app SIGSTOPped past `idle_session_timeout`,
  `idle_in_transaction_session_timeout` and `wal_sender_timeout`; the relay
  SIGSTOPped for two minutes (`frozen/`).
  - **Held:** every write through a 3 s stall at a 200 ms deadline resolved and
    committed once; the live stream recovered after the freeze; the relay's apps
    reported one outage and resumed with nothing lost.
  - **The yield:** `$transaction` rejects with the driver's raw error when its
    connection dies between statements (B343); `57P05` / `25P03` are not
    connection errors, and the first read after a thaw fails on a statement that
    never ran (B344).
- **Real queries, hand-written.** The PostgreSQL Exercises corpus (71 questions
  over a club-bookings schema with a self-referencing member), each ported and
  its result diffed against the reference SQL; writes compared by table state on
  template copies (`club/`). Of the 64 that touch a table: 32 native, 12 through
  `CustomSql`, 3 through `$sql`, 7 with JS glue, 10 not expressible (window
  functions over aggregates, ROLLUP, recursive CTEs).
  - **Held:** every port that compiled matched — the self relation, relation
    aggregates with a per-column `where`, `distinct`, `groupBy` with `having`
    and aggregate order, `$sql`, a correlated `CustomSql` lookup, all nine write
    shapes.
  - **The yield:** `CustomSql` filters compile to SQL Postgres rejects (B341);
    aggregates refuse `CustomSql` columns (B349); nothing says what cosmo does
    not express (B351).
- **Libraries around cosmo.** Hono 4.13 with `@hono/standard-validator`, tRPC
  11.19, DataLoader 2, under tsc 5.9 on Node against `dist/` (`libs/`).
  - **Held:** the validators plug into both as Standard Schema; the validated
    value goes straight into `data`; failures come back as 400 / `BAD_REQUEST`
    with cosmo's issues; Hono's RPC types and the JSON agree.
  - **The yield:** same-tick `findOne`s are one statement each, which Prisma
    batched (B350).
- **Files from another OS.** BOM and CRLF migrations, config and artifacts, in a
  project whose path holds a space, `#`, `%` and `ü` (`os/`).
  - **Held:** BOM and CRLF migrations apply, a BOM does not hide
    `-- cosmo: no-transaction`, and every command works in that path.
  - **The yield:** CRLF artifacts read as stale (B346); a BOM breaks
    `cosmo.json` and flips a migration's checksum (B348); no doc says which OSes
    the CLI supports (B352).

### B340 — a durable slot or the relay resumes across rewound history, and every live query freezes (landed 2026-10-07)

- **Where from:** the history lens (`history/app.ts`, `snap.sh`).
- **What a user hits:** a database restored from a data-directory snapshot
  (EBS/ZFS/volume snapshot, a VM image), or a failover to a standby that was
  behind with the slot synced, keeps its system identifier and timeline, and its
  slot comes back at the older position. The stream "resumes" — the relay logs
  `slot … resumed — nothing lost` — but every new transaction reuses an xid the
  subscriptions' snapshots already count as visible, so `markStale` dedups it.
  Measured: 30 writes (xid 813→844), restore, 3 new posts — the app kept showing
  count 34 against the database's 7, with rows that no longer exist, no error,
  `deduped: 6`. It caught up only after 37 more writes pushed xids past the old
  horizon. The same run through the relay: 74 against 47. The default temporary
  slot resets and is correct. A relay restarted after the restore hears apps
  whose `since` is ahead of its head and calls that "the slot re-delivers the
  difference" (`relay/mod.ts#hello`), so it resumes them too.
- **Candidate fix:** treat a stream whose position went backwards as history
  lost. On (re)subscribe, compare the slot's `confirmed_flush_lsn` (and
  `pg_current_wal_lsn()`) with the last position this consumer applied; if it is
  behind, reset instead of resume. The client can also compare
  `txid_current_snapshot()`'s xmax with the newest snapshot it holds. On the
  relay, the same check at reconnect, and an app's `since` ahead of the head
  after a relay restart is a reset when the slot's position is below it. Pin
  with an e2e that rewinds by recreating the slot at an older LSN (no snapshot
  machinery needed: `pg_replication_slot_advance` cannot go back, so drop and
  recreate, plus a fake "last applied" ahead of it), or a unit test of the
  decision.
- **Decision (2026-10-07, delegated by the user):** Detect a position that went
  backwards by LSN, on both transports, and reset. On every (re)subscribe the
  direct transport compares the slot's `confirmed_flush_lsn` with the last
  commit LSN it applied; below it means history was rewound, so the stream is
  "not resumed" (every subscription refreshes once, the read cache flushes). The
  relay makes the same check on its own reconnect and sends `reset`; and an
  app's `hello` whose `since` is ahead of the head counts as resumed only when
  the slot's own position is at or past that `since` — otherwise it is a reset.
  Why: a reset costs one refresh per subscription, while a missed rewind leaves
  wrong data on screen with no error. So the check leans toward resetting. The
  LSN catches both real causes, a snapshot restore (the slot comes back behind)
  and a failover onto a standby that lagged (the synced slot is behind). Once
  the refresh has taken snapshots from the restored database, xid dedup is
  correct again, so no separate xid check is needed. Pins: a unit test of the
  decision on both transports, plus an e2e that drops and recreates the slot
  behind a recorded position.
- **Landed:** both transports, as decided. `DirectTransport` keeps the end LSN
  of the newest transaction `consume` finished (`applied`), and wraps the fork's
  `onsubscribe`: a `resumed: true` whose `handle.position` — the slot's
  confirmed point the fork reads at every connect, before any ack — is below it
  goes to the sink as `resumed: false`, and `applied` starts over. No fork
  change was needed. The relay core's `streamUp(info, position)` compares the
  same position (the CLI's supervisor passes `stream.position()`) with
  `decoded`; below it the frame is `reset` with reason `history rewound`, and
  the head, buffer and union start over at the slot. `hello` with `since` ahead
  of the head is now a reset, logged ("history may have been rewound"). The
  decision's "resumed only when the slot's own position is at or past that
  `since`" reduces to that: the head is never below the slot's position, so
  `since > head` already means the slot is behind it. Pins: `transport_test.ts`
  (the verdict on a fake driver), `relay_test.ts` (a rewound `streamUp`, and
  `ahead resets`), and a `durable_test.ts` step that stages the rewind with
  `pg_copy_logical_replication_slot` — a copy keeps the position, the client
  applies a write, the copy replaces the slot while the consumer is away — and
  asserts the unaffected subscription refreshes too; without the fix the
  affected one times out (verified). Residual: a relay restarted after a restore
  whose app reconnects only once the new history has passed its `since` cannot
  be told from a clean resume; the app's own snapshots would need the xid check
  the decision set aside.

### B341 — `CustomSql` filters compile to SQL Postgres rejects (landed 2026-10-07)

- **Where from:** the real-queries lens (`club/sqlof*.ts`).
- **What a user hits:** filters the types offer on a `CustomSql` column fail at
  the server:
  - `in` / `notIn` on any carrier compile to `= any($1::[])` (no element type
    for an expression): "syntax error at or near "[""; string, number and Date
    alike.
  - Every Date operator on a `CustomSql<Date>` (`eq`, `gt`, `gte`, `lt`, …)
    compiles to `>= $1::` (an empty cast), even over `date_trunc('day', …)`.
    `custom-columns.md` promises `DateOperators`; the one `CustomSql<Date>` test
    (B244, `porting_test.ts`) only reads the value.
  - Projecting or grouping by a `CustomSql<Date>` whose SQL is an operator
    expression (`starttime + slots * interval '30 minutes'`) appends `::text`
    without parentheses, so the cast binds to the last operand: "operator does
    not exist: integer * text". Function calls happen to survive.
  - Minor: an argless `CustomSql` takes no plain-value shorthand (`year: 2012`)
    where a column does; `{ eq: 2012 }` works.
- **Candidate fix:** give a `CustomSql` operand its cast from the carrier
  (`text`, `float8`/`numeric`, `int8`, `bool`, `timestamptz`/`timestamp` per the
  decode rule), never from a column type it does not have; wrap every expression
  in parentheses before a cast. Unit pins for each operator × carrier, an e2e
  for the Date path; consider the shorthand for parity.
- **Decision (2026-10-07, delegated by the user):** Fix all three, and add the
  shorthand. A `CustomSql` operand takes its casts from its carrier (string
  `text`, number `float8`, bigint `int8`, boolean `bool`, Date per the decode
  rule — the expression's own type for comparison, `::text` only for the
  decode), never an empty or column-derived type, and every expression is
  parenthesised before any cast. An argless `CustomSql` takes the plain-value
  shorthand like a column (`year: 2012` means `eq`). Why: these are operators
  the types already offer, so they are bugs, not features; the shorthand removes
  the one place a computed column reads differently from a real one. Pins: unit
  SQL pins for every operator × carrier, an e2e for the Date path (filter,
  order, `groupBy` by an operator expression), and type pins for the shorthand.
- **Landed:** `qualify.ts#filterCast` gives a `custom: 'sql'` column its
  carrier's cast (`text`, `float8`, `int8`, `bool`). A `Date` operand binds as
  `unknown` (OID 705, `intake.ts#dateParam`), uncast: Postgres resolves it to
  the expression's own type, and the fork's `Bind` sends a pinned type's value
  verbatim (a value typed `0` would have been described and run through the
  driver's date serializer). Probed on 18: `timestamp = any($1)`, `date >= $1`,
  `timestamptz > $1` all resolve, and ISO text with `Z` reads as the UTC wall
  clock on a naive `timestamp` and the UTC day on a `date`, the decode rule. A
  `number` operand is cast `float8` even for `eq` (a fraction against an integer
  expression failed integer input). `context.ts#colRef` parenthesises every
  `CustomSql` fragment, which fixed the `::text` binding and changed one
  `refs_test` pin. The shorthand was a type-only gap (`CustomSqlPlain`); the
  runtime already took a plain value. Pins: `custom_sql_test.ts` (every operator
  × carrier, the bound type of a `Date` operand, the parenthesised projection),
  type pins in `type-tests.ts`; the probe's `sqlof*.ts` corpus passes against
  the club database.

### B342 — an optional `select` / `include` key is typed present (a runtime crash) (landed 2026-10-07)

- **Where from:** the generic-code lens (`generic/p3.ts`, `p5.ts`, `p6.ts`,
  `r6.ts`).
- **What a user hits:** `SelectResult` / `IncludeResult` map over the model's
  keys filtered by `keyof _Select`, keeping the model's required modifier, so a
  select key that may be absent is typed present:
  - the conditional-spread idiom
    `select: { id: true, ...(wantBody ? { body: true } : {}) }` types
    `body: string`; at runtime `a[0].body.length` throws "Cannot read properties
    of undefined" (run against the blog database);
  - the same for `include: { ...(want ? { Author: true } : {}) }`;
  - a helper taking `select: Select<PostModel>` gets a row claiming every column
    plus `Author`, `_count` and `_max`. Meanwhile a wide
    `include?: Include<PostModel>` in an options bag yields a row without the
    relation (safe, but the two disagree), and `select: { body: flag }` with a
    `boolean` is rejected (only `true`), so there is no sound way to select
    conditionally.
- **Candidate fix:** a key whose select value can be `undefined` becomes
  optional in the row (split the mapped type into required and optional halves
  over the model's keys, keeping B201's declaration links). Then decide whether
  `boolean` is accepted (Prisma does, typed optional). It is a breaking type
  change, so it belongs before 1.0. Pins in `type-tests.ts`, both directions.
- **Decision (2026-10-07, delegated by the user):** Make the row follow what can
  be absent, and accept `boolean`. A select / include / omit value of literal
  `true` keeps the key required; `false` drops it; `boolean` or an optional key
  makes it optional (`?:`) in the row. Runtime takes `false` as "not selected".
  A wide `Select<Model>` therefore gives an all-optional row, and a wide
  `include?:` gives optional relations instead of none. Why: a type that claims
  a field the runtime may not return is the worst kind of wrong, because it
  compiles and crashes in production. `boolean` is the natural spelling of
  "select this when …", what Prisma users write, and sound once the key is
  optional. The conditional spread keeps working. Breaking type change, so it
  belongs before 1.0 (the compiler points at every read that needs a check);
  B201's declaration links must survive (split the mapped type, still over the
  model's keys). Pins in `type-tests.ts` both directions; `compatibility.md` and
  `querying.md` note it.
- **Landed:** `results.ts#Picked` classifies a key of a select / include / omit:
  `'always'` (required, value never `false`/`undefined`), `'never'`, or
  `'maybe'` (a `boolean`, an optional key). `SelectResult` and `IncludeResult`
  split into required and optional halves, both still mapped over the model's
  keys with `as` (B201's links), and the pseudo-blocks (`_count`, `_avg`…) the
  same way. `omit` is `OmitFields<Model>` (`SelectScalarFields` with `boolean`)
  through `OmitResult`. An include or omit that may itself be `undefined` makes
  every key it names `'maybe'` (`PickedIn`), so a wide
  `include?: Include<Model>` gives optional relations; the client now passes
  `Q['select'] | undefined` through (it dropped to the default row before — a
  second unsoundness: `select: cond ? {…} : undefined` was typed the default
  row), and a possibly-undefined select resolves to the union. `Select` /
  `Include` take `boolean`. Runtime: `compile.ts#withoutUnselected`, called in
  the model client's `scoped`, drops `false` from every level once, so the
  compile, share scope, footprint and read-backs never see one; a misspelt key
  is still refused. `_count` keeps `true | { select }` (a boolean `_count` was
  not part of the decision; a conditional spread covers it). `bench:types`
  stayed under every ceiling. Pins: `type-tests.ts` (spread, boolean, `false`,
  relations, include, omit, wide select, wide include, undefined include and
  select), `unselected_test.ts`; `docs/querying.md` shows it, checked.

### B343 — `$transaction` rejects with the driver's raw error when its connection dies (landed 2026-10-07)

- **Where from:** the frozen-process lens (`frozen/idletx.ts`, `termtx.ts`).
- **What a user hits:** when the connection dies between two statements of a
  callback transaction — `pg_terminate_backend` (`57P01`),
  `idle_in_transaction_session_timeout` (`25P03`), or `CONNECTION_CLOSED` after
  a SIGSTOP — `$transaction` rejects with the driver's `PostgresError` /
  `Error`, not `ConnectionError`. `errors.md` lists `57P01` and
  `CONNECTION_CLOSED` under `ConnectionError`, so `instanceof ConnectionError` /
  `DatabaseError` miss it. The rejection lands while the callback is still
  running, and its next statement then fails with "this query was created inside
  a $transaction that
  has already rolled back — await it inside …" though it was awaited inside. A
  manual transaction's statement and `$commit`both reject with a raw`25P03`.
- **Candidate fix:** map the transaction-level rejection through the same
  classifier as statements; name the cause in the follow-up refusal ("the
  transaction's connection was closed by the server: …"); map the manual form's
  statement and `$commit` too. A rolled-back-by-the-server transaction is not a
  write of unknown outcome, so the `retry` knob could treat it as retryable —
  decide.
- **Decision (2026-10-07, delegated by the user):** Map it, explain it, and make
  the certain case retryable. The rejection `$transaction` raises for a dead
  connection goes through the statement classifier (`ConnectionError`, cause
  attached; `25P03` included, see B344). If cosmo had not yet sent `COMMIT`, the
  transaction certainly rolled back. Then the error is `retryable: true` and the
  `retry` knob re-runs the callback. A loss during or after `COMMIT` stays
  `retryable: false` (outcome unknown, as `errors.md` says). The follow-up
  refusal names the real cause ("its connection was closed by the server (57P01)
  — the transaction rolled back"). The manual form maps its statement and
  `$commit` errors the same way. Why: "unknown outcome" is the only reason
  connection loss is not retryable, and here cosmo knows the outcome. A failover
  mid-transaction is the case `retry` exists for, and its side-effect caveat is
  already documented.
- **Landed:** `ConnectionError.retryable` (constructor option, default `false`).
  `execute.ts#connectionLost` sets it inside any transaction scope (callback or
  manual) and says "the transaction rolled back".
  `transaction.ts#transactionLost` maps what `sql.begin` itself rejects with and
  what a manual `$commit` / `$rollback` meets: certain unless COMMIT was sent,
  where `25P03` still counts as certain (the server sends it only to an idle
  transaction). The default `retry.on` takes a retryable `ConnectionError`. A
  loss before COMMIT is stored on `Ended.lost`, and `refuseEnded` names it
  ("lost its connection (57P01) — the transaction rolled back"). Pins: three
  `faults_test.ts` steps — a backend terminated between statements (code,
  `retryable`, the refusal, the rollback, and `retry: true` committing on the
  second attempt), `25P03` on both forms, and a manual COMMIT on a dead
  connection (`retryable: false`, "unknown").

### B344 — `57P05` and `25P03` are not connection errors; a thawed process fails a read that never ran (landed 2026-10-07)

- **Where from:** the frozen-process lens (`frozen/frozen.ts`).
- **What a user hits:** `replicas.ts#NODE_GONE` covers class 08 and
  `57P01`–`57P03`. After a freeze longer than `idle_session_timeout` (a Lambda
  thaw, a laptop sleep; managed Postgres often sets it), the first read takes a
  pooled connection the server already closed and fails with a raw
  `PostgresError 57P05` ("terminating connection due to idle-session timeout") —
  a statement that never ran. Without a freeze the driver drops the reaped
  connection itself (held).
- **Candidate fix:** add `57P05` and `25P03` to the connection-gone set (so they
  are `ConnectionError`, and a replica is marked down). A statement answered by
  `57P05` before it ran is safe to re-send once on a fresh connection, reads and
  writes alike; decide whether cosmo does that or the driver.
- **Decision (2026-10-07, delegated by the user):** Both layers. cosmo adds
  `57P05` and `25P03` to the connection-gone set (`ConnectionError`; a replica
  that sends them is marked down). The driver fork re-sends a statement once, on
  a fresh connection, when the answer is `57P05` and the connection is not
  reserved (no transaction). Why the driver: Postgres sends `57P05` only to an
  idle session, so the statement certainly never ran. That is a fact about the
  connection, which the driver owns. Doing it there also covers `$execute`, the
  relay's and the live engine's own statements, which cosmo's execute layer
  never sees. `25P03` is never re-sent: it ends a transaction whose earlier
  statements are gone, so B343 handles it. Needs a fork release (v3.8.15) and
  the pin bump.
- **Landed:** `replicas.ts#NODE_GONE` is `08…|57P0[1235]|25P03`. Fork
  **v3.8.15** (tagged and pushed, `fc7eb0a`): `connection.js#unran` takes the
  statements a `57P05` answered off a non-reserved connection (not a cursor, not
  one already resent) when the socket errors or closes, and `resend` hands them
  to the pool's `handler` after `onclose` has moved the connection out of
  `busy`; their parameters are rebuilt from the arguments (Bind serializes in
  place). Two fork tests freeze the event loop past a 100 ms
  `idle_session_timeout`: a pooled read runs on a new backend, a reserved one
  fails `57P05`; both fail without the fix (verified). The fork suite: 317
  passed, 9 environment-bound skipped. The pin moved to `#v3.8.15` in
  `package.json`, the lockfile, `options.ts`'s message and its unit pins, and
  `docs/deployment.md`; the examples move with their next re-pin. A
  `faults_test.ts` step does the same through cosmo (skipped on 13, which has no
  `idle_session_timeout`).

### B345 — a database moved from 17 to 18 refuses every UPDATE/DELETE on a FULL-identity table with a stored generated column (landed 2026-10-07)

- **Where from:** the history lens (`upgrade/`, dump on 17, restore on 18).
- **What a user hits:** on 17, `subscription-setup --replica-identity-full` over
  a table with a stored generated column is correct. The publication's
  definition has no `publish_generated_columns` (17 lacks it), so after
  `pg_dump`/restore — or `pg_upgrade`, which carries the same definition — onto
  18 it is `none`. Every UPDATE and DELETE on the table then fails with `42P10`
  "Replica identity must not contain unpublished generated columns" (B82's
  shape). `$verify()` resolves clean; a cosmo update throws a raw
  `PostgresError` (42P10 passes through by contract) with no hint. Re-running
  `subscription-setup` (or `migrate`) on 18 repairs it. No guide covers moving a
  database to a new Postgres major.
- **Candidate fix:** `$verify()` (and the live engine's start-up check) on 18
  reports a FULL-identity table with an unpublished generated column in a cosmo
  publication, naming `cosmo subscription-setup`; map `42P10` with that DETAIL
  to a `CosmoError` with the same hint; a "moving to a new Postgres major" note
  in `deployment.md` (re-run `subscription-setup`; slots do not survive a dump,
  and only 17+ carries them through `pg_upgrade`).
- **Decision (2026-10-07, delegated by the user):** `$verify()` and the live
  engine's start-up check report it, and a deployment note covers moving majors;
  no error mapping by message text. On 18+, a model table with
  `REPLICA IDENTITY
  FULL` and a generated column the cosmo publication does
  not publish is a `$verify()` difference, and a `CosmoWarning` when the live
  engine starts. Both name `cosmo subscription-setup`. `deployment.md` gains
  "Moving to a new Postgres major": re-run `subscription-setup`; slots do not
  survive a dump, and `pg_upgrade` carries them only from 17. Why not map
  `42P10`: it is a generic SQLSTATE. Only the localised DETAIL text identifies
  this case, and `errors.md` already says message text is not a contract
  (`lc_messages` changes it). The catalog check is exact and runs before the
  first write fails.
- **Landed:** `verify.ts#unpublishedGenerated`, one statement: model tables with
  `relreplident = 'f'` covered by the client's publication (`puballtables` or
  `pg_get_publication_tables`, partition ancestors included) whose stored
  generated columns it does not publish (`pubgencols = 'n'`, read through
  `to_jsonb` as `subscription.ts` does) or that hold a virtual one. Each is a
  `kind: 'replication'` difference (a new member of `SchemaDifference.kind`)
  naming the columns and `cosmo subscription-setup`; `verifySchema` and
  `startVerification` take the publication, and a mismatch of only settings and
  replication differences keeps the server-side headline. The live engine runs
  it beside its stream at start and warns `unpublished-generated-columns` (new
  `CosmoWarningCode`). Pin: a `verify_test.ts` step on 18 (stored, then a
  virtual column; the warning from a fresh client's live start), skipped
  before 18. `docs/deployment.md` "Moving to a new Postgres major",
  `specs/metadata.md`.

### B346 — `generate --check` reports a current artifact as stale when it is checked out CRLF (landed 2026-10-07)

- **Where from:** the other-OS lens (`os/`).
- **What a user hits:** Git for Windows checks text out CRLF by default. With
  the artifacts in CRLF, `generate --check` says "stale — re-run
  `cosmo
  generate`" and exits 1 for a current artifact, so every Windows
  developer sees false drift on every `migrate`, and a Windows CI job running
  `--check` fails. Migration checksums already normalise CRLF
  (`split.ts#checksum`); the artifact comparison does not. The `.gitattributes`
  snippet in `migrations.md` has no `eol=lf`.
- **Candidate fix:** compare with `\r\n` normalised to `\n` (both the artifact
  and the base cache); add `eol=lf` to the documented `.gitattributes` lines.
- **Decision (2026-10-07, delegated by the user):** Compare with `\r\n`
  normalised to `\n` (artifact and base cache), and add `eol=lf` to the
  documented `.gitattributes` lines. Why: the migration checksum already made
  this choice (`split.ts#checksum`); line endings are a checkout artifact, not
  content.
- **Landed:** `json.ts#asWritten` (no BOM, `\r\n` → `\n`) wraps
  `generate.ts#readCurrent`, so `--check` and the "leave a current file alone"
  write both read through it. The base cache is parsed past a BOM
  (`cache.ts#parseCache`); its JSON already tolerates CRLF. `migrations.md`'s
  `.gitattributes` lines carry `eol=lf`, plus the artifact module. Pin: a
  `generate_test.ts` step rewrites the module and data CRLF with a BOM and
  `--check` stays current.

### B347 — code generic over a query piece does not compile, and `any` is no escape (landed 2026-10-07)

- **Where from:** the generic-code lens (`generic/p1.ts`, `p2.ts`, `p4.ts`,
  `p7.ts`, `club/anyq.ts`).
- **What a user hits:** every generic pass-through fails to compile:
  `<S extends Select<PostModel>>(select: S) => client.post.findMany({ select })`,
  the same for `include`, `where`, a whole `FindManyQuery`, a spread-and-extend
  wrapper, and generic `CreatePayload` / `UpdatePayload` data. The cause is
  `Q & Strict<Q, Shape>`: `StrictValue<S, …>` stays deferred on a type parameter
  (and `S extends Select<…>` does allow extra keys, so the compiler is right).
  The error is ten lines of `StrictValue` internals. The escapes fail too:
  `groupBy(q: any)` is TS2589 on any schema, and `findMany(q: any)` on a model
  that reaches a self relation is TS2615 "circularly references itself".
  `db[model]` with `model: K extends keyof Models` says "Expected 0 arguments,
  but got 1" (a union of overloaded signatures). `typing.md` has no section on
  generic code.
- **Candidate fix:** decide the supported shape. Options: an exported helper
  type a generic signature constrains with, so the strictness travels with the
  type parameter (Prisma's `Exact<A, Args<…>>` route); a documented cast recipe
  (to the wide shape, then `Result<Model, S>` back, sound once B342 lands); and
  `any` resolving to a plain row type instead of recursing. A `typing.md`
  section "Generic code" with whatever is chosen, checked by `check:docs`.
- **Decision (2026-10-07, delegated by the user):** Export the building blocks,
  document the recipe, and make `any` honest. No change to the client's own
  signatures. Export `Exact<Q, Shape>` (today's internal `Strict`, plus the
  `NoInfer` completion member) and a row type per read verb
  (`FindManyRow<Model, Q>`, `FindOneRow`, …: the `R` the client computes). A
  generic helper takes `q: Exact<Q, FindManyQuery<…>>`, casts once inside, and
  returns `QueryPromise<FindManyRow<Model, Q>[]>`. Probed
  (`probe/round20/generic/p8.ts`): unknown keys, top-level and nested, are
  rejected at the helper's call site; the caller gets the precise row; the body
  compiles. An `any` query yields rows typed `any` (detect `0 extends 1 & Q`)
  instead of TS2589 / TS2615. `typing.md` gains "Generic code": the recipe,
  `BaseClient` injection, and why `db[model]` with a generic model name is not
  supported (write per-model functions, or take the model client as a
  parameter). Why: TypeScript cannot prove a type parameter carries no excess
  keys, so any change that made cosmo's own calls accept one would drop the
  excess-key check for everyone. Moving the check to the helper's signature
  keeps it where the literal is written, and the one cast is sound once B342
  lands. The new exports join the 1.0 surface (`surface_test.ts`,
  `compatibility.md`).
- **Landed:** `query.ts#Exact` (public) and `results.ts#FindManyRow` /
  `FindOneRow` (public); the client's twelve row-returning signatures now name
  `FindManyRow<Model, Q>` (so the helper's row is the client's, literally). An
  `any` query: `FindManyRow` is `any`; `findOne` / `findMany` / `$raw` / `count`
  / `aggregate` / `groupBy` return before their knob conditionals; the TS2589
  came from `HavingByCheck` and the `orderBy` re-check over an `any` `by`, both
  now `unknown` for `any` (`GroupOrderCheck`). `docs/typing.md` "Generic code"
  (the refused obvious form, the recipe, why `db[model]` is not supported, a
  model client as a parameter), checked by `check:docs`. Pins in
  `type-tests.ts`; surface listing updated.

### B348 — a UTF-8 BOM breaks `cosmo.json` and flips a migration's checksum (landed 2026-10-07)

- **Where from:** the other-OS lens (`os/`).
- **What a user hits:** PowerShell 5's `Set-Content -Encoding UTF8` and older
  Notepad write a BOM. `cosmo.json` with one fails "invalid JSON … Unexpected
  token '﻿'", with the culprit invisible in the message. A migration file that
  gains or loses a BOM after it applied is "modified": `migrate` refuses with
  "integrity check failed".
- **Candidate fix:** strip a leading U+FEFF when reading the config, the entry
  and base files and migrations, and in `checksum`. An existing ledger row
  computed over a BOM must still match: compare against both spellings, or
  re-record on first sight.
- **Decision (2026-10-07, delegated by the user):** Strip a leading U+FEFF
  everywhere cosmo reads a file it parses (config, entry, base, cache,
  migrations) and in `checksum`. A ledger row recorded over a BOM is matched
  against the legacy checksum too; when only that one matches, it is re-recorded
  silently (the content is identical). Why: a BOM is an encoding marker, not
  content, and the CRLF precedent already says checkout noise must not change a
  migration's identity.
- **Landed:** `json.ts#withoutBom` in `config.ts#readIfExists`, `parseCache`,
  the artifact comparison (`asWritten`), and `split.ts#checksum`.
  `split.ts#legacyChecksum` is the pre-B348 hash of a file with a BOM —
  `sha256('\ufeff' + normalized)` — which covers both a file that kept its BOM
  and one that lost it; `MigrationFile.legacyChecksum`, and `planMigrations`
  counts a row matching it as applied and lists it in `Plan.rechecked`, which
  `migrate` re-records silently (not on `--dry-run`). Pins: `split_test.ts`, a
  `migrate_test.ts` step (a BOM gained after apply; a ledger row set to the
  legacy hash, re-recorded; the BOM removed again), a `config_test.ts` case.

### B349 — aggregates refuse `CustomSql` columns (landed 2026-10-07)

- **Where from:** the real-queries lens (`club/aggc.ts`; pgexercises facrev,
  facrev2, facrev3, classify, payback).
- **What a user hits:** `by` takes an argless `CustomSql` column, but `_sum` /
  `_avg` / `_min` / `_max` (in `groupBy` and `aggregate`) take only real numeric
  or comparable columns. "Revenue per facility" — `sum(slots * price)` — needs a
  JS loop over every booking, or `$execute`.
- **Candidate fix:** accept argless
  `CustomSql<number | bigint | string(decimal)
  | Date>` in the aggregate
  pickers, typed like a column of that carrier (lands after B341's casts). Live
  footprint: the expression reads the whole table, as it does in `where`.
- **Decision (2026-10-07, delegated by the user):** Build it, after B341.
  Argless `CustomSql` columns of carrier number, bigint, decimal string and Date
  join the aggregate pickers, typed like a real column of that carrier (`_avg` /
  `_sum` numeric only; `_min` / `_max` also Date and string). The live footprint
  is the whole table, as in `where`. Why: `by` already takes them, so grouping
  by an expression but not summing one is an arbitrary hole. The revenue report
  is the canonical aggregate query.
- **Landed:** `inputs.ts#AggCustomSqlKey` (argless `CustomSql` keys of a
  carrier), `AggNumericFields` for `_avg` / `_sum`, and `MinMaxFields` widened;
  `having` and the aggregate `orderBy`/`$ref` paths follow. The runtime needed
  nothing: `agg.ts` never refused a custom column, `aggregateExpr` already wraps
  `colRef`, and B341's parentheses keep `sum((a * b))` right. "Decimal string"
  has no spelling on a `CustomSql` (carriers are unbranded: `carrierDecode`
  gives `number`, `string`, `boolean`, `bigint`, `date`), so a `numeric`
  expression is declared `CustomSql<number>` and summed as `float8`; the guide
  sends an exact sum to a generated column. `specs/custom-columns.md` reverses
  its 2026-09-25 closure. Pins: `custom_sql_test.ts` (SQL and decode),
  `type-tests.ts` (both directions); the probe's revenue-per-facility query
  runs.

### B350 — same-tick `findOne`s are one statement each (landed 2026-10-07)

- **Where from:** the libraries lens (`libs/app.ts`).
- **What a user hits:** a GraphQL resolver loading each post's author: 14
  parallel `findOne({ where: { id } })` are 14 statements. Prisma batches
  same-tick `findUnique` into one query, and `from-prisma.md` does not say that
  is gone. DataLoader with `id: { in }` makes it one (held), but no guide shows
  the recipe.
- **Candidate fix:** either auto-batch same-tick `findOne` by one unique key
  with an identical shape into one `= any($1)` statement (Prisma's approach;
  live and cache footprints unchanged per caller), or document the DataLoader
  recipe in `typing.md` and `from-prisma.md`. The user's call.
- **Decision (2026-10-07, delegated by the user):** Document the DataLoader
  recipe now; no auto-batching before 1.0. `typing.md` (or a short "N+1" section
  in `querying.md`) shows DataLoader over `findMany({ where: { id: { in } } })`
  with the order-restoring map. `from-prisma.md` says Prisma's implicit
  `findUnique` batching is gone, and points there. Why: auto-batching has to
  decide what happens to per-call `signal`, `label`, `queryTimeout`, `onQuery`
  events, tenant scope, `lang`, soft delete, a transaction client and one
  failing key. Every one of those is a 1.0-surface decision for a convenience.
  DataLoader is the ecosystem's standard and makes the per-request cache
  explicit. Auto-batching stays possible later as an additive minor.
- **Landed:** `docs/querying.md` "Batching point reads (N+1)" — the
  order-restoring `findMany` batch (checked) and the DataLoader wrapper (a
  `docs-check: skip` block: the example project has no `dataloader`) — and
  `docs/from-prisma.md` says the same-tick batching is gone, in "Reading" and in
  "Not in cosmo".

### B351 — nothing says what cosmo does not express (landed 2026-10-07)

- **Where from:** the real-queries lens (10 of the 64 table questions).
- **What a user hits:** window functions over a result (`rank`, `ntile`,
  `row_number`), `UNION`, `ROLLUP`, recursive CTEs and arithmetic over
  aggregates have no typed form, and `$raw` cannot carry extra columns. The
  answer is `$execute`, untyped, and no guide says so.
- **Candidate fix:** a `querying.md` section that names these and shows
  `$execute` with a typed row (`sql<Row[]>`…) and `.values()`; consider whether
  `$raw` should admit extra columns typed by the caller.
- **Decision (2026-10-07, delegated by the user):** A guide section, no `$raw`
  extension. `querying.md` gains "Beyond the typed builder": window functions,
  `UNION`, `ROLLUP`, recursive CTEs and arithmetic over aggregates go through
  `$execute` with the driver's typed tag (`client.$execute<Row[]>` … ) and its
  decode differences (naive timestamps, `numeric` as string) stated, with one
  worked example (rank over a grouped sum). Why: `$raw`'s contract is "rows of
  this model". Extra columns would need declared carriers and a second decode
  path, which is a feature design, not a fix. The real gap is that users are not
  told where to go.
- **Landed:** `docs/querying.md` "Beyond the typed builder": the cases,
  `client.$execute<Row[]>` with a rank over a grouped count (checked, and run by
  `check:docs --run`), the decode differences, and `$raw` for a result that is
  one model's rows.

### B352 — no doc states which OSes the CLI supports; `pull` appends LF to a CRLF entry file (landed 2026-10-07)

- **Where from:** the other-OS lens.
- **What a user hits:** `compatibility.md` names Postgres, Node, Deno, Bun,
  workerd and TypeScript, but no operating system; Windows and macOS are neither
  promised nor excluded. Separately, `pull` appends its stub lines with `\n` to
  an entry file that uses `\r\n`, leaving mixed line endings.
- **Candidate fix:** the user decides the OS line for 1.0 (and whether CI adds a
  Windows job). Keep the entry file's own line ending when appending.
- **Decision (2026-10-07, delegated by the user):** Linux, macOS and Windows are
  supported for the CLI and the client, and CI proves Windows and macOS with a
  smoke job. `compatibility.md` states it: Linux is where the full suite runs;
  macOS and Windows run the unit suite plus a CLI smoke on GitHub-hosted runners
  (not khidmat), Windows with `core.autocrlf=true`. The smoke is migrate → pull
  → generate → `generate --check` → seed against the runner's own Postgres, in a
  path with a space, on the same triggers as `pg-matrix` (weekly, tags,
  version-sensitive pushes) to bound cost. `pull` keeps the entry file's own
  line ending when it appends. Why: Node and Deno are cross-platform, and the
  only breakage found was line endings and a BOM (B346, B348), both cheap.
  Excluding Windows would turn users away for no technical reason, and stating
  support without a job would be a promise nobody checks.
- **Landed:** `docs/compatibility.md` "Where it runs" names Linux, macOS and
  Windows. `pull` appends its stubs in the entry file's own line ending (pinned
  by a `roundtrip_test.ts` step). The smoke is `tests/smoke/run.ts` over a
  committed project in `tests/smoke/cosmo smoke #1 %41 ü/` (migrations — one
  starting with a BOM —, entry, seed, and the generated base, cache and
  artifact): migrate, `generate --check` over the files as checked out, pull,
  generate, `--check`, `migrate status`, seed, each as a process. `os-smoke.yml`
  runs the unit suite and the smoke on `macos-latest` and `windows-latest`
  (Windows with `core.autocrlf=true`; Postgres from the image's `PGBIN` or
  Homebrew), on pg-matrix's triggers; `ci.yml` runs the smoke on Linux on every
  push so its committed artifacts cannot go stale unseen. Verified locally on
  Linux, and with every project file converted to CRLF; **the macOS and Windows
  jobs have not run yet** — they first run when this reaches GitHub.

## The WAL's odd shapes, a real-world schema, types against runtime at random, isolation under real anomalies (assessment 2026-10-07, nineteenth round; landed 2026-10-07)

Four lenses no round had run, inline, judged against the 1.0 bar. Probes are in
`probe/round19/` (git-excluded). The scratch databases are `cosmo_probe_r19_*`,
on `cosmo-postgis` (PG 18, port 5433) and on two throwaway containers:
`cosmo-r19-wal` (PG 18, port 5440, `max_prepared_transactions=20`, which holds
the GitLab schema) and `cosmo-r19-pg13` (PG 13, port 5441).

- **The WAL's odd shapes.** Live queries fed what the decoder rarely sees, with
  a fresh read as the oracle after each shape. The shapes were transactions
  spilled past `logical_decoding_work_mem = 64kB` and streamed before commit,
  their aborts, rolled-back savepoints, nested savepoints, 60 subtransactions
  half rolled back, 2PC (`COMMIT PREPARED` / `ROLLBACK PREPARED`, big and
  small), `TRUNCATE … CASCADE` inside a streamed transaction, and a streamed
  transaction interleaved with small commits (`wal1.ts`). They ran on all four
  transports (direct, durable slot, relay, relay matching) and on PG 13's
  protocol v1. Then replica identity flipped under a running client
  (DEFAULT→FULL→USING INDEX→NOTHING, and FULL→DEFAULT against the artifact),
  unchanged TOAST in update images (plain and FULL), and DDL while live
  (`wal2.ts`). Then one 1M-row transaction (`wal3.ts`), changes applied by a
  Postgres subscription, which carry an Origin message (`wal4.ts`), and two
  relays on one cluster (`slotclash*.ts`).
  - **Held:** every shape on every transport, PG 13 included. An abort or a
    rolled-back savepoint costs no refresh. Identity drift warns and degrades
    (the relay logs it in matching mode). TOAST `undefined` keeps candidates.
    The direct transport takes a 600k × 1 KB transaction at 301 MB peak.
  - **The yield:** the relay loses a big enough transaction (B330), and relays
    on two databases form a phantom set (B333).
- **A real-world schema.** GitLab's `db/structure.sql` (1,464 tables, 391
  triggers, 337 functions, 105 partitioned tables): pull, generate, type-check,
  writes through its triggers and partitions, then `subscription-setup` and live
  queries (`gl1.ts`–`gl4.ts`, project in `gl/`).
  - **Held:** pull 3.2 s, generate 5.7 s, 585 MB peak; 1,105 models; a user file
    cold-checks in 11.8 s; `createClient` 77 ms; `$verify` 338 ms;
    `subscription-setup` 1.5 s, with the TRUNCATE mark trigger on 374
    partitions. Trigger-assigned ids round-trip, nested creates included. Live
    queries on a partitioned table hold through a partition attached while live.
  - **The yield:** duplicate foreign keys break every pull after the first
    (B331); compound foreign keys get `Ref` names that hide which is which
    (B334); NOT NULL spelled as a CHECK is read as nullable (B336).
- **Types against runtime at random.** A seeded generator driven by the
  artifact's own column and relation tables, over the e2e fixture (custom
  columns, i18n, polymorphic, soft delete, every decode family). It runs random
  reads (select/include/omit to depth 3, `_count`, relation aggregates,
  `aggregate`, `groupBy`) and writes in a rolled-back transaction (update,
  delete, upsert, restore with random projections), plus targeted shapes
  (`lang`, `withDeleted`, cursor, `distinct`). Each result is emitted as a
  literal (`Date`, `bigint`, `Uint8Array` spelled as such) and assigned to the
  call's inferred type. Each call cosmo refused becomes a `@ts-expect-error`
  (`types/gen.ts`, `types/triage.py`; seeds 1–8, about 2,200 calls).
  - **Held:** value kinds, nullability and keys for every decode family at every
    depth; `uuid`/`boolean` in `_min`/`_max` refused by both sides; a
    polymorphic `select` without its discriminator types as the members' common
    keys, which is sound and documented.
  - **The yield:** soft-deleted to-one targets (B332), streams inside a
    transaction (B329, found by the write half), tsvector projection at runtime
    (B335), the discriminator column (B337), two refusal mismatches (B338), rows
    with no translation (B339).
- **Isolation under real anomalies.** A barrier on the first attempt forces the
  overlap (`iso1.ts`, `iso2.ts`): write skew at three settings, 200 concurrent
  transfers under `serializable` + retry with a live sum watching, 50
  lost-update increments under `repeatable read`, a deadlock pair, a 40001
  caught by user code, and a statement failure swallowed before COMMIT.
  - **Held:** write skew happens at read committed (20/20 shifts emptied, so the
    harness overlaps) and never under `serializable`. Retry turns 20 failures
    into 0. Transfers keep their sum across 1,110 attempts, with commit-time
    40001s retried. RR increments come out exact. A deadlock retries to two
    successes. A 40001 the body caught is still retried. The callback form
    rethrows a swallowed failure instead of committing.
  - **The yield:** the manual form's `$commit` reports success for a transaction
    Postgres rolled back (B328).

### B328 — `$commit` resolves on a transaction Postgres rolled back (landed 2026-10-07)

- **Where from:** the isolation lens (`probe/round19/iso2.ts`, case b2).
- **What a user hits:** on the manual form, a statement fails, the caller
  catches it (a helper that logs and swallows, an "optional" insert), and calls
  `$commit()`. Postgres answers a COMMIT in an aborted transaction with
  `ROLLBACK`, not an error. `client.$commit` (`transaction.ts`, `finish`) sends
  `commit` and never reads the reply, so it resolves, records `committed` and
  flushes the self-write marks. Nothing was written. Repro: insert a ledger row,
  swallow a unique violation, `$commit()`. It resolves, and the ledger goes 0
  → 0. The callback form gets this right: it rethrows the swallowed error.
- **Candidate fix:** check the command tag `commit` returns. On `ROLLBACK`,
  reject with `TransactionAbortedError`, with the first failure the transaction
  saw as `cause` (it is tracked for the callback form), count it in
  `commitErrors`, and drop the marks. Pin it e2e.
- **Decision (2026-10-07, delegated by the user):** Fix as proposed; no contract
  choice. Read COMMIT's command tag; on `ROLLBACK` reject with
  `TransactionAbortedError` (cause: the first failure), count a commit error,
  drop the buffered marks.
- **Landed:** `transaction.ts#finish` returns COMMIT's command tag, and
  `$commit` rejects with `TransactionAbortedError` when it is `ROLLBACK` ("the
  transaction was aborted by `model.verb (Name)` and Postgres rolled it back"),
  counting a commit error and dropping the marks. The cause is the transaction's
  last recorded failure, the one right after savepoint recovery; a raw
  `$execute` failure the body swallowed leaves no cause, and the message then
  names no statement. Pinned e2e in `transaction_test.ts`.

### B329 — every bulk mutation stream inside a transaction never settles (landed 2026-10-07)

- **Where from:** the types lens's write half
  (`probe/round19/types/
  stream_probe.ts`, `stream_manual.ts`).
- **What a user hits:** `tx.topic.createMany({ data, stream: true, select })`
  inside a `$transaction` callback or a manual transaction never resolves,
  whether awaited or iterated. The same goes for `updateMany` and `deleteMany`
  streams. The identical call on the root client returns at once. The types
  accept it, and `mutations.md` describes a stream's `finish` reporting whether
  "the enclosing transaction committed", so it is meant to work. No session
  shows as waiting on the server, so the hang is in the client. The stream opens
  its own transaction with `core.sql.begin` (`stream.ts`, the IIFE after
  `runSlice`), while the non-stream chunked `createMany` (`ownTransaction`)
  works inside a transaction (2,500 rows, rolled back cleanly). No test runs a
  mutation stream on a transaction client.
- **Candidate fix:** on a transaction client, run the stream's slices on the
  transaction's connection in a savepoint (all-or-nothing: one savepoint;
  `continueOnError`: per-row savepoints as today), and report `committed` only
  after the enclosing COMMIT. If that is not wanted, refuse it at the type and
  at runtime with a message. A hang is the one wrong answer. Pin it for all
  three verbs on both transaction forms.
- **Decision (2026-10-07, delegated by the user):** Make streams work inside a
  transaction, not refuse them. On a transaction client the stream runs on the
  transaction's own connection inside a savepoint (all-or-nothing: one savepoint
  released at the end; `continueOnError`: a savepoint per row, as today).
  `finish` reports `committed: false` there, because its rows commit with the
  enclosing transaction; the spec and guide say so. Why: the types already allow
  it, `mutations.md` already describes a stream inside an enclosing transaction,
  and a bulk import or claim that is part of a larger unit of work is exactly
  where a stream is wanted. Refusing would remove a feature to avoid a bug.
- **Landed:** `stream.ts` runs the stream's work in a savepoint when the client
  is a transaction client (`inSavepoint`): the driver's `tx.savepoint` on the
  callback form, because the driver's `begin` scope records any failed statement
  outside one as fatal, and plain `SAVEPOINT` / `ROLLBACK TO` / `RELEASE`
  statements on the manual form's reserved connection, which has no `savepoint`.
  `continueOnError` keeps its per-row savepoints inside the stream's own.
  `finish` reports `committed: false` inside a transaction, and an awaited
  stream resolves on success rather than on commit. Pinned e2e for all three
  verbs on both forms (`mutation_test.ts`).

### B330 — the relay loses a transaction too big to frame, and pins its slot (landed 2026-10-07)

- **Where from:** the WAL lens (`probe/round19/wal3.ts`,
  `MODE=relay-match
  N=600000 PAY=1000`).
- **What a user hits:** `Relay.consume` (`src/relay/mod.ts`) buffers every
  change of a transaction until COMMIT, then `JSON.stringify`s it into one
  frame. Past V8's string limit (~512 MiB of JSON: 600k rows × 1 KB here) that
  throws `RangeError: Invalid string length`. The fork logs "Transaction handler
  failed — replication slot … cannot advance". Then:
  - no app hears anything: a live `count` stays at 0 against a real 120,000,
    with no error event and no reset;
  - the slot stays pinned at that LSN while later transactions keep flowing, so
    WAL grows without bound;
  - every relay restart replays the same poison transaction.

  Below the limit the cost is still the transaction's size. One 1M-row
  transaction (100 B rows) peaked at 1.37 GB RSS with the relay and the app in
  one process, against 258 MB direct, and 0.94 GB in matching mode, which needs
  no row images at all. Without matching, the 152 MB of frames passed the 8 MiB
  `socketBytes` cap, so every app was disconnected and reset.
- **Candidate fix:** bound what a transaction may buffer (`relay.txBytes`,
  default a few MiB). Past it, stop keeping that table's rows and put the table
  in the frame's `doubtful` set, the whole-table mark the `m` path already
  carries. Matching connections then get table-level marks and the rest a frame
  with no rows for it. Memory becomes O(budget), the frame stays small, and the
  slot advances. Pin it with a transaction past the budget: live correct, RSS
  bounded, slot confirmed past it.
- **Decision (2026-10-07, delegated by the user):** Add `relay.txBytes` (flag
  `--tx-bytes`), default 4 MiB of encoded change per transaction. Past it, the
  relay stops keeping that transaction's rows and sends its tables as
  whole-table doubt (the existing `doubtful` path) in both modes. Why 4 MiB:
  below the 8 MiB `socketBytes` default, so one transaction alone can never trip
  the backlog disconnect, and far below V8's string limit. A transaction that
  large refreshes most queries on its tables anyway, so the precision lost is
  small, while memory becomes bounded and the slot always advances.
- **Landed:** `RelayOptions.txBytes` (`relay.txBytes`, `--tx-bytes`, default 4
  MiB). `consume` sums each change's encoded size; past the budget it drops the
  rows it kept, keeps none after, and adds every table the transaction touched
  to `doubtful`, so both modes get whole-table marks. `/metrics` gains
  `oversized` and the Prometheus text `oversized_transactions_total`. The
  original repro (600k × 1 KB in matching mode) now holds: `oversized` 1, the
  live count reaches 600,000, the relay's RSS peaked at 392 MB, and the slot is
  confirmed at the head; the 152 s catch-up is the walsender decoding the
  transaction. `relay_match_test.ts` runs its relay at 64 KiB and pins a
  2,000-row transaction past it in both modes.

### B331 — two foreign keys on the same columns break every pull after the first (landed 2026-10-07)

- **Where from:** the real-schema lens (GitLab `project_saved_replies`:
  `fk_0ace76afbb … NOT VALID ON DELETE CASCADE` beside `fk_rails_0ace76afbb`,
  the state a Rails FK swap leaves; `probe/round19/dupfk.ts`).
- **What a user hits:** with two FKs over `(proj_id) → proj(id)`, the first pull
  names them `Proj`/`ProjRef` (and `RepliesViaProj`/`RepliesViaProjRef`). The
  second pull, on an unchanged database, reports `Proj` and `RepliesViaProj`
  "gone since the last pull (its foreign key is gone)" and emits `ProjRef` twice
  on the model and `RepliesViaProjRef` twice on the target. `generate` then
  fails on `TS2300: Duplicate identifier`, and every pull after that repeats it.
  The cache appears to key relations by column shape, so both FKs claim the same
  cache entry. GitLab has this on several tables (`p_ci_builds` has three FKs to
  `p_ci_pipelines`).
- **Candidate fix:** treat FKs with identical `(columns → target columns)` as
  one relation: emit it once and have the cache record the set. A second
  constraint on the same columns describes the same relationship. If both must
  stay, key the cache by constraint name with the shape as a fallback. Either
  way, pin "pull twice, no diff" for the shape.
- **Decision (2026-10-07, delegated by the user):** Merge FKs with identical
  `(columns → target columns)` into one relation, and record the strongest of
  their actions (any cascade or set-null counts, for B320's same-statement
  marks). Why: two constraints on the same columns describe one relationship;
  Postgres enforces both, but there is only one related row. Two names
  (`Proj`/`ProjRef`) for one relation would be noise users must learn to ignore,
  and the duplicate is usually transient (a Rails FK swap), so a name tied to it
  would vanish on the next migration.
- **Landed:** `introspect.ts#mergeDuplicates` merges foreign keys with the same
  `(schema, table, column pairs)` into one, keeping the strongest
  `onDelete`/`onUpdate` (cascade, then set null, then set default). It runs on a
  table's own keys and on the keys lifted to a partitioned parent. Pinned in
  `fk_actions_test.ts` (one `Project` relation, `onDelete: 'cascade'`, and a
  second pull that changes nothing), and every merge arm is pinned in
  `relations_test.ts` (the order Postgres returns the keys in decides which arm
  the e2e takes); the round's repro pulls clean three times over.

### B332 — a soft-deleted to-one target comes back `null` under a non-null type (landed 2026-10-07)

- **Where from:** the types lens (seeds 2–8: `friendShip.Friend`,
  `video.Author`; `soft-delete.md` "Edge cases").
- **What a user hits:** a belongsTo over a NOT NULL FK, or a hasOne, whose
  target model has `DeletedAt` types as the target row. When the target is
  soft-deleted the runtime returns `null`, which the spec states for includes,
  filters and order keys. `comment.Author.name` compiles and throws on the first
  comment whose author was deleted. `select`, `include` and every depth agree;
  `withDeleted: true` on the relation gives the row.
- **Candidate fix:** in `Result`, a to-one relation whose target has a
  `DeletedAt` key is `| null` unless the relation's argument carries
  `withDeleted: true`. Most callers of a soft-deletable target will need a
  narrowing they lack today, which is the point. The 1.0 surface must carry it,
  and `compatibility.md`'s notes should say so. Pin both directions in
  `type-tests.ts`.
- **Decision (2026-10-07, delegated by the user):** Type a to-one relation
  (belongsTo or hasOne) whose target model has a `DeletedAt` key as `| null`,
  unless that relation's argument says `withDeleted: true`. Why: `null` is the
  specified, normal runtime result whenever a target is soft-deleted; it is not
  corrupt data. The type must say so, or user code crashes in production on the
  first deleted author. It is a breaking type change, which is why it belongs
  before 1.0, and the compiler points to every place that needs a narrowing.
  Pins in `type-tests.ts`; the guide and `compatibility.md` note it.
- **Landed:** `results.ts#ResolveRelation` adds `null` to a to-one relation
  whose target has a `DeletedAtKey`, unless the relation's argument is
  `{ withDeleted: true }`. Pins in `type-tests.ts` (`_b332*`, both directions,
  nested); the existing pins that read through a soft-deletable target narrow
  first now. `soft-delete.md` (guide and spec) and `compatibility.md` say so.

### B333 — relays on two databases with one slot name form a phantom HA set (landed 2026-10-07)

- **Where from:** the WAL lens (`probe/round19/slotclash.ts`, `slotclash2.ts`).
- **What a user hits:** slot names are cluster-wide, and the default is
  `cosmo_relay_<publication>`. Two apps on two databases of one cluster that
  both keep the default publication `cosmo` therefore share `cosmo_relay_cosmo`.
  The second relay gets "already streaming to pid … — another relay is running
  on it; … or pass --ha to stand by and take over". With `--ha`, the two treat
  each other as one set: `observe()` matches the slot by name without its
  database, and peers come from a cluster-wide `pg_stat_activity` scan. Relay A
  listed B as its standby. Given B a higher priority, A **demoted itself**
  ("relay … outranks this process — handing the slot over"), and B could never
  take a slot that "was not created in this database". So A's apps went dark,
  with nothing in the database wrong. `relay-ha.md` pins "a slot belonging to
  another database as a loud start failure" only for a free slot.
- **Candidate fix:** select `s.database` in `observe()`. A slot in another
  database is a start failure on every path (free, held, `--ha`) naming both
  databases and `relay.slot`. Filter peers by `datname = current_database()`.
  Consider a default slot name that includes the database. That changes the name
  an existing deployment resumes from, so it would be an upgrading note or a 1.0
  decision.
- **Decision (2026-10-07, delegated by the user):** Keep the default slot name;
  add the loud checks. `observe()` reads the slot's database, and a slot
  belonging to another database fails start on every path (free, held, `--ha`),
  naming both databases and `relay.slot`. HA peers are filtered to the same
  database. Why not rename the default: an existing relay upgraded to a new
  default name would create a new slot and leave the old one behind, and an
  abandoned slot pins WAL until the disk fills. That trade is worse than the
  collision, which the checks turn into a clear start-up error with the fix in
  it.
- **Landed:** `cli/relay.ts#observe` reads the slot's database and
  `current_database()`, and a slot in another database fails start on every
  path, naming both databases and suggesting `cosmo_relay_<pub>_<db>` as
  `relay.slot`. Peers are filtered to `datname = current_database()`. Pinned in
  `relay_ha_test.ts` (a second database's relay on the same slot name is no peer
  and is refused). The foreign-slot step used to be the only one that reached
  the acquisition's rethrow of a `START_REPLICATION` failure, which the new
  check now stops earlier; the gate caught it, and a step with a `test_decoding`
  slot under the name reaches it now.

### B334 — compound foreign keys are named after the target, with `Ref` to tell them apart (landed 2026-10-07)

- **Where from:** the real-schema lens (GitLab `p_ci_builds`).
- **What a user hits:** `belongsToName` (`relations.ts`) derives a name from the
  column only for a single-column FK. A compound FK takes the target's name, and
  a collision appends `Ref` in FK order. On `p_ci_builds`, `PCiPipeline` is the
  auto-canceled-by pipeline
  (`(auto_canceled_by_partition_id, auto_canceled_by_id)`), `PCiPipelineRef` the
  build's own (`(partition_id, commit_id)`), and `PCiPipelineRefRef` the
  upstream one. `include: { PCiPipeline: true }` reads the wrong pipeline, and
  nothing in the name says so. The same rule names cosmo's own tenancy shape,
  `(tenant_id, assignee_id)` and
  `(tenant_id, reporter_id) → users(tenant_id,
  id)`, as `User`/`UserRef`.
- **Candidate fix:** for a compound FK, drop the pairs whose local and foreign
  names are equal (the shared partition or tenant column) and apply the
  single-column rule to what is left: `auto_canceled_by_id → id` gives
  `AutoCanceledBy` and `commit_id` gives `Commit`. Fall back to the target name
  only when that does not narrow to one column. Names already in a cache stay
  (B318's hold), so only new relations and fresh projects move.
- **Decision (2026-10-07, delegated by the user):** Adopt the new rule for new
  names only. For a compound FK, drop the pairs whose local and foreign column
  names are equal (the shared tenant or partition column) and name from what is
  left with the single-column rule; fall back to the target's name when that
  does not leave exactly one column. Names a cache already holds stay (B318), so
  no existing project's code moves. Why: the current names are actively
  misleading (`PCiPipeline` reads as "the build's pipeline"), and cosmo's own
  recommended tenancy shape produces exactly these compound FKs.
- **Landed:** `relations.ts#belongsToName` drops the pairs whose names are
  equal, applies the single-column rule when one is left, and otherwise names
  the relation from a prefix every remaining local column shares as
  `<prefix>_<foreign column>`. That last rule goes beyond the decision: without
  it, the decision's own example
  (`(auto_canceled_by_partition_id,
  auto_canceled_by_id) → (partition_id, id)`)
  leaves two pairs and would keep the target's name; with it, it is
  `AutoCanceledBy`. Pinned in `relations_test.ts`
  (`AutoCanceledBy`/`Commit`/`Pipeline`, `Assignee`/`Reporter`).

### B335 — the runtime projects a tsvector column the types refuse (landed 2026-10-07)

- **Where from:** the types lens (`probe/round19/types/tsv_probe.ts`).
- **What a user hits:** `full-text-search.md` makes a search column
  filter/order-only: "never selectable … or `omit`-able". The types enforce that
  at top level and nested. The runtime accepts `select: { search: true }` at any
  depth and returns the lexeme text (`'content':4B 'hello':1A,2B`), and accepts
  `omit: { search: true }`. A JS caller, an `as any`, or a query built from
  request input gets output the contract says never exists.
- **Candidate fix:** refuse it in projection intake, the way a custom column
  without its args is refused, with a message naming the spec. Pin select,
  nested select and omit.
- **Decision (2026-10-07, delegated by the user):** Refuse at runtime, in
  projection intake, for `select` at any depth and for `omit`, naming
  `full-text-search.md`. Why: the types already refuse it, and the house rule is
  that the runtime refuses what the types refuse, so JS callers and
  request-built queries get the same contract.
- **Landed:** `compile.ts#refuseSearchColumn` refuses a tsvector column in
  `select` (any depth) and `omit`, naming `full-text-search.md`. Pinned in
  `input_refusals_test.ts`. `relay_match_test.ts`'s generated-column step
  selected the search column; it now watches it through a `search` filter.

### B336 — a NOT NULL spelled as a validated CHECK pulls as nullable (landed 2026-10-07)

- **Where from:** the real-schema lens (GitLab:
  `CHECK ((project_id IS NOT
  NULL))` on `p_ci_pipelines`,
  `project_namespace_id` on `projects`, `work_item_type_id` on `issues`).
- **What a user hits:** adding NOT NULL to a big table online means a
  `CHECK
  (col IS NOT NULL) NOT VALID`, then `VALIDATE`. Many teams stop there,
  and Postgres itself honors such a check when it later sets NOT NULL. `pull`
  types the column `Nullable` and optional in `create`, so a missing value
  type-checks and fails at runtime with a check violation.
- **Candidate fix:** in introspection, a **validated** single-column check whose
  expression is exactly `col IS NOT NULL` makes the column non-null. A
  `NOT VALID` one stays nullable. Pin both.
- **Decision (2026-10-07, delegated by the user):** Read a validated
  single-column `CHECK (col IS NOT NULL)` as NOT NULL; a `NOT VALID` one stays
  nullable. Why: once validated, Postgres guarantees no row breaks it (it uses
  the same proof to skip the scan in `SET NOT NULL`), so the type is simply more
  accurate. An unvalidated one may still have NULL rows, so treating it as NOT
  NULL would make the types lie.
- **Landed:** the column query reads `nullable` as `NOT attnotnull` and no
  validated single-column check whose `pg_get_expr` is exactly
  `(col IS NOT NULL)` (the format checked on PG 13 and 18). Pinned in
  `pull_test.ts` with a validated and a `NOT VALID` check.

### B337 — a polymorphic discriminator reads as the map's keys but writes as any string (landed 2026-10-07)

- **Where from:** the types lens (seed 7, q288/q305).
- **What a user hits:** `Tagging.taggableType` reads as `'Article' | 'Video'`
  (the discriminator map, for narrowing), but `update`/`create` accept any
  string. Writing `'w91'` succeeds, and the row then reads typed as a map key,
  with `Taggable` non-null and `null` at runtime. The spec's non-goal
  ("write-side correlation") is about pairing `entity` with `Record`'s target,
  not about the column accepting values outside the map.
- **Candidate fix:** narrow the discriminator column's write type to the map's
  keys (a column whose Postgres enum already says so is unaffected). The read
  type would stay narrow, which is right once writes are. Rows written outside
  cosmo are the B339 question.
- **Decision (2026-10-07, delegated by the user):** Narrow the discriminator
  column's write type to the map's keys, and refuse an unmapped value at runtime
  too. Why: the read type already promises the column is one of those keys, and
  that promise only holds if writes keep it. Accepting any string on write makes
  cosmo's own writes break its own read types. Breaking only for code that
  writes values no read could ever narrow on.
- **Landed:** `inputs.ts#DiscWrite` narrows the discriminator in `CreatePayload`
  and `UpdatePayload` to the map's keys (null where the column allows it, a
  column reference on update). At runtime `payload.ts` refuses an unmapped value
  at bind time, so a statement-cache hit is checked too, and on the `createMany`
  batch path, naming the path (`data[0].taggableType`) and the keys; that check
  replaces the column's family check, which it is stricter than. Pins in
  `type-tests.ts`, e2e in `mutation_test.ts`.

### B338 — two calls the types accept that the runtime always refuses (landed 2026-10-07)

- **Where from:** the types lens (`f52`/`f13`/`f117`; `f235`/`f248`,
  `empty2.ts`).
- **What a user hits:**
  - `client.apiKey.aggregate({})` type-checks; the runtime refuses ("needs at
    least one aggregate block").
  - `upsert({ where, update: {}, create: {} })` on a model whose columns are all
    optional type-checks; the runtime refuses "create needs at least one column
    in this position". Yet `create({ data: {} })` and
    `createMany({ data: [{}] })` on the same model insert defaults.
- **Candidate fix:** require at least one block in `AggregateQuery`'s type, and
  let upsert's insert branch use `DEFAULT VALUES` as `create` does.
- **Decision (2026-10-07, delegated by the user):** Both as proposed.
  `AggregateQuery` requires at least one aggregate block in its type. upsert's
  insert branch accepts an empty `create` and inserts `DEFAULT VALUES`, as
  `create` already does. Why: `create({ data: {} })` already works, so the
  upsert refusal is an inconsistency, not a rule; and an aggregate with no
  blocks has no result to return, so the type should refuse what the runtime
  always will.
- **Landed:** `aggregate`'s parameter carries `AggregateBlockCheck<Q>`, so a
  query with no block fails to type-check. `AggregateQuery` itself is unchanged,
  because making it a union broke the strict-key check; the zero-argument
  overload is gone too. An empty create with a guard (upsert's insert branch)
  compiles to `insert into t select where <guard>`, a zero-column SELECT that
  fills every default on PG 13 and 18. Pinned in `type-tests.ts` and
  `mutation_test.ts`.

### B339 — required translated columns read `null` on a row with no translation (landed 2026-10-07)

- **Where from:** the types lens (`probe/round19/types/i18n_probe.ts`).
- **What a user hits:** `i18n.md` types a required translated column as `string`
  because "`create` always writes one translation row". A row inserted another
  way (a SQL seed, a migration, another app) reads `title:
  null`, `meta: null`
  under a `string`/object type, at every `lang`.
- **Candidate fix:** keep the type and make the invariant hold. Either `$verify`
  / `cosmo verify` report parents with no translation row, or the compiler
  coalesces to a typed error. Or type the column `| null`. This is the user's
  call; the first keeps today's ergonomics.
- **Decision (2026-10-07, delegated by the user):** Keep `string`. When the
  runtime decodes `null` for a required translated column, emit a `CosmoWarning`
  (once per model, through `onWarning`) naming the model and the missing
  translation row, and document in `i18n.md` that rows written outside cosmo
  (SQL seeds, migrations, other apps) must carry a translation row. Why not
  `| null`: it would add a null check to every read of every translated column,
  for a state cosmo's own writes never produce. Why not throw: one bad row would
  fail a whole list read, which is worse than one null. The warning makes the
  broken invariant visible without breaking reads.
- **Landed:** a value plan gains an `onNull` hook (`decode.ts`), which
  `compile.ts#requiredTranslation` sets for required translated columns; the
  first null per model per client emits `missing-translation` through
  `onWarning` (`execute.ts`, keyed on the client's warn function). A hook rather
  than a wrapping decoder keeps the plan's shared-value semantics. Pinned in
  `read_test.ts`; `i18n.md` and `observability.md` (guide and spec) say so.

## The 1.0 surface again, the differentials widened, names under schema change (assessment 2026-10-06, eighteenth round; landed 2026-10-06)

The first round judged against the 1.0 bar: a finding counts most when its fix
would be a breaking change after 1.0. Three lenses, run inline. Probes are in
`probe/round18/` (git-excluded); the scratch databases are `cosmo_probe_*` on
`cosmo-postgis` (PG 18).

- **The 1.0 surface since round 11.** Everything added to the covered surface
  since B225–B232 (tenant scopes, `ConnectionError`, `CosmoWarning`, `DbNow`,
  `onConflict`, value cursors, `label`, `subscribe.every`/`count`, the new
  `cosmo.json` keys), probed as a consumer uses it (`s1/p1.ts`–`p5.ts`).
  - **Held:**
    - every `$` member's type matches the runtime, on the root, scoped and
      unscoped clients;
    - typing helpers as `BaseClient<Models>` works under tenant scopes: the root
      client is refused, and scoped, unscoped and scoped-transaction clients
      fit;
    - declaration emit of scoped, unscoped and scoped-transaction clients, bulk
      upserts, value cursors and `DbNow` payloads names everything through
      `import("cosmo")` under TypeScript 5.9 and 7 (`tests/consumer` runs
      `examples/blog`, which has no tenant column, so this had never run);
    - the new options refuse bad values (`$scope`, `label`, `cursor.after`,
      `DbNow`, `subscribe.every`, `offset`, `name`, `onWarning`);
    - warnings route through one function; `ConnectionError` names the call
      site.
  - **The yield:** open nested option objects (B319), `$unscoped.$disconnect`
    (B321), tenant refusals' `reason` (B322), accidental public types (B324),
    gaps in `compatibility.md` (B325), duration names (B326).
- **The differentials widened.** A new randomized tenant-isolation harness
  (`s2/rand.ts`): random writes through `$scope(T)` drawing ids from every
  tenant, over nine tables covering every relation kind, one composite tenant
  key and one untagged global table. After each call: no other tenant's row
  changed, no reference crosses tenants, a failed call changed nothing, scoped
  reads leak nothing and match an unscoped read filtered by T, and each tenant's
  live query matches a fresh read. Then the existing write differential, past
  CI's 8 seeds × 150: 200 more seeds at 300–400 calls (`wd/wd_test.ts`).
  - **Held:**
    - tenant isolation across 20 seeds × 400 calls, and 8 × 300 with live
      queries. This includes reads through the untagged `Assignee`/`User` hops,
      `_count`, `aggregate` and `groupBy`. A run sending 30% of calls through
      `$unscoped` raised 14 problems, so the harness does see leaks;
    - the write compiler across ~70,000 calls, outside one shape (B320).
  - **The yield:** returned rows and same-statement cascades (B320), the
    differential's reference gaps (B327).
- **Names under schema change.** Fifteen additive changes to a v0 schema; each
  pulled and generated in the same project, with a user file written at v0
  type-checked at v1 (`s4/names.py`).
  - **Held:** a new table, a view, a second self FK, a plain column on a join
    table, the same table name in a new schema and a renamed unique constraint
    leave v0 code compiling unchanged; a relation renamed whole is reported with
    the line that keeps its old name (B117).
  - **The yield:** a new FK can take an existing relation's name (B318), and
    relations vanish without a word (B323).

### B318 — a new foreign key can take an existing relation's name, so unchanged code follows a different key (landed 2026-10-06)

- **Where from:** the names lens (`probe/round18/s4/names.py` cases 1 and 2,
  `s4/case1/swap.ts`).
- **What a user hits:** belongsTo names are deduplicated by sorting each model's
  FKs by column list, and a later collision gets `Ref`
  (`relations.ts#deriveRelations`, pass 1). An inverse that collides with a
  belongsTo takes the `Via` form (B54). So an additive migration can move a name
  onto a different relation:
  - `shipments.warehouse_id → warehouses(id)` is `Shipment.Warehouse`. Add
    `warehouse_code → warehouses(code)`: `warehouse_code` sorts first, takes
    `Warehouse`, and the old relation becomes `WarehouseRef`. v0 code compiles
    unchanged. A shipment with `warehouse_id = 1` now reads `Warehouse: null`,
    and `Warehouse: { connect: { where: { id: 2 } } }` writes
    `warehouse_code = 'B'`, leaving `warehouse_id` at 1.
  - `profiles.user_id unique` is the hasOne `User.Profile`. Add
    `users.profile_id → profiles`: `Profile` becomes that belongsTo, and the
    hasOne becomes `ProfileViaUser`. `include: { Profile: true }` compiles
    unchanged and follows the other key; only a nested `Profile.create` stops
    compiling.

  `pull` says nothing in either case. Its rename notice fires for a relation
  that reappears under a new name, but here the old name still exists. It
  reported only the inverse's rename (`Warehouse.Shipments`), not the belongsTo
  whose meaning changed.
- **Candidate fix:** make names sticky. The introspection cache is committed,
  and `pull` already reads the previous one (`drift.ts`). A relation the
  previous pull named (same kind, target and pairs) keeps its name, and a new
  relation that would take an existing name gets the suffixed form instead. Then
  the order-independence B54 wanted holds per project history, not per schema
  snapshot. At minimum, `pull` refuses (exit 4) or warns loudly when a name now
  denotes a different key:
  `relation Shipment.Warehouse now follows
  (warehouse_code); it followed (warehouse_id), now WarehouseRef`.
- **Decision for the user:** sticky names (the derived names depend on the
  committed cache, so a fresh pull with no cache could name differently), or
  keep schema-only naming and make the swap a refusal or a warning. Either way,
  `compatibility.md` should say whether the names `pull` derives are covered
  (B325): today a cosmo release could change the naming rules, and every query
  naming a relation would follow.
- **Landed:** decision (user, 2026-10-06): sticky names. `pull` reads the
  previous cache before emitting; `relations.ts#deriveRelations` takes the names
  it held (keyed by `shapeKey`: kind, target, pairs, through and far pairs),
  claims them before naming anything new, and a new `BelongsTo` that would take
  a held name gets `Ref`, a new inverse the `Via` form. Without a cache the
  names are the schema's alone, unchanged. `emit.ts` derives twice (schema-only
  and sticky) and `stickyNames` prints one note per relation at the pull where
  the two first part, recording the schema-only name in the cache as `derived`
  so the note is said once. The old rename notice (`relationRenames`) could no
  longer fire for a same-shape relation; it became `drift.ts#relationChanges`
  (B323). `compatibility.md` covers the derived names given the committed cache.
  Pins: `relations_test.ts` (both repros, a through name held), `pull_test.ts`
  (a pre-B117 plural name now held, and the e2e warehouse swap).

### B319 — nested option objects accept unknown keys, so a misspelled or foreign option is silently ignored (landed 2026-10-06)

- **Where from:** the surface lens (`probe/round18/s1/p4.ts`, `p5.ts`).
- **What a user hits:** the top-level options are closed (`createClient`,
  `cache`, `cache.reads`, every verb, `$transaction` and `retry`,
  `include.<rel>`, `orderBy`, a JSON update, nested relation ops). The nested
  ones are open: unknown keys are accepted and ignored in `onConflict`,
  `subscribe` (on every verb), the `stream` knob, `lock`, `$disconnect(options)`
  and a `_count.select.<rel>` entry. Drizzle's spelling
  `onConflict: { target, update, where }` runs the upsert without the `where`,
  updating rows the caller meant to exclude; `subscribe: { throtle: 100 }` runs
  unthrottled. The type layer catches literals, but a JS caller, a variable
  typed wider, or an `as` does not. `compatibility.md` promises that what is
  refused today stays refused; the converse is that what 1.0 accepts, it must
  keep accepting.
- **Candidate fix:** one closed-object check (the one `createClient` uses, with
  `nearestName`) on every nested option object, naming the path
  (`task.createMany: unknown option 'onConflict.where'`). For `onConflict.where`
  and `set`, the message names cosmo's spelling of a conditional upsert.
  `input_refusals_test.ts` gains one row per object.
- **Landed:** `context.ts#closedOption` (the did-you-mean, the path, a hint per
  foreign spelling) on `onConflict` (hints for `where` and `set`), `subscribe`,
  `stream`, `lock` (a claim's takes no `mode`), every verb's intake
  (`model-client.ts#nestedOptions`), a `_count.select` entry
  (`compile.ts#countEntry`, which also refuses `false`, which counted every
  row), and `$disconnect(options)` (rejects; `timeout` checked as a non-negative
  number). Pins in `intake_test.ts`.

### B320 — a write's returned rows ignore what its own foreign-key cascades did (landed 2026-10-06)

- **Where from:** the differential lens: write differential seed 83, isolated in
  `probe/round18/s3/casc.ts`.
- **What a user hits:** every CTE of a statement reads one snapshot, and FK
  actions run at statement end. cosmo already folds its own CTEs' writes into
  the returned tree, but not the database's cascades:
  - `author.update({ data: { Posts: { delete: {} } }, include: { Comments: true } })`
    returns comment 100, which the `on delete cascade` from its post just
    removed; `_count.Comments` reads 2 where the database has 1;
  - `post.delete({ include: { Author: { include: { Comments: true } } } })`
    returns the deleted post's cascaded comment.

  `ON DELETE SET NULL` and triggers have the same blind spot. Round 10's
  differential recorded that with cascades "the returned rows matched the
  database", but it never included a table a cascade had reached. No guide
  mentions it.
- **Candidate fix:** re-read the returned tree in a second statement, in the
  same transaction, when the write deletes or re-keys rows of a table that an FK
  action references. That takes FK actions in the artifact: `pull` already
  introspects the constraints, so add `onDelete`/`onUpdate` to relation
  metadata, a format bump. A trigger cannot be seen, so document the residue.
  Alternatively, document the snapshot rule and leave the cost alone.
- **Decision for the user:** the re-read (correct, one extra statement on
  affected writes, artifact format 4), or document only.
- **Landed:** decision (user, 2026-10-06): the re-read. `pull` introspects
  `confdeltype`/`confupdtype` (cascade / set null / set default; no action and
  restrict are absent), the cache records them on a `belongsTo` (cache version
  3) and the artifact's `RelationMeta` carries `onDelete`/`onUpdate` (format 4).
  `mutate.ts#setsOffActions` decides at compile time (a delete of a table an
  `onDelete` key references, or an update whose payload sets a column an
  `onUpdate` key follows — writes now record `sets`); such a write carries its
  root as text (`__row`), and `execute.ts#rereadSingular` runs `compileReread`:
  the root by primary key, else its image (a deleted root as it was, its
  relations as they are now), inside the caller's transaction or one of cosmo's
  own. Stream slices that set an action off run row by row, each re-read.
  Judgment call: the artifact floor stays at 2 — the member needs a `pull`,
  which a forced regenerate could not supply, and the pinned examples read
  format 3 — so `generate` warns on a cache before version 3. Found on the way:
  with replicas, `$primary` was a bare model client (`db.$primary.$scope` and a
  scope's `$primary.$transaction` undefined though typed); fixed in
  `mod.ts#withMembers`. Pins: `fk_actions_test.ts` (cascade, set null, on update
  cascade, no-PK root, no action = one statement, in a transaction, a stream).

### B321 — `db.$unscoped.$disconnect()` ends the root client's pool (landed 2026-10-06)

- **Where from:** the surface lens (`probe/round18/s1/p2.ts`).
- **What a user hits:** `$unscoped` is typed `Client<M, L, 'unscoped'>`, with
  `$disconnect`, `$metrics`, `$cache`, `$ready` and `$verify`, and all of them
  work at runtime (the spec's sketch gives it `RootMembers` on purpose). Its
  `$disconnect` is the root's: after `db.$unscoped.$disconnect()`, every query
  on `db` fails with `ConnectionError (CONNECTION_ENDED)`. A cron job that
  "closes its admin client" when done takes down the app. A scoped client has
  none of these members, and the guide says the derived clients share the root's
  pool.
- **Candidate fix:** give `$unscoped` the scoped client's members: models,
  `$execute`, `$transaction` and `$primary`. Drop `$disconnect`, `$metrics`,
  `$cache`, `$ready` and `$verify` from its type and its runtime object (they
  are the root's, reached as `db.…`). Removing them after 1.0 would be a break.
- **Decision for the user:** narrow `$unscoped` as above, or keep it and
  document that its lifecycle members are the root's.
- **Landed:** decision (user, 2026-10-06): narrow. `$unscoped` is
  `withMembers('unscoped')` alone, typed `UnscopedClient` (models, `$execute`,
  `$transaction`, `$primary`). Pins: `type-tests.ts`, `tenant_test.ts` (unit:
  the members, with and without replicas) and the e2e.

### B322 — every tenant refusal is `reason: 'invalid-query'`, so a cross-tenant attempt cannot be told from a typo (landed 2026-10-06)

- **Where from:** the surface lens (`probe/round18/s1/p3.ts`).
- **What a user hits:** a create stamped with another tenant's value, a scalar
  FK naming another tenant's row, and the root client reaching a tagged model
  all raise `CosmoError` with `reason: 'invalid-query'`, the reason a misspelled
  operator carries. Another tenant's id in a request is what an IDOR probe looks
  like, and an app that wants to alert on it can only match the message, which
  `compatibility.md` does not cover. After 1.0, moving these to a new reason
  changes an existing error's meaning.
- **Candidate fix:** a new `CosmoErrorReason`, `'tenant-scope'`, on every
  refusal the scope makes: a stamped or referenced value of another tenant, the
  root client reaching a tagged model, `$scope`'s value checks, `$unscoped`'s
  missing tenant. `NotFoundError` stays as it is: "or another tenant's" is
  deliberately indistinguishable from "missing".
- **Decision for the user:** a reason, or a `TenantScopeError` class (the
  hierarchy in `errors.md` is covered, so either is a 1.0 commitment).
- **Landed:** decision (user, 2026-10-06): the reason `'tenant-scope'`, on every
  refusal naming `specs/tenant-scopes.md` (eleven sites: the root client's model
  and compile refusals, `$scope`'s value, stamp and reference guards, a move
  between tenants, `$unscoped`'s missing tenant). `docs/errors.md` and
  `docs/tenancy.md` say so; pinned in `tenant_test.ts` and `type-tests.ts`.

### B323 — relations vanish without a word from `pull`, and the tenancy guide's advice removes join tables' through relations (landed 2026-10-06)

- **Where from:** the names lens (`probe/round18/s4/names.py` cases 3, 4 and
  12).
- **What a user hits:** a join table is a table with exactly two FKs and a key
  over them. Adding a third FK (an `added_by` audit column) or the tenant column
  with its FK to the root (what `docs/tenancy.md` says to put on every tenant
  table) removes `Post.TagsViaPostTags` and `Tag.PostsViaPostTags`. Code then
  fails with `unknown query key: TagsViaPostTags`, and `pull` prints nothing:
  its notice covers a relation that reappears under a new name, not one that is
  gone.
- **Candidate fix:**
  - `pull` reports each relation gone since the last pull, with the reason when
    it is the join-table rule
    (`post_tags is no longer a join table: 3
    foreign keys`), and the entry
    line that declares the relation by hand.
  - With `tenantKey` set, the FK on the tenant column does not count toward the
    two, so a tenant join table keeps its through relations.
  - `docs/tenancy.md` says so.
- **Landed:** `drift.ts#relationChanges` reports each relation gone since the
  last pull with why (its key, target or join table gone, or the join table no
  longer one: `N foreign keys`, or its key not covering the pair), and for a
  join table that stopped being one the entry line, naming the entry models,
  that keeps it by hand — the e2e runs `generate` with it and reads through it.
  A same-key relation under another name (a kind change) stays a rename with
  `keepClause`. With `tenantKey` set, `relations.ts#joinTables` leaves a key on
  the tenant column alone out of the two, and lets the key include the column.
  `docs/tenancy.md` and `specs/cli.md` say so.

### B324 — `TenantKey` is public by accident, beside three plumbing types (landed 2026-10-06)

- **Where from:** the surface lens (the public-type sweep against `docs/` and
  `specs/`).
- **What a user hits:** `TenantKey` is a key selector in `core.ts` without the
  `@internal` tag every sibling selector (`DeletedAtKey`, `PKeyKey`, …) carries,
  so `surface_test.ts` sorted it into the covered public list. No guide or spec
  names it as an API. `TenancyClient` (the only name for `tx.$scope(…)`'s type),
  `CustomOption` and `Tenancy` are public too and named by nothing but their
  declarations; `Tenancy` is `Client`'s third parameter, which is fine.
- **Candidate fix:** `@internal` on `TenantKey` and `CustomOption`. Either
  `@internal` on `TenancyClient`, or a public alias for the scoped transaction
  client (`ScopedTransactionClient<M, L>`) that a helper can name.
- **Landed:** `@internal` on `TenantKey`, `CustomOption` and `TenancyClient`;
  `ScopedTransactionClient` and `UnscopedClient` (B321) are the public names.

### B325 — `compatibility.md` leaves out `cosmo.json#project`, the warning codes' growth, and the derived names (landed 2026-10-06)

- **Where from:** the surface lens.
- **What a user hits:**
  - the covered `cosmo.json` keys omit `project`, which is the ledger and
    publication identity (B264): changing it makes `migrate` see none of its
    history;
  - `CosmoErrorReason` says a new reason may arrive in a minor;
    `CosmoWarningCode`, a closed union a logger switches on, says nothing;
  - whether the relation and model names `pull` derives are covered is unsaid
    (B318);
  - the machinery `<summary>` says 154, the list holds 159 (it said 153 for 154
    at round 11), and no test pins the count;
  - `config.ts`'s `CliError` comment says a config error exits 1; it exits 2.
- **Candidate fix:** add `project`; state the warning-code rule (a new code in a
  minor); state the derived-names rule decided in B318; let `surface_test.ts`
  check the count, or drop it from the summary; fix the comment.
- **Landed:** all five: `project` with what changing it costs, the warning
  codes' growth, the derived names (B318), the machinery count checked by
  `surface_test.ts` (161 now), the `CliError` comment (exit 4, or 2 as a
  `UsageError`). Also the duration rule (B326) and that a later cosmo reads the
  names an older cache recorded.

### B326 — duration names: inputs are bare except `DbNow.plusMs` and the relay block (landed 2026-10-06)

- **Where from:** the surface lens (a sweep of every duration-valued name).
- **What a user hits:** the pattern is that options are bare (`lockTimeout`,
  `queryTimeout`, `statementTimeout`, `throttle`, `every`, `timeout`) and
  readings carry `Ms` (`durationMs`, `queuedMs`, `lagMs`, `quietMs`). The inputs
  that break it are `DbNow`'s `plusMs` and every duration in the relay config
  block (`graceMs`, `stallTimeoutMs`, `acquireIntervalMs`, …), whose CLI flags
  are bare (`--grace <ms>`). So one `cosmo.json` has `migrations.lockTimeout`
  beside `relay.stallTimeoutMs`. All are milliseconds; only the spelling
  differs, and 1.0 freezes it.
- **Candidate fix:** state the rule in `compatibility.md` ("inputs bare,
  readings `…Ms`"), and rename the exceptions with the old spellings refused by
  name, pointing at the new ones. Or state the relay block as the exception.
- **Decision for the user:** rename or document.
- **Landed:** decision (user, 2026-10-06): rename. `relay.acquireInterval`,
  `grace`, `takeoverGrace`, `stallTimeout`, `stepDownHold`, `failbackAfter` (the
  internal relay options keep their names), and `DbNow`'s `{ plus }`; each old
  spelling is refused by name with the new one. `compatibility.md` states "a
  duration you give is bare, one cosmo reports carries `Ms`".

### B327 — the write differential's reference has two gaps, so it cannot run wider than CI's 8 seeds (landed 2026-10-06)

- **Where from:** the differential lens (seeds 24, 45, 63, 70, 93 and 4 of
  109–208; isolated in `probe/round18/s3/ups.ts` and `ovl.ts`).
- **What a user hits:** nothing; this is test infrastructure. The reference in
  `write_differential_ref.ts` models B290's refusal (a create nested under a row
  `skipDuplicates` may skip) for `create`, but not inside an `upsert`'s `create`
  branch, which cosmo refuses statically, whichever branch would run. It also
  counts an empty through `update` (`data: { relation: {} }`) as an overlap with
  a `delete`; cosmo correctly sees no write. Every wider run fails on these,
  which hides real findings (B320 surfaced among them).
- **Candidate fix:** fix both in the reference. Take the seed range and the call
  count from the environment (`COSMO_DIFF_SEEDS`, `COSMO_DIFF_OPS`), keeping 8 ×
  150 as CI's default. Promote `probe/round18/s2/rand.ts` to an e2e randomized
  tenant-isolation suite beside it.
- **Landed:** the reference refuses B290's shape statically inside an upsert's
  create branch (`skipDuplicatesScan`) and no longer touches a row an empty
  through `relation` update reaches. `COSMO_DIFF_SEEDS` / `COSMO_DIFF_OPS` widen
  the run; seeds 9–90 × 300 then failed only on seed 83 (B320), and after B320
  seeds 9–208 × 300 agreed. `tests/integration/tenant_differential_test.ts` is
  the randomized isolation harness (4 seeds × 200, a live seed × 150, and a 30%
  `$unscoped` fault run that must find leaks; `COSMO_TENANT_SEEDS` /
  `COSMO_TENANT_OPS`).
- **Found by the round's gate:** `observability_test.ts`'s B292 step counted
  refresh events, and under the full Node suite's load one write was refreshed
  twice (passed 5/5 alone); it compares the set now, which is the property it
  pins (the context of each event).

## Found shipping v0.16.0 (2026-10-06; landed 2026-10-06)

Two small things the re-pin of `examples/tasks` (B280) showed. Neither blocks
anything.

### B316 — `subscription-setup` adds a replica-identity index a unique already covers (landed 2026-10-06)

- **Where from:** B280's database built from empty. The migration adds
  `unique (workspace_id, id)` to `tasks` and `labels` as composite foreign-key
  targets (B312's shape). `subscription-setup` then created `tasks_cosmo_ri` and
  `labels_cosmo_ri` on `(id, workspace_id)`: the same columns, so a second index
  on every write.
- **Candidate fix:** before creating `<table>_cosmo_ri`, use an existing unique
  index (not partial, not deferrable, every column NOT NULL) whose columns are
  exactly the key plus the tenant column, in any order. `pull` then reads that
  unique as it does today. Pin in `subscription_test.ts`.
- **Landed:** the candidate fix, built as written. `tenantTables` reads every
  valid, immediate, non-partial, expression-free unique besides the primary key
  with its key columns (INCLUDE columns are not part of an identity, and
  Postgres checks only key columns for NOT NULL), and a table's `covering` list
  is those whose columns equal `(pk…, tenant)` as a set, by name. Provisioning
  prefers an existing `<table>_cosmo_ri` (an earlier run paid for it), then the
  first covering unique (`→ … USING INDEX <unique> (existing unique index)`; an
  INVALID index of ours is still dropped, without "to rebuild it"), then creates
  ours. A table whose identity is a covering unique reports "already
  provisioned", so `migrate`'s hand-off (B86) stops naming it.
- **Decided (user, 2026-10-06):** a database an earlier setup already gave a
  redundant `_cosmo_ri` is left alone. The re-run reports it provisioned and
  appends a hint: the covering unique's name and the two statements
  (`ALTER TABLE … REPLICA IDENTITY USING INDEX "<unique>"; DROP INDEX CONCURRENTLY "<schema>"."<table>_cosmo_ri"`)
  that remove the duplicate. The test runs the hint as printed.
- **Found on the way:** an expression index would have matched without the
  `indexprs IS NULL` filter (its expression column drops out of the join, so
  `(id, org_id, lower(body))` reads as `(id, org_id)`); the fixture pins it. The
  NOT NULL filter the candidate fix named is implied: a covering unique's
  columns are the key plus a tenant column already checked NOT NULL.
- **Pins:** `subscription_test.ts` — `members` (a covering unique with an
  INCLUDE column becomes the identity, no `_cosmo_ri`), `notes` (deferrable,
  partial, wider and expression uniques are not used; ours is created),
  `invoices` (ours exists beside a covering unique: kept, hint on the re-run,
  the hint runs, then the unique is the identity), `badges` (a stale index of
  ours gives way to a covering unique), and pull recording `index:<unique>`.

### B317 — `migrate`'s hand-off names `subscription.tenantKey` when the config set `tenantKey` (landed 2026-10-06)

- **Where from:** B280 moved `examples/tasks/cosmo.json` to the top-level
  `tenantKey`. `cosmo migrate` still says "no tenant-key replica identity yet
  (subscription.tenantKey = workspace_id)". The top-level key implies the
  subscription one (docs/tenancy.md), but the user never wrote that name.
- **Candidate fix:** name the key the config actually set (`tenantKey` when
  top-level, `subscription.tenantKey` otherwise), in `migrate` and anywhere else
  that echoes it.
- **Landed:** `replicaTenantKey` returns the column with the key that set it
  (`subscription.tenantKey` when set, else the top-level `tenantKey`), and
  `migrate`'s line names that key: `(tenantKey = workspace_id)`. Its tail now
  reads "so the pull read the schema without it", since after B316 the unique
  may already be there. The `--tenant-key` usage line names both config keys,
  and `docs/migrations.md` says the line names the key you set. Nothing else
  echoes the key. Pin: `migrate_test.ts`'s B86 step applies a table under the
  top-level key first, then one under the subscription key.

## Filed while building B260 (2026-10-05; landed 2026-10-06)

### B280 — `examples/tasks` moves to `$scope` at the re-pin after B260's tag (landed 2026-10-06)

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
- **Landed** (2026-10-06, the re-pin commit after v0.16.0, with the blog's pin):
  - **Config:** `tenantKey: "workspace_id"` at the top level of `cosmo.json`.
  - **Migration:** `20261006000000_tenant_column_everywhere.sql` adds
    `workspace_id` to `comments` and `task_labels`, backfills it from `tasks`,
    and makes it NOT NULL. It adds `unique (workspace_id, id)` to `tasks` and
    `labels`, and re-keys the references as `(workspace_id, task_id)` and
    `(workspace_id, label_id)`. `generate` then warns about nothing. The
    backfill was checked on a copy of the dogfood database holding old-shape
    comments and links.
  - **Code:** `src/tenancy.ts` is down to the `Session` type, which carries
    `db: ScopedClient<Models>` from `authorize`. Every route runs on it. Task
    routes address by `{ number }` alone, so the find-then-write steps are gone.
    A comment connects its task by number through the scope. `seed.ts` resets
    through `$unscoped`, creates each workspace there, and writes the rest
    through a `$scope` per workspace, label links and a comment included.
  - **Drive:** a new step: a comment is stamped with its workspace, and another
    workspace's task number is a 404.
  - **README:** "Multi-tenancy, through tenant scopes" says what replaced the
    helpers.
  - **Found:** B312 (the seed's first label link was refused), and B314 (the
    re-pulled base file was not fmt-clean). Then B316 and B317, filed open.
  - **Verified on the pinned v0.16.0:** a database built from empty, `check`
    (tsc + `generate --check`), the seed, and `pnpm run drive` (relay, two
    instances, every assertion). The blog example's `check` and `start` passed
    on the same pin.

## Found shipping v0.16.0 (2026-10-06; landed 2026-10-06)

The user decided against an eighteenth assessment round and asked to ship
v0.16.0 (2026-10-06). The release ritual found four things before the tag:
`pg-matrix` and CI ran rounds 15–17 for the first time, and B280 moved
`examples/tasks` onto tenant scopes against the release candidate. The user
chose to fix them before tagging.

### B312 — writes over composite keys that share a column were refused (landed 2026-10-06)

- **Where from:** B280. The example's migration keys `comments` and
  `task_labels` by `(workspace_id, task_id) → tasks (workspace_id, id)` and
  `(workspace_id, label_id) → labels (workspace_id, id)`, the shape
  `docs/tenancy.md` recommends and B283's `generate` warning asks for. The
  seed's first label link failed:
  `taskLabel create sets column 'workspace_id' both
  directly and through its parent relation`.
- **What a user hit:** a probe of every write over those keys:
  - **Two sources of one column:** a join row's two keys both set
    `workspace_id`. A through `connect` / `create` / `set` from either side, and
    `taskLabel.create` naming both parents, were refused on every client, scoped
    or not. Any two composite keys sharing a column hit it, tenant or not; in an
    update the second assignment would have reached Postgres as "multiple
    assignments to the same column".
  - **The tenant column in a key:**
    `comment.update({ data: { Task: { connect }
    } })` was refused as
    re-pointing the tenant column, although a scoped connect can only find a
    task of the comment's own workspace. From the task's side,
    `Comments: { connect | set | disconnect }` was refused the same way.
  - **Held:** creating a comment by `Task: { connect }`, nested creates, scalar
    keys (a foreign one is the composite foreign key's `ForeignKeyError`).
- **Fix** (`src/client/mutate.ts`):
  - **One column, several sources:** written once, from the first, and every
    later source carries an agreement guard inside the statement (`agreeGuard`,
    marker `agree:`). A null side holds, so a connect's miss stays that op's
    error. In a create, `share()` takes the payload's scalars, the `belongsTo`
    connects and the nested-create parents. In an update, the root's `connect`s
    set a shared column once.
  - **Direct value beside a key:** still refused (B295), except the tenant
    column beside a composite key, which names the row's tenant as well as the
    reference.
  - **Tenant column in a composite key:** a link leaves it as it is and writes
    the key's other columns. A `moveGuard` (marker `move:`) checks the linked
    rows are in one tenant. It is uncorrelated, over `sel` and the resolved
    connect (or the target table and the parent CTE from the parent's side), so
    Postgres runs it once, never on a row the write does not address. In a scope
    it always holds. Through `$unscoped`, a link to another tenant's row raises
    "links a row of another tenant" and writes nothing. A `disconnect` nulls the
    key's other columns.
  - **Still refused before SQL:** a key that is the tenant column alone, which
    can only move the row.
  - `src/client/execute.ts` maps both markers to `invalid-query` errors.
- **Pins:** `tests/integration/tenant_composite_test.ts` covers composite keys
  in a scope, re-pointing from both sides, every cross-tenant link through
  `$unscoped` refused with nothing written, and two keys sharing a non-tenant
  `org` column. Against the unfixed source, 4 of its 6 steps fail.
- **Docs:** `specs/tenant-scopes.md` ("Composite keys carrying the tenant
  column") and `docs/tenancy.md`.

### B313 — the standby e2e could not run in CI (landed 2026-10-06)

- **What happened:** B299 put a streaming standby in CI and `pg-matrix`, but
  round 17 was merged without a push, so neither ran until the v0.16.0 push.
  Then two faults in `.github/start-standby.sh` showed:
  - **PG 13:** the script appended `host replication all all scram-sha-256` to
    `pg_hba.conf`. PG 13 stores the password as md5 by default, so
    `pg_basebackup` failed authentication and the job failed before the suite.
  - **Every major in CI:** the standby published on a port Docker chose
    (`127.0.0.1::5432`). `docker restart` re-picks such a port (seen: 32768 →
    32769). The B299 step restarts the standby to freeze replay at a recovery
    target, then polled the old port until "timed out: the standby pauses at the
    target". The B301 step after it got `ECONNREFUSED`. Locally the port is
    fixed (5436), so it never showed.
- **Fix:** the replication line takes the method of the image's own
  `host all all all` line (`md5` on 13, `scram-sha-256` from 14). With
  `STANDBY_PORT=0` the script takes a free port up front and publishes it fixed.
- **Verified:** a PG 13 pair started by the scripts. The standby comes up and
  `standby_test.ts` passes; its B299 step skips below PG 15. A PG 18 pair still
  gets `scram-sha-256`.

### B314 — `pull` wrote a column line `deno fmt` rewraps (landed 2026-10-06)

- **Where from:** B280's re-pull. With three unique groups on
  `labels.workspace_id`, the `Tenant<Unique<…>>` stack ran past 80 columns
  inside its one break. `wrapPropType` broke only the outermost type args, and
  `deno fmt --check` failed on the generated `models.base.ts`. The same pull
  listed `'workspaceId'` twice in a through relation's key union, once from each
  of the join row's keys.
- **Fix** (`src/cli/emit.ts`): each type arg that still runs past 80 columns
  breaks again, as dprint does. A union goes one member a line, a `Tag<…>` at
  its own args. Relation key unions are deduplicated.
- **Pins:** `tests/unit/emit_test.ts` checks three stacks against `deno fmt`'s
  own output.

### B315 — two B301 tests failed on CI's first run of them (landed 2026-10-06)

- **What happened:** with B313 in, the standby e2e passed on PG 13, 14, 16, 17
  and 18 and on Node. Two B301 tests then failed once each:
  - **Bun unit suite (`replicas_test.ts`, khidmat):** "one check per cooldown:
    actual 2". The test ran a 20 ms cooldown. Under load the 5 ms `settle` took
    longer than that, so the next `pick()` rightly checked again.
  - **PG 15 e2e:** the promotion step's `select pg_promote()` failed with
    "canceling statement due to conflict with recovery". It waits up to 60 s for
    the promotion, holding a statement open on a node still replaying, and the
    standby cancels conflicting statements after 1 s
    (`max_standby_streaming_delay`).
- **Fix:** both are test changes. The unit test runs a 200 ms cooldown with 250
  ms waits. The e2e calls `pg_promote(wait => false)` and lets the existing
  poll, which tolerates errors, wait for the promotion.
- **Verified:** locally, the unit file on Deno and Bun, and `standby_test` on
  Deno and Node (PG 18 pair). CI re-ran both before the tag.

## Found gating the seventeenth round (2026-10-06; landed 2026-10-06)

### B311 — `suppress_test`'s first step retried a write and leaked on failure (landed 2026-10-06)

- **What happened:** the full `pnpm test` gating round 17 ran after a 17-minute
  Deno coverage run on the same machine. On Node it failed two steps of
  `suppress_test.ts`: "unchanged refresh runs its statement, emits nothing" on
  "one statement for the change", and "riders and leaders suppress
  independently" on "twins share one statement (got 2)". The file passed 3/3 on
  its own on Node, and in every Deno run. B185's shape, one step earlier.
- **Why:** two faults in the first step.
  - It waited for the stream to join by repeating a no-op write up to 30 times,
    giving each refresh 400 ms. Under load a refresh outran that, so the loop
    wrote again. The earlier write's refresh ended the loop, and the retry's
    refresh landed in the next segment's count.
  - Its cleanup sat at its end. A failure left its subscription live, and the
    twins step counted that subscription's refresh.
- **Forced:** making the step throw at "one statement for the change" reproduced
  the twins message exactly ("got 2"), on Node.
- **Fix:** the step waits for a streaming walsender (`untilStreaming`, as
  `live_test` does) and then writes once. Its body sits in a `try`/`finally`
  that destroys the subscription and deletes the row it inserted. Forced again,
  the failure stays in its own step and the twins step passes. Unforced: 3/3 on
  Node, and green on Deno.

## Text beyond ASCII, time passing, a primary and a replica (assessment 2026-10-06, seventeenth round; landed 2026-10-06)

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

### B299 — a live refresh can read a standby that has not replayed its cause's commit (landed 2026-10-06)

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
- **Landed (2026-10-06):** decision (user): a real standby in CI and the
  `pg-matrix`. The mark's barrier is `info.end` (`live.ts`, the consume path).
  `.github/start-standby.sh` starts a `pg_basebackup` standby of the primary
  `start-postgres.sh` started (a shared Docker network, a replication `pg_hba`
  line, `max_standby_streaming_delay=1s`) and exports
  `COSMO_TEST_STANDBY_{URL,CONTAINER,REBUILD}`; `ci.yml` (both e2e jobs) and
  `pg-matrix.yml` run it and remove it with the primary.
  `tests/integration/standby_test.ts` (skips without one) freezes the standby
  with `recovery_target_lsn` at a commit found through `pg_walinspect` (PG 15+),
  shows `pg_last_wal_replay_lsn()` equals the commit's start with the row
  absent, and that `ReplicaRouter#pickFor` takes the start but not the end. Unit
  pin: `live_engine_test.ts` "B299" (a mark's barrier is the end; fails on the
  start). `read-replicas.md` spec and guide.

### B300 — every cosmo call hangs under the test runners' fake timers (landed 2026-10-06)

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
- **Landed (2026-10-06):** decision (user): database work keeps real time. Fork
  **v3.8.14** (tagged and pushed): `src/timers.js` takes `setTimeout`,
  `setImmediate`, `setInterval`, their clears, `Date.now` and `performance.now`
  at load; `connection.js`, `index.js` and `subscribe.js` schedule through it,
  and the cf/deno transpilers skip their `setImmediate` polyfill import for a
  module that imports it. cosmo's copies are `src/runtime/timers.ts`
  (`setTimeout`, `setInterval`, `queueMicrotask`, their clears, `wallNow`,
  `monotonicNow`), imported by every module that schedules. Pins: fork test
  (inert timer globals: a query, a transaction, an idle-timeout reconnect; fails
  without the fix), `tests/unit/clock_test.ts` (the copies run with the globals
  faked), `tests/integration/fake_timers_test.ts` (`@sinonjs/fake-timers`, new
  dev dependency, installed after load: reads, writes, a transaction and a live
  refresh on Deno and Node; fails with cosmo's timers on the globals). Found on
  the way: faking `nextTick` alone still hangs a Node query (Node's sockets) —
  documented in `docs/testing.md` "Fake timers" (Jest fakes it by default;
  Vitest does not).

### B301 — a promoted standby keeps serving every read, silently (landed 2026-10-06)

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
- **Landed (2026-10-06):** decision (user): park a diverged node (the closed
  non-goal reopened). `ReplicaRouter` takes the primary and `warn`; selection
  starts an identity check per node at most once per `cooldown` (parked and
  diverged nodes too), and a null replay LSN forces one. The identity is
  `pg_is_in_recovery()`, `pg_control_system().system_identifier` and the
  timeline off `pg_walfile_name(pg_current_wal_lsn())` — not
  `pg_control_checkpoint()`, which lags a fast promotion until its first
  checkpoint; all executable by a plain role (probed). Out of recovery and the
  same cluster + timeline as the primary: keeps serving. Otherwise `diverged`:
  skipped, `replica-diverged` warned once, reported as `nodes[i].diverged`,
  rejoined when a check finds it in recovery. A check that cannot be made
  changes nothing. Pins: `replicas_test.ts` "B301" (park + one warning + rejoin,
  the primary as a replica, a refused check, the forced check),
  `standby_test.ts` (`pg_promote()` beside the primary; the file then rebuilds
  the standby). `read-replicas.md` spec ("A replica that is not in recovery")
  and guide.

### B302 — `groupBy` on an opaque column: `orderBy` on it fails, and `citext` groups case-sensitively (landed 2026-10-06)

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
- **Landed (2026-10-06):** an awaited `groupBy` groups a date-family or `opaque`
  column by the column itself (`agg.ts#GROUPS_BY_COLUMN`) and keeps projecting
  its text; geometry / geography / vector unchanged. Pins: `scalars_test.ts`
  "B302" (`orderBy` on `citext` and `ltree`, `having` through the codec, a
  `citext[]` case collision as one group agreeing with `distinct`; the first
  failed with 42803 before). `aggregates.md` "Edge cases".

### B303 — a query that reads the clock never refreshes as time passes (landed 2026-10-06)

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
- **Landed (2026-10-06):** decision (user): docs + `every`, no detection.
  `subscribe: { every: ms }` on every subscribing surface (`SubscribeKnob`,
  `ListSubscribeKnob`): an unref'd interval in `BaseLive#start` that calls
  `LiveEngine#markStale(id, null, false)` — the matview path, so it coalesces,
  opens the throttle window and stays quiet when unchanged — cleared by
  `destroy()`; a non-positive or non-finite value is refused at subscribe time.
  Docs: `live-queries.md` "Queries over the clock", `read-cache.md` (the TTL is
  the only end for a clock-reading view or `CustomSql`), `raw-sql.md` "A
  predicate that reads the clock", `queues.md` (the `runAt` trap);
  `subscriptions.md` spec. Pins: `clock_live_test.ts` (a row coming due over
  `now()` is seen with no write, unchanged ticks stay quiet, a plain
  subscription never hears; the refusal), `type-tests.ts` "B303".

### B304 — a standby's recovery conflict reads as "retry the transaction", and does not fail over (landed 2026-10-06)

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
- **Landed (2026-10-06):** decision (user): retry on the primary.
  `replicas.ts#isRecoveryConflict` (40001 / 40P01 with "conflict with recovery",
  in the message or `cause`; 57P04); `ReplicaRouter#failed` retries such a
  statement without parking and counts `conflicts` (top level and per node).
  `mapError` words a recovery-conflict 40001 / 40P01 as "a standby cancelled the
  read on a conflict with recovery — <detail>" (still a retryable
  `ConcurrencyError`). Pins: `replicas_test.ts` "B304", `standby_test.ts` (a
  lock conflict from an `ALTER` on the primary while a replica read sleeps —
  waits for the read to be running there first: cosmo queries are lazy, and the
  first draft's read had not started). `errors.md`, `read-replicas.md` spec and
  guide.

### B305 — durations measured on the wall clock (landed 2026-10-06)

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
- **Landed (2026-10-06):** durations read `monotonicNow()`
  (`src/runtime/timers.ts`, the B300 module): `replicas.ts` (cooldown,
  `lsnTimeout`, not-a-standby memory), the client relay's silence watch, the
  relay's `positionDelay` / idle beat, `cli/relay.ts` (`holdUntil`, the HA
  preference clock), `migrate` and `seed` durations. The read cache keeps both
  ends (`expires`, `expiresWall`) and expires on either. `lagMs`, `roleSince`
  and `connectedAt` stay wall clock (`wallNow()`), as timestamps. Pins:
  `clock_test.ts` (a read-cache TTL and an `lsnTimeout` hold with `Date.now` an
  hour behind and the timer globals inert). `read-cache.md`, `read-replicas.md`.

### B306 — `lagMs` freezes between transactions, so a stalled stream is invisible (landed 2026-10-06)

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
- **Landed (2026-10-06):** decision (user): add `quietMs`. Fork v3.8.14's
  `SubscriptionHandle.quietMs` (data or keepalive, monotonic; grows through a
  reconnect); `Transport#quietMs` (the replication transport reads the handle,
  the relay transport its last frame); `$metrics().live.quietMs` read at the
  snapshot (`LiveEngine#quietMs`, null when stopped); `cosmo relay`'s
  `metrics().quietMs` through `Relay#streamQuiet` (null while standing by).
  `observability.md` spec and guide corrected: `lagMs` holds between
  transactions and carries clock skew; `quietMs` is the stall signal. Pin: the
  fork's "subscribe reports how long its stream has been quiet" (an idle stream
  with `subscribe_timeout: 0.6` stays under 500 ms).

### B307 — a JSON `patch` path splits on every dot, including the dots inside a key (landed 2026-10-06)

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
- **Landed (2026-10-06):** decision (user): a segment tuple beside the string.
  `JsonPatch<T, P, S>` offers `readonly [...S, K]` everywhere and the dotted
  string only while every key holds no dot and is not number-like (`DottedKey`,
  `P` → `never` past one). `JsonObject` is `{ [key: string]: JsonPure }`: its
  `number` index signature was what refused an optional number-like key.
  Runtime: `payload.ts#checkPatches` accepts a non-empty list of strings and
  integers; `segmentsOf` normalizes both forms, and a missing parent is an array
  only for a number segment. Validators take the list too. Pins: `type-tests.ts`
  "B307" (seven directions), `write_integrity_test.ts` "B307" (a dotted key,
  `'0'` under a missing parent as an object, an index as an array, a fractional
  segment refused). `mutation-payloads.md`, `postgres-types.md`, `errors.md`.

### B308 — a lone surrogate is stored as U+FFFD, and a filter with one matches it (landed 2026-10-06)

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
- **Landed (2026-10-06):** `intake.ts#illFormedAt` (strings, lists, JSON keys
  and values) runs in `cache.ts#extract` on every bound value before its
  transform — the one place a hit and a miss both read values, with the caller's
  path — and refuses with the path and UTF-16 offset. `tsconfig.build` gains
  `lib: ES2024` for `isWellFormed`. Pins: `input_refusals_test.ts` "B308" (a
  filter after a warm shape, a list operand, a list element, a JSON key, an
  emoji passing, nothing written). `query-compilation.md`, `errors.md`.

### B309 — `iEq` / `iContains` on a nondeterministic collation fail as a raw 0A000 (landed 2026-10-06)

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
- **Landed (2026-10-06):** `where.ts#caseFolding` wraps the five `ILIKE`
  operators and refuses them on a `nondeterministic` column, naming `eq` and
  `$sql` with `COLLATE`; `LIKE` left to the server. Pins: `canonical_test.ts`
  "B309" (all five against the fixture's `und-u-ks-level2` column; `eq` and the
  deterministic column's `iEq` still run). `docs/querying.md`,
  `query-compilation.md`, `errors.md`.

### B310 — `cosmo pull` fails on a database whose encoding has no em dash (landed 2026-10-06)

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
- **Landed (2026-10-06):** the introspection comments' dashes and the
  `migrate new` template's ellipsis are ASCII. `tests/unit/ascii_sql_test.ts`
  scans every tagged template (and every template opening with an SQL comment)
  in `src/` for non-ASCII, with a scanner that skips comments, strings and regex
  literals; `pull_test.ts` "LATIN1" pulls a LATIN1 database with a `café` table
  and a Latin-1 comment (failed with 22P05 before). `cli.md` "Edge cases".

## Randomized writes, a team on one schema, observability in production (assessment 2026-10-06, sixteenth round; landed 2026-10-06)

Three lenses, run inline against the `cosmo-postgis` container (PG 18). Probes
are in `probe/round16/` (git-excluded). The scratch databases are
`cosmo_probe_r16_writes` and `cosmo_probe_r16_team_{a,b,ci}`.

- **Randomized writes.** Round 14's differential, aimed at the write compiler
  (`probe/round16/writes/run.ts` + `ref.ts`).
  - **Schema:** six tables covering every relation kind: a nullable and a NOT
    NULL `HasMany`, a `HasOne`, nullable and required `BelongsTo`s, and a
    many-to-many with a join column.
  - **Generator:** a seeded PRNG builds `create` / `update` / `upsert` /
    `delete` / `createMany` / `updateMany` / `deleteMany` calls. They carry
    nested `create`, `connect`, connect-or-create, `set`, `disconnect`, `update`
    and `delete`; scalar ops; and relation filters. The bulk verbs also run as
    `stream: true`, with and without `continueOnError`.
  - **Reference:** an in-memory interpreter of the documented semantics: filter
    ops see the pre-call snapshot, two ops on one row refuse, and FK actions
    apply.
  - **Checks on every call:**
    - the database state equals the reference;
    - the returned row and its includes equal the reference;
    - a call that throws leaves the database untouched;
    - the error class matches.

  About 4,000 calls over 17 seeds.

  - **Held:** single-statement atomicity (no failed call changed state outside
    B290's leaks), every scalar op, relation filters with `some` / `every` /
    `none`, FK cascades and set-null, counts, stream rows and `continueOnError`
    survivors.
  - **The yield:** the conditional halves of a payload (B290), through-relation
    ops on one join row (B291), and two intake gaps (B295, B296).
- **A team on one schema.** A scratch git repo: `main` holds `users`. Branch B
  (`tags` + `users.bio`, migration timestamped 09:00) and branch A (`posts`,
  12:00) each migrate their own dev database and register their model. A merges
  first.
  - **Held:**
    - Resolving by regeneration works: `migrate`'s pull and `generate` overwrite
      the conflicted files, markers and all.
    - A fresh CI database applies the merged history in order.
    - CI's `migrate` then `generate --check` catches a hand-resolved base file.
  - **The yield:** the late merge (B293), one dev database across branches
    (B294) and what the docs leave unsaid (B297).
- **Observability in production.** `onQuery` under `AsyncLocalStorage` (the
  mechanism OpenTelemetry's Node context manager uses) on Node and Deno. Also
  error stacks as Sentry sees them, the hook's price, and a throwing hook.
  - **Held:**
    - The hook runs in the awaiting caller's context: plain reads, errors, three
      concurrent requests on a pool of one, both `$transaction` forms, and
      streams.
    - A hook (none, no-op, 1% sampled, or reading every field) adds nothing
      measurable to a ~0.5 ms query.
    - A throwing hook becomes the live query's `error` event, and refreshes
      continue.
    - A direct call's mapped error keeps the caller's frame through cosmo's
      async chain.
    - `replica` and `client` are on every event.
  - **The yield:** live work runs in the first subscriber's context (B292), and
    two lost call sites (B298).

### B290 — a create that does not run still runs the writes nested under it (landed 2026-10-06)

- **Where from:** the randomized-writes lens. The first seed found an `upsert`
  that took its update branch and still inserted the labels nested under its
  `create` branch. Isolated cases are in `probe/round16/writes/upsert.ts`,
  `guards.ts`, `guards2.ts` and `coc.ts`.
- **What a user hits:** a payload has conditional halves:
  - `upsert`'s `update` / `create`;
  - connect-or-create's `create`, which runs only when the connect misses;
  - a `skipDuplicates` row, which may be skipped.

  Some writes nested under a half that does not run happen anyway (verified on
  PG 18):
  - **`upsert`, the update branch taken.** The create branch still runs:
    - its through `create`'s far rows (`label` rows, no join row);
    - its through connect-or-create's creates;
    - a `BelongsTo` `create` two levels down, under a `HasMany` `create`
      (`Comments.create.data[0].Post.create` inserts the post).
  - **`upsert`, the create branch taken.** The update branch still runs:
    - its through `create`;
    - a `BelongsTo` or through connect-or-create whose connect misses, which
      inserts its row.
  - **Connect-or-create whose connect hits** (`HasMany` or `BelongsTo`):
    - the skipped create's nested through `create` inserts its far rows;
    - the skipped create's nested `connect` is still checked. A missing target
      throws `NotFoundError` and rolls back a call that should have succeeded.
  - **`skipDuplicates`** (nested `HasMany` `create`, and `createMany`): a
    skipped row's nested through far rows are inserted. Under `createMany`, a
    `BelongsTo` parent it created is kept, because a parent is inserted before
    the child that conflicts.
  - **Held:** `HasMany` / `HasOne` creates and a depth-1 `BelongsTo` create
    under an untaken branch, and a top-level through connect-or-create that
    hits.

  The orphans are silent: no error, and the returned row looks right. With
  unique columns in the far rows, a later legitimate create can fail on a row
  nobody meant to write.
- **Why (likely):** `createChain` takes `guards` (the condition its insert runs
  under), but the guard reaches only the chain's own insert and some of its
  direct children. A through relation's far row is created by its own
  `createChain` call (`mutate.ts`, the through `create` / `connectThrough`
  paths) that is passed `onConflictNothing` but never the parent's guards. A
  nested `connect`'s must-match check is raised in the close regardless of
  whether its parent row was written.
- **Candidate fix:** thread the enclosing guard through every nested write and
  check a chain builds. Whatever a create's children do (a far-row insert, a
  join insert, a parent `BelongsTo` create, a must-match check) runs under "the
  parent row was written": `exists (select 1 from <parent cte>)`, or the
  parent's guard conjoined. For `skipDuplicates`, a child under a skippable row
  can key off the row's `RETURNING` (empty when skipped). A `BelongsTo` parent
  created _before_ its skippable child is the one shape a single statement
  cannot condition. Either refuse `BelongsTo` `create` under `skipDuplicates`
  (connect-or-create says the same thing without the orphan), or document the
  orphan.
  - **Pins:** each shape above in `write_integrity_test.ts`, plus run.ts's
    generator promoted to an e2e randomized suite over the probe schema (round
    14's read differential did the same).
- **Decision for the user:** under `skipDuplicates`, refuse a `BelongsTo`
  `create`, or keep the parent and say so.
- **Landed (2026-10-06):** `mutate.ts#createChain` computes the gate a row's
  insert runs under (its guards, and a row in every parent CTE it copies keys
  from) and hands it to the writes made before the insert: a `BelongsTo`
  parent's create, and `resolveConnect`, which gates its must-match check and
  its connect-or-create's create on it. The children of a create that copy no
  key from it — a through relation's far rows (create, connect-or-create) — are
  guarded by `exists (select 1 from <root>)`, on the create and the update side
  (`applyUpdateRelationOp`'s `written`); the update side's `BelongsTo` connect
  is resolved after `sel` now, under a row in it. `compileUpsert`'s create-side
  `gateChecks` went (the gate covers it). Decision (user, 2026-10-06): refuse a
  `BelongsTo` `create` under `skipDuplicates` (`createChain` refuses it,
  pointing at connect-or-create). Pins: `write_differential_test.ts`, five steps
  over every shape above, and the differential itself promoted from
  `probe/round16/writes/run.ts` (8 seeds × 150 calls, 13 s;
  `write_differential_ref.ts` is the reference model) with the generator's three
  `KNOWN` workarounds gone. Found on the way, and fixed: an `upsert`'s two
  branches paired as overlapping writes (writes carry a `branch`; a connect's
  pick holds rows only where its parent CTE has one), which the differential hit
  once its upsert generated full nested payloads on both branches. One SQL pin
  moved (a through `set`'s check is gated on its parent row), and two
  overlap-pick pins. 70 seeds × 250 calls of the probe agree.

### B291 — through-relation ops that reach one join row give the plan's answer (landed 2026-10-06)

- **Where from:** the randomized-writes lens, seed 14. Isolated in
  `probe/round16/writes/setdisc.ts`.
- **What a user hits:** on a many-to-many (`post_label` with a `pinned` column),
  two ops of one payload reaching the same join row neither refuse nor follow
  the documented order (set, disconnect, connect, create, update, delete):
  - `set: [l1, l2], disconnect: { id: 1 }` keeps l1, but its join row was
    deleted and re-inserted: **`pinned: true` silently becomes the default**.
  - `set: [], connect: [l1]` leaves **no** members. The documented order says
    `[l1]`.
  - `connect: [l1]` with `disconnect` or `delete` of l1 removes it, with no
    refusal.

  The same pairs on a `HasMany` refuse with "`Comments.set` and
  `Comments.disconnect` both reach comment id 1" (B123).
- **Why:** B123's overlap check compares the rows two write CTEs _meant_ to
  reach, and excepts inserts ("a statement cannot see its own inserts"). A
  through `set` / `connect` is an `insert … on conflict do nothing` into the
  join table. Against an existing row it is a write to that row in all but name,
  and whether it lands depends on whether the sibling delete ran first.
- **Candidate fix:** treat a join-table `insert … on conflict do nothing` whose
  key already exists in the pre-call snapshot as reaching that row for B123.
  Then `set` keeping l1 beside a `disconnect` of l1 refuses, as on `HasMany`.
  `set: [] + connect` is the one combination with an obvious meaning; either
  refuse it too (simplest, consistent) or compile `set`'s detach to spare the
  `connect` list. The `pinned` reset goes away with the refusal.
- **Decision for the user:** refuse every overlapping pair (recommended), or
  give `set` + `connect` the documented order.
- **Landed (2026-10-06):** decision (user): refuse every overlapping pair. A
  through `set` / `connect` join insert records its write with a label and a
  pick — the existing join rows from this parent to the resolved target
  (`insertJoinRow`'s `reach`) — and `addOverlaps` pairs such a link only with a
  delete (`disconnect`, `delete`, `set`'s detach): beside an update of the link
  it changes nothing, and two links never conflict. `set`'s detach and its links
  share a group (disjoint by construction). Pins: `write_differential_test.ts`
  "B291" (the four pairs refuse and write nothing; `set` beside a join update
  runs; a link of an unlinked row beside a disconnect of another runs).

### B292 — live refreshes and every subscriber's listeners run in the first subscriber's async context (landed 2026-10-06)

- **Where from:** the observability lens (`probe/round16/obs/ctx.ts`, `ctx3.ts`;
  Node 26 and Deno, `AsyncLocalStorage`).
- **What a user hits:** OpenTelemetry's Node context manager, pino's request
  loggers, nestjs-cls and hand-rolled "current user / current tenant" helpers
  all read the request from `AsyncLocalStorage`. With three subscriptions
  started in three requests (userA on `post`, userB on `author`, userC on
  `comment`):
  - A change on any table refreshes in **userA's** context. The `onQuery` event,
    the `data` listener of userB's and userC's subscriptions, and every later
    refresh, hours later, all run there.
  - In a trace, every live refresh is a child of userA's long-finished request
    span. In logs, it carries userA's request id.
  - Code that asks "who is the current user/tenant?" inside a `data` listener
    gets userA, a cross-tenant confusion when the app relies on that answer.
  - The stream keeps userA's context object reachable for its lifetime.

  A refresh caused by this client's own write runs in the writer's context
  instead (the self-write path), so it lands in the writer's trace. That is
  defensible as "caused by", but it is not the subscriber's.
- **Why:** the live engine starts the replication stream lazily, on the first
  subscription, inside that caller's context. Every callback the stream later
  fires (decode, match, refresh, emit) inherits it, as `AsyncLocalStorage`
  propagates through everything scheduled from there.
- **Candidate fix:** run the live engine's background work in the context of
  `createClient`, not of whichever request happened to start it. Capture it at
  `createClient` (`AsyncLocalStorage.snapshot()` / `AsyncResource.bind`, behind
  a `src/runtime/` adapter with a pass-through fallback where `node:async_hooks`
  is absent) and enter it for the stream's callbacks and the refresh scheduler.
  Optionally, give each subscription the context it was created in for its own
  `data` / `error` emits. That makes userB's listener see userB, which is what
  an app reading request context there expects.
  - **Pins:** the three-subscriber probe as an e2e test, on Node and Deno.
- **Decision for the user:** should a subscription's listeners run in their
  subscriber's context (recommended; refreshes themselves in the client's), or
  should everything run in the client's?
- **Landed (2026-10-06):** decision (user): listeners in the subscriber's
  context, refreshes in the client's.
  `src/runtime/async-context.ts#captureContext` wraps
  `AsyncLocalStorage.snapshot()` (Node, Deno 2.9, Bun and flow all have it; a
  pass-through without `node:async_hooks`). `LiveEngine` captures the
  `createClient` context and starts the transport and every scheduled refresh
  (`schedule`'s timer) in it; `BaseLive` captures its creator's and sends every
  event through `send`, since tseep swaps `emit` as an instance property. An
  explicit ask (initial run, `reload()`, `patch()`, navigation) runs in the
  asker's. Pins: `observability_test.ts` "B292" (three subscribers in three
  contexts, raw writes on three tables, then a self-write in a fourth; fails
  without the fix), the pass-through in `transaction_test.ts`.

### B293 — a late-merged migration has no supported path (landed 2026-10-06)

- **Where from:** the team lens (`probe/round16/team/scenario.sh`).
- **What a user hits:** two PRs each add a migration. B was started first, so
  its timestamp sorts earlier, but A merges and deploys first.
  - **Every environment that ran A:** B is `out-of-order`. `migrate` exits 4
    ("integrity check failed"), and the documented CI recipe's
    `1) cosmo migrate` branch fails on it. The only remedy the docs give is
    `--allow-out-of-order`.
  - **The usual team fix:** re-time B's file before merging (rename to a later
    timestamp). That breaks B's author: on their dev database the old name
    becomes `missing` and the new one `pending`. `migrate` re-runs the SQL and
    fails (`relation "tags" already exists`), and `--repair` does nothing ("no
    modified files").
- **Why:** the ledger identifies a file by name only. The sha256 it already
  stores is used for `modified`, not to recognize the same file under a new
  name.
- **Candidate fix:**
  - **Rename detection:** a `pending` file whose checksum equals a `missing`
    ledger row's (one-to-one, same project) is that file renamed. `migrate`
    re-records the row under the new name in a transaction, prints
    `renamed <old> → <new>`, and runs nothing; `status` reports it as `renamed`.
  - **`cosmo migrate retime <file>`:** renames a file to now and makes the local
    ledger follow, refusing a file the ledger shows as applied anywhere but
    here.
  - **Docs:** a "Late merges" paragraph in `docs/migrations.md`: retime before
    merging; `--allow-out-of-order` is for when the late file already deployed
    somewhere.
- **Decision for the user:** rename detection in the ledger, a `retime` command,
  or both.
- **Landed (2026-10-06):** decision (user): rename detection only, no `retime`
  command. `planMigrations` moves a pending or out-of-order file whose checksum
  is exactly one missing row's (and exactly one unrecorded file's) to
  `plan.renamed`; `applyMigrations` re-records those rows in one transaction
  before anything else (dry run: `would record`), `status` lists `renamed` and
  exits 1 until it is recorded, and `cosmo/migrate` reports `renamed` on both
  results. Docs: "Working as a team" says to `git mv` before merging. Found on
  the way: the squash test's "dump" was byte-identical to the file it replaced,
  which is now a rename; the test's dump got a dump's header. Pins:
  `migrate_test.ts` "a team on one schema" (rename, dry run, ambiguous bodies),
  `migrate_api_test.ts` "a renamed file".

### B294 — one dev database across branches: `migrate` pulls the other branch's schema into this checkout (landed 2026-10-06)

- **Where from:** the team lens. Branch A was checked out against branch B's dev
  database.
- **What a user hits:** `migrate` warns that B's file is `missing`, applies A's,
  then pulls. Branch A's working tree now carries:
  - B's `tags` table and `users.bio` in `models.base.ts` and the cache;
  - a `Tag` stub appended to the **user-owned** entry file.

  `generate` then offers to register it. Committed by accident, CI catches it
  (`migrate` on a fresh database re-pulls, and `generate --check` fails), but
  only after review. There is no way back short of dropping the database by
  hand: no down migrations (a non-goal), and no reset.
- **Candidate fix:**
  - **The pull guard:** when the ledger holds `missing` rows, the database is
    ahead of this checkout. `migrate` then skips the auto-pull and says why
    (`the database has migrations this checkout lacks (<files>); not pulling — reset it with cosmo migrate reset`).
    `pull` itself warns with the same list.
  - **`cosmo migrate reset`:** drop and recreate the schemas the ledger's
    project owns (or the whole database with `--database`), re-apply every file,
    then `seed` when `cosmo.json` names one. It refuses without `--force` unless
    the URL's host is local, or behind an explicit `"dev": true` in
    `cosmo.json`.
- **Decision for the user:** do we want a `reset` command at all (Prisma's
  `migrate reset`), and what guards it?
- **Landed (2026-10-06):** decision (user): the pull guard and
  `cosmo migrate reset`, refused without `--force` unless the host is this
  machine. `migrate()` skips the pull hand-off when the run's ledger holds
  missing rows (`aheadMessage`); `cosmo pull` warns with the same list
  (`ledgerAhead`, silent when the check cannot run). `migrateReset` validates
  the files, refuses a non-local host (`localUrl`: loopback names, no host, a
  socket `host=`) or a ledger shared with another project, drops every
  non-system schema and recreates `public` as `initdb` does (a `DO` block picks
  the PG 15 form server-side), or with `--database` drops and creates the
  database from `postgres`, then runs `migrate` (reconcile and hand-off) and the
  configured seed (its metadata checked before anything drops). One existing
  test left a ledger row whose file it deleted and so lost its pull hand-off; it
  now removes the row. Pins: `migrate_test.ts` "a team on one schema" (the
  guard, `pull`'s warning and its silent failure, reset, the public schema's
  grant, `--database`, both refusals and `--force`, the seed).

### B295 — a foreign-key column beside its relation in an `update` payload (landed 2026-10-06)

- **Where from:** the randomized-writes lens. Isolated in
  `probe/round16/writes/fkmix.ts`.
- **What a user hits:**
  - **`create`** refuses `authorId: 2` with `Author: { connect }`: "sets column
    'author_id' both directly and through a relation".
  - **`update` with `connect`:** the same pair throws a raw driver
    `PostgresError: multiple assignments to same column "author_id"` (42601,
    passed through as unknown), which is cosmo's invalid SQL surfacing.
  - **`update` with a bare relation update:** `authorId: 2` with
    `Author: { name }` silently updates the **new** parent. `authorId: null`
    with it throws `NotFoundError` ("matched no row").
- **Candidate fix:** refuse both mixes in `update` / `upsert` at intake, in
  create's wording, before compiling. That gives one rule across verbs: a
  foreign key is written one way per payload. `query-compilation.md` "Intake"
  and `docs/querying.md`'s "Foreign keys are optional" paragraph should say so.
- **Landed (2026-10-06):** `partitionData` refuses, for `verb === 'update'`
  (update, upsert's update, nested updates), a `BelongsTo` relation beside a
  scalar that is one of its local key props, whatever the relation holds: "post
  update sets column 'author_id' both directly (`data.authorId`) and through a
  relation (`data.Author`) — write a foreign key one way per payload".
  `query-compilation.md` "Intake" and `docs/querying.md` say so. Pins:
  `write_differential_test.ts` "B295" (three update shapes and an upsert).

### B296 — a `HasMany` `connect` / `set` listing one row twice is refused with the wrong advice (landed 2026-10-06)

- **Where from:** the randomized-writes lens. Isolated in
  `probe/round16/writes/dupconn.ts`.
- **What a user hits:**
  `Posts: { connect: { where: [{ id: 1 }, { slug: 's1' }] } }` (the same post by
  two selectors), or `set: [{ id: 1 }, { id: 1 }]`, throws "`Posts.connect` and
  `Posts.connect` both reach post id 1; … split the call". Splitting a duplicate
  is not a fix. The same list on a through relation is accepted and links the
  row once. A list built from user input (tags picked twice) hits it naturally.
- **Candidate fix:** de-duplicate inside one `connect` / `set` list (the same op
  applying the same change twice is one change), as the through kind already
  does. Keep the refusal for two _different_ ops. If de-duplication is rejected,
  word the refusal as "listed twice in `Posts.connect`".
- **Landed (2026-10-06):** de-duplicated. The plain entries of one listed
  `connect` / `set` share an overlap group (`listOf`), so no pair within it is
  checked, and `settleList` rewrites each entry's must-match check to read the
  union of the list's `RETURNING`s (Postgres applies one of the two updates). A
  connect-or-create entry stays ungrouped: its create would run beside the
  update that lost. Pins: `write_differential_test.ts` "B296" (two selectors of
  one row, a doubled `set`, a missing entry still failing, two different ops
  still refusing).

### B297 — what the docs leave unsaid for a team (landed 2026-10-06)

- **Where from:** the team lens.
- **What a user hits:** a merge of two independent model additions conflicts in
  four files: the entry file, `models.base.ts`, `models.base.meta.json` and
  `cosmo.metadata.json` (its `sourceHash` line always conflicts). Three are
  generated, and nothing says not to hand-merge them. Separately, CI's check
  that the committed base file matches the migrations is implicit: it relies on
  `migrate` (which re-pulls) running before `generate --check` in the same job.
- **Candidate fix:** a "Working as a team" section in `docs/migrations.md` or
  `docs/schema-workflow.md` covering:
  - resolve generated files by regenerating (merge the entry file and the SQL by
    hand, then `cosmo migrate` + `cosmo generate`);
  - late merges (B293);
  - one dev database across branches (B294);
  - the CI job: a fresh database, `migrate`, `generate --check`, then
    `git diff --exit-code` so a stale base file fails by name.
  - **Optionally:** `.gitattributes` `merge=ours` / `linguist-generated` lines
    for the three generated files.
- **Landed (2026-10-06):** `docs/migrations.md` "Working as a team": regenerate
  the generated files (`--theirs`, `migrate --no-pull`, `pull`, `generate`), the
  `linguist-generated` lines, late merges (B293), one dev database across
  branches (B294), and the CI job with `git diff --exit-code`;
  `docs/schema-workflow.md` points there.

### B298 — two places an error loses its caller's frame (landed 2026-10-06)

- **Where from:** the observability lens (`probe/round16/obs/stack.ts`, Node).
- **What a user hits:** Sentry groups and links errors by their stack.
  - **Held:** a direct call's mapped error shows the caller's frame through
    cosmo's async chain (`signUpHandler`, `missingHandler`).
  - **A connection failure** (`ECONNREFUSED`, passed through by contract) has
    only `node:net` frames. Every outage groups as one issue with no call site,
    and nothing names the model or verb (the `onQuery` event does).
  - **Inside `$transaction`:** the callback's frame survives, but the frame of
    the code that called `$transaction` is lost, because the transaction starts
    eagerly on the driver's `begin`.
- **Candidate fix:**
  - **Connection failures:** wrap them in `runStatement` the way `mapError`
    wraps server errors: a `ConnectionError extends DatabaseError` (the errno
    `code` kept, `cause` the original), created where the caller's async chain
    is still on the stack. That is a contract change to "What passes through"
    (`errors.md`).
  - **`$transaction`:** re-throw from `$transaction`'s own `await` (an
    `Error.captureStackTrace` at entry, appended as `cause` or merged into
    `stack`) so the caller's frame is present.
- **Decision for the user:** wrap connection errors (a new class, a breaking
  change to what passes through), or leave them and document the `onQuery` event
  as the place their call site is recorded?
- **Landed (2026-10-06):** decision (user): wrap.
  `ConnectionError extends
  DatabaseError` (exported, `docs/compatibility.md`),
  built by `execute.ts#connectionLost` in `runStatement` for every shape
  `isConnectionError` admits that no cosmo class already covers; `code` kept,
  `cause` the driver's error, the message names `model.verb`, and
  `isConnectionError` recognizes it for replica failover. `$transaction`'s
  callback and batch forms capture the caller's frames at entry
  (`Error.captureStackTrace`) and append them to a failure's stack once
  (`withCaller`). `errors.md`, `client-lifecycle.md` (`CONNECTION_ENDED` after
  disconnect), `observability.md`. Pins: `execute_test.ts` "B298" (every code
  family, a bare errno object, the call site), `errors_test.ts` (a refused
  port), `transaction_test.ts` "B298" (callback, batch, one copy, a non-Error),
  `replicas_test.ts`.

## Tenant scopes attacked, job queues, the hot path under a profiler (assessment 2026-10-05, fifteenth round; landed 2026-10-05)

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

### B282 — an awaited page with an include builds the include for every matching row, not the page (landed 2026-10-05)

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
- **Landed (2026-10-05):** `compile.ts#windowFirst`. An awaited root level with
  a bound (`pageSize` / `offset`, a cursor's `take`, `findOne`'s `limit 1`) and
  a lateral (include, `_count`, relation aggregates, the i18n fallback) compiles
  window first:
  `select <proj> from (select <root>.*, <order keys>
  from … where … order by … limit …) as <root> <laterals> order by <keys>`.
  `buildLevelCore` takes a `RootPage` (`tail` for a caller-owned limit, `window`
  off under `lock`, whose `for update of` must name the table); `distinct` keeps
  its own two layers. The probe page went 53 ms → 0.62 ms (the include-free page
  0.51 ms). Pins: `plans_test.ts` "B282" (page, offset page, cursor and
  `findOne` under a sort, the include ≤ 5 loops — 50 loops with the shape turned
  off) and the same rows as the include-free read; `compile_test.ts` pins the
  text, the unchanged single level without a lateral, and the `lock` fallback.
  Only one existing SQL pin moved (`findOne` with an include).

### B283 — a scalar foreign key writes a cross-tenant reference that `connect` would refuse (landed 2026-10-05)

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
- **Landed (2026-10-05):** both halves.
  - **Runtime:** `mutate.ts#referenceGuards`. A scoped write that sets a column
    of a `belongsTo` into a tagged model carries, per relation,
    `not exists (select 1 from <target> where <key> = <value> and <tenant> <>
    $scope)`
    through the raise marker (`cosmo:tenant-ref:…`, mapped in
    `execute.ts#markerError` to `invalid-query` "names another tenant's task").
    It rides the insert-select's `where` (`createChain`, `batchInsert`, so
    `createMany` and the `onConflict` incoming row) and the update's addressing
    (`mutateRows`, whose scalar assignments are now built once, before the
    addressing, so the guard reads them). A missing row is left to the FK
    (`ForeignKeyError`), a polymorphic relation checks the named arm, a pair
    keyed by the tenant column is satisfied by the stamp.
  - **generate:** `crossTenantKeys` warns per tagged→tagged FK without the
    tenant column, naming the composite key; `docs/tenancy.md` shows it.
  - **Pins:** `tenant_test.ts` writes step (create, update, updateMany,
    taskLabel create/createMany, upsert; nothing crossed; the own row passes; a
    missing key is `ForeignKeyError`) and the generate warning. The probe's
    three `LEAK` lines now refuse.

### B284 — the tenant root model is writable and deletable from every scope (landed 2026-10-05)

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
- **Landed (2026-10-05):** option (a), with root creates allowed (the user's
  decision this session). `generate.ts#tenantRoot` records
  `tenantKey.root: { model, prop }` — the one untagged model the tenant columns
  reference by a single-column FK; several → warned and none recorded. The
  artifact stays format 3 (unreleased; `root` optional). A scoped client ANDs
  `context.ts#rootPredicate` (`<root key> = $scope`) into every root write's
  addressing (`mutateRows`: update, updateMany, delete, deleteMany, upsert's
  update branch, nested writes) and into `upsertClause`'s `DO UPDATE … WHERE`.
  Misses say "or another tenant's" (`tenancy.ts#scopeReaches` in `notFound`,
  `markerError`, `tenantHint`). Reads stay open. Pins: `tenant_test.ts`
  (update/delete → `NotFoundError`, updateMany counts 1, conflict update 0,
  deleteMany 0, B untouched, reads 2, own row writable, create allowed; the
  artifact's root). The old "nested create under B's workspace" assertion now
  meets the root guard first; the in-statement tenant guard is pinned by a
  workspace created with tasks in one statement instead.

### B285 — a streamed `updateMany` / `deleteMany` runs one statement per row, so the claim that says what it took is 3–8× slower (landed 2026-10-05)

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
- **Landed (2026-10-05):** `mutate.ts#compileStreamRows` + `stream.ts`. After
  the pick, each slice of ≤ 1,000 keys is one statement in a savepoint:
  `mutateRows` addressed by `(<pk>) in ((…), …)` (`where.ts#columnValue` per
  key), read back through the projection (the pk injected and stripped when the
  projection omits it), rows paired to keys in JS and emitted in pick order. A
  write with checks (nested connect, to-one update) is not batched; a slice that
  fails or does not pair (a row gone) falls back row by row, and the next slice
  batches again (create slices too now). `continueOnError` stays row by row.
  Measured: 8 workers × 2,000 jobs batch 10 → 367 ms (was 474–911 ms), 5,000 ×
  batch 100 → 264 ms (was 934–1,267 ms); a 10,000-row update stream 0.7 s,
  100,000 4.4 s.
  - **A contract change, decided in the build:** a slice is one statement, so a
    trigger/cascade one row of a slice fires that removes another row of the
    same slice runs after both were written — that row is emitted (as the
    counting form would write it), where row by row skipped it. `lock_test.ts`'s
    B208 sweep now pins both: `continueOnError` (row by row) skips, the default
    slice writes all three. `mutations.md` "Execution contract" says so.
  - **Pins:** `bulk_test.ts` "B285" (2,500 rows in ≤ 5 statements, pick order,
    pk stripped, each row written once; a unique failure at index 1 with
    rollback; soft delete, restore, forced delete; nested connect row by row).

### B286 — a write payload cannot use the database clock, so a reclaim compares two clocks (landed 2026-10-05)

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
- **Landed (2026-10-05):** as decided. `payload.ts#isNowOp` / `nowOp` /
  `nowExpr` (`nowFor`'s naive/date logic moved there and shared with the
  stamps); `writeValue` compiles it, so create, update, upsert, the bulk verbs
  and the claim take it; `perRow` sends a `createMany` element carrying it to
  the per-row path. `plusMs` binds as `$n::float8 * interval '1 millisecond'`,
  checked finite on every execution; `true` is shape. Types: `DbNow` beside
  `Date` in `UpdatePayload` and the create halves (`WithNow`); bench:types
  stayed under every ceiling. A validator refuses it (`type`), as it does a
  `$ref`. Pins: `naive_ts_test.ts` "B286" (naive, date, timestamptz, plusMs ±,
  updateMany, createMany per-row beside batch, refusals, a cache hit with
  `Infinity`; also run under TZ=America/New_York), `type-tests.ts`,
  `validate_test.ts`. Docs: `mutation-payloads.md` "The database clock",
  `querying.md`, `validators.md`.

### B287 — no guide for queues and background work (landed 2026-10-05)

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
- **Landed (2026-10-05):** `docs/queues.md` (type-checked: an inline `Job`
  model, `no-run` blocks) covering every listed piece, linked from
  `docs/README.md` and `transactions.md`.

### B288 — decode walks every row twice when there is nothing to resolve (landed 2026-10-05)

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
- **Landed (2026-10-05):** `decode.ts#shapeOf`, a per-plan `WeakMap` of the
  props array and a `postPass` flag (customs, internals or arms anywhere in the
  tree). `decodeRow` / `decodeJsonRow` iterate the array; `runCustoms` returns
  at once on a plan with no post-pass. `bench/decode_bench.ts` group `read`: a
  200-row page decode + post-pass 147 → 41 µs (bare) and 8.4 → 3.9 ms
  (include-2).

### B289 — tenant-scope edges: an int4 overflow passes `$scope`, and one not-found message omits the tenant (landed 2026-10-05)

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
- **Landed (2026-10-05):** `tenancy.ts#carrierMiss` range-checks `int2` / `int4`
  (`validate.ts#INT_RANGE`, now exported) and `int8`; `scopeValue` reads own
  keys only; `mutate.ts#mustReach` carries `tenantHint`, so the nested to-one
  update's miss says "or another tenant's". Pins: `tests/unit/
  tenant_test.ts`
  (2 ** 31, an inherited key, smallint, int8 bounds), `tenant_test.ts` (the
  nested belongsTo miss).

## Found cutting v0.15.0 (2026-10-05; landed 2026-10-05)

### B281 — `replicas_test`'s live-refresh test failed once on Node in CI, and hid why (landed 2026-10-05)

- **Where from:** CI run 37261986963 on `59270a8`, the v0.15.0 release commit.
  "e2e on Node" failed
  `read replicas: a live refresh runs on a node proven
  caught up` (17.8 s).
  The file's last test then passed, and the job ran into its 30-minute timeout.
  A rerun of the job passed, and so did the Deno e2e job in the same run.
  Locally, 3 runs of the file under `node --test`, and 4 of the test beside one
  busy-loop per core, all passed.
- **Why the message is missing:** the test has no `try`/`finally`. A failed
  assertion leaves its client (with its replication stream), the writer, the
  admin connection and the node's pool open. `node --test` then held the file's
  process until the job was cancelled, and the runner prints a failure's detail
  only in its end-of-run summary, so the log names the failed test but not the
  step or assertion.
- **Done so far:** `--test-force-exit` on every `node --test` run
  (`package.json#test`, the CI's TZ step; `docs/testing.md` recommends it). A
  recurrence now fails the job in minutes, with its message. The test now closes
  what it opened in a `finally` (both clients, the writer, the admin connection,
  the node's pool). With an assertion forced after its stream starts,
  `node --test` without `--test-force-exit` exits in 3 s and prints the message;
  before, it hung until a 60 s `timeout` killed it, and printed nothing.
- **Two more on the v0.15.0 tag's CI (2026-10-05), fixed in `298b7b0`:** the
  tag's Node job failed `cancel_test`'s B237 step and `migrate_test`'s first
  B236 step, both on a timer that ran against the test's own work. The B237
  step's `AbortSignal.timeout(200)` fired before the transaction's callback ran
  (a loaded runner took longer than 200 ms to BEGIN), so `abandoned` was never
  set. The B236 step's 500 ms release clock was spent before the ALTER ran, so
  nothing waited. The deadline is now aborted from inside the callback, with the
  reason `AbortSignal.timeout` gives, and the lock is released once the first
  attempt logs its retry. Both files pass on Deno and Node, and on Node beside
  one busy loop per core.
- **One more on main's CI (run 37275516335, `0b001df`):** `relay_test`'s B197
  heartbeat test. Its busy connection's frames were 10 ms apart against a 30 ms
  heartbeat, and the runner once took 30 ms between two of them, so a beat fell
  in the gap. The heartbeat is now 150 ms, and the 30 frames are asserted to
  outlast it. The test passes on Deno, Node and Bun, and 5 runs out of 5 on Node
  beside two busy loops per core.
- **Candidate:** when it recurs, read the step and assertion, then apply B151's
  recipe (`plans/history/backlog-landed.md`). Each wait in the test is a 2 s or
  5 s poll, so a refresh slowed by the runner's load is the first suspect.
- **Closed (2026-10-05):** the user decided to archive the item without a
  recurrence. What landed: `--test-force-exit` on every `node --test` run
  (`10903cd`), the three timer flakes (`298b7b0`, `01f4190`) and the test's
  `finally` (`50a65bf`). CI on `d0e49e1` and both pg-matrix runs after it were
  green. If the live-refresh test fails again, file a new item: with this item's
  fixes, the job now fails within minutes and prints the step and assertion, so
  B151's recipe can start from the message.

## Filed while building the thirteenth round (2026-10-02; landed 2026-10-05)

### B260 — tenant scopes: a default `where` per model, stamped on create (landed 2026-10-05)

- **Where from:** B258's decision (2026-10-02): tenancy stays by hand for now,
  and the "scopes" alternative the RLS brainstorm (2026-09-27, kept closed)
  floated gets a spec of its own.
- **What a user hits:** a multi-tenant app writes the tenant `where` at every
  call site; `examples/tasks/src/tenancy.ts` concentrates it in bound helpers,
  and one forgotten call site reads another tenant's rows.
- **Candidate:** a client-side scope per model — a `where` ANDed into every read
  and write, a column stamped on every create (like soft delete's visibility and
  `UpdatedAt`'s stamp) — with exact live matching and no transaction per read,
  but not enforced by the database. Open questions for the spec: how a scope is
  bound (a scoped client, `db.$scope({ workspaceId })`), its interaction with
  relations into unscoped models, `$raw`, the read cache key, and the self-write
  images.
- **Specified (2026-10-03):** `specs/tenant-scopes.md`, with the user's four
  decisions: a `Tenant<…>` tag `pull` writes from `cosmo.json#tenantKey`; the
  root client refuses tagged models (`$unscoped` is the escape); direct column
  only (`generate` warns about a child without it); one value per scope. Next:
  the four-stage build in the spec's "Build plan", in a fresh session.
- **Landed (2026-10-05):** built on one branch (`b260-tenant-scopes`) rather
  than the four stages the spec planned, merged into `main` toward v0.16.0 (not
  cut). Everything in the spec's "Goals", "Writes" and "Edge cases" is built.
  The changes the build made to the spec are corrected in it:
  - **Live share groups:** tenants share the statement-cache entry and the
    prepared statement, but not a share group. A share key includes the query's
    values, so each tenant's group refreshes on its own tenant's writes only.
  - **A nested create under a parent created in the same statement:** it meets
    the in-statement guard (the `22P02` marker of B121's checks, mapped to "…is
    not the scope's tenant — …nothing was written"), so it is not refused before
    SQL.
  - **Number markers:** the cache keeps 0, 1 and negative numbers apart, so
    tenant ids 0 and 1 each hold an entry of their own (`docs/tenancy.md` says
    so).

  Two things the bench found, beyond the spec:
  - **Model clients are now built on first read**, through one prototype per
    schema (`model-client.ts#modelsOf`), for every client. `$scope` went from 23
    µs to 1.3 µs on the eight-model fixture, and every `$transaction` client's
    build drops the same way: it used to build all of a schema's model clients
    each time.
  - **The client-shaping tags share one `Extract`** over each model's value
    union (`ClientTagged`: Custom, CustomSql and Tenant). A `TenantKey` per
    model cost `createClient` 110.8K instantiations at 200 tables; a second
    `Extract` cost 100.4K; the shared one costs 96.9K, against 93.3K before.

  The `examples/tasks` migration is deferred to B280, by the user's decision
  (2026-10-05), as B261 was.

  Pins:
  - `tests/unit/tenant_test.ts`: the SQL of every read surface, the writes, the
    refusals and the root's getter;
  - `tests/integration/tenant_test.ts`: the leak matrix, with two workspaces and
    every read surface and write verb called from scope A against B's rows. It
    also covers the transactions, `$primary`, the shared compile, the live
    two-tenant test, and `subscription-setup` from `tenantKey`;
  - `tests/integration/config_test.ts`: `tenantKey` and its conflict with
    `subscription.tenantKey`;
  - `tests/type-tests.ts` "Tenant scopes": both directions of every selector,
    payload and client-surface bullet;
  - `bench/tenant_bench.ts`;
  - `docs/tenancy.md`, type-checked by `check:docs`.

### B261 — `examples/blog`'s slug index goes partial at the v0.15.0 re-pin (landed 2026-10-05)

- **Where from:** B251. `docs/soft-delete.md` recommends a partial unique, and
  the blog example uses a full `UNIQUE` on `posts.slug`.
- **Why not now:** the example installs cosmo `#v0.14.0`, whose `pull` drops a
  partial unique and whose artifact has no `liveUniques`; its CI would fail.
- **Fix:** in the re-pin commit after v0.15.0 is tagged, a migration
  `drop constraint posts_slug_key; create unique index posts_slug_live on posts
  (slug) where deleted_at is null`,
  then `cosmo pull` + `cosmo generate`.
- **Landed (2026-10-05):** in the re-pin commit after v0.15.0 (`59270a8`).
  Migration `20261005000000_posts_slug_live_unique.sql`, then `pull` and
  `generate`: the base file is unchanged (`slug: Unique<string>`), its cache
  records `uniquesWhereNull`, and the artifact gains `liveUniques: ["slug"]`.
  The partial unique made two restores by slug refuse, as B251 means them to:
  the example's `main.ts` and `docs/soft-delete.md`'s restore snippet, which
  `check:docs --run` executes against the blog's migrations. Both now find the
  deleted row's `id` first. Both examples are pinned to `#v0.15.0` (the
  lockfiles move cosmo to `59270a8` and the driver fork to v3.8.13), and
  `examples/tasks` is regenerated to B271's artifact module. Verified on a fresh
  PG 18 database each:
  - blog: `migrate`, `seed`, `check` (`tsc` and `generate --check`), and the
    script on Node, Deno and Bun;
  - tasks: the README's order, and `drive` against a relay and two instances,
    where all assertions passed;
  - every guide: `check:docs` and `check:docs --run`.

## Filed while building the fourteenth round (2026-10-05; landed 2026-10-05)

### B279 — `durable_test`'s resumed-reconnect step timed out once under load (landed 2026-10-05)

- **Where from:** the round-14 merge gate (2026-10-05). One full `test:coverage`
  run failed the step "a resumed reconnect replays the gap, no reset" of
  `M11 durable slots` with `timed out waiting for 'data'` (it saw `loading`,
  `data`, `error`): the outage was reported, and the gap's write never refreshed
  the affected query within the helper's wait. The full run before passed it,
  and so did the file alone 5 times; under `--coverage` beside six to eight
  busy-loop CPU hogs it failed once in 16 runs.
- **Why (unknown):** nothing round 14 changed sits on the reconnect path that is
  plausibly involved (the B263 coverage check runs every 30 s; the step takes 8
  s). The step sleeps 150 ms for "the first onsubscribe" before it terminates
  the walsender, which is a timing assumption of the kind B151 replaced
  elsewhere.
- **Candidate:** B151's recipe (`plans/history/backlog-landed.md`): an in-test
  diagnostic of which event the affected query got and when the slot resumed,
  then a jittered single-scenario harness; replace the `sleep(150)` with a wait
  on the state it stands for.
- **Landed (2026-10-05):** hardened, cause not found. Nothing reproduced it:
  `durable_test.ts` alone 30 times under `--coverage` beside eight busy-loop CPU
  hogs; the fork's durable slot through 600 walsender kills at jittered moments
  (some killed again mid-reconnect) under six hogs; a cosmo client with two live
  queries through 400 such kills; and 250 fresh clients each killed 0–200 ms
  after a first connect that resumed an existing slot — the test's exact shape.
  Every gap write refreshed the affected query. The step now waits for the state
  its `sleep(150)` stood for (`client.$ready()`, the stream live — B268), and
  its gap wait is 20 s and reports the slot's position, the walsender's state
  and `$metrics().live` on a miss, so a recurrence names its state. The
  harnesses found one real hazard in the test's `terminate()`: under load the
  fork can take the slot again inside a single 25 ms poll, so waiting for
  `active_pid` to be NULL could time out; it now waits for the killed
  walsender's pid to leave the slot.

## Randomized differential, porting from Kysely, many databases in one process, the docs executed (assessment 2026-10-04, fourteenth round; landed 2026-10-05)

Four lenses no round had used, run inline in one session, no agents, Postgres 18
(`cosmo-postgis`, 5433) as the referee. Probes in the git-excluded
`probe/round14/`, one database each: `cosmo_probe_r14_{diff,ky,ma,mb,docs}`.

1. **Randomized differential** (`diff/`): a 17-type table (int, int8, numeric,
   float8 with NaN/±Infinity/-0, text with `%`/`_`/`\`/ß/İ/ǅ, citext,
   `character(4)`, bool, timestamptz/timestamp/date with `infinity`, jsonb,
   `text[]`/`int[]` with NULL elements, enum, uuid, interval, bytea), owners and
   notes around it, seeded through raw SQL from a seeded PRNG. Random `where`
   trees (depth 3: AND/OR/NOT, empty arrays, two operators per field, to-one and
   `some`/`none`/`every`/`_count` relation filters from both roots) checked
   against an independently spelled SQL reference; JSON leaves against the
   documented leaf rules; cursor walks; `groupBy`/`aggregate`; and live queries
   plus the read cache under random raw and client write transactions. Filed
   **B265**, **B266**, **B267**, **B272**. What held: ~5,000 trees agree with
   the reference apart from those classes; 650 cursor walks (1–3 keys, mixed
   directions, `nulls` first/last on nullable columns, page size 1–7, forward
   and backward) each equal the full ordered read, with no repeats and no gaps;
   200 grouped reads agree on count/sum/avg/min/max (int8 sums past 2^53 exact,
   NaN as the float max); and the invariant the live machinery rests on held
   three times over — 40–60 write rounds, 71–85 live queries (33 of them
   equality-narrowed, over every type), 30 cached reads, `FULL` and `DEFAULT`
   replica identity, process zones +06:00, −02:30 and +13:45: **zero** stale
   live results and **zero** stale cached reads. Identity drift from the
   artifact degrades to table-level matching with a warning, as specified.
2. **Porting from Kysely** (`kysely/`): kysely 0.29.6 + pg 8.23 against an issue
   tracker (orgs, users, memberships, projects, issues with enum/`text[]`/
   `jsonb`/numeric, comments), 38 idiomatic Kysely queries and their cosmo
   ports, values diffed. Filed **B274**, **B275**, **B276**. What held: 27 of 38
   identical (filters built conditionally, `eb.or`/`eb.and`, inner/left joins as
   nested to-ones, `jsonArrayFrom`/`jsonObjectFrom` as includes, `exists` and
   `in (subquery)` as relation filters, `having`, `distinct on`, `nulls last`,
   `@>`, `->>`, related counts in projection and in `orderBy`, upserts,
   increments, join-updates and join-deletes as relation-filtered bulk verbs,
   `for update skip locked`, a CTE source through `$raw`). Value types differ
   only where pg returns `int8` and `count(*)` as strings and cosmo as
   `bigint`/`number`.
3. **Many databases, one process** (`multi/`): two databases whose `users`
   differ in columns and key type, a second schema with its own `users`, two
   cosmo projects, one app importing both; then two apps on one database; then a
   client per tenant. Filed **B263**, **B264**, **B269**, **B270**. What held:
   the same query shape compiles per schema (no statement- or compile-cache
   bleed); read caches stay per client; both generated schemas type-check side
   by side; `public.users` beside `reporting.users` pulls as `UsersBase` and
   `ReportingUsersBase`; 60 create → read → subscribe → destroy → `$disconnect`
   cycles leave no slot, walsender, connection or heap growth; a client past
   `max_wal_senders` gets an `error` event naming the setting.
4. **The docs, executed** (`docs/`): every guide's ```ts blocks concatenated the
   way `docs/check.ts` does, rejected statements commented out, blocks on a
   schema of their own dropped, then **run** against a seeded copy of
   `examples/blog` — each failure cut and the guide re-run, so every failing
   statement is listed — and the SQL each statement sent captured beside the
   guide line. Filed **B268**, **B271**, **B273**, **B277**, **B278**. What
   held: 26 of 31 runnable guides run top to bottom; most SQL the guides spell
   in comments is what is sent.

### B263 — another app's `subscription-setup` silently freezes this app's read cache and live queries (landed 2026-10-05)

- **Where from:** lens 3 (`multi/t6.ts`).
- **What a user hits:** two services on one database, each with its own models
  and the default publication name `cosmo`. Service B deploys; `cosmo migrate`
  (or `subscription-setup`) "brings the publication into agreement" with B's
  artifact: `public.users → dropped (no model covers it)`. From then on service
  A's read cache serves stale rows — the cached read said `Ann-1` while the
  table said `Ann-2`, and a read shape first cached _after_ the drop went stale
  on the next write too — and A's live queries stop refreshing. No `error`
  event, no warning, `outages: 0`; the cache's TTL is the only bound. The next
  deploy of A puts the tables back and B's deploy removes them again.
- **Why:** the publication is one per database by name, and the reconcile treats
  "no model in _this_ artifact covers it" as "nobody needs it". The client
  checks membership once, on the first live query; the read cache never.
- **Candidate:** (a) reconcile adds, and drops only what _this_ artifact once
  added: record which artifact wanted which tables (a comment on the
  publication, or a small `cosmo_publication_members` table keyed by project)
  and drop a table only when no recorded artifact covers it; `--prune` for the
  old behaviour. (b) Client side: re-verify the publication's coverage of the
  models in use periodically (a cheap `pg_publication_tables` read) and treat a
  missing table as an outage — read cache fault, live `error` — rather than
  silence. (c) `docs/deployment.md`: two apps, one database (give each its own
  `publication`, or let one own it). Decision: which of (a)/(b) — (b) is cheap
  and also covers a hand `ALTER PUBLICATION`.
- **Decided (2026-10-05):** all three — (a), (b) and (c).
- **Built (2026-10-05):** all three. (a) `cosmo.json#project` (no default: a
  name that differed between CI and production would re-apply every migration,
  B264) names a project; `src/cli/subscription.ts` records which project wants
  which table in the publication's comment (JSON under `cosmo.members`) and
  keeps a table another project wants
  (`→ kept (project "a" wants it; --prune drops it anyway)`); `--prune` and the
  `prune` option drop it anyway; an unnamed drop line adds a hint to name the
  projects; a comment cosmo did not write is replaced, and said so. (b) The
  engine re-reads the publication's coverage of what it watches every
  `subscribe.publicationCheck` ms (30 s, `0` off, an unref'd interval): a table
  gone from it blocks the read cache's admission, faults it, and sends an
  `error` to live queries on it; coverage back marks everything stale. (c)
  `docs/deployment.md` "Two apps, one database". Pinned in
  `tests/integration/shared_database_test.ts`.

### B264 — two apps on one database share the migrations ledger and refuse each other's history (landed 2026-10-05)

- **Where from:** lens 3.
- **What a user hits:** app B's `cosmo migrate` against the database app A
  migrates: A's applied file reads as `missing`, B's own first file is refused
  as `out-of-order` — and the error suggests adding a
  `-- cosmo: squashes
  20261001000000_a_things.sql .. …` header, which would
  retire A's ledger row from B's side. Following the hint corrupts the other
  app's history.
- **Why:** `migrations.table` defaults to `cosmo_migrations` for every project.
- **Candidate:** a ledger row records the project it came from (the `cosmo.json`
  directory name, or a `migrations.project` key); rows of another project are
  neither `missing` nor ordering constraints, and the squash hint never names
  them. At minimum: a `migrate` that finds rows it has no file for _and_ a
  pending file that sorts before them says "another project may share this
  ledger — set `migrations.table`" instead of the squash hint.
- **Built (2026-10-05):** with `project` set (`cosmo.json`, the migrate
  options), `ledger.ts` adds a nullable `project` column to the ledger
  (`ADD COLUMN IF NOT EXISTS`), tags the rows it writes, and a run plans against
  its own rows alone; untagged rows whose files the project has are claimed; a
  file name another project recorded is refused, naming it. Unnamed, the
  out-of-order refusal says another project may share the ledger before the
  squash hint. `status` and `baseline` read the project's rows. Pinned in
  `tests/integration/shared_database_test.ts`.

### B265 — JSON key conditions: `isNull` reads as a string leaf, a string `length` as an array (landed 2026-10-05)

- **Where from:** lens 1 (`diff/src/jdiff.ts`, `j2.ts`; `types/json_probe.ts`).
- **What a user hits:** with `Json<{ votes: number | null; title: string }>`,
  both of these type-check:
  - `filter: { key: 'votes', condition: { isNull: false } }` returns only rows
    whose `votes` is a _string_ — every numeric `votes` is left out — and
    `isNull: true` returns every row whose `votes` is a number. Wrong rows,
    silently.
  - `filter: { key: 'title', condition: { length: { gt: 3 } } }` fails the whole
    query with `22023 cannot get array length of a scalar`.
- **Why:** `where.ts#inferJsonMode` picks the leaf's JSON type from the
  condition's operators; `isNull` alone falls through to `'string'` (and the
  string leaf is `case when jsonb_typeof(…) = 'string' then … end`, NULL for a
  number), and `length` maps to `'array'` before the string operators are
  consulted.
- **Also seen, same family:** on a `Json<unknown>` column (what `pull` emits) a
  row holding another JSON type makes `keys` (`jsonb_object_keys`) and an
  array's `length` (`jsonb_array_length`) fail the whole query with `22023`,
  where the guide promises "a row whose key holds another type is simply not a
  match — it does not make the query fail, as a cast would"; `as: 'object'` with
  `neq` matches arrays and scalars. And a `NOT` around a typed leaf leaves out
  rows whose key holds another type, which `docs/postgres-types.md` states only
  for a missing key.
- **Candidate:** `isNull` on a key is `(doc -> key) is null` (or
  `jsonb_typeof =
  'null'` — decide which `null`); `length` on a key that is
  not provably an array compiles both readings under a `jsonb_typeof` case;
  `keys`/array `length` guarded by `jsonb_typeof`; `as` narrows the row's type
  for every operator. Pin each with the reference rows of `jdiff.ts`.
- **Built (2026-10-05):** `isNull` on a key tests the key itself: `true` matches
  JSON `null` or a missing key (`coalesce(jsonb_typeof(x), 'null') = 'null'`),
  `false` any other value. A `length` with no other operator to say the type
  reads a string's (`char_length`) or an array's under a `jsonb_typeof` case;
  `keys` and an array's `length` are guarded by `jsonb_typeof`, so another type
  is no match; `neq` under `as` requires the mode's type. A non-object
  document's key reads as missing. Pinned in `tests/unit/where_test.ts` and the
  reference rows in `tests/integration/plans_test.ts`; `docs/postgres-types.md`
  states the rules.

### B266 — string operators on `character(n)` disagree about the padding (landed 2026-10-05)

- **Where from:** lens 1.
- **What a user hits:** on a `character(4)` column holding `'a'` (stored
  `'a   '`), `eq: 'a'` and `length: { eq: 1 }` match, while `iEq: 'a'`,
  `endsWith: 'a'` and `iEndsWith: 'a'` do not; `contains`/`startsWith` happen to
  match. Postgres's `bpchar` `=` ignores trailing blanks, `LIKE` on `bpchar`
  keeps them.
- **Candidate:** the `LIKE`-based operators cast a `character(n)` subject to
  `text` (`expr::text`), which is what `=` and `char_length` already see. Pin
  the six operators on a padded value.
- **Built (2026-10-05):** the pattern operators read a `character(n)` subject (a
  domain over one too) as `text` (`where.ts#padless`); `=` and the comparisons
  are unchanged. Pinned in `tests/integration/canonical_test.ts` over the six
  operators on a padded value.

### B267 — `every` counts a child whose condition is NULL as satisfying it (landed 2026-10-05)

- **Where from:** lens 1.
- **What a user hits:** `Notes: { every: { stars: { eq: 0 } } }` returns an item
  whose only note has `stars` NULL, while `some` with the same condition does
  not — so an item can be "every note has 0 stars" and "no note has 0 stars" at
  once. `every` compiles to `not exists (child where not (p))`, and `not (NULL)`
  is NULL, so a NULL child never counts against it. No spec or guide says which
  is meant; Prisma behaves the same.
- **Decision:** keep it (document the three-valued reading next to `NOT` in
  `docs/querying.md`) or make `every` mean "p is true for every child"
  (`… where (p) is not true`). The reference in `diff/src/gen.ts` has both.
- **Decided (2026-10-05):** strict — `p` must be true for every child (the live
  matcher too); an upgrading note, and `from-prisma.md` names the difference.
- **Built (2026-10-05):** `every` compiles to
  `not exists (child where (p) is not true)`, and the live matcher agrees.
  `docs/querying.md` states it, `docs/from-prisma.md` names the difference.
  Pinned in `tests/unit/where_test.ts`, `refs_test.ts` and
  `tests/integration/read_test.ts` (a NULL child: `every` and `none` no longer
  both match).

### B268 — the read cache admits nothing until its stream is up, and the guide's first example says otherwise (landed 2026-10-05)

- **Where from:** lens 4 (`docs/blog/src/rc.ts`).
- **What a user hits:** `docs/read-cache.md` opens with two identical reads,
  "One statement." then "None." Run as written, both reach the database: for the
  first ~300–800 ms after `createClient` every read is a miss
  (`t=40ms`…`t=303ms` one statement each, `t=804ms` none). A test that creates a
  client and asserts a hit flakes the same way; a short-lived process (a
  serverless handler) may never get a hit.
- **Why:** admission waits for the replication stream — correct, and the same
  rule an outage follows — but nothing says so for start-up, and there is no way
  to wait for it.
- **Candidate:** a `client.$ready()` (or `$cache.ready()`) that resolves when
  the stream is live (and the live engine's equivalent), the guide's example
  awaiting it, and a sentence on the start-up window.
- **Built (2026-10-05):** `client.$ready()` resolves once the replication stream
  is live, opening it if nothing has yet; rejects when it cannot open;
  `docs/read-cache.md` awaits it and states the start-up window,
  `specs/client-lifecycle.md` gains "Ready". Pinned in
  `tests/integration/many_clients_test.ts`.

### B269 — the client's own warnings cannot be routed, and do not say which client (landed 2026-10-05)

- **Where from:** lens 3.
- **What a user hits:** a process with two clients prints
  `cosmo: read cache
  disabled — publication "cosmo" does not exist in this database …`
  — which database? Every client warning (read cache fault, replica-identity
  drift, `membershipCap`, an unheard live error, `$disconnect` waiting on a
  transaction) is a hard-wired `console.warn`/`console.error`; only server
  notices have a hook (`onNotice`), and `QueryEvent` carries no client identity
  either.
- **Candidate:** `createClient({ name })`, prefixed to every warning and carried
  on `QueryEvent`; an `onWarning(warning)` hook (code, message, client name) in
  the shape of `onNotice`, defaulting to today's stderr line.
- **Built (2026-10-05):** `createClient({ name, onWarning })`. Every client
  warning goes through `src/client/warnings.ts` with a stable `CosmoWarningCode`
  (`read-cache-disabled`, `replica-identity-drift`, `membership-cap`,
  `unheard-live-error`, `open-transactions`, `relay-matching-declined`), headed
  `cosmo [name]:`; the default prints as before. `QueryEvent.client` carries the
  name. `docs/observability.md` "Client warnings". Pinned in
  `tests/integration/many_clients_test.ts`.

### B270 — a graceful `$disconnect` prints "read cache disabled" (landed 2026-10-05)

- **Where from:** lens 3 (`multi/t12.ts`, `t13.ts`).
- **What a user hits:** `$disconnect()` on a client with `cache.reads` prints
  `cosmo: read cache disabled — write CONNECTION_ENDED 127.0.0.1:5433. Reads run
  uncached until the replication stream is available.`
  — right after the first read, and after a live query was opened and destroyed
  (not when the client sat idle for 1.5 s first). Every test that builds a
  client per case prints it.
- **Candidate:** the cache's `fault` ignores the stream ending because the
  client is closing; pin "no stderr on `$disconnect`" for a cache-enabled client
  in the three timings.
- **Built (2026-10-05):** the read cache's fault ignores a stream ended by
  `$disconnect` (`engine.closed`). Pinned in
  `tests/integration/many_clients_test.ts`: nothing on stderr in four timings
  (right after the first read, after a live query came and went, after sitting
  idle, before anything ran).

### B271 — leaving out `custom` type-checks and fails at runtime; a guide does it (landed 2026-10-05)

- **Where from:** lens 4.
- **What a user hits:** `docs/observability.md:171` (`onNotice`) builds
  `createClient({ connection, metadata, onNotice })` against the blog schema,
  which has Custom columns; it type-checks (`check:docs` is green) and throws
  `invalid metadata — Custom column author.avatarUrl has no resolver configured`.
  So do `createClient<Models>({ connection, metadata })` and the two-generic
  form (`types/` probe). `docs/custom-columns.md` promises "leaving a model out
  is a compile error at the `createClient` call" — leaving `custom` out is not.
- **Candidate:** `custom` required in the options type when `Models` has a
  Custom column (and the bare call's `M` inferred from `metadata` if the
  artifact type can carry it); fix the guide snippet.
- **Built (2026-10-05):** `custom` is required when a model has a Custom or
  CustomSql column (`CustomOption<M>`, also on the seed options), and the
  artifact module `generate` writes types its value `CosmoMetadata<Models>`, so
  `createClient({ connection, metadata })` infers the models; an older artifact
  module still compiles and infers nothing. The `onNotice` example gained
  `custom`. Pinned in `tests/type-tests.ts` (a Custom column, and a nullable
  CustomSql one alone). The merge gate's `bench:types` caught the first form,
  `keyof CustomConfig<M>`, doubling `createClient` (85.5K → 184K at 200 tables);
  `CustomOption` now `Extract`s each model's value union for the tags'
  discriminants (93.3K; 53.3K on the 100-enum schema, where it meets each label
  — a per-column mapped type cost more on every schema), and the two
  `createClient` ceilings rose to 100K and 58K. Without `strictNullChecks`
  `custom` stays optional, so the setting's error is still the only one (B227;
  the consumer runner now matches an error with its elaboration lines, where TS
  7 names the member).

### B272 — a live query's rows have a different key order from the same plain read (landed 2026-10-05)

- **Where from:** lens 1, then lens 4 (`docs/blog/src/keyorder.ts`).
- **What a user hits:** `select: { title, id, slug }` reads as
  `{"title":…,"id":…,"slug":…}` from `findMany` and as
  `{"id":…,"slug":…,"title":…}` from the same query with `subscribe: true`
  (`findOne` too). A server forwarding `JSON.stringify(data)` sends different
  bytes for one result depending on the surface — ETags, response caches and
  snapshot tests see a change that is not one.
- **Candidate:** the live decode keeps the projection's order (or the plain read
  sorts, but one order for both); a parity pin over each surface.
- **Built (2026-10-05):** a shared live query's member rows come in the member's
  own order: `share.ts#projectRow` iterates the member's keep set, and a
  select-mode member whose order differs from the group's sorted superset
  projects. Pinned in `tests/unit/share_test.ts` and a byte-parity step in
  `tests/integration/many_clients_test.ts`.

### B273 — a subscription has no current value, and the guide's `nextData` helper hangs (landed 2026-10-05)

- **Where from:** lens 4.
- **What a user hits:** `docs/live-queries.md`'s `nextData(recent)` resolves on
  the _next_ `data`; called where the guide calls it, after `recent` has
  emitted, it waits for a write that never comes (the guide's run timed out
  there). A backend fanning one live query out to late joiners (an SSE endpoint
  per request) has to cache the last emission itself, because nothing exposes
  it.
- **Candidate:** a read-only `sub.current` (the last emitted payload, or
  `undefined` before the first) and a `sub.next()` / first-value promise that
  resolves immediately when one exists; the guide's helper rewritten on it.
- **Built (2026-10-05):** every live query has `current` (the last `data`
  payload) and `latest()` (it, or the first one); `latest()` rejects on an error
  and on `destroy` before a first result. The guide's `nextData` became
  `latest()`. Pinned in `tests/integration/many_clients_test.ts` and
  `tests/type-tests.ts`.

### B274 — row-returning bulk writes are an emitter only (landed 2026-10-05)

- **Where from:** lens 2 (cases 35, 37).
- **What a user hits:** Kysely's `insert … returning` / `update … returning`
  port to `createMany`/`updateMany` with `stream: true`, which returns a
  `MutationStream` emitter: not awaitable, not async-iterable — unlike
  `findMany({ stream: true })` two sections away. Every port wraps it in a
  hand-written promise (`data` into an array, `finish`/`error` to settle).
- **Candidate:** `MutationStream` is also `PromiseLike<Result[]>` (resolve on
  `finish` with the rows, reject on the first `error` unless `continueOnError`)
  and `AsyncIterable<Result>`, keeping the events.
- **Built (2026-10-05):** a `MutationStream` is also `PromiseLike<R[]>` and
  `AsyncIterable<R>`, buffering nothing until first used; used after its first
  event, it rejects (the rows already emitted are gone). Pinned in
  `tests/integration/mutation_test.ts` and `tests/type-tests.ts`.

### B275 — a cursor anchored on values, not on a row that may be gone (landed 2026-10-05)

- **Where from:** lens 2 (cases 16, 16b, `kysely/src/cur.ts`).
- **What a user hits:** an API that hands out a keyset token — Kysely's
  `(created_at, id) < ($1, $2)` — has no cosmo spelling: `cursor` takes a
  primary key and reads the anchor's order values from the row, so the token
  must be a row that still exists. When the end row of a page is hard-deleted
  between requests, the next page is empty and the walk ends with rows still
  ahead (`specs/pagination.md` "Cursor row gone", by design). The hand-written
  `OR` form works but is not the row comparison the cursor compiles to.
- **Candidate:** `cursor: { after: { createdAt, id } }` (values for every order
  key plus the primary key), compiled to the same keyset as a row cursor, with
  `endCursor` able to emit it. Decision: worth a new cursor form before 1.0?
- **Decided (2026-10-05):** build it.
- **Built (2026-10-05):** `cursor: { after: { …order keys, …primary key }
  }`
  (`ValueCursor<Model>`): an exclusive keyset over typed parameters, on plain
  and live cursor reads. Refused: `skip`, an order on a relation or expression,
  a missing or extra key, `null` on a NOT NULL key. `endCursor` is unchanged (a
  row cursor). `docs/querying.md` and `specs/pagination.md` "Value cursors".
  Pinned in `tests/unit/compile_test.ts`, a deleted-anchor walk in
  `tests/integration/plans_test.ts`, and `tests/type-tests.ts`.

### B276 — `docs/from-kysely.md` (landed 2026-10-05)

- **Where from:** lens 2.
- **What:** the 38-case mapping as a guide, beside `from-prisma.md` and
  `from-drizzle.md`: what ports directly (above), what needs an entry-file
  `CustomSql` column (aggregate `filter` in a projection, `date_trunc` grouping,
  `coalesce` in a projection, window functions — `rank() over (…)` has no form
  at all, `$raw` returns only model columns), what has no verb
  (`insert …
  select`: `$execute`), the cursor (B275), `.returning()` (B274),
  `orderBy` as an object (an array is refused) with `$sql` needing `dir`, and
  the value types (`int8` as `bigint`, counts as numbers).
- **Built (2026-10-05):** `docs/from-kysely.md`, linked from `docs/README.md`
  and `README.md`; type-checked and run like every guide.

### B277 — `check:docs --run`: execute the guides, not only type-check them (landed 2026-10-05)

- **Where from:** lens 4 (`docs/exec.ts`, `docs/join.py`).
- **What:** type-checking let through a snippet that throws on its first line
  (B271), a helper that hangs (B273), a headline claim that is false at start-up
  (B268), `raw-sql.md`'s `%` needing `pg_trgm` (absent from the blog database),
  guides that create one slug twice (`read-replicas.md:80`,
  `timestamps-versions.md:67`) and slugs the blog seed never makes (`hello`,
  `versioned`, `drafts-are-fine`). A `--run` mode — the probe's approach:
  concatenate, comment out `@ts-expect-error` statements, run each guide against
  a freshly seeded blog database under a timeout, report each failing statement
  by guide line — in CI beside the e2e job, with a `<!-- docs-check: no-run -->`
  marker for blocks that are illustrative only. The blog seed gains the rows the
  guides name.
- **Built (2026-10-05):** `deno task check:docs --run`: each guide in its own
  process (60 s) against a fresh copy of `cosmo_docs_template` (the blog's
  migrations, `pg_trgm`, its publication and seed; `docs/run-db.ts`,
  `docs/run-guide.ts`), failures reported by guide line; `@ts-expect-error`
  statements are left out, declared inputs run as `undefined`, and
  `<!-- docs-check: no-run -->` marks a block on a schema of its own. In CI
  beside the e2e job. The blog seed gains `hello` and `drafts-are-fine`. The run
  fixed `live-queries.md`, `raw-sql.md`, `timestamps-versions.md` and
  `from-prisma.md`, and found a statement-cache bug: `$sql` given an array of
  builders was keyed as a list of plain values and threw a `TypeError`; it now
  bypasses the cache as one builder does (pinned in `tests/unit/raw_test.ts`).
  All 33 guides run.

### B278 — two misleading error texts (landed 2026-10-05)

- **Where from:** lenses 1 and 2.
- `having: { _count: { gt: 9 } }` (the spelling is
  `_count: { _all: { gt: 9 } }`) fails with
  `unknown column issue.gt — if the table has it, the metadata
  artifact is behind: re-run cosmo generate`
  — pointing at the artifact for a typo in an aggregate block.
- A refusal inside a relation filter names the related model with the root's
  path: querying `owner`, the message is
  ``cosmo: item:
  `where.AND[0].Items.none.i.notIn[0]` expects a whole number``
  — `item` has no `where.AND[0].Items`.
- **Candidate:** the aggregate block's own message ("`_count` in `having` takes
  `_all` or a column"); a nested refusal names the root model.
- **Built (2026-10-05):** an operator directly under a `having` aggregate block
  names the spelling
  (`` `_count` in `having` takes `_all` or a column,
  each with its own condition — write `_count: { _all: { gt: … } }` ``);
  a refusal inside a relation filter is headed by the root model with the
  related one beside (``user: `where.Posts.some.views…` (on post)``,
  `context.ts#subjectAt`). Pinned in `tests/unit/agg_test.ts`, `where_test.ts`
  and `relation_agg_test.ts`.

## Filed while building the thirteenth round (2026-10-02)

Items found while building B244–B259; B260 and B261 stay open in
`plans/backlog.md` until they land.

### B262 — a filter on a domain over an enum fails: Postgres has no `=` for it (landed 2026-10-03)

- **Where from:** building B248 (2026-10-02), probed on PG 18.
- **What a user hits:** a column typed `create domain account_tier as tier`
  (`tier` an enum) cannot be filtered at all: `t = 'basic'`, `t = any(…)` with
  the list cast to the domain or to the enum, and `t = 'basic'::account_tier`
  all fail with `operator does not exist` — the enum's `=` is polymorphic
  (`anyenum`), which a domain does not resolve. `order by t` works.
  Pre-existing: cosmo's filters never compiled anything else for it.
- **Candidate fix:** where a column's type resolves (`typesOf`) to an enum
  through a domain, compare the column cast to the enum
  (`t::"public"."tier" = …`) in `where.ts`; pin `eq`, `in` and an order.
- **Built (2026-10-03):** `qualify.ts#comparable` casts a domain-over-enum
  column (a domain chain is followed, through `typesOf`) to its enum, qualified,
  wherever cosmo compares it: a filter's operand (`valueConditionTerm`, so
  `HAVING` too), a column reference's operand (`refOperand`, a grouped column in
  `resolveGroupRef`), `_min` / `_max` (`aggregateExpr`), and a cursor's keyset
  and anchor (an `OrderItem#compare`, through to-one hops). `filterCast` gives
  an `in` list the qualified enum's array. `ORDER BY` stays on the bare column:
  Postgres orders a domain over an enum natively, and `ORDER BY t::tier` loses
  the index's order (probed: a seq scan and a sort where the bare column reads
  the index); the comparison's cast keeps a `Bitmap Index Scan`. Not affected: a
  foreign key between such columns cannot be created at all
  (`cannot be implemented`), so no relation join compares one; `GROUP BY`,
  `DISTINCT` and `count(distinct)` resolve natively; writes assign the base to
  the domain implicitly. Pinned in `beyond_tables_test.ts` (eq, neq, in, notIn,
  a domain over the domain, a reference with and without `nullsEqual`, min /
  max, a cursor direct and through a to-one relation, `updateMany`'s filter, and
  a live count).

## App patterns, porting from Drizzle, bulk data, Postgres beyond plain tables (assessment 2026-10-02, thirteenth round; landed 2026-10-02)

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

### B244 — every `CustomSql<Date>` reads as an Invalid Date (landed 2026-10-02)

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
- **Built (2026-10-02):** `decode.ts#dateParser` reads a type it does not know
  (a custom column's `""`) with the new `anyDate`, which sniffs the text: no
  colon is a day, an offset an instant, neither a naive timestamp's UTC wall
  clock (the bare `'date'` family's decoder uses it too, so a naive text no
  longer reads as host-local there). `generate` keeps recording `""`. Pinned in
  `tests/integration/porting_test.ts` over a `timestamptz`, a naive `timestamp`
  and a `date`, on the native and the JSON (live) transport.

### B245 — `createMany` overflows the stack past ~100k rows, and costs 6 KB of heap a row on the way (landed 2026-10-02)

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
- **Built (2026-10-02):** `context.ts#params` hands its transform the values as
  one array (`Placeholder.many`; the cache's extraction calls it the same way),
  so no row count reaches the argument limit. A `createMany` past
  `model-client.ts#UNCACHED_ROWS` (1,000) compiles outside the statement cache;
  `arrayLiteral` skips the two `replaceAll`s for text without a quote or
  backslash. 100k rows: 3.1 s and 278 MB peak rss (was 4.0 s, ~600 MB); 250k
  succeed (9 s). Compile is ~0.7 s of that per 100k rows (per-row checks and set
  keys), left as is. Pinned by a 250,000-row e2e in
  `tests/integration/bulk_test.ts`; no `bench/` case.

### B246 — the driver pins the first call of every statement shape, arguments and all, for the life of the process (landed 2026-10-02)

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
- **Built (2026-10-02):** fork v3.8.12 (`b4ee324`) formatted the origin stack at
  capture and keyed both caches weakly — enough on Node, not on Deno, which
  keeps an Error's call sites after formatting. v3.8.13 (`184078a`) caches the
  stack's text alone (one `WeakMap`); both tagged and pushed with the user's OK,
  the fork's new test ("The first call of a statement does not pin its
  arguments", a closure-held `Buffer` behind a `WeakRef`) fails on both runtimes
  without it. Here the pin moves to `#v3.8.13`. The e2e found a second pin of
  cosmo's own: a cached batch shape's parameter transform was a closure inside
  `batchInsert`, so it held the call's `data` for the life of the entry —
  `mutate.ts#columnText` closes over the column's encoder, prop and indexes
  alone. `bulk_test.ts` asserts a `WeakRef` to the data of a 250k and of a
  200-row (cached) call is collected after a GC (`node:v8` `--expose-gc`, on
  Deno and Node).

### B247 — retiring a partition leaves live queries on the partitioned model stale, indefinitely (landed 2026-10-02)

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
- **Decided (2026-10-02): install, degrading.** Setup installs the event trigger
  (DROP/DETACH, and the leaf TRUNCATE trigger on a partition created later) and
  a statement-level TRUNCATE trigger on each leaf, both emitting a logical
  message the client reads as a whole-table mark; a role that may not create
  event triggers gets a warning and the leaf triggers only, and the guide names
  `reload()` for the rest.
- **Repro:** `probe/round13/pg/src/p4.ts`.
- **Built (2026-10-02):** not a logical message — pgoutput delivers those only
  from PG 14 and the fork does not decode them — but a published `__cosmo_marks`
  table whose inserts the client reads as the whole-table mark
  (`wire.ts#markOf`; the direct engine turns it into a truncate, the relay into
  its `m` change, both decode the table whoever watches). `src/cli/marks.ts`
  installs, per schema with a partitioned model, the table and a
  `SECURITY
  DEFINER` mark function, a statement-level `AFTER TRUNCATE` trigger
  `__cosmo_mark_<root oid>` per leaf, and (superuser only, else a logged gap)
  the event triggers `__cosmo_partitions_end` (an `ALTER TABLE` on a partitioned
  table marks its root; every leaf lacking the trigger gets one) and
  `__cosmo_partitions_drop` (a dropped leaf's trigger name carries the root
  oid). Failures are `WARNING`s, never the DDL's; marks are kept a day. Probed
  first: DETACH/ATTACH report the parent at `ddl_command_end`, CREATE …
  PARTITION OF the new leaf, DROP the leaf's trigger at `sql_drop`. The guide's
  sentence is corrected; `specs/partitions.md` and
  `docs/views-and-partitions.md` state the mechanism. Pinned in
  `beyond_tables_test.ts` (a live count through a new partition, two leaf
  truncates, detach, attach, drop; a re-run installs nothing) and
  `relay_test.ts` (a mark through the relay). Round-13's p4 probe refreshes at
  every step.

### B248 — `in` / `notIn` on a domain column validate the filter values against the domain (landed 2026-10-02)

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
- **Built (2026-10-02):** `qualify.ts#filterCast` casts a filter value to a
  domain's base, used by `in` / `notIn` lists and the date-family comparison
  casts; writes keep the domain. Pinned in `beyond_tables_test.ts` (text, int
  and date domains). Found on the way: a domain over an enum compares with
  nothing in Postgres (no `anyenum` resolution) — filed as B262.

### B249 — connecting an already-linked row through a many-to-many throws (landed 2026-10-02)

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
- **Built (2026-10-02):** a through `connect` (and connect-or-create) inserts
  its join row with `ON CONFLICT (<cols>) DO NOTHING` when the join model's
  primary key or a unique group is exactly the link's near and far columns
  (`mutate.ts#linkKey`); otherwise the plain insert stays, so another unique on
  the join table still raises. Pinned in `porting_test.ts`: connect twice,
  twelve concurrent connects, a missing target still a not-found.

### B250 — `subscription-setup` breaks writes to an inheritance child it never modelled (landed 2026-10-02)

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
- **Built (2026-10-02):** `subscription.ts#member` publishes every model table
  `ONLY` (probed on PG 13 and 18: a partitioned parent keeps covering its
  partitions); a re-run drops a child an earlier run published; setup logs a
  model parent's unpublished inheritance children. `errors.ts#noIdentity` maps
  the `55000` to a `DatabaseError` naming the table and the fix
  (`specs/errors.md`). Pinned in `beyond_tables_test.ts`.

### B251 — soft delete's recommended uniqueness costs the column its `Unique` (landed 2026-10-02)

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
  SQL, whether or not duplicates exist, naming the partial index and pointing at
  `findFirst`. No type-layer change.
- **Repro:** `probe/round13/app/src/sd.ts`, `sd2.ts`.
- **Built (2026-10-02):** `introspect.ts` reads a partial unique whose predicate
  is exactly `(<col> IS NULL)` (`pg_get_expr` against `quote_ident`), `pull`
  emits it as `Unique` (a full unique on the same columns wins) and records
  `uniquesWhereNull` in the cache; relations ignore it. `generate` records the
  label in `ModelMeta.liveUniques` when the column is the `DeletedAt` one, and
  otherwise leaves it out with a warning — first built as a refusal, which the
  gate's `shapes_test` showed fails a fresh scaffold (it tags no `DeletedAt`).
  `model-client.ts#liveUniqueGuard` refuses a singular write through it with
  deleted rows in view; B255's upsert carries the predicate. Pinned in
  `beyond_tables_test.ts`. Not done: `examples/blog`'s slug index stays a full
  `UNIQUE` — the example is pinned to v0.14.0, which reads neither; it goes
  partial at the v0.15.0 re-pin (B261).

### B252 — three messages that name the wrong cause (landed 2026-10-02)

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
- **Built (2026-10-02):** a `23514` / `23P01` without a constraint name carries
  the server's message (its detail, user data, stays in `cause`); a singular
  write whose row was matched (or that inserts) but came back empty names the
  `BEFORE` trigger, after the version-conflict check (an `ifVersion` race also
  reads matched 1); `orderBy.$sql` without a valid `dir` names
  `{ expr, dir, nulls? }`. Pinned in `beyond_tables_test.ts` and
  `tests/unit/raw_test.ts`.

### B253 — no typed spelling for grouping by an expression, though one already half-works (landed 2026-10-02)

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
- **Built (2026-10-02):** nothing to build in the runtime or the type layer —
  `GroupByKey` already admitted an argless `CustomSql` and `agg.ts` compiled it;
  with B244 it returns the right groups. Pinned (type-tests, e2e plain and live
  in `porting_test.ts`); `specs/custom-columns.md`'s "runtime rejection" line,
  `specs/aggregates.md`, `docs/custom-columns.md` and `docs/raw-sql.md` say so.

### B254 — an arbitrary offset cannot be expressed (landed 2026-10-02)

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
- **Built (2026-10-02):** `offset` on the offset arm (`OffsetPaging`), refused
  beside `page` by `CursorlessPaging` (at the key) and `pageMode`, tombstoned on
  the cursor arm and the stream mode; `compile.ts#offsetLimits` for reads and
  includes, `offsetLimit` for the live list (`limit all` without a size); the
  live surface's `next()` / `prev()` slide it, `jump()` drops it. Pinned in
  type-tests and `porting_test.ts`; `specs/pagination.md` records the reopened
  decision.

### B255 — no bulk upsert, so a sync by natural key costs one statement a row (landed 2026-10-02)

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
  `createMany({ data, onConflict: { target, update: 'all' | [columns] } })` on
  the batch path only; `'all'` takes every provided column from the incoming
  row; the count is inserted + updated; `UpdatedAt`/`Version` stamp, soft-delete
  visibility applies; a live-scoped target carries its predicate.
- **Repro:** `probe/round13/bulk/src/b8.ts`.
- **Built (2026-10-02):** `createMany({ onConflict: { target, update } })` on
  the batch path (`mutate.ts#upsertClause`, `bulkUpsertOf`): the target a
  primary key or unique group exactly, `update` `'all'` or columns every row
  sets, `UpdatedAt` / `Version` advanced, a soft-deleted holder left alone
  (`DO UPDATE
  … WHERE deleted_at IS NULL`), a live-scoped target's predicate,
  `upsert` self-write images, Postgres's `21000` mapped. Types `BulkConflict` /
  `ConflictMode`. Pinned in type-tests and `bulk_test.ts`; `specs/mutations.md`
  "Bulk upsert", `docs/querying.md` "Bulk upsert".

### B256 — `stream: true` on a bulk write is one statement per row, and nothing says the price (landed 2026-10-02)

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
- **Built (2026-10-02):** a `createMany` stream without `continueOnError` runs
  `mutate.ts#compileCreateRows` per 1,000-row slice in a savepoint — the batch
  insert, its rows read back through the projection ordered by set and
  `row_number()` over the insert's `RETURNING` (images on the first row only) —
  and reruns a slice row by row when its rows do not pair with the input or it
  fails. 10,000 rows: 0.50 s (was 4.46 s). Pipelining the per-row statements was
  tried first and gained nothing: the server's per-statement cost here is ~0.2
  ms, pipelined or not. The other streams stay per row; the guide states the
  price. Pinned in `bulk_test.ts` (order across two column sets, an error index
  in a later slice, `skipDuplicates` and trigger fallbacks, a nested row, an
  abort).

### B257 — a live query on a plain view never refreshes (landed 2026-10-02)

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
- **Built (2026-10-02):** `introspect.ts` records a view's base tables (a
  recursive walk of `pg_depend` over `pg_rewrite`, through plain views only, a
  partition as its root) into the cache and `ModelMeta.reads`; `newScope`
  records each base table with every column in a live footprint; setup publishes
  a base table no model covers when it has a replica identity, and names it
  otherwise. Pinned in `beyond_tables_test.ts` (a nested view, a non-model base
  table).

### B258 — tenant scoping is every call site's job, and the example's helper has its comment backwards (landed 2026-10-02)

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
- **Built (2026-10-02):** `examples/tasks/src/tenancy.ts` spreads the scope
  last, with the comment saying why; scopes are filed as B260.

### B259 — coming from Drizzle has no guide, and its migrations folder is refused whole (landed 2026-10-02)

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
- **Built (2026-10-02):** `docs/from-drizzle.md` (schema/workflow table, the
  migrations-folder rename and baseline, the query reflex table, checked
  snippets), linked from `docs/README.md`; `docs/from-prisma.md` names `offset`.

## Found while building the twelfth round (2026-10-02; landed 2026-10-02)

### B243 — a deadline on a statement queued inside a transaction fails the whole transaction with a raw `57014` (landed 2026-10-02)

- **What a user hits:** inside `$transaction(fn)` on a client with
  `queryTimeout`, a statement issued while an earlier one of the same
  transaction is still running waits behind it on the transaction's connection.
  When its deadline fires first, the statement itself rejects with the right
  `QueryTimeoutError` (`started: false`, B238) and the callback can catch it —
  but the transaction then rejects anyway, with
  `Error: 57014: canceling statement due to user request` raised in the driver's
  `Query.cancel` (`../postgres/src/index.js`, the "not yet sent" branch:
  `queries.remove(query); query.reject(Errors.generic('57014', …))`). It is the
  driver's own error, not a cosmo class, though the statement never reached the
  server and the earlier one finished normally.
- **Where:** found writing B238's e2e (`tests/integration/cancel_test.ts`, "a
  timeout that never started says what it waited for", which catches the
  transaction's rejection to stay on topic). Pre-existing: the same flow failed
  the same way before B238.
- **Candidate fix:** decide what a dequeued statement means to its transaction.
  It never ran, so nothing on the server is aborted: the fork's `begin` scope
  should not count a statement it dequeued as a failure of the transaction (fork
  change, then a version bump here). Failing that, cosmo maps the rejection: a
  `57014` from a dequeue inside a scope whose statement already rejected with a
  `QueryTimeoutError` becomes that error, so the caller sees one cosmo class,
  not the driver's.
- **Decision needed:** whether a timed-out queued statement should fail the
  transaction at all (Postgres would not have aborted it) or only itself.
- **Repro:** the B238 step above without its trailing `.catch(() => {})`.
- **Decided 2026-10-02:** the fork fix — a statement that never ran fails only
  itself, as Postgres would not have aborted the transaction.
- **Built:** driver fork v3.8.11 (`33bd764`, tagged and pushed). The cause was
  narrower than the entry's guess: the "not yet sent" branch of `cancel()`
  removes the query from the pool's queue, but inside `begin()` it sat in the
  scope's own queue (behind a describe-first run or a cursor, which park the
  connection as full), and the scope's handler records every rejection of a
  statement it dispatched as the transaction's `uncaughtError`, rethrown after
  the callback returns. The handler now skips a query whose `cancelled` is
  `true` — set only by that branch; a written statement's cancel gets the
  CancelRequest's `{ resolve, reject }`, and its `57014` from the server still
  fails the transaction (pinned by a new fork test beside the dequeue one). The
  fork's own "Cancel while queued behind a cursor in a transaction" pinned the
  old outcome and now expects a commit. Here: the pin moves to `#v3.8.11`
  (`package.json`, the install hint in `options.ts`, `docs/deployment.md`);
  B238's e2e step in `cancel_test.ts` drops its `.catch(() => {})` and asserts
  the transaction commits and takes a statement after the timeout (failing on
  v3.8.10 with the raw `57014`); `specs/cancellation.md` and
  `docs/transactions.md` (the "catching does not undo it" paragraph) state the
  exception; `CHANGELOG.md` gains a Fixed entry. On the way: the gate's coverage
  run missed the fall-through of the `for…of` in the relay's `matchers()`
  (`src/relay/mod.ts`), which `relay_match_test` takes on every run alone — the
  merged lcov lost it, the shape of B72's loop. It is a `.some()` now; the next
  full run covered it.

## Query plans at volume, specs as the 1.0 contract, extension workloads, the 3am incident (assessment 2026-10-02, twelfth round; landed 2026-10-02)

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

### B233 — a live offset or cursor query builds JSON for every matching row before it takes the page (landed 2026-10-02)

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
- **Landed (dabdf60):** `compile.ts#buildLiveWindow` — the live row surfaces
  (offset list, `findOne`, the cursor window) select `<root>.*` plus the order
  keys under the bare `where`, ordered and limited there, and build the
  projection over that window under the root's own alias, so every column
  reference, lateral and CustomSql reads the window's row unchanged; the total
  (`count(*)`) and the cursor's `qne` read the bare `where`. `levelParts` is
  `buildLevelCore`'s first half, shared by both shapes. The count opt-out is
  `subscribe: { count: false }` (inside the knob, so it can only appear on a
  live query), typed as `UncountedPaginatedResult` (`ListSubscribeKnob`, matched
  as its own branch: `{ count: false }` alone shares no key with the plain
  knob's weak `{ throttle? }` and fell through to `QueryPromise` — the docs
  check caught it). Its surface is a share kind of its own (`uncounted`),
  compiles with `peek` (pageSize + 1) and trims the peek row before keys,
  resolvers, the delta and membership; `last()` refuses; other surfaces refuse
  the key. groupBy keeps its CTE (a group total needs every group). Measured
  after on the probe: the feed 9,224 ms → 112 ms, 6.6 ms with `count: false`;
  the live KNN 5–58 ms. `tests/integration/plans_test.ts` pins the include
  lateral at ≤ pageSize loops; `live_test.ts` the uncounted surface.

### B234 — cursor pagination scans to the cursor, and over a non-unique order never ends (landed 2026-10-02)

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
- **Landed (dabdf60):** `totalOrder` appends every primary-key column the caller
  did not order by, in the direction of the caller's last key (`lastDirection`),
  so `{ createdAt: 'desc' }` walks `(created_at, id)` desc and one index scan
  serves it. `OrderItem.total` marks a NOT NULL column of the row itself (B240's
  test); over all-total same-direction keys the keyset is a row comparison
  `(a, id) <= (<anchor a>, <anchor id>)` (one scalar subquery per key, which
  Postgres takes as an index condition), otherwise the expanded form with `=` /
  bare `>` on total keys, led by a sargable bound when the lead is total.
  Measured: depth 500k 223 ms → 0.51 ms (`createdAt` desc), 0.14 ms by id; the
  ties walk visits each row once. Found on the way: a first page read without a
  cursor orders only by what it spells, so its last ties can repeat on the next
  page — documented (spell `{ k, id }`), not changed (offset reads keep their
  own order). Pinned by `compile_test.ts` and `plans_test.ts` (index condition,
  no filtered rows, the ties walk over five orders).

### B235 — a typed JSON key filter throws on one malformed row, matches across types, and never uses an index (landed 2026-10-02)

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
- **Landed (3cc16d8):** `where.ts#typedLeaf` —
  `case when jsonb_typeof(x) = '<type>' then (x #>> '{}')::<cast> end` for the
  string, number and boolean leaves. The containment beside a key equality
  (`doc @> {key: value}`, a `params` over the key's and the value's paths, bound
  through `sql.json` — a plain string bound to `::jsonb` was double-encoded and
  matched nothing, which only the e2e showed) is added only outside every
  negation: the leaf is NULL where the key is missing and the containment FALSE,
  so under `NOT` they disagree. `Ctx.negated` / `context.ts#underNot` count the
  enclosing `NOT`s (the where-level and JSON `NOT`, and `every`'s inner
  negation). Measured: the rare-value filter 415 ms → 0.05 ms over 1M rows
  (bitmap on `jsonb_path_ops`).

### B236 — `cosmo migrate` waits for a table lock with no timeout and no word, and the app queues behind it (landed 2026-10-02)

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
- **Landed (499bfd0):** `migrate/mod.ts#applyWithRetry` over `applyFile`:
  `SET LOCAL lock_timeout` after BEGIN (a session `SET` for a no-transaction
  file, undone by the `RESET ALL` after it), a `55P03` retried up to
  `LOCK_ATTEMPTS` (5) with a jittered doubling backoff from ~0.5 s (injectable
  for the tests), the final failure naming the blocker and the three ways out.
  `watchLocks` asks a lazily-opened second session for
  `pg_blocking_pids(<session pid>)` every second (sooner under a short timeout),
  the line formatted by the server; it prints when the set of blocking pids
  changes (comparing the text re-printed every second, since the transaction age
  moves). `-- cosmo: lock-timeout <ms>` (`split.ts`), `migrations.lockTimeout`
  (`config.ts`, `DEFAULT_LOCK_TIMEOUT`), and `lockTimeout` in `cosmo/migrate`.

### B237 — a transaction's `signal` is not the deadline `transactions.md` says it is (landed 2026-10-02)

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
- **Landed (5fd4112):** `transaction.ts#deadline` races the callback's promise
  against the transaction's signal inside the driver's `begin` body: an abort
  rejects with the reason, which rolls back and releases the connection at once,
  and marks the scope ended. A statement the abandoned callback issues later is
  refused before dispatch with the signal's reason (the scope's signal is
  checked ahead of the ended-scope refusal), not `invalid-state` as the
  candidate said — the same answer every statement of an aborted scope gets.
  Pinned with the probe's shape in `cancel_test.ts`.

### B238 — a query starved of a connection is reported as a slow query (landed 2026-10-02)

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
- **Landed (5fd4112):** `QueryTimeoutError` gains `started` and `pool`; the
  deadline reads the statement's `startedAt` when it fires and, for one that
  never started outside a transaction, the pool's gauges. The message names the
  wait (a connection, or an earlier statement of the transaction) and points at
  `docs/transactions.md` "A transaction that never ends" (new: `signal`,
  `$metrics().pool`, `idle_in_transaction_session_timeout`). `deployment.md`'s
  caps list names both. Found on the way: B243.

### B239 — a statement cannot be traced back to the code that issued it (landed 2026-10-02)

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
- **Landed (cf007ab):** `label` on every verb (typed in `Cancellable` beside
  `signal`, `QueryLabel`; intake kind `label`: 1–128 printable ASCII without
  `*`). The comment is added at dispatch — the statement cache's `dispatch` and
  `compileThrough`'s cache-off path — so it stays out of the shape key, and a
  WeakMap carries it from the statement object to the event's `label`. Live
  refreshes carry their subscription's label (share groups key on it).
  `application_name: 'cosmo'` on pools opened from a URL unless `PGAPPNAME` is
  set (`runtime/env.ts#getEnv`); the URL's own wins in the driver.
  `docs/observability.md` "Tracing a statement to its code".

### B240 — `nulls: 'last'` on a NOT NULL column turns an index read into a full sort (landed 2026-10-02)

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
- **Landed (dabdf60):** `buildOrder` drops the NULLS clause on a column with
  `nullable: false` that is not CustomSql, not translated (the fallback lateral
  can be NULL) and not reached through a to-one hop (a new `hop` parameter on
  the recursion). The guide's advice now says it is for nullable columns,
  missing to-ones and aggregates.

### B241 — the extension guides leave out the three things a vector or geo app hits first (landed 2026-10-02)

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
- **Landed (2a7f922):** `emit.ts#hiddenVectors` / `stubBody`: a new table's stub
  declares each vector column `Hidden<XBase['col']>` (indexed access, so the
  entry imports only `Hidden`; an appendix adds that import when the entry lacks
  it) under a two-line comment. `drift.ts#newVectors` warns for a vector column
  added to a table already in the previous cache, unless an entry interface over
  the base declares it. `generate` reads the indexed-access spelling as hidden
  (e2e). Guides: `extensible-scalars.md` "Filtered nearest neighbours return
  fewer rows than asked" (`hnsw.iterative_scan`, `ALTER ROLE` or the
  `postgres()` instance's `connection`) and "The distance as a value"
  (`::float8[]::vector`, `Hidden` embeddings); `postgres-types.md` the distance
  in metres (`ST_GeomFromGeoJSON(${from})::geography` in a `pure` CustomSql),
  all type-checked; the circular references replaced.

### B242 — specs and guides that say something the code no longer does (landed 2026-10-02)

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
- **Landed (4a7eba0, and the pagination/query-compilation lines with dabdf60):**
  every sentence above fixed; `errors.ts`/`context.ts` say "more than 65,533
  values"; the include-depth refusal is headed by `ctx.rootModel`;
  `schema.ts#relationOf` answers a relation-argument key written into the
  include map (`where`, `select`, `orderBy`, …) with "belongs one level down"
  after the did-you-mean, instead of the stale-artifact advice.
  `probe/round12/refs.py` is now `tests/unit/doc_refs_test.ts`.

## The 1.0 surface, the consumer's compiler (assessment 2026-10-01, eleventh round; landed 2026-10-01)

Asked how many rounds stand between here and 1.0.0, the answer was an exit
condition, not a count: two rounds in a row with no breaking change and no
silent wrong result, after a review that freezes what 1.0 promises. This round
is that review, plus the lens that it needs beside it. One session, no agents.
Probes in the git-excluded `probe/round11/`:

- `surface/` — `types.txt` (every exported type name), `undoc.txt`,
  `internal.txt`, `emitted.txt` (the names `pull`/`generate` write).
- `consumer/` — the blog example's `src/` against the local build (symlinked
  `node_modules/cosmo`), database `cosmo_probe_r11_blog` (a template copy of
  `cosmo_example_blog`); `src/lib.ts`/`lib2.ts` are the declaration-emit probe,
  `src/nonstrict.ts` the non-strict one, `tsconfig.p*.json` the variants.
- `art/` — a one-table project with an enum in schema `app`
  (`cosmo_probe_r11_art`), for the artifact and CLI probes.
- `cjs/` — a CommonJS consumer.
- `tsconfig.tt.json` — `tests/type-tests.ts` under a plain `tsc`. The other
  compilers came from `npm i typescript@{5.5.4,5.8.3,5.9.2,6.0.3,7.0.2}` in a
  scratch directory; `deno` 2.20 bundles TypeScript 6.0.3.

Two lenses:

1. **The 1.0 surface.** Everything a consumer's code, scripts or files can
   depend on: the runtime exports of `cosmo` and `cosmo/migrate`, every exported
   type name, every key on a live client, model client, query promise and
   transaction client, the error classes, `ClientOptions` and the per-verb
   options, the CLI's commands, flags, output and exit codes, `cosmo.json`, and
   the on-disk formats (metadata artifact, base files, pull cache). Filed
   **B225**, **B226**, **B230**, **B231**. What held:
   - Every duration knob is milliseconds (`queryTimeout`, `statementTimeout`,
     `lockTimeout`, `$disconnect({ timeout })`, `subscribe.throttle`); the one
     driver knob in seconds is converted at the boundary.
   - `limit` on the claim form is Prisma's own spelling for a bulk bound, so
     `take` (reads) beside `limit` (bulk writes) is not a wart.
   - `cosmo.json` refuses an unknown key with its nearest match; the pull cache
     is versioned (`cacheVersion: 2`) and an older CLI refuses a newer cache.
   - The documented typing names (`Client`, `ClientModel`, `TransactionClient`,
     `ModelClient`, `Result`, `FindManyArgs`, `Where`, `Subscription`,
     `SubscriptionData`, `RowStream`, `QueryPromise`) are all exported.
2. **The consumer's compiler.** The blog's `main.ts`/`seed.ts`, a library-style
   `lib.ts`, and `tests/type-tests.ts` under the settings real projects use:
   TypeScript 5.5, 5.8, 5.9, 6.0 and 7.0 (`typescript@latest` is 7.0.2 as of
   this round); `strict` off, `strictNullChecks` off,
   `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`,
   `noPropertyAccessFromIndexSignature`, `skipLibCheck: false`; `declaration`;
   `moduleResolution` `nodenext`/`bundler`/`preserve`; an emitting `tsc → dist`
   build; and a CommonJS consumer. Filed **B227**, **B228**, **B229**, **B232**.
   What held:
   - `exactOptionalPropertyTypes` and `noPropertyAccessFromIndexSignature`: no
     error inside cosmo's types or the generated files.
     `noUncheckedIndexedAccess` errors only on the user's own `rows[0]`.
   - `skipLibCheck: false` is clean on 5.8 and newer (5.5's errors are in
     `@types/node`).
   - `bundler` and `preserve` resolution check clean. The generated files' `.ts`
     imports are all type-only, so they need no `allowImportingTsExtensions`.
   - An emitting build (`nodenext` + `rewriteRelativeImportExtensions`)
     compiles, copies `cosmo.metadata.json` to `outDir`, and runs `main.ts` end
     to end against Postgres.
   - Declaration emit of 14 verbs (selects, includes, `_count`, pages, streams,
     mutation streams, transactions, `groupBy`, translated reads) references
     only `import("cosmo")`, no deep path.
   - TS 7.0.2 checks the whole regression suite clean, in 5.6 s against 19.9 s
     for 5.9.

(The probes and their databases were dropped when the round landed.)

**Decided 2026-10-01**, asked up front and built in one pass on one branch
(`round11`). Each item's `Decided` line is the choice; its `Landed` line what
the build did.

### B225 — nothing says what 1.0 promises, and 310 type names would be frozen by default (landed 2026-10-01)

- **What a user hits:** nothing yet, which is the point. Today every release may
  break anything (0.x). At 1.0 the promise has to name what it covers, and the
  default is everything reachable:
  - `src/types/mod.ts` re-exports all eight modules with `export *`, and
    `src/mod.ts` re-exports that with `export type *`. That is **310 public type
    names**. 78 appear in `docs/`, the README or the example, and 35 more are
    names `pull`/`generate` write into a user's files. The rest are machinery:
    tag interfaces (`AutoTag`, `FKeyTag`, `HasManyThroughTag`, …), key selectors
    (`FKeyKey`, `NullableKey`, `TsVectorKey`), `*Part` picks, `KeyNotOfType`,
    `UnorderablePgType`, the Standard Schema plumbing (`StandardSchemaSuccess`,
    `StandardSchemaSyncProps`, …). 29 of them are named in no guide, spec or
    emitted file. A rename of any of them after 1.0 breaks someone who imported
    it.
  - Nothing pins the export set. A name added, removed or renamed by a refactor
    shows up in no test and no diff a reviewer reads.
  - Every query promise carries a string-keyed `__queryPromise: true`, at
    runtime and in its type (`src/types/results.ts:38`), so it shows in
    autocomplete beside `then` and `toSQL`.
  - The driver is part of the surface without being named as such: `connection`
    takes the fork's `Sql`, `$execute` _is_ the fork's tagged template, and
    errors cosmo does not map "keep the driver's shape". A major of the fork is
    then a major of cosmo.
  - No support window is written as a promise: Node ≥ 26, Deno ≥ 2.9 and
    Postgres ≥ 13 are stated as facts, TypeScript not at all (B229).
- **Where:** `src/mod.ts`, `src/types/mod.ts`, `src/client/query-promise.ts:39`;
  no document holds a compatibility policy.
- **Candidate fix:** write the 1.0 contract as one document
  (`docs/compatibility.md` or a section of the README). It lists what is
  covered: runtime exports; a named list of public types; `ClientOptions` and
  the per-verb options; the error classes and their fields (B231); the CLI's
  commands, flags and exit codes (B230); `cosmo.json` keys; the artifact, base
  file and cache formats (B226); the driver surface reached through `$execute`
  and `connection`; and the support windows. It also lists what is _not_
  covered: error message text, SQL text, `toSQL()` output, `$metrics` key
  additions. Then make the code match:
  - Split the type barrel into a public list and the rest. Machinery stays
    exported, so declaration emit can name it (B228). It moves behind a
    clearly-internal entry or is marked `@internal`, and the policy excludes it.
  - Add a surface snapshot: a checked-in list of every runtime and type export
    name of both entries, and a test that fails on any difference. Changing the
    surface then means editing that file, which a reviewer sees.
  - Make `__queryPromise` a symbol brand.
  - Decide whether `$execute` stays the driver's template, so that the fork's
    API is in the contract, or becomes a cosmo-owned type covering only what
    cosmo promises.
- **Repro:** `probe/round11/surface/` (the lists);
  `probe/round11/consumer/src/surface.ts` prints the runtime exports and every
  key on a client, model client, query promise and transaction client.
- **Decided (2026-10-01):** machinery types stay exported from `cosmo`
  (declaration emit must name them), tagged `@internal`, and excluded by the
  policy; `$execute` and `connection` stay the driver fork's API, covered as
  such (a fork major is a cosmo major).
- **Landed (8e9b431):** `docs/compatibility.md` is the contract: what is covered
  (exports, options, errors and `reason`, CLI commands/flags/exit codes,
  `cosmo.json`, the artifact format and base file, the driver surface, the
  support windows) and what is not (message text, SQL text and `toSQL()`,
  `$metrics` additions, machinery types, the introspection cache —
  `specs/cli.md` already called it CLI-internal, so it stays out). The page
  holds every export as lists: 25 runtime values, 167 public types, 153
  machinery types (now 320 type names in all: the round added
  `CosmoErrorReason`, `CosmoErrorOptions`, `DatabaseErrorOptions`,
  `ResolveMembers` and the B227 pair), and `cosmo/migrate`'s 4 + 7. Public =
  what the guides, README and example name, the names `pull`/`generate`/classes
  emit, plus a curated set (verb arg/result shapes, `ModelClient`,
  `QueryPromise`, `RowStream`, metrics, events, validators, the operator
  families, artifact meta types, `Unwrap`). `tests/unit/surface_test.ts` reads
  the lists and fails on any difference — TS checker for types, the import for
  values, and the `@internal` set must equal the machinery list (verified by
  removing and inventing a name). `__queryPromise` is a type-only unexported
  `unique symbol` brand; the runtime key is gone (adoption already used a
  symbol). The page also states "a window narrows only in a major" — written as
  the default policy; the user should confirm it before 1.0.

### B226 — the metadata artifact does not say which cosmo wrote it, so version skew is never detected (landed 2026-10-01)

- **What a user hits:** the last two releases' upgrading notes start "re-run
  `cosmo pull` and `cosmo generate`". A user who upgrades and skips that gets no
  error. Instead:
  - **Older artifact, newer runtime:** members added since then are optional,
    and their absence means the old behaviour. An artifact from before B142 has
    no `cast`/`extensions`, so the compiler casts through the unqualified
    `pgType` again. One from before B106 has no `nondeterministic`, so live
    queries give a nondeterministic-collation column an equality key again. Both
    are fixed bugs silently returning, and the comments in
    `src/types/metadata.ts:42` and `:187` say so.
  - **Newer artifact, older runtime** (a monorepo with two cosmo versions, or a
    CI generate step that is ahead of a deploy): unknown members are ignored at
    every level. The probe added an unknown member to the envelope, to a model
    and to a column, and the query ran and returned rows. A fact the newer
    generator recorded so the runtime would act on it is dropped.
  - `"version": 1` has not moved through all the additive changes, while the
    pull cache bumped its own version and refuses a mismatch.
- **Where:** `src/cli/generate.ts` (what the artifact records),
  `src/client/schema.ts:490` (the version gate) and its member tables.
- **Candidate fix:** `generate` records the cosmo version that wrote the
  artifact (`generatedBy`) and the artifact format's minor version. The runtime
  then checks both:
  - It refuses an artifact older than the oldest format it trusts. The message
    names both versions and says to re-run `cosmo generate`. A release whose fix
    needs a regenerate bumps that floor, which turns its upgrading note into the
    error itself.
  - It refuses an artifact from a newer format, rather than dropping members it
    does not know. Or it refuses only unknown members, if additive minors should
    stay readable by older runtimes. That choice is the contract question.
  - `$verify` reports the same skew.
- **Repro:** `probe/round11/art/` — `src/q.ts` with three unknown members added
  to `src/cosmo.metadata.json` (re-run `generate` to restore it); the
  `metadata.ts` comments cited above for the older-artifact direction.
- **Decided (2026-10-01):** refuse a newer format outright (not only unknown
  members); the floor starts at the new format, so every existing artifact needs
  one regenerate.
- **Landed (0bc83bb):** format 2 = `version: 2` + `generatedBy` (the cosmo
  version, from a new `src/version.ts` constant — the client runs where there is
  no file system — held equal to `package.json#version` by
  `tests/unit/artifact_format_test.ts`). `ARTIFACT_FORMAT` /
  `OLDEST_ARTIFACT_FORMAT` in `src/client/schema.ts`; `artifactFormatProblem` is
  shared by `createClient`, `createValidators` and the CLI's artifact loader
  (`subscription-setup`, `seed`), each message naming both versions.
  `generatedBy` is required (a non-empty string) in format 2. `generate --check`
  ignores the `generatedBy` line, so a dependency bump alone does not fail CI; a
  format change is still stale. `$verify` needs nothing of its own: no client
  exists past a refused artifact. The examples' and the workers fixture's
  artifacts were regenerated (only the two lines moved). `specs/metadata.md`
  gains "Format version" with the rules for moving the numbers. The release
  ritual now bumps `src/version.ts` too.

### B227 — without `strictNullChecks` the type layer collapses: `findMany` types as a stream and rows as `{}` (landed 2026-10-01)

- **What a user hits:** a project with `"strict": false`, or with
  `strictNullChecks` turned off (common in codebases migrating from JS),
  compiles the blog's `main.ts` with **50 errors**, every one inside correct
  cosmo usage:
  - `findMany({...})` resolves to the `RowStream` overload, so the result cannot
    be indexed (`TS7053 … can't be used to index type
    'RowStream<…>'`).
  - Selected and included rows are `{}`
    (`Property 'id' does not exist on type '{}'`).
  - Callback parameters fall back to implicit `any`.

  With `strict: false` but `strictNullChecks: true`, there are 0 errors, so
  `strictNullChecks` alone does it. Without it, `undefined` is assignable to
  everything, so the overloads keyed on `stream?: true` / `subscribe?: true` and
  the `undefined`-defaulted select/include parameters all match the wrong
  branch. The README's tsconfig has `"strict": true` as "known to work", but
  nothing says it is required, and nothing refuses the setting. A Prisma user
  porting a non-strict project meets a wall of errors that point at cosmo's
  types.
- **Where:** the overload sets in `src/types/client.ts`; README §tsconfig;
  `docs/getting-started.md`.
- **Candidate fix:** state the requirement (`strictNullChecks`, hence `strict`),
  the way Zod and tRPC do, and add a tripwire. When `undefined extends string`
  (strictNullChecks off), `createClient`'s options type demands an impossible
  member whose name is the message
  (`'cosmo requires strictNullChecks (or strict) in tsconfig.json'`), so the
  first error a user reads says what to change instead of 50 lines about
  `RowStream`. Pin it with a probe file checked under `--strictNullChecks false`
  that expects exactly that one error.
- **Repro:** `probe/round11/consumer`, `tsc -p` with `"strict": false`, or
  `--strict --strictNullChecks false` over `src/main.ts src/seed.ts`;
  `tsconfig.p1.json` is the `strict: false` + `strictNullChecks: true` control.
- **Decided (2026-10-01):** as the candidate fix (no contract question).
- **Landed (c2047bf):** `createClient` takes
  `ClientOptions & RequireStrictNullChecks` and returns
  `IfStrictNullChecks<Client>`; both test `undefined extends string`, which is
  not generic, so under strictNullChecks they resolve on the spot and the hover
  still reads `Client<…>`. Off, the first is a required member named by the fix
  and the second is `any`, so `tests/consumer/fixtures/nonstrict.ts` gets
  exactly the one error (pinned under TS 5.9 and 7). README states `strict` is
  required.

### B228 — declaration emit fails on a live query or an aggregate: `ResolveMembers` cannot be named (landed 2026-10-01)

- **What a user hits:** a package in a monorepo, or any project with
  `"declaration": true`, that exports a helper returning a live query or an
  aggregate fails to build:
  `TS4023: Exported variable 'live' has or is using name 'ResolveMembers' from
  external module ".../types/client" but cannot be named.`
  This hits `findMany({ subscribe: true })`, `findOne({ …, subscribe: true })`
  and `aggregate(...)`, on TS 5.9 and on 7.0.2 alike. Fourteen other verb shapes
  emit cleanly. The same error appears under `strictNullChecks: false` for a
  plain `findOne`. The user has to annotate the return type by hand, with types
  they cannot name either.
- **Where:** `src/types/client.ts:270` — `type ResolveMembers` is not exported,
  and the subscription and aggregate result types expose it unevaluated.
- **Candidate fix:** export `ResolveMembers` (as machinery, B225), or have those
  result types go through an exported alias (`ClientModel`) so the emitted
  `.d.ts` can write them. Pin it with a declaration-emit test: a fixture
  exporting one helper per verb and option shape (the 17 in
  `probe/round11/consumer/src/lib*.ts`), compiled with
  `declaration: true, emitDeclarationOnly: true`, expecting zero errors and only
  `import("cosmo")` references. That test is also what keeps B225's
  internal/public split honest.
- **Repro:** `probe/round11/consumer`, `tsc -p tsconfig.p2.json` (TS 5.9) and
  the same with TS 7.0.2.
- **Decided (2026-10-01):** as the candidate fix.
- **Landed (c2047bf):** `ResolveMembers` is exported.
  `tests/consumer/fixtures/emit.ts` exports 21 helpers (the probe's 17 plus
  `liveIncluded`, `deleteMany`, `upsert`, a manual `$transaction`), compiled
  with `declaration: true` under both compilers; `run.ts` fails on an error or
  on any emitted specifier other than `cosmo` or `./`. The scratch project
  installs a real copy of the package into `node_modules/cosmo` — with a symlink
  to the repo the emitter printed a relative `../../dist/mod.js`, an artefact of
  the probe living inside the repo.

### B229 — the type layer is verified under one compiler, TypeScript 6.0 via Deno, and the supported range is unstated (landed 2026-10-01)

- **What a user hits:**
  - `deno task check` and CI check `tests/type-tests.ts` with the TypeScript
    bundled in Deno (6.0.3 in Deno 2.20). Under a plain **`tsc` 5.9.2 or
    5.9.3**, the suite fails 6 pins (lines 1311/1313, 2908/2910, 5965/5968). The
    shape is still refused, but the error lands on the call's argument instead
    of the property the `@ts-expect-error` sits above, so the directive is
    unused and the next line errors. 5.9 is the version `package.json` depends
    on and the example pins.
  - 5.5 and 5.8 pass the suite, but fail the generated `cosmo.metadata.ts`
    (`TS2732 … Consider using '--resolveJsonModule'`). The README's "known to
    work" tsconfig omits that flag; 5.9 and newer infer it under `nodenext`.
  - TypeScript 7.0.2 is `typescript@latest` and passes everything, 3.5× faster,
    but nothing in CI runs it, so a regression there would ship.
  - No document states which TypeScript versions cosmo supports.
- **Where:** `deno.json` tasks, `.github/workflows/ci.yml`, README §Install,
  `tests/type-tests.ts` at the three pins.
- **Candidate fix:** state a range, for example "TypeScript 5.9 through 7.x" (or
  5.5+ with `resolveJsonModule` in the README tsconfig). Add a CI job that
  checks `tests/type-tests.ts`, the example and B228's emit fixture with plain
  `tsc` at the floor and with TS 7 (`typescript@7`). Rewrite the six pins so the
  directive covers the whole call; a one-line call makes the error position
  compiler-independent.
- **Repro:** `tsc -p probe/round11/tsconfig.tt.json` with each compiler;
  `probe/round11/consumer/tsconfig.probe.json` for the example.
- **Decided (2026-10-01):** the supported range is **TypeScript 5.9 through
  7.x**.
- **Landed (c2047bf):** the three pins (six lines) are one-line calls, with a
  positive control beside the `updateMany` one. `tests/consumer/` is its own
  pnpm package pinning `ts-floor` (`typescript@5.9.3`) and `ts-next`
  (`typescript@^7`), and `run.ts` (`pnpm run test:consumer` /
  `deno task test:consumer`, after a build) checks, under each: the type suite,
  the example, the strictest settings (`exactOptionalPropertyTypes`,
  `noPropertyAccessFromIndexSignature`, `skipLibCheck: false` — over
  `emit.ts`/`seed.ts`, since `main.ts`'s own `process.env.X` is refused by the
  second), bundler resolution, declaration emit, strictNullChecks off and a
  `.cts` consumer; then `require()` on Node. CI runs it as the `consumer` job.
  TS 7 needed `rootDir` set for emit (TS5011). README states the range.

### B230 — the CLI's exit codes cannot tell "found something" from "failed", and there is no `--version` (landed 2026-10-01)

- **What a user hits:**
  - Every failure exits **1**: pending migrations (`migrate status`), drift
    (`generate --check`), a refused connection, a missing entry file, an unknown
    command, an unknown flag. A CI step
    `cosmo migrate status || ./apply-migrations.sh` reads a database outage as
    "migrations pending", and a `generate --check` gate cannot tell a stale
    artifact from a broken config. At 1.0 these codes are contract that scripts
    have been written against.
  - `cosmo --version` is an unknown option. With B226 in mind, "which cosmo
    wrote this" has no answer from the command line either.
  - An unknown option prints node's raw `parseArgs` text
    (`Unknown option '--version'. To specify a positional argument starting with
    a '-', place it at the end of the command after '--', as in '-- "--version"`)
    and then the whole 100-line help on stderr, where the near-miss hint
    `cosmo.json` gives for its own keys would do.
- **Where:** `src/cli/main.ts` (argument parsing, help, exit paths),
  `src/runtime/` (the exit adapter).
- **Candidate fix:** give the exit codes meaning, and write them in
  `specs/cli.md` and `--help`. A common shape:
  - 0: ok
  - 1: the check found something (pending, drift, modified)
  - 2: usage or config error
  - 3: could not reach the database
  - 130: interrupted (already in use)

  Add `--version` / `-v`, printing the package version. Map `parseArgs` errors
  to cosmo's own line with the nearest flag, and print the help only on `--help`
  or a bare `cosmo`.
- **Repro:** `probe/round11/art/exit-codes.sh` runs every case above and prints
  each exit code.
- **Decided (2026-10-01):** the codes as proposed — 0 ok, 1 found something, 2
  usage/config, 3 unreachable, 130 interrupted — plus `--version`/`-v` and the
  one-line nearest-flag error.
- **Landed (6cb196f):** as decided, plus **4** for "the command ran and failed"
  (a migration statement, a thrown seed, a refused model, a server refusal) —
  without it those would have needed 1 or 2, and 1 must mean only "a check found
  something". Usage errors are a `UsageError` (a `CliError`) at the 49 sites
  that judge a flag, a flag value or `cosmo.json`; a connection failure is
  recognized by the codes `report()` already used for "cannot connect". The 91
  test assertions that expected 1 were re-pinned from codes recorded by an
  instrumented run (each site gave one code; reviewed by hand). An unknown
  command names the nearest one; the help prints only for `--help` (stdout) and
  a bare `cosmo` (stderr, 2). `specs/cli.md` gains "Exit codes";
  `specs/migrations.md`, `specs/seeding.md` and the guides say 4 where they said
  1 for a failure.

### B231 — the error classes' constructors are public and positional, and a refusal carries no code (landed 2026-10-01)

- **What a user hits:**
  - All 21 error classes are exported, so their constructors are public API.
    Their signatures are internal and inconsistent:
    `NotFoundError(message, model, verb)`,
    `VersionConflictError(model, verb, expected)`,
    `QueryTimeoutError(model, verb, timeoutMs)`, `DatabaseError(message, info)`.
    `new UniqueViolationError('x')` throws a `TypeError` inside the constructor
    (`reading 'cause'`). A user's tests that stub a repository to throw
    `NotFoundError` (round 8's lens) will be written against these orders, and
    then every reorder is breaking. No guide shows constructing one.
  - 208 `new CosmoError(...)` sites raise a bare `CosmoError` that has only a
    message. `docs/errors.md` says one with no `code` and no `cause` is a
    refused query shape, but a program that wants to tell "misspelled option"
    from "unsupported surface" from "invalid metadata" can only match on message
    text, which B225 would exclude from the contract.
- **Where:** `src/client/errors.ts`; `docs/errors.md` §"Queries cosmo refuses
  itself".
- **Candidate fix:** pick one of two contracts.
  - **Constructors are not API:** document that cosmo constructs its errors,
    mark the constructors `@internal`, and offer test doubles another way (for
    example `NotFoundError.for({ model, verb })`).
  - **Constructors are API:** give each class one options-object constructor
    (`new NotFoundError({ model, verb, message? })`), with `message` derived
    when omitted.

  Either way, give cosmo-raised refusals a stable machine field
  (`error.reason: 'unknown-option' | 'invalid-metadata' | …`, a short closed
  set), so message text can stay out of the contract.
- **Repro:** `probe/round11/consumer/src/surface.ts` (its last three lines);
  `grep -rc 'new CosmoError(' src`.
- **Decided (2026-10-01):** constructors are API, with one options object and
  the message derived when omitted; refusals get a closed `reason` set.
- **Landed (308627c):** every class, and `MigrationError`, takes one options
  object. A `DatabaseError` subclass defaults its own SQLSTATE
  (`ConcurrencyError` 40001, `DataError` 22000); `cause` is `Error | undefined`
  (a test double has none) — a type change, pinned. Nine reasons:
  `invalid-query`, `invalid-option`, `invalid-metadata`, `invalid-state`,
  `server-setup`, `unexpected-value`, `limit`, `live-stream`, `internal`; all
  208 base-class sites classified (by file, with per-message overrides) and
  converted by a script that parses the call's arguments. `docs/errors.md` gains
  "Telling refusals apart" and "Constructing errors in tests"; `specs/errors.md`
  "Constructors and reasons".

### B232 — `require('cosmo')` fails, though `tsc` accepts it and the code would load (landed 2026-10-01)

- **What a user hits:** a CommonJS project on Node 26 (`"type": "commonjs"`, or
  a `.cts` file) calls `require('cosmo')` and gets
  `ERR_PACKAGE_PATH_NOT_EXPORTED: No "exports" main defined`, and the same for
  `cosmo/migrate`. Two things make this worse than an ESM-only package:
  - `tsc` accepts `import { createClient } from 'cosmo'` in a `.cts` file under
    `nodenext` with no error, because the `types` condition is unconditional, so
    the failure only appears at runtime.
  - `require()` of `dist/mod.js` and `dist/migrate.js` directly works (Node 26's
    `require(esm)`; the graph has no top-level await). Only the exports map is
    in the way.
- **Where:** `package.json#exports`: each entry has only `types` and `import`.
- **Candidate fix:** either support it, by adding `"default"` beside `import` on
  both entries plus a smoke test that `require`s both from a `.cjs` file in CI,
  or refuse it in types too, by nesting `types` under `import` so a `.cts`
  import fails at compile time. Supporting it costs one line, and it is what
  Node 26's `require(esm)` exists for. Keeping the graph free of top-level await
  then becomes a rule the smoke test holds.
- **Repro:** `probe/round11/cjs/a.cjs` (runtime) and `b.cts`
  (`tsc --module
  nodenext`, 0 errors).
- **Decided (2026-10-01):** support it.
- **Landed (c2047bf):** `default` beside `import` on both entries;
  `tests/consumer/` requires both entries from a `.cjs` file (which holds the
  no-top-level-await rule) and type-checks a `.cts` consumer. README's "ESM
  only" paragraph rewritten.

## A schema over time, porting from Prisma, contention, one option across every verb (assessment 2026-10-01, tenth round; landed 2026-10-01)

B205–B207 emptied the list, so this round ran four lenses that no earlier round
had covered. The upgrade and schema-scale rounds had tested one change each;
none had followed one project through a dozen migrations with a build from
before each change still running. `docs/from-prisma.md` lists the compile errors
a Prisma habit meets; nobody had checked the things that compile and then behave
differently. Cancellation and load had been measured, but transactions competing
for the same rows had not. Last, nobody had checked one option against every
verb that takes it. One session, no agents. The probes live in the git-excluded
`probe/round10/` until these items land:

- `evo/` is a project carried through eleven migrations. Its `step.sh <slug>`
  snapshots `src/` to `old/`, then applies the migration, diffs the base and the
  entry, runs tsc and `generate`, and runs both builds against the new database.
  Database: `cosmo_probe_r10_evo`.
- `squash/` holds the pg_dump recipe (`cosmo_probe_r10_sq`).
- `prisma-orm/` is a Prisma 6.19 project: `schema.prisma`, its
  `migrate deploy`-ed SQL, `seed.mjs`, and `q.mjs`, the Prisma side of a
  35-query referee. `empty.mjs` covers empty updates.
- `prisma/` is the cosmo project over the same database
  (`cosmo_probe_r10_prisma`): `q.ts` is the cosmo side of the referee, and the
  contention, matrix and decode probes are beside it.

(The probes and their databases were dropped when the round landed.)

Each item carries its own repro.

**Decided 2026-10-01.** The user delegated every decision. Each item's `Decided`
line is the contract to build. Build order on one branch:

1. B208, B209 (fork release), B212, B211 — then cut **v0.14.1**: data loss, a
   silent one-connection pool, and two Prisma-schema correctness bugs, none of
   them breaking. (Built, but not released separately: the user had the whole
   round built in one pass and merged to `main` without a release.)
2. The rest in one pass toward **v0.15.0**: B210, B213, B214, B215, B221, B219,
   B216, B220, B218, B217, B222, B223, B224. B210, B213 and B218 change
   behaviour, so the changelog gets upgrading notes.

3. **A schema over time.** The `evo` project went through eleven changes: rename
   a column the entry overrides, add a second FK to the same table, widen
   int→bigint past 2³², rename a table, add an enum value, rename an enum value,
   flip nullability both ways, drop two tables, squash the history, add a column
   a `Custom` already names, and rename a column a `CustomSql` reads. Live
   queries stayed open across `ALTER TABLE`s on their own table. Filed **B211**,
   **B214**, **B215**, **B216**, **B219**, **B221**. What held:
   - An old build fails with `SchemaDriftError`, naming the column or table, on
     the first query that touches it.
   - `$verify` names a column type change.
   - An entry override that no longer fits is caught by tsc and `generate`. So
     is a `Custom` colliding with an `Auto` column.
   - `pull` names the relation it renamed, and keeping the old name with one
     line in the entry file works.
   - Live queries survived add, alter-type and drop column, and recovered after
     a column was renamed and then renamed back.
   - A dump's `set_config('search_path', '', false)` did not leak into the next
     file.
4. **Porting from Prisma.** A Prisma 6.19 schema was `migrate deploy`-ed and
   seeded through Prisma Client, then `cosmo pull`ed. The same 35 reads were run
   through both ORMs, with `TZ=UTC` and `TZ=America/New_York`, and the results
   diffed. Writes went through Prisma's implicit join tables. Filed **B211**,
   **B212**, **B217**, **B218**, **B220**, **B222**, **B223**. What held: every
   read matched Prisma.
   - Strings: `contains` with `%` and `_` in it, `iContains` on Unicode, and
     collation order.
   - Nulls: `not`/`notIn` over NULLs, `in: []` / `notIn: []`, and `every` on an
     empty relation.
   - Values: bigint, decimal, `@db.Date` and naive `timestamp(3)` under both
     zones.
   - Shapes: `_count` selects, `distinct` and `groupBy`.

   Also held:
   - `connect`/`set`/`disconnect` through `_CategoryToPost`.
   - `NotFoundError` where Prisma raises P2025.
   - The live matcher agrees with SQL on JSON `null`.
5. **Contention.** Covered: concurrent upserts on one new key, serializable
   transactions on a hot spot at N=5/20/40 under three retry policies, 20
   workers on the claim form, a caught error inside a callback, and the outer
   client used inside callbacks at pool size. Filed **B208**, **B209**,
   **B210**, **B213**, **B224**. What held:
   - The count-form claim re-checks its predicate and locks its pick (5 of 5
     with 20 claimants).
   - `update` re-checks its predicate under READ COMMITTED.
   - Upsert's insert race is retried outside a transaction (200 of 200) and
     raised as `ConcurrencyError` inside one (B122).
6. **One option across every verb.** `where` (relation, `_count` and `$ref`
   filters), `orderBy`, `select`/`include`/`_count`/`omit` on write returns,
   `signal`, `distinct`, pagination, empty `data`, `undefined` in 24 filter
   positions, `$transaction` batch members, and one row decoded through 11 read
   and write paths plus aggregates under `TZ=America/New_York`. Filed **B218**,
   **B224** and part of **B222**. What held:
   - The filter families are accepted uniformly.
   - Every write verb returns `select`/`include`/`_count`.
   - `undefined` is refused in every filter position, with its path.
   - The row decodes identically everywhere: findOne/findMany, include,
     belongsTo, stream, `$raw`, update/upsert returns, a mutation stream, a
     transaction, live, aggregates and groupBy.

### B208 — a streamed claim ignores `limit`, `orderBy` and `lock`, and writes rows its `where` no longer matches (landed 2026-10-01)

- **What a user hits:** the documented way to see which rows a claim took
  (`specs/row-locking.md:114`, "streamed, to see which rows were taken"):
  `updateMany({ where, data, limit: 5, orderBy, lock: { skipLocked: true },
  stream: true, select: { id: true } })`.
  - One worker over 12 matching rows emitted and updated **12**.
  - `deleteMany({ where, limit: 5, stream: true })` **deleted all 12**.
  - 20 workers over 400 jobs (`claim.ts`) claimed **8,000** rows: every worker
    got every job.

  The spec says the opposite: "`stream: true` on the bulk verbs is unchanged:
  the same CTE feeds the row stream, so a streamed claim reports exactly the
  rows it took" (`specs/row-locking.md:169`). Without a claim, two concurrent
  streamed `updateMany`s still both write every row: each row's write re-checks
  only its primary key, not the `where` it was picked by. The count form
  re-checks.
- **Where:** `src/client/stream.ts:40` `matchedKeys` rebuilds the pick as a
  plain `findMany` of `where` ordered by the primary key. It drops `limit`,
  `orderBy` and `lock`, and takes no `FOR UPDATE`. `runOne` (`:138`) then
  compiles each row as a singular `update`/`delete` whose `where` is the key
  alone (`rowQuery`).
- **Candidate fix:** the pick is the claim's own `sel` CTE run on the stream's
  transaction connection
  (`… order by … limit $n for update [skip locked |
  nowait]`). It is then
  exactly the rows that are locked and written. Without a claim, the pick still
  takes `FOR UPDATE`, or each row's write carries the original `where` beside
  its key. A row that no longer matches is then skipped and not emitted, which
  is what the count form's predicate re-check gives. Pins:
  - `limit` respected for update and delete.
  - 20 concurrent streamed claimants take disjoint rows.
  - A concurrent writer flips a row out of `where` between pick and write.
- **Repro:** `probe/round10/prisma/src/claim.ts` (20 workers), `claim1.ts`
  (single worker; currently the `deleteMany` form).
- **Decided (2026-10-01):** Build the candidate fix. The stream's pick is the
  claim's own `sel` CTE
  (`order by … limit $n for update [skip locked | nowait]`) on the stream's
  transaction. Without a claim, the pick still takes `FOR UPDATE`, so later rows
  cannot drift out of `where` under it. A row whose write finds it gone is
  skipped and not emitted. Fix `specs/row-locking.md` and `specs/mutations.md`
  to describe what the stream actually does.
- **Landed (5d883d8):** as decided. `stream.ts#matchedKeys` picks with a
  findMany over the claim's own `where`, `orderBy` (the key order when none),
  `limit` as its page size and `lock: { mode: 'update' }` with the claim's wait
  policy, on the stream's transaction. `checkClaim` is shared with
  `claimClause`, so the stream refuses what the CTE form refuses. A row a write
  no longer finds (the stream's own earlier rows removed it) is skipped:
  `executeSingular` takes a `missIsSkip` flag that turns a root miss into
  `null`. `specs/row-locking.md` and `specs/mutations.md` describe the stream as
  built. Pinned by "a streamed claim takes exactly the rows it locks (B208)" in
  `lock_test.ts`: `limit` and `orderBy` honored, and four concurrent claimants
  over seven rows take every row once. It fails without the fix.

### B209 — `?max=20` on the connection URL builds a pool of one connection (landed 2026-10-01)

- **What a user hits:** cosmo's docs never say how to size the pool, so a user
  reaches for the URL. `createClient({ connection: url + '?max=20' })` runs
  every statement on **one** connection. Ten `$transaction`s that each wait 50
  ms ran strictly one after another (`par.ts`: start 23, 82, 136, 189 ms…).
  Without the parameter they run in parallel. `PGMAX=20` in the environment does
  the same. Nothing is reported, and `$metrics().pool.max` says `"20"`.
  Contention numbers measured through such a pool are meaningless; this round's
  B210 first came out as "no conflicts at all".
- **Where:** the fork's `src/index.js:553`. `parseOptions` coerces the `ints`
  list from strings, and `max` is not on it. Then `:65`,
  `[...Array(options.max)]`, is `Array("20")`, one element. Upstream postgres.js
  has the same list.
- **Candidate fix:** add `max` to the fork's `ints`, with a fork test for the
  URL and env forms. cosmo's `connection` checks the URL's `max` parses as a
  positive integer, and `docs/deployment.md` says how to size the pool: URL
  `?max=`, or an instance. Consider rejecting any URL parameter the driver would
  silently pass to the server as a startup option (`?pool_size=` becomes a GUC
  and fails at connect, which is at least loud).
- **Repro:** `probe/round10/prisma/src/par.ts` (`Q='?max=20'`).
- **Decided (2026-10-01):** Fix it in the fork: add `max` to `ints`, with tests
  for the URL and `PGMAX` forms, and cut a fork release. cosmo refuses a URL
  `max` that is not a positive integer, naming it. `docs/deployment.md` gains
  "Sizing the pool" (URL `?max=`, or an instance). No allow-list of URL
  parameters: an unknown one already fails loudly at connect.
- **Landed (5d883d8; fork v3.8.10):** the fork's `ints` gains `max`, with tests
  for `?max=` and `PGMAX`; v3.8.10 is pushed and tagged, and cosmo pins it.
  `options.ts#poolSizeMiss` refuses a URL `max` that is not `/^[1-9][0-9]*$/`
  (`` `connection` has ?max=X — the pool size must be a
  positive integer ``).
  `docs/deployment.md` gains "Sizing the pool", and the install hints name
  v3.8.10. The fork test fails on v3.8.9.

### B210 — `retry: true` loses most transactions under contention; the documented "no delay" is the cause (landed 2026-10-01)

- **What a user hits:** serializable transactions on one hot spot (`count` the
  author's posts, 20 ms of work, `create` a post). Through a real N-connection
  pool (`contend.ts`), here is what three policies lose:

  | N  | `retry: true` (3, no delay) | `attempts: 10`, no delay | 10, jittered `20·2^a` ms |
  | -- | --------------------------- | ------------------------ | ------------------------ |
  | 5  | 2 of 5 fail                 | 0                        | 0                        |
  | 20 | **16 of 20 fail**           | 10 of 20                 | 0 (84 attempts)          |
  | 40 | **35 of 40 fail**           | 28 of 40                 | 0 (225 attempts, 3.3 s)  |

  `docs/transactions.md` "Retry" justifies the default: "no delay — by the time
  Postgres raises `40001`, the transaction this one lost to has already ended,
  so there is nothing to wait for." That holds for two transactions. With N, the
  losers restart together and collide again, every attempt.
- **Where:** `src/client/transaction.ts:299` onward (the defaults:
  `delay: () => 0`), `docs/transactions.md` "Retry", `specs/transactions.md`.
- **Candidate fix:** **decide** the default. Proposal: `retry: true` means 5
  attempts with full-jitter exponential backoff
  (`random() · min(cap, base ·
  2^attempt)`, base ~10 ms, cap ~1 s), with the
  docs' sentence replaced by the measurement. `delay` stays for explicit
  control. Pin with a contention test at N=20 asserting zero failures under the
  default. It must stay load-tolerant, by forcing the overlap with a barrier
  rather than relying on timing ([[load-sensitive-test-tools]]).
- **Repro:** `probe/round10/prisma/src/contend.ts` (`N=20 node src/contend.ts`).
- **Decided (2026-10-01):** `retry: true` becomes **5 attempts with full-jitter
  exponential backoff**, `delay(attempt) = random() · min(1000, 10 · 2^attempt)`
  ms. The object form's default `delay` is the same jitter, not `0`:
  `attempts: 10` with no delay lost half its transactions. An explicit `delay`
  overrides it, and `delay: () => 0` restores the old behaviour. Replace the
  docs' "nothing to wait for" paragraph with the measurement. This is a
  behaviour change, so give it an upgrading note.
- **Landed (e89019d), with one change to the decision:** **10 attempts**, not 5.
  Measured with the probe first: five jittered attempts still lost 8 of 20
  transactions at N=20, while ten lost none at N=20 or N=40. The backoff is as
  decided: `jitteredDelay(a) = random() · min(1000, 10 · 2^a)` ms
  (`transaction.ts`, beside `DEFAULT_ATTEMPTS`). It is the default for
  `retry: true` and for an object form that leaves `delay` out; the object
  form's `attempts` also defaults to 10. `docs/transactions.md` and
  `specs/transactions.md` carry the measurement in place of "nothing to wait
  for". Pinned by a barrier-forced 20-way e2e on one hot row
  (`transaction_test.ts`), which fails under the old default. `RetryKnob`'s
  JSDoc was corrected in B224's commit.

### B211 — `pull` types an enum whose name needs quoting as `Opaque`: every Prisma enum loses its union (landed 2026-10-01)

- **What a user hits:** Prisma names enum types like its models,
  `CREATE TYPE "Role" AS ENUM ('USER','ADMIN')`. `pull` emits
  `export type Role = 'USER' | 'ADMIN'` and then never uses it:
  - The column comes out as `role: Auto<Opaque<'"Role"'>>`, so it reads as
    `string`, and `where: { role: 'ADMN' }` compiles (`role.ts`).
  - The artifact's `enums` is `{}`, so nothing downstream knows the members.
    That includes B215's `$verify` and the live matcher.

  Any enum named with a capital letter, a space or a reserved word goes the same
  way.
- **Where:** `src/cli/pgtypes.ts:43` keys the registry by the bare `typname`
  (`Role`). `:228` looks it up by `format_type()`'s spelling (`"Role"`, quoted),
  and the lookup misses. Arrays (`"Role"[]`) and a schema-qualified
  `auth."Role"` go through the same path.
- **Candidate fix:** key the registry by the `format_type` spelling (quote with
  `quote_ident` semantics, or have introspection return `format_type(oid, null)`
  per type), and look up the element type for arrays. Pins: a mixed-case enum,
  an array of it, one in a non-public schema, and a reserved-word name
  (`"order"`) in the pull e2e fixture.
- **Repro:** `probe/round10/prisma` (`cosmo pull`, then `src/role.ts`).
- **Decided (2026-10-01):** Build the candidate fix: key the registry by
  `format_type`'s own spelling, qualified and bare, and resolve array element
  types through it. Pin mixed-case, array, non-public schema and reserved-word
  cases in the pull fixture.
- **Landed (5d883d8):** `pgtypes.ts#buildTypeRegistry` registers each enum and
  domain under every spelling `format_type` can give it: bare, quoted and
  schema-qualified. `footprint.ts#typesOf` adds the quoted domain names. Pinned
  in `shapes_test.ts`: `"Role"`, the reserved word `"order"`, `archive."Level"`
  in a non-public schema, an `"Email"` domain, and a `"Member"` table using
  them. **Not done:** arrays of those enums still pull as `Opaque<'"Role"[]'>`.
  That is the existing contract for every enum array (`mood[]` too), not
  something the quoting caused, so it stays out of this fix.

### B212 — `UpdatedAt` on a naive `timestamp` column is shifted by the server's `TimeZone` (landed 2026-10-01)

- **What a user hits:** every Prisma `DateTime @updatedAt` is
  `timestamp(3) without time zone`, holding the UTC wall clock. Under
  `ALTER DATABASE … SET timezone = 'America/New_York'`, cosmo's
  `update`/`updateMany` stamp read back **240 minutes in the past** (`upd.ts`).
  The create branch stamps the same way. B138 made the parameters cosmo sends
  zone-free, but the stamp is cosmo's own `now()`, which Postgres converts to
  `timestamp` in the session's zone. B107's contract (naive = UTC wall clock) is
  broken by cosmo's own write.
- **Where:** `src/client/mutate.ts:355` (insert) and `:371` (update):
  `sql\`now()\``for every`UpdatedAt`. The soft-delete stamp at`:1570`writes`now()`too, for a naive`DeletedAt`.
- **Candidate fix:** when the column's type is `timestamp without time zone`
  (the artifact's `pgType`), write `(now() at time zone 'UTC')`. For a `date`
  column, write `(now() at time zone 'UTC')::date`. Pins: the B138 CI step
  (`ALTER DATABASE … SET TimeZone`) extended to an `UpdatedAt`/`DeletedAt` naive
  column, round-tripped.
- **Repro:** `probe/round10/prisma/src/upd.ts` (sets and resets the database's
  zone around the run).
- **Decided (2026-10-01):** Write `(now() at time zone 'UTC')` for a naive
  `timestamp` column and `(now() at time zone 'UTC')::date` for `date`,
  everywhere cosmo stamps: `UpdatedAt` on insert and update, and the soft-delete
  `DeletedAt`. `timestamptz` keeps `now()`. Pin it in the B138 CI step's
  database with a non-UTC `TimeZone`.
- **Landed (5d883d8):** `mutate.ts#nowFor(ctx, model, prop)` returns
  `(now() at time zone 'UTC')` for a naive `timestamp`, `…::date` for `date`,
  and `now()` otherwise. It is used for `UpdatedAt` on insert and update and for
  the soft-delete `DeletedAt`. Pinned by a step in `server_settings_test.ts`
  under a non-UTC `TimeZone`, and by a unit pin. `specs/timestamps-versions.md`
  says so. The e2e fails without the fix.

### B213 — the outer client inside a `$transaction` callback deadlocks the pool forever at pool-size concurrency (landed 2026-10-01)

- **What a user hits:** a request handler calls `client.user.count()` instead of
  `tx.user.count()` inside a callback. At low concurrency it works: it just runs
  outside the transaction. Once as many requests as the pool has connections are
  inside callbacks, every connection is held by a transaction, and each
  transaction waits for a connection. `starve.ts`:
  `{"max":10,"busy":10,"waiting":10}`, still waiting after 10 s, and forever,
  with no error. Prisma raises "Timed out fetching a new connection" after
  `maxWait` (2 s) in the same situation. The docs mention the mistake ("will
  simply wait for the connection the transaction is holding"), not the deadlock.
- **Where:** `src/client/transaction.ts` (the callback scope),
  `src/client/model-client.ts` (dispatch on the outer client).
- **Candidate fix:** **decide.**
  1. Detect it. While a callback runs, an `AsyncLocalStorage` (present on Node,
     Deno, Bun and workerd) marks its async context. A statement dispatched on
     the _outer_ client from inside it throws a `CosmoError` naming the model
     and verb ("use the callback's `tx`"), or warns once, if outer-client reads
     inside a callback must stay legal.
  2. An acquire timeout: a statement waiting for a pool connection longer than
     `connection.acquireTimeout` fails with a named error.

  Option 1 targets the bug, option 2 the symptom; both are possible.
- **Repro:** `probe/round10/prisma/src/starve.ts`.
- **Decided (2026-10-01):** **Detect it and throw.** While a callback runs, an
  `AsyncLocalStorage` (from `node:async_hooks`, which Node, Deno, Bun and
  workerd under `nodejs_compat` all provide) marks the context with the
  transaction. A statement dispatched on the _same client's_ outer scope inside
  that context throws `CosmoError`: "`client.user.count()` inside a
  `$transaction` callback runs outside the transaction and can deadlock the pool
  — use the callback's `tx`". This is always a bug: it cannot see the
  transaction's writes and it holds a second connection. Live queries, streams
  and the `$primary`/replica scopes are covered the same way. Where
  `AsyncLocalStorage` is unavailable, detection is skipped. No acquire timeout
  for now: it treats the symptom, and the detection removes the common cause.
- **Landed (e89019d):** as decided. `src/runtime/async-context.ts` reaches
  `AsyncLocalStorage` through `process.getBuiltinModule('node:async_hooks')`, so
  a host without it (workerd without `nodejs_compat`) still loads, and detection
  is skipped there. `src/client/callback-scope.ts` marks the callback
  (`insideCallback`). `refuseOuterScope` is checked by every verb of the outer
  scope's model clients, `subscribe` and `stream` included, before anything is
  built. It is also checked by the outer `$execute`, by `$transaction` itself (a
  nested `client.$transaction` in a callback holds a second connection too), and
  by `runStatement` as the backstop. The message is the decided one. Pinned in
  `transaction_test.ts` (a read, a write, a live query, the `$primary` scope, a
  nested `$transaction`, a lazy query dispatched inside; the mark does not
  outlive the callback, and a different client is allowed) and by a unit test
  for a host with no async context. The full gate found the mark too wide: a
  live query the callback's `tx` opens (documented to ride the client scope)
  inherited the context, and its refreshes were refused as the outer client, so
  it emitted `error` (`live_test.ts`, "subscribe inside $transaction rides
  client scope"). The fix: the mark goes off when the callback settles, and a
  live query is built outside it (`AsyncLocalStorage#exit`). A timer the
  callback starts that runs after the commit is pinned as allowed.

### B214 — a `Custom` column silently shadows a real column a later migration adds (landed 2026-10-01)

- **What a user hits:** the entry file declares `avatarUrl: Custom<string>`,
  computed by a resolver. Later a migration adds
  `users.avatar_url text NOT NULL`. The base gains `avatarUrl: string`, and
  `string & CustomTag` is assignable to it. So tsc passes, `generate` passes and
  `$verify` passes. Then:
  - Reads return the resolver's value, and the stored column is unreachable.
  - Every `create` fails with
    `NotNullViolationError: user.avatar_url must not
    be null` on a column
    cosmo refuses to let you write ("is a Custom column — it cannot be
    written").

  With a default on the column instead, the `Auto` tag makes tsc catch it.
  Without one, nothing does.
- **Where:** `src/cli/extract.ts` (Custom/CustomSql classification), which has
  the introspection cache open.
- **Candidate fix:** `generate` refuses a `Custom`/`CustomSql` property whose
  database name matches a real column of the model's table: "user.avatarUrl is
  declared Custom, but public.users has a column avatar_url (added since?) —
  drop the Custom declaration and its resolver, or rename the custom column".
  `pull` could warn about the same collision when it sees it.
- **Repro:** `probe/round10/evo` migrations `custom_collide` and
  `custom_shadow`; `src/shadow.ts`.
- **Decided (2026-10-01):** `generate` refuses it, naming the column and both
  ways out (drop the declaration and its resolver, or rename the custom column).
  `pull` prints the same line when it emits the colliding column.
- **Landed (600c353):** as decided. `extract.ts#extractColumn` refuses a
  `Custom`/`CustomSql` property the cached table has a real column for, naming
  the column and both ways out. `pull` prints the same line
  (`src/cli/drift.ts#customShadowLine`), read from the entry's text by
  `customShadows`. Pinned in `generate_test.ts`.

### B215 — `$verify` passes over enum and nullability drift, so an old build's types lie or every query on a renamed label fails as bad data (landed 2026-10-01)

- **What a user hits:** a build from before a migration, still running during a
  deploy. `$verify` checks relations, columns and types, but not:
  - **Enum members.** `ALTER TYPE … RENAME VALUE 'published' TO 'live'`, and
    every old-build query naming `'published'` fails with `DataError 22P02`
    "invalid data". It is not a `SchemaDriftError`, and `$verify` says all is
    well. `ADD VALUE 'archived'`, and the old build silently returns
    `'archived'` from a column typed `'draft' | 'published'`. Exhaustive
    switches fall through.
  - **Nullability loosened.** `ALTER COLUMN title DROP NOT NULL`, and the old
    build reads `title: null` from a field typed `string`.

  The artifact has both: `enums[...].members`, and `columns[...].nullable`.
- **Where:** `src/client/verify.ts` (the catalog query and the comparisons),
  `src/client/errors.ts` (the `22P02` mapping).
- **Candidate fix:**
  - `$verify` gains `kind: 'enum'`: a member the artifact names that the
    database lacks, and a member the database has that the artifact lacks. Order
    differences only matter for range filters; decide whether to report them.
  - It gains `kind: 'nullability'`, in the dangerous direction only (the
    database allows NULL, the artifact says not).
  - A `22P02` "invalid input value for enum" on a column whose artifact enum
    lacks a label the database has could carry the drift hint.

  B211 must land first for Prisma-shaped schemas.
- **Repro:** `probe/round10/evo` steps `enum_add`, `enum_rename`, `nullability`;
  `old/enum2.ts`, `old/null.ts`.
- **Decided (2026-10-01):** Add `kind: 'enum'` (a member missing on either side;
  order differences are not reported) and `kind: 'nullability'` (only when the
  database allows NULL and the artifact does not). A `22P02` "invalid input
  value for enum" whose label is in the artifact's members but not the
  database's becomes a `SchemaDriftError`. Build after B211.
- **Landed (600c353):** as decided. `verify.ts` reads `attnotnull` and whether
  the relation is a view. `kind: 'nullability'` is reported only where the
  database allows NULL and the artifact does not; views (which never say NOT
  NULL) and `TsVector` columns (generated, nullable by construction) are
  excepted. `kind: 'enum'` names labels missing on either side and ignores
  order. `errors.ts#enumDrift` turns a `22P02` on a label the artifact lists
  into a `SchemaDriftError`. Both kinds were added to
  `SchemaDifference['kind']`. Pinned in `verify_test.ts` and `errors_test.ts`.

### B216 — the documented adopt-or-squash recipe produces a file `migrate` refuses, and squashing has no workflow (landed 2026-10-01)

- **What a user hits:**
  - `docs/migrations.md` "Adopting migrations" says
    `pg_dump --schema-only --no-owner … > migrations/…_initial_schema.sql`.
    Every pg_dump since the August 2025 minors (13.22, 14.19, 15.14, 16.10,
    17.6, and 18) writes `\restrict <key>` / `\unrestrict <key>`. `migrate`
    refuses it: "psql meta-commands are not SQL (line 5)".
  - Squashing an existing project the same way dumps `cosmo_migrations` itself,
    so a fresh database fails with
    `relation "cosmo_migrations"
    already exists`.
  - On a database that ran the old files, the squash file is `out-of-order`, and
    the message suggests `--allow-out-of-order`. That would apply the whole
    schema over itself; in a transaction it fails, but it is the wrong advice.
  - The working remedy, `migrate baseline --force` on every existing
    environment, is documented only for a hand-patched database.
  - Afterwards every run prints one `missing` warning per squashed file,
    forever, with no way to retire them.
- **Where:** `src/cli/migrate/split.ts:157`, `src/cli/migrate/mod.ts:373` (the
  out-of-order hint), `docs/migrations.md` ("Adopting", the `missing` row).
- **Candidate fix:**
  - The splitter drops pg_dump's `\restrict`/`\unrestrict` lines; they are
    psql-only, with no SQL effect. Any other meta-command stays an error.
  - The recipe adds `--exclude-table=cosmo_migrations`.
  - **Decide** a squash workflow. One option is a
    `-- cosmo: squashes <first>..<last>` directive: a database whose ledger
    holds every squashed file records the squash as applied and retires those
    rows, and a fresh database applies it. The other is a documented "Squashing
    history" section built on `baseline --force`, plus `migrate forget <name…>`
    for the warnings.
  - The out-of-order hint mentions `baseline --force` when every ledger row is
    also `missing`.
- **Repro:** `probe/round10/squash/` (`dump18.sql` is the raw pg_dump 18
  output); `probe/round10/evo` (its squashed `migrations/` and the original
  files in `migrations-before-squash/`).
- **Decided (2026-10-01):** Three parts.
  - The splitter drops pg_dump's `\restrict`/`\unrestrict` lines, and any other
    meta-command stays an error.
  - The adoption recipe adds `--exclude-table=cosmo_migrations`.
  - **Squashing is a directive:**
    `-- cosmo: squashes <first-name> .. <last-name>` in the squash file's
    leading comments. A ledger holding every file in the range records the
    squash as applied (no SQL runs) and deletes those rows in the same
    transaction, so the `missing` warnings go. A ledger holding none of them
    applies the file. A ledger holding only some of them is an error naming the
    ones missing (deploy the files up to the squash first).

  A squash file is never `out-of-order`. The out-of-order hint points at the
  directive when every applied row is also `missing`. `docs/migrations.md` gains
  "Squashing history". No `migrate forget`.
- **Landed (be3b413):** all three parts. `split.ts` skips `\restrict` /
  `\unrestrict`, and the directive pattern is `-- cosmo: <words>`. The adoption
  recipe adds `--exclude-table=cosmo_migrations`. The
  `-- cosmo: squashes <first> .. <last>` directive (`.sql` optional) is
  validated against the files on disk. A ledger holding the whole range records
  the squash and retires the rows in one transaction (`recordSquash`, no SQL
  runs); a fresh ledger applies the file; a partial one is refused, naming the
  missing files. A squash file is never out-of-order, and the out-of-order error
  points at the directive when every applied row is missing. `status` shows
  `squash` / `blocked`, and `MigrateResult` carries `squashed`.
  `docs/migrations.md` gains "Squashing history". Pinned in `migrate_test.ts`
  and `split_test.ts`.

### B217 — no safe case-insensitive equality: Prisma's `equals` + `mode: 'insensitive'` has no port (landed 2026-10-01)

- **What a user hits:** login by email, a unique-ish name lookup:
  `where: { email: { equals: input, mode: 'insensitive' } }`. In cosmo:
  - `iContains` is a substring match.
  - `iLike: input` is a pattern, and `docs/querying.md` says never to give it
    request text: an input of `%` matches every row.

  So the only safe port is a hand-written `$sql`. The string family has
  `iContains`/`iStartsWith`/`iEndsWith` but no `iEq`. `docs/from-prisma.md`'s
  operator table maps `contains + insensitive` and stops there.
- **Where:** `src/types/operators.ts` (StringOperators), `src/client/where.ts`,
  `src/client/matcher.ts` (live), `docs/querying.md`, `docs/from-prisma.md`.
- **Candidate fix:** `iEq` (and `iIn`?), compiled as `col ILIKE $1` with the
  value escaped exactly as `iContains` escapes it, so the same collation and
  case folding apply, Unicode included. The matcher mirrors `iContains`'s
  folding. Decide whether `neq`'s counterpart (`iNeq`) is worth having. Pins:
  SQL, matcher parity, and `'%'` as input.
- **Repro:** `probe/round10/prisma/src/q.ts` (`insensitiveEquals` uses `iLike`,
  which is only safe there because the literal has no wildcard).
- **Decided (2026-10-01):** Add **`iEq`** only, compiled `col ILIKE $1` with the
  value escaped as `iContains` escapes it, and mirror it in the matcher. Skip
  `iNeq` (`NOT: { col: { iEq } }` says it) and `iIn` until someone asks. Add a
  row to the from-prisma table.
- **Landed (ab00d17):** `iEq` compiles to `col ILIKE $1` over the value escaped
  as `iContains` escapes it, so a `%` or `_` in the value is a character.
  Against a column (`$ref`) it is `lower(a) = lower(b)`. The matcher narrows
  only on true equality, so `iEq` keeps a subscription a candidate, which is the
  safe mirror. A row was added to `docs/from-prisma.md`. Pinned in
  `where_test.ts` and `read_test.ts`.

### B218 — an empty update writes: `data: {}` and find-or-create `upsert({ update: {} })` bump `updatedAt` and `version` (landed 2026-10-01)

- **What a user hits:** `upsert({ where, create, update: {} })` is the common
  find-or-create idiom. In Prisma it, and `update({ data: {} })`, are pure
  reads: `empty.mjs` logs only SELECTs, and `updatedAt` is unchanged. In cosmo
  both run an UPDATE setting `updatedAt = now()` and `version + 1`.
  `updateMany({ data: {} })` reports 1 row "updated". A find-or-create on every
  login therefore rewrites the row:
  - It takes a row lock.
  - It refreshes every live query reading it.
  - It makes a concurrent `ifVersion` edit fail with `VersionConflictError`,
    though nothing changed.

  `specs/timestamps-versions.md` decided that "every update-kind mutation bumps
  both", without considering an empty payload.
- **Where:** `src/client/mutate.ts` (`mutateRows`: stamps are added before the
  caller's assignments, so the SET list is never empty),
  `specs/timestamps-versions.md` "Mutations".
- **Candidate fix:** **decide**. Proposal: a payload that sets no column (after
  translations and nested writes are accounted for) stamps nothing and writes
  nothing. The root is read, so the row comes back, `NotFoundError` still fires,
  and an upsert's empty update branch is a lookup. Nested writes under an empty
  root payload still run. Pins: no UPDATE in the statement log,
  `updatedAt`/`version` unchanged, and no live refresh.
- **Repro:** `probe/round10/prisma/src/empty.ts`, the `K_*` cases in
  `matrix.ts`; the Prisma side is `probe/round10/prisma-orm/empty.mjs`.
- **Decided (2026-10-01):** **An empty payload is a read.** `update`/`upsert`
  (update branch) with a payload that sets no column and has no nested write
  stamps nothing, writes nothing and refreshes no live query. It returns the
  row, and `NotFoundError` still fires. `updateMany` with empty `data` returns
  the matched count without writing. A payload with nested writes but no root
  columns also leaves the root unstamped. A translations-only update still
  stamps, per the existing decision: the translated model changed. `ifVersion`
  on an empty payload checks the version without bumping it. Update
  `specs/timestamps-versions.md`. This is a behaviour change, so give it an
  upgrading note.
- **Landed (dcf82a1):** as decided. `mutateRows` writes only when the payload
  sets a root column, an FK, or a translation
  (`changes = … || partition.shadow.length > 0`). Otherwise `update`/`upsert`
  read the row back with no `UPDATE` and no stamp, `NotFoundError` still fires,
  and `ifVersion` is checked without a bump. Nested writes still run.
  `updateMany` with empty `data` returns the matched count. Pinned in
  `versions_test.ts`; `specs/timestamps-versions.md` updated.

### B219 — after a migration drops or renames, `generate`'s errors say to re-run the `pull` that just ran (landed 2026-10-01)

- **What a user hits:** the migrate hand-off has just pulled. Then:
  - A renamed column that the entry overrides (`body` → `content`) still
    compiles: the override becomes a new property. `generate` then says
    `post.body is not in the introspection cache — re-run cosmo pull, or
    declare it Custom/CustomSql`.
  - A dropped table gives
    `Models entry 'postTag' does not extend a pulled
    base interface — re-run cosmo pull or fix the entry file`.
  - A renamed table gives a scaffold for the new name beside the old entry, and
    the same message.

  Re-running pull changes nothing. In each case `pull` knew from the previous
  cache what had gone. Separately, adding a second FK from `posts` to `users`
  renamed `User.Posts` to `User.PostsViaUser`. `pull` said "rename it", but
  keeping the old name takes one line in the entry file
  (`Posts: HasMany<PostsBase, 'User'>`), which works and is not mentioned.
- **Where:** `src/cli/extract.ts:459` and `:954` (the messages),
  `src/cli/pull.ts` (has the previous cache), `src/cli/relations.ts` (the rename
  report).
- **Candidate fix:**
  - `pull` compares against the previous cache and prints what is gone:
    "public.post_tags is gone since the last pull (dropped or renamed); the
    entry's PostTag/postTag now dangle", "posts.body is gone; posts.content is
    new (renamed?)".
  - `generate`'s two messages say what the cache shows. "The database has no
    column for post.body; public.posts has content, which the entry does not
    declare (renamed?) — rename the override or remove it". "The entry's PostTag
    extends PostTagsBase, which pull no longer emits: public.post_tags is not in
    the database".
  - The relation-rename line adds the keep-the-old-name line.
- **Repro:** `probe/round10/evo` steps `rename_body`, `second_fk`,
  `rename_comments`, `drop_tags`.
- **Decided (2026-10-01):** Build the candidate fix. `pull` diffs against the
  previous cache and prints tables and columns gone, naming the entry members
  that dangle and a likely rename (one gone plus one new on the same table, with
  the same type). `generate`'s two messages say what the cache shows instead of
  "re-run pull". The relation-rename line adds the one-line way to keep the old
  name.
- **Landed (4ffd93c):** as decided. `drift.ts#vanished` diffs the previous cache
  against the new one, and `pull.ts#reportChanges` names each table and column
  gone, a likely rename (one gone and one new on the same table, same type), and
  the entry members still naming it. The relation-rename line adds the one entry
  line that keeps the old name (`keepLine`). `generate`'s missing-base message
  lists the bases nobody claims; its missing-column message names the candidates
  of the same decode family, instead of saying "re-run pull". Pinned in
  `pull_test.ts` and `generate_test.ts`.

### B220 — other tools' migration ledgers become models, and `generate` warns about them on every run (landed 2026-10-01)

- **What a user hits:** `cosmo pull` on a Prisma-managed database scaffolds
  `PrismaMigration` from `_prisma_migrations` into `Models`. Unregister it, and
  every `generate` prints "public._prisma_migrations is pulled but not
  registered in Models; to use it, add …", forever. `pull` skips cosmo's own
  ledger by name and has no way to skip another tool's (`--schema` is
  schema-level only). Knex (`knex_migrations`, `knex_migrations_lock`), TypeORM
  (`migrations`), Sequelize (`SequelizeMeta`), Rails (`schema_migrations`,
  `ar_internal_metadata`), Django (`django_migrations`) and Flyway
  (`flyway_schema_history`) all sit in `public`, so anyone moving off one of
  them hits this.
- **Where:** `src/cli/introspect.ts` (the ledger skip), `src/cli/config.ts`,
  `src/cli/generate.ts` (the B162 warning).
- **Candidate fix:** **decide**:
  1. A `pull.exclude` config key (table names or `schema.table` globs), whose
     tables are neither pulled nor warned about.
  2. Also skip a short list of well-known ledgers by default, with a one-line
     note on stderr naming what was skipped.

  Option 1 is enough on its own; option 2 saves every Prisma porter a step.
- **Repro:** `probe/round10/prisma` (`cosmo pull`, `cosmo generate`).
- **Decided (2026-10-01):** Both. Add a **`pull.exclude`** config key (table
  names or `schema.table`, `*` globs; neither pulled nor warned about). Also
  skip a built-in list of well-known ledgers by default: `_prisma_migrations`,
  `knex_migrations`, `knex_migrations_lock`, `SequelizeMeta`,
  `schema_migrations`, `ar_internal_metadata`, `django_migrations`,
  `flyway_schema_history`, `goose_db_version`, plus the `drizzle` schema's
  `__drizzle_migrations`. `pull` names on stderr what it skipped. TypeORM's
  generic `migrations` is not on the list (too common a real table name);
  `pull.exclude` covers it.
- **Landed (4bc740f):** both, as decided. `pull.exclude` takes table names or
  `schema.table` with `*` globs. The built-in `LEDGERS` list is skipped by
  default, and `pull` names on stderr every table it skipped. Pinned in
  `pull_test.ts` and `config_test.ts`.

### B221 — `migrate` drops a renamed table from the publication, then tells nobody to put it back (landed 2026-10-01)

- **What a user hits:** a migration runs
  `ALTER TABLE comments RENAME TO
  post_comments`. Postgres keeps the table in
  the publication; the rename follows the oid. `migrate` then reconciles the
  publication against the _pre-migration_ artifact:
  - "public.comments: skipped — not in the database".
  - "public.post_comments → dropped (no model covers it)".

  After the user repoints the entry and runs `generate`, which is the loop
  `docs/migrations.md` teaches, the table is out of the publication. A new live
  query fails loudly with the right command, but nothing in the loop says to run
  `subscription-setup` again. Left alone, Postgres would have kept the table
  published. A dropped-and-recreated table is the case the reconcile exists for,
  and it is handled; a renamed one is made worse.
- **Where:** `src/cli/migrate/mod.ts:237` (the reconcile) and
  `src/cli/subscription.ts:281` (the drop).
- **Candidate fix:** `migrate`'s reconcile only adds (repairs). Dropping a table
  no model covers is `subscription-setup`'s job, run against an artifact that is
  current. Alternatively, keep the drop but defer it when `generate --check`
  reports the artifact stale, and print "re-run `cosmo subscription-setup` after
  `cosmo generate`".
- **Repro:** `probe/round10/evo` step `rename_comments`; `src/live.ts`.
- **Decided (2026-10-01):** **`migrate`'s reconcile only adds.** It never drops
  a table from the publication; dropping is `subscription-setup`'s job, against
  a current artifact. When it skips a table missing from the database, it prints
  "run `cosmo subscription-setup` after `cosmo generate`". Update
  `docs/migrations.md` and `specs/migrations.md`.
- **Landed (0729a5d):** `SubscriptionSetupOptions.addOnly`. `migrate`'s hand-off
  reconciles with `addOnly: true`, so it never drops a table from the
  publication. A table it skips as missing prints "skipped — not in the database
  (renamed or dropped?); run `cosmo subscription-setup` after `cosmo generate`".
  `docs/migrations.md` and `specs/migrations.md` updated. Pinned in
  `migrate_test.ts`.

### B222 — `docs/from-prisma.md` covers Prisma's query reflexes, not a Prisma-made database (landed 2026-10-01)

- **What a user hits:** everything a team meets when they point `cosmo pull` at
  the database Prisma built, none of it in the guide:
  - `@updatedAt` has no database default: elect `UpdatedAt<Date>`, or every
    create demands the column.
  - `@default(cuid())` / `uuid()` ids are client-side: supply the id, or add
    `DEFAULT gen_random_uuid()` in a migration.
  - Implicit many-to-many tables `_AToB` with columns `A`/`B`: what the pulled
    `CategoriesViaCategoryToPost` / `a` / `b` mean, and for a self-relation
    (`_UserFollows`) which of `UsersViaUserFollowsUser` / `…UserRef` is
    "following" (here, the former).
  - `_prisma_migrations` (B220).
  - Naive `timestamp(3)` columns read as UTC wall clock, which matches Prisma
    (B107), but see B212.
  - JSON `null` vs SQL `NULL`: Prisma filters with `DbNull` / `JsonNull` /
    `AnyNull`. cosmo's `isNull` is `DbNull` only, a JSON `null` row reads back
    as `null` but is not matched, and the type demands a meaningless `as`
    (`{ as: 'object', isNull: true }`).
  - Prisma's interactive transactions time out (5 s `timeout`, 2 s `maxWait`),
    and cosmo's have no limit unless `signal`/`statementTimeout` is given
    (B213).
  - `$executeRaw` inside a batch `$transaction` is not batchable in cosmo
    (`$execute` is refused at compile and runtime).
  - Decimals are strings, so `a.price + b.price` concatenates and compiles.
  - `equals` + `mode: 'insensitive'` (B217).
- **Where:** `docs/from-prisma.md`; `src/types/operators.ts:424`
  (`JsonOperators` requires `as`).
- **Candidate fix:**
  - A "Pulling a Prisma database" section with the list above, checked against
    `probe/round10/prisma-orm`'s schema shape: a Prisma-shaped fixture in
    `docs/check.ts`, or prose with `docs-check: skip`.
  - `as` becomes optional when the only key is `isNull`.
  - **Decide** whether to offer a JSON-null test (`{ isJsonNull: true }`, or
    `isNull: 'json' | 'sql' | 'any'`), and whether `$execute` joins a batch
    (postgres.js's pending query is lazy too, so it could).
- **Repro:** `probe/round10/prisma` (`q.ts`, `jn.ts`, `batch.ts`) against
  `probe/round10/prisma-orm`.
- **Decided (2026-10-01):** Write the "Pulling a Prisma database" section. Make
  `as` optional when `isNull` is the only key. Add **`isJsonNull: boolean`** on
  `Json` columns (`col = 'null'::jsonb`; `isNull` keeps meaning SQL NULL),
  mirrored in the matcher, which already sees the difference. **`$execute` joins
  a batch**: the pending query is lazy, and it runs in order on the
  transaction's connection, with the type layer accepting it.
- **Landed (92a51f4):** all four parts.
  - `docs/from-prisma.md` gains "Pulling a Prisma database".
  - `JsonOperators` is a union of the value operators and the null tests, so
    `isNull` alone needs no `as`.
  - `isJsonNull: true` compiles to `col = 'null'::jsonb`; `isNull` keeps meaning
    SQL NULL. `isJsonNull: false` is `col <> 'null'::jsonb`, so a SQL NULL row
    matches neither. The matcher keeps a subscription a candidate on it.
  - A `$execute` statement joins a batch: `query-promise.ts#adoptStatement`
    re-issues it on the transaction's connection, in order, and settles its own
    promise with the run. The batch overload accepts `PendingQuery<Row[]>`.

  Pinned in `transaction_test.ts`, `read_test.ts` and `type-tests.ts`.

### B223 — Prisma's `take` without `cursor` is reported against the query's first key, not `take` (landed 2026-10-01)

- **What a user hits:** `findMany({ where: { published: true }, take: 10 })`
  fails with "Types of property 'where' are incompatible. Type '{ published:
  true; }' is not assignable to type 'undefined'". With `select` first, it
  blames `select`; with `include`, `include`. The user rewrites a correct
  `where` before finding `take`. Inside an include, `{ take: 3 }` gives "number
  is not assignable to undefined" with no hint. `mode: 'insensitive'` in the
  same position gets the good branded message ("unknown query key: mode"), so
  the machinery exists.
- **Where:** `src/types/query.ts` (the `FindManyQuery` arms: cursor mode vs
  offset mode, where offset mode types `take` as `undefined`), `:507` (the
  branding), `src/types/inputs.ts` (the include arm).
- **Candidate fix:** in offset mode, type `take`/`skip` as a branded never
  (`'take needs cursor — offset pages are page/pageSize'`) instead of
  `undefined`, so the arm still matches and the error lands on `take`. Pin the
  error text in `tests/type-tests.ts` the way round 6 pinned others. Measure
  `bench:types`.
- **Repro:** `probe/round10/prisma/src/take.ts`.
- **Decided (2026-10-01):** Build the candidate fix, as branded `never` keys on
  `take`/`skip` in offset mode and in include arms. Gate on `bench:types`; if
  instantiations rise past the ceiling, stop and rethink.
- **Landed (edab89a):** as decided. `OffsetFindManyQuery` (the offset arm, and
  every include arm) brands `take`/`skip` with
  `{ 'take needs a cursor; offset pages are page / pageSize': never }`.
  `FindManyArgs` keeps the offset arm open (`take?: unknown`), so a wide
  variable still matches, and `CursorlessPaging<Q>` puts the refusal on `take`
  itself. `bench:types` stayed under its ceilings. **One cost:** a cursor query
  whose `orderBy` is a `$sql` expression is now refused at the argument, not at
  `orderBy`; its type-test directive moved to the call line. Pinned in
  `type-tests.ts`.

### B224 — after a caught error inside a callback, the next statement throws a raw `PostgresError` `25P02`, and a filter error names the wrong model (landed 2026-10-01)

- **What a user hits:**
  - `try { await tx.category.create(...) } catch {}`, then
    `await
    tx.category.count()` (`aborted.ts`). `count` rejects with the
    driver's own `PostgresError` `25P02` "current transaction is aborted". It is
    not a cosmo class, and it neither names the statement that aborted the
    transaction nor mentions `$savepoint`. The callback's caller does get the
    first error (good), but code that inspects errors inside the body, which is
    where the catch was, gets an unmapped one.
  - Separately (`undef.ts`), an `undefined` deep in a filter is reported with
    the _nested_ model's name in front of a _root_-relative path:
    `cosmo: user: \`where.Author.email\` is
    undefined`on a **post** query,
    and`post:
    \`include.PostsViaAuthor.where.published\`` on a **user** query. It reads as
    a model that has no such relation.
- **Where:** `src/client/errors.ts` (the SQLSTATE map has no `25P02`),
  `src/client/transaction.ts` (it knows the first failure),
  `src/client/context.ts:914` (the undefined message takes the scope's model).
- **Candidate fix:** map `25P02` to a `CosmoError` subclass, or a
  `TransactionAbortedError` carrying the first failure as `cause`: "this
  transaction was aborted by an earlier statement (category.create:
  UniqueViolationError) — catch inside a `$savepoint` to continue". The
  undefined message uses the root model, or names both ("post:
  `where.Author.email` (on user)").
- **Repro:** `probe/round10/prisma/src/aborted.ts`, `undef.ts`.
- **Decided (2026-10-01):** Map `25P02` to a new **`TransactionAbortedError`**
  (a `CosmoError`) whose `cause` is the statement error that aborted the
  transaction, which the transaction scope records. The message names that
  statement and says to catch inside a `$savepoint` to continue. The
  undefined-filter message names the root model, and adds the nested one when
  they differ ("post: `where.Author.email` (on user) is undefined").
- **Landed (240f1ee):** as decided, with one change to the wording. The
  transaction scope (`Ended.failure`) records its _last_ statement failure.
  After a savepoint rolled back past one failure, the next abort is the next
  failure's. `execute.ts#aborted` maps a `25P02` to `TransactionAbortedError` (a
  `DatabaseError`, so also a `CosmoError`), naming the statement
  (`label.create: UniqueViolationError`), with its error as `cause`. With no
  failure recorded (the driver's stale-plan retry failing this way), the
  driver's cause is kept, which the retry predicate reads. The wording change:
  the callback client has no `$savepoint`, so the message says "catch it inside
  a `$savepoint` (on a manual transaction, `await client.$transaction()`)". The
  undefined-filter message leads with the root model (`Ctx.rootModel`, set by
  the first scope) and adds `(on <model>)` when the nested model differs. Pinned
  in `transaction_test.ts` (callback, manual, savepoint, last failure) and in
  the `where_test.ts` / `input_refusals_test.ts` pins. `specs/errors.md`,
  `specs/query-compilation.md` and `docs/transactions.md` updated.

## The matrix and CI around v0.14.0 (found 2026-10-01; landed 2026-10-01)

### B207 — B181's step assumes a pipelined statement's start is marked when the server starts it (landed 2026-10-01)

- **What happened:** the same `main` run as B206 (b1421da, run 36839704813)
  failed "B181: durationMs is time on the connection, queuedMs the wait" in the
  Node e2e job with `on the connection ~200 ms: 172.9` for a `pg_sleep(0.2)`.
  The tag's run on the same commit passed.
- **Why:** the three statements share text. The first is described before it
  runs. The fork (v3.8.9) caches the description, so the second, built once the
  first completes, needs none, and the third pipelines behind it. The fork's
  `startedAt` for a pipelined statement is when the client reads the one ahead's
  `ReadyForQuery`, but the server begins it as soon as that one finishes.
  Event-loop lag at that moment moves time from `durationMs` into `queuedMs`,
  while their sum stays dispatch to settle. The step's `durationMs >= 190` held
  only while that lag stayed under 10 ms.
- **Landed:** the step asserts what holds under lag: `durationMs + queuedMs`
  covers the server's 200 ms, and `durationMs` sits in 100–400 ms, far from the
  ~400 ms and ~600 ms a wait-inclusive time would show. `specs/observability.md`
  "Edge cases" records that the start is the client's observation. Forced by
  blocking the event loop for 100 ms from 350 ms, across the second statement's
  end: the old step fails with CI's message (the third measured 160 ms), the new
  one passes 3/3. Two first attempts at forcing, blocking across the _first_
  statement's end, never failed: nothing pipelines behind the first, and its own
  `durationMs` absorbs the lag. That is how the second-and-third shape was
  found.

### B206 — a unit barrier test fits three polls in 60 ms only while timers run on time (landed 2026-10-01)

- **What happened:** CI on `main` at the v0.14.0 commit (b1421da, run
  36839704813) failed "replicas: a barrier waits for the node to replay past it"
  in the Bun unit suite after 94 ms with
  `served once it caught up: actual
  undefined`. The tag's run on the same
  commit passed. Two CI runs were sharing khidmat's three runners.
- **Why:** the test needs three replay polls 5 ms apart inside the default
  `router()` options' 60 ms `lsnTimeout`; late timers spent it, `pickFor` fell
  back to the primary and returned null. The neighbouring "never catches up"
  test was widened to 300 ms for the same runner earlier.
- **Landed:** the test passes `lsnTimeout: 5_000`. That is a ceiling, not the
  wait: a node that catches up returns at once, so a passing run is no slower.
  Forced by delaying every stub poll 40 ms: the old test fails with the CI
  message, the new one passes. Bun, Deno and Node 18/18.

### B205 — two e2e steps first run on Postgres 13 race their own test, not the server (landed 2026-10-01)

- **What happened:** the `pg-matrix` dispatch before tagging v0.14.0 (run
  36833604566 on `aaf0394`) passed 14–17 and failed two steps on 13, both from
  rounds the matrix had never run (its last run predates B176):
  `process_test.ts` "B180: a second run waits for the lock" read `(pid unknown)`
  where it expected the holder's pid, and `replicas_test.ts` "the refresh is
  served by the replica" counted `[0, 0]` live statements where it expected
  `[0]`. CI on 18 passed the same commit.
- **Why:** nothing version-specific; 13's runner was the one that lost each
  race. B180's step released the lock on the first sighting of the waiter's
  `pg_try_advisory_lock` in `pg_stat_activity`, but `sessionLock` looks the
  holders up in `pg_locks` only after that first attempt fails. A release in
  between leaves nobody to name, and `unknown` is the truthful answer
  (reproduced 1 in 3 locally on 13). The replica step reset its event log once
  the stream was up, but the first start's floor (B194) marks both
  registrations, and a commit between their read and the start (an autoanalyze
  of the seeded tables, say) leaves them uncovered. Their re-read then ran on
  the replica inside the step, ahead of the insert's refresh.
- **Landed:** both tests, no `src/` change. `process_test.ts#untilWaiting` waits
  for a try-lock whose `query_start` is later than the first one seen, a poll
  that can only come after the lookup. B178's migrate twin and B180 use it
  (10/10 on 13). `replicas_test.ts` settles the floor before its first step: it
  waits for both marks, then until every mark not deduped is answered by a
  refresh or a ride and every issued refresh has reported. The marks land
  together and their refresh waits out the throttle window, so a 5 ms poll
  counts them first. Forced with an xid held open across the first read, which
  keeps the stream down until a commit the read cannot see: the floor then
  refreshes every time, the settle waits through it (one replica statement and a
  ride), and the step counts only the insert's refresh. Without the settle, the
  forced floor merged into the insert's refresh window, so it passed by luck of
  timing, not by design.

## A bad network, long uptime, cold start, the editor (assessment 2026-10-01, ninth round; landed 2026-10-01)

B186–B194 emptied the list, so this round ran four lenses at what every earlier
round held constant. Earlier rounds killed and restarted the _server_; none put
anything between the app and the server, so no connection had ever gone quiet
without closing. Throughput had been measured, leaks had not. Nobody had timed
how cosmo starts in a serverless process or a deploy step, and the type layer
was measured in instantiations, never in what an editor feels per keystroke. One
session, no agents. The probes live in the git-excluded `probe/round9/` until
these items land: `app/` is the blog example rewired to the source tree (scratch
databases `cosmo_probe_r9_net`, `cosmo_probe_r9_soak`), `net/proxy.ts` is a
fault-injecting TCP proxy (latency, stall without FIN/RST, reset, refuse,
round-trip counting, replication connections tagged), `churn/`, `cold/` and
`editor/` hold the other lenses (`editor/tsclient.ts` drives `tsserver` over its
protocol). Each item carries its own repro.

1. **A bad network.** Through the proxy: a half-open replication link, a
   half-open app↔relay WebSocket, one half-open connection in the pool (plain,
   signalled, transactional), RST and FIN on idle and busy connections, a
   refused listener, and 20 ms one-way latency with round trips counted per
   operation and the protocol messages decoded. Filed **B195**, **B196**,
   **B197**, **B200**, **B203**, **B204**. What held: an idle connection reset
   or closed by the far side is replaced by the next query; an RST mid-
   transaction rolls back and surfaces the driver's `CONNECTION_CLOSED`;
   `retry: true` does not retry a connection loss; a refused connect fails in 2
   ms and the pool recovers when the listener returns.
2. **Long uptime and churn.** Every kind of churn as its own phase, run twice
   (growth on the second run is a leak), heap after forced GC, active handles,
   server sessions and slots: whole clients with live queries (N=400), clients
   on one caller-owned instance (N=1,500), subscriptions with `patch`,
   signal-ended subscriptions, paginated navigation, transactions (commit,
   throw, retry, abort, manual), streams (walk, break, abort), a long-lived
   signal, mapped errors, refreshes under writes. Then a 20-minute mixed soak:
   50 standing live queries, ~45 writes/s, subscription and transaction churn.
   **It held** — every phase flat (≤150 B/iteration, noise), the soak's heap
   flat at 12.9 MB and RSS ~168 MB, no errors, the slot's lag bounded at ~47 KB,
   the pool never waiting. Its timing surfaced **B198**.
3. **Cold start and bundling.** Import time of `dist/` and of a bundle, time to
   the first query and its round trips, what a bundler keeps, and the CLI's own
   start-up. Filed **B202** (and the first query's round trips under B200). What
   held: the client bundles and runs as ESM, CJS and a Bun target (query and
   live query); 330 KB minified, 106 KB gzipped; the bundled import is 30 ms
   against 80 ms for `dist/` (module resolution over 43 files, not worth an
   item). Importing one error class drags the whole driver into a bundle, which
   matters only to a browser build cosmo does not have.
4. **The editor.** `tsserver` completion, hover, definition, references and
   rename timed at cursor positions, cold and after each edit, on the blog
   schema and on `bench/types.ts --emit` schemas of 25–400 tables (consumers
   importing `dist/*.d.ts`, as an installed app does), against a control with no
   cosmo types. Filed **B199** and **B201**. What held: completions offer
   exactly the right keys and operators, `$ref` paths complete, hovers of a
   result row print the plain row, diagnostics after an edit are fast.

### B195 — a live query on a half-open replication link goes stale forever, silently (landed 2026-10-01)

- **What a user hits:** the network path to Postgres stops delivering without
  closing — a failover that moves the address, a NAT or firewall dropping state,
  a partition. Probed with the proxy stalling only the replication connection
  (`net/n3_live_stall.ts`): a row inserted every 10 s for 150 s, and the live
  query emitted no `data` and no `error`. The server dropped the walsender (and
  with it the temporary slot) at 60 s, `wal_sender_timeout`; the client never
  learned. In a real partition the socket dies only when TCP gives up
  retransmitting the heartbeat (`tcp_retries2`, ~15 minutes); until then every
  live result is silently stale, and `$metrics().live.outages` says nothing
  happened. The one-error-per-outage contract (`specs/client-lifecycle.md`)
  never fires because no outage is ever seen.
- **Where:** the fork's `subscribe.js` heartbeat (`setInterval(pong, 15000)`,
  ~line 520) only sends; nothing expects anything back. The walsender answers a
  status update that sets _reply requested_ with a keepalive at once.
- **Candidate fix:** the fork: the heartbeat's status update sets the
  reply-requested byte, and a stream that has received nothing (no XLogData, no
  keepalive) for a receive timeout is destroyed, which runs the existing
  `reestablish` and `onerror` path — cosmo then reports one outage and refreshes
  on resume as it does today. Decide: the timeout (2× the heartbeat, 30 s?
  configurable through `subscribe`?) and whether cosmo exposes it. Pins: a fork
  test with a stalling proxy; a cosmo e2e step asserting one `error` and a
  refresh after the stall heals.
- **Repro:** `probe/round9/net/n3_live_stall.ts`.
- **Landed:** the fork's watchdog (v3.8.9 `subscribe_timeout`, default 30 s, not
  exposed by cosmo): a status update with _reply requested_ every third of it,
  and a stream that received nothing for the whole of it loses its connection
  (`stream.lose`, a `socket.destroy()` the stream carries), reported as
  `SUBSCRIPTION_TIMEOUT`; the existing re-establish and one-error-per-outage
  path does the rest. The heartbeat used to run only while paused; a paused
  stream is not watched and its clock restarts on resume. Found on the way: the
  status update's reply byte was set by accident whenever the LSN's first byte
  was non-zero (`fill()` ran to the end of the buffer), and the CopyBoth
  stream's `destroy` wrote to a socket `closed()` had already dropped. Pins: a
  fork test through a stalling proxy (quiet-but-healthy survives the timeout; a
  stall is one `SUBSCRIPTION_TIMEOUT` then a re-subscribe), and
  `tests/integration/network_test.ts` "B195" (one `error`, then the row written
  during the stall arrives).

### B196 — a statement on a half-open pooled connection hangs without bound, and its abort never rejects it (landed 2026-10-01)

- **What a user hits:** one connection of the pool goes half-open (same causes
  as B195). Every statement the pool routes to it hangs: `net/n2_pool_stall.ts`
  stalled one of ten and saw 1 of 12 sequential queries and 4 of 40 in a burst
  hang (the driver pipelines onto busy connections, so a dead one keeps
  collecting work), and twelve concurrent `$transaction`s hang together. The
  connection is never retired. Worse, the documented remedy fails:
  `net/n2b.ts sig` — a query with `signal: AbortSignal.timeout(1500)` that
  landed on the dead connection was still pending at 6 s.
  `specs/cancellation.md` says the `QueryPromise` rejects with the abort reason;
  it rejects only when the driver's statement settles, and the `CancelRequest`
  reaches a backend that is running nothing, so nothing ever settles.
  `$disconnect()` without a timeout waits on it too (`net/n7_disc.ts busy`).
  Signalled statements avoid busy connections (B169), so the abort is what is
  broken, not routing.
- **Where:** `src/client/execute.ts` (the runner awaits the statement, then
  `throwIfAborted` in the `catch`); the fork's pool (no notion of a connection
  that stopped answering).
- **Candidate fix:** two layers.
  1. **cosmo:** an abort rejects the caller at the abort (race the statement
     against the signal), leaving the statement to settle on its own; the hook
     and counters record it as today.
  2. **The fork:** a connection whose cancelled statement has not settled within
     a grace after the `CancelRequest` is destroyed (its queued statements fail
     with a connection error rather than hang), so a dead connection costs one
     deadline instead of the rest of its life. Decide: the grace; whether
     unsignalled statements get any bound (a `queryTimeout` client option, or
     documentation that a signal is the bound). Pins: a fork test (stalled
     socket, cancel, connection destroyed); a cosmo step: aborted query on a
     stalled connection rejects within the deadline.
- **Repro:** `probe/round9/net/n2_pool_stall.ts`, `n2b.ts sig|tx`,
  `n7_disc.ts busy`.
- **Landed:** both layers, with the user's contract: a read rejects at the
  abort, a write waits up to 2 s (`WRITE_GRACE_MS`) for its real outcome — a
  committed write still resolves — then rejects (`execute.ts#awaitStatement`).
  The fork (v3.8.9 `cancel_timeout`, default 2 s) destroys a connection whose
  cancelled statement is unsettled that long after the `CancelRequest`
  (`connection.unanswered`), so what it held fails with `CONNECTION_CLOSED` and
  the pool replaces it. Unsignalled statements got the opt-in bound:
  `createClient({ queryTimeout })` (ms), applied as a deadline to every
  statement without a signal of its own — live refreshes included, `stream`
  walks, control statements and `$refresh` (`Op.untimed`) not — rejecting with
  the new `QueryTimeoutError` (a `CosmoError` with `timeoutMs`). Specs:
  `cancellation.md` "When the rejection comes" and "A client-wide deadline";
  `errors.md`. Found on the way: the statement after an aborted one on a dead
  connection also fails (it was pipelined onto it, or waited past its own
  deadline) — the contract is that it settles, not that it succeeds, which the
  e2e pins with a retry-until-recovered helper. Pins: unit (read at abort, write
  within/after grace, deadline class and opt-outs), fork (a stalled connection
  is lost within the grace; without `cancel_timeout` it is not), e2e "B196" ×3
  through the proxy.

### B197 — a live query on a half-open relay connection goes stale forever, silently (landed 2026-10-01)

- **What a user hits:** B195's failure on the relay transport.
  `net/n6_relay_stall.ts` stalled the app↔relay WebSocket: twelve inserts over
  60 s, no `data`, no `error` on the app; the relay kept listing the connection
  as open (`connection 1 closed` only when the probe destroyed it). Neither side
  pings. The relay already sends a `position` frame every 5 s
  (`specs/relay.md`), so silence is detectable without new frames.
- **Where:** `src/client/relay.ts` (`RelayTransport`), `src/cli/relay.ts` /
  `src/runtime/serve.ts` (the server side).
- **Candidate fix:** the client treats no frame for N position intervals as a
  lost connection (close, reconnect, one outage); the relay pings each app
  socket (`ws` ping/pong) and drops one that misses a pong, freeing its backlog
  and watchers. Decide N, and whether `position` stays the client's heartbeat on
  an idle relay or the relay sends an explicit one. Pins: e2e with a stalling
  proxy in front of the relay.
- **Repro:** `probe/round9/net/n6_relay_stall.ts`.
- **Landed:** the relay writes a `position` frame to a connection idle for
  `heartbeatMs` (default 5 s) and announces it in `ready.heartbeat`; the client
  treats three silent intervals as a lost connection (abandons the socket with
  4000 `heartbeat`, one outage, reconnect) and checks nothing against a relay
  that announces no heartbeat. The relay pings app sockets every `pingMs`
  (default 30 s; `ws` ping/pong on Node, `idleTimeout` on Deno) and drops one
  that missed the previous ping. Spec: `relay.md` "Heartbeat". Pins: unit (relay
  heartbeat frames, busy connections carry none; client watchdog, late close not
  a second outage, no heartbeat no watchdog) and e2e "B197" (stall the app↔relay
  link: one `error`, the row arrives, the relay logs the stalled connection
  closed). Found on the way: the heartbeat timer must be unref'd — a test
  leaving a connection open hung `node --test` on the file (Deno exits
  regardless); and the e2e "two clients, disjoint watch sets" step was flaky on
  Node (about 1 in 3): B's first stream start lands a table-agnostic B194 floor,
  so a users write before it refreshed B once. The step now waits for that floor
  to settle before writing.

### B198 — `next()`, `reload()` or `patch()` called as a refresh lands waits a whole throttle window (landed 2026-10-01)

- **What a user hits:** paging a live result from its own `data` handler — the
  natural "walk every page" or "prefetch the next page" — takes one throttle
  window per page (`churn/pages_t4.ts`: pages at 36, 1046, 2052, 3057 ms with
  the default 1 s). `reload()` or `next()` called right after awaiting `data`
  costs 1,005 ms at the default throttle and 2,006 ms at `throttle: 2000`
  (`pages_t3.ts`); the same call after one macrotask takes 2–8 ms
  (`pages_t2.ts`). `docs/live-queries.md` says `reload()` refreshes "now,
  outside the throttle window" and that navigation and `patch()` "always emit";
  `subscription.ts#move` says "answer immediately outside the window".
- **Where:** `src/client/live.ts#runNowUnblocked`:
  `if (state.running) return;
  // answered by the window after this refresh`.
  `data` is emitted while the refresh still counts as running, so any explicit
  ask made from a `data` listener — or in the same tick as the awaited `data` —
  is deferred to the next window.
- **Candidate fix:** an explicit ask that arrives while a refresh runs is run as
  soon as that refresh settles, not a window later (a flag the refresh's
  completion checks before opening a window). Pins: a unit step with a fake
  clock — `next()` from a `data` listener emits without advancing the clock by
  the throttle; the same for `reload()` and `patch()`.
- **Repro:** `probe/round9/churn/pages_t3.ts`, `pages_t4.ts`.
- **Landed:** the candidate fix: an explicit ask that arrives while a refresh
  runs sets `asked`, and the refresh's end launches the next one at once instead
  of opening a window (`live.ts#end`); a mark still waits for its window. Pin:
  `live_engine_test` with a one-minute throttle.

### B199 — every keystroke inside a query costs the editor 0.5–2.5 s of type inference (landed 2026-10-01)

- **What a user hits:** typing inside `where: { … }` in VS Code (or any
  tsserver/Deno LSP client). `editor/edit_loop.ts` measures the completion after
  each edit (median of 7): on the blog schema (3 models) `post.findMany` 796 ms,
  `count`/`select` ~530 ms, `update`'s `data` 245 ms; on generated schemas 25
  tables 590–865 ms, 50 tables 900 ms, 200 tables 1.7–2.6 s. A control with a
  plain generic function: 16 ms. The same completion before any edit is 6 ms —
  each edit gives tsserver a fresh checker, so the enclosing call's inference is
  paid in full per keystroke.
- **Where it goes:** attributed on the blog's `post` (`editor/w_*`):
  `const w: Where<PostModel> = { | }` costs 37 ms per keystroke; a generic
  `<Q extends FindManyQuery<PostModel>>(q: Q)` costs 526 ms (the inference
  against the offset|cursor union); adding `Strict<Q, …>` (the exactness check,
  `src/types/query.ts:546`) brings it to 824 ms, the real `client.post.findMany`
  796 ms. Completion resolves the call twice (once with the cursor's argument
  blocked), which is why the editor pays ~6× what `tsc` does for the same query
  (~135 ms). On large schemas a fixed O(N) adds on top: the first query in a
  checker builds the registry's table→model index (`tsc`, empty `findMany`:
  +0.44 s at 25 tables, +1.13 s at 200, +2.55 s at 400), and in an editor every
  keystroke is a first query. `docs/typing.md` "What a schema costs" ("a query
  over a small model costs about 12K instantiations however many tables") is the
  marginal query, not the first.
- **Candidate fix:** a type-layer pass aimed at the per-call cost rather than
  instantiation totals: the query signature's constraint as one object type
  instead of the offset|cursor union, `Strict` evaluated only where it can
  reject (or once, not per resolution pass), and the O(N) index out of the
  first-query path. Measure with a new `bench:types` group (or a `bench:editor`
  task) that drives `tsserver` and gates the after-edit completion on a fixed
  fixture, so it cannot regress silently. Decide: whether a gate on milliseconds
  is acceptable (noisier than instantiation counts) or the gate counts
  instantiations of a completion-shaped request instead.
- **Repro:** `probe/round9/editor/edit_loop.ts` over `v_*`, `w_*`, `s25e`,
  `s50`, `s200`; `run.ts <dir>` for the full request set.
- **Landed:** measured with a tsserver profile per keystroke and fixed at the
  causes, not the signature shapes the entry guessed. A flat (union-free)
  constraint barely helped; the costs were: (1) completion inside a generic call
  unions the inferred literal's contextual type with the constraint's, and
  building that union's members resolves every key of a `where` —
  `WhereCondition` ran ~15 `Unwrap<T, Family>` per column (100K instantiations
  for `post`'s 19 keys); it now reads the family off the column's tags
  (bracketed), with one `Unwrap<T>` hoisted; (2) with inference blocked Q is the
  constraint union, and `Strict<Q, Shape>` distributed over it — `Strict` now
  short-circuits when `Shape` extends the query; (3) every query parameter
  carries `& NoInfer<Shape>`, so both resolutions agree and the union collapses
  (it also fixed most of B201); (4) per-file client derivation: `ModelsCombined`
  names only `withRelations` / `i18n` (base/unwrapped ran the key selectors over
  every model), `OpaqueKey` asks the tag over every key, `LangLive` is a forward
  search from the queried model instead of the registry's closure. After-edit
  completion: blog `findMany` 872 → ~130 ms, `count`/`select` ~530 → 75–120,
  `update` data 245 → 100; generated 25 tables 590–865 → ~150–230, 50 → ~360,
  200 tables 1.7–2.6 s → ~0.5–1.1 s (a hub of 200 relations retargeted is most
  of what is left). `bench:types` fell with it (`createClient` 174K → 85.5K,
  translated first query 95K → 54K; ceilings reset, the data-references update
  +1.6K for the extra `NoInfer` relation). `deno task bench:editor`
  (`bench/editor.ts`) times the editor on `bench/types.ts`'s schema against the
  built `.d.ts`; the user chose a report, not a gate. `docs/typing.md` "What a
  schema costs" rewritten; annotating the exported client measured −25% at 200
  tables and is the documented tip.

### B200 — an unprepared parameterized statement costs an extra round trip; on `?prepare=false` every query does (landed 2026-10-01)

- **What a user hits:** latency to the database doubles for the statements that
  are not prepared. Decoded on the wire (`net/n5b.ts`, `n5c.ts`): a shape's
  first dispatch and every dispatch past `preparedShapes` send
  `Parse/Describe/Flush`, wait, then `Bind/Execute/Sync` — two round trips;
  prepared, it is one `Bind/Execute`. `docs/deployment.md`'s second pooler
  option is `?prepare=false`, and there **every** parameterized query takes two
  round trips: at 20 ms one way, `findMany` 85 ms instead of ~45, each write
  ~110 ms (`net/n5_turns.ts`). A cold first query is 6 round trips: SCRAM 3, the
  driver's array-type fetch 1, the query 2.
- **Where:** the fork's `connection.js#build`:
  `describeFirst = parameters.length
  && !q.prepared` — it describes to learn
  the server's parameter types and fills only the slots JS inference left at 0.
  The one-pipeline `unnamed()` path (Parse, Describe, Bind, Execute, Sync)
  already exists for parameterless statements.
- **Candidate fix:** the fork: skip `describeFirst` when every parameter
  serializes the same whatever the server type (strings, numbers, booleans,
  `null`, and the types inference already pins), and send the `unnamed()`
  pipeline; describe first only for values whose encoding needs the server's
  type (arrays of unknown element type, objects). cosmo may annotate the values
  it knows the column types of to widen that set. Pins: a fork test counting
  round trips on an unprepared statement; a cosmo step on `?prepare=false`.
- **Repro:** `probe/round9/net/n5_turns.ts` (`LAT=20`, `Q='?prepare=false'`),
  `n5b.ts`, `n5c.ts`, `cold/first.ts`.
- **Landed:** in the fork (v3.8.9), by a different mechanism than the candidate:
  skipping the describe for "values that serialize the same" is wrong for `json`
  parameters (a string would serialize raw instead of `JSON.stringify`ed), so
  the fork keeps the server's described parameter types per pool by statement
  text (1,024, oldest first) and sends a statement whose types are all known —
  pinned by its values or described before — as one pipeline. A reused
  description the server rejects is dropped; outside a transaction
  (ReadyForQuery `I`) the statement, which never ran, is described afresh and
  run again. Found on the way: the prepared-statement retry
  (`transformAssignedExpr`) must drop the description too, or the retry reuses
  the stale types. A shape's first run is still two round trips. Pins: fork
  (turns counted through a proxy: 2 then 1; pinned types 1; a description
  invalidated by `alter … type` re-describes) and e2e "B200" on
  `prepare: false`.

### B201 — go-to-definition, find-references and rename never reach the model (landed 2026-10-01)

- **What a user hits:** "find all references" on a column before dropping it —
  the first step of the migration workflow. `editor/refs_run.ts` on
  `T002Base.label` with six uses in `refs.ts` (`where`, `select`, `orderBy`,
  `data`, a result row's `.label`, a relation filter): references returns only
  the declaration; rename renames only the declaration; go-to-definition from a
  `where`/`select`/`data` key or from the result row's property lands on the
  query literal itself, never on the model.
- **Where:** `editor/links/` isolates it: homomorphic, `as`-remapped and
  `Pick`-shaped mapped types keep TypeScript's link to the declaration; a mapped
  type over an indexed key selector (`[K in ScalarKey<M>]`) loses it, and a
  generic call that infers `Q` from the literal contextualizes the literal by
  itself. cosmo's query inputs and the query signatures do both.
- **Candidate fix:** move the input types' key iteration to the forms that keep
  links (`[K in keyof M as …]`) where the selector filters, and give the query
  parameter a contextual type that carries the model's members (probe whether a
  `NoInfer` member alongside `Q` restores definition through the generic call
  without breaking `Q`'s inference — the reason `Strict` is wrapped in
  `NoInfer`). Pin with a tsserver-driven test (definition from a `where` key
  resolves into the model file). Decide: whether this is worth the type-layer
  churn, measured against B199's budget — the two touch the same signatures and
  should be built together.
- **Repro:** `probe/round9/editor/refs_run.ts`, `editor/links/run.ts`.
- **Landed:** built with B199. The parameter's `NoInfer<Shape>` member gives the
  literal a contextual type that carries the model's members, which restored
  references and rename for `where`, `select`, `orderBy` and `data` keys
  (go-to-definition from them lists the model beside the literal);
  `SelectResult` / `IncludeResult` map over the model's keys with an `as` filter
  instead of the select's keys, so a result row's property reaches the model
  too. Verified with the probe's tsserver driver; the type suite is unchanged.

### B202 — every CLI command loads the TypeScript compiler; every app installs it (landed 2026-10-01)

- **What a user hits:** `cosmo migrate status` in a deploy step, `cosmo seed`
  and the long-running `cosmo relay` all load `typescript.js` (traced with a
  resolve hook, `cold/trace.mjs`): ~280 ms and ~70 MB RSS per command; an idle
  relay sits at 133 MB RSS, about half of it a compiler it never calls. And
  `typescript` (23 MB) is a runtime dependency, so every app's production
  install carries it although no client module imports it.
- **Where:** `src/cli/main.ts` imports `generate` statically, which imports
  `extract.ts`, which imports `typescript` (`extract.ts:6`).
- **Candidate fix:** `generate` (and anything else that needs the compiler)
  loads `extract.ts` with a dynamic `import()`, so only `generate` and
  `migrate`'s post-pull step pay for it. Decide whether `typescript` moves to an
  optional peer dependency (the CLI then names the install when `generate` runs
  without it) or stays a dependency for the git install's simplicity. Pins: a
  test that `migrate status` and `relay` start without loading `typescript`
  (resolve hook or `process.moduleLoadList`).
- **Repro:**
  `node --import ./probe/round9/cold/trace.mjs dist/cli/main.js
  migrate status`.
- **Landed:** `main.ts` loads `generate.ts` with a dynamic `import()` at its two
  call sites; `typescript` stays a dependency (the user's choice). Pin:
  `tests/unit/cli_imports_test.ts` walks the static import graph from `main.ts`
  and asserts neither `typescript` nor `extract.ts` is on it.

### B203 — a transaction's `SET LOCAL` preamble is its own round trip (landed 2026-10-01)

- **What a user hits:** `$transaction(cb, { statementTimeout })` takes 4 round
  trips for one statement (BEGIN, SET LOCAL, the statement, COMMIT) against 3
  without the option (`net/n5_turns.ts`) — 40 ms per transaction at a 20 ms
  one-way latency.
- **Candidate fix:** send the `SET LOCAL`s in the same pipeline as `BEGIN` (the
  driver's `begin` takes an options string; or queue them without awaiting
  before the callback's first statement). Small; build with B200 if the fork
  changes anyway.
- **Repro:** `probe/round9/net/n5_turns.ts`.
- **Landed:** in cosmo, no fork change: the manual form sends `BEGIN` and the
  `SET LOCAL`s as one pipeline, the callback form sends them unawaited so the
  body's first statement queues behind them, and a refused `SET LOCAL`'s error
  replaces the body's `25P02`. Pins: unit (the fake driver's call order), e2e
  "B203" (turns equal with and without the timeouts, both forms; 5 vs 3 before
  the fix).

### B204 — a relay URL without its path is reported as an unreachable relay (landed 2026-10-01)

- **What a user hits:** `subscribe.relay.url: 'ws://relay:7433/'` (no
  `/v1/stream`) fails with "cannot reach the relay … (code 1006) — is
  `cosmo
  relay` running, does subscribe.relay.token match…": every hint but
  the right one.
- **Candidate fix:** the relay answers an upgrade on any other path with a 404
  the client can read, and the client's message names the path when the
  handshake was refused that way (or validates the path at `createClient`, if
  `/v1/stream` is the only one). Pin: a client step with a pathless URL.
- **Repro:** `probe/round9/net/n6_relay_stall.ts` with the URL's path removed.
- **Landed:** a URL with no path (`ws://relay:7433` or `…/`) dials `/v1/stream`
  (`relay.ts#streamUrl`); any other path is kept for proxies, and the
  unreachable-relay message names the stream path. The relay already answered
  other paths with 404. Pins: unit `streamUrl`, and the e2e "B197" client dials
  a bare origin.

## Found building the eighth round (2026-09-30; landed 2026-09-30)

### B194 — a commit before a client's first replication stream starts is never delivered to its live queries (landed 2026-09-30)

- **What a user hits:** a live query's first read and the replication stream
  start together (`live.ts#ensureTransport`: the read does not wait for
  `start()`). A write that commits after the first read's snapshot but before
  the temporary slot is streaming is never delivered, so the live query shows a
  stale result until some later change touches it. A test that subscribes,
  awaits the first `data` and writes hits it every few runs: the suite gates on
  `pg_stat_replication` (`tests/integration/util.ts#untilStreaming`), and
  `docs/testing.md`'s live-query recipe now has to do the same by hand. An app
  that starts a client under load has the same window at boot. Earlier sessions
  recorded it as the temporary slot's at-most-once contract, but on a first
  start nothing was missed yet that a re-read could not recover.
- **Where:** `src/client/live.ts#onSubscribed`: on the first successful
  subscribe (`!this.connected`) it only sets `connected`. A reconnect with a
  temporary slot already calls `markAllStale()`.
- **Candidate fix:** (a) on the first stream start, mark every registration that
  exists by then stale, the way a reconnect does. That is one extra refresh per
  live query registered before the stream came up, and emit suppression hides it
  when nothing changed. Or (b) expose readiness (`client.$live.ready`, or a
  `ready` event per subscription) and document waiting for it. (a) closes the
  window for apps and tests alike; (b) keeps the cost at zero and leaves the
  gate to the caller. Relay mode has the same window (`positionLsn` is its
  gate).
- **Repro:** `tests/integration/setup_api_test.ts`'s recipe step without its
  `untilStreaming` call, run a few times.
- **Landed:** candidate (a), the user's choice, made conditional. The first
  build marked every registration stale at the first start, and the full suite
  showed the cost: three tests that count refreshes or read barriers on a fresh
  client failed at random, because the extra refresh landed inside their windows
  and its LSN-less mark sent replica refreshes to the primary. So
  `LiveEngine#markMissed` takes one snapshot and WAL position on the primary
  when a first stream start did not resume. Every commit in the gap completed
  before that snapshot and precedes that position. A registration whose last
  snapshot covers it (`snapshot.ts#covers`: it sees every transaction the floor
  saw complete) is skipped. Any other gets a floor mark (`Marks#addFloor`):
  count-moving, unkeyable, with the position as its replica barrier, and
  answered by an in-flight refresh whose snapshot covers the floor. On a quiet
  database nothing re-reads. A durable slot that resumes still does nothing, and
  relay mode takes the same path — a first `hello` has no `since`, so the relay
  answers `resumed: false`. `specs/durable-slots.md` "Reconnect semantics" and
  `specs/relay.md` (which said "a first connect never resets") record the
  contract; `docs/testing.md`'s live-query recipe dropped its hand-written
  `streaming()` gate. Pinned by `live_setup_test.ts` "a commit before the first
  stream start still arrives", which forces the window instead of racing it:
  logical slot creation waits out every transaction that holds an xid, so a held
  one keeps the stream down while the first read runs and a write commits. It
  fails without the fix, as does `setup_api_test.ts`'s recipe step now that its
  `untilStreaming` is gone. `untilStreaming` stays in the tests that count
  emissions: a write before the stream arrives through a re-read, not as a
  change.

### B193 — a rest-parameter listener on a live query gets no arguments once a second listener is attached (landed 2026-09-30)

- **What a user hits:** `sub.on('data', (...args) => …)` receives `args` while
  it is the only `data` listener. Once a second listener is added, it is called
  with none: `args` is `[]`, and `const [value] = args` is `undefined`. Found
  while building B190's test (a shared `next(sub, type)` helper). The emitter is
  `tseep`, which compiles each event's dispatch from its listeners' declared
  arity (`fn.length`), and a rest parameter declares none. A single listener is
  called directly with all arguments, which hides it. Node's `EventEmitter`,
  which the type claims (`IEventEmitter`), passes everything.
- **Where:** `src/client/subscription.ts` (`BaseLive extends EventEmitter` from
  `tseep`), and `src/client/stream.ts`'s emitter if it is the same.
- **Candidate fix:** check tseep's options for a no-arity mode first. Failing
  that, override `on` / `addListener` / `once` so a listener with `length === 0`
  is wrapped to receive the full argument list (measure the emit cost), or
  document "declare your parameters" in `docs/live-queries.md`. Pin a
  two-listener `(...args)` case on `data`, `error` and `delta`.
- **Repro:** `tests/integration/setup_api_test.ts` with `next()`'s listener
  written as `(...args) => resolve(args)`.
- **Landed:** tseep has no option for it, but ships a second build,
  `tseep/lib/ee-safe.js`, whose dispatch is a plain loop passing every argument
  to every listener. `subscription.ts` and `stream.ts` import that build.
  Building it found the bigger half: the default build compiles its
  multi-listener dispatch with `eval`, which workerd refuses, so under Workers
  any client emitter with two listeners on one event threw `EvalError` at the
  emit. `tests/workers` now starts a stream mutation against its unreachable
  connection with two listeners on `error` and `finish`, which fails on the old
  build. Pinned on Postgres by `delta_test.ts` (two listeners on `data`,
  `delta`, `error`) and `mutation_test.ts` (`data`, `error`, `finish` on a
  `continueOnError` stream); `setup_api_test.ts`'s `next()` uses `(...args)`
  again. As before, a listener receives the emitted arguments padded with
  `undefined` to five (tseep's inline calling convention): `args[0]` and
  `args[1]` are right, `args.length` is not Node's.

## The user's own test suite, cross-runtime parity, results leaving the process (assessment 2026-09-30, eighth round; landed 2026-09-30)

B176–B185 emptied the list, so this round ran three lenses at what every earlier
round held constant. cosmo's suite tests cosmo, but no round had run the suite a
_user_ writes: `docs/testing.md` was type-checked, never executed, and nothing
had tried a test that fails in the middle. CI runs the example on Node, Deno and
Bun, but never compared what the three return. And every round read values
inside the process; none followed a row out through `JSON.stringify`,
`structuredClone`, `console.log`, an assertion library, or back in from JSON.
One session, no agents. The probes live in the git-excluded `probe/round8/`
until these items land: `app/` is the blog example rewired to the source tree
(scratch database `cosmo_probe_r8_posts`), and `parity/` is a two-table schema
with ~50 column types and their edge values (`cosmo_probe_r8_parity`). Each item
carries its own repro.

1. **The user's own test suite.** `docs/testing.md`'s snippets were concatenated
   into one file and run unchanged under `node --test`, `deno test` and
   `bun test`. Then the failure paths: a test that forgets `$rollback`, a file
   that never disconnects, native `Deno.test` with its sanitizers on (plain,
   manual transaction, callback transaction plus stream, live query, offline
   `toSQL` client), a live-query test on the guide's scratch database, a
   `drop database` right after `$disconnect`, and `node:test` mock timers. Filed
   **B187**, **B188**, **B189** and **B190**.
2. **Cross-runtime parity.** One script ran on Node 26.5, Deno 2.20 and Bun 1.4.
   It read every row of `parity` (NaN, ±Infinity, -0, int8 extremes, 60-digit
   numerics, `infinity` timestamps, empty ranges, IPv6, money, bit strings,
   PostGIS, pgvector, enum arrays), then an aggregate, a `groupBy`, filters with
   `bigint`/`Date`/decimal operands, `toSQL`, a rolled-back `create`, seven
   error paths, `$execute`, a stream and the `$metrics()` shape. The output was
   serialized with a type-tagging printer and diffed. `pull`, `generate`,
   `migrate status`, an unknown command and a refused connection ran on all
   three into separate directories, and their files and output were compared
   byte for byte. **It held.** Every value, error class, `code`, message and
   `cause` class is identical. The CLI's files and output are byte-identical.
   The only differences are owned by the runtime: Bun's
   `line`/`column`/`sourceURL` own properties on errors, Bun's `DNSException`
   for an unknown host, and Node's extra `Error` prototype level on socket
   errors. Nothing was filed from this lens alone. Its edge values surfaced
   **B191**.
3. **Results leaving the process.** Rows went through `JSON.stringify`,
   `structuredClone` and `util.inspect`, and through `node:assert/strict`,
   Deno's `assertEquals` and Bun's `expect`. Offset, cursor and live results
   were serialized, and a JSON-round-tripped row was fed back into `create` and
   `where`. A double `$rollback` in the cleanup printed a server `WARNING`, and
   following it found **B186**, the most serious finding of the round. Also
   filed **B192**. What held: offset and cursor results are plain arrays of
   plain objects. A JSON'd `bytea` fed back is refused by name, not stringified.
   Every other JSON'd value (Date string, decimal string, range, GeoJSON,
   vector, jsonb) writes back and filters correctly. `structuredClone` gives
   plain values (Buffer → Uint8Array, and the microsecond digits dropped, as
   `docs/typing.md` says).

### B186 — a finished transaction's handle still drives its old connection: a second `$rollback`, a late `$commit`, `$execute`, `$savepoint` or a savepoint handle runs inside whichever transaction holds that connection now (landed 2026-09-30)

- **What a user hits:** the manual pattern `docs/transactions.md:248` teaches,
  `try { …; await tx.$commit(); } catch (e) { await tx.$rollback(); throw e; }`.
  When `COMMIT` fails (a deferred FK, a serialization failure), `finish`
  releases the connection and the `catch` runs `$rollback` on it. By then a
  concurrent request may hold that connection in its own transaction. Probed:
  request A's COMMIT fails with `ForeignKeyError`, request B opens a transaction
  on the freed connection and inserts `B-1`, then A's `$rollback` runs. B's
  transaction is silently rolled back (the server logs `25P01` as a WARNING),
  B's next insert `B-2` autocommits, and B's own `$rollback` resolves. The table
  ends up holding `B-2` and not `B-1`, and neither caller saw an error. The same
  goes for every other handle on an ended transaction:
  - a stale `$commit` commits another request's half-done transaction, whose
    later statements then autocommit past its own `$rollback`;
  - `tx.$execute` after `$rollback` runs on the other transaction, so
    `` $execute`commit` `` persists the victim's rows;
  - `$savepoint` after the end plants a savepoint inside the other transaction;
  - a savepoint handle's `rollback()` after `$commit` aborts the other
    transaction (`25P02` on its next statement);
  - a callback-form transaction client that escaped its callback, with
    `` $execute`rollback` ``, rolls back a _callback_ transaction mid-flight.
    That transaction then continues in autocommit and `$transaction` resolves
    with part of its writes persisted.

  B126 made queries built on an ended transaction reject, but only through the
  `QueryPromise` dispatch. `specs/transactions.md:440` calls savepoint handles
  after `$commit`/`$rollback` "dead", and `docs/transactions.md:270` repeats it,
  but nothing enforces it. `$execute` was left out of B126 as "the driver's own
  tagged template".
- **Where:** `src/client/transaction.ts:572` (`finish` releases, but `$commit`,
  `$rollback`, `$savepoint` and the savepoint handles at 586–630 never consult
  `ended`). The root cause is in the fork: a `reserve()`d `sql` keeps executing
  on its connection `c` after `release()` (`../postgres/src/index.js`,
  `reserve`'s `handler`). `begin`'s scoped `sql` does the same after its
  callback settles. Upstream postgres.js shares both.
- **Candidate fix:** both layers.
  1. **The fork (v3.8.8):** a released reservation, and a transaction scope
     after it ends, reject every later query with a coded error (e.g.
     `RESERVATION_RELEASED`) and never touch the connection again. That closes
     it for `$execute`, for the callback form and for any caller of `reserve()`.
  2. **cosmo:** every method on an ended transaction checks `ended` first.
     `$rollback` after the transaction ended is a no-op that resolves, so the
     documented `catch` pattern stays correct after a failed `COMMIT`. `$commit`
     after the end rejects with a `CosmoError` naming how it ended ("…already
     rolled back"). `$savepoint`, a savepoint handle and `$execute` get B126's
     rejection. `$execute` on a transaction client becomes a thin wrapper for
     that check.

  Decide: is a no-op `$rollback` after a failed `COMMIT` right, and is it right
  after a successful one (Prisma's interactive transactions throw there)? Pins:
  the concurrent A/B repro as an e2e step, one step per stale handle, and a fork
  test for the released reservation.
- **Repro:** `probe/round8/parity/commit_fail.ts` (A/B), `dead_tx.ts`,
  `dead_commit.ts`, `dead_misc.ts` (six stale handles).
- **Decided:** `$rollback` on a transaction that already rolled back (a second
  call, or the `catch` after a failed COMMIT) resolves as a no-op; after a
  COMMIT that succeeded it rejects, as Prisma's does. Everything else on an
  ended transaction rejects. Fork release v3.8.8.
- **Landed:** both layers. Fork v3.8.8: `release()` fails the reservation's
  parked queries and every later one with `RESERVATION_RELEASED`, and clears its
  `onclose` before handing the connection back; `begin` fails an ended scope's
  queries with `TRANSACTION_ENDED`, clearing its own `onclose` only if a later
  reservation has not replaced it. cosmo: the manual form keeps its first
  `$commit` / `$rollback` promise; a later call waits on it and applies the rule
  (`dead()`), `$savepoint` and the savepoint handles check it, and the scope is
  marked `closing` the moment `$commit` is called, so a query awaited during the
  COMMIT is refused rather than pipelined behind it (`endedAs`). `$execute` on a
  transaction client (both forms) is a Proxy over the driver's `sql` that checks
  before the call and before `unsafe` / `file`. A no-op `$rollback` is not
  counted as a second failed transaction. Pinned in
  `tests/integration/stale_tx_test.ts` on a one-connection pool, so the victim
  transaction is always on the stale handle's connection: the failed-COMMIT A/B
  repro, and one step per stale handle, each asserting that the victim committed
  and that no `25P01` notice reached the connection. All seven steps fail
  without the fix. Fork tests: a released reservation, an escaped scope, a
  failed scope.

### B187 — a server `NOTICE` or `WARNING` is printed to the application's stdout as a raw multi-line object by every client cosmo builds (landed 2026-09-30)

- **What a user hits:** `drop database if exists`, `create table if not exists`,
  a trigger's `RAISE NOTICE`, or a `ROLLBACK` outside a transaction makes the
  app print, on stdout, a nine-line object literal
  (`{ severity_local: 'NOTICE', …, file: 'dbcommands.c', line: '1710', routine:
  'dropdb' }`).
  The testing guide's own `scratchDatabase` prints one on every first run. In a
  server that writes JSON lines to stdout, it breaks the log stream.
  `createClient` offers no way to route or silence it short of building the
  driver instance by hand. The CLI does not have this problem: `migrate`
  silences notices and `subscription-setup` prints them as one
  `cosmo subscription-setup: server NOTICE: …` line.
- **Where:** `src/client/mod.ts:352` builds `postgres(target, …)` without
  `onnotice`. The fork's default is `console.log(parseError(x))`
  (`../postgres/src/connection.js:1007`).
- **Candidate fix:** `createClient({ onNotice?: (notice) => void })`, applied to
  every pool cosmo builds (primary and replicas). Decide the default: (a) one
  line on stderr, `cosmo: server NOTICE: <message>`, matching
  `subscription-setup`; (b) silent, with a count in `$metrics()`; (c) delivered
  through `onQuery`/the observability hook. (a) is the smallest change that
  stops raw objects reaching stdout. Also document it in
  `docs/observability.md`.
- **Repro:** `probe/round8/app/tests/posts.test.ts` (first run prints the
  `dropdb` notice), `probe/round8/parity/dead_tx.ts` (`25P01` WARNING).
- **Decided:** (a), one stderr line by default, plus `onNotice`.
- **Landed:** `createClient({ onNotice?: (notice: ServerNotice) => void })`,
  applied to every pool cosmo builds from a URL; the default prints
  `cosmo: server <SEVERITY>: <message>` through `console.error` (runtime-free,
  so workerd logs it too). `ServerNotice` is exported. A caller's instance keeps
  its own `onnotice`. Pinned in `tests/integration/shutdown_test.ts`: the
  default line with nothing on stdout, a hook receiving a NOTICE and a `25P01`
  WARNING by field, `() => {}` silent, a non-function refused.

### B188 — `$disconnect()` with a manual transaction still open waits forever, silently (landed 2026-09-30)

- **What a user hits:** a test that fails before its `$rollback` (no `finally`),
  or an app whose shutdown races a leaked manual transaction, calls
  `$disconnect()` and never returns. It waited 25 s, then was killed, on Node,
  Deno and Bun alike. Nothing is printed. `node --test` has no per-file timeout
  by default, so a whole CI job hangs until the job's own limit.
  `specs/client-lifecycle.md:167` pins the wait ("`end()` waits for the
  transaction's connection (or the timeout)"), and `docs/testing.md` warns about
  it. But the default is unbounded, and the hang says nothing about its cause.
  With `$disconnect({ timeout: 1000 })` it returns after 1 s, and the leaked
  `tx` then fails with the driver's raw `CONNECTION_DESTROYED`.
- **Where:** `src/client/mod.ts` (`$disconnect` → `sql.end({ timeout })`). cosmo
  knows its open manual transactions: each one is a `reserve()` in
  `transaction.ts#manualTransaction`.
- **Candidate fix:** track open manual transactions on the client (a counter
  plus where each was opened, captured only when cheap). Decide among: (a) after
  a few seconds of waiting, print one stderr line: "`$disconnect` is waiting for
  N manual transaction(s) that were never committed or rolled back, opened at
  …"; (b) roll back cosmo's own idle manual transactions on `$disconnect`
  (in-flight statements are still waited for), so only a statement that is
  actually running holds shutdown; (c) a finite default `timeout`. (a) changes
  no semantics; (b) makes the guide's hang impossible.
- **Repro:** `probe/round8/app/tests/leak_tx.ts`, `leak_tx_timeout.ts`.
- **Decided:** (a): the wait is unchanged, and it is reported.
- **Landed:** the client keeps a set of its open manual transactions, each as an
  `Error` captured (`Error.captureStackTrace` above `$transaction`) before the
  first await, so its stack starts at the caller. V8 formats it only if it is
  read. `$disconnect` starts a `DISCONNECT_REPORT_MS` (3 s) timer when it owns
  the primary pool, and on firing prints one stderr line with the count and up
  to three frames per transaction; the timer is cleared when the pools end.
  Building the pin found a fork bug: a reservation released after `end()` began
  went back to `open` as an idle connection, and nothing ever settled its
  deferred `end()` (upstream too: a hang). With B189's unref it became an early
  exit instead. The fork's `release()` now closes the connection when the pool
  is ending (`connection.release()`).

### B189 — a client that is never `$disconnect`ed keeps the process alive indefinitely (landed 2026-09-30)

- **What a user hits:** a script or a test file that queries and then returns
  from its top level never exits (on Node, Deno and Bun: still alive at 25 s).
  The pool's idle connections hold the event loop, and the driver's
  `idle_timeout` defaults to never. This is the classic "the test runner did not
  exit" report. The spec's answer is `$disconnect`
  (`specs/client-lifecycle.md`), but nothing tells the user which handle is
  still open.
- **Where:** `src/client/mod.ts:352` (no `idle_timeout`). In the fork, the
  sockets stay `ref`'d while idle.
- **Candidate fix:** decide whether an idle pool should keep a process alive.
  (a) The fork `unref()`s a connection's socket while it sits idle in the pool
  and `ref()`s it when a query is queued, so a finished script exits and a
  server (which has its own listener) is unaffected. A live query's replication
  stream stays ref'd on purpose. Check `unref` under Deno's and Bun's
  `node:net`. (b) A default `idle_timeout` for pools cosmo builds (the process
  exits that many seconds late, and reconnects cost a handshake). (c) Leave it
  and say so in `docs/testing.md`. (a) is the only one that gives an exit with
  no delay.
- **Repro:** `probe/round8/app/tests/no_disconnect.ts`.
- **Decided:** (a), the fork unrefs idle sockets.
- **Landed:** fork v3.8.8. `move()` unrefs a connection's socket when it enters
  `open` and refs it on any other queue; the idle and lifetime timers are
  unref'd. The LISTEN pool is built with an internal `ref_idle: true`, since a
  listener idles by design. `end()` refs every connection first, and `move()`
  never unrefs while the pool is ending: `end()` resolves on the sockets' close,
  which an unref'd socket lets the process exit before. Checked on Node, Deno
  and Bun through the npm path cosmo uses; the Deno build's polyfill socket has
  no ref/unref and is unchanged. Pinned by fork tests (a child script that never
  calls `end()` exits fast; a LISTEN script stays until notified; `end()`
  settles for a reservation released after it began), and by `shutdown_test`'s
  child script, which queries, runs a manual and a callback transaction, and
  returns.

### B190 — the testing guide's scratch database cannot run the live-query test the guide describes, and nothing programmatic can prepare it (landed 2026-09-30)

- **What a user hits:** `docs/testing.md:166` says a live-query test "runs
  against the suite's database, commits its writes, and awaits the emission".
  The suite's database comes from `migrate({ url })`, which by contract skips
  the publication reconcile (`specs/migrations.md:339`: "one whose app uses live
  queries runs `cosmo subscription-setup` after it"). So the first `subscribe`
  emits `error` ("publication "cosmo" does not exist"), and the test must shell
  out to the CLI. Worse, a test that writes through the _same_ client still
  passes: its self-write refresh (`specs/subscription-selfwrite.md`) emits
  `data` regardless, so the missing publication goes unnoticed until another
  writer's change is missed. With the publication in place every emission still
  waits for the default 1000 ms throttle. `subscribe: { throttle: 0 }` brings it
  to ~25 ms, and the guide doesn't mention it.
- **Where:** `src/cli/migrate/api.ts` (no publication step), `src/migrate.ts`
  (exports), `docs/testing.md`.
- **Candidate fix:** export a programmatic
  `subscriptionSetup({ url,
  publication?, metadata })` from `cosmo/migrate`
  (the CLI command's body as a function, like `migrate` is). Alternatively, a
  `migrate({ url, publication,
  metadata })` option that runs the reconcile.
  Then give the guide a live-query section that actually runs: a scratch
  database with the publication, a client with `throttle: 0`, a write from a
  _second_ client, and an awaited emission. Add it to the docs' executed checks
  if one exists by then.
- **Repro:** `probe/round8/app/tests/live.ts` (before and after
  `cosmo subscription-setup`), `live_drop.ts` (`throttle: 0`).
- **Decided:** export `subscriptionSetup` from `cosmo/migrate`.
- **Landed:**
  `subscriptionSetup({ url, metadata, publication?,
  replicaIdentityFull?, tenantKey?, log? })`
  in `src/cli/migrate/api.ts`, over the CLI's body, which now takes the artifact
  value (`metadata`) beside a path and installs its SIGINT/SIGTERM guard only
  when `signals: true` (the CLI's two call sites pass it). Options are checked
  before connecting, and every refusal is a `MigrationError` (a driver error as
  `cause`). `docs/testing.md` has a "Live queries" section: `subscriptionSetup`,
  a reader with `throttle: 0`, a write through the suite's other client, and a
  wait for the replication stream before the write.
  `tests/integration/setup_api_test.ts` runs that recipe end to end. Building it
  found two things, filed as B193 (a rest-parameter listener gets no arguments
  once a second listener is on the same event) and B194 (a commit before the
  first stream starts is never delivered, so the guide's recipe has to poll
  `pg_stat_replication`).

### B191 — dates JavaScript holds but cosmo cannot move: BC and year 0 are refused on write and read as Invalid Date; five-digit years read in the host's zone, as Invalid Date, or refuse to write (landed 2026-09-30)

- **What a user hits:** JavaScript's `Date` spans ±271,821 years. B148 decided
  "BC and out-of-range dates stay Invalid" on the premise that BC is outside
  JavaScript's range, which it isn't. Probed with
  `new Date('-000043-03-15T12:00:00Z')` (44 BC):
  - `date`/`timestamp` writes send the malformed text `"0-43-03-15"` and fail
    with `DataError 22007`;
  - `timestamptz` sends `-000043-…Z` and fails with `22009`;
  - year 0 fails with `22008`;
  - a stored `0001-01-01 BC` reads as an Invalid Date.

  Past 9999:
  - `+012345-06-01` writes to `date` and reads back as `+012345-05-31T18:00Z` on
    a UTC+6 host (UTC midnight under `TZ=UTC`, 07:00 under
    `America/Los_Angeles`). The decoder falls back to a host-zone parse, a
    silently wrong value that the four-digit path never produces;
  - the same year in `timestamp` reads as an Invalid Date;
  - in `timestamptz` it refuses to write (`22009`).

  Years 1–9999, `infinity` and dates beyond JavaScript's range behave as
  specified.
- **Where:** the B146/B148 decode and bind sites: `src/client/decode.ts` (`utc`,
  the date parsers) and the bind renderer (`exactIso`, `src/client/intake.ts`).
- **Candidate fix:** extend both sides to JavaScript's whole range. Decode the
  `BC` suffix (year `1 − y`) and years of five or more digits through `utc`.
  Render years ≤ 0 as `YYYY-MM-DD[ HH:MM:SS…] BC`, and years > 9999 unpadded
  without the ISO `+`. Postgres parses both. Revisit B148's line in
  `specs/scalars.md`: only what lies outside JavaScript's range stays Invalid.
  Pins: a round-trip over 44 BC, year 1, 9999, 10000 and 12345 across `date`,
  `timestamp` and `timestamptz`, in two host zones. Value: low for most apps,
  but the `date` shift is a wrong value, not a refusal.
- **Repro:** `probe/round8/parity/bc.ts` (`D=<ISO> node bc.ts`, `TZ=` to vary
  the zone), and `out.node.json` for the reads.
- **Landed:** decode: a `wide()` slow path after `stamp` / `dayText`, one regex
  for `Y{4,}-MM-DD[ T]HH:MM:SS[.f][±HH[:MM[:SS]]|Z][ BC]` per family (a day has
  no time, a naive timestamp no offset, a zoned one needs one), with
  microseconds carried. `utc()` sets a year below 0 with `setUTCFullYear`
  (`Date.UTC`'s 0–99 remapping made the +400-year trick wrong below -300).
  `dayText` no longer falls back to the host-zone `new Date(raw)`, the source of
  the five-digit `date` shift. The bare date family tells a day by its missing
  colon. Bind: `dayOf()` renders a year below 1 as `YYYY-MM-DD … BC` and one
  past 9999 unpadded; `exactIso` switches to that form outside 1–9999
  (`0044-03-15T12:00:00.123Z BC`, which Postgres parses). The Invalid Date
  refusals now say "past JavaScript's range". Pinned: unit reads and binds on
  every family, in lists and ranges; `naive_ts_test` round-trips 44 BC and
  +12345 through a create, a native and a JSON read and a filter (and a BC
  `timestamptz` with microseconds), under UTC, New York and Dhaka.

### B192 — the microsecond carrier is an enumerable own property: every logged timestamp prints cosmo's internals, and `node:assert/strict` fails against a `Date` the test built (landed 2026-09-30)

- **What a user hits:** a `timestamptz` read with sub-millisecond digits (every
  `default now()` column) logs as
  `2026-01-02T01:04:05.123Z { Symbol(cosmo.micros): { digits: '456', time: … } }`
  in `console.log`/`util.inspect` on all three runtimes.
  `assert.deepStrictEqual` from `node:assert/strict` (the module the testing
  guide imports) fails `row.createdAt` against
  `new Date(row.createdAt.getTime())` and against any fixture `Date`, and the
  diff shows `Symbol(cosmo.micros)`. Deno's `assertEquals` and Bun's
  `expect().toEqual`/`toStrictEqual` pass. Two reads of one row compare equal.
  `docs/typing.md:167` mentions the assertion behavior; `docs/testing.md`
  doesn't.
- **Where:** `src/client/decode.ts:31–45` (`carry`: a plain symbol-keyed
  property, chosen because `defineProperty` cost ~0.5 µs a value).
- **Candidate fix:** keep the digits in a module-level `WeakMap<Date, Micros>`,
  with the bind site looking the `Date` up and the existing `time` check
  guarding `setTime`. There is then no property on the value at all: clean
  `inspect` output, `deepStrictEqual` passes, and `structuredClone` still drops
  the digits. Measure with `bench/decode_bench.ts` against the property. If a
  `WeakMap.set` costs about what `defineProperty` did, compare it with a
  non-enumerable property (which `deepStrictEqual` and `inspect` both skip).
  Failing both, one paragraph in `docs/testing.md`.
- **Repro:** `probe/round8/parity/eq.ts` (Node, Deno and Bun),
  `probe/round8/parity/leave.ts` (`inspect(row)`).
- **Landed:** measured first. On Node/Deno/Bun respectively, the symbol property
  cost 91/110/51 ns a value (Date alone 86/87/32), a `WeakMap` entry 480/571/157
  and `defineProperty` 342/590/139. A private field, stamped onto the `Date` by
  a base class whose constructor returns its argument, cost 94/97/54, the same
  as the property. It is not a property at all, so `inspect`, `deepStrictEqual`,
  `assertEquals` and `toEqual` never see it, and `structuredClone` drops it.
  `bench/decode_bench.ts` is unchanged within noise (bare 305 vs 309 ns,
  include-1 9.3 vs 9.1 µs). The `docs/typing.md` paragraph is rewritten. Pinned
  by a unit test: no own property or symbol, `inspect` shows no internals,
  `deepStrictEqual` against a built `Date` passes, and `structuredClone` drops
  the digits while `copyShared` keeps them.

## The suite on a loaded runner, again (found gating B176–B184, 2026-09-30; landed 2026-09-30)

### B185 — two `suppress_test` steps assume the stream beats the refresh under load (landed 2026-09-30)

- **What happened:** the full `pnpm test` run gating B176–B184 (Node 26, after a
  14-minute Deno coverage run on the same machine) failed two steps of
  `suppress_test.ts`. "a non-settled emit makes the next refresh unconditional"
  failed on "mid-burst emit is non-settled", and "riders and leaders suppress
  independently" on "tier-2 pair shared one statement (got 2)". The file then
  passed 3/3 on its own on Node, and it passed in every Deno run.
- **Why (read, not yet forced):** the first step clears `slowUntil` as soon as
  the no-op write commits. The emit is non-settled only if that write's mark
  reaches the engine while the refresh is still in the resolver, so a slow
  stream lets the refresh finish first. This is B151's `live_test` throttle
  shape. The second likely assumes the tier-2 pair's marks land in one refresh
  window.
- **Candidate fix:** as B151: hold the refresh until the engine has placed the
  mark (poll `$metrics().live.marks`, or a `statementGate`) instead of releasing
  it on a wall-clock condition. Prove it by forcing the slow interleaving (a
  sleep before the mark is placed) and watching the old test fail the way this
  run did.
- **Landed:** one race, not two. The gating run's log (`node.out`) showed the
  settled-marker step failing after 62 ms, which means the resolver never slept.
  That step's cleanup sits at its end, so the failure left its `users`
  subscription live. The tier-2 step's email update then refreshed that
  subscription as well: the second statement was the leftover's, not a broken
  share. Forcing reproduced both messages exactly: every `markStale` was
  deferred 700 ms behind a temporary env switch in `live.ts` (never committed).
  The step now holds the resolver on a gate instead of a `slowUntil` clock. It
  waits until the burst refresh enters the resolver, places the no-op write,
  waits until `$metrics().live.marks` moves, and only then releases the refresh,
  so the emit is non-settled whatever the stream's speed. The whole step's body
  sits in a `try`/`finally` that releases the gate, clears the resolver
  switches, destroys the subscription and restores the name, so a failure there
  no longer leaks into later steps. Forced: the old test fails both steps and
  the new one passes, on Node and on Deno. Unforced: 3/3 on each.

## cosmo's own processes killed or run twice, the numbers cosmo reports (assessment 2026-09-30, seventh round; landed 2026-09-30)

B169–B175 emptied the list, so this round ran two lenses at what every earlier
round held constant. Earlier rounds killed the server (B110, the fourth round's
lifecycle lens) and the app's connections, but never cosmo's own processes: no
`migrate` was interrupted, and no two deploy steps ran at once, though "one
migrator per instance" is how many apps deploy. And `$metrics()` and `onQuery`
had been pinned for what they count, but never compared with what the driver
actually sent or with where time actually went. A third lens, the client
process's timezone and locale, was dropped after a read: B107 and the third
round's `TZ=` runs already cover it, and the matcher narrows on equality only,
so a non-C collation cannot reorder what it decides. One session, no agents. The
probes live in the git-excluded `probe/round7/` until these items land. The
scratch databases on 5433 are `cosmo_probe_r7_mig` (a 3M-row `widgets`),
`cosmo_probe_r7_sub` (the blog schema, published as `cosmo`) and
`cosmo_probe_r7_cic`. Each item carries its own repro.

1. **cosmo's own processes, killed or doubled.** `cosmo migrate` run twice at
   once (0.2 s apart) over transactional files; killed with SIGKILL during a
   no-transaction `CREATE INDEX CONCURRENTLY IF NOT EXISTS`; interrupted with
   SIGINT during a table rewrite; its pull hand-off failing after the files
   applied (a read-only source tree). Four `cosmo subscription-setup` processes
   at once on a database with no publication, three rounds. The tenant-key
   provisioning timed against a concurrent write. Filed **B176**, **B177**,
   **B178**, **B179**, **B180** and **B184**.
2. **The numbers cosmo reports.** A client over a driver instance whose `debug`
   callback records every query sent, with `onQuery` and `$metrics()` diffed per
   step: creates (plain, nested, failing), reads, a Custom resolver, i18n,
   `count`/`aggregate`, streams (walked and broken off), aborted and cancelled
   reads, the three `$transaction` forms (committing, throwing, failing in a
   statement, failing at COMMIT on a deferred FK), `$raw`, `$verify`, and three
   live queries under 20 writes. Then `durationMs` on a pool of one, and the
   fields each constraint error names. Filed **B181**, **B182** and **B183**.

What holds: every statement cosmo sends is one `statements.count`, one hook
event and, when it fails, one `errors` (a cancel included); a stream walk is one
event whether walked or broken off; an abort before dispatch sends and counts
nothing. `transactions.count` counts every form. The live counters match the
traffic: 20 transactions, 40 marks for the two affected queries, 4 refreshes, 4
statements sent, the unaffected include never refreshed. A COMMIT failure
(deferred FK) reaches every form as the mapped `ForeignKeyError`. Concurrent
`migrate` never double-applies a transactional file: the loser rolls back. The
ledger survives a SIGKILL. Every constraint error names its model, table and
constraint; an expression unique reports `lower(email)` with no props, which is
honest.

Seen and not filed: `$verify()` sends five catalog statements that neither
`statements` nor the hook sees; it is not a model statement, and counting it
would make a readiness probe look like traffic. BEGIN/COMMIT are not counted
(the spec says statements are cosmo's). A caller-supplied driver instance keeps
the process alive after `$disconnect()` (documented).

Not covered, for a later round: a SIGKILL of `cosmo relay` mid-fan-out (the
relay HA lens covered failover, not a torn frame), `cosmo seed` interrupted, and
`pull --split` leaving files for dropped tables behind. Also the earlier rounds'
lists.

### Decisions (2026-09-30)

The user chose B178, B181 and B184 and delegated the rest; every contract below
is settled, so the build needs no further questions. One branch, one pass, in
this order (later items reuse earlier helpers):

1. **Fork v3.8.7** (for B181), in `../postgres`: each query records `startedAt`
   (`performance.now()` when it becomes the active query on its connection,
   which for a pipelined query is when the one ahead of it completes, not when
   its bytes were written), and `sql.stats()` returns
   `{ max, open, busy, idle, waiting }` from the pool queues (`waiting` = the
   `queries` queue: dispatched, no connection yet). Tests in the fork, tag,
   push, pin `#v3.8.7`. Pushing the fork is outward-facing: the user OK'd
   v3.8.6's push; confirm again before pushing v3.8.7.
2. **B178 + B180 + B179**, the CLI's process safety, sharing one helper module
   (`src/cli/lock.ts` or similar):
   - **B178:** `migrate`, `migrate baseline` and `migrate --repair` take
     `pg_advisory_lock(<const>, hashtext(<ledger's qualified name>))` on their
     one session right after connect, before reading the ledger. The two-key
     form, with a fixed first key for cosmo, keeps it clear of an app's own
     one-key locks. Try `pg_try_advisory_lock` first; when it fails, print
     `cosmo migrate: waiting for another migrate run (pid <n>)` (the pid comes
     from `pg_locks`) and then block, with no timeout (Ctrl-C works, per B179).
     Released at `sql.end()`. `migrate status` takes no lock. The ledger PK
     guard stays as a backstop. `specs/migrations.md`'s "Races" row and step 7
     are rewritten: the lock serializes runners, so the loser applies nothing
     and exits 0. A transaction-mode pooler cannot hold a session lock: the docs
     say `migrate` needs a direct or session-mode connection (it already needs
     one session for no-transaction files).
   - **B180:** `subscription-setup` reserves one connection (`sql.reserve()`)
     and holds
     `pg_advisory_lock(<const>, hashtext('publication:' ||
     <name>))` on it
     for the whole command. Every reconcile statement and B184's index build run
     on that reserved connection. Losers wait, then find the publication up to
     date and exit 0. No `42710` retry path. `migrate`'s hand-off goes through
     the same function, so it takes the same lock.
   - **B179:** `migrate` and `subscription-setup` install SIGINT/SIGTERM
     handlers while they hold a session, reusing `src/runtime/env.ts`'s signal
     helper. On the first signal they cancel the in-flight statement through the
     driver, wait up to 5 s for the settle, print what happened
     (`cancelled <file> statement <n>; rolled back, the file stays pending`, or
     for a no-transaction file which statements stayed applied), end the session
     and exit 130. A second signal exits at once. On a server reporting
     `server_version_num` ≥ 140000, the `migrate` and `subscription-setup`
     sessions also `SET client_connection_check_interval
     = '1s'`, so a
     SIGKILLed CLI's backend aborts within a second; on 13 it is skipped. `seed`
     is out of scope: its statements are the user's module's, through a client
     the module can disconnect.
3. **B176 + B184**, sharing one invalid-index helper (`src/cli/indexes.ts`):
   - **B176:** for each **no-transaction** file, `migrate` reads the invalid
     indexes (`pg_index` where `NOT indisvalid`, with schema and name) before
     and after the file. (a) Before: an invalid index whose name appears as an
     identifier in the file's statement text fails the file without running it:
     `<file>: index <schema.name> is INVALID (left by an earlier
     failed or interrupted build); IF NOT EXISTS would skip it — run DROP
     INDEX CONCURRENTLY <schema.name>; then re-run`.
     This catches the re-run case, where the leftover existed before the file.
     (b) After, on success or failure: any invalid index not in the before-set
     fails the file, with no ledger row and the same drop instruction appended
     to the statement error. (c) At the start of every `migrate` run, any other
     invalid index is one warning line and does not fail the run. Transactional
     files skip the check (a failed build there rolls back whole).
     `docs/migrations.md` keeps `IF NOT EXISTS` in the example and adds that
     cosmo refuses an invalid leftover and says how to clear it.
   - **B184:** the tenant-key index is `CREATE UNIQUE INDEX CONCURRENTLY` on
     B180's reserved connection, outside any transaction, then
     `REPLICA
     IDENTITY USING INDEX`. After the build, the helper checks
     validity: an invalid build is `DROP INDEX CONCURRENTLY`'d, that table is
     reported failed with Postgres's message (a duplicate `(pk…, key)` cannot
     happen, but a cancel or deadlock can), the remaining tables continue, and
     the command exits 1 at the end. An existing `<table>_cosmo_ri` that is
     INVALID (a killed earlier run) is dropped and rebuilt, not reused: today
     `tenantKeySkip` would pass it to `REPLICA IDENTITY USING INDEX`, which
     rejects it. The spec and `docs/live-queries.md` say the build no longer
     blocks writes.
4. **B177:** `afterMigrate` is split. The publication reconcile becomes a
   database step that runs on **every** `migrate` run whose project names a
   publication, whether or not a file applied, before the pull. It runs
   regardless of `--no-pull` and of `models.base`, and needs only the metadata
   artifact (when it is missing, the existing B137 line). A failure is printed
   and does not change the exit code, as today. `--no-pull` keeps skipping only
   pull + `generate --check`, and its help says so ("the publication reconcile
   still runs"). There is no new flag: a role that cannot alter the publication
   gets the printed failure. `applyMigrations` / `cosmo/migrate` stays
   migrations-only; `docs/migrations.md` ("Programmatic API") says a caller
   whose app uses live queries runs `cosmo
   subscription-setup` after it. A
   re-run after a dead hand-off now repairs the publication (pin it with the
   read-only-tree repro).
5. **B182:** `$metrics().transactions` gains `failed` (attempts that did not
   commit, for any reason: body throw, statement error, COMMIT error, cancel)
   and `commitErrors` (the subset raised by COMMIT itself, the ones no statement
   event saw). No new hook: `QueryEvent.model` is a required model key, and a
   COMMIT has none. `docs/observability.md` says COMMIT failures reach the
   caller's `$transaction` rejection and these two counters, not `onQuery`.
6. **B181** (client half, on fork v3.8.7): `QueryEvent.durationMs` becomes
   settle − `startedAt` (time on the connection); a new `queuedMs` is
   `startedAt` − dispatch. `statements.totalMs` sums `durationMs`, and a new
   `statements.queuedMs` sums the waits. `$metrics().pool` is
   `{ max, open, busy, idle, waiting }` for the primary, and each `replicas[i]`
   entry gains the same `pool`. A caller-supplied `Sql` reports its own pool (it
   is the fork's instance). A statement that never started (aborted in the
   queue) reports `durationMs` 0 and all of its time as `queuedMs`. Spec:
   `specs/observability.md` table and the "under the concurrency cap" note; the
   guide's `durationMs > 200` example stays meaningful.
7. **B183:** in the compiler's `$raw` wrap, a `42703` maps to a plain
   `CosmoError` (the `cause` keeps the driver error):
   `cosmo: post.$raw: the
   source yields no column "meta", which the query reads — select it (or
   select *), or narrow the query with select; if the table itself lost the
   column, that is drift ($verify() tells)`.
   `$sql` fragments elsewhere keep the drift mapping, since there a missing
   column really is ambiguous. `specs/raw-sql.md` "Edge cases" names the error.

Out of scope for this pass, noted where they belong: `seed` signal handling
(B179 above); `$verify()` staying uncounted (the section's "Seen and not
filed"). After the build: `CHANGELOG.md` Unreleased gets B176–B184, with an
upgrading note for B181 (`durationMs` no longer includes the pool wait) and B178
(a concurrent `migrate` now waits and exits 0 instead of failing). Then v0.14.0
ships everything unreleased (release ritual in `plans/implementation-state.md`);
drop `probe/round7/` and the `cosmo_probe_r7_*` databases.

### B176 — the documented idempotent `CREATE INDEX CONCURRENTLY IF NOT EXISTS` records an invalid index as applied, exit 0 (landed 2026-09-30)

- **What a user hits:** `docs/migrations.md` ("Statements that refuse a
  transaction") shows `CREATE INDEX CONCURRENTLY IF NOT EXISTS` and says to
  write no-transaction statements idempotently. A concurrent build that fails
  leaves an INVALID index behind (Postgres documents this), and the re-run's
  `IF NOT EXISTS` skips it. No kill is needed:

  ```text
  -- cosmo: no-transaction
  CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS accounts_email_key ON accounts (email);
  ```

  on a table holding a duplicate fails with "could not create unique index …
  nothing recorded; the file stays pending". The operator deletes the duplicate
  and re-runs: `applied 20260101000001_uniq.sql`, exit 0. The index is
  `indisvalid = f, indisready = f`: an `INSERT` of a second `b@x` succeeds and
  `email = 'b@x'` plans a seq scan. The same with a SIGKILL during a 3M-row
  build: the re-run recorded the file, exit 0, index invalid. Without
  `IF NOT EXISTS` the re-run fails with "relation already exists", which does
  not say the index is invalid or how to clear it.
- **Where:** `src/cli/migrate/mod.ts` `applyFile` (a no-transaction file is
  recorded after its last statement returns); `docs/migrations.md:85–96`.
- **Candidate fix:** after every no-transaction file, before the ledger row,
  read `pg_index` for invalid indexes in the database; any found fails the file
  (nothing recorded) with the index names and the fix
  (`DROP INDEX CONCURRENTLY <name>;` then re-run). The same check at the start
  of every `migrate` names leftovers from a run that died. The failure message
  of a CIC names the invalid index it left. The guide's example says why
  `IF NOT EXISTS` alone is not enough. Repro: `probe/round7/m4`, `m2`.
- **Built 2026-09-30.** `src/cli/indexes.ts` reads the invalid plain indexes
  (`NOT indisvalid`, `relkind = 'i'`), leaving out an index another backend is
  building right now (`pg_stat_progress_create_index`) and a partitioned table's
  index (invalid until its partitions attach — a legitimate state). `migrate`'s
  `applyFile`, for a no-transaction file: (a) an invalid index whose name the
  file's statements mention (`split.ts#identifiers`: bare words folded, quoted
  ones as written, comments and literals skipped) refuses the file unrun,
  **unless the file drops or rebuilds it itself** (a `DROP INDEX` / `REINDEX`
  naming it) — a refinement of the decision found while writing the test: the
  file the message tells the user to write would otherwise be refused forever;
  (b) after the file, an invalid index not in the before-set (compared by oid,
  so a dropped-and-recreated name counts) fails it with no ledger row, and on a
  statement failure is appended to the error; (c) any other invalid index is one
  `warning:` line at the start of every run, `--dry-run` included. Pinned in
  `process_test.ts` (duplicate under `UNIQUE`, the refused re-run, the
  drop-and-build file, a file that invalidates an index by `UPDATE pg_index`,
  the warning, a transactional file skipping the check, and a signal mid-build),
  `split_test.ts` for `identifiers`.

### B177 — `migrate`'s publication reconcile runs only on the happy path: a failed or skipped hand-off leaves a recreated table out of the publication, and the re-run says "nothing to apply" (landed 2026-09-30)

- **What a user hits:** a migration that drops and recreates `comments` (copy,
  drop, rename) applies; the pull hand-off then fails on `EACCES` (a deploy
  image with a read-only source tree), exit 1. `comments` is no longer in
  publication `cosmo`. The operator re-runs:
  `cosmo migrate: nothing to
  apply`, exit 0, and the publication stays
  `authors posts posts_i18n`. Every live query already open on comments receives
  nothing, with no error (`docs/live-queries.md:49–54` says so of the gap, and
  that `migrate` closes it). The reconcile is also skipped by `--no-pull` (whose
  help says only "skip the pull + generate --check hand-off"), by a config with
  no `models.base` (`afterMigrate` returns before it), by a missing artifact, by
  a SIGKILL between the last file and the hand-off, and by `applyMigrations`
  (`cosmo/migrate`), which has no hand-off at all.
- **Where:** `src/cli/main.ts:615–660` (`afterMigrate`: pull first, the
  reconcile after it, early returns before it); `src/cli/migrate/mod.ts:336–340`
  (only when `applied.length > 0`); `specs/migrations.md` step 8.
- **Candidate fix:** the reconcile is a database step, not a pull step: run it
  first, independent of `--no-pull` and of `models.base`, and on every `migrate`
  run, not only when a file applied, so a re-run repairs what a dead one left.
  It is idempotent and cheap ("up to date" costs one catalog read).
  `--no-pull`'s help names what it skips. `applyMigrations` either gains the
  same option or its doc says to call `subscription-setup` after it. Repro:
  `probe/round7/proj` (blog copy, `chmod -w src/* src`).
- **Built 2026-09-30.** `main.ts`'s `afterMigrate` became `HandOff` with two
  steps: `reconcile()` runs after every run that got through its files (not a
  dry run, not a repair) whether or not a file applied, before and regardless of
  the pull, `--no-pull` and `models.base`; `pull()` keeps the pull + check.
  `migrate()` calls `afterRun` then `afterApply`. The B137 missing-artifact line
  is printed once across both. `--no-pull`'s help says the reconcile still runs;
  `cosmo/migrate` stays migrations-only and its docs say to run
  `subscription-setup` after it. Pinned in `migrate_test.ts` "every run
  reconciles the publication, before the pull (B177)": a re-run with nothing to
  apply and `--no-pull` repairs a table dropped from the publication, the same
  without a base file, a dry run changes nothing, and a pull that fails on an
  unwritable base path (the read-only-tree repro) no longer takes the reconcile
  with it.

### B178 — two `migrate` runs at once: the loser reports a catalog error and "the file stays pending", not "another runner applied" (landed 2026-09-30)

- **What a user hits:** two `cosmo migrate` 0.2 s apart on a fresh database,
  first file `CREATE TABLE widgets …`. The winner applies both files. The loser
  prints:

  ```text
  cosmo migrate: 20260101000000_create.sql statement 1 (line 1): duplicate key value violates unique constraint "pg_type_typname_nsp_index"
    CREATE TABLE widgets (id serial PRIMARY KEY, name text NOT NULL)
    rolled back; the file stays pending
  ```

  exit 1. The file does not stay pending; the other runner applied it. The spec
  (`specs/migrations.md` step 7, and the "Races" decision row: "the loser
  roll[s] back and fail[s] loudly … A lock adds a session-scoped resource for
  one message") and `docs/migrations.md:114–118` promise "another runner applied
  <file>; re-run to continue". That message appears only when the loser's
  statements happen not to collide, but most schema files do collide: `CREATE`
  (a catalog `23505` or `42P07`), `ALTER … ADD COLUMN` (`42701`). For a
  no-transaction file both runners execute the statements.
- **Where:** `src/cli/migrate/mod.ts:383–417` (the statement-failure branch
  never re-reads the ledger); `specs/migrations.md:298`.
- **Candidate fix:** a session advisory lock (`pg_advisory_lock` keyed on the
  ledger's qualified name) taken after connect and held for the run: a second
  runner waits, then reads the ledger and finds nothing to apply, exit 0. That
  also protects no-transaction files, which have no guard today. The decision
  row is revisited with this evidence. Lighter alternative: on a statement
  failure, re-read the ledger on a fresh connection and report the race when the
  file is now recorded. Repro: `probe/round7/m1`. **Decided: the advisory lock**
  (2026-09-30); `specs/migrations.md`'s "Races" row changes with it.
- **Built 2026-09-30.** `src/cli/session.ts#sessionLock`:
  `pg_try_advisory_lock(0x636f736d, hashtext(<ledger's qualified name>))` on
  `migrate`'s one session (`migrate/mod.ts#openSession`, also `--repair` and
  `baseline`, not `status`), then
  `cosmo migrate: waiting for another migrate
  run (pid <n>)` from `pg_locks`,
  then the wait. **The wait polls `pg_try_advisory_lock` every 200 ms instead of
  blocking in `pg_advisory_lock`**, a deviation from the decision found while
  wiring B184: a statement blocked in `pg_advisory_lock` holds a snapshot, and
  the holder's `CREATE INDEX CONCURRENTLY` waits for every older snapshot — a
  deadlock the detector would break by failing one side. `cosmo/migrate` takes
  the same lock (no signal handling). The ledger PK backstop and its test stay.
  Spec "Races" row and steps 3/7 rewritten; the docs say `migrate` needs a
  direct or session-mode connection. Pinned in `process_test.ts`: a holder of
  the lock applies the file meanwhile, the waiter prints the holder's pid and
  "nothing to apply", exit 0.

### B179 — Ctrl-C on `migrate` leaves the statement running on the server, holding its lock until it finishes, then rolls it back (landed 2026-09-30)

- **What a user hits:** `migrate` running
  `ALTER TABLE widgets ADD COLUMN
  score double precision NOT NULL DEFAULT random()`
  (a rewrite of 3M rows), SIGINT at 3 s: the CLI exits 130 at once. The backend
  keeps rewriting and holds `AccessExclusiveLock` on `widgets` (4, then 6 locks
  sampled) for another ~8 s, blocking every read and write of the app, then
  notices the closed socket and rolls back. An operator who pressed Ctrl-C to
  stop a migration that was locking a hot table has not stopped it. SIGKILL is
  the same. The CLI has no SIGINT/SIGTERM handler outside `relay`.
- **Where:** `src/cli/migrate/mod.ts:220` (`connect`), `src/runtime/env.ts:63`
  (the signal helper `relay` uses).
- **Candidate fix:** on SIGINT/SIGTERM, `migrate` (and `seed`,
  `subscription-setup`) cancels the in-flight statement through the driver (a
  CancelRequest), waits briefly for the rollback, prints what was rolled back or
  left pending, and exits 130. For SIGKILL, set
  `client_connection_check_interval` (Postgres 14+; skipped on 13) on the
  migrate session so an orphaned backend aborts within a second. Repro:
  `probe/round7/m3`.
- **Built 2026-09-30.** `src/runtime/env.ts#watchSignals` (install/uninstall;
  `onTerminate` now built on it) and `session.ts#guardSignals`: statements sent
  through `guard.run` are the ones a signal cancels (the driver's
  `query.cancel()`); after the first SIGINT/SIGTERM the guard refuses the next
  statement (`NotSent`), the command's own error path words what happened
  (`interruption()`: `cancelled <file> statement <n>` with rolled back / which
  statements stayed / any index left INVALID; outside a file "no file was
  running"), and `main` exits 130 (`Interrupted.exitCode`). 5 s grace, then the
  session is ended and the process exits; a second signal exits at once.
  `CHECK_CONNECTION` sets `client_connection_check_interval = '1s'` when
  `server_version_num >= 140000`, re-sent after each file's `RESET ALL`. The
  programmatic API installs no handler. Pinned: `session_test.ts` (fake signals:
  both signals, the grace timer, a failing CancelRequest, the wording rule),
  `process_test.ts` with real SIGTERMs (Deno's test runner claims SIGINT for
  itself) for a transactional and a no-transaction file, the lock wait, and the
  orphan check read back from inside two consecutive files. During the build a
  test process died mid-`pg_sleep(30)`, and no backend was left: the check did
  its job.

### B180 — concurrent `subscription-setup` runs fail the losers with raw catalog errors (landed 2026-09-30)

- **What a user hits:** four `cosmo subscription-setup` at once (one per replica
  at boot, or a deploy step and `migrate`'s hand-off) against a database without
  the publication. In each of three rounds one or two exit 0 and the rest exit 1
  with `publication "cosmo" already exists (42710)` or
  `duplicate key value violates unique constraint
  "pg_publication_pubname_index" (23505)`.
  The end state is right; the deploy step is red.
- **Where:** `src/cli/subscription.ts:149`, `:178`, `:205` (create and
  `ADD TABLE`).
- **Candidate fix:** take a transaction-scoped advisory lock (keyed on the
  publication name) around the reconcile, so the others wait and then find it up
  to date; or treat `42710`/`23505` on create and `42710` on `ADD TABLE` as
  "someone else did it" and re-run the reconcile once. Repro:
  `probe/round7/sub.sh`, against `cosmo_probe_r7_sub`.
- **Built 2026-09-30.** `subscriptionSetup` reserves one connection
  (`pool.reserve()`; released before `pool.end()`, which otherwise waits on it
  forever — found as a hang in the first run), sets the orphan check, and takes
  `sessionLock(…, 'publication:' || name)` before the reconcile; every reconcile
  statement, `--replica-identity-full` and the tenant-key builds run on it.
  `migrate`'s hand-off calls the same function, so it takes the same lock.
  `--drop-slot` takes no lock. Pinned in `process_test.ts`: a holder creates the
  publication meanwhile, the waiter prints the pid and finds it existing, exit
  0; a SIGTERM during the wait exits 130.

### B181 — `onQuery.durationMs` and `statements.totalMs` count the wait for a pool connection as query time, and `$metrics()` has no pool numbers (landed 2026-09-30)

- **What a user hits:** on a pool of one, five concurrent 200 ms reads report
  `durationMs` 208, 411, 613, 814, 1016. The guide's example
  (`docs/observability.md:38`) logs `durationMs > 200` as slow, so a saturated
  pool reads as "every query is slow" and sends the operator to the query plans.
  The spec already rules the other way for live refreshes ("waiting for a slot
  is not query time", `specs/observability.md:210`), and B169's pipelining means
  a query can also sit behind another statement on a busy connection.
  `$metrics()` has no pool gauge (connections open/busy, queries waiting), the
  first number to look at under load.
- **Where:** `src/client/execute.ts:126–142`; `specs/observability.md:71`.
- **Candidate fix:** measure from the moment the driver writes the query to the
  socket (the fork knows it; expose it on the query) as `durationMs`, and report
  the wait as `queuedMs` on the event. Add `pool: { size, busy,
  waiting }` to
  `$metrics()` from the driver's connection queues (a fork accessor). Repro:
  `probe/round7/dur.ts`. **Decided: the full fix** (2026-09-30), a fork release
  first.
- **Built 2026-09-30.** Fork v3.8.7 (`ff04b3c`, merge `d1ffcdb`, tag `v3.8.7` on
  `e585d41`; pushed and pinned the same day): `query.startedAt`
  (`performance.now()` when the query becomes its connection's active one —
  `execute()` onto an idle connection, or `ReadyForQuery` shifting it off
  `sent`; a retry keeps the first mark) and `sql.stats()` from the pool queues.
  Fork tests: pipelined and pool-queued start times, and the gauges
  idle/warm/busy-with-waiter. cosmo: `execute.ts#timing` splits each settled
  statement at `startedAt` (`|| settled` for one that never started), for
  `runStatement` and `runCursor`; `QueryEvent.queuedMs`, `statements.queuedMs`,
  `metrics.ts#poolMetrics` → `$metrics().pool` and each
  `replicas.nodes[i].pool`. `createClient` now refuses a fork instance without
  `stats()` (before v3.8.7). Pinned in `observability_test.ts` (a caller's pool
  of one: three pipelined 200 ms reads each report ~200 ms on the connection and
  0/200/400 queued; the pool gauges idle and busy-with-one-waiting; a read
  aborted in the queue reports 0 ms and all its time queued), the replica gauges
  in `replicas_test.ts` (unit and e2e).

### B182 — a transaction that fails at COMMIT counts as success in `$metrics()` and `onQuery` (landed 2026-09-30)

- **What a user hits:** a comment with a dangling `postId` under a deferred FK,
  in all three `$transaction` forms: the caller gets the mapped
  `ForeignKeyError` (right), but `statements` shows +1 count, +0 errors, the
  hook's only event is the INSERT with no error, and `transactions` has no
  failure counter. By the same code path a serialization failure raised at
  COMMIT under `serializable` should read the same (not probed). A dashboard of
  `errors / count` never sees these failures.
- **Where:** `src/client/transaction.ts:384–420` (`begin` maps the commit error,
  nothing counts it); `src/client/metrics.ts`.
- **Candidate fix:** `transactions.failed` (rolled back for any reason, counting
  a failed COMMIT) and a hook event for a failed COMMIT (`verb:
  'commit'`, the
  mapped error), so the error stream stays complete. Repro:
  `probe/round7/commit.ts` (makes `comments_post_id_fkey` deferrable).
- **Built 2026-09-30.** `transaction.ts#begin` counts `failed` on any rejection
  and `commitErrors` when the body had returned (only COMMIT is left); the
  manual form counts a refused `SET LOCAL`, a failed `$commit()` (both counters)
  and `$rollback()` (failed). No hook event, per the decision. Pinned in
  `observability_test.ts`: a deferred FK failing at COMMIT in all three forms
  (mapped `ForeignKeyError`, no statement event with an error), plus a throwing
  body, a manual rollback and a committing transaction: +6 count, +5 failed, +3
  commitErrors.

### B183 — a `$raw` source missing a projected column throws `SchemaDriftError` and says to re-run `pull` + `generate` (landed 2026-09-30)

- **What a user hits:** `client.post.$raw((s) => s\`select id, slug from
  posts\`)`throws`SchemaDriftError: cosmo: the database has no column "meta"
  (the metadata artifact declares post.meta) — the schema changed under this
  client; re-run \`cosmo pull\` + \`cosmo
  generate\``. The database has the
  column; the source did not select it.`specs/raw-sql.md`
  ("Edge cases") says fewer columns is "a Postgres error". The hint sends the
  user to regenerate an artifact that is correct.
- **Where:** `src/client/errors.ts:530` (every `42703` is drift);
  `specs/raw-sql.md:307`.
- **Candidate fix:** a `42703` from a statement whose FROM is a `$raw` source
  (the compiler knows it wrapped one) is a `CosmoError` naming the column the
  projection reads and the rule: a `$raw` source must yield every column the
  query selects (`select *`, or narrow with `select`). `$verify()` stays the way
  to tell real drift. Repro: `probe/round7/raw.ts`.
- **Built 2026-09-30.** `compileRaw` returns the source's alias
  (`CompiledRead.source`); `errors.ts#rawSourceError` maps a `42703` whose
  message is `column <alias>.<name> does not exist` to the decided `CosmoError`
  (Postgres names the column on the wrapping alias, unquoted), passed as `remap`
  to `fetchRows` and, for `stream`, to `runCursor`. A `42703` from inside the
  source names no such alias and stays `SchemaDriftError`. Pinned in
  `errors_test.ts` (every branch) and `observability_test.ts` (array and
  streamed, narrowed with `select`, and a missing column inside the source).

### B184 — `subscription-setup --tenant-key` builds its identity index without `CONCURRENTLY`, blocking writes for the build (landed 2026-09-30)

- **What a user hits:** the `(pk…, tenant)` unique index is a plain
  `CREATE
  UNIQUE INDEX`, which holds a SHARE lock: on 3M rows the build took
  1.08 s and a concurrent INSERT waited 0.83 s. On a production tenant table
  (the case the flag exists for) that is every write blocked for the build,
  table by table. Neither `docs/live-queries.md` nor
  `specs/subscription-index.md` says so.
- **Where:** `src/cli/subscription.ts:599`.
- **Candidate fix:** `CREATE UNIQUE INDEX CONCURRENTLY` outside a transaction,
  with B176's invalid-index check (drop and fail with a message on an invalid
  build), then the `REPLICA IDENTITY USING INDEX`. Or keep it plain and document
  the lock with the table sizes it matters at. Repro: the timing in this entry,
  on `cosmo_probe_r7_mig`. **Decided: `CONCURRENTLY` with the check**
  (2026-09-30).
- **Built 2026-09-30.** `provisionTenantKey`:
  `CREATE UNIQUE INDEX
  CONCURRENTLY` on the reserved connection; on failure
  `DROP INDEX
  CONCURRENTLY IF EXISTS`, the table reported failed with
  Postgres's message, the rest continue, and a `CliError` at the end names every
  failed table (exit 1). `tenantTables` reads the table's invalid indexes: a
  stale `<table>_cosmo_ri` is dropped and rebuilt. A signal mid-build exits 130
  and says the next run rebuilds it. The decision's "check validity after a
  successful build" was not kept: a CIC that returns is valid, and the failure
  path (where the invalid index actually comes from) drops it. Pinned in
  `process_test.ts`: an open snapshot plus `?statement_timeout=1500` fails both
  tables' builds (dropped, reported, exit 1), and a SIGTERM mid-build leaves an
  invalid index the next run drops and rebuilds.

## Cancellation under load, the type errors a user reads, the runtime at 1,000 tables (assessment 2026-09-30, sixth round)

B152–B168 emptied the list, so this round ran three lenses at what every earlier
round held constant. `cancel_test.ts` cancels on an idle pool, one query at a
time, so the spec's "the case that matters most under load" had never met load.
The type suite pins which shapes are accepted and which are rejected, but nobody
had read the errors a user gets, or what an editor shows on hover. And the
runtime and live engine had been measured at 50 tables only. One agent (no
subagents) ran all three. The probes live in the git-excluded `probe/round6/`
(`cancel/`, `types/`, `scale/`) until these items land. The scratch databases on
5433 are `cosmo_probe_r6_cancel` (the blog schema, published as `cosmo`) and
round five's `cosmo_probe_scale_{h50,h200,h1000}`, reused. Each item carries its
own repro.

1. **Cancellation under load.** Abort and `AbortSignal.timeout` against a pool
   whose connections are all busy (`pg_sleep`, and a table lock held by another
   session). Tried on a fast read, a slow read, a singular write, all three
   `$transaction` forms, read-cache single flight (leader and joiner signalled
   in turn, and a pre-aborted joiner), and one long-lived signal shared by
   20,000 reads, a 20,000-statement transaction, 2,000 streams and 500
   subscriptions. Listeners were counted with `events.getEventListeners` on Node
   26 and the heap measured after GC. Everything ran on Deno (flow) and Node 26.
   Filed **B169**, **B170**, **B171** and **B172**.
2. **The type errors a user reads.** 48 common mistakes against the blog's
   generated `Models`: misspelled columns and relations, wrong value types,
   Prisma habits (`findUnique`, `mode: 'insensitive'`, `create: [...]`,
   camelCase relations), required keys missing, and keys the model does not
   allow (`restore`/`withDeleted`/`ifVersion` on the wrong model, generated and
   Custom columns in `data`, non-unique `update`/`cursor`/`connect`). Each
   diagnostic was read through the compiler API (TypeScript 5.9): whether it
   fires, where it anchors, its length, and whether it names the problem. Then
   the language service's quick info on ten common result types. Filed **B174**
   and **B175**.
3. **The runtime at 1,000 tables.** Round five's `rt.ts` and `live.ts` at 50,
   200 and 1,000 tables: artifact import, `createClient`, `$verify`, first and
   warm queries, a three-statement sweep of every model, and 500 equality plus
   500 range subscriptions under 1,000-transaction write bursts. The one outlier
   was traced with `log_min_duration_statement`. Then a 20-query consumer
   type-checked at 50 and 1,000. Filed **B173**.

What holds: an abort on a cold pool dequeues, and one in flight stops the
backend. A shared long-lived signal ends with 0 listeners and a flat heap after
20,000 reads, a 20,000-statement transaction (`AbortSignal.any` per statement)
and 2,000 streams broken early. A pre-aborted signal on a cache hit rejects. Of
the 48 mistakes, 44 are type errors and 43 anchor on the offending key. Five say
"Did you mean" (`emial`→`email`, `posts`→`Posts`, `DESC`→`desc`, `authors`→
`author`). A `select` result hovers as its plain shape. The three silent ones
are by design: a date string in a filter (`operators.ts:313`, junk refused at
runtime by B144), a nested write in `updateMany` (the runtime runs it), and
`findOne({})`. At 1,000 tables, import takes 29 ms, `createClient` 52 ms,
`$verify` 113 ms, and a warm query 0.44 ms p50 (0.50 ms at 200). The 3,012-
statement sweep holds 3.6 MB of heap. Per-transaction client CPU is flat
(352–409 µs at 1,000, 323–396 µs at 50), and so is heap per subscription (8.3 KB
equality, 6 KB range). `generate` is 9.3 s, and the consumer checks in 14.5 s
(B154 holds).

Seen and not filed: the local `deno` is flow, but every Deno result here was
also run on Node 26. A 300 ms deadline committed the queued write on Deno and
rolled it back on Node. That is the race B169 describes, not a runtime
difference. `$metrics().readCache.inflight` counts joins, not open flights, as
its doc comment says.

Not covered, for a later round: the type-error lens on a schema with hasOne,
many-to-many, polymorphic and translated relations (the blog has none of the
first three), and on TypeScript 7. Cancellation through a relay and through
PgBouncer. Also round five's list: the i18n/custom-column/soft-delete/Hidden
guides on a fresh schema, hostile names in translation tables, views and
partitions, and tsserver past 50 tables.

### B169 — on a busy pool a signal does not bound the wait: a 300 ms deadline settles after the statement ahead of it, and a `$transaction` waits for a free connection (landed 2026-09-30)

- **What a user hits:** `docs/cancellation.md` promises "Deadlines come free"
  and `specs/cancellation.md` says "an abort while the pool is saturated: the
  statement is dequeued, never sent… the one that matters most under load". On a
  warm pool of 3 with every connection running a 2 s statement, three queries
  each given `AbortSignal.timeout(300)`:

  | query              | Deno (flow)                   | Node 26                     |
  | ------------------ | ----------------------------- | --------------------------- |
  | `author.count()`   | **resolved** at 2,102 ms      | **resolved** at 2,112 ms    |
  | `post.count` (1 s) | rejected at 2,109 ms          | rejected at 2,144 ms        |
  | `comment.create`   | **resolved, committed** 2,132 | rejected, not written 2,145 |

  A fast query never rejects at all: it waits out the statement ahead of it and
  returns rows. A slow one rejects when the head of the line finishes, not at
  the deadline. Whether a queued write commits is a race. On a pool of 1 all
  three `$transaction` forms given a 300 ms deadline reject at ~1,450 ms, when
  the 1.5 s holder frees the connection. On a **cold** pool (connections still
  opening) the same abort dequeues in 1 ms, and that is the only case
  `cancel_test.ts` exercises.
- **Why:** postgres.js pipelines. With no idle connection it writes the query
  onto a busy one (`node_modules/postgres/src/index.js:375`,
  `busy.length ? go(busy.shift(), query)`, up to `max_pipeline` = 100). A
  pipelined query has `state` but is not `active`, so `cancel()` only marks it
  (`index.js:386–397`). The CancelRequest goes out when it becomes active
  (`connection.js:631`), by which time a fast statement has finished.
  Transactions never reach that path: `sql.begin` / `sql.reserve` wait in the
  pool with no signal (`src/client/transaction.ts:367–375`, `:495–497`).
  "Control statements are never cancelled" was written for BEGIN on the wire,
  not for the wait before it.
- **Candidate fix:** in the fork, never pipeline a query that can be cancelled.
  A per-query option (cosmo sets it whenever an effective signal exists) sends
  it to the pool queue instead of a busy connection, where `cancel()` already
  dequeues. The late-success rule stays exact. For transactions, race the
  connection wait against the signal. On abort, reject with the reason. If the
  connection arrives later, the body sees the aborted signal before the caller's
  function runs and rolls back (the manual form releases the reserved
  connection). Pin both paths with a warm, saturated pool in `cancel_test.ts`,
  and state in the spec what a pipelined query costs when the option is off.
- **Repro:** `probe/round6/cancel/c4.ts` (bare driver, cold vs warm), `c5.ts` /
  `c5.node.ts` (pool of 3), `c6.ts tx`.
- **Built 2026-09-30.** Fork v3.8.6 (`0ee2a42`, tag `v3.8.6`, local until
  pushed) adds `query.cancellable()` (option `cancellable`): the pool never
  pipelines such a query onto a busy connection, and `onopen` never writes one
  behind another. `execute.ts#awaitStatement` / `runCursor` mark every statement
  under a signal. `transaction.ts#untilEntered` races `sql.begin` /
  `sql.reserve` against the signal until the body starts; a late connection runs
  a body that throws the reason at once (rollback), or is released.
  `createClient` refuses a hand-built instance from an older fork (the probe
  query is built, never sent). Pinned: `cancel_test.ts` "on a warm, saturated
  pool a deadline holds" (pool of 1, a warmed holder — a first run describes
  first and parks the connection as full, which hid the bug), fails without
  either half; fork test "A cancellable query waits off a busy pipeline";
  `client_options_test.ts` for the refusal. Cost: a signalled statement gives up
  pipelining.

### B170 — the read cache's single flight runs under the first caller's signal: another request's abort rejects a read that never asked to be cancelled (landed 2026-09-30)

- **What a user hits:** with `cache.reads` on, two identical reads in flight
  share one statement. Its reads were held with a table lock for 1 s:

  | leader        | joiner                 | result                                                |
  | ------------- | ---------------------- | ----------------------------------------------------- |
  | aborts 200 ms | no signal              | **joiner rejects at 209 ms with the leader's reason** |
  | no signal     | aborts 200 ms          | joiner's abort ignored: resolves at 1,019 ms          |
  | no signal     | signal already aborted | joiner resolves with rows (should reject at once)     |

  In a server, one client closing a tab cancels another client's page load with
  the first client's error.
- **Where:** `src/client/model-client.ts:612–618` runs the flight's statement
  under the leader's `signal`. `src/client/read-cache.ts:373–376` hands a joiner
  `joined.rows` without looking at the joiner's own signal.
- **Candidate fix:** the flight runs with no caller's signal. Each caller races
  the shared `rows` against its own signal (`throwIfAborted` first, then an
  abort listener that rejects that caller only). Cancel the statement only when
  every waiter has aborted, via a waiter count on the flight. A flight that
  fails with an abort admits nothing, as today. Pin all three rows above in the
  read-cache e2e.
- **Repro:** `probe/round6/cancel/c7.ts`.
- **Built 2026-09-30.** `read-cache.ts`: a flight has a waiter count and its own
  `AbortController`; `exec` gets the flight's signal. Each reader (the leader
  too) waits through `wait()` with its own signal. The last reader out marks the
  flight dirty (nothing it returns late is admitted), frees the key (`land()`
  deletes it only while the flight still holds it), and aborts the statement. A
  pre-aborted signal rejects before the lookup, a hit included. Pinned: two unit
  tests and the e2e "each reader of a shared flight answers to its own signal"
  (all three rows of the table, plus every reader gone → the backend's lock wait
  is cancelled and the next read flies on its own).

### B171 — `$disconnect()` / `sql.end()` resolve with a connection still open when more statements were in flight than the pool has connections: the process never exits (landed 2026-09-30)

- **What a user hits:** a graceful shutdown under load (SIGTERM →
  `await client.$disconnect()` → let the event loop drain) hangs until something
  kills it. Every statement resolves, `$disconnect` resolves, and one backend
  stays connected and idle. On a cosmo-owned pool (default `max` 10), 10 reads
  in flight at `$disconnect` exit cleanly and 11 or 30 do not, on both Node and
  Deno. The bare driver does the same: 5 queries on `max: 4`, then `end()`.
- **Where:** the fork's pool `onclose` (`../postgres/src/index.js:457–463`) runs
  `queries.length && connect(c, queries.shift())`. When `end()` terminates a
  connection while queries still wait in the pool queue, the connection
  reconnects to serve them. The reconnected connection's `ending` was cleared by
  `terminate()` (`connection.js:455`), so after the query its ReadyForQuery
  takes the `onopen` branch and it parks in `open` with nothing left to end it.
  The line is upstream postgres.js's, so upstream likely has the same bug.
- **Candidate fix (fork):** while the pool is ending, a connection finishing its
  own work drains the pool queue before it terminates, or `onclose` refuses to
  reconnect once `ending` is set and rejects the queued queries with
  `CONNECTION_ENDED` (that is what a query arriving after `end()` already gets).
  The first loses nothing a caller already awaited. A fork test: `max: 4`, 5
  queries, `end()`, assert no socket is left. Also a cosmo e2e: `$disconnect`
  with pool-size + 1 reads in flight, then assert no backend remains for the
  database.
- **Repro:** `probe/round6/cancel/endrace.node.ts 5 await-then` (driver),
  `exit3.node.ts 11` / `exit3.deno.ts 30` (cosmo).
- **Built 2026-09-30** in the fork (v3.8.6), draining rather than refusing: a
  connection that finishes its own work while ending asks the pool (`onending`)
  for what is still queued and serves it before it terminates; a `reserve()`
  still waiting is refused with `CONNECTION_ENDED`. `onclose` reconnecting for
  queued work while the pool ends calls `end()` on the reopened connection. Fork
  tests: "End with more queries than connections closes every connection", "End
  refuses a reserve still waiting". cosmo e2e: `lifecycle_test.ts` "a disconnect
  under load leaves no connection open" (5 reads on `max=2`), fails on v3.8.5.

### B172 — a subscription destroyed by hand keeps its abort listener: a long-lived signal retains every subscription ever made on it (landed 2026-09-30)

- **What a user hits:** passing one app-wide signal (a shutdown controller, or a
  per-socket signal that outlives many subscriptions) to `subscribe: true` reads
  that are later `destroy()`ed. After 500 create/destroy cycles on one signal,
  `getEventListeners(signal, 'abort')` is 500 and the heap is 2.7 MB higher.
  Each listener closes over its subscription (rows, plan, emitter). The spec
  says "each registers and removes its own listener, so nothing accumulates on a
  long-lived signal". Reads, transactions and streams keep that (0 listeners
  after 20,000 of each); subscriptions don't.
- **Where:** `src/client/subscription.ts:263–266` adds the listener
  `{ once: true }` and never removes it. `destroy()` does not know it exists.
- **Candidate fix:** keep the handler on the instance and remove it in
  `destroy()` (idempotent, and a no-op when the abort itself caused the
  destroy). Pin: create and destroy N with one controller, then assert the
  listener count is 0 (Node's `getEventListeners`, or a counting signal stub in
  the unit suite).
- **Repro:** `probe/round6/cancel/leak.node.ts 200 0`.
- **Built 2026-09-30.** `subscription.ts` keeps the signal and handler
  (`lifetime`) and `destroy()` removes it. Pinned in `cancel_test.ts` with a
  counting signal: 20 created and destroyed leave 0 listeners (20 before), a
  live one keeps its listener, and the abort still destroys it.

### B173 — every subscription on a table with no streamed change re-checks publication membership with a query that scans the whole publication: 0.4 ms at 50 tables, 3 ms at 1,000 (landed 2026-09-30)

- **What a user hits:** 500 equality subscriptions on one table reach their
  first `data` in 341 ms at 50 tables, 515 ms at 200 and 1,262 ms at 1,000.
  Client CPU is the same at 50 and 1,000 (442 vs 474 ms), and the initial read
  itself costs the same on the server (≈0.45 ms plan, 0.4 ms execute in both
  databases). The difference is a statement `onQuery` never shows. On every
  registration, `verifyPublished` asks whether the table is still published,
  once per subscription, until a change on that table has streamed. On a rarely
  written table that means every subscribe, forever. It runs on the caller's
  pool.
- **Where:** `src/client/live.ts:978–990`. The filter
  `n.nspname || '.' || c.relname = any($2)` can't use an index, so the query
  joins and scans every `pg_publication_rel` row of the publication.
  `EXPLAIN ANALYZE` for one key: 0.41 ms at 50 tables, 1.07 ms at 200, 2.96 ms
  at 1,000. Keyed by OID (`r.prrelid = any(array[to_regclass('public.t0005')])`)
  it is 0.14 / 0.13 ms, flat. The start-time check binds all 1,004 names (~6 KB
  of parameters) once, which is fine.
- **Candidate fix:** key the lookup by relation OID (resolve `schema.table` →
  OID once per table and cache it; a drop-and-recreate changes the OID, which is
  exactly the case the re-check exists for, so a cached OID that no longer
  resolves means "not published"). Then dedupe it: one in-flight check per
  table, and a positive answer reused for a short window, since the window only
  bounds how late a drop-and-recreate is noticed and B59's stream-side detection
  stays. Measure with `probe/round6/scale/sub.ts h1000`.
- **Repro:** `probe/round6/scale/sub.ts <h50|h200|h1000> 500`, and `sub2.ts`
  with `alter database … set log_min_duration_statement = 0`.
- **Built 2026-09-30.** `live.ts#unpublished` is keyed by OID
  (`unnest(schemas, tables)` + `to_regclass(format('%I.%I', …))`), and
  `unpublishedShared` shares one in-flight check per table. No positive-answer
  window: the drop-and-recreate e2e subscribes again right after a recreate, and
  any window would hide it. Measured `sub.ts h1000 500`: first `data` for all
  500 in 185 ms (1,155 ms before; 242 ms at h50), statement time 1.56 s → 9.27 s
  before.

### B174 — the type errors that give no reason: "not assignable to type 'undefined'", a `deleteMany({})` error that never says `where`, and generated/Custom columns called "unknown" (landed 2026-09-30)

- **What a user hits** (TypeScript 5.9, blog schema; full list in
  `probe/round6/types/mistakes.ts`, `node diag.mjs`):
  - `author.update({ where: { name: 'x' } })`: _Type 'string' is not assignable
    to type 'undefined'._ Nothing says `update` needs a unique key. The same
    bare message comes from a non-unique `cursor`, `ifVersion` on a model with
    no version column, and `withDeleted` on a model without soft delete (50–52
    chars each).
  - `select` with `include`, or `select` with `omit`: 457–465 chars that end in
    _Type '{ Posts: true; }' is not assignable to type 'undefined'._ They are
    anchored on the whole argument, and nothing says the two are exclusive.
  - `author.deleteMany({})`: 308 chars, _Argument of type '{}' is not assignable
    to parameter of type 'DeleteManyQuery<…> & NoInfer<{ signal?: unknown; … 11
    more … }>'_. `where` is never named, and that is the whole mistake.
  - `bodyLength: 3` (a `Generated` column) or `avatarUrl: 'x'` (a `Custom` one)
    in `create` data: _…'unknown query key: bodyLength'…_. The key is a real
    column. It just isn't writable.
  - Number columns: the message for `id: '1'` is 321 chars, most of it the
    column-reference union (`{ $ref: "id" } & { $outer?: undefined; … }`) that
    B99 added to every scalar's accepted type.
- **Where:** the `?: undefined` exclusions in `src/types/query.ts` (the
  unique-where, `withDeleted`, `ifVersion` and select/include/omit branches) and
  `UniqueWhere` (`src/types/inputs.ts:778`). `Strict`'s single brand is at
  `query.ts:498–499`.
- **Candidate fix:** reuse `Strict`'s mechanism with a reason in the brand, e.g.
  `{ 'update needs a unique key: id | email': never }`,
  `{ 'generated column, not writable: bodyLength': never }`,
  `{ 'select and include are exclusive': never }` in place of `undefined`, and
  make `where` on `deleteMany` fail as a missing property rather than a failed
  intersection. Each is a `type-tests.ts` pin on the message text
  (`@ts-expect-error` can't pin text, so `docs/check.ts`-style diagnostics or a
  compiler-API test). Watch `bench:types`, since these sit on every query.
  Whether the `$ref` union can be kept out of the error text (for example,
  through a named alias) needs a probe.
- **Repro:** `probe/round6/types/` (`node diag.mjs`, `FULL=1` for full text).
- **Built 2026-09-30**, with two parts left as they were. `core.ts#Refused` is a
  string literal, not `Strict`'s object brand: on a key whose real values are
  objects an object type changed which union member the checker reports against,
  and a literal prints verbatim even through a named alias. Used by
  `UniqueBranch` (the other keys), `VersionGuard` and the bulk verbs'
  `ifVersion`, `DeletedFilter` / `HardDelete`, `PartitionPruning`, and a new
  `Unwritable<Model>` member of both payloads (Custom/CustomSql, DeletedAt,
  UpdatedAt/Version, Generated/TsVector, each with its reason). `RefOperand`,
  `RefEqOperand` and `ColumnKit` are named aliases, so `id: '1'` prints 180
  chars (321 before). **Left as they were:** `select` with `include` / `omit`
  stays `never`-blocked — a reason there made five other messages worse (a
  misspelled include key was reported against the select branch too); and
  `deleteMany({})` still names no `where`: the checker distributes the
  parameter's intersection over `BulkMutationMode` / `BulkClaim`'s unions, so no
  member is left to report a missing property against (a `{ where }` member in
  the parameter was tried; no change). Pinned: `type-tests.ts` `_why1`–`_why5`
  and the payload pins re-read as "not writable" (`Writable` / `WritableKeys`),
  and `tests/unit/type_text_test.ts`, which checks `tests/type-text/fixture.ts`
  through the compiler API and asserts the message text. bench:types: registry
  assignability 37.8K → 39.8K (ceiling 41.5K), everything else flat.

### B175 — hovering a query result shows the type machinery, not the columns (landed 2026-09-30)

- **What a user hits:** in an editor (the language service's quick info),
  `await client.author.findMany()` is
  `UnwrapModel<Omit<ScalarPart<ResolveMembers<Models, Author>>, "avatarUrl" | "passwordHash">, false>[]`.
  The same happens for `findOne`, `create`, `include` (plus
  `& IncludeResult<…>`), `omit` (`Required<Omit<UnwrapModel<…>>>`), `groupBy`
  (`GroupByResult<…>`) and a subscription (289 chars of `PaginatedResult<…>`).
  None of them shows a single column. Only a `select` result reads as its shape
  (`{ id: number; title: string; Author: { name: string } }[]`). The same alias
  chains appear in errors
  (`Property 'Posts' does not exist on type
  'UnwrapModel<…>'`), so a user
  can't see what the row does have.
- **Where:** the result types in `src/types/results.ts` and the model-client
  signatures in `src/types/client.ts`. No earlier item or spec mentions hover
  output.
- **Candidate fix:** flatten at the public boundary with an identity mapped type
  (`{ [K in keyof T]: T[K] } & {}`) on each verb's resolved row type, so quick
  info expands to the row's own keys, and measure the cost with `bench:types`
  (it adds one instantiation per result and may change display depth for nested
  includes). A quick-info pin (a language-service test over a fixture file)
  keeps it from regressing.
- **Repro:** `probe/round6/types/hover.ts`, `node hover.mjs`.

## The first hour, hostile names and request-shaped cost, schema scale (assessment 2026-09-29, fifth round)

B151 emptied the list, so this round ran three lenses at what every earlier
round held constant. Nobody had followed the docs from zero, as a newcomer
would, and run what they say. The fourth round's canary covered the query API's
strings, but not the text cosmo _generates_ from a database or builds from
metadata. And the large-schema lens (2026-09-18) stopped at 200 tables, before
column refs and relation aggregates grew the type layer. The probes live in the
git-excluded `probe/round5/` (`onboarding/`, `hostile/`, `scale/`) until these
items land. The scratch databases on 5433 are `cosmo_probe_onb_{app,deno,blog}`
and `cosmo_probe_scale_*` (h50, h200, h500, h1000, wide, web, enums, i18n,
schemas, el6, el24, el96, be20, be50, be100). The hostile lens dropped its own.
No replication slots are left. Each item carries its own repro.

1. **The first hour, from the docs alone.** An 8-table app (hasMany, belongsTo,
   hasOne, many-to-many through a join table, two enums, jsonb, timestamptz)
   installed from GitHub `#v0.13.0` on Node 26 with pnpm 11 and TypeScript 7. A
   2-table app on upstream Deno 2.9.7. Each step was done as the guides say and
   timed: migrate, pull, generate, reads, writes, `$transaction`, seed,
   subscription-setup, live, errors and the deployment checklist. Then the
   common mistakes: bad URL, `wal_level=replica` (a throwaway `postgres:18`), no
   publication, a role without REPLICATION, a stale artifact, a model left out
   of `Models`, a wrong import path, npm without pnpm, CommonJS, Node 24. Last,
   the checked `ts` blocks of eleven guides extracted and _run_ against a copy
   of examples/blog. Filed **B153**, **B160**, **B162**, **B163**, **B164**,
   **B165** and part of **B168**.
2. **Hostile input, where the canary never went.** Database names, enum labels
   and constraint names carrying `\`, `'`, `.`, newlines, `*/`, `${`, keywords
   and 63-byte truncations, taken through pull → `deno check` → generate →
   client. Identifiers built from config and metadata: publications, slots, the
   ledger, migration file names, tenant-key indexes. The `$sql` / `$raw` /
   `CustomSql` surface, including forged templates. LIKE wildcards. Parameter
   values and the DSN password in errors, hooks and CLI output. The cost of
   request-shaped input: distinct shapes against the statement cache, include
   depth, `in` lists of large strings, 2,000 subscriptions from one caller.
   Filed **B152**, **B156**, **B157**, **B158**, **B159**, **B161**, **B166**,
   **B167** and part of **B168**. The code-injection path in B152 is argued from
   the verified escaping defect; no working payload was built.
3. **Schema scale.** `bench/types.ts` and pulled hub-shaped schemas at 50, 200,
   500 and 1,000 tables (h1000 has 14,502 columns and 1,999 FKs). Also a
   1,600-column table, a 301-model chain-and-join web, 200 enums, 50 translated
   models, and five schemas with homonym tables. Measured tsc instantiations and
   check time for a 21-query consumer, both through the source and through the
   Node build. Timed every CLI command and measured the runtime at 50 tables.
   Filed **B154** and **B155**.

What holds: the install over SSH with the documented workspace settings (40 s
cold), and every step of the schema pipeline as documented. pnpm's errors name
the fix when a setting is missing. Missing- and wrong-URL messages are clear,
and so are the typed errors' fields, `$verify` and `?prepare=false`. A
least-privileged role reads, writes and seeds. The Deno app runs end to end on
upstream Deno, and a package.json without `"type"` works. The README's,
querying's, migrations', typing's, testing's and seeding's snippets run. In
generated code, property positions quote correctly (`'col\'q'`, `'c*/d'`,
`'tpl${x}'`, U+2028). Type positions sanitize, `*/` in comments becomes `*\/`,
keywords and `Object.prototype` names work as tables and columns, and the JSON
outputs are always right. Publication, slot, ledger and migration names are
validated or bound. Every raw-SQL interpolation binds, including `String.raw`,
nested fragments and `apply`. A strings object forged from pure JSON is refused,
and so is `$sql` from JSON. `contains`/`startsWith`/`endsWith` escape `%`, `_`
and `\`. `$metrics()` holds no values. 2,000 distinct 10 KB strings in `in` bind
as one array (205 ms). 2,000 subscriptions from one caller cost 21 MB and drop
their slot on disconnect. At scale, `pull` is linear (2.1 s at 1,000),
`subscription-setup` and a no-op `migrate` are flat (0.3–0.5 s), and output
sizes are linear (the artifact is 3.8 MB at 1,000). `createClient` stays at ~710
instantiations per table (B75 holds). The hub include is 6.7K at 1,000 (B74
holds). The 5M cap was never hit: the largest statement was 2.06M, B155's.

Seen and not filed: errors carrying values in `cause`/`detail`/
`DataError.message` is decided (`specs/errors.md:54`). B167 is only the docs
gap. `like`/`iLike`/`similarTo` taking patterns is decided
(`docs/column-references.md:282`). A template forged with `Object.assign` in app
code runs as SQL, which is postgres.js semantics, and JSON alone can't build
one. `Numeric<bigint>` for int8 is by design (B164 is only its docs). `migrate`
exiting 0 on a stale artifact is documented. npm's `cosmo@1.0.0` name is a
naming decision; B160 is the doc hazard. `pnpm init` (pnpm 11) writing a
`devEngines` range it then rejects is a pnpm bug. The local `deno` (flow)
hanging on the Deno app, where upstream runs it in 1.4 s, is flow's problem.

Not covered, for a later round:

- Onboarding: the i18n, custom-column, soft-delete and Hidden guides on a fresh
  schema, and running the remaining ~20 guides' snippets
  (`probe/round5/onboarding/extract.mjs`). Also the `--watch` recipes, Bun, and
  a real PgBouncer.
- Hostile: hostile names in translation tables, soft-delete columns, views and
  partitions (likely B157). Values in relay logs, `seed`/`migrate` failure
  output and live `error` events. Many distinct live shapes, the read cache
  under distinct shapes, and `select` depth alone.
- Scale: the runtime, artifact import, the live engine and the relay past 50
  tables (`probe/round5/scale/rt.ts`, `live.ts`). tsserver past 50 (`tss.ts`),
  cold `deno check`, and anything past 1,000 tables.
- **Built 2026-09-30.** `results.ts#Flat` (distributive, homomorphic) wraps
  `Result`, `DefaultResult` and `GroupByResult`, so a result and a nested
  include hover as columns. A subscription still prints
  `PaginatedResult<Q,
  Row, Key>` with its query type; its row is now columns.
  Pinned by `type_text_test.ts` (no `UnwrapModel`/`ScalarPart`/`IncludeResult`
  in any hover; an included relation is a row). bench:types: "an include with
  relation aggregates" fell 62.8K → 8.9K (ceiling lowered to 10K); the rest
  flat.

### B152 — generated TS puts database text inside string literals unescaped: an enum label with `\` gets the wrong type, and a quote in a table or constraint name breaks the base file (landed 2026-09-29)

- **What a user hits:** with
  `CREATE TYPE mood AS ENUM ('plain','back\slash','tab\there','trail\')`, `pull`
  writes `| 'back\slash'`, which TS reads as `'backslash'`, and `| 'tab\there'`,
  which it reads with a TAB. The type accepts `'backslash'`, which Postgres
  refuses with `invalid input value for enum mood: "backslash"
  (22P02)`, and
  rejects the real label. `'trail\'` gives
  `TS1002: Unterminated
  string literal`, and so does a newline in a label.
  Positions that don't escape at all:
  - A table named `"q't"` gives `(table: never): 'public.q't';`.
  - `CONSTRAINT "uq'label" UNIQUE (a,b)` gives `Unique<…, 'uq'label'>`.
  - An FK column `"own'er_id"` gives `HasMany<PetsBase, 'Own'er'>`.
  - A schema `"sch'ema"` gives `'sch'ema.things'`.

  Each fails `deno check` with `SyntaxError: Expected ';'`, and `pull` reports
  success.
- **Why it matters beyond cosmetics:** a `\` in a label undoes the `'` → `\'`
  escape and closes the literal early. The rest of the label is then read as
  module source. The base file is only ever `import type`d, and `generate`
  refuses a base file that doesn't check. But `src/cli/classes.ts:105` renders
  the `--classes` module (which the app _imports at runtime_) with the same
  `renderEnumType`, in the same top-level `export type` position. So a label
  that parses in one parses in the other. That matters when the database owner
  isn't the app developer (a shared or third-party database). Labels are capped
  at 63 bytes.
- **Where:** `src/cli/emit.ts:640` (`renderEnumType` escapes `'` only). The
  unescaped sites are `emit.ts:294` (table brand), `:483` (unique label) and
  `:531` (`quote()` and `'${rel.reverseProp}'`). `naming.ts:33` (`propertyName`)
  escapes `\` and `'` but not newlines. B51 fixed property and type positions
  only.
- **Candidate fix:** one `stringLiteral()` helper in `src/cli/naming.ts` that
  escapes `\`, `'`, CR/LF, U+2028/2029 and other control characters (or
  `JSON.stringify` re-quoted). Use it at every emit site that puts database text
  in quotes, `propertyName` included. Pins: `tests/unit/naming_test.ts`, and a
  `shapes_test.ts` enum carrying `\`, `\'`, a trailing `\` and a newline, plus a
  quoted table, constraint and FK column. Take them through
  `generate
  --classes` and import the module.
- **Repro:** `probe/round5/hostile/gen*.sql` and the matching `gen*/` projects.
- **Built 2026-09-29** (one pass, B152–B168). `naming.ts#stringLiteral` escapes
  `\`, the quote, CR/LF, U+2028/2029 and every control character (as `\u`), and
  picks `deno fmt`'s preferSingle quote so the files stay fmt-clean. Used for
  enum unions, the table brand, unique labels, relation reverse names and
  `quote()` lists, `Opaque<'…'>` type names, `propertyName`, and `classes.ts`'s
  `cosmoModel`. Pins: `naming_test.ts` (every case evaluated back with
  `new Function`), and a `shapes_test.ts` enum with `\`, a trailing `\`, `'` and
  a newline, plus a quoted table, schema, constraint and FK column;
  `deno check` + `deno fmt --check`, a runtime `import()` of the `--classes`
  module, and an enum round trip through the client.

### B153 — a live query whose setup fails is silent without an `error` listener, `subscription-setup` succeeds on `wal_level=replica`, and a role without REPLICATION says "reconnecting" (landed 2026-09-29)

- **What a user hits:**
  - After `DROP PUBLICATION cosmo`, or on a `wal_level=replica` server, a live
    query with only `on('data')` (exactly the README's snippet,
    `README.md:106-110`, and `docs/querying.md:389`) gets one `data` and then
    nothing. The process exits 0, and `$metrics().live` shows
    `transactions: 0 … outages: 0`. Writes through the _same_ client still
    refresh (`marks: 1`), so a one-process dev test looks fine while a deploy
    gets no cross-instance updates. `docs/live-queries.md:44-45` says the client
    "fails with the exact command to run", which is only true with an `error`
    listener.
  - On `wal_level=replica`, `subscription-setup` prints
    `created publication
    "cosmo" for 7 model tables` and exits 0. psql
    running the same statement warns
    `"wal_level" is insufficient to publish logical changes`; cosmo drops the
    warning. The runtime error is the raw
    `logical decoding requires
    "wal_level" >= "logical"`, once, with no
    hint. `docs/deployment.md` never mentions `wal_level`,
    `max_replication_slots` or `max_wal_senders`.
  - A role with DML grants only gets `permission denied to start WAL sender`,
    then
    `cosmo: replication stream lost (…) — reconnecting; live results lag
    until the stream is back`.
    That is a permanent condition, and `docs/live-queries.md:460-462` promises
    setup failures are "actionable … not retried".
- **Where:** `src/client/subscription.ts:915,964` emit `error` on a tseep
  emitter, which drops an unlistened event. `src/cli/subscription.ts` has no
  `onnotice` and no `SHOW wal_level`. The walsender's 42501 takes the
  stream-lost path.
- **Candidate fix:**
  - An unlistened `error` on a live surface is printed once per subscription
    (the `console.error` path the engine already uses for other diagnostics), or
    thrown as Node's EventEmitter does. Decide which. Also count setup failures
    in `$metrics().live`.
  - `subscription-setup` and the migrate hand-off check `SHOW wal_level` and
    relay server NOTICE/WARNING lines. The runtime's message names the setting
    (a restart setting; `rds.logical_replication` on RDS).
  - 42501 from the walsender is a setup failure: name `ALTER ROLE … REPLICATION`
    and the relay, and don't retry.
  - Docs: add `on('error')` to the README and querying snippets, and a
    live-queries section in `deployment.md`.
- **Repro:** `probe/round5/onboarding/walcopy/src/live2.ts`, `live3.ts`. The
  replica server is
  `docker run -d --name cosmo-probe-onb -p
  127.0.0.1:5461:5432 -e POSTGRES_PASSWORD=postgres postgres:18`.
- **Built 2026-09-29** (one pass, B152–B168). Printing chosen over throwing: an
  unlistened `error` goes to `console.error` once per live query and is counted
  in `live.unheardErrors`. Throwing would be an unhandled rejection on the
  engine's async paths. `live.ts#setupError` classifies `55000`+`wal_level` and
  `42501`+WAL sender/replication, counted in `live.setupFailures`.
  **Departure:** not "not retried". The fork's re-establish loop outlives every
  subscriber (`../postgres/src/subscribe.js` `reestablish`), so the engine
  reports the refusal once, drops the retries' repeats, never calls `subscribe`
  again (that would stack consumers), and recovers when a retry gets through
  (grant fixed → `onSubscribed` marks everything stale). `subscription-setup`
  refuses `wal_level != logical` up front (`refuseWalLevel`) and relays notices
  via `onnotice`. New `tests/integration/live_setup_test.ts`: an unheard error,
  a role without REPLICATION told once and recovering on
  `ALTER ROLE … REPLICATION`, and a revoke mid-stream said once. Docs: README,
  querying, live-queries, deployment.

### B154 — type-checking grows quadratically with the table count: a 1,000-table project takes 31–56 s, and `generate` / `migrate` take 33 s, invisible to the instantiation gate (landed 2026-09-29)

- **What a user feels:** check time on the Node build (tsc 5.9) for the base
  file alone, plus `createClient`, plus a 21-query consumer on small models:

  | tables | base file | + createClient | + 21 queries | instantiations |
  | ------ | --------- | -------------- | ------------ | -------------- |
  | 50     | 0.79 s    | 1.43 s         | 2.68 s       | 345K           |
  | 200    | 2.33 s    | 2.79 s         | 7.30 s       | 609K           |
  | 500    | 7.90 s    | 12.30 s        | 13.46 s      | 1.14M          |
  | 1000   | 31.2 s    | 31.6 s         | 35.1 s       | 2.01M          |

  Through the source import (the Deno path) the 1,000-table consumer takes 56 s.
  Instantiations stay linear while time goes quadratic, so `bench:types` never
  notices; its ungated `registry` step shows the same curve (4.9 / 7.2 / 15.9 /
  33.2 s). `cosmo generate` is 2.2 / 4.2 / 12.7 / 33.1 s, and every `migrate`
  that applies a file costs the same (33 s at 1,000), because 9.7 of 13 s at 500
  tables is `getSemanticDiagnostics(base)` (`extract.ts:82`, B71's gate), which
  is this cost again. The editor's first completion inside `where:` took 4.3 s
  at 50 tables and wasn't measured larger. At 1,000 it very likely stalls for
  tens of seconds.
- **Where:** a CPU profile of `generate --check` at 500 tables:
  `checkTypeArgumentConstraints → getTypeOfMappedSymbol → isTypeAssignableTo`,
  with self time in `getUnionOrIntersectionProperty`. The mapped types are
  `KeyOfType` / `KeyNotOfType` (`src/types/core.ts:536/543`), behind `ScalarKey`
  and `RelationKey`. Each `BelongsTo` into the hub is a distinct
  `Hub & BelongsToTag<…>`. Testing it `extends Scalar` resolves all N of the
  hub's members, so N tables pay N each. The relation wrappers' constraints
  (`core.ts:458–495`) ask first, and `createClient` asks again through
  `ModelsCombined` / `ScalarsOption`.
- **Candidate fix (tried on a scratch copy; the type suite passes):** in both
  selectors, test `[Obj[Key]] extends [never]`, then
  `[Obj[Key]] extends [RelationBrand]`, before the structural test.
  `RelationBrand` is a _non-generic_ union of the five tag discriminants
  (`__hasOne`, `__hasMany`, `__oneThrough`, `__manyThrough`, `__belongsTo`).
  Using `RelationTag` makes the tags' defaults circular (TS2315, 509 errors).
  Every `KeyOfType` call site selects a column kind, so no answer changes.
  Measured: the base file goes 31.2 → 6.0 s and v2 35.1 → 13.4 s at 1,000 (2–5×
  faster at every size), while instantiations go _up_ 7–40 % (2.01M → 2.22M). So
  `bench/types.ts` needs a time- or relation-count-based gate for the registry
  step, and its ceilings re-baselined. Pins: a `type-tests.ts` case, and a
  `bench:types` step that would have caught this. Also consider caching
  `generate --check`'s base-file verdict by hash in `migrate`.
- **Repro:** `probe/round5/scale/tscn.sh h1000 models.base.ts` (schemas in
  `scale/sql/`, generator `scale/gen.ts`). The candidate is
  `scale/candidate-keyoftype.diff`.
- **Built 2026-09-29** (one pass, B152–B168). The candidate diff as found
  (`RelationBrand` asked first in `KeyOfType`/`KeyNotOfType`). Measured on
  `bench/types.ts`'s own fixture: a 1,000-table registry 33.7 → 10.0 s, with
  queries 40.6 → 15.4 s; 500 tables 13.1 → 6.5 s. `bench/types.ts` now also
  records tsc's "Assignability cache size", which is deterministic and sees the
  quadratic (74.5K → 37.7K at 200 tables); it is gated at 41.5K for the registry
  step. `createClient`'s ceiling was re-baselined 166K → 192K (174.4K with
  B154 + B155) and "three more queries" lowered to 67K. **Not done:** caching
  `generate --check`'s base verdict in `migrate`. The check is 3× faster now,
  and a cache is more state to invalidate.

### B155 — `createClient` costs ~210 instantiations per label of each distinct enum: 100 enums of 96 labels is one 2.06M-instantiation statement, 34 s and 1.8 GB (landed 2026-09-29)

- **What a user feels:**

  | schema (Node build)             | createClient adds | check  | tsc memory |
  | ------------------------------- | ----------------- | ------ | ---------- |
  | h50                             | 53K               | 1.4 s  | 152 MB     |
  | 100 enums × 6 labels            | 163K              | 3.0 s  | 272 MB     |
  | 100 enums × 24                  | 543K              | 8.4 s  | 714 MB     |
  | 200 enums × 12                  | 567K              | 12.3 s | 686 MB     |
  | 100 enums × 96                  | 2.06M             | 33.9 s | 1.83 GB    |
  | one 250-label enum, 100 columns | 149K              | 2.6 s  | 246 MB     |

  The cost is linear in labels summed over _distinct_ enum types. One shared
  enum costs nothing extra. By extrapolation (not run), ~24,000 distinct labels
  would put one statement past the 5M cap (TS2589). With queries, el96 reached
  3.21M and 39 s.
- **Where:** all of it is `ScalarsOption` (`src/types/client.ts:985`). Inside
  it, `OpaqueKey` (`client.ts:933`) computes
  `Unwrap<NonNullable<col>, OpaqueTag>`, which on `Enum<E>` distributes over
  every label through the ~20-branch `Unwrap` chain (`core.ts:722`). In el24 the
  `ModelsCombined` constraint adds 10K and `ScalarsOption` 543K.
- **Candidate fix (not yet verified):** a non-distributive guard
  `[NonNullable<Model[Key]>] extends [EnumTag] ? never : …` before the `Unwrap`.
  B75's objection to asking the tag directly (every wrapper would need to be an
  intersection) doesn't apply to a guard that only skips enums. Pin a
  `bench/types.ts` step with many distinct enums.
- **Repro:** `probe/round5/scale/tscn.sh el96 v1.ts`. `tscn.sh el24 pb.ts`
  isolates the cost.
- **Built 2026-09-29** (one pass, B152–B168). The guard as proposed,
  `[NonNullable<Model[Key]>] extends [EnumTag] ? never` ahead of the `Unwrap` in
  `OpaqueKey`. 100 enums × 24 labels: 1.19M → 173K instantiations, 14.5 → 5.1 s,
  930 → 257 MB. It costs ~40 instantiations per table elsewhere. New gate
  `{ tables: 100, enums: 100 }` on `createClient`: 599K before, 96.9K after,
  ceiling 107K. `--enums=N` in ad-hoc mode. A type-test pins Enum beside Opaque
  in every wrapper.

### B156 — a connection URL with a malformed port is printed in full, password included, by the CLI and by `createClient` (landed 2026-09-29)

- **What a user hits:**
  `cosmo pull --url 'postgres://postgres:PWSECRET@127.0.0.1:notaport/x'` prints
  `cosmo: TypeError: Invalid URL: 'postgres://postgres:PWSECRET@127.0.0.1:notaport/x'`.
  The same happens when the URL comes from `$DATABASE_URL`, and
  `createClient({ connection: '…:bad/x' })` throws a `TypeError` whose
  `.message` holds the password. That lands in CI logs and crash reports.
  `specs/cli.md:102–109` and `docs/errors.md:405–410` (B72) promise the URL is
  never repeated. Refused connections, DNS failures, a wrong password,
  `mysql://` and a `%zz` escape all hold.
- **Where:** `src/client/options.ts:177` (`connectionUrlMiss`) and
  `src/cli/config.ts` (`connectionUrl`) check only the scheme. The driver's
  `new URL()` then throws with the whole string, and `src/cli/main.ts:394–397`
  (`report`) prints any codeless error as `cosmo: ${String(error)}`.
- **Candidate fix:** in both checks, parse the URL the way the driver does (or
  wrap the `postgres()` construction), and refuse by source name ("the `--url`
  flag" / "`DATABASE_URL`") without the text. As a backstop, `report` never
  echoes a codeless message containing `://`. Pins:
  `tests/integration/config_test.ts` and the options unit test.
- **Repro:** `probe/round5/hostile/q/conn.ts`.
- **Built 2026-09-29** (one pass, B152–B168). `options.ts#driverReads` mirrors
  the driver's `parseUrl` (first host, `%`-decode, `new URL`, userinfo decode),
  and `connectionUrlMiss` uses it after the scheme check. The CLI and
  `createClient` both refuse by source name. Backstop: `main.ts#report` masks
  `//user:pass@` in any codeless error. Pins: `client_options_test.ts` (port,
  host escape, password escape, bad IPv6) and `cli_test.ts` (`--url` and
  `$DATABASE_URL`, no `PWSECRET` in stderr).

### B157 — a `.` in a table, column or schema name is quoted as two identifiers: the model can't be read or written, and one such table stops `subscription-setup` for every table (landed 2026-09-29)

- **What a user hits:** with
  `CREATE TABLE "v1.2" (id int PRIMARY KEY, "a.b"
  text)` and
  `plain("x.y" int REFERENCES "v1.2")`, pull and generate succeed and the entry
  type-checks. Then:
  - `v12.findMany` fails with
    `cross-database references are not implemented:
    "public.v1.2"`; the SQL
    is `from "public"."v1"."2"`.
  - `plain.findMany` fails with `syntax error at or near "."`; the SQL is
    `"t0"."x"."y" as "x"."y"`.
  - `subscription-setup` fails with the same `0A000`, and no publication is
    created at all.
- **Where:** cosmo quotes single names with the driver's `sql(name)`, and
  postgres.js's `escapeIdentifier` (`node_modules/postgres/src/types.js:216`)
  turns `.` into `"."`. The call sites are across `compile.ts`, `mutate.ts`,
  `where.ts`, `agg.ts` and `cli/subscription.ts:155/182/190`.
  `specs/column-refs.md:189` assumes property names have no dot, but pull's
  camelCase keeps one.
- **Candidate fix:** a cosmo identifier helper for single names
  (`sql.unsafe(quoteIdent(name))`, reusing `client/qualify.ts:49`), and
  `ident(schema).ident(table)` for qualified ones. Every `sql(<metadata name>)`
  moves to it. Pins: a dotted table, column and FK in `shapes_test.ts`, and
  `subscription_test.ts`.
- **Repro:** `probe/round5/hostile/d*.sql`, `d/`.
- **Built 2026-09-29** (one pass, B152–B168). `client/names.ts#ident(sql, name)`
  keeps the driver's own `Identifier` and replaces its text only when the name
  holds a `.`, so the cache renderer is unchanged. About 170 `sql(name)` sites
  in `compile`/`mutate`/`context`/`agg`/`cli/subscription` moved to it
  mechanically. Qualified names are two idents; the publication list is joined
  fragments, and set keys use `JSON.stringify([schema, table])`.
  `--replica-identity-full <schema.table>` keeps the driver's split (that is the
  flag's syntax). **Known limit:** a dotted _schema_ name still misparses in the
  self-write keys (`schema.table` split at the first dot), which only loses the
  fast path; the stream still marks. Pins: dotted table, column and FK read,
  write, update, filter and delete in `shapes_test.ts`, and a
  `subscription-setup` over them. `specs/column-refs.md` corrected: pull does
  keep dots.

### B158 — request-shaped queries mint unbounded prepared statements: ~45 KB of client heap and ~33 KB of server memory per distinct shape, per connection (landed 2026-09-29)

- **What a user hits:** an app that passes request JSON through as a query (a
  filter UI, a GraphQL layer) makes a new statement for every distinct `OR`
  width, nesting, and `select`/`include`/`orderBy` key set. On one connection:

  | shapes | heap after GC (cache on) | heap after GC (cache off) | `prepare: false` |
  | ------ | ------------------------ | ------------------------- | ---------------- |
  | 2,000  | 402 MB                   | 105 MB                    | 11 MB            |
  | 4,000  | 493 MB                   | 196 MB                    | 11 MB            |

  At 4,000 shapes:
  `cosmoCacheSize: 512, serverPrepared: 4003, backendMemMB:
  132, rssMB: 1446`.
  It stays until the driver's `max_lifetime` (30–60 min) retires the connection,
  and it multiplies by the pool size. The 512-entry statement cache is bounded
  by count, not bytes, and held ~350 MB here (~600 KB per heavy entry).
- **Where:** the driver's per-connection `statements` map
  (`../postgres/src/connection.js:86,690`) never evicts. Every cosmo dispatch is
  prepared (`src/client/cache.ts:514–621`), and the LRU caps entries
  (`cache.ts:500–535,680`).
- **Candidate fix, to decide between:**
  - a byte bound on the statement cache;
  - unprepared dispatch until a shape is seen N times (postgres.js takes
    `prepare` per query);
  - an evict / `DEALLOCATE` hook in the fork, tied to cosmo's LRU eviction.

  Also document it in `docs/deployment.md` and `specs/statement-cache.md`,
  together with B159's caps.
- **Repro:** `probe/round5/hostile/q/shapes*.ts`.
- **Built 2026-09-29** (one pass, B152–B168). Chosen: the byte bound **and**
  prepare-on-second-use with a per-client budget (`cache.maxBytes` 64 MiB,
  `cache.preparedShapes` 512). No fork change. `entryBytes` is calibrated on V8:
  320 B per recorded value-tree node (the dominant term; `Recording.nodes`
  counts them), plus keys, 4× text and extraction steps. Probe `shapes5` at
  4,000 shapes: 42 server-prepared statements (was 4,003), 2 MB backend (132),
  86 MB heap flat (336–493). Bypassed compiles and the cache-off path keep the
  driver's default. The `DEALLOCATE` hook was not needed.
  `$metrics().cache.bytes` / `.prepared` added. Pins: `cache_test.ts` (first use
  unprepared, second prepared, budget, bypass prepared, byte eviction, oversized
  bypass, knob validation). The unit suites compare counters through
  `util.ts#counters`.

### B159 — `include` / `select` depth has no cap: a 2.2 MB request costs 8 s of synchronous compile and 3.3 GB before it is refused (landed 2026-09-29)

- **What a user hits:** on 50 owners, 2k posts, 20k comments and 4k tags, with
  every relation included at each level and `_count` everywhere:

  | depth | compile  | SQL     | params  | outcome                                        |
  | ----- | -------- | ------- | ------- | ---------------------------------------------- |
  | 3     | 3 ms     | 7 KB    | 86      | Postgres 5.1 s                                 |
  | 4     | 3 ms     | 15 KB   | 202     | Postgres 29.4 s                                |
  | 12    | 1,461 ms | 8.8 MB  | 105,080 | refused after 2.1 s (`binds more than 65,534`) |
  | 14    | 8,105 ms | 42.6 MB | 494,818 | RSS 3,306 MB (a 2,270 KB request)              |

  The compile blocks the event loop. A to-many include has no row cap either: 50
  owners returned all 20,000 comments. `AbortSignal.timeout` does stop the
  Postgres side.
- **Where:** `MAX_FILTER_DEPTH` (`src/client/context.ts:862`, B136) covers
  filters only. The parameter limit is checked only after the whole statement is
  built.
- **Candidate fix:** an include/select depth cap beside `MAX_FILTER_DEPTH`,
  refused with a named `CosmoError`. A running parameter count that refuses at
  65,534 during compile. And a guide section, "taking request JSON", listing
  what an app must cap (include depth and width, `pageSize`, a `signal` timeout,
  subscriptions per caller, B158's shapes).
- **Repro:** `probe/round5/hostile/q/cost*.ts`.
- **Built 2026-09-29** (one pass, B152–B168). `MAX_INCLUDE_DEPTH` 16 and
  `MAX_RELATION_VALUES` 1,000 (`compile.ts#relationBudget`, on `aliases`'
  per-statement object), plus a running count in `param`/`params` refusing past
  `PARAM_CEILING` (moved to `context.ts`, re-exported from `mutate.ts`). The
  probe fan-out refuses at depth 9 (1,425 scopes at depth 8, 84 ms). A 70K `OR`
  refuses at ~0.45 s where a 300K one used to take 2 s to build first. Pins:
  `input_refusals_test.ts`; the e2e B136 test still sees its message. The
  "taking request JSON" section is in `deployment.md`.

### B160 — `npx cosmo` / `deno run -A npm:cosmo` fetch an unrelated public npm package when the local install is missing (landed 2026-09-29)

- **What a user hits:** after a failed or skipped install, `npx cosmo --help`
  says `npm error could not determine executable to run`. On Deno,
  `deno
  install` warns `Not implemented scheme 'github'` and exits 0, and then
  `deno run -A npm:cosmo` downloads `registry.npmjs.org/cosmo/-/cosmo-1.0.0.tgz`
  (a 2022 package by another maintainer). It fails today only because that
  package has no bin. If it ever gains one, the README's `-A` line runs
  third-party code with every permission.
- **Where:** `README.md:198-229`, `docs/live-queries.md:30`.
- **Candidate fix:** docs use `pnpm exec cosmo` (as examples/blog's README
  already does) and, on Deno, a `deno.json` task running
  `./node_modules/cosmo/dist/cli/main.js`. Say that `deno install` can't fetch
  `github:` dependencies, so pnpm does the install. Longer term, publish under
  an owned scope or reserve the name; that's the user's call.
- **Built 2026-09-29** (one pass, B152–B168). Docs only: README and every guide
  use `pnpm exec cosmo`. Deno runs `./node_modules/cosmo/dist/cli/main.js`
  through a `deno.json` task. The README says why (npm's `cosmo@1.0.0`) and that
  `deno install` cannot fetch `github:`. **Decided 2026-09-30 (the user):**
  cosmo is not published to npm, so neither a scope nor a reserved name. The
  docs-only fix is the whole item.

### B161 — a `$sql` / `orderBy.$sql` / `CustomSql` builder that returns a plain string type-checks and is bound as a value: `false` in a `where`, every row under `NOT` (landed 2026-09-29)

- **What a user hits:** a forgotten `sql` tag, `$sql: (col) => \`${col('name')}
  = ${term}\``, passes `deno check`. It
  compiles to `where ($1)`with`["[object Promise] =
  alpha"]`and returns 0
  rows (the driver serializes a boolean parameter as`x
  === true ? 't' :
  'f'`).
  Under`NOT`it matches 6 of 6 rows, so a`deleteMany`written that way
  removes every row. An`orderBy`builder returning a string sorts by`($1)`without error.`orderBy:
  { $sql: { expr: 'x' } }`throws the raw`TypeError: entry.expr is not a
  function`(in`groupBy`too). A`CustomSql` resolver returning a string fails with
  a misleading "the column's type changed" message with an empty type slot.
- **Where:** `src/types/inputs.ts:110–113`, where `RawFragment` returns
  `unknown` (as `specs/raw-sql.md:80,107` specifies). `src/client/where.ts:1383`
  wraps whatever comes back, and `compile.ts:1585` calls `entry.expr` unchecked.
- **Candidate fix:** refuse a non-fragment result with a `CosmoError` at
  `where.ts:1383`, `compile.ts:1585`, the agg path, `custom.ts` and `$raw`, and
  check that `expr` is a function. Type the builder's return as the driver's
  fragment type, with a `@ts-expect-error` pin in `type-tests.ts` and an update
  to `specs/raw-sql.md`.
- **Repro:** `probe/round5/hostile/q/raw*.ts`.
- **Built 2026-09-29** (one pass, B152–B168). `RawFragment`, `RawSource` and
  both `CustomSqlResolver.sql` forms now return `Fragment`.
  `context.ts#userFragment` refuses a non-fragment (prototype check against
  ``sql```) at``where.ts``
  $sql`, `compile.ts` `orderBy.$sql`(also a non-function`expr`, which covers groupBy's order),`colRef`'s CustomSql, and`$raw`. Pins:`raw_test.ts`and three`@ts-expect-error`cases plus a CustomSql one in`type-tests.ts`.`specs/raw-sql.md`and`custom-columns.md`
  updated. Breaking, in the changelog.

### B162 — a table missing from `Models`, or a stale artifact, reads as `undefined` and `unknown relation`, and nothing says "register it" or "run `cosmo generate`" (landed 2026-09-29)

- **What a user hits:**
  - After a migration adds `attachments`, `pull` appends an `Attachment` stub
    ("register each in `Models`"), but the migrate hand-off prints
    `generate
    --check … is current`. `generate` prints `7 models` for 8
    tables, and `task.findMany({ include: { Attachments: true } })` passes tsc
    and throws `cosmo: unknown relation task.Attachments`. A partial
    registration fails the same way.
  - After a column is added and `generate` skipped (migrate did say "stale"),
    `findOne` returns `priority === undefined` for a field typed `number`. A
    write or filter says `cosmo: unknown column task.priority`, and a model the
    artifact lacks gives the raw
    `TypeError: Cannot read properties of undefined
    (reading 'findMany')`.
- **Where:** `src/cli/generate.ts` (no check of relation targets against
  `Models`), `src/client/mod.ts` (plain-object model accessors), and
  `src/client/schema.ts:385` (the `unknown column` message). B1's fallback and
  B133 are the by-design type-level cases; B62 covers the opposite drift.
- **Candidate fix:** `generate` warns about each relation whose target model
  isn't registered, and names the `Models` line to add. The migrate hand-off
  counts unregistered pulled tables. The client's model accessor is a proxy that
  throws "no model 'task' in the metadata artifact — re-run cosmo generate".
  `unknown column` / `unknown relation` add the same hint when the base cache
  knows the name.
- **Repro:** `probe/round5/onboarding/app` (the attachments migration).
- **Built 2026-09-29** (one pass, B152–B168). `generate` reports every
  unregistered pulled base on stderr (new `warn` option; ad-hoc JSON stays
  clean), naming the dropped relations and the scaffold's own entry names
  (`entryNames`, keys deduped). The migrate hand-off prints the same through
  `generate --check`. The client wraps each base client in a `Proxy`: a
  lowercase unknown name returns a stand-in whose members throw "no model 'x' in
  the metadata artifact…"; probe names (`then`, `toJSON`, …) and `$`-names stay
  undefined. `unknown column`/`unknown relation` with no near name add the
  stale-artifact hint (exact-match tests updated). Pins: `generate_test.ts` and
  `client_options_test.ts`.

### B163 — `docs/deployment.md`'s own-driver snippet can't be followed as written (landed 2026-09-29)

- **What a user hits:** `import postgres from 'postgres'`
  (`deployment.md:39-67`) fails with TS2307 and `ERR_MODULE_NOT_FOUND`, because
  pnpm doesn't hoist the fork, a transitive dependency. The obvious fix,
  `pnpm add postgres`, installs upstream 3.4.9. tsc then gives 40 lines of
  `Sql<{}> not assignable to Sql<{}>`, and with the types forced a live query
  emits `Cannot read properties of undefined (reading 'resumed')`. With the fork
  added directly and the snippet's exact options, the live query errors
  `…configured with publications: "alltables" — construct it with
  publications: 'cosmo'`,
  and the snippet has no `publications`.
- **Candidate fix:** docs show
  `pnpm add
  postgres@github:ibrahimthecosmic/postgres#v3.8.5` and add
  `publications: 'cosmo'`. `createClient` detects a driver instance that isn't
  the fork (no `subscribe('transaction')`) and throws, naming the fork.
- **Repro:** `probe/round5/onboarding/own`.
- **Built 2026-09-29** (one pass, B152–B168). `options.ts#nodeMiss` refuses a
  `postgres()` instance whose options lack the fork's `subscribe_raw`, naming
  `pnpm add postgres@github:ibrahimthecosmic/postgres#v3.8.5` (the version is in
  the message; bump it with the fork). `deployment.md`'s snippet gains the
  install line and `publications: 'cosmo'`. Pin: `client_options_test.ts`
  (connection and a replica).

### B164 — no from-zero guide, and the install and toolchain facts a newcomer needs are unwritten (landed 2026-09-29)

- **What a user hits:**
  - `docs/README.md:5-6` points to "the schema round trip" in the README, which
    has no walkthrough.
  - Nothing says to hand-write `cosmo.json` (`cosmo init` gives unknown
    command), to create the schema through `migrate`, or that `generate` and
    `subscription-setup` follow the first migrate.
  - Nothing says which devDependencies and tsconfig to use. TypeScript 7
    (today's `latest`) needs `"types": ["node"]`, or it gives
    `TS2591 Cannot find name
    'node:process'`. `deno check` with
    `nodeModulesDir: manual` needs `@types/node` in package.json.
  - Install paths: npm without pnpm on PATH fails with
    `git dep preparation
    failed … pnpm: not found`, because `prepare` is
    `pnpm run build`. `require('cosmo')` gives `ERR_PACKAGE_PATH_NOT_EXPORTED`,
    and ESM-only is never stated. Node 24 works unannounced, though the floor
    is 26.
  - `bigserial` ids become `bigint`: `JSON.stringify(rows)` throws, and
    `where: {
    id: Number(param) }` is a long TS2322. Every guide's schema
    uses `serial`, and only `postgres-types.md:512` says so.
- **Candidate fix:** a `docs/getting-started.md` (~60 lines, following this
  run), listed first in `docs/README.md`. A README table of devDependencies and
  a known-good tsconfig. State ESM-only, the npm-needs-pnpm fact (or `prepare`
  as plain `tsc`), and "tested on 26; 24 works" (not a proposal to drop
  anything). A "bigint ids" note in querying.md. Consider a `default` export
  condition for `require(esm)` (unverified).
- **Repro:** `probe/round5/onboarding/{app,npmapp,nopnpm-bin,cjs,n24,tsinit}`.
- **Built 2026-09-29** (one pass, B152–B168). `docs/getting-started.md` (listed
  first in `docs/README.md`), and in the README: pnpm-only install and why,
  ESM-only, Node 26 tested / 24 works (nothing dropped), a devDependencies table
  and a known-good `tsconfig` with `types: ["node"]`. A "`bigint` ids" section
  in `querying.md`. **Not done:** a `default` export condition for
  `require(esm)` (unverified, and ESM-only is now stated).

### B165 — nested-write shapes differ by relation kind, only HasMany's is shown, and many-to-many arrives as `<Target>Via<Join>`, which the docs say is hand-declared (landed 2026-09-29)

- **What a user hits:**
  - `docs/querying.md:469-525` shows only HasMany's `create: { data: [...] }`.
    To-one takes the bare payload: `Profile: { create: { data: { bio } } }`
    fails tsc with the opaque
    `… & UnknownQueryKey. Property ''unknown query
    key'' is missing`, and on
    Node throws `unknown column profile.data`.
  - The through create, `create: { data: [{ relation: {…}, join? }] }`, is
    written nowhere in docs/ or specs/. Its runtime message is good.
  - `docs/schema-workflow.md:217-223` implies pull emits only
    BelongsTo/HasOne/HasMany. But `src/cli/relations.ts:209-212` always emits
    `LabelsViaTaskLabels` for a join table.
  - Renaming it with `extends Omit<TasksBase,'LabelsViaTaskLabels'>` gives the
    misleading `Models entry 'task' does not extend a pulled base interface`.
    What works (undocumented) is a second `Labels: HasManyThrough<…>` beside the
    pulled one.
- **Candidate fix:** a table in querying.md with each relation kind's create,
  connect and update shapes. The unknown-key diagnostic names the key. Document
  the Via rule and the alias recipe in schema-workflow.md, and consider emitting
  the plain name when it's uncontested. `generate` says Omit on a relation isn't
  supported.
- **Repro:** `probe/round5/onboarding/app/src`.
- **Built 2026-09-29** (one pass, B152–B168). Docs: a per-relation-kind payload
  table and a to-one create example in `querying.md`, and "Join tables `pull`
  finds" (the `Via` rule and the alias recipe) in `schema-workflow.md`. Code:
  `UnknownQueryKey<K>` names the key (`unknown query key: data`), and `generate`
  names an `Omit`/`Pick` of a pulled base with the recipe. **Decided against:**
  emitting the plain name when uncontested; it would rename relations in every
  consumer on the next pull.

### B166 — no escaped case-insensitive substring match, and the Prisma guide maps `mode: 'insensitive'` to raw `iLike` (landed 2026-09-29)

- **What a user hits:** `contains: '%'` correctly matches only `100%`. But
  `docs/from-prisma.md:97,110` maps Prisma's `contains` + `mode: 'insensitive'`
  to `iLike: '%x%'`, where a `%` or `_` from a request matches every row. Prisma
  escapes this case, so a migrating app keeps its call shape and silently loses
  the escaping.
- **Where:** `src/client/where.ts:469–513` (only `contains`/`startsWith`/
  `endsWith` get `likeEscape`, line 277). `mode` is refused.
- **Candidate fix:** add `iContains`/`iStartsWith`/`iEndsWith` (or accept
  `mode: 'insensitive'`), compiled to `ilike` with `likeEscape`, in both the
  type layer and the live matcher. Or export `escapeLike`. Correct the Prisma
  guide and `querying.md`, and say plainly that `like`/`iLike`/`similarTo` take
  patterns.
- **Repro:** `probe/round5/hostile/q/ops.ts`.
- **Built 2026-09-29** (one pass, B152–B168).
  `iContains`/`iStartsWith`/`iEndsWith` in the string roster (`ilike` over
  `likeEscape`d values; `lower()`-based column-ref forms) and in
  `StringOperators`, plus the JSON string-mode inference list. The live matcher
  needed nothing (it narrows on equality only). `from-prisma.md` maps
  `mode: 'insensitive'` to `iContains`, and `querying.md` says which operators
  take patterns. Pins: `where_test.ts` (escapes, refs) and `read_test.ts` (case
  and `%`/`_` on real rows).

### B167 — the guides never say that errors and hook events carry row values, and the observability example logs the whole error object (landed 2026-09-29)

- **What a user hits:** a check violation printed with `console.error(err)`
  shows `Failing row contains (56, c@x, SECRETVAL-pw…)`: every column, not only
  the constrained one. A unique violation's `JSON.stringify(err)` includes
  `cause.detail: "Key (email)=(SECRETVAL) already exists."`, and a `DataError`
  has the value in `.message` and `.stack`. 6 of 7 failing hook events carry it
  in `params` (documented). `docs/observability.md` shows
  `console.error(…, event.error)`.
- **Decided already:** values are user data kept in `cause`
  (`specs/errors.md:54,291`). This item is only the docs and the example.
- **Candidate fix:** a "what errors and events contain" section in
  `docs/errors.md` and `docs/observability.md`, and the example logs
  `message`/`code`. Optionally, `DatabaseError#toJSON` drops `cause.detail`.
- **Repro:** `probe/round5/hostile/q/leak*.ts`.
- **Built 2026-09-29** (one pass, B152–B168). Docs only: "What errors contain"
  in `errors.md`, "What the events carry" in `observability.md`, and its example
  now logs name and code. The optional `DatabaseError#toJSON` was not built:
  values in `cause` are decided (`specs/errors.md:54`), and the docs say how to
  log.

### B168 — small things found at the edges (landed 2026-09-29)

- **`--tenant-key` on a 63-byte table name** fails with
  `relation "zzz…"
  already exists (42P07)`: the index name `${table}_cosmo_ri`
  (`src/cli/subscription.ts:506`) truncates to the table's own name. Postgres's
  truncation NOTICE is dumped as a raw object (the CLI pool has no `onnotice`),
  and the "skipped" hint is unquoted SQL (`ALTER TABLE public.Mixed Case …`).
  Fix: shorten the index name to 63 bytes with a short hash, set `onnotice`, and
  quote the hint.
- **The entry scaffold writes duplicate `Models` keys:** tables `"foo bar"`,
  `foo_bar`, `"fooBar"` and `"FooBar"` give four `fooBar:` keys (`TS2300` ×4),
  because `renderEntryScaffold` camelCases after `entryNames` deduped. `--split`
  writes `Foobar.ts` and `FooBar.ts` for `foobar` + `foo_bar`, which collide on
  macOS and Windows. Fix: dedupe after camelCasing, and on lowercased file
  names.
- **`generate` hides an unresolved import:**
  `import type {…} from
  'cosmo/types'` (a wrong subpath) gives
  `Models entry 'user' has no
  withRelations slot (use ModelEntry<Model>)`,
  because the extractor runs before semantic diagnostics
  (`src/cli/extract.ts:56-83`). Fix: report TS2307/TS2792 first.
- **A 1,600-column table** costs ~117K instantiations per query (against ~12K on
  a small model). It's linear, and every CLI command handles it. A note in
  `docs/typing.md`, not a fix.
- **Doc nits:**
  - Every guide preamble imports `./custom.ts`, so a copied preamble gives
    TS2307 on a schema without custom columns. Show the minimal
    `createClient<Models>({ connection, metadata })`.
  - `querying.md:518`: the "BelongsTo/HasOne bare payload" comment sits over a
    HasMany update.
  - `querying.md:456`: indexes `perAuthor[0]` under "a group always has rows",
    and it threw on the blog seed.
  - `seeding.md:132`: the bare seed function fails strict mode (TS7006).
  - `$verify()`'s headline says "re-run pull + generate" for a setting-only
    difference.
  - `docs/relay.md:114,472` link `#running-a-pair-failover`, but the heading is
    `#running-a-set-failover`.
  - `transactions.md:47` uses slug `'hello'`, but the blog seed has
    `'hello-cosmo'`.
- **Built 2026-09-29** (one pass, B152–B168). All built. Tenant index name ≤ 63
  bytes via prefix + 8-char sha256 (`tenantIndexName`; `hasIndex` now computed
  from the table's index list), `onnotice`, quoted hints. Scaffold `Models` keys
  deduped after camelCase (`emit.ts#modelKeys`, shared with the appendix);
  `--split` file names unique ignoring case and apart from `enums.ts`/`mod.ts`.
  TS2307/TS2792 reported when extraction fails, not before it: asking the
  checker for diagnostics first reordered an artifact's i18n columns
  (`roundtrip_test` caught it), which would have made every such artifact stale.
  The 1,600-column note is in `typing.md`. Doc nits: preambles say once that
  `custom` is only for schemas with custom columns (README,
  `schema-workflow.md`, `getting-started.md`) rather than editing 27 preambles;
  the `querying.md` comment moved and `perAuthor` is iterated; the `seeding.md`
  parameter is typed; `relay.md` anchors fixed; `transactions.md` uses
  `hello-cosmo`. `$verify()`'s headline for a settings-only mismatch names no
  regeneration (`verify_test.ts`). Also found while building: a publication
  reconcile whose every table was missing used to send an empty `FOR TABLE`
  list; it is now a `CliError`.

## The suite on a loaded runner (found cutting v0.13.0, 2026-09-29)

### B151 — e2e and unit tests that assume a fast machine redden CI now and then (landed 2026-09-29)

Cutting v0.13.0 sent the whole suite through the PG 13–17 matrix on GitHub's
runners and through khidmat's Node job at a load average near 3 on 4 cores. Six
tests failed across three runs, each in a different place and none a product
bug. Each assumed an ordering or a deadline that a fast machine always meets:

| Test                                     | Assumption                                                        | Fixed in  |
| ---------------------------------------- | ----------------------------------------------------------------- | --------- |
| `write_integrity` B122 in-transaction    | `$transaction` passed as a value starts after the lock is held    | `904810f` |
| `faults` steps 2–4                       | the kill's rejection waits for `killSleeper()` to return          | `904810f` |
| `live_test` throttle `last=false`        | the burst's last write reaches the stream before a mid-burst emit | `904810f` |
| `read_cache` "somebody else's write"     | the step's read is admitted (no stray mark lands mid-flight)      | `24e310f` |
| `relay_test` durable-slot restart        | the client reconnects inside a 500 ms start-up grace              | this item |
| `replicas_test` "never catches up" (Bun) | two 5 ms polls fit into a 30 ms timeout                           | this item |

Each fix was proven by forcing the slow interleaving (a `sleep` at the racy
point, or a 1 ms grace) and watching the old test fail the way CI did, except
`read_cache`, which is diagnosed from `read-cache.ts`'s flight/dirty path.

The rest of the suite likely holds more of these. The candidate fix is an audit
plus a way to find them before CI does:

1. **Grep for the shapes above.** Short deadlines (`lsnTimeout`, `graceMs`,
   `throttle`, `sleep(n)` followed by an assertion instead of a wait on the
   cause), a promise meant to reject that gets its handler after an `await`, an
   eager API (`$transaction`, `$raw` adopted into one) passed where a lazy query
   is expected, and a step that assumes an entry or registration exists without
   checking.
2. **A loaded local run.** Run `deno task test` and `pnpm test` with every core
   busy (the 2026-09-29 runs used one `while :; do :; done` per core), or the
   Postgres container limited with `docker update --cpus 1 cosmo-postgis`. Did
   not reproduce `read_cache` in 15 loaded runs, so this finds some, not all.
3. **Keep deadlines out of the product claims.** A pin that depends on
   replication delivery timing belongs in a unit test against the engine (as
   `live_engine_test.ts` now pins `last=false`). The e2e step keeps only what
   timing cannot break.

Not a release blocker: every failure was a test's, and v0.13.0 shipped with the
matrix green once the first three were fixed.

- **Built 2026-09-29** (the audit). Two new harness helpers in
  `tests/integration/util.ts`:
  - `statementGate(url, key)`: a statement whose SQL takes
    `pg_advisory_xact_lock_shared(key)` waits there while the test holds the
    key. `untilHeld()` polls `pg_locks` for the waiter, which is proof that the
    snapshot was taken and the slot is held. It replaces a `pg_sleep(0.4)` hog
    in five steps that assumed their writes and the replication of those writes
    would land inside the 0.4 s: `keyed_test` "a row that left" and "a fallback
    after its destroy", `live_test` "redundant marks", and `membership_test`
    "race" and "patch during a refresh". Each write in those steps now also
    waits until its mark reaches the client (`$metrics().live.marks`, or
    `transactions` for the rename that must arrive mid-statement). The one timer
    left is the client's own 30–40 ms window, now with a 300 ms margin, which
    the database's speed cannot move. The steps that use `slowCustom` for
    ambient slowness only (late joiners, "slow-a/slow-b") keep `pg_sleep`:
    nothing they pin depends on where a write lands.
  - `untilStreaming(admin)`, scoped to the database. Ten hand-rolled gates
    (canonical, precision, limits ×2, relation_agg ×2, refs_structured,
    subscription, live B104, replicas' own helper) asked `pg_stat_replication`,
    which lists the whole cluster, so a stream another file's client had left
    running passed the gate before this client's stream was up. Proven with a
    `pg_recvlogical` stream held in a second database: the old query answered 1
    and the scoped one 0. It surfaced as `live_test` B104 "a burst destroyed
    together" failing after an earlier step in the same file had leaked its
    client.

  Also fixed:
  - `migrate_test` race guard: it committed the held ledger row after a fixed
    400 ms. A runner slower than that read the ledger after the commit, found
    the file applied and exited 0. It now commits once the runner waits on the
    lock. Forced: the old test with a 0 ms pause fails "loser exits 1".
  - `limits_test` B149 and `live_engine_test` backoff: both counted attempts
    inside a fixed wall time, where a slow machine gives fewer (e2e) or a
    stretched loop gives more (unit). Both now assert each gap is at least its
    backed-off delay (100 · 2^k ms), which load can only lengthen.

  Forcing, per the method above: a 700 ms `sleep` before the delete (keyed) and
  before `dedup-b` (live) failed the old steps ("the splice was abandoned",
  "exactly one refresh for the two writes") and passes the gated ones.

  A loaded Deno run (8 busy-loop burners, `cosmo-postgis` at `--cpus 1`) went
  763/0 on the old tests, so load alone reproduced none of these. The forced
  interleavings are the evidence. Note that `docker update --cpus 0` does not
  lift a CPU cap; `--cpus 8` (every core) restores it here. Under the same load,
  `bun test tests/unit/` timed out `param_gate_test` (13.6 s against Bun's
  default 5 s). CI already passes `--timeout 30000`, and `CLAUDE.md`'s command
  now does too.

  Audited and left alone:
  - A `sleep` followed by a "nothing happened" check: load makes those pass more
    easily, not fail.
  - The unit suites' timers, where the product's timer is always armed before
    the test's `sleep` and so fires first however slow the machine.
  - `live_test` "bare + narrow coalesce (got 2)" (CI 2026-09-27): it has printed
    `ranSince(mark)` since `0598f98` and has not failed since. The next failure
    names the extra statement.

## Values at their limits, the server's own lifecycle, sustained live load (assessment 2026-09-28, fourth round)

B138–B144 emptied the list, so this round went after three things every earlier
round held constant. The fixtures carry ordinary values: nothing at a type's
edge, nothing past JavaScript's range, nothing with more precision than a JS
carrier keeps. The server never went away or pushed back, except by a killed
backend (B110). And no live test ran long enough under enough writes to show a
trend. The probes live in the git-excluded `probe/` directory until these items
land: `probe/values/` (scratch database `cosmo_probe_vals` on the usual 5433)
and `probe/life/` (database `life` on a throwaway `postgres:18` container,
recreated with
`docker run -d --name cosmo-probe-life -p 127.0.0.1:5450:5432 -e POSTGRES_PASSWORD=postgres postgres:18 -c wal_level=logical -c max_slot_wal_keep_size=64MB -c max_wal_size=64MB`
and then `probe/life/setup.ts`, so a restart never touches `cosmo-postgis`).
Each item carries its own repro.

1. **Values at their limits.** A 31-column table (every integer width, `numeric`
   plain and `numeric(7,2)`, both floats, `varchar(10)`, `char(5)`, all four
   date/time types, `interval`, `uuid`, `json` and `jsonb`, `bytea`, text/int/
   bigint arrays, `money`, `inet`, an enum and an enum array, three range
   flavors). Seven rows cover each type's maximum and minimum, `NaN` and
   `±Infinity`, `infinity` and BC dates, µs-precision timestamps and range
   bounds, `-0`, empty strings, arrays and ranges, NULL array elements, jsonb
   `null`, and numbers past a double. Every value went through the native read,
   a belongsTo include and a hasMany include (the JSON transport), a stream,
   `$raw`, `_min`/`_max`, a `groupBy` key, `=` and `in` filters built from the
   value just read, a cursor ordered by the column, a create and an update
   copying the value (return value, re-read, and a Postgres-side comparison with
   the original), and a live query's first `data` and a refresh. Then eleven
   array element types holding multi-dimensional values and non-default lower
   bounds, NUL bytes and lone surrogates, sums and averages at each type's
   limit, arithmetic ops that overflow, and typmod-bearing columns
   (`varchar(3)`, `char(3)`, `numeric(4,2)`, `timestamp(0)`, `timestamptz(0)`,
   `time(0)`, `interval second(0)`, `bit(3)`, `varbit(3)`) filtered and written
   with values past their typmod, each compared with Postgres's own answer.
   Filed **B145**, **B146**, **B147**, **B148** and part of **B150**.
2. **The server's own lifecycle.** A restart (with a warm pool, a live query on
   a temporary and then a durable slot, an open `$transaction` and a stream
   mid-read), a 20-second outage, `pg_cancel_backend`, a server
   `statement_timeout` under a live query,
   `idle_in_transaction_session_timeout`, `idle_session_timeout`, a role
   connection limit below the pool size, `default_transaction_read_only`, and a
   durable slot invalidated (`wal_status = lost`) while its client was away.
   Filed **B149** and the rest of **B150**.
3. **Sustained live load.** 500 live queries (300 keyed `findMany`, 100 range
   `count`s, 100 paginated `findMany`s over a 5,000-row table) under 200 tx/s
   for 30 s, then as many 5-row transactions as the server would take (~775/s)
   for 20 s. Heap, slot lag, the engine's `lagMs` and metrics every 5 s, then
   every subscription compared with a fresh read.

What holds: every value that survives decoding reads the same on the native and
JSON transports, in streams, `$raw`, aggregates, `groupBy` keys and live results
(outside `-0`, B150). `in` filters and copies agree with Postgres for every type
without a typmod, except where B146 and B148 lose the value first. Integer sums
past their type (`_sum` of two `bigint` maxima) come back exact. Overflowing
ops, NUL bytes and bad JSON escapes surface as `DataError` with the SQLSTATE.
Through a restart and a 20-second outage, every subscription got one `error` and
then converged, on both slot kinds. The open transaction was rolled back, a
stream mid-read threw, and the pool recovered without a failed read. A lost
durable slot is recreated and converges, as `docs/durable-slots.md` says.
`idle_session_timeout` cost neither a read nor the stream. Under load, all 500
subscriptions matched a fresh read about 2 s after the writers stopped, at both
rates. The engine consumed every transaction (`transactions` equals the commits
sent), `lagMs` stayed under 10, the heap returned to 25 MB after a GC, and the
slot's confirmed position caught up within about 10 s.

Seen and not filed: jsonb numbers past a double (`12345678901234567890`,
`1e400`) read with JavaScript's precision (`…567000`, `Infinity`), so a copy
writes the rounded value, and `null` for `1e400`. That is `JSON.parse`, the same
in every JS driver. A lone UTF-16 surrogate in a string is stored as U+FFFD (the
driver's UTF-8 encoding). A pool whose `max` is above the role's connection
limit gets raw `53300` for the excess, which is configuration. Connection loss
passes through raw by contract (`specs/errors.md`). `char(n)` with `endsWith`
agrees with Postgres's own `LIKE` on `bpchar`. The live cursor's `next()`
repeats the anchor row unless the query had `skip: 1`, which is what the spec
says.

**Decided 2026-09-28** (the user delegated every choice; each item's "Decided"
bullet is its contract, and the owning spec is updated as the item lands). Build
order, gated and merged in turn (one branch for the lot is fine, as for
B138–B144):

1. **B145**: the casts. It is the severe one and the smallest.
2. **B150's intake and error parts** (json equality, Opaque-array `in`,
   fractions on integer columns, `ReadOnlyError`). They share `where.ts` with 1.
3. **The fork release**: B147's lower-bound parse, B150's idle FATAL and
   `console.error`. One release, pinned in `package.json`. The recipe is in the
   `fork-test-recipe` memory. B147's cosmo half builds on it.
4. **B147**: nested list decoding and intake.
5. **B146**: timestamp text projection, the carried wire text, exact binding.
6. **B148**: `infinity`. It reuses B146's decode and bind sites, so it goes
   after.
7. **B149**: refresh backoff (live engine only).

B145, B146 (a timestamp filter built from a read value now matches), B148
(`infinity` reads as a valid `Date`) and B149 (fewer `error` events) change
behaviour; they shipped in v0.13.0 (2026-09-29) beside B117 and B120–B144, with
an upgrading note in the changelog.

**Status 2026-09-29: all six BUILT** and merged (`e039d69`; each item's "Built"
bullet has the departures). The driver fork's v3.8.5 is pushed and tagged, and
`package.json` pins `#v3.8.5`.

### B145 — a typmod in a parameter cast rounds or truncates the value: `in` / `notIn` match rows the value does not equal, and writes silently shorten strings (landed 2026-09-28)

- **What a user hits:** on `code varchar(3)`,
  `deleteMany({ where: { code: { in: ['abcX'] } } })` deletes the row whose code
  is `abc`, and `notIn: ['abcX']` leaves it out. On `price numeric(4,2)`,
  `in: ['1.009']` matches `1.01`. On `at timestamp(0)`, `at: someDate` with
  `.600` ms matches the row at the next whole second, both as `=` and in `in`.
  The same holds for `char(n)`, `timestamptz(p)`, `time(p)`, `interval(p)`,
  `bit(n)` and `varbit(n)` (`=` included for the bit types). Postgres answers
  each of these with no rows. A write of `'abcX'` to `varchar(3)` stores `abc`,
  and `'1011'` to `bit(3)` stores `101`, where a plain `INSERT` raises `22001` /
  `22026`. The live matcher keys the value as given (`'abcX'`), so a live query
  over such a filter should disagree with its own SQL as well (not probed).
- **Why:** the casts carry the column's full `format_type()`: `anyList` casts
  the list to `::${castOf(column)}[]` (`where.ts:212`), B138's zone-free binding
  casts a date to the column's type, B142 qualifies Opaque equality to it, and
  `payload.ts#cast` does the same for every write. An explicit cast to a typmod
  truncates or rounds, while the assignment cast an `INSERT` does raises for
  strings and bit strings. `where.ts#listCompare` already strips the typmod for
  list operators ("so a `varchar(n)[]` never truncates the other side"), and
  `specs/validators.md` "Where this catches what Postgres would not" documents
  the write truncation as a known gap only a validator closes.
- **Candidate fix:** cast to the typmod-free type everywhere a parameter meets a
  column: `character varying`, `character`, `numeric`, `timestamp`, `time`,
  `interval`, `bit`, `bit varying`. One helper beside `castOf` (the
  `listCompare` stripping, generalized), used by `anyList`, the scalar
  comparison and date binding, Opaque equality and `payload.ts#cast`. Writes
  then get Postgres's assignment behaviour: rounding for `numeric(p,s)` and
  `timestamp(p)` as before, and `22001` / `22026` for over-long strings. That
  error maps to `DataError` today. The validators paragraph goes, and a
  validator's `length` check stays the earlier, friendlier refusal. Check the
  statement cache key (the cast text is part of the SQL) and `bench:types`
  (untouched: this is runtime-only).
- **Decided 2026-09-28:** as the candidate fix. One helper,
  `qualify.ts#paramCast(column)`, returns the type every parameter meeting that
  column is cast to: `castOf` with the typmod dropped from the built-in types
  that take one. `character(n)` → `bpchar` (bare `character` is `char(1)` and
  truncates to one character), `character varying(n)` → `character varying`,
  `numeric(p,s)` → `numeric`, `timestamp(p) with[out] time zone` →
  `timestamp with[out] time zone`, `time(p)` / `time(p) with time zone` → `time`
  / `timetz`, `interval <fields>(p)` → `interval` (a field qualifier truncates
  too), `bit(n)` → `varbit` (bare `bit` is `bit(1)`; `bit = varbit` compares),
  `bit varying(n)` → `varbit`. A trailing `[]` is kept. Every other type is
  untouched: `vector(3)` and PostGIS typmods constrain rather than round, and
  B142's qualified names have no typmod. Use it in `anyList`, the scalar
  comparison operators, B138's date binding, B142's Opaque equality,
  `listCompare` (replacing its local stripping) and `payload.ts#cast`. Checked
  in psql 18: with these casts, `in`, `=` and comparisons give Postgres's own
  answers on all nine types. An `INSERT … SELECT` of the typmod-free value
  raises `22001` (strings) and `22026` (bit strings), exactly like a plain
  INSERT, and still rounds `numeric(p,s)` and `timestamp(p)`. Both errors map to
  `DataError` (confirm `22026` does). Rewrite `specs/validators.md` "Where this
  catches what Postgres would not": no truncation now; a validator's `length` is
  only the earlier refusal. Flip its e2e pin "a varchar overflow: rejected, not
  truncated" to prove the rejection without a validator. Pins: unit SQL pins for
  each type's cast; an e2e step with `probe/values/typmod.ts`'s table (`in`,
  `notIn`, `=`, `lt`/`gte` and writes, each against Postgres's answer); one live
  `in` step on `varchar(n)`. CHANGELOG: over-long strings in writes now raise
  instead of being cut, and `in`/`notIn` answers change.
- **Repro:** `probe/values/typmod.ts` (the `mods` table in
  `probe/values/schema.sql`).
- **Built 2026-09-28** (one pass with B146–B150): `qualify.ts#paramCast`
  replaces `castOf` at every parameter cast (`anyList`, `valueParam`'s date
  cast, Opaque equality, ranges, `listCompare` both sides, `payload.ts#cast`,
  `createMany`'s `u.cN::…`); `castOf` is module-private now, so nothing casts to
  a typmod by accident. Every type × operator in `probe/values/typmod.ts` now
  matches Postgres, and `22026` maps to `DataError` (class 22). Pins:
  `refs_test.ts` "casts: a parameter meets its column without the typmod" (the
  spelling table + SQL), the flipped e2e "a varchar overflow, both ways", and
  `limits_test.ts` (operators, writes, a live `in` on `varchar(3)`).

### B146 — a timestamp's microseconds are lost on every read: a filter built from the value misses, a `gt: last.at` keyset loops forever, and a µs range written back turns empty (landed 2026-09-28)

- **What a user hits:** every `default now()` column holds microseconds, and the
  `Date` carrier keeps milliseconds.
  - `findMany({ where: { createdAt: row.createdAt } })` finds nothing.
  - The keyset idiom `where: { at: { gt: last.at } }, orderBy: { at: 'asc' }`
    never ends when two rows share a millisecond. Over five rows at `.0001`,
    `.0002`, `.0003`, `.0010` and `.0015` s it walked `1,2,1,2,1,2,…`. Cursor
    pagination by primary key walks them correctly.
  - A row copied with `update({ data: { at: row.at } })` stores the truncated
    value.
  - A `tstzrange` `["…00.000001","…00.000002")` reads as two equal `Date` bounds
    under `[)`. Written back, Postgres normalizes it to `empty`: a non-empty
    range silently becomes an empty one.

  Nothing in `docs/` says the carrier truncates. B101 made live level 2 compare
  wire text for the same reason, so the engine already treats sub-millisecond
  changes as real.
- **Candidate fixes (a product decision):**
  1. **Carry the wire text.** The decoder attaches the server's text to each
     `Date` it makes, under a module-private symbol. The parameter transform
     binds that text instead of `toISOString()` when the `Date` still holds the
     same instant (`getTime()` equal to the parse of the text). A value read and
     passed back is then exact, and a `Date` the app built or changed keeps
     today's behaviour. Ranges carry it per bound. The cost is one property per
     decoded `Date`, and the statement cache is unaffected because it binds
     values.
  2. **Document it and point at cursors.** A `docs/typing.md` note, the keyset
     warning in `docs/querying.md`, and `timestamp(3)` as the schema-side fix.
  3. **A string carrier opt-in** per column (`Timestamp<'text'>`), like the
     Decimal carrier.

  (1) fixes filters, copies and ranges without an API change. (2) is needed
  whichever way this goes.
- **Decided 2026-09-28:** fix (1), carry the wire text, plus (2), the docs.
  - **Read.** Native reads project every timestamp column as text, as B107 does
    for naive ones: generalize `valueExpr`'s `isNaiveTimestamp` branch to zoned
    timestamps (and their lists), decoding with `decode.ts#timestampText`. The
    JSON transport already sends text. The decoder attaches the server's text to
    the `Date` under a module-private symbol (`WIRE_TEXT`), **only when the
    fraction has more than three digits**, so every value without microseconds
    is exactly today's plain `Date`. The same goes for `ts`/`tstz` range bounds,
    mutation returns, `groupBy` keys, `_min`/`_max` and relation aggregates.
    Grep for `decode === 'date'` as B107's build did. A `date` column never has
    sub-millisecond digits and is untouched.
  - **Bind.** Wherever a date-family value is bound (B138's zone-free binding,
    `in` lists through `arrayLiteral`, range literals, writes, `set` in updates,
    `having`, cursors), a `Date` that carries `WIRE_TEXT`, and whose `getTime()`
    still equals the text's parse, binds the text. A `Date` the app built or
    moved binds as today. It must run inside the parameter transform, because a
    statement-cache hit binds values no compile saw.
  - **Copies.** The read cache's `Date` clone (`decode.ts:351`) copies the
    symbol. `structuredClone` and `new Date(d)` drop it, falling back to
    milliseconds, which is documented.
  - **Live.** Level 2 already compares text (B101). A level-3 pin keys a `Date`
    at milliseconds on both sides, so two µs values in one millisecond
    over-mark, which is the safe direction. No change.
  - **Docs.** `docs/typing.md`: `Date` keeps milliseconds; a value read through
    cosmo round-trips exactly; a `Date` you construct is milliseconds; keyset
    pagination over a µs column works with read values; `timestamp(3)` is the
    schema-side choice. `docs/querying.md`'s pagination section points at it.
  - **Cost.** `deno task bench` (decode group) before and after the `::text`
    projection. B107 already paid it for naive columns.
  - **Pins:** the five-row keyset walk from `probe/values/batch2.ts` (terminates
    and visits each row once); a filter by a read µs value finds its row; a copy
    stores the µs; a µs `tstzrange` copy stays non-empty; a read-cache hit's
    `Date` still binds exactly; a `Date` changed with `setTime` binds its new
    value.
- **Repro:** `probe/values/batch2.ts` (the keyset and cursor walks over
  `events`), `probe/values/paths.ts` (the `precise` row: `where=`, copies, the
  range).
- **Built 2026-09-28**. Departures: the `Date` carries only its sub-millisecond
  digits and the instant they belong to (`decode.ts#carry`/`microsOf`), not the
  server's text: the session `TimeZone` is not pinned, so the text's offset
  varies, and a value read from a `timestamptz` must bind exactly into a
  `timestamp` column too. The property is a plain symbol assignment, not
  `defineProperty` (`defineProperty` cost ~500 ns a value; documented that
  Node's `deepStrictEqual` sees it). `date` columns read as text as well (B148
  needs it: the driver parses `infinity` to an Invalid Date). Every date-family
  value binds as typed text cast to the column (`intake.ts#dateParam`, which
  replaced `wallClockParam`; `exactIso` renders list and range literals). Found
  by the e2e and fixed: the statement/read cache key (`cache.ts#literal`) and
  the payload hash (`share.ts`) keyed a `Date` at milliseconds — the read cache
  answered a µs-different filter with the first one's rows, and emit suppression
  would have hidden a µs change; both use `decode.ts#dateKey` now. Also fixed:
  `having` / group `orderBy` / group references compared an aggregate's
  projection text (`max(x)::text`), which B107 had already done for naive
  timestamps; `aggregateValue` returns a `compare` expression beside `expr`.
  Cost (`deno task bench`, group `decode`, rows with a µs `createdAt`): `where`
  1.1 → 1.6 µs, `include-1` 6.8 → 9.5 µs, `include-3` 25.0 → 26.8 µs, after
  replacing V8's string date parse (1.2 µs a value with the rewriting) with a
  hand parser (`decode.ts#stamp`, strict, falling back to the old parse). The
  "before" never counted the driver's own `Date` parse, which native reads no
  longer pay. The bench generator was broken on main (B141's number guard
  refused its string `authorId`) and is fixed.

### B147 — an array column holding a multi-dimensional value, or one whose lower bound is not 1, fails every read of its model (landed 2026-09-28)

- **What a user hits:** Postgres ignores declared array dimensions, so a
  `bigint[]` column accepts `'{{1,2},{3,4}}'`, and any array accepts
  `'[0:1]={7,8}'`. One such row, and every read of the model that projects the
  column fails. `integer[]`, `smallint[]` and `double precision[]` fail with
  "list.ia (integer[] in the metadata artifact) decodes as a number, but the
  database sent a object — the column's type changed under this client; re-run
  `cosmo pull` + `cosmo generate`", which is false advice, like B141's.
  `bigint[]` throws a raw `SyntaxError: Cannot convert 1,2 to a BigInt` from
  `decode.ts:233`. `text[]`, `boolean[]` and `uuid[]` read nested arrays, but a
  copy is then refused ("a `text[]` column takes a string value, got an array").
  A `[5:5]={9}` in `bigint[]` reads as `[9n]`, and a copy stores `{9}`.
- **Why:** the `scalarList` decoders map each element through the element
  family's decoder, and the driver hands back a nested array for a
  multi-dimensional value and an object for a non-default lower bound.
- **Candidate fix:** the list decoder recurses into nested arrays, so
  multi-dimensional values read as nested JS arrays (the element type widens
  only at runtime; the type layer keeps `T[]`, and a guide line says so). A
  lower-bound value, or anything else that isn't an array, raises a
  `SchemaMismatchError` naming the column and the value's shape, not drift.
  Writes of nested arrays stay refused, since the type says one dimension.
  Alternative: refuse multi-dimensional values on read too, with an accurate
  message. That is simpler, and still leaves the whole model unreadable.
- **Decided 2026-09-28:** read and write nested values; never fail the model.
  - **Fork:** the array parser strips the `[l:u]=` dimension prefix and returns
    the elements by dimension, dropping the bounds, as `to_jsonb` does. Today
    `'[0:1]={7,8}'` parses as `[[7,8]]` and `'[5:5]={9}'::int8[]` as `[['9']]`,
    checked against the driver directly (`probe/values/lb.ts`).
  - **cosmo:** `decode.ts#listDecoder` recurses into nested arrays and applies
    the element decoder at the leaves, on both transports. A multi-dimensional
    value reads as nested JS arrays. A leaf that is neither the element's
    carrier nor an array still raises the drift error. Intake mirrors it: a
    `scalarList` write or list-operator value may be a rectangular nested array,
    with leaves checked by B144's family check. A ragged one is refused with a
    `CosmoError` naming the path; Postgres would refuse it anyway.
  - **Types:** the type layer keeps `T[]`, since Postgres does not record
    dimensions (`attndims` is not enforced). `docs/postgres-types.md` says a
    multi-dimensional value reads nested and a lower bound is dropped.
  - **Pins:** unit decode pins (nested, lower bound, `bigint[]` leaves); an e2e
    step with the `multi` and `lowerbound` rows (read, include, copy).
- **Repro:** `probe/values/batch2.ts` (the `lists` rows `multi` and
  `lowerbound`).
- **Built 2026-09-28**. Fork v3.8.5 (`b2f8e17`, tag `v3.8.5`) strips the
  `[l:u]=` prefix in `types.js#arrayParser` (an ordinary array's text can never
  match: its elements quote `{`). `decode.ts#listDecoder` recurses;
  `where.ts#arrayLiteral` renders nested lists; `intake.ts#raggedAt` names the
  first element out of the rectangle, refused in writes
  (`payload.ts#checkElements`) and list operators
  (`checkedElements(…, nested)`); an `in` list still takes scalars only.
  `timestamptz[]` is pulled as Opaque today, so it is outside this item.

### B148 — `infinity` and dates outside JavaScript's range read as an Invalid Date that cannot be written back or filtered; a range with an `infinity` bound throws a raw `RangeError` (landed 2026-09-28)

- **What a user hits:** `valid_until = 'infinity'` is the usual Postgres
  spelling of "open-ended". It reads as an Invalid Date (as `specs/scalars.md`
  pins for `infinity`, `-infinity`, BC and years past 275760), so `infinity` and
  `-infinity` are indistinguishable. Then:
  - a filter or a write of that value is refused with "`where.d` expects a Date
    or a date string, got a Date", a message that contradicts itself;
  - a `tstzrange`/`daterange` `[2026-01-01,infinity)` reads with an Invalid
    `upper`, and writing it back or filtering by it throws the driver's raw
    `RangeError: Invalid time value`. The B144 check does not reach range
    bounds.
- **Candidate fix, in two parts:**
  1. **Now:** range bounds get B144's Invalid Date refusal (a `CosmoError`
     naming the path), and the refusal names the case: "an Invalid Date (what
     cosmo reads for `infinity`, `-infinity` and dates outside JavaScript's
     range)".
  2. **A product decision:** carry `infinity`. Candidates are
     `new Date(±8.64e15)` (the JS extremes; comparable, and they round-trip if
     bound back as `'infinity'`), or `Infinity`/`-Infinity` numbers (honest, but
     they widen every date type to `Date | number`). Either way, write-side
     binding maps it back. BC and out-of-range dates stay Invalid.
- **Decided 2026-09-28:** both parts, carrying `infinity` as the JS extreme
  `Date`s.
  - **Decode.** `infinity` and `-infinity` read as `new Date(8.64e15)` and
    `new Date(-8.64e15)` on every date family (date, timestamp, timestamptz),
    both transports, lists and range bounds. They are valid, ordered `Date`s
    that compare after and before every other date, and the type layer is
    unchanged. `±Infinity` numbers were rejected because they would widen every
    date type to `Date | number`.
  - **Bind.** A `Date` whose `getTime()` is exactly ±8.64e15 binds as the text
    `'infinity'` / `'-infinity'`, inside the parameter transform, at the same
    sites as B146. The strings `'infinity'` and `'-infinity'` are also accepted
    wherever a date string is. The one collision, a stored
    `+275760-09-13T00:00:00Z`, is documented.
  - **Everything else outside JS's range** (BC, and years past 275760) still
    reads as an Invalid Date. The refusal says so: "an Invalid Date — what cosmo
    reads for a date before 1 AD or past JavaScript's range". It reaches range
    bounds too, so there is no more raw `RangeError`.
  - **Live.** Check the WAL side. The driver's parser turns `'infinity'` into an
    Invalid Date, so a level-3 pin keyed at 8.64e15 would never match the
    change. Either render the WAL value to the same key, or never pin a ±∞ value
    (fall back to level 2). The build picks whichever the matcher's key code
    makes smaller, and pins it.
  - **Spec and docs.** `specs/scalars.md` (the Invalid Date line) changes;
    `docs/postgres-types.md` documents the mapping. CHANGELOG: breaking, since
    `infinity` no longer reads as an Invalid Date.
  - **Pins:** decode on both transports, and a list and a range with an
    `infinity` bound; filter and copy round-trips; a live query filtering on an
    `infinity` value sees a change.
- **Repro:** `probe/values/paths.ts` (the `max`, `min` and `special` rows).
- **Built 2026-09-28** with B146, at the same decode and bind sites
  (`decode.ts#infinite`, `intake.ts#infinityText`). Live: nothing to change —
  the WAL side's `infinity` is an Invalid Date to the driver, which
  `normalizeEq` cannot key, so the matcher doubts and marks; a pin keyed at
  8.64e15 is therefore sound. Pinned e2e ("a live filter on infinity sees a
  change"). `showValue` names an Invalid Date as such.

### B149 — a live query whose refresh keeps failing retries every window forever, with no backoff (landed 2026-09-28)

- **What a user hits:** with a server `statement_timeout` set (the usual guard
  against an overloaded database), a live query whose refresh exceeds it re-runs
  every throttle window and emits an `error` each time. At a 30 ms throttle that
  was 11 statements and 10 errors in 2 s. At the default 1 s, N failing
  subscriptions keep N statements per second, each running to the timeout, on
  the database the timeout was meant to protect, and never slow down.
  `docs/live-queries.md` says "the subscription stays stale and retries in the
  next window", so this is the contract. The contract has no backoff.
- **Candidate fix:** consecutive refresh failures of one subscription back off
  exponentially (window × 2ⁿ, capped, e.g. at 60 s), resetting on the first
  success. A new stale mark does not skip the backoff. Emit `error` on the first
  failure of a streak and when the error changes, not on every retry.
  `refreshErrors` keeps counting every attempt. `specs/subscriptions.md` and the
  guide get the rule.
- **Decided 2026-09-28:** exponential backoff per subscription.
  - **Retry schedule.** After the nth consecutive failed refresh, the next
    attempt waits `min(window × 2^(n−1), 30 s)`, where `window` is the
    subscription's effective throttle (floor 100 ms). New stale marks during the
    wait do not bring it forward. The first success resets the streak, and so
    does `patch()`, since the query changed. A stream-loss reset marks the
    subscription as usual, but still waits out its backoff.
  - **Errors.** `error` fires on the first failure of a streak, and again only
    when the error's class or message changes. The recovering `data` event
    signals the end of the streak, like stream-loss recovery.
    `$metrics().live.refreshErrors` still counts every attempt.
  - **Spec and docs.** `specs/subscriptions.md` ("retry by construction") and
    `docs/live-queries.md` "Errors and reconnects" get the rule. CHANGELOG:
    fewer `error` events.
  - **Pins:** e2e with a database `statement_timeout` and a refresh that exceeds
    it (as `probe/life/limits.ts stmt`), asserting growing gaps, one `error` for
    the streak, and recovery after the timeout is lifted.
- **Repro:** `probe/life/limits.ts stmt`.
- **Built 2026-09-28**: `live.ts#retryDelay` + `QueryState.failures` (reset on
  success and in `swap`); `subscription.ts#refreshError` dedupes by
  `name + message` per streak, and a settled refresh ends the streak. Rides
  count as failures for every participant. Pins: `live_engine_test.ts`
  (schedule, coalescing marks, reset) and `limits_test.ts` (a URL
  `statement_timeout=150` client over a `pg_sleep` knob: ~5 attempts in 2 s, one
  `error`, recovery).

### B150 — small refusals and messages found at the edges (landed 2026-09-28)

- **Equality on a `json` column** (not `jsonb`): `where: { js: 'str' }` is a raw
  `42883 operator does not exist: json = unknown`. `groupBy` and `orderBy` on
  the same column refuse with a cosmo message ("Postgres has no equality
  operator for json (make the column jsonb)"). `where` should say the same.
- **`in` on an Opaque array column** (`mood[]`): `where: { moods: { in: [v] } }`
  is a raw `42883 operator does not exist: mood[] = mood`.
- **A fractional number against an integer column:** `where: { n: { gt: 1.5 } }`
  (and `n: 1.5`, and a write) fails with
  `DataError … invalid input syntax for
  type integer: "1.5"`. Postgres itself
  compares `int > 1.5` numerically. Either cast comparison parameters on integer
  columns to `numeric`, or refuse non-integers at intake with a message (B144's
  family check).
- **Read-only server** (`default_transaction_read_only`, or a demoted primary):
  a `create` fails with the raw
  `25006 cannot execute SELECT in a read-only
  transaction`. It says SELECT
  because writes compile to a CTE chain under a SELECT. Map `25006` to a typed
  error whose message says the server refused a write.
- **`idle_in_transaction_session_timeout`:** the server's FATAL `25P03` arrives
  while the connection is idle, so the next statement in the `$transaction` gets
  `write CONNECTION_CLOSED` and the reason is lost. The rejection also arrives
  while the callback is still running. That part is harmless: B126 refuses the
  callback's later queries. Fork: keep a FATAL that arrived while idle, and give
  it to the next query in place of `CONNECTION_CLOSED` (B110's fix covers only a
  query in flight).
- **The fork prints**
  `Replication slot … was invalidated - recreating it,
  retained changes are lost`
  with `console.error` (`subscribe.js:580`), the same noise B110 removed from
  the stream-loss path. Report it through the callback. cosmo's reset already
  signals it.
- **`-0` in a float column** reads as `-0` natively and as `0` through an
  include, a mutation's returned row and a live query. Low stakes, but the
  transports otherwise agree bit for bit.
- **Decided 2026-09-28**, point by point:
  - **json equality:** refuse `=`/`in`/`notIn` on a `json` column with
    `groupBy`'s wording ("Postgres has no equality operator for json (make the
    column jsonb)").
  - **Opaque-array `in`:** refuse `in`/`notIn` on an Opaque column whose type is
    an array. `= any()` over an array of arrays iterates the scalars, so it
    cannot express this. The message points at `OR` of equalities.
  - **Fractions on integer columns** (`int2`/`int4`/`int8` and their `number`
    carrier): `gt`/`lte` bind `Math.floor(v)` and `gte`/`lt` bind
    `Math.ceil(v)`. For integers that is exactly Postgres's numeric comparison,
    and it keeps the column's index (a `::numeric` cast would not). It is done
    in the parameter transform (the cache). `=`, `in`, `notIn`, `not` and writes
    refuse a non-integer number with B144's family refusal ("an integer column
    takes a whole number"). Non-finite values stay refused.
  - **Read-only:** `ReadOnlyError extends DatabaseError` for SQLSTATE `25006`:
    "cosmo: the server refused a write — it is read-only (a standby, or
    `default_transaction_read_only`)". Exported beside the other classes, with a
    row in `specs/errors.md`.
  - **Idle FATAL:** fork. A FATAL `ErrorResponse` that arrives while the
    connection is idle is kept, and the next query on that connection is
    rejected with it instead of `CONNECTION_CLOSED`. That extends B110's
    in-flight handoff. It goes in the one fork release (build step 3).
  - **`console.error` on a lost slot:** fork. Report it through the subscribe
    callback's error path like other stream events; cosmo already resets.
  - **`-0`:** closed. Postgres's own `to_jsonb(-0::float8)` is `0` (checked),
    and a text projection of every float for this is not worth it. One line in
    `docs/postgres-types.md`.
  - **Pins:** unit refusals, the floor/ceil binds against Postgres's answers,
    e2e `ReadOnlyError`, and the fork's own tests for the two fork points.
- **Repro:** `probe/values/paths.ts` (json, Opaque array, `-0`),
  `probe/values/batch2.ts` (fractions), `probe/life/limits.ts idletx` and
  `readonly`, `probe/life/lost.ts`.
- **Built 2026-09-28**: `where.ts#jsonEquality` (the shorthand, `in`, `notIn` on
  `json`), `opaqueList`, `intake.ts#isIntegerColumn`/`isFraction` (floor/ceil
  inside the parameter transform, refusals in filters, writes, `createMany` and
  numeric ops, all re-checked on a cache hit), `ReadOnlyError` (exported,
  `specs/errors.md`, `docs/errors.md`, which also gained the missing
  `QueryCancelledError` / `LockTimeoutError` rows). Fork v3.8.5: an idle FATAL
  is kept (`connection.js#idleFatal`) and is what the close reports and the next
  query gets — the fork's own reserved-connection test now expects `57P01` for a
  backend killed while idle — and an invalidated slot goes to `onerror` as
  `SLOT_INVALIDATED`. Fork suite 291/0 (9 local-only skips); each new fork test
  fails without its fix.

## The server's settings, poolers and roles, resource bounds (assessment 2026-09-28, third round)

B132–B137 emptied the list, so this round aimed at what every earlier round took
from its environment. Every suite ran against one Postgres with default settings
(`TimeZone=UTC`, `DateStyle=ISO`, hex bytea, `public` first on the path),
connected directly, as a superuser. The probes live in the git-excluded `probe/`
directory (scratch databases `cosmo_probe_set_*`, role `cosmo_probe_app`) until
these items land. Each item carries its own repro.

1. **Non-default server settings.** The e2e fixture and seed in a fresh database
   per variant, each with one `ALTER DATABASE … SET`: `TimeZone` (+05:45 and
   −03:30), `DateStyle` (`SQL, DMY`, `German`, `Postgres, MDY`, `ISO, DMY`),
   `IntervalStyle` (three), `bytea_output=escape`, `extra_float_digits` (0 and
   −3), `search_path` (`auth, public` and empty),
   `default_transaction_isolation=serializable` and
   `standard_conforming_strings=off`. Each variant ran the same battery: every
   model's default read, aggregates, `groupBy`, a filter built from every value
   just read, a copy of a row written back, and nine live queries under raw-SQL
   writes, compared with a fresh read. About 184 checks per variant, diffed
   against the default-settings run. Filed **B138**, **B140**, **B142**.
2. **Poolers and a least-privileged role.** PgBouncer 1.25 in transaction mode,
   once with `max_prepared_statements = 0` and once with 200. A concurrent
   workload ran through each (reads, both `$transaction` forms, `$raw`,
   streams): 20 at a time, 30 rounds. Then live queries through the pooler. An
   app role with only DML grants, one table revoked and one column-level grant
   ran `pull`, `subscription-setup`, `migrate`, reads, writes and a subscribe.
   Filed **B143**.
3. **Resource bounds.** A 300,000-row table: memory retained while streaming
   (with a slow consumer), cursor release after a `break`, a throw and an abort,
   and inside a `$transaction`. Then the live engine under one transaction that
   inserts, updates and deletes 300,000–600,000 rows. Last, a 60 MB jsonb row
   through create, read and a live query.
4. **Wrong-type values, by family** (a by-product of 1). A boolean filter given
   `'true'`, `NaN` and `±Infinity` in a float column, and a sweep of object,
   array, boolean, bigint, `NaN`, function and junk-string values over 18
   columns in filters and writes. Filed **B139**, **B141**, **B144**.

What holds: `serializable` as the default isolation, `DateStyle=ISO, DMY`,
`standard_conforming_strings=off` and `search_path=auth, public` for everything
outside B142 all matched the default run. The artifact `pull` emits does not
depend on the session's `search_path`. Live results agreed with fresh reads in
every variant outside B140's formats, including both TimeZones. Through
PgBouncer with prepared-statement support, or with `prepare: false` (an
instance, or `?prepare=false` on the URL), 600 of 600 operations succeeded, and
live queries work through PgBouncer's replication passthrough. Streaming 300,000
rows retains 2 MB, against 90 MB for the array form, with or without a slow
consumer and at any chunk size. `break`, a throw and an abort each release the
cursor, so the next query on a one-connection pool runs at once, and so does one
inside a `$transaction`. The live engine stayed within ~25 MB through 300,000-
and 600,000-row transactions, and `count` converged to the exact total. A 60 MB
jsonb row creates, reads and arrives on a live query.

**All seven landed 2026-09-28 in one pass** (branch `backlog-b138-b144`); each
item's "Built" bullet records what it did and where it departed.

**Decided 2026-09-28** (the user delegated every open choice; each item's
"Decided" bullet is its contract, and the owning spec is updated as the item
lands). Build order, one branch per item or pair, gated and merged in turn:

1. **B139 + B144**: the intake family checks (`where.ts#scalarValue`,
   `payload.ts#writeValue`). B139 is the severe one, and the two share the
   function.
2. **B138**: date/naive binding. It goes after 1 because it changes the same
   date branch.
3. **B141**: decode only.
4. **B140**: startup parameters, the foreign-instance check, `$verify()`.
5. **B142**: an artifact field plus the compiler's casts and extension calls.
   The largest; mind `bench:types`.
6. **B143**: the guide (it also documents B138 and B140), the decoder message,
   and the `$disconnect` hang (possibly a fork release).

B138, B139 and B144 change behaviour; they shipped in v0.13.0 (2026-09-29) with
an upgrading note in the changelog.

Seen and not filed: a permission failure (`42501`) surfaces as the raw
`PostgresError`. That is the errors spec's non-goal, and `docs/live-queries.md`
names the `REPLICATION` requirement behind "permission denied to start WAL
sender". An iterator abandoned without `return()` keeps its connection, as
`docs/streaming-reads.md` says. Creating a 60 MB jsonb row peaks at about six
times the payload in heap. `equals` on an `xml` (Opaque) column is a raw
`42883`, because the type has no `=`.

### B138 — a server `TimeZone` other than UTC shifts every `date` and naive `timestamp` a `Date` writes or filters (landed 2026-09-28)

- **What a user hits:** a database whose `TimeZone` is not UTC. `initdb` takes
  it from the host, and `ALTER DATABASE … SET TimeZone` is routine. At −03:30
  (`America/St_Johns`),
  `payment.create({ data: { paidOn: new Date('2026-07-01T00:00:00Z'), localTs: new Date('2026-07-01T12:00:00Z'), … } })`
  stores `2026-06-30` and `09:30`. A copy of a read row stores the previous day
  and a shifted wall clock. `updateMany({ data: { paidOn: … } })` stores the day
  before. `where: { paidOn: row.paidOn }` built from the value just read finds
  nothing. So do `localTs: row.localTs`,
  `Payments: { some: { paidOn: row.paidOn } }`, and a `gte` from the read value.
  At +05:45 the dates survive (the offset is under a day), but the naive column
  shifts by +05:45 and every equality built from a read `date` misses.
  `in: [row.paidOn]` matches where `eq` does not, and a `daterange`
  `containsElement` counts differently from UTC. Reads and live results agree
  with the stored values, so nothing looks wrong until two hosts or two
  databases disagree.
- **Why:** the driver types every JS `Date` parameter as `timestamptz` (oid
  1184, `types.js` `date.to`). cosmo's `$n::date` /
  `$n::timestamp without time zone` and a bare `"paid_on" = $n` then convert
  timestamptz → date/timestamp in the session's `TimeZone`. `specs/scalars.md`
  "Naive timestamps" says "Postgres drops the zone". That holds for text input,
  not for a timestamptz value. `in` lists go through `where.ts#arrayLiteral` as
  text, so they take the text path and disagree with `eq`. The suite only ever
  runs on a UTC server.
- **The string half (B107's residue):** an offset-less string is read in the
  **host's** zone. On a `TZ=Asia/Dhaka` host, `localTs: '2026-07-01T12:00:00'`
  stores `06:00`, and `paidOn: '2026-07-01T00:00:00'` stores `2026-06-30`. On a
  UTC host both are stored as written. The filters shift the same way, so each
  host is self-consistent. B107's contract (UTC wall clock both ways) covered
  `Date`s and left the `new Date(string)` in the write path alone.
- **Candidate fix:** bind `date`-family values on a `date` or naive column as
  text computed from the UTC fields: `YYYY-MM-DD`, and
  `YYYY-MM-DD HH:MM:SS.sss`. That covers filters, writes, `in`, range bounds,
  cursors, relation filters and nested writes. The server then parses a
  zone-free literal, and `TimeZone` drops out. For strings, **a decision**: (1)
  pass an offset-less string through verbatim, which is Postgres's own reading
  and means "the wall clock written"; or (2) parse it as UTC wall clock. Either
  way it is host-independent. Recommend (1), with a `Date` still meaning its UTC
  wall clock. Pins: the round-trip step B107 added, run against a database set
  to −03:30 and +05:45, plus a CI step (`ALTER DATABASE … SET TimeZone` on the
  e2e scratch database) so the suite stops assuming UTC.
- **Decided 2026-09-28** (the user delegated): bind every `date`-family value on
  a `date` or naive column as zone-free text built from the `Date`'s UTC fields
  (`YYYY-MM-DD`; `YYYY-MM-DD HH:MM:SS.sss`), at every site: filters, writes,
  `in` lists, range bounds, cursors, relation filters, nested writes,
  `createMany`'s unnest arrays. Strings: option (1), an offset-less string
  passes through verbatim, so it means the wall clock written, as in Postgres.
  The write path's `new Date(string)` goes, but the parse check that refuses
  junk stays. `timestamptz` is unchanged: a `Date` is an instant there. Pins:
  B107's round-trip step against a −03:30 and a +05:45 database, plus the
  offset-less string step under `TZ=Asia/Dhaka`. A CI step sets `TimeZone` on
  one e2e scratch database. CHANGELOG: a behaviour change (rows written on a
  non-UTC server, and strings written on a non-UTC host, now store what was
  written) with an upgrading note on checking existing data.
- **Repro:** `probe/settings.ts tz tzneg` (the `rt.payment.*`, `write.payment`
  and `lit.*` rows), `probe/tzscope.ts tzneg`, and `TZ=Asia/Dhaka` on
  `probe/iso.ts`.
- **Built 2026-09-28** (one pass with B139–B144): `intake.ts#wallClockParam`
  binds a `date`/naive value (a domain over one too) as text typed `text`, cast
  to the column's type, at every site the decision lists; the date-string parse
  check moved into the transform, so a statement-cache hit re-checks it;
  `footprint.ts#normalizeEq` keys a string on a `date` column by its leading
  `YYYY-MM-DD`. Departures: **every** string passes verbatim, an offset in it
  ignored as Postgres ignores it (the decision named offset-less ones; parsing
  only the offset ones would make `…Z` and `…+05:00` disagree with Postgres);
  epoch milliseconds stay accepted, as filters already took them. The CI step is
  the new `tests/integration/server_settings_test.ts` (−03:30 and +05:45 on its
  own scratch database), added to the non-UTC-host CI step beside
  `naive_ts_test.ts`, so the string half runs under `TZ=America/New_York`
  (verified locally under `Asia/Dhaka` too).

### B139 — a boolean filter or write given anything but `true` means `false` (landed 2026-09-28)

- **What a user hits:** `payment.count({ where: { isTest: 'true' } })` (a
  query-string value passed through) counted the 26 rows where `is_test` is
  **false**. `isTest: 'yes'`, `isTest: 1` and `isTest: 0` did too.
  `update({ data: { isTest: 'true' } })` and `{ isTest: 1 }` stored `false`. No
  error anywhere. This is B132's shape: untyped input silently changes which
  rows a statement reads or writes.
- **Why:** the driver's boolean serializer is `x => x === true ? 't' : 'f'`, and
  cosmo's per-family check (B69, B136) refuses a boolean given to another family
  but not a non-boolean given to the boolean family. A boolean list element is
  not checked either: `flags: ['true', 'x']` reached Postgres.
- **Candidate fix:** in `where.ts#scalarValue` and `payload.ts#writeValue`, the
  boolean family takes only `true`/`false`: a `CosmoError` naming the path, like
  every other shape refusal. The same goes for each `scalarList:boolean` element
  and for `in` lists. Refusing is safer than coercing (`'false'`→false), and the
  type layer already says `boolean`.
- **Decided 2026-09-28** (the user delegated): refuse, never coerce. The boolean
  family takes `true`/`false` only, in filters (`eq`/`neq`/`in`), writes,
  `scalarList:boolean` elements and list operators: a `CosmoError` naming the
  path. Built together with B144, which touches the same
  `scalarValue`/`writeValue`. CHANGELOG: behaviour change.
- **Repro:** `probe/intake3.ts`.
- **Built 2026-09-28** with B144: `intake.ts#expectedOf` (boolean: `true` /
  `false` only) in `where.ts#scalarValue`, `payload.ts#checkShape`, `in` lists
  and every `scalarList` element (write, `contains`/…, `push`, `remove`),
  element checks inside the parameter transform (the cache keys a list as one
  value). Pins: `tests/unit/family_intake_test.ts`.

### B140 — the session's output formats are assumed, never set: `bytea_output=escape` corrupts bytea, a non-ISO `DateStyle` breaks every timestamp (landed 2026-09-28)

- **What a user hits:**
  - `bytea_output = 'escape'` (a legacy setting some databases still carry):
    `0xdeadbeef` reads as one byte (`0x36`). A read row written back stores an
    **empty** bytea, silently destroying the value. Live results stop matching
    fresh reads on every table with a bytea.
  - `DateStyle = 'SQL, DMY'`, `'German'` or `'Postgres, MDY'`: every
    `timestamptz`, naive timestamp and range bound reads as an Invalid Date.
    Aggregates and `groupBy` over them do the same. Writing a read row back
    throws a raw `RangeError: Invalid time value`, a filter built from a read
    value is refused, and live results diverge from fresh reads (48 of 184
    checks changed). `ISO, DMY` is harmless.
  - `IntervalStyle`: interval strings change shape (`@ 1 hour`, `1:00:00`,
    `PT1H`). Interval is string-carried, so a value round-trips, but the carrier
    documented as "the interval's text" depends on a server setting.
  - `extra_float_digits` ≤ 0: float results arriving as text lose digits. `_avg`
    of the bigint `fee` read `4503599627370500` instead of `4503599627370497`,
    and a `real` sum lost its last digits.
- **Why:** the driver pins only `client_encoding` at startup. Its parsers (and
  cosmo's decoders: `decode.ts#timestampText`, `naiveTimestamp`, the range
  parser) assume ISO dates, hex bytea and shortest-exact floats. Every one of
  those comes from the server's settings for the database or role. The walsender
  formats pgoutput's text the same way, so the live path inherits it.
- **Candidate fix:** pools cosmo opens from a URL pass startup parameters
  (postgres.js
  `connection: { DateStyle: 'ISO', IntervalStyle: 'postgres', bytea_output: 'hex', extra_float_digits: '3' }`),
  and so does the replication connection. For a caller's `postgres()` instance,
  cosmo cannot set them. `DateStyle` and `IntervalStyle` arrive in
  `ParameterStatus` (`sql.parameters`), so the first connect can refuse a
  non-ISO `DateStyle` or a non-`postgres` `IntervalStyle` with a message naming
  the setting and the `connection` option. `bytea_output` and
  `extra_float_digits` are not reported, so `$verify()` reads them with
  `current_setting` and `docs/typing.md` names all four. **A decision:** pin
  silently on owned pools and refuse on foreign ones (recommended), or pin on
  owned pools and only document for foreign ones.
- **Decided 2026-09-28** (the user delegated): pools cosmo opens (and their
  replication connections) pin `DateStyle=ISO, MDY` and `IntervalStyle=postgres`
  as startup parameters. PgBouncer tracks both, so B143's pooler keeps working;
  verify that through the probe pooler before merging. `bytea_output` and
  `extra_float_digits` are **not** pinned at startup: a pooler rejects a startup
  parameter it does not track, so pinning them would break every PgBouncer user.
  Instead `$verify()` reads both with `current_setting` and reports a non-`hex`
  bytea output or `extra_float_digits < 1` as a `SchemaMismatchError` line
  naming the setting and the `ALTER DATABASE`/role fix. On a caller's
  `postgres()` instance, cosmo reads `sql.parameters` after the first statement
  and refuses from then on (a `CosmoError` naming the setting and the
  `connection: { DateStyle: 'ISO' }` option) when `DateStyle` is not ISO or
  `IntervalStyle` is not `postgres`. `docs/typing.md` gets a "Server settings"
  note covering all four. Pins: `probe/settings.ts`'s variants as an e2e file
  (each setting on its own scratch database).
- **Repro:**
  `probe/settings.ts ds_sql ds_german ds_pg iv_verbose iv_sql iv_iso bytea_escape float0 float_neg`.
- **Built 2026-09-28**: `settings.ts` — `STARTUP_PARAMETERS` on every pool
  `mod.ts` opens (the driver's replication connection inherits them) and on the
  relay CLI's two connections (the walsender prints the stream in them);
  `settingsCheck` runs before and after every statement and each cursor fetch
  (`execute.ts`), over the primary and every replica, so a foreign instance is
  refused from its first statement's result on; `$verify()` reports
  `bytea_output`/`extra_float_digits` as `kind: 'setting'` (a new
  `SchemaDifference` kind; `model`/`relation` empty). Verified: the probe
  battery's `ds_*` and `iv_*` variants went from 48/17/4 diffs to 0 on a
  cosmo-owned pool, and PgBouncer (both configs) ran 600/600 with the pins.
  Pins: `server_settings_test.ts` (B140 steps) and the unit settings test.

### B141 — a `NaN` or `±Infinity` in a float column fails every include and every live query on its model with a false "schema changed" error (landed 2026-09-28)

- **What a user hits:** one row with `ratio = 'NaN'` (or `approx = '-Infinity'`)
  is legal Postgres. A plain read, an aggregate, `groupBy`, a mutation's
  returned row and a `NaN` filter all handle it. Anything on the JSON transport
  throws: `article.findOne({ include: { User: true } })`, a live `findOne`, and
  a live `findMany` including users. The error is "user.ratio (double precision
  in the metadata artifact) decodes as a number, but the database sent the
  string "NaN" — the column's type changed under this client; re-run
  `cosmo pull` + `cosmo generate`". That advice sends the user to regenerate a
  schema that never changed.
- **Why:** `to_jsonb` renders non-finite floats as the JSON strings `"NaN"`,
  `"Infinity"` and `"-Infinity"`, and `decode.ts#numberDecoder` takes a string
  only when it is a safe integer (the int4→int8 drift guard).
- **Candidate fix:** `numberDecoder` accepts exactly those three strings, on
  float columns only (`pgType` float4/float8). An integer column never produces
  them, so the drift guard keeps its meaning. Check the matcher's key rendering
  for the same strings off the WAL (B106 pinned NaN equality from filters, not
  from decoded rows).
- **Decided 2026-09-28** (the user delegated): as the candidate fix.
  `numberDecoder` takes `"NaN"`, `"Infinity"` and `"-Infinity"` when the
  column's `pgType` is `real`/`double precision` (or an aggregate over one), and
  nothing else changes for integer columns. Also check the WAL path: the
  matcher's key for a decoded non-finite row value against B106's filter keys.
  Pins: the four `probe/nan.ts` surfaces (include, live `findOne`, live include,
  and the matcher).
- **Repro:** `probe/nan.ts`.
- **Built 2026-09-28**: `decode.ts#numberDecoder(label, float)` takes the three
  strings when `isFloat(pgType)`; `compile.ts#aggregateValue` gives a plain
  numeric `_avg`/`_sum` (float8) the same decoder on the JSON transport. The WAL
  keys already agreed (`'Infinity'` ↔ `Infinity`, NaN unpinned); a unit pin
  holds that. Pins: the include and live steps in `server_settings_test.ts`.

### B142 — casts resolve through the session's `search_path`: a same-named type on an earlier schema, or a path without `public`, breaks reads and writes (landed 2026-09-28)

- **What a user hits:** the fixture has an enum `revision_table` in `public` and
  another in `auth`. Under a role whose `search_path` is `auth, public`,
  `revision.create`/`updateMany` fail with "column "entity" is of type
  public.revision_table but expression is of type revision_table", and an `in`
  filter with "operator does not exist". A plain `eq` and `groupBy` still work,
  so the failure is partial. Under an empty `search_path` (hardened roles,
  `pg_dump`-style sessions), every `place` read fails
  (`function st_asgeojson(public.geography) does not exist`). So do every write
  to `payment` (`type "payment_status" does not exist`) and to `user` (the
  `money_amount` domain), and every filter on a `citext` or `ltree` column.
  Tables are always schema-qualified. Types and extension functions are not.
- **Why:** `pull` records `pgType` from `format_type()`, which leaves `public`
  types unqualified (the artifact is identical under either `search_path`, so
  pull is deterministic). The compiler casts to that text and calls PostGIS by
  bare name. Both resolve through the runtime session's path.
- **Candidate fix:** `pull` records every type outside `pg_catalog`
  schema-qualified (`public.payment_status`, `public.citext`), and the extension
  functions cosmo emits (`ST_AsGeoJSON`, `ST_SRID`, the vector operators) are
  qualified by the extension's schema, recorded at pull from
  `pg_extension.extnamespace`. Operators need the `OPERATOR(schema.<->)`
  spelling. The artifact changes, so an old artifact keeps today's behaviour
  until the next `generate`. **A smaller alternative:** document that the app
  role's path must reach `public` and the extension schemas first, and have
  `$verify()` check that `current_schemas(true)` resolves each artifact type to
  the OID pull saw.
- **Decided 2026-09-28** (the user delegated): qualify, without changing the
  names users see. `pgType` stays as it is: it is the key for `Opaque<'…'>` tags
  and `custom` scalar codecs, so qualifying it would break user code. The
  artifact gains a separate cast name per non-`pg_catalog` column type
  (`public.payment_status`, `public.citext`), resolved at pull from the type's
  OID, and the schema of each extension cosmo emits calls for (PostGIS,
  pgvector), from `pg_extension.extnamespace`. The compiler casts through the
  cast name and qualifies `ST_*` calls and vector operators
  (`OPERATOR(<schema>.<->)`). An artifact without the new fields compiles as
  today, so an old artifact keeps working until the next `generate`. `$verify()`
  also checks that every artifact type resolves. Mind `bench:types`: the
  artifact's type surface should not grow. Pins: `probe/enumschema.ts` and the
  `sp_empty` variant as e2e steps.
- **Repro:** `probe/settings.ts sp_empty`, `probe/enumschema.ts`.
- **Built 2026-09-28**: `pull` reads `format_type()` again under
  `search_path = pg_catalog` in its own transaction
  (`introspect.ts#introspectCasts`) and records `ColumnMeta.cast` where it
  differs, plus `CosmoMetadata.extensions` (postgis, vector); `qualify.ts`
  spells casts, `ST_*`, `geometry`/`geography` and the extension operators from
  them. Departure: `ColumnMeta.eqSchema` too — under an empty path an
  unqualified `citext = citext` silently fell back to case-sensitive
  `text = text`, so opaque equality (value, list and reference, null-safe
  included) spells `OPERATOR(schema.=)`. Per-column fields, not a type map: the
  cast sites read the column and nothing else. Not qualified: `_min`/`_max` over
  an extension type (documented in `docs/deployment.md`). `$verify()` checks
  each cast with `to_regtype`. The `sp_empty` variant went from 24 diffs to 0
  and `sp_auth` stayed at 0. Pins: the B142 steps in `server_settings_test.ts`,
  the qualify unit test.

### B143 — behind a transaction-mode pooler without prepared-statement support, the default client fails with misleading errors and `$disconnect` hangs (landed 2026-09-28)

- **What a user hits:** PgBouncer in transaction mode with
  `max_prepared_statements = 0`, and `connection: 'postgres://…:6432/db'`. In
  the probe's first three rounds, 8 of 60 operations failed: "current
  transaction is aborted", a `TypeError` reading `length`, two 8-second hangs,
  and "label.id (integer in the metadata artifact) decodes as a number, but the
  database sent a undefined — the column's type changed under this client". The
  last is B141's false drift advice again, for a value that is simply missing.
  Then `$disconnect()` never settled. Nothing in `docs/` mentions poolers beyond
  "put a pooler in front" (`read-replicas.md`).
- **Why:** named prepared statements do not survive a transaction-mode pooler
  that does not track them, and the driver's `prepare` defaults to true. It
  works with `prepare: false` (an instance, or `?prepare=false` on the URL), or
  a pooler with prepared-statement support (600/600 either way).
- **Candidate fix:** (1) a "Behind a pooler" section in `docs/` (a new
  `docs/deployment.md`, or beside the pooler note in `docs/read-replicas.md`):
  the two working configurations, the live path through PgBouncer (it works with
  replication passthrough), and `statementTimeout`/`SET LOCAL` being safe in
  transaction mode. (2) The drift decoder says "the database sent no value for
  this column" when the value is `undefined`, instead of "the type changed". (3)
  Find why `$disconnect` hangs: it should settle, or reject, within the driver's
  end timeout even when a connection is mid-protocol.
- **Decided 2026-09-28** (the user delegated): all three parts. (1) A new
  `docs/deployment.md` (pooler, TimeZone and server-settings guidance from B138
  and B140, and the replication role), `check:docs`-clean and linked from
  `docs/README.md`. (2) The number/type drift decoders say "the database sent no
  value for this column (a connection shared by a pooler that does not keep
  prepared statements?)" for `undefined`, and keep the drift advice for a real
  type mismatch. (3) Reproduce the `$disconnect` hang in the fork against the
  probe pooler; fix it there (a fork release, as with B110) if it is the
  driver's `end()`, otherwise in `mod.ts`. The pooler itself does not enter CI:
  the doc carries the two working configurations, and a unit pin covers the
  message.
- **Repro:** `probe/pooler.ts url 6432 3`; `probe/pgb*.ts` hold the working
  variants. The poolers are two throwaway containers (configs in `probe/pgb/`),
  `docker run -d --name cosmo-probe-pgb0 --network host -v <dir>/pgb0.ini:/etc/pgbouncer/pgbouncer.ini:ro -v <dir>/userlist.txt:/etc/pgbouncer/userlist.txt:ro --entrypoint pgbouncer edoburu/pgbouncer:latest /etc/pgbouncer/pgbouncer.ini`.
  The `.ini` has `* = host=127.0.0.1 port=5433`, `listen_port = 6432`,
  `pool_mode = transaction`, `max_prepared_statements = 0`,
  `default_pool_size = 5` and `auth_type = plain`; the second container is the
  same on 6433 with `max_prepared_statements = 200`.
- **Built 2026-09-28**: (1) `docs/deployment.md` (poolers, server settings,
  `TimeZone`, search paths, a least-privileged role), linked from the index and
  from `typing.md`/`errors.md`. (2) `decode.ts#driftError` says "the database
  sent no value for this column — a connection shared by a pooler that does not
  keep prepared statements?" for `undefined`. (3) **Not a driver bug**:
  reproduced against the probe pooler, `$disconnect({ timeout: 1000 })` settled
  in 1004 ms; without a timeout the driver's `end()` waits for in-flight
  statements by contract (`client-lifecycle.md`), and those statements never
  complete because their responses went to another client. No fork release; the
  guide says to pass `timeout`.

### B144 — B69's family checks miss bigint, boolean, function, `NaN` and unparseable-date values (landed 2026-09-28)

- **What a user hits** (untyped callers only; the type layer rejects each):
  - A text column stores `true` → `'true'`, `5n` → `'5'`, and a function → its
    source text (`'()=>1'`).
  - An Opaque column (`citext`) stores an object as `'[object Object]'`. B69
    fixed that for text and varchar.
  - `bytea` takes a string (`'zz'` → two bytes) and a bigint (`5n` → eight
    bytes).
  - `{ gt: [1] }` on a numeric column is read as `1`.
  - A bigint against interval/time/uuid/boolean/enum/vector, and a boolean
    written to numeric/date/uuid/bytea/enum columns, reach Postgres as raw
    class-42 errors (`42883`, `42846`), which B69's own fix line says should
    never be emitted.
  - An unparseable string written to a `date`/`timestamptz` column is a raw
    `RangeError: Invalid time value`. Filters refuse it; writes do not.
  - `NaN` or a function against bytea is a raw Node `TypeError`.
  - A bigint inside a jsonb value is a raw
    `TypeError: Do not know how to
    serialize a BigInt`.
- **Candidate fix:** complete `expect(family, value, at)` for every family in
  both `scalarValue` and `writeValue`. Scalars take a primitive of the family's
  carrier (number | bigint | numeric string for the numeric families; string for
  text/Opaque/interval/time/uuid/enum; `Uint8Array` for bytea; `Date` or string
  for dates, parsed in writes as filters already do). Operator values that are
  arrays are refused outside `in`/`notIn`/list operators. A bigint inside a
  jsonb value is refused with its path.
- **Decided 2026-09-28** (the user delegated): as the candidate fix, one
  `expect(family, value, at)` shared by `scalarValue` and `writeValue`. Bytea
  takes a `Uint8Array` only (strings and bigints are refused, not encoded). A
  date write parses as filters already do, and B138 then binds the text. A jsonb
  value is walked once for bigints and functions, which are refused with their
  path. Arrays outside the list operators are refused. Pins: the
  `probe/intake.ts` sweep becomes a unit table (every family × every wrong shape
  → `CosmoError`), so no row may reach Postgres. CHANGELOG: behaviour change for
  untyped callers.
- **Repro:** `probe/intake.ts`, `probe/intake2.ts`.
- **Built 2026-09-28** with B139 (`intake.ts#expectedOf`). Departures: the
  numeric families take **any** string, not only a numeric one (Postgres judges
  its text, a class-22 value error, as `specs/errors.md` leaves values); a date
  also takes epoch milliseconds (filters always did); the equality shorthand on
  a tsvector/vector/geo column takes a string (its text form) and refuses the
  rest. The JSON walk (`intake.ts#jsonUnserializable`) runs inside
  `where.ts#jsonParam`, so writes, patches and JSON filters all get it on every
  execution. Pins: the 300+-row table in `tests/unit/family_intake_test.ts`;
  `probe/intake.ts` ended at 0 raw errors and only class-22 value errors
  reaching Postgres.

## Types against runtime, untrusted input, the upgrade (assessment 2026-09-28, second round)

B120–B131 emptied the list, so this round ran three lenses at what every earlier
round held constant. The e2e suite drives the client untyped ("the type layer
has its own regression suite"), and the type suite never runs a query, so
nothing had checked that a query's value has the shape its type claims. Every
string cosmo takes is assumed to come from the program, never from a request.
The CHANGELOG's upgrading notes had never been followed. The probes live in the
git-excluded `probe/` directory (scratch databases `cosmo_probe_types`,
`cosmo_probe_up`, `cosmo_probe_up2`) until these items land. Each item carries
its own repro.

1. **Types against runtime.** The e2e fixture, pulled and generated, with its
   typed `Models`. About 90 typed queries (every column kind, `select`/`omit`/
   `include` at depth, `_count` and relation aggregates, polymorphic and through
   relations, i18n, CustomSql, cursors, `count`/`aggregate`/`groupBy`, `$raw`,
   every mutation's return, streams, mutation streams, `$transaction` in both
   forms, and the first `data` and `delta` of every live surface). Each value is
   printed as a TS literal and assigned to the query's declared result type, so
   `deno check` compares them key by key, excess properties included. Then the
   key sets each surface's type accepts (via the compiler API) against what the
   runtime accepts, key by key, on all 24 models. Filed **B133**, **B134** and
   **B135**.
2. **Untrusted input.** A canary string in 90 string-accepting positions
   (directions, `nulls`, operator and column keys, JSON paths, patch paths,
   `lang`, lock modes, every `$transaction` option, pagination, geo, vector,
   range, enum, ltree, refs), with every statement's text captured, to see
   whether caller input ever reaches SQL text rather than a parameter. Then
   `undefined` values, `__proto__` keys from `JSON.parse`, nesting to 100,000
   levels, 70,000-wide lists, and wrong value types. Filed **B132** (the most
   severe item this round) and **B136**.
3. **The upgrade.** A small app (a hasOne, a hasOneThrough, soft delete, a
   durable slot) set up on v0.12.0 (`git archive`), migrated, generated,
   published and run. Then pointed at `main`, run unchanged, migrated once more,
   and taken through the CHANGELOG's upgrading notes. Plus `migrate` on a fresh
   project. Filed **B137**.

What holds: no canary reached SQL text. Every direction, `nulls`, lock mode,
isolation level, timeout, `readOnly`/`deferrable` and pagination value is
validated before compile, and values go in as parameters. `__proto__` from
`JSON.parse` is refused as a key everywhere, and inside a jsonb value it is
stored as data without polluting a prototype. An `in` list of 70,000 binds as
one array. `page × pageSize` past 2^53 is refused. Outside the filed items,
every runtime value matched its type: bigint/numeric/Decimal carriers, naive and
zoned timestamps, bytea, ranges, geo, vectors, ltree through its codec, nullable
relations, empty aggregates, `delta` payloads on a composite key, stream rows
and `$transaction` tuples. The upgrade holds: v0.12.0's artifacts and code run
unchanged on `main`, its durable slot resumes, its ledger takes a new migration,
the rename note fires from `migrate`'s hand-off, and after `generate` each
renamed relation is a type error with "Did you mean".

Seen and not filed: a relation filter nested 800 levels deep takes Postgres 9 s
to plan (cosmo's compile is 165 ms, the SQL linear in depth). That is the
planner's cost for absurd input, and B132's decision is the place to say what a
guide should tell apps that pass request JSON through. A row inserted by raw SQL
with no translation reads its translated columns as `null` while they are typed
`string`. `specs/i18n.md` states that assumption (every `create` writes one
translation), and a backfill is the fix.

### B132 — an `undefined` filter value drops the condition: a bulk write hits every row, `findOne` returns an arbitrary row (landed 2026-09-28)

- **What a user hits:** the ordinary request-handler shape
  `const userId: number | undefined = req.query.userId`, then
  `comment.updateMany({ where: { userId }, data: … })` or
  `friendShip.deleteMany({ where: { userId } })`. It type-checks, and at runtime
  it rewrote all 3 comments and deleted all 3 friendships in the probe.
  `apiKey.findOne({ where: { token } })` with `token` undefined returned the
  first API key, which is an authentication bypass for a lookup-by-secret. The
  same holds for `count`, `findMany`, `restoreMany`, a relation filter
  (`Articles: { some: { slug: undefined } }`) and an operator
  (`{ token: { equals: undefined } }`). The unique verbs are safe:
  `update`/`delete`/`upsert` refuse "a unique `where` cannot be empty".
- **Why:** `where.ts#compileWhere` skips a member whose value is `undefined`,
  and B109 made that the contract: "a condition object with nothing in it (`{}`,
  or only `undefined` members) means no constraint"
  (`specs/query-compilation.md` "Logical blocks"). That decision was about
  boolean algebra. It never weighed that the same rule turns an absent value
  into "every row" on a bulk write. `docs/querying.md` says touching every row
  "is the explicit `where: {}`, never an omission", and this is an omission.
  Prisma has the same footgun, and later added an opt-in strict mode that throws
  on `undefined`.
- **Candidate fixes (a decision):**
  1. Refuse `undefined` as a value anywhere in a `where` (and `having`, `cursor`
     and relation filters): a `CosmoError` naming the path. "No constraint" is
     spelled by leaving the key out, or `{}`. This breaks B109's
     `OR: [{ a: undefined }, x]` row and any caller building filters with
     optional members.
  2. Refuse only where it is dangerous: a bulk write or a `findOne` whose
     `where` folds to true while not being literally `{}`. Reads keep today's
     rule. This is narrower, but an `undefined` still silently widens a
     `findMany` or a `count`.
  3. Option 2 plus an explicit skip marker (Prisma's `skip`) for callers that
     want the dropping behaviour. Types cannot close this alone:
     `userId?: number` accepts `number | undefined` unless the app sets
     `exactOptionalPropertyTypes`.
- **Recommendation:** option 1. It is one rule, it matches the guide's promise,
  and every `undefined` is a bug at the call site that the error names. It goes
  in the changelog as breaking.
- **Decided 2026-09-28** (user): option 1. `undefined` as a value anywhere a
  filter is read (a `where` at any depth, its operator objects, logical blocks,
  relation filters, `having`, `cursor`, and the `where` of nested reads and
  writes) is a `CosmoError` naming the path. The query options themselves stay
  optional: `findMany({ where: undefined })` is no `where`. `data` is not a
  filter: an `undefined` member there still means "leave it".

- **Landed (2026-09-28):** as decided. `context.ts#undefinedFilter` names the
  path from every filter reader: `whereTerm` (members and logical entries),
  `opsTerm`, `jsonOpsTerm`, relation filters and relation aggregates, `having`,
  `mutate.ts#uniquePredicate` and the cursor. The statement cache
  (`cache.ts#walk`) and the live share key (`share.ts#canonical`,
  `keepUndefined`) keep a nested `undefined` as shape — both used to drop it, so
  a warm `{ where: {} }` entry or group would have answered
  `{ where: { id: undefined } }` without compiling. Top-level options stay
  skipped. `specs/query-compilation.md` "Logical blocks", `docs/querying.md`,
  `docs/from-prisma.md`, CHANGELOG Breaking. Pins: `where_test.ts`,
  `relation_agg_test.ts`, `cache_test.ts`, the e2e repros.

### B133 — a translation table's relation type-checks everywhere and works nowhere (landed 2026-09-28)

- **What a user hits:** `pull` emits the parent's relation to its i18n shadow
  table (`Article.ArticlesI18ns`, `Post.PostsI18ns` in `examples/blog`), and the
  client model keeps it (the B1 fallback: an unregistered target keeps its base;
  `tests/type-tests.ts` `_b1Fallback*` pin that it exists). So `include`,
  `select`, `where`, `orderBy`, `_count.select` and nested writes all accept it,
  and all five reads throw at runtime ("unknown relation article.ArticlesI18ns",
  "unknown column …", "`_count` needs a list relation"). Worse, `_count: true`,
  which the runtime answers without it, is typed with an `ArticlesI18ns: number`
  member that is never there. Found by the literal check on
  `article.update({ include: { _count: true } })`, a live `findMany` and a
  nested `select: { _count: true }`.
- **Candidate fixes (a decision):** drop a model's own translation relation from
  the client model (`ResolveModel` knows the `i18n` entry), so every position
  rejects it and `_count: true` stops claiming it. Or give it a meaning:
  `include: { PostsI18ns: true }` reading every translation row is a plausible
  feature beside `$translations` (which lists only the langs). Dropping is the
  smaller change and is enough unless the feature is wanted.
- **Decided 2026-09-28** (user): drop it from the client model.

- **Landed (2026-09-28):** as decided, narrowed to the relation the decision
  names: a translated model's `HasMany` whose target's table brand is its own
  table plus `_i18n`, the way `generate` finds the shadow table
  (`client.ts#ResolveModel`). The first cut dropped every relation to an
  unregistered branded table from inside the mapped type, and any key remapping
  (`as`, even `as K`) costs the homomorphic shortcut: +58K instantiations on
  `bench:types`' first query. The drop now branches before the mapped type
  (`TranslatedTables`, once per registry), so a registry with no translated
  model resolves as before: first query 50.3K → 52.1K, translated 132.9K →
  136.5K. Pins: `_b1Dropped*` in `type-tests.ts`.

### B134 — a polymorphic relation on a text discriminator reads its discriminator as `never` (landed 2026-09-28)

- **What a user hits:** the common Rails-style shape, `taggable_type text`, as
  `pull` emits it (`string`, here `Unique<string, …>` from a compound unique),
  with a `BelongsTo` discriminator map `{ Article: Article; Video: Video }`.
  Every fetched row types `taggableType` as `never`, so
  `row.taggableType === 'Article'` narrows nothing. The runtime returns
  `'Article'`/`'Video'`. The enum discriminator in the fixture
  (`Revision.entity`) works, and so does the guide's literal-union example,
  which is why no pin caught it.
- **Where:** `src/types/results.ts:202`,
  `Record<DiscKey, Extract<Base[DiscKey], Variant>>`. The `Extract` exists to
  recover a string-enum member, and on a plain `string` it is `never`.
- **Fix:** fall back to the map key when the `Extract` is empty
  (`[Extract<…>] extends [never] ? Variant : Extract<…>`). Pin it on the
  fixture's `Tagging` beside the `Revision` pins. Redeclaring the column as a
  literal union in the entry file is today's workaround, but it drops the
  `Unique` tag, and with it the compound `UniqueWhere`.

- **Landed (2026-09-28):** as proposed (`results.ts#DiscValue`, the map key
  intersected with the column's type). Pinned on a local `B134Tagging` in
  `type-tests.ts` rather than the shared fixture; the pin also checks the
  `Unique` tag survives into `UniqueWhere`.

### B135 — `orderBy`, `groupBy` and the aggregate pickers accept columns Postgres or the runtime refuse (landed 2026-09-28)

- **What a user hits** (each type-checks):
  - `orderBy: { legacyBlob: 'asc' }` on an `xml` column gives raw Postgres
    `42883` "could not identify an ordering operator".
  - `groupBy({ by: ['plainJson'] })` on a `json` column gives raw `42883` "could
    not identify an equality operator". `jsonb` groups fine.
  - `aggregate({ _min: { settings: true } })` on json/jsonb gets the runtime's
    own clear refusal ("needs a column Postgres can order"), but only at
    runtime, and the relation aggregate `_min`/`_max` pickers are the same.
  - `groupBy({ by: ['totalFBFriends'] })` on a `Custom` column gets a clear
    refusal ("resolves in the application"), only at runtime.
  - `groupBy({ by: ['distance'] })` on a `CustomSql` column with arguments
    throws a raw `TypeError` ("reading 'from'"): `by` has nowhere to pass the
    args.
- **Where:** `MinMaxKey` (`src/types/inputs.ts:560`) and the scalar `orderBy`
  keys take json/xml; `GroupByQuery['by']` is `ScalarKey<Model>`, which includes
  Custom and args-bearing CustomSql keys.
- **Fix:** exclude json and xml from ordering and `_min`/`_max`, plain `json`
  and xml from `by`, and Custom and args-bearing CustomSql from `by`. Argless
  CustomSql (`nameLength`) groups fine at runtime and stays. For JS callers, the
  runtime refuses the `42883` shapes with a `CosmoError` before Postgres, like
  the json `_min` one does.

- **Landed (2026-09-28):** types: `core.ts#UnorderablePgType` (xml and the
  geometric built-ins, probed: no btree or hash opclass on 18) leaves
  `OrderByScalar` and `query.ts#GroupByKey`, which also drops Custom and
  `ArgsCustomSqlKey`; `MinMaxFields` / `MinMaxKey` drop Json (the leak was
  `KeyOfType`'s rescue distributing over `Json<JsonPure>`'s union and matching
  its `string` member). Runtime: `compile.ts#refuseUnorderable` for order and
  group keys (plain `json` included, by `pgType`), `minMaxOnly` judges an
  Opaque's type against the same list, and a CustomSql builder that throws
  without args becomes a `CosmoError` (`context.ts#colRef`).

### B136 — wrong input that compiles to broken SQL or throws a raw error (landed 2026-09-28)

For JS callers and request-shaped input (every shape here is a type error).
Earlier rounds' wrong-input sweep (B64–B72) did not reach these:

- `orderBy: { search: { rank: 'x' } }` and
  `orderBy: { location: { distanceFrom: point } }` without `dir` put the text
  `undefined` into the statement: Postgres "syntax error at or near
  "undefined"". The order suffix should require `dir`, or default it.
- `where: { seats: { contains: '[1,2)' } }` (a range as a string) binds the
  string `"undefined"`, giving `22P02`. `location: { dWithin: { geometry, … } }`
  (the wrong key for `from`) throws
  `TypeError: Cannot destructure property
  'srid'`.
- Wrong value types: `where: { id: true }` passes Postgres's `42883` through
  unmapped as a raw `PostgresError`. `createdAt: { gt: 'yesterday' }` throws
  `RangeError: Invalid time value`. `where: { id: [1, 2] }` reads the array as
  an operator object: "unknown operator '0'".
- An `OR` over more than 65,534 bound values (`OR: ids.map((id) => ({ id }))`, a
  sync job's shape) fails with the driver's raw `MAX_PARAMETERS_EXCEEDED`. The
  error should name the limit and point at `in`, which binds any length as one
  array.
- A `where` nested 10,000 deep ends in
  `RangeError: Maximum call stack size
  exceeded`. It is a rejection, not a
  crash, but a raw one. A depth cap with a `CosmoError` would also bound B132's
  untrusted-input story.
- Unknown keys pass silently in two places where they are refused everywhere
  else: `omit: { nope: true }`, and an extra key in an order object
  (`{ dir: 'asc', collate: 'x' }`).
- After a rename (B117), an untyped call site's `Profiles: { create }` fails
  with "unknown column user.Profiles". It is a relation, and the runtime has
  `nearestName`: "did you mean 'Profile'?" belongs there as it does in the type
  error.

- **Landed (2026-09-28):** all seven. `dir` is required on the distance, rank
  and args shapes (`plainDirOf`); an order object's keys are closed
  (`orderDirOf`); ranges, GeoJSON operands and `dWithin` check their shape;
  `where.ts#scalarValue` refuses a boolean or Date against another family (the
  driver binds both typed) and an unparseable date (its serializer throws); an
  array condition names `in`; `mapError` maps the driver's
  `MAX_PARAMETERS_EXCEEDED`; `context.ts#filterDepth` caps a filter at 256 path
  segments (the stack gave out near 2,000, a 1,000-hop relation filter exhausts
  the Postgres parser), and the cache/share walks give up past it so the
  compiler's refusal is what surfaces; `omit` keys are checked;
  `schema.ts#columnOf` / `relationOf` suggest the nearest column or relation
  (`nearestName` moved to the leaf `names.ts`).

### B137 — CLI messages found following the upgrade (landed 2026-09-28)

- `cosmo migrate` on a fresh project (no artifact yet) prints
  "`subscription-setup did not run: … cannot load the metadata artifact …:
  Module not found "file:///…/cosmo.metadata.ts"`",
  then "`generate --check: …/cosmo.metadata.ts is stale`". The artifact is
  missing, not stale. The hand-off should say "no metadata artifact yet — run
  `cosmo generate`, then `cosmo subscription-setup`", once, and skip both steps
  (`src/cli/main.ts:643`, `:691`, `src/cli/generate.ts:110`).
- `pull`'s rename note names the base (table-derived) name: "relation
  Users.Profiles is now Users.Profile". The CHANGELOG's upgrading note shows
  `User.Profiles`, and the entry file and every call site say `User`/`user`.
  `pull` knows only the base, so either the note names the base interface as
  such (`UsersBase.Profiles`), or the CHANGELOG example matches what is printed
  (`src/cli/pull.ts#reportRenames`).

## Four lenses on writes and operations (assessment 2026-09-28)

B110–B119 emptied the list, so this round ran four lenses aimed at what every
earlier round held constant. Reads had a reference; writes never had one.
Nothing had ever written to a row cosmo was writing to at the same moment.
`migrate` had only ever run the files its own tests wrote. The guides were
type-checked but never run. The probes live in the git-excluded `probe/`
directory (scratch databases `cosmo_probe_mut`, `cosmo_probe_mig`,
`cosmo_probe_docs_*`) until these items land. Each item carries its own repro.

1. **Random mutations against a reference.** A six-table schema (soft delete on
   two tables, a nullable hasOne, a nullable FK with `on delete set null`, a
   through table with a join column, a cascading child). There is a Decimal, a
   bigint, a nullable text list and a shaped jsonb column. About 2,100 random
   operations over seven seeds: `create`/`update`/`upsert` with nested
   `create`/`connect`/connect-or-create/`set`/`disconnect`/`update`/`delete` at
   two levels, every scalar op family, `createMany` with `skipDuplicates`,
   `updateMany`/`deleteMany`/`restoreMany` under the soft-delete flags, and
   singular `delete`/`restore`. A JS reference applied the documented semantics
   to a snapshot, and after each operation the whole database was compared with
   it. Pool names were kept small, so about 40% of the operations hit a unique
   violation or a miss on purpose, to test atomicity. Filed **B121**, **B122**,
   **B123**, **B127**, **B128** and **B129**.
2. **Concurrency.** Twenty racing upserts on one new key, connect-or-create on
   one new key, 50 concurrent increments of one row, 40 concurrent `updateMany`
   increments, `deleteMany` behind a row lock, a deadlock and serializable write
   skew with and without `retry`, a query awaited after its transaction, and a
   pool of one. Filed **B120** (the most severe item this round), **B122** and
   **B126**.
3. **`migrate` in use.** Postgres constructs the splitter's quoting rules do not
   name, session state set by a file, a BOM, and three runners at once on a
   fresh database and on an existing ledger. Filed **B124** and **B125**, and
   the message half of **B131**.
4. **The guides, run.** Each guide's `check:docs` probe was executed (lines
   marked `@ts-expect-error` commented out) against a fresh copy of
   `examples/blog`, migrated, published and seeded. 17 of 30 run to the end. Of
   the 13 that don't, most use a `declare`d stand-in client (`geo`, `shops`,
   `wiki`, `metadata`) or need an extension, a directory or rows the seed does
   not create. Three are real: filed **B130** and the rest of **B131**.

What holds: outside the filed items, all ~2,100 operations agreed with the
reference row for row. That covers the numeric op order
(`(x + inc − dec) × mul
÷ div`, integer division truncating), Decimal rounding
at the column's scale, `remove` before `push`, `push` on a NULL list, jsonb
patch chains (including array-index append), every soft-delete scope on the bulk
verbs, `skipDuplicates`, and cascades. With no concurrency the returned rows and
counts matched the database. `MutationStream` follows its contract under both
`continueOnError` settings. A deadlock surfaces as `ConcurrencyError(40P01)` and
a serialization failure as `ConcurrencyError(40001)`, and `retry` resolves the
write skew. With the ledger present, a racing data migration applies once and
the losers get the race-guard message. A BOM does not break a directive.

**Decided 2026-09-28** (the user delegated every open choice; each item's
"Decided" bullet is its contract, and the owning spec is updated as the item
lands). Build order, one branch per item, gated and merged in turn:

1. **B120**: row addressing (mutate.ts write CTEs, bulk counts). Everything
   below compiles against it.
2. **B121**: the in-statement check mechanism (mutate.ts close, execute.ts
   mapping).
3. **B123**: the overlap check, on B121's mechanism.
4. **B128**: to-one nested update must-match, on B121's mechanism.
5. **B122**: branch-gated checks plus the selector-race retry (execute.ts,
   errors.md).
6. **B129**, **B127**: small compiler changes.
7. **B126**, **B130**: transaction client and live surface.
8. **B124**, **B125**, **B131**: migrate and messages.

B120, B122, B123, B128, B129 and B130 change behaviour; they shipped in v0.13.0
(2026-09-29) with an upgrading note in the changelog.

**All twelve landed 2026-09-28, in one pass** (the user asked for one pass
rather than a branch each): one branch, `backlog-b120-b131`, gated once at the
end. Each item's "Landed" bullet says where the build departed from its
"Decided" bullet (B122's gate, B123's comparison) and why. The CHANGELOG's
Unreleased section carries the upgrading notes. The randomized mutation probe
still disagrees with its reference in about five of 400 operations per seed: the
reference encodes the old semantics that B123 and B128 changed, plus a handful
where two errors race and the other one surfaces first; both roll back fully.

Seen and not filed: a query built inside a `$transaction` callback and never
awaited is never sent. That is the lazy `QueryPromise` contract, and Prisma
behaves the same way. Using the outer client inside a callback on a
one-connection pool hangs; that is pool starvation, the driver's to report.

- **Landed (2026-09-28):** `afterMigrate` checks for the artifact once and skips
  the reconcile and the check with one note; `generate --check` says "does not
  exist yet" for a missing output. The rename note names the base interface and
  its table (`UsersBase.Profiles`, `public.users`), and the CHANGELOG example
  matches it.

### B120 — rows addressed by `ctid` lose concurrent writes: bulk verbs skip rows and still count them, singular verbs report not-found (landed 2026-09-28, `154e81c`)

- **Seen:** every write addresses its rows in two steps. A CTE reads them
  (`select tableoid, ctid, * … where <where>`), then the write targets
  `where (tableoid, ctid) in (select … from w1)`. In READ COMMITTED, a row
  another transaction updated while this statement waited for its lock is
  re-checked by Postgres against the row's _new_ version, and that version has a
  new `ctid`. The re-check fails and the row is silently skipped. Measured on
  Postgres 18:
  - 50 concurrent `update({ data: { score: { increment: 1 } } })` on one row:
    about 40 reject with `NotFoundError` for a row that exists, and their
    increments are lost.
  - 40 concurrent
    `updateMany({ where: {}, data: { views: { increment: 1n } } })` over 5 rows:
    every call returned 5 (200 in all), yet each row went up by 17, not 40. A
    plain `UPDATE … SET views = views + 1` run the same way reaches 40.
  - `deleteMany` (soft, and `force: true`) while a raw transaction holds the
    rows' locks and then commits an unrelated update: 20 rounds of 20 left every
    row live, and every call reported `5`.
  - a singular `update` beside raw updates of a _different column_ of the same
    row: 14 of 15 rejected with `NotFoundError`.
  - `$transaction(…, { retry: true })` around a deadlock: the retried victim
    fails with `NotFoundError`, which is not retryable.
  - concurrent `upsert`s on an existing key: 7 to 13 of 20 reject with
    `NotFoundError`.
- **Why the count lies:** the bulk verbs return `count(*) from w1`, the rows the
  read CTE matched, not the rows the write changed.
- **Who hits it:** anything with two writers on one row: counters, a worker
  claiming jobs next to a sweeper, a soft delete while a user edits. The failure
  is either a false `NotFoundError` or a silent no-op that reports success,
  which is the worst shape.
- **Candidate fix:** address rows by primary key
  (`where (pk…) in (select pk…
  from w1)`, or a join on the key), so the
  re-check follows the row's identity and not its physical position. Carry the
  original `where` into the write itself as well, so a row that no longer
  matches after the concurrent update is skipped the way a plain
  `UPDATE … WHERE` skips it. Return the count from the write CTE. `ctid` stays
  only for a model with no key, where a concurrent update then means a skipped
  row, documented. The cardinality guard, the self-write images and the
  soft-delete scopes all read `w1` and need a pass. Pins: the four scenarios
  above as e2e tests with a lock-holding raw transaction, deterministic (no
  timing races needed).

- **Decided (2026-09-28, delegated to Claude):** address by primary key. Every
  write CTE targets
  `where (pk…) in (select pk… from w1) and <the
  query's own where + soft-delete scope, compiled against the write's alias>`.
  Postgres then re-checks the row by identity and re-evaluates the filter on the
  new version, which is exactly a plain `UPDATE … WHERE`: a row that still
  matches is written, and one that stopped matching is skipped. The bulk count
  comes from the write CTE (`count(*) from w3`), never from `w1`. `w1` stays for
  the cardinality guard, `__matched` and the self-write images; the images read
  the write's `RETURNING`. `tableoid` goes, since a partitioned table's PK
  carries the partition key. A model with no primary key keeps `ctid` plus the
  re-applied `where`. A concurrent update there skips the row, and the count
  says so truthfully, as `specs/query-compilation.md` will document. Covers
  `update`/`updateMany`/`delete`/`deleteMany`/`restore`/`restoreMany`, the
  upsert update branch, and every nested write that addresses existing rows
  (`disconnect`, `set`'s detach, nested `update`/`delete`, `connect`'s FK
  update). **Tried and rejected (2026-09-28):** locking the pick
  (`for no key update of <alias>` on `sel`) does not fix it. Measured with the
  lock in place: 9 of 50 increments still failed with `NotFoundError`,
  `updateMany` still overcounted, and `deleteMany` still left rows in 20 of 20
  rounds. The pick re-checks and returns the newest version, but the `UPDATE`
  scans with the statement's snapshot, where that version is not visible, so a
  `ctid` from the pick never matches. Addressing by key lets the `UPDATE` find
  the old version and follow the update chain to the new one. **Upgrading
  note:** bulk counts can now come back lower than the matched rows, because
  they are true.

- **Landed (2026-09-28):** as decided. `mutate.ts#mutateRows` compiles the
  addressing twice (against `sel` and against the write's own row) and targets
  `(pk…) in (select pk… from sel)`; bulk counts read the write CTE; a model with
  no primary key keeps `(tableoid, ctid)` plus the re-applied addressing. The
  i18n shadow upsert now reads only the rows the parent write reached. The
  probe's scenarios all pass (50/50 increments, 40×5 `updateMany` = 200 with
  every row at 40, 0/20 `deleteMany` rounds leaving rows). Pins:
  `tests/integration/write_integrity_test.ts` (four lock-holding scenarios,
  deterministic via `pg_stat_activity`), SQL pins moved in the unit suites.

### B121 — a failed nested write commits the rest of the statement outside `$transaction` (landed 2026-09-28, `154e81c`)

- **Seen:** `specs/query-compilation.md` promises nested writes are one
  statement, "atomic even outside an explicit transaction". Two paths break it:
  - a `connect` that matches no row is checked in JS after the statement returns
    (`execute.ts#validateChecks`). The statement has already autocommitted, so
    the error arrives with every other write kept.
    `author.create({ data: { …, Posts: { create: { data: [{ …, TagsViaPostTags:
    { connect: { where: [{ name: 'nope' }] } } }] } } } })`
    throws `NotFoundError` and leaves the author and the post.
    `post.update({ where,
    data: { views: { increment: 5n }, TagsViaPostTags: { connect: … } } })`
    throws and keeps the increment.
  - a singular `update`/`upsert` whose root row is missing still runs the nested
    writes that do not read the root: a through relation's `create` of the
    target, a belongsTo connect-or-create.
    `post.update({ where: { slug:
    'missing' }, data: { TagsViaPostTags: { create: { data: [{ relation: {
    name: 'orphan' } }] } } } })`
    throws `NotFoundError` and leaves tag `orphan`. When the created row
    collides with a unique, the caller sees a `UniqueViolationError` in place of
    the not-found. Inside `$transaction` both roll back correctly. 81 of the
    probe's 2,100 operations left writes behind.
- **Candidate fix:** fail inside the statement. The final select raises when a
  check fails (a cast of a marker string, `('cosmo:check:<n>')::int`, gives an
  error the executor maps back to `NotFoundError` with its label), so Postgres
  aborts the whole statement. Gate every nested write on the root's presence the
  way the cardinality guard gates the root. Pins: the three repros above outside
  a transaction, asserting the database is unchanged.

- **Decided (2026-09-28, delegated to Claude):** raise inside the statement
  whenever the chain holds more than the root write. The final select gains one
  `case when <failed> then ('cosmo:check:<n>')::int end` column per check. The
  `22P02` that produces aborts the statement (the WITH writes have run, and the
  error rolls them back), and `execute.ts` maps the `cosmo:check:<n>` marker
  back to the error the JS-side check throws today, with the same class and
  message. Checks raised this way: every `connect` must-match, the root's
  not-found, the `ifVersion` conflict, and the cardinality guard. A chain that
  is only the root write keeps today's JS-side path, since nothing was written
  either way, so its SQL text and pins do not move. The root's not-found is
  raised in-statement, and that is also what keeps the root-independent nested
  writes from committing, so no separate gating is needed. B122, B123 and B128
  reuse this mechanism, so it lands first after B120.

- **Landed (2026-09-28):** as decided. `mutate.ts#checkColumns` raises when the
  chain holds more than one write; the marker is a sub-select
  (`(select 'cosmo:check:<n>')::int`), because the planner folds a constant cast
  in a `CASE` arm at plan time (verified). `execute.ts#markerError` maps it back
  through the hook-visible path. Found on the way: a to-many/hasOne `connect`
  under a missing root set the child's FK to NULL and committed (a one-write
  chain); the FK update and its check now require the parent row. Pins: the
  repros in `write_integrity_test.ts`.

### B122 — `upsert`: the create branch fails on the update branch's `connect`, and the selector races (landed 2026-09-28, `154e81c`)

- **Seen:**
  - `author.upsert({ where: { email: 'new@x' }, create: {…}, update: { Posts: {
    connect: { where: [{ slug: 'nope' }] } } } })`
    takes the create branch, inserts the author (kept, B121), then throws
    `NotFoundError` from the _update_ branch's connect check. That check should
    not exist on the branch that did not run. `set` naming a missing row does
    the same. Six of the probe's operations hit this.
  - `specs/errors.md` "Upsert racing an insert" says `upsert` compiles to
    `INSERT … ON CONFLICT`, "so a duplicate on the upsert's own selector never
    raises". It compiles to a select plus `insert … where not exists`. Twenty
    concurrent upserts on one new key: 4 to 8 reject with `UniqueViolationError`
    on the selector's own constraint, and the rest hit B120. Connect-or-create
    races the same way (3 to 9 of 20). Prisma has this race too, but the spec
    says cosmo does not.
- **Candidate fix:** gate the update branch's checks on its CTE having run. For
  the race, either compile the root to
  `insert … on conflict (<selector
  columns>) do update` where the selector is
  a plain unique (a partial index needs its predicate, and soft-delete
  visibility needs thought), or correct the spec and document the race with
  `retry` as the answer. Needs a decision.

- **Decided (2026-09-28, delegated to Claude):**
  - the update branch's connect/set checks are gated on the update CTE having
    written a row (`exists (select 1 from w_update)`), and the create branch's
    on the insert's.
  - the race: **no `ON CONFLICT`**. The selector can be a partial or compound
    unique (`specs/unique.md`), soft-delete visibility decides the branch, and
    both branches carry nested writes, so a conflict target would have to
    re-derive all of that. Instead, a `23505` whose constraint is the selector's
    own unique (known from the artifact) means the race was lost. Outside a
    transaction the executor re-runs the statement, up to 3 attempts. The failed
    attempt rolled back whole (B121), and a new READ COMMITTED statement sees
    the winner's row, so the update branch runs. Inside a transaction it cannot
    re-run (the error aborted the transaction), so it rejects with
    `ConcurrencyError` (retryable), which `$transaction({ retry })` already
    handles. A `connect: { where, create }` that loses the same race on its
    `where`'s unique gets the same treatment. `specs/errors.md` "Upsert racing
    an insert" is rewritten to say so. **Upgrading note:** inside a transaction
    the lost race is a `ConcurrencyError`, not a `UniqueViolationError`.

- **Landed (2026-09-28):** with one change to the decided gate. The checks are
  gated on the branch having been **taken** (`exists`/`not exists` over the
  addressing CTE), not on its write having returned a row: a missing connect
  keeps its own branch's write from running, so a written-row gate would have
  hidden exactly the failure it guards. For the same reason a belongsTo
  connect's guard moved from `sel` onto the write, so an upsert whose
  update-branch connect misses no longer falls through to the create branch. The
  race: `CompiledMutation.races` names the selector (and every connect-or-create
  `where`); `model-client.ts#singular` re-runs up to 3 times outside a
  transaction and raises `ConcurrencyError` inside one. An upsert root not-found
  (its row changed or went while the statement waited) counts as the same race.
  A soft-deletable model without `withDeleted` can hide the conflicting row, so
  there the race is "maybe": re-run outside, surfaced as the
  `UniqueViolationError` inside. Probe: 20/20 racing upserts and 20/20
  connect-or-creates succeed.

### B123 — two nested ops that hit one row in one statement: one of them is silently lost (landed 2026-09-28, `154e81c`)

- **Seen:**
  `author.update({ data: { Posts: { delete: { slug: 'q1' }, update: {
  where: { slug: 'q1' }, data: { views: { increment: 1n } } } } } })`
  soft-deletes q1 and drops the increment.
  `{ update: …, disconnect: { slug: 'q1' } }` keeps the increment and drops the
  disconnect. Postgres applies only one modification per row per statement, and
  which one wins depends on the plan. Nothing reports it.
- **Also:** filter ops (`disconnect`, `update`, `delete`, `set`'s detach) see
  the pre-statement rows, so a row created in the same payload is untouched by a
  sibling `disconnect: {}`. That is coherent, but no guide says so.
- **Candidate fix:** needs a decision. Either chain the ops so each later write
  reads the earlier one's `RETURNING` (a defined order, as Prisma documents), or
  refuse at runtime when two write CTEs touched one key (the close can compare
  their key sets). Either way, document the snapshot rule.

- **Decided (2026-09-28, delegated to Claude):** refuse, don't order. Chaining
  ops into a defined order makes each later op re-derive its target set from the
  earlier op's `RETURNING`: a large compiler change for a payload that is almost
  always a mistake. When two write CTEs in one chain target the same table, the
  close gets one in-statement check per pair (B121's mechanism):
  `exists (select 1 from wA join wB using (pk…))`. It raises a `CosmoError`
  naming both ops and the key ("`Posts.delete` and `Posts.update` both reach
  post id 7; one statement can apply only one of them — split the call, in a
  `$transaction` if they must commit together"). This includes the root write
  against a nested one on a self relation. Only chains with such a pair pay for
  the check. `docs/querying.md` "Nested writes" gains the snapshot rule: filter
  ops see the rows as they were before the call, so a row created in the same
  payload is out of their reach. **Upgrading note:** a payload that silently
  lost a write now throws.

- **Landed (2026-09-28):** as decided, comparing each pair on the rows it
  _meant_ to reach, not on `RETURNING`: of two writes that reach one row,
  Postgres applies one and the other's `RETURNING` silently lacks it (so the
  decided `wA join wB` never fires — measured). A write addressed through `sel`
  compares its `sel`; a direct write (`disconnect`, `set`'s detach, a connect's
  FK update) re-reads its `where` in a pick CTE compiled only when a pair needs
  it, and before the read-back overrides are installed. `docs/querying.md`
  "Nested writes" states the snapshot rule.

### B124 — `migrate`: a file that sets `search_path` or a role can never be recorded (landed 2026-09-28, `154e81c`)

- **Seen:** the ledger `INSERT` is unqualified and runs as the file's last
  statement in the same session. A file that runs `set search_path to app` fails
  with
  `recording the ledger row failed: relation "cosmo_migrations" does
  not exist`,
  and rolls back every time. `pg_dump` output begins with
  `SELECT pg_catalog.set_config('search_path', '', false);`, so a dumped schema
  used as the first migration (the usual adoption path, beside `baseline`)
  cannot apply. `set role <less privileged>` fails the same way with
  `permission denied for table cosmo_migrations`. In a no-transaction file the
  setting also leaks into the next file.
- **Candidate fix:** resolve the ledger's schema once at connect
  (`current_schema()`) and qualify every ledger statement. Run
  `reset role;
  reset search_path` (or `RESET ALL`) before the ledger insert
  and between files, so the author's session state never reaches cosmo's
  statements or the next file. Pins: a pg_dump-shaped file and a `SET ROLE`
  file.

- **Decided (2026-09-28, delegated to Claude):** resolve the ledger's schema
  once at connect (`select current_schema()`, before any file runs) and
  schema-qualify every ledger statement. Run `reset role` right before the
  ledger insert (inside the file's transaction), so a file's `SET ROLE` never
  applies to the insert. Between files, run `reset all; reset role` on the
  session, so a no-transaction file's settings never reach the next file. The
  migration SQL itself is untouched: a file that sets `search_path` still gets
  it for its own statements. Pins: a pg_dump-shaped first file
  (`set_config('search_path', '', false)` + qualified DDL), a `SET ROLE` file,
  and a no-transaction file whose `SET` must not reach the next file.

- **Landed (2026-09-28):** as decided (`ledger.ts#resolveLedger`, `RESET ROLE`
  before the insert, `RESET ALL; RESET ROLE` after each file). Pins in
  `migrate_test.ts`: a pg_dump-shaped file, a `SET ROLE` file, a no-transaction
  `SET` that must not reach the next file.

### B125 — the migration splitter breaks `BEGIN ATOMIC` bodies and multi-action rules (landed 2026-09-28, `154e81c`)

- **Seen:**
  `create function one() returns int language sql begin atomic
  select 1; end;`
  (the SQL-standard function body, Postgres 14+) splits at the inner `;`. The
  trailing `end` then reports "cosmo owns the transaction of a migration file",
  which is wrong advice: `no-transaction` would run the broken halves.
  `create rule r as on insert to a do also (insert into b …; insert
  into c …);`
  splits inside the parentheses and fails with `syntax error at end
  of input`.
- **Candidate fix:** do what psql's lexer does. Track parenthesis depth (split
  only at depth 0), and after `BEGIN ATOMIC` hold `;` until the matching `END`
  (nested `CASE … END` counts). Pins in the splitter's unit suite.

- **Decided (2026-09-28, delegated to Claude):** as the candidate fix. Paren
  depth, plus `BEGIN ATOMIC … END` held open with nested `CASE … END` counted.
  The keywords are only recognized at token boundaries outside quotes and
  comments, the way the splitter already treats everything else.

- **Landed (2026-09-28):** as decided. Unit pins in `split_test.ts`; an e2e step
  applies a multi-action rule and (on Postgres 14+) a `BEGIN ATOMIC` function.

### B126 — a query awaited after its `$transaction` ended runs outside it (landed 2026-09-28, `154e81c`)

- **Seen:**
  `let p; await client.$transaction(async (tx) => { p =
  tx.author.update({…}); }); await p;`
  performs the update, autocommitted, after the transaction has committed. The
  same holds for a read. The lazy `QueryPromise` dispatches on first `await`,
  and by then the transaction's connection is back in the pool.
- **Candidate fix:** a transaction client marks itself finished on
  commit/rollback, and a dispatch after that rejects with a `CosmoError`
  ("created inside a transaction that has already committed"). This matches what
  `specs/transactions.md` already does for dead savepoint handles.

- **Decided (2026-09-28, delegated to Claude):** as the candidate fix, rejecting
  with `CosmoError`. It applies to all three forms (callback, batch, manual
  after `$commit`/`$rollback`). A `QueryPromise` created inside and first
  awaited inside still behaves as today.

- **Landed (2026-09-28):** as decided. `ClientCore.ended` is filled at commit /
  rollback (callback form, and `$commit`/`$rollback`); `runStatement` and
  `runCursor` refuse a dispatch after that. The batch form adopts outer-client
  queries, so there is nothing to mark; `$execute` is the driver's own template
  and stays uncovered.

### B127 — a JSON patch under a missing optional parent does nothing (landed 2026-09-28, `154e81c`)

- **Seen:** with `meta: Json<{ a?: number; b?: { c?: string } }>`,
  `update({ data: { meta: { patch: [{ path: '.b.c', value: 'x' }] } } })` on
  `{}` type-checks, succeeds, and leaves `{}`: `jsonb_set` creates only the last
  key and returns the target unchanged when a parent is missing.
  `specs/mutation-payloads.md` says "a patch can never address a path whose
  parents are absent-by-type", but an optional parent is absent at runtime.
- **Candidate fix:** the path is shape-derived, so each intermediate segment is
  known to be an object or an array. Compile each patch to create its missing
  parents (`jsonb_set(doc, '{b}', coalesce(doc->'b', '{}'))` before the leaf),
  then correct the spec's sentence.

- **Decided (2026-09-28, delegated to Claude):** create missing parents. For
  each patch, every intermediate prefix of the path is first set to
  `coalesce(doc #> '{prefix}', <empty>)`, where `<empty>` is `'[]'` when the
  next segment is numeric and `'{}'` otherwise. The runtime reads that from the
  path, so no shape is needed in the artifact. The result is that a typed patch
  always lands. An intermediate that exists but holds a scalar or null (a shape
  violation already in the data) keeps today's behaviour. Correct the sentence
  in `specs/mutation-payloads.md`.

- **Landed (2026-09-28):** as decided, with the document named once in a
  sub-select per deeper patch (repeating it per parent would double the text at
  every level). One-segment patches compile as before.

### B128 — a to-one nested `update` with nothing to update is a silent no-op (landed 2026-09-28, `154e81c`)

- **Seen:** `author.update({ data: { Profile: { update: { bio } } } })` for an
  author with no profile succeeds and changes nothing. So does
  `post.update({
  data: { Author: { score: { increment: 1 } } } })` for a post
  with no author, or with a soft-deleted one. A `connect` that matches nothing
  throws `NotFoundError`. Prisma throws for the nested update too.
- **Candidate fix:** needs a decision: a must-match check like `connect`'s
  (raised in-statement once B121 lands), or documenting the no-op in
  `docs/querying.md` "Nested writes".

- **Decided (2026-09-28, delegated to Claude):** throw `NotFoundError`, as
  `connect` does and Prisma does, raised in-statement through B121's mechanism
  so nothing else commits. This covers hasOne/hasOneThrough `update` with no
  related row, and belongsTo bare-payload `update` with a null FK or a parent
  that soft-delete hides. The message names the relation ("`update` on
  author.Profile matched no row (missing, or soft-deleted)"). hasMany
  `update: { where, data }` stays a filter, so matching zero rows is fine.
  **Upgrading note:** a nested to-one update that silently did nothing now
  throws.

- **Landed (2026-09-28):** as decided, checked per parent row
  (`mutate.ts#mustReach`), so an `updateMany` whose nested to-one update misses
  under one parent throws too.

### B129 — re-deleting a soft-deleted row moves its `deletedAt` (landed 2026-09-28, `154e81c`)

- **Seen:** `post.delete({ where, withDeleted: true })` on an already-deleted
  row stamps `now()` again. `specs/soft-delete.md` calls it "a timestamp no-op",
  and a purge by age (`deletedAt < …`) then keeps a row it should have removed.
- **Candidate fix:** `set deleted_at = coalesce(deleted_at, now())`, for the
  singular and the bulk verbs.

- **Decided (2026-09-28, delegated to Claude):** as the candidate fix. A
  re-delete keeps the first deletion time. **Upgrading note** (behaviour change,
  one line).

- **Landed (2026-09-28):** as decided.

### B130 — `patch()` on a paginated live query drops `pageSize`, and the next page move throws (landed 2026-09-28, `154e81c`)

- **Seen:** the `docs/live-queries.md` "Controlling a subscription" example runs
  `recent.patch({ where, orderBy })` and then `recent.jump(3)`. The patch
  replaces the query, `pageSize` goes with it, and `jump` throws "`page`
  requires `pageSize`". The guide type-checks but fails when run.
- **Candidate fix:** carry the surface's `page`/`pageSize` across a patch that
  omits them (patch is for filter and order, and the guide reads it that way),
  or reject the patch up front. Needs a decision; then fix the guide either way.

- **Decided (2026-09-28, delegated to Claude):** `patch()` keeps paging. When
  the patch omits them, `pageSize` (offset surfaces) and `take` (cursor
  surfaces) carry over from the current query. `page` resets to 1 and a cursor
  window restarts from the top, because a new filter or order makes the old
  position meaningless. Passing them in the patch sets them explicitly. The
  `docs/live-queries.md` sentence on `patch()` says so, and its example then
  runs as written. **Upgrading note:** `patch()` returns to the first page.

- **Landed (2026-09-28):** as decided. A cursor surface's "top" is the cursor it
  was opened on (a `CursorPaginatedResult` always has one): a patch without
  `cursor` restarts there with the opening `take`. The existing live step that
  pinned "cursor mode cannot lose its cursor" now pins the restart.

### B131 — messages and a guide nit found running things (landed 2026-09-28, `154e81c`)

- `connection.replicas: [process.env.A!, process.env.B!]` with the variables
  unset (the guide's own shape) fails with "must be an array of connection URLs
  or postgres() instances, got an array". It should name `replicas[0]` and say
  it is `undefined`.
- Three `migrate` runners on a fresh database: the losers of the ledger's
  `create table if not exists` race get a raw
  `duplicate key value violates unique constraint "pg_type_typname_nsp_index"`
  with no file named. Retry the create once on `23505`, or say "another runner
  is creating the ledger; re-run".
- `docs/errors.md` shows `updateMany({ where: {}, data: { slug: 'x' } })` as the
  every-row spelling. Run against any table with two rows it is a unique
  violation. Use a non-unique column.

- **Decided (2026-09-28, delegated to Claude):** all three as written. The
  replicas message names the index and the value's type. The ledger create
  catches `23505`/`42P07`, re-reads, and continues, because the table now
  exists. The guide uses `data: { tags: [] }`.

- **Landed (2026-09-28):** as decided.

## CI on the self-hosted runner (requested 2026-09-27)

### B119 — CI runs on `khidmat`, a persistent machine, beside GitHub's runners (landed 2026-09-27)

`khidmat` (Ubuntu 24.04, 4 cores / 7 GB) carries three repo-level runners:
`khidmat` (labelled `postgres`), `khidmat-2`, `khidmat-3`, each a systemd
service. The split, with a job's `runs-on` defaulting per job and the repository
variable `RUNS_ON` overriding every job (e.g. `ubuntu-latest` while the machine
is down):

- **GitHub's runners:** the e2e + coverage job (the longest, ~1.7x slower on
  khidmat's cores) and the Postgres 13-17 matrix (five suites at once).
- **`postgres` runner:** the Node e2e job — one e2e suite at a time on the
  machine. Three at once drove the load to ~6.7 on 4 cores and the live-query
  pins, which count refreshes inside 40-400 ms throttle windows, failed
  (`emits: 2/true 7/true 8/true` — every burst write consumed alone).
- **any self-hosted runner:** static checks, the example, Bun, workerd.

What a persistent host changed, in `.github/start-postgres.sh` and the jobs:

- **Its own Postgres holds 5432**, so under Actions the container takes a port
  Docker picks and the script hands `PG_NAME`, `PG_PORT` and
  `COSMO_TEST_ADMIN_URL` to later steps through `$GITHUB_ENV`.
- **The port is published on loopback only.** `-p 5432:5432` binds 0.0.0.0, and
  Docker's rules sit ahead of the host firewall: on a public machine that is a
  `postgres/postgres` superuser on the internet.
- **Containers outlive jobs.** Each job's container is named for its run,
  attempt, job and major, is removed in an `if: always()` step, and the script
  first removes any CI-labelled container older than three hours.
- **`~/.gitconfig` outlives jobs.** The example job's token rewrite goes to a
  job-local `GIT_CONFIG_GLOBAL` under `$RUNNER_TEMP`.
- **What persists is kept:** pnpm is the release binary in the runner's tool
  cache (`.github/actions/pnpm`; `pnpm/action-setup` npm-installed it every job,
  ~30 s); the pnpm store stays on disk (the Actions-cache round trip only on a
  hosted runner); postgis + pgvector is a local image built once and rebuilt
  when its recipe changes or it is a week old (container start 31 s → ~6 s).

Found on the way: `relay_ha_preference_test.ts` counted relay ports up from
7600, so two suites on one host collided (`EADDRINUSE`); it now asks the OS for
free ones. `keyed_test.ts`'s "a failing finish" step took the first emit after
recovery, which can be the failed refresh's own retry still reading the old row
(failed once on a hosted runner); it now waits for the emit that reflects the
recovery write. The live-test pins name the statements or emits behind a
failure. Unexplained: one `deno lint` on `khidmat-2` reported `no-node-globals`
for `Buffer` in two files; the same Deno (2.9.7) on the same checkout passes,
fresh cache or not.

## Four more lenses (assessment 2026-09-27, second round)

B104–B109 emptied the list again, so this round ran four lenses no earlier one
had used. The probes live in a git-excluded `probe/` directory, with the scratch
databases `cosmo_probe_diff` and `cosmo_probe_pagila`, until these items land;
each item carries its own repro.

All nine landed on 2026-09-27 in one pass (branch `second-lenses-fixes`). B117
breaks current behavior and goes in the next minor's upgrading note.

1. **Random reads against a reference.** A six-table schema (soft-delete on two,
   a nullable hasOne, two FKs to one table, a self relation, a through table)
   with NULLs, ties and LIKE metacharacters in the data, in a C-collation
   database. Random queries went through cosmo and through an in-JS evaluator
   with Postgres semantics (three-valued logic, NULLS LAST/FIRST, `= any('{}')`
   false for NULL). About 6,000 queries: `findMany` with nested
   `where`/`orderBy`/`page`/`distinct`, `include`/`select`/`omit`, `_count` and
   relation aggregates at every depth, cursors, `count`, `aggregate`, `groupBy`
   with `having`. Filed **B111**, **B112**, **B113**, **B114** and **B116**.
2. **Live queries under random writes.** 40–50 random live queries (`findMany`
   with includes, `findOne`, `count`, `aggregate`, `groupBy`) and 40 batches of
   raw-SQL writes each, some in one transaction: soft deletes, FK moves, a PK
   change on the join table, deletes. After each batch settled, every
   subscription was compared with a fresh read. About 9,500 checks over six
   seeds, under DEFAULT and FULL replica identity, found **no mismatch**, and
   the subscriptions did re-emit. The only failure was B114 at subscribe time.
3. **Connection faults.** `pg_terminate_backend` on the client's backend
   mid-read, mid-transaction, mid-stream, mid-nested-write and mid-refresh, and
   on the walsender, with a one-connection pool so a leaked connection shows up
   as a hang. Filed **B110**. Everything cosmo owns held.
4. **A real schema, cold.** Pagila (the Postgres port of Sakila: 24
   tables/views, enums, a domain, `text[]`, a trigger-maintained tsvector, a
   vector column, `payment` partitioned 55 ways, views, an unpopulated matview).
   Taken through `pull` (113 ms) → the scaffolded entry → `generate` → a typed
   script → `subscription-setup` → live queries on the partitioned table. Filed
   **B115** and **B118**.

What holds: findMany/count/aggregate/groupBy agree with the reference across
every combination above, except the items below. A cursor whose row is visible
agrees too. Live results converge under writes that move rows between filters,
pages, relations and groups. A killed walsender yields one cosmo error and the
subscription converges, including a write made during the outage. A killed
refresh surfaces the driver's error, then converges. A killed nested create
leaves nothing behind. `$disconnect` completes with a stream half-read and with
a `$transaction` open. Pagila needed no entry-file edit to type-check and run a
realistic script. Live queries on its partitioned table work, including through
an entry-authored relation.

### B110 — a connection that dies mid-operation: a crash, a silently truncated stream, a stale error, a hung `end()` (landed 2026-09-27, `5eb09ea`)

All four reproduce on the bare driver fork (`github:ibrahimthecosmic/postgres`
at `52ef1bd`) with `max: 1`, `pg_terminate_backend` on the query's backend. A
Postgres restart or failover sends the same `57P01` FATAL to every backend, so
none of this needs an administrator.

- **Crash (D3):** a `sql.begin` whose backend dies. The callback rejects with
  `CONNECTION_CLOSED` as it should. Then `begin`'s `rollback` runs on the
  reserved connection after `closed()` nulled `socket`. `write()` schedules
  `nextWrite` on a `setImmediate`, and that throws
  `TypeError: Cannot read
  properties of null (reading 'write')` outside any
  promise. The process exits, with code 1 on Node 26, the same on Deno. Every
  cosmo `$transaction` goes through `begin`.
- **Silent truncation (D2):**
  `sql\`…\`.cursor(n)`whose connection dies between
  two`next()`calls ends normally.`queryError`calls`query.reject`on the
  promise the previous`next()`already resolved, which is a no-op, and sets`active
  = false`. The next`next()`sees`executed && !active`and returns`{ done: true
  }`. A cosmo`findMany({ stream })` over 220 rows, killed at row 7, returned 10
  rows and no error. An export or batch job believes it finished.
- **Stale error on the next query (D1):** the in-flight query gets
  `CONNECTION_CLOSED` rather than the `57P01` the server sent. That error sits
  in `errorResponse`, which `closed()` never clears. After the reconnect, the
  first ReadyForQuery delivers it to the next query, which never ran on that
  backend. Cosmo's plain reads, refreshes and transactions all inherit this.
- **`end()` hangs (D4):** after an in-flight query's backend dies and nothing
  else runs on the pool, `sql.end()` never settles. A URL client's `$disconnect`
  is that `end()`, so a graceful shutdown after a database blip hangs.
- **Noise (D5, minor):** the fork's `subscribe` `console.error`s "Unexpected
  error during logical streaming - reconnecting" on every stream loss, beside
  cosmo's own one-error-per-outage event (`client-lifecycle.md`).
- **Filed on the fork** (2026-09-27): #6 (D1 + D4: one root, since `closed()`
  clears neither `query` nor `errorResponse`, and a two-line fix verified
  against both repros), #7 (D2, fix verified), #8 (D3, which shares #6's stale
  `query`: the rollback is queued behind it and written to the null socket; two
  naive guards in `execute` stopped the crash but left `begin` unsettled, so no
  verified fix), #9 (D5).
- **Fix:** in the fork. `execute` on a closed reserved connection rejects
  instead of writing. The cursor iterator keeps a late error and throws it from
  the next `next()`. `closed()` clears `errorResponse`, and hands it to the
  in-flight query in place of the generic `CONNECTION_CLOSED` when one arrived.
  The `end()` path settles when the socket closes with nothing left to do.
  `subscribe` logs nothing and reports through its callback. On the cosmo side:
  pin the release, and add e2e pins for a stream killed mid-walk (it must
  throw), a `$transaction` killed mid-callback (the process survives, and the
  next query succeeds) and `$disconnect` after a kill (it settles).
- **Also looked at:** a stream iterator driven by hand and abandoned without
  `return()` keeps its pool connection checked out. With `max: 1` the next read
  waits forever. `docs/streaming-reads.md` covers `break`/`return` in
  `for await` only; a line for the hand-driven case would do.
- **Landed:** The fork's v3.8.4 carries the fixes (#6–#9 closed); `package.json`
  pins it. `tests/integration/faults_test.ts` kills a `max: 1` pool's backend
  mid-stream, mid-`$transaction` and mid-read, and a URL client's before
  `$disconnect`. Against v3.8.3 the stream step fails and the transaction step
  takes the process down with the `TypeError`. `docs/streaming-reads.md` covers
  the hand-driven iterator and the stream that throws. The full gate found one
  consequence (`636a8e6`): a replica read killed mid-statement now gets `57P01`,
  which the router counted as a server answer, so it stopped failing over.
  `replicas.ts#isConnectionError` now counts SQLSTATE class 08 and 57P01–57P03,
  and a new e2e step kills a real replica backend mid-read.

### B111 — a relation `_count` / aggregate condition that folds to a constant loses its aggregate (landed 2026-09-27, `5badfa8`)

- **Seen:**
  `tag.findMany({ where: { PostTags: { _max: { postId: { in: [] } } } } })`
  fails with Postgres `21000`, "more than one row returned by a subquery used as
  an expression". The same happens with `notIn: []`, operator-level `OR: []`,
  and `_count: { in: [] }`. It reached `findMany`, `count`, `aggregate` and
  `groupBy` in the probe. With exactly one related row it runs, and with none it
  yields NULL instead of the constant, so the row silently drops out.
- **Why:** B109's folding turns the condition into a constant term, and the
  scalar subquery is built as `select <condition> from <related rows> …`.
  Without an aggregate left in the select list, the subquery returns one row per
  related row (`(select false from "public"."post_tags" as "t1" where …)`).
- **Fix:** fold before building the subquery. `in: []` against an aggregate or a
  count is `false` whatever the value (even NULL: `= any('{}')` is false),
  `notIn: []` is `true`, and a false or true logic block likewise. Emit the
  constant, with no subquery. Pin each shape against `_count` and all four
  aggregates in `relation_agg_test.ts` / `count_filter_test.ts`.
- **Landed:** Operator builders return a `Term`, so `in: []` / `notIn: []` fold
  like B109's blocks. `where.ts#aggregateTerm` returns the constant instead of
  building the subquery around it. A TRUE field condition now drops from the
  `where` instead of rendering `true`. Unit pins every shape; e2e runs findMany,
  count, groupBy and aggregate on user 1's four articles (21000 before).

### B112 — a cursor whose row is filtered out pages from its position, and `skip: 1` then drops a row (landed 2026-09-27, `02c27b8`)

- **Seen:** post 10 is soft-deleted, and 11, 12, … are live.
  `findMany({ cursor: { id: 10 }, take: 3, skip: 1, orderBy: { id: 'asc' } })`
  returns `[12, 13, 14]`: row 11 is lost. With `skip: 0` it returns
  `[11, 12, 13]`. The same happens for a cursor row that exists but fails
  `where`. The probe found 21 such windows in 400 random cursor queries. A
  cursor on a row that doesn't exist returns `[]`.
- **Contract:** `specs/pagination.md` "Edge cases" says a cursor row that is
  "deleted, or filtered out by `where`" returns no rows, "following Prisma". The
  runtime does something else. Prisma's engine is believed (not probed) to read
  the anchor's order values without applying `where`, as the runtime does, so
  the spec's "following Prisma" needs checking too. Both the spec and the code
  need a look.
- **Who hits it:** stateless paging, which is the usual API shape (`?after=`
  hands `endCursor` back on the next request with the documented `skip: 1`
  idiom). The end row is deleted or edited out of the filter between requests,
  and the next page silently skips one row. A live window re-derives its
  `endCursor` when the rows change, so it is mostly spared.
- **Candidate fix:** keep anchoring at the position, since an empty page reads
  as "no more rows" and dead-ends the walk. But make the anchor row count only
  when it is visible: `skip: n` against an invisible anchor offsets `n - 1`.
  Equivalently, compile the anchor as strict when the row is invisible. Then
  correct the spec's sentence. Needs a decision: position plus a
  visibility-aware skip (recommended), the spec's empty page, or Prisma's
  behaviour unchanged.
- **Landed:** User decision: position + visibility-aware skip.
  `compile.ts#cursorOffset` compiles
  `offset ($skip - (not exists(<anchor under where + soft-delete>))::int)` for
  the plain and the live cursor. `specs/pagination.md` now says so; "no rows"
  stays for an anchor that does not exist. Whether Prisma's engine does the same
  was not probed.

### B113 — ordering through a to-one relation reads a soft-deleted target (landed 2026-09-27, `bb4a39b`)

- **Seen:** `post.findMany({ orderBy: { Author: { name: 'asc' } } })` sorts a
  post whose author is soft-deleted by that author's name. For the same row,
  `where: { Author: null }` is true (the author counts as absent) and
  `include: { Author: true }` returns `Author: null`. The probe's differences on
  to-one orderBy all disappeared once the reference used the deleted row for
  ordering, and for nothing else.
- **Why:** `compile.ts#buildOrder`'s to-one branch builds
  `(select <leaf> from <target> where <join> limit 1)` with no
  `softDeletePredicate`. `existsRelation` (filters) and the include join both
  add it.
- **Fix:** add the predicate, so an absent target orders as NULL (NULLS
  LAST/FIRST per the key), consistent with the filter and the include. This
  changes results for anyone sorting by a deleted parent's column; it goes in
  the changelog. The cursor keyset reads the same expression, so B112's tests
  should cover the pair.
- **Landed:** `buildOrder`'s to-one subquery carries `softDeletePredicate`. e2e:
  an article by soft-deleted Carol sorts as NULL. Changelog marks the order
  change.

### B114 — a `_count` that counts nothing: an internal error in an embed and on every live query (landed 2026-09-27, `1dff9f1`)

- **Seen:** `_count: { select: {} }` inside an embed, or `_count: true` on a
  model with no list relations (a join table, `postTag`), throws
  `cosmo: internal: joinFragments over an empty list`. So does either shape at
  the top level of a live query:
  `postTag.findMany({ include: { _count: true }, subscribe: true })`. The same
  query without `subscribe` returns `_count: {}`.
- **Fix:** an empty `_count` projects `{}` everywhere, as the plain top level
  already does. A code generator (or a `_count: true` spread over every model)
  reaches this shape naturally, so it should not throw. Pin the embed, the live
  top level and the live embed.
- **Landed:** An empty `_count` is `jsonb_build_object()` on the JSON transport.
  e2e pins the plain top level, the embed and both live shapes.

### B115 — `pull` does not see foreign keys declared on a table's partitions (landed 2026-09-27, `52d6d79`)

- **Seen:** Pagila's `payment` is partitioned, and its FKs
  (`customer_id → customer`, `rental_id → rental`, `staff_id → staff`) are
  declared on each of the 55 partitions, identically, rather than on the parent.
  That was the only way to get them before Postgres 11, and schemas carried
  forward by dump and restore keep the shape. `pull` reads the parent, so
  `Payment` has no relations and `Customer` has no `Payments`, with no hint why.
  Authoring `Customer: BelongsTo<…, 'customerId'>` /
  `Payments: HasMany<Payment,
  'Customer'>` in the entry file works fully:
  include, a relation aggregate, a filter through it, and a live `_count` on the
  partitioned table.
- **Candidate fix:** lift an FK that every partition declares with the same
  columns and target onto the parent as a derived relation, marked as such in
  the base file. Or at least print a `pull` note naming the table and the entry
  file lines to write. Needs a decision: lift (recommended; partitions are
  pull's already, `specs/partitions.md`) or note.
- **Landed:** User decision: lift. The filed "every partition" rule was wrong
  for the motivating case: Pagila declares the three keys on 6 of 55 partitions.
  A key lifts unless the parent's own key covers those columns or the partitions
  point them at two targets. `introspect.ts#liftPartitionKeys`; a JSDoc line on
  each lifted relation gives `(N of M)`. The Pagila scratch pull lifts Customer,
  Rental and Staff with their inverses.

### B116 — no `lt`/`lte`/`gt`/`gte` on text columns (landed 2026-09-27, `3b88a9b`)

- **Seen:** `StringOperators` has identity, pattern and `length` operators only,
  so `where: { title: { gte: 'm' } }` is a type error and a runtime
  `unknown operator`. That rules out alphabetical ranges, hand-written keysets
  on a text column, and `_min: { title: { lt: … } }` in a relation-aggregate
  filter or `having`. Prisma has all four, and `docs/from-prisma.md`'s operator
  table doesn't mention the difference. Text ordering already exists (`orderBy`,
  `_min`/`_max`), so the comparison is the missing half.
- **Candidate fix:** add the four to `StringOperators` (value and column
  reference operands, as the other ordering operators take). The comparison is
  the column's collation, which the docs should say, as they do for `orderBy`.
  The alternative is a row in the Prisma guide saying why not.
- **Landed:** `StringOperators` and the runtime string roster take
  `lt`/`lte`/`gt`/`gte` (value or string-column reference), compared under the
  column's collation. JSON string leaves share the roster.

### B117 — a hasOne inverse is named after the table, so it reads plural (landed 2026-09-27, `3086685`)

- **Seen:** a unique FK `profiles.user_id → users` gives
  `User.Profiles:
  HasOne<…>`: one row under a plural name. `relations.ts`
  names a hasOne (and a hasOneThrough) after the owner's model name as is, the
  table's name, while the belongsTo fallback was singularized in B56. The e2e
  fixture pins the plural (`read_test.ts`, `user.Profiles.age`). Pagila's
  `film_embedding` shows the singular only because that table's name is
  singular.
- **Candidate fix:** `singularize` the hasOne and hasOneThrough base, as B56 did
  for belongsTo. A re-pull renames the relation, so it is breaking for existing
  entry files and call sites. It goes in the changelog, with `pull` naming the
  rename. Needs a decision: rename (a breaking change in the next minor) or
  leave it.
- **Landed:** User decision: rename, since the singular is the better long-term
  name. hasOne and hasOneThrough (and the through reverse) are singularized.
  `pull` compares the previous cache with the new one and names each renamed
  relation (`cache.ts#relationRenames`). The e2e fixture follows:
  `User.Profile`, `Article.UserViaAssignments`. Listed under Breaking in the
  changelog.

### B118 — reading an unpopulated materialized view passes the raw `55000` through (landed 2026-09-27, `3cf80d8`)

- **Seen:** Pagila creates `rental_by_category` `WITH NO DATA`.
  `rentalByCategory.findMany()` throws the driver's `PostgresError`
  `materialized view "rental_by_category" has not been populated`. Cosmo knows
  the model is a `MaterializedView` and has `$refresh()` for exactly this.
- **Fix:** map `55000` with that message shape (on a matview model's read) to a
  `CosmoError` naming the model and `client.<model>.$refresh()`, with the
  driver's error as `cause` (`specs/errors.md`'s schema-drift exception is the
  precedent). Small.
- **Landed:** `ViewNotPopulatedError` (a `DatabaseError`, SQLSTATE 55000) names
  the model and `$refresh()`. Any other 55000 passes through.

## Three more lenses (assessment 2026-09-27)

B99–B103 emptied the list, so this pass looked at three axes no earlier round
had covered:

1. **Differential against Postgres.** Postgres decides each case, and cosmo's JS
   side has to agree: the matcher's equality keys against Postgres `=` (35
   column/value pairs, a live query per pair, then an insert Postgres calls
   equal, then a comparison with a fresh read), and filter operators at their
   edges (empty branches, `%`/`_`/`\` escaping, NaN/±Infinity/-0, NULL in
   lists). Filed **B106** and **B109**, and **B107** as a by-product.
2. **Composition.** The new surface (relation aggregates, column references)
   combined with the old: i18n, soft-delete, through, self and polymorphic
   relations, `$outer`/`$root`, nested includes, streams, transactions, mutation
   returns, `count`/`groupBy`/`aggregate()`, the read cache. Filed **B105**.
3. **A long-running client.** Subscription churn, statement-text stability under
   varying inputs, bulk sizes. Filed **B104** and **B108**.

What holds: 3,000 live-query create/destroy cycles (with 50 live at a time and
writes in between) leave the heap flat (37 MB at every tenth round), the
subscription count back at its base and the statement cache at 17 entries. One
SQL text serves every `in` length, value, cursor and `contains` needle, so
prepared statements don't grow with the data. Relation aggregates agree with
hand-written SQL across every combination listed above, including the i18n
fallback chain and `withDeleted`. The read cache evicts an aggregate projection
on a child write. Every escaping and float edge matched Postgres. The probes
lived in a throwaway `probe/` directory and are gone. Each item below carries
its repro.

**Specified 2026-09-27** (each item's contract is in its owning spec, and the
user decided B105, B107, B108 and B109). Build order, one branch per item, gated
and merged in turn:

1. **B104**: engine only. Landed 2026-09-27.
2. **B109**: the compiler's logic folding. Landed 2026-09-27.
3. **B108**: shares `joinFragments` with B109, so it goes after. Landed
   2026-09-27.
4. **B107**: projection and decode. Landed 2026-09-27.
5. **B106**: key rendering, plus `pull`'s collation fact; it relies on B107's
   "naive never pins". Landed 2026-09-27.
6. **B105**: the largest (intake, every join site, nested writes, types). Landed
   2026-09-27.

B105, B107 and B109 break current behavior; they shipped in v0.12.0 (2026-09-27)
with an upgrading note in the changelog.

### B104 — destroying a live query whose refresh is queued crashes the process (landed 2026-09-27)

- **Seen:** the churn soak died on its first run with
  `TypeError: Cannot read
  properties of undefined (reading 'causes')` at
  `live.ts#keyedMarks`, an unhandled rejection. Minimal repro: 40 live queries
  on one table, one write that marks all of them, `destroy()` on all 40 as soon
  as the first refresh starts. Every run produced 32 unhandled rejections (40
  minus the default `concurrency: 8`). Deno and Node both exit on an unhandled
  rejection by default. A server that tears down a client's live queries when
  its socket closes hits this under any write burst.
- **Why:** `LiveEngine.run` calls `begin(state)` and then waits for a
  concurrency slot. A `destroy()` during that wait removes the state from
  `byId`, and `refresh()` → `keyedPlan()` → `engine.keyedMarks(id)` then
  dereferences `this.byId.get(id)!`. `countNeutral` has the same `!`. The
  `finally` already handles "gone mid-refresh", but the throw escapes through
  `void this.run(state)` (`schedule`, `runNowUnblocked`).
- **Fix:** re-check `byId` after the slot wait and return without refreshing.
  Make `keyedMarks`/`countNeutral` tolerate a missing state, and put a `catch`
  on both `void this.run(...)` sites so no future throw can escape as an
  unhandled rejection. Also looked at: the 8 in-flight refreshes cancelled by
  the same destroys count as `refreshErrors`, which is noise in the metric.
  Decide whether a refresh cancelled by its own destroy counts.
- **Pin:** a unit test on `LiveEngine` with `concurrency: 1`, two marked
  queries, destroying the queued one: no rejection, no refresh statement.
- **Spec:** `specs/subscriptions.md` Edge cases, "A subscription destroyed while
  its refresh waits or runs" (specified 2026-09-27). It also covers the second
  symptom found while specifying: an in-flight refresh destroyed after its
  statement returned throws inside `settle` (`keepSet` →
  `ShareGroup.supersetQuery()` on a group the member left), and the throw is
  swallowed but counted in `refreshErrors`.
- **Landed:** `LiveEngine.run` re-checks `byId` after the slot wait and hands
  the slot on to the next waiter. Both fire-and-forget sites go through
  `launch()`, whose `.catch` routes an escaped error to `transportError` (a
  destroyed subscription drops it). `BaseLive` checks `destroyed` after every
  await that can precede dispatch or finish: a keyed statement that fell back,
  the replica pick (the riders it took along end their ride as failed and
  refresh in their own windows), a joined flight, and in `settle` both before
  and after `compiled.finish`. The engine accessors stay non-null. Pins:
  `tests/unit/live_engine_test.ts` (a destroyed waiter never refreshes and its
  slot passes on; a throwing refresh reaches the query), e2e `live_test.ts` "a
  subscription destroyed mid-refresh raises nothing (B104)" (the 40-query burst
  under an `unhandledRejection` listener, a late joiner, after the statement,
  inside an app resolver), a `replicas_test.ts` step (leader destroyed during
  the LSN poll) and a `keyed_test.ts` step (destroyed during a keyed statement
  that falls back). All four e2e steps fail on the old code: 32 unhandled
  `causes` TypeErrors in the burst, and phantom `refreshErrors`.

### B105 — the inverse of a polymorphic `BelongsTo` ignores the discriminator (landed 2026-09-27)

- **Seen:** `Article.Revisions: HasMany<Revision, 'Record'>` (the fixture's
  shape, derived from `Revision.Record`'s reverse) joins on `record_id` alone.
  With the seed's revisions `(Article, 1)`, `(Video, 1)`, `(Comment, 2)`,
  `(legacy-note, 1)`:
  - `article.findMany({ select: { Revisions: … } })` gives article 1 all three
    `record_id = 1` rows: its own, video 1's and the legacy note.
  - `video` 1 gets the same three. `comment` 1 gets them too, and `comment` 2
    gets the Comment row.
  - `_count` (3), `some`, `every` (false for article 1), `_max.Revisions.id` (4)
    and ordering by `_count` all read the same wrong set.
  - Writes:
    `article.update({ data: { Revisions: { create: { data: [{ … }] } } } })`
    doesn't stamp `entity`. Without it the insert fails on NOT NULL; with
    `entity: 'Video'` it creates a Video revision pointing at an article id.
  - Membership (`subscription-membership.md`) keys the inverse on `record_id`
    alone too, so it over-invalidates rather than under — the one path the bug
    doesn't make wrong.
- **Known in passing, never filed:** `read_test.ts` "relation _count" spells
  `Revisions: { where: { entity: 'Article' } }`, and a `membership_test.ts`
  comment counts video rows under an article. No doc or spec says the inverse is
  unfiltered. `polymorphic-relations.md` covers only the owning side.
- **Fix:** carry the discriminator onto the reverse relation in the artifact.
  `generate` knows each arm's discriminator values: `Article` ↦ `['Article']`,
  `Comment` ↦ `['Comment', 'legacy-note']`, from `DiscMap`. The relation join
  (`relationJoin`, the lateral builders, `countRelation`, `aggregateRows`,
  nested writes, membership) would add `disc_col = any(values)` and stamp the
  column on nested create/connect. A metadata shape change, so check
  `generate --check` staleness and the relay registration shape. Settle in the
  spec whether a `DiscMap` entry mapping two values to one model stamps the
  first value.
- **Spec:** `specs/polymorphic-relations.md` "The inverse side" (specified
  2026-09-27). The arm is derived at runtime intake from the owning side's
  `DiscMap`, with no artifact change. User decision: one arm value is stamped,
  several make the column required and narrowed to the arm. The type-level
  `ArmValues` was verified by probe.
- **Landed:** `src/client/arms.ts` derives each has-relation's arm (a through
  relation's near and far arms, both on the join rows) from the owning side's
  map; `buildSchema`, `createValidators` and `generate` (`extract.ts#checkArm`)
  share the rule, and an inconsistent map is refused by all three.
  `relationJoin` adds `context.ts#armPredicate`, so every reader follows; the
  membership lateral of a through hop filters its join rows too. Nested creates
  stamp one value or take one of several (a statement-cache marker keeps an
  out-of-arm value off a cached statement); `connect` re-arms, or with several
  values matches only in-arm rows (the not-found says why); `set` / `disconnect`
  / `update` / `delete` select the arm, and a through relation's join-row
  selections carry both arms. `footprint.ts#armConjunct` pins the arm on a live
  query's registration. Types: `ArmValues` / `ChildCreate` in `inputs.ts` (a
  text discriminator narrows to the map keys; a nested `Omit` owner keeps the
  column as declared). Found and fixed in passing: `extract.ts` read an authored
  through relation's near/far columns in union order (the order TypeScript met
  the literals); it now picks near by which `BelongsTo` points back at the
  owner. Pins: `tests/unit/polymorphic_inverse_test.ts` (own fixture), e2e
  `read_test.ts` (the `_count` workaround dropped; include, `_count`, `_max`,
  `some`/`every`/`none`, `_count` filter and order for article, video and
  comment; both through directions over a new `topics`/`taggings` fixture),
  `mutation_test.ts` (stamp, choose, refuse, re-arm, keep, `set: []`/`delete`
  leave another arm, through `set` / `disconnect` / `create`),
  `membership_test.ts` (another arm's write never marks; fails without the
  conjunct), `generate_test.ts` (two refusals), and `type-tests.ts`.

### B106 — the equality index disagrees with Postgres `=` for seven column kinds (landed 2026-09-27)

- **Seen:** the differential probe. For each pair, a live
  `findMany({ where: { col: param } })` and an insert Postgres calls equal. A
  fresh read returns the new row, but the live query never refreshed:

  | Column                                 | Param                       | Stored / wire                       |
  | -------------------------------------- | --------------------------- | ----------------------------------- |
  | `char(4)`                              | `'ab'`                      | `'ab  '` (bpchar pads)              |
  | text with a nondeterministic collation | `'Ab'`                      | `'aB'`                              |
  | `time`                                 | `'12:00'`, `'12:00:00.000'` | `'12:00:00'`                        |
  | `timetz`                               | `'12:00+00'`                | `'12:00:00+00'`                     |
  | `real`                                 | `0.1000000001`, `16777217`  | `0.1`, `16777216` (float4 rounding) |
  | `uuid`                                 | unhyphenated or `{…}`       | canonical text                      |
  | `timestamp` (no tz)                    | a `Date`, host not UTC      | parsed as host-local (B107)         |

  The same keys drive the read cache (`registerCache` → the table tries) and
  relay matching (`registration.ts` ships `normalizeEq` output). Probed on the
  read cache: a cached `findMany({ where: { c: 'ab' } })` over `char(4)` and a
  `time` pin both kept serving the old rows after a matching insert, up to the
  TTL. Updates under default identity escaped only because the unknown old image
  routes as doubt. A FULL-identity table would miss those too. citext is safe
  (it maps to `opaque`, which never pins). varchar, text, numeric, int, int8,
  float8 (-0 as well), bool, enum, domains, `date` and `timestamptz` all agreed.
- **Why:** `footprint.ts#normalizeEq` canonicalizes by decode family. The
  `string` family is `s:${value}`, which is byte equality, but bpchar and
  nondeterministic collations aren't. `time` is also plain text, while Postgres
  parses. `number` is `Number()`, but a float4 param rounds on the server. uuid
  only lowercases.
- **Fix (specified):** `specs/subscription-index.md` "Canonical keys". The query
  value is rendered into the text Postgres prints for the stored value it
  equals; the wire side is unchanged, so old relays stay compatible with no
  protocol change. `real`, naive timestamps and nondeterministic collations
  never pin, and bare `bpchar` never pins. `pull` records `nondeterministic`
  from `pg_collation`.
- **Landed:** `footprint.ts#queryEqKey` renders a query value's key, and
  `keysOf` (so `extractEquality`, `extractLiveEquality` and `propagate`) goes
  through it. It is its own function rather than a `side` argument on
  `normalizeEq`: the wire side's callers don't change at all. A domain resolves
  to its base type through the artifact's `enums` record (chains followed), so a
  domain over `character(4)` pads. `propagate` now renders the far column's own
  keys, and skips a far column that has none (a pin carried onto a `real`, or
  onto a `character(6)` from a `character(4)`, renders differently). Membership
  keys (`collectKeys`) are doubt for a nondeterministic or naive join column.
  `pull` reads `pg_collation.collisdeterministic` over `attcollation` into the
  cache, `generate` carries `nondeterministic: true` into `ColumnMeta`, and
  `$verify()` reports a new `SchemaDifference` kind `'collation'` for a column
  that is nondeterministic in the database but not in the artifact. Pins:
  `footprint_test.ts` (every row both sides, the doubts, domains, propagation,
  membership), `verify_test.ts`, and a new e2e `canonical_test.ts` on a
  FULL-identity table with every kind: one live query and one cached read per
  column, an insert of an equal value spelled as Postgres prints it (each must
  refresh and evict, and each pinned subscription must see only its own write),
  an update moving each pinned row out (only the old image carries the key), the
  recorded collation, and `$verify()` flagging a column altered to one. It fails
  on the old keys.

### B107 — `timestamp without time zone` shifts by the host's offset on a round trip (landed 2026-09-27)

- **Seen:** on a host with `TZ=America/New_York`,
  `create({ data: { ts: new
  Date('2024-01-01T00:00:00Z') } })` stores
  `2024-01-01 00:00:00`, but both the returned row and a re-read give
  `2024-01-01T05:00:00.000Z`. A `where: { ts: row.ts }` built from the value
  just read finds nothing. Under `TZ=UTC` everything agrees, and that's the only
  setting CI has ever run.
- **Why:** the driver serializes a `Date` with `toISOString()` (UTC wall clock),
  and Postgres drops the zone for a naive column. Reading goes through
  `new Date('2024-01-01 00:00:00')`, which ECMAScript parses as _local_ time.
  `read_test.ts` pins the local reading (`new Date('2026-03-01T10:00:00')`), and
  `mutation_test.ts` compares the create's result with a re-read, never with the
  input, so the asymmetry has no pin. The `ts` range flavor
  (`decode.ts#timestampText`) reads bounds the same local way. It's also one row
  of B106.
- **Fix (specified):** `specs/scalars.md` "Naive timestamps". User decision: UTC
  wall clock both ways. Naive columns project as `::text` and cosmo's decoder
  reads them as UTC, on native and JSON transports and in `ts` range bounds.
  This is not a driver parser override, which would miss a caller's own `Sql`
  and would make the relay refuse matching. Breaking; changelog. A CI step runs
  the round-trip file under `TZ=America/New_York`.

- **Landed:** `decode.ts` gained `naiveTimestamp` (text → the `Date` of that UTC
  wall clock) and `isNaiveTimestamp` (pgType). `valueExpr` projects a naive
  column as `::text` on the native transport, `valueDecoder` decodes it on both
  transports, `aggregateValue` takes `_min`/`_max` as `(agg)::text`, the `ts`
  range flavor parses bounds as UTC, and a `groupBy` key on a naive column
  groups by the column while projecting its text. Without that, `orderBy` and
  `having` on the key failed with 42803. A `timestamp[]` column stays `opaque`
  as `pull` maps it. Pins: `tests/unit/naive_ts_test.ts` (projection, decode,
  lists, ranges, aggregates, group keys, infinity/BC). A new e2e
  `naive_ts_test.ts` covers create, read-back on a caller's `Sql` and a
  URL-built one, include, filter by the read value, cursor paging, aggregates,
  `groupBy` with `having` and `orderBy`, a relation `_min`, `tsrange` and
  infinity. It fails 5 of 7 steps on the old code under `TZ=America/New_York`.
  `read_test.ts`'s two local-time pins flipped to UTC. CI runs both files again
  under `TZ=America/New_York` on Deno and on Node. Docs: `typing.md` "Naive
  timestamps", `raw-sql.md` (`$execute`); the changelog has "Breaking: naive
  timestamps read as UTC".

### B108 — `createMany` stops working at a few thousand rows (landed 2026-09-27)

- **Seen:** 5 columns × N rows. 1,000 rows take 561 ms, 2,000 take 1,259 ms. At
  4,000 and 8,000 Postgres fails with `stack depth limit exceeded`, and at 6,000
  and above the client fails first with
  `RangeError: Maximum call stack
  size exceeded`. On timing: 250 → 102 ms, 500
  → 126 ms, 1,000 → 363 ms, 2,000 → 1,020 ms, so it grows faster than linearly.
  `where: { OR: [70,000
  entries] }` hits the same JS stack overflow. An `in`
  of 70,000 is fine, because it's one array parameter.
- **Why:** `mutate.ts#compileCreateMany` builds one CTE per element (each
  element can carry nested creates) and sums the counts as a chain:
  `(select count(*) from w0) + (select count(*) from w1) + …`, an expression N
  deep. `context.ts#joinFragments` folds any list with `reduce` into a left-deep
  fragment tree, so every long `and`/`or`/`,`/`union all` list is N deep in JS
  too. Separately, the per-row shape makes each distinct length its own SQL
  text: 40 lengths gave 40 prepared statements per pool connection.
- **Fix:** join lists flat: one fragment over N parts, not N nested pairs. Sum
  counts with one `select count(*) from (w0 union all …)`, or better, compile a
  flat batch (rows with no nested writes, the same column set) as one
  `insert … select * from unnest($1::t1[], $2::t2[], …)`. That's one SQL text
  for any length, far fewer parameters and linear time. Keep the per-element CTE
  path for elements with nested writes, and split around Postgres's
  65,535-parameter ceiling, or refuse past it with a message that names the
  ceiling. Add sizes (1k/10k/50k) to the benches.
- **Spec:** `specs/mutations.md` "`createMany` at scale" and
  `query-compilation.md` (flat lists). Measured while specifying: even with a
  flat count, 8,000 per-row CTEs take 20.9 s in Postgres, against 52 ms for one
  `unnest` insert. So the fix is flat `joinFragments`, a batch `unnest` path per
  column set, and the per-row path chunked (≤ 65,535 parameters, ≤ 500 elements)
  inside one transaction (user decision: split atomically).
- **Landed:** `joinFragments` is flat: one tag call over up to 32 parts
  (memoized synthetic strings, because the driver holds every tagged call's
  strings array in a module-level `Map`), 32-wide groups past that, an empty
  list an internal error. `overrideFor`'s union goes through it too.
  `compileCreateMany` sorts elements by `perRow`: a batch insert per column set
  (`unnest` over one `text[]` per column; `payload.ts#batchColumn` shares
  `writeValue`'s checks and gives each family's text form), a create chain for
  the rest, and a count as a VALUES sum. The model client splits a call with
  `createManyChunks` (at most `PER_ROW_CHUNK` = 100 per-row elements and
  `PARAM_CEILING` = 65,533 estimated parameters per slice). A split call runs
  its slices on the caller's transaction or in `ownTransaction`, and pushes the
  images after commit. Measured: compile + render of the batch path at 1k / 10k
  / 50k rows is 3.8 / 34 / 209 ms (`bench/compile_bench.ts` "createMany").
  Per-row planning per element: 2.0 ms for statements of 50, 1.5 for 100, 1.6
  for 200 and 2.0 for 500, which set the chunk. Pins: `mutate_test.ts` (one
  column set, two with every text form, mixed batch + per-row, the value checks,
  `createManyChunks`), `where_test.ts` (`joinFragments` at 100,000 and 33
  parts), e2e `mutation_test.ts` (batch vs `create` across every scalar family
  on payment / booking / user / document; a slice boundary with its statement
  count, a rollback across slices, in a callback and a batch `$transaction`,
  `toSQL()`, a 10,000-entry `OR`, and 70,000 meeting `MAX_PARAMETERS_EXCEEDED`),
  and `selfwrite_test.ts` (a batch under the image cap marks with two
  statements, 50,000 rows refresh a live count, a chunked call marks after
  commit, a rolled-back one hands over nothing).

### B109 — empty logical branches match everything, and an operator-level `OR: []` crashes (landed 2026-09-27)

- **Seen** (the ops probe, nine rows, one NULL):
  - `where: { OR: [] }` returns every row. Prisma returns none, and
    `docs/from-prisma.md` lists `AND`/`OR`/`NOT` as "same". The common shape it
    breaks is access-control style:
    `where: { OR: allowed.map((id) => ({
    projectId: id })) }` with nothing
    allowed returns everything.
  - `OR: [{}, { s: 'a' }]` returns only the `a` row, where `{}` means "any row",
    so the disjunction should be every row. `OR: [{ s: undefined }, …]` does the
    same.
  - `NOT: {}` returns every row.
  - `where: { s: { OR: [] } }` throws a raw
    `TypeError: Reduce of empty array
    with no initial value` instead of a
    `CosmoError`.
- **Why:** `where.ts#compileWhere` drops an entry that compiles to nothing and
  skips a logical block whose parts are all empty. That's right for `AND`, but
  the identity element of `OR` is _false_. `NOT` of an empty (true) block is
  false too. The operator-level `AND`/`OR` (`compileOps`) hands an empty list to
  `joinFragments`, which uses `reduce` with no seed.
- **Fix:**
  - `OR: []` → `false`, following Prisma. An `OR` with any empty entry → `true`.
    `NOT: {}` → `false`. The operator-level forms follow the same rules.
  - The footprint and the equality extraction already ignore logical blocks, so
    `false` can only over-invalidate.
  - Fix the `from-prisma.md` row and pin all four shapes in `where_test.ts` /
    `read_test.ts`. This changes results for any caller relying on today's empty
    `OR`, so it goes in the changelog.
- **Spec:** `specs/query-compilation.md` "Logical blocks". User decision:
  boolean algebra with `{}` as true. `OR: []` and `NOT: {}` are false, and an
  `OR` holding an empty entry is true. An array under `NOT` (never typed) is
  refused.
- **Landed:** `context.ts` gained the three-valued `Term` (a fragment,
  `undefined` for true, `FALSE`) with `foldLogic` / `conjunction` / `negateTerm`
  / `termClause`. `compileWhere`, the operator-level `compileOps`, the JSON
  operators and `having` (`agg.ts`) each fold through them, and a false block at
  the top compiles to the literal `false` (`where false`, `having false`).
  Relation filters wrap it unchanged (`exists (… and false)`). `NOT` given an
  array is refused at all four sites (`refuseNotArray`, a new row in
  `errors.md`). Pins: `where_test.ts` (the spec's table, the operator and JSON
  forms, `some`/`every` wrapping, the refusal), `agg_test.ts` (`having`), and a
  `read_test.ts` step "where: empty logical blocks" (row sets, `count`,
  `groupBy`). `from-prisma.md` and the changelog ("Breaking: empty logical
  blocks") updated.

## Relation aggregates (requested 2026-09-26)

### B102 — a relation filter cannot test what its rows add up to (landed 2026-09-26)

- **Seen:** `column-refs.md` § Deferred ("relation aggregate filters — its own
  spec; references make it worth writing"), picked as the next item after
  B99–B101. "Products priced above their category's average" or "authors who
  have not published in a year" is `where.$sql` today: no statement cache, a
  footprint widened to every column, nothing checked.
- **Spec:** [`specs/relation-aggregates.md`](../specs/relation-aggregates.md).
  `_avg` / `_sum` / `_min` / `_max` beside `_count` in a list relation's filter.
  Each block maps a related column to that column's operator object (`having`'s
  blocks with the owner's reference kit) plus a rows clause (`where`,
  soft-delete flags). The same blocks work in `orderBy` with `nulls`. User
  decisions: filters + `orderBy` (projection deferred), the rows clause inside
  the operator object, and SQL `NULL` for empty relations in all four blocks.
- **Found while specifying:** `_count: { gt, lt }` renders its subquery once per
  operator (two SubPlans). The spec moves the condition into the subquery's
  select list for all five blocks. A plain-JS `_min` over a uuid column in
  `aggregate()` / `groupBy` reaches Postgres as a bare `42883`; the shared
  `minMaxOnly` refuses it by name.
- **Landed:** one stage on branch `relation-aggregates`, the spec's § Types
  sketch as written. `where.ts#aggregateExpr` holds the cast rules and the
  column checks (`numericOnly`, new `minMaxOnly`) for the filter, its `orderBy`
  and `agg.ts#aggValue`; `where.ts#aggregateRows` is the one subquery shape
  `_count`, the four blocks and both order keys share, the condition in its
  select list. Found and fixed in passing, beyond the spec: a live `groupBy`
  page took `max(x::text)` of a bigint / decimal (lexicographic), now
  `max(x)::text`; a float8 aggregate's `in` list cast to `int8[]`, now
  `float8[]` (`where.ts#FLOAT_COLUMN`). Deviation: `minMaxOnly` lets `opaque`
  through, as `numericOnly` does (the database judges a type cosmo does not
  know). Pins: `tests/type-tests.ts` "Relation aggregates (B102)", a new
  `tests/unit/relation_agg_test.ts` (its own fixture: every block, the refusals,
  footprint, the in-passing fixes), `cache_test.ts`, `raw_test.ts`, the
  re-recorded `_count` pins, and the e2e `relation_agg_test.ts` (each block,
  NULL owners, rows clause, `$root` hop, cursor paging over NULLs and ties, a
  live move and a never-marking write on a FULL-identity table).
  `bench/types.ts` step "a where with relation aggregates": 15.8K, ceiling
  17.5K.

### B103 — a relation aggregate could be filtered and ordered on, never read (landed 2026-09-27)

- **Seen:** B102 deferred projection (`relation-aggregates.md` § Deferred); the
  user picked it next. "Each author with their latest post date" filtered and
  sorted by `Posts._max.publishedAt` but read it back only through `$sql` or a
  second query.
- **Spec:** [`specs/relation-aggregates.md`](../specs/relation-aggregates.md) §
  Projection. `select` / `include` take `_avg` / `_sum` / `_min` / `_max` beside
  `_count`:
  `{ select: { <list relation>: { <column>: true | <rows
  clause> } } }`,
  values typed as `aggregate()` types them over a possibly empty set (all
  nullable). No `true` shorthand; the rows clause per column, as in the filter.
- **Landed:** per relation, the `true` picks of all four blocks ride one
  lateral, a rows clause its own (`compile.ts#buildAggregates`, over
  `relationLateral`, which `_count` now shares). `compile.ts#aggregateValue` is
  the one cell source for `aggregate()` and the projection (the JSON half of
  `agg.ts#aggValue` moved there). New plan kind `aggregate` (`decode.ts`); keys
  in query order. Live: one reference per lateral
  (`footprint.ts#relationEntries`), sharing the embed's scope beside it (B92).
  Every existing SQL pin unchanged. Type cost: the four pseudo-field slots add
  ~3K to reading any include result (56.0K → 59.0K); three alternative shapes
  measured worse (spec § Type cost). `bench/types.ts` step "an include with
  relation aggregates": 61.0K, ceiling 67K. Pins: `tests/type-tests.ts`
  "Relation aggregates in the projection", `tests/unit/relation_agg_test.ts`
  (SQL + decode on both transports, refusals, footprint, cache), e2e
  `relation_agg_test.ts` (every block on both transports, rows clauses, an
  update's returned row, a live refresh and a never-marking write).

## Column references (requested 2026-09-25)

### B99 — a filter cannot compare two columns (landed 2026-09-26, five stages)

- **Seen:** asked for directly — Prisma's field references
  (`prisma.product.fields.cost`) compare two columns of one row in `where`, and
  cosmo's only spelling was `where.$sql`: no statement cache, a footprint
  widened to every column, nothing typed or checked. The ask was to go past
  Prisma, relations included.
- **Spec:** `specs/column-refs.md` — `{ $ref: 'path' }` (the row, or through
  to-one hops), `{ $outer: … }` (the row enclosing a relation filter or an
  include), `{ $root: … }` (the top of the enclosing `where`) as plain-data
  operands; comparison classes; update data; `_count` operands; `having`
  references; order operands; five delivery stages with pins and a type budget.
  Decided with the user: SQL's null rule by default, `nullsEqual: true` for
  `is
  [not] distinct from`; the key names `$ref` / `$outer` / `$root`.
- **Found while specifying (fix inside stage 1, pinned):** level-3 extraction
  (`footprint.ts#equalityValues`) reads `eq`'s value off the `where` object and
  relies on `normalizeEq` failing for non-values — but the `uuid` branch
  normalizes `String(value)`, so `{ eq: { $ref } }` on a uuid column would pin
  the subscription to `"[object object]"` and it would miss every change. And
  `whereReadsShadow` looks at keys only, so a reference to a translated prop
  would leave i18n shadow membership narrowed while the level's rows depend on
  the shadow table.
- **Stage 1 built (2026-09-25, branch `column-refs`):** `$ref` in `where` — the
  row and up to two to-one hops (nested scalar subqueries with each hop's
  soft-delete and i18n lateral), every scalar family's identity, ordering,
  string, `length` and `in`-a-list-column operators, the shorthand,
  `nullsEqual`. Types: kits on the scalar operator sets, classes read off the
  tag markers, `RefPath`; `Having` and `PrunedWhere` take none. Runtime:
  `src/client/refs.ts` (resolver, classes, refusals), `src/client/ref-shape.ts`
  (recognition, a leaf so footprint.ts can read it). Positions that take none
  refuse by name: unique selectors, cursors, `having`, `_count` operands,
  `isNull`, and ranges / geo / vector / tsvector / list-against-list until
  stage 5. Both footprint fixes landed and are pinned (unit and live e2e: the
  translation test fails with the shadow rule disabled). Pins:
  `tests/unit/refs_test.ts`, the type-tests B99 section,
  `tests/integration/refs_test.ts` (every result equal to hand-written SQL),
  `bench:types` step "a where with references". Guide:
  `docs/column-references.md`. Type cost: type-tests +3.3% instantiations; on
  `bench:types` the hub's relation retargeting moved from "include the hub" into
  "first query" (10.6K → 50.1K; the three query steps together +10.6%) —
  ceilings reset with that reason (`bench/README.md`). A bare `Unwrap<EnumTag>`
  never terminates (TS2589 through the conditional tail count), found and
  guarded on the way; `Unwrap` itself is unchanged.
- **Stage 2 built (2026-09-25, branch `column-refs-2`):** `$outer` / `$root` —
  `Scope` carries `outer` / `root`, set by `where.ts#enclose` (`some` / `none` /
  `every`, to-one filters, each polymorphic arm, the `_count` filter's `where`)
  and by the to-many include and `_count` select laterals (the parent as
  `$outer`, no `$root`); `refs.ts#baseOf` picks the base row and refuses a
  missing one saying which rows exist. A nested write's `where` and a bulk
  mutation's top have none (`$outer` in writes stays deferred). The to-many and
  polymorphic hop refusals now point at `$outer`. The footprint needed nothing
  new: `colRef` records in the region the reference sits in (an include's
  `$outer` reads the parent's column for shape only — pinned), and the shadow
  rule already reads references at any depth. Types: `RefArm` per key (the other
  two keys blocked), `Into` / `EmbedScope`, `WhereIn<Model, S>` (exported) under
  `Where`, scoped `LogicalOperator` / `ArrayRelationOperator` /
  `RelationCountFilter`, `NestedManyRead<T, Parent>` through a scope parameter
  on `FindOneQuery` / `OffsetFindManyQuery`, `CountSelect`'s `where`. Pins: unit
  (every site, `$root` depth, translated `$outer`, the refusals, footprint
  regions), type-tests stage 2 section, e2e (each position against hand-written
  SQL; live: an `$outer` column write moves a row out of a relation filter and
  re-shapes an include). Cost: stage 1 pins +2.1% under the scoped types, +3.9%
  with the new pins; existing `bench:types` steps flat; new step "a where with
  $outer / $root" 12.8K (ceiling 14K). Guide: `docs/column-references.md` "The
  enclosing row".
- **Stage 3 built (2026-09-25, branch `column-refs-3`):** a relation `_count`
  filter's operands and shorthand resolve on the owner row (`countRelation`
  hands the owner's scope, chain included, so `$outer` there is the owner's own
  outer row); `having` resolves through a third site kind, `{ group }`
  (`refs.ts#GroupRefs`): a `by` column, or `'_count._all'` / `'_count.<col>'` /
  `'_sum.<col>'` / `'_avg.<col>'` / `'_min.<col>'` / `'_max.<col>'`, classed by
  the aggregate agg.ts compiles; no hops, no `$outer` / `$root`, refusals naming
  the group's vocabulary. Types: `GroupScope<Model, By>` recognized by `Kit`,
  `AggPath`, `MinMaxKey`, the aggregate blocks on the group's numeric kit;
  `RelationCountFilter` / `ArrayRelationOperator` gain the owner scope `O`.
  **Found:** the client's groupBy narrowed `having` through a plain intersection
  member whose reference paths depend on `Q['by']`; as a contextual type it
  widened a reference's literal, `Q` fell back to its by-wide default, and a
  non-`by` reference passed with the result type widened — now
  `client.ts#HavingByCheck`, a conditional resolved after inference (both pins
  fail on the old form). Pins: unit (operands, shorthand, nested owners, every
  group path and refusal), type-tests stage 3 section, e2e (each against
  hand-written SQL; live: a `_count` operand's column moves a row in). Cost:
  stage 2 pins +0.7%; new `bench:types` step "a groupBy with having references"
  19.5K (ceiling 21.5K; +1.7K on any groupBy from the kit and the check). Guide:
  "Counts and groups".
- **Stage 4 built (2026-09-25, branch `column-refs-4`):** references in `update`
  data — replacements (uncast, so the assignment cast raises 22001 where a cast
  constant truncates), numeric op operands, list `set` / `push` (an element or a
  list, cast to the list's type for Postgres 13) / `remove` (an element);
  `update`, `updateMany`, `upsert`'s update branch, nested and bare belongs-to
  payloads, each reading its own row through its `UPDATE` alias. Translated
  props read in an `UPDATE` through `context.ts#shadowRead` (the lateral's pick
  as a correlated scalar — no FROM item can join the `UPDATE`'s row), wired by a
  new `Scope.shadow` hook; a translated column written from a reference reads
  `sel`'s copy in the shadow upsert. Creates, `$outer` / `$root` in data, and a
  reference as an array element are refused by name; Json and `jsonb[]` keep the
  keys as data. `createValidators` files a `type` issue on a reference in any
  value or operand position. Types: `ColumnDataRef` / `DataRef` / `SolidPath`
  (never-null paths for NOT NULL columns: required, monomorphic belongs-to hops
  into models without soft delete) and `ListDataRefs` through
  `ScalarListUpdate`'s new kit. **Found:** the first cut of `DataRef` (a
  conditional on the paths) made every `update` compute its written columns'
  path unions, constants included ("three more queries" 86.3K → 91.4K); an
  object type literal with the paths inside defers them, and every existing
  `bench:types` step is flat again. **Gap:** a translated column is typed like
  any column, so a never-null path may reach one whose row has no translation —
  Postgres's 23502 answers. Pins: unit (every position's SQL, translated read
  and write, refusals, cache shape, validators), type-tests stage 4 section
  (incl. result inference), e2e `tests/integration/refs_write_test.ts` against
  hand-written SQL on Postgres 18 and 13. Cost: stage 3 pins +0.8%; new step "an
  update with data references" 14.0K (ceiling 15.5K). Guide: "Writes";
  validators and from-prisma pointers.
- **Stage 5 built (2026-09-26, branch `column-refs-5`):** the structured
  families and order operands. Lists against a list of their element class, cast
  to the subject's array type with the typmod stripped (`varchar(n)[]` would
  truncate the other side), `eq` / `neq` with `nullsEqual`; ranges against their
  flavor, uncast, `containsElement` against the element class cast to the
  subtype; geometry / geography against their family and SRID,
  `dWithin.distance` against a number; vectors against their dimensions, an
  undeclared side meeting any (`refs.ts#meets`, and `inputs.ts#VectorColumn` on
  the types); a tsvector's `query` against text. None of them has a shorthand,
  and `dWithin: { $ref }` is refused by name. `distanceFrom` / `rank` take
  `$ref` of the order key's row (hops, no `$outer` / `$root` — an include's
  order refuses them by name), in a groupBy the group's (`OrderByScalar`'s new
  scope `S`, `GroupScope` under `OrderByGroupBy`); the cursor anchor recomputes
  the operand on its own row; an operand naming a translated prop reads the
  level's shadow (`levelReadsShadow`). **Found and fixed:** `distanceFrom` in a
  groupBy never compiled, constants included — geo and vector `by` columns group
  by their projected form; they now also group by the column when the order has
  a distance (`agg.ts#rawGroupKeys`). **Found and filed:** B100. Pins: unit
  (every family's SQL and refusals, order operands, cursor, groupBy, shadow
  rule, footprint region, cache shape), type-tests stage 5 section (a local
  `RefShop` model and the client), e2e
  `tests/integration/refs_structured_test.ts` against hand-written SQL on
  Postgres 18 and 13 (live: a range operand's column moves a row in). Cost:
  stage 4 pins +1.1%; new step "a where with list references" 7.5K (ceiling
  8.3K; the list kit is +1.7K on any list filter). Guide: "Lists, ranges,
  PostGIS, vectors and search", "Order operands".

### B100 — a FULL-identity update marked every live query reading a structured column (found and landed 2026-09-26)

- **Seen:** building B99 stage 5. A live `booking.findMany` whose `where` reads
  only `period` (a `tstzrange`), with `REPLICA IDENTITY FULL` on the table:
  `update bookings set seat = seat + 1` marked the subscription and re-read it,
  though `seat` is neither filtered nor projected. No wrong data, only a wasted
  refresh per update.
- **Why:** level 2 (`matcher.ts#valueChanged`) compared the two images through
  `footprint.ts#normalizeEq`, which has a canonical form for the scalar families
  only; every range, geometry, vector, list, json, bytes, interval or Opaque
  column counted as changed on every update.
- **Landed:** a change test of its own, `matcher.ts#sameImage`, over the decoded
  carriers: text compares exactly in every family (the driver leaves numeric,
  int8, ranges, geometry, vectors, intervals and opaque unparsed, and equal
  output text is one value), numbers only in the number families, bytes byte by
  byte, lists element by element, `jsonb` structurally (key order kept, numbers
  doubtful — a JSON parse merges `1.0` and `1`, which `#>>` tells apart), a
  parsed `json` never. Unknown carriers and differing kinds are changed. **Also
  closed a real under-invalidation it found:** the old test merged numeric
  values through `Number` (`'1.00000000000000001'` and `'1'` were "unchanged",
  so a `gt` filter could go stale); numeric now compares by text. Pins: a
  per-family unit test in `matcher_test.ts` (the old "'5' vs 5 is unchanged" pin
  now reads differing carriers as doubt), and `refs_structured_test.ts`'s live
  step asserts "never marked" again, on PG 18 and 13 (it fails without the fix).
  Cost (`bench/live_bench.ts`, new `level 2` group): the structured row is ≈1.1
  µs either way — now it actually drops the reader — and the scalar path halved
  (≈890 → ≈430 ns), exact text being cheaper than `Number`/`BigInt` parsing.
  Spec: `subscriptions.md` "Update", level 2.

### B101 — level 2 compared a `Date` to the millisecond (found and landed 2026-09-26)

- **Seen:** designing B100. The driver parses `timestamp` / `timestamptz` into a
  JS `Date`, dropping microseconds; level 2 compared the two images'
  `getTime()`. An update that moved a timestamp by less than a millisecond was
  "verifiably unchanged", so a subscription filtering on it at sub-ms
  granularity (`gt` a value between the two), or ordering by it with a tie at
  the millisecond, was dropped though its result moved: under-invalidation.
  Pre-existing (the old `normalizeEq` compare did the same).
- **Landed:** level 2 compares the images' **wire text** wherever the transport
  has it — exact in every family, and it also stops a JSON parse merging
  `jsonb`'s `1.0` and `1`. An instance cosmo builds now streams with the fork's
  `subscribe_raw` and the direct transport parses the text itself
  (`wire.ts#parseChange`, through the instance's own `options.parsers`), so the
  engine sees the same values as before; the relay's own matching now shares
  that function instead of its private `parseRow`, and the app's `decodeTx`
  keeps the frame text of an update. An update's two texts sit in a weak map
  keyed by its old image (`matcher.ts#keepText`); level 2 reads them first and
  falls back to B100's `sameImage` when there are none. No fork change was
  needed. Left as it was, by design: a caller's own `Sql` (raw mode changes the
  whole stream, their subscribers' included — its `Date`s still compare to the
  millisecond) and self-write images, which are jsonb (their timestamps are
  already full-precision strings; a `numeric` / `int8` there goes through a JSON
  number, so a scale-only or beyond-double change can be missed by the fast
  path. That only delays the refresh: the replicated copy still marks,
  `subscription-selfwrite.md` "No suppression"). Pins: `matcher_test.ts` "level
  2 compares the wire text a transport kept" (direct and relay decodes, a µs
  apart, jsonb scale, null, TOAST; fails with the text read disabled) and a new
  e2e, `precision_test.ts`: a `timestamptz` moved 100 µs back onto a `gt`
  boundary on a FULL table leaves the result, and a write to another column
  never marks it (with `subscribe_raw` off it never refreshed). Spec:
  `subscriptions.md` "Wire text" and "Update", level 2.

## Future-work sections, closed out (assessment 2026-09-25)

The specs' "Future work" and "Out of scope / future work" sections, taken to a
state each: built, closed with its reason in its spec, or parked behind a named
reopen condition. Closed today: browser relay consumers (`relay.md` — cosmo is
backend-only, so the authorization layer they need is not a relay feature),
relay-side coalescing (`relay-matching.md` — closed on its numbers on 2026-09-16
below, and now said so in the spec), cross-app share groups (folded into the
relay-hosted cache: staggering apps saves no reads, sharing an answer does),
relay-side membership for relation filters and aggregates (closed with the app
side), and **suppressing exposure marks** — measured for the first time:
`bench/sizes.ts` gained an "Exposure marks" section, and the frame an unexposed
app drops is 97 bytes against an ordinary mark's 88, the same frame-count saving
coalescing was closed on. Parked on a counter: a cross-app key-set union
(`relay-membership.md`). Measuring it found the bench's `posts` relation reading
to the relay as replica-identity drift — the fixture records the table FULL, the
relation flagged one key column — so every mark in "Frames per transaction" had
been a table-level floor; the relation now flags every column, and the figures
moved only where row images carry the flags (tx mode 1,136 → 1,156 bytes). Stale
text fixed on the way: `errors.md`'s future-work section held only a built item
(B78), and `soft-delete.md` still waited on a typed error "TBD" in
`mutations.md` — `NotFoundError` and `UniqueViolationError` answered it long
ago.

A second pass the same day swept the rest of the specs for softer deferral
wording ("later", "own spec if wanted", "additive later"). Closed: the
server-side replica wait (`read-replicas.md` — Postgres 19 does ship one,
`WAIT FOR LSN`, probed on 19beta1; polling stays, because a wait holds a pool
connection per waiter where the shared poll is one statement per replica per
interval, and the floor is 13), trigram similarity (`full-text-search.md` —
`docs/raw-sql.md` already spells `%` and `similarity()` through `$sql`). The
programmatic migrate API was closed in that pass too and reopened the same day
on review: the argument against it (a second public surface) was weaker than the
case for it, so it was built as **B98**, below. Stale rows fixed in
`subscription-index.md` (dynamic membership is built), `relay.md` (HA is no
longer the supervisor's job) and `enums.md` (its Decisions row still said "cheap
to add later"). And the README's Deno CLI spelling, which CI had never run, is
now a step in the example job (`deno run -A npm:cosmo generate
--check`, checked
first on upstream Deno 2.9.7).

What stays parked, each with its reopen condition in its spec: the warm mirror
standby (`relay-ha.md`), a shared store and a relay-hosted cache, the snapshot
refinement of admission and admitting replica reads (`read-cache.md`), and the
key-set union. All four turn on a deployment's counters, not on anything this
repo can measure.

### B98 — a test suite had to shell out to migrate its scratch database (landed 2026-09-25)

- **Seen:** `migrations.md`'s Decisions table called a programmatic API
  "additive later", and `docs/testing.md` built its scratch database with
  `execFileSync('npx', ['cosmo', 'migrate', '--url', url, '--no-pull'])`: a
  subprocess, an exit code instead of a value, and `npx`, which is not how a
  Deno or Bun suite runs anything. The functions existed, shaped for the CLI
  (exit codes, printed lines, `CliError`).
- **Fix:** the core now returns values — `applyMigrations` (`ApplyResult`:
  applied files with statement counts and durations, the dry run's plan, the
  missing ledger rows) and `readStatus` (the `Plan`) — and the CLI formats them,
  so there is one runner. `src/cli/migrate/api.ts` wraps them as `migrate()` /
  `migrationStatus()`, re-exported by `src/migrate.ts` and a `./migrate` package
  export. Every refusal is a `MigrationError` (a `CliError`, so the CLI's output
  is byte-identical); a failed statement's carries `file`, `statement`, `line`
  and the driver error as `cause`, a lost ledger race `file` and `cause`.
  Options, not `cosmo.json`; silent unless `log`; no `--repair` / `baseline` /
  `new` and no pull hand-off.
- **Pins:** `tests/integration/migrate_api_test.ts` (option checks before any
  connection, status on an unmigrated database, dry run, the result and the log,
  a failing statement's error fields and `42P01` cause with the file rolled
  back, modified + out-of-order refused then `allowOutOfOrder`, a missing file
  reported, a custom ledger, the defaults under the working directory).
  `docs/check.ts` maps `cosmo/migrate`; `docs/migrations.md` "From code" and
  `docs/testing.md`'s scratch database use it, type-checked. Spec:
  `migrations.md` "Programmatic API".

## Cache and spec leftovers (assessment 2026-09-25)

The last deferrals phrased "later" / "for now" in the specs, after the two
sweeps below. Closed with reasons, each in its spec: the adaptive membership cap
(`subscription-membership.md` — the cap is a per-registration bound the relay's
frames lean on, and a cap moving with the trie would make one query's precision
depend on every other), `migrate`'s additive list (`migrations.md` — seeds are
`cosmo seed`, `status`'s CI contract is its exit code), the metadata "later
hardening pass" (`metadata.md` — `generate --check`, `$verify()` and the intake
already cover what a type-level correlation would), and watch mode (`cli.md` —
the runtimes' own watchers, once **B97** stopped `generate` from re-triggering
them). Worth building: **B96**. Found on the way: the README's Deno CLI line did
not run (below, with B97).

### B97 — `generate` rewrote current outputs, so a watcher looped (landed 2026-09-25)

- **Seen:** settling `cli.md`'s "no watch mode" by probing the runtimes' own
  watchers on a copy of `examples/blog`.
  `node --watch-path=src node_modules/cosmo/dist/cli/main.js generate` ran 8
  times in 15 s with no edit: `generate` rewrote `cosmo.metadata.ts` / `.json`
  with identical bytes on every run, the watch saw its own write, and restarted.
  Watching the entry file alone worked, but misses a `pull` rewriting the base.
  The same probe found the README's Deno spelling,
  `deno run -A node_modules/cosmo/src/cli/main.ts`, failing on upstream Deno
  2.9.7 with `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING` (Deno does not strip
  types under `node_modules`); CI never runs the CLI on Deno, only the example's
  `deno task start`, which resolves `cosmo` to `dist/`.
- **Fix:** `generate.ts#writeOut` leaves a file alone when it already reads the
  rendered text. The README's Deno line is `deno run -A npm:cosmo …` (the
  package's bin through the local `node_modules`, probed), and the CLI block
  shows both watch spellings.
- **Pins:** e2e `generate_test.ts` (a current module keeps its mtime, a stale
  data file is rewritten, a second current run writes nothing). Probed after the
  fix: 0 restarts idle and one run per save, on Node 26.5 and upstream Deno
  2.9.7.

### B96 — every query over a `CustomSql` column compiled fresh (landed 2026-09-25)

- **Seen:** `statement-cache.md` deferred "an opt-in pure expression
  declaration". Any query reaching a `CustomSql` column set `rec.bypass`, so it
  compiled on every call: `bench/compile_bench.ts` puts a hit at 7.4 µs against
  50–320 µs for the compile it replaces. The read cache caches such reads, but
  compiled on each of them too. The cause was narrow: the builder received its
  args as raw values, which reach the rendered statement as constants the cache
  cannot re-bind. Found on the way: `custom-columns.md`'s own example,
  `ST_GeomFromGeoJSON(${args.from})`, sent `[object Object]` (probed — the
  driver stringifies a plain-object parameter that way, tagged or `unsafe`).
- **Fix:** `pure: true` on an expression's config. The runtime
  (`context.ts#expressionArgs`) then hands each arg over as a `param` recorded
  at its path in the query — the `select` / `where` / `orderBy` call sites pass
  `argsAt` — and does not set `bypass`. A plain-object arg binds as its JSON
  text (a `{·}` value in `markerOf`, so one decision per shape). Non-record args
  keep the raw value and bypass. Types: `CustomSqlResolver` is a union on
  `pure`; its `pure: true` arm hands the builder `BoundArgs<Args>` (every arg a
  `Fragment`), so computing from a value is a compile error. `createClient`
  refuses a non-boolean `pure`.
- **Pins:** unit `cache_test.ts` (hit with new values bound in text order under
  shadow mode, presence as shape, the JSON text re-bound on a hit, an impure
  expression bypassing, non-record args bypassing, an arg-requiring builder
  without args storing nothing); unit `raw_test.ts` (`pure: 'yes'` refused);
  type suite (the bound-arg type, a computed arg rejected, `pure` in the
  registry and through inference); e2e `raw_test.ts` (a real `ST_Distance` from
  a GeoJSON arg: results equal to hand-written SQL from two origins, the second
  a cache hit, clean under `COSMO_SHADOW_CACHE=1`). Guide:
  `docs/custom-columns.md` "Caching an expression"; specs: `custom-columns.md`
  "Pure expressions", `statement-cache.md`.

## Raw-SQL and contrib-type surface (assessment 2026-09-25)

The "wait for demand" deferrals the type-and-query sweep below left out — the
ones in `raw-sql.md`, `streaming-reads.md` and `extensible-scalars.md` — settled
the same way. Closed with the spelling that covers each: `$sql` in the singular
verbs' `UniqueWhere` (`UniqueWhere` is a plain value object because it is also
the cursor anchor, the `connect` target and a delta's identity; `updateMany` /
`deleteMany` with `where: { id, $sql }` is "this row, only if", and `ifVersion`
the optimistic form), cursor pagination over `$raw` (the anchor read would
re-run the source once per order key; a filtering source is `findMany`'s
`where.$sql`, which has cursor mode), and the contrib-type families (`ltree` /
`hstore` / `inet` operators are `where.$sql` — pinned in `scalars_test.ts` with
`<@` and a `citext` `like`; `citext` stays `Opaque` because narrowing on it
would need JavaScript to fold case exactly as the collation-dependent `lower()`
does). Worth building: **B94** and **B95**.

### B94 — `groupBy` could not compare two aggregates (landed 2026-09-25)

- **Seen:** `raw-sql.md` deferred `$sql` in `having` and `groupBy.orderBy`. The
  `having` blocks compare one aggregate of one column with a constant, so
  `sum(a) > sum(b)`, `count(distinct …)`, an aggregate `filter` and ordering
  groups by any of them had no spelling short of `$execute`, which drops the
  typed result and the live form. Both compilers already had the machinery —
  only `groupedOnly` refused the `$sql` key.
- **Fix:** `having.$sql` compiles through `where.ts#rawFragments` (bare
  builders, `{ expr, reads }`, arrays, inside `AND` / `OR` / `NOT`);
  `orderBy.$sql` through `compile.ts#buildOrder`, so direction, `nulls` and
  `reads` are checked as in findMany. Types: `Having` and `OrderByGroupBy` gain
  the same `$sql` members `LogicalOperator` and `OrderBy` have. `col()` offers
  every column; outside an aggregate the `by` rule is Postgres's to enforce
  (42803). Live: a raw `having` records the table counted with every column, a
  raw order inside the `'order'` neutral region.
- **Pins:** type suite (mixed entries with `reads`, an unknown column and a
  direction-less order rejected); unit `raw_test.ts` (the statement, a string
  where the builder belongs, a bad direction, both live footprints); e2e
  `raw_test.ts` (groups and order equal to the hand-written SQL, and a live
  `groupBy` whose raw `having` lets a group in on a comment write). Guide:
  `docs/raw-sql.md` "`$sql` in `groupBy`"; specs: `raw-sql.md`, `aggregates.md`.

### B95 — `$raw` had no streaming form (landed 2026-09-25)

- **Seen:** `streaming-reads.md` deferred `stream` on `$raw` ("a hand-written
  source — wait for demand"). The case `where.$sql` cannot cover — a CTE, a
  `union`, a window over the table — is exactly the one that tends to be an
  export, and the only way to walk it chunk by chunk was the driver's own
  cursor, undecoded and untyped.
- **Fix:** `RawQuery` takes `StreamMode` (so `page` / `pageSize` are blocked
  beside `stream`), and `$raw`'s return type discriminates on `stream` like
  findMany's. `model-client.ts#rowStream` now takes the verb, the blocked keys
  and the compile function, so findMany and `$raw` share one walk: chunked
  decode, resolvers per chunk, one hook event, replica failover before the first
  row, the transaction callback form.
- **Pins:** type suite (`RowStream<{ id: number }>`, the array form unchanged,
  `pageSize` and `subscribe` rejected, a view's `$raw` streams); e2e
  `stream_test.ts` (row-for-row equal to the array form, resolver once per
  chunk, `toSQL` parity, one `$raw` hook event, inside `$transaction`, the knob
  and `page` / `pageSize` guards). Guides: `docs/raw-sql.md`,
  `docs/streaming-reads.md`; specs: `raw-sql.md`, `streaming-reads.md`.

## Type and query surface (assessment 2026-09-25)

The specs' "waits for demand" deferrals, settled item by item. Closed with the
spelling that already covers each: multiranges (`pull` emits
`Opaque<'int4multirange'>`; `where.$sql` for `&&`), range bound filters (the
positional operators express them, bound-inclusivity-aware — probed: for
`(12:00, …]`, `lower(x) > '12:00'` is false where `&> '(12:00,)'` is true),
range functions (`CustomSql`), range arrays (`Opaque`), aggregates inside
includes (Prisma has only relation `_count`, which cosmo has; `groupBy` on the
child), argless `CustomSql` aggregation (a generated column), enum comparisons
and read-only transaction typing (rejected on grounds that still hold). Worth
building: **B91** (`Decimal` update ops) and **B92** (`include` + `_count`
membership). Found on the way: **B90**, and its follow-up **B93** (landed the
same day). The closures landed in the specs themselves (each deferral now says
_closed 2026-09-25_ and what covers it); `ranges.md` gained a "Bound filters"
table, probed on Postgres and pinned in `read_test.ts`.

### B90 — a fragment that reads another table left live queries stale (landed 2026-09-25)

- **Seen:** settling "aggregates inside includes", whose natural alternative is
  a `CustomSql` subquery. The footprint records a `CustomSql` column's own table
  with `columns: 'all'` (and `$sql` the scope's table) but nothing past the
  fragment text, so a table a fragment reads through a subquery was never
  registered — the "never under-invalidate" invariant broken silently. The
  guides said a fragment "sees the model's own columns" without saying it must
  not read other tables.
- **Reproduced:** a scratch e2e with `place.nameLength` =
  `(select count(*)::int from comments)`: live query showed 3, a comment insert
  never refreshed it, a fresh read said 4. The read cache registers the same
  footprint, so it held the stale value too.
- **Fix:** a fragment names what it reads, by model key — `reads` on a
  `CustomSql` expression (typed `keyof M & string` through `CustomEntry`'s new
  `Keys` parameter; `CustomSqlResolver`'s `Keys` defaults to `never` so an
  annotated resolver stays assignable; checked at `createClient`),
  `{ expr, reads }` entries in `where.$sql` (`RawPredicate<Model>`), and `reads`
  on `orderBy.$sql` entries (both checked at compile). Each named model's table
  joins the footprint as one more scope reading every column, in the fragment's
  region (`context.ts#recordReads`). Default unchanged: without `reads` a
  fragment is held to its documented own-table contract — watching every table
  by default would refresh on every write for the common case.
- **Pins:** unit (`tests/unit/raw_test.ts`) — the footprint gains the table in
  the right region for a predicate, an order expression (single key and list)
  and a projected/filtered `CustomSql` column; bare builders name nothing;
  malformed entries and unknown keys refused before any builder runs;
  `createClient` refusals. E2e (`tests/integration/raw_test.ts`) — a `$sql`
  `exists` over `comments` and a `CustomSql` count of `comments`, each refreshed
  by a comment written through the client (self-write marks route through the
  same registrations); both fail with `reads` removed. Type suite — `reads`
  typed to model keys (a table name rejected), the unkeyed resolver's `never`,
  `{ expr }` without `reads` rejected. Guides: `docs/raw-sql.md`,
  `docs/custom-columns.md` "Reading other tables"; specs: both.

### B91 — `Decimal` columns had no update ops (landed 2026-09-25)

- **Seen:** `scalars.md` deferred a `Decimal` `increment` because "exact string
  arithmetic" was out of the type layer's reach. Probed: `bigint` accepted
  `{ increment: 1n }` while `Decimal` refused `{ increment: '1.50' }`
  (`'{ increment: string; }' is not assignable to type 'string'`) — yet
  `payload.ts#isOpObject` already treated the `decimal` family as numeric, the
  validator checked its operands as decimal strings, and the e2e had run
  `amount: { multiply: '2' }` through a loosely typed client all along. No
  arithmetic was ever the type layer's: the compiler emits `col + $1::numeric`.
- **Fix:** one branch in `UpdatePayload` keyed on `DecimalTag` (the carrier is
  the same `string` a text column has, so the value type cannot decide):
  `X | { increment / decrement / multiply / divide?: string }`.
- **Pins:** type suite — string operands accepted, a number operand and a text
  column's `increment` rejected, a `Nullable<Decimal>` keeping `null`, an
  unknown op rejected. E2e (`mutation_test.ts`) — `199.000` plus `'0.1'` twice
  is exactly `'199.200'`. Guide: `docs/from-prisma.md` "Update payloads"; specs:
  `mutation-payloads.md`, `scalars.md`.

### B92 — an include plus its own `_count` floored the child table (landed 2026-09-25)

- **Seen:** `subscription-membership.md`'s single-scope rule, whose Decisions
  row deferred "the shared-parent proof for `include + _count` until data
  demands". The shape — the latest few children and their total — is among the
  commonest list queries, and two scopes on the child table dropped it to the
  floor: every child write anywhere refreshed every such subscription. Pinned as
  such in `membership_test.ts` ("a table read by two scopes").
- **Proof:** the embed and a **projected** `_count` read the child table through
  the same join from the same parent rows, so a child outside those parents'
  keys is in neither; the membership conjunct and a root pin's propagation bound
  both. Their own `where`s bound only themselves, so both drop. Not shared: a
  `_count` in `where` / `orderBy` (reads every candidate row's children), a
  through relation (join rows the proof has not covered), polymorphic arms.
- **Fix:** `footprint.ts#sharesEmbedScope` (direct `hasMany`); a projected
  `_count` of a relation the same level embeds compiles with
  `relationJoin(…, countScope: false)` — its columns still join the read set —
  and `extractLiveEquality` counts the pair as one reference carrying only the
  propagated join key.
- **Pins:** unit (`footprint_test.ts`) — the old floor pin now expects the join
  key only (both `where`s dropped), `_count: true` beside the embed shares, a
  through embed + count stays at the floor; scopes: projected `_count` 1, lone
  `_count` 1, `_count` filter 2, `_count` order 2, through 2. E2e
  (`membership_test.ts`) — include + `_count` silent on a child of an outside
  parent and refreshing embed and count together on an in-set child; the floor
  role moved to a `_count` filter, which still refreshes. The silence assertion
  fails with the source change reverted. `live_test.ts` "include precision" had
  pinned the floor the same way (a pinned root's include + `_count` refreshed by
  another author's article); it now expects silence there and a refresh on the
  root's own. Spec: `subscription-membership.md` "Include plus its `_count`";
  guide: `docs/live-queries.md` "What triggers a refresh".

### B93 — a `CustomSql` fragment cannot name its own row inside a subquery (landed 2026-09-25)

- **Seen:** writing B90's guide example. An expression names its own columns
  unqualified and cannot know the alias cosmo gives its table, so in a
  correlated subquery (`select count(*) from comments where post_id = id`) the
  outer `id` resolves to `comments.id`. Correlation worked only through a column
  the inner table does not share. `$sql` did not have the problem: its `col()`
  qualifies.
- **Fix:** the expression's third argument is `col`, `$sql`'s helper over the
  same scope (`context.ts#colRef`: qualified to the use site's alias,
  i18n-routed). Additive: two-argument expressions are unchanged, and the read
  set is too (using the expression already widened its table to every column).
  Typed through a third `CustomSqlResolver` parameter, `Props` (default `never`,
  like `Keys`), which the registry fills with the model's new
  `RawColumnProp<Model>` (what `RawColumnRef` now spells its prop as). The filed
  candidate was "type it like `RawColumnRef<Model>`" — a `Model` parameter
  measured covariant through that conditional, and the unannotated
  `CustomSqlResolver` no longer assigned to the registry's slot (the type
  suite's `ccConfig`); a plain props union measures cleanly.
- **Pins:** unit (`tests/unit/raw_test.ts`) — `col('id')` renders `"t0"` in
  projection and predicate, and an included model's own alias when selected
  through `post.author`. E2e (`tests/integration/raw_test.ts`) — the fixture's
  `place.distance` now counts the owner's bookings through `col('userId')`
  (bookings share `user_id`); projection, predicate and order return Berlin 2,
  Paris 0, and the unqualified spelling returns 2 for both. Type suite — `col`
  typed to the model's columns (unknown prop and CustomSql prop rejected),
  unannotated `col` has no props, an explicitly-propped resolver assigns to the
  slot. Guide: `docs/custom-columns.md` "Reading other tables"; spec:
  `specs/custom-columns.md`.

### B89 — a relay-matching exposure-mark step flaked on Node (landed 2026-09-24)

- **Seen:** the Node suite during B88's gate (PG 18, 2026-09-24), 1132/1134:
  `a child write during the statement rides an exposure mark` failed with
  `the refresh was covered by exposure marks, not by luck`
  (`tests/integration/relay_match_test.ts:460`). The file alone passed 5/5 on
  Node right after; the step uses no read cache. A test bug, not a runtime one.
- **Cause, reproduced:** the step held the exposure window open with a
  `pg_sleep(0.4)` inside the refresh and aimed the child write into it with a
  `sleep(250)` measured from the root update. A write that lands after the
  statement returns is matched against the key set the refresh produced — an
  ordinary membership mark — so the rerun still shows the rename and the stale
  assertion still passes, but `exposed` never moves. Sweeping that gap on Deno:
  250 and 380 ms 3/3 green, 450 and 550 ms 3/3 failing with exactly the CI
  message. A timer or round trip delayed ~200 ms under full-suite load is the
  same failure.
- **Fix:** a latch instead of the clock. The armed `nameLength` expression waits
  on `pg_advisory_xact_lock_shared(8989)`; the test holds the exclusive lock on
  a reserved connection, waits until `pg_locks` shows the refresh waiting (a
  statement past its snapshot), commits the child write, **waits for the
  exposure mark itself**, and only then unlocks — so the relay provably still
  holds the empty key set when it matches the write. No sleeps remain in the
  race. With a delay injected between park and write: 0, 600 and 1,500 ms each
  3/3 green (600 ms failed every time before). Node: the file 5/5, then the full
  suite.

## Read-cache future work (assessment 2026-09-24)

`specs/read-cache.md`'s future work, taken item by item. The relay-hosted cache
is parked on evidence with its admission rule written down (the relay is the one
place marks are produced, so the in-process register-then-read rule carries over
with no LSN stamps — which also makes it the home a shared store would have);
stale-while-revalidate and negative caching are closed with reasons; the
snapshot refinement and replica admission are parked on the counters that would
reopen them. One item was worth building:

### B88 — one model could crowd every other out of the read cache (landed 2026-09-24)

- **Seen:** the spec's own future work — `maxBytes` bounds the store, and LRU
  orders by recency, not cost, so a model whose answers are large and rarely
  re-read pushes out a small one that is hit constantly. It had been parked on
  "a policy for what happens when one model's share is free and another's is
  full".
- **Fix:** a per-model `maxBytes` that is a **ceiling, not a reservation** — no
  share is set aside, so there is nothing to borrow and no policy to write. A
  model over its ceiling evicts its own least recently used entries and only
  those; the store-wide bounds still apply on top; a result over its model's
  ceiling is refused as `oversized`. Each capped model keeps its own LRU order
  beside the store's (`src/client/read-cache.ts`, `Bucket`), so the victim is
  found without a scan and an uncapped model pays nothing. `model-client.ts`
  passes the model key into `ReadCache.read`.
- **Pins:** unit (`tests/unit/read_cache_test.ts`) — resolution (ceiling taken,
  `true`/`0`/a disabled model set none, malformed refused), a model evicting its
  own oldest and never an older entry of another model, an entry over its
  model's ceiling refused while the store had room, the share freed by a mark,
  `clear()` and expiry. E2e (`tests/integration/read_cache_test.ts`) — `user`
  under a 256-byte ceiling: its reads run every time and count as `oversized`
  while `article` beside it keeps hitting. Spec: "Bounds", the Decisions row,
  future work; guide: `docs/read-cache.md` "How much memory it may use".

## Found cutting v0.10.1 (2026-09-24)

### B87 — a starting same-role relay was warned about as "another database role" (found as a flaky `relay_ha_preference_test.ts` step; landed 2026-09-24)

- **Seen:** the Node suite during B86's gate (PG 18, 2026-09-24), 1127/1129:
  `a relay under another database role is seen, never preferred` failed with
  `assertion failed: once per peer, not once per poll: 2`
  (`tests/integration/relay_ha_preference_test.ts:622`). The file alone passed
  3/3 right after.
- **Cause, measured:** Postgres shows a new session's `application_name` before
  its first `state_change` — a tight connect loop watched by a same-role poller
  saw 74 of 1,165 samples with the name and a null `state_change` (18.6; 13.23
  the same), and on 18 some with no `usesysid` either. `summarizePeers` took a
  null age to mean "another role", so a set member whose poll caught a newly
  started relay's only session mid-startup logged the another-role warning about
  it — once per peer, so for good. In the test, the relay so named (the
  preferred standby, started in an earlier step) was later the leader, and the
  outsider's correct line made two. A scratch harness restarting a relay beside
  a polling three-relay set drew the false warning on **2/40 and 3/120** starts.
  Not only a log line: for that poll the peer's `readable` in `/health` and
  `/metrics` was false too.
- **Fix:** the poll reports, per session, the server's own `pg_stat_activity`
  permission rule applied to the session's role —
  `pg_has_role(usesysid, 'USAGE') or pg_has_role('pg_read_all_stats', 'USAGE')`
  — and a peer is unreadable only when every session has no age **and** that
  rule says `false`; `null` (role not known yet) is a peer still starting,
  readable and not yet fresh. Freshness is unchanged: it still needs an age.
  _Probed_ on 13.23 and 18.6: another role's sessions are always `false`, a
  starting same-role session `true` or (18) `null`, never `false`; a session
  whose role was dropped under it answers `false`, not an error. The harness
  drew **0/400** starts with the fix. Unit pins in
  `tests/unit/relay_preference_test.ts` (a starting session, an unknown role);
  `specs/relay-ha.md` gained the probe. A NOINHERIT member of
  `pg_read_all_stats` on 13/14 (where the server checked membership, not
  privileges) still reads as readable through its sessions' ages — only its
  startup window could warn.

### B86 — on a fresh database, `migrate` pulls before the tenant-key identities exist (landed 2026-09-24)

- **What a user hits:** following `examples/tasks/README.md` from scratch,
  `pnpm run migrate` ends by calling `src/cosmo.metadata.json` stale ("re-run
  cosmo generate") and leaves `src/models.base.ts` and
  `src/models.base.meta.json` modified: `labels` and `tasks` lose their
  `labelsCosmoRi` / `tasksCosmoRi` `Unique` tag (the `(id, workspace_id)` index)
  and the cache records `replicaIdentity: "default"` for both. Following the
  message's advice, or the README's next line (`pnpm run generate`), bakes that
  into the artifact; the `setup` after it creates the indexes, and nothing pulls
  again. Reproduced on v0.10.1 against Postgres 18, on a fresh database with the
  committed example unmodified; the same `afterMigrate` shipped in v0.10.0, so
  it is not new.
- **Why:** the identity indexes are not in `migrations/` — `subscription-setup`
  creates them from `subscription.tenantKey`. `afterMigrate` (`src/cli/main.ts`)
  runs `pull` first, then `subscriptionSetup` **without** `tenantKey`
  (publication reconciliation only), then `generate --check`. On a database that
  has been set up once the indexes already exist and the pull reads them, so
  only the first migrate on a fresh database (or a migration that adds a
  tenant-scoped table) sees the gap. The verdict is literally true — the
  database does not match the artifact yet — but it names the wrong remedy.
- **What it costs:** runtime matching reads only `replicaIdentity === 'full'`
  (`src/client/matcher.ts:65`), so an `index:` → `default` flip changes no
  routing. The loss is the compound unique in the type layer (a
  `{ id, workspaceId }` `UniqueWhere` disappears), a dirty tree after a
  documented command, and a message that sends the user to the wrong fix.
  Unmeasured: whether `$verify()` reports the extra index against such an
  artifact.
- **Candidate fixes**, not yet weighed against `specs/migrations.md` step 8: (a)
  reorder `afterMigrate` to reconcile first and pass the configured `tenantKey`,
  then pull, then check — but that makes `migrate` create indexes and change
  replica identities, which needs the elevated privileges the README says
  `setup` needs and `migrate` so far does not; (b) keep the order and have the
  stale verdict say when the only difference is identities `subscription-setup`
  provisions ("run `cosmo subscription-setup`, then `cosmo pull`"); (c) at least
  fix the README order to migrate → setup → pull → generate. (b) + (c) are the
  cheap, privilege-neutral pair.
- **Landed as (b) + (c).** `afterMigrate` asks, after the pull and the
  publication reconcile, which tables `subscription-setup --tenant-key` would
  still change (`subscription.ts#pendingTenantKey`, the same per-table decision
  `provisionTenantKey` now reads through `tenantKeySkip`). When any would, it
  skips `generate --check` and prints one line naming them
  (`public.labels, public.tasks` in the tasks example) and the order that closes
  the gap: `subscription-setup`, then `pull` and `generate`. Skipping, not
  annotating: a "stale — re-run generate" verdict beside a line saying the
  opposite is two instructions, and the verdict on an unprovisioned schema
  carries nothing the check after `pull` will not. The pull itself still runs
  (step 8's contract, and it is the database's truth); the example README now
  runs migrate → setup → pull → generate. (a) stays out: provisioning is
  `subscription-setup`'s operator step. Verified on the tasks example from this
  checkout on a fresh PG 18 database — the message names `labels` and `tasks`,
  and after setup → pull the tree is clean and `generate --check` reads current.
  The e2e step fails without the fix. The `$verify()` question answers itself:
  `src/client/verify.ts` compares relations, columns and types, never indexes.

## The Postgres version sweep (assessment 2026-09-23)

`specs/subscriptions.md:633` and `specs/read-replicas.md:55` both say cosmo
supports **Postgres 13 or newer**, and CI has only ever run **16**. This lens
runs the whole e2e suite against every major in that claim, on the same
`postgis/postgis` images CI uses (`tests/` unmodified, one container per major:
13→5443, 14→5444, 15→5445, 17→5447, 18→5448).

Results are recorded in `plans/implementation-state.md`. Nothing in `src/` reads
`server_version` — cosmo compiles one dialect and assumes one replication
behaviour — so every difference below is a behaviour the code never asks about.
(Since B82 one catalog column is read where present:
`pg_publication.pubgencols`, 18's.)

### B82 — on Postgres 18, `subscription-setup --full` makes a generated-column table unwritable (landed 2026-09-23)

- **What a user hits:** every `UPDATE` and `DELETE` on the table is refused,
  with `cannot update table "videos"` /
  `DETAIL: Replica identity must not contain unpublished generated columns.`
  Reads and inserts still work, so the table looks half-broken. Both halves are
  things cosmo itself recommends and provides: a **stored generated column**
  (`Generated<T>`, B52 — and the canonical case is a generated `tsvector` search
  column, which the e2e fixture's `videos` table has) and
  **`REPLICA
  IDENTITY FULL`**, which `cosmo subscription-setup --full` sets
  (`src/cli/subscription.ts:45`) and which `specs/subscriptions.md` wants for
  precise update routing. It is not a cosmo error — the database refuses the
  write outright — so no cosmo message names the cause.
- **Why 18:** Postgres 18 added the publication option
  `publish_generated_columns`, defaulting to `none`, and refuses a write whose
  replica identity contains a column the publication does not publish. `FULL`
  means "every column", so it contains the generated one. Measured: PG 17 takes
  the identical schema and `UPDATE`s it fine.
- **Trigger is exactly FULL.** `REPLICA IDENTITY DEFAULT` (the PK) and
  `REPLICA IDENTITY USING INDEX` over ordinary columns both keep working on 18 —
  probed all three. So `--tenant-key`'s `USING INDEX` path is unaffected unless
  the indexed column is itself generated.
- **Where:** `src/cli/subscription.ts:45` (the `--full` ALTER) and `:82`/`:111`
  (`CREATE PUBLICATION`). Nothing reads `server_version`.
- **Fix, and it has two halves, because `stored` and `virtual` do not behave
  alike.** For a **stored** column: create/alter the publication
  `WITH (publish_generated_columns = stored)`, verified to restore both `UPDATE`
  and `DELETE`. It **must** be version-gated — PG 17 answers
  `unrecognized publication parameter: "publish_generated_columns"`. For a
  **virtual** column (`attgenerated = 'v'`, Postgres 18's new kind) there is
  **no publication option that helps**: the only valid values are `none` and
  `stored` (`DETAIL: Valid values are "none" and "stored"`), a virtual column is
  never published, and `FULL` therefore always contains something unpublished.
  Probed: `stored` leaves the virtual case still refusing every `UPDATE`. The
  only remedy there is to **not use `FULL` on that table** — `DEFAULT` and
  `USING INDEX` both keep working — so `--full` has to skip such tables and say
  why, which is a real loss of routing precision `specs/subscriptions.md` should
  record rather than paper over.
- **Sharper than it looks, because 18 also changed the default.** Under Postgres
  18, `GENERATED ALWAYS AS (expr)` with neither keyword is **VIRTUAL** (probed:
  `attgenerated = 'v'`); every earlier major required `STORED` and rejected the
  bare form. So a table written fresh against 18 lands in the unfixable half by
  default, not the fixable one.
- **Worth pinning as part of the fix:** whether the now-published stored columns
  reach the matcher and the relay's canonicalization as an ordinary column
  family, since the old image gains columns it never carried before. cosmo
  re-reads rather than trusting the payload, so the expected answer is "more
  columns, no behaviour change" — a claim to pin, not to assume.
- **Contract:** `specs/subscriptions.md` "Live queries need Postgres 13 or
  newer" is the claim this breaks; `specs/generated-columns.md` "Non-goals"
  still reads "Postgres 16 has none; when it gains them the tag needs no
  change", which is true of the _tag_ and false of the _publication_.
- **Decided: keep 13+.** Requiring 18 was weighed and declined (2026-09-23): it
  would have saved one version gate and nothing else — the virtual half is
  18-only whatever the floor — and 13–17 pass the suite unchanged.
- **Landed, the gate is the catalog, not a version number.** The publication row
  is read as `to_jsonb(p) ->> 'pubgencols'`, which is null on a server without
  the column, so one query serves every major and CI on one major covers every
  branch. `'n'` →
  `ALTER PUBLICATION … SET
  (publish_generated_columns = stored)`, logged, on
  every path that keeps a publication (created, reconciled table list, existing
  `FOR ALL TABLES`, and `--all-tables` over an existing one). `CREATE` stays one
  form for every server; the option follows it.
- **Landed, `--full` skips what it would lock** (`fullBlocker`): a table with a
  virtual generated column, or with a stored one that **another** publication
  (updates or deletes published, `pubgencols = 'n'`) covers — directly or
  through a partition ancestor, probed both ways since
  `publish_via_partition_root` changes which relid `pg_get_publication_tables`
  reports. Each skip names the columns or the publications. The e2e also pins
  the refusal itself (FULL set by hand →
  `Replica identity must not contain unpublished generated columns`), so a
  Postgres that lifts the rule shows up as a failing assertion.
- **The pin found an older bug, and it is the bigger one.** The relay step added
  for "more columns, no behaviour change" passed on 18 and **failed on 13 and
  17**: `matchChange`'s level-2 `changed` set was built from the columns the
  relation streams, so a registration reading a column the stream never carries
  — every generated column before 18 — was dropped by an update that moved only
  its inputs. A live query selecting `search` did not refresh when `meta`
  changed; the same hole reached `countNeutral` and `keyedRow`, so an ordering
  or count over such a column could be "proved" unmoved. Fixed by one rule in
  `touches`: a column the row does not carry counts as changed (self-write rows
  are whole table rows, so they are unaffected). Pinned in
  `tests/unit/matcher_test.ts` (read, count and placement sets) and by the relay
  step on every major. `bench/live_bench.ts` is unchanged (route + match at
  1K/10K registrations, update matching).
- **CI** now runs the e2e jobs and the example on `postgis/postgis:18-3.6`
  (trixie: no bullseye-security workaround); B83 keeps the matrix.
- **Moving the gate to 18 uncovered one line of `live.ts`** — the transaction
  loop's `catch`, reached only when a streamed transaction aborts. Every test
  passed; the gate did not. `live_test.ts`'s top-level-abort step ran
  `BEGIN; INSERT …; ROLLBACK` as one script and asserted only silence, which
  holds whether or not anything streamed — and on 18 the abort never reached the
  iterator (the likely reading, not proved: decoded after its ROLLBACK, the
  transaction is skipped rather than streamed). The step now holds the
  transaction open until `pg_stat_replication_slots` shows it streamed, then
  rolls back: the abort path provably runs (13 streams nothing, proto v1, and
  waits for nothing). A test that passes vacuously on one major is what B83's
  matrix is for.

### B83 — the version claim is documented but CI proves one major of six (landed 2026-09-24)

- **What a user hits:** nothing directly; this is the reason B82 shipped. The
  supported range is 13–18 (six majors) and CI proved one of them — since B82,
  **18** (it was 16), the major with the extra publication rule.
- **Landed:** `.github/workflows/pg-matrix.yml`, the Deno e2e suite (no coverage
  gate — coverage is a property of the source, measured on 18) on
  `postgis/postgis:{13,14,15,16,17}-3.5`, `fail-fast: false`. Not per push: it
  runs weekly (Mondays 04:17 UTC), on every `v*` tag, by hand
  (`workflow_dispatch`), and on pushes to `main` that touch what differs between
  majors — the catalog reads (`introspect.ts`, `pgtypes.ts`, `verify.ts`), the
  replication stream and its consumers (`subscription.ts`, `relay.ts`,
  `src/relay/`, `matcher.ts`, `wire.ts`, `transport.ts`), `fixture.sql`, the
  driver pin (`package.json`, `pnpm-lock.yaml`) and the matrix's own files. The
  path list is a judgement, not a proof — the weekly run and the tag run are
  what guarantee a regression is seen before a release.
- **One start script for every major:** `.github/start-postgres.sh <tag>`
  replaces the two inline copies in `ci.yml` (the example job keeps its own: it
  needs no pgvector). It reads `VERSION_CODENAME` and drops `bullseye-security`
  only on bullseye (13–17), then installs `postgresql-<major>-pgvector` and
  restarts. `PG_NAME` / `PG_PORT` run it beside the local container. actionlint
  and shellcheck clean.
- **Verified before the push**, through the script, one major at a time on port
  5460: 13.21, 14.18, 15.13, 16.9, 17.5 — each **574 passed, 0 failed** (~6 min
  each). The `-3.5` images ship older patch releases than the `-3.4` ones the
  2026-09-23 sweep used (14.18 vs 14.24): the matrix proves whatever patch the
  image carries, which is the floor a user is likelier to run anyway.

### B84 — `migrate`'s `generate --check` calls a current artifact stale (landed 2026-09-23)

- **What a user hits:** on a fresh database, `cosmo migrate` in `examples/blog`
  prints
  `cosmo generate --check: …/src/cosmo.metadata.json is stale — re-run cosmo generate`
  after its `pull`, while a standalone `cosmo generate --check` straight after
  reports `…/src/cosmo.metadata.ts is current`, and `pull` reproduces the
  committed files byte for byte. The verdict is printed, never an exit code, so
  nothing fails — but it tells the user to regenerate a file that is fine.
- **Repro (found 2026-09-23 while checking B82's example job on 18; the same on
  16, so not a version difference):** `createdb` a scratch database, then in
  `examples/blog`: `DATABASE_URL=… deno run -A ../../src/cli/main.ts migrate`.
- **Where:** `src/cli/main.ts#afterMigrate` → `generate({ check: true })`. Both
  call sites pass the same `importSource` ('cosmo') and paths; the difference is
  elsewhere — the in-process `pull` just before, or which file the check
  compares first. Not investigated further.
- **Landed, it was the publication.** B48 made the artifact record
  `cosmo.json#publication`, and wired it into the `generate` command only;
  `afterMigrate`'s check derived without it, so its JSON lacked the one member
  the committed artifact has, and the JSON is the first file compared — hence
  the `.json` in the message. The hand-off now passes the same `publication` it
  already reads for the reconcile. The e2e pinned only the "stale" verdict (no
  artifact yet); `migrate_test.ts` now pins "current" too — generate with a
  publication configured, apply a data-only migration — and fails without the
  fix.

### B85 — a partition could wedge a relay HA set (found as a flaky `relay_ha_test.ts` step; landed 2026-09-24)

- **What a user hits:** after a network partition long enough to trip
  `stallTimeoutMs`, the relay can come back **holding the slot with a stream it
  does not serve from**: its core is a standby (apps get `503 not leader`), the
  supervisor thinks it leads (so it logs nothing), and every other relay sees
  the slot held. The set stays wedged until the process restarts. In CI it was
  "a leader that cannot even ask demotes on the stall timeout" failing with
  `timed out waiting: e re-acquires the slot` — 2 of 4 full runs on 2026-09-23,
  then 1 in 13 runs the next day, never alone.
- **Cause:** `Supervisor.schedule()` guarded a _pending_ timer, not a _running_
  poll. The stall timer's demotion lands while the leader's poll hangs on the
  partitioned database (cancelled only after `max(2 s, interval × 3)`), and
  `demote()` → `schedule()` started a second loop beside it; when the hung poll
  finished it rescheduled too. From then on two standby loops polled; on
  recovery both attempted, the winner's subscribe promoted the relay, and the
  loser's `55006` (the winner's own walsender) ran the catch's
  `relay.demote('acquisition failed')` — while the winner assigned its stream.
  Found by a diagnostic in the step (slot held by a walsender carrying the
  relay's own instance id, confirmed position still advancing, no log line for
  45 s), then reproduced in a harness looping just that scenario with a jittered
  resume: wedged within 4–12 iterations, and a counter showed two concurrent
  ticks in **every** iteration.
- **Landed:** `PollLoop` (`src/cli/relay.ts`) owns the cadence — a pending timer
  or the poll it started, never both, never two; `schedule()` while a poll runs
  does nothing, `reset()` replaces only a pending poll (the step-down hold is
  read when the running poll reschedules), `stop()` is shutdown. The harness ran
  80 and 60 iterations clean after it. Pinned in `tests/unit/relay_test.ts`
  without Postgres or timing luck (a reset mid-poll must start nothing; fails
  without the guard), and recorded in `specs/relay-ha.md` (Acquisition, and a
  decisions row).

## Three lenses in one pass (assessment 2026-09-18)

B50–B57 emptied the list on 2026-09-17, so three lenses ran together the next
day, each aimed at an axis every earlier round held constant:

1. **Schema drift while the app runs** — nothing had ever changed a table under
   a live client. Filed **B58–B63**; all six landed 2026-09-18/19, with B79 (the
   driver half of B63).
2. **The wrong-input sweep** — ~330 deliberately wrong inputs through every CLI
   command and client surface, judged by the message a user gets. Filed
   **B64–B72**.
3. **A large schema** — 200 tables, 2,500 columns, 300 foreign keys, measured at
   50 / 100 / 200. Filed **B73–B77**.

What the three proved _holds_ is in `plans/implementation-state.md`; it is worth
as much as what they found, and most of it was a live suspicion when they
started. Each item below names the probe that produced its numbers.

### B58 — a failing read on a cached model is an unhandled rejection (landed 2026-09-18, `c36f1e2`)

- **What a user hits:** with `cache: { reads: … }` on for a model, _any_
  statement error on a miss rejects the caller **and** a second promise nobody
  observes. Node's default terminates the process; Deno prints
  `Uncaught (in
  promise)` and exits. Not drift-specific — a plain `22003`
  out-of-range value does it, deterministically, twice for two failing reads.
- **Where:** `src/client/read-cache.ts:344-359` — the single-flight `rows`
  promise is created for joiners, `fail(error)` is called on `exec()` failure,
  and with no joiner the rejection has no handler.
- **Fix:** attach a no-op catch to `rows` at construction; joiners still see the
  rejection through their own await. `specs/read-cache.md` "Single flight" never
  said what a failing flight does, and the observed answer was a crash.

### B59 — a dropped-and-recreated table leaves every subscription on it silently stale (landed 2026-09-18, `6a5e9d4`; placement settled 2026-09-19, `81c31fb`)

- **What a user hits:** `DROP TABLE` + `CREATE TABLE` (what a "rebuild this
  lookup table" migration does) removes the table from the publication. On the
  running client, existing **and new** subscriptions emit their initial `data`
  and then never refresh, while plain reads keep working. Nothing is logged.
  Only a _fresh_ client raises the loud `subscription-setup` error. Re-running
  `cosmo subscription-setup` repairs it and the old subscriptions recover by
  themselves.
- **Where:** `src/client/live.ts:883` computes `missing` once at transport
  start, and `verifyPublished` only re-checks tables already in it, so a table
  that leaves the publication later is never doubted. `cosmo migrate`'s hand-off
  runs `pull` + `generate --check` but not the publication reconcile, so the CLI
  path that creates the state does not repair it either.
- **Fix, two halves:** `migrate` also reconciles the publication when the config
  names one; and a `subscribe()` registering a table for which no wire relation
  has been seen since transport start re-checks that table's membership.
- **Contract:** violates `specs/subscriptions.md` — "a live query on such a
  table re-checks once and fails with a loud error naming the exact
  `cosmo subscription-setup` command".

### B60 — a singular `update` / `delete` can address more than one row (landed 2026-09-18, `2f83067`)

Two lenses reached the same site by different inputs, and it needs both fixes.

- **Drift half:** drop a unique the artifact still tags, insert duplicates, and
  `update({ where: { email } })` rewrites **every** duplicate while returning
  one row; `delete` removes them all. The type layer cannot defend a constraint
  the database no longer has.
- **Wrong-input half:** an untyped caller (a JS consumer, a validator-less HTTP
  payload — `where` is explicitly outside `specs/validators.md`) passes a
  plainly non-unique `where` (`{ name: 'Dup' }`, `{ id: { gt: 1 } }`) and gets
  the same multi-row write reported as one row. `upsert` and `findOne` compile
  the same way; `findOne` returns an arbitrary row.
- **Where:** `src/client/mutate.ts:252` (`uniquePredicate` — "the type layer
  guarantees exactly one selector; the runtime just compiles what it is
  handed"), `:1140` / `:1180`, `src/client/compile.ts:1278` (`compileFindOne`).
- **Fix:** an intake check that the where's own keys are exactly the primary key
  or one declared unique group, with plain non-operator values; **and** a
  cardinality guard in the statement, so a group the database no longer enforces
  raises instead of writing.
- **Contract:** `specs/mutations.md` — "targeting exactly one row is enforced at
  the type level, not by convention"; the type level is what both inputs defeat.

### B61 — `int → bigint` silently changes the decoded JS type (landed 2026-09-18, `87b2dde`)

- **What a user hits:** after `ALTER COLUMN views TYPE bigint` under the old
  artifact, a `Numeric<number>` column arrives as a **string** on every read,
  with no error: `findMany(…)[0].views === "0"`, `increment` returns `"1"`,
  while `_sum` / `_avg` still return numbers — the two surfaces disagree.
  `bigint → text` fails loudly; only the widening is silent.
- **Where:** `src/client/decode.ts:112-116` — the `number` family has no
  decoder, so the driver's string is carried faithfully, and the artifact's
  `decode: 'number'` is never checked against the wire value.
- **Fix:** coerce a safe-integer string, and raise a named error otherwise.
- **Contract:** `specs/metadata.md` calls a silently stale schema "the worst bug
  class this design can produce" and gates only the artifact's format version.

### B62 — nothing checks the artifact against the database, and the first symptom names a SQL alias (landed 2026-09-18, `96c6eba`)

- **What a user hits:** `createClient` over an artifact naming a dropped column
  builds without complaint, and the first symptom is the driver's
  `column t0.body does not exist` (`t1.body` from an include) — no model name,
  no property, no hint that the artifact is stale.
- **Where:** `src/client/schema.ts:184` gates the format version only; `42703` /
  `42P01` fall through unmapped by design.
- **Fix:** map those two codes, when raised by a cosmo-compiled statement, to a
  `SchemaDriftError` carrying the model, the property resolved from the alias,
  and the `cosmo pull` + `cosmo generate` hint; raw statements keep passing
  through. Amends `specs/errors.md`'s "No wrapping of unknown SQLSTATEs" with
  the two-code exception and its reason.
- **Left open:** an opt-in `verifySchema` at connect — one
  `information_schema.columns` query for the artifact's tables, the
  deployment-ordering answer users ask for. Recorded in `specs/errors.md` future
  work; **not built** (see B78).

### B63 — `0A000` after a type change surfaces raw, and masks the real error (landed 2026-09-18, `ddf8777`; the masking half with B79)

- **What a user hits:** after `ALTER COLUMN … TYPE`, every prepared statement
  whose result type changed fails once per connection. Outside a transaction the
  driver retries and the user sees nothing — **unless the retry fails for its
  own reason, in which case the original `0A000` is reported and the real error
  (a `22001`, say) is swallowed**. Inside `$transaction` the retry runs in an
  aborted transaction and `0A000` reaches the caller raw.
- **Where:** cosmo `src/client/transaction.ts:103` (`retryPlan` retries
  serialization failures only). Fork `src/connection.js:541` reports
  `query.retried` — the first error — when a retry fails.
- **Fix:** cosmo treats `0A000` with routine `RevalidateCachedQuery` as
  retryable in `$transaction`. The masking half is a **fork** change (report the
  second error, keep the first as `cause`) and is filed separately (B79).

### B64 — `updateMany` / `deleteMany` without `where` rewrite the whole table (landed 2026-09-19, `b0127a7`)

- **What a user hits:** `tag.updateMany({ data })` with no `where` is compiled
  exactly like `where: {}` and updates every row (measured: a unique violation
  on the second row proved every row was targeted). `deleteMany({})` likewise.
- **Where:** `src/client/mutate.ts:2161` / `:2181` / `:2202` read `query.where`
  as optional.
- **Fix:** three guards — `where` is required; `where: {}` stays the explicit
  spelling for every row.
- **Contract:** `specs/mutations.md:239` already decided it — "an accidental
  table-wide update from an omitted key is the worst default in an ORM" — and
  the runtime does not enforce what the sentence promises.

### B65 — pagination knobs are never validated (landed 2026-09-19, `4c0160f`)

- **What a user hits:** `page: 1.5` silently reads page 1.5 (offset 5);
  `pageSize: 0` returns nothing; `page: 0` / `-1` / `NaN` / `pageSize: -5` reach
  the driver as `2201X` / `2201W` / a bigint syntax error; `page: 1e15` loses
  precision; `take` / `skip` without a cursor, `pageSize` without `page`, a
  cursor beside `page`, and an include's `limit: -1` are silently dropped — all
  three shapes the type layer blocks with `never`.
- **Where:** `src/client/compile.ts:999` / `:1571` / `:1037`,
  `src/client/agg.ts:476`, the cursor `skip` in `compileCursorFind`.
- **Fix:** one positive-integer / non-negative-integer helper at the five sites,
  plus the three mixing refusals. `specs/pagination.md:167` already states the
  rule for `take: 0`; the rest inherit it.

### B66 — the cursor is trusted to be the primary key, and `orderBy` to exist (landed 2026-09-19, `4c0160f`)

- **What a user hits:** `cursor` with a missing `orderBy` dies in
  `Object.entries`; `cursor: {}` or `orderBy: {}` in `Reduce of empty array`;
  `cursor: { name }` (a non-key column) **anchors silently on an arbitrary row
  of that name** and pages from it; a partial composite cursor anchors on one
  column; `cursor: '1'` reports `unknown column user.0`.
- **Where:** `src/client/compile.ts:1300-1400`, `:803`.
- **Fix:** the cursor's keys must be exactly the primary key and `orderBy` must
  be non-empty, both named in the message. Shares B60's unique-selector helper.
- **Contract:** `specs/pagination.md:25,70` states both rules.

### B67 — one intake validator per verb: missing members, wrong containers, unknown options (landed 2026-09-19, `b0127a7` + `0abf6d0` for the selection half)

- **What a user hits:** ~40 shapes reach `Object.entries`, `.map` or a property
  read as a raw `TypeError` — `findMany(null)`, `create()`, `create({})`,
  `update` without `data`, `delete({})`, `createMany({ data: {} })`,
  `where: null`, `select: null`, `distinct: 'id'`, `by: []`,
  `groupBy({ by:
  'role' })`. A string where an object belongs walks as an
  array and reports `unknown column user.0`. `findMany('x')` is treated as `{}`
  — a silent full read. Unknown top-level keys are ignored, so `wher: {…}` is a
  full-table read; `select: { id: false }` (Prisma's own idiom) **selects** the
  column, as do `5`, `'yes'` and `{}`; `include` beside `select` is dropped;
  `isNull: 'yes'` means _not null_.
- **Where:** entry points in `src/client/model-client.ts`, then ~15 compiler
  sites that each assume their member exists.
- **Fix:** at intake, as B50's fix was — the query a plain object, the verb's
  required members present, each member the right container type, the top-level
  key set closed with a did-you-mean, and `select` / `include` values exactly
  `true` or a plain object. The compiler sites then need no guard of their own.

### B68 — update-op objects and relation payloads are read without being checked (op half landed 2026-09-19, `48c2036` + `0bd0139`; relation half landed 2026-09-20, `5c164b9`)

- **What a user hits:** a typo'd op (`incremnt`), an empty op object, or a
  second key alongside `increment` compiles to `set col = col` and **reports
  success**; an op object on `create` is stored as `[object Object]`;
  `patch: 'x'` and a patch entry without `path` are raw `TypeError`s, and a path
  without a leading dot replaces the whole document. On relations, Prisma's
  `connect: { id: 1 }` (cosmo's shape is `connect: { where }`), `set: 5`,
  `create: 'x'`, `author: null` and a bare `posts: true` are `TypeError`s or
  silent drops.
- **Where:** `src/client/payload.ts:75-170`, `src/client/mutate.ts:700-745`,
  `:1020-1045`, `:1360-1380`.
- **Fix:** validate the op object once per family, refuse ops on `create`, and
  one relation-op normalizer at the top of both walkers whose message names the
  documented shape — which is also the Prisma-shape pointer.
- **What landed:** the scalar half — the op object checked once per family
  (known keys with a did-you-mean, at least one of them, `set` a list, `patch` a
  non-empty list of `{ path: '.…', value }`), ops refused on `create`, and the
  written value checked against its column. **What is left:** the relation
  walkers in `mutate.ts` — `connect: { id: 1 }`, `set: 5`, `create: 'x'`,
  `author: null`, a bare `posts: true`. They are a separate surface with their
  own nesting, and were outside the boundary the read-intake pass was given.
- **What landed, the relation half:** one check where the payload is split
  (`mutate.ts#partitionData`), which both walkers reach their relations through,
  so every depth is covered once: the value an object of the ops its kind takes
  in the verb (a belongsTo update: `connect` or the row's own fields), a
  did-you-mean, at least one op, and each op's container as documented — with
  Prisma's spellings translated in the message (`docs/from-prisma.md`). The five
  named cases, plus the silent ones the walk found: an unknown op (`createMany`,
  `connectOrCreate`) and an empty `{}` were dropped with the write reporting
  success, a to-many `update` with no `where` rewrote every child, and a
  connect-or-create `create` past the last `where` was dropped. The shape table
  moved out of `validate.ts` into `relation-ops.ts` and is shared, so the
  validators and the compiler cannot drift; the validators now refuse an empty
  nested write in an update too. Pinned in `tests/unit/relation_ops_test.ts`
  (every kind, both verbs, whole messages) and `tests/unit/mutate_test.ts`
  (through the compilers).

### B69 — operator and aggregate values are not checked against the column's family (landed 2026-09-19, `984e9f5` + `96160cb` + `67f7f38` + `0bd0139` + `ffc076f`)

- **What a user hits:** `in: 5` → `values.map is not a function`;
  `contains: null` / `5` → `replaceAll is not a function`; `$sql: 'x'` →
  `build is not a function`; `orderBy: { posts: 'asc' }` (a relation given a
  direction) → a property read on undefined; a scalar written to a list column →
  the same; a plain object written to a text column is stored as
  `[object Object]`. `_sum` on a text column and `_avg` on a boolean surface as
  raw `42883`; `having` / `orderBy` naming a column outside `by` as `42803`;
  `orderBy: { _count: 'asc' }` reports `unknown column user.0`.
- **Where:** `src/client/where.ts:57` / `:98` / `:171` / `:184` / `:738`,
  `src/client/compile.ts:815`, `src/client/payload.ts:33`,
  `src/client/agg.ts:120-400`.
- **Fix:** an `expect(family, value, at)` in the operator compiler and in
  `writeValue`, and a family check per aggregate. Class-42 errors pass through
  by design (`specs/errors.md` non-goals); the point is not to emit them.

### B70 — `createClient` reads its options and the artifact before checking either (landed 2026-09-20)

- **What a user hits:** `createClient()` and `createClient({ connection })`
  crash on a property read; an artifact missing `models`, `enums`, a model's
  `columns` or a column's `decode` crashes in `buildSchema`; an artifact whose
  `decode` is nonsense, whose `primaryKey` names a column that does not exist,
  or which maps two models to one table builds happily.
  `connection: { primary }` with no `replicas` crashes; `cache: true`,
  `subscribe: { throttle: -1 | 'x' }` and `onQuery: 'x'` are accepted, and the
  live path then runs with a negative timer.
- **Where:** `src/client/mod.ts:232-320`, `src/client/schema.ts:180-230`,
  `src/client/relay.ts:104`, `src/client/read-cache.ts:115`.
- **Fix:** `validateClientOptions` before anything is read, plus a shape pass in
  `buildSchema` — the artifact is generated, but it is also hand-edited, copied
  between projects and version-skewed.
- **Landed:** `src/client/options.ts` — the options are a plain object,
  `connection` and `metadata` are required, every key set is closed at every
  depth with a did-you-mean, and each member carries the container its key
  means. `buildSchema` gained the artifact's shape: the members the client reads
  are there and are their kind, every member that names a column names a
  declared one, every `decode` is a family this library knows
  (`decode.ts#isDecodeFamily`), and each `schema.table` is claimed by one model.
- **The owner of a value keeps its rule.** The step closes key sets and checks
  containers; it does not re-judge anything another validator already owns — the
  slot name is still the fork's regex, the relay's URLs still
  `validateRelayOptions`'s, `cache.statements` still `buildCache`'s,
  `cache.reads`'s values still `resolveReadCache`'s (it resolves them against
  model keys this step has not seen), and a relation's target, a discriminator's
  map, an enum reference and an i18n column keep the referential messages that
  name what does not resolve. That is what keeps every one of those messages
  reachable — the B71 lesson, applied on purpose this time rather than
  discovered.
- **One branch did go dead, and is marked.** `where.ts#rosterFor`'s "no
  operators for decode family" was the only thing that ever noticed a bogus
  `decode`, and only if you filtered on that column; a plain read decoded it as
  text and said nothing. With the family checked at intake and `json` routed
  before the lookup, the throw cannot be reached — it is a
  `deno-coverage-ignore` range that keeps the failure loud if a family is ever
  added without a roster. The e2e case that used to pin it now pins the refusal
  at `createClient` (`tests/integration/read_test.ts`).
- **Measured, once per client:** the options walk is **3 µs**; the artifact pass
  takes `buildSchema` from **0.77 ms to 1.57 ms at 200 tables / 2,400 columns**,
  and from 49 µs to 123 µs at ten tables. Both are construction costs a client
  pays once, against a 636 KB artifact import that costs 140 ms (B76).
- **Also found in the gate:** the workerd smoke fixture
  (`tests/workers/worker.ts`) had never carried `uniques` or `replicaIdentity`,
  both non-optional on `ModelMeta` — it is the one file the root `deno check`
  cannot see, so the type never said so and nothing read them. `connection` had
  no shape at all either: `connection: 5` died reading `options` off a number,
  and `{ primary }` with no `replicas` died in `replicas.map`. Requiring both
  members of the object form made `isReplicaConnection`'s
  `'primary' in connection` redundant, so it is now the `typeof` alone.

### B71 — `generate` emits an artifact for an entry file that does not type-check (landed 2026-09-20)

- **What a user hits:** `generate` builds a `ts.Program` and reads no
  diagnostics, so an entry with a syntax error, or an incompatible override
  `deno check` rejects with TS2430, produces an artifact and exit 0. Worse, the
  artifact takes the override: dropping `Unique` empties `uniques` while the
  database constraint remains, and dropping `PKey` empties `primaryKey` — which
  disables cursor pagination and every unique-selector check. Separately,
  `DeletedAt` is accepted on a non-timestamp or NOT NULL column (every row then
  reads as deleted) and `Version` on a nullable one, where the `UpdatedAt` check
  beside them refuses both. `--classes` aimed at the entry or base file
  overwrites it and reports success; `--metadata x.json` writes a TS module.
- **Where:** `src/cli/extract.ts:36-49` and `:190-215`,
  `src/cli/generate.ts:99-118`.
- **Fix:** fail on the program's syntactic and semantic diagnostics, reporting
  the first with file:line; the two tag rules beside the `UpdatedAt` one; and
  refuse an output path that is the entry, the base, or a `.json` artifact.
- **Contract:** `specs/cli.md` — "incompatible overrides fail".
- **Landed:** parse errors before extraction, semantic diagnostics for the entry
  and the base after it, both before anything is written; the first is rendered
  in tsc's own `file(line,col): error TSxxxx` form with a count of the rest.
  `DeletedAt` now needs a nullable timestamp column and `Version` a NOT NULL
  integer one. `--metadata` / `--classes` refuse the entry file, the base file,
  each other, and any path that is not a `.ts` module.
- **The order is the design.** Semantic diagnostics run _after_ extraction, so
  the extractor's own messages — which name the model, the property and the rule
  — still win wherever it has something to say, and the compiler speaks only for
  what it alone knows. Running them before extraction instead turned nine of the
  error-matrix fixtures into TS2344/TS2430 reports: cosmo's "reverse relation
  'Nope' not found on 'post'" would have become "Type '\"Nope\"' does not
  satisfy the constraint 'RelationKey<Post>'". An entry file that does not
  type-check is exactly the file those messages are for, so they are worth
  keeping in front.
- **Scope is per file, and measured.** Semantics are asked of the entry and the
  base only. Inside the command — where extraction has already warmed the
  checker — that costs **0.12 s of `generate`'s 1.5 s on examples/blog**; asking
  for the whole program instead measured **1.0 s against 0.71 s** on a project
  that imports cosmo as TypeScript source, and every extra millisecond went on
  re-checking cosmo's own files, which a user cannot fix from here.
- **Also found:** `DeletedAt` on a non-timestamp or NOT NULL column and an entry
  that drops a tag are all TS2430 — the compiler would catch them if anyone ran
  it. Both extractor rules are kept anyway, for the same reason `UpdatedAt`'s
  was: the file this command is handed is often one nobody has checked, and the
  domain message is the better one. The discriminator half of the sweep turned
  out differently — see B81.

### B81 — a discriminator cannot be added to a relation `pull` emitted (landed 2026-09-23)

- **What a user hits:** single-table inheritance over a real foreign key —
  `posts.author_id` pointing at a `users` table that holds `Admin` and `Member`
  rows, told apart by `posts.kind` — cannot be declared. It would mean
  redeclaring the pulled
  `Author: BelongsTo<UsersBase, 'id', 'Posts', PostsBase, 'authorId'>` as
  `BelongsTo<Admin | Member, …, 'kind', { admin: Admin; member: Member }>`, and
  that override is **TS2430**: `BelongsTo`'s two discriminator slots default to
  `never`, and nothing but `never` is assignable to `never`. Every other
  override works — the tag's remaining slots are covariant, so retargeting at
  the entry models (the escape hatch `specs/cli.md` documents) type-checks.
- **Where:** `src/types/core.ts` `BelongsToTag` / `BelongsTo`
  (`specs/polymorphic-relations.md` "Tag and tagger"). The `never` default is
  deliberate: `[DiscMap] extends [never]` in `results.ts` is how the read path
  decides not to narrow.
- **Found by:** B71. `extract.ts#extractRelation` had a branch that read a
  discriminator off a **cache-derived** relation; the diagnostics gate made it
  unreachable and it was removed. A polymorphic FK has no constraint, so `pull`
  never emits one and the realistic declaration is authored whole — which is
  what `tests/integration/roundtrip_test.ts` exercises.
- **Landed:** the pair rides in one slot declared as a **method** —
  `__belongsToDisc(key: DiscKey, map: DiscMap): void` — and the entry-file
  override type-checks. `extract.ts#discriminatorOf` reads the pair off that
  method's two parameters instead of two properties.
- **A method, not the filed `(key, map) => void`.** The candidate fix was a
  contravariant property, and it does fix the filed case — but it broke the
  opposite override, which the suite already pins: `LinkFixed`
  (`tests/models.split.ts`) NARROWS an already-discriminated base's map from
  `*Base` targets to the entry models (`{ Left: LeftBase }` → `{ Left: Left }`),
  the escape hatch for an unresolvable relation target. Contravariance trades
  one override for the other; both have to type-check, so the slot has to be
  **bivariant**, and a method's parameters are the one position TypeScript still
  compares that way even under `strictFunctionTypes`. Probed both shapes before
  touching the sources.
- **Bivariance costs nothing here.** A rename is still rejected — two concrete
  keys (`'kind'` vs `'other'`) are assignable in neither direction, pinned. An
  override that _drops_ the pair is accepted, but always was: `never` extends
  anything, so the property form allowed it too; the read path then just doesn't
  narrow, which is the honest answer. And the wildcards are untouched —
  bivariantly both `unknown` and `never` match any concrete tag, so the five
  other params' `unknown` convention still holds and no pattern site changed.
  (Under contravariance `unknown` would have matched nothing, and
  `results.ts#DiscriminatedRelationKey` would have needed a `never` instead.)
- **Cost:** none measurable. `deno task bench:types` is unchanged on all five
  ceilings, which is expected — the tag gains a method type and loses a
  property, and every pattern site kept its arity.

### B72 — config and CLI message gaps (landed 2026-09-21)

- A misspelled `cosmo.json` key is silently ignored: `model` for `models` makes
  `pull` print to stdout and write nothing, exit 0; `metadat` is never named.
  Every _known_ key is type-checked; nothing looks at the rest.
- A publication name is never checked against the identifier rule, and the fork
  interpolates it into `START_REPLICATION`, so a name with a space or a quote
  breaks or rewrites the command.
- `$transaction`'s `isolationLevel` is interpolated into `BEGIN` unchecked
  (`'bogus'` → raw `42601`; a string with a semicolon reaches the server
  verbatim); `retry`, `readOnly` and the callback are not checked either.
- `pull --schema nope` reports `0 models`, exit 0. A stray positional and a
  repeated single-value flag are last-wins in silence. Connection failures wear
  the class name (`cosmo: PostgresError: …`), and a `mysql://` URL reports a DNS
  failure instead of the scheme. `client.nope.findMany` is a `TypeError` where a
  proxy could name the model.
- **Landed, `$transaction`:** the options are read before a connection is
  reserved — a plain object with a closed key set, and every member that becomes
  SQL checked by the function that writes it (`beginOptions`,
  `timeoutStatements`, `retryPlan`). **The semicolon was a working injection on
  the manual form**, not just a value that reached the server: that form sends
  `BEGIN` through `unsafe()` with no parameters, which postgres.js runs over the
  simple protocol, and `isolationLevel: 'serializable; drop table t; commit'`
  dropped the table (probed). The callback and batch forms went through the
  driver's `begin`, which strips all but letters. Also refused now:
  `readOnly:
  'yes'` (was not read only), `deferrable` off its one combination
  (Postgres ignored it), a signal that is not one, `retry: false` (**retried
  three times**), `retry: { attemps }` (retried three), a non-function `on`, and
  a first argument that is not a callback, an array or an options object —
  `$transaction(5)` and the options-first `$transaction(options, fn)` both
  opened a manual transaction and never ran `fn`. `$savepoint` takes a non-empty
  string.
- **Landed, the publication:** lowercase letters, digits and underscores, 1–63
  characters — the fork's slot-name rule — checked at `createClient` (the option
  and the artifact's member), in `cosmo.json` and on `--publication`. Worse than
  filed: `MyPub` passed every check (subscription-setup creates it quoted, the
  client's catalog check binds it) and then **streamed nothing** — the stream
  reads the name unquoted and folded it to `mypub`, and the fork reconnected in
  a loop while the subscription sat on its first result with no `error` event.
  `a,b` was read as two publications. Probed on PG 16.
- **Landed, the CLI:** `cosmo.json` key sets closed at every depth with a
  did-you-mean; each command refuses the flags it does not read (`--url` and
  `--config` are everyone's) — `migrate --check` **applied every pending file**,
  `pull --dry-run` wrote; a single-value flag given twice, and a positional a
  command does not take, are refused; `subscription-setup` refuses `--drop-slot`
  beside an action and `--narrow` beside `--all-tables`; the URL must be a
  `postgres://`/`postgresql://` URL and not empty (an empty one connected as the
  OS user), named by source and never echoed; database and network failures read
  as `cosmo <cmd>: [cannot connect to the database: ]<message> (<code>)`;
  `pull --schema` must name a user schema the database has, and an empty pull
  says so on stderr.
- **Found on the way, and fixed with it:** the introspection queries excluded
  `NOT LIKE 'pg_%'`, whose `_` is a wildcard, so a user schema named `pgboss`
  was never pulled (it is `left(nspname, 3) <> 'pg_'` now); `pull --base` with
  no `.ts` wrote the cache over the base, and a base equal to the entry file
  overwrote the user's models; the manual form's failed `SET LOCAL` handed the
  connection back **inside an aborted transaction**, so every later query on it
  answered `25P02` (it rolls back first now); and `createClient` repeated a
  connection string — password included — in two of B70's messages.
- **Decided against:** a proxy naming an unknown model. Code the client is
  handed to probes it for optional members — Fastify's `decorate` reads
  `.getter`/`.setter` off the value (checked against fastify@5's source), a
  thenable check `.then`, CJS interop `__esModule` — so a get trap that throws
  crashes them, and one that throws only on a near miss crashes them depending
  on the schema's model names. The typed client rejects `client.nope` at compile
  time. Recorded in `specs/errors.md` Decisions.

### B73 — `LangLive` walks the whole-schema relation closure even when nothing is translated (landed 2026-09-20, `f81422f`; the translated half moved to B74)

- **What a user hit:** the first query on any model paid a type-level walk of
  every model's adjacency, whether anything was translated or not. On
  `bench/types.ts`'s hub-shaped schema with nothing translated, the first query
  cost **38K / 346K instantiations at 50 / 200 tables**, and a four-query
  consumer 1.04M at 200.
- **Where:** `src/types/client.ts` `Closure`. Its first round forces `Adjacent`
  for every key, and each `Adjacent` is an O(N) `RegisteredKey` scan, so the
  round is O(N²) even when `Live` starts empty and the answer — `never` — is
  known before it begins. The doc comment claimed "N adjacency lookups"; each
  lookup is O(N).
- **Landed:** `Closure` answers `never` for an empty start before the first
  round. The first query goes **346K → 34K** at 200 tables (−90 %), the
  four-query consumer **1.04M → 0.73M** (−30 %), free for every schema without a
  translation table, and the doc comment states the real cost. The behaviour was
  already pinned — `noI18nClient` in `tests/type-tests.ts` is the empty-start
  path, the rest of the B9 block the others — and the cost is now pinned by
  `bench/types.ts` "first query", the probe this item asked for.
- **Not built:** the reversed expansion (test each key against the live models'
  `withRelations`, O(N × |Live|) per round) — probed 2.8× cheaper per round but
  2.4× worse at the fixed point.
- **Moved to B74:** a schema with a translated model still runs the closure, and
  it is still quadratic — **360K / 1.27M / 4.78M at 200 / 400 / 800 tables** for
  the first query. The 800 figure is 4 % under the 5M cap where TS2589 fires,
  and that consumer takes 64 s to check. `Adjacent` is the same structural scan
  as `Registered`, so B74's nominal index is the fix for both.

### B74 — relation retargeting is an O(N) structural scan per distinct target (landed 2026-09-20)

- **What a user hits:** every query's marginal cost grows with the schema even
  when the query touches one small model — **5.4K → 18.2K instantiations per
  `findMany` at 50 → 200**, about **100 instantiations per registered model per
  relation target**. A 40-query module cold-checks in 9.3 s at 200 against 5.4 s
  at 50.
- **Where:** `src/types/client.ts` `RegisteredKey` / `Registered` / `Retarget` —
  a structural compare of every registered model against the relation's `*Base`
  target, cached per distinct target but paid once per target per program.
- **Fix:** make the match nominal. `pull` knows the table identity, so emit a
  brand on each base and let `Registered` read a reverse index computed once per
  registry — O(1) per relation, with the structural scan kept as the fallback
  for hand-written models. Medium effort; it changes every emitted base file.
- **Head-room — corrected 2026-09-20: this is a cap risk.** Linear holds per
  relation target, but a model with N relations has N distinct targets, so
  including the hub of a hub-shaped schema is N scans of N: **23K / 301K / 1.16M
  / 4.56M at 50 / 200 / 400 / 800 tables** (`bench/types.ts` "include the hub"),
  9 % under the 5M cap at 800. B73's translated half is the same scan, in
  `Adjacent`: 360K / 1.27M / 4.78M for the first query of a schema with one
  translated model. The nominal index fixes both.
- **What landed.** `pull` writes the table into every base as a **call
  signature** — `(table: never): 'public.posts'` — and `RegisteredKey` reads it
  through `TableIndex`, a table → key map built once per registry. A property
  would have been a column: `ScalarKey`/`RelationKey` split a model's keys by
  value type and `Select`/`WhereCondition` map over raw `keyof`, so it would
  have surfaced as selectable in every nested model. `keyof`, `Pick`, `Omit` and
  mapped types all drop call signatures, and `getProperties()` — what
  `generate`'s extractor walks — does not see it either, measured against the TS
  API and confirmed end to end by `generate --check` staying green on both
  examples with their metadata artifacts unchanged. A target with no brand still
  resolves by the structural scan, so hand-written models and bases pulled
  before this keep working; `tests/models.ts` and `TieModels` are left unbranded
  on purpose to hold that path.
- **Measured (`bench/types.ts`).** Including the hub goes **23K / 301K / 1.16M /
  4.56M → 7.9K / 29.9K / 59.3K / 118.1K** at 50 / 200 / 400 / 800 tables:
  quadratic to linear, **39× at 800**, and a whole 800-table consumer's first
  query now costs 1.09M against the 5M cap where the include alone used to cost
  4.56M. The first query drops 34K → 10.6K at 200, and the translated first
  query — B73's half, the closure in `Adjacent` — **360K / 1.27M → 95.6K /
  185.1K** at 200 / 400, linear where it was quadratic. `createClient` is
  untouched at 150.9K, as expected: it never retargets.
- **The lookup's spelling is the whole cost**, and two obvious ones are worse
  than no index at all. On the 200-table translated first query:
  `TableIndex<M>[Id & keyof TableIndex<M>]` costs **1.06M** and
  `Id extends keyof TableIndex<M> ? TableIndex<M>[Id] : never` costs **2.03M**,
  against 360K before the change — both walk the whole key union on every
  lookup, which is the O(N) the index exists to remove.
  `TableIndex<M> extends Record<Id, infer K> ? K : never` is one property lookup
  and costs **95.6K**. Worth remembering wherever a type indexes a generated
  map: keeping an indexed access total is not free.
- **Two things the build corrected.** The brand cannot be written
  `(table: never) => infer Id extends string ? …`: a function type's return
  swallows the conditional's own `?`, so it must be spelled in braces,
  `{ (table: never): infer Id extends string }`. And the tie rule shifts —
  models on **different** tables no longer tie just because one is structurally
  assignable to the other's base (that superset case is gone), while two models
  registered on **one** table still tie and still keep the declared target. Both
  are pinned in `tests/type-tests.ts` against `tests/models.split.ts`, which now
  carries brands the way a pulled file does.

### B75 — the `createClient<Models>({…})` call costs ~1.4K instantiations per model (closed 2026-09-20 without a change, `5e16d98`)

- **What was filed:** 87K → 274K instantiations at 50 → 200 tables, ~1.0 s of an
  8.9 s check, blamed on `ModelsCombined`, `CustomConfig` and `ScalarsOption`,
  with a fix that deferred both per-model surfaces behind a
  `[CustomModels<M>] extends [never]` test.
- **What `bench/types.ts` measured:** the call adds **45K / 151K / 292K / 573K
  at 50 / 200 / 400 / 800 tables** — linear, ~720 per table, ~0.3 s of check
  time at 200 — and it is exactly two things: the registry checked against
  `ModelsCombined` (+47K at 200; every `Client<Models>` pays that too) and
  `ScalarsOption` (+104K). **`CustomConfig` is never evaluated**: `custom` is
  optional and absent from the call, so nothing asks for it.
- **Why closed:** the guard cannot skip the scan — deciding that no model needs
  a surface _is_ the scan — and on a realistic schema it would not fire anyway:
  two tables in three of the fixture carry an `Opaque` column, like the original
  200-table probe's 139. Cheapening the per-column test was probed too: asking
  `extends OpaqueTag` directly instead of unwrapping each column saves 12K of
  `ScalarsOption`'s 104K (1.6 % of a four-query consumer), not worth trading the
  codebase's unwrap idiom for a reliance on every wrapper being an intersection.
  What is left is linear, paid once per program, and far from the cap;
  `bench/types.ts` "createClient" holds it under a ceiling.

### B76 — the metadata artifact is a 636 KB TypeScript module parsed on every process start (landed 2026-09-22)

- **What a user hits:** importing `cosmo.metadata.ts` at 200 tables costs
  **142–150 ms on Deno cold, 134 ms on Node's strip-types path, against 3.6 ms
  to `JSON.parse` the same value** — 40× the cost of the data and 20× the whole
  of `createClient` (7 ms). It is the dominant cold-start cost of a client,
  which matters where cosmo already runs (workerd) and on every CLI command that
  loads the artifact. It also costs each consumer type-check 0.26 s / 61K
  instantiations for `as const satisfies CosmoMetadata` over 25,638 lines.
- **Where:** `src/cli/generate.ts#renderMetadataModule`.
- **Fix:** emit a `.json` artifact plus a thin `.ts` that imports it with a type
  attribute and re-exports `Models` — parsed natively on Node, Deno, Bun and
  workerd, and the checker never walks the value (the `satisfies` moves into
  `generate`, which already holds a `CosmoMetadata`). Less invasive: compact
  rendering, which roughly halves the bytes and keeps the transpile.
- **Landed as filed:** `generate` writes `cosmo.metadata.json` beside
  `cosmo.metadata.ts`, and the module is four statements — the type import, the
  JSON import with `with { type: 'json' }`,
  `export const metadata = data as
  unknown as CosmoMetadata`, and the `Models`
  re-export. User code imports the same module it always did. **Re-measured on a
  fresh 200-table schema** (~3,000 columns, 298 FKs, pulled and generated for
  real; the literal was 703 KB): the import went from **128–180 → 8–10 ms on
  Deno cold**, from 122–127 → 50–55 ms on Node — of which ~48 ms is Node loading
  _any_ first `.ts` file, so the artifact's own share went from ~75 to ~5 ms —
  and from 34 → 4–9 ms on Bun. The value is the same: identical `sourceHash`,
  and `JSON.stringify` of old and new equal, on that schema and on both
  examples.
- **The type-check half was smaller than filed.** `as const satisfies` costs
  ~100 instantiations (88,291 → 88,189 on a module that imports only the
  artifact), not 61K; what it costs is check time, **0.2–0.3 s** in `tsc` and in
  `deno check`, and that is what the cast removes. The cast is `as unknown as`
  because the JSON's inferred type (`kind: string`, `pairs: string[][]`) is not
  comparable to `CosmoMetadata` in either direction.
- **Decided: the JSON is in `deno fmt`'s layout, not compact.** Compact is 421
  KB against 749 KB, and `deno fmt` — which CI runs over `examples/`, and which
  a Deno project runs over its own tree — expands it straight back to 746 KB, so
  a compact artifact would be a diff on every format and a `generate --check`
  that never passes. `src/cli/json.ts` renders dprint's own layout (objects one
  member per line; an array inline while its line, comma included, fits in 80
  columns — probed at 80/81), which `deno fmt` leaves byte-identical. The whole
  gain was always the parse, not the bytes: `JSON.parse` takes 3.2 ms compact
  and 3.6 ms pretty.
- **What it asks of a consumer:** `tsc` accepts the import attribute under
  `module: nodenext`/`node18`/`node20`, `esnext` + bundler resolution, or
  `preserve`, all of which imply `resolveJsonModule`; `es2022` and older refuse
  it (TS2823, probed). Both examples' `NodeNext` configs pass unchanged.
- **Also:** `--check` diffs the module, the data and the classes and names the
  first that differs (a schema change moves only the data); ad-hoc `generate`
  prints the data rather than a module that would import a missing file; a
  `--metadata` whose data file would be the introspection cache
  (`models.base.meta.ts` beside `models.base.ts`) is refused before anything is
  read; the workerd smoke worker now loads its fixture as a JSON module through
  wrangler's bundle, so that half of "every runtime" is a CI job, not a claim.
  `loadMetadata` needed nothing: `seed` and `subscription-setup` import the
  module, which works for either form, and ran on Node, Deno and Bun against
  `examples/tasks`.

### B77 — the introspection cache is 4.5× the base file it describes (landed 2026-09-22)

- **What a user hits:** `models.base.meta.json` is **747 KB at 200 tables** (177
  → 366 → 747, linear) beside a 166 KB base file, pretty-printed and committed
  by consumers. Read once by `generate`, so the cost is repository bytes and
  diff noise rather than time.
- **Where:** the `JSON.stringify(…, null, 2)` in `src/cli/pull.ts`.
- **Fix:** compact, or one line per model.
- **Both filed fixes lose to `deno fmt`**, for the reason B76 gives: it expands
  a compact or one-line-per-model file to 755 KB, and a diff whose unit is a
  whole model line (or the whole file) is worse noise than the one it replaced.
  Chosen with the user instead: the same fmt-stable layout as B76's data, and a
  **smaller content**. A column carries `nullable`, `auto` and `generated`, and
  nearly all of them are `false`; `cacheVersion: 2` writes a flag only when it
  is true. On the 200-table schema: **804 KB → 577 KB** (−28 %; the layout alone
  is −6 %), 5.2× → 3.7× the 156 KB base file.
- **Compatible both ways that matter:** `generate` still reads a version-1 cache
  and restores absent flags as `false` on parse (`src/cli/cache.ts#parseCache`),
  so no reader changed; an older CLI refuses version 2 with its "re-run
  `cosmo
  pull`" message instead of reading absent flags as `undefined`. The
  writer and reader sit together in `cache.ts` now (`renderCache` /
  `parseCache`), where the format is.

### B78 — an opt-in schema verification at connect (landed 2026-09-22)

Named by B62 and left unbuilt: `createClient({ verifySchema: true })` runs one
query for the artifact's tables at connect and raises drift early. It is the
answer to the deployment-ordering question every user asks — "what happens if
the app starts against a database the artifact does not match" — and the answer
was "the first query that touches the changed column".

**Landed as two surfaces, and neither is the filed error class.**

- **`client.$verify()`** — the check on demand, always present, always a fresh
  read: what a boot sequence awaits and what a readiness probe calls. The filing
  had only the option, which cannot answer at boot, because `createClient` is
  synchronous and a client that does no query until traffic arrives learns
  nothing until then.
- **`createClient({ verifySchema: true })`** — the same check once at
  `createClient`, with every statement of the client waiting on it
  (`execute.ts#runStatement` and the cursor walk, the one place a cosmo
  statement is awaited). **Off by default, no environment sniffing**:
  `src/client` reads no runtime API by design (CLAUDE.md keeps them in
  `src/runtime/`) and workerd has no ambient environment to read, so the
  "default on outside production" half of the open question is answered no.
- **`SchemaMismatchError`, not `SchemaDriftError`** (the user's call, put to
  them because it is public surface). `SchemaDriftError extends DatabaseError`,
  whose `code` and `cause: Error` are both required — and this check compares
  the catalog to the artifact, so there is no SQLSTATE and no driver error to
  carry. Reusing it meant inventing both, or widening `DatabaseError.cause` to
  optional for every mapped error. The new class follows the rule
  `NotFoundError` and `VersionConflictError` already state — no statement
  failed, so it is a `CosmoError` — and carries `differences`, every way the two
  disagree, the way `ValidationError` carries every issue.

**`pg_catalog`, not the filed `information_schema.columns`** — both probed:
`information_schema.columns` reports no materialized-view columns at all (cosmo
has that model kind, so each one would read as a dropped relation), and it shows
only the columns the connecting role has privileges on (a least-privilege role
saw one of two, so its own columns would read as dropped). `pg_attribute`
answers for every relkind, needs no privileges, and is what `pull` read through
the same `format_type()`.

**It compares existence and column type, not nullability.** A generated
`TsVector` column is recorded non-null by `extract.ts` whatever the catalog says
— and the catalog says nullable for every generated column not declared
`NOT NULL` (probed) — so comparing nullability would report a difference on
every schema with a full-text column. Type comparison earns its place: an
`ALTER COLUMN … TYPE` is exactly the drift no 42703 ever raises, and the one B61
showed decodes silently wrong. Its one soft spot is that `format_type()`
qualifies a name the session's `search_path` does not reach, so a qualifier on
either side is compared away.

**A check that could not be made is not drift**: an unreachable database opens
the gate rather than poisoning the client with a boot-time blip for its whole
life; the statement behind it meets the same failure and reports it as its own.
Contract: `specs/metadata.md` "Schema verification"; classes: `specs/errors.md`;
guide: `docs/errors.md` "Asking first, instead of finding out", cross-referenced
from `docs/migrations.md` CI.

### B79 — the fork reports the wrong error when a retry fails (landed 2026-09-19, fork `52ef1bd`/v3.8.3 + `2b2d4ca`)

From B63: `../postgres/src/connection.js:541` answered a failed retry with
`query.retried`, the error that _triggered_ the retry, so a `0A000` plan-cache
retry that then failed on a real `22001` reported the `0A000`. The retry's own
error now surfaces with the trigger as `cause`.

It does not stop at the fork. Inside a transaction the retry is exactly what
fails — the server aborted the block first — so cosmo's own `staleCachedPlan()`
saw the condition move from the top-level error to `cause`, and B63's retry
would have gone quiet had the pin been bumped without it. The predicate reads
both spellings and both are pinned; `specs/transactions.md` "Retry" says so.

### B80 — `OrderByGroupBy` is not restricted to the `by` columns (landed 2026-09-20, `e88c665`)

- **What a user hits:**
  `groupBy({ by: ['authorId'], orderBy: { title: 'asc' } })` type-checks.
  `Having<Model, By>` is `Pick<WhereCondition<Model>, By>` plus a `never` for
  every other scalar, so HAVING is covered; `OrderByGroupBy<Model>` takes no
  `By` at all and is the plain `OrderByScalar<Model>`.
- **Where:** `src/types/inputs.ts:528`, used at `src/types/query.ts:268` — where
  `By` is already in scope, so it is a parameter away.
- **Fix:** `OrderByGroupBy<Model, By>` over `Pick<Model, By>` for the scalar
  half, leaving the aggregate blocks as they are. Needs the probe → fix → pin
  loop and a `@ts-expect-error` pin in `tests/type-tests.ts`.
- Found while closing B69, which put the runtime half in
  (`src/client/agg.ts#groupedOnly`): the compiler now refuses an ungrouped
  column in either clause, so this is the type layer catching up with the
  runtime, not an unguarded hole.
- **Landed:** `OrderByGroupBy<Model, By>` picks the scalar half to `By` and
  blocks every other scalar; `GroupByQuery` passes its `By`, and the client
  re-checks `orderBy` against the query's actual `by` beside `having`. **The
  block is a marker type, not `never`** — probed: while the client infers Q, a
  key of the block reads its property type, and under `never` the `'asc'`
  literal widens to `string`, the candidate fails Q's constraint, Q falls back
  to it (every column grouped) and the check passes anything. `having` survives
  `never` because its values are operator objects. Pinned in
  `tests/type-tests.ts` both ways, each pin checked against the regression it
  guards; `docs/errors.md` had named this as the one case the types miss, and
  its snippet now carries the `@ts-expect-error`.

## Schema-shape sweep (assessment 2026-09-17; all eight landed the same day)

The fourth lens, after specs-vs-Prisma/Drizzle, benchmarks and the dogfood:
**hand Postgres shapes the e2e fixture does not carry to `pull`, `generate` and
the client, and read what comes out.** B49 was found that way by accident — a
re-pull of a real database — so the vein was worth working deliberately. Five
scratch databases, ~25 shapes, everything legal SQL.

What held, and is now known to hold: partial (`WHERE`) and expression unique
indexes are excluded from `Unique` tags, so a soft-delete unique never claims to
address one row; a nullable unique column is `Unique<Nullable<T>>` on read but
`NonNullable` in `UniqueWhere`, so `findOne({ where: { email: null } })` is
rejected (`isNull` is the filter, by design); reserved words survive end to end
(a table named `order` with columns `select` / `from` / `group` reads, writes,
joins, aggregates and groups); mixed-case database columns (`"firstName"`) and
an enum label carrying a quote (`o'brien`) round-trip; composite types, `money`
and `citext[]` pass through as `Opaque`; model-name and column-name collisions
(`foo_bar` + `"fooBar"`) are already deduped; a domain over an array maps
through its base type.

Eight things did not, and **all eight landed 2026-09-17**, in the order below
(judged value, highest first). The regression pins are
`tests/unit/
proto_keys_test.ts`, `tests/unit/naming_test.ts`, the `Generated`
block at the end of `tests/type-tests.ts`, and
`tests/integration/shapes_test.ts` — one scratch database carrying every shape,
driven pull → check → generate → client. `plans/implementation-state.md` has
what the builds settled.

### B50 — a query key that is an `Object.prototype` member escaped every guard (landed 2026-09-17)

Reachable on **any** model, no odd schema required. `meta.relations[prop]` /
`meta.columns[prop]` / `schema.models[key]` were plain-object lookups, so a key
like `toString`, `constructor`, `valueOf` or `hasOwnProperty` read as a hit off
`Object.prototype` — the compiler took the relation branch, `relation.target`
was `undefined`, and `schema.models[undefined].meta` threw. Measured on an
ordinary model:

```
findMany({ select: { toString: true } })   TypeError: Cannot read properties of
findMany({ where: { hasOwnProperty: 'x' } })   undefined (reading 'meta')
findMany({ orderBy: { toString: 'asc' } })     (same)
update({ data: { toString: 'x' } })            TypeError: … (reading 'map')
create({ data: { toString: 'x' } })            accepted, key silently dropped
findMany({ select: { nope: true } })           CosmoError: unknown column user.nope
```

The last line is the behaviour every unknown key gets now. Fixed at intake,
where the artifact is read once, rather than at the ~12 call sites:
`src/client/schema.ts` rebuilds each model's `columns` and `relations` (and a
polymorphic discriminator's `map`, which row data indexes) prototype-less, and
the `models` record with them. The CLI needed the same treatment — the docs side
channel (`extract.ts`) and the introspection cache (`generate.ts`, through a
`JSON.parse` reviver), both keyed by names the database chose.

Two things the fix uncovered, both now covered: `include` pushed **every** key
through as a relation, so any unknown key there (a typo, or a column) reached
the relation builder as `undefined` — there is a `relationOf` beside `columnOf`
now, and the message is `unknown relation post.title`; and a column actually
named `constructor` broke `--classes`, because a class may not declare a field
of that name (the computed form, `declare ['constructor']`, is what TypeScript
accepts).

### B51 — the emitter never checked that a name is a TS identifier (landed 2026-09-17)

`pull` reported success and wrote a file that does not parse. One column was
enough to take the whole base file with it, every model in it, and the
consumer's only recourse was renaming the database column.

```ts
export interface DevicesBase {
  2faEnabled: Auto<boolean>;        // "2fa_enabled"  → SyntaxError
  order#: Nullable<Numeric<number>>; // "order#"
  we"ird: Nullable<string>;          // "we""ird"
}
export interface 2023ArchiveBase { … } // table "2023_archive"
```

`naming.ts` now owns the rule, and every emitter goes through it: a **property**
position quotes (`'2faEnabled'`, `'order#'`, `'we"ird'` — single quotes, which
`deno fmt` keeps under this repo's config), a **type** position sanitizes
(`_2023ArchiveBase`), and a **class field** takes the computed form for the one
name a class refuses. Emitted names also dodge the names their own file imports:
an enum alias dodges the type layer's (`Json` → `JsonEnum`), an entry name the
scaffold's (`ModelEntry` → `ModelEntry_`). A column whose camelCase is empty
(`"_"`) keeps its own spelling instead — `''` is a legal TS key but
`select "_" as ""` is a syntax error, which the round-trip test found.

### B52 — a stored generated column was writable in the type layer (landed 2026-09-17)

`total numeric GENERATED ALWAYS AS (quantity * unit_price) STORED` emitted
`Auto<Nullable<Decimal>>` — `Auto` means "defaulted, optional on create", not
"never writable" — so both of these compiled and neither could ever succeed:

```
create({ data: { quantity: 2, unitPrice: '3.00', total: '99.00' } })
  → 428C9 cannot insert a non-DEFAULT value into column "total"
update({ where: { id: 1 }, data: { total: '99.00' } })
  → 428C9 column "total" can only be updated to DEFAULT
```

`Generated<Type>` is the tag (`specs/generated-columns.md`,
`docs/generated-columns.md`): emitted by `pull` for `attgenerated <> ''`,
dropped from `CreatePayload` and `UpdatePayload` — the `Auto` half included,
which is how `UpdatedAt` / `Version` already keep out — and refused by the
mutation compiler with the column's name for untyped callers. An entry may also
declare it on a trigger-maintained column, and `generate` records that: the tag
counts beside the catalog, like `Auto` does. `examples/blog` carries one now
(`comments.body_length`), which is what the guide's snippets run against.

### B53 — through relations missed the commonest join table (landed 2026-09-17)

A join table with a surrogate key got no `HasManyThrough` at either end:

```sql
CREATE TABLE post_tags (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  post_id integer NOT NULL REFERENCES posts(id),
  tag_id  integer NOT NULL REFERENCES tags(id),
  UNIQUE (post_id, tag_id)
);
```

`Posts` got `PostTags` and nothing else — no `TagsViaPostTags`. The detector
required every primary-key column to be an FK column, which the `id` fails;
`specs/cli.md` said only "two-FK tables", so the restriction was the
implementation's. A two-FK table is now a join table when its primary key **or
any one of its unique groups** covers exactly the union of the two FK column
sets — the group is in `table.uniques` already, and complete since B49.

### B54 — a belongsTo and an inverse could claim the same property (landed 2026-09-17)

Prop names were deduped twice, independently: belongsTo names per owner, inverse
names per target, with nothing comparing the two sets — so a model could be
emitted carrying one name twice. Mutual foreign keys were enough
(`users.profiles_id → profiles`, `profiles.user_id → users`):

```ts
export interface UsersBase {
  Profiles: BelongsTo<
    Nullable<ProfilesBase>,
    'id',
    'Users',
    UsersBase,
    'profilesId'
  >;
  Profiles: HasMany<ProfilesBase, 'User'>; // TS2300 Duplicate identifier
}
```

Pass 2 now treats a name the target's own belongsTo props have claimed as
contested, which takes the `Via<belongsToProp>` form it already uses for
several-FKs-one-name — `ProfilesViaUser`. Order-independent, as before.

### B55 — inheritance children vanished without a word (landed 2026-09-17)

`CREATE TABLE click_events () INHERITS (events)` was skipped by the
`NOT EXISTS (pg_inherits)` filter that exists for partition children, so the
table was simply not in the pull — no model, no warning, nothing in the cache.
`pull` now warns once per child, naming its parent, and `specs/cli.md` says why
cosmo cannot model one: a child does not inherit the parent's primary key, so
`id` is not unique across the hierarchy and no model could address one row.
(`introspectInherited` is the new query; the `partitions` list a parent carries
is restricted to real partitions at the same time.)

### B56 — derived relation names read wrong for two common shapes (landed 2026-09-17)

Both were naming, and both change what a consumer's entry file calls a relation
— `pull` re-run, one rename each:

- An FK to a natural key got a **plural name for a to-one**:
  `shipments.warehouse_code → warehouses(code)` emitted
  `Warehouses: BelongsTo<…>`, because the rule stripped only `_id` / `Id` /
  `_fk`. It now drops the referenced column's own name as a suffix
  (`warehouse_code` → `Warehouse`) and singularizes the fallback.
- A self-referencing FK named the children after the model:
  `categories.parent_id → categories` emitted `Parent` and `Categories` on one
  interface. A self relation always takes the `Via` form now —
  `CategoriesViaParent`.

Measured against the e2e fixture before committing: the two renames are the only
diff in 23 models (`Comments.Comments` → `CommentsViaParent`, and
`profiles.id → users(id)` giving `User` instead of `Users`).

### B57 — three type mappings fell back to `Opaque` where a family fits (landed 2026-09-17)

`uuid[]` is `ScalarList<string>` (the driver already hands back strings), and a
typmod spelled in words — `interval year to month`, `interval day to second(3)`,
the shape ported Oracle schemas carry — is `Interval` rather than opaque text.
Composite types and `money` stay opaque; they have no family.

Found while testing B51, fixed here: a **user type whose name shadows a
built-in** was mapped as the built-in. `CREATE TYPE json AS ENUM (…)` in
`public` is what an unqualified `json` column resolves to, and `format_type`
prints it bare, so the column decoded as JSON instead of as the enum. A public
type that shadows now wins; anywhere else `format_type` qualifies the name,
which the ordinary registry lookup catches exactly.

## Install and distribution

Closed 2026-09-12: **B5** (private-repo installs). The distribution story is
decided — cosmo stays private, so the two public options (a public repository,
an npm publish) are out, and a consumer needing git access to the repo is a
property of the distribution rather than a defect. The third option, a prebuilt
`dist/` on a release branch, was **measured and dropped**: B5's premise was
wrong. It read pnpm's git clone as a consequence of the `prepare` script ("no
codeload tarball"), but a probe against pnpm 11.5.2 shows the determinant is
public vs private, not `prepare` and not the kind of ref:

- The **private** repo on a branch with `dist/` committed and no `prepare` still
  resolved to `git+https://…` — a clone. Removing `prepare` moved nothing.
- The **public** driver fork resolved to
  `https://codeload.github.com/…/tar.gz/<sha>` — a tarball — on a tag _and_ on a
  branch ref, **despite having its own `prepare`**, which pnpm simply runs after
  extracting.

So while cosmo is private the codeload path is unreachable whatever the package
looks like: pnpm does not send credentials to that URL, and git is the only
fetch it can authenticate. A release branch would therefore buy no credential
simplification at all — only the install-time `tsc` (a cold install measured
21.2 s with the build, 9.2 s from a prebuilt branch) and one of the three
`pnpm-workspace.yaml` lines consumers add. The other two are the driver fork's,
not cosmo's: it is a git-hosted subdependency that builds on install, so
`blockExoticSubdeps: false` and `allowBuilds: postgres: true` stay regardless.
Not worth a release process that commits build output per tag and can go stale;
reopen if cold-install time ever matters. Also verified in the same probe: a
token over HTTPS (three `insteadOf` rewrites, no SSH key) installs the private
repo on a developer machine exactly as it does in CI — the credential
requirement is a token _or_ a key, not a key, and the README now says why the
clone happens.

## Feature gaps (assessment 2026-09-12, vs Prisma / Drizzle)

Second pass, after the 2026-09-05 list (B11–B21) landed in full. Found by
reading the specs' non-goals, `docs/from-prisma.md`, `src/types/query.ts` /
`inputs.ts` and the guides against what Prisma and Drizzle ship. Each item below
was checked absent in the type layer **and** absent from every spec's non-goals,
so none re-opens a decision. Checked and found present (not gaps): `distinct`,
multi-schema `pull`, compound keys, `generate --check`, `migrate --dry-run`,
defaulted columns optional on `create` (`Auto`), driver options through a
caller-supplied `Sql`. Checked and found decided: bulk and nested `upsert`,
`maxWait` / whole-transaction timeout, aggregates over relation columns,
`$connect` / health checks, `$raw` with `subscribe`.

Closed 2026-09-13 without code: **B41** (`groupBy` offset pagination) was filed
in error — the assessment read `GroupByQuery` as lacking `page` / `pageSize`,
but the type inherits both through `AggregateFields` (only `orderBy` is omitted
and re-added), `agg.ts` renders `limit` / `offset` after `having` in the plain
and the live form, and unit, e2e (`read_test` "grouped paging", the live
`groupBy` page) and type pins already cover it. The one gap was documentation:
the Prisma guide's pagination section now shows the `groupBy` page form beside
`findMany`'s.

Landed 2026-09-12: **B39** (two guides — `docs/typing.md`: the rule that
everything handed to the client or crossing a relation is typed through
`ClientModel<Models, K>`, then `Result` / `CreatePayload` / `UpdatePayload` /
`Where` / `OrderBy` / `Select` / `FindManyQuery` and the three client types;
`docs/testing.md`: a scratch database per suite via `cosmo migrate --no-pull`,
the seed module run in-process as the fixture, a manual transaction per test
rolled back in `finally`, savepoints around expected errors, factories over
`CreatePayload`, `toSQL()` against an unreachable URL; the testing guide's
blocks were also run as a real `node --test` file against Postgres), **B40**
(database comments as JSDoc — `pull` renders `COMMENT ON TABLE / COLUMN / TYPE`
as `/** … */` above the base interface, the property and the enum alias, `*/`
escaped; `generate --classes` re-emits every JSDoc the checker sees on the entry
file's interfaces onto the class and its fields, the database comments inherited
through `extends` and the user's own alike, through a `docs` side channel of the
extraction that never touches the artifact or `sourceHash`; `specs/cli.md`
"pull" step 4, `decorated-classes.md`), **B38** (relation `_count` in `where` —
`Comments: { _count: { gte: 3, where?, withDeleted? } }` or a plain number,
compiled as the `some` join geometry with `count(*)` in place of `exists` and
compared through the `having` compiler's number roster; the footprint and the
live matcher needed nothing new, as predicted: the subquery reads the counted
table through the same scope machinery, and a live e2e shows membership moving
when the counted table changes; `specs/aggregates.md`, the Prisma guide),
**B37** (row locking — `lock` on `findOne` / `findMany`, typed onto a
transaction's clients through an `InTx` parameter on `BaseClient`, compiled as a
root-only `for <mode> of "t0"` after the limits; and the claim form of
`updateMany` / `deleteMany`: `limit` + `orderBy` + `lock` on the sel CTE, always
`for update` when bounded; `specs/row-locking.md`, the Transactions guide.
Probed against Postgres rather than assumed: `for update` inside the snapshot
CTE, after `limit … offset`, beside `left join lateral` includes and through the
driver's cursor all execute; `nowait` raises 55P03, so it is
`LockTimeoutError`).

Decided against 2026-09-13: **live-query framework bindings** — cosmo is
backend-only (`specs/README.md` "Settled decisions" 4); a `Subscription` is an
emitter the application adapts to its own UI transport.

Cut by decision, not gaps (users will still ask): RLS / session context,
`findFirst` / `*OrThrow`, `$extends` / middleware, generated migrations, a split
relation-load strategy.

## Subscription efficiency (assessment 2026-09-05)

Ordered by where the cost goes. Items marked **spec-neutral** fit the current
contracts; the last group needs a product decision because it touches the "the
index holds no rows" non-goal of `subscriptions.md`.

### B22 — Transport scales per process: the relay (closed 2026-09-14, all three steps)

- **What a user hit:** every client instance held its own slot — N app instances
  were N logical decoders; nothing serverless could subscribe; every app role
  needed `REPLICATION`.
- **Step 1 (2026-09-06):** `subscription-setup` reconciles a `FOR TABLE`
  publication from the metadata artifact (`publish_via_partition_root` on), and
  the runtime checks membership at transport start (`specs/relay.md` "Step 1").
- **Step 2 (2026-09-14):** `cosmo relay` — one durable slot per database, the
  stream decoded once (fork `subscribe_raw` + a `subscribe_tables` predicate
  over the union of the connections' watch sets), fanned out over WebSocket to
  relay-mode clients (`subscribe.relay: { url, token }`), which hold no slot and
  need no `REPLICATION`. Bounded replay buffer keyed by the commit record's end
  LSN, per-connection table filtering with a `watching` acknowledgement, a
  position watermark, `reset` on a recreated slot, a per-connection backlog cap,
  `/healthz` + `/metrics`, a bearer token. Fork **3.8.2** added
  `TransactionInfo.end` and `SubscriptionHandle.position` for it. Details and
  the build-time deviations: `specs/relay.md`; the guide: `docs/relay.md`;
  `plans/implementation-state.md` "The relay".
- **Step 3 (2026-09-14):** matching in the relay — `subscribe.relay.matching`
  registers each subscription's footprint, the relay runs one trie per table for
  the whole database and sends stale marks (ids + neutrality + keyed rows)
  instead of rows, deduplicated so N instances of one query cost one match.
  Opt-in and negotiated, so `tx` mode is untouched for everyone else. The relay
  runs the client's own `TableTrie`/`matchChange` and canonicalizes with the
  client's own `parseValue` + `normalizeEq` on the driver's parser table —
  parity by construction, probed per family. Tables carrying dynamic membership
  conjuncts ride "rows mode" and are matched in-process, so opting in costs no
  include precision. `specs/relay-matching.md`, `docs/relay.md`,
  `plans/implementation-state.md` "Relay matching".

### B30 — Invalidation-backed read cache (closed 2026-09-14)

Built as `specs/read-cache.md`. `cache: { reads: { ttl, models } }` holds a
non-live read's raw rows per client and evicts the entry the moment a mark
touches it — Prisma Accelerate's paid feature, on machinery cosmo already owned.

The four product decisions the item was parked on, taken the same day the build
landed (the spec's table carries the reasoning):

- **Opt-in per model** under a client default, on the existing `cache` option
  beside the statement cache's `statements` / `shadow`.
- **In-process, per client, bounded LRU.** A shared store stays future work, and
  the blocker is admission rather than the adapter: one instance's pre-commit
  rows written back after another evicted them stay stale for a full TTL with no
  mark left to evict them. LSN-stamped entries and evictions would fix it.
- **A hit is never knowingly stale.** Marks evict immediately, doubt refuses
  admission, an outage or reset clears the store, and `ttl` is only the ceiling
  on what invalidation could not prove.
- **It needs a transport**, and configuring it opens one with the client.

Three things the build settled differently, all recorded as _built_ paragraphs
in the spec: admission is enforced by **ordering** (the footprint registers
before the statement dispatches; any mark while it runs refuses it) rather than
by a snapshot on the wire, which keeps a cached read running _exactly_ the
statement an uncached one runs — probed, including includes; a cacheable read
**runs on the primary**, because the standby barrier is keyed to a mark's LSN
and an admission has none; and "requires a transport" **cannot be a config
error**, since `subscribe` is optional and defaulted — instead a stream that
cannot be established empties the store, warns once, and leaves reads uncached.

## Dogfood: a multi-tenant app on a relay (assessment 2026-09-16)

`examples/tasks` — a second consumer project, built because the two earlier
backlog rounds came from reading the specs against Prisma/Drizzle and from
benchmarks, and nothing had yet run cosmo the way an application does: **many
tenants, several instances, live queries through a relay**. It is a server
(sessions, a tenant boundary, optimistic concurrency, work claiming) run as a
fleet of two instances behind one `cosmo relay`, with `src/drive.ts` asserting
what each instance sees.

Most of what it touched held, and the parts nothing had exercised in anger held
best: the relay fan-out (a subscriber on one instance saw another instance's
write), cross-tenant precision (with `subscription.tenantKey` set, four
transactions from the other workspace produced **zero** emissions here), the
outage path (the relay killed with a write in the dark, then resumed — the write
arrived on reconnect), row locking under contention (10 concurrent creates → 10
distinct per-workspace numbers; 6 concurrent claims with `skipLocked` → 6
distinct tasks), `ifVersion`, the read cache (68 hits / 30 misses, and a board
whose `include` reaches an uncached model was never served stale), validators,
streaming reads, typed-error mapping, and the same app running unchanged on
Node, Deno and Bun.

Three things it found, highest value first. The first two were the same symptom
— cosmo says non-null, Postgres says null — reached by two independent code
paths; they were fixed together. All three landed 2026-09-17.

### B46 — a tagged nullable column is not nullable in the type layer (landed 2026-09-17)

### B47 — an optional `belongsTo` is typed non-nullable (landed 2026-09-17)

One symptom — cosmo says non-null, Postgres says null — down two independent
paths, and fixed together because the pull output only reads right when both are
right.

- **B46, the mechanism:** `null & Tag` is `never`, so every bare-intersection
  tagger deleted a `Nullable` it wrapped, and `pull`'s own house order
  (`PKey <
  Unique < PartitionKey < FKey < Auto < Nullable < carrier`) is the
  destroying one. Nullability was decided by _tag order_, silently:
  `Unwrap<FKey<Nullable<Numeric<number>>>>` was `number`,
  `Unwrap<Nullable<FKey<Numeric<number>>>>` was `number | null`.
- **The fix took the `DeletedAt` shape and generalized it.** `core.ts` grew one
  private helper —
  `Tagged<Type, TypeTag> = (Type & TypeTag) | Extract<Type,
  null>` — and
  `Auto`, `PKey`, `FKey`, `Custom`, `CustomSql`, `PartitionKey`, `Unique`,
  `Hidden` and `Json` all route through it. The order now means nothing, which
  was the point: emitting `Nullable` outermost would have fixed the generated
  file and left every hand-written entry file silently wrong. Taggers with a
  bound that excludes null (`Numeric`, `Enum`, `ScalarList`, `Vector`, the range
  and PostGIS families) were left alone — they reject a nullable argument loudly
  instead of dropping it, and `Opaque` carries its type as a phantom, so it
  never intersected the null away.
- **The other half was tag _detection_.** A tagged nullable column is now a
  union, and `KeyOfType`'s `extends` would have stopped seeing the tag. It does
  not, and that is not luck: `KeyOfType`'s `infer T | undefined` fallback binds
  the whole union to a type parameter, and the inner conditional distributes
  over it. Probed on all eight selectors; `ScalarKey`, `NullableKey` and
  `RelationKey` classify it correctly too. No selector needed changing.
- **B47 was decided before any type was written:** `relations.ts:129` hardcoded
  `nullable: false` for every derived `belongsTo`. It is now derived — optional
  exactly when one of the FK's columns is nullable, which is what Postgres's
  default MATCH SIMPLE means. The `hasOne` inverse's own rule (always nullable)
  was already right and is untouched.
- **Verified** with the probe → fix → pin loop: 195 lines in
  `tests/type-tests.ts` pinning Unwrap for each tagger, the whole house-order
  stack, all eight key selectors, and the three surfaces a user actually hits (a
  nullable FK reads `number | null`, takes `null` on create, and takes `null` on
  update — "unassign this row", which `UpdatePayload`'s own comment claimed was
  already spellable and was not). Reverting `core.ts` alone turns 18 of them
  red. `tests/models.ts` now carries both orders on real models
  (`Hidden<Nullable<string>>` beside `Nullable<Hidden<string>>`), the pull e2e
  pins that `comments.parent_id` yields `Parent: BelongsTo<Nullable<…>>` while
  the NOT NULL sibling does not, and `generate_test.ts` pins that the artifact
  records `nullable: true` for `Custom<Nullable<…>>` as well as
  `Nullable<Custom<…>>` — the extractor reads the tag through the union.
- **Re-pulled `examples/tasks`**, the app that found both: `assigneeId` is
  `FKey<Nullable<Numeric<number>>>` reading back `number | null`, and `Assignee`
  is `BelongsTo<Nullable<UsersBase>, …>` while `Workspace` (NOT NULL) stays
  non-nullable.
- **Cost:** cold `deno check tests/type-tests.ts` 12.7 s against 12.3 s at HEAD
  — ~3%, and that includes the 195 new lines. Well inside the 20% budget.
- **Left behind:** `pull` still emits `Nullable` innermost. It is now cosmetic
  and the emitted file reads better that way, so the order stayed; the comment
  in `emit.ts` says so.

### B48 — the publication name was configured twice (landed 2026-09-17)

- **What a user hit:** `cosmo.json#publication` is what every CLI command reads,
  but `createClient` never saw that file — the runtime option was
  `subscribe.publication`, default `'cosmo'`. An app whose publication is named
  anything else passed the whole CLI pipeline and then failed at the first live
  query, with an error that named the default rather than the mismatch and
  advised creating a _second_ publication called `cosmo`.
- **The fix is the artifact.** `generate` already reads `cosmo.json`, so the
  name rides along as an optional `publication` on `CosmoMetadata` (additive;
  `version: 1` stays) and `createClient` uses it when `subscribe.publication` is
  absent. One place to configure it, and the explicit option still wins for a
  deployment that overrides.
- **Absent, not defaulted.** An unconfigured project leaves the field out rather
  than writing `'cosmo'`: an artifact should not claim a name the project never
  chose, and defaulting would have made every pre-existing artifact report as
  drift under `generate --check`.
- **`sourceHash` was left alone** — it fingerprints the extracted schema, and
  the publication is not schema. `--check` still catches a change to it, because
  it diffs the whole rendered module rather than the hash.
- **Verified** in `tests/integration/config_test.ts`: a project whose
  publication is `app_pub` generates an artifact carrying it, and a client told
  _nothing_ subscribes successfully against it — reverting the one line in
  `createClient` turns that red. The negative control pins that an explicit
  override still wins and that the error then names the publication actually
  looked for. A second test pins the unconfigured case (no key in the artifact)
  and `--publication` as a flag.
- **The dogfood's workaround is gone** as of the v0.8.0 pin bump:
  `examples/tasks/src/client.ts` repeated `publication: 'cosmo_tasks'` with a
  comment naming this bug, and now declares the name once, in `cosmo.json`. The
  same commit re-pulled it (B47's `Nullable` on `Assignee`) and regenerated the
  artifact.

### B49 — a column in two unique constraints kept only one of them (landed 2026-09-17)

- **Where it came from:** re-pulling `examples/tasks` at the v0.8.0 pin bump
  (2026-09-17), after `subscription-setup --tenant-key workspace_id` had created
  its replica-identity indexes.
- **What a user hit:** `tasks` has `UNIQUE (workspace_id, number)` and, after
  `subscription-setup`, a second unique index
  `tasks_cosmo_ri (id,
  workspace_id)`. `workspace_id` belongs to both — but a
  column carried exactly one `Unique<…, 'group'>` tag, and `emit.ts` kept one
  label per column (`keys.uniqueLabels` was a `Map`, so the last writer won).
  `generate` then derived `tasksCosmoRi: ['id']` — a two-column constraint
  recorded as one.
- **Filed as "not a correctness bug today", and that was true only of that
  schema**: the truncated group there was `['id']`, already the primary key. A
  fixture table with two _overlapping compound_ constraints shows what the shape
  actually does. `tickets` has `UNIQUE (workspace_id, number)`,
  `UNIQUE (workspace_id, slug)` and a single-column `UNIQUE (slug)`; run through
  the old emitter (measured, not argued) it produced
  `ticketWorkspaceNumber: ['number']` and
  `ticketWorkspaceSlug:
  ['workspaceId']` — two groups claiming uniqueness for
  columns that have none. `client.ticket.update({ where: { number: 3 } })`
  compiled and addressed rows by a non-unique column.
- **The spec had pinned the limit as a decision**, not an oversight:
  `specs/unique.md` "Groups per column — at most one", on the grounds that
  overlapping constraints are rare and that union labels "would force every
  group derivation to distribute". Both halves were wrong, and the evidence for
  each is now in the repo. Overlaps are not rare: cosmo's own
  `subscription-setup --tenant-key` creates one on every tenant-keyed table that
  already had a business key. And the derivations already distributed — probed
  before any change: `Unwrap` strips a union-labelled tag untouched, and
  `UniqueGroup` already flattened, because the mapped type's index access unions
  the per-key label unions and `Exclude` distributes over the result.
- **The fix is two `extends` in the other direction.** A column's labels are a
  set, so `UniqueGroupKeys` asks `G extends UniqueGroupOf<…>` (is this label
  among them) instead of the reverse, and `SingleUniqueKey` asks
  `'' extends UniqueGroupOf<…>`. `emit.ts` collects every label per column and
  spells them as a union (sorted, `''` first, so the union does not depend on
  catalog order), and `extract.ts` registers the column under each. The cache
  was always right — it records constraints, not tags — which is why the
  member-set reconciliation in `extract.ts` now restores catalog column order
  instead of falling back to property order.
- **Consequence beyond the metadata:** `errors.ts` matches a violated
  constraint's columns against the groups and needs every column to resolve, so
  a 23505 on an overlapped constraint used to report no group at all. It names
  it now (`tests/integration/errors_test.ts`, "a column in two groups").
- **Pinned** at every layer: `tests/type-tests.ts` (the four selectors and the
  three rejections, on a `Ticket` in `tests/models.ts` mirroring the fixture),
  `tests/integration/roundtrip_test.ts` (the emitted union, the `'' | label`
  union, all three groups in the artifact), `errors_test.ts` (the 23505 group
  label) and `subscription_test.ts` (the original cause end to end: a re-pull
  after `--tenant-key` keeps the business key beside the identity index).
- **For the next release:** a consumer whose schema has overlapping constraints
  re-runs `pull` + `generate` and gains the groups that were missing; a selector
  that leaned on a _false_ group (a group the old emitter truncated to one
  column) stops compiling, which is the fix working. `examples/tasks` is
  re-pulled at the pin bump, as the dogfood items were.

## Measured (assessment 2026-09-16, `bench/`)

The benchmark suite landed as `bench/` — the gap named at the end of this file.
`deno task bench` times it, `deno task bench:sizes` weighs it. Every item below
came out of running it, and each carries the number that makes it a decision
rather than an argument. The suite's own README maps each group to the spec
sentence it answers.

Two things it settled without opening an item. **The trie pays for itself and
then some**: routed-then-matched against matched-on-all is 15× at 100
registrations, 44× at 1,000 and 64× at 10,000, and a membership resync that
keeps the discriminant order is a ~1.7 µs branch edit against a ~410 µs rebuild
(≈250×) — `subscription-index.md`'s pre-filter and
`subscription-membership.md`'s "Trie maintenance", both confirmed. **The relay's
fan-out is flat**: one transaction costs 13 µs at one app and 21 µs at a
hundred, so `relay.md`'s "decoded once, fanned out" holds; and the marks/tx
trade is now two numbers rather than one — the relay pays ~4× the CPU to match
on the apps' behalf, and each app receives 88 bytes per transaction instead of
1,136 (12.9× less wire). Relay-side dedup, isolated so both arms match the same
changes, saves 1.26× at 10 instances and 1.7× at 100: real, and bounded by the
fan-out it cannot remove.

### B42 — copy-on-share reached for the wrong copy primitive (landed 2026-09-16)

- **What a user hit:** a shared live refresh — and, by the same path, every
  read-cache hit — was slower than the whole-row clone it replaced whenever the
  rows carried a json, array, `Date` or `bytea` column. `decodeValue` called
  `structuredClone` once per flagged carrier per row, and that call's fixed
  overhead dwarfed the copy. Over 50 rows with one carrier each, copy-on-share
  measured **1.7–2.3× slower** than the per-rider `structuredClone(raw)` B27
  removed, so `read-cache.md`'s "decode-per-consumer already measured cheaper
  than clone-per-consumer" did not hold as written.
- **The fix:** `decode.ts#copyShared` copies each carrier **by its own kind** —
  a `Date` through its epoch, a byte array through the base `Uint8Array`
  constructor, json and GeoJSON by structural recursion, a list by mapping the
  same function over a fresh array. Per carrier that is **5–45× cheaper** than
  `structuredClone` (`bench/decode_bench.ts` group `carrier`), and it turns the
  `share` group around: copy-on-share now runs **1.7–2.6× faster** than
  clone-then-decode at 2 and 8 riders. The two whole-wrapper clones in
  `subscription.ts` (live `aggregate`, live `groupBy` — the second is a _page_
  of groups, not the "tiny" row the comment claimed) went the same way.
- **Two traps worth keeping:** a structural copy beats the JSON round trip this
  item originally proposed by ~10×, so the round trip never landed; and
  `.slice()` on a byte carrier is an **aliasing bug on Node only** — the driver
  parses `bytea` with `Buffer.from`, and `Buffer.prototype.slice` returns a
  view. `tests/unit/decode_test.ts` pins every carrier kind against both.
- **Left behind:** the copier dispatches on the value rather than on a
  compile-time family. Measured at 1.23× slower than a per-family copier carried
  on the plan, against ~20× either way versus `structuredClone` — not worth the
  plan-shape change, and dispatching on the value cannot be wrong about a family
  the way a mis-mapped table could.

### B45 — emit suppression's hash is no longer obviously cheap (closed 2026-09-16: the break-even had not moved)

- **Where it came from:** `bench/decode_bench.ts` group `suppress`, re-read
  after **B42** landed.
- **What it claimed:** that `subscription-index.md`'s "unchanged rows cost one
  hash, not N decodes" had stopped being comfortable — hashing a 50-row wrapper
  costs **813 µs** against **198 µs** to decode it for one member, so "on decode
  alone the hash only pays from about **four members** up".
- **It was measuring the wrong side, and said so:** "a suppressed emit skips
  more than the decode… the honest next step is to measure the rest of what
  suppression skips before touching anything." Measured, and it settles the
  item. A member the raw hash does **not** suppress computes `payloadHash` over
  its own finished payload in `emitData` — **865 µs** for the same 50 rows — so
  the raw hash does not _add_ a hash to the decode, it _replaces_ both. The
  comparison is 813 µs against **1.1 ms** at one member and **8.7 ms** at eight:
  **1.33× and 10.7×**. The claim holds from one member up, which is where it
  always was. The bench now carries `decode + emit hash` beside `decode` so the
  floor cannot be read as the whole cost again.
- **The candidate fix landed anyway, on its own merits.** Folding the two FNV
  accumulators over `share.ts`'s canonical walk in place, instead of building
  the serialization and folding the characters, is **1.25–1.36×** faster across
  a 50-row wrapper, its decoded payload and a single row
  (`bench/decode_bench.ts` group `hash`, which keeps the old form as its
  baseline). `share.ts#hashCanonical`; `payloadHash` is now a one-line call to
  it.
- **Why the duplicated walk is safe:** the digest is compared only against
  another digest the same process computed — never persisted, never sent — so it
  needs no readable encoding (strings are length-prefixed rather than escaped,
  and `bytea` folds its bytes rather than its hex). And where the two walks
  could drift, they drift in one direction only: a value `canonical` accepts but
  `hashCanonical` rejects simply never suppresses, and the reverse makes a group
  of one. A unit test pins the correspondence in both directions.

### B43 — registration compression: the dictionary is out, the delta is in (landed 2026-09-16)

- **Where it came from:** `bench/sizes.ts`, "Compression candidates". This
  closes the "Measure first" that `relay-matching.md` and `relay-membership.md`
  both parked on.
- **What the numbers said:** fifty bare registrations are 19,251 bytes. The
  **shared dictionary** for repeated column names — the candidate as filed —
  gets that to 7,767 (59.7%). Plain **`deflate-raw` over the same bytes gets 361
  (98.1%)**, because a registration batch is mostly repeated short strings,
  which is exactly what a general compressor is for. On the case
  `relay-membership.md` says the bytes have actually moved to — one registration
  carrying 1,000 membership keys, 11,428 bytes, of which **96.7% is the key
  set** at a flat 11 bytes a key — the dictionary gets 1.2% and deflate 80.7%.
- **The dictionary is dropped** on those numbers: beaten decisively on its own
  target by something that needs no protocol at all, and irrelevant on the case
  the bytes have moved to. `relay-matching.md`'s future work now says so with
  the figures rather than parking on "measure first".
- **The delta shipped:** `register-delta` — `{ sub, epoch, base, tables }`,
  where `tables` is per column `{ add, remove }` — negotiated through
  `hello.deltas` / `ready.deltas`, sent only when everything but `eqDyn` is
  byte-identical to the last registration the relay **acknowledged**, and only
  when it is the shorter of the two frames. **150 bytes against 11,428 — 98.7%**
  for the measured swap, still 14.7× better than deflate. That is the frame as
  built, envelope and hash included, not the 42-byte idealization the item was
  filed with. `specs/relay-membership.md` "The delta", `docs/relay.md`,
  `$metrics().live.relay.deltas` / `deltaBytes` / `resends`, and
  `membership_deltas_total` / `membership_resends_total` on the relay.
- **`base` is a hash of the key sets, not an epoch** — the candidate fix said
  epoch, and it would have been wrong. The two sides number a reconnect's
  registrations differently by design: `hello` carries every registration the
  app holds and the relay applies them at epoch 1, while the app's own counter
  keeps climbing. "The epoch the relay holds" is therefore not a number the app
  knows; a content hash is, and it is the stronger check anyway.
- **A delta that does not fit is a `resend`, never a guess**, and that is sound
  for a reason already in the design: the app is still inside its **exposure
  window** when the resend arrives, because the window closes on `registered`
  and a resend is not one. The interval over-invalidates rather than under-.
- **It costs the relay no per-connection memory.** The delta applies to the
  _deduplicated_ registration entry, which is where the relay already holds the
  wire form — N apps running one query hold one copy, and a subscription holds a
  pointer per table.
- **Transport compression was checked and is not the alternative:** `ws` has
  `perMessageDeflate` (off by default since ws 7), Deno's `upgradeWebSocket` has
  no equivalent (`protocol`, `idleTimeout`, `socket`). The 98.1% is available on
  the Node listener for one line and not at all on the Deno one.

### B44 — byte-accounted read-cache bounds (landed 2026-09-16)

- **Where it came from:** `bench/sizes.ts`, "Read-cache entries". This closes
  `read-cache.md`'s "`maxEntries` is a count; a row-size estimate would bound
  memory better and needs measurement first".
- **What a user hit:** one number bounded wildly different amounts of memory.
  Retained heap per entry runs from **2,764 bytes** (10 rows × 5 columns) to
  **1,207,420 bytes** (1,000 rows × 20 columns) — a **437× spread**, so the
  default `maxEntries: 1000` was a 3 MB cache for one application and a **1,151
  MB** one for another, with nothing in the configuration to say which.
- **The fix:** `cache.reads.maxBytes`, default **64 MiB**, beside the count;
  both bounds evict LRU, whichever binds first. A result whose own estimate
  exceeds the bound is never admitted (storing it would empty the store to hold
  one answer) and is counted as `oversized`; `$metrics().readCache.bytes` is the
  gauge. `maxBytes: 0` removes it. `specs/read-cache.md` "Bounds",
  `docs/read-cache.md` "How much memory it may use".
- **The filed fix was wrong, and the benchmark that filed it is why.** "Retained
  heap ran 1.3–1.6× the entry's JSON size" held only for the text-only corpus it
  was measured on. Across carriers, JSON is **0.01×** a `bytea`'s real cost (the
  backing store is outside the JS heap _and_ outside the serialization),
  **4.8×** a `bigint`'s — and `JSON.stringify` throws on a `bigint` outright, so
  a sampled serialization would have crashed the admission path on the first
  `int8` column. `estimateBytes` prices each value by kind instead, the same
  move `copyShared` made in B42: a string by length, a `bytea` by `byteLength`,
  a `Date` / `bigint` / non-Smi number by their own allocations, `null` and
  booleans at nothing, lists and json structurally. Sampled at 16 rows on a
  **stride**, not the head — a page whose heavy rows are last must not be priced
  as though they were not there.
- **What keeps it honest:** the constants are V8's under pointer compression,
  which is exactly the kind of thing that rots. `bench/sizes.ts` now measures
  retained heap (JS heap **plus external** — the old column could not see a
  `bytea` at all) and prints `est/heap` beside it for every shape and every
  carrier kind: **0.88–1.10×** today, and visibly wrong the day a runtime
  changes underneath it.

### Not worth building, on the numbers: relay-side coalescing

`relay-matching.md` parked it with its own caveat — "the saving is frames, not
matching" — and the measurement agrees, at a scale that settles it. A connected
app receives **exactly one frame per transaction** (measured, both modes), and
in marks mode that frame is **88 bytes**. Coalescing K transactions into one
throttle window therefore saves K−1 frames of 88 bytes and no payload at all,
against a protocol addition (the walker's windows on the wire) and a delay added
to every mark. Close it unless a deployment appears whose transaction rate makes
frame count itself the bottleneck; the numbers to re-check are in
`bench/sizes.ts`, "Frames per transaction".

Suggested order (revised 2026-09-16): **B42 landed** the day it was filed — it
was a measured regression on a hot path and the fix was fifteen lines, and **B44
landed the same day**, for the reason it was ordered first: a bound that means
anything from 3 MB to 1,151 MB is a bound in name only. **B43** landed the same
day too, and so did **B45** — the measurement it asked for closed the doubt
rather than confirming it, and its candidate fix landed on separate evidence.
**The Measured section is now empty of open items**, and the dogfood's three —
**B46**, **B47** and **B48**, filed the same day by `examples/tasks` — **all
landed 2026-09-17**. B46 and B47 went together, as they were ordered: the type
layer and the pull emitter each lost a column's nullability by their own route,
so cosmo returned nulls its types denied and "unassign this task" had no typed
spelling. B48 followed — the publication name now travels in the artifact, so it
is configured once. Their records are above, and **the dogfood round is closed**
— though re-pulling the example at the v0.8.0 pin bump opened **B49**, a
one-label-per-column limit in the unique-group emitter that was older than all
three and that nothing had covered — **landed 2026-09-17**, the day after, and
with it the backlog's open list was briefly empty again. It cost two `extends`
in the other direction, and the reason it had stood was a spec decision
(`unique.md`, "Groups per column") whose two premises the fix measured and
falsified. B49 is also what suggested the next lens: it was found by re-pulling
a real database, so the **schema-shape sweep** at the top of this file did that
deliberately, filed **B50–B57**, and **all eight landed the same day** — the two
that mattered most being B50 (a query key off `Object.prototype` escaped every
guard, on any model, with `create` dropping it in silence) and B51 (one awkward
column name made `pull` write a file that does not parse). **The open list was
empty again** — until 2026-09-18, when three lenses run in parallel (schema
drift under a live client, a wrong-input sweep, a 200-table schema) filed
**B58–B79**. What remains beyond all of them is named in the specs' own
future-work sections, and **v0.5.0 and v0.6.0 closed most of what was there** —
relay HA, the persistent replay buffer (closed rather than deferred), the
Prometheus exposition, the kick endpoint, the step-down endpoint, and membership
in the relay. What was left there was closed out on 2026-09-25 ("Future-work
sections, closed out", at the top of this file): nothing in those sections is
open, and four items are parked on a deployment's counters. The two compression
items, and the honest gap behind them — the repo had **no benchmark suite**, so
every performance claim in the specs was an argument rather than a number — are
closed as of 2026-09-16: `bench/` landed, and what it found is the **Measured**
section above (B42–B44, plus relay-side coalescing closed on its numbers).
Landed 2026-09-13: **B28** (keyed refresh — when every mark behind a refresh is
an update to a root row the last result held, and none of the changed columns
decide which rows the page holds or where they sit, the refresh re-reads those
rows alone and splices them into the rows it kept. The footprint gained a
_placement_ region for this: `count`'s columns plus the ordering's, so an order
column is count-neutral but not placement-neutral. The retained rows are the one
place the live machinery keeps rows — a member's own, read by nothing else,
bounded by `subscribe.keyedRefreshCap` (default 1000, `0` disables). A keyed
refresh deliberately never observes its snapshot (a partial read proves nothing
about the rest) and never shares. `specs/subscriptions.md` "Keyed refresh",
`docs/live-queries.md`, `$metrics().live.keyed`. Found by building it: a
self-write ships whole images, but replication delivers the same transaction
moments later and a refresh answers every pending mark — so on a table without a
complete identity that second copy still forces the full statement, and the path
is in practice a FULL-identity feature), **B29** (delta emissions — the two row
surfaces emit a `delta` beside every `data`: `{ added, changed, removed }`, rows
for the first two and primary keys for the third, with the same settled flag.
Opt-in by listener, so a consumer that never asks pays one boolean per emit;
what is retained is one key and one payload hash per row, never rows, which is
what keeps the "index holds no rows" non-goal intact. Live list statements now
project the primary key whether or not the caller selected it — injected under
the plan's internals and stripped after resolvers, as the cursor surface always
did — so the key never depends on the projection. A suppressed `data` reports no
delta and moves no baseline; navigation reads as a swap. Surfaces with no row
membership (`findOne`, `count`, `aggregate`, `groupBy`) carry no event at all,
and neither does a model with no primary key: the delta key is
`PrimaryKeyWhere<Model>`, which is `never` there. `specs/subscriptions.md`
"Delta emissions", `docs/live-queries.md`. Probed rather than assumed: threading
the key type through the surfaces made `SubscriptionData` an excessively deep
instantiation on the cursor branch, so the extractor now guards each branch on a
member only that surface has). Landed 2026-09-12: **B36** (direct-mode
`subscribe_tables` — cosmo narrows its own replication connection to the trie's
table set, so a change to an unwatched table is dropped before its row is
parsed; `specs/subscriptions.md` "Transport filtering". The candidate fix's
hazard was real and was confirmed by probe: the fork took a relation's verdict
when pgoutput announced it and remembered it, so a table registered later could
never be decoded again on that connection — silent staleness. Rather than
reconnect on every widen, the fork now asks a _predicate_ per change and
remembers only the array form's verdict, which is what its own README already
promised ("change what you watch at runtime"); fixed as `43737f1` / **v3.8.1**),
**B21** (read replicas — `connection: { primary, replicas }`, round-robin reads,
`client.$primary` for read-your-writes, connection-level failover with a
cooldown park, and the commit-LSN barrier a live refresh proves before it will
read a standby; `specs/read-replicas.md`, `docs/read-replicas.md`,
`src/client/replicas.ts`. The failover discriminator is `syscall`, not the
driver's `CONNECTION_*` codes — a host that is down raises a raw Node socket
error, which a probe caught and the first draft would have missed), **B35** (a
query cancelled while parked in a `begin` / `reserve` scope's local queue
stalled that scope forever — reproduced from a cursor inside the scope, which is
all it takes to park the connection in `full`; fixed in the fork as `8f173fe`
and released as **v3.8.0** with the relay's two subscribe options, no cosmo code
change, [issues #3–#5][fork-issues]), and with it the fork half of the relay.
Landed 2026-09-10: B16 (payload validators — `createValidators` over the
metadata artifact, Standard Schema v1, no codegen and no Zod dependency;
`specs/validators.md`, `docs/validators.md`), B33 (the fork's `query.cancel()`
returns the CancelRequest's promise, release v3.7.4, and cosmo swallows it in
`execute.ts`) — which opened B34. Landed 2026-09-11: B20 (`cosmo seed` — a
module run against a client the command builds from `cosmo.json`, `defineSeed`
typing, no implicit transaction; `specs/seeding.md`, `docs/seeding.md` — plus
Bun and Cloudflare Workers coverage: the example and `cosmo seed` run on Bun
unchanged, the unit suite runs there too as a CI job, and a workerd smoke worker
in `tests/workers/` bundles `src/mod.ts` for the `workerd` condition and
executes it over the fork's `cf/` build. The backlog's "unit suite on Workers"
was ruled out with cause — `tests/unit/util.ts` imports the driver's `types.js`
**by path**, bypassing the export map, so the suite cannot exercise the `cf/`
build at all), B34 (a query cancelled while its connection was still handshaking
stranded that connection — a lost pool slot per occurrence and a hung
`sql.end()`; upstream behaviour, fixed in the fork as `27ff466` / **v3.7.5** and
pinned here, no cosmo code change), which in turn recorded B35 — landed a day
later, above. Landed 2026-09-09: B19 (transaction retry / `SET LOCAL`
statement + lock timeouts / `signal` on every query shape;
`specs/transactions.md` revised, `specs/cancellation.md` added), B18 (hidden
columns — a `Hidden<T>` column tag instead of a client-level `omit` map, which
TypeScript cannot infer beside an explicit `Models`; `specs/hidden-columns.md`),
B32 (the two share-group live steps wait on causes, not the clock — `atLeast()`
count waits, the resolver hook as the in-flight signal, a metrics drain for the
throttle windows). Landed 2026-09-07: B15 (streaming reads —
`findMany({ stream })` over the driver's cursor; `specs/streaming-reads.md`),
B17 (`UpdatedAt` / `Version` tags with `ifVersion`;
`specs/timestamps-versions.md`), B14 (extensible scalars — `Opaque`
pass-through + typed codecs, pgvector `Vector`; `specs/extensible-scalars.md`),
B13 (raw SQL inside typed queries — `where.$sql` / `orderBy.$sql` builders and
`$raw` sources; `specs/raw-sql.md`), B31 (self-write images on default-identity
tables). Landed: B11 (typed errors) and B12 (observability) 2026-09-05 —
`specs/errors.md`, `specs/observability.md`; B23 (redundant-mark dedup, by
snapshot visibility rather than LSN) and B24 (count reuse) 2026-09-06 —
`specs/subscriptions.md` "Redundant marks" / "Count reuse"; B25 (late joiners),
B26 (raw-hash fast path) and B27 (copy-on-share decode instead of per-rider
`structuredClone`) 2026-09-06 — `specs/subscription-index.md` "Late joiners" /
"Emit suppression" / "Execution flow". B27's timer-wheel and waiter-queue ideas
were measured and dropped (`plans/implementation-state.md`).

[fork-issues]: https://github.com/ibrahimthecosmic/postgres/issues?q=is%3Aissue+is%3Aclosed
