# Migrations — `cosmo migrate`

## Overview

A schema-change workflow that keeps the database the source of structural truth.
Changes are written as **plain SQL files** in a migrations directory;
`cosmo migrate` applies the pending ones in order, records each in a ledger
table, and then runs the existing `pull` so the generated base interfaces follow
the database the same way they always have. Nothing flows models → DB: the entry
file still describes semantics the database cannot know, and `pull` stays a sync
tool. This spec supersedes the "No migrations" non-goal in `cli.md`; the
narrower statement — no models → DB flow — stands.

Decided by interview on 2026-09-04 (ledger: `plans/history/journal.md`).

## Goals

- **Hand-written SQL is the truth.** Migration files are authored and reviewed
  by people; cosmo orders, applies, records and verifies them. No diff engine,
  no generated DDL.
- **One transaction per file, ledger row included.** A failed file leaves
  nothing behind — neither DDL nor a ledger row. Files that must run outside a
  transaction (`CREATE INDEX CONCURRENTLY`, `ALTER TYPE … ADD VALUE` on older
  servers) opt out with a header directive.
- **Integrity by checksum.** The ledger stores a digest of every applied file;
  an edited applied file and a late-merged out-of-order file are errors, not
  surprises.
- **Closes the loop with `pull`.** After applying, `migrate` re-introspects into
  the base file and cache and reports whether the artifact is stale, so a
  migration immediately shows what the entry file must change.
- **CI-gateable.** `migrate status` exits non-zero when anything is pending or
  modified; `migrate --dry-run` validates without touching the schema.
- **Runtime-agnostic like the rest of the CLI**: `node:fs`/`node:path` for
  files, the driver for SQL, the `src/runtime/` adapters for env and exit. Node
  and Deno run it unbuilt; the e2e suite covers it under the 100% gate.

## Non-goals

- **No down migrations.** Forward-fix with a new file. Correct downs for data
  changes cannot be generated and are rarely written well by hand; the Postgres
  world runs forward.
- **No diffing or drafting.** cosmo does not compare the database to a desired
  state (a `schema.sql`, the TS models) and does not write migration files for
  you beyond `migrate new`'s empty scaffold.
- **No `createClient` hook.** Migrations run from the CLI, by an operator or a
  deploy step, or from a script or test suite through `cosmo/migrate`
  ("Programmatic API", below) — never as a side effect of connecting. Applying
  schema changes from an app's boot path with N instances racing is exactly the
  failure mode the ledger PK guard turns into an error rather than a feature.
- **No partial apply (`--to <file>`)**, no seeds, no JS/TS migration files, no
  multiple directories, no configurable ledger schema (the ledger lives in the
  connection's current schema, resolved at connect — B124), no `status --json`.
  _Closed 2026-09-25_ as non-goals rather than deferrals: seeds are `cosmo seed`
  (`seeding.md`), a module run against a client the command builds, not a
  migration; `status`'s CI contract is its exit code (non-zero when anything is
  pending or modified, "CI-gateable" above), which a JSON form would restate;
  `--to` exists for down-migration workflows this spec does not have
  (forward-fix only); and a TS migration file or a second directory would make
  the ledger's checksum cover something other than the SQL that ran. Each would
  still be additive — none changes the ledger.

## Approach

### Configuration

```jsonc
// cosmo.json
{
  "url": "env:DATABASE_URL",
  "migrations": {
    "dir": "migrations", // relative to cosmo.json; default "migrations"
    "table": "cosmo_migrations", // the ledger; default "cosmo_migrations"
    "lockTimeout": 5000, // ms each statement waits for a lock; 0 = forever
    "statementTimeout": 0 // ms each statement may run; 0 (default) = no cap
  }
}
```

`--url`, `--config` and `--dir` override as every other command's flags do. With
no config and no flags the defaults above apply against `$DATABASE_URL`.

### Files

- **Name**: `<YYYYMMDDHHMMSS>_<slug>.sql`, UTC timestamp, slug `[a-z0-9_]+`. The
  file name is the migration's identity in the ledger; **lexical order is apply
  order**. Timestamps make parallel branches collide only when two people
  scaffold in the same second.
- **Only `.sql` files are considered**; a `.sql` file whose name does not match
  the pattern is an error naming the file. Other files in the directory (a
  README) are ignored.
- **Directives** are `-- cosmo: <name>` comment lines in the leading comment
  block, before the first statement. Four exist: `-- cosmo: no-transaction`,
  `-- cosmo: squashes <first> .. <last>` (B216), `-- cosmo: lock-timeout <ms>`
  (B236, "Lock waits" below) and `-- cosmo: statement-timeout <ms>` (B411,
  "Statement timeouts" below). An unknown directive, or a directive after the
  first statement, is an error.
- **A squash file** stands for the files `first` through `last` (by name,
  inclusive, `.sql` optional), which were deleted when it was written. On a
  ledger holding both ends it is recorded as applied with no SQL run, and the
  range's rows are deleted in the same transaction, so they stop warning as
  `missing`; on a ledger holding none of the range it applies as any file; on a
  ledger holding part of it the run stops before anything, naming the end it
  lacks ("deploy the files up to the squash first"). It is never `out-of-order`.
  It may not sort inside its range, and a file of its range still on disk is
  refused. Rows in the range of a squash file on disk are not `missing`. When
  every applied row is `missing`, the `out-of-order` error suggests the
  directive instead of `--allow-out-of-order`. No `migrate forget`: the squash
  retires its rows.
- **pg_dump's `\restrict` / `\unrestrict` lines** (every pg_dump since the
  August 2025 minors) are skipped by the splitter: psql-only guards with no SQL
  effect, so a dump is a migration file as written (B216). Any other psql
  meta-command is refused.
- **Checksum**: sha256 over the file's bytes with `\r\n` normalized to `\n` and
  a leading U+FEFF dropped (git's autocrlf and an editor's BOM must not flip a
  checksum — B348), hex-encoded. A ledger row recorded before B348 over a file
  with a BOM holds the hash with it (`split.ts#legacyChecksum`); it counts as
  applied — whether the file kept the BOM or lost it — and the row stays as
  written: rewritten under the current checksum, it read as a modification to
  every older cosmo still migrating the database (a rolled-back deploy, a second
  service; B356). A rename (B293) matches either hash. Only `--repair`
  re-records a checksum. `cosmo.json`, the introspection cache and the artifact
  are read past a BOM as well.

### Ledger

```sql
CREATE TABLE IF NOT EXISTS "cosmo_migrations" (
  name        text        PRIMARY KEY,   -- the file name
  checksum    text        NOT NULL,      -- sha256 hex (see Files)
  applied_at  timestamptz NOT NULL DEFAULT now(),
  duration_ms integer     NOT NULL       -- 0 for baselined rows
);
```

Created lazily (unqualified — the connection's default schema) by `migrate` and
`migrate baseline`; `migrate status` is read-only and treats a missing ledger as
"nothing applied".

**Projects sharing a ledger (B264).** With `cosmo.json#project` set, the ledger
gains a nullable `project text` column (`ADD COLUMN IF NOT EXISTS`, on the write
path only; reads go through `to_jsonb(row)`, so `status` reads a ledger from
before it), every row this project writes carries it, and a run plans against
its own rows and the untagged ones (`ledger.ts#ownRows`): another project's rows
are neither `missing` nor an ordering constraint. Untagged rows whose file this
project has are claimed (tagged) when it writes — a ledger shared from before
the column, or before the project was named. A file whose name another project's
row holds is refused by name (the ledger's key is the file name): distinct
names, or a `migrations.table` of its own. Unnamed, a project sees only untagged
rows; two unnamed projects still read each other's history, and the out-of-order
refusal that follows says so before it offers the squash directive, which would
retire the other project's rows.

**`pull` excludes the ledger**: a relation whose name equals `migrations.table`,
in any schema, never becomes a base interface or a cache entry. It stays a plain
table for everything else (`FOR ALL TABLES` publications include it; the
live-query matcher ignores tables with no model).

### Statement execution

Every file is split into statements by a **SQL-aware splitter**
(`src/cli/migrate/split.ts`) — one code path for transactional and
no-transaction files alike, so errors always name the failing statement and the
splitter is exercised by every migration:

- Splits on `;` at top level. Never inside `'…'` (with `''` escapes), `E'…'`
  (backslash escapes), `"…"` identifiers, dollar-quoted bodies (`$$…$$`,
  `$tag$…$tag$`), `--` line comments, or `/* … */` block comments (nested, as
  Postgres nests them). A tag, like an identifier, takes any non-ASCII letter
  (Postgres's lexer counts every byte from 0x80 up as one): `$é$…$é$` holds its
  body (B410). String constants separated by whitespace holding a newline (`--`
  comments count) are one constant, and the continued segments keep the first
  one's kind: `E'x'` + newline + `'\';y'` is one `E` string (B410). Top level
  also means **outside parentheses** (a multi-action rule's `do also (…; …)`)
  and **outside a `BEGIN ATOMIC … END`** SQL-standard function body (Postgres
  14+), where a nested `CASE … END` counts toward the matching `END` — psql's
  lexer rules (B125). The keywords are words at token boundaries, never inside
  quotes or comments. Before this, the splitter broke both at their inner `;`,
  and a function body's trailing `END` then read as transaction control,
  pointing at the wrong opt-out.
- Statements that are empty after stripping comments and whitespace are dropped.
  A file with zero statements is an error.
- An unterminated quote, dollar body or block comment is an error naming the
  file and the line where the construct opened — detected **before** the
  connection is opened, along with every other validation in this section.
- A line beginning with `\` is a psql meta-command: error, "psql meta-commands
  are not SQL". `COPY … FROM STDIN` is likewise unsupported (error).
- **Transaction control is cosmo's**: a `BEGIN`/`START TRANSACTION`/`COMMIT`/
  `ROLLBACK`/`END` statement (first keyword, case-insensitive) in a
  transactional file is an error pointing at `-- cosmo: no-transaction`. In a
  no-transaction file they are allowed — the author has taken over.

Each statement runs through the driver as `sql.unsafe(text)` (no parameters,
prepared statements off — the simple protocol). A transactional file runs its
statements inside one `sql.begin(...)` with the ledger `INSERT` as the last
statement of the same transaction. A no-transaction file runs statement by
statement on the plain connection and inserts the ledger row after the last one
succeeds.

**A no-transaction file's own transactions** (B406). After its last statement,
and when one fails, the session is asked whether a transaction block is still
open (`SAVEPOINT` is refused outside one, `25P01`, and in a failed one,
`25P02`). A file that left its `BEGIN` without a `COMMIT` is rolled back and
fails by name —
`<file> left a transaction open: statements <b>–<n> rolled back with it, statements 1–<b−1> stayed applied; nothing recorded, the file stays pending`
— where it used to report the file applied while its ledger row joined the open
transaction and rolled back with it at the session's close (and a transactional
file after it ran inside that transaction too). A statement failing inside the
file's own transaction rolls that transaction back, and the message says so
(`it failed inside the transaction it opened: statements <b>–<n> rolled back with it, …`)
instead of claiming the statements before the failure stayed applied.

A file's session state is its own (B124). The ledger's schema is resolved once
at connect (`current_schema()`, before any file runs) and every ledger statement
names the table schema-qualified, so a file that sets `search_path` — a
`pg_dump` output starts `set_config('search_path', '', false)`, the usual
adoption path beside `baseline` — still records. `RESET ROLE` runs right before
the ledger insert, inside the file's transaction, so a file's `SET ROLE` to a
less privileged role never applies to it; `RESET SESSION AUTHORIZATION` runs
beside it (B409), for a file that sets one
(`pg_dump
--use-set-session-authorization` writes ownership that way), which
`RESET ROLE` leaves in place. After each file the session runs `RESET ALL`,
`RESET SESSION AUTHORIZATION` and `RESET ROLE` (`RESET ALL` leaves the last two
alone), so a plain `SET` — which outlives its transaction — never reaches the
next file. The migration SQL itself is untouched: a file that sets `search_path`
still gets it for its own statements.

### Lock waits (B236, decided 2026-10-02)

A migration statement that needs a table lock waits behind every transaction
holding a conflicting one, and while it waits its lock request queues every
later query on that table behind it: a metadata-only `ALTER TABLE … ADD COLUMN`
behind a 10 s report held every primary-key read of the table for up to 7 s, and
filled the pool. `migrate` used to wait with no timeout and print nothing until
the file finished.

- **`lock_timeout`** bounds each statement's wait: `migrations.lockTimeout`
  (default **5000** ms), over which a file's `-- cosmo: lock-timeout <ms>` wins;
  `0` waits as long as it takes. A transactional file sets it with `SET LOCAL`
  right after `BEGIN`; a no-transaction file with a session `SET`, which the
  `RESET ALL` after the file undoes.
- **Retry**: a transactional file whose statement trips it (`55P03`) rolled back
  cleanly, so it runs again after a jittered backoff doubling from ~0.5 s, up to
  **5 attempts** in all (`LOCK_ATTEMPTS`), each logged. A no-transaction file
  may have applied statements already, so it fails at once.
- **The blocker**: while a file runs, a second session asks `pg_blocking_pids`
  every second (sooner under a short timeout) and prints the sessions holding
  the lock whenever that set changes — pid, `application_name`, state, how long
  its transaction has been open, and its statement. The final failure names the
  last one seen and the three ways out: end it, raise `migrations.lockTimeout`,
  or `-- cosmo: lock-timeout 0`.
- The programmatic API takes `lockTimeout` beside `dryRun`.

### Statement timeouts (B411, decided 2026-10-09)

A production database or role commonly sets `statement_timeout` (say `30s`) as a
guard against runaway app queries. A migration used to inherit it: an index
build that ran in development failed in production with "canceling statement due
to statement timeout", on a cap nobody set for migrations.

- Each file runs with **`statement_timeout = 0`**, set beside `lock_timeout` the
  same way (`SET LOCAL` in a transactional file, a session `SET` undone by the
  `RESET ALL` in a no-transaction one). `lock_timeout` still bounds the
  dangerous part: waiting on locks the app needs.
- **`migrations.statementTimeout`** (ms, default `0`) caps every file; a file's
  `-- cosmo: statement-timeout <ms>` wins over it. The programmatic API takes
  `statementTimeout`.

**Shape hints.** Two errors a file's shape causes get a line naming the way out,
after the statement's error and outcome:

- `25001` (`CREATE INDEX CONCURRENTLY`, `VACUUM`, `REINDEX CONCURRENTLY`,
  `ALTER SYSTEM` … "cannot run inside a transaction block") in a transactional
  file:
  ``hint: this statement cannot run inside a transaction — put `-- cosmo: no-transaction` in the leading comment block of a file of its own``.
- `55P04` ("unsafe use of new value"), an enum value used in the transaction
  that added it:
  `hint: an enum value cannot be used in the transaction that
  adds it — move its first use into a later migration file`.

### `cosmo migrate`

1. Load config, resolve the URL, read the directory. A missing directory is an
   error ("no migrations directory at <path>; `cosmo migrate new <name>` creates
   it"); an empty one means nothing to do (exit 0).
2. Validate every file (names, directives, splitter) — all findings reported
   together, before any connection.
3. Connect (one session), take the **runner lock**,
   `CREATE TABLE IF NOT
   EXISTS` the ledger, read its rows. The lock is a
   session advisory lock in the two-key form,
   `(0x636f736d, hashtext(<the ledger's qualified name>))` — a fixed first key
   for cosmo keeps it clear of an application's one-key locks — taken by
   `migrate`, `--repair` and `baseline`, never by `status`. A second runner
   prints `cosmo migrate: waiting for another migrate run (pid <n>)` and waits
   with no timeout (a signal stops it, below); once the first ends, it reads the
   ledger that run left and applies only what is still pending — usually
   nothing, exit 0 (B178). The wait polls `pg_try_advisory_lock` rather than
   blocking in `pg_advisory_lock`: a statement blocked there holds a snapshot,
   and the holder's `CREATE INDEX CONCURRENTLY` waits for every older snapshot —
   each would wait on the other until the deadlock detector failed one. The lock
   is released when the session ends. It needs a direct or session-mode
   connection: a transaction-mode pooler cannot hold a session lock (a
   no-transaction file already needs one session). Runners racing to create the
   ledger outside the lock (a caller of an older cosmo) still race inside
   Postgres: the losers get a `23505` on the catalog (or `42P07`), which now
   means the table exists, and they carry on (B131). On Postgres 14 and later
   the session also sets `client_connection_check_interval = '1s'` (again after
   each file's `RESET ALL`), so the backend of a runner killed outright —
   SIGKILL, a lost container — aborts within a second instead of holding its
   locks until its statement ends. Postgres 13 has no such setting.
4. **Integrity**, all findings reported together, exit 4 on any (specs/cli.md
   "Exit codes"):
   - an applied file whose checksum differs from the ledger → "modified after
     apply". `--repair` re-records the current checksums for modified files
     (runs no SQL) and exits 0.
   - a pending file that sorts before the newest applied file → "out of order".
     `--allow-out-of-order` applies such files anyway, in lexical order among
     the pending set.
   - a ledger row with no file → **warning** only ("missing: <name>").
   - **a renamed file** (B293): a file with no ledger row whose checksum is a
     missing row's — one to one: exactly one such row and one such file carry it
     — is that file under a new name, the usual re-timing of a late-merged
     migration to sort after what already deployed. It is neither missing nor
     pending: the run re-records the row under the new name (one transaction, no
     SQL of the file's), printing
     `renamed <old> → <new> (the same file, applied under its old name; no SQL runs)`
     (`would record <old> → <new>` on `--dry-run`, which writes nothing). Two
     files with one body (two empty migrations) say nothing about which is the
     old one, and stay pending and missing. The ledger keys on the name; before
     this, the developer who had applied the file under its old name got
     `missing` plus `pending`, and the re-run failed on its own `CREATE TABLE`
     while `--repair` found "no modified files".
5. `--dry-run`: print the plan (each pending file, its statement count and
   transaction mode) and exit 0 — after step 4, which still fails.
6. Apply pending files in order. On the first failure: stop, print
   `cosmo migrate: <file> statement <n> (line <l>): <postgres message>` (the
   statement's first line as context), exit 4. A transactional file rolls back
   whole; a no-transaction file leaves its earlier statements applied and stays
   pending — the message says so and names the statement to resume from.
   - **Invalid indexes** (B176), for no-transaction files only (a failed build
     in a transactional file rolls back whole). A concurrent index build that
     fails or is interrupted leaves its index behind, INVALID: no plan uses it
     and a unique one enforces nothing, while `IF NOT EXISTS` skips it. Before
     the file runs, an invalid index whose name the file's statements mention
     refuses the file unrun —
     `<file>: index <schema.name> is INVALID (left by an earlier failed or interrupted build); IF NOT EXISTS would skip it — run DROP INDEX CONCURRENTLY <schema.name>; then re-run`
     — unless the file itself drops or rebuilds it (a `DROP INDEX` or `REINDEX`
     naming it). After the file, on success or failure, an invalid index that
     was not there before fails the file with no ledger row and the same
     `DROP INDEX CONCURRENTLY` instruction (appended to the statement's error
     when a statement failed). At the start of every run (`--dry-run` included)
     any other invalid index is one warning line and does not fail the run. An
     index another session is building right now, and a partitioned table's
     index waiting for its partitions, are not counted.
   - **Signals** (B179). While `migrate` holds its session, the first SIGINT or
     SIGTERM cancels the statement in flight through the driver (a
     CancelRequest) and sends nothing more: the transaction rolls back and the
     command prints
     `cosmo migrate: <signal> — cancelled <file> statement <n> (line <l>)`, the
     statement's first line, and what stayed (rolled back and pending; for a
     no-transaction file, which statements stayed applied, and any index it left
     INVALID), ends the session and exits **130**. Outside a file (the lock
     wait) it prints that no file was running. A statement that has not settled
     5 s after its cancel ends the session anyway; a second signal exits at
     once. The programmatic API installs no handler: a library leaves its host's
     signals alone.
7. **Race guard**, behind the lock: the ledger `INSERT` failing with `23505`
   (unique violation) means another runner applied that file first — a runner
   that took no lock (an older cosmo, a hand-inserted row). The transaction (DDL
   included) rolls back; exit 4 with "another runner applied <file>; re-run to
   continue". For a no-transaction file the same message applies but the DDL has
   already run. Two cosmo runners never get here: the lock serializes them, and
   the second applies nothing the first did.
8. After the files, on every run that got through them (not `--dry-run`, not
   `--repair`), whether or not a file applied: when the project names a
   publication (`cosmo.json#publication` or `--publication`), reconcile it as
   `cosmo subscription-setup` would, with the artifact the apps still run on —
   **adding only** (B221). That artifact is from before the migration: a table
   the migration renamed reads as missing, and the renamed one as covered by no
   model, while Postgres kept it published (membership follows the OID).
   Dropping it was the reconcile making things worse. A table it skips as
   missing gets "run `cosmo subscription-setup` after `cosmo generate`", which
   reconciles both ways against the current artifact. A table a migration
   dropped and recreated has left a table-list publication, and a running
   client's subscriptions on it would otherwise stay silent (`subscriptions.md`
   edge cases). The reconcile is a database step, not a pull step (B177): it
   runs first, regardless of `--no-pull` and of `models.base`, so a re-run
   repairs what a run that died after its files (a failed pull, a SIGKILL) left
   behind — "nothing to apply" no longer means nothing is done. A missing
   artifact is the one line B137 prints; a failure is printed and does not
   change the exit code. Then, after ≥ 1 file applied and unless `--no-pull`:
   run `pull` exactly as `cosmo pull` would with the same config (scaffold
   included), then evaluate `generate --check` and print its verdict — unless
   the ledger holds `missing` rows (B294). Those are migrations the database ran
   and this checkout lacks — usually another branch's, on a dev database shared
   across branches — and the pull would write their tables into this checkout's
   base file and stub them into its entry file. The hand-off is skipped with
   `cosmo migrate: the database has migrations this checkout lacks (<files>); not pulling — \`cosmo
   migrate reset\` rebuilds it from this checkout's
   files`on stderr (exit 0).`cosmo
   pull`itself warns with the same list and pulls. When`cosmo.json#subscription.tenantKey`is set and a table still lacks the
   identity`subscription-setup
   --tenant-key`provisions (a fresh database, or a
   migration that added a tenant-scoped table), the check is skipped instead:`pull`could not see the`(pk…,
   key)`unique that index adds, so the verdict
   would send the developer to`generate`and bake the gap into the artifact.
   The line names those tables and the order that closes it —`subscription-setup`, then`pull`and`generate`(backlog B86). Migrate does
   not provision them itself: that creates indexes and changes replica
   identities, the operator step`subscription-setup`owns. **Exit 0 regardless
   of drift** — the migration succeeded; the artifact is the developer's to-do
   and CI gates it with its own`generate
   --check`. A`pull` failure (write error) is exit 4.

Output per applied file: `applied <name> (<n> statements, <ms> ms)`.

### `cosmo migrate status`

Read-only. Lists every file and ledger row under one of: `applied`, `pending`,
`modified`, `out-of-order`, `renamed` (B293, with the name it applied under),
`missing`, each with its `applied_at` where there is one. Exit 1 when anything
is `pending`, `modified`, `out-of-order` or `renamed`; `missing` alone exits 0
(with the same warning `migrate` prints). 1 is the check's answer and nothing
else: a database that cannot be reached is 3, and an invalid file (file
validation, step 2, runs first) is 4 (B230).

### `cosmo migrate reset` (B294, decided 2026-10-06)

A development database rebuilt from this checkout's files — what a fresh CI
database plus `migrate` gives, in place:

1. Validate the files, as `migrate` does, before anything is dropped. When
   `cosmo.json` names a `seed` it needs the metadata artifact (`metadata` or
   `--metadata`); without one the command refuses (exit 2), dropping nothing.
2. **Guards.** Refused without `--force` (exit 4) when the URL's host is not
   this machine — `localhost`, `127.0.0.1`, `::1`, or a socket (no host, or a
   `host=` parameter that is a path) — or when the ledger holds another
   project's rows (`cosmo.json#project`, B264), whose schema the drop would take
   too. No `"dev": true` switch: the host is the fact that matters.
3. **Drop.** Every schema but the system's (`pg_catalog`, `information_schema`,
   `pg_toast`, the temp schemas) is dropped `CASCADE` in one transaction —
   extensions and the ledger with them — and `public` is created as `initdb`
   makes it (from Postgres 15 owned by `pg_database_owner` with `USAGE` for
   everyone; before, the connecting role's, open to everyone). With
   `--database`, the database itself is dropped (`WITH (FORCE)`) and created
   again from the server's `postgres` database — which therefore cannot reset
   itself this way, and Postgres says so. Either way, what is not in the
   migrations (an extension a container image preinstalled) is gone, as it is on
   a fresh CI database.
4. **Apply every file** exactly as `migrate` does, the publication reconcile and
   the pull hand-off (unless `--no-pull`) included.
5. **Seed**, when `cosmo.json` names one, as `cosmo seed` does.

No down migrations stay a non-goal: reset is the way back for a database that
ran another branch's files.

### `cosmo migrate new <name>`

Validates the slug, creates the directory if missing, writes
`<UTC now>_<slug>.sql`:

```sql
-- <file name>
-- Applied by `cosmo migrate` inside one transaction. For statements that
-- cannot run in a transaction block (CREATE INDEX CONCURRENTLY, …), put
-- `-- cosmo: no-transaction` on a line above the first statement.
```

Prints the path. Refuses to overwrite an existing file.

### `cosmo migrate baseline`

For adopting migrations on a database that already carries the schema. Requires
an **empty ledger**; otherwise exit 4 pointing at `--force`, which marks only
the pending files. Inserts one row per present file (current checksum,
`duration_ms` 0) in a single transaction, runs no migration SQL, and prints each
`baselined <name>`. Runs file validation first. No files → "nothing to
baseline", exit 0.

### Programmatic API: `cosmo/migrate`

_Built 2026-09-25_ (the Decisions table had called it "additive later"). A
second package entry, so an application that only queries never loads the file
reader and the splitter:

```ts
import { migrate, MigrationError, migrationStatus } from 'cosmo/migrate';

migrate({ url, dir, table, dryRun, allowOutOfOrder, log });
// → { applied: { name, statements, ms }[], pending: string[], missing: string[],
//     squashed: string[], renamed: { from, to }[] }
migrationStatus({ url, dir, table });
// → { applied, pending, modified, outOfOrder, missing, squashed, blocked,
//     renamed, current }
subscriptionSetup({
  url,
  metadata,
  publication,
  replicaIdentityFull,
  tenantKey,
  log,
});
// → void; `cosmo subscription-setup` (B190)
```

- **The same core as the CLI**, not a second runner: `applyMigrations` and
  `readStatus` in `src/cli/migrate/mod.ts` return structured results, and the
  CLI formats them. Files, splitter, per-file transactions, checksums,
  out-of-order refusal, the race guard and every message are shared.
- **Options, not config.** No `cosmo.json` is read. `dir` resolves against the
  working directory (default `migrations`), `table` must be an identifier
  (default `cosmo_migrations`), and `url` is required. A bad option rejects
  before anything connects.
- **Values, not output.** Silent unless `log` is given; `log` receives the lines
  the CLI prints, the missing-file warnings included. `pending` is the dry run's
  plan; `missing` names ledger rows without a file (not an error, as on the
  CLI); `renamed` the files re-recorded under a new name (B293).
  `migrationStatus` returns what `status` prints, and `current` is its exit 0:
  nothing pending, modified, out of order, renamed or squash-recordable.
- **`MigrationError`** for every refusal (a `CliError` underneath, so the CLI
  prints it unchanged). A failed statement sets `file`, `statement` (1-based)
  and `line`, and the driver's error is its `cause` (`cause.code` is the
  SQLSTATE). A lost ledger race sets `file` and `cause`. Validation and
  integrity failures carry only the message, which lists every finding.
- **Not exported:** `--repair`, `baseline` and `new`, which are operator actions
  on a ledger or a working tree, and step 8 — the pull hand-off, which rewrites
  project files, and the publication reconcile. `applyMigrations` stays
  migrations-only (it takes the runner lock, B178): a caller that wants the
  artifact checked runs `generate --check`, and one whose app uses live queries
  runs `subscriptionSetup` after it (B177).
- **`subscriptionSetup`** (_built 2026-09-30, B190_): the `subscription-setup`
  command's body as a function, for the same caller — a test suite's scratch
  database, which a live-query test needs published. It takes the artifact value
  (`metadata`, what `createClient` takes) instead of a path; the publication
  defaults to `metadata.publication ?? 'cosmo'`, as the client resolves it.
  Options are checked before anything connects; every refusal is a
  `MigrationError` (a driver error rides as `cause`). `--drop-slot`, `--narrow`
  and `--all-tables` stay on the command line (operator actions). Like
  `migrate`, it installs no signal handlers (the CLI passes `signals: true` to
  the shared body).

## Decisions

| Decision             | Choice                                                                                           | Why                                                                                                                                                                                                                                                                                                                                                                                            |
| -------------------- | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Source of truth      | Hand-written SQL files; DB follows; `pull` follows DB                                            | Keeps `cli.md`'s DB-owns-structure model intact; no diff engine to trust; Postgres features (partial indexes, generated columns, PostGIS) need no cosmo vocabulary.                                                                                                                                                                                                                            |
| Surface              | CLI (`migrate`, `status`, `new`, `baseline`); `cosmo/migrate` for `migrate` + `status`           | Schema changes are an operator action; a boot-time hook multiplies runners (see race guard). A test suite migrating a scratch database is the one caller outside a deploy step, and it wants values, not exit codes.                                                                                                                                                                           |
| After apply          | Publication reconcile on every run; auto `pull`, then report `generate --check`; exit 0 on drift | A recreated table must be published again before the apps notice, and a re-run must repair a run that died after its files (B177); the base file must follow the DB immediately; the artifact needs entry-file judgment, so it is reported, not forced. `--no-pull` opts out of the pull only.                                                                                                 |
| File naming          | `YYYYMMDDHHMMSS_slug.sql`, lexical order, up-only                                                | Parallel branches rarely collide; sequential integers renumber at every merge. No downs — forward-fix.                                                                                                                                                                                                                                                                                         |
| Transactions         | One per file with the ledger row inside; `-- cosmo: no-transaction` opt-out                      | Failure leaves nothing behind. Concurrent-index statements reject transaction blocks, hence the explicit opt-out with its documented risk.                                                                                                                                                                                                                                                     |
| Integrity            | Checksums + out-of-order fail; `--repair` / `--allow-out-of-order`                               | Silent re-ordering and edited history are the classic migration foot-guns; both are visible errors with an explicit override.                                                                                                                                                                                                                                                                  |
| Missing applied file | Warn, do not fail                                                                                | Squashing/deleting old history is legitimate housekeeping; it stays visible in `status` without blocking deploys.                                                                                                                                                                                                                                                                              |
| Races                | A session advisory lock serializes runners; the ledger PK stays as a backstop                    | Revisited 2026-09-30 (B178): most schema files collide in the catalog (`CREATE` → `23505`/`42P07`, `ADD COLUMN` → `42701`) before the ledger insert, so the loser reported a catalog error and "the file stays pending" for a file the winner applied, and a no-transaction file had no guard at all. Waiting and then reading the ledger is the right answer for "one migrator per instance". |
| Ledger location      | Unqualified `cosmo_migrations` (the connection's default schema), excluded from `pull`           | One table, no `CREATE SCHEMA` privilege needed, no stray `CosmoMigration` model. Name configurable.                                                                                                                                                                                                                                                                                            |
| Statement handling   | Split every file with a SQL-aware splitter                                                       | One execution path; per-statement error reports; the splitter is exercised by every migration so it cannot rot. No-tx files need it regardless.                                                                                                                                                                                                                                                |
| Baseline             | Empty-ledger only, `--force` marks pending                                                       | Its purpose is adoption; on a live ledger it would be "skip these", a misuse magnet.                                                                                                                                                                                                                                                                                                           |
| Drift exit code      | 0                                                                                                | `migrate`'s exit code answers "did the migration apply"; CI already runs `generate --check` as its own gate.                                                                                                                                                                                                                                                                                   |
| Example              | `examples/blog` moves from `schema.sql` to `migrations/`                                         | The dogfood runs `cosmo migrate` on Node and Deno in CI, including one no-transaction file, and `pull` must still reproduce the committed base.                                                                                                                                                                                                                                                |

## Edge cases

- **Two files with the same timestamp** (scaffolded in the same second on two
  branches): different slugs, both valid; lexical order decides (slug order).
  Identical names cannot coexist in one directory.
- **A file applied, then renamed**: the ledger row is `missing` (warning) and
  the renamed file is `pending`; applying it re-runs the SQL. That is the
  documented consequence of renaming history — `--repair` does not rename rows.
- **Modified file that is also out of order**: reported under both headings;
  `--repair` fixes the checksum and the out-of-order state remains.
- **Ledger present, directory empty**: every row is `missing`; `status` warns
  and exits 0; `migrate` has nothing to apply and exits 0.
- **A no-transaction file fails at statement 3 of 5**: statements 1–2 stay
  applied, no ledger row, file stays `pending`. Re-running re-executes 1–2 — the
  file must be written idempotently (`IF NOT EXISTS`), which the scaffold header
  says. This is the trade the opt-out buys.
- **A concurrent build failed or was killed** (a duplicate under
  `CREATE UNIQUE INDEX CONCURRENTLY`, a SIGKILL mid-build): the index stays,
  INVALID. The failing run names it; the re-run refuses the file until it is
  dropped (or the file drops it itself), because `IF NOT EXISTS` would record
  the file over an index that enforces nothing (B176).
- **`generate --check` cannot run after pull** (entry file references a base
  that vanished — a hard error, not a stale hash): printed as drift with the
  error text; `migrate` still exits 0 — the schema change landed.
- **Ledger table name collides with a user table**: `pull` will hide that table.
  The name is configurable; the collision is the user's to resolve.
- **Dollar quotes with tags containing `$`** and `$1`-style placeholders inside
  function bodies: the splitter treats `$…$` only as a dollar-quote opener when
  the tag follows Postgres's rule — a letter or `_` (any non-ASCII character
  counts as a letter, B410), then letters, digits and `_` — or is empty; a bare
  `$1` is ordinary text.
- **Very large files**: read whole; no streaming. Migration files are code.
- **`--dry-run` with an unreachable database**: fails at connect (exit 3) — the
  plan needs the ledger. File validation errors are reported before that.

## Runtime and CLI obligations

- `src/cli/migrate/` — `mod.ts` (commands), `split.ts` (splitter), `ledger.ts`
  (DDL, read, insert), `api.ts` (`cosmo/migrate`, re-exported by
  `src/migrate.ts` and the package's `./migrate` export). `main.ts` dispatches
  `migrate` and its subcommands; `config.ts` validates
  `migrations.dir`/`migrations.table`.
- `pull.ts`/`introspect.ts` skip the ledger relation by name.
- Tests: `tests/unit/split_test.ts` (every quoting form, nested comments,
  unterminated constructs, meta-command and transaction-control detection — no
  Postgres); `tests/integration/migrate_test.ts` (apply, per-file rollback on
  failure, no-transaction partial failure and resume, checksum/out-of-order/
  missing states and their overrides, `status` exit codes, `new`, `baseline` and
  `--force`, the race guard via two connections, the pull hand-off and the
  `--no-pull` opt-out, ledger exclusion from `pull`);
  `tests/integration/migrate_api_test.ts` (`cosmo/migrate`: option checks,
  status before any migrate, dry run, the result and the log, a failing
  statement's `MigrationError` fields and `cause`, integrity and
  `allowOutOfOrder`, a missing file, a custom ledger, the defaults). The 100%
  line/branch gate covers all of it.
- `examples/blog`: `schema.sql` becomes `migrations/<ts>_initial_schema.sql`; a
  second no-transaction file adds a concurrent index (no model change, so the
  committed base file still round-trips); README and CI replace `psql -f` with
  `pnpm exec cosmo migrate`; `deno task` gets the same.
- Docs: `docs/migrations.md` (workflow, the no-transaction contract, adopting an
  existing database with `baseline`, CI gating with `status`), linked from
  `docs/README.md` and `docs/from-prisma.md`'s migration rows.

## Interactions

- **`cli.md`**: the "No migrations" non-goal is amended to "no models → DB
  flow"; `pull` gains the ledger exclusion. `migrate` reuses `pull`'s entry
  point and `generate --check`'s verdict.
- **`metadata.md`**: unchanged — the artifact still holds no migration state;
  the ledger is a database table.
- **`subscriptions.md`**: the publication includes the ledger; the matcher has
  no model for it and drops its events. Durable slots (`durable-slots.md`) are
  unaffected: DDL is not a row change.
