# Migrations: From code: cosmo/migrate

Part of [Migrations](README.md).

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
