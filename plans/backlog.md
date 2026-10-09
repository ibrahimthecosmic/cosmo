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
B-number in the archive, or in this file (B412 at this writing).

Ordering within a section is by judged value, highest first. Assessment rounds
file their findings as one section each, newest first.

The twenty-fourth round (B395–B402) and B403 (`LazyBytes`, requested) landed
2026-10-09, after the twenty-third (B379–B394) and the twenty-second
(B365–B378), which landed 2026-10-08, B364 (found building round 21), the
twenty-first round (B353–B363), the twentieth (B340–B352) and the nineteenth
(B328–B339), which landed 2026-10-07, and the eighteenth (B318–B327), the
seventeenth (B299–B310) and B316/B317, the sixteenth (B290–B298), the fifteenth
(B282–B289), the fourteenth (B263–B278), the thirteenth (B244–B259, with B262),
the twelfth (B233–B242, with B243), the eleventh (B225–B232) and the tenth
(B208–B224); all are archived in `plans/history/backlog-landed.md`.

## LazyBytes attacked, values JS and Postgres disagree on, the migration pipeline fuzzed (assessment 2026-10-09, twenty-fifth round)

Three lenses no round had run, inline, Postgres 18 (`cosmo-postgis`, 5433) as
the referee. Probes are in `probe/round25/` (git-excluded; `lazy/`, `vals/`,
`mig/`); scratch databases `cosmo_probe_lazy`, `cosmo_probe_vals`,
`cosmo_probe_mig_{psql,cosmo,l}`.

**Decided 2026-10-09** (the user delegated every choice): build all nine in one
pass on one branch, in this order. What returns wrong data or lies about success
comes first, then hangs and raw errors, then guidance and edges: B404, B405,
B406, B407, B408, B409, B411, B410, B412. B408 goes through the driver fork (ask
for the OK to push its tag at the start of the build). B411 makes migrations run
with `statement_timeout = 0` unless a directive or setting caps them. B412
adopts `Blob` semantics for `slice()`. B406 fails files that used to "apply",
B407 adds a timeout error where a write used to hang, and B412 changes B403's
`slice`, so this round cannot ship as a 1.x patch and does not count toward the
1.0 exit rule.

- **LazyBytes attacked** (`lazy/p1.ts`–`p11.ts`). B403 merged the same day, so
  until now only its own e2e had exercised it. Probed: handles over odd primary
  keys (`timestamptz` + `numeric`, `real`, `bool`/`date`/`bytea`), the read
  cache with an unselected column moved by another client, `stream: true`
  handles during and after iteration, `structuredClone`, triggers on a streamed
  create, a stalled source under `signal` and `queryTimeout`, a source that
  fails, concurrent streamed writes inside one `$transaction` and outside one,
  `$disconnect` with a write stuck, a live `isNull` filter over an unchanged
  TOASTed value, and a 300 MB streamed write with a live query open.
  - **Held:** the read cache (an entry holding a handle dies when another client
    moves the row's `xmin`, even through a column the query does not select);
    `stream: true` handles, both during iteration and after it; live `isNull`
    across insert, an update of another column, and an update to and from NULL;
    a 300 MB write with a live query open (one emission, RSS 155 MB); `real`
    keys including `NaN`, `-0` and `3.4028235e38`; sequential streamed writes in
    one transaction, and 12 concurrent ones outside any transaction;
    `$disconnect({ timeout })` with a write stuck.
  - **The yield:** key binding (B404), cancellation (B407), concurrency inside a
    transaction (B408), API questions to settle before 1.0 (B412).
- **Values JS and Postgres disagree on** (`vals/live_eq.ts`, `special.ts`,
  `keyed.ts`, `ticks.ts`, `delta.ts`). A live-matcher differential: 40 (column,
  operand, stored value) cases where JS and Postgres equality could part ways —
  float4 rounding (`0.1 + 0.2` against `real '0.3'`), `-0`, `±Infinity`, `NaN`
  (Postgres treats `NaN` as equal to itself), `numeric` scale and `1e400`,
  `int8` past 2^53, `char(n)` padding, `citext`, `time` spellings and `24:00`,
  `timetz` offsets, `infinity` timestamps and dates, intervals
  (`'1 day' = '24 hours'`), uppercase uuids. Each case is subscribed as `eq` and
  `in`, then driven through insert, insert of another value, an update to the
  value and away from it, and a delete. Then special values (`NaN`, `±Infinity`,
  `-0`, extreme floats, `numeric` beyond double, `int8` extremes, `±infinity`
  and out-of-JS-range timestamps and dates) through every read path (plain,
  include, `$raw`, `stream`, `_max`/`_sum`, `groupBy`, live), each written back
  and filtered by the value read.
  - **Held:** the matcher on all 40 cases (it doubts what it cannot key
    exactly). Every decode path agrees, and every value round-trips. The
    exceptions are deliberate: `±infinity` reads as JS's extreme Dates and
    writes back as `infinity`; a timestamp past JS's year 275760 reads as an
    Invalid Date that a write refuses by name. The live and include paths read a
    float `-0` as `0`, which Postgres's own equality cannot tell apart — not
    filed.
  - **The yield:** keyed refresh's row identity (B405).
- **The migration pipeline fuzzed** (`mig/cases.ts` + `run.ts`, `ledger.sh`,
  `ledger2.sh`). 26 splitter constructs, each file run twice: through `psql -1`
  and through `cosmo migrate`, each on its own scratch database, with every
  statement logging to a table so a mis-split shows in the effects. The
  constructs: `BEGIN ATOMIC` with nested `CASE` and a quoted `"end"` alias,
  multi-action rules, `E''` and `U&''` strings with `UESCAPE`, string
  continuation across a newline, nested dollar quotes, non-ASCII identifiers and
  tags, `$` inside identifiers, nested block comments, `---` operators, bit
  strings, NBSP and form feed. Then the ledger under files that misuse a
  transaction (left open, failing inside their own `BEGIN`), `CONCURRENTLY` and
  an enum value used in the same transaction, a database-level
  `statement_timeout`, and `SET SESSION AUTHORIZATION`.
  - **Held:** 22 of 26 constructs match psql's effects exactly. Of the four
    differences, one is a broken probe case and one is cosmo trimming a trailing
    NBSP that psql sends to the server. The other two are filed as B410; both
    refuse loudly and never apply SQL wrongly.
  - **The yield:** the ledger's trust in a no-transaction file (B406), session
    authorization (B409), the splitter's edges (B410), the timeouts and hints
    (B411).

### B404 — a `LazyBytes` handle binds its key as driver-serialized text: a `bool` key reads another row's bytes

- **Where from:** LazyBytes attacked (`lazy/p1.ts` B, `p2.ts`, `p10.ts`,
  `p11.ts`).
- **What a user hits:** on a table whose primary key includes a `bool`, a handle
  reads the bytes of **another row**. With rows `(true, 1, '\xaaaa')` and
  `(false, 1, '\xbbbb')` written in one transaction (so they share an `xmin`),
  both handles' `bytes()` return `bb bb`. On a key holding a `timestamptz` or
  `timestamp` with microseconds, a `date`, or a `bytea`, every read throws a
  false `BytesChangedError` ("the row changed since it was read") on a row
  nobody touched. On a key holding `infinity`, every read throws
  `RangeError: Invalid time value`. Re-reading the row cannot help, since the
  next handle binds the same way.
- **Cause:** `lazy-bytes.ts#LazyBytesHandle#read` binds each key's text (read as
  `key::text` into the descriptor) as `${text}::${cast}`. The driver infers the
  parameter's type from the cast and serializes the string with that type's
  serializer:
  - `bool`: `x === true ? 't' : 'f'`, so `'true'` becomes `f`;
  - `date` / `timestamp` / `timestamptz`: `new Date(x).toISOString()`, which
    drops the microseconds and throws on `infinity`;
  - `bytea`: `'\\x' + Buffer.from(x).toString('hex')`, which hex-encodes the
    text's own characters;
  - `json` / `jsonb`: `JSON.stringify`.

  Round 20's lesson (`sql.typed(text, 705)` for a value the server must type)
  never reached this statement. It is the only cast-bound raw string in
  `src/client/`.
- **Candidate fix:** bind each key's text typed as `unknown` (or `text`) and let
  the cast parse it: `${sql.typed(text, 705)}::${cast}`, the way `where.ts` /
  `intake.ts` already do. Pins: an e2e handle per key family (`bool` with both
  rows sharing an `xmin`, `timestamptz` with µs and `infinity`, `date`, `bytea`,
  `jsonb`, an array, a composite of them); a unit asserting the chunk
  statement's parameter types.
- **Decided (2026-10-09, delegated by the user):** Build as proposed: bind each
  key's text with `sql.typed(text, 705)` under its cast. A plain bug fix.

### B405 — keyed refresh names rows by a lossy key: a live query over `numeric` or µs-timestamp keys silently stops updating

- **Where from:** values JS and Postgres disagree on (`vals/keyed.ts`,
  `ticks.ts`, `delta.ts`).
- **What a user hits:** a time-series table keyed
  `(device int, at
  timestamptz)`, whose rows sit microseconds apart. A live
  `findMany({ where: { device: 1 }, orderBy: { at: 'asc' } })` over three rows
  sees `update ticks set v = 20` on one of them **and emits nothing**: it holds
  `[1,2,3]` while the database holds `[1,20,3]`, and the next update stays
  invisible too. The same happens on a `numeric(20,0)` key past 2^53 (snowflake
  ids ported from another database): updating `…992` leaves the live result on
  the old value. With `keyedRefreshCap: 0` (full refresh) both stay correct, and
  the `delta` event is right with it on. Nothing errors; the query just stops
  reflecting some rows.
- **Cause:** keyed refresh (`specs/subscriptions.md` "Keyed refresh") names the
  touched row by `matcher.ts#rowKey`, which joins each key column's
  `normalizeEq` form, and splices the re-read row by that key in the retained
  rows (`subscription.ts#retain`). `normalizeEq` is an index key built to
  **over**-match: `Number(value)` for `decimal`, and `getTime()` (milliseconds)
  for the `date` family. Its own comment says equal keys for unequal values
  "only over-invalidate". As a row identity, two rows that share a key are one
  row, and the splice goes wrong.
- **Candidate fix:** give row identity its own exact spelling instead of reusing
  `normalizeEq`: a key's canonical text, from the wire text on the wire side
  (the raw transports record it, `keepText`) and from the text the read already
  carries for such keys on the result side (`"k"::text`). Where either side
  cannot produce exact text, return `undefined`; the code already treats that as
  "no keyed refresh" and falls back to a full one. At the very least, `decimal`
  and the `timestamp`/`timestamptz`/`time` families must doubt. Pins: the two
  repros above as e2e (keyed refresh on, three rows), plus a unit table of
  `rowKey` over colliding values per family.
- **Decided (2026-10-09, delegated by the user):** Build as proposed: row
  identity gets its own exact key, separate from `normalizeEq`. That is
  canonical text on both sides where both can produce it, and `undefined`
  otherwise, which falls back to a full refresh. `decimal` and the
  `timestamp`/`timestamptz`/`time` families never key loosely. A plain bug fix:
  the spec already promises a correct result.

### B406 — a no-transaction migration that leaves its transaction open is reported applied, then rolled back

- **Where from:** the migration pipeline fuzzed (`mig/ledger.sh` h, h2, g).
- **What a user hits:** a `-- cosmo: no-transaction` file whose author wrote
  `begin;` and forgot the `commit;` (`begin; create table h1 (a int);`):
  `cosmo migrate` prints `applied 20260101000001_open.sql (2 statements)` and
  `1 applied`, exits 0, and afterwards **neither the table nor the ledger row
  exists**. The ledger insert ran inside the author's open transaction, and the
  connection's close rolled both back. A transactional file after it shares the
  fate: its `BEGIN` only warns ("already a transaction in progress", which
  `onnotice: () => {}` swallows), and its failure or success decides the earlier
  file too. A no-transaction file that fails inside its own `BEGIN`
  (`begin; create table g1 …; select 1/0; commit;`) is reported as "statements
  1–2 stayed applied … make them idempotent", but they were rolled back.
- **Cause:** `migrate/mod.ts#applyFile` takes the author's transaction
  management on trust once the file opts out. It never looks at the connection's
  transaction status after the file's last statement, or after a failure.
- **Candidate fix:** after a no-transaction file's statements, ask the
  connection's transaction status (the driver sees `ReadyForQuery`'s `I`/`T`/
  `E`; failing that, `select txid_current_if_assigned()` plus a probe). If it is
  not idle, send `ROLLBACK` and fail the file by name: "left a transaction open:
  nothing recorded, its statements since `BEGIN` rolled back". On the failure
  path, word the message by that status: inside the author's transaction nothing
  stayed applied. Pins: e2e for an open file as the last file, an open file
  followed by a transactional one, and a failure inside the author's `BEGIN`.
- **Decided (2026-10-09, delegated by the user):** Build as proposed: after a
  no-transaction file, and on its failure path, read the connection's
  transaction status. A file that leaves a transaction open is rolled back and
  fails by name, with nothing recorded. The failure message is worded by that
  status. A behaviour change, since a file that used to "apply" now fails; it
  applied nothing before either.

### B407 — a streamed `LazyBytes` write ignores `signal` and `queryTimeout`: a stalled source holds a connection and a transaction forever

- **Where from:** LazyBytes attacked (`lazy/p4.ts` D, D2, J; `p8.ts`).
- **What a user hits:** a `create` / `update` whose `ReadableStream` source
  stalls (a client upload that hangs mid-body) never settles. Aborting its
  `signal` does nothing (still pending 4 s after the abort), and neither does a
  client `queryTimeout: 500` (pending after 3 s). Its connection sits `active`
  in `copy "cosmo_lazy_N" … from stdin` with the transaction open, a pool slot
  and any row locks held until the process ends. Separately, a write that fails
  (a chunk that is not a `Uint8Array`, a COPY error) leaves its `ReadableStream`
  source uncancelled, so a file or network stream behind it stays open. (An
  `AsyncIterable` is closed by `for await`'s `return()`.)
- **Cause:** `model-client.ts#setBytes` passes `signal` to the `runStatement`
  calls around the COPY but not into `lazy-bytes.ts#copyBytes`, whose loop only
  awaits the source and the sink. `queryTimeout` is enforced per statement by
  `runStatement`, and the COPY is not one. `chunksOf` calls `releaseLock()`,
  never `cancel()`.
- **Candidate fix:** race each source read in `copyBytes` against the call's
  signal and against a deadline that the call's `queryTimeout` arms for the
  whole streamed write. On abort or deadline, destroy the sink (which aborts the
  COPY) and reject with the abort reason or the `QueryTimeoutError`, as every
  other statement does (B371). On any failure, `cancel(reason)` a
  `ReadableStream` source; `return()` an iterator not yet closed. Document that
  `queryTimeout` covers the whole streamed write. Pins: e2e for a stalled source
  under `signal` and under `queryTimeout` (settles promptly, connection back in
  the pool, nothing written), and a failing write that cancels its stream.
- **Decided (2026-10-09, delegated by the user):** Build as proposed: the call's
  `signal` and a whole-write `queryTimeout` deadline abort the COPY (sink
  destroyed, transaction rolled back), rejecting with the abort reason or a
  `QueryTimeoutError`. Any failure cancels a `ReadableStream` source and closes
  an unclosed iterator. Document that `queryTimeout` covers the whole streamed
  write.

### B408 — a streamed write beside another statement in one `$transaction` fails with the driver's raw `COPY_IN_PROGRESS`

- **Where from:** LazyBytes attacked (`lazy/p4.ts` I, `p7.ts` I2/I5).
- **What a user hits:** inside a `$transaction`,
  `Promise.all([tx.upload.create({ data: { picture: stream } }), tx.upload.count({})])`
  rejects with
  `Error: COPY_IN_PROGRESS: You cannot execute queries during copy`. Two
  concurrent streamed writes in one transaction fail the same way, or succeed,
  depending on timing. Concurrency inside a transaction works for every other
  statement, because the driver queues them on the connection. Here the error is
  a raw driver one, and it lands on whichever call happens to issue a statement
  during the COPY.
- **Cause:** the fork rejects a query issued on a connection that is in COPY
  mode instead of queueing it behind the COPY. `copyBytes` holds the connection
  in that mode for as long as the source takes.
- **Candidate fix:** either (a) in the fork, queue a query that arrives during
  COPY until the COPY ends (it already queues behind a running query; a fork tag
  and the user's OK to push it), or (b) in cosmo, a per-transaction lock that
  every statement of a transaction scope awaits while a streamed write copies.
  (a) fixes `$sql` / `$raw` calls beside it too. Pins: both repros as e2e (a
  read beside a streamed write, and two streamed writes) in one transaction,
  settling with every row right.
- **Decided (2026-10-09, delegated by the user):** (a), the fork: a query that
  arrives during COPY is queued behind it, so `$sql`/`$raw` calls beside a
  streamed write are fixed too. Test against the local fork first (symlink
  `node_modules/postgres` → `../postgres`). **Ask the user for the OK to push
  the fork tag at the start of the build**, not at the end. If the fork change
  turns out to be invasive, fall back to (b), a per-transaction lock in cosmo,
  and record why.

### B409 — `SET SESSION AUTHORIZATION` in a migration fails its ledger insert ("permission denied for table cosmo_migrations")

- **Where from:** the migration pipeline fuzzed (`mig/ledger2.sh`).
- **What a user hits:** `pg_dump --use-set-session-authorization` writes
  ownership as `SET SESSION AUTHORIZATION <owner>` instead of `ALTER … OWNER`.
  Such a file, applied as a migration, runs its statements and then fails:
  `recording the ledger row failed: permission denied for table
  cosmo_migrations`.
  The whole file rolls back, with a message that points at the ledger rather
  than at the file's own `SET`. As a plain `SET`, it would also outlive a
  no-transaction file and reach the next one, since `RESET ALL` leaves it alone.
- **Cause:** B124 resets `ROLE` before the ledger insert and after each file.
  Session authorization is a separate setting: `RESET ROLE` does not undo it,
  and neither does `RESET ALL`.
- **Candidate fix:** run `RESET SESSION AUTHORIZATION` beside both `RESET ROLE`s
  (before the ledger insert, after each file). It needs the session user to be a
  superuser only when one was set, and a non-superuser cannot have run the `SET`
  in the first place. Pin: an e2e file that sets session authorization to a less
  privileged role, then a second file, both recorded and owned as written.
- **Decided (2026-10-09, delegated by the user):** Build as proposed:
  `RESET SESSION AUTHORIZATION` beside both `RESET ROLE`s. A plain bug fix
  (B124's gap).

### B410 — the migration splitter: non-ASCII dollar tags split inside the body; an `E''` continuation is refused

- **Where from:** the migration pipeline fuzzed (`mig/run.ts`
  `dollar_nonascii_tag`, `estring_continuation`).
- **What a user hits:**
  - `create function f3() … as $é$ begin return 'x;y'; end $é$;` runs under
    psql. cosmo splits it at the body's `;` and refuses the file with "cosmo
    owns the transaction of a migration file", because the fragment `end $é$`
    starts with `END`. That message points at the wrong cause.
  - `E'x'` + newline + `'\';y'` (string continuation, where the continued
    segment keeps the `E` escapes) runs under psql; cosmo refuses it as an
    unterminated string literal.

  Both are refusals before anything runs, never a wrong apply.
- **Cause:** `split.ts` takes a dollar tag as `[A-Za-z_][A-Za-z0-9_]*` (and
  `specs/migrations.md` "Edge cases" says so). Postgres's tags follow identifier
  rules, so any byte ≥ 0x80 also counts as a letter. The quote branch re-reads
  each segment of a continuation as plain.
- **Candidate fix:** widen the tag pattern (and `isIdentChar` where it decides a
  tag boundary) to non-ASCII letters, as Postgres's lexer does. Carry the `E`
  mode across a whitespace-with-newline continuation. Update the spec's edge
  case. Pins: both constructs in the splitter unit table.
- **Decided (2026-10-09, delegated by the user):** Build as proposed: non-ASCII
  letters in dollar tags, as Postgres's lexer allows, and the `E` mode carried
  across a continuation. Update `specs/migrations.md` "Edge cases".

### B411 — migrations under a database's `statement_timeout`, and the errors a file's shape causes, get no guidance

- **Where from:** the migration pipeline fuzzed (`mig/ledger.sh` c, d, s).
- **What a user hits:** a production database or role with
  `statement_timeout = '30s'` (a common guard against runaway app queries)
  silently caps every migration statement, so an index build that ran in dev
  fails in production with "canceling statement due to statement timeout". cosmo
  sets `lock_timeout` itself (B236) and leaves this to chance. Two other shape
  errors come back as bare server text:
  - `create index concurrently` in a transactional file: "cannot run inside a
    transaction block" (SQLSTATE 25001; also `VACUUM`, `REINDEX CONCURRENTLY`,
    `ALTER SYSTEM`);
  - a new enum value used in the file that adds it: "unsafe use of new value"
    (55P04).

  Neither names the way out.
- **Candidate fix:** _a decision_:
  - (a) `SET statement_timeout = 0` per migration file, the way `lock_timeout`
    is set, with a `-- cosmo: statement-timeout <ms>` directive and a
    `migrations.statementTimeout` setting for those who want a cap;
  - (b) leave the server's value and document it.

  Either way, map 25001 to a hint naming `-- cosmo: no-transaction`, and 55P04
  to one saying to move the value's first use into a later file. Pins: e2e for
  each hint, and for the timeout under whichever rule is chosen.
- **Decided (2026-10-09, delegated by the user):** (a): each migration file runs
  with `statement_timeout = 0` (set per file as `lock_timeout` is; `SET LOCAL`
  in a transactional file), with a `-- cosmo: statement-timeout <ms>` directive
  and a `migrations.statementTimeout` setting (default 0) for whoever wants a
  cap. The server's value guards app queries; a migration that passes in dev
  must not die in production on a cap nobody set for it. `lock_timeout` (B236)
  still bounds the dangerous part, waiting on locks the app needs. Also add both
  hints: 25001 → `-- cosmo: no-transaction`, 55P04 → move the value's first use
  into a later file. `specs/migrations.md` gains the directive, the setting and
  the hints.

### B412 — `BytesHandle` before 1.0: negative `slice()` bounds, `structuredClone`, triggers firing twice

- **Where from:** LazyBytes attacked (`lazy/p1.ts` G, `p4.ts` E), read against
  web platform conventions.
- **What a user hits:**
  - `handle.slice(-5)` returns the **whole** value, because negative bounds
    clamp to 0, and the e2e pins exactly that. `Blob.slice(-5)`,
    `Uint8Array.slice(-5)` and `Array.slice(-5)` all mean the last 5 bytes. 1.0
    freezes whichever meaning ships.
  - `structuredClone(row)`, which is what `postMessage` to a worker does, turns
    a handle silently into `{ size }`, while `JSON.stringify` throws
    deliberately.
  - A streamed `create` fires row triggers twice: `INSERT` with the empty
    placeholder, then `UPDATE` with the bytes (an audit table logs sizes 0 and
    3145729). The spec says the row is written without the column, but not what
    triggers and `updatedAt`-style columns see.
- **Candidate fix:** _a decision_:
  - `slice()`: adopt `Blob` semantics (a negative bound counts from the end)
    before 1.0, or keep the clamp and say so in `BytesHandle`'s doc comment.
  - `structuredClone`: document it (a class instance cannot refuse to be
    cloned).
  - Triggers: document under `specs/lazy-bytes.md` "Writes" and in
    `docs/postgres-types.md`.

  Pins: whatever `slice` semantics are decided, at both bounds.
- **Decided (2026-10-09, delegated by the user):** `slice()` adopts `Blob.slice`
  semantics before 1.0: a negative bound counts from the end, then both bounds
  clamp, and `end <= start` is empty. Update the spec, the `BytesHandle` doc
  comment and the e2e pin that expects the clamp. `structuredClone` is
  documented in `specs/lazy-bytes.md` "Leaving the process" (a class instance
  cannot refuse to be cloned). The double trigger firing is documented under
  "Writes" and in `docs/postgres-types.md`. The `slice` change breaks the B403
  contract, so it lands before any release ships B403 (v0.17.0).
