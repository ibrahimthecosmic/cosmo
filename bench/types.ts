// The type-cost report: what cosmo's type layer charges a consumer's
// type-check, counted in instantiations, on a generated schema of N tables.
// `deno bench` times the runtime, and nothing measured the types — so a type
// that grows with the square of the schema stayed invisible on the suite's
// own fixtures until the arithmetic put an 800-table schema's first query at
// the 5M-instantiation cap where TS2589 fires (B73; measured here, 4.78M).
//
// Unlike the timing groups this report gates. An instantiation count is
// deterministic for one TypeScript version and one input, so every gated step
// carries a ceiling and the run exits non-zero when a count crosses one — or
// when the fixture stops type-checking, since a broken fixture measures less,
// not more.
//
// Items answered:
//   - **B73** (`LangLive`'s relation closure): "first query", with no model
//     translated (the closure is skipped) and with one (it runs).
//   - **B74** (relation retargeting, O(N) per distinct target): "include the
//     hub" — a model with N relations, so N scans of N.
//   - **B75** (the `createClient` call): "createClient", the registry's
//     constraint check plus `ScalarsOption`.
//   - **B99** (column references): "a where with references" — a two-hop
//     `$ref`, whose paths walk each model's to-one relations; "a where with
//     $outer / $root" — the scope chain through a relation filter and an
//     include's `where` (stage 2); "a groupBy with having references" — the
//     group kit, `having`'s re-check against the query's `by`, and a relation
//     `_count` operand (stage 3); "an update with data references" — a
//     replacement through a never-null hop, a numeric op's operand and a
//     list `push` (stage 4); "a where with list references" — a structured
//     family's kit, a list against a list and its `length` against a hop
//     (stage 5).
//   - **B102** (relation aggregates): "a where with relation aggregates" —
//     an `_avg` with an owner `$ref` and a `_max` with a rows clause.
//   - **B103** (their projection): "an include with relation aggregates" —
//     an `_avg` and a `_max` with a rows clause, one value read back.
//   - **B364** (patching an unnarrowed document): "a patch on an open
//     document" — `pull`'s `Json<JsonPure>`, which was TS2589.
//
// Run it with `deno task bench:types`. `--tables=N --translated=T
// [--enums=E]` measures
// one ad-hoc schema instead, every step with tsc's check time, gating
// nothing; add `--emit=DIR [--step=S]` to write that fixture out for a
// `tsc --generateTrace` run.
const REPO = new URL('../', import.meta.url).pathname;
const COSMO = `${REPO}src/mod.ts`;

const TSC = `${REPO}node_modules/.bin/tsc`;
const TSC_FLAGS = [
  '--noEmit',
  '--strict',
  '--target',
  'esnext',
  '--module',
  'nodenext',
  '--moduleResolution',
  'nodenext',
  '--allowImportingTsExtensions',
  '--skipLibCheck',
  // The fixture is written to a temp dir, outside every node_modules, so the
  // build's `types: ["node"]` has to be told where to look.
  '--types',
  'node',
  '--typeRoots',
  `${REPO}node_modules/@types`,
  '--extendedDiagnostics',
];

// ---------------------- the fixture ----------------------

/** A hub every table belongs to, and a chain through the tables — the shape
 * `cosmo pull` gives an account-scoped schema. */
export interface Schema {
  /** Tables besides the hub. */
  tables: number;
  /** How many of them are translated — an `i18n` entry and its table. */
  translated: number;
  /** How many of them carry an enum column, each its own 24-label enum
   * (B155: `createClient` paid per label of every distinct enum). */
  enums?: number;
}

/** What the consumer does with the registry, each step one more thing than
 * the last, so the difference between two runs is what that step costs.
 * Shared work lands on whichever step asks for it first. */
const STEPS = [
  'registry',
  'createClient',
  'first query',
  'include the hub',
  'three more queries',
  'a where with references',
  'a where with $outer / $root',
  'a groupBy with having references',
  'an update with data references',
  'a where with list references',
  'a where with relation aggregates',
  'an include with relation aggregates',
  'a patch on an open document',
] as const;
type Step = typeof STEPS[number];

const name = (i: number) => `T${String(i).padStart(3, '0')}`;
const key = (i: number) => `t${String(i).padStart(3, '0')}`;
const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

function baseFile(
  { tables, translated, enums = 0 }: Schema,
  source = COSMO,
): string {
  const out = [
    `import type { Auto, BelongsTo, Enum, FKey, HasMany, Json, JsonPure, Nullable, Numeric, Opaque, PKey, ScalarList, Unique } from '${source}';`,
    '',
    ...range(enums).map((i) =>
      `export type ${name(i)}Kind = ${
        Array.from({ length: 24 }, (_, l) => `'k${i}_${l}'`).join(' | ')
      };`
    ),
    'export interface AccountsBase {',
    "  (table: never): 'public.accounts';",
    '',
    '  id: PKey<Auto<Numeric<number>>>;',
    '  email: Unique<string>;',
    '  createdAt: Auto<Date>;',
    '',
    ...range(tables).map((i) =>
      `  ${name(i)}s: HasMany<${name(i)}Base, 'Account'>;`
    ),
    '}',
  ];
  for (const i of range(tables)) {
    const T = name(i);
    const i18n = i <= translated;
    out.push(
      '',
      `export interface ${T}Base {`,
      `  (table: never): 'public.${key(i)}s';`,
      '',
      '  id: PKey<Auto<Numeric<number>>>;',
      '  accountId: FKey<Numeric<number>>;',
      ...(i > 1 ? ['  parentId: FKey<Numeric<number>>;'] : []),
      '  label: string;',
      '  note: Nullable<string>;',
      '  score: Numeric<number>;',
      '  createdAt: Auto<Date>;',
      i % 3 === 0
        ? '  tags: Auto<ScalarList<string>>;'
        : "  handle: Opaque<'citext'>;",
      ...(i % 4 === 0 ? ['  meta: Auto<Json<JsonPure>>;'] : []),
      ...(i <= enums ? [`  kind: Enum<${T}Kind>;`] : []),
      '',
      `  Account: BelongsTo<AccountsBase, 'id', '${T}s', ${T}Base, 'accountId'>;`,
      ...(i > 1
        ? [
          `  Parent: BelongsTo<${
            name(i - 1)
          }Base, 'id', 'Children', ${T}Base, 'parentId'>;`,
        ]
        : []),
      ...(i < tables
        ? [`  Children: HasMany<${name(i + 1)}Base, 'Parent'>;`]
        : []),
      ...(i18n ? [`  ${T}I18ns: HasMany<${T}I18nBase, '${T}'>;`] : []),
      '}',
    );
    if (i18n) {
      out.push(
        '',
        `export interface ${T}I18nBase {`,
        `  (table: never): 'public.${key(i)}_i18ns';`,
        '',
        `  ${key(i)}Id: PKey<FKey<Numeric<number>>>;`,
        '  lang: PKey<string>;',
        '  title: string;',
        '',
        `  ${T}: BelongsTo<${T}Base, 'id', '${T}I18ns', ${T}I18nBase, '${
          key(i)
        }Id'>;`,
        '}',
      );
    }
  }
  return out.join('\n') + '\n';
}

function entryFile(
  { tables, translated }: Schema,
  source = COSMO,
): string {
  const out = [
    `import type { I18nTable, ModelEntry } from '${source}';`,
    "import type * as base from './models.base.ts';",
    '',
    'export interface Account extends base.AccountsBase {}',
  ];
  for (const i of range(tables)) {
    const T = name(i);
    out.push(
      i <= translated
        ? `export interface ${T} extends base.${T}Base { title: string }\n` +
          `export type ${T}I18n = I18nTable<${T}, 'title', '${key(i)}Id'>;`
        : `export interface ${T} extends base.${T}Base {}`,
    );
  }
  out.push(
    '',
    'export type Models = {',
    '  account: ModelEntry<Account>;',
    ...range(tables).map((i) =>
      `  ${key(i)}: ModelEntry<${name(i)}${
        i <= translated ? `, ${name(i)}I18n` : ''
      }>;`
    ),
    '};',
  );
  return out.join('\n') + '\n';
}

function consumerFile(step: Step, source = COSMO): string {
  const at = STEPS.indexOf(step);
  const out = [
    `import { createClient, type CosmoMetadata } from '${source}';`,
    "import type { Models } from './models.ts';",
    '',
    'declare const metadata: CosmoMetadata;',
    'export type Registry = Models;',
  ];
  if (at >= 1) {
    out.push(
      'export const client = createClient<Models>({',
      "  connection: 'postgres://localhost/bench',",
      '  metadata,',
      '});',
    );
  }
  if (at >= 2) {
    out.push(
      `export const first = client.${key(2)}.findMany({`,
      "  where: { label: { contains: 'a' } },",
      '});',
    );
  }
  if (at >= 3) {
    out.push(
      `export const withHub = client.${key(2)}.findMany({`,
      '  include: { Account: true },',
      '});',
    );
  }
  if (at >= 4) {
    out.push(
      'export const one = client.account.findOne({',
      '  where: { id: 1 },',
      '  select: { email: true },',
      '});',
      `export const count = client.${key(3)}.count({`,
      '  where: { score: { gt: 1 } },',
      '});',
      `export const updated = client.${key(4)}.update({`,
      '  where: { id: 1 },',
      "  data: { label: 'b' },",
      '});',
    );
  }
  if (at >= 5) {
    out.push(
      `export const refs = client.${key(5)}.findMany({`,
      "  where: { score: { gt: { $ref: 'Parent.Parent.score' } } },",
      '});',
    );
  }
  if (at >= 6) {
    out.push(
      `export const outer = client.${key(6)}.findMany({`,
      '  where: {',
      '    Children: {',
      '      some: {',
      "        score: { gt: { $outer: 'score' } },",
      "        Parent: { label: { eq: { $root: 'label' } } },",
      '      },',
      '    },',
      '  },',
      "  include: { Children: { where: { score: { lt: { $outer: 'Parent.score' } } } } },",
      '});',
    );
  }
  if (at >= 7) {
    out.push(
      `export const grouped = client.${key(7)}.groupBy({`,
      "  by: ['accountId'],",
      '  _sum: { score: true },',
      '  having: {',
      "    accountId: { gt: { $ref: '_min.parentId' } },",
      "    _sum: { score: { gt: { $ref: '_avg.score' } } },",
      '  },',
      '});',
      `export const counted = client.${key(8)}.findMany({`,
      "  where: { Children: { _count: { gt: { $ref: 'score' } } } },",
      '});',
    );
  }
  if (at >= 8) {
    out.push(
      `export const written = client.${key(9)}.update({`,
      '  where: { id: 1 },',
      '  data: {',
      "    label: { $ref: 'Parent.label' },",
      "    note: { $ref: 'Account.email' },",
      "    score: { increment: { $ref: 'Parent.score' } },",
      "    tags: { push: { $ref: 'label' } },",
      '  },',
      '});',
    );
  }
  if (at >= 9) {
    out.push(
      `export const listed = client.${key(12)}.findMany({`,
      '  where: {',
      "    tags: { overlap: { $ref: 'tags' }, length: { gt: { $ref: 'Parent.score' } } },",
      '  },',
      '});',
    );
  }
  if (at >= 10) {
    out.push(
      `export const aggregated = client.${key(13)}.findMany({`,
      '  where: {',
      '    Children: {',
      "      _avg: { score: { gt: { $ref: 'score' } } },",
      "      _max: { createdAt: { gt: new Date(), where: { label: 'a' } } },",
      '    },',
      '  },',
      '});',
    );
  }
  if (at >= 11) {
    out.push(
      `export const projected = client.${key(14)}.findMany({`,
      '  include: {',
      '    _avg: { select: { Children: { score: true } } },',
      "    _max: { select: { Children: { createdAt: { where: { label: 'a' } } } } },",
      '  },',
      '});',
      'export const latest = projected.then((rows) => rows[0]._max.Children.createdAt);',
    );
  }
  if (at >= 12) {
    out.push(
      `export const patched = client.${key(4)}.update({`,
      '  where: { id: 1 },',
      "  data: { meta: { patch: [{ path: '.a.b', value: 1 }, { path: ['c', 0], value: { d: null } }] } },",
      '});',
    );
  }
  return out.join('\n') + '\n';
}

/** Write one step's fixture into `dir`, importing cosmo from `source` — the
 * sources by default; `bench/editor.ts` points it at the built `.d.ts`, as
 * an installed app sees it. */
export async function emit(
  dir: string,
  schema: Schema,
  step: Step = STEPS.at(-1)!,
  source = COSMO,
): Promise<void> {
  await Deno.writeTextFile(`${dir}/package.json`, '{ "type": "module" }\n');
  await Deno.writeTextFile(`${dir}/models.base.ts`, baseFile(schema, source));
  await Deno.writeTextFile(`${dir}/models.ts`, entryFile(schema, source));
  await Deno.writeTextFile(`${dir}/consumer.ts`, consumerFile(step, source));
}

// ---------------------- measuring ----------------------

interface Count {
  instantiations: number;
  /** tsc's "Assignability cache size": the relations the checker answered.
   * Deterministic, and it sees what instantiations miss — B154's quadratic
   * type-check grew it ~260 per table where the fix grows it ~60. */
  assignability: number;
  /** tsc's own "Check time" — read it, never gate on it. */
  seconds: number;
}

async function measure(schema: Schema, step: Step): Promise<Count> {
  const dir = await Deno.makeTempDir({ prefix: 'cosmo-types-' });
  try {
    await emit(dir, schema, step);
    const { code, stdout } = await new Deno.Command(TSC, {
      args: [...TSC_FLAGS, `${dir}/consumer.ts`],
      stdout: 'piped',
      stderr: 'piped',
    }).output();
    const text = new TextDecoder().decode(stdout);
    if (code !== 0) {
      const errors = text.split('\n').filter((line) => line.includes('error'));
      throw new Error(
        `the ${schema.tables}-table fixture does not type-check at "${step}":\n${
          errors.join('\n')
        }`,
      );
    }
    const stat = (label: string) =>
      Number(text.match(new RegExp(`^${label}:\\s+([\\d.]+)`, 'm'))?.[1]);
    return {
      instantiations: stat('Instantiations'),
      assignability: stat('Assignability cache size'),
      seconds: stat('Check time'),
    };
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

const k = (n: number) => `${(n / 1000).toFixed(1)}K`;
const describe = ({ tables, translated, enums = 0 }: Schema) =>
  `${tables} tables + hub, ${
    translated === 0 ? 'none' : translated
  } translated${enums === 0 ? '' : `, ${enums} enums`}`;

// ---------------------- the gate ----------------------

/** What a step may add, in instantiations, over the step before it. Counted
 * by the tsc in node_modules, so a TypeScript bump moves every number:
 * re-measure with `--tables` and reset the ceilings in the same commit. Set
 * ~10 % over what was measured (2026-09-20, TypeScript 5.9.3), so a real
 * regression trips them and a new query option does not. */
const GATES: {
  schema: Schema;
  ceilings: Partial<Record<Step, number>>;
  /** Assignability-cache ceilings (B154), where instantiations are blind. */
  assignability?: Partial<Record<Step, number>>;
}[] = [
  {
    schema: { tables: 200, translated: 0 },
    // B154 — the registry's own check: 74.5K before `KeyOfType` asked the
    // relation brand first, when every `BelongsTo` into the hub resolved
    // all of the hub's members (1,000 tables took 33.7 s to check where they
    // now take 10.0 s, while instantiations rose 17 %). 37.7K measured
    // (2026-09-29). Round 17 (2026-10-06): 41,465 → 41,538 — `Metrics`'
    // new members (`quietMs`, replica `conflicts` / `diverged`) and
    // `JsonPatch`'s segment-list form (B307: ~17 of the 73); proportional
    // growth, not a new closure. Round 21 (2026-10-07): 42.9K — `Unwrap`'s
    // `Codec` and JSON-null branches (B358, B360), asked of every column.
    // Round 26 (2026-10-09): 44,001 before the round (rounds 22–25 crept
    // up to the ceiling) and 44,052 after it, with no `src/types/` change —
    // the check reads the client's own source too, and B413's intake
    // (`checkCustomNames`, `closedEntry`) is what it added.
    assignability: { registry: 44_500 },
    ceilings: {
      // B75 — linear, paid once per program. 151K until 2026-09-29, then
      // 166.2K with B154's brand test and 174.4K with B155's enum guard.
      // B199 — 85.5K (2026-10-01): the registry is checked against the one
      // slot the client reads, and `OpaqueKey` asks the tag over every key
      // instead of unwrapping every scalar. B271 — 93.3K (2026-10-05):
      // `custom` is required when a model has a Custom column, which asks
      // every model's value union for the tags (184K when it asked
      // `keyof CustomConfig<M>`). B260 — 96.9K (2026-10-05): the same
      // union asked for the Tenant tag too, in one shared `Extract`
      // (100.4K as a second pass; 110.8K as a `TenantKey` per model).
      // B358 — 100.6K (2026-10-07): `codecs` is required when a model has a
      // `Codec` column, asked of the same shared union (2.8K; 131.8K when
      // a mapped type walked every column of every model), and `Unwrap`'s
      // two new branches (~0.9K).
      'createClient': 110_000,
      // B73 — 346K before the closure learned to skip an empty start;
      // B74 — 34K before the table index replaced the structural scan.
      // B99 — 10.6K before column references (2026-09-25): a where's
      // reference paths read every to-one target's members, the hub's 200
      // relations among them, so the hub's retargeting is paid here now
      // instead of by "include the hub". The three query steps together
      // went from 124.9K to 138.2K.
      'first query': 55_000,
      // B74 — was quadratic, 23K at 50 tables and 4.56M at 800, near the 5M
      // cap; the table index made it linear, 30K at 200 and 118K at 800.
      // B99 — 1.9K since "first query" retargets the hub (29.9K before).
      'include the hub': 2_200,
      // 60.5K measured 2026-09-29; 32.8K after B199 (2026-10-01) —
      // `WhereCondition` reads a column's family off its tags.
      'three more queries': 36_000,
      // B99 — a two-hop `$ref` on a model no step touched before.
      'a where with references': 5_700,
      // B99 stage 2 — `$outer` / `$root` in a `some` and a to-one filter,
      // and `$outer` through a hop in an include's where: 12.8K at its first
      // measurement (2026-09-25), the relation filter's and the embed's
      // scoped where trees on a model no step touched before.
      'a where with $outer / $root': 14_000,
      // B99 stage 3 — a groupBy whose `having` references a grouped column
      // and an aggregate, and a relation `_count` operand: 19.5K at its first
      // measurement (2026-09-25). The same queries with constants cost 19.2K
      // here and 17.5K on the stage 2 types: the group kit and the check type
      // that re-reads `having` against the query's `by` (client.ts
      // HavingByCheck) are +1.7K on any groupBy, the references +0.3K.
      // 11.3K after B199 (2026-10-01).
      'a groupBy with having references': 12_500,
      // B99 stage 4 — an update whose data takes a replacement through a
      // never-null hop, a nullable slot's reference, a numeric op's operand
      // and a list `push`: 14.0K at its first measurement (2026-09-25); the
      // same update with constants 5.7K, as on the stage 3 types. The paths
      // sit inside an object type literal so a constant never computes them
      // (inputs.ts DataRef) — the first cut, a conditional on the paths, put
      // "three more queries" at 91.4K and the constant update at 12.8K.
      // B199 — 15.6K (2026-10-01): the query parameter's `NoInfer<Shape>`
      // member relates the argument to the shape once more.
      'an update with data references': 17_200,
      // B99 stage 5 — a list against a list and its `length` against a hop:
      // 7.5K at its first measurement (2026-09-26). The same filter with
      // constants is 8.2K here and 6.5K on the stage 4 types: the list kit
      // is +1.7K on any list filter, as the scalar kits were in stage 1.
      'a where with list references': 8_300,
      // B102 — an `_avg` with an owner `$ref` and a `_max` with a rows
      // clause: 15.8K at its first measurement (2026-09-26), the rows
      // clause's `where` over a model no step touched before most of it.
      // 11.3K after B199 (2026-10-01).
      'a where with relation aggregates': 12_500,
      // B103 — an include projecting an `_avg` and a `_max` with a rows
      // clause, one value read back: 61.0K at its first measurement
      // (2026-09-27). Almost all of it is reading an include's result at
      // all: the same read over `include: { Children: true }` is 59.0K here
      // and 56.0K before B103 — the four new pseudo-field slots cost every
      // include result ~3K; the aggregates themselves ~2K. B175 flattened
      // result rows (`Flat` in results.ts) and it fell to 8.9K (2026-09-30):
      // reading a field of the intersection an include result was cost the
      // rest.
      'an include with relation aggregates': 10_000,
      // B364 — two patches on a `Json<JsonPure>` column, which was TS2589:
      // 15.2K at its first measurement (2026-10-07). The update payload over
      // the column is most of it — a whole-document write in its place is
      // 10.5K — and the patch list ~4.7K.
      'a patch on an open document': 16_800,
    },
  },
  {
    // `lang` reach really runs: until B199 the registry's closure, every
    // model's adjacency, one index read per relation target since B74 (360K
    // before it); now a search from the queried model. B99:
    // 95.2K before column references — the hub's retargeting and the
    // reference kits, as in the untranslated first query. B199 — 54.0K
    // (2026-10-01): `LangLive` searches outward from the queried model and
    // stops at the first translated one, instead of the registry's closure.
    schema: { tables: 200, translated: 1 },
    ceilings: { 'first query': 59_500 },
  },
  {
    // B155 — a distinct 24-label enum on each of 100 tables: `ScalarsOption`
    // unwrapped every label through the whole `Unwrap` chain, 599K here
    // before `OpaqueKey` skipped enum columns; 96.9K after (2026-09-29);
    // 44.7K once it asked the tag directly (B199, 2026-10-01); 53.3K with
    // B271's custom test (2026-10-05), which `Extract`s over each model's
    // value union and so meets every label once — a per-column mapped type
    // avoids the labels but costs more on every schema; 55.2K with B260's
    // Tenant tag in the same `Extract` (2026-10-05).
    schema: { tables: 100, translated: 0, enums: 100 },
    ceilings: { 'createClient': 58_000 },
  },
];

/** Every gated step needs its predecessor for the difference (the first
 * step is measured from nothing); run them four at a time — the counts do
 * not care, only the (ungated) times would. */
async function gate(): Promise<boolean> {
  const before = (step: Step): Step | undefined =>
    STEPS[STEPS.indexOf(step) - 1];
  const jobs = GATES.flatMap(({ schema, ceilings, assignability }) =>
    [...Object.keys(ceilings), ...Object.keys(assignability ?? {})].flatMap(
      (step) =>
        [before(step as Step), step as Step]
          .filter((s): s is Step => s !== undefined)
          .map((s) => ({ schema, step: s })),
    )
  ).filter((job, i, all) =>
    all.findIndex((j) => j.schema === job.schema && j.step === job.step) === i
  );
  const counts = new Map<string, Count>();
  const id = (schema: Schema, step: Step) => `${describe(schema)}/${step}`;
  const queue = [...jobs];
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (let job = queue.shift(); job; job = queue.shift()) {
        counts.set(
          id(job.schema, job.step),
          await measure(job.schema, job.step),
        );
      }
    }),
  );
  const added = (schema: Schema, step: Step, of: keyof Count): number => {
    const previous = before(step);
    return counts.get(id(schema, step))![of] -
      (previous === undefined ? 0 : counts.get(id(schema, previous))![of]);
  };

  console.log('# cosmo type-cost report');
  console.log(
    `\nGenerated ${
      new Date().toISOString().slice(0, 10)
    }. What each step adds to a consumer's type-check: instantiations, and for the registry the assignability relations the checker answered. Regenerate with \`deno task bench:types\`.\n`,
  );
  console.log('| schema | step | measure | adds | ceiling | |');
  console.log('| --- | --- | --- | ---: | ---: | --- |');
  let ok = true;
  for (const { schema, ceilings, assignability } of GATES) {
    for (
      const [of, gated] of [
        ['instantiations', ceilings],
        ['assignability', assignability ?? {}],
      ] as const
    ) {
      for (const [step, ceiling] of Object.entries(gated)) {
        const adds = added(schema, step as Step, of);
        const over = adds > ceiling!;
        if (over) ok = false;
        console.log(
          `| ${describe(schema)} | ${step} | ${of} | ${k(adds)} | ${
            k(ceiling!)
          } | ${
            over
              ? '**over**'
              // A ceiling far above the count no longer guards anything.
              : adds < ceiling! * 0.7
              ? 'under — lower the ceiling'
              : 'ok'
          } |`,
        );
      }
    }
  }
  return ok;
}

/** One schema, every step, in order — the times mean something here. */
async function report(schema: Schema): Promise<void> {
  console.log(`\n${describe(schema)}\n`);
  console.log('| step | instantiations | this step | check |');
  console.log('| --- | ---: | ---: | ---: |');
  let last: Count | undefined;
  for (const step of STEPS) {
    const count = await measure(schema, step);
    console.log(
      `| ${step} | ${k(count.instantiations)} | ${
        last ? k(count.instantiations - last.instantiations) : '—'
      } | ${count.seconds.toFixed(2)} s |`,
    );
    last = count;
  }
}

const arg = (flag: string) =>
  Deno.args.find((a) => a.startsWith(`--${flag}=`))?.split('=')[1];

if (!import.meta.main) {
  // Imported for its fixture (bench/editor.ts): nothing runs.
} else if (arg('tables') === undefined) {
  if (!await gate()) {
    console.error('\ncosmo: a type-cost ceiling was crossed (bench/types.ts)');
    Deno.exit(1);
  }
} else {
  const schema = {
    tables: Number(arg('tables')),
    translated: Number(arg('translated') ?? 0),
    enums: Number(arg('enums') ?? 0),
  };
  const dir = arg('emit');
  if (dir === undefined) await report(schema);
  else await emit(dir, schema, (arg('step') ?? STEPS.at(-1)) as Step);
}
