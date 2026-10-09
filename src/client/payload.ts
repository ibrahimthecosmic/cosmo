// Payload value compilation (specs/mutation-payloads.md + the write half of
// specs/query-compilation.md): the encode side of the decode families for
// INSERT/SET positions, numeric update ops, ScalarList push/remove/set, and
// shape-driven JSON `patch` as chained jsonb_set. Every value binds through
// `param` with its path in the query (specs/statement-cache.md); a column
// reference (specs/column-refs.md "Writes") compiles to the column it names
// instead, read off the written row.
import { isByteSource } from './lazy-bytes.ts';
import type { Fragment } from 'postgres';
import type { ColumnMeta } from '../types/metadata.ts';
import {
  type Ctx,
  nearestName,
  param,
  type Path,
  type Scope,
  showPath,
  showValue,
} from './context.ts';
import { CosmoError } from './errors.ts';
import { classOf, dataRef, refusedRef } from './refs.ts';
import { refKeyOf } from './ref-shape.ts';
import {
  dateBatchText,
  dateParam,
  expectedOf,
  isIntegerColumn,
  raggedAt,
} from './intake.ts';
import { paramCast } from './qualify.ts';
import { typesOf } from './footprint.ts';
import { isNaiveTimestamp } from './decode.ts';
import { JsonNull } from './json-null.ts';
import {
  arrayLiteral,
  geoExpr,
  jsonElement,
  jsonParam,
  opaqueText,
  rangeLiteral,
  vectorLiteral,
} from './where.ts';

type Rec = Record<string, unknown>;

/** Every payload parameter is cast to the column's declared type, so type
 * resolution never depends on the parameter's position (INSERT … SELECT and
 * CTE-fed positions can't infer). `pgType` is format_type() output from the
 * metadata — generated text, not user input (the where.ts anyList stance). */
function cast(ctx: Ctx, pgType: string): Fragment {
  return ctx.sql.unsafe(`::${pgType}`);
}

/** A list value's array literal under its element family: a JSON element is
 * its document text (an array element there is a document, not a
 * dimension); every other element is itself. */
function listLiteral(
  column: ColumnMeta,
): (value: unknown, at?: Path) => string {
  if (elementFamily(column) !== 'json') {
    return (value) => arrayLiteral(value as unknown[]);
  }
  return (value, at = []) =>
    arrayLiteral(
      (value as unknown[]).map((item, index) =>
        jsonElement(item, [...at, index])
      ),
    );
}

/** A list column's element family: `scalarList:<element>`, or — on an
 * artifact written by hand — the column's own. */
function elementFamily(column: ColumnMeta): string {
  return column.decode.replace(/^scalarList:/, '');
}

// ---------------------- column references ----------------------

/** What a data reference reads (specs/column-refs.md "Writes"): the written
 * row's scope — undefined in a create, which has no row yet and refuses
 * one by name — and the model the messages name. */
export interface DataRefs {
  scope: Scope | undefined;
  model: string;
}

/** Whether `value` is a reference this column reads. A column with no
 * class — Json, a `jsonb[]` — never does: there the keys are a document's
 * own (specs/column-refs.md "Non-goals"). */
function isRef(column: ColumnMeta, value: unknown): boolean {
  return refKeyOf(value) !== undefined && classOf(column) !== undefined;
}

/** A list's elements are values: a reference replaces the whole list or is
 * one element of a `push` / `remove`, never an element of an array — which
 * would stringify it into the literal. */
function refuseElementRefs(
  column: ColumnMeta,
  values: readonly unknown[],
  at: Path,
  refs: DataRefs,
): void {
  if (classOf(column) === undefined) return;
  values.forEach((value, index) => {
    if (refKeyOf(value) !== undefined) {
      refusedRef(refs.model, [...at, index], {
        refused:
          "an array's elements are values; a reference stands for the whole list, or for one element of `push` / `remove`",
      });
    }
  });
}

// ---------------------- update ops (B68) ----------------------

/** The op names each family takes (specs/mutation-payloads.md). Numeric ops
 * fold left to right in the documented order, and `remove` + `push` in one
 * list op is the spec's own example, so several keys are legal — what is
 * not legal is a key the family does not have, or none at all. */
const NUMERIC_OPS = ['increment', 'decrement', 'multiply', 'divide'];
const LIST_OPS = ['push', 'remove', 'set'];
const JSON_OPS = ['patch'];

function plainObject(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value) &&
    !(value instanceof Date) && !(value instanceof Uint8Array);
}

/** An op object's keys, against its family's set. A typo (`incremnt`), a key
 * from another family (`set` on a numeric column) and an empty object all
 * compiled to `set col = col` and reported success — a write that wrote
 * nothing, which is the worst way to be wrong. */
function checkOps(
  ops: Rec,
  at: Path,
  known: string[],
  family: string,
): void {
  let given = 0;
  for (const key of Object.keys(ops)) {
    if (ops[key] === undefined) continue;
    if (!known.includes(key)) {
      const near = nearestName(key, known);
      throw new CosmoError({
        reason: 'invalid-query',
        message: `cosmo: \`${showPath(at)}\`: unknown update op '${key}'${
          near === undefined ? '' : ` (did you mean '${near}'?)`
        } — a ${family} column takes ${
          known.join(', ')
        } (docs/querying/nested-writes.md)`,
      });
    }
    given++;
  }
  if (given === 0) {
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: \`${
        showPath(at)
      }\`: an update op object needs at least one of ${
        known.join(', ')
      } — as written it compiles to \`set col = col\` and reports success (docs/querying/nested-writes.md)`,
    });
  }
}

/** The `patch` list: ordered `{ path, value }` pairs whose paths are dotted
 * Shape paths. A path without the leading dot split to an empty array and
 * `jsonb_set` replaced the whole document; `patch: 'x'` and an entry with no
 * `path` were raw TypeErrors. */
function checkPatches(
  patches: unknown,
  at: Path,
): { path: PatchSegment[]; value: unknown }[] {
  if (!Array.isArray(patches) || patches.length === 0) {
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: \`${
        showPath([...at, 'patch'])
      }\` must be a non-empty array of { path, value }, got ${
        showValue(patches)
      } (docs/querying/nested-writes.md)`,
    });
  }
  patches.forEach((patch, index) => {
    const entryAt = [...at, 'patch', index];
    if (!plainObject(patch)) {
      throw new CosmoError({
        reason: 'invalid-query',
        message: `cosmo: \`${
          showPath(entryAt)
        }\` must be { path, value }, got ${showValue(patch)}`,
      });
    }
    const { path, value } = patch as { path: unknown; value: unknown };
    if (Array.isArray(path)) {
      if (
        path.length === 0 ||
        !path.every((segment) =>
          typeof segment === 'string' ||
          (typeof segment === 'number' && Number.isInteger(segment))
        )
      ) {
        throw new CosmoError({
          reason: 'invalid-query',
          message: `cosmo: \`${
            showPath([...entryAt, 'path'])
          }\` must be a non-empty list of keys (strings) and array indexes (integers), got ${
            JSON.stringify(path)
          }`,
        });
      }
    } else if (typeof path !== 'string' || !path.startsWith('.')) {
      throw new CosmoError({
        reason: 'invalid-query',
        message: `cosmo: \`${
          showPath([...entryAt, 'path'])
        }\` must be a dotted Shape path starting with '.', or a list of segments, got ${
          showValue(path)
        } — without the leading dot the patch replaces the whole document`,
      });
    }
    if (value === undefined && !('value' in (patch as Rec))) {
      throw new CosmoError({
        reason: 'invalid-query',
        message: `cosmo: \`${showPath(entryAt)}\` has a path but no \`value\``,
      });
    }
  });
  return patches.map((patch) => ({
    path: segmentsOf(patch.path),
    value: patch.value,
  }));
}

/** One step of a patch path: a key, or (a number) an array index. */
type PatchSegment = string | number;

/** A patch path as segments (B307). A list is taken as written — so a key
 * holding a dot (`['com.example.flag']`) is one key, and a string key that
 * looks like a number is an object key. The dotted spelling splits on every
 * dot; a segment of digits there is an index (the type layer offers the
 * dotted form only for keys with no dot that do not look like a number). */
function segmentsOf(path: string | PatchSegment[]): PatchSegment[] {
  if (Array.isArray(path)) return path;
  return path.split('.').slice(1).map((segment) =>
    /^-?\d+$/.test(segment) ? Number(segment) : segment
  );
}

/** How a column's non-null plain value binds: `param` is the transform of
 * its single parameter, `text` the text form it takes as one element of
 * `createMany`'s batch arrays (specs/mutations.md "`createMany` at scale";
 * a `Date`, bytes and the rest render as `arrayLiteral` renders them).
 * Undefined for geometry and geography, which write an expression. */
interface Encoding {
  /** `at` is the value's path, for a list's element refusals. */
  param?: (value: unknown, at?: Path) => unknown;
  text?: (value: unknown, at?: Path) => unknown;
  /** A family that binds the bare value, which must be a single value. */
  plain: boolean;
  /** A scalar list: the value is an array of the element family. */
  list?: boolean;
}

function encodingOf(ctx: Ctx, column: ColumnMeta): Encoding | undefined {
  const family = column.decode;
  if (family === 'geometry' || family === 'geography') return undefined;
  if (family.startsWith('range:')) {
    return { param: rangeLiteral, text: rangeLiteral, plain: false };
  }
  // Extensible scalars (specs/extensible-scalars.md): the codec's text form
  // (before the array split — an opaque `x[]` carrier IS the literal text),
  // and the checked vector literal.
  if (family === 'opaque') {
    const text = opaqueText(ctx, column);
    return { param: text, text, plain: false };
  }
  if (family === 'vector') {
    const literal = vectorLiteral(column);
    return { param: literal, text: literal, plain: false };
  }
  // Scalar lists render as array literals cast to the column's array type —
  // a domain over an array included, whose base type is the list (B369).
  if (
    family.startsWith('scalarList:') ||
    typesOf(ctx.schema)(column).endsWith('[]')
  ) {
    const literal = listLiteral(column);
    return { param: literal, text: literal, plain: false, list: true };
  }
  if (
    family === 'json' &&
    (column.pgType === 'json' || column.pgType === 'jsonb')
  ) {
    return { param: jsonParam(ctx), text: jsonText(ctx), plain: false };
  }
  // A date-family column binds text: zone-free for a `date` or naive one
  // (B138), exact to the microsecond (B146), `infinity` for its `Date`
  // (B148); `createMany`'s batch element is the same text.
  if (family === 'date') {
    return {
      param: dateParam(ctx, column),
      text: dateBatchText(ctx, column),
      plain: true,
    };
  }
  return { plain: true };
}

/** A JSON value's batch text, checked as `jsonParam` checks it. */
function jsonText(ctx: Ctx): (value: unknown) => unknown {
  const check = jsonParam(ctx);
  return (value) => {
    check(value);
    // The document `null` (B360) is the JSON text `null`.
    return value === JsonNull ? 'null' : JSON.stringify(value);
  };
}

/** What writeValue refuses by shape, for a non-null value that is not a
 * reference. */
function checkShape(
  ctx: Ctx,
  column: ColumnMeta,
  encoding: Encoding | undefined,
  value: unknown,
  at: Path,
  refs: DataRefs,
): void {
  // "Ops are update-only (nothing to increment, append to, or patch on a
  // row that doesn't exist)" — specs/mutation-payloads.md. `create` stored
  // the op object itself: `{"increment":1}` into an integer column (a 22P02
  // from the driver) and `{"patch":[]}` as the document.
  if (isOpObject(column, value)) {
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: \`${showPath(at)}\`: ${
        opsOf(column.decode).join('/')
      } are update ops — this position takes a value (docs/querying/nested-writes.md)`,
    });
  }
  if (encoding?.list === true) {
    // `arrayLiteral` walks the value; a bare element died in `values.map`.
    // (`push`/`remove` DO take a bare element — they never come through
    // here, they bind their own param.)
    if (!Array.isArray(value)) {
      throw new CosmoError({
        reason: 'invalid-query',
        message: `cosmo: \`${
          showPath(at)
        }\`: a \`${column.pgType}\` column takes an array, got ${
          showValue(value)
        } (docs/postgres-types/arrays.md)`,
      });
    }
    refuseElementRefs(column, value, at, refs);
    checkElements(ctx, column, value, at);
  }
  // A plain family binds a bare parameter, and carries a primitive, a Date or
  // a Uint8Array. An object or an array reaching a scalar column is not
  // refused by the driver — it is stringified, and `[object Object]` lands in
  // the column as a successful write.
  if (
    encoding?.plain === true && typeof value === 'object' &&
    !(value instanceof Date) && !(value instanceof Uint8Array)
  ) {
    // A LazyBytes column streams in from a top-level create or update only
    // (specs/lazy-bytes.md "Writes"): here, the refusal says so.
    if (column.lazy === true && isByteSource(value)) {
      throw new CosmoError({
        reason: 'invalid-query',
        message: `cosmo: \`${
          showPath(at)
        }\`: a stream of bytes is taken by a top-level create or update only — pass a Uint8Array here (docs/postgres-types/lazy-bytes.md)`,
      });
    }
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: \`${
        showPath(at)
      }\`: a \`${column.pgType}\` column takes a single value, got ${
        showValue(value)
      } — it would be stringified into the column (docs/postgres-types/README.md)`,
    });
  }
  // The single value's carrier (B139, B144): the driver's serializers take
  // anything, so `'true'` wrote `false` and `5n` the text `5`.
  if (encoding?.plain === true || column.decode === 'opaque') {
    refuseFamily(ctx, column, column.decode, value, at);
  }
}

function refuseFamily(
  ctx: Ctx,
  column: ColumnMeta,
  family: string,
  value: unknown,
  at: Path,
): void {
  const expected = expectedOf(ctx, column, family, value);
  if (expected === undefined) return;
  throw new CosmoError({
    reason: 'invalid-query',
    message: `cosmo: \`${showPath(at)}\`: a \`${column.pgType}\` column takes ${
      family === 'boolean' ? 'true or false' : expected
    }, got ${showValue(value)} (docs/postgres-types/README.md)`,
  });
}

/** A list value's elements against the element family (B139: a boolean
 * list took `'true'` and `'x'`). */
function checkElements(
  ctx: Ctx,
  column: ColumnMeta,
  values: readonly unknown[],
  at: Path,
  bare = false,
): void {
  const element = elementFamily(column);
  // A JSON element that is an array is one document, not a dimension.
  const flat = bare || element === 'json';
  // A multi-dimensional value (B147) is rectangular, its leaves checked.
  const ragged = flat ? undefined : raggedAt(values);
  if (ragged !== undefined) {
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: \`${
        showPath([...at, ...ragged])
      }\`: a multi-dimensional \`${column.pgType}\` value is rectangular — every element at one depth is an array of the same length, or none is (docs/postgres-types/arrays.md)`,
    });
  }
  const leaf = (value: unknown, path: Path): void => {
    if (value === null || refKeyOf(value) !== undefined) return;
    if (!flat && Array.isArray(value)) {
      value.forEach((inner, index) => leaf(inner, [...path, index]));
    } else refuseFamily(ctx, column, element, value, path);
  };
  values.forEach((value, index) => leaf(value, bare ? at : [...at, index]));
}

// ---------------------- the database clock (B286) ----------------------

/** Whether `value` is the database clock on a date-family column:
 * `{ now: true }` or `{ now: { plus } }` (specs/mutation-payloads.md "The
 * database clock"). Any other object there is still the shape refusal. */
export function isNowOp(column: ColumnMeta, value: unknown): boolean {
  return column.decode === 'date' && column.codec === undefined &&
    plainObject(value) &&
    Object.hasOwn(value as Rec, 'now');
}

/** The server's clock as the column's type: `now()` for `timestamptz`; the
 * UTC wall clock for a naive `timestamp` (B107/B212 — `now()` alone converts
 * in the session's TimeZone); the UTC day for a `date`. `offset` is an
 * interval added before the conversion. What cosmo's own stamps write
 * (UpdatedAt, the soft-delete DeletedAt) and the `{ now }` payload op. */
export function nowExpr(
  ctx: Ctx,
  column: ColumnMeta,
  offset?: Fragment,
): Fragment {
  const { sql } = ctx;
  const type = typesOf(ctx.schema)(column);
  const now = offset === undefined ? sql`now()` : sql`(now() + ${offset})`;
  if (isNaiveTimestamp(type)) return sql`(${now} at time zone 'UTC')`;
  if (type === 'date') return sql`(${now} at time zone 'UTC')::date`;
  return now;
}

/** `{ now: true }` / `{ now: { plus } }` → the server's clock, offset by a
 * bound millisecond count (checked on every execution: a cache hit binds a
 * value no compile saw). `true` is shape — the cache keeps it literal. */
function nowOp(ctx: Ctx, column: ColumnMeta, value: Rec, at: Path): Fragment {
  const { sql } = ctx;
  const refuse = (): never => {
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: \`${
        showPath(at)
      }\`: the database clock is { now: true } or { now: { plus: <ms> } }, got ${
        showValue(value)
      } (docs/querying/nested-writes.md)`,
    });
  };
  if (Object.keys(value).some((key) => key !== 'now')) refuse();
  const now = value.now;
  if (now === true) return nowExpr(ctx, column);
  // `plusMs` was the spelling before 1.0 (B326): inputs are bare, readings
  // carry `Ms`. Named, so the rename is one edit.
  if (plainObject(now) && Object.hasOwn(now as Rec, 'plusMs')) {
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: \`${
        showPath([...at, 'now', 'plusMs'])
      }\` is now \`plus\` — { now: { plus: <ms> } }; duration inputs are bare, in milliseconds`,
    });
  }
  if (
    !plainObject(now) ||
    Object.keys(now as Rec).some((key) => key !== 'plus')
  ) {
    return refuse();
  }
  const plusAt = [...at, 'now', 'plus'];
  const finite = (ms: unknown) => {
    if (typeof ms !== 'number' || !Number.isFinite(ms)) {
      throw new CosmoError({
        reason: 'invalid-query',
        message: `cosmo: \`${
          showPath(plusAt)
        }\` is a finite number of milliseconds, got ${showValue(ms)}`,
      });
    }
    return ms;
  };
  finite((now as Rec).plus);
  return nowExpr(
    ctx,
    column,
    sql`${
      param(ctx, plusAt, (now as Rec).plus, { transform: finite })
    }::float8 * interval '1 millisecond'`,
  );
}

/** One plain (replacement) value for a column at `at`, encoded per decode
 * family: geo carriers become geometry, ranges render as literals, JSON
 * serializes via sql.json, lists render as array literals — the rest is a
 * cast param. A reference is the column it names, uncast: the assignment
 * cast raises where an explicit cast to `varchar(n)` would truncate. */
/** A polymorphic `BelongsTo`'s discriminator column → its map's keys, per
 * model (B337). */
const DISCRIMINATORS = new WeakMap<
  object,
  ReadonlyMap<ColumnMeta, ReadonlySet<string>>
>();

function discriminatorKeys(
  ctx: Ctx,
  model: string,
  column: ColumnMeta,
): ReadonlySet<string> | undefined {
  const meta = ctx.schema.models[model].meta;
  let keys = DISCRIMINATORS.get(meta);
  if (keys === undefined) {
    const built = new Map<ColumnMeta, ReadonlySet<string>>();
    for (const relation of Object.values(meta.relations)) {
      const disc = relation.discriminator;
      if (disc === undefined) continue;
      built.set(meta.columns[disc.column], new Set(Object.keys(disc.map)));
    }
    DISCRIMINATORS.set(meta, keys = built);
  }
  return keys.get(column);
}

/** A discriminator value outside the map (B337): the row would read typed
 * as a map key with its relation non-null, and resolve to nothing. Run on
 * every bind — a string is a string to the statement cache. */
function refuseUnmapped(
  model: string,
  keys: ReadonlySet<string>,
  value: unknown,
  at: Path,
): void {
  if (value === null || keys.has(value as string)) return;
  throw new CosmoError({
    reason: 'invalid-query',
    message: `cosmo: ${model}: \`${
      showPath(at)
    }\` is a discriminator — it must be one of ${
      [...keys].map((key) => `'${key}'`).join(', ')
    }, the keys of its polymorphic relation's map, got ${
      showValue(value)
    } (docs/schema-workflow/relations.md)`,
  });
}

/** A codec column's carrier → its stored form (B358): `serialize`, then the
 * stored family's own checks and encoding, all on every bind — the carrier
 * is one value to the statement cache, whatever its shape. A `null` from
 * `serialize` writes SQL NULL. No op, `now` or reference: the carrier is
 * whole. */
function codecSerializer(
  ctx: Ctx,
  column: ColumnMeta,
): (value: unknown, at: Path) => unknown {
  const name = column.codec!;
  const codec = ctx.schema.codecs.get(name)!;
  return (value, at) => {
    let raw: unknown;
    try {
      raw = codec.serialize(value);
    } catch (cause) {
      throw new CosmoError({
        reason: 'invalid-query',
        message: `cosmo: \`${
          showPath(at)
        }\`: codecs['${name}'].serialize threw — ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
        cause,
      });
    }
    if (raw === undefined) {
      throw new CosmoError({
        reason: 'invalid-query',
        message: `cosmo: \`${
          showPath(at)
        }\`: codecs['${name}'].serialize returned undefined — it returns the column's stored value, or null for SQL NULL`,
      });
    }
    return raw;
  };
}

function codecWrite(
  ctx: Ctx,
  column: ColumnMeta,
  value: unknown,
  at: Path,
  refs: DataRefs,
): Fragment {
  const serialize = codecSerializer(ctx, column);
  const encoding = encodingOf(ctx, column)!;
  const stored = checkedParam(ctx, column, encoding, at);
  const transform = (carrier: unknown) => {
    // A filter's `eq: null` (a write's null never comes here): SQL NULL.
    if (carrier === null) return null;
    const raw = serialize(carrier, at);
    if (raw === null) return null;
    checkShape(ctx, column, encoding, raw, at, refs);
    return stored === undefined ? raw : stored(raw);
  };
  return ctx.sql`${param(ctx, at, value, { transform })}${
    cast(ctx, paramCast(column))
  }`;
}

/** A codec column's filter operand (B358): the carrier, serialized and
 * encoded as a write of the column encodes it. */
export function codecOperand(
  ctx: Ctx,
  column: ColumnMeta,
  value: unknown,
  at: Path,
  model: string,
): Fragment {
  return codecWrite(ctx, column, value, at, { scope: undefined, model });
}

/** `JsonNull` writes the document `null` (B360): a json or jsonb column's
 * value, nothing else's. A `jsonb[]` element is a whole document too, but
 * a list takes plain `null` for it. */
function refuseJsonNull(column: ColumnMeta, at: Path): void {
  if (
    column.decode === 'json' &&
    (column.pgType === 'json' || column.pgType === 'jsonb')
  ) return;
  throw new CosmoError({
    reason: 'invalid-query',
    message: `cosmo: \`${
      showPath(at)
    }\`: JsonNull writes the JSON document null, and this is a ${column.pgType} column — write null for SQL NULL (docs/postgres-types/jsonb.md)`,
  });
}

export function writeValue(
  ctx: Ctx,
  column: ColumnMeta,
  value: unknown,
  at: Path,
  refs: DataRefs,
): Fragment {
  const { sql } = ctx;
  if (value === null) {
    return sql`${param(ctx, at, value)}${cast(ctx, paramCast(column))}`;
  }
  if (column.codec !== undefined) {
    return codecWrite(ctx, column, value, at, refs);
  }
  if (value === JsonNull) refuseJsonNull(column, at);
  if (isNowOp(column, value)) return nowOp(ctx, column, value as Rec, at);
  if (isRef(column, value)) {
    return dataRef(ctx, refs.scope, value, at, classOf(column)!, refs.model)
      .expr;
  }
  const encoding = encodingOf(ctx, column);
  checkShape(ctx, column, encoding, value, at, refs);
  if (encoding === undefined) return geoExpr(ctx, column, value, at);
  const checked = checkedParam(ctx, column, encoding, at);
  const keys = discriminatorKeys(ctx, refs.model, column);
  // A discriminator takes only its map's (string) keys or null, a stricter
  // check than any family check `checked` would run, so it replaces it.
  const transform = keys === undefined ? checked : (value: unknown) => {
    refuseUnmapped(refs.model, keys, value, at);
    return value;
  };
  return sql`${
    param(ctx, at, value, transform === undefined ? undefined : { transform })
  }${cast(ctx, paramCast(column))}`;
}

/** The encoding's transform, re-checking what the statement cache does not
 * key: a list's elements (the list is one value) and a date string's
 * parse (a string is a string). A hit binds values no compile has seen. */
function checkedParam(
  ctx: Ctx,
  column: ColumnMeta,
  encoding: Encoding,
  at: Path,
): ((value: unknown) => unknown) | undefined {
  const transform = encoding.param;
  if (encoding.list === true) {
    return (value) => {
      checkElements(ctx, column, value as unknown[], at);
      return transform!(value, at);
    };
  }
  if (column.decode === 'json' && transform !== undefined) {
    return jsonParam(ctx, at);
  }
  if (transform === rangeLiteral) return (value) => rangeLiteral(value, at);
  if (column.decode !== 'date') {
    if (!isIntegerColumn(ctx, column)) return transform;
    // A fraction on an integer column (B150): a number is a number to the
    // cache key, so the check runs on every execution.
    // An integer column's encoding is a bare parameter.
    return (value) => {
      refuseFamily(ctx, column, column.decode, value, at);
      return value;
    };
  }
  // A date-family encoding always renders text (encodingOf).
  return (value) => {
    refuseFamily(ctx, column, 'date', value, at);
    return transform!(value);
  };
}

/** A column as `createMany`'s batch path writes it (specs/mutations.md
 * "`createMany` at scale"): `check` is writeValue's shape checks for one
 * value, `text` the value's element in the column's `text[]`. Never called
 * on a column that writes an expression (geometry, geography): `perRow`
 * routes those elements to their own chains. */
export interface BatchColumn {
  check: (value: unknown, at: Path) => void;
  text: (value: unknown, at: Path) => unknown;
}

export function batchColumn(
  ctx: Ctx,
  column: ColumnMeta,
  refs: DataRefs,
): BatchColumn {
  if (column.codec !== undefined) {
    // The carrier is serialized on every execution, and the stored form
    // then takes the column's own checks and text (B358).
    const serialize = codecSerializer(ctx, column);
    const stored = batchColumn(ctx, { ...column, codec: undefined }, refs);
    return {
      check: () => {},
      text: (value, at) => {
        if (value === null) return null;
        const raw = serialize(value, at);
        stored.check(raw, at);
        return stored.text(raw, at);
      },
    };
  }
  const encoding = encodingOf(ctx, column)!;
  const text = encoding.text;
  const whole = encoding.list !== true && isIntegerColumn(ctx, column);
  const keys = discriminatorKeys(ctx, refs.model, column);
  return {
    check: (value, at) => {
      if (value === null) return;
      // A reference in a create has no row to read: writeValue's own
      // refusal is the answer.
      if (isRef(column, value)) writeValue(ctx, column, value, at, refs);
      checkShape(ctx, column, encoding, value, at, refs);
    },
    // The text runs on every execution: a list's elements and a date
    // string are re-checked there (checkedParam's reasons).
    text: (value, at) => {
      if (value === null) return null;
      if (keys !== undefined) refuseUnmapped(refs.model, keys, value, at);
      if (encoding.list === true) {
        checkElements(ctx, column, value as unknown[], at);
      }
      if (column.decode === 'date' || whole) {
        refuseFamily(ctx, column, column.decode, value, at);
      }
      if (text === rangeLiteral) return rangeLiteral(value, at);
      return text === undefined ? value : text(value, at);
    },
  };
}

/** The numeric op object folds left-to-right in a fixed documented order:
 * ((current + increment − decrement) × multiply ÷ divide). An operand may
 * name a numeric column, uncast like a replacement. */
function numericUpdate(
  ctx: Ctx,
  column: ColumnMeta,
  current: Fragment,
  ops: Rec,
  at: Path,
  refs: DataRefs,
): Fragment {
  const { sql } = ctx;
  let expr = current;
  // A fraction against an integer column is refused, as a replacement's is
  // (B150): `n + '1.5'::integer` was a raw `22P02`.
  const whole = isIntegerColumn(ctx, column)
    ? (key: string) => ({
      transform: (value: unknown) => {
        refuseFamily(ctx, column, column.decode, value, [...at, key]);
        return value;
      },
    })
    : () => undefined;
  const operand = (key: string) =>
    refKeyOf(ops[key]) !== undefined
      ? dataRef(ctx, refs.scope, ops[key], [...at, key], 'numeric', refs.model)
        .expr
      : sql`${param(ctx, [...at, key], ops[key], whole(key))}${
        cast(ctx, paramCast(column))
      }`;
  if (ops.increment !== undefined) {
    expr = sql`(${expr} + ${operand('increment')})`;
  }
  if (ops.decrement !== undefined) {
    expr = sql`(${expr} - ${operand('decrement')})`;
  }
  if (ops.multiply !== undefined) {
    expr = sql`(${expr} * ${operand('multiply')})`;
  }
  if (ops.divide !== undefined) {
    expr = sql`(${expr} / ${operand('divide')})`;
  }
  return expr;
}

/** ScalarList ops (specs/mutation-payloads.md): base is `set` (or the current
 * value), `remove` drops all occurrences element-by-element, `push` appends —
 * remove before push, and push coalesces NULL to '{}' while a pure remove
 * leaves NULL as NULL. A reference is the whole of `set`, an element of
 * `remove`, and an element or a list of `push` — cast to the list's types
 * there, since Postgres 13's array functions take no mixed element types. */
function listUpdate(
  ctx: Ctx,
  column: ColumnMeta,
  current: Fragment,
  ops: Rec,
  at: Path,
  refs: DataRefs,
): Fragment {
  const { sql } = ctx;
  // A domain over an array (B369) casts its elements to the base's.
  const listType = paramCast(column);
  const elementType =
    (listType.endsWith('[]') ? listType : typesOf(ctx.schema)(column)).replace(
      /\[\]$/,
      '',
    );
  const literal = listLiteral(column);
  // A reference reaches the ops below only on a column with a class.
  const own = () => classOf(column)!;
  const element = () => own().slice('list:'.length);
  let expr = ops.set !== undefined
    ? writeValue(ctx, column, ops.set, [...at, 'set'], refs)
    : current;
  if (ops.remove !== undefined && isRef(column, ops.remove)) {
    const { expr: removed } = dataRef(
      ctx,
      refs.scope,
      ops.remove,
      [...at, 'remove'],
      element(),
      refs.model,
    );
    expr = sql`array_remove(${expr}, ${removed}${cast(ctx, elementType)})`;
  } else if (ops.remove !== undefined) {
    if (Array.isArray(ops.remove)) {
      refuseElementRefs(column, ops.remove, [...at, 'remove'], refs);
    }
    // One array_remove per element, each element its own parameter — so a
    // list rides indexed paths and a bare element its own.
    const removes = Array.isArray(ops.remove)
      ? ops.remove.map((element, index) => [element, [...at, 'remove', index]])
      : [[ops.remove, [...at, 'remove']]];
    const family = elementFamily(column);
    for (const [element, elementAt] of removes as [unknown, Path][]) {
      if (element !== null) {
        refuseFamily(ctx, column, family, element, elementAt);
      }
      // A JSON element binds as a document, as a json column's value does.
      const transform = family === 'date'
        ? dateParam(ctx, column)
        : family === 'json'
        ? jsonParam(ctx, elementAt)
        : undefined;
      const bound = transform === undefined || element === null
        ? param(ctx, elementAt, element)
        : param(ctx, elementAt, element, { transform });
      expr = sql`array_remove(${expr}, ${bound}${cast(ctx, elementType)})`;
    }
  }
  if (ops.push !== undefined && isRef(column, ops.push)) {
    const pushed = dataRef(
      ctx,
      refs.scope,
      ops.push,
      [...at, 'push'],
      [element(), own()],
      refs.model,
    );
    const list = pushed.cls === own()
      ? pushed.expr
      : sql`array[${pushed.expr}]`;
    expr = sql`array_cat(coalesce(${expr}, '{}'), ${list}${
      cast(ctx, paramCast(column))
    })`;
  } else if (ops.push !== undefined) {
    if (Array.isArray(ops.push)) {
      refuseElementRefs(column, ops.push, [...at, 'push'], refs);
    }
    const pushAt = [...at, 'push'];
    expr = sql`array_cat(coalesce(${expr}, '{}'), ${
      param(ctx, pushAt, ops.push, {
        transform: (value) => {
          // An array is the list form — on a JSON list too, where pushing
          // one array document is `push: [[…]]`.
          if (Array.isArray(value)) {
            checkElements(ctx, column, value, pushAt);
            return literal(value, pushAt);
          }
          checkElements(ctx, column, [value], pushAt, true);
          return literal([value], pushAt);
        },
      })
    }${cast(ctx, paramCast(column))})`;
  }
  return expr;
}

/** JSON `patch` (specs/mutation-payloads.md): ordered chained jsonb_set with
 * create_missing on, missing parents created first; paths are dotted Shape
 * paths (`.a.b` → '{a,b}') — shape bits, spliced as constant text-array
 * parameters. A `json`-typed column round-trips through jsonb. */
function jsonPatch(
  ctx: Ctx,
  column: ColumnMeta,
  current: Fragment,
  patches: { path: PatchSegment[]; value: unknown }[],
  at: Path,
): Fragment {
  const { sql } = ctx;
  let expr = column.pgType === 'json' ? sql`${current}::jsonb` : current;
  patches.forEach((patch, index) => {
    const segments = patch.path.map(String);
    const valueAt = [...at, 'patch', index, 'value'];
    const value = param(ctx, valueAt, patch.value, {
      transform: jsonParam(ctx, valueAt),
    });
    if (segments.length === 1) {
      expr = sql`jsonb_set(${expr}, ${
        sql.array(segments)
      }::text[], ${value}::jsonb, true)`;
      return;
    }
    // `jsonb_set` creates only the last key: under a missing parent it
    // returns the document unchanged (B127). The path is shape-derived, so
    // every parent is an object or an array — create each missing one
    // first, an array when the next segment is an index (a number: B307,
    // where an object key '0' made its missing parent an array). The
    // document is named once, in a sub-select, so the chain never repeats it.
    let set = sql`d`;
    for (let depth = 1; depth < segments.length; depth++) {
      const prefix = sql`${sql.array(segments.slice(0, depth))}::text[]`;
      const empty = typeof patch.path[depth] === 'number'
        ? sql`'[]'::jsonb`
        : sql`'{}'::jsonb`;
      set =
        sql`jsonb_set(${set}, ${prefix}, coalesce(d #> ${prefix}, ${empty}), true)`;
    }
    expr = sql`(select jsonb_set(${set}, ${
      sql.array(segments)
    }::text[], ${value}::jsonb, true) from (select ${expr} as d) as __doc)`;
  });
  return column.pgType === 'json' ? sql`(${expr})::json` : expr;
}

/** The op names a family answers to — the message's half of `isOpObject`. */
function opsOf(family: string): string[] {
  if (family.startsWith('scalarList:')) return LIST_OPS;
  if (family === 'json') return JSON_OPS;
  return NUMERIC_OPS;
}

/** True when an update value is an op object rather than a replacement, per
 * the column's family: non-array objects on list/numeric columns, and the
 * `patch`-keyed object on JSON columns (`Json<T>` rejects shapes with an own
 * `patch` key, so the discriminant is unambiguous). Exported so payload
 * validation branches exactly where compilation does
 * (specs/validators.md "Update ops"). */
export function isOpObject(column: ColumnMeta, value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  // A codec column's value is its carrier, whole (B358).
  if (column.codec !== undefined) return false;
  if (value instanceof Date || value instanceof Uint8Array) return false;
  const family = column.decode;
  if (family.startsWith('scalarList:')) return true;
  if (family === 'json') return 'patch' in value;
  if (family === 'number' || family === 'bigint' || family === 'decimal') {
    return true;
  }
  return false;
}

/** The right-hand side of one SET assignment (or the equivalent expression in
 * an upsert's SELECT): a replacement value, or the column's op object applied
 * to `current` — the reference the ops read the existing value through. The
 * value sits at `at`. */
export function updateValue(
  ctx: Ctx,
  column: ColumnMeta,
  current: Fragment,
  value: unknown,
  at: Path,
  refs: DataRefs,
): Fragment {
  if (!isOpObject(column, value) || isRef(column, value)) {
    return writeValue(ctx, column, value, at, refs);
  }
  const ops = value as Rec;
  const family = column.decode;
  if (family.startsWith('scalarList:')) {
    checkOps(ops, at, LIST_OPS, 'list');
    if (
      ops.set !== undefined && !Array.isArray(ops.set) &&
      !isRef(column, ops.set)
    ) {
      throw new CosmoError({
        reason: 'invalid-query',
        message: `cosmo: \`${
          showPath([...at, 'set'])
        }\` must be an array, got ${
          showValue(ops.set)
        } — \`set\` replaces the whole list (docs/postgres-types/arrays.md)`,
      });
    }
    return listUpdate(ctx, column, current, ops, at, refs);
  }
  if (family === 'json') {
    checkOps(ops, at, JSON_OPS, 'Json');
    return jsonPatch(ctx, column, current, checkPatches(ops.patch, at), at);
  }
  checkOps(ops, at, NUMERIC_OPS, 'numeric');
  return numericUpdate(ctx, column, current, ops, at, refs);
}
