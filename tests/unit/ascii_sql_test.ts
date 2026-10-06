// Every statement cosmo writes stays ASCII (backlog B310). The server
// converts a statement's whole text to the database encoding, comments
// included, so one em dash in an introspection query's comment made
// `cosmo pull` fail on a LATIN1 database ("character with byte sequence
// 0xe2 0x80 0x94 … has no equivalent"). Walked from the sources: every
// tagged template (`sql`…``, `tx<…>`…``) and every template that opens
// with an SQL comment (the `migrate new` file) must be ASCII.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from '../runtime.ts';
import { assert, assertEq } from './util.ts';

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../../src');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith('.ts') ? [path] : [];
  });
}

/** Each template literal's text (its `${…}` holes left out) with whether a
 * tag precedes it. A small scanner: comments and quoted strings are skipped,
 * a hole is skipped by brace depth, nested templates inside a hole included. */
function templates(
  source: string,
): { text: string; tagged: boolean; line: number }[] {
  const found: { text: string; tagged: boolean; line: number }[] = [];
  const read = (start: number): number => {
    let text = '';
    let i = start + 1;
    while (i < source.length && source[i] !== '`') {
      if (source[i] === '\\') {
        text += source.slice(i, i + 2);
        i += 2;
      } else if (source.startsWith('${', i)) {
        i = skipCode(i + 2, '}');
      } else text += source[i++];
    }
    const before = source.slice(0, start).trimEnd();
    found.push({
      text,
      tagged: /[\w$>]$/.test(before) && !/(=>|\breturn)$/.test(before),
      line: source.slice(0, start).split('\n').length,
    });
    return i + 1;
  };
  const skipCode = (start: number, close?: string): number => {
    let depth = 0;
    let i = start;
    while (i < source.length) {
      const c = source[i];
      if (source.startsWith('//', i)) {
        const end = source.indexOf('\n', i);
        i = end < 0 ? source.length : end;
      } else if (source.startsWith('/*', i)) {
        i = source.indexOf('*/', i) + 2;
      } else if (c === "'" || c === '"') {
        i++;
        while (i < source.length && source[i] !== c) {
          i += source[i] === '\\' ? 2 : 1;
        }
        i++;
      } else if (
        c === '/' && /(^|[(,=:[!&|?{};])$/.test(
          source.slice(0, i).trimEnd(),
        )
      ) {
        // A regex literal: its quotes are not strings.
        let inClass = false;
        i++;
        while (i < source.length && (source[i] !== '/' || inClass)) {
          if (source[i] === '\\') i++;
          else if (source[i] === '[') inClass = true;
          else if (source[i] === ']') inClass = false;
          i++;
        }
        i++;
      } else if (c === '`') i = read(i);
      else if (c === '{') {
        depth++;
        i++;
      } else if (c === '}') {
        if (close && depth === 0) return i + 1;
        depth--;
        i++;
      } else i++;
    }
    return i;
  };
  skipCode(0);
  return found;
}

test('statements cosmo sends are ASCII (B310)', () => {
  const offenders: string[] = [];
  let checked = 0;
  for (const file of sources(SRC)) {
    for (const t of templates(readFileSync(file, 'utf8'))) {
      if (!t.tagged && !/^\s*--/.test(t.text)) continue;
      checked++;
      // deno-lint-ignore no-control-regex
      const bad = t.text.match(/[^\x00-\x7f]/);
      if (bad) offenders.push(`${relative(SRC, file)}:${t.line}: ${bad[0]}`);
    }
  }
  assert(checked > 100, `scanned the statements: ${checked}`);
  assertEq(offenders, [], 'non-ASCII in a statement');
});

test('the scanner sees a tagged template and its hole (B310)', () => {
  const found = templates(
    'const a = sql<X[]>`select — ${fn(`inner…`)} x`; f(`plain —`);',
  );
  assertEq(
    found.map((t) => [t.text, t.tagged]),
    [['inner…', false], ['select —  x', true], ['plain —', false]],
    'templates',
  );
});
