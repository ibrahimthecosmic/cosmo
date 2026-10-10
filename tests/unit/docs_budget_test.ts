// What an agent pays to read cosmo's guides (B427). An agent reading a guide
// loads the whole file, so no guide file may cost more than about 3k tokens:
// a guide that grows splits into a directory of parts (its README.md the
// index), and `docs/check.ts` reads a directory as one guide. The agent map
// and the snippet a project pastes into its own CLAUDE.md / AGENTS.md have
// budgets of their own, smaller still, since an agent reads them every time.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from '../runtime.ts';
import { assert } from './util.ts';

// fileURLToPath, not `.pathname`, which is `/D:/…` on Windows.
const DOCS = fileURLToPath(new URL('../../docs/', import.meta.url));

/** About 3k tokens of guide prose and code. */
const GUIDE_BYTES = 12_000;
/** The one page an agent reads first. */
const MAP_BYTES = 9_000;
/** The block a project pastes into its own agent instructions. */
const SNIPPET_BYTES = 1_200;
/** The 1.0 contract page, held whole by surface_test: an agent writing code
 * never needs it, and splitting it would split what that test reads. */
const EXEMPT = new Set(['compatibility.md']);

test('guides: no file costs an agent more than its budget (B427)', () => {
  const over = readdirSync(DOCS, { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.md') && !EXEMPT.has(name))
    .map((name) => ({ name, bytes: statSync(join(DOCS, name)).size }))
    .filter(({ bytes }) => bytes > GUIDE_BYTES)
    .map(({ name, bytes }) => `docs/${name}: ${bytes} bytes`);
  assert(
    over.length === 0,
    `over ${GUIDE_BYTES} bytes — split it into parts (see docs/querying/):\n  ${
      over.join('\n  ')
    }`,
  );
  const map = statSync(join(DOCS, 'agents.md')).size;
  assert(map <= MAP_BYTES, `docs/agents.md is ${map} bytes (≤ ${MAP_BYTES})`);
  const start = readFileSync(join(DOCS, 'getting-started.md'), 'utf8');
  const snippet =
    /## 7\. Working with a coding agent[\s\S]*?```md\n([\s\S]*?)```/
      .exec(start)?.[1];
  assert(snippet !== undefined, 'getting-started.md shows the agent snippet');
  assert(
    snippet.length <= SNIPPET_BYTES,
    `the agent snippet is ${snippet.length} bytes (≤ ${SNIPPET_BYTES})`,
  );
});
