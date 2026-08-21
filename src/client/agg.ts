// aggregate() and groupBy() compilation (specs/aggregates.md): one SELECT,
// precise decode per column family (_avg numbers, Decimal string carriers,
// bigint sums staying bigint), HAVING over aggregate expressions and
// by-columns.
import type { Fragment } from 'postgres';
import { CosmoError } from './errors.ts';
import {
  allOf,
  colRef,
  type Ctx,
  i18nLateral,
  joinFragments,
  newScope,
  type Scope,
  scopeFrom,
  softDeletePredicate,
} from './context.ts';
import { columnOf, type RuntimeModel } from './schema.ts';
import {
  compileFieldCondition,
  compileValueCondition,
  compileWhere,
  NUMBER_COLUMN,
} from './where.ts';
import {
  buildOrder,
  liveListStatement,
  orderDirOf,
  orderSuffix,
  valueDecoder,
  valueExpr,
} from './compile.ts';
import { type Decoder, decoderFor, type Transport } from './decode.ts';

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
        decode: decoderFor('bigint', transport),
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
    decode: valueDecoder(column, transport),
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
  const where = compileWhere(ctx, scope, query.where as Rec | undefined);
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

// ---------------------- groupBy ----------------------

function compileHaving(
  ctx: Ctx,
  scope: Scope,
  having: Rec,
): Fragment | undefined {
  const { sql } = ctx;
  const preds: Fragment[] = [];
  for (const [key, value] of Object.entries(having)) {
    if (value === undefined) continue;
    if (key === 'AND' || key === 'OR') {
      const parts = (Array.isArray(value) ? value : [value])
        .map((entry) => compileHaving(ctx, scope, entry as Rec))
        .filter((part): part is Fragment => part !== undefined);
      if (parts.length > 0) {
        preds.push(
          sql`(${joinFragments(ctx, parts, key === 'AND' ? ' and ' : ' or ')})`,
        );
      }
    } else if (key === 'NOT') {
      const inner = compileHaving(ctx, scope, value as Rec);
      if (inner !== undefined) preds.push(sql`not (${inner})`);
    } else if (isAggBlock(key)) {
      for (const [name, condition] of Object.entries(value as Rec)) {
        if (condition === undefined) continue;
        const cell = aggValue(ctx, scope, key, name, 'native');
        preds.push(
          compileValueCondition(ctx, cell.expr, cell.column, condition),
        );
      }
    } else {
      preds.push(compileFieldCondition(ctx, scope, key, value));
    }
  }
  return allOf(ctx, preds);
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
  const byItems = by.map((prop) => ({
    prop,
    expr: valueExpr(ctx, scope, prop, undefined, 'native'),
    decode: valueDecoder(columnOf(scope.model, prop), 'native'),
  }));
  const entries = aggEntries(ctx, scope, query);

  const preds: Fragment[] = [];
  const softDelete = softDeletePredicate(ctx, scope, query);
  if (softDelete !== undefined) preds.push(softDelete);
  const where = compileWhere(ctx, scope, query.where as Rec | undefined);
  if (where !== undefined) preds.push(where);

  const having = query.having === undefined
    ? undefined
    : compileHaving(ctx, scope, query.having as Rec);

  // OrderByGroupBy: scalar keys order by the grouped column; aggregate
  // blocks order by the aggregate expression.
  const orderItems: { expr: Fragment; suffix: string }[] = [];
  for (const [key, value] of Object.entries((query.orderBy ?? {}) as Rec)) {
    if (value === undefined) continue;
    if (isAggBlock(key)) {
      for (const [name, dir] of Object.entries(value as Rec)) {
        if (dir === undefined) continue;
        orderItems.push({
          expr: aggValue(ctx, scope, key, name, 'native').expr,
          suffix: orderSuffix(orderDirOf(dir)),
        });
      }
    } else {
      for (const item of buildOrder(ctx, scope, { [key]: value })) {
        orderItems.push({ expr: item.expr, suffix: orderSuffix(item) });
      }
    }
  }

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
    joinFragments(ctx, byItems.map((item) => item.expr), ', ')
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
  if (query.pageSize !== undefined) {
    const page = (query.page as number | undefined) ?? 1;
    const offset = (page - 1) * (query.pageSize as number);
    statement = offset === 0
      ? sql`${statement} limit ${query.pageSize as number}`
      : sql`${statement} limit ${query.pageSize as number} offset ${offset}`;
  } else if (query.page !== undefined) {
    throw new CosmoError('cosmo: `page` requires `pageSize`');
  }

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
): CompiledLiveGroupBy {
  const { sql } = ctx;
  const scope = newScope(ctx, model);
  const by = query.by as string[];
  const byItems = by.map((prop) => ({
    prop,
    // Group on the raw column; project the JSON-transport form of it (a
    // cast of a grouped column is grouped-legal, the reverse is not).
    groupExpr: colRef(ctx, scope, prop),
    expr: valueExpr(ctx, scope, prop, undefined, 'json'),
    decode: valueDecoder(columnOf(scope.model, prop), 'json'),
  }));
  const entries = aggEntries(ctx, scope, query, 'json');

  const preds: Fragment[] = [];
  const softDelete = softDeletePredicate(ctx, scope, query);
  if (softDelete !== undefined) preds.push(softDelete);
  const where = compileWhere(ctx, scope, query.where as Rec | undefined);
  if (where !== undefined) preds.push(where);

  const having = query.having === undefined
    ? undefined
    : compileHaving(ctx, scope, query.having as Rec);

  const orderItems: { expr: Fragment; suffix: string }[] = [];
  for (const [key, value] of Object.entries((query.orderBy ?? {}) as Rec)) {
    if (value === undefined) continue;
    if (isAggBlock(key)) {
      for (const [name, dir] of Object.entries(value as Rec)) {
        if (dir === undefined) continue;
        orderItems.push({
          expr: aggValue(ctx, scope, key, name, 'native').expr,
          suffix: orderSuffix(orderDirOf(dir)),
        });
      }
    } else {
      for (const item of buildOrder(ctx, scope, { [key]: value })) {
        orderItems.push({ expr: item.expr, suffix: orderSuffix(item) });
      }
    }
  }

  const pairs = [
    ...byItems.map((item) => sql`${item.prop}::text, ${item.expr}`),
    ...entries.map((entry) => sql`${entry.alias}::text, ${entry.value.expr}`),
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
  const limit = pageSize === undefined
    ? undefined
    : { pageSize, offset: ((page ?? 1) - 1) * pageSize };
  const statement = liveListStatement(
    ctx,
    { query: grouped, orderAliases },
    limit,
    [sql`(select count(*) from q) as n`],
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
