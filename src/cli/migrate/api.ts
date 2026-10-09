// `cosmo/migrate` (specs/migrations.md "Programmatic API"): `cosmo migrate`
// and `cosmo migrate status` as functions that return values, for the one
// caller outside a deploy step — a test suite migrating its scratch database.
// The same core the CLI formats (`mod.ts`), minus the operator actions
// (`--repair`, `baseline`, `new`) and the pull hand-off, which writes project
// files. No config file is read: every input is an option.
import { resolve } from 'node:path';
import {
  CliError,
  DEFAULT_MIGRATIONS_DIR,
  DEFAULT_MIGRATIONS_TABLE,
  IDENTIFIER,
} from '../config.ts';
import {
  applyMigrations,
  MigrationError,
  type Plan,
  readStatus,
} from './mod.ts';
import { subscriptionSetup as reconcile } from '../subscription.ts';
import type { CosmoMetadata } from '../../types/metadata.ts';

export { MigrationError };

export interface MigrationOptions {
  /** The database to migrate. */
  url: string;
  /** The migrations directory, resolved against the working directory
   * (default `migrations`). */
  dir?: string;
  /** The ledger table, an identifier (default `cosmo_migrations`). */
  table?: string;
  /** The project this one is (`cosmo.json#project`, B264): its ledger rows
   * are tagged, and another project's rows in a shared ledger are not its
   * history. */
  project?: string;
}

export interface MigrateOptions extends MigrationOptions {
  /** Report what would apply; apply nothing. */
  dryRun?: boolean;
  /** Apply pending files that sort before an applied one. */
  allowOutOfOrder?: boolean;
  /** Each statement's `lock_timeout`, milliseconds (default 5000; `0` waits
   * as long as it takes). A transactional file that trips it is retried, up
   * to five attempts; a file's `-- cosmo: lock-timeout` wins. */
  lockTimeout?: number;
  /** Each statement's `statement_timeout`, milliseconds (default `0`: no
   * cap, whatever the server's or the role's own); a file's
   * `-- cosmo: statement-timeout` wins. */
  statementTimeout?: number;
  /** The lines `cosmo migrate` prints, one per call. Silent by default. */
  log?: (line: string) => void;
}

export interface AppliedMigration {
  /** The file name — the migration's identity in the ledger. */
  name: string;
  statements: number;
  ms: number;
}

export interface MigrateResult {
  /** Files applied by this call, in order. Empty on a dry run. */
  applied: AppliedMigration[];
  /** A dry run: the files a real run would apply, in order. */
  pending: string[];
  /** Ledger rows whose file is not in `dir`. Not an error: the file may have
   * been squashed or moved. */
  missing: string[];
  /** Squash files recorded as applied by this call, their ranges' rows
   * retired (`-- cosmo: squashes`, docs/migrations.md "Squashing history"). */
  squashed: string[];
  /** Files re-recorded under a new name by this call — the same file,
   * renamed after it applied; no SQL ran (B293). On a dry run, the renames
   * a real run would record. */
  renamed: { from: string; to: string }[];
}

export interface LedgerEntry {
  name: string;
  appliedAt: Date;
}

export interface MigrationStatus {
  applied: LedgerEntry[];
  /** Files with no ledger row, in apply order. */
  pending: string[];
  /** Applied files whose contents changed since (checksum mismatch). */
  modified: LedgerEntry[];
  /** Pending files that sort before an applied one. */
  outOfOrder: string[];
  /** Ledger rows with no file in `dir` (less those a squash file stands
   * for). */
  missing: LedgerEntry[];
  /** Squash files to be recorded as applied: the ledger holds the range
   * each squashes. */
  squashed: string[];
  /** Squash files the ledger holds only part of the range for. */
  blocked: string[];
  /** Files renamed since they applied (a ledger row's checksum, one to
   * one): `migrate` re-records them under the new name (B293). */
  renamed: { from: string; to: string }[];
  /** Nothing pending, modified, out of order, renamed or squash-recordable
   * — what `cosmo migrate status` exits 0 on. */
  current: boolean;
}

function connection(
  options: MigrationOptions,
  verb: string,
): { url: string; dir: string; table: string; project?: string } {
  if (options === null || typeof options !== 'object') {
    throw new MigrationError({
      message: `cosmo ${verb}: options must be an object`,
    });
  }
  if (typeof options.url !== 'string' || options.url === '') {
    throw new MigrationError({ message: `cosmo ${verb}: \`url\` is required` });
  }
  if (options.dir !== undefined && typeof options.dir !== 'string') {
    throw new MigrationError({
      message: `cosmo ${verb}: \`dir\` must be a string`,
    });
  }
  const table = options.table ?? DEFAULT_MIGRATIONS_TABLE;
  if (typeof table !== 'string' || !IDENTIFIER.test(table)) {
    throw new MigrationError({
      message:
        `cosmo ${verb}: \`table\` must be an identifier (letters, digits, _)`,
    });
  }
  if (
    options.project !== undefined &&
    (typeof options.project !== 'string' || options.project === '')
  ) {
    throw new MigrationError({
      message: `cosmo ${verb}: \`project\` must be a non-empty string`,
    });
  }
  return {
    url: options.url,
    dir: resolve(options.dir ?? DEFAULT_MIGRATIONS_DIR),
    table,
    project: options.project,
  };
}

/** Apply every pending migration file, each in its own transaction with its
 * ledger row, and resolve with what ran. Rejects with a `MigrationError`:
 * invalid files and a failed integrity check before anything runs; a failing
 * statement with `file`, `statement`, `line` and the driver's error as
 * `cause`, its file rolled back. */
export async function migrate(options: MigrateOptions): Promise<MigrateResult> {
  const target = connection(options, 'migrate');
  const { lockTimeout, statementTimeout } = options;
  for (
    const [name, value, zero] of [
      ['lockTimeout', lockTimeout, 'waits'],
      ['statementTimeout', statementTimeout, 'runs'],
    ] as const
  ) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
      throw new MigrationError({
        message:
          `cosmo migrate: \`${name}\` must be a whole number of milliseconds (0 ${zero} as long as it takes)`,
      });
    }
  }
  const log = options.log ?? (() => {});
  const result = await applyMigrations({
    ...target,
    log,
    warn: log,
    dryRun: options.dryRun === true,
    repair: false,
    allowOutOfOrder: options.allowOutOfOrder === true,
    lockTimeout,
    statementTimeout,
  });
  return {
    applied: result.applied,
    pending: result.wouldApply.map((file) => file.name),
    missing: result.missing.map((row) => row.name),
    squashed: result.squashed,
    renamed: result.renamed,
  };
}

const entry = (
  { file, row }: Plan['applied'][number],
): LedgerEntry => ({ name: file.name, appliedAt: row.appliedAt });

/** The ledger against the files in `dir`, read-only. A database that has
 * never been migrated reads as every file pending. */
export async function migrationStatus(
  options: MigrationOptions,
): Promise<MigrationStatus> {
  const plan = await readStatus(connection(options, 'migrate status'));
  return {
    applied: plan.applied.map(entry),
    pending: plan.pending.map((file) => file.name),
    modified: plan.modified.map(entry),
    outOfOrder: plan.outOfOrder.map((file) => file.name),
    missing: plan.missing.map((row) => ({
      name: row.name,
      appliedAt: row.appliedAt,
    })),
    squashed: plan.squashed.map(({ file }) => file.name),
    blocked: plan.partial.map(({ file }) => file.name),
    renamed: plan.renamed.map(({ file, row }) => ({
      from: row.name,
      to: file.name,
    })),
    current: plan.pending.length + plan.modified.length +
        plan.outOfOrder.length + plan.squashed.length +
        plan.partial.length + plan.renamed.length === 0,
  };
}

export interface SubscriptionSetupOptions {
  /** The database whose publication to reconcile. */
  url: string;
  /** The artifact `cosmo generate` emitted — the one `createClient` takes.
   * Its table-backed models (and their translation tables) are what the
   * publication covers. */
  metadata: CosmoMetadata;
  /** The publication's name. Default: the artifact's
   * (`cosmo.json#publication`), else `cosmo` — what `createClient` resolves
   * with no `subscribe.publication`. */
  publication?: string;
  /** Tables to set `REPLICA IDENTITY FULL` on (`--replica-identity-full`). */
  replicaIdentityFull?: string[];
  /** The tenant column (`--tenant-key`, specs/subscription-index.md). */
  tenantKey?: string;
  /** The project the artifact belongs to (`cosmo.json#project`, B263): a
   * table another project recorded wanting is kept. */
  project?: string;
  /** Drop every table no model covers, whichever project wants it
   * (`--prune`). */
  prune?: boolean;
  /** The lines `cosmo subscription-setup` prints, one per call. Silent by
   * default. */
  log?: (line: string) => void;
}

/** `cosmo subscription-setup` as a function (B190): create or reconcile the
 * publication live queries stream from, as the CLI does after `migrate`. A
 * test suite's scratch database needs it before its first `subscribe` —
 * `migrate()` applies migrations only (B177). Resolves once the publication
 * covers the models' tables; rejects with a `MigrationError` (the driver's
 * error, if any, as `cause`). Leaves the process's signals alone. */
export async function subscriptionSetup(
  options: SubscriptionSetupOptions,
): Promise<void> {
  const verb = 'subscription-setup';
  if (options === null || typeof options !== 'object') {
    throw new MigrationError({
      message: `cosmo ${verb}: options must be an object`,
    });
  }
  if (typeof options.url !== 'string' || options.url === '') {
    throw new MigrationError({ message: `cosmo ${verb}: \`url\` is required` });
  }
  const metadata = options.metadata as unknown;
  if (
    metadata === null || typeof metadata !== 'object' ||
    typeof (metadata as { models?: unknown }).models !== 'object'
  ) {
    throw new MigrationError({
      message:
        `cosmo ${verb}: \`metadata\` must be the artifact \`cosmo generate\` emitted`,
    });
  }
  for (const key of ['publication', 'tenantKey', 'project'] as const) {
    const value = options[key];
    if (value !== undefined && (typeof value !== 'string' || value === '')) {
      throw new MigrationError({
        message: `cosmo ${verb}: \`${key}\` must be a non-empty string`,
      });
    }
  }
  const full = options.replicaIdentityFull ?? [];
  if (!Array.isArray(full) || full.some((t) => typeof t !== 'string')) {
    throw new MigrationError({
      message:
        `cosmo ${verb}: \`replicaIdentityFull\` must be an array of table names`,
    });
  }
  try {
    await reconcile({
      url: options.url,
      publication: options.publication ?? options.metadata.publication ??
        'cosmo',
      metadata: options.metadata,
      replicaIdentityFull: full,
      tenantKey: options.tenantKey,
      project: options.project,
      prune: options.prune === true,
      log: options.log ?? (() => {}),
    });
  } catch (error) {
    // A refusal of the command's own (a CliError) keeps its message; anything
    // else is the driver's, and rides as `cause`.
    throw error instanceof CliError
      ? new MigrationError({ message: error.message })
      : new MigrationError({
        message: `cosmo ${verb}: ${(error as Error).message}`,
        cause: error,
      });
  }
}
