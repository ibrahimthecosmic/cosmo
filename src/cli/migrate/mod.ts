// `cosmo migrate` (specs/migrations.md): hand-written SQL files applied in
// lexical order, one transaction per file with the ledger row inside it
// (`-- cosmo: no-transaction` opts out), a checksummed ledger that turns an
// edited or late-merged file into an error, and `status` / `new` /
// `baseline` around it. The pull hand-off after a successful apply is the
// caller's (`main.ts` builds it from the config) — this module knows files,
// the ledger and the driver.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import type { Sql } from 'postgres';
import { CliError } from '../config.ts';
import {
  ensureLedger,
  insertLedgerRow,
  type LedgerRow,
  type Queryable,
  readLedger,
  updateChecksum,
} from './ledger.ts';
import {
  checksum,
  isCopyFromStdin,
  isTransactionControl,
  parseDirectives,
  type SplitError,
  splitStatements,
  type Statement,
} from './split.ts';

export interface MigrationFile {
  /** The file name — the migration's identity in the ledger. */
  name: string;
  path: string;
  checksum: string;
  noTransaction: boolean;
  statements: Statement[];
}

const FILE_NAME = /^\d{14}_[a-z0-9_]+\.sql$/;
const byName = <T extends { name: string }>(a: T, b: T): number =>
  a.name < b.name ? -1 : 1;
const SLUG = /^[a-z0-9_]+$/;

/** Read and validate every `.sql` file in `dir` (specs/migrations.md
 * "Files"): the name pattern, the directives, the splitter, transaction
 * control inside a transactional file, `COPY … FROM STDIN`. Every finding is
 * reported together, before any connection is made. */
export function loadMigrationFiles(dir: string): MigrationFile[] {
  if (!existsSync(dir)) {
    throw new CliError(
      `cosmo migrate: no migrations directory at ${dir} ` +
        '(`cosmo migrate new <name>` creates it)',
    );
  }
  const problems: string[] = [];
  const files: MigrationFile[] = [];
  const entries = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
    .map((entry) => entry.name)
    .sort();
  for (const name of entries) {
    if (!FILE_NAME.test(name)) {
      problems.push(
        `${name}: file name must be <YYYYMMDDHHMMSS>_<slug>.sql (slug: a-z, 0-9, _)`,
      );
      continue;
    }
    const path = join(dir, name);
    const source = readFileSync(path, 'utf8');
    try {
      const directives = parseDirectives(source);
      const statements = splitStatements(source);
      if (statements.length === 0) {
        problems.push(`${name}: no statements`);
        continue;
      }
      for (const statement of statements) {
        if (isCopyFromStdin(statement.text)) {
          problems.push(
            `${name} (line ${statement.line}): COPY … FROM STDIN is not supported`,
          );
        } else if (
          !directives.noTransaction && isTransactionControl(statement.text)
        ) {
          problems.push(
            `${name} (line ${statement.line}): cosmo owns the transaction of a ` +
              'migration file; to manage it yourself add `-- cosmo: ' +
              'no-transaction` above the first statement',
          );
        }
      }
      files.push({
        name,
        path,
        checksum: checksum(source),
        noTransaction: directives.noTransaction,
        statements,
      });
    } catch (error) {
      // parseDirectives/splitStatements throw SplitError only.
      const split = error as SplitError;
      problems.push(`${name} (line ${split.line}): ${split.message}`);
    }
  }
  if (problems.length > 0) {
    throw new CliError(
      `cosmo migrate: invalid migration files in ${dir}:\n  ` +
        problems.join('\n  '),
    );
  }
  return files;
}

export interface Plan {
  applied: { file: MigrationFile; row: LedgerRow }[];
  /** Files with no ledger row, in apply order (out-of-order ones excluded). */
  pending: MigrationFile[];
  /** Applied files whose checksum no longer matches the ledger. */
  modified: { file: MigrationFile; row: LedgerRow }[];
  /** Pending files that sort before the newest ledger row. */
  outOfOrder: MigrationFile[];
  /** Ledger rows with no file on disk. */
  missing: LedgerRow[];
}

export function planMigrations(
  files: MigrationFile[],
  rows: LedgerRow[],
): Plan {
  const byName = new Map(rows.map((row) => [row.name, row]));
  const fileNames = new Set(files.map((file) => file.name));
  // `readLedger` orders by name, so the newest row is the last.
  const newest = rows.length === 0 ? undefined : rows[rows.length - 1].name;
  const plan: Plan = {
    applied: [],
    pending: [],
    modified: [],
    outOfOrder: [],
    missing: rows.filter((row) => !fileNames.has(row.name)),
  };
  for (const file of files) {
    const row = byName.get(file.name);
    if (row !== undefined) {
      (row.checksum === file.checksum ? plan.applied : plan.modified).push({
        file,
        row,
      });
    } else if (newest !== undefined && file.name < newest) {
      plan.outOfOrder.push(file);
    } else {
      plan.pending.push(file);
    }
  }
  return plan;
}

interface ConnectionOptions {
  url: string;
  dir: string;
  /** The ledger table name (validated as an identifier by config.ts). */
  table: string;
  log: (line: string) => void;
  /** Warnings (stderr): the missing-file notices. */
  warn: (line: string) => void;
}

export interface MigrateOptions extends ConnectionOptions {
  dryRun: boolean;
  repair: boolean;
  allowOutOfOrder: boolean;
  /** Runs after ≥ 1 file applied unless the caller passed `--no-pull`: the
   * pull hand-off + `generate --check` verdict (specs/migrations.md step 8). */
  afterApply?: () => Promise<void>;
}

/** One session, no pool: a no-transaction file's statements (an author's
 * own BEGIN/COMMIT, a SET LOCAL) must share a connection, and the driver
 * refuses transaction control on a pooled one. The ledger's
 * `CREATE TABLE IF NOT EXISTS` raises a NOTICE on every run after the first;
 * it is not for the user's terminal. */
function connect(url: string): Sql {
  return postgres(url, { prepare: false, max: 1, onnotice: () => {} });
}

function warnMissing(plan: Plan, options: ConnectionOptions): void {
  for (const row of plan.missing) {
    options.warn(
      `cosmo migrate: missing: ${row.name} is in the ledger but not in ${options.dir}`,
    );
  }
}

/** Apply the pending files (specs/migrations.md "`cosmo migrate`"). Returns
 * the exit code; every failure is a `CliError` with the file, statement and
 * line named. */
export async function migrate(options: MigrateOptions): Promise<number> {
  const files = loadMigrationFiles(options.dir);
  const sql = connect(options.url);
  let applied = 0;
  try {
    await ensureLedger(sql, options.table);
    const plan = planMigrations(files, await readLedger(sql, options.table));
    warnMissing(plan, options);

    if (options.repair) {
      for (const { file } of plan.modified) {
        await updateChecksum(sql, options.table, file.name, file.checksum);
        options.log(`repaired ${file.name}`);
      }
      options.log(
        plan.modified.length === 0
          ? 'cosmo migrate --repair: no modified files'
          : `cosmo migrate --repair: ${plan.modified.length} checksum(s) ` +
            're-recorded; run `cosmo migrate` to apply pending files',
      );
      return 0;
    }

    const problems: string[] = [];
    for (const { file } of plan.modified) {
      problems.push(
        `${file.name} was modified after it was applied (checksum differs ` +
          'from the ledger; `--repair` re-records it)',
      );
    }
    if (!options.allowOutOfOrder) {
      for (const file of plan.outOfOrder) {
        problems.push(
          `${file.name} is pending but sorts before an applied migration ` +
            '(`--allow-out-of-order` applies it anyway)',
        );
      }
    }
    if (problems.length > 0) {
      throw new CliError(
        `cosmo migrate: integrity check failed:\n  ${problems.join('\n  ')}`,
      );
    }

    const toApply = options.allowOutOfOrder
      ? [...plan.pending, ...plan.outOfOrder].sort(byName)
      : plan.pending;

    if (options.dryRun) {
      for (const file of toApply) {
        options.log(
          `would apply ${file.name} (${file.statements.length} statements, ` +
            `${file.noTransaction ? 'no-transaction' : 'one transaction'})`,
        );
      }
      options.log(`cosmo migrate --dry-run: ${toApply.length} pending`);
      return 0;
    }

    for (const file of toApply) {
      const ms = await applyFile(sql, options.table, file);
      applied++;
      options.log(
        `applied ${file.name} (${file.statements.length} statements, ${ms} ms)`,
      );
    }
    options.log(
      applied === 0
        ? 'cosmo migrate: nothing to apply'
        : `cosmo migrate: ${applied} applied`,
    );
  } finally {
    await sql.end();
  }
  if (applied > 0 && options.afterApply !== undefined) {
    await options.afterApply();
  }
  return 0;
}

/** One file: its statements then the ledger row, inside one transaction
 * unless the file opted out. Failures name the statement; a `23505` on the
 * ledger insert is another runner having applied the file first. */
async function applyFile(
  sql: Sql,
  table: string,
  file: MigrationFile,
): Promise<number> {
  const started = Date.now();
  // Which step failed: a statement index, or -1 for the ledger insert.
  let current = -1;
  const run = async (tx: Queryable): Promise<void> => {
    for (let index = 0; index < file.statements.length; index++) {
      current = index;
      await tx.unsafe(file.statements[index].text);
    }
    current = -1;
    await insertLedgerRow(tx, table, {
      name: file.name,
      checksum: file.checksum,
      durationMs: Date.now() - started,
    });
  };
  try {
    if (file.noTransaction) await run(sql);
    else await sql.begin((tx) => run(tx));
  } catch (error) {
    const message = (error as Error).message;
    if (current === -1) {
      const race = (error as { code?: string }).code === '23505';
      const twice = file.noTransaction
        ? ' (a no-transaction file: its statements ran twice)'
        : '';
      // deno-coverage-ignore-start -- the race (23505, both modes) has a
      // fixture; a ledger insert failing for any other reason (privileges
      // revoked mid-run) does not.
      const reason = race
        ? `another runner applied ${file.name}; re-run to continue${twice}`
        : `${file.name}: recording the ledger row failed: ${message}`;
      // deno-coverage-ignore-stop
      throw new CliError(`cosmo migrate: ${reason}`);
    }
    const statement = file.statements[current];
    const firstLine = statement.text.split('\n')[0];
    throw new CliError(
      `cosmo migrate: ${file.name} statement ${
        current + 1
      } (line ${statement.line}): ${message}\n  ${firstLine}` +
        (file.noTransaction && current > 0
          ? `\n  no-transaction file: statements 1–${current} stayed applied and ` +
            'the file stays pending; make them idempotent and re-run'
          : file.noTransaction
          ? '\n  no-transaction file: nothing recorded; the file stays pending'
          : '\n  rolled back; the file stays pending'),
    );
  }
  return Date.now() - started;
}

/** `cosmo migrate status` — read-only listing; exit 1 when anything is
 * pending, modified or out of order. */
export async function migrateStatus(
  options: ConnectionOptions,
): Promise<number> {
  const files = loadMigrationFiles(options.dir);
  const sql = connect(options.url);
  let plan: Plan;
  try {
    plan = planMigrations(files, await readLedger(sql, options.table));
  } finally {
    await sql.end();
  }
  const lines: { name: string; text: string }[] = [];
  const at = (row: LedgerRow): string => row.appliedAt.toISOString();
  for (const { file, row } of plan.applied) {
    lines.push({
      name: file.name,
      text: `applied       ${file.name}  ${at(row)}`,
    });
  }
  for (const { file, row } of plan.modified) {
    lines.push({
      name: file.name,
      text: `modified      ${file.name}  ${
        at(row)
      }  (checksum differs from the ledger)`,
    });
  }
  for (const file of plan.pending) {
    lines.push({ name: file.name, text: `pending       ${file.name}` });
  }
  for (const file of plan.outOfOrder) {
    lines.push({
      name: file.name,
      text: `out-of-order  ${file.name}  (sorts before an applied migration)`,
    });
  }
  for (const row of plan.missing) {
    lines.push({
      name: row.name,
      text: `missing       ${row.name}  ${
        at(row)
      }  (in the ledger, not in ${options.dir})`,
    });
  }
  lines.sort(byName);
  for (const line of lines) options.log(line.text);
  const blocking = plan.pending.length + plan.modified.length +
    plan.outOfOrder.length;
  options.log(
    `cosmo migrate status: ${plan.applied.length} applied, ` +
      `${plan.pending.length} pending, ${plan.modified.length} modified, ` +
      `${plan.outOfOrder.length} out-of-order, ${plan.missing.length} missing`,
  );
  return blocking === 0 ? 0 : 1;
}

export interface NewOptions {
  dir: string;
  name: string;
  /** Injectable clock (tests). */
  now?: Date;
  log: (line: string) => void;
}

/** `cosmo migrate new <name>` — scaffold `<UTC now>_<slug>.sql`. */
export function migrateNew(options: NewOptions): number {
  if (!SLUG.test(options.name)) {
    throw new CliError(
      `cosmo migrate new: '${options.name}' is not a valid name (a-z, 0-9, _)`,
    );
  }
  const now = options.now ?? new Date();
  const stamp = now.toISOString().replace(/\D/g, '').slice(0, 14);
  const name = `${stamp}_${options.name}.sql`;
  const path = join(options.dir, name);
  if (existsSync(path)) {
    throw new CliError(`cosmo migrate new: ${path} already exists`);
  }
  mkdirSync(options.dir, { recursive: true });
  writeFileSync(
    path,
    `-- ${name}
-- Applied by \`cosmo migrate\` inside one transaction. For statements that
-- cannot run in a transaction block (CREATE INDEX CONCURRENTLY, …), put
-- \`-- cosmo: no-transaction\` on a line above the first statement, and
-- write them idempotently: a failure mid-file leaves the earlier ones applied.

`,
  );
  options.log(`cosmo migrate new: ${path}`);
  return 0;
}

export interface BaselineOptions extends ConnectionOptions {
  force: boolean;
}

/** `cosmo migrate baseline` — record every present file as applied without
 * running it; empty ledger required unless `--force` (which marks only the
 * pending ones). */
export async function migrateBaseline(
  options: BaselineOptions,
): Promise<number> {
  const files = loadMigrationFiles(options.dir);
  const sql = connect(options.url);
  try {
    await ensureLedger(sql, options.table);
    const rows = await readLedger(sql, options.table);
    if (rows.length > 0 && !options.force) {
      throw new CliError(
        `cosmo migrate baseline: the ledger already has ${rows.length} row(s); ` +
          '`--force` baselines only the files it lacks',
      );
    }
    const plan = planMigrations(files, rows);
    warnMissing(plan, options);
    const toMark = [...plan.pending, ...plan.outOfOrder].sort(byName);
    if (toMark.length === 0) {
      options.log('cosmo migrate baseline: nothing to baseline');
      return 0;
    }
    await sql.begin(async (tx) => {
      for (const file of toMark) {
        await insertLedgerRow(tx, options.table, {
          name: file.name,
          checksum: file.checksum,
          durationMs: 0,
        });
      }
    });
    for (const file of toMark) options.log(`baselined ${file.name}`);
    options.log(`cosmo migrate baseline: ${toMark.length} recorded`);
    return 0;
  } finally {
    await sql.end();
  }
}
