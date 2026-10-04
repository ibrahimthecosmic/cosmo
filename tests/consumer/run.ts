// Checks cosmo the way a consumer's compiler sees it (B227, B228, B229,
// B232): the built package installed into a scratch project, the example's
// schema and code beside it, and plain `tsc` — not Deno's bundled compiler —
// at both ends of the supported range (specs/compatibility.md): the floor,
// TypeScript 5.9, and the newest major, 7. `pnpm run test:consumer` /
// `deno task test:consumer`, after `pnpm run build` and a `pnpm install` in
// this directory. No database: everything here is the compiler's, except
// the CommonJS smoke, which only loads the entries.
//
// The scratch project is laid out as an install is: `node_modules/cosmo` is
// a real directory (package.json + dist), so the compiler sees a package
// inside node_modules and declaration emit has to name it the way a
// consumer's would — through `import("cosmo")`.
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');

// The compilers and the CommonJS smoke run on Node whichever runtime runs
// this file: `tsc` is a Node program, and require(esm) is Node's.
const NODE = 'node';

const COMPILERS: Record<string, string> = {
  'TypeScript 5.9': join(here, 'node_modules', 'ts-floor', 'bin', 'tsc'),
  'TypeScript 7': join(here, 'node_modules', 'ts-next', 'bin', 'tsc'),
};

for (const [name, bin] of Object.entries(COMPILERS)) {
  if (!existsSync(bin)) {
    fail(`${name} is not installed — run \`pnpm install\` in tests/consumer`);
  }
}
if (!existsSync(join(root, 'dist', 'mod.d.ts'))) {
  fail('no build — run `pnpm run build` first');
}

const project = mkdtempSync(join(tmpdir(), 'cosmo-consumer-'));
process.on('exit', () => rmSync(project, { recursive: true, force: true }));

const installed = join(project, 'node_modules', 'cosmo');
mkdirSync(installed, { recursive: true });
cpSync(join(root, 'package.json'), join(installed, 'package.json'));
cpSync(join(root, 'dist'), join(installed, 'dist'), { recursive: true });
// cosmo's own dependencies resolve from its node_modules, as in an install.
symlinkSync(join(root, 'node_modules'), join(installed, 'node_modules'));
symlinkSync(
  join(root, 'node_modules', '@types'),
  join(project, 'node_modules', '@types'),
);
writeFileSync(join(project, 'package.json'), '{ "type": "module" }\n');
const src = join(project, 'src');
cpSync(join(root, 'examples', 'blog', 'src'), src, { recursive: true });
cpSync(join(here, 'fixtures'), src, { recursive: true });

/** The example's own settings (examples/blog/tsconfig.json): what the README
 * gives as the tsconfig known to work. */
const BASE = {
  target: 'ES2022',
  module: 'NodeNext',
  moduleResolution: 'NodeNext',
  allowImportingTsExtensions: true,
  verbatimModuleSyntax: true,
  strict: true,
  noEmit: true,
  skipLibCheck: true,
  types: ['node'],
};

interface Check {
  name: string;
  options: Record<string, unknown>;
  files: string[];
  /** Every error the run may print must match one of these, and each must
   * match at least one error; empty means a clean run. */
  errors?: RegExp[];
  /** Runs after a clean compile; returns a failure, or undefined. */
  after?: () => string | undefined;
}

const CHECKS: Check[] = [
  {
    name: 'type suite',
    options: { ...BASE, verbatimModuleSyntax: false, target: 'ESNext' },
    files: [join(root, 'tests', 'type-tests.ts')],
  },
  {
    name: 'example',
    options: BASE,
    files: ['src/main.ts', 'src/seed.ts'],
  },
  {
    // The strictest settings a consumer turns on that cosmo's own files and
    // the generated ones must survive, over the files whose own code they do
    // not flag (main.ts reads `process.env.X`, which
    // noPropertyAccessFromIndexSignature refuses — the setting working).
    // noUncheckedIndexedAccess is left out for the same reason (`rows[0]`).
    name: 'strictest settings',
    options: {
      ...BASE,
      exactOptionalPropertyTypes: true,
      noPropertyAccessFromIndexSignature: true,
      skipLibCheck: false,
    },
    files: ['src/emit.ts', 'src/seed.ts'],
  },
  {
    name: 'example, bundler resolution',
    options: { ...BASE, module: 'Preserve', moduleResolution: 'Bundler' },
    files: ['src/main.ts', 'src/seed.ts'],
  },
  {
    name: 'declaration emit',
    options: {
      ...BASE,
      noEmit: false,
      declaration: true,
      emitDeclarationOnly: true,
      rootDir: 'src',
      outDir: 'out',
    },
    files: ['src/emit.ts'],
    after: () => {
      const foreign = emittedSpecifiers(join(project, 'out')).filter((
        specifier,
      ) => specifier !== 'cosmo' && !specifier.startsWith('./'));
      return foreign.length === 0
        ? undefined
        : `the emitted declarations reach into ${
          [...new Set(foreign)].join(', ')
        } — only import("cosmo") is a path a consumer's .d.ts may keep`;
    },
  },
  {
    name: 'strictNullChecks off',
    options: { ...BASE, strictNullChecks: false },
    files: ['src/nonstrict.ts'],
    errors: [/cosmo requires strictNullChecks \(or strict\) in tsconfig\.json/],
  },
  {
    name: 'CommonJS (.cts)',
    // ESM syntax in a .cts file compiles to require() only without
    // verbatimModuleSyntax, which a CommonJS project leaves off.
    options: { ...BASE, verbatimModuleSyntax: false },
    files: ['src/require.cts'],
  },
];

let failures = 0;
for (const [compiler, bin] of Object.entries(COMPILERS)) {
  for (const check of CHECKS) {
    rmSync(join(project, 'out'), { recursive: true, force: true });
    const config = join(project, 'tsconfig.json');
    writeFileSync(
      config,
      JSON.stringify({ compilerOptions: check.options, files: check.files }),
    );
    const started = performance.now();
    const run = spawnSync(
      NODE,
      [bin, '-p', config, '--pretty', 'false'],
      { cwd: project, encoding: 'utf8' },
    );
    const ms = Math.round(performance.now() - started);
    const output = `${run.stdout}${run.stderr}`;
    // Each error with its elaboration (the indented lines after it): a long
    // parameter type truncates the head line, and TS 7 names the missing
    // member only below it.
    const errors: string[] = [];
    for (const line of output.split('\n')) {
      if (/ error TS\d+:/.test(line)) errors.push(line);
      else if (/^\s/.test(line) && errors.length > 0) {
        errors[errors.length - 1] += `\n${line}`;
      }
    }
    const expected = check.errors ?? [];
    let problem: string | undefined;
    const stray = errors.filter((line) =>
      !expected.some((pattern) => pattern.test(line))
    );
    const missing = expected.filter((pattern) =>
      !errors.some((line) => pattern.test(line))
    );
    if (stray.length > 0 || missing.length > 0) {
      problem = [
        ...missing.map((pattern) => `expected an error matching ${pattern}`),
        ...(stray.length > 0 ? [`unexpected errors:\n${output.trim()}`] : []),
      ].join('\n');
    } else if (expected.length === 0 && run.status !== 0) {
      problem = `tsc exited ${run.status}:\n${output.trim()}`;
    } else {
      problem = check.after?.();
    }
    if (problem !== undefined) failures++;
    console.log(
      `${
        problem === undefined ? 'ok  ' : 'FAIL'
      } ${compiler} · ${check.name} (${ms} ms)`,
    );
    if (problem !== undefined) console.log(indent(problem));
  }
}

// require(esm): both entries load from a CommonJS module.
const required = spawnSync(NODE, [join(src, 'require.cjs')], {
  cwd: project,
  encoding: 'utf8',
});
if (required.status === 0) {
  console.log('ok   node · require() of cosmo and cosmo/migrate');
} else {
  failures++;
  console.log('FAIL node · require() of cosmo and cosmo/migrate');
  console.log(indent(`${required.stdout}${required.stderr}`.trim()));
}

if (failures > 0) fail(`${failures} consumer check(s) failed`);

/** Every module specifier the emitted declarations name. */
function emittedSpecifiers(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { recursive: true })) {
    const file = join(dir, String(entry));
    if (!file.endsWith('.d.ts')) continue;
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/import\("([^"]+)"\)|from '([^']+)'/g)) {
      found.push(match[1] ?? match[2]);
    }
  }
  return found;
}

function indent(text: string): string {
  return text.split('\n').map((line) => `     ${line}`).join('\n');
}

function fail(message: string): never {
  console.error(`consumer: ${message}`);
  process.exit(1);
}
