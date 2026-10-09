// The export surface (B225): docs/compatibility.md lists every export of
// `cosmo` and `cosmo/migrate` — runtime values, public types, machinery
// types — and this test fails on any difference from the code. A refactor
// that adds, drops or renames an export then shows up as an edit to that
// page, where a reviewer reads it. Machinery is what the page excludes from
// the contract, and the code says the same: exactly those types carry
// `@internal`. Types come from the TypeScript checker (the barrel re-exports
// with `export *`); values from importing the entries.
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { test } from '../runtime.ts';
import { assert } from './util.ts';

const PAGE = readFileSync(
  new URL('../../docs/compatibility.md', import.meta.url),
  'utf8',
);

/** The names under one `<!-- surface: key -->` marker. */
function listed(key: string): string[] {
  const marker = `<!-- surface: ${key} -->`;
  const at = PAGE.indexOf(marker);
  assert(at >= 0, `docs/compatibility.md has no ${marker}`);
  const open = PAGE.indexOf('```text\n', at) + '```text\n'.length;
  const close = PAGE.indexOf('```', open);
  return PAGE.slice(open, close).split('\n').filter((name) => name !== '');
}

interface Exported {
  values: Set<string>;
  types: Set<string>;
  internal: Set<string>;
}

function exportsOf(files: string[]): Map<string, Exported> {
  const program = ts.createProgram(files, {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true,
    noEmit: true,
    strict: true,
    skipLibCheck: true,
  });
  const checker = program.getTypeChecker();
  const found = new Map<string, Exported>();
  for (const file of files) {
    const entry: Exported = {
      values: new Set(),
      types: new Set(),
      internal: new Set(),
    };
    const module = checker.getSymbolAtLocation(program.getSourceFile(file)!)!;
    for (const exported of checker.getExportsOfModule(module)) {
      const target = exported.flags & ts.SymbolFlags.Alias
        ? checker.getAliasedSymbol(exported)
        : exported;
      if (target.flags & ts.SymbolFlags.Value) {
        entry.values.add(exported.name);
        continue;
      }
      entry.types.add(exported.name);
      const tags = target.getJsDocTags(checker).map((tag) => tag.name);
      if (tags.includes('internal')) entry.internal.add(exported.name);
    }
    found.set(file, entry);
  }
  return found;
}

/** The difference as a message, or undefined when the two agree. */
function differs(
  what: string,
  code: Iterable<string>,
  page: Iterable<string>,
): string | undefined {
  const inCode = new Set(code);
  const onPage = new Set(page);
  const added = [...inCode].filter((name) => !onPage.has(name)).sort();
  const gone = [...onPage].filter((name) => !inCode.has(name)).sort();
  if (added.length === 0 && gone.length === 0) return undefined;
  return `${what}: ${
    added.length > 0 ? `exported but not listed: ${added.join(', ')}` : ''
  }${added.length > 0 && gone.length > 0 ? '; ' : ''}${
    gone.length > 0 ? `listed but not exported: ${gone.join(', ')}` : ''
  }`;
}

test('surface: docs/compatibility.md lists every export, and nothing else', async () => {
  const mod = new URL('../../src/mod.ts', import.meta.url).pathname;
  const migrate = new URL('../../src/migrate.ts', import.meta.url).pathname;
  const found = exportsOf([mod, migrate]);
  const cosmo = found.get(mod)!;
  const runner = found.get(migrate)!;
  const publicTypes = listed('cosmo types');
  const machinery = listed('cosmo machinery');
  const both = publicTypes.filter((name) => machinery.includes(name));
  // The machinery list sits under a `<summary>` that counts it; the count
  // drifted twice before this checked it (B325).
  const counted = PAGE.match(/The machinery type exports \((\d+)\)/)?.[1];
  const problems = [
    counted === String(machinery.length)
      ? undefined
      : `the machinery <summary> counts ${counted}, the list holds ${machinery.length}`,
    both.length > 0
      ? `listed as public and as machinery: ${both.join(', ')}`
      : undefined,
    differs('cosmo values', cosmo.values, listed('cosmo values')),
    differs(
      'cosmo values at runtime',
      Object.keys(await import('../../src/mod.ts')),
      listed('cosmo values'),
    ),
    differs('cosmo types', cosmo.types, [...publicTypes, ...machinery]),
    differs('cosmo machinery (the @internal ones)', cosmo.internal, machinery),
    differs(
      'cosmo/migrate values',
      runner.values,
      listed('cosmo/migrate values'),
    ),
    differs(
      'cosmo/migrate values at runtime',
      Object.keys(await import('../../src/migrate.ts')),
      listed('cosmo/migrate values'),
    ),
    differs('cosmo/migrate types', runner.types, listed('cosmo/migrate types')),
  ].filter((problem) => problem !== undefined);
  assert(
    problems.length === 0,
    `the export surface moved — update docs/compatibility.md (and tag machinery @internal):\n  ${
      problems.join('\n  ')
    }`,
  );
});

/** The codes in the table under `<!-- surface: key -->`. */
function tabled(key: string): string[] {
  const marker = `<!-- surface: ${key} -->`;
  const at = PAGE.indexOf(marker);
  assert(at >= 0, `docs/compatibility.md has no ${marker}`);
  const rows: string[] = [];
  for (const line of PAGE.slice(at + marker.length).trimStart().split('\n')) {
    if (!line.startsWith('|')) break;
    const cell = line.split('|')[1].trim();
    if (/^\d+$/.test(cell)) rows.push(cell);
  }
  return rows;
}

test('surface: docs/compatibility.md lists the CLI — commands, flags, keys, exit codes (B420)', async () => {
  const { KEYS } = await import('../../src/cli/config.ts');
  const { EXIT, INVOCATIONS, OPTIONS } = await import('../../src/cli/main.ts');
  const { Interrupted } = await import('../../src/cli/session.ts');
  // A key whose value is a block of its own is listed as its leaves.
  const keys = [...KEYS].flatMap(([block, names]) =>
    names
      .filter((name) => block !== '' || !KEYS.has(name))
      .map((name) => block === '' ? name : `${block}.${name}`)
  );
  const interrupted = new Interrupted('x').exitCode;
  const problems = [
    differs('cli commands', INVOCATIONS.keys(), listed('cli commands')),
    differs(
      'cli flags',
      Object.keys(OPTIONS).map((name) => `--${name}`),
      listed('cli flags'),
    ),
    differs('cosmo.json keys', keys, listed('cosmo.json keys')),
    differs(
      'exit codes',
      [...Object.values(EXIT), interrupted].map(String),
      tabled('exit codes'),
    ),
  ].filter((problem) => problem !== undefined);
  assert(
    problems.length === 0,
    `the CLI's surface moved — update docs/compatibility.md "The CLI":\n  ${
      problems.join('\n  ')
    }`,
  );
});

test('surface: the runtime floors on the page are the ones CI runs (B421)', () => {
  const read = (path: string) =>
    readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
  const ci = read('.github/workflows/ci.yml');
  const bun = /bun: \['(\d+)\.(\d+)\.x', latest\]/.exec(ci);
  assert(bun !== null, 'ci.yml runs Bun at a floor beside latest');
  const wrangler = /\n {2}wrangler@(\d+)\.(\d+)\.\d+:/.exec(
    read('tests/workers/pnpm-lock.yaml'),
  );
  assert(wrangler !== null, "the workers harness's lockfile pins wrangler");
  assert(
    /wrangler: \[floor, latest\]/.test(ci),
    'ci.yml runs wrangler at the floor beside latest',
  );
  const date = /"compatibility_date": "([\d-]+)"/.exec(
    read('tests/workers/wrangler.jsonc'),
  );
  assert(date !== null, 'wrangler.jsonc names a compatibility_date');
  const section = PAGE.slice(PAGE.indexOf('<!-- surface: runtimes -->'));
  for (
    const said of [
      `Bun ≥ ${bun[1]}.${bun[2]}`,
      `\`compatibility_date\` of ${date[1]} or later (wrangler ≥ ${
        wrangler[1]
      }.${wrangler[2]})`,
    ]
  ) {
    assert(
      section.replaceAll('\n  ', ' ').includes(said),
      `docs/compatibility.md "Where it runs" says ${said}`,
    );
  }
});
