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
B-number in the archive, or in this file (B192 at this writing).

Ordering within a section is by judged value, highest first. Assessment rounds
file their findings as one section each, newest first.

The seventh round (B176–B184) and B185, the load flake found gating it, landed
2026-09-30 and are archived in `plans/history/backlog-landed.md`.

## The user's own test suite, cross-runtime parity, results leaving the process (assessment 2026-09-30, eighth round)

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

### B186 — a finished transaction's handle still drives its old connection: a second `$rollback`, a late `$commit`, `$execute`, `$savepoint` or a savepoint handle runs inside whichever transaction holds that connection now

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

### B187 — a server `NOTICE` or `WARNING` is printed to the application's stdout as a raw multi-line object by every client cosmo builds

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

### B188 — `$disconnect()` with a manual transaction still open waits forever, silently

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

### B189 — a client that is never `$disconnect`ed keeps the process alive indefinitely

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

### B190 — the testing guide's scratch database cannot run the live-query test the guide describes, and nothing programmatic can prepare it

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

### B191 — dates JavaScript holds but cosmo cannot move: BC and year 0 are refused on write and read as Invalid Date; five-digit years read in the host's zone, as Invalid Date, or refuse to write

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

### B192 — the microsecond carrier is an enumerable own property: every logged timestamp prints cosmo's internals, and `node:assert/strict` fails against a `Date` the test built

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
