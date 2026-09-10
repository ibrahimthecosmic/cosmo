// Payload value compilation (specs/mutation-payloads.md + the write half of
// specs/query-compilation.md): the encode side of the decode families for
// INSERT/SET positions, numeric update ops, ScalarList push/remove/set, and
// shape-driven JSON `patch` as chained jsonb_set. Every value binds through
// `param` with its path in the query (specs/statement-cache.md).
import type { Fragment } from 'postgres';
import type { ColumnMeta } from '../types/metadata.ts';
import { type Ctx, param, type Path } from './context.ts';
import {
  arrayLiteral,
  geoExpr,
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

const arrayParam = (value: unknown) => arrayLiteral(value as unknown[]);

/** One plain (replacement) value for a column at `at`, encoded per decode
 * family: geo carriers become geometry, ranges render as literals, JSON
 * serializes via sql.json, lists render as array literals — the rest is a
 * cast param. */
export function writeValue(
  ctx: Ctx,
  column: ColumnMeta,
  value: unknown,
  at: Path,
): Fragment {
  const { sql } = ctx;
  const family = column.decode;
  if (value === null) {
    return sql`${param(ctx, at, value)}${cast(ctx, column.pgType)}`;
  }
  if (family === 'geometry' || family === 'geography') {
    return geoExpr(ctx, column, value, at);
  }
  if (family.startsWith('range:')) {
    return sql`${param(ctx, at, value, { transform: rangeLiteral })}${
      cast(ctx, column.pgType)
    }`;
  }
  // Extensible scalars (specs/extensible-scalars.md): the codec's text form
  // (before the array split — an opaque `x[]` carrier IS the literal text),
  // and the checked vector literal.
  if (family === 'opaque') {
    return sql`${
      param(ctx, at, value, { transform: opaqueText(ctx, column) })
    }${cast(ctx, column.pgType)}`;
  }
  if (family === 'vector') {
    return sql`${param(ctx, at, value, { transform: vectorLiteral(column) })}${
      cast(ctx, column.pgType)
    }`;
  }
  // Scalar lists render as array literals cast to the column's array type.
  if (column.pgType.endsWith('[]')) {
    return sql`${param(ctx, at, value, { transform: arrayParam })}${
      cast(ctx, column.pgType)
    }`;
  }
  if (
    family === 'json' &&
    (column.pgType === 'json' || column.pgType === 'jsonb')
  ) {
    return sql`${param(ctx, at, value, { transform: jsonParam(ctx) })}${
      cast(ctx, column.pgType)
    }`;
  }
  return sql`${param(ctx, at, value)}${cast(ctx, column.pgType)}`;
}

/** The numeric op object folds left-to-right in a fixed documented order:
 * ((current + increment − decrement) × multiply ÷ divide). */
function numericUpdate(
  ctx: Ctx,
  column: ColumnMeta,
  current: Fragment,
  ops: Rec,
  at: Path,
): Fragment {
  const { sql } = ctx;
  let expr = current;
  const operand = (key: string) =>
    sql`${param(ctx, [...at, key], ops[key])}${cast(ctx, column.pgType)}`;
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

const pushLiteral = (value: unknown) =>
  arrayLiteral(Array.isArray(value) ? value : [value]);

/** ScalarList ops (specs/mutation-payloads.md): base is `set` (or the current
 * value), `remove` drops all occurrences element-by-element, `push` appends —
 * remove before push, and push coalesces NULL to '{}' while a pure remove
 * leaves NULL as NULL. */
function listUpdate(
  ctx: Ctx,
  column: ColumnMeta,
  current: Fragment,
  ops: Rec,
  at: Path,
): Fragment {
  const { sql } = ctx;
  const elementType = column.pgType.replace('[]', '');
  let expr = ops.set !== undefined
    ? writeValue(ctx, column, ops.set, [...at, 'set'])
    : current;
  if (ops.remove !== undefined) {
    // One array_remove per element, each element its own parameter — so a
    // list rides indexed paths and a bare element its own.
    const removes = Array.isArray(ops.remove)
      ? ops.remove.map((element, index) => [element, [...at, 'remove', index]])
      : [[ops.remove, [...at, 'remove']]];
    for (const [element, elementAt] of removes as [unknown, Path][]) {
      expr = sql`array_remove(${expr}, ${param(ctx, elementAt, element)}${
        cast(ctx, elementType)
      })`;
    }
  }
  if (ops.push !== undefined) {
    expr = sql`array_cat(coalesce(${expr}, '{}'), ${
      param(ctx, [...at, 'push'], ops.push, { transform: pushLiteral })
    }${cast(ctx, column.pgType)})`;
  }
  return expr;
}

/** JSON `patch` (specs/mutation-payloads.md): ordered chained jsonb_set with
 * create_missing on; paths are dotted Shape paths (`.a.b` → '{a,b}') — shape
 * bits, spliced as constant text-array parameters. A `json`-typed column
 * round-trips through jsonb. */
function jsonPatch(
  ctx: Ctx,
  column: ColumnMeta,
  current: Fragment,
  patches: { path: string; value: unknown }[],
  at: Path,
): Fragment {
  const { sql } = ctx;
  const json = jsonParam(ctx);
  let expr = column.pgType === 'json' ? sql`${current}::jsonb` : current;
  patches.forEach((patch, index) => {
    const segments = patch.path.split('.').slice(1);
    expr = sql`jsonb_set(${expr}, ${sql.array(segments)}::text[], ${
      param(ctx, [...at, 'patch', index, 'value'], patch.value, {
        transform: json,
      })
    }::jsonb, true)`;
  });
  return column.pgType === 'json' ? sql`(${expr})::json` : expr;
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
): Fragment {
  if (!isOpObject(column, value)) return writeValue(ctx, column, value, at);
  const ops = value as Rec;
  const family = column.decode;
  if (family.startsWith('scalarList:')) {
    return listUpdate(ctx, column, current, ops, at);
  }
  if (family === 'json') {
    return jsonPatch(
      ctx,
      column,
      current,
      ops.patch as { path: string; value: unknown }[],
      at,
    );
  }
  return numericUpdate(ctx, column, current, ops, at);
}
