// aggregate() and groupBy() compilation (specs/aggregates.md): one SELECT,
// precise decode per column family (_avg numbers, Decimal string carriers,
// bigint sums staying bigint), HAVING over aggregate expressions and
// by-columns.
import type { Fragment } from 'postgres';
import { CosmoError } from './errors.ts';
import {
  allOf,
  colRef,
  constant,
  type Ctx,
  i18nLateral,
  joinFragments,
  newScope,
  type Path,
  type Scope,
  scopeFrom,
  showPath,
  softDeletePredicate,
} from './context.ts';
import { columnOf, type RuntimeModel } from './schema.ts';
import type { ColumnMeta } from '../types/metadata.ts';
import {
  compileFieldCondition,
  compileValueCondition,
  compileWhere,
  NUMBER_COLUMN,
  rawFragments,
} from './where.ts';
import {
  buildOrder,
  liveListStatement,
  orderDirOf,
  orderSuffix,
  pageLimit,
  pageLimits,
  snapshotColumn,
  valueDecoder,
  valueExpr,
} from './compile.ts';
import { type Decoder, decoderFor, type Transport } from './decode.ts';
import type { GroupRefs, RefSite } from './refs.ts';

type Rec = Record<string, unknown>;

const AGG_BLOCKS = ['_count', '_avg', '_sum', '_min', '_max'] as const;
type AggBlock = (typeof AGG_BLOCKS)[number];

function isAggBlock(key: string): key is AggBlock {
  return (AGG_BLOCKS as readonly string[]).includes(key);
}

interface AggValue {
  expr: Fragment;
  decode: Decoder | undefined;
  /** Column meta the HAVING operator roster dispatches on. */
  column: typeof NUMBER_COLUMN;
}

const countNumber: Decoder = (value) => Number(value);

/** The SQL expression + decode for one aggregate cell. `_avg` casts plain
 * numerics to float8 (JS number carrier) but leaves Decimal's exact string;
 * `_sum` keeps the column's width (bigint stays bigint). On the JSON
 * transport (live groupBy pages) exact carriers ride as text — jsonb would
 * flatten bigint sums and decimal strings into lossy JSON numbers. */
/** What the type layer already says `_avg` and `_sum` take —
 * `SelectScalarFields<Model, Numeric | Decimal>` (specs/aggregates.md) —
 * enforced again at runtime, for the caller who reached the client through
 * `as never` or from plain JS. Postgres also averages and sums `interval`,
 * but this compiler casts a non-decimal average to `float8` and interval
 * has no such cast, so it is not one of ours. An `opaque` column is not
 * judged here: cosmo does not know its type, so the database is the only
 * thing that can. */
const NUMERIC_AGG: ReadonlySet<string> = new Set([
  'number',
  'bigint',
  'decimal',
  'opaque',
]);

function numericOnly(
  scope: Scope,
  block: AggBlock,
  column: ColumnMeta,
): void {
  if (NUMERIC_AGG.has(column.decode)) return;
  throw new CosmoError(
    `cosmo: ${scope.model.key}: \`${block}.${column.column}\` needs a numeric column — it is ${column.decode} (specs/aggregates.md)`,
  );
}

function aggValue(
  ctx: Ctx,
  scope: Scope,
  block: AggBlock,
  name: string,
  transport: Transport,
): AggValue {
  const { sql } = ctx;
  if (block === '_count') {
    const expr = name === '_all'
      ? sql`count(*)`
      : sql`count(${colRef(ctx, scope, name)})`;
    return { expr, decode: countNumber, column: NUMBER_COLUMN };
  }
  const column = columnOf(scope.model, name);
  const ref = colRef(ctx, scope, name);
  const exact = transport === 'json' ? sql`::text` : sql``;
  if (block === '_avg' || block === '_sum') numericOnly(scope, block, column);
  if (block === '_avg') {
    return column.decode === 'decimal'
      ? { expr: sql`avg(${ref})${exact}`, decode: undefined, column }
      : {
        expr: sql`avg(${ref})::float8`,
        decode: undefined,
        column: NUMBER_COLUMN,
      };
  }
  if (block === '_sum') {
    if (column.decode === 'bigint') {
      return {
        expr: sql`sum(${ref})${exact}`,
        decode: decoderFor('bigint', transport, '_count'),
        column,
      };
    }
    return column.decode === 'decimal'
      ? { expr: sql`sum(${ref})${exact}`, decode: undefined, column }
      : {
        expr: sql`sum(${ref})::float8`,
        decode: undefined,
        column: NUMBER_COLUMN,
      };
  }
  const fn = block === '_min' ? sql`min` : sql`max`;
  return {
    expr: sql`${fn}(${valueExpr(ctx, scope, name, undefined, transport)})`,
    decode: valueDecoder(ctx, column, transport, `${scope.model.key}.${name}`),
    column,
  };
}

interface AggEntry {
  block: AggBlock;
  /** '_all', a column prop, or '' for the bare `_count: true`. */
  name: string;
  alias: string;
  value: AggValue;
}

function aggEntries(
  ctx: Ctx,
  scope: Scope,
  query: Rec,
  transport: Transport = 'native',
): AggEntry[] {
  const entries: AggEntry[] = [];
  const push = (block: AggBlock, name: string) => {
    entries.push({
      block,
      name,
      alias: `__a${entries.length}`,
      value: aggValue(
        ctx,
        scope,
        block,
        name === '' ? '_all' : name,
        transport,
      ),
    });
  };
  for (const block of AGG_BLOCKS) {
    const arg = query[block];
    if (arg === undefined) continue;
    if (block === '_count' && arg === true) {
      push('_count', '');
      continue;
    }
    for (const [name, picked] of Object.entries(arg as Rec)) {
      if (picked === undefined) continue;
      push(block, name);
    }
  }
  return entries;
}

function assembleAgg(entries: AggEntry[], row: Rec): Rec {
  const result: Rec = {};
  for (const entry of entries) {
    const raw = row[entry.alias];
    const value = entry.value.decode === undefined
      ? raw
      : entry.value.decode(raw);
    if (entry.block === '_count' && entry.name === '') {
      result._count = value;
    } else {
      const block = (result[entry.block] ??= {}) as Rec;
      block[entry.name] = value;
    }
  }
  return result;
}

export interface CompiledAggregate {
  statement: Fragment;
  assemble(row: Rec): Rec;
}

export function compileAggregate(
  ctx: Ctx,
  model: RuntimeModel,
  query: Rec,
): CompiledAggregate {
  const { sql } = ctx;
  const scope = newScope(ctx, model);
  const entries = aggEntries(ctx, scope, query);
  if (entries.length === 0) {
    throw new CosmoError(
      'cosmo: aggregate() needs at least one aggregate block',
    );
  }
  const preds: Fragment[] = [];
  const softDelete = softDeletePredicate(ctx, scope, query);
  if (softDelete !== undefined) preds.push(softDelete);
  const where = compileWhere(ctx, scope, query.where as Rec | undefined, [
    'where',
  ]);
  if (where !== undefined) preds.push(where);
  const items = entries.map((entry) =>
    sql`${entry.value.expr} as ${sql(entry.alias)}`
  );
  const i18n = i18nLateral(ctx, scope);
  const from = i18n === undefined
    ? scopeFrom(ctx, scope)
    : sql`${scopeFrom(ctx, scope)} ${i18n}`;
  const wherePart = allOf(ctx, preds);
  const statement = wherePart === undefined
    ? sql`select ${joinFragments(ctx, items, ', ')} from ${from}`
    : sql`select ${
      joinFragments(ctx, items, ', ')
    } from ${from} where ${wherePart}`;
  return { statement, assemble: (row) => assembleAgg(entries, row) };
}

/** Live aggregate: the plain statement plus the snapshot column
 * (specs/subscriptions.md "Redundant marks"); one row either way. */
export function compileLiveAggregate(
  ctx: Ctx,
  model: RuntimeModel,
  query: Rec,
): CompiledAggregate {
  const { sql } = ctx;
  const inner = compileAggregate(ctx, model, query);
  return {
    statement: sql`with q as (${inner.statement}) select q.*, ${
      snapshotColumn(ctx)
    } from q`,
    assemble: inner.assemble,
  };
}

// ---------------------- groupBy ----------------------

/** A groupBy's row-level vocabulary is its `by` columns: SQL admits nothing
 * else outside an aggregate, and says so as a bare 42803 naming the column
 * with no hint that `by` is what it is missing from. `Having` and
 * `OrderByGroupBy` block non-`by` scalars in the type layer, and neither
 * reaches a caller coming through plain JS. */
function groupedOnly(
  scope: Scope,
  by: ReadonlySet<string>,
  key: string,
  at: Path,
): void {
  if (by.has(key)) return;
  throw new CosmoError(
    `cosmo: ${scope.model.key}: \`${
      showPath(at)
    }\` is not one of the grouped columns (${
      [...by].join(', ')
    }) — a groupBy reads a plain column only where it is grouped, everything else through an aggregate block (specs/aggregates.md)`,
  );
}

/** What a reference in a grouped query resolves against: a `by` column or
 * an aggregate of the group's rows (specs/column-refs.md "Aggregates and
 * counts"). */
function groupRefs(
  ctx: Ctx,
  scope: Scope,
  by: ReadonlySet<string>,
): GroupRefs {
  return {
    scope,
    by,
    aggregate: (block, name) => {
      const cell = aggValue(ctx, scope, block as AggBlock, name, 'native');
      return { expr: cell.expr, column: cell.column };
    },
  };
}

function compileHaving(
  ctx: Ctx,
  scope: Scope,
  having: Rec,
  at: Path,
  by: ReadonlySet<string>,
): Fragment | undefined {
  const { sql } = ctx;
  // References name a `by` column or an aggregate (specs/column-refs.md
  // "Aggregates and counts").
  const refs: RefSite = { group: groupRefs(ctx, scope, by) };
  const preds: Fragment[] = [];
  for (const [key, value] of Object.entries(having)) {
    if (value === undefined) continue;
    if (key === 'AND' || key === 'OR') {
      const entries = Array.isArray(value)
        ? value.map((entry, index) => [entry, [...at, key, index]])
        : [[value, [...at, key]]];
      const parts = (entries as [Rec, Path][])
        .map(([entry, entryAt]) =>
          compileHaving(ctx, scope, entry, entryAt, by)
        )
        .filter((part): part is Fragment => part !== undefined);
      if (parts.length > 0) {
        preds.push(
          sql`(${joinFragments(ctx, parts, key === 'AND' ? ' and ' : ' or ')})`,
        );
      }
    } else if (key === 'NOT') {
      const inner = compileHaving(ctx, scope, value as Rec, [...at, 'NOT'], by);
      if (inner !== undefined) preds.push(sql`not (${inner})`);
    } else if (key === '$sql') {
      // A raw group predicate (specs/raw-sql.md): the aggregate the blocks
      // cannot spell — two aggregates compared, a `filter`, a `distinct`.
      // Grouped-column discipline is Postgres's to enforce (42803).
      preds.push(...rawFragments(ctx, scope, value));
    } else if (isAggBlock(key)) {
      for (const [name, condition] of Object.entries(value as Rec)) {
        if (condition === undefined) continue;
        const cell = aggValue(ctx, scope, key, name, 'native');
        preds.push(
          compileValueCondition(
            ctx,
            cell.expr,
            cell.column,
            condition,
            [...at, key, name],
            scope.model.key,
            refs,
          ),
        );
      }
    } else {
      groupedOnly(scope, by, key, [...at, key]);
      preds.push(
        compileFieldCondition(ctx, scope, key, value, [...at, key], refs),
      );
    }
  }
  return allOf(ctx, preds);
}

/** OrderByGroupBy: scalar keys order by the grouped column; aggregate
 * blocks order by the aggregate expression; `$sql` by a raw expression. */
function groupOrder(
  ctx: Ctx,
  scope: Scope,
  query: Rec,
  by: ReadonlySet<string>,
): { expr: Fragment; suffix: string }[] {
  const orderItems: { expr: Fragment; suffix: string }[] = [];
  for (const [key, value] of Object.entries((query.orderBy ?? {}) as Rec)) {
    if (value === undefined) continue;
    if (key === '$sql') {
      // Raw group order expressions (specs/raw-sql.md) compile as findMany's.
      for (const item of buildOrder(ctx, scope, { $sql: value }, ['orderBy'])) {
        orderItems.push({ expr: item.expr, suffix: orderSuffix(item) });
      }
    } else if (isAggBlock(key)) {
      for (const [name, dir] of Object.entries(value as Rec)) {
        if (dir === undefined) continue;
        orderItems.push({
          expr: aggValue(ctx, scope, key, name, 'native').expr,
          suffix: orderSuffix(orderDirOf(dir, ['orderBy', key, name])),
        });
      }
    } else {
      groupedOnly(scope, by, key, ['orderBy', key]);
      for (
        const item of buildOrder(
          ctx,
          scope,
          { [key]: value },
          ['orderBy'],
          groupRefs(ctx, scope, by),
        )
      ) {
        orderItems.push({ expr: item.expr, suffix: orderSuffix(item) });
      }
    }
  }
  return orderItems;
}

/** A geo or vector `by` column groups by its projected form (GeoJSON, the
 * vector's text), which a distance order cannot read: when the order has a
 * `distanceFrom`, those columns group by themselves too, so `a <-> b` reads
 * grouped columns — the operand's column as well as the key's. */
function rawGroupKeys(ctx: Ctx, scope: Scope, query: Rec): Fragment[] {
  const distance = Object.values((query.orderBy ?? {}) as Rec).some((value) =>
    typeof value === 'object' && value !== null && 'distanceFrom' in value
  );
  if (!distance) return [];
  return (query.by as string[])
    .filter((prop) =>
      ['geometry', 'geography', 'vector'].includes(
        columnOf(scope.model, prop).decode,
      )
    )
    .map((prop) => colRef(ctx, scope, prop));
}

export interface CompiledGroupBy {
  statement: Fragment;
  assemble(row: Rec): Rec;
}

export function compileGroupBy(
  ctx: Ctx,
  model: RuntimeModel,
  query: Rec,
): CompiledGroupBy {
  const { sql } = ctx;
  const scope = newScope(ctx, model);
  const by = query.by as string[];
  const byKeys = new Set(by);
  const byItems = by.map((prop) => ({
    prop,
    expr: valueExpr(ctx, scope, prop, undefined, 'native'),
    decode: valueDecoder(
      ctx,
      columnOf(scope.model, prop),
      'native',
      `${scope.model.key}.${prop}`,
    ),
  }));
  const entries = aggEntries(ctx, scope, query);

  const preds: Fragment[] = [];
  const softDelete = softDeletePredicate(ctx, scope, query);
  if (softDelete !== undefined) preds.push(softDelete);
  const where = compileWhere(ctx, scope, query.where as Rec | undefined, [
    'where',
  ]);
  if (where !== undefined) preds.push(where);

  const having = query.having === undefined
    ? undefined
    : compileHaving(ctx, scope, query.having as Rec, ['having'], byKeys);

  const orderItems = groupOrder(ctx, scope, query, byKeys);

  const items = [
    ...byItems.map((item) => sql`${item.expr} as ${sql(item.prop)}`),
    ...entries.map((entry) => sql`${entry.value.expr} as ${sql(entry.alias)}`),
  ];
  const i18n = i18nLateral(ctx, scope);
  const from = i18n === undefined
    ? scopeFrom(ctx, scope)
    : sql`${scopeFrom(ctx, scope)} ${i18n}`;
  const wherePart = allOf(ctx, preds);

  let statement = sql`select ${joinFragments(ctx, items, ', ')} from ${from}`;
  if (wherePart !== undefined) statement = sql`${statement} where ${wherePart}`;
  statement = sql`${statement} group by ${
    joinFragments(
      ctx,
      [...byItems.map((item) => item.expr), ...rawGroupKeys(ctx, scope, query)],
      ', ',
    )
  }`;
  if (having !== undefined) statement = sql`${statement} having ${having}`;
  if (orderItems.length > 0) {
    statement = sql`${statement} order by ${
      joinFragments(
        ctx,
        orderItems.map((item) => sql`${item.expr} ${sql.unsafe(item.suffix)}`),
        ', ',
      )
    }`;
  }
  const limits = pageLimits(
    ctx,
    query.page as number | undefined,
    query.pageSize as number | undefined,
    [],
  );
  if (limits !== undefined) statement = sql`${statement} ${limits}`;

  return {
    statement,
    assemble: (row) => {
      const result = assembleAgg(entries, row);
      for (const item of byItems) {
        const raw = row[item.prop];
        result[item.prop] = item.decode === undefined ? raw : item.decode(raw);
      }
      return result;
    },
  };
}

// ---------------------- live groupBy (specs/subscriptions.md) --------------

export interface CompiledLiveGroupBy {
  statement: Fragment;
  /** Decode one jsonb group object (the wrapper's `data` elements). */
  assemble(row: Rec): Rec;
}

/** Live groupBy (the reactive PaginatedResult over groups): groups ride
 * jsonb through the shared live-list wrapper so the page slice and the
 * total group count are ONE statement; exact carriers (bigint sums, decimal
 * strings) are text inside the json — see aggValue's transport handling. */
export function compileGroupByLive(
  ctx: Ctx,
  model: RuntimeModel,
  query: Rec,
  count = true,
): CompiledLiveGroupBy {
  const { sql } = ctx;
  const scope = newScope(ctx, model);
  const by = query.by as string[];
  const byKeys = new Set(by);
  const byItems = by.map((prop) => ({
    prop,
    // Group on the raw column; project the JSON-transport form of it (a
    // cast of a grouped column is grouped-legal, the reverse is not).
    groupExpr: colRef(ctx, scope, prop),
    expr: valueExpr(ctx, scope, prop, undefined, 'json'),
    decode: valueDecoder(
      ctx,
      columnOf(scope.model, prop),
      'json',
      `${scope.model.key}.${prop}`,
    ),
  }));
  // Aggregate arguments shape the groups' values, never the set of groups:
  // a count-neutral footprint region (specs/subscriptions.md "Count reuse").
  // `by`, `where` and `having` decide which groups exist and stay counted.
  ctx.neutral = true;
  const entries = aggEntries(ctx, scope, query, 'json');
  ctx.neutral = undefined;

  const preds: Fragment[] = [];
  const softDelete = softDeletePredicate(ctx, scope, query);
  if (softDelete !== undefined) preds.push(softDelete);
  const where = compileWhere(ctx, scope, query.where as Rec | undefined, [
    'where',
  ]);
  if (where !== undefined) preds.push(where);

  const having = query.having === undefined
    ? undefined
    : compileHaving(ctx, scope, query.having as Rec, ['having'], byKeys);

  // The ordering decides which groups a page holds, never which groups exist
  // (specs/subscriptions.md "Count reuse", "Keyed refresh").
  ctx.neutral = 'order';
  const orderItems = groupOrder(ctx, scope, query, byKeys);
  ctx.neutral = undefined;

  const pairs = [
    ...byItems.map((item) => sql`${constant(item.prop)}::text, ${item.expr}`),
    ...entries.map((entry) =>
      sql`${constant(entry.alias)}::text, ${entry.value.expr}`
    ),
  ];
  const orderAliases = orderItems.map((item, index) => ({
    alias: `__o${index}`,
    suffix: item.suffix,
  }));
  const selectList = joinFragments(
    ctx,
    [
      sql`jsonb_build_object(${joinFragments(ctx, pairs, ', ')}) as j`,
      ...orderItems.map((item, index) =>
        sql`${item.expr} as ${sql(`__o${index}`)}`
      ),
    ],
    ', ',
  );
  const i18n = i18nLateral(ctx, scope);
  const from = i18n === undefined
    ? scopeFrom(ctx, scope)
    : sql`${scopeFrom(ctx, scope)} ${i18n}`;
  const wherePart = allOf(ctx, preds);

  let grouped = sql`select ${selectList} from ${from}`;
  if (wherePart !== undefined) grouped = sql`${grouped} where ${wherePart}`;
  grouped = sql`${grouped} group by ${
    joinFragments(ctx, byItems.map((item) => item.groupExpr), ', ')
  }`;
  if (having !== undefined) grouped = sql`${grouped} having ${having}`;

  const { page, pageSize } = query as { page?: number; pageSize?: number };
  if (pageSize === undefined && page !== undefined) {
    throw new CosmoError('cosmo: `page` requires `pageSize`');
  }
  const statement = liveListStatement(
    ctx,
    { query: grouped, orderAliases },
    pageLimit(ctx, page, pageSize),
    count ? [sql`(select count(*) from q) as n`] : [],
  );

  return {
    statement,
    assemble: (row) => {
      const result = assembleAgg(entries, row);
      for (const item of byItems) {
        const raw = row[item.prop];
        result[item.prop] = item.decode === undefined ? raw : item.decode(raw);
      }
      return result;
    },
  };
}
