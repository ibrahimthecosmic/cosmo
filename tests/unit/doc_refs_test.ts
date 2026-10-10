// Every `file.ts#symbol` reference in specs/, docs/ and CLAUDE.md names a
// file that exists and a symbol that file still has (B242). A rename used to
// leave the specs pointing at nothing — `intake.ts#wallClockParam` outlived
// the function by a release — and the specs are the 1.0 contract a reader
// follows into the code. A file resolves by its path suffix (or basename);
// the symbol's first segment must appear in it as a word.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from '../runtime.ts';
import { assert } from './util.ts';

// fileURLToPath, not `.pathname`: on Windows that is `/D:/…`, which no fs call
// reads; and every path is held with `/`, which the references are written in.
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const slashed = (path: string) => path.replaceAll('\\', '/');

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, out);
    else if (entry.name.endsWith('.ts')) out.push(slashed(path));
  }
  return out;
}

test('specs and guides: every file.ts#symbol reference resolves (B242)', () => {
  const sources = ['src', 'tests', 'bench'].flatMap((dir) =>
    walk(join(ROOT, dir))
  );
  const texts = new Map<string, string>();
  const read = (path: string) => {
    let text = texts.get(path);
    if (text === undefined) texts.set(path, text = readFileSync(path, 'utf8'));
    return text;
  };
  const pages = [
    ...['specs', 'docs'].flatMap((dir) =>
      readdirSync(join(ROOT, dir), { recursive: true, encoding: 'utf8' })
        .filter((name) => name.endsWith('.md'))
        .map((name) => `${dir}/${slashed(name)}`)
    ),
    'CLAUDE.md',
  ];
  const broken: string[] = [];
  let checked = 0;
  for (const page of pages) {
    const text = readFileSync(join(ROOT, page), 'utf8');
    for (const match of text.matchAll(/([\w\-/.]+\.ts)#([\w$.]+)/g)) {
      checked++;
      const [, file, symbol] = match;
      const base = file.split('/').at(-1)!;
      const named = sources.filter((path) => path.endsWith(`/${base}`));
      const exact = named.filter((path) => path.endsWith(`/${file}`));
      const candidates = exact.length > 0 ? exact : named;
      const line = text.slice(0, match.index).split('\n').length;
      const head = symbol.split('.')[0];
      const word = new RegExp(
        `(^|[^\\w$])${head.replace(/\$/g, '\\$')}($|[^\\w$])`,
      );
      if (candidates.length === 0) {
        broken.push(`${page}:${line} ${file}#${symbol}: no such file`);
      } else if (!candidates.some((path) => word.test(read(path)))) {
        broken.push(`${page}:${line} ${file}#${symbol}: no such symbol`);
      }
    }
  }
  assert(checked > 50, `found the references (${checked})`);
  assert(broken.length === 0, `broken references:\n  ${broken.join('\n  ')}`);
});
