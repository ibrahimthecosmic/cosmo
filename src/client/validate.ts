// Payload validation (specs/validators.md): the metadata artifact read as
// runtime checks over the values `create` and `update` accept. The type layer
// rejects a payload a developer wrote; this rejects one that arrived — a JSON
// body, a form post, a queue message. Every validator is a Standard Schema v1
// schema, so it also drops into anything that speaks that interface.
//
// No connection, no client, no codegen: the artifact carries every fact these
// checks need (pgType, nullable, auto, generated, enum members, dims, SRIDs),
// and a validator walks it per call. The per-model key plan is the only thing
// worth computing once, and it is memoized.
import type {
  ColumnMeta,
  CosmoMetadata,
  DecodeFamily,
  ModelMeta,
  RelationMeta,
} from '../types/metadata.ts';
import type { ModelsCombined } from '../types/client.ts';
import type {
  ParseResult,
  ValidationCode,
  ValidationIssue,
  Validator,
  ValidatorOptions,
  Validators,
} from '../types/validators.ts';
import { CosmoError, ValidationError } from './errors.ts';
import { isOpObject } from './payload.ts';

type Rec = Record<string, unknown>;
type Verb = 'create' | 'update';
type Path = (string | number)[];

/** What one model's payloads may carry, derived once from its `ModelMeta`. */
interface Plan {
  key: string;
  /** Writable columns by property name. */
  columns: Map<string, ColumnMeta>;
  /** Columns that exist but no payload may write (generated, custom,
   * tsvector, deletedAt, updatedAt, version) — named separately so the issue
   * can say why rather than "unknown key". */
  owned: Set<string>;
  /** Create-required properties: not nullable, not DB-supplied, not a
   * belongs-to FK (a relation can wire those up instead). */
  required: string[];
  relations: Map<string, RelationMeta>;
  /** Unique groups a `connect.where` may name, primary key included. */
  uniques: (readonly string[])[];
}

interface Ctx {
  models: Readonly<Record<string, ModelMeta>>;
  enums: CosmoMetadata['enums'];
  coerce: boolean;
  strip: boolean;
  plans: Map<string, Plan>;
}

export function createValidators<M extends ModelsCombined>(
  metadata: CosmoMetadata,
  options: ValidatorOptions = {},
): Validators<M> {
  // The envelope check `createClient` makes, for the same reason: a stale
  // artifact is a wrong answer, not a missing one.
  if (metadata?.version !== 1) {
    throw new CosmoError(
      `cosmo: unsupported metadata version ${
        JSON.stringify(metadata?.version)
      } — re-run \`cosmo generate\` with this library version`,
    );
  }
  const ctx: Ctx = {
    models: metadata.models,
    enums: metadata.enums,
    coerce: options.coerce ?? true,
    strip: options.unknownKeys === 'strip',
    plans: new Map(),
  };
  const out: Record<string, unknown> = {};
  for (const [key, model] of Object.entries(metadata.models)) {
    // Views have no writable payloads and get no entry (the type drops the
    // key too — specs/validators.md "Surface").
    if (model.kind === 'view' || model.kind === 'materializedView') continue;
    out[key] = {
      create: makeValidator(ctx, key, 'create'),
      update: makeValidator(ctx, key, 'update'),
    };
  }
  return out as Validators<M>;
}

function makeValidator<T>(ctx: Ctx, key: string, verb: Verb): Validator<T> {
  const run = (value: unknown): ParseResult<T> => {
    const issues: ValidationIssue[] = [];
    const parsed = validatePayload(ctx, key, verb, value, [], issues);
    return issues.length > 0
      ? { ok: false, issues }
      : { ok: true, value: parsed as T };
  };
  return {
    '~standard': {
      version: 1,
      vendor: 'cosmo',
      validate: (value: unknown) => {
        const result = run(value);
        return result.ok ? { value: result.value } : { issues: result.issues };
      },
    },
    parse: (value: unknown) => {
      const result = run(value);
      if (!result.ok) throw new ValidationError(key, verb, result.issues);
      return result.value;
    },
    safeParse: run,
  };
}

// ---------------------- issues ----------------------

function push(
  issues: ValidationIssue[],
  path: Path,
  code: ValidationCode,
  message: string,
): undefined {
  issues.push({ code, path: [...path], message: `cosmo: ${message}` });
  return undefined;
}

/** Where an issue happened, for a message: `post.create at author.email`. */
function where(plan: Plan, verb: Verb, path: Path): string {
  const at = path.length === 0 ? '' : ` at ${path.join('.')}`;
  return `${plan.key}.${verb}${at}`;
}

// ---------------------- the plan ----------------------

function planFor(ctx: Ctx, key: string): Plan {
  const cached = ctx.plans.get(key);
  if (cached !== undefined) return cached;
  const model = ctx.models[key];
  if (model === undefined) {
    throw new CosmoError(
      `cosmo: no model '${key}' in the metadata artifact`,
    );
  }
  const fkeys = new Set<string>();
  for (const relation of Object.values(model.relations)) {
    if (relation.kind !== 'belongsTo') continue;
    for (const [local] of relation.pairs) fkeys.add(local);
  }
  const columns = new Map<string, ColumnMeta>();
  const owned = new Set<string>();
  for (const [prop, column] of Object.entries(model.columns)) {
    const ours = column.generated ||
      column.custom !== undefined ||
      column.decode === 'tsvector' ||
      prop === model.deletedAt ||
      prop === model.updatedAt ||
      prop === model.version;
    if (ours) owned.add(prop);
    else columns.set(prop, column);
  }
  const required: string[] = [];
  for (const [prop, column] of columns) {
    if (!column.nullable && !column.auto && !fkeys.has(prop)) {
      required.push(prop);
    }
  }
  const seen = new Set<string>();
  const uniques: (readonly string[])[] = [];
  for (
    const group of [
      ...(model.primaryKey.length > 0 ? [model.primaryKey] : []),
      ...Object.values(model.uniques),
    ]
  ) {
    const id = JSON.stringify([...group].sort());
    if (seen.has(id)) continue;
    seen.add(id);
    uniques.push(group);
  }
  const plan: Plan = {
    key,
    columns,
    owned,
    required,
    relations: new Map(Object.entries(model.relations)),
    uniques,
  };
  ctx.plans.set(key, plan);
  return plan;
}

// ---------------------- payloads ----------------------

function isPlainObject(value: unknown): value is Rec {
  return typeof value === 'object' && value !== null &&
    !Array.isArray(value) && !(value instanceof Date) &&
    !(value instanceof Uint8Array);
}

/** One create/update payload for `modelKey`. Returns the parsed (coerced)
 * payload; issues collect rather than throw, because a form wants all of
 * them. `supplied` names the columns the surrounding mutation chain fills in
 * — a nested child's FK back to its parent, a join row's two FKs — which are
 * therefore not required of the caller. */
function validatePayload(
  ctx: Ctx,
  modelKey: string,
  verb: Verb,
  value: unknown,
  path: Path,
  issues: ValidationIssue[],
  supplied?: readonly string[],
): unknown {
  const plan = planFor(ctx, modelKey);
  if (!isPlainObject(value)) {
    return push(
      issues,
      path,
      'type',
      `${where(plan, verb, path)}: expected an object, got ${typeName(value)}`,
    );
  }
  const out: Rec = {};
  for (const [key, raw] of Object.entries(value)) {
    // An explicit `undefined` is how an optional key is spelled absent.
    if (raw === undefined) continue;
    const column = plan.columns.get(key);
    if (column !== undefined) {
      out[key] = checkColumn(ctx, plan, verb, column, raw, [
        ...path,
        key,
      ], issues);
      continue;
    }
    const relation = plan.relations.get(key);
    if (relation !== undefined) {
      out[key] = checkRelation(ctx, plan, verb, key, relation, raw, [
        ...path,
        key,
      ], issues);
      continue;
    }
    if (ctx.strip) continue;
    push(
      issues,
      [...path, key],
      'unknown',
      plan.owned.has(key)
        ? `${
          where(plan, verb, path)
        }: '${key}' is written by cosmo, not by a payload`
        : `${where(plan, verb, path)}: unknown key '${key}'`,
    );
  }
  if (verb === 'create') {
    for (const key of plan.required) {
      if (supplied?.includes(key) === true) continue;
      if (value[key] === undefined) {
        push(
          issues,
          [...path, key],
          'required',
          `${where(plan, verb, path)}: '${key}' is required`,
        );
      }
    }
  }
  return out;
}

function typeName(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  if (value instanceof Date) return 'a Date';
  if (value instanceof Uint8Array) return 'a Uint8Array';
  return `a ${typeof value}`;
}

/** One column's value: an op object on update (the compiler's own
 * discriminant), else a replacement value. */
function checkColumn(
  ctx: Ctx,
  plan: Plan,
  verb: Verb,
  column: ColumnMeta,
  value: unknown,
  path: Path,
  issues: ValidationIssue[],
): unknown {
  if (verb === 'update' && isOpObject(column, value)) {
    return checkOps(ctx, plan, column, value as Rec, path, issues);
  }
  return checkValue(ctx, plan, column, value, path, issues);
}

// ---------------------- values, per decode family ----------------------

/** Strip a `(typmod)`: `numeric(12,2)` → `numeric`. */
function baseName(pgType: string): string {
  return pgType.replace(/\((?:[^()]*)\)/, '').trim();
}

/** The `(typmod)` numbers, if any: `numeric(12,2)` → [12, 2]. */
function typmod(pgType: string): number[] {
  const found = /\(([^)]*)\)/.exec(pgType);
  return found === null
    ? []
    : found[1].split(',').map((part) => Number(part.trim()));
}

const INT_RANGE: Record<string, readonly [number, number]> = {
  smallint: [-32768, 32767],
  integer: [-2147483648, 2147483647],
};
const INT8_MIN = -(2n ** 63n);
const INT8_MAX = 2n ** 63n - 1n;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NUMERIC = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;
const INTEGER_TEXT = /^[+-]?\d+$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const HEX_BYTES = /^\\x([0-9a-fA-F]{2})*$/;
const RANGE_BOUNDS = new Set(['[)', '[]', '(]', '()']);
const GEOJSON_TYPES = new Set([
  'Point',
  'LineString',
  'Polygon',
  'MultiPoint',
  'MultiLineString',
  'MultiPolygon',
  'GeometryCollection',
]);

/** The element family of a `range:<kind>` bound. */
const RANGE_ELEMENT: Record<string, DecodeFamily> = {
  int4: 'number',
  int8: 'bigint',
  num: 'decimal',
  ts: 'date',
  tstz: 'date',
  date: 'date',
};

const RANGE_ELEMENT_PGTYPE: Record<string, string> = {
  int4: 'integer',
  int8: 'bigint',
  num: 'numeric',
  ts: 'timestamp without time zone',
  tstz: 'timestamp with time zone',
  date: 'date',
};

/** A synthetic column for a nested element (an array element, a range bound):
 * the element's family and type, nullable — Postgres allows NULL elements and
 * infinite bounds. */
function elementColumn(
  column: ColumnMeta,
  decode: DecodeFamily,
  pgType: string,
): ColumnMeta {
  return {
    column: column.column,
    pgType,
    decode,
    nullable: true,
    auto: false,
    generated: false,
  };
}

function checkValue(
  ctx: Ctx,
  plan: Plan,
  column: ColumnMeta,
  value: unknown,
  path: Path,
  issues: ValidationIssue[],
): unknown {
  const at = `${plan.key}.${column.column}`;
  if (value === null) {
    return column.nullable ? null : push(
      issues,
      path,
      'null',
      `${at} is not nullable`,
    );
  }
  const family = column.decode;
  if (family.startsWith('enum:')) {
    return checkEnum(
      ctx,
      plan,
      column,
      family.slice(5),
      value,
      path,
      issues,
      at,
    );
  }
  if (family.startsWith('range:')) {
    return checkRange(ctx, plan, column, family.slice(6), value, path, issues);
  }
  if (family.startsWith('scalarList:')) {
    return checkList(ctx, plan, column, family.slice(11), value, path, issues);
  }
  switch (family) {
    case 'number':
      return checkNumber(ctx, column, value, path, issues, at);
    case 'bigint':
      return checkBigint(ctx, value, path, issues, at);
    case 'decimal':
      return checkDecimal(ctx, column, value, path, issues, at);
    case 'string':
      return checkString(column, value, path, issues, at);
    case 'boolean':
      return checkBoolean(ctx, value, path, issues, at);
    case 'date':
      return checkDate(ctx, value, path, issues, at);
    case 'uuid':
      return typeof value !== 'string'
        ? push(
          issues,
          path,
          'type',
          `${at} expects a string, got ${typeName(value)}`,
        )
        : UUID.test(value)
        ? value
        : push(issues, path, 'format', `${at} expects a UUID`);
    case 'bytes':
      return checkBytes(ctx, value, path, issues, at);
    case 'interval':
    case 'time':
      return typeof value !== 'string'
        ? push(
          issues,
          path,
          'type',
          `${at} expects a string, got ${typeName(value)}`,
        )
        : value.trim() === ''
        ? push(issues, path, 'format', `${at} expects a non-empty ${family}`)
        : value;
    case 'json':
      return checkJson(value, path, issues, at, new Set());
    case 'geometry':
    case 'geography':
      return checkGeo(value, path, issues, at);
    case 'vector':
      return checkVector(ctx, column, value, path, issues, at);
    // An Opaque column's value belongs to its codec
    // (specs/extensible-scalars.md): cosmo does not know its shape, so it
    // does not judge it.
    case 'opaque':
      return value;
    // tsvector columns never reach a payload — the plan files them under
    // `owned`, so the key is reported as unknown before this point.
    // deno-coverage-ignore-start -- unreachable: not a writable family
    default:
      return value;
      // deno-coverage-ignore-stop
  }
}

function checkNumber(
  ctx: Ctx,
  column: ColumnMeta,
  value: unknown,
  path: Path,
  issues: ValidationIssue[],
  at: string,
): unknown {
  let number = value;
  if (ctx.coerce && typeof number === 'string') {
    if (number.trim() === '' || !NUMERIC.test(number.trim())) {
      return push(issues, path, 'format', `${at} expects a number`);
    }
    number = Number(number);
  }
  if (typeof number !== 'number') {
    return push(
      issues,
      path,
      'type',
      `${at} expects a number, got ${typeName(value)}`,
    );
  }
  if (!Number.isFinite(number)) {
    return push(issues, path, 'range', `${at} expects a finite number`);
  }
  const base = baseName(column.pgType);
  const range = INT_RANGE[base];
  if (range !== undefined) {
    if (!Number.isInteger(number)) {
      return push(issues, path, 'type', `${at} expects an integer`);
    }
    if (number < range[0] || number > range[1]) {
      return push(
        issues,
        path,
        'range',
        `${at} is ${base}: ${number} is outside ${range[0]}…${range[1]}`,
      );
    }
  }
  return number;
}

function checkBigint(
  ctx: Ctx,
  value: unknown,
  path: Path,
  issues: ValidationIssue[],
  at: string,
): unknown {
  let big = value;
  if (ctx.coerce && typeof big === 'number') {
    if (!Number.isInteger(big)) {
      return push(issues, path, 'type', `${at} expects an integer`);
    }
    big = BigInt(big);
  } else if (ctx.coerce && typeof big === 'string') {
    if (!INTEGER_TEXT.test(big.trim())) {
      return push(issues, path, 'format', `${at} expects an integer`);
    }
    big = BigInt(big.trim());
  }
  if (typeof big !== 'bigint') {
    return push(
      issues,
      path,
      'type',
      `${at} expects a bigint, got ${typeName(value)}`,
    );
  }
  if (big < INT8_MIN || big > INT8_MAX) {
    return push(
      issues,
      path,
      'range',
      `${at} is bigint: ${big} is out of range`,
    );
  }
  return big;
}

function checkDecimal(
  ctx: Ctx,
  column: ColumnMeta,
  value: unknown,
  path: Path,
  issues: ValidationIssue[],
  at: string,
): unknown {
  let text = value;
  if (ctx.coerce && typeof text === 'bigint') text = text.toString();
  if (ctx.coerce && typeof text === 'number') {
    if (!Number.isFinite(text)) {
      return push(issues, path, 'range', `${at} expects a finite number`);
    }
    const [, scale] = typmod(column.pgType);
    text = scale === undefined ? String(text) : text.toFixed(scale);
  }
  if (typeof text !== 'string') {
    return push(
      issues,
      path,
      'type',
      `${at} expects a decimal string, got ${typeName(value)}`,
    );
  }
  if (!NUMERIC.test(text.trim())) {
    return push(issues, path, 'format', `${at} expects a numeric literal`);
  }
  const [precision, scale] = typmod(column.pgType);
  if (precision !== undefined && !text.includes('e') && !text.includes('E')) {
    // Postgres rounds excess scale but rejects excess precision, so only the
    // digits left of the point are an error here.
    const digits = text.trim().replace(/^[+-]/, '').split('.')[0]
      .replace(/^0+(?=\d)/, '');
    const allowed = precision - (scale ?? 0);
    if (digits.length > allowed && digits !== '0') {
      return push(
        issues,
        path,
        'range',
        `${at} is numeric(${precision}${
          scale === undefined ? '' : `,${scale}`
        }): ${digits.length} digits before the point exceeds ${allowed}`,
      );
    }
  }
  return text;
}

function checkString(
  column: ColumnMeta,
  value: unknown,
  path: Path,
  issues: ValidationIssue[],
  at: string,
): unknown {
  if (typeof value !== 'string') {
    return push(
      issues,
      path,
      'type',
      `${at} expects a string, got ${typeName(value)}`,
    );
  }
  const [limit] = typmod(column.pgType);
  // Characters, the way Postgres counts them.
  if (limit !== undefined && [...value].length > limit) {
    return push(
      issues,
      path,
      'length',
      `${at} holds at most ${limit} characters, got ${[...value].length}`,
    );
  }
  return value;
}

const TRUE_TEXT = new Set(['true', '1']);
const FALSE_TEXT = new Set(['false', '0']);

function checkBoolean(
  ctx: Ctx,
  value: unknown,
  path: Path,
  issues: ValidationIssue[],
  at: string,
): unknown {
  if (typeof value === 'boolean') return value;
  if (ctx.coerce) {
    if (typeof value === 'string') {
      const text = value.trim().toLowerCase();
      if (TRUE_TEXT.has(text)) return true;
      if (FALSE_TEXT.has(text)) return false;
      return push(issues, path, 'format', `${at} expects true or false`);
    }
    if (value === 1) return true;
    if (value === 0) return false;
  }
  return push(
    issues,
    path,
    'type',
    `${at} expects a boolean, got ${typeName(value)}`,
  );
}

function checkDate(
  ctx: Ctx,
  value: unknown,
  path: Path,
  issues: ValidationIssue[],
  at: string,
): unknown {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime())
      ? push(issues, path, 'format', `${at} got an Invalid Date`)
      : value;
  }
  if (ctx.coerce && (typeof value === 'string' || typeof value === 'number')) {
    const date = new Date(value);
    return Number.isNaN(date.getTime())
      ? push(
        issues,
        path,
        'format',
        `${at} expects an ISO-8601 date or epoch milliseconds`,
      )
      : date;
  }
  return push(
    issues,
    path,
    'type',
    `${at} expects a Date, got ${typeName(value)}`,
  );
}

function checkBytes(
  ctx: Ctx,
  value: unknown,
  path: Path,
  issues: ValidationIssue[],
  at: string,
): unknown {
  if (value instanceof Uint8Array) return value;
  if (ctx.coerce && typeof value === 'string') {
    if (HEX_BYTES.test(value)) {
      const hex = value.slice(2);
      const bytes = new Uint8Array(hex.length / 2);
      for (let index = 0; index < bytes.length; index++) {
        bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
      }
      return bytes;
    }
    if (value.length % 4 === 0 && BASE64.test(value)) {
      const binary = atob(value);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index++) {
        bytes[index] = binary.charCodeAt(index);
      }
      return bytes;
    }
    return push(
      issues,
      path,
      'format',
      `${at} expects base64 or \\x-prefixed hex`,
    );
  }
  return push(
    issues,
    path,
    'type',
    `${at} expects a Uint8Array, got ${typeName(value)}`,
  );
}

/** Any JSON value, checked for the things `sql.json` would drop or choke on:
 * a cycle, a function, a symbol, an `undefined` member, a bigint. */
function checkJson(
  value: unknown,
  path: Path,
  issues: ValidationIssue[],
  at: string,
  seen: Set<object>,
): unknown {
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string' || type === 'number' || type === 'boolean') {
    return type === 'number' && !Number.isFinite(value as number)
      ? push(issues, path, 'range', `${at} expects finite JSON numbers`)
      : value;
  }
  if (type !== 'object') {
    return push(
      issues,
      path,
      'type',
      `${at} expects a JSON value; ${type} has no JSON form`,
    );
  }
  const object = value as object;
  if (seen.has(object)) {
    return push(issues, path, 'type', `${at} got a circular JSON value`);
  }
  seen.add(object);
  const result = Array.isArray(object)
    ? object.map((entry, index) =>
      checkJson(entry, [...path, index], issues, at, seen)
    )
    : Object.fromEntries(
      Object.entries(object as Rec).map((
        [key, entry],
      ) => [
        key,
        entry === undefined
          ? push(
            issues,
            [...path, key],
            'type',
            `${at}: JSON has no undefined — use null`,
          )
          : checkJson(entry, [...path, key], issues, at, seen),
      ]),
    );
  seen.delete(object);
  return result;
}

function checkGeo(
  value: unknown,
  path: Path,
  issues: ValidationIssue[],
  at: string,
): unknown {
  if (!isPlainObject(value)) {
    return push(
      issues,
      path,
      'type',
      `${at} expects a GeoJSON object, got ${typeName(value)}`,
    );
  }
  const type = value.type;
  if (typeof type !== 'string' || !GEOJSON_TYPES.has(type)) {
    return push(
      issues,
      path,
      'format',
      `${at} expects a GeoJSON geometry type, got ${JSON.stringify(type)}`,
    );
  }
  if (type === 'GeometryCollection') {
    if (!Array.isArray(value.geometries)) {
      return push(
        issues,
        path,
        'format',
        `${at}: a GeometryCollection needs 'geometries'`,
      );
    }
  } else if (!Array.isArray(value.coordinates)) {
    return push(
      issues,
      path,
      'format',
      `${at}: a ${type} needs 'coordinates'`,
    );
  }
  if (value.srid !== undefined && !Number.isInteger(value.srid)) {
    return push(issues, path, 'format', `${at}: 'srid' must be an integer`);
  }
  return value;
}

function checkVector(
  ctx: Ctx,
  column: ColumnMeta,
  value: unknown,
  path: Path,
  issues: ValidationIssue[],
  at: string,
): unknown {
  if (!Array.isArray(value)) {
    return push(
      issues,
      path,
      'type',
      `${at} expects number[], got ${typeName(value)}`,
    );
  }
  const numbers = value.map((entry, index) => {
    const coerced = ctx.coerce && typeof entry === 'string'
      ? Number(entry)
      : entry;
    return typeof coerced === 'number' && Number.isFinite(coerced)
      ? coerced
      : push(
        issues,
        [...path, index],
        'type',
        `${at} expects finite numbers`,
      );
  });
  // The dimension check the parameter transform would raise as a CosmoError
  // mid-statement (specs/extensible-scalars.md), reported as an issue here.
  if (column.dims !== undefined && numbers.length !== column.dims) {
    return push(
      issues,
      path,
      'range',
      `${at} expects ${column.dims} dimensions, got ${numbers.length}`,
    );
  }
  return numbers;
}

function checkEnum(
  ctx: Ctx,
  plan: Plan,
  column: ColumnMeta,
  name: string,
  value: unknown,
  path: Path,
  issues: ValidationIssue[],
  at: string,
): unknown {
  const meta = ctx.enums[name];
  if (meta === undefined) {
    throw new CosmoError(
      `cosmo: column '${column.column}' references enum '${name}', which the metadata artifact does not carry — re-run \`cosmo generate\``,
    );
  }
  // A domain is its base type wearing a name: check the base, and leave the
  // domain's own CHECK to the database (specs/validators.md non-goals).
  if (meta.kind === 'domain') {
    return checkValue(
      ctx,
      plan,
      { ...column, decode: domainFamily(meta.baseType), pgType: meta.baseType },
      value,
      path,
      issues,
    );
  }
  if (typeof value !== 'string') {
    return push(
      issues,
      path,
      'type',
      `${at} expects one of ${meta.members.join(', ')}, got ${typeName(value)}`,
    );
  }
  return meta.members.includes(value) ? value : push(
    issues,
    path,
    'enum',
    `${at} expects one of ${meta.members.join(', ')}, got ${
      JSON.stringify(value)
    }`,
  );
}

function checkRange(
  ctx: Ctx,
  plan: Plan,
  column: ColumnMeta,
  kind: string,
  value: unknown,
  path: Path,
  issues: ValidationIssue[],
): unknown {
  const at = `${plan.key}.${column.column}`;
  if (!isPlainObject(value)) {
    return push(
      issues,
      path,
      'type',
      `${at} expects a range object, got ${typeName(value)}`,
    );
  }
  if (value.empty === true) {
    for (const key of Object.keys(value)) {
      if (key === 'empty') continue;
      push(
        issues,
        [...path, key],
        'unknown',
        `${at}: an empty range takes nothing but 'empty'`,
      );
    }
    return { empty: true };
  }
  const out: Rec = {};
  const element = elementColumn(
    column,
    RANGE_ELEMENT[kind],
    RANGE_ELEMENT_PGTYPE[kind],
  );
  for (const [key, raw] of Object.entries(value)) {
    if (raw === undefined) continue;
    if (key === 'bounds') {
      out.bounds = typeof raw === 'string' && RANGE_BOUNDS.has(raw)
        ? raw
        : push(
          issues,
          [...path, key],
          'format',
          `${at}: bounds is one of [) [] (] (), got ${JSON.stringify(raw)}`,
        );
      continue;
    }
    if (key === 'lower' || key === 'upper') {
      out[key] = checkValue(ctx, plan, element, raw, [...path, key], issues);
      continue;
    }
    if (key === 'empty') {
      out.empty = raw === false ? false : push(
        issues,
        [...path, key],
        'type',
        `${at}: 'empty' is true or absent`,
      );
      continue;
    }
    push(
      issues,
      [...path, key],
      'unknown',
      `${at}: a range takes lower, upper, bounds or empty — got '${key}'`,
    );
  }
  return out;
}

function checkList(
  ctx: Ctx,
  plan: Plan,
  column: ColumnMeta,
  inner: string,
  value: unknown,
  path: Path,
  issues: ValidationIssue[],
): unknown {
  const at = `${plan.key}.${column.column}`;
  if (!Array.isArray(value)) {
    return push(
      issues,
      path,
      'type',
      `${at} expects an array, got ${typeName(value)}`,
    );
  }
  const element = elementColumn(
    column,
    inner as DecodeFamily,
    column.pgType.replace(/\[\]$/, ''),
  );
  return value.map((entry, index) =>
    checkValue(ctx, plan, element, entry, [...path, index], issues)
  );
}

/** A domain's base type mapped to the family its values take. The artifact
 * spells the base with `format_type`, like every other pgType; anything not
 * listed passes through unjudged, the Opaque stance. */
const DOMAIN_FAMILIES: Record<string, DecodeFamily> = {
  'smallint': 'number',
  'integer': 'number',
  'real': 'number',
  'double precision': 'number',
  'bigint': 'bigint',
  'numeric': 'decimal',
  'boolean': 'boolean',
  'uuid': 'uuid',
  'json': 'json',
  'jsonb': 'json',
  'bytea': 'bytes',
  'date': 'date',
  'timestamp with time zone': 'date',
  'timestamp without time zone': 'date',
  'text': 'string',
  'character varying': 'string',
  'character': 'string',
  'interval': 'interval',
  'time without time zone': 'time',
  'time with time zone': 'time',
};

function domainFamily(baseType: string): DecodeFamily {
  return DOMAIN_FAMILIES[baseName(baseType)] ?? 'opaque';
}

// ---------------------- update ops ----------------------

const NUMERIC_OPS = ['increment', 'decrement', 'multiply', 'divide'];
const LIST_OPS = ['push', 'remove', 'set'];

function checkOps(
  ctx: Ctx,
  plan: Plan,
  column: ColumnMeta,
  ops: Rec,
  path: Path,
  issues: ValidationIssue[],
): unknown {
  const at = `${plan.key}.${column.column}`;
  const family = column.decode;
  if (family.startsWith('scalarList:')) {
    return checkListOps(ctx, plan, column, ops, path, issues, at);
  }
  if (family === 'json') {
    return checkJsonPatch(ops, path, issues, at);
  }
  // number / bigint / decimal: the arithmetic ops, folded in a fixed order.
  const out: Rec = {};
  let present = 0;
  for (const [key, raw] of Object.entries(ops)) {
    if (raw === undefined) continue;
    if (!NUMERIC_OPS.includes(key)) {
      push(
        issues,
        [...path, key],
        'unknown',
        `${at}: an update op is one of ${
          NUMERIC_OPS.join(', ')
        } — got '${key}'`,
      );
      continue;
    }
    present++;
    out[key] = checkValue(
      ctx,
      plan,
      { ...column, nullable: false },
      raw,
      [...path, key],
      issues,
    );
  }
  if (present === 0) {
    push(
      issues,
      path,
      'empty',
      `${at}: an update op object needs an operation`,
    );
  }
  return out;
}

function checkListOps(
  ctx: Ctx,
  plan: Plan,
  column: ColumnMeta,
  ops: Rec,
  path: Path,
  issues: ValidationIssue[],
  at: string,
): unknown {
  const element = elementColumn(
    column,
    column.decode.slice(11) as DecodeFamily,
    column.pgType.replace(/\[\]$/, ''),
  );
  const out: Rec = {};
  let present = 0;
  for (const [key, raw] of Object.entries(ops)) {
    if (raw === undefined) continue;
    if (!LIST_OPS.includes(key)) {
      push(
        issues,
        [...path, key],
        'unknown',
        `${at}: a list op is one of ${LIST_OPS.join(', ')} — got '${key}'`,
      );
      continue;
    }
    present++;
    // `set` replaces the whole list (and may null a nullable column);
    // push/remove take one element or an array of them.
    out[key] = key === 'set'
      ? checkValue(ctx, plan, column, raw, [...path, key], issues)
      : Array.isArray(raw)
      ? raw.map((entry, index) =>
        checkValue(ctx, plan, element, entry, [...path, key, index], issues)
      )
      : checkValue(ctx, plan, element, raw, [...path, key], issues);
  }
  if (present === 0) {
    push(issues, path, 'empty', `${at}: a list op object needs an operation`);
  }
  return out;
}

function checkJsonPatch(
  ops: Rec,
  path: Path,
  issues: ValidationIssue[],
  at: string,
): unknown {
  for (const key of Object.keys(ops)) {
    if (key === 'patch') continue;
    push(
      issues,
      [...path, key],
      'unknown',
      `${at}: a JSON update takes 'patch' — got '${key}'`,
    );
  }
  const patch = ops.patch;
  if (!Array.isArray(patch)) {
    return push(
      issues,
      [...path, 'patch'],
      'type',
      `${at}: 'patch' expects an array, got ${typeName(patch)}`,
    );
  }
  if (patch.length === 0) {
    return push(
      issues,
      [...path, 'patch'],
      'empty',
      `${at}: 'patch' needs at least one entry`,
    );
  }
  return {
    patch: patch.map((entry, index) => {
      const entryAt: Path = [...path, 'patch', index];
      if (!isPlainObject(entry)) {
        return push(
          issues,
          entryAt,
          'type',
          `${at}: a patch entry is { path, value }, got ${typeName(entry)}`,
        );
      }
      const target = entry.path;
      const spelled = typeof target === 'string' && target.startsWith('.') &&
        target.length > 1;
      return {
        path: spelled ? target : push(
          issues,
          [...entryAt, 'path'],
          'format',
          `${at}: a patch path is a dotted shape path like '.a.b'`,
        ),
        value: checkJson(
          entry.value,
          [...entryAt, 'value'],
          issues,
          at,
          new Set(),
        ),
      };
    }),
  };
}

// ---------------------- nested relation writes ----------------------

/** One relation key of a payload. Every nested payload recurses into the
 * target model's own rules, so depth costs nothing in fidelity
 * (specs/validators.md "Nested relation writes"). */
function checkRelation(
  ctx: Ctx,
  plan: Plan,
  verb: Verb,
  prop: string,
  relation: RelationMeta,
  value: unknown,
  path: Path,
  issues: ValidationIssue[],
): unknown {
  const label = `${plan.key}.${prop}`;
  if (relation.discriminator !== undefined) {
    return push(
      issues,
      path,
      'unknown',
      `${label} is polymorphic — write the discriminator and FK columns directly`,
    );
  }
  if (!isPlainObject(value)) {
    return push(
      issues,
      path,
      'type',
      `${label} expects an object, got ${typeName(value)}`,
    );
  }
  // A belongsTo update is either the target's own update payload or a
  // `connect` — the compiler's discriminant is the key's presence.
  if (verb === 'update' && relation.kind === 'belongsTo') {
    return 'connect' in value
      ? checkFields(ctx, plan, verb, label, value, path, issues, {
        connect: connectShape(relation, 'one'),
      })
      : validatePayload(ctx, relation.target, 'update', value, path, issues);
  }
  const shape = verb === 'create'
    ? createShape(relation)
    : updateShape(relation);
  const out = checkFields(ctx, plan, verb, label, value, path, issues, shape);
  if (verb === 'create') {
    // The compiler's own rule for a belongsTo half of a create: exactly one
    // of create / connect (connect-or-create is `connect.create`).
    if (relation.kind === 'belongsTo') {
      const both = value.create !== undefined && value.connect !== undefined;
      if (both) {
        push(
          issues,
          path,
          'unknown',
          `${label} got both \`create\` and \`connect\` — pick one (connect-or-create is \`connect.create\`)`,
        );
      } else if (value.create === undefined && value.connect === undefined) {
        push(
          issues,
          path,
          'required',
          `${label} needs \`create\` or \`connect\``,
        );
      }
    } else if (Object.keys(value).length === 0) {
      push(
        issues,
        path,
        'empty',
        `${label}: a nested write needs an operation`,
      );
    }
  }
  return out;
}

/** What one key of a nested relation object holds. */
type Shape =
  | { of: 'create'; model: string; supplied?: readonly string[] }
  | { of: 'update'; model: string; supplied?: readonly string[] }
  | { of: 'unique'; model: string }
  | { of: 'where' }
  | { of: 'boolean' }
  | { of: 'list'; item: Shape }
  | { of: 'fields'; fields: Record<string, Shape>; required?: string[] };

const WHERE: Shape = { of: 'where' };
const BOOLEAN: Shape = { of: 'boolean' };
const list = (item: Shape): Shape => ({ of: 'list', item });
const fields = (
  fields: Record<string, Shape>,
  required?: string[],
): Shape => ({ of: 'fields', fields, required });

/** A direct has* child's FK back to its parent: the chain fills those in, so
 * a nested create does not have to. */
function childKeys(relation: RelationMeta): readonly string[] {
  return relation.pairs.map(([, targetProp]) => targetProp);
}

/** A through relation's join row holds both FKs, near and far. */
function joinKeys(relation: RelationMeta): readonly string[] {
  const near = relation.pairs.map(([, throughProp]) => throughProp);
  // deno-coverage-ignore-start -- a through relation always carries its far
  // join pairs (the artifact's own invariant); the guard keeps types honest
  if (relation.targetPairs === undefined) return near;
  // deno-coverage-ignore-stop
  return [
    ...near,
    ...relation.targetPairs.map(([throughProp]) => throughProp),
  ];
}

/** `{ where, create? }`, singular or plural per relation arity. Through
 * relations wrap their payloads with the join row. */
function connectShape(
  relation: RelationMeta,
  arity: 'one' | 'many',
): Shape {
  const target = relation.target;
  const created: Shape = relation.through === undefined
    ? {
      of: 'create',
      model: target,
      // A belongsTo target holds no FK to us; every other direct relation's
      // child does.
      supplied: relation.kind === 'belongsTo' ? undefined : childKeys(relation),
    }
    : joinWrap(relation, 'create');
  return arity === 'one'
    ? fields({ where: { of: 'unique', model: target }, create: created }, [
      'where',
    ])
    : fields({
      where: list({ of: 'unique', model: target }),
      create: list(created),
    }, ['where']);
}

/** A through relation's payload: the target row, plus the join row's own
 * columns. */
function joinWrap(relation: RelationMeta, verb: Verb): Shape {
  const through = relation.through;
  // deno-coverage-ignore-start -- a through relation always names its join
  // model (the artifact's own invariant); the guard keeps the types honest
  if (through === undefined) {
    throw new CosmoError(
      `cosmo: relation to '${relation.target}' is a through relation without a join model — re-run \`cosmo generate\``,
    );
  }
  // deno-coverage-ignore-stop
  return fields({
    relation: { of: verb, model: relation.target },
    join: { of: verb, model: through, supplied: joinKeys(relation) },
  }, ['relation']);
}

function createShape(relation: RelationMeta): Record<string, Shape> {
  const target = relation.target;
  switch (relation.kind) {
    case 'belongsTo':
      return {
        create: { of: 'create', model: target },
        connect: connectShape(relation, 'one'),
      };
    case 'hasOne':
      return {
        create: { of: 'create', model: target, supplied: childKeys(relation) },
        connect: connectShape(relation, 'one'),
      };
    case 'hasMany':
      return {
        create: fields({
          data: list({
            of: 'create',
            model: target,
            supplied: childKeys(relation),
          }),
          skipDuplicates: BOOLEAN,
        }, ['data']),
        connect: connectShape(relation, 'many'),
      };
    case 'hasOneThrough':
      return {
        create: joinWrap(relation, 'create'),
        connect: connectShape(relation, 'one'),
      };
    case 'hasManyThrough':
      return {
        create: fields({
          data: list(joinWrap(relation, 'create')),
          skipDuplicates: BOOLEAN,
        }, ['data']),
        connect: connectShape(relation, 'many'),
      };
  }
}

function updateShape(relation: RelationMeta): Record<string, Shape> {
  const target = relation.target;
  switch (relation.kind) {
    // belongsTo is handled before this (payload-or-connect).
    // deno-coverage-ignore-start -- unreachable: checkRelation branches first
    case 'belongsTo':
      return { connect: connectShape(relation, 'one') };
      // deno-coverage-ignore-stop
    case 'hasOne':
      return {
        create: { of: 'create', model: target, supplied: childKeys(relation) },
        update: { of: 'update', model: target },
        connect: connectShape(relation, 'one'),
      };
    case 'hasMany':
      return {
        disconnect: WHERE,
        set: list({ of: 'unique', model: target }),
        connect: connectShape(relation, 'many'),
        create: fields({
          data: list({
            of: 'create',
            model: target,
            supplied: childKeys(relation),
          }),
          skipDuplicates: BOOLEAN,
        }, ['data']),
        update: fields({
          where: WHERE,
          data: { of: 'update', model: target },
        }, ['where', 'data']),
        delete: WHERE,
      };
    case 'hasOneThrough':
      return {
        disconnect: WHERE,
        update: { of: 'update', model: target },
        create: joinWrap(relation, 'create'),
        connect: connectShape(relation, 'one'),
      };
    case 'hasManyThrough':
      return {
        set: list({ of: 'unique', model: target }),
        disconnect: WHERE,
        connect: connectShape(relation, 'many'),
        create: fields({
          data: list(joinWrap(relation, 'create')),
          skipDuplicates: BOOLEAN,
        }, ['data']),
        update: fields({
          where: WHERE,
          data: joinWrap(relation, 'update'),
          create: list({ of: 'create', model: target }),
        }, ['where', 'data']),
        delete: WHERE,
      };
  }
}

function checkFields(
  ctx: Ctx,
  plan: Plan,
  verb: Verb,
  label: string,
  value: Rec,
  path: Path,
  issues: ValidationIssue[],
  shape: Record<string, Shape>,
  required?: string[],
): unknown {
  const out: Rec = {};
  for (const [key, raw] of Object.entries(value)) {
    if (raw === undefined) continue;
    const field = shape[key];
    if (field === undefined) {
      if (ctx.strip) continue;
      push(
        issues,
        [...path, key],
        'unknown',
        `${label}: unknown key '${key}' — expected one of ${
          Object.keys(shape).join(', ')
        }`,
      );
      continue;
    }
    out[key] = checkShape(ctx, plan, verb, label, field, raw, [
      ...path,
      key,
    ], issues);
  }
  for (const key of required ?? []) {
    if (value[key] === undefined) {
      push(
        issues,
        [...path, key],
        'required',
        `${label}: '${key}' is required`,
      );
    }
  }
  return out;
}

function checkShape(
  ctx: Ctx,
  plan: Plan,
  verb: Verb,
  label: string,
  shape: Shape,
  value: unknown,
  path: Path,
  issues: ValidationIssue[],
): unknown {
  switch (shape.of) {
    case 'create':
    case 'update':
      return validatePayload(
        ctx,
        shape.model,
        shape.of,
        value,
        path,
        issues,
        shape.supplied,
      );
    case 'unique':
      return checkUniqueWhere(ctx, shape.model, value, path, issues);
    // A `Where` is the one payload position cosmo does not validate
    // (specs/validators.md non-goals): the operator surface is a different
    // problem, and a server should map its own parameters onto a typed
    // `where` rather than accept one. Shape only.
    case 'where':
      return isPlainObject(value) ? value : push(
        issues,
        path,
        'type',
        `${label}: a where is an object, got ${typeName(value)}`,
      );
    case 'boolean':
      return typeof value === 'boolean' ? value : push(
        issues,
        path,
        'type',
        `${label}: expected a boolean, got ${typeName(value)}`,
      );
    case 'list':
      return Array.isArray(value)
        ? value.map((entry, index) =>
          checkShape(ctx, plan, verb, label, shape.item, entry, [
            ...path,
            index,
          ], issues)
        )
        : push(
          issues,
          path,
          'type',
          `${label}: expected an array, got ${typeName(value)}`,
        );
    case 'fields':
      return isPlainObject(value)
        ? checkFields(
          ctx,
          plan,
          verb,
          label,
          value,
          path,
          issues,
          shape.fields,
          shape.required,
        )
        : push(
          issues,
          path,
          'type',
          `${label}: expected an object, got ${typeName(value)}`,
        );
  }
}

/** A `connect.where`: exactly one of the target's unique groups, whole. */
function checkUniqueWhere(
  ctx: Ctx,
  modelKey: string,
  value: unknown,
  path: Path,
  issues: ValidationIssue[],
): unknown {
  const plan = planFor(ctx, modelKey);
  if (!isPlainObject(value)) {
    return push(
      issues,
      path,
      'type',
      `${plan.key}: a connect where is an object, got ${typeName(value)}`,
    );
  }
  const keys = Object.keys(value).filter((key) => value[key] !== undefined);
  const group = plan.uniques.find((candidate) =>
    candidate.length === keys.length &&
    candidate.every((key) => keys.includes(key))
  );
  if (group === undefined) {
    return push(
      issues,
      path,
      'format',
      `${plan.key}: a connect where names one whole unique group (${
        plan.uniques.map((candidate) => candidate.join('+')).join(', ')
      }), got ${keys.length === 0 ? 'nothing' : keys.join('+')}`,
    );
  }
  const out: Rec = {};
  for (const key of group) {
    const column = plan.columns.get(key) ??
      // A unique group may name a cosmo-owned column (a `Version`), which is
      // still addressable even though no payload writes it.
      ctx.models[modelKey].columns[key];
    out[key] = checkValue(ctx, plan, column, value[key], [
      ...path,
      key,
    ], issues);
  }
  return out;
}
