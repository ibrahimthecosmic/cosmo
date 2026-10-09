# Migrations: The loop

Part of [Migrations](README.md).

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
(see [live queries](../live-queries/README.md)). Because it runs every time, a
re-run repairs a publication that a run which died after its files left behind.
The reconcile only adds: it runs on the artifact from before the migration, so a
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
