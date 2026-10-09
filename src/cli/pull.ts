// `cosmo pull` — DB → models (specs/cli.md): introspect, map, derive
// relations, emit the generated base file(s) + introspection cache, and
// scaffold the user-owned entry file (append-only, `--no-scaffold` opt-out).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import postgres from 'postgres';
import { nearestName } from '../client/context.ts';
import { MARKS_TABLE } from '../client/wire.ts';
import {
  describeNewer,
  newerCache,
  parseCache,
  type PullCache,
  renderCache,
} from './cache.ts';
import { CliError, UsageError } from './config.ts';
import {
  introspectCasts,
  type IntrospectedTable,
  introspectExtensions,
  introspectInherited,
  introspectSchemas,
  introspectTables,
  introspectTypes,
} from './introspect.ts';
import {
  emitPull,
  ENTRY_IMPORTS,
  hiddenVectors,
  renderEntryAppendix,
  renderEntryScaffold,
} from './emit.ts';
import {
  customShadows,
  newVectors,
  relationChanges,
  vanished,
} from './drift.ts';
import { entryNames } from './naming.ts';

export interface PullOptions {
  url: string;
  /** Base-file path; `undefined` = ad-hoc mode (base file to stdout, no
   * cache, no scaffold). */
  basePath?: string;
  /** Entry-file path; scaffolding is skipped when unset. */
  entryPath?: string;
  split: boolean;
  scaffold: boolean;
  /** Restrict introspection to these schemas (default: all user schemas). */
  schemas: string[];
  /** Table names that never become models — the migrations ledger
   * (specs/migrations.md "Ledger"). Matched in every schema. */
  exclude: string[];
  /** `pull.exclude` (B220): `name` or `schema.name`, `*` globs. */
  excludePatterns: string[];
  importSource: string;
  /** `cosmo.json#tenantKey` (specs/tenant-scopes.md): the column `pull`
   * tags `Tenant<…>`. */
  tenantKey?: string;
  /** `--force`: replace a cache a newer cosmo wrote (B357). */
  force?: boolean;
  log: (line: string) => void;
  warn: (line: string) => void;
}

export async function pull(options: PullOptions): Promise<void> {
  checkPaths(options);
  const sql = postgres(options.url, { prepare: false });
  try {
    const [allTables, allTypes, inherited, schemas, casts, extensions] =
      await Promise.all([
        introspectTables(sql),
        introspectTypes(sql),
        introspectInherited(sql),
        introspectSchemas(sql),
        introspectCasts(sql),
        introspectExtensions(sql),
      ]);
    // The search-path-independent spellings ride each column into the
    // cache (backlog B142); a column whose type spells the same either way
    // has none.
    for (const table of allTables) {
      for (const column of table.columns) {
        const found = casts.get(`${table.schema}.${table.name}.${column.name}`);
        if (found === undefined) continue;
        if (found.cast !== column.type) column.cast = found.cast;
        if (found.eqSchema !== undefined) column.eqSchema = found.eqSchema;
      }
    }
    checkSchemas(options.schemas, schemas);
    const configured = options.excludePatterns.map(globOf);
    const inSchemas = (schema: string) =>
      options.schemas.length === 0 || options.schemas.includes(schema);
    const wanted = (schema: string, name: string) =>
      inSchemas(schema) && !options.exclude.includes(name) &&
      !configured.some((glob) => glob(schema, name)) &&
      !otherLedger(schema, name) && name !== MARKS_TABLE;
    // Other tools' ledgers are skipped out loud: a table someone might have
    // meant to model, and the line says how to keep a table out on purpose.
    for (const table of allTables) {
      if (
        !inSchemas(table.schema) || options.exclude.includes(table.name) ||
        configured.some((glob) => glob(table.schema, table.name)) ||
        !otherLedger(table.schema, table.name)
      ) continue;
      options.warn(
        `cosmo pull: skipped ${table.schema}.${table.name} — another tool's migration ledger (pull.exclude in cosmo.json keeps out more)`,
      );
    }
    const tables = allTables.filter((table) =>
      wanted(table.schema, table.name)
    );
    // Said, not refused: an empty database is a real state (a project before
    // its first migration), and so is a URL naming the wrong database — the
    // line tells the two apart for whoever reads it.
    if (tables.length === 0) {
      options.warn(
        `cosmo pull: no tables or views in ${
          options.schemas.length === 0
            ? 'this database'
            : `schema ${options.schemas.join(', ')}`
        } — the base declares no models`,
      );
    }
    // Legacy inheritance is not partitioning and cosmo does not model it:
    // a child does not inherit its parent's primary key, so `id` is not
    // unique across the hierarchy and no model could address one row. Say
    // which tables that cost, rather than leaving them missing (B55).
    for (const child of inherited) {
      if (!wanted(child.schema, child.name)) continue;
      options.warn(
        `cosmo pull: skipped ${child.schema}.${child.name} — it inherits ` +
          `${child.schema}.${child.parent} (cosmo models declarative ` +
          `partitions, not table inheritance)`,
      );
    }
    const types = options.schemas.length === 0
      ? allTypes
      : allTypes.filter((type) => options.schemas.includes(type.schema));

    const cachePath = options.basePath === undefined
      ? undefined
      : cachePathFor(options.basePath, options.split);
    const previous = cachePath === undefined
      ? undefined
      : previousCache(cachePath, options.force === true);
    const emitted = emitPull(
      tables,
      types,
      options.importSource,
      options.tenantKey,
      previous,
    );
    for (const line of emitted.tenantReports) {
      options.warn(`cosmo pull: ${line}`);
    }
    for (const line of emitted.nameNotes) {
      options.warn(`cosmo pull: ${line}`);
    }
    for (const line of unwritableSearch(tables)) {
      options.warn(`cosmo pull: ${line}`);
    }
    if (Object.keys(extensions).length > 0) {
      emitted.cache.extensions = extensions;
    }

    if (options.basePath === undefined) {
      options.log(emitted.base);
      return;
    }

    let entryImportPath: string;
    if (options.split) {
      // `--split`: `src/models.base.ts` → directory `src/models.base/` with
      // one file per model + `mod.ts` barrel; cache sits inside.
      const dir = options.basePath.replace(/\.ts$/, '');
      mkdirSync(dir, { recursive: true });
      for (const [file, text] of emitted.split) {
        writeFileSync(join(dir, file), text);
      }
      entryImportPath = join(dir, 'mod.ts');
    } else {
      mkdirSync(dirname(options.basePath), { recursive: true });
      writeFileSync(options.basePath, emitted.base);
      entryImportPath = options.basePath;
    }
    const entryText = options.entryPath !== undefined &&
        existsSync(options.entryPath)
      ? readFileSync(options.entryPath, 'utf8')
      : undefined;
    reportChanges(
      previous,
      emitted.cache,
      emitted.base,
      entryText,
      options.warn,
    );
    writeFileSync(cachePath as string, renderCache(emitted.cache));
    options.log(
      `cosmo pull: ${emitted.models.length} models, ` +
        `${Object.keys(emitted.cache.enums).length} enums → ` +
        `${options.split ? dirname(entryImportPath) : options.basePath}`,
    );

    // A Custom the entry declares over a column the table now has (B214);
    // `generate` refuses it, and this says so at the pull that found it.
    if (entryText !== undefined) {
      for (const line of customShadows(entryText, emitted.cache)) {
        options.warn(line);
      }
    }

    if (options.entryPath === undefined || !options.scaffold) return;
    // i18n shadow tables (`<parent>_i18n`, specs/i18n.md) are not client
    // models — the entry file wires them through `I18nTable` on the parent's
    // registration, so the scaffold never offers them as `ModelEntry`s. A
    // genuine standalone `*_i18n` table can still be registered by hand.
    const modelSet = new Set(emitted.models);
    const scaffoldModels = emitted.models.filter((name) =>
      !(name.endsWith('I18n') && modelSet.has(name.slice(0, -4)))
    );
    const importFrom = relativeImport(options.entryPath, entryImportPath);
    // Stubs are singular (`User extends UsersBase`); collisions keep the
    // table-literal name (naming.ts#entryNames).
    const names = entryNames(emitted.models, ENTRY_IMPORTS);
    if (!existsSync(options.entryPath)) {
      mkdirSync(dirname(options.entryPath), { recursive: true });
      writeFileSync(
        options.entryPath,
        renderEntryScaffold(
          scaffoldModels,
          emitted.kinds,
          importFrom,
          options.importSource,
          names,
          hiddenVectors(emitted.cache),
        ),
      );
      options.log(`cosmo pull: scaffolded entry file → ${options.entryPath}`);
      return;
    }
    const current = readFileSync(options.entryPath, 'utf8');
    const missing = scaffoldModels.filter((name) =>
      !new RegExp(`extends\\s+${name}Base\\b`).test(current)
    );
    if (missing.length === 0) return;
    const appendix = renderEntryAppendix(
      missing,
      emitted.kinds,
      importFrom,
      names,
      hiddenVectors(emitted.cache),
      options.importSource,
      current,
    );
    // In the file's own line ending (B352): an entry checked out CRLF kept
    // its lines and got LF stubs, mixed endings in one file.
    writeFileSync(
      options.entryPath,
      current +
        (current.includes('\r\n')
          ? appendix.replaceAll('\n', '\r\n')
          : appendix),
    );
    options.log(
      `cosmo pull: appended ${missing.length} entry stub(s) → ` +
        options.entryPath,
    );
  } finally {
    await sql.end();
  }
}

/** The base file is written first and its cache beside it, named by
 * swapping `.ts` for `.meta.json` — so a base without the extension had the
 * cache written over it, and a base that is the entry file overwrote the
 * user's own models, both at exit 0 (backlog B72). With `--split` the base
 * names a directory instead, and the cache is written inside it. */
function checkPaths(options: PullOptions): void {
  const { basePath, entryPath } = options;
  if (basePath === undefined || options.split) return;
  if (!basePath.endsWith('.ts')) {
    throw new UsageError(
      `cosmo pull: the base file must be a .ts module — its introspection cache is written beside it as <name>.meta.json — got ${basePath}`,
    );
  }
  if (entryPath !== undefined && resolve(basePath) === resolve(entryPath)) {
    throw new UsageError(
      `cosmo pull: the base file and the entry file are both ${basePath} — pull overwrites the base, and the entry is yours`,
    );
  }
}

/** Each `--schema` names one of the database's own user schemas. One it
 * does not have used to pull nothing and report `0 models` at exit 0, over a
 * base file it had just emptied (backlog B72). */
function checkSchemas(
  requested: readonly string[],
  present: readonly { name: string; system: boolean }[],
): void {
  const user = present.filter((schema) => !schema.system).map((schema) =>
    schema.name
  );
  for (const name of requested) {
    if (user.includes(name)) continue;
    if (present.some((schema) => schema.name === name)) {
      throw new UsageError(
        `cosmo pull: --schema ${name} is one of Postgres's own schemas — pull reads user schemas only`,
      );
    }
    const near = nearestName(name, user);
    throw new UsageError(
      `cosmo pull: --schema ${name} names no schema in this database — ${
        near === undefined
          ? `it has ${user.join(', ')}`
          : `did you mean ${near}?`
      }`,
    );
  }
}

/** The previous pull's cache, or undefined when there is none to read
 * (absent, from a newer cosmo, edited by hand): pull goes on without the
 * names it held (B318) and without the notes. */
function previousCache(
  cachePath: string,
  force: boolean,
): PullCache | undefined {
  let text: string;
  try {
    text = readFileSync(cachePath, 'utf8');
  } catch {
    return undefined;
  }
  // A newer cosmo's cache is not replaced by an older one's (B357): mid
  // upgrade, the rewrite drops what the newer one recorded, and the next
  // `generate` on the newer cosmo finds it missing.
  const newer = newerCache(text);
  if (newer !== undefined) {
    if (!force) {
      throw new CliError(
        `cosmo pull: ${cachePath} is newer than this cosmo (${
          describeNewer(newer)
        }) — rewriting it would drop what that release recorded; upgrade cosmo, or pass --force to replace it`,
      );
    }
    return undefined;
  }
  try {
    return parseCache(text, cachePath);
  } catch {
    return undefined;
  }
}

/** A search column no insert can fill (B359): a payload never takes one
 * (specs/full-text-search.md), so a plain `NOT NULL` tsvector with no
 * default and no BEFORE INSERT trigger fails every `create` on its model. */
function unwritableSearch(tables: IntrospectedTable[]): string[] {
  const lines: string[] = [];
  for (const table of tables) {
    if (table.type !== 'table' && table.type !== 'partitionedTable') continue;
    if (table.insertTrigger === true) continue;
    for (const column of table.columns) {
      if (
        column.type !== 'tsvector' || column.nullable === true ||
        column.generated === true || column.default !== undefined
      ) continue;
      lines.push(
        `${table.schema}.${table.name}.${column.name} is a NOT NULL tsvector with no default, generated expression or insert trigger — cosmo never writes a search column, so every create on this table fails; make it GENERATED ALWAYS AS (to_tsvector(…)) STORED, or fill it from a BEFORE INSERT trigger (docs/postgres-types/full-text-search.md)`,
      );
    }
  }
  return lines;
}

/** What changed since the previous pull, against its cache: each relation
 * renamed or gone (B219, B323), and the tables and columns that are gone. */
function reportChanges(
  previous: PullCache | undefined,
  next: PullCache,
  baseText: string,
  entryText: string | undefined,
  warn: (line: string) => void,
): void {
  if (previous === undefined) return;
  for (const line of relationChanges(previous, next, baseText, entryText)) {
    warn(line);
  }
  for (const line of vanished(previous, next, entryText)) warn(line);
  for (const line of newVectors(previous, next, entryText)) warn(line);
}

/** `./models.base.ts`-style specifier from the entry file to the base. */
function relativeImport(fromFile: string, toFile: string): string {
  const rel = relative(dirname(fromFile), toFile).replaceAll('\\', '/');
  return rel.startsWith('.') ? rel : `./${rel}`;
}

/** The cache path `generate` reads, derived the same way `pull` writes it. */
export function cachePathFor(basePath: string, split: boolean): string {
  return split
    ? join(basePath.replace(/\.ts$/, ''), 'models.base.meta.json')
    : basePath.replace(/\.ts$/, '.meta.json');
}

/** Other tools' migration ledgers, in any schema (B220): Prisma, Knex,
 * Sequelize, Rails (and golang-migrate, dbmate), Django, Flyway, goose — and
 * Drizzle's, in its own schema. TypeORM's `migrations` is too common a real
 * table name to skip unasked; `pull.exclude` covers it. */
const LEDGERS: ReadonlySet<string> = new Set([
  '_prisma_migrations',
  'knex_migrations',
  'knex_migrations_lock',
  'SequelizeMeta',
  'schema_migrations',
  'ar_internal_metadata',
  'django_migrations',
  'flyway_schema_history',
  'goose_db_version',
]);

function otherLedger(schema: string, name: string): boolean {
  return LEDGERS.has(name) ||
    (schema === 'drizzle' && name === '__drizzle_migrations');
}

/** One `pull.exclude` pattern as a test: `name` matches in every schema,
 * `schema.name` in one; `*` is any run of characters. */
function globOf(pattern: string): (schema: string, name: string) => boolean {
  const dot = pattern.indexOf('.');
  const regex = (part: string) =>
    new RegExp(
      `^${
        part.split('*').map((piece) =>
          piece.replace(/[.+?^${}()|[\]\\]/g, '\\$&')
        ).join('.*')
      }$`,
    );
  if (dot === -1) {
    const name = regex(pattern);
    return (_schema, table) => name.test(table);
  }
  const schema = regex(pattern.slice(0, dot));
  const name = regex(pattern.slice(dot + 1));
  return (inSchema, table) => schema.test(inSchema) && name.test(table);
}
