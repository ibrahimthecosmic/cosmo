// The decode path (src/client/decode.ts) and the two cheaper tests in front
// of it (src/client/subscription.ts#payloadHash, src/client/share.ts).
//
// Claims measured:
//   - `specs/read-cache.md` "Entry contents" — "decode-per-consumer already
//     measured cheaper than clone-per-consumer (B27)". The "share" group is
//     that comparison, and the "carrier" group is why it comes out the way
//     it does. What the two decide is what a shared live refresh hands its
//     riders, and so what a read-cache entry holds.
//   - `specs/subscription-index.md` "Emit suppression" — "unchanged rows
//     cost one hash, not N decodes". The "suppress" group is the hash of a
//     raw wrapper row against what a member that is *not* suppressed pays:
//     the decode and the payload hash it then computes for its own emit.
//     Reading the decode alone as the whole of it is what made the claim
//     look shaky (B45); it is not.
//   - The "hash" groups are that hash against the serialize-then-fold it
//     replaced.
//   - The "read" group is what an awaited read pays after the driver: a
//     200-row decode and the resolver post-pass over it (B288 — the props
//     walked once per plan, and no post-pass walk when nothing resolves).
//
// The plans are real: each comes from compiling a corpus shape, so the row
// shapes are the ones the statements beside them actually return.
import { ctx, model, queryNamed, rng } from './util.ts';
import { compileFindMany } from '../src/client/compile.ts';
import {
  copyShared,
  decodeRow,
  type RowPlan,
  runCustoms,
} from '../src/client/decode.ts';
import { payloadHash } from '../src/client/subscription.ts';
import { canonical, hashCanonical } from '../src/client/share.ts';

type Rec = Record<string, unknown>;

// ---------------------- synthetic raw rows ----------------------

/** A raw row as the driver would hand it back for `plan`: every alias the
 * plan reads, jsonb relation payloads already parsed into objects and
 * arrays. Deterministic, so two runs decode identical bytes. */
function rawRow(plan: RowPlan, next: () => number, depth = 0): Rec {
  const raw: Rec = {};
  for (const propPlan of Object.values(plan.props)) {
    if (propPlan.kind === 'count') {
      for (const entry of propPlan.entries) raw[entry.alias] = '3';
      continue;
    }
    if (propPlan.kind === 'aggregate') {
      for (const relation of propPlan.relations) {
        for (const entry of relation.entries) raw[entry.alias] = '3';
      }
      continue;
    }
    if (propPlan.kind === 'row') {
      const nested = depth >= 2
        ? (propPlan.many ? [] : null)
        : propPlan.many
        ? Array.from({ length: 5 }, () => rawRow(propPlan.row, next, depth + 1))
        : rawRow(propPlan.row, next, depth + 1);
      raw[propPlan.alias] = nested;
      continue;
    }
    raw[propPlan.alias] = value(propPlan.alias, next);
  }
  return raw;
}

/** Plausible wire values by alias: the fixture's columns are ints, text,
 * bools, a bigint carried as text, a timestamp's text and a jsonb object. */
function value(alias: string, next: () => number): unknown {
  if (/id$/i.test(alias) || alias === 'age') {
    return Math.floor(next() * 100000);
  }
  if (alias === 'views') return String(Math.floor(next() * 1000000));
  if (alias === 'active' || alias === 'published') return next() < 0.5;
  if (alias === 'createdAt' || alias === 'deletedAt') {
    // Timestamps read as text (B146): the server's form, microseconds and all.
    const at = new Date(1757203200000 + Math.floor(next() * 1e9));
    return `${at.toISOString().slice(0, 23).replace('T', ' ')}${
      String(Math.floor(next() * 1000)).padStart(3, '0')
    }+00`;
  }
  if (alias === 'profile') return { theme: 'dark', locale: 'en', seen: 12 };
  if (alias === 'tags') return ['a', 'b', 'c'];
  return `value ${Math.floor(next() * 1000)}`;
}

function planFor(name: string): RowPlan {
  const { model: modelKey, query } = queryNamed(name);
  return compileFindMany(ctx(), model(modelKey), query).plan;
}

// ---------------------- decode, by shape ----------------------

const SHAPES = [
  'bare',
  'select',
  'where',
  'include-1',
  'include-2',
  'include-3',
];

for (const name of SHAPES) {
  const plan = planFor(name);
  const raw = rawRow(plan, rng());
  Deno.bench({
    name,
    group: 'decode',
    baseline: name === 'bare',
  }, () => {
    decodeRow(plan, raw);
  });
}

// ---------------------- a page, decoded and post-passed (B288) ----------
//
// The whole of what `findMany` runs over a 200-row result: `decodeRow` per
// row, then `runCustoms` once over the page. B288 found the two walking
// `Object.entries(plan.props)` once per row each, on plans with nothing to
// resolve; the props are now built once per plan and the post-pass returns
// before walking a plan that needs none.

for (const name of ['bare', 'include-2']) {
  const plan = planFor(name);
  const next = rng();
  const raws = Array.from({ length: 200 }, () => rawRow(plan, next));
  Deno.bench({
    name: `${name}, 200 rows`,
    group: 'read',
    baseline: name === 'bare',
  }, async () => {
    await runCustoms(plan, raws.map((raw) => decodeRow(plan, raw)));
  });
}

// ---------------------- copy-on-share (B27) ----------------------
//
// One shared live statement, N riders, each running its own finish over the
// leader's rows. Both sides decode once per rider — a rider's payload is its
// own. What B27 removed is the `structuredClone(raw)` each rider took first,
// so that nobody's finish could observe another's source. `copy: true` is
// the replacement: `decodeRow` duplicates exactly the object carriers the
// plan flagged `shared` (json, GeoJSON, undecoded scalar lists, native
// Date/bytes) and aliases nothing else.

// The variable is how many carriers a row flags: `copy` pays one
// `structuredClone` per flagged value per row, against the one whole-set
// clone it replaced. So the groups are labelled by the count the plan
// actually carries, not by the shape's name.

/** Values one row of `plan` copies under `copy: true`, nested levels
 * included — one `structuredClone` call each. */
function carriersPerRow(plan: RowPlan): number {
  let count = 0;
  for (const propPlan of Object.values(plan.props)) {
    if (propPlan.kind === 'value' && propPlan.shared === true) count++;
    else if (propPlan.kind === 'row') count += carriersPerRow(propPlan.row);
  }
  return count;
}

for (const shape of ['page', 'include-1']) {
  const plan = planFor(shape);
  const rows = Array.from({ length: 50 }, () => rawRow(plan, rng(1234)));
  const carriers = carriersPerRow(plan);
  for (const riders of [2, 8]) {
    const group = `share: ${carriers} carrier(s)/row, ${riders} riders`;
    Deno.bench({
      name: 'clone raw, then decode',
      group,
      baseline: true,
    }, () => {
      for (let r = 0; r < riders; r++) {
        // The leader read its own rows; every rider took a copy first.
        const source = r === 0 ? rows : structuredClone(rows);
        for (const raw of source) decodeRow(plan, raw);
      }
    });

    Deno.bench({ name: 'copy-on-share decode', group }, () => {
      for (let r = 0; r < riders; r++) {
        for (const raw of rows) decodeRow(plan, raw, true);
      }
    });
  }
}

// What one copy costs, by carrier kind: `structuredClone`, which
// `decodeValue` called until B42, against `copyShared`, which replaced it.
// This is the group that found the regression and now witnesses the fix — a
// carrier is copied once per row per rider, so the per-call overhead is the
// whole story.
const CARRIERS: [string, unknown][] = [
  ['Date', new Date(1757203200000)],
  ['json', { theme: 'dark', locale: 'en', seen: 12 }],
  ['json (nested)', { a: { b: [1, { c: 'x' }] }, n: null, s: 'text' }],
  ['scalar list', ['a', 'b', 'c']],
  ['bytea', new Uint8Array(32)],
];

for (const [name, value] of CARRIERS) {
  Deno.bench({
    name: 'structuredClone',
    group: `carrier: ${name}`,
    baseline: true,
  }, () => {
    structuredClone(value);
  });
  Deno.bench({ name: 'copyShared', group: `carrier: ${name}` }, () => {
    copyShared(value);
  });
}

// ---------------------- emit suppression ----------------------
//
// A refresh returns one wrapper row holding the whole payload. Before any
// member decodes it, the shared execution hashes it: identical to last
// time and every pure member skips. The pair below is that hash against
// the decodes it avoids.

const WRAPPER_PLAN = planFor('include-1');
const WRAPPER_ROWS = Array.from(
  { length: 50 },
  () => rawRow(WRAPPER_PLAN, rng(1234)),
);
const WRAPPER: Rec = { rows: WRAPPER_ROWS, count: 50, __snap: '1234:5678:' };

/** The decoded payload a member emits — what `emitData` hashes when the
 * raw hash did *not* suppress. Built once so the emit-path benchmark is
 * not measuring the decode twice. */
const DECODED = WRAPPER_ROWS.map((raw) => decodeRow(WRAPPER_PLAN, raw, true));

Deno.bench({
  name: 'hash the raw wrapper',
  group: 'suppress',
  baseline: true,
}, () => {
  payloadHash(WRAPPER);
});

// What a member that is *not* suppressed actually pays. The decode alone
// is the floor — reading it as the whole of it is what made the raw hash
// look expensive (B45). A member that emits also hashes its own payload,
// which the raw hash suppressed too.
for (const members of [1, 8]) {
  Deno.bench({
    name: `decode for ${members} member(s)`,
    group: 'suppress',
  }, () => {
    for (let m = 0; m < members; m++) {
      for (const raw of WRAPPER_ROWS) decodeRow(WRAPPER_PLAN, raw, true);
    }
  });
  Deno.bench({
    name: `decode + emit hash, ${members} member(s)`,
    group: 'suppress',
  }, () => {
    for (let m = 0; m < members; m++) {
      const rows = WRAPPER_ROWS.map((raw) =>
        decodeRow(WRAPPER_PLAN, raw, true)
      );
      payloadHash(rows);
    }
  });
}

// ---------------------- the hash itself ----------------------
//
// The hash used to serialize the value with `canonical` and fold the
// string. On a query value that is nothing; on a payload the string is the
// payload again, in characters. `hashCanonical` folds the same walk in
// place, and this group is what says the allocation was worth removing
// (B45) — and what would say so again if the walk ever grew one back.

/** The hash as it was: serialize, then fold the characters. */
function serializeThenFold(value: unknown): string | null {
  const text = canonical(value);
  if (text === undefined) return null;
  let a = 0x811c9dc5;
  let b = 0x050c5d1f;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    a = Math.imul(a ^ code, 0x01000193) >>> 0;
    b = Math.imul(b ^ code, 0x5bd1e995) >>> 0;
  }
  return `${a.toString(16)}:${b.toString(16)}`;
}

for (
  const [name, value] of [
    ['a 50-row wrapper', WRAPPER],
    ['its decoded payload', DECODED],
    ['one decoded row', DECODED[0]],
  ] as [string, unknown][]
) {
  Deno.bench({
    name: 'canonical + fold',
    group: `hash: ${name}`,
    baseline: true,
  }, () => {
    serializeThenFold(value);
  });
  Deno.bench({ name: 'fold in place (built)', group: `hash: ${name}` }, () => {
    hashCanonical(value);
  });
}
