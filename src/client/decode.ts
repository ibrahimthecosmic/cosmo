// Decode plans (specs/query-compilation.md "Decode"): top-level columns
// arrive through the driver's native parsers; nested rows ride jsonb, which
// flattens dates, bigints, decimals, bytes and ranges — the compiler pairs
// every projected value with a decoder for its transport, derived from the
// metadata decode families.
import type { ColumnMeta, DecodeFamily } from '../types/metadata.ts';
import { CosmoError } from './errors.ts';

export type Transport = 'native' | 'json';

/** null-safe single-value decoder; identity is spelled `undefined` so plans
 * stay cheap for the common untouched families. */
export type Decoder = (value: unknown) => unknown;

// ---------------------- range literals ----------------------

type RangeElement = (raw: string) => unknown;

/** `2026-01-01 00:00:00+00` → `2026-01-01T00:00:00+00:00`: JS Date.parse
 * needs the T separator and a full ±HH:MM offset, Postgres emits neither. */
function timestampText(raw: string): Date {
  return new Date(raw.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00'));
}

/** A `timestamp without time zone` value's text (`2024-01-01 00:00:00`, or
 * jsonb's `2024-01-01T00:00:00`) as the `Date` whose UTC wall clock it is —
 * the wall clock a write stores (specs/scalars.md "Naive timestamps").
 * ECMAScript would read a date-time without an offset as host-local time.
 * `infinity` and BC values stay an Invalid Date, as they always were. */
export function naiveTimestamp(raw: string): Date {
  return new Date(`${raw.replace(' ', 'T')}Z`);
}

/** Whether a column's type is `timestamp without time zone` (with or without
 * a precision), or an array of it. */
export function isNaiveTimestamp(pgType: string): boolean {
  return pgType.startsWith('timestamp') &&
    pgType.includes('without time zone');
}

const RANGE_ELEMENTS: Record<string, RangeElement> = {
  int4: (raw) => Number(raw),
  int8: (raw) => BigInt(raw),
  num: (raw) => raw,
  ts: naiveTimestamp,
  tstz: timestampText,
  date: (raw) => new Date(raw),
};

function rangeBound(
  raw: string,
  parse: RangeElement,
): unknown {
  if (raw === '') return null;
  const unquoted = raw.startsWith('"')
    ? raw.slice(1, -1).replaceAll('\\"', '"').replaceAll('""', '"')
    : raw;
  return parse(unquoted);
}

/** Parse a Postgres range literal (`[a,b)`, `empty`) into the RangeValue
 * carrier (specs/ranges.md). */
export function parseRange(flavor: string, text: string): unknown {
  if (text === 'empty') return { empty: true };
  const parse = RANGE_ELEMENTS[flavor];
  const inner = text.slice(1, -1);
  // Split at the one comma that separates the bounds. Postgres quotes
  // timestamp bounds; the six built-in flavors never contain a quote or
  // backslash inside a bound, so scanning to the closing quote is enough.
  const split = inner.startsWith('"')
    ? inner.indexOf('"', 1) + 1 // the comma right after the closing quote
    : inner.indexOf(',');
  return {
    lower: rangeBound(inner.slice(0, split), parse),
    upper: rangeBound(inner.slice(split + 1), parse),
    bounds: text[0] + text[text.length - 1],
  };
}

// ---------------------- family decoders ----------------------

function base64Bytes(value: string): Uint8Array {
  return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
}

export function nullSafe(decode: (value: unknown) => unknown): Decoder {
  return (value) => value === null ? null : decode(value);
}

export function listDecoder(
  inner: Decoder | undefined,
): Decoder | undefined {
  if (inner === undefined) return undefined;
  return nullSafe((value) => (value as unknown[]).map(inner));
}

/** The `number` family's guard. The artifact says int2/int4/float4/float8,
 * so both transports hand back a JS number; a string means the column's type
 * moved under the running client — `int4 → int8` is the common one, and the
 * driver's int8 form is a string, which would silently reach the caller as
 * `"41"` where the type layer promised `41` (specs/metadata.md "Drift
 * defense"). A string that is an exactly representable integer is taken (the
 * migration's values still fit); anything else — a value past 2^53, a
 * fractional string, a type that is neither — names the drift instead of
 * guessing. */
//
// A float column (`float`) also takes the three strings `to_jsonb` renders
// its non-finite values as (B141): `'NaN'` is a legal `double precision`,
// and an include or a live query over one row holding it failed with this
// drift advice. An integer column never produces them, so the guard keeps
// its meaning there.
export function numberDecoder(label: string, float = false): Decoder {
  return nullSafe((value) => {
    if (typeof value === 'number') return value;
    if (typeof value === 'string') {
      const parsed = Number(value);
      if (Number.isSafeInteger(parsed)) return parsed;
      if (float && NON_FINITE.has(value)) return parsed;
    }
    throw driftError(label, 'a number', value);
  });
}

const NON_FINITE: ReadonlySet<string> = new Set([
  'NaN',
  'Infinity',
  '-Infinity',
]);

/** Whether a column's type is a float (or a list of one), whose non-finite
 * values ride JSON as strings. */
export function isFloat(pgType: string): boolean {
  return /^(?:real|double precision)(?:\[\])?$/.test(pgType);
}

/** A decoder's refusal of what arrived. `undefined` is no value at all,
 * which no type change produces: the row lacks the column, as when a
 * transaction-mode pooler without prepared-statement support hands a
 * statement's result to another statement's description (B143). */
export function driftError(
  label: string,
  carrier: string,
  value: unknown,
): CosmoError {
  if (value === undefined) {
    return new CosmoError(
      `cosmo: ${label} decodes as ${carrier}, but the database sent no value for this column — a connection shared by a pooler that does not keep prepared statements? (docs/deployment.md)`,
    );
  }
  return new CosmoError(
    `cosmo: ${label} decodes as ${carrier}, but the database sent ${
      describeValue(value)
    } — the column's type changed under this client; re-run \`cosmo pull\` + \`cosmo generate\``,
  );
}

/** What arrived, for a decode error: the type, and a short form of the value
 * when printing it helps (a string is the int8 case). */
function describeValue(value: unknown): string {
  return typeof value === 'string'
    ? `the string ${JSON.stringify(value.slice(0, 40))}`
    : `a ${typeof value}`;
}

/** The plain `decode` families, as `DecodeFamily` spells them
 * (src/types/metadata.ts). The three parameterized ones are prefixes:
 * `enum:` resolves against the artifact's `enums` (schema.ts owns that),
 * `range:` against `RANGE_ELEMENTS`, and `scalarList:` nests another
 * family. */
const FAMILIES: ReadonlySet<string> = new Set([
  'number',
  'bigint',
  'string',
  'boolean',
  'date',
  'json',
  'bytes',
  'interval',
  'time',
  'uuid',
  'decimal',
  'geometry',
  'geography',
  'tsvector',
  'opaque',
  'vector',
]);

/** Whether the artifact's `decode` is one this runtime knows. A family it
 * does not is not a decode error: `decoderFor`'s default arm hands the wire
 * value through untouched, so a misspelling — or an artifact written for a
 * later library — decoded every value of that column as text and said
 * nothing (backlog B70). `Object.hasOwn`, because the flavors are a plain
 * object and `range:toString` is not a range (backlog B50). */
export function isDecodeFamily(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  if (value.startsWith('scalarList:')) {
    return isDecodeFamily(value.slice('scalarList:'.length));
  }
  if (value.startsWith('range:')) {
    return Object.hasOwn(RANGE_ELEMENTS, value.slice('range:'.length));
  }
  return FAMILIES.has(value) || value.startsWith('enum:');
}

/** Decoder for one column value on the given transport, or undefined when
 * the transported value is already the carrier. `label` names the column in
 * a decode error (`model.prop`, with the type the artifact recorded). */
export function decoderFor(
  family: DecodeFamily,
  transport: Transport,
  label: string,
  float = false,
): Decoder | undefined {
  if (family.startsWith('scalarList:')) {
    return listDecoder(
      decoderFor(
        family.slice('scalarList:'.length) as DecodeFamily,
        transport,
        label,
        float,
      ),
    );
  }
  if (family.startsWith('range:')) {
    const flavor = family.slice('range:'.length);
    return nullSafe((value) => parseRange(flavor, value as string));
  }
  switch (family) {
    case 'number':
      return numberDecoder(label, float);
    case 'bigint':
      return nullSafe((value) => BigInt(value as string));
    case 'date':
      // The driver already parses native dates; only JSON-transported ISO
      // strings need rehydration.
      return transport === 'json'
        ? nullSafe((value) => new Date(value as string))
        : undefined;
    case 'bytes':
      // bytea rides JSON as base64 (the projection encodes it); natively the
      // driver hands back a Uint8Array already.
      return transport === 'json' ? nullSafe(base64Bytes as never) : undefined;
    case 'vector':
      // Projected as text (`[1,2,3]`) on both transports
      // (specs/extensible-scalars.md).
      return nullSafe((value) => JSON.parse(value as string));
    default:
      // string/boolean/json/uuid/decimal/interval/time/enum:* are carried
      // faithfully on both transports; geometry/geography project as
      // GeoJSON jsonb on both, so they arrive parsed; opaque is text unless
      // a codec applies (compile.ts valueDecoder owns the lookup).
      return undefined;
  }
}

// ---------------------- result plans ----------------------

/** How one result property decodes. `value`: a projected column under
 * `alias`; `row`: a relation lateral's jsonb (object per row, or array via
 * jsonb_agg); `count`: the `_count` pseudo-field assembled from per-relation
 * scalar aliases; `aggregate`: one relation-aggregate block (`_avg`, …),
 * relation → column → value (specs/relation-aggregates.md "Projection"). */
export type PropPlan =
  | {
    kind: 'value';
    alias: string;
    decode: Decoder | undefined;
    /** The transported value is an object the plan hands through by
     * reference (json, GeoJSON, an undecoded scalar list, a native Date or
     * bytes): a decode that must not alias its source copies it. Absent on
     * primitive carriers and on decoded values, which are fresh anyway. */
    shared?: true;
  }
  | { kind: 'row'; alias: string; row: RowPlan; many: boolean }
  | {
    kind: 'count';
    alias?: never;
    entries: { name: string; alias: string }[];
  }
  | {
    kind: 'aggregate';
    alias?: never;
    relations: {
      name: string;
      entries: { name: string; alias: string; decode: Decoder | undefined }[];
    }[];
  };

/** Custom app-resolver execution at one row level
 * (specs/custom-columns.md): one batched call per query, rows built from the
 * PK + deps fields already decoded into the row (public or internal props),
 * values merged positionally. */
export interface CustomExec {
  prop: string;
  args: unknown;
  resolve(rows: unknown[], args: unknown): Promise<unknown[]> | unknown[];
  /** resolver-row field name ← decoded-row property to read it from. */
  fields: { name: string; from: string }[];
}

export interface RowPlan {
  props: Record<string, PropPlan>;
  /** Polymorphic arms (specs/polymorphic-relations.md): each arm's object
   * carries a `__arm` key naming its plan here; monomorphic rows have none. */
  arms?: Record<string, RowPlan>;
  customs: CustomExec[];
  /** Internal (dep/PK/join-key) props to strip after resolvers ran. */
  internals: string[];
  /** Live membership key sources at this level
   * (specs/subscription-membership.md): where the join keys of each hop
   * leaving this level ride in the raw rows. Set by live compiles only. */
  membership?: KeySource[];
}

/** One membership conjunct's key source (specs/subscription-membership.md
 * "Key extraction"): the raw-row alias whose values, normalized against
 * `column`, become the equality keys registered on `table`. */
export interface KeySource {
  /** Registered table (`schema.table`). */
  table: string;
  /** The conjunct's column on that table — keys normalize against it. */
  column: ColumnMeta;
  /** Alias in this level's raw rows holding the key value(s). */
  alias: string;
  /** The alias holds a jsonb array of values (a through hop's far set). */
  list: boolean;
  /** Polymorphic hop: only rows whose discriminator alias holds one of
   * these values feed this arm's table. */
  arm?: { alias: string; values: readonly string[] };
  /** Include path for diagnostics (`Articles.Comments`, `$i18n`). */
  path: string;
}

/** Duplicate one shared carrier, so a rider of a shared refresh never aliases
 * another's values (specs/subscription-index.md "Execution flow").
 *
 * `structuredClone` would do it in a single call, and did until the benchmark
 * suite weighed it: its fixed per-call cost is microseconds where the copy
 * itself is tens of nanoseconds, and `decodeRow` pays that once per carrier
 * per row — which made copy-on-share slower than the whole-row clone it
 * replaced (`bench/decode_bench.ts`, groups `share` and `carrier`).
 *
 * The carriers are exactly the families `compile.ts#objectCarried` flags, so
 * the cases below are closed: `json`/`geometry`/`geography` (objects and
 * arrays of pure JSON — the driver builds them with `JSON.parse`), `date`,
 * `bytes`, and `scalarList:` of any of those. Everything else the driver
 * hands back undecoded is a string, a number or a boolean — immutable, and
 * shared as it is. */
export function copyShared(value: unknown): unknown {
  if (value instanceof Date) return new Date(value.getTime());
  // bytea arrives as a Uint8Array, and on Node that is a `Buffer` — whose own
  // `slice` returns a *view*, not a copy. The base constructor copies either.
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (Array.isArray(value)) return value.map(copyShared);
  if (value === null || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const key in value as Record<string, unknown>) {
    out[key] = copyShared((value as Record<string, unknown>)[key]);
  }
  return out;
}

/** One projected value: decoded when its transport needs it, copied when
 * the plan hands it through and the caller must not alias the source. */
function decodeValue(
  plan: Extract<PropPlan, { kind: 'value' }>,
  value: unknown,
  copy: boolean,
): unknown {
  if (plan.decode !== undefined) return plan.decode(value);
  return copy && plan.shared === true && value !== null
    ? copyShared(value)
    : value;
}

/** One relation-aggregate block: relation → column → decoded value. `read`
 * finds a cell — by its own alias in a native row, under its relation in a
 * JSON level's object. */
function aggregates(
  plan: Extract<PropPlan, { kind: 'aggregate' }>,
  read: (relation: string, alias: string) => unknown,
): Record<string, Record<string, unknown>> {
  const block: Record<string, Record<string, unknown>> = {};
  for (const relation of plan.relations) {
    const values: Record<string, unknown> = {};
    for (const entry of relation.entries) {
      const value = read(relation.name, entry.alias);
      values[entry.name] = entry.decode === undefined
        ? value
        : entry.decode(value);
    }
    block[relation.name] = values;
  }
  return block;
}

function decodeJsonValue(
  plan: PropPlan,
  value: unknown,
  copy: boolean,
): unknown {
  if (plan.kind === 'value') return decodeValue(plan, value, copy);
  if (plan.kind === 'row') {
    if (plan.many) {
      return (value as unknown[]).map((entry) =>
        decodeJsonRow(plan.row, entry as Record<string, unknown>, copy)
      );
    }
    return value === null
      ? null
      : decodeJsonRow(plan.row, value as Record<string, unknown>, copy);
  }
  const source = value as Record<string, unknown>;
  if (plan.kind === 'aggregate') {
    return aggregates(
      plan,
      (relation, alias) => (source[relation] as Record<string, unknown>)[alias],
    );
  }
  // kind === 'count': nested _count rides a pre-built jsonb object of
  // bigint counts, which jsonb carries as exact numbers.
  const counts: Record<string, number> = {};
  for (const entry of plan.entries) {
    counts[entry.name] = Number(source[entry.alias]);
  }
  return counts;
}

function decodeJsonRow(
  plan: RowPlan,
  source: Record<string, unknown>,
  copy: boolean,
): Record<string, unknown> {
  const active = plan.arms === undefined
    ? plan
    : plan.arms[source['__arm'] as string];
  const row: Record<string, unknown> = {};
  for (const [prop, propPlan] of Object.entries(active.props)) {
    row[prop] = decodeJsonValue(propPlan, source[prop], copy);
  }
  if (plan.arms !== undefined) row['__arm'] = source['__arm'];
  return row;
}

/** Decode one driver row into the result shape (custom resolvers not yet
 * applied — see runCustoms). Top-level values are native; every `row` plan's
 * subtree is JSON transport. Never mutates `source`; the decoded graph is
 * fresh except for the object carriers a plan hands through (`shared`),
 * which `copy` duplicates — what lets several live subscriptions decode one
 * statement's rows without cloning them first (specs/subscription-index.md
 * "Execution flow"). */
export function decodeRow(
  plan: RowPlan,
  source: Record<string, unknown>,
  copy = false,
): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  for (const [prop, propPlan] of Object.entries(plan.props)) {
    if (propPlan.kind === 'value') {
      row[prop] = decodeValue(propPlan, source[propPlan.alias], copy);
    } else if (propPlan.kind === 'row') {
      row[prop] = decodeJsonValue(propPlan, source[propPlan.alias], copy);
    } else if (propPlan.kind === 'aggregate') {
      row[prop] = aggregates(propPlan, (_, alias) => source[alias]);
    } else {
      const counts: Record<string, number> = {};
      for (const entry of propPlan.entries) {
        counts[entry.name] = Number(source[entry.alias]);
      }
      row[prop] = counts;
    }
  }
  return row;
}

// ---------------------- custom resolvers ----------------------

/** Whether any level of the plan tree runs an app resolver — then a result
 * is not a pure function of its raw rows (specs/subscription-index.md "Emit
 * suppression"). */
export function hasCustoms(plan: RowPlan): boolean {
  if (plan.customs.length > 0) return true;
  for (const arm of Object.values(plan.arms ?? {})) {
    if (hasCustoms(arm)) return true;
  }
  for (const propPlan of Object.values(plan.props)) {
    if (propPlan.kind === 'row' && hasCustoms(propPlan.row)) return true;
  }
  return false;
}

function planFor(plan: RowPlan, row: Record<string, unknown>): RowPlan {
  return plan.arms === undefined ? plan : plan.arms[row['__arm'] as string];
}

/** Run every app resolver in the plan tree: children first, one batched call
 * per (relation level × custom column), values merged positionally
 * (specs/custom-columns.md execution contract). Internal dep/PK props are
 * stripped afterwards. */
export async function runCustoms(
  plan: RowPlan,
  rows: Record<string, unknown>[],
): Promise<void> {
  const nested = new Map<RowPlan, Record<string, unknown>[]>();
  for (const row of rows) {
    for (const [prop, propPlan] of Object.entries(planFor(plan, row).props)) {
      if (propPlan.kind !== 'row') continue;
      const value = row[prop];
      if (value === null) continue;
      const group = nested.get(propPlan.row) ?? [];
      if (propPlan.many) group.push(...(value as Record<string, unknown>[]));
      else group.push(value as Record<string, unknown>);
      nested.set(propPlan.row, group);
    }
  }
  for (const [subPlan, subRows] of nested) await runCustoms(subPlan, subRows);

  for (const custom of plan.customs) {
    const resolverRows = rows.map((row) =>
      Object.fromEntries(
        custom.fields.map((field) => [field.name, row[field.from]]),
      )
    );
    const values = await custom.resolve(resolverRows, custom.args);
    if (values.length !== rows.length) {
      throw new CosmoError(
        `cosmo: custom resolver for '${custom.prop}' returned ${values.length} values for ${rows.length} rows`,
      );
    }
    rows.forEach((row, index) => row[custom.prop] = values[index]);
  }
  for (const row of rows) {
    const active = planFor(plan, row);
    for (const internal of active.internals) delete row[internal];
    if (plan.arms !== undefined) delete row['__arm'];
  }
}
