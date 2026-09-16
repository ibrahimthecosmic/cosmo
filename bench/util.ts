// Shared harness for the benchmark suite. The fixture is the unit suite's
// (`tests/unit/util.ts`) on purpose: the SQL pins, the trie parity check and
// these numbers then describe the same schema, so a number here can be read
// beside the statement it measures. Deno-only, like `tests/coverage_gate.ts`
// — `deno bench` has no Node or Bun equivalent, and the cross-engine
// regression check is the ratio bar in `tests/unit/cache_test.ts`.
import { ctx, model, render } from '../tests/unit/util.ts';
import { compileFindMany } from '../src/client/compile.ts';

export {
  ctx,
  METADATA,
  model,
  render,
  SCHEMA,
  schemaFor,
  sql,
} from '../tests/unit/util.ts';

type Rec = Record<string, unknown>;

// ---------------------- the query corpus ----------------------

/** Query shapes of escalating cost, shared by the compile and footprint
 * benches so their numbers line up shape for shape. `model` names the
 * fixture model each runs against; `laterals` is how many `left join
 * lateral`s the shape must compile to, checked at import (see `verify`).
 *
 * The compiler takes untyped queries, so nothing here would stop a shape
 * the type layer rejects — and a rejected shape does not throw, it
 * compiles to something smaller. `select` beside `include` is the trap:
 * `SelectOmitInclude` never-blocks the pair, and the runtime, reached past
 * the types, keeps the `select` and drops the whole include subtree. The
 * lateral count is what keeps these shapes honest. */
export const QUERIES: {
  name: string;
  model: string;
  query: Rec;
  laterals: number;
}[] = [
  { name: 'bare', model: 'tag', query: {}, laterals: 0 },
  {
    name: 'select',
    model: 'user',
    query: { select: { id: true, email: true, name: true } },
    laterals: 0,
  },
  {
    name: 'where',
    model: 'user',
    query: {
      where: {
        active: true,
        age: { gte: 18, lt: 65 },
        email: { contains: '@example.com' },
        OR: [{ name: { startsWith: 'a' } }, { name: { startsWith: 'b' } }],
      },
    },
    laterals: 0,
  },
  {
    name: 'page',
    model: 'post',
    query: {
      where: { published: true },
      orderBy: { views: 'desc' },
      page: 3,
      pageSize: 50,
    },
    laterals: 0,
  },
  {
    name: 'include-1',
    model: 'user',
    query: { include: { posts: true } },
    laterals: 1,
  },
  {
    name: 'include-2',
    model: 'user',
    query: {
      include: {
        posts: {
          where: { published: true },
          orderBy: { views: 'desc' },
          pageSize: 10,
          include: { author: true },
        },
      },
    },
    laterals: 2,
  },
  {
    // Three levels, include-only: `select` beside `include` is never-blocked
    // by the types, and reaching the runtime past them drops the include.
    name: 'include-3',
    model: 'user',
    query: {
      where: { active: true },
      include: {
        posts: {
          where: { published: true, views: { gt: 100 } },
          orderBy: { views: 'desc' },
          pageSize: 10,
          include: { author: { include: { posts: true } }, tags: true },
        },
      },
    },
    laterals: 4,
  },
  {
    name: 'relation-filter',
    model: 'user',
    query: {
      where: {
        active: true,
        posts: { some: { published: true, views: { gt: 100 } } },
      },
    },
    laterals: 0,
  },
];

export function queryNamed(name: string): { model: string; query: Rec } {
  const found = QUERIES.find((entry) => entry.name === name);
  if (found === undefined) throw new Error(`no query shape named ${name}`);
  return found;
}

/** Compile every corpus shape once and check it produced the joins it
 * claims — a shape that silently collapsed would otherwise be measured as
 * a fast one. Runs at import, so every bench file inherits the check. */
function verifyCorpus(): void {
  for (const { name, model: modelKey, query, laterals } of QUERIES) {
    const { text } = render(
      compileFindMany(ctx(), model(modelKey), query).statement,
    );
    const found = text.split('left join lateral').length - 1;
    if (found !== laterals) {
      throw new Error(
        `bench corpus "${name}": expected ${laterals} lateral join(s), ` +
          `compiled ${found} — the shape is not what it looks like:\n${text}`,
      );
    }
  }
}

verifyCorpus();

// ---------------------- deterministic data ----------------------

/** mulberry32 — a seeded PRNG, so every run generates the same rows, keys
 * and registrations and two runs are comparable. */
export function rng(seed = 0x9e3779b9): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------- size measurement ----------------------

const ENCODER = new TextEncoder();

/** Bytes a value occupies as JSON on the wire — what every cosmo frame and
 * every relay registration actually costs. */
export function wireBytes(value: unknown): number {
  return ENCODER.encode(JSON.stringify(value)).length;
}

// ---------------------- the size report ----------------------

export interface Row {
  [column: string]: string | number;
}

/** Render rows as a GitHub-flavored markdown table, numbers right-aligned —
 * the size report's output is meant to be pasted into a spec. */
export function markdownTable(rows: Row[]): string {
  if (rows.length === 0) return '';
  const columns = Object.keys(rows[0]);
  const numeric = new Set(
    columns.filter((column) =>
      rows.every((row) => typeof row[column] === 'number')
    ),
  );
  const cells = rows.map((row) => columns.map((column) => format(row[column])));
  const widths = columns.map((column, index) =>
    Math.max(column.length, ...cells.map((row) => row[index].length))
  );
  const line = (values: string[]) =>
    `| ${
      values
        .map((value, index) =>
          numeric.has(columns[index])
            ? value.padStart(widths[index])
            : value.padEnd(widths[index])
        )
        .join(' | ')
    } |`;
  const rule = `| ${
    widths
      .map((width, index) =>
        numeric.has(columns[index])
          ? `${'-'.repeat(width - 1)}:`
          : '-'.repeat(width)
      )
      .join(' | ')
  } |`;
  return [line(columns), rule, ...cells.map(line)].join('\n');
}

function format(value: string | number): string {
  return typeof value === 'number' ? value.toLocaleString('en-US') : value;
}

/** One section of the size report: a heading, the claim or decision the
 * numbers answer, and the table. */
export function section(title: string, note: string, rows: Row[]): void {
  console.log(`\n### ${title}\n`);
  console.log(`${note}\n`);
  console.log(markdownTable(rows));
}

/** A percentage saving, for the compression candidates. */
export function saving(before: number, after: number): string {
  if (before === 0) return '—';
  return `${(((before - after) / before) * 100).toFixed(1)}%`;
}
