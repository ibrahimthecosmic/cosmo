// What a message tells its reader to open exists where they are (B426,
// B432). A coding agent reading an error has the installed package and
// nothing else: `node_modules/cosmo/docs/` ships, `specs/` does not, and a
// backlog number resolves only in this repository's archive. So every
// string literal under src/ — every message, hint, help text and metric
// description — cites a guide file that exists (and a quoted heading that
// file has), never a spec, never a `(B123)`. SQL text is exempt: a `--`
// comment in a statement reaches the server, not the reader.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { test } from '../runtime.ts';
import { assert } from './util.ts';

// fileURLToPath, not `.pathname`, which is `/D:/…` on Windows.
const ROOT = fileURLToPath(new URL('../../', import.meta.url));

function sources(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.ts'))
    .map((name) => join(ROOT, dir, name));
}

/** Every literal's text in `file`, with the line it starts on. */
function literals(file: string): { text: string; line: number }[] {
  const source = ts.createSourceFile(
    file,
    readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
  const found: { text: string; line: number }[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) || ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      found.push({
        text: (node as ts.LiteralLikeNode).text,
        line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** A heading's text as a reader matches it: no backticks or emphasis. */
const plain = (text: string) => text.replace(/[`*]/g, '').trim();

test('messages cite guides that ship, never specs or backlog numbers (B426, B432)', () => {
  const headings = new Map<string, string[]>();
  const headingsOf = (path: string) => {
    let found = headings.get(path);
    if (found === undefined) {
      found = [
        ...readFileSync(join(ROOT, path), 'utf8').matchAll(
          /^#{1,6} (.*)$/gm,
        ),
      ].map((match) => plain(match[1]));
      headings.set(path, found);
    }
    return found;
  };
  const guides = new Set(
    readdirSync(join(ROOT, 'docs'), { recursive: true, encoding: 'utf8' })
      .filter((name) => name.endsWith('.md'))
      // Recursive names carry the platform's separator; citations use `/`.
      .map((name) => `docs/${name.replaceAll('\\', '/')}`),
  );
  const broken: string[] = [];
  let cited = 0;
  for (const file of sources('src')) {
    for (const { text, line } of literals(file)) {
      const at = `${relative(ROOT, file)}:${line}`;
      for (const row of text.split('\n')) {
        if (/^\s*--/.test(row)) continue; // SQL: a comment the server reads
        for (const match of row.matchAll(/\(B\d+\)/g)) {
          broken.push(`${at}: a backlog number, ${match[0]}`);
        }
        for (const match of row.matchAll(/specs\/[\w/-]+\.md/g)) {
          broken.push(`${at}: cites ${match[0]}, which does not ship`);
        }
        for (
          const match of row.matchAll(/(docs\/[\w/-]+\.md)(?: \\?"([^"\\]+))?/g)
        ) {
          cited++;
          const [, path, heading] = match;
          if (!guides.has(path)) {
            broken.push(`${at}: cites ${path}, which does not exist`);
          } else if (
            heading !== undefined &&
            !headingsOf(path).some((each) => each.startsWith(plain(heading)))
          ) {
            broken.push(`${at}: ${path} has no heading "${heading}"`);
          }
        }
      }
    }
  }
  assert(cited > 100, `found the citations (${cited})`);
  assert(broken.length === 0, `stale citations:\n  ${broken.join('\n  ')}`);
});
