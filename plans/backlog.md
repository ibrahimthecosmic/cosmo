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
B-number in the archive, or in this file (B184 at this writing).

Ordering within a section is by judged value, highest first. Assessment rounds
file their findings as one section each, newest first.

## cosmo's own processes killed or run twice, the numbers cosmo reports (assessment 2026-09-30, seventh round)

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

**Decided 2026-09-30** (the user): B178 takes the advisory lock, B181 goes
through a fork release (send time and pool queues exposed) to `queuedMs` plus
`$metrics().pool`, B184 builds `CONCURRENTLY` with B176's invalid-index check.
The rest take their candidate fixes. All nine build in one pass on one branch;
the fork change for B181 lands first (tag, push, pin), as v3.8.6 did.

### B176 — the documented idempotent `CREATE INDEX CONCURRENTLY IF NOT EXISTS` records an invalid index as applied, exit 0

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

### B177 — `migrate`'s publication reconcile runs only on the happy path: a failed or skipped hand-off leaves a recreated table out of the publication, and the re-run says "nothing to apply"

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

### B178 — two `migrate` runs at once: the loser reports a catalog error and "the file stays pending", not "another runner applied"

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

### B179 — Ctrl-C on `migrate` leaves the statement running on the server, holding its lock until it finishes, then rolls it back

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

### B180 — concurrent `subscription-setup` runs fail the losers with raw catalog errors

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

### B181 — `onQuery.durationMs` and `statements.totalMs` count the wait for a pool connection as query time, and `$metrics()` has no pool numbers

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

### B182 — a transaction that fails at COMMIT counts as success in `$metrics()` and `onQuery`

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

### B183 — a `$raw` source missing a projected column throws `SchemaDriftError` and says to re-run `pull` + `generate`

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

### B184 — `subscription-setup --tenant-key` builds its identity index without `CONCURRENTLY`, blocking writes for the build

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
