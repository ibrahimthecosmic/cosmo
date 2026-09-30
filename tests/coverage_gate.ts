// Coverage gate (plans/history/implementation-plan.md): the e2e/integration
// suite must cover 100% of lines and branches under src/cli/, src/runtime/,
// src/client/ and src/relay/.
// Parses the lcov `deno coverage` writes, prints every miss, exits 1 on any.
// Sanctioned exceptions live in the sources as deno-coverage-ignore ranges
// with reasons — never here.

const GATED = ['src/cli/', 'src/runtime/', 'src/client/', 'src/relay/'];

// Type-only modules compile to nothing, so `deno coverage` never lists them;
// their absence from the lcov is not a miss.
const TYPE_ONLY = ['src/cli/cache.ts'];

interface FileCoverage {
  missedLines: number[];
  missedBranches: string[];
  lines: number;
  branches: number;
}

function parseLcov(text: string): Map<string, FileCoverage> {
  const files = new Map<string, FileCoverage>();
  let current: FileCoverage | undefined;
  for (const line of text.split('\n')) {
    if (line.startsWith('SF:')) {
      current = { missedLines: [], missedBranches: [], lines: 0, branches: 0 };
      files.set(line.slice(3).trim(), current);
    } else if (current === undefined) {
      continue;
    } else if (line.startsWith('DA:')) {
      const [lineNo, hits] = line.slice(3).split(',');
      current.lines++;
      if (Number(hits) === 0) current.missedLines.push(Number(lineNo));
    } else if (line.startsWith('BRDA:')) {
      const [lineNo, block, branch, taken] = line.slice(5).split(',');
      current.branches++;
      if (taken === '-' || Number(taken) === 0) {
        current.missedBranches.push(`${lineNo} (block ${block}#${branch})`);
      }
    }
  }
  return files;
}

/** Repo-relative spelling of an lcov SF path (absolute on Deno). */
function relPath(path: string): string {
  const root = new URL('..', import.meta.url).pathname;
  return path.startsWith(root) ? path.slice(root.length) : path;
}

async function gatedSources(): Promise<string[]> {
  const root = new URL('..', import.meta.url).pathname;
  const sources: string[] = [];
  for (const dir of GATED) {
    for await (const entry of Deno.readDir(root + dir)) {
      if (entry.isFile && entry.name.endsWith('.ts')) {
        sources.push(dir + entry.name);
      }
    }
  }
  return sources.sort();
}

const lcovPath = Deno.args[0];
if (lcovPath === undefined) {
  console.error('usage: coverage_gate.ts <lcov.info>');
  Deno.exit(2);
}
const files = parseLcov(Deno.readTextFileSync(lcovPath));

let failed = false;
const covered = new Set<string>();
for (const [path, coverage] of files) {
  const rel = relPath(path);
  if (!GATED.some((prefix) => rel.startsWith(prefix))) continue;
  covered.add(rel);
  if (coverage.missedLines.length > 0) {
    failed = true;
    console.error(
      `MISS ${rel}: lines ${coverage.missedLines.join(', ')}`,
    );
  }
  if (coverage.missedBranches.length > 0) {
    failed = true;
    console.error(
      `MISS ${rel}: branches ${coverage.missedBranches.join(', ')}`,
    );
  }
}

// A gated file the suite never imports would not appear in the lcov at all;
// that is a miss, not a pass.
for (const source of await gatedSources()) {
  if (!covered.has(source) && !TYPE_ONLY.includes(source)) {
    failed = true;
    console.error(`MISS ${source}: not exercised by the suite at all`);
  }
}

if (failed) {
  console.error('\ncoverage gate: FAILED (100% line+branch required)');
  Deno.exit(1);
}
console.log(
  `coverage gate: OK — ${covered.size} gated files fully covered`,
);
