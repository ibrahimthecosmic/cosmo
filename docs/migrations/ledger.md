# Migrations: What the ledger enforces

Part of [Migrations](README.md).

## What the ledger enforces

The ledger stores a sha256 of every applied file. `migrate` and `status` check
it and refuse to continue when history has been rewritten:

| State          | Meaning                                                          | `migrate`                             | `status` |
| -------------- | ---------------------------------------------------------------- | ------------------------------------- | -------- |
| `pending`      | On disk, not in the ledger                                       | applies it                            | exit 1   |
| `modified`     | Applied, but the file's checksum differs from the ledger         | error; `--repair` re-records          | exit 1   |
| `out-of-order` | Pending, but sorts before an already-applied file (a late merge) | error; `--allow-out-of-order` applies | exit 1   |
| `renamed`      | Pending, with the checksum of a `missing` row: the file, renamed | re-records the row, runs nothing      | exit 1   |
| `missing`      | In the ledger, no file on disk (deleted history, another branch) | warning, continues; no pull hand-off  | exit 0   |
| `squash`       | A squash file whose whole range the ledger holds                 | records it, retires the range's rows  | exit 1   |
| `blocked`      | A squash file whose range the ledger holds only part of          | error: deploy up to the squash first  | exit 1   |

`--repair` only re-records checksums; it applies nothing. Renaming an applied
file, its body unchanged, is recognized: the ledger row moves to the new name
(`renamed <old> → <new>`) and nothing runs again. Two files with the same body
are ambiguous and stay `pending` and `missing`.

Two deploys running `migrate` against one database at the same time take turns.
`migrate` holds a session advisory lock for its run, and the second one prints
`cosmo migrate: waiting for another migrate run (pid <n>)`, waits, then applies
only what is still pending. Usually nothing is left, and it exits 0. That lock
needs a direct or session-mode connection: point `migrate` at the database or a
session-mode pooler, not a transaction-mode one. The ledger's primary key stays
as a backstop against a runner that takes no lock. That runner's transaction
rolls back, and it exits with
`another runner applied <file>; re-run to
continue`.

## Waiting for a lock

`ALTER TABLE` takes a lock that waits for every transaction already reading the
table, and while it waits, every new query on that table waits behind it. Behind
a ten-minute report, a column add that takes a millisecond is a ten-minute
outage. So each migration statement waits at most `migrations.lockTimeout` (5 s
by default) for its lock, and `migrate` says who it is waiting for:

```
cosmo migrate: 20261002090000_flag.sql statement 1 is waiting for a lock held by pid 4242 (reports, idle in transaction, transaction open 37 s): select … from posts …
cosmo migrate: 20261002090000_flag.sql: a lock wait passed lock_timeout (5000 ms) — rolled back; retrying in 412 ms (attempt 2 of 5)
```

A file that trips the timeout rolled back, so it is retried, up to five attempts
with a growing pause between them; the app's queries run in the gaps. If the
lock never frees, the run fails naming the session that held it, and the file
stays pending. A no-transaction file is not retried, since some of its
statements may have applied.

A migration that must wait however long it takes (a maintenance window, a table
nothing else touches) says so in its leading comments:

```sql
-- cosmo: lock-timeout 0
ALTER TABLE posts ALTER COLUMN body SET STORAGE external;
```

Any other number there is that file's timeout in milliseconds. Naming the app's
sessions (`?application_name=api-web`,
[observability](../observability/README.md)) makes the blocker line say which
service holds the lock.

## Long statements

A production database or role often sets `statement_timeout` to stop runaway app
queries. Migrations do not inherit it: each file runs with
`statement_timeout = 0`, so an index build that took a minute in development
does not die in production on a cap nobody set for it. `lock_timeout` still
bounds the dangerous part, waiting on locks the app needs. To cap migrations
anyway, set `migrations.statementTimeout` (milliseconds), or give one file its
own:

```sql
-- cosmo: statement-timeout 600000
CREATE INDEX posts_body_idx ON posts USING gin (to_tsvector('english', body));
```

## Stopping a migration

Ctrl-C (SIGINT) or SIGTERM stops the statement on the server too, not just the
command. `migrate` cancels the statement in flight, and the file's transaction
rolls back and releases its locks. It then prints what happened and exits 130:

```
cosmo migrate: SIGINT — cancelled 20260904140000_backfill.sql statement 2 (line 4)
  ALTER TABLE widgets ADD COLUMN score double precision NOT NULL DEFAULT random()
  rolled back; the file stays pending
```

For a no-transaction file, the message says which statements stayed applied. A
second Ctrl-C exits at once. On Postgres 14 and later, a `migrate` killed
outright (SIGKILL, a lost container) is noticed by the server within a second,
and its statement is rolled back rather than left running.

## Adopting migrations on an existing database

Put the current schema into a first migration file, then tell the ledger it is
already applied:

```sh
pg_dump --schema-only --no-owner --exclude-table=cosmo_migrations \
  "$DATABASE_URL" > migrations/20260904000000_initial_schema.sql
cosmo migrate baseline        # records every present file; runs no SQL
cosmo migrate status          # exit 0: nothing pending
```

`--exclude-table` keeps the ledger out of the dump (`cosmo migrate` creates it
itself, and a dump that creates it fails on a fresh database with
`relation "cosmo_migrations" already exists`). The dump is a migration file as
written: pg_dump's `\restrict` / `\unrestrict` lines (every pg_dump since the
August 2025 minor releases) are skipped, and any other psql meta-command is
refused.

`baseline` refuses a non-empty ledger. `--force` records only the files the
ledger lacks, for the rare case of a database that was hand-patched to match a
later file.

A fresh database (a CI job, a new developer) needs no baseline: `cosmo migrate`
creates the ledger and applies every file from the start.
