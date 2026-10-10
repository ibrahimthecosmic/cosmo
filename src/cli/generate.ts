// `cosmo generate` — models → metadata (specs/cli.md, specs/metadata.md):
// extract the value-level schema from the final interfaces via the TS
// checker, fingerprint what was extracted, and emit the artifact — its data
// as JSON and the module that imports it. `--check` re-derives and diffs
// instead of writing (CI's stale-metadata guard).
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, relative, resolve } from 'node:path';
import type { CosmoMetadata, ModelMeta } from '../types/metadata.ts';
import { parseCache, type PullCache } from './cache.ts';
import { CliError, UsageError } from './config.ts';
import { extractModels } from './extract.ts';
import { renderClassesModule } from './classes.ts';
import { ENTRY_IMPORTS, renderImport } from './emit.ts';
import { asWritten, renderJson } from './json.ts';
import { ARTIFACT_FORMAT } from '../client/schema.ts';
import { VERSION } from '../version.ts';
import { cachePathFor } from './pull.ts';
import { camelCase, entryNames } from './naming.ts';

export interface GenerateOptions {
  entryPath: string;
  basePath?: string;
  /** Artifact output path; `undefined` = print to stdout (ad-hoc mode). */
  metadataPath?: string;
  /** Shape-classes output path (specs/decorated-classes.md); `undefined` =
   * no classes emission. */
  classesPath?: string;
  check: boolean;
  importSource: string;
  /** `cosmo.json#publication` (or `--publication`), carried into the
   * artifact so `createClient` reads the same name the CLI does — one place
   * to configure it (backlog B48). Undefined = unconfigured; the client's
   * own default stands. */
  publication?: string;
  /** `cosmo.json#tenantKey` (specs/tenant-scopes.md): the one column a
   * `Tenant` tag may sit on. */
  tenantKey?: string;
  log: (line: string) => void;
  /** Advisories (B162) — stderr, so ad-hoc mode's JSON on stdout stays
   * clean. */
  warn: (line: string) => void;
}

/** The artifact's `tenantKey` (specs/tenant-scopes.md), after the checks
 * that keep it one column: every `Tenant` tag on the column
 * `cosmo.json#tenantKey` names, under one property name. */
function tenantColumn(
  models: Record<string, ModelMeta>,
  configured: string | undefined,
): { column: string; prop: string } | undefined {
  let found: { column: string; prop: string; model: string } | undefined;
  for (const [key, model] of Object.entries(models)) {
    if (model.tenant === undefined) continue;
    const column = model.columns[model.tenant].column;
    if (column !== configured) {
      throw new CliError(
        `cosmo: ${key}.${model.tenant}: Tenant on column ${column}, but ${
          configured === undefined
            ? 'cosmo.json sets no tenantKey'
            : `cosmo.json tenantKey is ${configured}`
        } — one column scopes every model (docs/tenancy/declaring.md)`,
      );
    }
    if (found !== undefined && found.prop !== model.tenant) {
      throw new CliError(
        `cosmo: ${key}.${model.tenant} and ${found.model}.${found.prop} name the tenant column ${column} differently — \`$scope\` takes one property; rename one in the entry file`,
      );
    }
    found ??= { column, prop: model.tenant, model: key };
  }
  return found === undefined
    ? undefined
    : { column: found.column, prop: found.prop };
}

/** The tenant root (B284): the one untagged model the tagged models'
 * tenant columns reference by foreign key — `workspaces` for
 * `tasks.workspace_id → workspaces.id`. A scoped client addresses the root's
 * writes by the scope (its reads stay open), so a forgotten `where` on the
 * one table every tenant hangs off cannot rename or cascade-delete another
 * tenant. Undefined when no tenant column has a foreign key; said, and
 * undefined, when they reference several tables — no one table is the
 * tenant then. */
function tenantRoot(
  models: Record<string, ModelMeta>,
  warn: (line: string) => void,
): { model: string; prop: string } | undefined {
  const found = new Map<string, { model: string; prop: string }>();
  for (const model of Object.values(models)) {
    if (model.tenant === undefined) continue;
    for (const relation of Object.values(model.relations)) {
      // Extraction resolved every relation's target: it is a model here.
      if (
        relation.kind !== 'belongsTo' || relation.discriminator !== undefined ||
        relation.pairs.length !== 1 || relation.pairs[0][0] !== model.tenant ||
        models[relation.target].tenant !== undefined
      ) continue;
      const root = { model: relation.target, prop: relation.pairs[0][1] };
      found.set(`${root.model}.${root.prop}`, root);
    }
  }
  if (found.size > 1) {
    warn(
      `cosmo generate: the tenant columns reference ${
        [...found.keys()].sort().join(', ')
      } — no one table is the tenant root, so a scoped client leaves their writes unaddressed by the scope (docs/tenancy/declaring.md)`,
    );
    return undefined;
  }
  return found.values().next().value;
}

/** The artifact's `tenantKey`: the column (`tenantColumn`) and, when the
 * tenant columns reference one table, its root (`tenantRoot`). */
export function tenantKeyOf(
  models: Record<string, ModelMeta>,
  configured: string | undefined,
  warn: (line: string) => void,
): CosmoMetadata['tenantKey'] {
  const column = tenantColumn(models, configured);
  if (column === undefined) return undefined;
  const root = tenantRoot(models, warn);
  return root === undefined ? column : { ...column, root };
}

/** A tagged model's foreign key into another tagged model that leaves the
 * tenant column out (B283): Postgres holds the reference to some row of the
 * target, not to one of the same tenant. A scoped client refuses another
 * tenant's row at runtime; the composite key is what makes the database
 * refuse it on every path, `$execute` included. */
function crossTenantKeys(models: Record<string, ModelMeta>): string[] {
  const lines: string[] = [];
  for (const [key, model] of Object.entries(models)) {
    if (model.tenant === undefined) continue;
    const tenantColumn = model.columns[model.tenant].column;
    for (const [prop, relation] of Object.entries(model.relations)) {
      // A polymorphic key is no database foreign key at all, so there is no
      // composite key to advise; the runtime guard still covers its arms.
      const target = models[relation.target];
      if (
        relation.kind !== 'belongsTo' || relation.discriminator !== undefined ||
        relation.pairs.some(([local]) => local === model.tenant) ||
        target.tenant === undefined
      ) continue;
      const locals = relation.pairs.map(([local]) =>
        model.columns[local].column
      );
      const remote = relation.pairs.map(([, far]) =>
        target.columns[far].column
      );
      const targetTenant = target.columns[target.tenant].column;
      lines.push(
        `cosmo generate: ${key}.${prop}: the foreign key (${
          locals.join(', ')
        }) → ${target.table} leaves out ${tenantColumn}, so the database accepts a reference to another tenant's ${relation.target} (a scoped client refuses one; $execute does not) — key it (${tenantColumn}, ${
          locals.join(', ')
        }) → ${target.table} (${targetTenant}, ${
          remote.join(', ')
        }) (docs/tenancy/declaring.md)`,
      );
    }
  }
  return lines;
}

/** An untagged model that belongs to a tagged one reads every tenant's rows
 * by its own key from a scoped client (specs/tenant-scopes.md "Non-goals":
 * no scope through a parent) — said, not refused. */
function unscopedChildren(models: Record<string, ModelMeta>): string[] {
  const lines: string[] = [];
  for (const [key, model] of Object.entries(models)) {
    if (model.tenant !== undefined) continue;
    for (const relation of Object.values(model.relations)) {
      if (relation.kind !== 'belongsTo') continue;
      const target = models[relation.target];
      if (target?.tenant === undefined) continue;
      const column = target.columns[target.tenant].column;
      const has = Object.values(model.columns).some((meta) =>
        meta.column === column
      );
      lines.push(
        `cosmo generate: ${key}: belongs to ${relation.target} (tenant-scoped by ${column}) but ${
          has ? `its ${column} is not tagged Tenant` : `has no ${column}`
        } — it is not scoped, and a scoped client reads every tenant's ${key} rows by their own key; ${
          has ? 'make the column NOT NULL and re-pull' : 'add the column'
        } (docs/tenancy/declaring.md)`,
      );
      break;
    }
  }
  return lines;
}

export function generate(options: GenerateOptions): number {
  if (options.basePath === undefined) {
    throw new UsageError(
      'cosmo: generate needs the base path to find the introspection cache ' +
        '(pass --base or set models.base in cosmo.json)',
    );
  }
  const entryPath = resolve(options.entryPath);
  const basePath = resolve(options.basePath);
  refuseBadOutputs(options, entryPath, basePath);

  const cache = loadCache(options.basePath);
  // A cache before version 3 never read the foreign keys' actions (B320):
  // the artifact would say none, and a write whose key cascades would
  // return what the statement saw rather than what it left.
  if (
    cache.cacheVersion < 3 &&
    Object.values(cache.models).some((model) =>
      Object.values(model.relations).some((relation) =>
        relation.kind === 'belongsTo'
      )
    )
  ) {
    options.warn(
      'cosmo generate: the introspection cache predates foreign-key actions — re-run `cosmo pull`, so a write whose key cascades or sets null returns the rows it left',
    );
  }
  if (!existsSync(entryPath)) {
    throw new UsageError(`cosmo: entry file not found: ${entryPath}`);
  }
  const { models, enums, docs, unregistered, warnings } = extractModels(
    entryPath,
    cache,
    basePath,
  );
  reportUnregistered(unregistered, cache, options.warn);
  for (const line of warnings) options.warn(line);
  const tenantKey = tenantKeyOf(models, options.tenantKey, options.warn);
  for (const line of unscopedChildren(models)) options.warn(line);
  for (const line of crossTenantKeys(models)) options.warn(line);
  const sourceHash = hashMetadata(models, enums);
  const metadata: CosmoMetadata = {
    version: ARTIFACT_FORMAT as CosmoMetadata['version'],
    generatedBy: VERSION,
    sourceHash,
    // Omitted rather than defaulted: an artifact that spells 'cosmo' would
    // claim a name the project never chose, and `--check` would call every
    // pre-B48 artifact stale for no reason.
    ...(options.publication !== undefined
      ? { publication: options.publication }
      : {}),
    ...(tenantKey !== undefined ? { tenantKey } : {}),
    models,
    enums,
    ...(cache.extensions !== undefined ? { extensions: cache.extensions } : {}),
  };
  const classesText = options.classesPath === undefined
    ? undefined
    : renderClassesModule(metadata, options.importSource, docs);

  if (options.metadataPath === undefined) {
    if (options.check) {
      throw new UsageError(
        'cosmo: --check needs a metadata path (pass --metadata or set ' +
          'metadata in cosmo.json)',
      );
    }
    // Ad-hoc mode prints the artifact's data — the module that imports it
    // means nothing without the file beside it. The classes file (a path by
    // construction) is still written, silently: a status line here would
    // corrupt the piped JSON.
    if (classesText !== undefined) writeOut(options.classesPath!, classesText);
    options.log(renderJson(metadata));
    return 0;
  }

  const metadataPath = resolve(options.metadataPath);
  const dataPath = artifactDataPath(metadataPath);
  /** [path, text, the spelling a message uses]. `--check` names the first
   * that differs: the module a project configured, then the data beside it —
   * the file a changed schema moves — then the classes. */
  const outputs: [string, string, string][] = [
    [
      metadataPath,
      renderArtifactModule(dataPath, metadataPath, entryPath, options),
      options.metadataPath,
    ],
    [dataPath, renderJson(metadata), artifactDataPath(options.metadataPath)],
  ];
  if (classesText !== undefined) {
    outputs.push([
      resolve(options.classesPath!),
      classesText,
      options.classesPath!,
    ]);
  }
  if (options.check) {
    for (const [path, text, shown] of outputs) {
      const current = readCurrent(path);
      if (current === text || sameButWriter(current, text)) continue;
      // A file that is not there is missing, not stale (B137).
      options.log(
        current === undefined
          ? `cosmo generate --check: ${shown} does not exist yet — run \`cosmo generate\``
          : `cosmo generate --check: ${shown} is stale — re-run \`cosmo generate\``,
      );
      return 1;
    }
    options.log(`cosmo generate --check: ${options.metadataPath} is current`);
    return 0;
  }
  for (const [path, text] of outputs) writeOut(path, text);
  options.log(
    `cosmo generate: ${Object.keys(models).length} models → ` +
      `${options.metadataPath} + ${artifactDataPath(options.metadataPath)}`,
  );
  if (classesText !== undefined) {
    options.log(`cosmo generate: classes → ${options.classesPath}`);
  }
  return 0;
}

/** Pulled tables `Models` leaves out, said on every run (B162): the client
 * reads the artifact, so a table the types know and the entry never
 * registered read as `undefined` — and a relation into it, typed and
 * compiled fine, as `unknown relation`. Leaving a table out is legitimate;
 * this names what it costs and the line that registers it. */
function reportUnregistered(
  unregistered: { base: string; dropped: string[] }[],
  cache: PullCache,
  log: (line: string) => void,
): void {
  // The names pull's scaffold gives, so the line matches what it appends.
  const names = entryNames(
    Object.values(cache.models).map((model) => model.name),
    ENTRY_IMPORTS,
  );
  const taken = new Set<string>();
  for (const { base, dropped } of unregistered) {
    const model = cache.models[base];
    const entry = names.get(model.name) as string;
    let key = camelCase(entry);
    while (taken.has(key)) key = `${key}_`;
    taken.add(key);
    const registration = model.kind === 'view'
      ? `View<${entry}>`
      : model.kind === 'materializedView'
      ? `MaterializedView<${entry}>`
      : entry;
    log(
      `cosmo generate: ${model.schema}.${model.table} is pulled but not registered in Models${
        dropped.length === 0
          ? ''
          : ` — so ${dropped.join(', ')} ${
            dropped.length === 1 ? 'is' : 'are'
          } left out of the artifact`
      }; to use it, add \`interface ${entry} extends ${base} {}\` and \`${key}: ModelEntry<${registration}>\` to the entry file, then run \`cosmo generate\` again — and \`cosmo subscription-setup\`, which publishes its table, if the app uses live queries`,
    );
  }
}

/** Where the artifact's data goes: beside its module, `.ts` (or `.mts`,
 * `.cts`) swapped for `.json` — `cosmo.metadata.ts` imports
 * `cosmo.metadata.json`. */
function artifactDataPath(metadataPath: string): string {
  return metadataPath.replace(/\.[cm]?ts$/, '.json');
}

/** The outputs — two TypeScript modules, and the artifact's data file
 * beside its module — are overwritten without being read, so a path that
 * names an input destroys it and reports success: `--classes src/models.ts`
 * ate the entry file, and `--metadata x.json` wrote a TS module under a name
 * nothing can parse (backlog B71). Checked before anything is read, so a
 * wrong path costs nothing, and under `--check` too, where the same path
 * means the comparison can only ever say "stale". */
function refuseBadOutputs(
  options: GenerateOptions,
  entryPath: string,
  basePath: string,
): void {
  const outputs: [string, string][] = [
    ...(options.metadataPath !== undefined
      ? [['--metadata', options.metadataPath] as [string, string]]
      : []),
    ...(options.classesPath !== undefined
      ? [['--classes', options.classesPath] as [string, string]]
      : []),
  ];
  for (const [flag, given] of outputs) {
    const path = resolve(given);
    if (path === entryPath || path === basePath) {
      throw new UsageError(
        `cosmo generate: ${flag} ${given} is the ` +
          `${path === entryPath ? 'entry' : 'base'} file — generate would ` +
          'overwrite the models it reads (docs/schema-workflow/cosmo-generate.md)',
      );
    }
    if (!/\.[cm]?ts$/.test(path)) {
      throw new UsageError(
        `cosmo generate: ${flag} ${given} is not a TypeScript module — both ` +
          'outputs are `.ts`, and the artifact writes its data beside its ' +
          'module as `.json` (docs/schema-workflow/cosmo-generate.md)',
      );
    }
  }
  if (
    outputs.length === 2 && resolve(outputs[0][1]) === resolve(outputs[1][1])
  ) {
    throw new UsageError(
      `cosmo generate: --metadata and --classes are the same file ` +
        `(${options.metadataPath}) — the second write would erase the first`,
    );
  }
  // The data file is named the way the introspection cache is named beside
  // the base, so a module named after the cache would write over it.
  const data = options.metadataPath === undefined
    ? undefined
    : artifactDataPath(resolve(options.metadataPath));
  if (
    data !== undefined &&
    [cachePathFor(basePath, false), cachePathFor(basePath, true)].includes(data)
  ) {
    throw new UsageError(
      `cosmo generate: --metadata ${options.metadataPath} would write its ` +
        `data to ${data}, the introspection cache generate reads`,
    );
  }
}

/** The artifact's `generatedBy` line. It says who wrote the artifact, not
 * what it records: `--check` under a newer cosmo that writes the same format
 * finds the artifact current, so a dependency bump alone does not fail CI
 * (B226). A format change moves `version`, which is compared. */
const GENERATED_BY = /^ {2}"generatedBy": "[^"\n]*",$/m;

function sameButWriter(current: string | undefined, text: string): boolean {
  return current !== undefined &&
    current.replace(GENERATED_BY, '') === text.replace(GENERATED_BY, '');
}

/** A written output's text, as cosmo would have written it (`asWritten`):
 * a checkout's line endings or an editor's BOM are not a change. */
function readCurrent(path: string): string | undefined {
  return existsSync(path) ? asWritten(readFileSync(path, 'utf8')) : undefined;
}

/** An output that already reads `text` is left alone (B97): a rewrite of
 * identical bytes still moves the mtime, and a watcher re-running generate
 * over its own output directory (`node --watch-path=src`) restarted on
 * every run of its own, forever. */
function writeOut(path: string, text: string): void {
  const resolved = resolve(path);
  if (readCurrent(resolved) === text) return;
  mkdirSync(dirname(resolved), { recursive: true });
  writeFileSync(resolved, text);
}

function loadCache(basePath: string): PullCache {
  for (
    const path of [cachePathFor(basePath, false), cachePathFor(basePath, true)]
  ) {
    if (existsSync(path)) return parseCache(readFileSync(path, 'utf8'), path);
  }
  throw new CliError(
    `cosmo: no introspection cache next to ${basePath} — run \`cosmo pull\` first`,
  );
}

/** The artifact's fingerprint: sha256 over the canonical JSON (keys sorted at
 * every level, `undefined` members dropped as JSON does) of the extracted
 * models and enums. It hashes what the runtime will see, not the source
 * bytes — a formatter pass, a comment, or a compile-time-only edit (a narrowed
 * `Json` shape) leaves it unchanged; a new column, kind or relation changes
 * it (specs/cli.md, backlog B4). Canonical so that `--check` cannot flap on
 * object insertion order. */
export function hashMetadata(
  models: CosmoMetadata['models'],
  enums: CosmoMetadata['enums'],
): string {
  return createHash('sha256')
    .update(canonicalJson({ models, enums }))
    .digest('hex');
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const members = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
    return `{${members.join(',')}}`;
  }
  return JSON.stringify(value);
}

// ------------------------------------------------------------ artifact text

/** The artifact's module: it imports the data and re-exports `Models`.
 * The value was a TypeScript literal until backlog B76, which every process
 * transpiled and evaluated on start — 703 KB at 200 tables, 128–180 ms on
 * Deno cold against 3.6 ms to `JSON.parse` the same value — and every
 * consumer type-check walked. As JSON each runtime parses it natively, and
 * the compiler is told its type instead of asked to prove it: the value is
 * checked where it is made (here, typed `CosmoMetadata`) and where it is
 * read (`createClient`'s intake). specs/metadata.md "Artifact form". */
function renderArtifactModule(
  dataPath: string,
  metadataPath: string,
  entryPath: string,
  options: GenerateOptions,
): string {
  return [
    '// generated by cosmo generate — do not edit\n',
    renderImport(['CosmoMetadata'], options.importSource),
    `import type { Models } from '${
      relativeSpecifier(metadataPath, entryPath)
    }';\n`,
    `import data from './${basename(dataPath)}' with { type: 'json' };\n`,
    '\n',
    // Typed with the project's models (B271): `createClient` infers them
    // from the artifact when the call names no generic.
    'export const metadata = data as unknown as CosmoMetadata<Models>;\n',
    '\n',
    'export type { Models };\n',
  ].join('');
}

function relativeSpecifier(fromFile: string, toFile: string): string {
  const rel = relative(dirname(resolve(fromFile)), resolve(toFile))
    .replaceAll('\\', '/');
  return rel.startsWith('.') ? rel : `./${rel}`;
}
