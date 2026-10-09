// Checker-based model extraction for `cosmo generate` (specs/cli.md): resolve
// every property's type through the TypeScript compiler API and classify it
// against the tag markers semantically — tags hide behind aliases, so
// syntax-level parsing is not an option. `typescript` is a CLI-only
// dependency; nothing TS-aware ships in the runtime.
import ts from 'typescript';
import { dirname } from 'node:path';
import type {
  ColumnMeta,
  CosmoMetadata,
  DecodeFamily,
  ModelMeta,
  RelationMeta,
} from '../types/metadata.ts';
import type { CacheColumn, CacheModel, PullCache } from './cache.ts';
import { CliError } from './config.ts';
import { customShadowLine } from './drift.ts';

export interface ExtractResult {
  models: Record<string, ModelMeta>;
  enums: CosmoMetadata['enums'];
  /** JSDoc per model key — the database comments `pull` rendered onto the
   * base interfaces, and anything the entry file adds — for the `--classes`
   * emitter. Never part of the artifact or its `sourceHash`. */
  docs: Record<string, ModelDocs>;
  /** Pulled base interfaces no `Models` entry registers (i18n shadow
   * tables aside, which stay out by design), each with the registered
   * relations that point at it and were left out of the artifact (B162). */
  unregistered: { base: string; dropped: string[] }[];
  /** Lines for the operator: what the artifact left out, and why. */
  warnings: string[];
}

export interface ModelDocs {
  /** The entry interface's own JSDoc, else the base interface's. */
  model?: string;
  /** Keyed by property name; absent when the property has no JSDoc. */
  fields: Record<string, string>;
}

export function extractModels(
  entryPath: string,
  cache: PullCache,
  basePath: string,
): ExtractResult {
  const program = ts.createProgram([entryPath], {
    strict: true,
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true,
    noEmit: true,
    skipLibCheck: true,
  });
  const checker = program.getTypeChecker();
  const entry = program.getSourceFile(entryPath);
  if (entry === undefined) {
    throw new CliError(`cosmo: cannot load entry file ${entryPath}`);
  }
  const base = program.getSourceFile(basePath);
  // Parse errors first: every message below reads off a syntax tree, so one
  // reported against a file that did not parse would be noise.
  refuse(program.getSyntacticDiagnostics(), entry);

  // The `Models` registration is the extraction root (specs/cli.md).
  const modelsDecl = entry.statements.find((statement) =>
    ts.isTypeAliasDeclaration(statement) && statement.name.text === 'Models' &&
    statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ===
      true
  ) as ts.TypeAliasDeclaration | undefined;
  if (modelsDecl === undefined) {
    throw new CliError(
      `cosmo: ${entryPath} does not export a \`Models\` type registration`,
    );
  }
  const modelsType = checker.getTypeAtLocation(modelsDecl.name);

  const extractor = new Extractor(checker, cache, modelsDecl, entryPath);
  let result: ExtractResult;
  try {
    result = extractor.run(modelsType);
  } catch (error) {
    // An import that resolves nowhere is the likelier cause (B168): the
    // extractor reads every type through the imports, and a wrong subpath
    // (`cosmo/types`) surfaced as "Models entry 'user' has no withRelations
    // slot". Asked only on failure: asking the checker for diagnostics
    // before extracting changes the order it resolves members in, and with
    // it the order of an artifact's i18n columns.
    refuse(
      program.getSemanticDiagnostics(entry).filter((diagnostic) =>
        diagnostic.code === 2307 || diagnostic.code === 2792
      ),
      entry,
    );
    throw error;
  }
  // Type errors last, so the extractor's own account of a bad entry — which
  // names the model, the property and the rule — is the one a user sees
  // wherever it has something to say. What is left is what only the checker
  // knows, and it still gates the write.
  refuse([
    ...program.getSemanticDiagnostics(entry),
    // Absent under `--split`, where `--base` names a directory of generated
    // files, and when the entry reaches its models some other way; what it
    // imports is still checked at the entry's own use sites either way.
    ...(base === undefined ? [] : program.getSemanticDiagnostics(base)),
  ], entry);
  return result;
}

/** The artifact is only as good as the types it was read from, so a program
 * the checker rejects never produces one (specs/cli.md, backlog B71). Without
 * this an incompatible override does not fail — it *wins*: dropping `Unique`
 * empties `uniques` and dropping `PKey` empties `primaryKey` while the
 * constraints stay in the database, silently disabling cursor pagination and
 * every unique selector.
 *
 * Semantic diagnostics are asked of the entry and the base only — the two
 * files this command reads, where an override (entry, TS2430) and a base
 * pulled by a different cosmo version (TS2314 and friends) land. Extraction
 * has already warmed the checker by the time they are asked, so they cost
 * 0.12 s of `generate`'s 1.5 s on examples/blog; asking for the whole
 * program instead took 1.0 s against 0.71 s on a project that imports cosmo
 * as TypeScript source, and the difference is cosmo's own files, which a
 * user cannot fix from here. `deno check` stays the gate over the rest. */
function refuse(
  diagnostics: readonly ts.Diagnostic[],
  entry: ts.SourceFile,
): void {
  const [first] = diagnostics;
  if (first === undefined) return;
  // tsc's own rendering, relative to the entry's directory — the headline
  // carries the absolute path, so short names read better under it.
  const rendered = ts.formatDiagnostics([first], {
    getCurrentDirectory: () => dirname(entry.fileName),
    getCanonicalFileName: (name) => name,
    getNewLine: () => '\n',
  }).trimEnd();
  const rest = diagnostics.length - 1;
  throw new CliError(
    `cosmo generate: ${entry.fileName} does not type-check, so the artifact ` +
      'would be extracted from declarations the compiler rejected ' +
      '(docs/schema-workflow/cosmo-generate.md). Fix it and re-run:\n  ' +
      rendered.replaceAll('\n', '\n  ') +
      (rest === 0 ? '' : `\n  … and ${rest} more`),
  );
}

interface ModelHandle {
  key: string;
  /** The withRelations type (brands included). */
  type: ts.Type;
  /** The plain interface symbol under any view brand. */
  symbol: ts.Symbol;
  cacheModel: CacheModel;
  /** The `XBase` symbol the entry interface directly extends, when it does. */
  baseSymbol?: ts.Symbol;
  /** The i18n slot's type, when registered. */
  i18nType?: ts.Type;
}

/** The decode families a `Tenant` column can have — the same rule `pull`
 * tags by (emit.ts#tenantFamily). */
/** The kinds whose rows a `LazyBytes` handle reads back by key and
 * `xmin`: a partitioned table's rows are its partitions'. */
const ROW_TABLES = new Set(['table', 'partitionedTable']);

/** `attstorage`'s letters, as `ALTER … SET STORAGE` spells them. */
const STORAGE: Record<string, string> = {
  p: 'PLAIN',
  e: 'EXTERNAL',
  m: 'MAIN',
  x: 'EXTENDED',
};

const TENANT_FAMILY =
  /^(number|bigint|string|uuid|decimal|boolean|date|interval|time|bytes|enum:.+)$/;

class Extractor {
  readonly warnings: string[] = [];
  private readonly modelBySymbol = new Map<ts.Symbol, string>();
  private readonly handles: ModelHandle[] = [];
  private readonly usedEnums = new Set<string>();
  private readonly checker: ts.TypeChecker;
  private readonly cache: PullCache;
  private readonly site: ts.Node;
  private readonly entryPath: string;

  constructor(
    checker: ts.TypeChecker,
    cache: PullCache,
    site: ts.Node,
    entryPath: string,
  ) {
    this.checker = checker;
    this.cache = cache;
    this.site = site;
    this.entryPath = entryPath;
  }

  run(modelsType: ts.Type): ExtractResult {
    // Pass 1 — resolve every registration entry to its interface + cache
    // model, and index symbols so relation targets can be mapped back.
    for (const keySymbol of modelsType.getProperties()) {
      const key = keySymbol.getName();
      const entryType = this.typeOfSymbol(keySymbol);
      const withRelations = this.propType(entryType, 'withRelations');
      if (withRelations === undefined) {
        throw new CliError(
          `cosmo: Models entry '${key}' has no withRelations slot ` +
            `(use ModelEntry<Model>)`,
        );
      }
      const symbol = interfaceSymbolOf(withRelations);
      if (symbol === undefined) {
        throw new CliError(
          `cosmo: Models entry '${key}' does not resolve to an interface`,
        );
      }
      const cacheModel = this.findCacheModel(symbol, key);
      // Relation refs in pulled base files point at `XBase`; map those too.
      const baseSymbol = this.baseSymbolOf(symbol);
      const handle: ModelHandle = {
        key,
        type: withRelations,
        symbol,
        cacheModel,
        baseSymbol,
        i18nType: this.propType(entryType, 'i18n'),
      };
      this.handles.push(handle);
      this.modelBySymbol.set(symbol, key);
      if (baseSymbol !== undefined) this.modelBySymbol.set(baseSymbol, key);
    }

    const models: Record<string, ModelMeta> = {};
    // Keyed by model key, and `fields` below by property name — read back in
    // `classes.ts`, so both are prototype-less (B50).
    const docs: Record<string, ModelDocs> = Object.create(null);
    for (const handle of this.handles) {
      models[handle.key] = this.extractModel(handle);
      docs[handle.key] = this.extractDocs(handle);
    }

    // Enums: every referenced `enum:<name>` plus all domains (reference
    // entries for domain-typed columns).
    const enums: Record<string, CosmoMetadata['enums'][string]> = {};
    for (const [key, meta] of Object.entries(this.cache.enums)) {
      if (meta.kind === 'domain' || this.usedEnums.has(key)) enums[key] = meta;
    }
    return {
      models,
      enums,
      docs,
      unregistered: this.unregistered(models),
      warnings: this.warnings,
    };
  }

  /** The pulled bases no entry registers, with what leaving each out cost:
   * the relations of registered models that point at it, which the
   * artifact silently lacked (B162). */
  private unregistered(
    models: Record<string, ModelMeta>,
  ): ExtractResult['unregistered'] {
    const registered = new Set(this.handles.map((handle) => handle.cacheModel));
    const shadows = new Set(
      Object.values(models).flatMap((model) =>
        model.i18n === undefined
          ? []
          : [`${model.i18n.schema}.${model.i18n.table}`]
      ),
    );
    const out: ExtractResult['unregistered'] = [];
    for (const [base, cached] of Object.entries(this.cache.models)) {
      if (registered.has(cached)) continue;
      if (shadows.has(`${cached.schema}.${cached.table}`)) continue;
      const dropped: string[] = [];
      for (const handle of this.handles) {
        for (
          const [name, relation] of Object.entries(
            handle.cacheModel.relations,
          )
        ) {
          if (relation.target === base || relation.through === base) {
            dropped.push(`${handle.key}.${name}`);
          }
        }
      }
      out.push({ base, dropped });
    }
    return out;
  }

  /** The JSDoc the checker sees on the model and each of its properties —
   * inherited from the pulled base interface (where `pull` put the database
   * comments) or written in the entry file, whichever the declaration carries.
   * An entry interface's own doc shadows the base's; a property's doc rides
   * its declaring symbol, so `extends` inherits it for free. */
  private extractDocs(handle: ModelHandle): ModelDocs {
    const fields: Record<string, string> = Object.create(null);
    for (const prop of handle.type.getProperties()) {
      const doc = this.docOf(prop);
      if (doc !== '') fields[prop.getName()] = doc;
    }
    const model = this.docOf(handle.symbol) || this.docOf(handle.baseSymbol);
    return { ...(model !== '' ? { model } : {}), fields };
  }

  private docOf(symbol: ts.Symbol | undefined): string {
    if (symbol === undefined) return '';
    return ts.displayPartsToString(symbol.getDocumentationComment(this.checker))
      .trim();
  }

  private extractModel(handle: ModelHandle): ModelMeta {
    const { cacheModel } = handle;
    const columns: Record<string, ColumnMeta> = {};
    const relations: Record<string, RelationMeta> = {};
    const primaryKey: string[] = [];
    const uniqueGroups = new Map<string, string[]>();
    const partitionKey: string[] = [];
    let deletedAt: string | undefined;
    let tenant: string | undefined;
    let updatedAt: string | undefined;
    let version: string | undefined;

    // i18n first: translated props resolve against the shadow table's cache
    // entries (specs/i18n.md — they are virtual on the parent).
    const i18n = handle.i18nType === undefined
      ? undefined
      : this.extractI18n(handle);

    for (const prop of handle.type.getProperties()) {
      const name = prop.getName();
      if (name === '__view' || name === '__materialized') continue;
      const type = this.typeOfSymbol(prop);
      const nonNull = type.getNonNullableType();

      // Hidden (specs/hidden-columns.md) subtracts a column from every
      // default projection, so it only means something on a column that
      // would otherwise be in one.
      if (hasProp(nonNull, '__hidden')) {
        if (
          hasProp(nonNull, '__tsVector') || hasProp(nonNull, '__custom') ||
          hasProp(nonNull, '__customSql') || isRelation(nonNull)
        ) {
          throw new CliError(
            `cosmo: ${handle.key}.${name}: Hidden marks a scalar column — relations, Custom / CustomSql and TsVector columns are already out of every default projection (docs/hidden-columns.md)`,
          );
        }
        if (hasProp(nonNull, '__pKey')) {
          throw new CliError(
            `cosmo: ${handle.key}.${name}: a primary-key column cannot be Hidden — row identity rides every projection (docs/hidden-columns.md)`,
          );
        }
      }
      if (hasProp(nonNull, '__tsVector')) {
        columns[name] = this.tsVectorColumn(name, prop, nonNull, handle, i18n);
        continue;
      }
      if (isRelation(nonNull)) {
        const relation = this.extractRelation(handle, name, nonNull);
        if (relation !== undefined) relations[name] = relation;
        continue;
      }

      const column = this.extractColumn(handle, name, type, nonNull, i18n);
      const codec = this.codecOf(handle, name, nonNull, column.meta);
      if (codec !== undefined) column.meta = { ...column.meta, codec };
      columns[name] = column.meta;

      if (hasProp(nonNull, '__pKey')) primaryKey.push(name);
      if (hasProp(nonNull, '__partitionKey')) partitionKey.push(name);
      // Columns cosmo maintains (specs/soft-delete.md,
      // specs/timestamps-versions.md): `now()` into a non-timestamp or `+ 1`
      // into a non-number is a runtime error better caught here, and so is a
      // nullability that contradicts what the maintenance means — a NOT NULL
      // `DeletedAt` marks every row deleted, a nullable `Version` counts
      // nothing (backlog B71).
      if (hasProp(nonNull, '__deletedAt')) {
        if (column.meta.decode !== 'date') {
          throw new CliError(
            `cosmo: ${handle.key}.${name}: DeletedAt needs a timestamp column, got '${column.meta.pgType}'`,
          );
        }
        if (!column.meta.nullable) {
          throw new CliError(
            `cosmo: ${handle.key}.${name}: DeletedAt needs a nullable column — a live row is one where it \`is null\`, so NOT NULL reads every row as deleted and \`restore\` cannot clear it`,
          );
        }
        deletedAt = name;
      }
      // The tenant column (specs/tenant-scopes.md): one per model, an
      // equality the scope binds, and a row that is in some scope.
      if (hasProp(nonNull, '__tenant')) {
        if (tenant !== undefined) {
          throw new CliError(
            `cosmo: ${handle.key}: two Tenant columns (${tenant}, ${name}) — a model has one scope column`,
          );
        }
        if (!TENANT_FAMILY.test(column.meta.decode)) {
          throw new CliError(
            `cosmo: ${handle.key}.${name}: Tenant needs a column with an equality key (int, bigint, uuid, text, an enum), got '${column.meta.pgType}'`,
          );
        }
        if (
          column.meta.nullable && cacheModel.kind !== 'view' &&
          cacheModel.kind !== 'materializedView'
        ) {
          throw new CliError(
            `cosmo: ${handle.key}.${name}: Tenant needs a NOT NULL column — a NULL row is in no scope, and the root client cannot reach the model`,
          );
        }
        tenant = name;
      } else if (cacheModel.columns[name]?.tenant === true) {
        throw new CliError(
          `cosmo: ${handle.key}.${name}: pull tagged this column Tenant (cosmo.json tenantKey) and the entry re-declares it without the tag — keep \`Tenant<…>\` on it, or remove tenantKey from cosmo.json`,
        );
      }
      if (hasProp(nonNull, '__updatedAt')) {
        if (column.meta.decode !== 'date') {
          throw new CliError(
            `cosmo: ${handle.key}.${name}: UpdatedAt needs a timestamp column, got '${column.meta.pgType}'`,
          );
        }
        updatedAt = name;
      }
      if (hasProp(nonNull, '__lazyBytes')) {
        columns[name] = this.lazyColumn(
          handle,
          name,
          nonNull,
          column.meta,
          i18n,
        );
      }
      if (hasProp(nonNull, '__version')) {
        if (column.meta.decode !== 'number') {
          throw new CliError(
            `cosmo: ${handle.key}.${name}: Version needs an integer column, got '${column.meta.pgType}'`,
          );
        }
        if (column.meta.nullable) {
          throw new CliError(
            `cosmo: ${handle.key}.${name}: Version needs a NOT NULL column — the counter advances with \`${column.meta.column} + 1\`, which is NULL on a NULL row, and \`ifVersion\` then matches nothing`,
          );
        }
        version = name;
      }
      // A column can be in several constraints at once, so the tag carries a
      // union of labels and each one gets the column (B49).
      for (const group of this.uniqueGroupsOf(nonNull) ?? []) {
        const label = group === '' ? name : group;
        uniqueGroups.set(label, [...uniqueGroups.get(label) ?? [], name]);
      }
    }

    // Cache order wins for the primary key when it covers the same props —
    // property order is declaration order otherwise.
    const orderedPk = cacheModel.primaryKey.length === primaryKey.length &&
        cacheModel.primaryKey.every((prop) => primaryKey.includes(prop))
      ? cacheModel.primaryKey
      : primaryKey;

    const uniques: Record<string, string[]> = {};
    for (const [label, props] of uniqueGroups) {
      const cached = cacheModel.uniques[label];
      uniques[label] = cached !== undefined &&
          cached.length === props.length &&
          cached.every((prop) => props.includes(prop))
        ? cached
        : props;
    }

    // A partial unique holds only the rows whose column is null unique
    // (B251): among live rows when that column is the DeletedAt one. On any
    // other column its key repeats among the rest, so the artifact records
    // no group — said, not refused: a fresh scaffold tags no DeletedAt, and
    // the cardinality guard still stops a write that addresses two rows.
    const liveUniques: string[] = [];
    for (const label of Object.keys(uniques)) {
      const prop = cacheModel.uniquesWhereNull?.[label];
      if (prop === undefined) continue;
      if (prop !== deletedAt) {
        this.warnings.push(
          `cosmo generate: ${handle.key}: the unique ${
            JSON.stringify(uniques[label])
          } is a partial index (WHERE ${
            columns[prop].column
          } IS NULL), so its key repeats among the other rows — left out of the artifact; tag ${prop} \`DeletedAt\` if it is soft delete's uniqueness among live rows, or re-declare the column${
            uniques[label].length === 1 ? '' : 's'
          } without \`Unique\` (Omit from the base interface)`,
        );
        delete uniques[label];
        continue;
      }
      liveUniques.push(label);
    }

    return {
      table: cacheModel.table,
      schema: cacheModel.schema,
      kind: cacheModel.kind,
      columns,
      primaryKey: orderedPk,
      uniques,
      ...(liveUniques.length > 0 ? { liveUniques: liveUniques.sort() } : {}),
      ...(partitionKey.length > 0 ? { partitionKey } : {}),
      ...(deletedAt !== undefined ? { deletedAt } : {}),
      ...(tenant !== undefined ? { tenant } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
      ...(version !== undefined ? { version } : {}),
      relations,
      ...(i18n !== undefined ? { i18n: i18n.meta } : {}),
      replicaIdentity: cacheModel.replicaIdentity,
      ...(cacheModel.reads === undefined ? {} : { reads: cacheModel.reads }),
    };
  }

  // -------------------------------------------------------------- columns

  private extractColumn(
    handle: ModelHandle,
    name: string,
    type: ts.Type,
    nonNull: ts.Type,
    i18n: I18nExtraction | undefined,
  ): { meta: ColumnMeta } {
    const custom = hasProp(nonNull, '__custom')
      ? 'app'
      : hasProp(nonNull, '__customSql')
      ? 'sql'
      : undefined;
    if (custom !== undefined) {
      // A real column under the same name (B214): the resolver's value
      // would shadow it on every read, and a NOT NULL one would fail every
      // create on a column cosmo refuses to write. Its default would have
      // made it Auto, which tsc catches; without one nothing did.
      const real = handle.cacheModel.columns[name];
      if (real !== undefined) {
        throw new CliError(
          customShadowLine(
            `${handle.key}.${name}`,
            custom,
            handle.cacheModel,
            real.column,
          ),
        );
      }
      return {
        meta: {
          column: name,
          pgType: '',
          decode: this.carrierDecode(nonNull),
          nullable: isNullable(type),
          auto: false,
          generated: false,
          custom,
        },
      };
    }

    const cached = handle.cacheModel.columns[name] ??
      i18n?.shadowColumns[name];
    if (cached === undefined) {
      // Said as what the cache shows (B219): after a migration renamed the
      // column the entry overrides, the override is a property of its own,
      // and the pull that just ran cannot bring the old name back.
      const { schema, table } = handle.cacheModel;
      const family = this.carrierDecode(nonNull);
      const own = new Set(this.ownProps(handle.symbol));
      const candidates = Object.entries(handle.cacheModel.columns)
        .filter(([prop, column]) => !own.has(prop) && column.decode === family)
        .map(([, column]) => column.column);
      throw new CliError(
        `cosmo: ${handle.key}.${name} names no column of ${schema}.${table} — the database has none, so \`cosmo pull\` will not add one. If the column was renamed, rename the override${
          candidates.length === 0
            ? ''
            : ` (${schema}.${table} has ${
              candidates.slice(0, 3).join(', ')
            }, which the entry does not override)`
        }; otherwise remove it, or declare it Custom/CustomSql`,
      );
    }
    // The family is pull's; an Opaque column's carrier (however the entry
    // narrowed it) is the `scalars` codec's business
    // (specs/extensible-scalars.md).
    const decode = cached.decode;
    // An enum list's labels are the enum's too (B368).
    const element = decode.replace(/^scalarList:/, '');
    if (element.startsWith('enum:')) {
      this.usedEnums.add(element.slice('enum:'.length));
    }
    const srid = this.sridOf(nonNull) ?? cached.srid;
    const dims = this.dimsOf(nonNull) ?? cached.dims;
    return {
      meta: {
        column: cached.column,
        pgType: cached.pgType,
        decode,
        nullable: cached.nullable,
        auto: cached.auto || hasProp(nonNull, '__auto'),
        // The tag counts as well as the cache: an entry may declare a
        // trigger-maintained column `Generated<…>` to say cosmo must never
        // write it, the same way `Auto` opts a column out of required
        // (B52).
        generated: cached.generated || hasProp(nonNull, '__generated'),
        ...(srid !== undefined ? { srid } : {}),
        ...(dims !== undefined ? { dims } : {}),
        ...(cached.nondeterministic === true
          ? { nondeterministic: true as const }
          : {}),
        ...qualifiedOf(cached),
        ...(hasProp(nonNull, '__hidden') ? { hidden: true } : {}),
      },
    };
  }

  /** A `LazyBytes` column (specs/lazy-bytes.md, B403): a `bytea` column of
   * a table with a primary key — a handle reads its row back by its key and
   * `xmin`, which a view has none of — that is neither the key nor
   * translated. A storage other than `EXTERNAL` is a warning: every chunk
   * read decompresses the value's prefix, so a chunked read of a compressed
   * value is quadratic, but a column of small values loses nothing. */
  private lazyColumn(
    handle: ModelHandle,
    name: string,
    nonNull: ts.Type,
    meta: ColumnMeta,
    i18n: I18nExtraction | undefined,
  ): ColumnMeta {
    const { cacheModel } = handle;
    const at = `cosmo: ${handle.key}.${name}: LazyBytes`;
    const refuse = (why: string): never => {
      throw new CliError(`${at} ${why} (docs/postgres-types/lazy-bytes.md)`);
    };
    if (meta.decode !== 'bytes') {
      refuse(`needs a bytea column, got '${meta.pgType}'`);
    }
    if (!ROW_TABLES.has(cacheModel.kind)) {
      refuse(
        'needs a table — a handle reads its row back by primary key and xmin, which a view or materialized view has none of',
      );
    }
    if (cacheModel.primaryKey.length === 0) {
      refuse(
        `needs a primary key on ${cacheModel.schema}.${cacheModel.table} — a handle reads its row back by it`,
      );
    }
    if (hasProp(nonNull, '__pKey')) refuse('cannot mark a primary-key column');
    if (i18n?.shadowColumns[name] !== undefined) {
      refuse('cannot mark a translated column');
    }
    const storage = cacheModel.columns[name]?.storage;
    if (storage !== undefined && storage !== 'e') {
      this.warnings.push(
        `${at}: ${cacheModel.schema}.${cacheModel.table}.${meta.column} is stored '${
          STORAGE[storage]
        }', so every chunk read decompresses the value up to the chunk — a chunked read is quadratic in the value's size. Store it out of line, uncompressed: ALTER TABLE ${cacheModel.schema}.${cacheModel.table} ALTER COLUMN ${meta.column} SET STORAGE EXTERNAL (it applies to new writes; existing values keep their storage until rewritten) (docs/postgres-types/lazy-bytes.md)`,
      );
    }
    return { ...meta, lazy: true };
  }

  private tsVectorColumn(
    name: string,
    prop: ts.Symbol,
    nonNull: ts.Type,
    handle: ModelHandle,
    i18n: I18nExtraction | undefined,
  ): ColumnMeta {
    // A translated vector lives on the shadow table (specs/full-text-search.md
    // i18n interaction) — its pull facts (generated flag, regconfig) too.
    const cached = handle.cacheModel.columns[name] ??
      i18n?.shadowCache[name];
    // Weights come from the `TsVector<Model, Weights>` alias args when the
    // checker preserved them, else from pull's parse of the generated-column
    // expression, else default 'D' per source key from the tag.
    let weights = this.aliasWeights(prop) ?? cached?.weights;
    if (weights === undefined) {
      weights = {};
      for (
        const source of literalsOf(this.propType(nonNull, '__tsVectorSources'))
      ) {
        weights[source] = 'D';
      }
    }
    return {
      column: cached?.column ?? name,
      pgType: cached?.pgType ?? 'tsvector',
      decode: 'tsvector',
      nullable: false,
      auto: false,
      generated: cached?.generated ?? false,
      sources: Object.keys(weights),
      weights,
      ...(cached?.config !== undefined ? { config: cached.config } : {}),
      ...(cached?.configs !== undefined ? { configs: cached.configs } : {}),
    };
  }

  /** Recover `TsVector<Model, { title: 'A' }>`'s second alias argument. */
  private aliasWeights(
    prop: ts.Symbol,
  ): Record<string, 'A' | 'B' | 'C' | 'D'> | undefined {
    const declared = this.typeOfSymbol(prop);
    const args = declared.aliasTypeArguments;
    // `TsVector<Model>` names no weights (B355): pull's parse, if any.
    if (
      declared.aliasSymbol?.getName() !== 'TsVector' || args === undefined ||
      args.length < 2 || (args[1].flags & ts.TypeFlags.Never) !== 0
    ) {
      return undefined;
    }
    const weights: Record<string, 'A' | 'B' | 'C' | 'D'> = {};
    for (const source of args[1].getProperties()) {
      const value = this.typeOfSymbol(source);
      if (value.isStringLiteral()) {
        weights[source.getName()] = value.value as 'A' | 'B' | 'C' | 'D';
      }
    }
    return weights;
  }

  /** Decode family for custom-column carriers — SQL expressions must decode
   * like any column; app resolvers never touch SQL but the field is total. */
  private carrierDecode(nonNull: ts.Type): DecodeFamily {
    if (nonNull.flags & ts.TypeFlags.NumberLike) return 'number';
    if (nonNull.flags & ts.TypeFlags.StringLike) return 'string';
    if (nonNull.flags & ts.TypeFlags.BooleanLike) return 'boolean';
    if (nonNull.flags & ts.TypeFlags.BigIntLike) return 'bigint';
    // `boolean & brand` distributes into `(true & brand) | (false & brand)`;
    // a union decodes as its members when they all agree.
    if (nonNull.isUnion()) {
      const inner = new Set(
        nonNull.types.map((member) => this.carrierDecode(member)),
      );
      if (inner.size === 1) return [...inner][0];
    }
    if (nonNull.isIntersection()) {
      for (const member of nonNull.types) {
        const inner = this.carrierDecode(member);
        if (inner !== 'json') return inner;
      }
    }
    if (nonNull.getSymbol()?.getName() === 'Date') return 'date';
    return 'json';
  }

  /** Every label the column's `Unique` tag carries; `['']` for the tagger's
   * default and for a non-literal group. */
  private uniqueGroupsOf(nonNull: ts.Type): string[] | undefined {
    if (!hasProp(nonNull, '__unique')) return undefined;
    const literals = literalsOf(this.propType(nonNull, '__uniqueGroup'));
    return literals.length > 0 ? literals : [''];
  }

  private sridOf(nonNull: ts.Type): number | undefined {
    for (const key of ['__geoSrid', '__geogSrid']) {
      const type = this.propType(nonNull, key);
      if (type !== undefined && type.isNumberLiteral()) return type.value;
    }
    return undefined;
  }

  /** `Codec<'tagList', …>`'s name (B358), or undefined on a column without
   * one. Refused where the stored value is what cosmo itself reads: row
   * identity, a value cosmo maintains, a geometry it builds, a Custom
   * column that has no stored value. */
  private codecOf(
    handle: ModelHandle,
    name: string,
    nonNull: ts.Type,
    meta: ColumnMeta,
  ): string | undefined {
    if (!hasProp(nonNull, '__codec')) return undefined;
    const at = `cosmo: ${handle.key}.${name}`;
    const type = this.propType(nonNull, '__codecName');
    if (type === undefined || !type.isStringLiteral() || type.value === '') {
      throw new CliError(
        `${at}: a Codec is named by a string literal — Codec<'tagList', string[]> (docs/extensible-scalars/carriers.md)`,
      );
    }
    const refused = meta.custom !== undefined
      ? 'a Custom / CustomSql column has no stored value to decode'
      : meta.decode === 'geometry' || meta.decode === 'geography'
      ? 'a geometry is built from GeoJSON by cosmo itself'
      : hasProp(nonNull, '__pKey')
      ? 'a primary key is row identity, compared as stored'
      : ['__tenant', '__deletedAt', '__updatedAt', '__version'].some((tag) =>
          hasProp(nonNull, tag)
        )
      ? 'cosmo maintains this column and reads it as stored'
      : undefined;
    if (refused !== undefined) {
      throw new CliError(
        `${at}: cannot be a Codec column — ${refused} (docs/extensible-scalars/encoded-columns.md)`,
      );
    }
    return type.value;
  }

  /** `Vector<3>`'s dimensions off the tag, when literal. */
  private dimsOf(nonNull: ts.Type): number | undefined {
    const type = this.propType(nonNull, '__vectorDims');
    return type !== undefined && type.isNumberLiteral()
      ? type.value
      : undefined;
  }

  // ------------------------------------------------------------ relations

  private extractRelation(
    handle: ModelHandle,
    name: string,
    nonNull: ts.Type,
  ): RelationMeta | undefined {
    const cached = handle.cacheModel.relations[name];
    if (cached !== undefined) {
      // No discriminator here: a cached relation is one the database
      // constrains, and a foreign key points at exactly one table. Adding
      // one would mean redeclaring the base's relation, which cannot
      // type-check either — `BelongsTo`'s two discriminator slots default to
      // `never`, and nothing but `never` is assignable to it (backlog B81).
      const target = this.keyOfBase(cached.target);
      const through = cached.through !== undefined
        ? this.keyOfBase(cached.through)
        : undefined;
      // Relations to unregistered models are dropped, not errors — e.g. the
      // i18n shadow table stays out of Models by design (specs/i18n.md).
      if (target === undefined) return undefined;
      if (cached.through !== undefined && through === undefined) {
        return undefined;
      }
      return {
        kind: cached.kind,
        target,
        pairs: cached.pairs,
        ...(through !== undefined
          ? { through, targetPairs: cached.targetPairs }
          : {}),
        ...(cached.onDelete === undefined ? {} : { onDelete: cached.onDelete }),
        ...(cached.onUpdate === undefined ? {} : { onUpdate: cached.onUpdate }),
      };
    }
    return this.extractAuthoredRelation(
      handle,
      name,
      nonNull,
      this.discriminatorOf(nonNull),
    );
  }

  /** Entry-authored relations (no cache entry): rebuild the join facts from
   * the tag parameters. */
  private extractAuthoredRelation(
    handle: ModelHandle,
    name: string,
    nonNull: ts.Type,
    discriminator: RelationMeta['discriminator'],
  ): RelationMeta {
    const fail = (reason: string): never => {
      throw new CliError(`cosmo: relation ${handle.key}.${name}: ${reason}`);
    };

    if (hasProp(nonNull, '__belongsTo')) {
      const target = this.targetKeyOf(this.propType(nonNull, '__belongsToRef'));
      if (target === undefined) {
        return fail('target model is not registered in Models');
      }
      const selfCals = literalsOf(this.propType(nonNull, '__belongsToSelfCal'));
      const refCals = literalsOf(this.propType(nonNull, '__belongsToRefCal'));
      if (selfCals.length !== refCals.length) {
        return fail('local/foreign key counts differ');
      }
      return {
        kind: 'belongsTo',
        target,
        pairs: selfCals.map((selfCal, i) => [selfCal, refCals[i]]),
        ...(discriminator !== undefined ? { discriminator } : {}),
      };
    }

    for (
      const [marker, refKey, relKey, kind] of [
        ['__hasOne', '__hasOneRef', '__hasOneRel', 'hasOne'],
        ['__hasMany', '__hasManyRef', '__hasManyRel', 'hasMany'],
      ] as const
    ) {
      if (!hasProp(nonNull, marker)) continue;
      const refType = this.propType(nonNull, refKey);
      const target = this.targetKeyOf(refType);
      if (target === undefined) {
        return fail('target model is not registered in Models');
      }
      const reverse = literalsOf(this.propType(nonNull, relKey))[0];
      const reverseTag = this.relationTagOnModel(target, reverse);
      if (reverseTag === undefined) {
        return fail(`reverse relation '${reverse}' not found on '${target}'`);
      }
      this.checkArm(reverseTag, `${target}.${reverse}`, handle.key, fail);
      // Invert the reverse BelongsTo: its selfCal columns live on the target.
      const selfCals = literalsOf(
        this.propType(reverseTag, '__belongsToSelfCal'),
      );
      const refCals = literalsOf(
        this.propType(reverseTag, '__belongsToRefCal'),
      );
      return {
        kind,
        target,
        pairs: refCals.map((refCal, i) => [refCal, selfCals[i]]),
      };
    }

    // isRelation admitted this prop and the belongsTo/hasOne/hasMany markers
    // did not match, so a through marker is present.
    const kind = hasProp(nonNull, '__oneThrough')
      ? 'hasOneThrough' as const
      : 'hasManyThrough' as const;
    const prefix = kind === 'hasOneThrough' ? '__oneThrough' : '__manyThrough';
    const target = this.targetKeyOf(this.propType(nonNull, `${prefix}Ref`));
    const through = this.targetKeyOf(
      this.propType(nonNull, `${prefix}Through`),
    );
    if (target === undefined || through === undefined) {
      return fail('target or through model is not registered in Models');
    }
    const throughCals = literalsOf(
      this.propType(nonNull, `${prefix}ThroughCal`),
    );
    const refCals = literalsOf(this.propType(nonNull, `${prefix}RefCal`));
    if (throughCals.length !== 2 || refCals.length !== 1) {
      return fail(
        'through relations without a pull cache entry support exactly ' +
          'one near and one far column',
      );
    }
    // `ThroughCal`'s two literals come back in union order, which is the
    // order the checker first met them, not the order they were written. The
    // near one is whichever the join model points back at this model through
    // — unless both do (a self-relation through a join table), where the
    // written order is all there is.
    const [first, second] = throughCals;
    const swap = !this.pointsAt(through, first, handle.key) &&
      this.pointsAt(through, second, handle.key);
    const [near, far] = swap ? [second, first] : [first, second];
    // The through model's BelongsTo with selfCal == near points back at
    // this model; its refCal is the near-side key here.
    const nearTag = this.belongsToWithSelfCal(through, near);
    if (nearTag === undefined) {
      return fail(`no BelongsTo on '${through}' uses '${near}'`);
    }
    const nearRef = literalsOf(this.propType(nearTag, '__belongsToRefCal'))[0];
    this.checkArm(nearTag, `${through}'s '${near}'`, handle.key, fail);
    this.checkArm(
      this.belongsToWithSelfCal(through, far),
      `${through}'s '${far}'`,
      target,
      fail,
    );
    return {
      kind,
      target,
      pairs: [[nearRef, near]],
      through,
      targetPairs: [[far, refCals[0]]],
    };
  }

  /** The polymorphic pair, read off the tag's `__belongsToDisc` method
   * (`core.ts`): its two parameters carry DiscKey and DiscMap. Every
   * authored relation comes through here, so a tag without the method — a
   * `HasMany`, say — and a `BelongsTo` whose key parameter is the `never`
   * that means "no discriminator" both answer `undefined`. */
  private discriminatorOf(
    nonNull: ts.Type | undefined,
  ): RelationMeta['discriminator'] | undefined {
    const [signature] =
      this.propType(nonNull, '__belongsToDisc')?.getCallSignatures() ?? [];
    if (signature === undefined) return undefined;
    const [keyParam, mapParam] = signature.getParameters();
    const column = literalsOf(this.typeOfSymbol(keyParam))[0];
    if (column === undefined) return undefined;
    const map: Record<string, string> = {};
    for (const value of this.typeOfSymbol(mapParam).getProperties()) {
      const target = this.targetKeyOf(this.typeOfSymbol(value));
      if (target !== undefined) map[value.getName()] = target;
    }
    return { column, map };
  }

  /** Whether `modelKey`'s BelongsTo over `selfCal` can point at `target`:
   * its target, or one of its polymorphic map's. No such BelongsTo points
   * nowhere. */
  private pointsAt(modelKey: string, selfCal: string, target: string): boolean {
    const tag = this.belongsToWithSelfCal(modelKey, selfCal);
    const discriminator = this.discriminatorOf(tag);
    return discriminator === undefined
      ? this.targetKeyOf(this.propType(tag, '__belongsToRef')) === target
      : Object.values(discriminator.map).includes(target);
  }

  /** A has-relation onto a polymorphic BelongsTo reaches the rows whose
   * discriminator names `side` (specs/polymorphic-relations.md "The inverse
   * side"): a map naming no value for it would give the relation no rows at
   * all, so the entry file is refused here rather than at every client's
   * intake. */
  private checkArm(
    owning: ts.Type | undefined,
    what: string,
    side: string,
    fail: (reason: string) => never,
  ): void {
    const discriminator = this.discriminatorOf(owning);
    if (discriminator === undefined) return;
    if (Object.values(discriminator.map).includes(side)) return;
    fail(`${what} is polymorphic, and its DiscMap maps no value to '${side}'`);
  }

  /** The declared type of `model`'s relation property `prop`. */
  private relationTagOnModel(
    modelKey: string,
    prop: string,
  ): ts.Type | undefined {
    const handle = this.handles.find((h) => h.key === modelKey);
    const symbol = handle?.type.getProperty(prop);
    if (symbol === undefined) return undefined;
    return this.typeOfSymbol(symbol).getNonNullableType();
  }

  /** Find the BelongsTo tag on `modelKey` whose SelfCal is exactly `selfCal`. */
  private belongsToWithSelfCal(
    modelKey: string,
    selfCal: string,
  ): ts.Type | undefined {
    // modelKey came out of targetKeyOf, so the handle exists.
    const handle = this.handles.find((h) => h.key === modelKey) as ModelHandle;
    for (const prop of handle.type.getProperties()) {
      const type = this.typeOfSymbol(prop).getNonNullableType();
      if (!hasProp(type, '__belongsTo')) continue;
      const cals = literalsOf(this.propType(type, '__belongsToSelfCal'));
      if (cals.length === 1 && cals[0] === selfCal) return type;
    }
    return undefined;
  }

  /** Map a relation Ref type (interface, Base interface, or union of them)
   * to a registered model key. */
  private targetKeyOf(type: ts.Type | undefined): string | undefined {
    if (type === undefined) return undefined;
    const nonNull = type.getNonNullableType();
    // HasMany refs arrive as `Ref` (the tag param), unions member-by-member.
    const candidates = nonNull.isUnion() ? nonNull.types : [nonNull];
    for (const candidate of candidates) {
      const symbol = interfaceSymbolOf(candidate);
      if (symbol === undefined) continue;
      const key = this.modelBySymbol.get(symbol);
      if (key !== undefined) return key;
    }
    return undefined;
  }

  // ----------------------------------------------------------------- i18n

  private extractI18n(handle: ModelHandle): I18nExtraction {
    const type = handle.i18nType as ts.Type;
    const shadowName = `${handle.cacheModel.name}I18n`;
    const shadow = this.cache.models[`${shadowName}Base`];
    if (shadow === undefined) {
      throw new CliError(
        `cosmo: ${handle.key} registers i18n but the cache has no ` +
          `'${shadowName}' table — re-run \`cosmo pull\``,
      );
    }
    const props = type.getProperties().map((p) => p.getName());
    // The derived I18nTable shape: `lang`, the parent FK (PKey+FKey), and
    // the translated keys (specs/i18n.md).
    const fkProp = props.find((prop) =>
      prop !== 'lang' && shadow.primaryKey.includes(prop)
    );
    if (fkProp === undefined) {
      throw new CliError(
        `cosmo: ${handle.key}: cannot identify the i18n parent key among ` +
          props.join(', '),
      );
    }
    const translated = props.filter((prop) =>
      prop !== 'lang' && prop !== fkProp
    );
    const shadowColumns: Record<string, ColumnMeta> = {};
    for (const prop of translated) {
      const cached = shadow.columns[prop];
      if (cached === undefined) {
        throw new CliError(
          `cosmo: ${handle.key}: translated column '${prop}' is not on ` +
            `'${shadowName}'`,
        );
      }
      shadowColumns[prop] = {
        column: cached.column,
        pgType: cached.pgType,
        decode: cached.decode,
        nullable: cached.nullable,
        auto: cached.auto,
        generated: cached.generated,
        ...qualifiedOf(cached),
      };
    }
    return {
      shadowColumns,
      shadowCache: shadow.columns,
      meta: {
        table: shadow.table,
        schema: shadow.schema,
        langColumn: shadow.columns['lang']?.column ?? 'lang',
        // fkProp comes from shadow.primaryKey, which mirrors columns.
        parentColumn: (shadow.columns[fkProp] as CacheColumn).column,
        columns: translated,
      },
    };
  }

  // -------------------------------------------------------------- helpers

  private typeOfSymbol(symbol: ts.Symbol): ts.Type {
    return this.checker.getTypeOfSymbolAtLocation(symbol, this.site);
  }

  private propType(
    type: ts.Type | undefined,
    name: string,
  ): ts.Type | undefined {
    const symbol = type?.getProperty(name);
    return symbol === undefined ? undefined : this.typeOfSymbol(symbol);
  }

  /** The cache model backing an entry interface: walk the base-type chain
   * until a `XBase` name the cache knows. */
  private findCacheModel(symbol: ts.Symbol, key: string): CacheModel {
    const queue: ts.Symbol[] = [symbol];
    const seen = new Set<ts.Symbol>();
    while (queue.length > 0) {
      const current = queue.shift() as ts.Symbol;
      if (seen.has(current)) continue;
      seen.add(current);
      const cached = this.cache.models[current.getName()];
      if (cached !== undefined) return cached;
      const declared = this.checker.getDeclaredTypeOfSymbol(current);
      if (declared.isClassOrInterface()) {
        for (const base of this.checker.getBaseTypes(declared)) {
          const baseSymbol = interfaceSymbolOf(base);
          if (baseSymbol !== undefined) queue.push(baseSymbol);
        }
      }
    }
    const narrowed = this.narrowedBase(symbol);
    if (narrowed !== undefined) {
      // B165: renaming a pulled relation by `Omit`-ting it read as "does not
      // extend a pulled base interface", which names neither the cause nor
      // the recipe that works.
      throw new CliError(
        `cosmo: Models entry '${key}' extends ${narrowed.helper}<${narrowed.base}, …> — an entry extends its pulled base whole; ${narrowed.helper} of a pulled column or relation is not supported. To name a relation differently, keep the pulled one and declare yours beside it (\`Labels: HasManyThrough<…>\`, docs/schema-workflow/relations.md)`,
      );
    }
    // A base the heritage clause names that pull no longer emits (B219):
    // its table was dropped or renamed, and the pull that just ran says
    // which. "Re-run pull" changed nothing.
    const gone = this.missingBase(symbol);
    if (gone !== undefined) {
      const unclaimed = Object.keys(this.cache.models).filter((base) =>
        !new RegExp(`\\b${base}\\b`).test(
          symbol.declarations![0].getSourceFile().text,
        )
      );
      throw new CliError(
        `cosmo: Models entry '${key}': ${symbol.getName()} extends ${gone}, which pull no longer emits — its table is not in the database (dropped or renamed); remove the entry and its Models line${
          unclaimed.length === 0
            ? ''
            : `, or point it at the renamed table's base (pull emitted ${
              unclaimed.slice(0, 3).join(', ')
            }, which no entry extends)`
        }`,
      );
    }
    throw new CliError(
      `cosmo: Models entry '${key}' does not extend a pulled base ` +
        `interface — re-run \`cosmo pull\` or fix the entry file`,
    );
  }

  /** The property names an entry interface declares itself. */
  private ownProps(symbol: ts.Symbol): string[] {
    // An index or call signature names nothing.
    return symbol.declarations!.filter(ts.isInterfaceDeclaration)
      .flatMap((declaration) =>
        declaration.members.filter((member) => member.name !== undefined)
          .map((member) => member.name!.getText())
      );
  }

  /** An `XBase` the interface's heritage clause names that the cache does
   * not have. */
  private missingBase(symbol: ts.Symbol): string | undefined {
    for (
      const declaration of symbol.declarations!.filter(
        ts.isInterfaceDeclaration,
      )
    ) {
      for (const clause of declaration.heritageClauses ?? []) {
        for (const type of clause.types) {
          const name = type.expression.getText().replace(/^.*\./, '');
          if (name.endsWith('Base') && this.cache.models[name] === undefined) {
            return name;
          }
        }
      }
    }
    return undefined;
  }

  /** An `Omit<XBase, …>` / `Pick<XBase, …>` in the interface's own
   * `extends`, over a pulled base. */
  private narrowedBase(
    symbol: ts.Symbol,
  ): { helper: string; base: string } | undefined {
    // interfaceSymbolOf guarantees an interface declaration.
    for (
      const declaration of symbol.declarations!.filter(
        ts.isInterfaceDeclaration,
      )
    ) {
      for (const clause of declaration.heritageClauses ?? []) {
        for (const type of clause.types) {
          const helper = type.expression.getText();
          const base = type.typeArguments?.[0]?.getText();
          if (
            (helper === 'Omit' || helper === 'Pick') && base !== undefined &&
            this.cache.models[base.replace(/^.*\./, '')] !== undefined
          ) {
            return { helper, base };
          }
        }
      }
    }
    return undefined;
  }

  /** The `XBase` symbol an entry interface directly extends, when it does. */
  private baseSymbolOf(symbol: ts.Symbol): ts.Symbol | undefined {
    // interfaceSymbolOf guarantees `symbol` declares an interface.
    const declared = this.checker.getDeclaredTypeOfSymbol(
      symbol,
    ) as ts.InterfaceType;
    for (const base of this.checker.getBaseTypes(declared)) {
      const baseSymbol = interfaceSymbolOf(base);
      if (
        baseSymbol !== undefined &&
        this.cache.models[baseSymbol.getName()] !== undefined
      ) {
        return baseSymbol;
      }
    }
    return undefined;
  }

  /** The model key for a cache target (`XBase`), when registered. */
  private keyOfBase(baseName: string): string | undefined {
    for (const handle of this.handles) {
      const cached = this.cache.models[baseName];
      if (cached !== undefined && handle.cacheModel === cached) {
        return handle.key;
      }
    }
    return undefined;
  }
}

interface I18nExtraction {
  shadowColumns: Record<string, ColumnMeta>;
  /** The shadow table's raw pull-cache columns — shadow-resident tsvectors
   * read their generated-expression facts here. */
  shadowCache: Record<string, CacheColumn>;
  meta: NonNullable<ModelMeta['i18n']>;
}

// ---------------------------------------------------------------- type utils

function hasProp(type: ts.Type, name: string): boolean {
  return type.getProperty(name) !== undefined;
}

const RELATION_MARKERS = [
  '__hasOne',
  '__hasMany',
  '__belongsTo',
  '__oneThrough',
  '__manyThrough',
];

function isRelation(type: ts.Type): boolean {
  return RELATION_MARKERS.some((marker) => hasProp(type, marker));
}

function isNullable(type: ts.Type): boolean {
  return type.isUnion() &&
    type.types.some((member) => (member.flags & ts.TypeFlags.Null) !== 0);
}

/** String-literal members of a (possibly union) type, in checker order. */
function literalsOf(type: ts.Type | undefined): string[] {
  if (type === undefined) return [];
  if (type.isStringLiteral()) return [type.value];
  if (type.isUnion()) {
    return type.types.filter((member): member is ts.StringLiteralType =>
      member.isStringLiteral()
    ).map((member) => member.value);
  }
  return [];
}

/** The interface symbol under intersections/brands. */
function interfaceSymbolOf(type: ts.Type): ts.Symbol | undefined {
  if (type.isIntersection()) {
    for (const member of type.types) {
      const symbol = interfaceSymbolOf(member);
      if (symbol !== undefined) return symbol;
    }
    return undefined;
  }
  const symbol = type.getSymbol();
  if (
    symbol !== undefined &&
    symbol.declarations?.some(ts.isInterfaceDeclaration) === true
  ) {
    return symbol;
  }
  return undefined;
}

/** A column's search-path-independent spellings, as `pull` recorded them
 * (backlog B142): present only where they differ from `pgType`. */
function qualifiedOf(
  cached: CacheColumn,
): Pick<ColumnMeta, 'cast' | 'eqSchema'> {
  return {
    ...(cached.cast !== undefined ? { cast: cached.cast } : {}),
    ...(cached.eqSchema !== undefined ? { eqSchema: cached.eqSchema } : {}),
  };
}
