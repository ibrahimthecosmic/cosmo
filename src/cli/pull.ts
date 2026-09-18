// `cosmo pull` — DB → models (specs/cli.md): introspect, map, derive
// relations, emit the generated base file(s) + introspection cache, and
// scaffold the user-owned entry file (append-only, `--no-scaffold` opt-out).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import postgres from 'postgres';
import {
  introspectInherited,
  introspectTables,
  introspectTypes,
} from './introspect.ts';
import {
  emitPull,
  ENTRY_IMPORTS,
  renderEntryAppendix,
  renderEntryScaffold,
} from './emit.ts';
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
  importSource: string;
  log: (line: string) => void;
  warn: (line: string) => void;
}

export async function pull(options: PullOptions): Promise<void> {
  const sql = postgres(options.url, { prepare: false });
  try {
    const [allTables, allTypes, inherited] = await Promise.all([
      introspectTables(sql),
      introspectTypes(sql),
      introspectInherited(sql),
    ]);
    const wanted = (schema: string, name: string) =>
      (options.schemas.length === 0 || options.schemas.includes(schema)) &&
      !options.exclude.includes(name);
    const tables = allTables.filter((table) =>
      wanted(table.schema, table.name)
    );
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

    const emitted = emitPull(tables, types, options.importSource);

    if (options.basePath === undefined) {
      options.log(emitted.base);
      return;
    }

    let entryImportPath: string;
    let cachePath: string;
    if (options.split) {
      // `--split`: `src/models.base.ts` → directory `src/models.base/` with
      // one file per model + `mod.ts` barrel; cache sits inside.
      const dir = options.basePath.replace(/\.ts$/, '');
      mkdirSync(dir, { recursive: true });
      for (const [file, text] of emitted.split) {
        writeFileSync(join(dir, file), text);
      }
      entryImportPath = join(dir, 'mod.ts');
      cachePath = join(dir, 'models.base.meta.json');
    } else {
      mkdirSync(dirname(options.basePath), { recursive: true });
      writeFileSync(options.basePath, emitted.base);
      entryImportPath = options.basePath;
      cachePath = options.basePath.replace(/\.ts$/, '.meta.json');
    }
    writeFileSync(cachePath, JSON.stringify(emitted.cache, null, 2) + '\n');
    options.log(
      `cosmo pull: ${emitted.models.length} models, ` +
        `${Object.keys(emitted.cache.enums).length} enums → ` +
        `${options.split ? dirname(entryImportPath) : options.basePath}`,
    );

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
        ),
      );
      options.log(`cosmo pull: scaffolded entry file → ${options.entryPath}`);
      return;
    }
    const entryText = readFileSync(options.entryPath, 'utf8');
    const missing = scaffoldModels.filter((name) =>
      !new RegExp(`extends\\s+${name}Base\\b`).test(entryText)
    );
    if (missing.length === 0) return;
    writeFileSync(
      options.entryPath,
      entryText +
        renderEntryAppendix(missing, emitted.kinds, importFrom, names),
    );
    options.log(
      `cosmo pull: appended ${missing.length} entry stub(s) → ` +
        options.entryPath,
    );
  } finally {
    await sql.end();
  }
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
