// WHERE compilation: the per-family operator matrix (src/types/operators.ts
// is the authored surface; metadata decode families pick the roster), the
// logical closers, and relation predicates as EXISTS subqueries. Everything
// composes into the enclosing single statement. Every query value reaches
// its fragment through `param` with its path in the query object
// (specs/statement-cache.md "Values and shape"); an operand that names a
// column instead (specs/column-refs.md) reaches it through `refAt`, never a
// parameter.
import type { Fragment, Sql } from 'postgres';
import type { ColumnMeta, DecodeFamily } from '../types/metadata.ts';
import type { RuntimeRelation } from './arms.ts';
import { CosmoError } from './errors.ts';
import {
  colRef,
  conjunction,
  constant,
  type Ctx,
  FALSE,
  filterDepth,
  foldLogic,
  i18nLateral,
  joinFragments,
  langParam,
  markLang,
  nearestName,
  negateTerm,
  param,
  params,
  type Path,
  recordReads,
  refuseNotArray,
  relationJoin,
  type Scope,
  showPath,
  showValue,
  subjectAt,
  type Term,
  termClause,
  undefinedFilter,
  underNot,
  unorderable,
  userFragment,
  visibilityPredicate,
} from './context.ts';
import { columnOf, type RuntimeModel } from './schema.ts';
import { recordAllColumns, typesOf } from './footprint.ts';
import { refKeyOf } from './ref-shape.ts';
import {
  comparable,
  equalityOperator,
  extensionOperator,
  filterCast,
  isCustomDate,
  paramCast,
  postgis,
} from './qualify.ts';
import {
  dateParam,
  exactIso,
  expectedOf,
  isFraction,
  isIntegerColumn,
  jsonUnserializable,
  raggedAt,
  UNKNOWN_OID,
} from './intake.ts';
import {
  classOf,
  type RefOperand,
  refOperand,
  type RefSite,
  refusedRef,
} from './refs.ts';
import { lookup } from './lookup.ts';
import { JsonNull } from './json-null.ts';
import { codecOperand } from './payload.ts';

interface OpEnv {
  ctx: Ctx;
  expr: Fragment;
  column: ColumnMeta;
  /** Path of the condition object the operators are read from. */
  at: Path;
  /** Model key the condition belongs to — the message's subject. */
  model: string;
  /** What a column reference here resolves against (refs.ts#RefSite);
   * undefined inside JSON, where the keys are the document's own. */
  refs?: RefSite;
  /** What `isNull` tests, when it is not `expr`: a JSON leaf's is the key
   * itself, missing or JSON `null` (B265), never the typed leaf, which is
   * NULL for every other JSON type too. */
  nullTest?: (isNull: boolean) => Fragment;
}

/** `value` sits at `at` in the query. A builder may fold to TRUE
 * (`undefined`) or FALSE: `in: []` holds for no row, `notIn: []` for every
 * one, NULL included (`= any('{}')` is false). */
type OpBuilder = (env: OpEnv, value: unknown, at: Path) => Term;
type Roster = Record<string, OpBuilder>;

// ---------------------- operator values (B69) ----------------------

// An operator's value has a shape its own compilation depends on, and the
// roster used to hand whatever arrived straight to the helper: `in: 5` died
// in `values.map`, `contains: null` in `replaceAll`, `$sql: 'x'` in
// `build is not a function`. This is not the database's judgement to make
// (specs/errors.md leaves *values* to Postgres) — these never reach it.

function refuse(
  env: OpEnv,
  at: Path,
  expected: string,
  value: unknown,
): never {
  throw new CosmoError({
    reason: 'invalid-query',
    message: `cosmo: ${
      subjectAt(env.ctx, env.model, at)
    } expects ${expected}, got ${showValue(value)}`,
  });
}

/** Wrap a builder with the shape its value must have. */
function shaped(
  expected: string,
  ok: (value: unknown) => boolean,
  build: OpBuilder,
): OpBuilder {
  return (env, value, at) => {
    if (!ok(value)) refuse(env, at, expected, value);
    return build(env, value, at);
  };
}

const isArray = (value: unknown) => Array.isArray(value);
const isString = (value: unknown) => typeof value === 'string';

const listOf = (build: OpBuilder) => shaped('an array', isArray, build);
const textOf = (build: OpBuilder) => shaped('a string', isString, build);

// ---------------------- column references (specs/column-refs.md) ----------

/** The reference operand at `at`, resolved — or undefined for a value, which
 * the builder binds. The position takes the subject's class, a list of it
 * (`in`), or the class `want` names (a range's element, a distance); only
 * equality takes `nullsEqual`. */
function refAt(
  env: OpEnv,
  value: unknown,
  at: Path,
  position: 'value' | 'equality' | 'list' = 'value',
  want?: string,
): RefOperand | undefined {
  if (env.refs === undefined || refKeyOf(value) === undefined) {
    return undefined;
  }
  const own = classOf(env.column)!;
  return refOperand(
    env.ctx,
    env.refs,
    value,
    at,
    want ?? (position === 'list' ? `list:${own}` : own),
    env.model,
    position === 'equality',
  );
}

/** An operator whose value is an object of operands (`dWithin`'s `from` and
 * `distance`) takes a reference in each of them, never as the whole. */
function operandsObject(env: OpEnv, value: unknown, at: Path): void {
  if (env.refs !== undefined && refKeyOf(value) !== undefined) {
    refusedRef(env.model, at, {
      refused: 'it takes { from, distance }, and either may be a reference',
    });
  }
}

/** Synthetic column meta for derived numeric expressions (lengths, counts) —
 * only pgType is consulted, for list casts. */
export const NUMBER_COLUMN: ColumnMeta = {
  column: '',
  pgType: 'int8',
  decode: 'number',
  nullable: false,
  auto: false,
  generated: false,
};

/** The same for a `float8` aggregate (a plain numeric `avg` / `sum`): an
 * `in` list casts to `float8[]`, so `in: [1.5]` is not refused by an
 * `int8[]` cast as it was. */
export const FLOAT_COLUMN: ColumnMeta = { ...NUMBER_COLUMN, pgType: 'float8' };

// ---------------------- parameter shaping ----------------------

/** Postgres array-literal text for a JS array. Rendered by the compiler
 * rather than through the driver's `sql.array`: its serializer for array
 * types depends on the per-connection type fetch having completed, so a
 * fresh connection's first statement would send bare elements. */
export function arrayLiteral(values: readonly unknown[]): string {
  const parts = values.map((value) => {
    if (value === null) return 'NULL';
    // A multi-dimensional list value (B147), rectangular by intake.
    if (Array.isArray(value)) return arrayLiteral(value);
    const text = value instanceof Date
      ? exactIso(value)
      : value instanceof Uint8Array
      ? `\\x${
        Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join('')
      }`
      : String(value);
    return text.includes('\\') || text.includes('"')
      ? `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
      : `"${text}"`;
  });
  return `{${parts.join(',')}}`;
}

/** `<expr> = any($1::<type>[])` — the array rides as literal text and the
 * explicit cast resolves it, so the server never has to infer an anyarray
 * type. `pgType` comes from format_type() via the metadata, so the text is
 * generated, not user input. `element` maps each element before the literal
 * renders (range values). */
function anyList(
  env: OpEnv,
  values: unknown[],
  at: Path,
  negate: boolean,
  element?: (value: unknown, at: Path) => unknown,
): Term {
  const { sql } = env.ctx;
  if (values.length === 0) return negate ? undefined : FALSE;
  // A CustomSql `Date` list binds as `unknown`, read as an array of the
  // expression's own type (qualify.ts#isCustomDate).
  const untyped = isCustomDate(env.column);
  const cast = untyped
    ? sql``
    : sql.unsafe(`::${filterCast(env.ctx, env.column)}[]`);
  const checked = checkedElements(env, env.column.decode, at);
  const literal = element === undefined
    ? (value: unknown) => arrayLiteral(checked(value))
    : (value: unknown) =>
      arrayLiteral(
        checked(value).map((item, index) => element(item, [...at, index])),
      );
  const transform = untyped
    ? (value: unknown) => sql.typed(literal(value), UNKNOWN_OID)
    : literal;
  const list = sql`${param(env.ctx, at, values, { transform })}${cast}`;
  const eq = sql.unsafe(equalityOperator(env.column, '='));
  return negate
    ? sql`not (${env.expr} ${eq} any(${list}))`
    : sql`${env.expr} ${eq} any(${list})`;
}

/** One `jsonb[]` / `json[]` element as the array literal carries it: its
 * document text — the `JsonNull` sentinel the document `null`, a bare
 * `null` the SQL NULL element. */
export function jsonElement(value: unknown, at: Path): unknown {
  if (value === null) return null;
  if (value === JsonNull) return 'null';
  refuseUnserializable(value, at);
  return JSON.stringify(value);
}

/** A list's elements, each checked against `family` (B139, B144). Runs
 * inside the parameter transform: the statement cache keys a list as one
 * value, so a hit binds elements no compile has seen. A number on a date
 * column is epoch milliseconds, the `Date` it makes. A list column's value
 * (`nested`) may be multi-dimensional, rectangular, with the leaves checked
 * (B147); an `in` list's elements are the column's own scalars. */
function checkedElements(
  env: OpEnv,
  family: string,
  at: Path,
  nested = false,
): (value: unknown) => unknown[] {
  const leaf = (element: unknown, path: Path): unknown => {
    if (element === null) return element;
    if (nested && Array.isArray(element)) {
      return element.map((inner, index) => leaf(inner, [...path, index]));
    }
    const expected = expectedOf(env.ctx, env.column, family, element);
    if (expected !== undefined) refuse(env, path, expected, element);
    return family === 'date' && typeof element === 'number'
      ? new Date(element)
      : element;
  };
  return (value) => {
    const list = value as unknown[];
    const ragged = nested ? raggedAt(list) : undefined;
    if (ragged !== undefined) {
      refuse(
        env,
        [...at, ...ragged],
        'an element shaped like its siblings (a multi-dimensional list is rectangular)',
        path(list, ragged),
      );
    }
    return list.map((element, index) => leaf(element, [...at, index]));
  };
}

/** The value at `path` below `list`. */
function path(list: unknown[], at: number[]): unknown {
  return at.reduce<unknown>(
    (value, index) => (value as unknown[])[index],
    list,
  );
}

function likeEscape(value: string): string {
  return value.replaceAll(/[\\%_]/g, (char) => `\\${char}`);
}

const likeContains = (value: unknown) => `%${likeEscape(value as string)}%`;
const likeStartsWith = (value: unknown) => `${likeEscape(value as string)}%`;
const likeEndsWith = (value: unknown) => `%${likeEscape(value as string)}`;
const likeExact = (value: unknown) => likeEscape(value as string);

// ---------------------- shared builders ----------------------

/** `a = b` against a column, or `a is not distinct from b` under
 * `nullsEqual` (specs/column-refs.md "Nulls"). */
function equalRef(env: OpEnv, ref: RefOperand, negate: boolean): Fragment {
  const { sql } = env.ctx;
  if (ref.nullsEqual) {
    // `is [not] distinct from` resolves `=` through the path; an extension
    // type's own operator is spelled out, null-safe by hand (B142).
    if (env.column.eqSchema !== undefined) {
      const eq = sql.unsafe(equalityOperator(env.column, '='));
      const same =
        sql`((${env.expr} is null and ${ref.expr} is null) or coalesce(${env.expr} ${eq} ${ref.expr}, false))`;
      return negate ? sql`not ${same}` : same;
    }
    return negate
      ? sql`${env.expr} is distinct from ${ref.expr}`
      : sql`${env.expr} is not distinct from ${ref.expr}`;
  }
  const op = sql.unsafe(equalityOperator(env.column, negate ? '<>' : '='));
  return sql`${env.expr} ${op} ${ref.expr}`;
}

/** `in` / `notIn`: a list of values, or a list column — `a = any(b)`, no
 * cast: the cross-type `= any` takes the element pairs `=` takes.
 * `element` maps each value before its literal renders (Opaque's codec). */
function inList(
  negate: boolean,
  element?: (env: OpEnv) => (value: unknown, at: Path) => unknown,
): OpBuilder {
  return (env, value, at) => {
    const ref = refAt(env, value, at, 'list');
    const { sql } = env.ctx;
    if (ref !== undefined) {
      return negate
        ? sql`not (${env.expr} = any(${ref.expr}))`
        : sql`${env.expr} = any(${ref.expr})`;
    }
    if (!isArray(value)) refuse(env, at, 'an array', value);
    return anyList(env, value as unknown[], at, negate, element?.(env));
  };
}

/** A plain value against a scalar column, checked for what the driver does
 * with it. A JS boolean or Date binds typed (bool, timestamptz), so against
 * any other family it was a raw `42883` "operator does not exist: integer =
 * boolean"; a date value the driver cannot parse was a `RangeError` from
 * inside its serializer (B136). The driver's own serializers take anything
 * for the rest: `'true'` against a boolean bound `false` (B139), and an
 * object against a text column its `[object Object]` (B144). These break in
 * binding, before Postgres judges anything, so they are shapes, not values
 * (specs/errors.md). */
function scalarValue(env: OpEnv, value: unknown, at: Path): unknown {
  const family = env.column.decode;
  // A JSON leaf compares through its mode's cast (`#>> '{}'`, `::boolean`),
  // not the column's family: the mode's roster already typed its value.
  if (family === 'json') return value;
  if (value === null) return value;
  const expected = expectedOf(env.ctx, env.column, family, value);
  if (expected !== undefined) refuse(env, at, expected, value);
  return value;
}

/** How an ordering operator binds a fraction against an integer column
 * (B150): `gt` / `lte` the floor, `gte` / `lt` the ceiling — for integers
 * exactly Postgres's numeric comparison, and the column's index still
 * serves it (a `::numeric` cast would not). */
type Rounding = (value: number) => number;

/** A plain value's parameter: on a date-family column, text cast to the
 * column's type — zone-free on a `date` or naive column (B138), where a
 * `Date` bound as `timestamptz` was converted in the session's `TimeZone`,
 * and exact to the microsecond on every one (B146). On an
 * integer column, a fraction is rounded by `round` (an ordering operator)
 * or refused (equality). */
/** A value of the column `prop` as a typed operand — what a value cursor
 * (B275) compares its keys against: checked as a filter value on that
 * column is, and cast to the column's type, since a bare parameter alone in
 * `$1 is null` has none Postgres can infer. */
export function columnValue(
  ctx: Ctx,
  model: RuntimeModel,
  prop: string,
  value: unknown,
  at: Path,
): Fragment {
  const column = columnOf(model, prop);
  const env: OpEnv = { ctx, expr: ctx.sql`null`, column, at, model: model.key };
  const operand = valueParam(env, value, at);
  // A date binds cast already (intake.ts#dateParam). A value cursor never
  // reaches a custom column (compile.ts#valueCursorInput refuses it).
  return column.decode === 'date' && value !== null
    ? operand
    : ctx.sql`(${operand})::${ctx.sql.unsafe(filterCast(ctx, column))}`;
}

function valueParam(
  env: OpEnv,
  value: unknown,
  at: Path,
  round?: Rounding,
): Fragment {
  const { ctx, column } = env;
  const whole = column.decode !== 'date' && isIntegerColumn(ctx, column);
  const shape = (value: unknown) =>
    round !== undefined && isFraction(value) ? round(value) : value;
  const checked = scalarValue(env, whole ? shape(value) : value, at);
  if (checked === null) return param(ctx, at, checked);
  if (column.decode !== 'date') {
    // The fraction check runs on every execution: the statement cache keys
    // every number alike, so a hit binds one no compile has seen.
    if (whole) {
      return param(ctx, at, value, {
        transform: (value) => scalarValue(env, shape(value), at),
      });
    }
    // A CustomSql number compares as `float8` (B341): left to infer, an
    // integer expression took `2.5` as integer input and Postgres refused.
    return column.custom === 'sql' && column.decode === 'number'
      ? ctx.sql`${param(ctx, at, checked)}::float8`
      : param(ctx, at, checked);
  }
  // A date string's parse is re-checked on every execution, for the same
  // reason. Every date binds as text cast to the column's type
  // (intake.ts#dateParam).
  const date = dateParam(ctx, column);
  const transform = (value: unknown) => {
    scalarValue(env, value, at);
    return date(value);
  };
  if (isCustomDate(column)) return param(ctx, at, checked, { transform });
  return ctx.sql`${param(ctx, at, checked, { transform })}${
    ctx.sql.unsafe(`::${filterCast(ctx, column)}`)
  }`;
}

const identityOps: Roster = {
  eq: (env, value, at) => {
    const ref = refAt(env, value, at, 'equality');
    if (ref !== undefined) return equalRef(env, ref, false);
    return env.ctx.sql`${env.expr} = ${valueParam(env, value, at)}`;
  },
  neq: (env, value, at) => {
    const ref = refAt(env, value, at, 'equality');
    if (ref !== undefined) return equalRef(env, ref, true);
    return env.ctx.sql`${env.expr} <> ${valueParam(env, value, at)}`;
  },
  in: inList(false),
  notIn: inList(true),
};

/** One ordering operator: its SQL spelling against a value or a column. */
function compareOp(
  round: Rounding,
  build: (env: OpEnv, operand: Fragment) => Fragment,
): OpBuilder {
  return (env, value, at) =>
    build(
      env,
      refAt(env, value, at)?.expr ?? valueParam(env, value, at, round),
    );
}

const compareOps: Roster = {
  ...identityOps,
  lt: compareOp(
    Math.ceil,
    (env, operand) => env.ctx.sql`${env.expr} < ${operand}`,
  ),
  lte: compareOp(
    Math.floor,
    (env, operand) => env.ctx.sql`${env.expr} <= ${operand}`,
  ),
  gt: compareOp(
    Math.floor,
    (env, operand) => env.ctx.sql`${env.expr} > ${operand}`,
  ),
  gte: compareOp(
    Math.ceil,
    (env, operand) => env.ctx.sql`${env.expr} >= ${operand}`,
  ),
};

/** A string operator whose value is text: against a column (`byRef`) or a
 * string value (`byValue`). The subject is a string column, so the operand
 * class is the subject's own. A pattern operator reads a `character(n)`
 * subject as `text` (B266): `bpchar`'s `=` and `char_length` ignore the
 * trailing blanks, its LIKE keeps them, so `endsWith: 'a'` missed the `'a'`
 * that `eq: 'a'` matches. */
function textOp(
  byRef: (env: OpEnv, operand: Fragment) => Fragment,
  byValue: OpBuilder,
  pattern = true,
): OpBuilder {
  const checked = textOf(byValue);
  return (env, value, at) => {
    const subject = pattern ? padless(env) : env;
    const ref = refAt(env, value, at);
    return ref === undefined
      ? checked(subject, value, at)
      : byRef(subject, ref.expr);
  };
}

/** `env` with a blank-padded subject read as `text`. */
function padless(env: OpEnv): OpEnv {
  const type = typesOf(env.ctx.schema)(env.column);
  return /^(character(\(\d+\))?|bpchar)$/.test(type)
    ? { ...env, expr: env.ctx.sql`(${env.expr})::text` }
    : env;
}

// Against a column, `contains` / `startsWith` / `endsWith` take the other
// column as literal text — there is no escaping a value the statement never
// sees, so they are the string functions, not LIKE; `like` / `iLike` /
// `similarTo` take it as the pattern it is (specs/column-refs.md).
/** Text ordering (B116): the column's collation decides, as it does for
 * `orderBy` and `_min` / `_max` over the same column. */
function textCompare(operator: string): OpBuilder {
  const op = (env: OpEnv, operand: Fragment) =>
    env.ctx.sql`${env.expr} ${env.ctx.sql.unsafe(operator)} ${operand}`;
  return textOp(
    op,
    (env, value, at) => op(env, param(env.ctx, at, value)),
    false,
  );
}

/** `op` refused on a column under a nondeterministic collation (B309):
 * Postgres has no `ILIKE` there ("nondeterministic collations are not
 * supported for ILIKE", a bare 0A000) on any version. The artifact records
 * the collation, so the refusal comes first and names what works. `LIKE`
 * stays the server's to judge: PG 18 runs it, 13–17 refuse it. */
function caseFolding(op: OpBuilder): OpBuilder {
  return (env, value, at) => {
    if (env.column.nondeterministic === true) {
      throw new CosmoError({
        reason: 'invalid-query',
        message: `cosmo: ${
          subjectAt(env.ctx, env.model, at)
        } is a case-insensitive pattern operator, and the column's collation is nondeterministic — Postgres has no ILIKE under one. \`eq\` already compares under the column's collation (case-insensitively, for a case-insensitive one); for another comparison, write it with $sql and an explicit COLLATE (docs/querying/filters.md)`,
      });
    }
    return op(env, value, at);
  };
}

const stringOps: Roster = {
  ...identityOps,
  lt: textCompare('<'),
  lte: textCompare('<='),
  gt: textCompare('>'),
  gte: textCompare('>='),
  contains: textOp(
    (env, operand) => env.ctx.sql`strpos(${env.expr}, ${operand}) > 0`,
    (env, value, at) =>
      env.ctx.sql`${env.expr} like ${
        param(env.ctx, at, value, { transform: likeContains })
      }`,
  ),
  startsWith: textOp(
    (env, operand) => env.ctx.sql`starts_with(${env.expr}, ${operand})`,
    (env, value, at) =>
      env.ctx.sql`${env.expr} like ${
        param(env.ctx, at, value, { transform: likeStartsWith })
      }`,
  ),
  endsWith: textOp(
    (env, operand) =>
      env.ctx.sql`right(${env.expr}, char_length(${operand})) = ${operand}`,
    (env, value, at) =>
      env.ctx.sql`${env.expr} like ${
        param(env.ctx, at, value, { transform: likeEndsWith })
      }`,
  ),
  // The same three, case-insensitive (B166): `ilike` over the escaped
  // value, so a `%` or `_` from a request is a character, not a wildcard —
  // the escaping Prisma's `mode: 'insensitive'` has and raw `iLike` lacks.
  // Case-insensitive equality (B217): the same `ilike` over the escaped
  // value with no wildcard around it, so the collation and the case folding
  // are `iContains`'s own — and an input of `%` matches only `%`.
  iEq: caseFolding(textOp(
    (env, operand) => env.ctx.sql`lower(${env.expr}) = lower(${operand})`,
    (env, value, at) =>
      env.ctx.sql`${env.expr} ilike ${
        param(env.ctx, at, value, { transform: likeExact })
      }`,
  )),
  iContains: caseFolding(textOp(
    (env, operand) =>
      env.ctx.sql`strpos(lower(${env.expr}), lower(${operand})) > 0`,
    (env, value, at) =>
      env.ctx.sql`${env.expr} ilike ${
        param(env.ctx, at, value, { transform: likeContains })
      }`,
  )),
  iStartsWith: caseFolding(textOp(
    (env, operand) =>
      env.ctx.sql`starts_with(lower(${env.expr}), lower(${operand}))`,
    (env, value, at) =>
      env.ctx.sql`${env.expr} ilike ${
        param(env.ctx, at, value, { transform: likeStartsWith })
      }`,
  )),
  iEndsWith: caseFolding(textOp(
    (env, operand) =>
      env.ctx
        .sql`right(lower(${env.expr}), char_length(${operand})) = lower(${operand})`,
    (env, value, at) =>
      env.ctx.sql`${env.expr} ilike ${
        param(env.ctx, at, value, { transform: likeEndsWith })
      }`,
  )),
  like: textOp(
    (env, operand) => env.ctx.sql`${env.expr} like ${operand}`,
    (env, value, at) =>
      env.ctx.sql`${env.expr} like ${param(env.ctx, at, value)}`,
  ),
  iLike: caseFolding(textOp(
    (env, operand) => env.ctx.sql`${env.expr} ilike ${operand}`,
    (env, value, at) =>
      env.ctx.sql`${env.expr} ilike ${param(env.ctx, at, value)}`,
  )),
  similarTo: textOp(
    (env, operand) => env.ctx.sql`${env.expr} similar to ${operand}`,
    (env, value, at) =>
      env.ctx.sql`${env.expr} similar to ${param(env.ctx, at, value)}`,
  ),
  length: (env, value, at) =>
    compileOps(
      {
        ctx: env.ctx,
        expr: env.ctx.sql`char_length(${env.expr})`,
        column: NUMBER_COLUMN,
        at,
        model: env.model,
        refs: env.refs,
      },
      compareOps,
      value as Record<string, unknown>,
    ),
};

const booleanOps: Roster = {
  eq: identityOps.eq,
  neq: identityOps.neq,
};

// ------------- Extensible scalars (specs/extensible-scalars.md) -------------

/** The text form of an Opaque value: the registered codec's `serialize`, or
 * the value's own string form for text-carried columns. */
export function opaqueText(
  ctx: Ctx,
  column: ColumnMeta,
): (value: unknown) => unknown {
  const codec = ctx.schema.scalars.get(column.pgType);
  return codec === undefined
    ? (value) => String(value)
    : (value) => codec.serialize(value);
}

/** The pgvector literal (`[1,2,3]`) of a number[] value, after the dimension
 * check against the column's recorded `dims`. Runs inside the parameter
 * transform, so a cached statement re-checks every execution. */
export function vectorLiteral(column: ColumnMeta): (value: unknown) => unknown {
  return (value) => {
    if (!Array.isArray(value) || value.some((n) => typeof n !== 'number')) {
      throw new CosmoError({
        reason: 'invalid-query',
        message:
          `cosmo: column '${column.column}' expects an array of numbers, got ${
            showValue(value)
          }`,
      });
    }
    const values = value as number[];
    if (column.dims !== undefined && values.length !== column.dims) {
      throw new CosmoError({
        reason: 'invalid-query',
        message:
          `cosmo: column '${column.column}' expects ${column.dims} dimensions, got ${values.length}`,
      });
    }
    return `[${values.join(',')}]`;
  };
}

/** Distance operator per metric (pgvector's own definitions — `<#>` is the
 * NEGATIVE inner product). */
const VECTOR_OPERATORS: Record<string, string> = lookup({
  l2: '<->',
  cosine: '<=>',
  innerProduct: '<#>',
  l1: '<+>',
});

/** `column <op> $from::vector` for a metric (default l2) — or, when `from`
 * names a column (`operand`), `column <op> other`, uncast. */
export function vectorDistance(
  ctx: Ctx,
  column: ColumnMeta,
  expr: Fragment,
  from: unknown,
  metric: unknown,
  at: Path,
  operand?: Fragment,
): Fragment {
  const operator = VECTOR_OPERATORS[(metric as string | undefined) ?? 'l2'];
  if (operator === undefined) {
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: unknown vector metric '${metric}'`,
    });
  }
  const { sql } = ctx;
  return sql`${expr} ${
    sql.unsafe(extensionOperator(ctx, 'vector', operator))
  } ${
    operand ??
      sql`${param(ctx, at, from, { transform: vectorLiteral(column) })}${
        sql.unsafe(`::${paramCast(column)}`)
      }`
  }`;
}

/** Identity ops over the codec's text form, cast to the column's type — the
 * parameter is text, and Postgres infers nothing for an unknown type in a
 * CTE-fed position. */
// Against a column the operand is the column itself, of the same type — no
// codec and no cast.
function opaqueValue(env: OpEnv, value: unknown, at: Path): Fragment {
  return env.ctx.sql`${
    param(env.ctx, at, scalarValue(env, value, at), {
      transform: opaqueText(env.ctx, env.column),
    })
  }${env.ctx.sql.unsafe(`::${paramCast(env.column)}`)}`;
}

/** Equality on a type Postgres has no `=` for — the geometric types and
 * `xml`, or an array of one (B374): the types offer the identity ops on
 * every Opaque column, and the comparison was a raw `42883`. `groupBy`'s
 * wording. A `json` column never reaches it (jsonEquality has its own); a
 * `json[]` an older `pull` carried as Opaque has no `=` either. */
function refuseNoEquality(env: OpEnv, at: Path): void {
  if (!unorderable(env.column)) return;
  throw new CosmoError({
    reason: 'invalid-query',
    message: `cosmo: ${
      subjectAt(env.ctx, env.model, at)
    }: Postgres has no equality operator for ${env.column.pgType}`,
  });
}

const opaqueOps: Roster = {
  eq: (env, value, at) => {
    refuseNoEquality(env, at);
    const ref = refAt(env, value, at, 'equality');
    if (ref !== undefined) return equalRef(env, ref, false);
    return env.ctx.sql`${env.expr} ${
      env.ctx.sql.unsafe(equalityOperator(env.column, '='))
    } ${opaqueValue(env, value, at)}`;
  },
  neq: (env, value, at) => {
    refuseNoEquality(env, at);
    const ref = refAt(env, value, at, 'equality');
    if (ref !== undefined) return equalRef(env, ref, true);
    return env.ctx.sql`${env.expr} ${
      env.ctx.sql.unsafe(equalityOperator(env.column, '<>'))
    } ${opaqueValue(env, value, at)}`;
  },
  in: opaqueList(false),
  notIn: opaqueList(true),
};

/** `in` / `notIn` on an Opaque column. One whose type is an array
 * (`mood[]`, which `pull` carries as Opaque) has no list form: `= any()`
 * over an array of arrays iterates the scalars, and was a raw `42883`
 * `mood[] = mood` (B150). */
function opaqueList(negate: boolean): OpBuilder {
  const build = inList(negate, (env) => opaqueText(env.ctx, env.column));
  return (env, value, at) => {
    refuseNoEquality(env, at);
    if (env.column.pgType.endsWith('[]')) {
      throw new CosmoError({
        reason: 'invalid-query',
        message: `cosmo: ${
          subjectAt(env.ctx, env.model, at)
        }: an array column (${env.column.pgType}) takes no \`in\` / \`notIn\` list — write an \`OR\` of equalities, one per array`,
      });
    }
    return build(env, value, at);
  };
}

/** Identity ops on a codec column (B358): each operand is a carrier,
 * serialized and encoded as a write of the column encodes it, on every
 * bind. A list is one operand per element (`in (…)`, not `= any(…)`): the
 * stored family decides the encoding, a json document or an array
 * included. A `json` column has no `=` of its own; it compares as `jsonb`.
 * No reference: a carrier is no other column's. */
function codecSide(env: OpEnv, operand: Fragment): Fragment {
  return env.column.pgType === 'json'
    ? env.ctx.sql`(${operand})::jsonb`
    : operand;
}

function codecArg(env: OpEnv, value: unknown, at: Path): Fragment {
  return codecSide(
    env,
    codecOperand(env.ctx, env.column, value, at, env.model),
  );
}

function codecEquality(negate: boolean): OpBuilder {
  return (env, value, at) =>
    env.ctx.sql`${codecSide(env, env.expr)} ${
      env.ctx.sql.unsafe(equalityOperator(env.column, negate ? '<>' : '='))
    } ${codecArg(env, value, at)}`;
}

function codecList(negate: boolean): OpBuilder {
  return (env, value, at) => {
    if (!isArray(value)) refuse(env, at, 'an array', value);
    const values = value as unknown[];
    if (values.length === 0) return negate ? undefined : FALSE;
    const { sql } = env.ctx;
    const items = joinFragments(
      env.ctx,
      values.map((item, index) => codecArg(env, item, [...at, index])),
      ', ',
    );
    return sql`${codecSide(env, env.expr)} ${
      negate ? sql`not in` : sql`in`
    } (${items})`;
  };
}

const codecOps: Roster = {
  eq: codecEquality(false),
  neq: codecEquality(true),
  in: codecList(false),
  notIn: codecList(true),
};

/** A distance operand: a number, or a numeric column. */
function distanceOf(env: OpEnv, distance: unknown, at: Path): Fragment {
  return refAt(env, distance, at, 'value', 'numeric')?.expr ??
    param(env.ctx, at, distance);
}

const vectorOps: Roster = {
  dWithin: (env, value, at) => {
    withinOperands(env, value, at);
    const { from, distance, metric } = value as {
      from: unknown;
      distance: unknown;
      metric?: unknown;
    };
    const fromAt = [...at, 'from'];
    return env.ctx.sql`${
      vectorDistance(
        env.ctx,
        env.column,
        env.expr,
        from,
        metric,
        fromAt,
        refAt(env, from, fromAt)?.expr,
      )
    } <= ${distanceOf(env, distance, [...at, 'distance'])}`;
  },
};

// ---------------------- PostGIS (specs/postgis.md) ----------------------

/** The GeoJSON text of a geo carrier, `srid` stripped (it rides beside the
 * GeoJSON members — specs/postgis.md). */
export function geoJsonOf(value: unknown): string {
  const { srid: _srid, ...shape } = value as { srid?: number };
  return JSON.stringify(shape);
}

/** The carrier's SRID, else the column's (the metadata always records a geo
 * column's SRID — 4326 assumed for bare columns,
 * plans/history/journal.md). */
export function sridOf(column: ColumnMeta): (value: unknown) => unknown {
  return (value) => (value as { srid?: number }).srid ?? column.srid;
}

/** `ST_SetSRID(ST_GeomFromGeoJSON($json), $srid)` for the geo value at
 * `at`, cast to geography for geography columns. */
export function geoExpr(
  ctx: Ctx,
  column: ColumnMeta,
  value: unknown,
  at: Path,
): Fragment {
  const { sql } = ctx;
  const geometry = sql`${sql.unsafe(postgis(ctx, 'ST_SetSRID'))}(${
    sql.unsafe(postgis(ctx, 'ST_GeomFromGeoJSON'))
  }(${param(ctx, at, value, { transform: geoJsonOf })}), ${
    param(ctx, at, value, { transform: sridOf(column) })
  })`;
  return column.decode === 'geography'
    ? sql`${geometry}::${sql.unsafe(postgis(ctx, 'geography'))}`
    : geometry;
}

/** A geo operand: a GeoJSON value, or a column of the subject's class
 * (the same family and SRID), uncast. */
function geoOperand(env: OpEnv, value: unknown, at: Path): Fragment {
  const ref = refAt(env, value, at)?.expr;
  if (ref !== undefined) return ref;
  if (!isGeoJson(value)) {
    refuse(env, at, 'a GeoJSON geometry, { type, coordinates }', value);
  }
  return geoExpr(env.ctx, env.column, value, at);
}

/** The shape `geoExpr` compiles: an object naming its GeoJSON `type`. */
export function isGeoJson(value: unknown): boolean {
  return typeof value === 'object' && value !== null &&
    typeof (value as { type?: unknown }).type === 'string';
}

/** `dWithin`'s value: both operands present. A misspelt one (`geometry`
 * for `from`) died destructuring inside the GeoJSON helper (B136). */
function withinOperands(env: OpEnv, value: unknown, at: Path): void {
  operandsObject(env, value, at);
  if (
    typeof value !== 'object' || value === null ||
    (value as { from?: unknown }).from === undefined ||
    (value as { distance?: unknown }).distance === undefined
  ) {
    refuse(env, at, '{ from, distance }', value);
  }
}

function geoFn(name: string): OpBuilder {
  return (env, value, at) =>
    env.ctx.sql`${env.ctx.sql.unsafe(postgis(env.ctx, name))}(${env.expr}, ${
      geoOperand(env, value, at)
    })`;
}

const geographyOps: Roster = {
  dWithin: (env, value, at) => {
    withinOperands(env, value, at);
    const { from, distance } = value as { from: unknown; distance: unknown };
    return env.ctx.sql`${
      env.ctx.sql.unsafe(postgis(env.ctx, 'ST_DWithin'))
    }(${env.expr}, ${geoOperand(env, from, [...at, 'from'])}, ${
      distanceOf(env, distance, [...at, 'distance'])
    })`;
  },
  intersects: geoFn('ST_Intersects'),
  covers: geoFn('ST_Covers'),
  coveredBy: geoFn('ST_CoveredBy'),
  bboxIntersects: (env, value, at) =>
    env.ctx.sql`${env.expr} ${
      env.ctx.sql.unsafe(extensionOperator(env.ctx, 'postgis', '&&'))
    } ${geoOperand(env, value, at)}`,
};

const geometryOps: Roster = {
  ...geographyOps,
  contains: geoFn('ST_Contains'),
  within: geoFn('ST_Within'),
  touches: geoFn('ST_Touches'),
  crosses: geoFn('ST_Crosses'),
  overlaps: geoFn('ST_Overlaps'),
  disjoint: geoFn('ST_Disjoint'),
  equals: geoFn('ST_Equals'),
};

// ---------------------- ranges (specs/ranges.md) ----------------------

function rangeElementText(value: unknown): string {
  const text = value instanceof Date ? exactIso(value) : String(value);
  return `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

/** The four ways a range includes its ends. */
const RANGE_BOUND_PAIRS = new Set(['[)', '[]', '(]', '()']);

/** A range value's literal. `at` is where it sits in the query: a bound
 * holding an Invalid Date is refused there (B148), where it was the
 * driver's raw `RangeError: Invalid time value`. */
export function rangeLiteral(value: unknown, at: Path = []): string {
  const range = value as {
    empty?: boolean;
    lower?: unknown;
    upper?: unknown;
    bounds?: string;
  };
  if (range.empty === true) return 'empty';
  for (const side of ['lower', 'upper'] as const) {
    const bound = range[side];
    if (bound instanceof Date && Number.isNaN(bound.getTime())) {
      throw new CosmoError({
        reason: 'invalid-query',
        message: `cosmo: \`${
          showPath([...at, side])
        }\` is an Invalid Date — what cosmo reads for a date past JavaScript's range; a range bound takes a valid Date, or null for an unbounded side`,
      });
    }
  }
  const bounds = range.bounds ?? '[)';
  // Spliced into the literal as written: `bounds: "'"` reached Postgres as
  // `'"1","5"undefined`, a DataError with JavaScript's `undefined` in it
  // (B392).
  if (!RANGE_BOUND_PAIRS.has(bounds)) {
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: \`${
        showPath([...at, 'bounds'])
      }\` is one of [) [] (] (), got ${showValue(bounds)}`,
    });
  }
  const lower = range.lower === null ? '' : rangeElementText(range.lower);
  const upper = range.upper === null ? '' : rangeElementText(range.upper);
  return `${bounds[0]}${lower},${upper}${bounds[1]}`;
}

/** A range value is `{ lower, upper, bounds? }` or `{ empty: true }`. A
 * string (`'[1,2)'`, the Postgres text form) read as bounds object and bound
 * the text `undefined` for each bound (B136). */
function isRangeValue(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const range = value as { empty?: unknown; lower?: unknown; upper?: unknown };
  return range.empty === true ||
    (range.lower !== undefined && range.upper !== undefined);
}

function rangeValue(env: OpEnv, value: unknown, at: Path): Fragment {
  if (!isRangeValue(value)) {
    refuse(
      env,
      at,
      'a range, { lower, upper, bounds? } (null for an unbounded side) or { empty: true }',
      value,
    );
  }
  return env.ctx.sql`${
    param(env.ctx, at, value, {
      transform: (value) => rangeLiteral(value, at),
    })
  }${env.ctx.sql.unsafe(`::${paramCast(env.column)}`)}`;
}

/** A range operand: a bounds object, or a range column of the same
 * flavor, uncast — the range operators take the pair as they are. */
function rangeOp(operator: string): OpBuilder {
  return (env, value, at) =>
    env.ctx.sql`${env.expr} ${env.ctx.sql.unsafe(operator)} ${
      refAt(env, value, at)?.expr ?? rangeValue(env, value, at)
    }`;
}

function rangeEq(negate: boolean): OpBuilder {
  return (env, value, at) => {
    const ref = refAt(env, value, at, 'equality');
    if (ref !== undefined) return equalRef(env, ref, negate);
    return negate
      ? env.ctx.sql`${env.expr} <> ${rangeValue(env, value, at)}`
      : env.ctx.sql`${env.expr} = ${rangeValue(env, value, at)}`;
  };
}

const RANGE_ELEMENT_TYPES: Record<string, string> = lookup({
  int4: 'int4',
  int8: 'int8',
  num: 'numeric',
  ts: 'timestamp',
  tstz: 'timestamptz',
  date: 'date',
});

/** The decode family of a range's elements, which its value is checked
 * and bound as. */
const RANGE_ELEMENT_FAMILIES: Record<string, DecodeFamily> = lookup({
  int4: 'number',
  int8: 'bigint',
  num: 'decimal',
  ts: 'date',
  tstz: 'date',
  date: 'date',
});

/** The class of a range's elements: what `containsElement` takes. */
const RANGE_ELEMENT_CLASSES: Record<string, string> = lookup({
  int4: 'numeric',
  int8: 'numeric',
  num: 'numeric',
  ts: 'date',
  tstz: 'date',
  date: 'date',
});

const rangeOps: Roster = {
  eq: rangeEq(false),
  neq: rangeEq(true),
  in: inList(false, () => rangeLiteral),
  notIn: inList(true, () => rangeLiteral),
  overlaps: rangeOp('&&'),
  contains: rangeOp('@>'),
  containedBy: rangeOp('<@'),
  adjacent: rangeOp('-|-'),
  strictlyLeft: rangeOp('<<'),
  strictlyRight: rangeOp('>>'),
  notExtendsRight: rangeOp('&<'),
  notExtendsLeft: rangeOp('&>'),
  // `anyrange @> anyelement` needs the subtype itself: a column reference is
  // cast to it exactly as a value is.
  containsElement: (env, value, at) => {
    const flavor = env.column.decode.slice('range:'.length);
    const ref = refAt(env, value, at, 'value', RANGE_ELEMENT_CLASSES[flavor]);
    const type = RANGE_ELEMENT_TYPES[flavor];
    const element: ColumnMeta = {
      ...NUMBER_COLUMN,
      pgType: type,
      decode: RANGE_ELEMENT_FAMILIES[flavor],
    };
    return env.ctx.sql`${env.expr} @> ${
      ref?.expr ?? valueParam({ ...env, column: element }, value, at)
    }${env.ctx.sql.unsafe(`::${type}`)}`;
  },
};

// ---------------------- scalar lists ----------------------

/** A list operator against an array value — or a list column of the same
 * element class, both cast to the subject's array type without its typmod
 * (qualify.ts#paramCast, so a `varchar(n)[]` never truncates the other
 * side): the `anyarray` operators
 * need identical types, and `integer[] @> bigint[]` has no operator.
 * `eq` / `neq` take `nullsEqual` against a column. */
function listCompare(operator: string, equality?: 'eq' | 'neq'): OpBuilder {
  const byValue = listOf((env, value, at) => {
    const family = env.column.decode;
    const element = family.slice('scalarList:'.length);
    // A JSON element is a document: its text, an array one never a
    // dimension.
    const elements = !family.startsWith('scalarList:')
      ? (value: unknown) => value as unknown[]
      : element === 'json'
      ? (value: unknown) =>
        (value as unknown[]).map((item, index) =>
          jsonElement(item, [...at, index])
        )
      : checkedElements(env, element, at, true);
    return env.ctx.sql`${env.expr} ${env.ctx.sql.unsafe(operator)} ${
      param(env.ctx, at, value, {
        transform: (value) => arrayLiteral(elements(value)),
      })
    }${env.ctx.sql.unsafe(`::${paramCast(env.column)}`)}`;
  });
  return (env, value, at) => {
    // A `json[]` compares no elements: json has no `=` (B368).
    jsonEquality(env, at);
    const ref = refAt(
      env,
      value,
      at,
      equality === undefined ? 'value' : 'equality',
    );
    if (ref === undefined) return byValue(env, value, at);
    const { sql } = env.ctx;
    const operand = sql`${ref.expr}::${sql.unsafe(paramCast(env.column))}`;
    if (equality !== undefined) {
      return equalRef(env, { ...ref, expr: operand }, equality === 'neq');
    }
    return sql`${env.expr} ${sql.unsafe(operator)} ${operand}`;
  };
}

const scalarListOps: Roster = {
  eq: listCompare('=', 'eq'),
  neq: listCompare('<>', 'neq'),
  lt: listCompare('<'),
  lte: listCompare('<='),
  gt: listCompare('>'),
  gte: listCompare('>='),
  contains: listCompare('@>'),
  containedBy: listCompare('<@'),
  overlap: listCompare('&&'),
  length: (env, value, at) =>
    compileOps(
      {
        ctx: env.ctx,
        expr: env.ctx.sql`coalesce(cardinality(${env.expr}), 0)`,
        column: NUMBER_COLUMN,
        at,
        model: env.model,
        refs: env.refs,
      },
      compareOps,
      value as Record<string, unknown>,
    ),
};

// ---------------------- full-text search ----------------------

/** The regconfig the metadata records for `column` under `lang`
 * (specs/full-text-search.md): translated sources map through `configs`
 * (`config` is the CASE's default); untranslated columns carry a single
 * `config`. */
function tsConfigOf(column: ColumnMeta, lang: unknown): string | undefined {
  return column.configs?.[(lang as string | undefined) ?? ''] ?? column.config;
}

/** `websearch_to_tsquery` with the column's regconfig for the query's
 * resolved lang. No recorded config leaves the server's
 * `default_text_search_config` in charge. The query text sits at `at` —
 * or is a text column, `operand` (a saved search). */
export function tsQuery(
  ctx: Ctx,
  column: ColumnMeta,
  query: unknown,
  at: Path,
  operand?: Fragment,
): Fragment {
  const text = operand ?? param(ctx, at, query);
  const config = tsConfigOf(column, ctx.lang);
  // Whether a regconfig arm exists depends on the lang's value — a query
  // lang carries that in its shape marker (per column: configs differ).
  markLang(ctx, {
    name: `lang:tsconfig:${column.column}`,
    of: (lang) => tsConfigOf(column, lang) === undefined ? '0' : '1',
  });
  return config === undefined
    ? ctx.sql`websearch_to_tsquery(${text})`
    : ctx.sql`websearch_to_tsquery(${
      langParam(ctx, { transform: (lang) => tsConfigOf(column, lang) })
    }::regconfig, ${text})`;
}

const tsVectorOps: Roster = {
  query: (env, value, at) =>
    env.ctx.sql`${env.expr} @@ ${
      tsQuery(
        env.ctx,
        env.column,
        value,
        at,
        refAt(env, value, at, 'value', 'string')?.expr,
      )
    }`,
};

// ---------------------- JSON (shape-driven) ----------------------

type JsonMode = 'string' | 'number' | 'boolean' | 'array' | 'object';

/** The Json Shape erases at runtime (metadata records only `json`), so
 * nested filter conditions infer their mode from their own content: explicit
 * `as`/`index` markers first, then the condition object's shape, then the
 * type of a sample comparison value. */
function inferJsonMode(cond: Record<string, unknown>): JsonMode {
  const filter = cond.filter as Record<string, unknown> | undefined;
  if (filter !== undefined) {
    return typeof filter.index === 'number' ? 'array' : 'object';
  }
  if (cond.keys !== undefined) return 'object';
  for (
    const op of [
      'contains',
      'startsWith',
      'endsWith',
      'iEq',
      'iContains',
      'iStartsWith',
      'iEndsWith',
      'like',
      'iLike',
      'similarTo',
    ]
  ) {
    if (typeof cond[op] === 'string') return 'string';
  }
  const sample = cond.eq ?? cond.neq ?? cond.lt ?? cond.lte ?? cond.gt ??
    cond.gte ?? (cond.in as unknown[] | undefined)?.[0] ??
    (cond.notIn as unknown[] | undefined)?.[0] ?? cond.contains;
  if (typeof sample === 'number') return 'number';
  if (typeof sample === 'boolean') return 'boolean';
  if (Array.isArray(sample)) return 'array';
  if (typeof sample === 'object' && sample !== null) return 'object';
  if (cond.length !== undefined) return 'array';
  return 'string';
}

/** `sql.json(value)` as a param transform — the driver serializes it under
 * the json type. A bigint or a function inside the value is refused by its
 * path below `at` (B144): `JSON.stringify` throws a raw `TypeError` on the
 * one and silently drops the other. It runs on every execution, since the
 * statement cache keys the document as one value. */
export function jsonParam(
  ctx: Ctx,
  at: Path = [],
): (value: unknown) => unknown {
  return (value) => {
    // The document `null` (B360): the text `null`, which the column's cast
    // reads as JSON — the driver sends a JS `null` as SQL NULL, json or not.
    if (value === JsonNull) return ctx.sql.typed('null', UNKNOWN_OID);
    refuseUnserializable(value, at);
    return ctx.sql.json(value as never);
  };
}

/** A JSON value holding what JSON cannot (a bigint, a function) or the
 * `JsonNull` sentinel below its top, refused by its path. */
function refuseUnserializable(value: unknown, at: Path): void {
  const found = jsonUnserializable(value);
  if (found !== undefined && found.value === JsonNull) {
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: \`${
        showPath([...at, ...found.at])
      }\`: JsonNull is a whole document — inside one, the JSON null is a plain null`,
    });
  }
  if (found !== undefined) {
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: \`${
        showPath([...at, ...found.at])
      }\`: a JSON value cannot hold ${
        showValue(found.value)
      } — JSON has no bigint or function (convert it first, e.g. a bigint to a string)`,
    });
  }
}

/** A JSON scalar's text, or NULL unless it is a JSON `type` (B235): the
 * leaf modes compare only the type they name. A cast without the check
 * threw on one row holding another type (`"maybe"` under a boolean key was
 * `22P02` for every query on the table) and matched across types (`true`
 * matched `"true"` and `1`, `5` matched `"5"`). */
function typedLeaf(
  env: OpEnv,
  jsonExpr: Fragment,
  type: 'string' | 'number' | 'boolean',
): Fragment {
  const { sql } = env.ctx;
  const text = sql`${jsonExpr} #>> '{}'`;
  return sql`case when jsonb_typeof(${jsonExpr}) = ${
    sql.unsafe(`'${type}'`)
  } then ${
    type === 'string'
      ? text
      : sql`(${text})::${sql.unsafe(type === 'number' ? 'numeric' : 'boolean')}`
  } end`;
}

/** Where a filter's key sits directly under the column: the document and
 * the key's own path, which an equality also compiles against as `@>`. */
interface KeyOfColumn {
  doc: Fragment;
  key: unknown;
  keyAt: Path;
}

function jsonPredicate(
  env: OpEnv,
  jsonExpr: Fragment,
  condition: unknown,
  mode: JsonMode | undefined,
  at: Path,
  root = false,
  under?: KeyOfColumn,
): Fragment {
  const { sql } = env.ctx;
  // A document filter nests through here, not through `jsonOpsTerm`.
  filterDepth(env.ctx, at);
  if (condition === undefined) undefinedFilter(env.ctx, env.model, at);
  /** `doc @> {key: value}` beside an equality on a key directly under the
   * column (B235): under type-exact leaves the two agree on every row
   * where the leaf is not NULL, and only the containment is what a GIN
   * index serves (a rare value was a 415 ms seq scan over 1M rows, against
   * 0.03 ms through `jsonb_path_ops`). The leaf is NULL where the key is
   * missing or holds another type, and the containment FALSE, so it is
   * added outside every `NOT` alone. */
  const contained = (value: unknown, valueAt: Path, type: string) => {
    // A column reference is an object, never the mode's type.
    if (
      under === undefined || (env.ctx.negated ?? 0) > 0 ||
      typeof value !== type
    ) {
      return undefined;
    }
    // `{ key: value }` as a JSON parameter (the value is the mode's own JS
    // type, so it always serializes), bound as `jsonParam` binds one.
    return sql`${under.doc} @> ${
      params(
        env.ctx,
        [under.keyAt, valueAt],
        [under.key, value],
        ([key, of]) => sql.json({ [String(key)]: of } as never),
      )
    }::jsonb`;
  };
  const withContainment = (leaf: Fragment, containment?: Fragment) =>
    containment === undefined ? leaf : sql`${containment} and ${leaf}`;
  if (typeof condition === 'boolean') {
    // A boolean leaf's condition IS the expected value (JsonFilter<'boolean'>).
    return withContainment(
      sql`${typedLeaf(env, jsonExpr, 'boolean')} = ${
        param(env.ctx, at, condition)
      }`,
      contained(condition, at, 'boolean'),
    );
  }
  const cond = condition as Record<string, unknown>;
  const resolved = mode ?? inferJsonMode(cond);
  if (
    resolved === 'string' || resolved === 'number' || resolved === 'boolean'
  ) {
    const leaf = compileOps(
      {
        ctx: env.ctx,
        expr: typedLeaf(env, jsonExpr, resolved),
        column: resolved === 'number' ? NUMBER_COLUMN : env.column,
        at,
        model: env.model,
        nullTest: (isNull) =>
          isNull
            ? sql`coalesce(jsonb_typeof(${jsonExpr}), 'null') = 'null'`
            : sql`jsonb_typeof(${jsonExpr}) <> 'null'`,
      },
      resolved === 'string'
        ? stringOps
        : resolved === 'number'
        ? compareOps
        : booleanOps,
      cond,
    );
    return withContainment(
      leaf,
      contained(cond.eq, [...at, 'eq'], resolved),
    );
  }
  // The scalar modes above refuse an undefined operator in `opsTerm`; the
  // document modes read theirs by name, so an undefined one would be
  // skipped (B132).
  for (const [key, value] of Object.entries(cond)) {
    if (value === undefined) undefinedFilter(env.ctx, env.model, [...at, key]);
  }
  const json = (op: string) => jsonParam(env.ctx, [...at, op]);
  const preds: Fragment[] = [];
  /** The document's JSON type is `type` (B265): a document mode compares
   * only the type it reads as, as a leaf does — `neq` matched every array
   * and scalar under `as: 'object'`. */
  const typed = (type: 'array' | 'object') =>
    sql`jsonb_typeof(${jsonExpr}) = ${sql.unsafe(`'${type}'`)}`;
  /** `fn(doc)` where the document is `type`, NULL elsewhere: a set or array
   * function on another JSON type is `22023` for the whole query, where a
   * row holding another type is simply not a match. */
  const guarded = (type: 'array' | 'object', fn: Fragment) =>
    sql`case when ${typed(type)} then ${fn} end`;
  // A `length` alone reads as the array mode, but on a key the condition
  // types against a string's too: unless `as` says which, it is the
  // length of either (B265).
  const lengthOnly = mode === undefined && resolved === 'array' &&
    Object.keys(cond).every((key) => key === 'length');
  if (cond.eq !== undefined) {
    preds.push(
      sql`${jsonExpr} = ${
        param(env.ctx, [...at, 'eq'], cond.eq, {
          transform: json('eq'),
        })
      }::jsonb`,
    );
  }
  if (cond.neq !== undefined) {
    // `eq`, `contains` and `filter` hold only on their own type already.
    preds.push(
      sql`${typed(resolved)} and ${jsonExpr} <> ${
        param(env.ctx, [...at, 'neq'], cond.neq, {
          transform: json('neq'),
        })
      }::jsonb`,
    );
  }
  if (cond.contains !== undefined) {
    preds.push(
      sql`${jsonExpr} @> ${
        param(env.ctx, [...at, 'contains'], cond.contains, {
          transform: json('contains'),
        })
      }::jsonb`,
    );
  }
  if (resolved === 'array') {
    if (cond.length !== undefined) {
      preds.push(compileOps(
        {
          ctx: env.ctx,
          expr: lengthOnly
            ? sql`case jsonb_typeof(${jsonExpr}) when 'array' then jsonb_array_length(${jsonExpr}) when 'string' then char_length(${jsonExpr} #>> '{}') end`
            : guarded('array', sql`jsonb_array_length(${jsonExpr})`),
          column: NUMBER_COLUMN,
          at: [...at, 'length'],
          model: env.model,
        },
        compareOps,
        cond.length as Record<string, unknown>,
      ));
    }
    const filter = cond.filter as
      | { index: number; as: JsonMode; condition: unknown }
      | undefined;
    if (filter !== undefined) {
      preds.push(jsonPredicate(
        env,
        // The cast disambiguates -> (jsonb, int) from -> (jsonb, text).
        sql`${jsonExpr} -> ${
          param(env.ctx, [...at, 'filter', 'index'], filter.index)
        }::int`,
        filter.condition,
        filter.as,
        [...at, 'filter', 'condition'],
      ));
    }
  } else {
    if (cond.keys !== undefined) {
      preds.push(compileOps(
        {
          ctx: env.ctx,
          expr: guarded(
            'object',
            sql`array(select jsonb_object_keys(${jsonExpr}))`,
          ),
          column: { ...NUMBER_COLUMN, pgType: 'text[]' },
          at: [...at, 'keys'],
          model: env.model,
        },
        scalarListOps,
        cond.keys as Record<string, unknown>,
      ));
    }
    const filter = cond.filter as
      | { key: string; condition: unknown }
      | undefined;
    if (filter !== undefined) {
      preds.push(jsonPredicate(
        env,
        sql`${jsonExpr} -> ${
          param(env.ctx, [...at, 'filter', 'key'], filter.key)
        }::text`,
        filter.condition,
        undefined,
        [...at, 'filter', 'condition'],
        false,
        root
          ? { doc: jsonExpr, key: filter.key, keyAt: [...at, 'filter', 'key'] }
          : undefined,
      ));
    }
  }
  if (preds.length === 0) {
    throw new CosmoError({
      reason: 'invalid-query',
      message: 'cosmo: empty JSON filter condition',
    });
  }
  return joinFragments(env.ctx, preds, ' and ');
}

/** Equality against a whole `json` document (B150): a `jsonb` column's
 * value compares, but Postgres has no `=` for `json`, and the shorthand was
 * a raw `42883`. `groupBy`'s wording; a `where: { eq }` compares through
 * `::jsonb` and is fine. */
function jsonEquality(env: OpEnv, at: Path): void {
  if (env.column.pgType.replace(/\[\]$/, '') !== 'json') return;
  throw new CosmoError({
    reason: 'invalid-query',
    message: `cosmo: ${
      subjectAt(env.ctx, env.model, at)
    }: Postgres has no equality operator for json (make the column jsonb, or compare inside it with \`{ where: { eq } }\`)`,
  });
}

function jsonOpsTerm(
  env: OpEnv,
  cond: Record<string, unknown>,
  inheritedAs?: JsonMode,
): Term {
  const { sql } = env.ctx;
  filterDepth(env.ctx, env.at);
  const jsonExpr = sql`(${env.expr})::jsonb`;
  // Logical closers restate operators for the same column, so the column's
  // `as` reaches them by inheritance (only the outermost object carries it).
  const as = (cond.as as JsonMode | undefined) ?? inheritedAs;
  const terms: Term[] = [];
  for (const [key, value] of Object.entries(cond)) {
    if (key === 'as' && value === undefined) continue;
    if (value === undefined) {
      undefinedFilter(env.ctx, env.model, [...env.at, key]);
    }
    if (key === 'as') continue;
    if (key === 'where') {
      terms.push(
        jsonPredicate(env, jsonExpr, value, as, [...env.at, 'where'], true),
      );
    } else if (key === 'isNull' || key === 'isJsonNull') {
      if (typeof value !== 'boolean') {
        refuse(env, [...env.at, key], 'true or false', value);
      }
      // `isNull` is SQL NULL; `isJsonNull` the JSON value `null` (B222). A
      // SQL NULL row is neither JSON null nor anything else.
      terms.push(
        key === 'isNull'
          ? value === true
            ? sql`${env.expr} is null`
            : sql`${env.expr} is not null`
          : value === true
          ? sql`${jsonExpr} = 'null'::jsonb`
          : sql`${jsonExpr} <> 'null'::jsonb`,
      );
    } else if (key === 'NOT') {
      refuseNotArray(env.ctx, env.model, [...env.at, key], value);
      terms.push(negateTerm(
        env.ctx,
        underNot(env.ctx, () =>
          jsonOpsTerm(
            { ...env, at: [...env.at, key] },
            value as Record<string, unknown>,
            as,
          )),
      ));
    } else if (key === 'AND' || key === 'OR') {
      terms.push(foldLogic(
        env.ctx,
        key,
        logicalParts(
          env.at,
          key,
          value,
          (entry, at) =>
            jsonOpsTerm({ ...env, at }, entry as Record<string, unknown>, as),
        ),
      ));
    } else {
      if (key === 'in' || key === 'notIn') jsonEquality(env, [...env.at, key]);
      throw new CosmoError({
        reason: 'invalid-query',
        message: `cosmo: unknown JSON operator '${key}'`,
      });
    }
  }
  return conjunction(env.ctx, terms);
}

// ---------------------- dispatch ----------------------

// ---------------------- raw fragments (specs/raw-sql.md) ----------------------

/** A `$sql` builder as the runtime sees it (the typed surface is
 * `RawFragment<Model>`). */
export type RawBuilder = (
  col: (prop: string) => Fragment,
  sql: Sql,
) => Fragment;

/** The column-reference helper a raw builder receives: `colRef` over the
 * current scope — qualified, i18n-routed, footprint-recording. Handing it out
 * widens the table's read set to every column: the text may name columns
 * without it. The builder itself is a function inside the query object,
 * which the statement cache's shape key treats as uncanonical — the compile
 * bypasses the cache without any flag here. */
export function rawColumnRef(
  ctx: Ctx,
  scope: Scope,
): (prop: string) => Fragment {
  const meta = scope.model.meta;
  if (ctx.footprint !== undefined) {
    recordAllColumns(
      ctx.footprint,
      meta.schema,
      meta.table,
      ctx.neutral,
    );
  }
  return (prop) => colRef(ctx, scope, prop);
}

/** One `$sql` entry — a builder, `{ expr, reads }`, or an array of them —
 * as parenthesized fragments over the scope. Every entry is checked before
 * any builder runs, and the tables `reads` names join the footprint. */
export function rawFragments(
  ctx: Ctx,
  scope: Scope,
  value: unknown,
): Fragment[] {
  const entries = Array.isArray(value) ? value : [value];
  if (entries.length === 0) return [];
  const builders: RawBuilder[] = [];
  const reads: unknown[] = [];
  for (const entry of entries) {
    if (typeof entry === 'function') {
      builders.push(entry as RawBuilder);
      continue;
    }
    const withReads = entry as { expr?: unknown; reads?: unknown } | null;
    if (
      typeof withReads === 'object' && withReads !== null &&
      typeof withReads.expr === 'function' && Array.isArray(withReads.reads)
    ) {
      builders.push(withReads.expr as RawBuilder);
      reads.push(...withReads.reads);
      continue;
    }
    throw new CosmoError({
      reason: 'invalid-query',
      message:
        `cosmo: ${scope.model.key}: \`$sql\` takes a fragment builder — (col, sql) => sql\`…\` — or { expr, reads }, got ${
          showValue(entry)
        } (docs/raw-sql.md)`,
    });
  }
  recordReads(ctx, reads, `${scope.model.key}.$sql`);
  const col = rawColumnRef(ctx, scope);
  return builders.map((build) =>
    ctx.sql`(${
      userFragment(ctx.sql, build(col, ctx.sql), `${scope.model.key}.$sql`)
    })`
  );
}

/** Compile the entries of an `AND`/`OR` value (one object or an array of
 * them) with each entry's own path. */
function logicalParts<T>(
  at: Path,
  key: string,
  value: unknown,
  compile: (entry: unknown, at: Path) => T,
): T[] {
  if (Array.isArray(value)) {
    return value.map((entry, index) => compile(entry, [...at, key, index]));
  }
  return [compile(value, [...at, key])];
}

const FAMILY_ROSTERS: Record<string, Roster> = lookup({
  string: stringOps,
  number: compareOps,
  bigint: compareOps,
  decimal: compareOps,
  date: compareOps,
  interval: compareOps,
  time: compareOps,
  boolean: booleanOps,
  uuid: identityOps,
  bytes: identityOps,
  geometry: geometryOps,
  geography: geographyOps,
  tsvector: tsVectorOps,
  opaque: opaqueOps,
  vector: vectorOps,
});

function rosterFor(column: ColumnMeta): Roster {
  if (column.codec !== undefined) return codecOps;
  const family = column.decode;
  if (family.startsWith('scalarList:')) return scalarListOps;
  if (family.startsWith('range:')) return rangeOps;
  if (family.startsWith('enum:')) return identityOps;
  const roster = FAMILY_ROSTERS[family];
  // deno-coverage-ignore-start -- intake refuses a decode family this
  // library does not know (specs/metadata.md, backlog B70) and `json` is
  // routed before this call, so every family reaching here has a roster;
  // kept so that adding a family without one fails by name instead of
  // inside compileOps.
  if (roster === undefined) {
    throw new CosmoError({
      reason: 'internal',
      message: `cosmo: no operators for decode family '${family}'`,
    });
  }
  // deno-coverage-ignore-stop
  return roster;
}

function compileOps(
  env: OpEnv,
  roster: Roster,
  cond: Record<string, unknown>,
): Fragment {
  return termClause(env.ctx, opsTerm(env, roster, cond)) ?? env.ctx.sql`true`;
}

/** Operators another ORM's habit writes, with cosmo's spelling (B430) —
 * the runtime twin of the type layer's ForeignKeyHints. */
const HABITS: Record<string, string> = {
  mode:
    'case-insensitive matching is iContains / iEq / iStartsWith / iEndsWith',
  equals: 'cosmo spells it eq',
  not: 'cosmo spells it neq, or NOT: { … } around operators',
  has: 'a list filter is contains: [x]',
  hasSome: 'a list filter is overlap: [ … ]',
  hasEvery: 'a list filter is contains: [ … ]',
  isEmpty: 'a list filter is length: { eq: 0 }',
};

function opsTerm(
  env: OpEnv,
  roster: Roster,
  cond: Record<string, unknown>,
): Term {
  const { sql } = env.ctx;
  filterDepth(env.ctx, env.at);
  const terms: Term[] = [];
  for (const [key, value] of Object.entries(cond)) {
    // `args` is a CustomSql column's arguments, read by the caller.
    if (key === 'args') continue;
    if (value === undefined) {
      undefinedFilter(env.ctx, env.model, [...env.at, key]);
    }
    if (key === 'isNull') {
      // Anything but `true` used to mean "not null", so `isNull: 'yes'`
      // filtered the opposite way (specs/scalars.md: the operator is a
      // boolean).
      if (typeof value !== 'boolean') {
        if (refKeyOf(value) !== undefined) {
          refusedRef(env.model, [...env.at, key], {
            refused: 'it takes true or false',
          });
        }
        refuse(env, [...env.at, key], 'true or false', value);
      }
      terms.push(
        env.nullTest?.(value) ??
          (value === true
            ? sql`${env.expr} is null`
            : sql`${env.expr} is not null`),
      );
    } else if (key === 'NOT') {
      refuseNotArray(env.ctx, env.model, [...env.at, key], value);
      terms.push(negateTerm(
        env.ctx,
        opsTerm(
          { ...env, at: [...env.at, key] },
          roster,
          value as Record<string, unknown>,
        ),
      ));
    } else if (key === 'AND' || key === 'OR') {
      terms.push(foldLogic(
        env.ctx,
        key,
        logicalParts(
          env.at,
          key,
          value,
          (entry, at) =>
            entry === undefined
              ? undefinedFilter(env.ctx, env.model, at)
              : opsTerm(
                { ...env, at },
                roster,
                entry as Record<string, unknown>,
              ),
        ),
      ));
    } else {
      // Own keys only (B50): a roster is an object literal, and `toString`
      // read through it was Object.prototype's — a condition that compiled
      // to nothing, so the filter matched every row.
      const builder = Object.hasOwn(roster, key) ? roster[key] : undefined;
      if (builder === undefined) {
        const habit = Object.hasOwn(HABITS, key) ? HABITS[key] : undefined;
        const near = habit !== undefined ? undefined : nearestName(key, [
          ...Object.keys(roster),
          'isNull',
          'NOT',
          'AND',
          'OR',
        ]);
        throw new CosmoError({
          reason: 'invalid-query',
          message: `cosmo: ${
            subjectAt(env.ctx, env.model, [...env.at, key])
          }: unknown operator '${key}'${
            habit !== undefined
              ? ` — ${habit} (docs/querying/filters.md)`
              : near === undefined
              ? ''
              : ` (did you mean '${near}'?)`
          }`,
        });
      }
      terms.push(builder(env, value, [...env.at, key]));
    }
  }
  return conjunction(env.ctx, terms);
}

/** One condition against an arbitrary expression: shorthand values mean
 * equality; operator objects dispatch through the column's family roster.
 * Shared by field conditions and HAVING's aggregate blocks. `at` is the
 * condition's path in the query; `refs` is what a column reference in it
 * resolves against (refs.ts#RefSite). */
export function compileValueCondition(
  ctx: Ctx,
  expr: Fragment,
  column: ColumnMeta,
  condition: unknown,
  at: Path,
  model: string,
  refs: RefSite,
): Fragment {
  return termClause(
    ctx,
    valueConditionTerm(ctx, expr, column, condition, at, model, refs),
  ) ?? ctx.sql`true`;
}

/** `compileValueCondition` before it becomes a clause: a condition that
 * folds to a constant (`in: []`, `OR: []`, …) says so, so a caller can drop
 * the expression it would have compared (a relation aggregate's subquery,
 * B111). */
function valueConditionTerm(
  ctx: Ctx,
  expr: Fragment,
  column: ColumnMeta,
  condition: unknown,
  at: Path,
  model: string,
  refs: RefSite,
): Term {
  if (condition === null) return ctx.sql`${expr} is null`;
  const env: OpEnv = {
    ctx,
    expr: comparable(ctx, column, expr),
    column,
    at,
    model,
    refs,
  };
  if (
    Array.isArray(condition) &&
    (column.decode !== 'json' || column.codec !== undefined)
  ) {
    // Read as an operator object, `[1, 2]` was "unknown operator '0'" (B136).
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: ${
        subjectAt(ctx, model, at)
      } is an array — a condition is a value or an operator object; \`{ in: [...] }\` matches any of several values`,
    });
  }
  if (
    typeof condition !== 'object' || condition instanceof Date ||
    condition instanceof Uint8Array
  ) {
    // The plain-value shorthand: equality, through the codec for Opaque and
    // for a codec column (B358).
    if (column.codec !== undefined) return codecOps.eq!(env, condition, at);
    if (column.decode === 'json') jsonEquality(env, at);
    return (column.decode === 'opaque' ? opaqueOps : identityOps).eq(
      env,
      condition,
      at,
    );
  }
  if (column.decode === 'json' && column.codec === undefined) {
    // A document's keys are its own: no reference is read inside JSON.
    return jsonOpsTerm(
      { ...env, refs: undefined },
      condition as Record<string, unknown>,
    );
  }
  const roster = rosterFor(column);
  if (refKeyOf(condition) !== undefined) {
    // The equality shorthand against a column (specs/column-refs.md), where
    // a plain-value shorthand exists: a list, a range, a geo, vector or
    // tsvector column has none — a bare operand names no one predicate.
    const eq = roster.eq;
    const family = column.decode;
    if (
      eq === undefined || family.startsWith('scalarList:') ||
      family.startsWith('range:')
    ) {
      const kind = family.startsWith('scalarList:')
        ? 'list'
        : family.startsWith('range:')
        ? 'range'
        : family;
      refusedRef(model, at, {
        refused:
          `a ${kind} column has no equality shorthand — name the operator${
            eq === undefined ? '' : ', `{ eq: { $ref: … } }`'
          }`,
      });
    }
    return eq(env, condition, at);
  }
  return opsTerm(env, roster, condition as Record<string, unknown>);
}

/** One field condition; CustomSql sites pass their args into the expression
 * (specs/custom-columns.md). */
export function compileFieldCondition(
  ctx: Ctx,
  scope: Scope,
  prop: string,
  condition: unknown,
  at: Path,
  refs: RefSite,
): Fragment {
  return termClause(
    ctx,
    fieldConditionTerm(ctx, scope, prop, condition, at, refs),
  ) ?? ctx.sql`true`;
}

function fieldConditionTerm(
  ctx: Ctx,
  scope: Scope,
  prop: string,
  condition: unknown,
  at: Path,
  refs: RefSite,
): Term {
  const column = columnOf(scope.model, prop);
  if (column.lazy === true) {
    return lazyCondition(ctx, scope, prop, condition, at);
  }
  const args = typeof condition === 'object' && condition !== null
    ? (condition as Record<string, unknown>).args
    : undefined;
  return valueConditionTerm(
    ctx,
    colRef(ctx, scope, prop, args, [...at, 'args']),
    column,
    condition,
    at,
    scope.model.key,
    refs,
  );
}

/** A `LazyBytes` column's filter (specs/lazy-bytes.md): `isNull` alone —
 * whether there is a value, nothing about it. */
function lazyCondition(
  ctx: Ctx,
  scope: Scope,
  prop: string,
  condition: unknown,
  at: Path,
): Term {
  const { sql } = ctx;
  // A plain object: an empty `Uint8Array` has no keys either.
  const plain = typeof condition === 'object' && condition !== null &&
    [Object.prototype, null].includes(Object.getPrototypeOf(condition)) &&
    Object.keys(condition).every((key) => key === 'isNull');
  const isNull = plain ? (condition as { isNull?: unknown }).isNull : null;
  if (isNull !== undefined && typeof isNull !== 'boolean') {
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: ${scope.model.key}: \`${
        showPath(at)
      }\` is a LazyBytes column — it filters by \`{ isNull: boolean }\` alone, got ${
        showValue(condition)
      }; a comparison would read the whole value (docs/postgres-types/lazy-bytes.md)`,
    });
  }
  if (isNull === undefined) return undefined;
  const ref = colRef(ctx, scope, prop);
  return isNull ? sql`${ref} is null` : sql`${ref} is not null`;
}

// ---------------------- aggregate expressions ----------------------

/** The four column aggregates (`_count` is a row count, not a column's). */
export type ColumnAggregate = '_avg' | '_sum' | '_min' | '_max';

/** What the type layer already says `_avg` and `_sum` take —
 * `KeyOfType<Model, Numeric | Decimal>` (specs/aggregates.md) — enforced
 * again at runtime, for the caller who reached the client through `as never`
 * or from plain JS. Postgres also averages and sums `interval`, but this
 * compiler casts a non-decimal average to `float8` and interval has no such
 * cast, so it is not one of ours. An `opaque` column is not judged here:
 * cosmo does not know its type, so the database is the only thing that can. */
const NUMERIC_AGG: ReadonlySet<string> = new Set([
  'number',
  'bigint',
  'decimal',
  'opaque',
]);

/** The families Postgres has `min` / `max` for (probed on 18: none for uuid,
 * jsonb or ranges — 42883), the type layer's `MinMaxKey`. `opaque` is the
 * database's judgement, as for `_avg`. */
const MIN_MAX_AGG: ReadonlySet<string> = new Set([
  'number',
  'bigint',
  'decimal',
  'string',
  'date',
  'interval',
  'time',
  'opaque',
]);

/** A codec column has no aggregate, nor sort, nor group (B358): its stored
 * form orders, sums and groups by an encoding. */
export function refuseCodecColumn(
  model: string,
  at: Path,
  column: ColumnMeta,
  what: string,
): void {
  refuseLazy(model, at, column, what);
  if (column.codec === undefined) return;
  throw new CosmoError({
    reason: 'invalid-query',
    message: `cosmo: ${model}: \`${
      showPath(at)
    }\` is a codec column (codecs['${column.codec}']) — it filters by identity and is never ${what} (docs/extensible-scalars/encoded-columns.md)`,
  });
}

/** Refuse a `LazyBytes` column where its value would be read
 * (specs/lazy-bytes.md): ordered, grouped, aggregated, distinct. */
export function refuseLazy(
  model: string,
  at: Path,
  column: ColumnMeta,
  what: string,
): void {
  if (column.lazy !== true) return;
  throw new CosmoError({
    reason: 'invalid-query',
    message: `cosmo: ${model}: \`${
      showPath(at)
    }\` is a LazyBytes column — it is never ${what}: that would read the whole value (docs/postgres-types/lazy-bytes.md)`,
  });
}

function numericOnly(
  scope: Scope,
  block: ColumnAggregate,
  column: ColumnMeta,
): void {
  refuseCodecColumn(
    scope.model.key,
    [block, column.column],
    column,
    'aggregated',
  );
  if (NUMERIC_AGG.has(column.decode)) return;
  throw new CosmoError({
    reason: 'invalid-query',
    message:
      `cosmo: ${scope.model.key}: \`${block}.${column.column}\` needs a numeric column — it is ${column.decode} (docs/querying/aggregates.md)`,
  });
}

function minMaxOnly(
  scope: Scope,
  block: ColumnAggregate,
  column: ColumnMeta,
): void {
  refuseCodecColumn(
    scope.model.key,
    [block, column.column],
    column,
    'aggregated',
  );
  // An opaque column is the database's judgement, except the built-in
  // types known to have no ordering (min(xml) is a raw 42883, B135).
  if (
    (MIN_MAX_AGG.has(column.decode) && !unorderable(column)) ||
    column.decode.startsWith('enum:')
  ) {
    return;
  }
  throw new CosmoError({
    reason: 'invalid-query',
    message:
      `cosmo: ${scope.model.key}: \`${block}.${column.column}\` needs a column Postgres can order — it is ${
        column.decode === 'opaque' ? column.pgType : column.decode
      } (docs/querying/aggregates.md)`,
  });
}

/** One column aggregate as a native SQL value, with the column descriptor
 * whose operator roster compares it: `avg()::float8` for plain numerics and
 * exact `avg()` for decimals; `sum()` at the column's width for bigint
 * (Postgres returns numeric) and decimals, `::float8` otherwise; `min` /
 * `max` in the column's own type. The one source of these rules for the
 * relation filter, its `orderBy` and `aggregate()` / `groupBy`
 * (agg.ts#aggValue wraps it for the JSON transport). Regions set
 * `ctx.neutral`; this never does. */
export function aggregateExpr(
  ctx: Ctx,
  scope: Scope,
  block: ColumnAggregate,
  name: string,
): { expr: Fragment; column: ColumnMeta } {
  const { sql } = ctx;
  const column = columnOf(scope.model, name);
  const ref = colRef(ctx, scope, name);
  if (block === '_min' || block === '_max') {
    minMaxOnly(scope, block, column);
    const fn = block === '_min' ? sql`min` : sql`max`;
    return { expr: sql`${fn}(${comparable(ctx, column, ref)})`, column };
  }
  numericOnly(scope, block, column);
  const fn = block === '_avg' ? sql`avg` : sql`sum`;
  if (
    column.decode === 'decimal' ||
    (block === '_sum' && column.decode === 'bigint')
  ) {
    return { expr: sql`${fn}(${ref})`, column };
  }
  return { expr: sql`${fn}(${ref})::float8`, column: FLOAT_COLUMN };
}

// ---------------------- relation predicates ----------------------

/** A relation filter's rows see the row enclosing them as `$outer` and the
 * top of the `where` tree as `$root` (specs/column-refs.md "The scope
 * chain"). */
function enclose(target: Scope, scope: Scope): void {
  target.outer = scope;
  target.root = scope.root ?? scope;
}

function existsRelation(
  ctx: Ctx,
  scope: Scope,
  relation: RuntimeRelation,
  targetKey: string,
  innerWhere: Record<string, unknown> | undefined,
  at: Path,
  options: { negate?: boolean; negateInner?: boolean } = {},
): Fragment {
  const { sql } = ctx;
  const { target, from, joined } = relationJoin(
    ctx,
    scope,
    relation,
    targetKey,
  );
  enclose(target, scope);
  const preds: Fragment[] = [joined];
  const softDelete = visibilityPredicate(ctx, target, {});
  if (softDelete !== undefined) preds.push(softDelete);
  const inner = options.negateInner === true
    ? underNot(ctx, () => compileWhere(ctx, target, innerWhere, at))
    : compileWhere(ctx, target, innerWhere, at);
  if (options.negateInner === true) {
    // `every P` ≡ no related row for which P is not true (B267): a row
    // whose P is NULL counts against it, so no item satisfies both `every P`
    // and `none P`.
    preds.push(inner === undefined ? sql`false` : sql`(${inner}) is not true`);
  } else if (inner !== undefined) {
    preds.push(inner);
  }
  const i18n = i18nLateral(ctx, target);
  const source = i18n === undefined ? from : sql`${from} ${i18n}`;
  const exists = sql`exists (select 1 from ${source} where ${
    joinFragments(ctx, preds, ' and ')
  })`;
  return options.negate === true ? sql`not ${exists}` : exists;
}

/** The rows clause of a relation `_count` or aggregate condition
 * (specs/relation-aggregates.md "Spelling"): only a plain operator object
 * carries one — a number, a `Date`, bytes or a reference is the condition
 * whole, so `{ ...date }` never turns a shorthand into `{}`. */
function splitRows(
  value: unknown,
): { rows: Record<string, unknown>; condition: unknown } {
  if (
    typeof value !== 'object' || value === null || value instanceof Date ||
    value instanceof Uint8Array || refKeyOf(value) !== undefined
  ) {
    return { rows: {}, condition: value };
  }
  const { where, withDeleted, onlyDeleted, ...condition } = value as Record<
    string,
    unknown
  >;
  return { rows: { where, withDeleted, onlyDeleted }, condition };
}

/** A condition that compares nothing: an operator object with no operator
 * (`{}`, or only a rows clause). It compiles to no predicate, as an empty
 * `where` does. An `undefined` operator is not "nothing": it reaches the
 * operator compiler, which refuses it (B132). */
function comparesNothing(condition: unknown): boolean {
  return typeof condition === 'object' && condition !== null &&
    !(condition instanceof Date) && !(condition instanceof Uint8Array) &&
    refKeyOf(condition) === undefined && Object.keys(condition).length === 0;
}

/** One scalar subquery over a list relation's rows, `select` in its select
 * list: the `some` join geometry, the rows clause's soft-delete flags and
 * inner `where` (which sees the related rows, the owner as `$outer`), and the
 * i18n lateral when anything read a translated column. An ungrouped
 * aggregate yields exactly one row, so a condition in the select list keeps
 * the empty-set answer (NULL) and is one SubPlan however many operators it
 * has (specs/relation-aggregates.md "Compile"). `at` is the condition's
 * path. */
export function aggregateRows(
  ctx: Ctx,
  scope: Scope,
  relation: RuntimeRelation,
  rows: Record<string, unknown>,
  at: Path,
  select: (target: Scope) => Fragment,
): Fragment {
  return aggregateTerm(ctx, scope, relation, rows, at, select) as Fragment;
}

/** `aggregateRows` for a condition, which may fold to a constant: `in: []`
 * against a count or an aggregate is false whatever the value, `notIn: []`
 * true, and so on through the logic blocks. The constant is the answer, with
 * no subquery — built around it, the select list would have no aggregate
 * left and yield one row per related row (B111). */
function aggregateTerm(
  ctx: Ctx,
  scope: Scope,
  relation: RuntimeRelation,
  rows: Record<string, unknown>,
  at: Path,
  select: (target: Scope) => Term,
): Term {
  const { sql } = ctx;
  const { target, from, joined } = relationJoin(
    ctx,
    scope,
    relation,
    relation.target,
  );
  enclose(target, scope);
  const preds: Fragment[] = [joined];
  const softDelete = visibilityPredicate(ctx, target, rows);
  if (softDelete !== undefined) preds.push(softDelete);
  const inner = compileWhere(
    ctx,
    target,
    rows.where as Record<string, unknown> | undefined,
    [...at, 'where'],
  );
  if (inner !== undefined) preds.push(inner);
  const selected = select(target);
  if (selected === undefined || selected === FALSE) return selected;
  const i18n = i18nLateral(ctx, target);
  const source = i18n === undefined ? from : sql`${from} ${i18n}`;
  return sql`(select ${selected} from ${source} where ${
    joinFragments(ctx, preds, ' and ')
  })`;
}

/** `_count` on a list relation (specs/aggregates.md): `count(*)` of the
 * related rows, compared through the number roster the `having` compiler
 * uses — a plain number is equality. The operand is the owner row's. */
function countRelation(
  ctx: Ctx,
  scope: Scope,
  relation: RuntimeRelation,
  filter: unknown,
  at: Path,
): Term {
  const { rows, condition } = splitRows(filter);
  if (comparesNothing(condition)) return undefined;
  return aggregateTerm(
    ctx,
    scope,
    relation,
    rows,
    at,
    () =>
      valueConditionTerm(
        ctx,
        ctx.sql`count(*)`,
        NUMBER_COLUMN,
        condition,
        at,
        scope.model.key,
        // The operand is the owner row's: its scope, and its chain.
        { scope },
      ),
  );
}

/** `_avg` / `_sum` / `_min` / `_max` on a list relation
 * (specs/relation-aggregates.md): each column's condition compares the
 * aggregate of that column over the related rows, one subquery per
 * operator object. */
function aggregateRelation(
  ctx: Ctx,
  scope: Scope,
  relation: RuntimeRelation,
  block: ColumnAggregate,
  value: unknown,
  at: Path,
): Term[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: ${
        subjectAt(ctx, scope.model.key, at)
      } takes { <column>: <condition> }, got ${showValue(value)}`,
    });
  }
  const preds: Term[] = [];
  for (const [name, entry] of Object.entries(value)) {
    const entryAt = [...at, name];
    if (entry === undefined) undefinedFilter(ctx, scope.model.key, entryAt);
    const { rows, condition } = splitRows(entry);
    if (comparesNothing(condition)) continue;
    preds.push(aggregateTerm(ctx, scope, relation, rows, entryAt, (target) => {
      const { expr, column } = aggregateOf(ctx, target, block, name, at);
      return valueConditionTerm(
        ctx,
        expr,
        column,
        condition,
        entryAt,
        scope.model.key,
        { scope },
      );
    }));
  }
  return preds;
}

/** `aggregateExpr` for a relation aggregate's column: an application
 * (Custom) or CustomSql column has no value to aggregate here. `at` is the
 * block's path. */
export function aggregateOf(
  ctx: Ctx,
  target: Scope,
  block: ColumnAggregate,
  name: string,
  at: Path,
): { expr: Fragment; column: ColumnMeta } {
  if (columnOf(target.model, name).custom !== undefined) {
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: ${
        subjectAt(ctx, target.model.key, [...at, name])
      } is a custom column — it has no value to aggregate here (docs/querying/filters.md)`,
    });
  }
  return aggregateExpr(ctx, target, block, name);
}

const RELATION_AGGREGATES: ReadonlySet<string> = new Set([
  '_count',
  '_avg',
  '_sum',
  '_min',
  '_max',
]);

/** A to-one filter naming `_count` or an aggregate: it has one row, whose
 * columns filter directly. */
function refuseToOneAggregate(
  ctx: Ctx,
  scope: Scope,
  prop: string,
  value: unknown,
  at: Path,
): void {
  if (typeof value !== 'object' || value === null) return;
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined || !RELATION_AGGREGATES.has(key)) continue;
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: ${
        subjectAt(ctx, scope.model.key, [...at, key])
      } aggregates a list relation's rows — ${prop} is to-one: filter its columns directly, \`{ ${prop}: { col: … } }\` (docs/querying/filters.md)`,
    });
  }
}

function relationPredicate(
  ctx: Ctx,
  scope: Scope,
  relation: RuntimeRelation,
  value: unknown,
  at: Path,
): Term {
  const { sql } = ctx;
  const many = relation.kind === 'hasMany' ||
    relation.kind === 'hasManyThrough';
  if (!many) refuseToOneAggregate(ctx, scope, String(at.at(-1)), value, at);
  if (relation.discriminator !== undefined) {
    // Polymorphic BelongsTo (specs/polymorphic-relations.md): the filter is
    // over the members' common keys, compiled per arm and gated on the
    // discriminator column.
    const disc = colRef(ctx, scope, relation.discriminator.column);
    const inner = value === null ? undefined : value as Record<string, unknown>;
    const arms = Object.entries(relation.discriminator.map).map(
      ([discValue, targetKey]) =>
        sql`(${disc}::text = ${constant(discValue)} and ${
          existsRelation(ctx, scope, relation, targetKey, inner, at)
        })`,
    );
    const anyArm = sql`(${joinFragments(ctx, arms, ' or ')})`;
    return value === null ? sql`not ${anyArm}` : anyArm;
  }
  if (many) {
    const preds: Term[] = [];
    for (
      const [key, inner] of Object.entries(
        value as Record<string, Record<string, unknown>>,
      )
    ) {
      const innerAt = [...at, key];
      if (inner === undefined) undefinedFilter(ctx, scope.model.key, innerAt);
      if (key === 'some') {
        preds.push(
          existsRelation(ctx, scope, relation, relation.target, inner, innerAt),
        );
      } else if (key === 'none') {
        preds.push(
          existsRelation(
            ctx,
            scope,
            relation,
            relation.target,
            inner,
            innerAt,
            { negate: true },
          ),
        );
      } else if (key === 'every') {
        preds.push(
          existsRelation(
            ctx,
            scope,
            relation,
            relation.target,
            inner,
            innerAt,
            { negate: true, negateInner: true },
          ),
        );
      } else if (key === '_count') {
        preds.push(countRelation(ctx, scope, relation, inner, innerAt));
      } else if (
        key === '_avg' || key === '_sum' || key === '_min' || key === '_max'
      ) {
        preds.push(
          ...aggregateRelation(ctx, scope, relation, key, inner, innerAt),
        );
      } else {
        throw new CosmoError({
          reason: 'invalid-query',
          message: `cosmo: unknown relation filter '${key}'`,
        });
      }
    }
    return conjunction(ctx, preds);
  }
  // to-one: null means "no related row"; an object is a condition on it.
  if (value === null) {
    return existsRelation(
      ctx,
      scope,
      relation,
      relation.target,
      undefined,
      at,
      { negate: true },
    );
  }
  return existsRelation(
    ctx,
    scope,
    relation,
    relation.target,
    value as Record<string, unknown>,
    at,
  );
}

/** Compile a Where object for `scope`. Returns undefined for an empty
 * filter so callers can skip the clause entirely, and the literal `false`
 * for one no row satisfies (`OR: []`, `NOT: {}` — specs/query-compilation.md
 * "Logical blocks"). `at` is the where object's path in the query
 * (`['where']`, `['include', 'posts', 'where']`, …). */
export function compileWhere(
  ctx: Ctx,
  scope: Scope,
  where: Record<string, unknown> | undefined,
  at: Path,
): Fragment | undefined {
  return termClause(ctx, whereTerm(ctx, scope, where, at));
}

function whereTerm(
  ctx: Ctx,
  scope: Scope,
  where: Record<string, unknown> | undefined,
  at: Path,
): Term {
  if (where === undefined) return undefined;
  filterDepth(ctx, at);
  const terms: Term[] = [];
  for (const [key, value] of Object.entries(where)) {
    if (value === undefined) {
      undefinedFilter(ctx, scope.model.key, [...at, key]);
    }
    if (key === 'AND' || key === 'OR') {
      terms.push(foldLogic(
        ctx,
        key,
        logicalParts(
          at,
          key,
          value,
          (entry, entryAt) =>
            entry === undefined
              ? undefinedFilter(ctx, scope.model.key, entryAt)
              : whereTerm(
                ctx,
                scope,
                entry as Record<string, unknown>,
                entryAt,
              ),
        ),
      ));
    } else if (key === 'NOT') {
      refuseNotArray(ctx, scope.model.key, [...at, key], value);
      terms.push(negateTerm(
        ctx,
        underNot(
          ctx,
          () =>
            whereTerm(ctx, scope, value as Record<string, unknown>, [
              ...at,
              key,
            ]),
        ),
      ));
    } else if (key === '$sql') {
      terms.push(...rawFragments(ctx, scope, value));
    } else if (key === '$ref' || key === '$outer' || key === '$root') {
      throw new CosmoError({
        reason: 'invalid-query',
        message: `cosmo: ${
          subjectAt(ctx, scope.model.key, [...at, key])
        }: a column reference goes in an operator's value — { col: { gt: { $ref: 'other' } } } (docs/column-references/outer-row.md)`,
      });
    } else if (scope.model.meta.relations[key] !== undefined) {
      terms.push(
        relationPredicate(
          ctx,
          scope,
          scope.model.meta.relations[key],
          value,
          [...at, key],
        ),
      );
    } else {
      terms.push(
        fieldConditionTerm(ctx, scope, key, value, [...at, key], { scope }),
      );
    }
  }
  return conjunction(ctx, terms);
}
