// The read compiler (specs/query-compilation.md): one SELECT per operation.
// Top-level scalars project natively; relations are LEFT JOIN LATERAL
// subqueries projected as jsonb; soft-delete, i18n, polymorphic arms,
// full-text and CustomSql compose into the same statement.
import type { Fragment } from 'postgres';
import type { ColumnMeta, RelationMeta } from '../types/metadata.ts';
import { CosmoError } from './errors.ts';
import {
  allOf,
  colRef,
  type Ctx,
  i18nLateral,
  joinFragments,
  modelOf,
  newScope,
  nextAlias,
  relationJoin,
  type Scope,
  scopeFrom,
  softDeletePredicate,
} from './context.ts';
import { columnOf, type RuntimeModel } from './schema.ts';
import { compileFieldCondition, compileWhere, tsQuery } from './where.ts';
import { levelReadsShadow, recordTable, tableKey } from './footprint.ts';
import {
  type CustomExec,
  type Decoder,
  decoderFor,
  type KeySource,
  type PropPlan,
  type RowPlan,
  type Transport,
} from './decode.ts';

type Rec = Record<string, unknown>;

// ---------------------- selection normalization ----------------------

interface Selection {
  /** SQL-projected scalar props (CustomSql included, args attached). */
  scalars: { prop: string; args?: unknown }[];
  /** App-resolver Custom props (specs/custom-columns.md) — never in SQL. */
  customs: { prop: string; args?: unknown }[];
  relations: { prop: string; arg: unknown }[];
  count?: unknown;
}

function argsOf(value: unknown): unknown {
  return typeof value === 'object' && value !== null
    ? (value as Rec).args
    : undefined;
}

/** Normalize select XOR include/omit into one picked shape
 * (src/types/inputs.ts SelectOmitInclude). */
export function selectionOf(model: RuntimeModel, query: Rec): Selection {
  const selection: Selection = { scalars: [], customs: [], relations: [] };
  const select = query.select as Rec | undefined;
  if (select !== undefined) {
    for (const [prop, value] of Object.entries(select)) {
      if (value === undefined) continue;
      if (prop === '_count') {
        selection.count = value;
      } else if (model.meta.relations[prop] !== undefined) {
        selection.relations.push({ prop, arg: value });
      } else if (columnOf(model, prop).custom === 'app') {
        selection.customs.push({ prop, args: argsOf(value) });
      } else {
        selection.scalars.push({ prop, args: argsOf(value) });
      }
    }
    return selection;
  }
  const omit = query.omit as Rec | undefined;
  for (const [prop, column] of Object.entries(model.meta.columns)) {
    if (column.custom !== undefined || column.decode === 'tsvector') continue;
    if (omit?.[prop] === true) continue;
    selection.scalars.push({ prop });
  }
  const include = query.include as Rec | undefined;
  for (const [prop, value] of Object.entries(include ?? {})) {
    if (value === undefined) continue;
    if (prop === '_count') selection.count = value;
    else selection.relations.push({ prop, arg: value });
  }
  return selection;
}

// ---------------------- value expressions ----------------------

/** The projected expression for one scalar column. Geo columns project as
 * GeoJSON jsonb with the srid merged in; on the JSON transport the families
 * jsonb would flatten (bigint, decimal, bytes, ranges) are cast to lossless
 * text forms for the decode plan to rehydrate. */
export function valueExpr(
  ctx: Ctx,
  scope: Scope,
  prop: string,
  args: unknown,
  transport: Transport,
): Fragment {
  const { sql } = ctx;
  const column = columnOf(scope.model, prop);
  const ref = colRef(ctx, scope, prop, args);
  const family = column.decode;
  if (family === 'geometry' || family === 'geography') {
    // `- 'crs'`: PostGIS appends a crs member for non-4326 SRIDs; the typed
    // carrier speaks `srid` instead.
    return sql`case when ${ref} is null then null else (ST_AsGeoJSON(${ref})::jsonb - 'crs') || jsonb_build_object('srid', ST_SRID(${ref}::geometry)) end`;
  }
  if (transport === 'native') return ref;
  if (family === 'bigint' || family === 'decimal') return sql`${ref}::text`;
  if (family.startsWith('range:')) return sql`${ref}::text`;
  if (family === 'bytes') return sql`encode(${ref}, 'base64')`;
  if (family === 'scalarList:bigint') return sql`${ref}::text[]`;
  return ref;
}

export function valueDecoder(
  column: ColumnMeta,
  transport: Transport,
): Decoder | undefined {
  const family = column.decode;
  // Geo columns arrive as parsed GeoJSON on both transports.
  if (family === 'geometry' || family === 'geography') return undefined;
  return decoderFor(family, transport);
}

// ---------------------- projections ----------------------

interface Projection {
  /** Native mode: `expr as "alias"` items; JSON mode: jsonb_build_object
   * pairs. */
  items: Fragment[];
  /** LATERAL joins to append to the level's FROM. */
  laterals: Fragment[];
  plan: RowPlan;
}

export interface LevelQuery extends Rec {
  select?: Rec;
  omit?: Rec;
  include?: Rec;
  where?: Rec;
  orderBy?: Rec;
  page?: number;
  pageSize?: number;
  distinct?: string[];
}

function emptyPlan(): RowPlan {
  return { props: {}, customs: [], internals: [] };
}

function buildProjection(
  ctx: Ctx,
  scope: Scope,
  selection: Selection,
  transport: Transport,
  level: LevelQuery,
): Projection {
  const { sql } = ctx;
  const projection: Projection = { items: [], laterals: [], plan: emptyPlan() };
  const projected = new Map<string, string>(); // prop -> row key it decodes to

  const project = (prop: string, args: unknown, alias: string) => {
    const column = columnOf(scope.model, prop);
    const expr = valueExpr(ctx, scope, prop, args, transport);
    projection.items.push(
      transport === 'native'
        ? sql`${expr} as ${sql(alias)}`
        : sql`${alias}::text, ${expr}`,
    );
    projection.plan.props[alias] = {
      kind: 'value',
      alias,
      decode: valueDecoder(column, transport),
    };
    projected.set(prop, alias);
  };
  // A scalar the caller already selected is reused; anything else rides the
  // statement under an internal alias, stripped after resolution (resolver
  // PK/deps, live join keys).
  const internalFor = (source: string): string => {
    let from = projected.get(source);
    if (from === undefined) {
      from = `__i${nextAlias(ctx, '')}`;
      project(source, undefined, from);
      projection.plan.internals.push(from);
    }
    return from;
  };
  const membership: KeySource[] = [];

  for (const { prop, args } of selection.scalars) project(prop, args, prop);

  for (const { prop, arg } of selection.relations) {
    const relation = scope.model.meta.relations[prop];
    const value = buildRelationValue(ctx, scope, relation, arg);
    projection.laterals.push(...value.laterals);
    projection.items.push(
      transport === 'native'
        ? sql`${value.expr} as ${sql(prop)}`
        : sql`${prop}::text, ${value.expr}`,
    );
    projection.plan.props[prop] = { ...value.plan, alias: prop };
    if (ctx.membership === true) {
      membership.push(
        ...hopSources(ctx, scope, projection, transport, internalFor, {
          path: prop,
          relation,
          arg,
        }),
      );
    }
  }

  if (selection.count !== undefined) {
    const count = buildCount(ctx, scope, selection.count);
    projection.laterals.push(...count.laterals);
    if (transport === 'native') {
      for (const entry of count.entries) {
        projection.items.push(sql`${entry.expr} as ${sql(entry.alias)}`);
      }
      projection.plan.props['_count'] = {
        kind: 'count',
        entries: count.entries.map(({ name, alias }) => ({ name, alias })),
      };
    } else {
      const pairs = count.entries.map((entry) =>
        sql`${entry.name}::text, ${entry.expr}`
      );
      projection.items.push(
        sql`'_count', jsonb_build_object(${joinFragments(ctx, pairs, ', ')})`,
      );
      projection.plan.props['_count'] = {
        kind: 'count',
        entries: count.entries.map(({ name }) => ({ name, alias: name })),
      };
    }
  }

  // App resolvers: PK + deps ride the statement (internal aliases when the
  // caller didn't select them), one batched call per column after decode.
  if (
    selection.customs.length > 0 && scope.model.meta.primaryKey.length === 0
  ) {
    throw new CosmoError(
      `cosmo: model '${scope.model.key}' has no primary key — Custom columns need row identity (specs/metadata.md)`,
    );
  }
  for (const { prop, args } of selection.customs) {
    const config = ctx.schema.custom[scope.model.key]!.resolvers![prop];
    const fields: CustomExec['fields'] = [];
    for (const pk of scope.model.meta.primaryKey) {
      fields.push({ name: pk, from: internalFor(pk) });
    }
    for (const [dep, depArg] of Object.entries(config.deps ?? {})) {
      if (depArg === undefined) continue;
      if (scope.model.meta.relations[dep] !== undefined) {
        // Dep relations always get their own lateral — merging with a
        // caller's differently-shaped embed is the "identical relation
        // included twice" case query-compilation.md sanctions.
        const alias = `__i${nextAlias(ctx, '')}`;
        const relation = scope.model.meta.relations[dep];
        const value = buildRelationValue(ctx, scope, relation, depArg);
        projection.laterals.push(...value.laterals);
        projection.items.push(
          transport === 'native'
            ? sql`${value.expr} as ${sql(alias)}`
            : sql`${alias}::text, ${value.expr}`,
        );
        projection.plan.props[alias] = { ...value.plan, alias };
        projection.plan.internals.push(alias);
        fields.push({ name: dep, from: alias });
        if (ctx.membership === true) {
          membership.push(
            ...hopSources(ctx, scope, projection, transport, internalFor, {
              path: dep,
              relation,
              arg: depArg,
            }),
          );
        }
      } else {
        fields.push({ name: dep, from: internalFor(dep) });
      }
    }
    projection.plan.customs.push({
      prop,
      args,
      resolve: config.resolve,
      fields,
    });
  }

  // i18n shadow rows of this level's rows (specs/subscription-membership.md
  // "i18n shadow tables"): when nothing but the projection reads the shadow
  // table, the rows' PKs bound exactly the shadow rows that can matter.
  // Emitted whether or not the lateral ends up used — an unused shadow table
  // is not in the footprint, and the subscription ignores sources on tables
  // it did not register.
  const i18n = scope.model.meta.i18n;
  if (
    ctx.membership === true && i18n !== undefined &&
    !levelReadsShadow(scope.model, level)
  ) {
    const pk = scope.model.meta.primaryKey[0];
    membership.push({
      table: tableKey(i18n.schema, i18n.table),
      column: { ...columnOf(scope.model, pk), column: i18n.parentColumn },
      alias: internalFor(pk),
      list: false,
      path: '$i18n',
    });
  }
  if (membership.length > 0) projection.plan.membership = membership;
  return projection;
}

/** Membership key sources for one relation hop leaving `parent`
 * (specs/subscription-membership.md "Key extraction"): the parent-side join
 * columns ride the parent rows as internals; a through hop additionally
 * projects, per parent row, the far-side values of *every* join row (not
 * the surviving target rows — the target level's own where, soft-delete,
 * window or `limit 1` may hide rows that a later target write brings back).
 * A polymorphic hop feeds each arm table from the rows whose discriminator
 * selects it. A join pair whose two columns decode under different families
 * has no shared canonical form and contributes nothing. */
function hopSources(
  ctx: Ctx,
  parent: Scope,
  projection: Projection,
  transport: Transport,
  internalFor: (prop: string) => string,
  hop: { path: string; relation: RelationMeta; arg: unknown },
): KeySource[] {
  const { sql } = ctx;
  const { relation, path } = hop;
  const query = relationTargetQuery(hop.arg);
  // The constant-`[]` embed reads nothing (buildRelationValue) — its tables
  // stay at the floor the footprint gave them.
  if (
    (relation.kind === 'hasMany' || relation.kind === 'hasManyThrough') &&
    query.pageSize === 0
  ) return [];
  const sources: KeySource[] = [];
  const direct = (
    targetKey: string,
    pairs: readonly (readonly [string, string])[],
    arm?: KeySource['arm'],
  ) => {
    const target = modelOf(ctx, targetKey);
    for (const [localProp, targetProp] of pairs) {
      const local = columnOf(parent.model, localProp);
      const column = columnOf(target, targetProp);
      if (column.decode !== local.decode) continue;
      sources.push({
        table: tableKey(target.meta.schema, target.meta.table),
        column,
        alias: internalFor(localProp),
        list: false,
        ...(arm === undefined ? {} : { arm }),
        path,
      });
    }
  };
  if (relation.discriminator !== undefined) {
    const discAlias = internalFor(relation.discriminator.column);
    const byTarget = new Map<string, string[]>();
    for (
      const [discValue, targetKey] of Object.entries(relation.discriminator.map)
    ) {
      byTarget.set(targetKey, [...(byTarget.get(targetKey) ?? []), discValue]);
    }
    for (const [targetKey, values] of byTarget) {
      direct(targetKey, relation.pairs, { alias: discAlias, values });
    }
    return sources;
  }
  if (relation.through === undefined) {
    direct(relation.target, relation.pairs);
    return sources;
  }
  // Through: the join table narrows on its near columns (parent keys) …
  direct(relation.through, relation.pairs);
  // … and the far target on the join rows' far values. One lateral per far
  // pair, over the join table alone — no scope of its own (the footprint
  // already counts the relation's reference), no target join, no filters.
  const through = modelOf(ctx, relation.through);
  const target = modelOf(ctx, relation.target);
  for (const [throughProp, targetProp] of relation.targetPairs!) {
    const far = columnOf(through, throughProp);
    const column = columnOf(target, targetProp);
    if (column.decode !== far.decode) continue;
    const joinScope: Scope = { model: through, alias: nextAlias(ctx, 't') };
    const near = relation.pairs.map(([localProp, nearProp]) =>
      sql`${colRef(ctx, parent, localProp)} = ${
        colRef(ctx, joinScope, nearProp)
      }`
    );
    const value = valueExpr(ctx, joinScope, throughProp, undefined, 'json');
    const lateral = nextAlias(ctx, 'm');
    const alias = `__i${nextAlias(ctx, '')}`;
    projection.laterals.push(
      sql`left join lateral (select jsonb_agg(${value}) as v from ${
        scopeFrom(ctx, joinScope)
      } where ${joinFragments(ctx, near, ' and ')}) as ${sql(lateral)} on true`,
    );
    projection.items.push(
      transport === 'native'
        ? sql`${sql(lateral)}.v as ${sql(alias)}`
        : sql`${alias}::text, ${sql(lateral)}.v`,
    );
    projection.plan.props[alias] = { kind: 'value', alias, decode: undefined };
    projection.plan.internals.push(alias);
    sources.push({
      table: tableKey(target.meta.schema, target.meta.table),
      column,
      alias,
      list: true,
      path,
    });
  }
  return sources;
}

function jsonObject(ctx: Ctx, pairs: Fragment[]): Fragment {
  if (pairs.length === 0) return ctx.sql`'{}'::jsonb`;
  return ctx.sql`jsonb_build_object(${joinFragments(ctx, pairs, ', ')})`;
}

// ---------------------- relation `_count` (specs/aggregates.md) -----------

interface CountEntry {
  name: string;
  alias: string;
  expr: Fragment;
}

function countLateral(
  ctx: Ctx,
  scope: Scope,
  prop: string,
  arg: unknown,
): { lateral: Fragment; expr: Fragment } {
  const { sql } = ctx;
  const relation = scope.model.meta.relations[prop];
  if (
    relation === undefined ||
    (relation.kind !== 'hasMany' && relation.kind !== 'hasManyThrough')
  ) {
    throw new CosmoError(
      `cosmo: _count needs a list relation, got '${scope.model.key}.${prop}'`,
    );
  }
  const { target, from, joined } = relationJoin(
    ctx,
    scope,
    relation,
    relation.target,
  );
  const filter = arg === true ? undefined : arg as Rec;
  const preds: Fragment[] = [joined];
  const softDelete = softDeletePredicate(ctx, target, filter ?? {});
  if (softDelete !== undefined) preds.push(softDelete);
  const where = compileWhere(ctx, target, filter?.where as Rec | undefined);
  if (where !== undefined) preds.push(where);
  const i18n = i18nLateral(ctx, target);
  const source = i18n === undefined ? from : sql`${from} ${i18n}`;
  const alias = nextAlias(ctx, 'c');
  return {
    lateral: sql`left join lateral (select count(*) as n from ${source} where ${
      joinFragments(ctx, preds, ' and ')
    }) as ${sql(alias)} on true`,
    expr: sql`${sql(alias)}.n`,
  };
}

function buildCount(
  ctx: Ctx,
  scope: Scope,
  arg: unknown,
): { laterals: Fragment[]; entries: CountEntry[] } {
  const laterals: Fragment[] = [];
  const entries: CountEntry[] = [];
  const picks: [string, unknown][] = [];
  if (arg === true) {
    for (const [prop, relation] of Object.entries(scope.model.meta.relations)) {
      if (relation.kind === 'hasMany' || relation.kind === 'hasManyThrough') {
        picks.push([prop, true]);
      }
    }
  } else {
    for (
      const [prop, value] of Object.entries((arg as { select: Rec }).select)
    ) {
      if (value !== undefined) picks.push([prop, value]);
    }
  }
  for (const [prop, value] of picks) {
    const { lateral, expr } = countLateral(ctx, scope, prop, value);
    laterals.push(lateral);
    entries.push({ name: prop, alias: `__cnt_${prop}`, expr });
  }
  return { laterals, entries };
}

// ---------------------- relation values ----------------------

interface RelationValue {
  laterals: Fragment[];
  expr: Fragment;
  plan: Extract<PropPlan, { kind: 'row' }>;
}

function relationTargetQuery(arg: unknown): LevelQuery {
  return (arg === true ? {} : arg) as LevelQuery;
}

/** One relation property: a lateral join whose single output column carries
 * the related row(s) as jsonb, plus the decode plan for it. */
function buildRelationValue(
  ctx: Ctx,
  parent: Scope,
  relation: RelationMeta,
  arg: unknown,
): RelationValue {
  const { sql } = ctx;
  const query = relationTargetQuery(arg);
  const many = relation.kind === 'hasMany' ||
    relation.kind === 'hasManyThrough';

  if (relation.discriminator !== undefined) {
    // Polymorphic BelongsTo: one lateral per arm; a CASE on the
    // discriminator column picks the surviving arm's json. Each arm object
    // carries `__arm` so decode knows which plan applies even when the
    // discriminator column itself wasn't selected.
    const disc = colRef(ctx, parent, relation.discriminator.column);
    const laterals: Fragment[] = [];
    const cases: Fragment[] = [];
    const arms: Record<string, RowPlan> = {};
    // Arms sharing a target model are one footprint scope on it: the same
    // relation, disjoint discriminator predicates, one membership conjunct.
    const seenTargets = new Set<string>();
    for (
      const [discValue, targetKey] of Object.entries(relation.discriminator.map)
    ) {
      const armValue = buildToOneLateral(
        ctx,
        parent,
        relation,
        targetKey,
        query,
        sql`'__arm', ${discValue}::text`,
        !seenTargets.has(targetKey),
      );
      seenTargets.add(targetKey);
      laterals.push(...armValue.laterals);
      cases.push(
        sql`when ${disc}::text = ${discValue} then ${armValue.expr}`,
      );
      arms[discValue] = armValue.plan;
    }
    const armPlan: RowPlan = {
      props: {},
      arms,
      customs: [],
      internals: [],
    };
    return {
      laterals,
      expr: sql`case ${joinFragments(ctx, cases, ' ')} else null end`,
      plan: { kind: 'row', alias: '', row: armPlan, many: false },
    };
  }

  if (!many) {
    const value = buildToOneLateral(
      ctx,
      parent,
      relation,
      relation.target,
      query,
      undefined,
    );
    return {
      laterals: value.laterals,
      expr: value.expr,
      plan: { kind: 'row', alias: '', row: value.plan, many: false },
    };
  }

  // The `pageSize: 0` embed (specs/query-compilation.md edge cases): a
  // constant empty array, no lateral at all. The footprint still records
  // the relation's tables — the shape depends on them (a live `patch`
  // could raise the page size).
  if (query.pageSize === 0) {
    if (ctx.footprint !== undefined) {
      const target = modelOf(ctx, relation.target).meta;
      recordTable(ctx.footprint, target.schema, target.table);
      if (relation.through !== undefined) {
        const through = modelOf(ctx, relation.through).meta;
        recordTable(ctx.footprint, through.schema, through.table);
      }
    }
    return {
      laterals: [],
      expr: sql`'[]'::jsonb`,
      plan: { kind: 'row', alias: '', row: emptyPlan(), many: true },
    };
  }

  const { target, from, joined } = relationJoin(
    ctx,
    parent,
    relation,
    relation.target,
  );
  const core = buildLevelCore(ctx, target, query, 'json', from, [joined]);
  const alias = nextAlias(ctx, 'r');
  const order = core.orderAliases.length === 0
    ? sql`sub.j`
    : sql`sub.j order by ${
      joinFragments(
        ctx,
        core.orderAliases.map((entry) =>
          sql`sub.${sql(entry.alias)} ${sql.unsafe(entry.suffix)}`
        ),
        ', ',
      )
    }`;
  return {
    laterals: [
      sql`left join lateral (select coalesce(jsonb_agg(${order}), '[]'::jsonb) as v from (${core.query}) as sub) as ${
        sql(alias)
      } on true`,
    ],
    expr: sql`${sql(alias)}.v`,
    plan: { kind: 'row', alias: '', row: core.plan, many: true },
  };
}

function buildToOneLateral(
  ctx: Ctx,
  parent: Scope,
  relation: RelationMeta,
  targetKey: string,
  query: LevelQuery,
  extraPair: Fragment | undefined,
  countScope = true,
): { laterals: Fragment[]; expr: Fragment; plan: RowPlan } {
  const { sql } = ctx;
  const { target, from, joined } = relationJoin(
    ctx,
    parent,
    relation,
    targetKey,
    countScope,
  );
  const selection = selectionOf(modelOf(ctx, targetKey), query);
  const projection = buildProjection(ctx, target, selection, 'json', query);
  const pairs = extraPair === undefined
    ? projection.items
    : [extraPair, ...projection.items];
  const preds: Fragment[] = [joined];
  const softDelete = softDeletePredicate(ctx, target, query);
  if (softDelete !== undefined) preds.push(softDelete);
  const i18n = i18nLateral(ctx, target);
  const source = joinFragments(
    ctx,
    [from, ...(i18n === undefined ? [] : [i18n]), ...projection.laterals],
    ' ',
  );
  const alias = nextAlias(ctx, 'r');
  return {
    laterals: [
      sql`left join lateral (select ${
        jsonObject(ctx, pairs)
      } as v from ${source} where ${
        joinFragments(ctx, preds, ' and ')
      } limit 1) as ${sql(alias)} on true`,
    ],
    expr: sql`${sql(alias)}.v`,
    plan: projection.plan,
  };
}

// ---------------------- orderBy ----------------------

export interface OrderItem {
  expr: Fragment;
  dir: 'asc' | 'desc';
  nulls?: 'first' | 'last';
}

export function orderDirOf(value: unknown): {
  dir: 'asc' | 'desc';
  nulls?: 'first' | 'last';
} {
  if (value === 'asc' || value === 'desc') return { dir: value };
  const input = value as { dir: 'asc' | 'desc'; nulls?: 'first' | 'last' };
  if (input.dir !== 'asc' && input.dir !== 'desc') {
    throw new CosmoError(
      `cosmo: invalid sort direction ${JSON.stringify(value)}`,
    );
  }
  return { dir: input.dir, nulls: input.nulls };
}

export function orderSuffix(item: { dir: string; nulls?: string }): string {
  return item.nulls === undefined
    ? item.dir
    : `${item.dir} nulls ${item.nulls}`;
}

/** Compile one model level's OrderBy object into order items (scalar
 * columns, json paths, geo distance, tsvector rank, CustomSql, relation
 * columns via correlated subqueries, relation `_count`). */
export function buildOrder(
  ctx: Ctx,
  scope: Scope,
  orderBy: Rec | undefined,
): OrderItem[] {
  if (orderBy === undefined) return [];
  const { sql } = ctx;
  const items: OrderItem[] = [];
  for (const [prop, value] of Object.entries(orderBy)) {
    if (value === undefined) continue;
    const relation = scope.model.meta.relations[prop];
    if (relation !== undefined) {
      const many = relation.kind === 'hasMany' ||
        relation.kind === 'hasManyThrough';
      if (many) {
        const { dir } = orderDirOf((value as Rec)._count);
        const { target, from, joined } = relationJoin(
          ctx,
          scope,
          relation,
          relation.target,
        );
        const preds: Fragment[] = [joined];
        const softDelete = softDeletePredicate(ctx, target, {});
        if (softDelete !== undefined) preds.push(softDelete);
        items.push({
          expr: sql`(select count(*) from ${from} where ${
            joinFragments(ctx, preds, ' and ')
          })`,
          dir,
        });
      } else {
        // to-one: recurse into the target's OrderBy; each leaf becomes a
        // correlated scalar subquery.
        const { target, from, joined } = relationJoin(
          ctx,
          scope,
          relation,
          relation.target,
        );
        for (const leaf of buildOrder(ctx, target, value as Rec)) {
          const i18n = i18nLateral(ctx, target);
          const source = i18n === undefined ? from : sql`${from} ${i18n}`;
          items.push({
            expr:
              sql`(select ${leaf.expr} from ${source} where ${joined} limit 1)`,
            dir: leaf.dir,
            nulls: leaf.nulls,
          });
        }
      }
      continue;
    }
    const column = columnOf(scope.model, prop);
    const family = column.decode;
    if (family === 'geometry' || family === 'geography') {
      const { distanceFrom, dir } = value as {
        distanceFrom: Rec;
        dir: 'asc' | 'desc';
      };
      const { srid, ...shape } = distanceFrom as { srid?: number };
      // The metadata always records a geo column's SRID (4326 assumed for
      // bare columns — plans/implementation-state.md).
      const anchor = sql`ST_SetSRID(ST_GeomFromGeoJSON(${
        JSON.stringify(shape)
      }), ${(srid ?? column.srid) as number})`;
      const cast = family === 'geography' ? sql`${anchor}::geography` : anchor;
      items.push({
        expr: sql`${colRef(ctx, scope, prop)} <-> ${cast}`,
        dir,
      });
    } else if (family === 'tsvector') {
      const { rank, dir } = value as { rank: string; dir: 'asc' | 'desc' };
      items.push({
        expr: sql`ts_rank(${colRef(ctx, scope, prop)}, ${
          tsQuery(ctx, column, rank)
        })`,
        dir,
      });
    } else if (
      family === 'json' && typeof value === 'object' && value !== null &&
      typeof (value as Rec).path === 'string'
    ) {
      const { path, dir } = value as { path: string; dir: unknown };
      const segments = path.split('.').slice(1);
      const { dir: dir_, nulls } = orderDirOf(dir);
      items.push({
        expr: sql`(${colRef(ctx, scope, prop)})::jsonb #> ${
          ctx.sql.array(segments)
        }::text[]`,
        dir: dir_,
        nulls,
      });
    } else if (
      column.custom === 'sql' && typeof value === 'object' && value !== null &&
      'args' in (value as Rec)
    ) {
      const { args, dir } = value as { args: unknown; dir: 'asc' | 'desc' };
      items.push({ expr: colRef(ctx, scope, prop, args), dir });
    } else {
      const { dir, nulls } = orderDirOf(value);
      items.push({ expr: colRef(ctx, scope, prop), dir, nulls });
    }
  }
  return items;
}

// ---------------------- level assembly ----------------------

export interface LevelCore {
  query: Fragment;
  plan: RowPlan;
  /** In JSON mode, the order keys projected for the outer jsonb_agg. */
  orderAliases: { alias: string; suffix: string }[];
  scope: Scope;
}

function limitOffset(
  ctx: Ctx,
  query: LevelQuery,
): Fragment | undefined {
  const { sql } = ctx;
  if (query.pageSize === undefined) {
    if (query.page !== undefined) {
      throw new CosmoError('cosmo: `page` requires `pageSize`');
    }
    return undefined;
  }
  const page = query.page ?? 1;
  const offset = (page - 1) * query.pageSize;
  return offset === 0
    ? sql`limit ${query.pageSize}`
    : sql`limit ${query.pageSize} offset ${offset}`;
}

/** Build one level's SELECT: projection + laterals + where + order +
 * distinct + limit/offset. Shared by the top level (native transport) and
 * to-many embeds (json transport, jsonb_agg applied by the caller).
 * `baseFrom`/`basePreds` carry a relation join when this level is an embed. */
export function buildLevelCore(
  ctx: Ctx,
  scope: Scope,
  query: LevelQuery,
  transport: Transport,
  baseFrom?: Fragment,
  basePreds: Fragment[] = [],
  extraPredicate?: Fragment,
): LevelCore {
  const { sql } = ctx;
  const selection = selectionOf(scope.model, query);
  const projection = buildProjection(ctx, scope, selection, transport, query);
  const order = buildOrder(ctx, scope, query.orderBy);
  const preds = [...basePreds];
  const softDelete = softDeletePredicate(ctx, scope, query);
  if (softDelete !== undefined) preds.push(softDelete);
  const where = compileWhere(ctx, scope, query.where);
  if (where !== undefined) preds.push(where);
  if (extraPredicate !== undefined) preds.push(extraPredicate);

  const distinct = query.distinct;
  const distinctExprs = (distinct ?? []).map((prop) =>
    colRef(ctx, scope, prop)
  );

  // Everything that can reference the i18n lateral has compiled; assemble
  // the FROM clause now.
  const i18n = i18nLateral(ctx, scope);
  const from = joinFragments(
    ctx,
    [
      baseFrom ?? scopeFrom(ctx, scope),
      ...(i18n === undefined ? [] : [i18n]),
      ...projection.laterals,
    ],
    ' ',
  );

  const wherePart = allOf(ctx, preds);
  const limits = limitOffset(ctx, query);

  const orderAliases = order.map((item, index) => ({
    alias: `__o${index}`,
    suffix: orderSuffix(item),
  }));

  if (distinct !== undefined && distinct.length > 0) {
    // DISTINCT ON needs its expressions leftmost in ORDER BY; the user's
    // order then decides the surviving row per group (within a group every
    // row ties on the distinct keys, so the user order breaks the tie). The
    // outer layer restores the requested order and applies limits after
    // deduplication, via the projected order keys.
    const orderProjection = order.map((item, index) =>
      sql`${item.expr} as ${sql(`__o${index}`)}`
    );
    const innerSelect = joinFragments(
      ctx,
      transport === 'native'
        ? [...projection.items, ...orderProjection]
        : [sql`${jsonObject(ctx, projection.items)} as j`, ...orderProjection],
      ', ',
    );
    const innerOrder = joinFragments(
      ctx,
      [
        ...distinctExprs.map((expr) => sql`${expr}`),
        ...order.map((item) =>
          sql`${item.expr} ${sql.unsafe(orderSuffix(item))}`
        ),
      ],
      ', ',
    );
    let inner = sql`select distinct on (${
      joinFragments(ctx, distinctExprs, ', ')
    }) ${innerSelect} from ${from}`;
    if (wherePart !== undefined) inner = sql`${inner} where ${wherePart}`;
    inner = sql`${inner} order by ${innerOrder}`;
    let outer = sql`select * from (${inner}) as d`;
    if (orderAliases.length > 0) {
      outer = sql`${outer} order by ${
        joinFragments(
          ctx,
          orderAliases.map((entry) =>
            sql`d.${sql(entry.alias)} ${sql.unsafe(entry.suffix)}`
          ),
          ', ',
        )
      }`;
    }
    if (limits !== undefined) outer = sql`${outer} ${limits}`;
    return { query: outer, plan: projection.plan, orderAliases, scope };
  }

  const selectList = transport === 'native'
    ? (projection.items.length === 0
      ? sql`1 as "__one"`
      : joinFragments(ctx, projection.items, ', '))
    : joinFragments(
      ctx,
      [
        sql`${jsonObject(ctx, projection.items)} as j`,
        ...order.map((item, index) =>
          sql`${item.expr} as ${sql(`__o${index}`)}`
        ),
      ],
      ', ',
    );

  let statement = sql`select ${selectList} from ${from}`;
  if (wherePart !== undefined) statement = sql`${statement} where ${wherePart}`;
  if (order.length > 0) {
    statement = sql`${statement} order by ${
      joinFragments(
        ctx,
        order.map((item) => sql`${item.expr} ${sql.unsafe(orderSuffix(item))}`),
        ', ',
      )
    }`;
  }
  if (limits !== undefined) statement = sql`${statement} ${limits}`;
  return { query: statement, plan: projection.plan, orderAliases, scope };
}

// ---------------------- top-level reads ----------------------

export interface CompiledRead {
  statement: Fragment;
  plan: RowPlan;
  /** Cursor mode with negative take fetches reversed; rows flip back after
   * decode (specs/pagination.md). */
  reversed: boolean;
}

export function compileFindMany(
  ctx: Ctx,
  model: RuntimeModel,
  query: Rec,
): CompiledRead {
  if (query.cursor !== undefined) {
    return compileCursorFind(ctx, model, query);
  }
  const scope = newScope(ctx, model);
  const core = buildLevelCore(ctx, scope, query as LevelQuery, 'native');
  return { statement: core.query, plan: core.plan, reversed: false };
}

export function compileFindOne(
  ctx: Ctx,
  model: RuntimeModel,
  query: Rec,
): CompiledRead {
  const scope = newScope(ctx, model);
  const level: LevelQuery = { ...(query as LevelQuery) };
  const core = buildLevelCore(ctx, scope, level, 'native');
  return {
    statement: ctx.sql`${core.query} limit 1`,
    plan: core.plan,
    reversed: false,
  };
}

// ---------------------- cursor pagination (specs/pagination.md) -----------

function cursorAnchorExpr(
  ctx: Ctx,
  model: RuntimeModel,
  cursor: Rec,
  orderBy: Rec,
  index: number,
): Fragment {
  const { sql } = ctx;
  const anchor = newScope(ctx, model);
  const item = buildOrder(ctx, anchor, orderBy)[index];
  const preds = Object.entries(cursor).map(([prop, value]) =>
    compileFieldCondition(ctx, anchor, prop, value)
  );
  const i18n = i18nLateral(ctx, anchor);
  const source = i18n === undefined
    ? scopeFrom(ctx, anchor)
    : sql`${scopeFrom(ctx, anchor)} ${i18n}`;
  return sql`(select ${item.expr} from ${source} where ${
    joinFragments(ctx, preds, ' and ')
  } limit 1)`;
}

/** Keyset predicate anchored at the cursor row (inclusive; `skip` walks
 * past it): OR over "equal on every prior key, strictly beyond on this
 * one", plus the all-equal term for the anchor row itself. A missing
 * anchor row makes every comparison NULL ⇒ no rows, Prisma's semantics. */
function buildKeyset(
  ctx: Ctx,
  model: RuntimeModel,
  scope: Scope,
  cursor: Rec,
  effectiveOrder: Rec,
): Fragment {
  const { sql } = ctx;
  const items = buildOrder(ctx, scope, effectiveOrder);
  const anchorExprs = items.map((_, index) =>
    cursorAnchorExpr(ctx, model, cursor, effectiveOrder, index)
  );
  const branches: Fragment[] = [];
  for (let index = 0; index < items.length; index++) {
    const parts: Fragment[] = [];
    for (let prior = 0; prior < index; prior++) {
      parts.push(
        sql`${items[prior].expr} is not distinct from ${anchorExprs[prior]}`,
      );
    }
    parts.push(afterAnchor(ctx, items[index], anchorExprs[index]));
    branches.push(sql`(${joinFragments(ctx, parts, ' and ')})`);
  }
  branches.push(sql`(${
    joinFragments(
      ctx,
      items.map((item, index) =>
        sql`${item.expr} is not distinct from ${anchorExprs[index]}`
      ),
      ' and ',
    )
  })`);
  return sql`(${joinFragments(ctx, branches, ' or ')})`;
}

/** Cursor pagination needs row identity for the keyset anchor
 * (specs/metadata.md edge cases — PK-less models reject it loudly). */
function requireCursorPk(model: RuntimeModel): void {
  if (model.meta.primaryKey.length === 0) {
    throw new CosmoError(
      `cosmo: model '${model.key}' has no primary key — cursor pagination needs row identity (specs/metadata.md)`,
    );
  }
}

function compileCursorFind(
  ctx: Ctx,
  model: RuntimeModel,
  query: Rec,
): CompiledRead {
  const { sql } = ctx;
  requireCursorPk(model);
  const take = query.take as number;
  if (take === 0 || !Number.isInteger(take)) {
    throw new CosmoError('cosmo: cursor `take` must be a non-zero integer');
  }
  const reversed = take < 0;
  const orderBy = query.orderBy as Rec;
  const cursor = query.cursor as Rec;

  const scope = newScope(ctx, model);
  // In reverse mode every direction flips for the walk; rows are flipped
  // back after decode.
  const effectiveOrder: Rec = {};
  for (const [prop, value] of Object.entries(orderBy)) {
    effectiveOrder[prop] = reversed ? flipOrderValue(value) : value;
  }
  const keyset = buildKeyset(ctx, model, scope, cursor, effectiveOrder);

  const level: LevelQuery = {
    select: query.select as Rec | undefined,
    omit: query.omit as Rec | undefined,
    include: query.include as Rec | undefined,
    where: query.where as Rec | undefined,
    orderBy: effectiveOrder,
    distinct: query.distinct as string[] | undefined,
    withDeleted: query.withDeleted,
    onlyDeleted: query.onlyDeleted,
  };
  const core = buildLevelCore(
    ctx,
    scope,
    level,
    'native',
    undefined,
    [],
    keyset,
  );
  const skip = (query.skip as number | undefined) ?? 0;
  const statement = skip === 0
    ? sql`${core.query} limit ${Math.abs(take)}`
    : sql`${core.query} limit ${Math.abs(take)} offset ${skip}`;
  return { statement, plan: core.plan, reversed };
}

/** "sorts strictly after the anchor" for one order key, null-aware: a bare
 * `>` is NULL (false) whenever either side is NULL, which would strand the
 * walk at the first NULL sort key. Postgres defaults: NULLS LAST for asc,
 * NULLS FIRST for desc. */
function afterAnchor(
  ctx: Ctx,
  item: OrderItem,
  anchor: Fragment,
): Fragment {
  const { sql } = ctx;
  const strict = item.dir === 'asc'
    ? sql`${item.expr} > ${anchor}`
    : sql`${item.expr} < ${anchor}`;
  const nullsFirst = item.nulls === undefined
    ? item.dir === 'desc'
    : item.nulls === 'first';
  const nullSide = nullsFirst
    ? sql`(${anchor} is null and ${item.expr} is not null)`
    : sql`(${item.expr} is null and ${anchor} is not null)`;
  return sql`(${strict} or ${nullSide})`;
}

function flipOrderValue(value: unknown): unknown {
  if (value === 'asc') return 'desc';
  if (value === 'desc') return 'asc';
  const input = value as Rec;
  if (input.dir !== undefined) {
    const flipped: Rec = {
      ...input,
      dir: input.dir === 'asc' ? 'desc' : 'asc',
    };
    if (input.nulls !== undefined) {
      flipped.nulls = input.nulls === 'first' ? 'last' : 'first';
    }
    return flipped;
  }
  // relation order objects ({_count: dir} or nested OrderBy)
  const flipped: Rec = {};
  for (const [key, entry] of Object.entries(input)) {
    flipped[key] = flipOrderValue(entry);
  }
  return flipped;
}

// ---------------------- count ----------------------

export function compileCount(
  ctx: Ctx,
  model: RuntimeModel,
  query: Rec,
): Fragment {
  const { sql } = ctx;
  const scope = newScope(ctx, model);
  const preds: Fragment[] = [];
  const softDelete = softDeletePredicate(ctx, scope, query);
  if (softDelete !== undefined) preds.push(softDelete);
  const where = compileWhere(ctx, scope, query.where as Rec | undefined);
  if (where !== undefined) preds.push(where);
  const i18n = i18nLateral(ctx, scope);
  const from = i18n === undefined
    ? scopeFrom(ctx, scope)
    : sql`${scopeFrom(ctx, scope)} ${i18n}`;
  const wherePart = allOf(ctx, preds);
  return wherePart === undefined
    ? sql`select count(*) as n from ${from}`
    : sql`select count(*) as n from ${from} where ${wherePart}`;
}

// ---------------------- live reads (specs/subscriptions.md) ----------------

/** Wrap a jsonb page slice + its count into the single-statement live-list
 * shape: `q` is a JSON-transport level (row object `j` + projected order
 * keys), the page slice orders/limits inside a subquery, and jsonb_agg
 * re-asserts the order — one row out, always. */
export function liveListStatement(
  ctx: Ctx,
  core: Pick<LevelCore, 'query' | 'orderAliases'>,
  limit: { pageSize: number; offset: number } | undefined,
  extras: Fragment[] = [],
): Fragment {
  const { sql } = ctx;
  const order = core.orderAliases.length === 0 ? undefined : {
    slice: joinFragments(
      ctx,
      core.orderAliases.map((entry) =>
        sql`${sql(entry.alias)} ${sql.unsafe(entry.suffix)}`
      ),
      ', ',
    ),
    agg: joinFragments(
      ctx,
      core.orderAliases.map((entry) =>
        sql`p.${sql(entry.alias)} ${sql.unsafe(entry.suffix)}`
      ),
      ', ',
    ),
  };
  let slice = order === undefined
    ? sql`select * from q`
    : sql`select * from q order by ${order.slice}`;
  if (limit !== undefined) {
    slice = limit.offset === 0
      ? sql`${slice} limit ${limit.pageSize}`
      : sql`${slice} limit ${limit.pageSize} offset ${limit.offset}`;
  }
  const agg = order === undefined
    ? sql`jsonb_agg(p.j)`
    : sql`jsonb_agg(p.j order by ${order.agg})`;
  const items = [
    sql`coalesce((select ${agg} from (${slice}) as p), '[]'::jsonb) as data`,
    ...extras,
  ];
  return sql`with q as (${core.query}) select ${
    joinFragments(ctx, items, ', ')
  }`;
}

const numberDecoder: Decoder = (value) => Number(value);

export interface CompiledLiveList {
  statement: Fragment;
  /** Wrapper plan — decodes the one result row to
   * `{ data: Rec[]; count: number }`. */
  plan: RowPlan;
  /** The row level's plan (the `data` entries) — membership extraction
   * walks it over the raw jsonb rows. */
  level: RowPlan;
}

/** Live offset findMany (the reactive PaginatedResult): rows and the total
 * count ride ONE statement — the page slice and `count(*)` both read the
 * same unlimited CTE, so an out-of-range page still reports the count. */
export function compileLiveList(
  ctx: Ctx,
  model: RuntimeModel,
  query: Rec,
): CompiledLiveList {
  const { sql } = ctx;
  const scope = newScope(ctx, model);
  const level: LevelQuery = { ...(query as LevelQuery) };
  const { page, pageSize } = level;
  delete level.page;
  delete level.pageSize;
  if (pageSize === undefined && page !== undefined) {
    throw new CosmoError('cosmo: `page` requires `pageSize`');
  }
  const core = buildLevelCore(ctx, scope, level, 'json');
  const limit = pageSize === undefined
    ? undefined
    : { pageSize, offset: ((page ?? 1) - 1) * pageSize };
  const statement = liveListStatement(ctx, core, limit, [
    sql`(select count(*) from q) as n`,
  ]);
  return {
    statement,
    plan: {
      props: {
        data: { kind: 'row', alias: 'data', row: core.plan, many: true },
        count: { kind: 'value', alias: 'n', decode: numberDecoder },
      },
      customs: [],
      internals: [],
    },
    level: core.plan,
  };
}

/** Ensure the primary key rides the projection (the live cursor surface
 * derives start/end cursors from it); injected props are stripped with the
 * plan's internals after resolvers ran. Returns the injected prop names. */
function injectPk(model: RuntimeModel, level: LevelQuery): string[] {
  const injected: string[] = [];
  if (level.select !== undefined) {
    const select = { ...level.select };
    for (const pk of model.meta.primaryKey) {
      if (select[pk] === undefined) {
        select[pk] = true;
        injected.push(pk);
      }
    }
    level.select = select;
  } else if (level.omit !== undefined) {
    const omit = { ...level.omit };
    for (const pk of model.meta.primaryKey) {
      if (omit[pk] === true) {
        delete omit[pk];
        injected.push(pk);
      }
    }
    level.omit = omit;
  }
  return injected;
}

export interface CompiledLiveCursor {
  statement: Fragment;
  /** Wrapper plan — decodes to `{ data: Rec[]; qne: boolean;
   * outside: boolean }`. */
  plan: RowPlan;
  /** The row level's plan — membership extraction walks it over the window
   * rows (the peek row excluded). */
  level: RowPlan;
  reversed: boolean;
  /** |take| — a row beyond it is the peek (more rows in walk direction). */
  fetch: number;
}

/** Live cursor findMany (the reactive CursorPaginatedResult): the window
 * plus one peeked row, whether the keyset set is non-empty (`qne`), and
 * whether matching rows exist strictly before the anchor (`outside`) — all
 * one statement (specs/pagination.md hasNext/hasPrev obligation). */
export function compileLiveCursor(
  ctx: Ctx,
  model: RuntimeModel,
  query: Rec,
): CompiledLiveCursor {
  const { sql } = ctx;
  requireCursorPk(model);
  const take = query.take as number;
  if (take === 0 || !Number.isInteger(take)) {
    throw new CosmoError('cosmo: cursor `take` must be a non-zero integer');
  }
  const reversed = take < 0;
  const orderBy = query.orderBy as Rec;
  const cursor = query.cursor as Rec;
  const scope = newScope(ctx, model);
  const effectiveOrder: Rec = {};
  for (const [prop, value] of Object.entries(orderBy)) {
    effectiveOrder[prop] = reversed ? flipOrderValue(value) : value;
  }
  const keyset = buildKeyset(ctx, model, scope, cursor, effectiveOrder);

  const level: LevelQuery = {
    select: query.select as Rec | undefined,
    omit: query.omit as Rec | undefined,
    include: query.include as Rec | undefined,
    where: query.where as Rec | undefined,
    orderBy: effectiveOrder,
    distinct: query.distinct as string[] | undefined,
    withDeleted: query.withDeleted,
    onlyDeleted: query.onlyDeleted,
  };
  const injected = injectPk(model, level);
  const core = buildLevelCore(
    ctx,
    scope,
    level,
    'json',
    undefined,
    [],
    keyset,
  );
  core.plan.internals.push(...injected);

  // "Rows strictly before the anchor": everything the (inclusive) forward
  // keyset excludes. With a missing anchor row every keyset comparison is
  // NULL on both scans — no window rows, no `outside` rows: the null-cursor
  // state (specs/pagination.md edge cases).
  const probeScope = newScope(ctx, model);
  const probePreds: Fragment[] = [];
  const probeSoftDelete = softDeletePredicate(ctx, probeScope, query);
  if (probeSoftDelete !== undefined) probePreds.push(probeSoftDelete);
  const probeWhere = compileWhere(
    ctx,
    probeScope,
    query.where as Rec | undefined,
  );
  if (probeWhere !== undefined) probePreds.push(probeWhere);
  probePreds.push(
    sql`not ${buildKeyset(ctx, model, probeScope, cursor, effectiveOrder)}`,
  );
  const probeI18n = i18nLateral(ctx, probeScope);
  const probeFrom = probeI18n === undefined
    ? scopeFrom(ctx, probeScope)
    : sql`${scopeFrom(ctx, probeScope)} ${probeI18n}`;
  const probe = sql`exists(select 1 from ${probeFrom} where ${
    joinFragments(ctx, probePreds, ' and ')
  })`;

  const fetch = Math.abs(take);
  const skip = (query.skip as number | undefined) ?? 0;
  const statement = liveListStatement(
    ctx,
    core,
    { pageSize: fetch + 1, offset: skip },
    [sql`exists(select 1 from q) as qne`, sql`${probe} as outside`],
  );
  return {
    statement,
    plan: {
      props: {
        data: { kind: 'row', alias: 'data', row: core.plan, many: true },
        qne: { kind: 'value', alias: 'qne', decode: undefined },
        outside: { kind: 'value', alias: 'outside', decode: undefined },
      },
      customs: [],
      internals: [],
    },
    level: core.plan,
    reversed,
    fetch,
  };
}
