// The CLI's static import graph stops short of the TypeScript compiler
// (backlog B202): only `generate` needs it, and it loads generate.ts with a
// dynamic `import()`. A static import anywhere on the path from main.ts would
// put ~280 ms and ~70 MB on `migrate status`, `seed` and a long-running
// `relay`. Walked from the sources — a runtime trace would see whatever an
// earlier test in the same process had already loaded.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from '../runtime.ts';
import { assert, assertEq } from './util.ts';

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../../src');

/** Value imports and re-exports of one module: `import type` and
 * `export type` carry nothing at run time, and `import()` is the lazy edge. */
function staticImports(source: string): string[] {
  const specs: string[] = [];
  const pattern =
    /^\s*(?:import|export)\s+(?!type\s)(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]/gm;
  for (const match of source.matchAll(pattern)) specs.push(match[1]);
  return specs;
}

/** Every bare package and every source file main.ts reaches statically. */
function reach(entry: string): { files: Set<string>; packages: Set<string> } {
  const files = new Set<string>();
  const packages = new Set<string>();
  const walk = (file: string) => {
    if (files.has(file)) return;
    files.add(file);
    for (const spec of staticImports(readFileSync(file, 'utf8'))) {
      if (spec.startsWith('.')) walk(resolve(dirname(file), spec));
      else packages.add(spec);
    }
  };
  walk(entry);
  return { files, packages };
}

test('cli: no static import path from main.ts loads typescript (B202)', () => {
  const { files, packages } = reach(resolve(SRC, 'cli/main.ts'));
  assert(files.size > 10, `walked the graph: ${files.size} files`);
  assert(!packages.has('typescript'), 'typescript is reached statically');
  assert(!files.has(resolve(SRC, 'cli/extract.ts')), 'extract.ts is static');
  // The walker itself: it does see the compiler where it is imported.
  assertEq(
    reach(resolve(SRC, 'cli/generate.ts')).packages.has('typescript'),
    true,
    'generate.ts reaches it',
  );
});
