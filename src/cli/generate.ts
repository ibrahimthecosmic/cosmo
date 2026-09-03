// `cosmo generate` — models → metadata (specs/cli.md, specs/metadata.md):
// extract the value-level schema from the final interfaces via the TS
// checker, hash the model sources, and emit the artifact module. `--check`
// re-derives and diffs instead of writing (CI's stale-metadata guard).
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import ts from 'typescript';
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
  log: (line: string) => void;
}

export function generate(options: GenerateOptions): number {
  if (options.basePath === undefined) {
    throw new CliError(
      'cosmo: generate needs the base path to find the introspection cache ' +
        '(pass --base or set models.base in cosmo.json)',
    );
  }
  const cache = loadCache(options.basePath);
  const entryPath = resolve(options.entryPath);
  if (!existsSync(entryPath)) {
    throw new CliError(`cosmo: entry file not found: ${entryPath}`);
  }

  const { models, enums } = extractModels(entryPath, cache);
  const sourceHash = hashSources(entryPath, options.importSource);
  const metadata: CosmoMetadata = { version: 1, sourceHash, models, enums };
  const classesText = options.classesPath === undefined
    ? undefined
    : renderClassesModule(metadata, options.importSource);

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
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as PullCache;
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

/** Content hash over the model sources: entry + everything reachable through
 * relative imports (the base file included), excluding the cosmo type layer
 * itself (`importSource` may be spelled relative in tests). Paths enter the
 * digest relative to the entry file's directory, so the same tree hashes the
 * same wherever it is checked out — `--check` in CI must agree with the
 * artifact generated on a developer's machine. */
export function hashSources(entryPath: string, importSource: string): string {
  const files = new Map<string, string>();
  const root = dirname(resolve(entryPath));
  const queue = [resolve(entryPath)];
  while (queue.length > 0) {
    const path = queue.pop() as string;
    if (files.has(path) || !existsSync(path)) continue;
    const text = readFileSync(path, 'utf8');
    files.set(path, text);
    const source = ts.createSourceFile(
      path,
      text,
      ts.ScriptTarget.ESNext,
      false,
    );
    for (const statement of source.statements) {
      if (
        (ts.isImportDeclaration(statement) ||
          ts.isExportDeclaration(statement)) &&
        statement.moduleSpecifier !== undefined &&
        ts.isStringLiteral(statement.moduleSpecifier)
      ) {
        const specifier = statement.moduleSpecifier.text;
        if (!specifier.startsWith('.') || specifier === importSource) continue;
        queue.push(resolve(dirname(path), specifier));
      }
    }
  }
  const hash = createHash('sha256');
  for (const path of [...files.keys()].sort()) {
    hash.update(relative(root, path).split(sep).join('/'));
    hash.update('\0');
    hash.update(files.get(path) as string);
    hash.update('\0');
  }
  return hash.digest('hex');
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
