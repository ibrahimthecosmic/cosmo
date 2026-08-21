// WHERE compilation: the per-family operator matrix (src/types/operators.ts
// is the authored surface; metadata decode families pick the roster), the
// logical closers, and relation predicates as EXISTS subqueries. Everything
// composes into the enclosing single statement.
import type { Fragment } from 'postgres';
import type { ColumnMeta, RelationMeta } from '../types/metadata.ts';
import { CosmoError } from './errors.ts';
import {
  allOf,
  colRef,
  type Ctx,
  i18nLateral,
  joinFragments,
  relationJoin,
  type Scope,
  softDeletePredicate,
} from './context.ts';
import { columnOf } from './schema.ts';

/** postgres.js accepts primitives/Date/Uint8Array/arrays; the compiler's
 * values arrive as unknown. */
function param(value: unknown): never {
  return value as never;
}

interface OpEnv {
  ctx: Ctx;
  expr: Fragment;
  column: ColumnMeta;
}

type OpBuilder = (env: OpEnv, value: unknown) => Fragment;
type Roster = Record<string, OpBuilder>;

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

// ---------------------- parameter shaping ----------------------

/** Postgres array-literal text for a JS array. Rendered by the compiler
 * rather than through the driver's `sql.array`: its serializer for array
 * types depends on the per-connection type fetch having completed, so a
 * fresh connection's first statement would send bare elements. */
export function arrayLiteral(values: readonly unknown[]): string {
  const parts = values.map((value) => {
    if (value === null) return 'NULL';
    const text = value instanceof Date
      ? value.toISOString()
      : value instanceof Uint8Array
      ? `\\x${
        Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join('')
      }`
      : String(value);
    return `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
  });
  return `{${parts.join(',')}}`;
}

/** `<expr> = any($1::<type>[])` — the array rides as literal text and the
 * explicit cast resolves it, so the server never has to infer an anyarray
 * type. `pgType` comes from format_type() via the metadata, so the text is
 * generated, not user input. */
function anyList(env: OpEnv, values: unknown[], negate: boolean): Fragment {
  const { sql } = env.ctx;
  if (values.length === 0) return negate ? sql`true` : sql`false`;
  const cast = sql.unsafe(`::${env.column.pgType}[]`);
  const list = sql`${arrayLiteral(values)}${cast}`;
  return negate
    ? sql`not (${env.expr} = any(${list}))`
    : sql`${env.expr} = any(${list})`;
}

function likeEscape(value: string): string {
  return value.replaceAll(/[\\%_]/g, (char) => `\\${char}`);
}

// ---------------------- shared builders ----------------------

const identityOps: Roster = {
  eq: (env, value) => env.ctx.sql`${env.expr} = ${param(value)}`,
  neq: (env, value) => env.ctx.sql`${env.expr} <> ${param(value)}`,
  in: (env, value) => anyList(env, value as unknown[], false),
  notIn: (env, value) => anyList(env, value as unknown[], true),
};

const compareOps: Roster = {
  ...identityOps,
  lt: (env, value) => env.ctx.sql`${env.expr} < ${param(value)}`,
  lte: (env, value) => env.ctx.sql`${env.expr} <= ${param(value)}`,
  gt: (env, value) => env.ctx.sql`${env.expr} > ${param(value)}`,
  gte: (env, value) => env.ctx.sql`${env.expr} >= ${param(value)}`,
};

const stringOps: Roster = {
  ...identityOps,
  contains: (env, value) =>
    env.ctx.sql`${env.expr} like ${`%${likeEscape(value as string)}%`}`,
  startsWith: (env, value) =>
    env.ctx.sql`${env.expr} like ${`${likeEscape(value as string)}%`}`,
  endsWith: (env, value) =>
    env.ctx.sql`${env.expr} like ${`%${likeEscape(value as string)}`}`,
  like: (env, value) => env.ctx.sql`${env.expr} like ${param(value)}`,
  iLike: (env, value) => env.ctx.sql`${env.expr} ilike ${param(value)}`,
  similarTo: (env, value) =>
    env.ctx.sql`${env.expr} similar to ${param(value)}`,
  length: (env, value) =>
    compileOps(
      {
        ctx: env.ctx,
        expr: env.ctx.sql`char_length(${env.expr})`,
        column: NUMBER_COLUMN,
      },
      compareOps,
      value as Record<string, unknown>,
    ),
};

const booleanOps: Roster = {
  eq: identityOps.eq,
  neq: identityOps.neq,
};

// ---------------------- PostGIS (specs/postgis.md) ----------------------

function geoValue(env: OpEnv, value: unknown): Fragment {
  const { sql } = env.ctx;
  const { srid, ...shape } = value as { srid?: number };
  // The metadata always records a geo column's SRID (4326 assumed for bare
  // columns — plans/implementation-state.md).
  const geometry = sql`ST_SetSRID(ST_GeomFromGeoJSON(${
    JSON.stringify(shape)
  }), ${(srid ?? env.column.srid) as number})`;
  return env.column.decode === 'geography'
    ? sql`${geometry}::geography`
    : geometry;
}

function geoFn(name: string): OpBuilder {
  return (env, value) =>
    env.ctx.sql`${env.ctx.sql.unsafe(name)}(${env.expr}, ${
      geoValue(env, value)
    })`;
}

const geographyOps: Roster = {
  dWithin: (env, value) => {
    const { from, distance } = value as { from: unknown; distance: number };
    return env.ctx.sql`ST_DWithin(${env.expr}, ${
      geoValue(env, from)
    }, ${distance})`;
  },
  intersects: geoFn('ST_Intersects'),
  covers: geoFn('ST_Covers'),
  coveredBy: geoFn('ST_CoveredBy'),
  bboxIntersects: (env, value) =>
    env.ctx.sql`${env.expr} && ${geoValue(env, value)}`,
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
  const text = value instanceof Date ? value.toISOString() : String(value);
  return `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

export function rangeLiteral(value: unknown): string {
  const range = value as {
    empty?: boolean;
    lower?: unknown;
    upper?: unknown;
    bounds?: string;
  };
  if (range.empty === true) return 'empty';
  const bounds = range.bounds ?? '[)';
  const lower = range.lower === null ? '' : rangeElementText(range.lower);
  const upper = range.upper === null ? '' : rangeElementText(range.upper);
  return `${bounds[0]}${lower},${upper}${bounds[1]}`;
}

function rangeValue(env: OpEnv, value: unknown): Fragment {
  return env.ctx.sql`${rangeLiteral(value)}${
    env.ctx.sql.unsafe(`::${env.column.pgType}`)
  }`;
}

function rangeOp(operator: string): OpBuilder {
  return (env, value) =>
    env.ctx.sql`${env.expr} ${env.ctx.sql.unsafe(operator)} ${
      rangeValue(env, value)
    }`;
}

const RANGE_ELEMENT_TYPES: Record<string, string> = {
  int4: 'int4',
  int8: 'int8',
  num: 'numeric',
  ts: 'timestamp',
  tstz: 'timestamptz',
  date: 'date',
};

const rangeOps: Roster = {
  eq: (env, value) => env.ctx.sql`${env.expr} = ${rangeValue(env, value)}`,
  neq: (env, value) => env.ctx.sql`${env.expr} <> ${rangeValue(env, value)}`,
  in: (env, value) =>
    anyList(env, (value as unknown[]).map(rangeLiteral), false),
  notIn: (env, value) =>
    anyList(env, (value as unknown[]).map(rangeLiteral), true),
  overlaps: rangeOp('&&'),
  contains: rangeOp('@>'),
  containedBy: rangeOp('<@'),
  adjacent: rangeOp('-|-'),
  strictlyLeft: rangeOp('<<'),
  strictlyRight: rangeOp('>>'),
  notExtendsRight: rangeOp('&<'),
  notExtendsLeft: rangeOp('&>'),
  containsElement: (env, value) => {
    const flavor = env.column.decode.slice('range:'.length);
    return env.ctx.sql`${env.expr} @> ${param(value)}${
      env.ctx.sql.unsafe(`::${RANGE_ELEMENT_TYPES[flavor]}`)
    }`;
  },
};

// ---------------------- scalar lists ----------------------

function listCompare(operator: string): OpBuilder {
  return (env, value) =>
    env.ctx.sql`${env.expr} ${env.ctx.sql.unsafe(operator)} ${
      arrayLiteral(value as unknown[])
    }${env.ctx.sql.unsafe(`::${env.column.pgType}`)}`;
}

const scalarListOps: Roster = {
  eq: listCompare('='),
  neq: listCompare('<>'),
  lt: listCompare('<'),
  lte: listCompare('<='),
  gt: listCompare('>'),
  gte: listCompare('>='),
  contains: listCompare('@>'),
  containedBy: listCompare('<@'),
  overlap: listCompare('&&'),
  length: (env, value) =>
    compileOps(
      {
        ctx: env.ctx,
        expr: env.ctx.sql`coalesce(cardinality(${env.expr}), 0)`,
        column: NUMBER_COLUMN,
      },
      compareOps,
      value as Record<string, unknown>,
    ),
};

// ---------------------- full-text search ----------------------

/** `websearch_to_tsquery` with the regconfig the metadata records for the
 * column (specs/full-text-search.md): translated sources map the query's
 * resolved lang through `configs` (`config` is the CASE's default);
 * untranslated columns carry a single `config`. No recorded config leaves
 * the server's `default_text_search_config` in charge. */
export function tsQuery(
  ctx: Ctx,
  column: ColumnMeta,
  query: unknown,
): Fragment {
  const config = column.configs?.[ctx.lang ?? ''] ?? column.config;
  return config === undefined
    ? ctx.sql`websearch_to_tsquery(${param(query)})`
    : ctx.sql`websearch_to_tsquery(${param(config)}::regconfig, ${
      param(query)
    })`;
}

const tsVectorOps: Roster = {
  query: (env, value) =>
    env.ctx.sql`${env.expr} @@ ${tsQuery(env.ctx, env.column, value)}`,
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

function jsonPredicate(
  env: OpEnv,
  jsonExpr: Fragment,
  condition: unknown,
  mode: JsonMode | undefined,
): Fragment {
  const { sql } = env.ctx;
  if (typeof condition === 'boolean') {
    // A boolean leaf's condition IS the expected value (JsonFilter<'boolean'>).
    return sql`(${jsonExpr} #>> '{}')::boolean = ${condition}`;
  }
  const cond = condition as Record<string, unknown>;
  const resolved = mode ?? inferJsonMode(cond);
  if (resolved === 'string') {
    return compileOps(
      { ctx: env.ctx, expr: sql`${jsonExpr} #>> '{}'`, column: env.column },
      stringOps,
      cond,
    );
  }
  if (resolved === 'number') {
    return compileOps(
      {
        ctx: env.ctx,
        expr: sql`(${jsonExpr} #>> '{}')::numeric`,
        column: NUMBER_COLUMN,
      },
      compareOps,
      cond,
    );
  }
  if (resolved === 'boolean') {
    return compileOps(
      {
        ctx: env.ctx,
        expr: sql`(${jsonExpr} #>> '{}')::boolean`,
        column: env.column,
      },
      booleanOps,
      cond,
    );
  }
  const preds: Fragment[] = [];
  if (cond.eq !== undefined) {
    preds.push(sql`${jsonExpr} = ${sql.json(cond.eq as never)}::jsonb`);
  }
  if (cond.neq !== undefined) {
    preds.push(sql`${jsonExpr} <> ${sql.json(cond.neq as never)}::jsonb`);
  }
  if (cond.contains !== undefined) {
    preds.push(sql`${jsonExpr} @> ${sql.json(cond.contains as never)}::jsonb`);
  }
  if (resolved === 'array') {
    if (cond.length !== undefined) {
      preds.push(compileOps(
        {
          ctx: env.ctx,
          expr: sql`jsonb_array_length(${jsonExpr})`,
          column: NUMBER_COLUMN,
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
        sql`${jsonExpr} -> ${filter.index}::int`,
        filter.condition,
        filter.as,
      ));
    }
  } else {
    if (cond.keys !== undefined) {
      preds.push(compileOps(
        {
          ctx: env.ctx,
          expr: sql`array(select jsonb_object_keys(${jsonExpr}))`,
          column: { ...NUMBER_COLUMN, pgType: 'text[]' },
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
        sql`${jsonExpr} -> ${filter.key}::text`,
        filter.condition,
        undefined,
      ));
    }
  }
  if (preds.length === 0) {
    throw new CosmoError('cosmo: empty JSON filter condition');
  }
  return joinFragments(env.ctx, preds, ' and ');
}

function compileJsonOperators(
  env: OpEnv,
  cond: Record<string, unknown>,
  inheritedAs?: JsonMode,
): Fragment {
  const { sql } = env.ctx;
  const jsonExpr = sql`(${env.expr})::jsonb`;
  // Logical closers restate operators for the same column, so the column's
  // `as` reaches them by inheritance (only the outermost object carries it).
  const as = (cond.as as JsonMode | undefined) ?? inheritedAs;
  const preds: Fragment[] = [];
  for (const [key, value] of Object.entries(cond)) {
    if (value === undefined || key === 'as') continue;
    if (key === 'where') {
      preds.push(jsonPredicate(env, jsonExpr, value, as));
    } else if (key === 'isNull') {
      preds.push(
        value === true
          ? sql`${env.expr} is null`
          : sql`${env.expr} is not null`,
      );
    } else if (key === 'NOT') {
      preds.push(
        sql`not (${
          compileJsonOperators(env, value as Record<string, unknown>, as)
        })`,
      );
    } else if (key === 'AND' || key === 'OR') {
      const parts = (Array.isArray(value) ? value : [value]).map((entry) =>
        compileJsonOperators(env, entry as Record<string, unknown>, as)
      );
      preds.push(
        sql`(${
          joinFragments(env.ctx, parts, key === 'AND' ? ' and ' : ' or ')
        })`,
      );
    } else {
      throw new CosmoError(`cosmo: unknown JSON operator '${key}'`);
    }
  }
  if (preds.length === 0) return sql`true`;
  return joinFragments(env.ctx, preds, ' and ');
}

// ---------------------- dispatch ----------------------

const FAMILY_ROSTERS: Record<string, Roster> = {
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
};

function rosterFor(column: ColumnMeta): Roster {
  const family = column.decode;
  if (family.startsWith('scalarList:')) return scalarListOps;
  if (family.startsWith('range:')) return rangeOps;
  if (family.startsWith('enum:')) return identityOps;
  const roster = FAMILY_ROSTERS[family];
  if (roster === undefined) {
    throw new CosmoError(`cosmo: no operators for decode family '${family}'`);
  }
  return roster;
}

function compileOps(
  env: OpEnv,
  roster: Roster,
  cond: Record<string, unknown>,
): Fragment {
  const { sql } = env.ctx;
  const preds: Fragment[] = [];
  for (const [key, value] of Object.entries(cond)) {
    if (value === undefined || key === 'args') continue;
    if (key === 'isNull') {
      preds.push(
        value === true
          ? sql`${env.expr} is null`
          : sql`${env.expr} is not null`,
      );
    } else if (key === 'NOT') {
      preds.push(
        sql`not (${compileOps(env, roster, value as Record<string, unknown>)})`,
      );
    } else if (key === 'AND' || key === 'OR') {
      const parts = (Array.isArray(value) ? value : [value]).map((entry) =>
        compileOps(env, roster, entry as Record<string, unknown>)
      );
      preds.push(
        sql`(${
          joinFragments(env.ctx, parts, key === 'AND' ? ' and ' : ' or ')
        })`,
      );
    } else {
      const builder = roster[key];
      if (builder === undefined) {
        throw new CosmoError(`cosmo: unknown operator '${key}'`);
      }
      preds.push(builder(env, value));
    }
  }
  if (preds.length === 0) return sql`true`;
  return joinFragments(env.ctx, preds, ' and ');
}

/** One condition against an arbitrary expression: shorthand values mean
 * equality; operator objects dispatch through the column's family roster.
 * Shared by field conditions and HAVING's aggregate blocks. */
export function compileValueCondition(
  ctx: Ctx,
  expr: Fragment,
  column: ColumnMeta,
  condition: unknown,
): Fragment {
  const env: OpEnv = { ctx, expr, column };
  if (condition === null) return ctx.sql`${expr} is null`;
  if (
    typeof condition !== 'object' || condition instanceof Date ||
    condition instanceof Uint8Array
  ) {
    return identityOps.eq(env, condition);
  }
  if (column.decode === 'json') {
    return compileJsonOperators(env, condition as Record<string, unknown>);
  }
  return compileOps(
    env,
    rosterFor(column),
    condition as Record<string, unknown>,
  );
}

/** One field condition; CustomSql sites pass their args into the expression
 * (specs/custom-columns.md). */
export function compileFieldCondition(
  ctx: Ctx,
  scope: Scope,
  prop: string,
  condition: unknown,
): Fragment {
  const column = columnOf(scope.model, prop);
  const args = typeof condition === 'object' && condition !== null
    ? (condition as Record<string, unknown>).args
    : undefined;
  return compileValueCondition(
    ctx,
    colRef(ctx, scope, prop, args),
    column,
    condition,
  );
}

// ---------------------- relation predicates ----------------------

function existsRelation(
  ctx: Ctx,
  scope: Scope,
  relation: RelationMeta,
  targetKey: string,
  innerWhere: Record<string, unknown> | undefined,
  options: { negate?: boolean; negateInner?: boolean } = {},
): Fragment {
  const { sql } = ctx;
  const { target, from, joined } = relationJoin(
    ctx,
    scope,
    relation,
    targetKey,
  );
  const preds: Fragment[] = [joined];
  const softDelete = softDeletePredicate(ctx, target, {});
  if (softDelete !== undefined) preds.push(softDelete);
  const inner = compileWhere(ctx, target, innerWhere);
  if (options.negateInner === true) {
    // `every P` ≡ no related row violating P.
    preds.push(inner === undefined ? sql`false` : sql`not (${inner})`);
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

function relationPredicate(
  ctx: Ctx,
  scope: Scope,
  relation: RelationMeta,
  value: unknown,
): Fragment {
  const { sql } = ctx;
  if (relation.discriminator !== undefined) {
    // Polymorphic BelongsTo (specs/polymorphic-relations.md): the filter is
    // over the members' common keys, compiled per arm and gated on the
    // discriminator column.
    const disc = colRef(ctx, scope, relation.discriminator.column);
    const inner = value === null ? undefined : value as Record<string, unknown>;
    const arms = Object.entries(relation.discriminator.map).map(
      ([discValue, targetKey]) =>
        sql`(${disc}::text = ${discValue} and ${
          existsRelation(ctx, scope, relation, targetKey, inner)
        })`,
    );
    const anyArm = sql`(${joinFragments(ctx, arms, ' or ')})`;
    return value === null ? sql`not ${anyArm}` : anyArm;
  }
  if (relation.kind === 'hasMany' || relation.kind === 'hasManyThrough') {
    const preds: Fragment[] = [];
    for (
      const [key, inner] of Object.entries(
        value as Record<string, Record<string, unknown>>,
      )
    ) {
      if (inner === undefined) continue;
      if (key === 'some') {
        preds.push(
          existsRelation(ctx, scope, relation, relation.target, inner),
        );
      } else if (key === 'none') {
        preds.push(
          existsRelation(ctx, scope, relation, relation.target, inner, {
            negate: true,
          }),
        );
      } else if (key === 'every') {
        preds.push(
          existsRelation(ctx, scope, relation, relation.target, inner, {
            negate: true,
            negateInner: true,
          }),
        );
      } else {
        throw new CosmoError(`cosmo: unknown relation filter '${key}'`);
      }
    }
    if (preds.length === 0) return sql`true`;
    return joinFragments(ctx, preds, ' and ');
  }
  // to-one: null means "no related row"; an object is a condition on it.
  if (value === null) {
    return existsRelation(ctx, scope, relation, relation.target, undefined, {
      negate: true,
    });
  }
  return existsRelation(
    ctx,
    scope,
    relation,
    relation.target,
    value as Record<string, unknown>,
  );
}

/** Compile a Where object for `scope`. Returns undefined for an empty
 * filter so callers can skip the clause entirely. */
export function compileWhere(
  ctx: Ctx,
  scope: Scope,
  where: Record<string, unknown> | undefined,
): Fragment | undefined {
  if (where === undefined) return undefined;
  const { sql } = ctx;
  const preds: Fragment[] = [];
  for (const [key, value] of Object.entries(where)) {
    if (value === undefined) continue;
    if (key === 'AND' || key === 'OR') {
      const parts = (Array.isArray(value) ? value : [value])
        .map((entry) =>
          compileWhere(ctx, scope, entry as Record<string, unknown>)
        )
        .filter((part): part is Fragment => part !== undefined);
      if (parts.length > 0) {
        preds.push(
          sql`(${joinFragments(ctx, parts, key === 'AND' ? ' and ' : ' or ')})`,
        );
      }
    } else if (key === 'NOT') {
      const inner = compileWhere(ctx, scope, value as Record<string, unknown>);
      if (inner !== undefined) preds.push(sql`not (${inner})`);
    } else if (scope.model.meta.relations[key] !== undefined) {
      preds.push(
        relationPredicate(ctx, scope, scope.model.meta.relations[key], value),
      );
    } else {
      preds.push(compileFieldCondition(ctx, scope, key, value));
    }
  }
  return allOf(ctx, preds);
}
