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

After a successful run with at least one file applied, `migrate` re-runs `pull`
(so `src/models.base.ts` and the cache follow the new schema, and any new table
gets an entry-file stub), reconciles the publication when `cosmo.json` names one
(a table a migration drops and recreates has left it, and every live query on it
in a running app would otherwise stay silent — see
[live queries](live-queries.md)), and prints the `generate --check` verdict. The
verdict is information, not an exit code: the migration succeeded, and
regenerating the artifact is your next step. `--no-pull` skips the hand-off.

With `subscription.tenantKey` set, the identity indexes `subscription-setup`
creates are not in your migrations, so the first `migrate` of a tenant-scoped
table pulls before they exist. It then names those tables and skips the check;
run `cosmo subscription-setup`, then `cosmo pull` and `cosmo generate`.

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
- The directory and the ledger table name come from `cosmo.json`:

```jsonc
{
  "migrations": {
    "dir": "migrations", // default; relative to cosmo.json
    "table": "cosmo_migrations" // default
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
no-transaction file you may also write your own `BEGIN`/`COMMIT`.

## What the ledger enforces

The ledger stores a sha256 of every applied file. `migrate` and `status` check
it and refuse to continue when history has been rewritten:

| State          | Meaning                                                          | `migrate`                             | `status` |
| -------------- | ---------------------------------------------------------------- | ------------------------------------- | -------- |
| `pending`      | On disk, not in the ledger                                       | applies it                            | exit 1   |
| `modified`     | Applied, but the file's checksum differs from the ledger         | error; `--repair` re-records          | exit 1   |
| `out-of-order` | Pending, but sorts before an already-applied file (a late merge) | error; `--allow-out-of-order` applies | exit 1   |
| `missing`      | In the ledger, no file on disk (squashed or renamed history)     | warning, continues                    | exit 0   |

`--repair` only re-records checksums; it applies nothing. Renaming an applied
file makes the old name `missing` and the new one `pending`, and applying it
would run its SQL again. Keep applied file names stable.

Two deploys running `migrate` against one database at the same time serialize on
the ledger's primary key. The loser's transaction, DDL included, rolls back, and
it exits non-zero with `another runner applied <file>; re-run to continue`. A
no-transaction file has no such protection; its message says its statements ran
twice.

## Adopting migrations on an existing database

Put the current schema into a first migration file, then tell the ledger it is
already applied:

```sh
pg_dump --schema-only --no-owner "$DATABASE_URL" > migrations/20260904000000_initial_schema.sql
cosmo migrate baseline        # records every present file; runs no SQL
cosmo migrate status          # exit 0: nothing pending
```

`baseline` refuses a non-empty ledger. `--force` records only the files the
ledger lacks, for the rare case of a database that was hand-patched to match a
later file.

A fresh database (a CI job, a new developer) needs no baseline: `cosmo migrate`
creates the ledger and applies every file from the start.

## CI

```sh
cosmo migrate status          # exit 1 if anything is pending or modified
cosmo migrate --dry-run       # validates every file, prints the plan, applies nothing
cosmo migrate                 # apply (a deploy step)
cosmo generate --check        # the artifact matches the models
```

`status` and `--dry-run` both run the full file validation, so a broken
migration file fails a pull request before it reaches a database.

A migration and the build that reads it are two deploys, and they can land in
either order. `client.$verify()` is the check for that
([Errors](errors.md#asking-first-instead-of-finding-out)): one catalog statement
that says whether this build's artifact matches the database it just connected
to, which is worth awaiting at boot or in a readiness probe when a release
migrates.
