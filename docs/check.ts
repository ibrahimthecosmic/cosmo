// Type-checks the guides, plus ../README.md. Every ```ts block in docs/*.md,
// in a guide directory's parts (docs/<guide>/*.md, read in the order its
// README.md's "In this guide" lists them, B427) and in README.md is a real
// snippet against the examples/blog schema: the blocks of one guide — a
// file, or a directory's parts as one — are concatenated (imports hoisted,
// `./x.ts` imports pointed at examples/blog/src, `cosmo` and `cosmo/migrate`
// mapped to src/) into one probe module and `deno check`ed, so a snippet
// that stops compiling fails `deno task check:docs`. Rejections a guide
// demonstrates carry `// @ts-expect-error`, which fails the check when the
// line unexpectedly compiles. A block preceded by `<!-- docs-check: skip -->`
// is documentation only.
//
// `--run` (B277) executes the guides instead: each against a fresh copy of
// a database built from examples/blog's migrations and seed (docs/run-db.ts,
// on `COSMO_TEST_ADMIN_URL`), in a process of its own (docs/run-guide.ts),
// from examples/blog. A failure is reported by guide line; a guide's
// `@ts-expect-error` statements are left out, a `declare`d input runs as
// `undefined`, and a block preceded by `<!-- docs-check: no-run -->` — a
// schema of its own, a server it does not have — only type-checks.
// `DOCS_RUN_STACK=1` prints a failure's stack, `DOCS_CHECK_KEEP=1` keeps
// the probes in .docs-check/.
//
// Runs on either runtime's tooling (node: builtins only); the check itself is
// `deno check`, the same compiler the type suite runs under.
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const docs = dirname(fileURLToPath(import.meta.url));
const root = resolve(docs, '..');
const schema = join(root, 'examples', 'blog', 'src');

const SKIP = '<!-- docs-check: skip -->';
// The one guide-shaped file outside docs/: checked the same way, but its
// diagnostics and `only`-filter name stay unprefixed (see displayPath).
const README = 'README.md';

interface Probe {
  name: string;
  source: string;
  /** probe line (1-based) → `docs/<guide>.md:<line>` */
  origin: string[];
  /** `--run`: `__docLine` (1-based) → the guide file and line it marks. */
  runOrigins: string[];
}

/** One file of a guide: a whole guide, or one part of a guide directory
 * (B427) — `querying/pagination.md`. */
interface GuidePart {
  label: string;
  markdown: string;
}

/** A block the run leaves out (B277): illustrative only — a schema of its
 * own, a `declare`d input, a server it does not have. It still type-checks. */
const NO_RUN = '<!-- docs-check: no-run -->';

/** Collect the checked blocks of one guide into a probe module. With `run`
 * (`--run`, B277) the probe is for executing: blocks marked no-run are left
 * out, every statement a `@ts-expect-error` sits in is commented out (a
 * rejection is the type check's business), and each top-level statement is
 * preceded by `__docLine = <guide line>`, which docs/run-guide.ts reports
 * when something throws. */
function extract(
  name: string,
  parts: GuidePart[],
  run = false,
): Probe | undefined {
  const imports: string[] = [];
  const body: string[] = [];
  const bodyOrigin: string[] = [];
  const runOrigins: string[] = [];
  let checked = 0;
  for (const { label: guide, markdown } of parts) {
    const lines = markdown.split('\n');
    let skipNext = false;
    let noRun = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.trim() === SKIP) {
        skipNext = true;
        continue;
      }
      if (line.trim() === NO_RUN) {
        noRun = true;
        continue;
      }
      if (!line.startsWith('```')) {
        if (line.trim() !== '') skipNext = noRun = false;
        continue;
      }
      const info = line.slice(3).trim();
      const fence = i;
      const block: { text: string; n: number }[] = [];
      while (++i < lines.length && !lines[i].startsWith('```')) {
        block.push({ text: lines[i], n: i + 1 });
      }
      const skipped = info !== 'ts' || skipNext;
      const unrun = run && noRun;
      if (!skipped) checked++;
      skipNext = noRun = false;
      if (skipped) continue;
      const code: { text: string; n: number }[] = [];
      for (let k = 0; k < block.length; k++) {
        if (!/^import\b/.test(block[k].text)) {
          code.push(block[k]);
          continue;
        }
        // Hoist the whole import statement (it may span lines).
        let statement = block[k].text;
        while (!/;\s*$/.test(statement) && k + 1 < block.length) {
          statement += '\n' + block[++k].text;
        }
        const rewritten = statement.replace(
          /from '\.\/([^']+)'/,
          (_, file: string) => `from '${pathToFileURL(join(schema, file))}'`,
        );
        if (!imports.includes(rewritten)) imports.push(rewritten);
      }
      // A block left out of the run still lends its imports to the rest.
      if (unrun) continue;
      body.push(`// ---- ${guide}:${fence + 1}`);
      bodyOrigin.push(`${guide}:${fence + 1}`);
      if (!run) {
        for (const { text, n } of code) {
          body.push(text);
          bodyOrigin.push(`${guide}:${n}`);
        }
        continue;
      }
      const starts = statementStarts(code.map(({ text }) => text));
      const rejected = new Set<number>();
      code.forEach(({ text }, k) => {
        if (!/@ts-expect-error/.test(text)) return;
        // The line it applies to is the next code line (the directive's
        // comment may run on); its statement, the last start at or before it.
        let target = k + 1;
        while (
          target < code.length &&
          /^\s*(\/\/.*)?$/.test(code[target].text)
        ) target++;
        rejected.add(starts.filter((start) => start <= target).at(-1) ?? 0);
      });
      let current = -1;
      for (const [k, { text, n }] of code.entries()) {
        if (starts.includes(k)) {
          current = k;
          if (!rejected.has(k)) {
            body.push(
              `(globalThis as { __docLine?: number }).__docLine = ${
                runOrigins.push(`${guide}:${n}`)
              };`,
            );
            bodyOrigin.push(`${guide}:${n}`);
          }
        }
        // A `declare`d input is erased: run as absent, it is `undefined`.
        const declared = text.replace(
          /^(\s*)declare const (\w+): ([^=;]+);/,
          '$1const $2 = undefined as unknown as $3;',
        );
        body.push(rejected.has(current) ? `// ${text}` : declared);
        bodyOrigin.push(`${guide}:${n}`);
      }
    }
  }
  if (checked === 0) return undefined;
  const header = [`// probe for ${name} — generated by docs/check.ts`];
  const source = [...header, ...imports, '', ...body].join('\n') + '\n';
  const origin = [
    ...header.map(() => name),
    ...imports.flatMap((statement) => statement.split('\n').map(() => name)),
    name,
    ...bodyOrigin,
  ];
  return { name: name.replace(/\.md$/, '.ts'), source, origin, runOrigins };
}

/** A guide directory's files in reading order (B427): its README.md, then
 * each part its "In this guide" list links, in that order. A part the list
 * does not name fails the check — it would be unreachable from the index. */
function guideParts(dir: string, name: string): GuidePart[] {
  const index = readFileSync(join(dir, README), 'utf8');
  const listed: string[] = [];
  const at = index.indexOf('\n## In this guide');
  for (const [, file] of index.slice(at).matchAll(/\]\(([\w-]+\.md)\)/g)) {
    if (!listed.includes(file)) listed.push(file);
  }
  const present = readdirSync(dir).filter((f) => f.endsWith('.md'));
  const stray = present.filter((f) => f !== README && !listed.includes(f));
  if (at < 0 || stray.length > 0) {
    throw new Error(
      `docs/${name}/README.md: "In this guide" must list every part (missing: ${
        stray.join(', ') || 'the list itself'
      })`,
    );
  }
  return [README, ...listed].map((file) => ({
    label: `${name}/${file}`,
    markdown: readFileSync(join(dir, file), 'utf8'),
  }));
}

/** The lines (0-based) where a top-level statement of `lines` starts: a
 * code line reached at bracket depth 0, outside a string, template literal
 * or comment, after a `;` or a `}` (or nothing) — and not one that carries
 * the statement before on (`.then`, `) =>`, `else`, the `>` closing a
 * multi-line type argument list). A small lexer rather
 * than a line regex: a multi-line template literal holds brackets and
 * semicolons of its own. */
function statementStarts(lines: string[]): number[] {
  const starts: number[] = [];
  let depth = 0;
  // Template literals open, each with the brace depth its `${` began at.
  const templates: number[] = [];
  let inTemplate = false;
  let blockComment = false;
  let last = '';
  for (const [index, line] of lines.entries()) {
    const lead = line.trim();
    if (
      !inTemplate && !blockComment && depth === 0 && lead !== '' &&
      !lead.startsWith('//') && (last === '' || last === ';' || last === '}') &&
      !/^([.)\]}?:&|+*,<>=-]|else\b|catch\b|finally\b|while\b)/.test(lead)
    ) {
      starts.push(index);
    }
    for (let c = 0; c < line.length; c++) {
      const ch = line[c];
      if (blockComment) {
        if (ch === '*' && line[c + 1] === '/') {
          blockComment = false;
          c++;
        }
        continue;
      }
      if (inTemplate) {
        if (ch === '\\') c++;
        else if (ch === '`') inTemplate = false;
        else if (ch === '$' && line[c + 1] === '{') {
          templates.push(depth);
          depth++;
          inTemplate = false;
          c++;
        }
        continue;
      }
      if (ch === '/' && line[c + 1] === '/') break;
      if (ch === '/' && line[c + 1] === '*') {
        blockComment = true;
        c++;
        continue;
      }
      if (ch === "'" || ch === '"') {
        for (c++; c < line.length && line[c] !== ch; c++) {
          if (line[c] === '\\') c++;
        }
        last = ch;
        continue;
      }
      if (ch === '`') {
        inTemplate = true;
        last = ch;
        continue;
      }
      if (ch === '/' && /[(,=:[!&|?{};]|^$/.test(last)) {
        // A regex literal: to its closing slash, past any class.
        let inClass = false;
        for (c++; c < line.length; c++) {
          if (line[c] === '\\') c++;
          else if (line[c] === '[') inClass = true;
          else if (line[c] === ']') inClass = false;
          else if (line[c] === '/' && !inClass) break;
        }
        last = '/';
        continue;
      }
      if ('([{'.includes(ch)) depth++;
      else if (')]}'.includes(ch)) {
        depth--;
        if (ch === '}' && templates.at(-1) === depth) {
          templates.pop();
          inTemplate = true;
          continue;
        }
      }
      if (!/\s/.test(ch)) last = ch;
    }
  }
  return starts;
}

/** A checked origin's path relative to the repo root, for diagnostics and
 * file listing: docs/ guides are prefixed, README.md (outside docs/) isn't. */
function displayPath(origin: string): string {
  return origin === README || origin.startsWith(`${README}:`)
    ? origin
    : `docs/${origin}`;
}

function main(): number {
  // Guide names on the command line narrow the run (`check:docs querying.md`,
  // `check:docs README.md`); `--run` executes them instead (B277).
  const args = process.argv.slice(2);
  const run = args.includes('--run');
  // A guide directory is named by itself, any of its files, or `<dir>.md`.
  const only = args.filter((arg) => arg !== '--run')
    .map((arg) =>
      arg.replace(/^docs\//, '').replace(/\/.*$/, '').replace(/\.md$/, '') +
      '.md'
    );
  const single = (name: string, path: string) => ({
    name,
    parts: () => [{ label: name, markdown: readFileSync(path, 'utf8') }],
  });
  const candidates = [
    // docs/README.md (the guide index) is a different file from the root
    // README this checks under the same bare name — excluded here so the
    // two never collide as candidates.
    ...readdirSync(docs, { withFileTypes: true }).flatMap((entry) =>
      entry.isFile() && entry.name.endsWith('.md') && entry.name !== README
        ? [single(entry.name, join(docs, entry.name))]
        : entry.isDirectory() &&
            readdirSync(join(docs, entry.name)).includes(README)
        ? [{
          name: `${entry.name}.md`,
          parts: () => guideParts(join(docs, entry.name), entry.name),
        }]
        : []
    ),
    single(README, join(root, README)),
  ];
  const guides = candidates
    .filter(({ name }) => only.length === 0 || only.includes(name))
    .sort((a, b) => a.name.localeCompare(b.name));
  const probes = guides
    .map(({ name, parts }) => extract(name, parts(), run))
    .filter((probe): probe is Probe => probe !== undefined);
  if (probes.length === 0) {
    console.error('docs/check.ts: no checked snippets found');
    return 1;
  }
  // Under the repo root (gitignored) so the probes resolve `node:` types and
  // the driver's package through the repo's node_modules like src/ does.
  // One directory per run, so two runs at once do not clobber each other.
  const pid = String(process.pid);
  const dir = join(root, '.docs-check', pid);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  try {
    // The repo's own deno.json (node_modules resolution, strictness) plus an
    // import map that spells `cosmo` and `cosmo/migrate` as the source entry
    // points.
    writeFileSync(
      join(dir, 'import_map.json'),
      JSON.stringify({
        imports: {
          cosmo: pathToFileURL(join(root, 'src', 'mod.ts')).href,
          'cosmo/migrate': pathToFileURL(join(root, 'src', 'migrate.ts')).href,
        },
      }),
    );
    const files = probes.map((probe) => {
      const file = join(dir, probe.name);
      writeFileSync(file, probe.source);
      return file;
    });
    if (run) return execute(probes, files, dir);
    const result = spawnSync('deno', [
      'check',
      '--config',
      join(root, 'deno.json'),
      '--import-map',
      join(dir, 'import_map.json'),
      ...files,
    ], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
    let output = (result.stdout ?? '') + (result.stderr ?? '');
    // Point diagnostics back at the guide line they came from.
    for (const [index, probe] of probes.entries()) {
      const url = pathToFileURL(files[index]).href;
      output = output.replaceAll(
        new RegExp(`${url.replaceAll('.', '\\.')}:(\\d+):(\\d+)`, 'g'),
        (_, line: string, col: string) =>
          `${displayPath(probe.origin[Number(line) - 1] ?? probe.name)}:${col}`,
      );
    }
    process.stdout.write(output);
    if (result.status !== 0) return result.status ?? 1;
    // `deno check` silently skips files the config excludes; a probe that was
    // never checked must not read as green.
    const unchecked = probes.filter((probe) =>
      !output.includes(`Check ${pathToFileURL(join(dir, probe.name)).href}`) &&
      !output.includes(`Check .docs-check/${pid}/${probe.name}`)
    );
    if (unchecked.length > 0) {
      console.error(
        `docs/check.ts: deno check did not report ${
          unchecked.map((probe) => probe.name).join(', ')
        }`,
      );
      return 1;
    }
    const blocks = probes.reduce(
      (n, probe) => n + probe.source.split('\n// ---- ').length - 1,
      0,
    );
    console.log(
      `docs/check.ts: ${blocks} snippets in ${probes.length} guides type-check`,
    );
    return 0;
  } finally {
    // `DOCS_CHECK_KEEP=1` leaves the probes for reading.
    if (process.env.DOCS_CHECK_KEEP !== '1') {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

/** How long one guide may run before it reads as hung (B273's helper waited
 * for an emission that never came). */
const GUIDE_TIMEOUT_MS = 60_000;

/** `--run` (B277): every guide against a fresh copy of the seeded blog
 * database, in a process of its own. Reports each guide's first failure by
 * guide line; exits 1 when any guide failed. */
function execute(probes: Probe[], files: string[], dir: string): number {
  const deno = (
    args: string[],
    env: Record<string, string> = {},
    cwd = root,
  ) =>
    spawnSync('deno', [
      'run',
      '--allow-all',
      '--config',
      join(root, 'deno.json'),
      '--import-map',
      join(dir, 'import_map.json'),
      ...args,
    ], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, NO_COLOR: '1', ...env },
      timeout: GUIDE_TIMEOUT_MS + 30_000,
    });
  const database = (step: string) => {
    const result = deno([join(docs, 'run-db.ts'), step]);
    if (result.status !== 0) {
      throw new Error(`run-db ${step}: ${result.stderr || result.stdout}`);
    }
  };
  const admin = process.env.COSMO_TEST_ADMIN_URL ??
    'postgres://postgres:postgres@127.0.0.1:5432/postgres';
  const url = admin.replace(/\/[^/]*$/, '/cosmo_docs_run');
  database('template');
  const failed: string[] = [];
  try {
    for (const [index, probe] of probes.entries()) {
      database('reset');
      const started = Date.now();
      // From examples/blog, the project the guides are written in, with
      // the environment they read: its database, and the server
      // testing.md builds scratch databases on.
      const result = deno(
        [
          join(docs, 'run-guide.ts'),
          pathToFileURL(files[index]).href,
          String(GUIDE_TIMEOUT_MS),
        ],
        { DATABASE_URL: url, TEST_ADMIN_URL: admin },
        dirname(schema),
      );
      const output = (result.stdout ?? '') + (result.stderr ?? '');
      const verdict = /^__docs_run__ (.*)$/m.exec(output)?.[1];
      const ms = Date.now() - started;
      if (verdict === 'ok') {
        console.log(
          `ok    ${displayPath(probe.name.replace(/\.ts$/, '.md'))} (${ms} ms)`,
        );
        continue;
      }
      // `<line> <how> <error>`, the line a guide line (0: before any).
      const [, line, rest] = /^(\d+) (.*)$/.exec(verdict ?? '') ?? [];
      const guide = displayPath(probe.name.replace(/\.ts$/, '.md'));
      const where = line === undefined || line === '0'
        ? guide
        : displayPath(probe.runOrigins[Number(line) - 1] ?? guide);
      const message = rest ??
        `no verdict: ${output.trim().split('\n').slice(-3).join(' / ')}`;
      console.log(`FAIL  ${where} ${message}`);
      if (process.env.DOCS_RUN_STACK === '1') console.log(output);
      failed.push(where);
    }
  } finally {
    database('drop');
  }
  console.log(
    `docs/check.ts --run: ${
      probes.length - failed.length
    } of ${probes.length} guides run`,
  );
  return failed.length === 0 ? 0 : 1;
}

process.exit(main());
