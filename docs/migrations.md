# Migrations

cosmo's schema workflow keeps the database as the source of truth. You write
schema changes as plain SQL files; `cosmo migrate` applies the pending ones in
order, records each in a ledger table, and then runs `cosmo pull` so the
generated base interfaces follow the database. Nothing is generated from your
TypeScript models toward the database, and there is no diff engine: the SQL you
review is the SQL that runs. The contract is
[`specs/migrations.md`](../specs/migrations.md).

## The loop

```sh
cosmo migrate new add_post_tags     # scaffolds migrations/20260904121000_add_post_tags.sql
#   write the SQL
cosmo migrate                       # applies it, then pull + generate --check
#   edit src/models.ts if the new table or column needs semantics
cosmo generate                      # refresh the artifact
```

A migration file is one or more SQL statements:

```sql
-- 20260904121000_add_post_tags.sql
ALTER TABLE posts ADD COLUMN tags text[] NOT NULL DEFAULT '{}';
CREATE INDEX posts_tags_idx ON posts USING gin (tags);
```

`migrate` runs each file **in its own transaction** with the ledger row as the
last statement, so a failing file leaves nothing behind: neither its DDL nor a
record of it. The error names the file, the statement and its line:

```
cosmo migrate: 20260904121000_add_post_tags.sql statement 2 (line 3): relation "posts_tags_idx" already exists
  CREATE INDEX posts_tags_idx ON posts USING gin (tags)
  rolled back; the file stays pending
```

After its files, every run reconciles the publication when `cosmo.json` names
one, whether or not a file applied: a table a migration drops and recreates has
left it, and every live query on it in a running app would otherwise stay silent
(see [live queries](live-queries.md)). Because it runs every time, a re-run
repairs a publication that a run which died after its files left behind. The
reconcile only adds: it runs on the artifact from before the migration, so a
table the migration renamed looks like one no model covers, and Postgres has
kept it published anyway. It says which tables it skipped, and that
`cosmo subscription-setup` after `cosmo generate` finishes the job — that run,
on the current artifact, also drops tables no model covers any more. Then, when
at least one file applied, `migrate` re-runs `pull` (so `src/models.base.ts` and
the cache follow the new schema, and any new table gets an entry-file stub) and
prints the `generate --check` verdict. The verdict is information, not an exit
code: the migration succeeded, and regenerating the artifact is your next step.
`--no-pull` skips the pull and the check; the publication reconcile still runs.

With `tenantKey` (or `subscription.tenantKey`) set, the replica identities
`subscription-setup` provisions are not in your migrations, so the first
`migrate` of a tenant-scoped table pulls before they exist. It then names those
tables and the key you set, and skips the check; run `cosmo subscription-setup`,
then `cosmo pull` and `cosmo generate`.

## Files

- Names are `<YYYYMMDDHHMMSS>_<slug>.sql`, UTC, slug in `a-z`, `0-9`, `_`.
  Lexical order is apply order. `migrate new` writes the timestamp for you.
- Only `.sql` files are read; anything else in the directory is ignored. A
  `.sql` file with an unexpected name is an error.
- Every file is validated before anything connects: the name, the directives,
  and a SQL-aware split into statements that respects strings, `E'…'` escapes,
  quoted identifiers, dollar-quoted bodies and nested comments. An unterminated
  quote is reported with the line it opened on. psql meta-commands (`\connect`)
  and `COPY … FROM STDIN` are not supported.
- `BEGIN`/`COMMIT` inside a file is an error: cosmo owns the transaction. To
  take it over, see the next section.
- Line endings and a leading byte-order mark are not content: a file checked out
  CRLF, or saved with a BOM by an editor on Windows, keeps the checksum it
  applied with. A ledger row an older cosmo recorded over a BOM is matched too,
  and left as written, so that older cosmo keeps reading its own hash.
- The directory and the ledger table name come from `cosmo.json`:

```jsonc
{
  "migrations": {
    "dir": "migrations", // default; relative to cosmo.json
    "table": "cosmo_migrations", // default
    "lockTimeout": 5000, // default; ms a statement waits for a lock (0 = forever)
    "statementTimeout": 0 // default; ms a statement may run (0 = no cap)
  }
}
```

`--dir` overrides the directory. The ledger table never becomes a model: `pull`
skips it by name.

## Statements that refuse a transaction

`CREATE INDEX CONCURRENTLY` (and a few other statements) cannot run inside a
transaction block. Opt the file out with a directive in its leading comments:

```sql
-- 20260904130000_posts_author_idx.sql
-- cosmo: no-transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS posts_author_idx ON posts (author_id);
```

The statements then run one by one on a plain connection, and the ledger row is
written after the last one. The trade is explicit: if statement 3 of 5 fails,
statements 1 and 2 stay applied, no ledger row is written, and the file stays
pending. Re-running re-executes statements 1 and 2, so write them idempotently
(`IF NOT EXISTS`). The error message says exactly which statements ran. In a
no-transaction file you may also write your own `BEGIN`/`COMMIT`. A file that
leaves its `BEGIN` without a `COMMIT` fails by name (`left a transaction open`)
and is rolled back, with nothing recorded: its ledger row would have joined that
transaction and been rolled back with it. A failure inside your own `BEGIN`
rolls back what that transaction ran, and the message says which statements
before it stayed applied.

A transactional file whose statement refuses a transaction block fails with a
hint naming this directive. So does the other common shape error: an enum value
added by `ALTER TYPE … ADD VALUE` cannot be used until the transaction that
added it commits, so the hint says to move its first use into a later file.

`IF NOT EXISTS` alone is not enough for a concurrent index. A
`CREATE INDEX CONCURRENTLY` that fails (a duplicate under `UNIQUE`) or is
interrupted leaves its index behind as INVALID: no query uses it, and a unique
one enforces nothing. On the re-run, `IF NOT EXISTS` would skip it. So cosmo
checks. The failing run names the index it left. The re-run refuses the file
until the index is gone:

```
cosmo migrate: 20260904130000_accounts_email.sql: index public.accounts_email_key is INVALID (left by an earlier failed or interrupted build); IF NOT EXISTS would skip it — run DROP INDEX CONCURRENTLY public.accounts_email_key; then re-run
```

Drop it as the message says, or have the file drop it first
(`DROP INDEX CONCURRENTLY IF EXISTS …;` above the `CREATE`). Every run also
warns about any other invalid index it finds.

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
sessions (`?application_name=api-web`, [observability](observability.md)) makes
the blocker line say which service holds the lock.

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

## Squashing history

A long history can be replaced by one file holding the schema it built. Dump the
schema (as above, `--exclude-table` included), name the range it replaces in its
leading comments, and delete the files it replaces:

```sql
-- cosmo: squashes 20260101000000_users .. 20260904140000_backfill
CREATE TABLE public.users (…);
```

The names are the first and last files of the range, with or without `.sql`;
every file between them is part of it. What `migrate` does with the squash
depends on the database:

- **A database that ran the whole range** (its ledger holds both ends): the
  squash is recorded as applied without running, and the range's ledger rows are
  deleted in the same transaction, so `missing` warnings for them stop.
- **A fresh database** (none of the range): the squash applies like any file.
- **A database that ran only part of the range**: an error. Deploy the original
  files up to the end of the range first — from the commit before the squash —
  then the squash.

A squash file is never `out-of-order`, it may not sort inside its own range, and
a file of the range still on disk is refused (both would apply on a fresh
database). Files after the range keep applying as before. Without the directive,
a dump that sorts before the applied history is `out-of-order`, and when every
applied file is gone from disk the error says to add the directive rather than
`--allow-out-of-order`, which would run the whole schema over itself.

## From code: `cosmo/migrate`

A test suite that builds a scratch database, or a script that owns its own
deploy step, can run the same migrator as a function instead of a subprocess:

```ts
import { migrate, MigrationError, migrationStatus } from 'cosmo/migrate';

const url = process.env.DATABASE_URL!;

const { applied } = await migrate({ url, dir: 'migrations' });
for (const file of applied) {
  console.log(`${file.name}: ${file.statements} statements, ${file.ms} ms`);
}

const status = await migrationStatus({ url });
if (!status.current) {
  throw new Error(`pending: ${status.pending.join(', ')}`);
}
```

It is `cosmo migrate` without the command line around it. The same files, the
same ledger and the same rules: one transaction per file with its ledger row,
checksums, and out-of-order files refused unless `allowOutOfOrder: true`. Every
input is an option, and no `cosmo.json` is read. `dir` defaults to `migrations`
under the working directory, `table` to `cosmo_migrations`, `lockTimeout` to
5000 ms, `statementTimeout` to 0 (no cap), and `dryRun: true` returns the files
a run would apply in `pending`. The call is silent unless you pass `log`, which
receives the lines the CLI would print.

A failure rejects with a `MigrationError`. When a statement failed, the error
says where, and carries the database's error as `cause`:

```ts
try {
  await migrate({ url });
} catch (error) {
  if (error instanceof MigrationError && error.file !== undefined) {
    // e.g. 20260101000300_broken.sql, statement 2 at line 3: 42P01
    console.error(error.file, error.statement, error.line, error.cause);
  }
  throw error;
}
```

Some things stay on the command line. The operator actions (`--repair`,
`baseline`, `new`) are not exported. Neither is the hand-off after an apply: the
pull and `generate --check` rewrite project files, and the publication reconcile
belongs to `subscription-setup`. If your app uses live queries, run
`subscriptionSetup()` after `migrate()`, so that a table the migration recreated
is published again (and a fresh scratch database gets its publication at all):

```ts
import { subscriptionSetup } from 'cosmo/migrate';
import { metadata } from './cosmo.metadata.ts';

await migrate({ url });
await subscriptionSetup({ url, metadata });
```

It is `cosmo subscription-setup` as a function, taking the artifact itself
rather than a path. The publication defaults to the artifact's (`cosmo.json`'s
`publication`, else `cosmo`), `replicaIdentityFull` and `tenantKey` are the
command's flags, and `log` receives its lines. A refusal rejects with a
`MigrationError`, with the database's error as `cause` where there is one.
Neither function touches the process's signal handlers; the CLI's SIGINT
handling is the CLI's.

Several migrators, one per instance at boot, take turns on the same lock the CLI
takes. It is still not a boot hook, since every instance but the first only
waits.

## Working as a team

Two branches that each add a model meet in four files: the entry file you edit,
and three that cosmo writes — `models.base.ts`, `models.base.meta.json` and
`cosmo.metadata.json` (its `sourceHash` line conflicts on every such merge).
Merge the files you own by hand: the SQL files and the entry file. Resolve the
generated ones by regenerating, never by hand:

```sh
git checkout --theirs models.base.ts models.base.meta.json cosmo.metadata.json
cosmo migrate --no-pull       # applies the other branch's files to your database
cosmo pull                    # rewrites the base file from the database
cosmo generate                # rewrites the artifact from the merged entry file
```

To keep diffs and merge tools out of them, mark them generated:

```gitattributes
src/models.base.ts           linguist-generated=true eol=lf
src/models.base.meta.json    linguist-generated=true eol=lf
src/cosmo.metadata.json      linguist-generated=true eol=lf
src/cosmo.metadata.ts        eol=lf
```

`eol=lf` keeps the generated files byte-identical to what `cosmo generate`
writes on every machine. cosmo compares with line endings normalised anyway — a
CRLF checkout (Git for Windows' default) of a current artifact passes
`generate --check` — but a diff tool or a formatter may not.

**A late merge.** A migration is named by when it was created, not by when it
merges. When an older branch's file lands after a newer one deployed, it sorts
before an applied migration, and every environment that ran the newer one
refuses it as `out-of-order`. Before merging, rename it to now — `git mv`, the
same body under a later timestamp:

```sh
git mv migrations/20261001090000_tags.sql migrations/20261006120000_tags.sql
```

A database that already applied it under the old name (yours) sees the same body
under a new name and moves the ledger row (`renamed`), running nothing.
`--allow-out-of-order` is for the other case: the file already deployed
somewhere under its old name.

**One dev database, several branches.** Switch branches against a database that
ran the other branch's migrations, and its tables are in the database but not in
your files. `migrate` notices — the ledger holds files this checkout lacks
(`missing`) — and does not pull them into your base file:

```
cosmo migrate: the database has migrations this checkout lacks (20261005090000_tags.sql); not pulling — `cosmo migrate reset` rebuilds it from this checkout's files
```

`cosmo pull` says the same and pulls anyway. `cosmo migrate reset` puts the
database back in step with the branch: it drops every schema (or, with
`--database`, the database itself), applies every file of this checkout, pulls,
and runs the seed when `cosmo.json` names one. It refuses a database that is not
on this machine, or whose ledger another project shares, without `--force`.
There are no down migrations; reset is the way back.

## CI

```sh
cosmo migrate status          # exit 1 if anything is pending or modified
cosmo migrate --dry-run       # validates every file, prints the plan, applies nothing
cosmo migrate                 # apply (a deploy step)
cosmo generate --check        # the artifact matches the models
```

A pull request's job runs the history against a fresh database and holds the
committed files to it. `migrate` re-pulls the base file, so a stale or
hand-resolved base file shows up as a diff, by name:

```sh
createdb app_ci
DATABASE_URL=postgres://…/app_ci cosmo migrate
cosmo generate --check
git diff --exit-code          # the base file the migrations produce is the one committed
```

Only a check's finding exits 1. A usage or `cosmo.json` mistake exits 2, a
database that cannot be reached exits 3, and a command that ran and failed exits
4, so a script can branch on what happened
([specs/cli.md "Exit codes"](../specs/cli.md)):

```sh
cosmo migrate status
case $? in
  0) echo "up to date" ;;
  1) cosmo migrate ;;           # pending files: apply them
  *) exit 1 ;;                  # the check itself could not run
esac
```

`status` and `--dry-run` both run the full file validation, so a broken
migration file fails a pull request before it reaches a database.

A migration and the build that reads it are two deploys, and they can land in
either order. `client.$verify()` is the check for that
([Errors](errors.md#asking-first-instead-of-finding-out)): one catalog statement
that says whether this build's artifact matches the database it just connected
to, which is worth awaiting at boot or in a readiness probe when a release
migrates.
