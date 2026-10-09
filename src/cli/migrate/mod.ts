// `cosmo migrate` (specs/migrations.md): hand-written SQL files applied in
// lexical order, one transaction per file with the ledger row inside it
// (`-- cosmo: no-transaction` opts out), a checksummed ledger that turns an
// edited or late-merged file into an error, and `status` / `new` /
// `baseline` around it. The pull hand-off after a successful apply is the
// caller's (`main.ts` builds it from the config) — this module knows files,
// the ledger and the driver. `applyMigrations` and `readStatus` are the
// structured core the CLI formats and `cosmo/migrate` (src/migrate.ts,
// `api.ts`) returns as values.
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
import { CliError, DEFAULT_LOCK_TIMEOUT, UsageError } from '../config.ts';
import {
  dropStatement,
  type InvalidIndex,
  invalidIndexes,
  newIndexes,
} from '../indexes.ts';
import {
  CHECK_CONNECTION,
  guardSignals,
  Interrupted,
  interruption,
  type Interrupts,
  sessionLock,
  unguarded,
} from '../session.ts';
import {
  claimRows,
  ensureLedger,
  insertLedgerRow,
  type LedgerRow,
  ownRows,
  type Queryable,
  readLedger,
  resolveLedger,
  updateChecksum,
} from './ledger.ts';
import {
  checksum,
  firstKeyword,
  identifiers,
  isCopyFromStdin,
  isTransactionControl,
  legacyChecksum,
  parseDirectives,
  type SplitError,
  splitStatements,
  type Statement,
} from './split.ts';
import {
  clearInterval,
  monotonicNow,
  setInterval,
  setTimeout,
} from '../../runtime/timers.ts';
import { lookup } from '../../client/lookup.ts';

export interface MigrationFile {
  /** The file name — the migration's identity in the ledger. */
  name: string;
  path: string;
  checksum: string;
  /** The checksum a ledger row recorded before B348 holds for this file if
   * it applied with a BOM (split.ts#legacyChecksum). */
  legacyChecksum: string;
  noTransaction: boolean;
  statements: Statement[];
  /** `-- cosmo: squashes <first> .. <last>` (B216). */
  squashes?: { first: string; last: string };
  /** `-- cosmo: lock-timeout <ms>` (B236): over `migrations.lockTimeout`. */
  lockTimeout?: number;
  /** `-- cosmo: statement-timeout <ms>` (B411): over
   * `migrations.statementTimeout`. */
  statementTimeout?: number;
}

/** Whether `name` falls in a squash file's range. */
const squashedBy = (
  name: string,
  file: MigrationFile,
): boolean =>
  file.squashes !== undefined && name >= file.squashes.first &&
  name <= file.squashes.last;

const FILE_NAME = /^\d{14}_[a-z0-9_]+\.sql$/;
const byName = <T extends { name: string }>(a: T, b: T): number =>
  a.name < b.name ? -1 : 1;
const SLUG = /^[a-z0-9_]+$/;
/** The longest `migrate new` name (B418): a file name of 14 stamp digits,
 * `_`, the name and `.sql` stays well under 255 bytes. */
const MAX_MIGRATION_NAME = 200;
/** A dry run's name for a file's transaction mode, by `noTransaction`. A
 * lookup, not a ternary: the coverage merge drops one arm of that ternary
 * although each run of the suite takes both. */
const MODE: Record<string, string> = lookup({
  true: 'no-transaction',
  false: 'one transaction',
});

/** Every failure `migrate` reports: invalid files, a failed integrity check,
 * a statement that failed (with `file`, `statement` — 1-based — and `line`
 * set, and the driver's error as `cause`), a lost race for a ledger row. A
 * `CliError`, so the CLI prints the message as it always has. */
export class MigrationError extends CliError {
  /** The migration file the failure is in, when it is in one. */
  readonly file?: string;
  /** The failing statement's position in the file, 1-based. */
  readonly statement?: number;
  /** The failing statement's first line in the file. */
  readonly line?: number;

  /** One options object, like cosmo's other error classes (B231). */
  constructor(detail: {
    message: string;
    file?: string;
    statement?: number;
    line?: number;
    cause?: unknown;
  }) {
    super(
      detail.message,
      'cause' in detail ? { cause: detail.cause } : undefined,
    );
    this.name = 'MigrationError';
    if (detail.file !== undefined) this.file = detail.file;
    if (detail.statement !== undefined) this.statement = detail.statement;
    if (detail.line !== undefined) this.line = detail.line;
  }
}

/** Read and validate every `.sql` file in `dir` (specs/migrations.md
 * "Files"): the name pattern, the directives, the splitter, transaction
 * control inside a transactional file, `COPY … FROM STDIN`. Every finding is
 * reported together, before any connection is made. */
export function loadMigrationFiles(dir: string): MigrationFile[] {
  if (!existsSync(dir)) {
    throw new MigrationError({
      message: `cosmo migrate: no migrations directory at ${dir} ` +
        '(`cosmo migrate new <name>` creates it)',
    });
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
      if (directives.squashes !== undefined) {
        const { first, last } = directives.squashes;
        for (const end of [first, last]) {
          if (!FILE_NAME.test(end)) {
            problems.push(
              `${name}: \`-- cosmo: squashes\` names ${end}, which is not a migration file name`,
            );
          }
        }
        if (name >= first && name <= last) {
          problems.push(
            `${name}: a squash file cannot sort inside the range it squashes (${first} .. ${last})`,
          );
        }
      }
      files.push({
        name,
        path,
        checksum: checksum(source),
        legacyChecksum: legacyChecksum(source),
        noTransaction: directives.noTransaction,
        statements,
        ...(directives.squashes === undefined
          ? {}
          : { squashes: directives.squashes }),
        ...(directives.lockTimeout === undefined
          ? {}
          : { lockTimeout: directives.lockTimeout }),
        ...(directives.statementTimeout === undefined
          ? {}
          : { statementTimeout: directives.statementTimeout }),
      });
    } catch (error) {
      // parseDirectives/splitStatements throw SplitError only.
      const split = error as SplitError;
      problems.push(`${name} (line ${split.line}): ${split.message}`);
    }
  }
  // A squashed file still on disk would apply beside its squash on a fresh
  // database: the squash replaces it, so it goes.
  for (const squash of files.filter((file) => file.squashes !== undefined)) {
    for (const file of files) {
      if (file !== squash && squashedBy(file.name, squash)) {
        problems.push(
          `${file.name}: squashed by ${squash.name} — delete it (the squash file stands for it)`,
        );
      }
    }
  }
  if (problems.length > 0) {
    throw new MigrationError({
      message: `cosmo migrate: invalid migration files in ${dir}:\n  ` +
        problems.join('\n  '),
    });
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
  /** Ledger rows with no file on disk — less those a squash file on disk
   * stands for. */
  missing: LedgerRow[];
  /** Squash files the ledger holds every end of the range for (B216): to
   * be recorded as applied, retiring `rows`, with no SQL run. */
  squashed: { file: MigrationFile; rows: LedgerRow[] }[];
  /** Squash files the ledger holds only part of the range for: the ends it
   * lacks. */
  partial: { file: MigrationFile; lacking: string[] }[];
  /** Files renamed since they applied (B293): a file with no ledger row
   * whose checksum is a missing row's, one to one — the usual re-timing of
   * a late-merged migration. Re-recorded under the new name, no SQL run. */
  renamed: { file: MigrationFile; row: LedgerRow }[];
}

export function planMigrations(
  files: MigrationFile[],
  rows: LedgerRow[],
): Plan {
  const byName = new Map(rows.map((row) => [row.name, row]));
  const fileNames = new Set(files.map((file) => file.name));
  // `readLedger` orders by name, so the newest row is the last.
  const newest = rows.length === 0 ? undefined : rows[rows.length - 1].name;
  const squashes = files.filter((file) => file.squashes !== undefined);
  const plan: Plan = {
    applied: [],
    pending: [],
    modified: [],
    outOfOrder: [],
    missing: rows.filter((row) =>
      !fileNames.has(row.name) &&
      !squashes.some((squash) => squashedBy(row.name, squash))
    ),
    squashed: [],
    partial: [],
    renamed: [],
  };
  // A checksum names a rename only when exactly one missing row and one
  // unrecorded file carry it: two files with one body (an empty migration)
  // say nothing about which is which.
  const unrecorded = files.filter((file) =>
    !byName.has(file.name) && file.squashes === undefined
  );
  const once = <T>(items: T[], checksum: (item: T) => string) => {
    const counts = new Map<string, number>();
    for (const item of items) {
      counts.set(checksum(item), (counts.get(checksum(item)) ?? 0) + 1);
    }
    return (sum: string) => counts.get(sum) === 1;
  };
  // A file answers to either hash a row may hold for it (B348, B356).
  const oneFile = once(
    unrecorded.flatMap((file) => [file.checksum, file.legacyChecksum]),
    (sum) => sum,
  );
  const oneRow = once(plan.missing, (row) => row.checksum);
  const renamedFrom = new Map<string, LedgerRow>();
  for (const row of plan.missing) {
    if (oneRow(row.checksum) && oneFile(row.checksum)) {
      renamedFrom.set(row.checksum, row);
    }
  }
  plan.missing = plan.missing.filter((row) => !renamedFrom.has(row.checksum));
  for (const file of files) {
    const from = byName.has(file.name)
      ? undefined
      : renamedFrom.get(file.checksum) ??
        renamedFrom.get(file.legacyChecksum);
    // The same checksum is the same body, squash header and all: a squash
    // never matches a plain file.
    if (from !== undefined) {
      plan.renamed.push({ file, row: from });
      continue;
    }
    const row = byName.get(file.name);
    if (row === undefined && file.squashes !== undefined) {
      // A squash is never out-of-order: on a database that ran its range
      // it is recorded, not run; on one that ran none of it, it applies.
      const inRange = rows.filter((one) => squashedBy(one.name, file));
      const lacking = [file.squashes.first, file.squashes.last]
        .filter((end) => !byName.has(end));
      if (inRange.length === 0) plan.pending.push(file);
      else if (lacking.length === 0) {
        plan.squashed.push({ file, rows: inRange });
      } else plan.partial.push({ file, lacking });
      continue;
    }
    if (row !== undefined) {
      // A row an older cosmo hashed over the file's BOM is the same file
      // (B348), and stays as written: rewritten under the current hash, it
      // was a modification to every older cosmo still migrating this
      // database — a rolled-back deploy, a second service (B356). Only
      // `--repair` re-records a checksum.
      const legacy = row.checksum === file.legacyChecksum;
      (row.checksum === file.checksum || legacy ? plan.applied : plan.modified)
        .push({ file, row });
    } else if (newest !== undefined && file.name < newest) {
      plan.outOfOrder.push(file);
    } else {
      plan.pending.push(file);
    }
  }
  return plan;
}

export interface ConnectionOptions {
  url: string;
  dir: string;
  /** The ledger table name (validated as an identifier by config.ts). */
  table: string;
  log: (line: string) => void;
  /** Warnings (stderr): the missing-file notices. */
  warn: (line: string) => void;
  /** `cosmo.json#project` (B264): this project's ledger rows are tagged,
   * and another project's are not its history. */
  project?: string;
}

export interface MigrateOptions extends ConnectionOptions {
  dryRun: boolean;
  repair: boolean;
  allowOutOfOrder: boolean;
  /** Each statement's `lock_timeout`, ms (B236; `0` waits as long as it
   * takes). Default `DEFAULT_LOCK_TIMEOUT`; a file's directive wins. */
  lockTimeout?: number;
  /** Each statement's `statement_timeout`, ms (B411). Default `0`, no cap
   * whatever the server's own; a file's directive wins. */
  statementTimeout?: number;
  /** The wait before attempt `n + 1` of a file that tripped it (tests). */
  lockBackoff?: (attempt: number) => number;
  /** The CLI's session: SIGINT / SIGTERM cancel the statement in flight
   * (B179). The programmatic API leaves its host's signals alone. */
  signals?: boolean;
  /** Runs after every run that applied its files, whether or not there were
   * any (not a dry run, not a repair): the publication reconcile
   * (specs/migrations.md step 8, B177) — a re-run repairs what a run that
   * died after its files left behind. */
  afterRun?: () => Promise<void>;
  /** Runs after ≥ 1 file applied unless the caller passed `--no-pull`: the
   * pull hand-off + `generate --check` verdict (specs/migrations.md step 8). */
  afterApply?: () => Promise<void>;
}

/** The ledger rows this project plans against (B264): its own and the
 * untagged ones (`ownRows`) — after `claim`ing the untagged rows whose files
 * it has, when it writes. A file whose name another project recorded is a
 * problem, kept on the session (`foreign`): the ledger's key is the name. */
async function projectRows(
  session: Session,
  files: MigrationFile[],
  claim: boolean,
): Promise<LedgerRow[]> {
  const { sql, ledger, project } = session;
  let rows = await readLedger(sql, ledger);
  if (project !== undefined && claim) {
    const names = new Set(files.map((file) => file.name));
    const untagged = rows.filter((row) =>
      row.project === null && names.has(row.name)
    );
    if (untagged.length > 0) {
      await claimRows(sql, ledger, project, untagged.map((row) => row.name));
      rows = await readLedger(sql, ledger);
    }
  }
  const own = ownRows(rows, project);
  const theirs = new Map(
    rows.filter((row) => !own.includes(row)).map((row) => [row.name, row]),
  );
  const clashes = files.filter((file) => theirs.has(file.name)).map((file) =>
    `${file.name} is recorded in this ledger by project "${
      theirs.get(file.name)!.project
    }" — projects sharing a ledger need distinct file names; give this one its own \`migrations.table\``
  );
  if (clashes.length > 0) session.foreign = clashes;
  return own;
}

/** One session, no pool: a no-transaction file's statements (an author's
 * own BEGIN/COMMIT, a SET LOCAL) must share a connection, and the driver
 * refuses transaction control on a pooled one. The ledger's
 * `CREATE TABLE IF NOT EXISTS` raises a NOTICE on every run after the first;
 * it is not for the user's terminal. */
function connect(url: string): Sql {
  return postgres(url, { prepare: false, max: 1, onnotice: () => {} });
}

interface Session {
  sql: Sql;
  guard: Interrupts;
  /** The ledger's schema-qualified name. */
  ledger: string;
  /** The project its rows are tagged with (B264). */
  project?: string;
  /** Files whose names another project's rows hold (B264). */
  foreign?: string[];
  /** The session's backend, whose blockers the lock watch asks about. */
  pid?: number;
  url?: string;
  log?: (line: string) => void;
  /** The second session the lock watch asks on, opened on first need. */
  watcher?: Sql;
  /** The last blocker the watch reported, for the failure message. */
  blocker?: string;
}

/** The session of a run that writes the ledger (`migrate`, `--repair`,
 * `baseline`): connected, the orphan check set, the ledger resolved, and the
 * ledger's advisory lock held — a second runner waits here until the first
 * ends, then finds what it applied (B178). `status` takes no lock. */
async function openSession(
  options: ConnectionOptions & { signals?: boolean },
  command: string,
): Promise<Session> {
  const sql = connect(options.url);
  const guard = options.signals === true
    ? guardSignals(command, options.warn, sql)
    : unguarded;
  try {
    await guard.run(sql.unsafe(CHECK_CONNECTION));
    const ledger = await resolveLedger(sql, options.table);
    await sessionLock(
      sql,
      guard,
      ledger,
      (pids) =>
        options.log(
          `cosmo ${command}: waiting for another migrate run (pid ${pids})`,
        ),
    );
    const [{ pid }] = await guard.run(
      sql.unsafe('SELECT pg_backend_pid() AS pid'),
    );
    return {
      sql,
      guard,
      ledger,
      pid,
      url: options.url,
      log: options.log,
      project: options.project,
    };
  } catch (error) {
    await closeSession({ sql, guard, ledger: '' });
    throw stopped(guard, command, error);
  }
}

async function closeSession(session: Session): Promise<void> {
  try {
    await session.watcher?.end();
    await session.sql.end();
  } finally {
    session.guard.dispose();
  }
}

/** A failure after a signal is the interruption. What stays is what the
 * lines above it reported: every file they name as applied. */
function stopped(guard: Interrupts, command: string, error: unknown): unknown {
  return interruption(
    guard,
    error,
    (signal) =>
      `cosmo ${command}: ${signal} — stopped; no file was running, and every file reported applied above stays applied`,
  );
}

function warnMissing(plan: Plan, options: ConnectionOptions): void {
  for (const row of plan.missing) {
    options.warn(
      `cosmo migrate: missing: ${row.name} is in the ledger but not in ${options.dir}`,
    );
  }
}

/** What one `applyMigrations` run did. */
export interface ApplyResult {
  /** Files applied, in order (empty on a dry run or a repair). */
  applied: { name: string; statements: number; ms: number }[];
  /** A dry run: the files a real run would apply, in order. */
  wouldApply: MigrationFile[];
  /** Ledger rows with no file on disk (also passed to `warn`). */
  missing: LedgerRow[];
  /** Squash files recorded as applied, their ranges' rows retired (B216). */
  squashed: string[];
  /** Files re-recorded under a new name, no SQL run (B293). */
  renamed: { from: string; to: string }[];
}

/** Apply the pending files (specs/migrations.md "`cosmo migrate`"). Every
 * failure is a `MigrationError` with the file, statement and line named. */
export async function applyMigrations(
  options: Omit<MigrateOptions, 'afterApply'>,
): Promise<ApplyResult> {
  const files = loadMigrationFiles(options.dir);
  const session = await openSession(options, 'migrate');
  const { sql, guard, ledger } = session;
  const result: ApplyResult = {
    applied: [],
    wouldApply: [],
    missing: [],
    squashed: [],
    renamed: [],
  };
  try {
    await ensureLedger(sql, ledger, options.project);
    const rows = await projectRows(session, files, !options.dryRun);
    const plan = planMigrations(files, rows);
    warnMissing(plan, options);
    result.missing = plan.missing;
    if (plan.renamed.length > 0 && !options.dryRun) {
      await renameRows(session, plan.renamed);
    }
    for (const { file, row } of plan.renamed) {
      result.renamed.push({ from: row.name, to: file.name });
      options.log(
        `${
          options.dryRun ? 'would record' : 'renamed'
        } ${row.name} → ${file.name} (the same file, applied under its old name; no SQL runs)`,
      );
    }

    if (options.repair) {
      for (const { file } of plan.modified) {
        await updateChecksum(sql, ledger, file.name, file.checksum);
        options.log(`repaired ${file.name}`);
      }
      options.log(
        plan.modified.length === 0
          ? 'cosmo migrate --repair: no modified files'
          : `cosmo migrate --repair: ${plan.modified.length} checksum(s) ` +
            're-recorded; run `cosmo migrate` to apply pending files',
      );
      return result;
    }

    const problems: string[] = [...session.foreign ?? []];
    for (const { file } of plan.modified) {
      problems.push(
        `${file.name} was modified after it was applied (checksum differs ` +
          'from the ledger; `--repair` re-records it)',
      );
    }
    for (const { file, lacking } of plan.partial) {
      problems.push(
        `${file.name} squashes ${file.squashes!.first} .. ${
          file.squashes!.last
        }, but the ledger holds only part of that range (not ${
          lacking.join(' or ')
        }) — deploy the files up to the squash first, then the squash`,
      );
    }
    if (!options.allowOutOfOrder) {
      // Every applied file gone from disk: the history was replaced, and
      // the file is likely its squash — applying it would run the whole
      // schema over itself (B216).
      const replaced = rows.length > 0 && plan.missing.length === rows.length;
      for (const file of plan.outOfOrder) {
        problems.push(
          replaced
            ? `${file.name} is pending but sorts before an applied migration, and no applied migration's file is on disk — ${
              options.project === undefined
                ? `if another project migrates this database with the same ledger, those are its rows: give each project a \`project\` in cosmo.json (or its own \`migrations.table\`) and do not squash them; `
                : ''
            }if it replaces them, add \`-- cosmo: squashes ${rows[0].name} .. ${
              rows[rows.length - 1].name
            }\` to its leading comments (docs/migrations/from-code.md "Squashing history")`
            : `${file.name} is pending but sorts before an applied migration ` +
              '(`--allow-out-of-order` applies it anyway)',
        );
      }
    }
    if (problems.length > 0) {
      throw new MigrationError({
        message: `cosmo migrate: integrity check failed:\n  ${
          problems.join('\n  ')
        }`,
      });
    }

    const toApply = options.allowOutOfOrder
      ? [...plan.pending, ...plan.outOfOrder].sort(byName)
      : plan.pending;

    await warnInvalid(sql, toApply, options);
    if (options.dryRun) {
      result.wouldApply = toApply;
      for (const { file, rows } of plan.squashed) {
        options.log(
          `would record ${file.name} as applied (it squashes ${rows.length} applied files; no SQL runs)`,
        );
      }
      for (const file of toApply) {
        options.log(
          `would apply ${file.name} (${file.statements.length} statements, ` +
            `${MODE[String(file.noTransaction)]})`,
        );
      }
      options.log(`cosmo migrate --dry-run: ${toApply.length} pending`);
      return result;
    }

    for (const { file, rows } of plan.squashed) {
      await recordSquash(session, file, rows);
      result.squashed.push(file.name);
      options.log(
        `recorded ${file.name} as applied — it squashes ${rows.length} applied files (${
          file.squashes!.first
        } .. ${file.squashes!.last}); their ledger rows are retired`,
      );
    }
    for (const file of toApply) {
      const ms = await applyWithRetry(
        session,
        file,
        {
          lock: file.lockTimeout ?? options.lockTimeout ?? DEFAULT_LOCK_TIMEOUT,
          statement: file.statementTimeout ?? options.statementTimeout ?? 0,
        },
        options.lockBackoff ?? lockBackoff,
        1,
      );
      result.applied.push({
        name: file.name,
        statements: file.statements.length,
        ms,
      });
      options.log(
        `applied ${file.name} (${file.statements.length} statements, ${ms} ms)`,
      );
    }
    options.log(
      result.applied.length === 0 && result.squashed.length === 0
        ? 'cosmo migrate: nothing to apply'
        : result.applied.length === 0
        ? `cosmo migrate: ${result.squashed.length} squash recorded`
        : `cosmo migrate: ${result.applied.length} applied`,
    );
  } catch (error) {
    throw stopped(guard, 'migrate', error);
  } finally {
    await closeSession(session);
  }
  return result;
}

/** Re-record renamed files under their new names, in one transaction
 * (B293): the ledger's key is the name, and a file renamed after it
 * applied is the same file. */
async function renameRows(
  session: Session,
  renamed: Plan['renamed'],
): Promise<void> {
  const { sql, guard, ledger } = session;
  await sql.begin(async (tx) => {
    for (const { file, row } of renamed) {
      await guard.run(
        tx.unsafe(`UPDATE ${ledger} SET name = $1 WHERE name = $2`, [
          file.name,
          row.name,
        ]),
      );
    }
  });
}

/** Record a squash file as applied on a database that ran everything it
 * squashes, and retire those rows, in one transaction: no SQL of the
 * file's runs — the schema it builds is already there (B216). */
async function recordSquash(
  session: Session,
  file: MigrationFile,
  rows: LedgerRow[],
): Promise<void> {
  const { sql, guard, ledger } = session;
  await sql.begin(async (tx) => {
    await guard.run(insertLedgerRow(tx, ledger, {
      name: file.name,
      checksum: file.checksum,
      durationMs: 0,
    }, session.project));
    await guard.run(
      tx.unsafe(`DELETE FROM ${ledger} WHERE name = ANY($1::text[])`, [
        rows.map((row) => row.name),
      ]),
    );
  });
}

/** The names of the invalid indexes a no-transaction file's statements
 * mention, less those the file itself drops or rebuilds (a `DROP INDEX` or
 * `REINDEX` naming it): what it would run into, and `IF NOT EXISTS` skip. */
function leftoversIn(
  file: MigrationFile,
  invalid: InvalidIndex[],
): InvalidIndex[] {
  const named = new Set<string>();
  const cleared = new Set<string>();
  for (const statement of file.statements) {
    const names = identifiers(statement.text);
    const clears = /^(drop\s+index|reindex)\b/i.test(statement.text);
    for (const name of names) (clears ? cleared : named).add(name);
  }
  return invalid.filter((index) =>
    named.has(index.name) && !cleared.has(index.name)
  );
}

/** One line per invalid index no pending no-transaction file mentions
 * (those files refuse it themselves, as they reach it): a leftover of a
 * build that died, which nothing else would ever report (B176). */
async function warnInvalid(
  sql: Sql,
  toApply: MigrationFile[],
  options: ConnectionOptions,
): Promise<void> {
  const invalid = await invalidIndexes(sql);
  const mentioned = new Set(
    toApply.filter((file) => file.noTransaction)
      .flatMap((file) => leftoversIn(file, invalid))
      .map((index) => index.oid),
  );
  for (const index of invalid) {
    if (mentioned.has(index.oid)) continue;
    options.warn(
      `cosmo migrate: warning: index ${index.qualified} on ${index.table} is INVALID (left by a failed or interrupted concurrent build) — ${
        dropStatement(index)
      } clears it`,
    );
  }
}

/** `cosmo migrate`: apply, then the pull hand-off when anything applied.
 * Returns the exit code. */
export async function migrate(options: MigrateOptions): Promise<number> {
  const result = await applyMigrations(options);
  if (!options.dryRun && !options.repair && options.afterRun !== undefined) {
    await options.afterRun();
  }
  if (result.applied.length > 0 && options.afterApply !== undefined) {
    // The database is ahead of this checkout — another branch migrated it —
    // and a pull would carry that branch's schema into this one's files
    // (B294).
    if (result.missing.length > 0) {
      options.warn(aheadMessage('cosmo migrate', result.missing));
    } else await options.afterApply();
  }
  return 0;
}

/** The line `migrate` and `pull` say when the ledger holds files this
 * checkout lacks (B294). */
export function aheadMessage(command: string, missing: LedgerRow[]): string {
  return `${command}: the database has migrations this checkout lacks (${
    missing.map((row) => row.name).join(', ')
  }); ${
    command === 'cosmo pull'
      ? 'pulling carries their schema into this checkout'
      : 'not pulling'
  } — \`cosmo migrate reset\` rebuilds it from this checkout's files`;
}

/** The ledger rows this checkout has no file for: what `pull` warns about
 * (B294). None when there is no migrations directory or no ledger yet — and
 * when the check itself fails (an invalid file, an unreachable server): a
 * warning is no reason to stop a pull, which reports the server itself. */
export async function ledgerAhead(
  options: Pick<ConnectionOptions, 'url' | 'dir' | 'table' | 'project'>,
): Promise<LedgerRow[]> {
  if (!existsSync(options.dir)) return [];
  try {
    return (await readStatus(options)).missing;
  } catch {
    return [];
  }
}

export interface ResetOptions extends MigrateOptions {
  /** Drop and recreate the database itself, not its schemas. */
  database: boolean;
  /** Reset a database on a host that is not this machine, or one whose
   * ledger another project shares. */
  force: boolean;
  /** `cosmo seed`, when cosmo.json names a seed module. */
  seed?: () => Promise<number>;
}

/** Where a URL points this machine: a loopback host or a socket. */
export function localUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const host = parsed.searchParams.get('host') ?? parsed.hostname;
  return host === '' || host.startsWith('/') ||
    ['localhost', '127.0.0.1', '[::1]', '::1'].includes(host);
}

/** `cosmo migrate reset` (B294, specs/migrations.md "Reset"): a development
 * database rebuilt from this checkout's files — every schema dropped and
 * `public` recreated (or, with `database`, the database dropped and created
 * again), every file applied as `migrate` applies it, hand-off included,
 * then the seed. A database that is not on this machine, or whose ledger
 * another project shares, needs `force`. */
export async function migrateReset(options: ResetOptions): Promise<number> {
  const files = loadMigrationFiles(options.dir);
  if (!options.force && !localUrl(options.url)) {
    throw new CliError(
      'cosmo migrate reset: the database is not on this machine — reset drops everything in it; pass --force if that is what you mean',
    );
  }
  const sql = connect(options.url);
  try {
    await sql.unsafe(CHECK_CONNECTION);
    const rows = await readLedger(
      sql,
      await resolveLedger(sql, options.table),
    );
    const own = ownRows(rows, options.project);
    const others = [
      ...new Set(
        rows.filter((row) => !own.includes(row)).map((row) => row.project),
      ),
    ];
    if (others.length > 0 && !options.force) {
      throw new CliError(
        `cosmo migrate reset: this database's ledger holds project ${
          others.map((name) => `"${name}"`).join(', ')
        }'s migrations too, and reset drops them — pass --force if that is what you mean`,
      );
    }
    if (options.database) {
      await recreateDatabase(sql, options);
    } else {
      const schemas = await dropSchemas(sql);
      options.log(
        `cosmo migrate reset: dropped every schema (${
          schemas.join(', ')
        }) and recreated public`,
      );
    }
  } finally {
    await sql.end();
  }
  options.log(`cosmo migrate reset: applying ${files.length} files`);
  await migrate({ ...options, dryRun: false, repair: false });
  return options.seed === undefined ? 0 : await options.seed();
}

/** `public` as `initdb` makes it, decided by the server: Postgres 15 gave
 * it to `pg_database_owner` and took `CREATE` from everyone. */
const FRESH_PUBLIC = `DO $$ BEGIN
  IF current_setting('server_version_num')::int >= 150000 THEN
    CREATE SCHEMA public AUTHORIZATION pg_database_owner;
    GRANT USAGE ON SCHEMA public TO PUBLIC;
  ELSE
    CREATE SCHEMA public;
    GRANT ALL ON SCHEMA public TO PUBLIC;
  END IF;
END $$`;

/** Every schema but the system's dropped, in one transaction, and `public`
 * created as a fresh database has it: `pg_database_owner`'s from Postgres
 * 15, with `USAGE` for everyone; before that the connecting role's, open to
 * everyone. */
async function dropSchemas(sql: Sql): Promise<string[]> {
  const rows = await sql.unsafe(`
    SELECT nspname AS name FROM pg_namespace
    WHERE nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
      AND nspname NOT LIKE 'pg\\_temp\\_%' AND nspname NOT LIKE 'pg\\_toast\\_temp\\_%'
    ORDER BY nspname
  `);
  const names = rows.map((row) => row.name as string);
  await sql.begin(async (tx) => {
    for (const name of names) {
      await tx.unsafe(`DROP SCHEMA "${name.replaceAll('"', '""')}" CASCADE`);
    }
    await tx.unsafe(FRESH_PUBLIC);
  });
  return names;
}

/** `DROP DATABASE … WITH (FORCE)` and `CREATE DATABASE`, from the server's
 * maintenance database, `postgres` — which cannot reset itself this way,
 * and says so. */
async function recreateDatabase(
  sql: Sql,
  options: ResetOptions,
): Promise<void> {
  const [{ name }] = await sql.unsafe('SELECT current_database() AS name');
  await sql.end();
  const url = new URL(options.url);
  url.pathname = '/postgres';
  const admin = connect(url.toString());
  const quoted = `"${(name as string).replaceAll('"', '""')}"`;
  try {
    await admin.unsafe(`DROP DATABASE ${quoted} WITH (FORCE)`);
    await admin.unsafe(`CREATE DATABASE ${quoted}`);
  } finally {
    await admin.end();
  }
  options.log(`cosmo migrate reset: dropped and created database ${quoted}`);
}

/** One file: its statements then the ledger row, inside one transaction
 * unless the file opted out. Failures name the statement; a `23505` on the
 * ledger insert is another runner having applied the file first — the
 * advisory lock makes that a backstop (B178). A no-transaction file is
 * refused when it meets an invalid index, and fails when it leaves one
 * (B176); a signal cancels the statement in flight (B179). */
/** A file's `lock_timeout` (B236) and `statement_timeout` (B411), ms. */
interface Timeouts {
  lock: number;
  statement: number;
}

async function applyFile(
  session: Session,
  file: MigrationFile,
  timeouts: Timeouts,
): Promise<number> {
  const lockTimeout = timeouts.lock;
  const { sql, guard, ledger } = session;
  const started = monotonicNow();
  // Which step failed: a statement index, or -1 for the ledger insert.
  let current = -1;
  let before: InvalidIndex[] = [];
  if (file.noTransaction) {
    before = await invalidIndexes(sql);
    const [leftover] = leftoversIn(file, before);
    if (leftover !== undefined) {
      throw new MigrationError({
        message:
          `cosmo migrate: ${file.name}: index ${leftover.qualified} is INVALID (left by an earlier failed or interrupted build); IF NOT EXISTS would skip it — run ${
            dropStatement(leftover)
          } then re-run`,
        file: file.name,
      });
    }
  }
  // What a no-transaction file's statements left invalid: a concurrent
  // build that failed or was cancelled. Asked on the failure path too,
  // where an author's own failed transaction may refuse the read.
  const leftBehind = async (): Promise<InvalidIndex[]> =>
    newIndexes(before, await invalidIndexes(sql));
  const run = async (tx: Queryable): Promise<void> => {
    // A lock wait counts against it from the file's first statement on
    // (B236); a failure here is reported as statement 1's, which it guards.
    current = 0;
    // And `statement_timeout` (B411): a database's or role's own cap is a
    // guard for app queries, and an index build that ran in dev must not
    // die in production on one nobody set for migrations.
    const set = SET_TIMEOUT[String(file.noTransaction)];
    await guard.run(
      tx.unsafe(
        `${set}lock_timeout = ${lockTimeout}; ${set}statement_timeout = ${timeouts.statement}`,
      ),
    );
    for (let index = 0; index < file.statements.length; index++) {
      current = index;
      await guard.run(tx.unsafe(file.statements[index].text));
    }
    current = -1;
    // A no-transaction file that opened a transaction and never ended it
    // (B406): the ledger row would join it, and the session's close roll
    // both back after a run that reported the file applied.
    if (file.noTransaction && await openTransaction(session)) {
      await guard.run(sql.unsafe('ROLLBACK'));
      throw new MigrationError({
        message: `cosmo migrate: ${file.name} left a transaction open: ${
          sinceBegin(file, file.statements.length)
        }; nothing recorded, the file stays pending — end the transaction it opens with COMMIT`,
        file: file.name,
      });
    }
    const [left] = file.noTransaction ? await leftBehind() : [];
    if (left !== undefined) {
      throw new MigrationError({
        message:
          `cosmo migrate: ${file.name} left index ${left.qualified} INVALID; nothing recorded, the file stays pending — run ${
            dropStatement(left)
          } then re-run`,
        file: file.name,
      });
    }
    // The file's `SET ROLE` is its own, not the ledger's: a less
    // privileged role could not record the row (B124). So is its `SET
    // SESSION AUTHORIZATION` (`pg_dump --use-set-session-authorization`),
    // which `RESET ROLE` leaves in place (B409).
    await guard.run(tx.unsafe('RESET SESSION AUTHORIZATION'));
    await guard.run(tx.unsafe('RESET ROLE'));
    await guard.run(insertLedgerRow(tx, ledger, {
      name: file.name,
      checksum: file.checksum,
      durationMs: Math.round(monotonicNow() - started),
    }, session.project));
  };
  const unwatch = watchLocks(session, file, () => current, lockTimeout);
  try {
    if (file.noTransaction) await run(sql);
    else await sql.begin((tx) => run(tx));
    // Session state a file set (a plain `SET` outlives its transaction)
    // never reaches the next file. `RESET ALL` leaves the role and the
    // session authorization alone, and takes the orphan check with it.
    await guard.run(sql.unsafe('RESET ALL'));
    await guard.run(sql.unsafe('RESET SESSION AUTHORIZATION'));
    await guard.run(sql.unsafe('RESET ROLE'));
    await guard.run(sql.unsafe(CHECK_CONNECTION));
  } catch (error) {
    if (error instanceof MigrationError) throw error;
    // Past this point a failure after a signal is the signal's: the
    // statement it cancelled, or the next one it kept off the wire.
    const message = (error as Error).message;
    if (current === -1) {
      if (guard.signal !== undefined) {
        throw new Interrupted(
          `cosmo migrate: ${guard.signal} — stopped while recording ${file.name}; ${
            file.noTransaction
              ? 'its statements ran but the ledger row was not written, so the file stays pending'
              : 'rolled back, the file stays pending'
          }`,
          { cause: error },
        );
      }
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
      throw new MigrationError({
        message: `cosmo migrate: ${reason}`,
        file: file.name,
        cause: error,
      });
    }
    const statement = file.statements[current];
    const firstLine = statement.text.split('\n')[0];
    // A failure inside a transaction the file opened itself (B406) took
    // that transaction's statements with it: end it, so the next read and
    // the message see what stayed.
    const own = file.noTransaction && guard.signal === undefined &&
      await openTransaction(session).catch(() => false);
    if (own) await sql.unsafe('ROLLBACK').catch(() => {});
    const left = file.noTransaction ? await leftBehind().catch(() => []) : [];
    const outcome = (own
      ? `no-transaction file: it failed inside the transaction it opened: ${
        sinceBegin(file, current)
      }; the file stays pending`
      : file.noTransaction && current > 0
      ? `no-transaction file: statements 1–${current} stayed applied and ` +
        'the file stays pending; make them idempotent and re-run'
      : file.noTransaction
      ? 'no-transaction file: nothing recorded; the file stays pending'
      : 'rolled back; the file stays pending') +
      left.map((index) =>
        `\n  it left index ${index.qualified} INVALID — run ${
          dropStatement(index)
        } before re-running`
      ).join('');
    const where = `${file.name} statement ${
      current + 1
    } (line ${statement.line})`;
    const detail = {
      file: file.name,
      statement: current + 1,
      line: statement.line,
      cause: error,
    };
    if (guard.signal !== undefined) {
      throw new Interrupted(
        `cosmo migrate: ${guard.signal} — cancelled ${where}\n  ${firstLine}\n  ${outcome}`,
        detail,
      );
    }
    throw new MigrationError({
      message:
        `cosmo migrate: ${where}: ${message}\n  ${firstLine}\n  ${outcome}${
          shapeHint(error, file)
        }`,
      ...detail,
    });
  } finally {
    unwatch();
  }
  return Math.round(monotonicNow() - started);
}

/** The way out of a failure the file's shape caused (B411), as a line to
 * append; empty for any other. */
function shapeHint(error: unknown, file: MigrationFile): string {
  const code = (error as { code?: string }).code;
  // 25001: CREATE INDEX CONCURRENTLY, VACUUM, REINDEX CONCURRENTLY, ALTER
  // SYSTEM… refuse a transaction block.
  if (code === '25001' && !file.noTransaction) {
    return '\n  hint: this statement cannot run inside a transaction — put `-- cosmo: no-transaction` in the leading comment block of a file of its own (docs/migrations/loop.md)';
  }
  // 55P04: an enum value added by ALTER TYPE … ADD VALUE is unusable until
  // the transaction that added it commits.
  if (code === '55P04') {
    return '\n  hint: an enum value cannot be used in the transaction that adds it — move its first use into a later migration file';
  }
  return '';
}

/** Whether the session is inside a transaction block, open or failed
 * (B406): `SAVEPOINT` is refused outside one (25P01) and in a failed one
 * (25P02), and taken in an open one — which the `ROLLBACK` that follows a
 * true answer ends with the rest. Any other refusal (a lost connection)
 * answers true too: that `ROLLBACK` then fails with the real error. */
async function openTransaction(session: Session): Promise<boolean> {
  try {
    await session.sql.unsafe('SAVEPOINT cosmo_transaction_status');
  } catch (error) {
    return (error as { code?: string }).code !== '25P01';
  }
  return true;
}

/** What a transaction a no-transaction file opened, rolled back as of
 * statement `until` (exclusive), took with it: the statements from its last
 * `BEGIN` / `START TRANSACTION` on. */
function sinceBegin(file: MigrationFile, until: number): string {
  let begin = -1;
  for (let index = 0; index < until; index++) {
    const word = firstKeyword(file.statements[index].text);
    if (word === 'BEGIN' || word === 'START') begin = index;
  }
  // deno-coverage-ignore-start -- a transaction block opens only through a
  // BEGIN or START TRANSACTION statement; the guard words a file that hides
  // one where the splitter cannot see it.
  if (begin === -1) {
    return 'its statements since the transaction opened rolled back';
  }
  // deno-coverage-ignore-stop
  const kept = begin === 0
    ? 'nothing before it stayed applied'
    : `statements 1–${begin} stayed applied`;
  const lost = begin + 1 === until
    ? `statement ${until}`
    : `statements ${begin + 1}–${until}`;
  return `${lost} rolled back with it, ${kept}`;
}

/** `SET [LOCAL] `, by `noTransaction`, for a file's timeouts: a
 * transactional file's end with its transaction, a no-transaction file's
 * with the `RESET ALL` after it. A lookup, as `MODE` is. */
const SET_TIMEOUT: Record<string, string> = lookup({
  true: 'SET ',
  false: 'SET LOCAL ',
});

/** A transactional file that trips `lock_timeout` is tried this many times
 * in all (B236, decided 2026-10-02). */
export const LOCK_ATTEMPTS = 5;

/** The wait before attempt `attempt + 1`: doubling from ~0.5 s, jittered,
 * so two deploys behind one lock do not retry in step. */
export function lockBackoff(attempt: number): number {
  return (0.5 + Math.random() / 2) * 500 * 2 ** (attempt - 1);
}

/** The statement waited past `lock_timeout` (55P03). */
function lockTimedOut(error: unknown): boolean {
  return error instanceof MigrationError &&
    (error.cause as { code?: string } | undefined)?.code === '55P03';
}

/** `applyFile` under the lock policy (B236). `cosmo migrate` used to wait
 * for a table lock with no timeout and no word: an `ALTER TABLE` queued
 * behind a long transaction, and every app query on that table queued behind
 * the ALTER's lock request — the deploy outage. Now each statement waits at
 * most `lockTimeout`; a transactional file that trips it rolled back
 * cleanly, so it is tried again after a jittered backoff, up to
 * `LOCK_ATTEMPTS`. A no-transaction file may have applied some statements,
 * so it fails at once. The last failure names the session holding the lock
 * when the watch saw one. */
async function applyWithRetry(
  session: Session,
  file: MigrationFile,
  timeouts: Timeouts,
  backoff: (attempt: number) => number,
  attempt: number,
): Promise<number> {
  const lockTimeout = timeouts.lock;
  try {
    return await applyFile(session, file, timeouts);
  } catch (error) {
    if (!lockTimedOut(error)) throw error;
    const failed = error as MigrationError;
    if (!file.noTransaction && attempt < LOCK_ATTEMPTS) {
      const wait = Math.round(backoff(attempt));
      session.log!(
        `cosmo migrate: ${file.name}: a lock wait passed lock_timeout (${lockTimeout} ms) — rolled back; retrying in ${wait} ms (attempt ${
          attempt + 1
        } of ${LOCK_ATTEMPTS})`,
      );
      await new Promise<void>((resolve) => setTimeout(resolve, wait));
      return await applyWithRetry(
        session,
        file,
        timeouts,
        backoff,
        attempt + 1,
      );
    }
    throw new MigrationError({
      message: `${failed.message}\n  ${
        file.noTransaction
          ? 'tried once (a no-transaction file is not retried)'
          : `tried ${attempt} times`
      }, each waiting lock_timeout (${lockTimeout} ms)${
        session.blocker === undefined
          ? ''
          : `; the lock was held by ${session.blocker}`
      } — end that session, raise migrations.lockTimeout, or put \`-- cosmo: lock-timeout 0\` in the file to wait as long as it takes`,
      file: failed.file,
      statement: failed.statement,
      line: failed.line,
      cause: failed.cause,
    });
  }
}

/** Who holds the lock this session waits for, one line per blocker. All the
 * formatting is the server's: a session with no name, no transaction or a
 * hidden query still reads as a line. */
const BLOCKERS = `SELECT a.pid, format('pid %s (%s, %s%s): %s', a.pid,
         coalesce(nullif(a.application_name, ''), 'no application_name'),
         coalesce(a.state, 'unknown state'),
         coalesce(', transaction open ' ||
           extract(epoch FROM now() - a.xact_start)::int || ' s', ''),
         left(regexp_replace(coalesce(a.query, ''), '\\s+', ' ', 'g'), 120))
         AS line
  FROM pg_stat_activity a
  WHERE a.pid = ANY(pg_blocking_pids($1))
  ORDER BY a.pid`;

/** While a file runs, ask a second session every so often (once a second,
 * sooner under a short `lock_timeout`) whether this one is blocked, and
 * print who holds the lock whenever the set of blocking sessions changes
 * (B236): a deploy waiting on a lock said nothing until it finished.
 * Returns the stop. */
function watchLocks(
  session: Session,
  file: MigrationFile,
  statement: () => number,
  lockTimeout: number,
): () => void {
  let shown = '';
  // A blocker an earlier attempt or file saw is not this one's.
  session.blocker = undefined;
  const report = async (): Promise<void> => {
    session.watcher ??= connect(session.url!);
    const rows = await session.watcher.unsafe(BLOCKERS, [session.pid!]);
    const pids = rows.map((row) => row.pid).join();
    if (pids === '' || pids === shown) return;
    shown = pids;
    const line = rows.map((row) => row.line as string).join('; ');
    session.blocker = line;
    session.log!(
      `cosmo migrate: ${file.name} statement ${
        statement() + 1
      } is waiting for a lock held by ${line}`,
    );
  };
  const every = lockTimeout === 0
    ? WATCH_MS
    : Math.min(WATCH_MS, Math.max(50, lockTimeout / 2));
  const timer = setInterval(() => void report().catch(watchFailed), every);
  return () => clearInterval(timer);
}

const WATCH_MS = 1000;

// deno-coverage-ignore-start -- the watch is a report: a second session that
// cannot connect or read pg_stat_activity costs the line, never the run. No
// fixture breaks it without breaking the run's own session first.
function watchFailed(): void {}
// deno-coverage-ignore-stop

/** The ledger against the files, read-only: a missing ledger table reads as
 * an empty ledger. */
export async function readStatus(
  options: Pick<ConnectionOptions, 'url' | 'dir' | 'table' | 'project'>,
): Promise<Plan> {
  const files = loadMigrationFiles(options.dir);
  const sql = connect(options.url);
  try {
    return planMigrations(
      files,
      ownRows(
        await readLedger(sql, await resolveLedger(sql, options.table)),
        options.project,
      ),
    );
  } finally {
    await sql.end();
  }
}

/** `cosmo migrate status` — read-only listing; exit 1 when anything is
 * pending, modified or out of order. */
export async function migrateStatus(
  options: ConnectionOptions,
): Promise<number> {
  const plan = await readStatus(options);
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
  for (const { file, rows } of plan.squashed) {
    lines.push({
      name: file.name,
      text:
        `squash        ${file.name}  (records as applied, retiring the ${rows.length} files it squashes)`,
    });
  }
  for (const { file, lacking } of plan.partial) {
    lines.push({
      name: file.name,
      text:
        `blocked       ${file.name}  (squashes a range the ledger holds only part of; not ${
          lacking.join(' or ')
        })`,
    });
  }
  for (const { file, row } of plan.renamed) {
    lines.push({
      name: file.name,
      text: `renamed       ${file.name}  (applied as ${row.name} ${
        at(row)
      }; \`cosmo migrate\` re-records it)`,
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
    plan.outOfOrder.length + plan.squashed.length + plan.partial.length +
    plan.renamed.length;
  options.log(
    `cosmo migrate status: ${plan.applied.length} applied, ` +
      `${plan.pending.length} pending, ${plan.modified.length} modified, ` +
      `${plan.outOfOrder.length} out-of-order, ${plan.missing.length} missing` +
      (plan.renamed.length === 0 ? '' : `, ${plan.renamed.length} renamed`),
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
  // A name the command line got wrong is a usage error, exit 2 (B418).
  if (!SLUG.test(options.name)) {
    throw new UsageError(
      `cosmo migrate new: '${options.name}' is not a valid name (a-z, 0-9, _)`,
    );
  }
  // The file name is the stamp, the name and `.sql`, and a file system
  // holds 255 bytes of it: past that, a raw ENAMETOOLONG.
  if (options.name.length > MAX_MIGRATION_NAME) {
    throw new UsageError(
      `cosmo migrate new: the name is ${options.name.length} characters — at most ${MAX_MIGRATION_NAME}, so the file name fits the file system's 255 bytes`,
    );
  }
  const now = options.now ?? new Date();
  const stamp = now.toISOString().replace(/\D/g, '').slice(0, 14);
  const name = `${stamp}_${options.name}.sql`;
  const path = join(options.dir, name);
  if (existsSync(path)) {
    throw new MigrationError({
      message: `cosmo migrate new: ${path} already exists`,
    });
  }
  mkdirSync(options.dir, { recursive: true });
  writeFileSync(
    path,
    `-- ${name}
-- Applied by \`cosmo migrate\` inside one transaction. For statements that
-- cannot run in a transaction block (CREATE INDEX CONCURRENTLY, ...), put
-- \`-- cosmo: no-transaction\` on a line above the first statement, and
-- write them idempotently: a failure mid-file leaves the earlier ones applied.

`,
  );
  options.log(`cosmo migrate new: ${path}`);
  return 0;
}

export interface BaselineOptions extends ConnectionOptions {
  force: boolean;
  /** SIGINT / SIGTERM handling, as `MigrateOptions.signals`. */
  signals?: boolean;
}

/** `cosmo migrate baseline` — record every present file as applied without
 * running it; empty ledger required unless `--force` (which marks only the
 * pending ones). */
export async function migrateBaseline(
  options: BaselineOptions,
): Promise<number> {
  const files = loadMigrationFiles(options.dir);
  const session = await openSession(options, 'migrate baseline');
  const { sql, guard, ledger } = session;
  try {
    await ensureLedger(sql, ledger, options.project);
    const rows = await projectRows(session, files, true);
    if (session.foreign !== undefined) {
      throw new MigrationError({
        message: `cosmo migrate baseline: ${session.foreign.join('; ')}`,
      });
    }
    if (rows.length > 0 && !options.force) {
      throw new MigrationError({
        message:
          `cosmo migrate baseline: the ledger already has ${rows.length} row(s); ` +
          '`--force` baselines only the files it lacks',
      });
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
        await guard.run(insertLedgerRow(tx, ledger, {
          name: file.name,
          checksum: file.checksum,
          durationMs: 0,
        }, session.project));
      }
    });
    for (const file of toMark) options.log(`baselined ${file.name}`);
    options.log(`cosmo migrate baseline: ${toMark.length} recorded`);
    return 0;
  } catch (error) {
    throw stopped(guard, 'migrate baseline', error);
  } finally {
    await closeSession(session);
  }
}
