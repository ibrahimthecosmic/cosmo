// Payload value compilation (specs/mutation-payloads.md + the write half of
// specs/query-compilation.md): the encode side of the decode families for
// INSERT/SET positions, numeric update ops, ScalarList push/remove/set, and
// shape-driven JSON `patch` as chained jsonb_set.
import type { Fragment } from 'postgres';
import type { ColumnMeta } from '../types/metadata.ts';
import type { Ctx } from './context.ts';
import { arrayLiteral, rangeLiteral } from './where.ts';

type Rec = Record<string, unknown>;

/** postgres.js accepts primitives/Date/Uint8Array/arrays; the compiler's
 * values arrive as unknown. */
function param(value: unknown): never {
  return value as never;
}

/** Every payload parameter is cast to the column's declared type, so type
 * resolution never depends on the parameter's position (INSERT … SELECT and
 * CTE-fed positions can't infer). `pgType` is format_type() output from the
 * metadata — generated text, not user input (the where.ts anyList stance). */
function cast(ctx: Ctx, pgType: string): Fragment {
  return ctx.sql.unsafe(`::${pgType}`);
}

/** One plain (replacement) value for a column, encoded per decode family:
 * geo carriers become geometry, ranges render as literals, JSON serializes
 * via sql.json, lists render as array literals — the rest is a cast param. */
export function writeValue(
  ctx: Ctx,
  column: ColumnMeta,
  value: unknown,
): Fragment {
  const { sql } = ctx;
  const family = column.decode;
  if (value === null) return sql`${param(null)}${cast(ctx, column.pgType)}`;
  if (family === 'geometry' || family === 'geography') {
    // The carrier merges `srid` beside the GeoJSON members (specs/postgis.md);
    // strip it and pin the SRID explicitly, defaulting to the column's.
    const { srid, ...shape } = value as { srid?: number };
    const geometry = sql`ST_SetSRID(ST_GeomFromGeoJSON(${
      JSON.stringify(shape)
    }), ${(srid ?? column.srid) as number})`;
    return family === 'geography' ? sql`${geometry}::geography` : geometry;
  }
  if (family.startsWith('range:')) {
    return sql`${rangeLiteral(value)}${cast(ctx, column.pgType)}`;
  }
  // Split on the physical type, not just the decode family: a `json`-carrier
  // column can sit on a non-JSON pgType (an entry-authored array/exotic
  // column), where the array/param spellings are the ones Postgres casts.
  if (column.pgType.endsWith('[]')) {
    return sql`${arrayLiteral(value as unknown[])}${cast(ctx, column.pgType)}`;
  }
  if (
    family === 'json' &&
    (column.pgType === 'json' || column.pgType === 'jsonb')
  ) {
    return sql`${sql.json(value as never)}${cast(ctx, column.pgType)}`;
  }
  return sql`${param(value)}${cast(ctx, column.pgType)}`;
}

/** The numeric op object folds left-to-right in a fixed documented order:
 * ((current + increment − decrement) × multiply ÷ divide). */
function numericUpdate(
  ctx: Ctx,
  column: ColumnMeta,
  current: Fragment,
  ops: Rec,
): Fragment {
  const { sql } = ctx;
  let expr = current;
  const operand = (value: unknown) =>
    sql`${param(value)}${cast(ctx, column.pgType)}`;
  if (ops.increment !== undefined) {
    expr = sql`(${expr} + ${operand(ops.increment)})`;
  }
  if (ops.decrement !== undefined) {
    expr = sql`(${expr} - ${operand(ops.decrement)})`;
  }
  if (ops.multiply !== undefined) {
    expr = sql`(${expr} * ${operand(ops.multiply)})`;
  }
  if (ops.divide !== undefined) {
    expr = sql`(${expr} / ${operand(ops.divide)})`;
  }
  return expr;
}

/** ScalarList ops (specs/mutation-payloads.md): base is `set` (or the current
 * value), `remove` drops all occurrences element-by-element, `push` appends —
 * remove before push, and push coalesces NULL to '{}' while a pure remove
 * leaves NULL as NULL. */
function listUpdate(
  ctx: Ctx,
  column: ColumnMeta,
  current: Fragment,
  ops: Rec,
): Fragment {
  const { sql } = ctx;
  const elementType = column.pgType.replace('[]', '');
  let expr = ops.set !== undefined ? writeValue(ctx, column, ops.set) : current;
  const removes = ops.remove === undefined
    ? []
    : Array.isArray(ops.remove)
    ? ops.remove
    : [ops.remove];
  for (const element of removes) {
    expr = sql`array_remove(${expr}, ${param(element)}${
      cast(ctx, elementType)
    })`;
  }
  if (ops.push !== undefined) {
    const pushed = Array.isArray(ops.push) ? ops.push : [ops.push];
    expr = sql`array_cat(coalesce(${expr}, '{}'), ${arrayLiteral(pushed)}${
      cast(ctx, column.pgType)
    })`;
  }
  return expr;
}

/** JSON `patch` (specs/mutation-payloads.md): ordered chained jsonb_set with
 * create_missing on; paths are dotted Shape paths (`.a.b` → '{a,b}'). A
 * `json`-typed column round-trips through jsonb. */
function jsonPatch(
  ctx: Ctx,
  column: ColumnMeta,
  current: Fragment,
  patches: { path: string; value: unknown }[],
): Fragment {
  const { sql } = ctx;
  let expr = column.pgType === 'json' ? sql`${current}::jsonb` : current;
  for (const patch of patches) {
    const segments = patch.path.split('.').slice(1);
    expr = sql`jsonb_set(${expr}, ${sql.array(segments)}::text[], ${
      sql.json(patch.value as never)
    }::jsonb, true)`;
  }
  return column.pgType === 'json' ? sql`(${expr})::json` : expr;
}

/** True when an update value is an op object rather than a replacement, per
 * the column's family: non-array objects on list/numeric columns, and the
 * `patch`-keyed object on JSON columns (`Json<T>` rejects shapes with an own
 * `patch` key, so the discriminant is unambiguous). */
function isOpObject(column: ColumnMeta, value: unknown): boolean {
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
 * to `current` — the reference the ops read the existing value through. */
export function updateValue(
  ctx: Ctx,
  column: ColumnMeta,
  current: Fragment,
  value: unknown,
): Fragment {
  if (!isOpObject(column, value)) return writeValue(ctx, column, value);
  const ops = value as Rec;
  const family = column.decode;
  if (family.startsWith('scalarList:')) {
    return listUpdate(ctx, column, current, ops);
  }
  if (family === 'json') {
    return jsonPatch(
      ctx,
      column,
      current,
      ops.patch as { path: string; value: unknown }[],
    );
  }
  return numericUpdate(ctx, column, current, ops);
}
