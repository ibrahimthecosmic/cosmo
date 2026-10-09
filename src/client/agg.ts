// aggregate() and groupBy() compilation (specs/aggregates.md): one SELECT,
// precise decode per column family (_avg numbers, Decimal string carriers,
// bigint sums staying bigint), HAVING over aggregate expressions and
// by-columns.
import type { Fragment } from 'postgres';
import { CosmoError } from './errors.ts';
import {
  allOf,
  colRef,
  conjunction,
  constant,
  type Ctx,
  filterDepth,
  foldLogic,
  i18nLateral,
  joinFragments,
  jsonObject,
  negateTerm,
  newScope,
  type Path,
  refuseNotArray,
  type Scope,
  scopeFrom,
  showPath,
  showValue,
  type Term,
  termClause,
  undefinedFilter,
  visibilityPredicate,
} from './context.ts';
import { columnOf, type RuntimeModel } from './schema.ts';
import {
  compileFieldCondition,
  compileValueCondition,
  compileWhere,
  NUMBER_COLUMN,
  rawFragments,
} from './where.ts';
import {
  aggregateValue,
  buildOrder,
  liveListStatement,
  orderDirOf,
  orderSuffix,
  pageLimit,
  pageLimits,
  refuseUnorderable,
  snapshotColumn,
  valueDecoder,
  valueExpr,
} from './compile.ts';
import type { Decoder, Transport } from './decode.ts';
import type { GroupRefs, RefSite } from './refs.ts';
import { ident, nearestName } from './names.ts';

type Rec = Record<string, unknown>;

const AGG_BLOCKS = ['_count', '_avg', '_sum', '_min', '_max'] as const;
type AggBlock = (typeof AGG_BLOCKS)[number];

function isAggBlock(key: string): key is AggBlock {
  return (AGG_BLOCKS as readonly string[]).includes(key);
}

interface AggValue {
  expr: Fragment;
  /** What a comparison or an order reads (compile.ts#aggregateValue). */
  compare: Fragment;
  decode: Decoder | undefined;
  /** Column meta the HAVING operator roster dispatches on. */
  column: typeof NUMBER_COLUMN;
}

const countNumber: Decoder = (value) => Number(value);

/** The SQL expression + decode for one aggregate cell: `count` here, the
 * column aggregates through compile.ts#aggregateValue (the relation
 * projection's source too). */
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
    return { expr, compare: expr, decode: countNumber, column: NUMBER_COLUMN };
  }
  return aggregateValue(ctx, scope, block, name, transport);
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
      // The types pick with `true` only; the runtime read any value as
      // picked, so `_avg: { score: false }` computed avg(score) (B393).
      if (picked !== true) {
        throw new CosmoError({
          reason: 'invalid-query',
          message:
            `cosmo: ${scope.model.key}: \`${block}.${name}\` picks a column with true, got ${
              showValue(picked)
            } — leave it out to not compute it`,
        });
      }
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
    throw new CosmoError({
      reason: 'invalid-query',
      message: 'cosmo: aggregate() needs at least one aggregate block',
    });
  }
  const preds: Fragment[] = [];
  const softDelete = visibilityPredicate(ctx, scope, query);
  if (softDelete !== undefined) preds.push(softDelete);
  const where = compileWhere(ctx, scope, query.where as Rec | undefined, [
    'where',
  ]);
  if (where !== undefined) preds.push(where);
  const items = entries.map((entry) =>
    sql`${entry.value.expr} as ${ident(sql, entry.alias)}`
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
  throw new CosmoError({
    reason: 'invalid-query',
    message: `cosmo: ${scope.model.key}: \`${
      showPath(at)
    }\` is not one of the grouped columns (${
      [...by].join(', ')
    }) — a groupBy reads a plain column only where it is grouped, everything else through an aggregate block (docs/querying/aggregates.md)`,
  });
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
      return { expr: cell.compare, column: cell.column };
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
  return termClause(ctx, havingTerm(ctx, scope, having, at, by));
}

function havingTerm(
  ctx: Ctx,
  scope: Scope,
  having: Rec,
  at: Path,
  by: ReadonlySet<string>,
): Term {
  filterDepth(ctx, at);
  // References name a `by` column or an aggregate (specs/column-refs.md
  // "Aggregates and counts").
  const refs: RefSite = { group: groupRefs(ctx, scope, by) };
  const terms: Term[] = [];
  for (const [key, value] of Object.entries(having)) {
    if (value === undefined) {
      undefinedFilter(ctx, scope.model.key, [...at, key]);
    }
    if (key === 'AND' || key === 'OR') {
      const entries = Array.isArray(value)
        ? value.map((entry, index) => [entry, [...at, key, index]])
        : [[value, [...at, key]]];
      terms.push(foldLogic(
        ctx,
        key,
        (entries as [Rec, Path][]).map(([entry, entryAt]) =>
          entry === undefined
            ? undefinedFilter(ctx, scope.model.key, entryAt)
            : havingTerm(ctx, scope, entry, entryAt, by)
        ),
      ));
    } else if (key === 'NOT') {
      refuseNotArray(ctx, scope.model.key, [...at, key], value);
      terms.push(negateTerm(
        ctx,
        havingTerm(ctx, scope, value as Rec, [...at, key], by),
      ));
    } else if (key === '$sql') {
      // A raw group predicate (specs/raw-sql.md): the aggregate the blocks
      // cannot spell — two aggregates compared, a `filter`, a `distinct`.
      // Grouped-column discipline is Postgres's to enforce (42803).
      terms.push(...rawFragments(ctx, scope, value));
    } else if (isAggBlock(key)) {
      for (const [name, condition] of Object.entries(value as Rec)) {
        if (condition === undefined) {
          undefinedFilter(ctx, scope.model.key, [...at, key, name]);
        }
        misplacedOperator(scope, key, name, [...at, key, name]);
        if (key === '_count') countIsNull(scope, condition, [...at, key, name]);
        const cell = aggValue(ctx, scope, key, name, 'native');
        terms.push(
          compileValueCondition(
            ctx,
            cell.compare,
            cell.column,
            condition,
            [...at, key, name],
            scope.model.key,
            refs,
          ),
        );
      }
    } else {
      notABlock(scope, key, [...at, key]);
      groupedOnly(scope, by, key, [...at, key]);
      terms.push(
        compileFieldCondition(ctx, scope, key, value, [...at, key], refs),
      );
    }
  }
  return conjunction(ctx, terms);
}

const CONDITION_KEYS = new Set([
  'eq',
  'neq',
  'lt',
  'lte',
  'gt',
  'gte',
  'in',
  'notIn',
  'isNull',
  'NOT',
  'AND',
  'OR',
]);

/** A key in `having` that names no column, relation or block: `_median`
 * was told it "is not one of the grouped columns" (B393). */
function notABlock(scope: Scope, key: string, at: Path): void {
  const { meta } = scope.model;
  if (Object.hasOwn(meta.columns, key) || Object.hasOwn(meta.relations, key)) {
    return;
  }
  const near = nearestName(key, [
    ...AGG_BLOCKS,
    ...Object.keys(meta.columns),
  ]);
  throw new CosmoError({
    reason: 'invalid-query',
    message: `cosmo: ${scope.model.key}: \`${
      showPath(at)
    }\` is not an aggregate block or a column${
      near === undefined ? '' : ` (did you mean \`${near}\`?)`
    } — \`having\` takes the aggregate blocks (${
      AGG_BLOCKS.join(', ')
    }), the grouped columns, AND / OR / NOT and $sql (docs/querying/aggregates.md)`,
  });
}

/** A count is never NULL, so `isNull` on one compiled a constant (B393).
 * Read through `NOT` / `AND` / `OR`, where it hides as well. */
function countIsNull(scope: Scope, condition: unknown, at: Path): void {
  if (typeof condition !== 'object' || condition === null) return;
  for (const [key, value] of Object.entries(condition)) {
    if (key === 'isNull') {
      throw new CosmoError({
        reason: 'invalid-query',
        message: `cosmo: ${scope.model.key}: \`${
          showPath([...at, key])
        }\`: a count is never null — compare it (\`eq: 0\`) instead (docs/querying/aggregates.md)`,
      });
    }
    const entries = Array.isArray(value) ? value : [value];
    entries.forEach((entry, index) =>
      countIsNull(
        scope,
        entry,
        Array.isArray(value) ? [...at, key, index] : [...at, key],
      )
    );
  }
}

/** An operator straight under an aggregate block (`_count: { gt: 9 }`)
 * read as a column named `gt`, and the message blamed the artifact (B278).
 * A model's own column of that name is still one. */
function misplacedOperator(
  scope: Scope,
  block: AggBlock,
  name: string,
  at: Path,
): void {
  if (
    !CONDITION_KEYS.has(name) || Object.hasOwn(scope.model.meta.columns, name)
  ) {
    return;
  }
  const subject = block === '_count' ? '_all' : '<column>';
  throw new CosmoError({
    reason: 'invalid-query',
    message: `cosmo: ${scope.model.key}: \`${
      showPath(at)
    }\`: \`${block}\` in \`having\` takes ${
      block === '_count' ? '`_all` or a column' : 'a column'
    }, each with its own condition — write \`${block}: { ${subject}: { ${name}: … } }\``,
  });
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
          expr: aggValue(ctx, scope, key, name, 'native').compare,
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

/** `by`, with each column checked for grouping: Postgres cannot group a
 * type with no equality operator (plain json, xml, the geometric types) and
 * said so as a raw `42883` (B135). */
function groupedColumns(scope: Scope, query: Rec): string[] {
  const by = query.by as string[];
  // From a JS caller (the types need one): it reached the compiler as
  // "internal: joinFragments over an empty list" (B393).
  if (by.length === 0) {
    throw new CosmoError({
      reason: 'invalid-query',
      message:
        `cosmo: ${scope.model.key}.groupBy: \`by\` names at least one column — for the whole table's aggregates, use aggregate() (docs/querying/aggregates.md)`,
    });
  }
  by.forEach((prop, index) =>
    refuseUnorderable(
      scope,
      prop,
      columnOf(scope.model, prop),
      ['by', index],
      'group',
    )
  );
  return by;
}

/** The families whose projection is a cast of the column (compile.ts#
 * valueExpr, native transport) that the column itself groups correctly. */
const GROUPS_BY_COLUMN: ReadonlySet<string> = new Set([
  'date',
  'scalarList:date',
  'opaque',
]);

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
  const by = groupedColumns(scope, query);
  const byKeys = new Set(by);
  const byItems = by.map((prop) => ({
    prop,
    expr: valueExpr(ctx, scope, prop, undefined, 'native'),
    // A date-family or opaque value projects as text (valueExpr) but groups
    // by the column, which `orderBy` and `having` read (specs/scalars.md
    // "Naive timestamps"). Grouped by its text, an opaque column split what
    // its type deems equal — `citext`'s `Alice` / `alice` — and an `orderBy`
    // on it named an ungrouped column, a 42803 (B302). A group then shows one
    // member's spelling, as `distinct` does.
    group: GROUPS_BY_COLUMN.has(columnOf(scope.model, prop).decode)
      ? colRef(ctx, scope, prop)
      : undefined,
    decode: valueDecoder(
      ctx,
      columnOf(scope.model, prop),
      'native',
      scope.model.key,
      prop,
    ),
  }));
  const entries = aggEntries(ctx, scope, query);

  const preds: Fragment[] = [];
  const softDelete = visibilityPredicate(ctx, scope, query);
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
    ...byItems.map((item) => sql`${item.expr} as ${ident(sql, item.prop)}`),
    ...entries.map((entry) =>
      sql`${entry.value.expr} as ${ident(sql, entry.alias)}`
    ),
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
      [
        ...byItems.map((item) => item.group ?? item.expr),
        ...rawGroupKeys(ctx, scope, query),
      ],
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
  const by = groupedColumns(scope, query);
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
      scope.model.key,
      prop,
    ),
  }));
  // Aggregate arguments shape the groups' values, never the set of groups:
  // a count-neutral footprint region (specs/subscriptions.md "Count reuse").
  // `by`, `where` and `having` decide which groups exist and stay counted.
  ctx.neutral = true;
  const entries = aggEntries(ctx, scope, query, 'json');
  ctx.neutral = undefined;

  const preds: Fragment[] = [];
  const softDelete = visibilityPredicate(ctx, scope, query);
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
      sql`${jsonObject(ctx, pairs)} as j`,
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
    throw new CosmoError({
      reason: 'invalid-query',
      message: 'cosmo: `page` requires `pageSize`',
    });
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
