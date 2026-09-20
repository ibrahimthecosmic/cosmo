// `cosmo generate` — models → metadata (specs/cli.md, specs/metadata.md):
// extract the value-level schema from the final interfaces via the TS
// checker, fingerprint what was extracted, and emit the artifact module.
// `--check` re-derives and diffs instead of writing (CI's stale-metadata
// guard).
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import type { CosmoMetadata } from '../types/metadata.ts';
import type { PullCache } from './cache.ts';
import { CliError } from './config.ts';
import { extractModels } from './extract.ts';
import { renderClassesModule } from './classes.ts';
import { renderImport } from './emit.ts';
import { cachePathFor } from './pull.ts';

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
  log: (line: string) => void;
}

export function generate(options: GenerateOptions): number {
  if (options.basePath === undefined) {
    throw new CliError(
      'cosmo: generate needs the base path to find the introspection cache ' +
        '(pass --base or set models.base in cosmo.json)',
    );
  }
  const entryPath = resolve(options.entryPath);
  const basePath = resolve(options.basePath);
  refuseBadOutputs(options, entryPath, basePath);

  const cache = loadCache(options.basePath);
  if (!existsSync(entryPath)) {
    throw new CliError(`cosmo: entry file not found: ${entryPath}`);
  }
  const { models, enums, docs } = extractModels(entryPath, cache, basePath);
  const sourceHash = hashMetadata(models, enums);
  const metadata: CosmoMetadata = {
    version: 1,
    sourceHash,
    // Omitted rather than defaulted: an artifact that spells 'cosmo' would
    // claim a name the project never chose, and `--check` would call every
    // pre-B48 artifact stale for no reason.
    ...(options.publication !== undefined
      ? { publication: options.publication }
      : {}),
    models,
    enums,
  };
  const classesText = options.classesPath === undefined
    ? undefined
    : renderClassesModule(metadata, options.importSource, docs);

  if (options.metadataPath === undefined) {
    if (options.check) {
      throw new CliError(
        'cosmo: --check needs a metadata path (pass --metadata or set ' +
          'metadata in cosmo.json)',
      );
    }
    // Ad-hoc mode prints the artifact; the classes file (a path by
    // construction) is still written, silently — a status line here would
    // corrupt the piped module text.
    if (classesText !== undefined) writeOut(options.classesPath!, classesText);
    options.log(renderMetadataModule(metadata, '', entryPath, options));
    return 0;
  }

  const metadataPath = resolve(options.metadataPath);
  const text = renderMetadataModule(metadata, metadataPath, entryPath, options);
  if (options.check) {
    const stale = readCurrent(metadataPath) !== text
      ? options.metadataPath
      : classesText !== undefined &&
          readCurrent(resolve(options.classesPath!)) !== classesText
      ? options.classesPath!
      : undefined;
    if (stale !== undefined) {
      options.log(
        `cosmo generate --check: ${stale} is stale — re-run \`cosmo generate\``,
      );
      return 1;
    }
    options.log(`cosmo generate --check: ${options.metadataPath} is current`);
    return 0;
  }
  writeOut(metadataPath, text);
  options.log(
    `cosmo generate: ${Object.keys(models).length} models → ` +
      options.metadataPath,
  );
  if (classesText !== undefined) {
    writeOut(resolve(options.classesPath!), classesText);
    options.log(`cosmo generate: classes → ${options.classesPath}`);
  }
  return 0;
}

/** Both outputs are TypeScript modules this command overwrites without
 * reading, so an output path that names an input destroys it and reports
 * success — `--classes src/models.ts` ate the entry file, and
 * `--metadata x.json` wrote a TS module under a name nothing can parse
 * (backlog B71). Checked before anything is read, so a wrong path costs
 * nothing, and under `--check` too, where the same path means the comparison
 * can only ever say "stale". */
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
      throw new CliError(
        `cosmo generate: ${flag} ${given} is the ` +
          `${path === entryPath ? 'entry' : 'base'} file — generate would ` +
          'overwrite the models it reads (specs/cli.md)',
      );
    }
    if (!/\.[cm]?ts$/.test(path)) {
      throw new CliError(
        `cosmo generate: ${flag} ${given} is not a TypeScript module — the ` +
          'artifact is emitted as `.ts` and imported as source (specs/cli.md)',
      );
    }
  }
  if (
    outputs.length === 2 && resolve(outputs[0][1]) === resolve(outputs[1][1])
  ) {
    throw new CliError(
      `cosmo generate: --metadata and --classes are the same file ` +
        `(${options.metadataPath}) — the second write would erase the first`,
    );
  }
}

function readCurrent(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
}

function writeOut(path: string, text: string): void {
  const resolved = resolve(path);
  mkdirSync(dirname(resolved), { recursive: true });
  writeFileSync(resolved, text);
}

function loadCache(basePath: string): PullCache {
  for (
    const path of [cachePathFor(basePath, false), cachePathFor(basePath, true)]
  ) {
    if (!existsSync(path)) continue;
    // Prototype-less, because every lookup into it is keyed by a name the
    // database chose: `columns['toString']` on a plain object answers with
    // `Object.prototype`'s method (backlog B50, `specs/metadata.md`).
    const parsed = JSON.parse(
      readFileSync(path, 'utf8'),
      (_key, value) =>
        typeof value === 'object' && value !== null && !Array.isArray(value)
          ? Object.assign(Object.create(null), value)
          : value,
    ) as PullCache;
    if (parsed.cacheVersion !== 1) {
      throw new CliError(
        `cosmo: unsupported introspection cache version in ${path} — ` +
          `re-run \`cosmo pull\``,
      );
    }
    return parsed;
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

function renderMetadataModule(
  metadata: CosmoMetadata,
  metadataPath: string,
  entryPath: string,
  options: GenerateOptions,
): string {
  const entrySpecifier = metadataPath === ''
    ? options.entryPath
    : relativeSpecifier(metadataPath, entryPath);
  return [
    '// generated by cosmo generate — do not edit\n',
    renderImport(['CosmoMetadata'], options.importSource),
    '\n',
    'export const metadata = ',
    renderValue(metadata, 0),
    ' as const satisfies CosmoMetadata;\n',
    '\n',
    `export type { Models } from '${entrySpecifier}';\n`,
  ].join('');
}

function relativeSpecifier(fromFile: string, toFile: string): string {
  const rel = relative(dirname(resolve(fromFile)), resolve(toFile))
    .replaceAll('\\', '/');
  return rel.startsWith('.') ? rel : `./${rel}`;
}

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** Serialize a JSON value the way `deno fmt` keeps it: single quotes, bare
 * identifier keys, objects expanded one property per line, arrays inline
 * while they fit in 80 columns. */
export function renderValue(value: unknown, indent: number): string {
  const pad = '  '.repeat(indent);
  if (Array.isArray(value)) {
    const inline = `[${value.map((v) => renderValue(v, 0)).join(', ')}]`;
    if (pad.length + inline.length <= 78) return inline;
    const inner = '  '.repeat(indent + 1);
    return `[\n${
      value.map((v) => `${inner}${renderValue(v, indent + 1)},`).join('\n')
    }\n${pad}]`;
  }
  // Metadata carries no nulls, so `object` means a record here.
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return '{}';
    const inner = '  '.repeat(indent + 1);
    const lines = entries.map(([key, entry]) => {
      const spelled = IDENT.test(key) ? key : `'${key.replaceAll("'", "\\'")}'`;
      const rendered = renderValue(entry, indent + 1);
      const oneLine = `${inner}${spelled}: ${rendered},`;
      // dprint breaks an over-long scalar value onto its own line.
      if (oneLine.length > 80 && !rendered.includes('\n')) {
        return `${inner}${spelled}:\n${inner}  ${rendered},`;
      }
      return oneLine;
    });
    return `{\n${lines.join('\n')}\n${pad}}`;
  }
  if (typeof value === 'string') {
    return `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;
  }
  return String(value);
}
