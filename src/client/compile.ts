// The read compiler (specs/query-compilation.md): one SELECT per operation.
// Top-level scalars project natively; relations are LEFT JOIN LATERAL
// subqueries projected as jsonb; soft-delete, i18n, polymorphic arms,
// full-text and CustomSql compose into the same statement.
import type { Fragment } from 'postgres';
import type { ColumnMeta, DecodeFamily } from '../types/metadata.ts';
import type { RuntimeRelation } from './arms.ts';
import { CosmoError } from './errors.ts';
import {
  allOf,
  armPredicate,
  asConstant,
  closedOption,
  colRef,
  constant,
  type Ctx,
  i18nLateral,
  joinFragments,
  jsonObject,
  modelOf,
  nearestName,
  newScope,
  nextAlias,
  param,
  params,
  type Path,
  recordReads,
  relationJoin,
  type Scope,
  scopeFrom,
  showPath,
  showValue,
  tableRef,
  tenantPredicate,
  undefinedFilter,
  unorderable,
  userFragment,
  visibilityPredicate,
} from './context.ts';
import {
  columnOf,
  defaultProjected,
  relationOf,
  type RuntimeModel,
  type RuntimeSchema,
} from './schema.ts';
import {
  aggregateExpr,
  aggregateOf,
  aggregateRows,
  type ColumnAggregate,
  columnValue,
  compileFieldCondition,
  compileWhere,
  geoExpr,
  isGeoJson,
  type RawBuilder,
  rawColumnRef,
  refuseCodecColumn,
  refuseLazy,
  tsQuery,
  vectorDistance,
} from './where.ts';
import {
  levelReadsShadow,
  recordAllColumns,
  recordTable,
  sharesEmbedScope,
  tableKey,
  typesOf,
} from './footprint.ts';
import { classOf, type GroupRefs, orderRef } from './refs.ts';
import { comparable, extensionOperator, postgis } from './qualify.ts';
import { refKeyOf } from './ref-shape.ts';
import {
  type CustomExec,
  dateParser,
  type Decoder,
  decoderFor,
  type DriftSite,
  isFloat,
  type KeySource,
  listDecoder,
  nativeExpectation,
  nullSafe,
  numberDecoder,
  type PropPlan,
  readDrift,
  type RowPlan,
  type Transport,
} from './decode.ts';
import { ident } from './names.ts';
import { lazyColumn, lazyDecoder } from './lazy-bytes.ts';

type Rec = Record<string, unknown>;

// ---------------------- selection normalization ----------------------

interface Selection {
  /** SQL-projected scalar props (CustomSql included, args attached). */
  scalars: { prop: string; args?: unknown; argsAt?: Path }[];
  /** App-resolver Custom props (specs/custom-columns.md) — never in SQL. */
  customs: { prop: string; args?: unknown }[];
  /** Relation embeds, each with its argument's path in the query. */
  relations: { prop: string; arg: unknown; at: Path }[];
  count?: { arg: unknown; at: Path };
  /** Relation aggregates (`_avg` / `_sum` / `_min` / `_max`), in the
   * order the query wrote them. */
  aggregates: { block: ColumnAggregate; select: Rec; at: Path }[];
}

function argsOf(value: unknown): unknown {
  return typeof value === 'object' && value !== null
    ? (value as Rec).args
    : undefined;
}

// ---------------------- selection values (B66) ----------------------

/** The options a to-one embed takes (`SelectOmitInclude<Ref> &
 * DeletedFilter<Ref>`): it is one row reached through a join, so nothing
 * that picks or orders a set means anything on it. */
const TO_ONE_ARGS = [
  'select',
  'omit',
  'include',
  'withDeleted',
  'onlyDeleted',
];
/** A to-many embed is an offset findMany over the target
 * (`NestedManyRead`): cursors, `lang`, `subscribe` and `stream` are
 * top-level only, and were silently dropped here. */
const TO_MANY_ARGS = [
  ...TO_ONE_ARGS,
  'where',
  'orderBy',
  'page',
  'pageSize',
  'offset',
  'distinct',
  'pruned',
];

function plainObject(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value) &&
    !(value instanceof Date) && !(value instanceof Uint8Array);
}

/** Every value in `select` / `include` is `true` or an argument object by
 * the time it is compiled — `false` was dropped at intake
 * (`withoutUnselected`). `select: { id: false }`, Prisma's own idiom for
 * "leave this out", used to *select* the column, as did `5`, `'yes'` and
 * `{}`; `include: { posts: false }` embedded the relation. */
function selectionValue(
  model: RuntimeModel,
  value: unknown,
  at: Path,
): void {
  if (value === true || plainObject(value)) return;
  throw new CosmoError({
    reason: 'invalid-query',
    message: `cosmo: ${model.key}: \`${
      showPath(at)
    }\` must be true, false or an argument object, got ${
      showValue(value)
    } (docs/querying/projection.md)`,
  });
}

/** A query with every `false` in its `select` / `include` dropped, down
 * every relation level (B342): `false` leaves the key out, so
 * `select: { body: wantBody }` is the conditional pick the types offer —
 * `boolean` there types the key optional in the row. Run once at intake,
 * so nothing past it (the compile, the share scope, the footprint, a
 * read-back) sees one; a misspelt key is still refused. A query with none
 * comes back as it was. */
export function withoutUnselected(
  schema: RuntimeSchema,
  model: RuntimeModel,
  query: Rec,
): Rec {
  let out: Rec | undefined;
  for (const key of ['select', 'include']) {
    const projection = query[key];
    if (!plainObject(projection)) continue;
    const pruned = unselected(schema, model, projection as Rec, key);
    if (pruned !== projection) (out ??= { ...query })[key] = pruned;
  }
  return out ?? query;
}

function unselected(
  schema: RuntimeSchema,
  model: RuntimeModel,
  projection: Rec,
  key: string,
): Rec {
  let out: Rec | undefined;
  for (const [prop, value] of Object.entries(projection)) {
    const relation = model.meta.relations[prop];
    if (value === false) {
      if (
        relation === undefined && prop !== '_count' &&
        !PROJECTION_AGGREGATES.has(prop)
      ) {
        (key === 'include' ? relationOf : columnOf)(model, prop);
      }
      out ??= { ...projection };
      delete out[prop];
    } else if (relation !== undefined && plainObject(value)) {
      const nested = withoutUnselected(
        schema,
        schema.models[relation.target],
        value as Rec,
      );
      if (nested !== value) (out ??= { ...projection })[prop] = nested;
    }
  }
  return out ?? projection;
}

/** A relation argument's keys, against the fixed set its kind takes. An
 * unknown one (`limit`, `take`, `lang`, a typo) was ignored, so the embed
 * silently read something other than what the caller asked for. */
function relationArgs(
  model: RuntimeModel,
  prop: string,
  value: unknown,
  at: Path,
): void {
  if (value === true) return;
  const relation = model.meta.relations[prop];
  const many = relation.kind === 'hasMany' ||
    relation.kind === 'hasManyThrough';
  const known = many ? TO_MANY_ARGS : TO_ONE_ARGS;
  for (const key of Object.keys(value as Rec)) {
    if ((value as Rec)[key] === undefined || known.includes(key)) continue;
    const near = nearestName(key, known);
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: ${model.key}: \`${
        showPath(at)
      }\` has no option '${key}'${
        near === undefined ? '' : ` (did you mean '${near}'?)`
      } — a ${many ? 'to-many' : 'to-one'} embed takes ${known.join(', ')}`,
    });
  }
}

/** `_count` is `true` (every list relation) or `{ select }`; the runtime
 * read `.select` straight through, so `_count: {}` died in
 * `Object.entries` (specs/aggregates.md "Relation counts"). */
function countArg(model: RuntimeModel, value: unknown, at: Path): void {
  if (value === true) return;
  if (plainObject(value) && plainObject((value as Rec).select)) {
    for (const key of Object.keys(value as Rec)) {
      if (key !== 'select' && (value as Rec)[key] !== undefined) {
        throw new CosmoError({
          reason: 'invalid-query',
          message: `cosmo: ${model.key}: \`${
            showPath(at)
          }\` has no option '${key}' — \`_count\` takes true or { select }`,
        });
      }
    }
    return;
  }
  throw new CosmoError({
    reason: 'invalid-query',
    message: `cosmo: ${model.key}: \`${
      showPath(at)
    }\` must be true or { select: { <relation>: true } }, got ${
      showValue(value)
    } (docs/querying/projection.md)`,
  });
}

const PROJECTION_AGGREGATES: ReadonlySet<string> = new Set([
  '_avg',
  '_sum',
  '_min',
  '_max',
]);

/** A relation aggregate in `select` / `include` is `{ select: { <relation>:
 * { <column>: true | <rows clause> } } }` (specs/relation-aggregates.md
 * "Projection"): there is no `true` shorthand — no column is implied. */
function aggregateArg(
  model: RuntimeModel,
  block: string,
  value: unknown,
  at: Path,
): Rec {
  if (plainObject(value) && plainObject((value as Rec).select)) {
    for (const key of Object.keys(value as Rec)) {
      if (key !== 'select' && (value as Rec)[key] !== undefined) {
        throw new CosmoError({
          reason: 'invalid-query',
          message: `cosmo: ${model.key}: \`${
            showPath(at)
          }\` has no option '${key}' — \`${block}\` takes { select }`,
        });
      }
    }
    return (value as Rec).select as Rec;
  }
  throw new CosmoError({
    reason: 'invalid-query',
    message: `cosmo: ${model.key}: \`${
      showPath(at)
    }\` must be { select: { <relation>: { <column>: true } } }, got ${
      showValue(value)
    } (docs/querying/projection.md)`,
  });
}

/** A TsVector in `select` or `omit` (B335): the types refuse both, and the
 * runtime returned the lexeme text (`'hello':1A`) a JS caller or a query
 * built from request input asked for. */
function refuseSearchColumn(model: RuntimeModel, at: Path): never {
  throw new CosmoError({
    reason: 'invalid-query',
    message: `cosmo: ${model.key}: \`${
      showPath(at)
    }\` is a search column — it filters (\`where\`) and orders (\`orderBy: { rank }\`) and is never selected or omitted (docs/postgres-types/full-text-search.md)`,
  });
}

/** Normalize select XOR include/omit into one picked shape
 * (src/types/inputs.ts SelectOmitInclude). */
export function selectionOf(
  model: RuntimeModel,
  query: Rec,
  at: Path,
): Selection {
  const selection: Selection = {
    scalars: [],
    customs: [],
    relations: [],
    aggregates: [],
  };
  const select = query.select as Rec | undefined;
  if (select !== undefined) {
    // Mutually exclusive by contract (src/types/inputs.ts
    // SelectOmitInclude): the runtime dropped whichever the caller wrote
    // second, so a query asking for both quietly got one.
    for (const other of ['include', 'omit']) {
      if (query[other] !== undefined) {
        throw new CosmoError({
          reason: 'invalid-query',
          message: `cosmo: ${model.key}: \`${
            showPath([...at, 'select'])
          }\` and \`${other}\` are mutually exclusive — pick fields with \`select\`, or adjust the default row with \`include\`/\`omit\` (docs/querying/projection.md)`,
        });
      }
    }
    for (const [prop, value] of Object.entries(select)) {
      if (value === undefined) continue;
      const valueAt = [...at, 'select', prop];
      if (prop === '_count') {
        countArg(model, value, valueAt);
        selection.count = { arg: value, at: valueAt };
      } else if (PROJECTION_AGGREGATES.has(prop)) {
        selection.aggregates.push({
          block: prop as ColumnAggregate,
          select: aggregateArg(model, prop, value, valueAt),
          at: valueAt,
        });
      } else if (model.meta.relations[prop] !== undefined) {
        selectionValue(model, value, valueAt);
        relationArgs(model, prop, value, valueAt);
        selection.relations.push({
          prop,
          arg: value,
          at: valueAt,
        });
      } else if (columnOf(model, prop).decode === 'tsvector') {
        refuseSearchColumn(model, valueAt);
      } else if (columnOf(model, prop).custom === 'app') {
        selectionValue(model, value, valueAt);
        selection.customs.push({ prop, args: argsOf(value) });
      } else {
        selectionValue(model, value, valueAt);
        selection.scalars.push({
          prop,
          args: argsOf(value),
          argsAt: [...valueAt, 'args'],
        });
      }
    }
    return selection;
  }
  const omit = query.omit as Rec | undefined;
  for (const [prop, value] of Object.entries(omit ?? {})) {
    if (value === undefined) continue;
    // An unknown key (`omit: { nope: true }`) passed in silence, while
    // every other selection refuses one (B136).
    if (columnOf(model, prop).decode === 'tsvector') {
      refuseSearchColumn(model, [...at, 'omit', prop]);
    }
    if (typeof value === 'boolean') continue;
    // `omit` is the one selection member whose value is a flag, not a pick:
    // anything but a boolean used to read as "keep it".
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: ${model.key}: \`${
        showPath([...at, 'omit', prop])
      }\` must be true or false, got ${showValue(value)}`,
    });
  }
  for (const [prop, column] of Object.entries(model.meta.columns)) {
    if (!defaultProjected(column)) continue;
    if (omit?.[prop] === true) continue;
    selection.scalars.push({ prop });
  }
  const include = query.include as Rec | undefined;
  for (const [prop, value] of Object.entries(include ?? {})) {
    if (value === undefined) continue;
    if (prop === '_count') {
      countArg(model, value, [...at, 'include', '_count']);
      selection.count = { arg: value, at: [...at, 'include', '_count'] };
    } else if (PROJECTION_AGGREGATES.has(prop)) {
      const valueAt = [...at, 'include', prop];
      selection.aggregates.push({
        block: prop as ColumnAggregate,
        select: aggregateArg(model, prop, value, valueAt),
        at: valueAt,
      });
    } else {
      // An include key can only be a relation — there is no column arm to
      // fall through to, so this is where an unknown one is caught (B50).
      relationOf(model, prop);
      const valueAt = [...at, 'include', prop];
      selectionValue(model, value, valueAt);
      relationArgs(model, prop, value, valueAt);
      selection.relations.push({
        prop,
        arg: value,
        at: valueAt,
      });
    }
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
  argsAt?: Path,
): Fragment {
  const { sql } = ctx;
  const column = columnOf(scope.model, prop);
  const ref = colRef(ctx, scope, prop, args, argsAt);
  const family = column.decode;
  if (column.lazy === true) return lazyExpr(ctx, scope, ref);
  if (family === 'geometry' || family === 'geography') {
    // `- 'crs'`: PostGIS appends a crs member for non-4326 SRIDs; the typed
    // carrier speaks `srid` instead.
    return sql`case when ${ref} is null then null else (${
      sql.unsafe(postgis(ctx, 'ST_AsGeoJSON'))
    }(${ref})::jsonb - 'crs') || jsonb_build_object('srid', ${
      sql.unsafe(postgis(ctx, 'ST_SRID'))
    }(${ref}::${sql.unsafe(postgis(ctx, 'geometry'))})) end`;
  }
  // Extensible scalars (specs/extensible-scalars.md): the text form on both
  // transports — to_jsonb would route through a type's own json cast (hstore
  // has one) and a driver-side parser would change the native shape.
  // An opaque value is its type's output text. `::text` is that text for
  // every type an Opaque column holds but `inet`, whose cast is a function
  // of its own: `text(inet)` appends a full netmask (`10.0.0.1/32`) that
  // psql, the driver and replication never show (B375). `format` reads the
  // output function, and turns NULL into '' — hence the guard.
  if (family === 'opaque' && typesOf(ctx.schema)(column) === 'inet') {
    return sql`case when ${ref} is not null then format('%s', ${ref}) end`;
  }
  if (family === 'opaque' || family === 'vector') return sql`${ref}::text`;
  if (transport === 'native') {
    // A date-family value reads as text (decode.ts#dateParser): a naive
    // timestamp decodes as UTC (specs/scalars.md "Naive timestamps"), where
    // the driver's parser takes it as host-local time; a timestamp keeps its
    // microseconds, which the driver's `Date` drops (B146); and `infinity`
    // reads as a date, where the driver's parse is an Invalid Date (B148).
    // jsonb already carries it as text.
    if (family === 'date') return sql`${ref}::text`;
    if (family === 'scalarList:date') return sql`${ref}::text[]`;
    return ref;
  }
  if (family === 'bigint' || family === 'decimal') return sql`${ref}::text`;
  if (family.startsWith('range:')) return sql`${ref}::text`;
  if (family === 'bytes') return sql`encode(${ref}, 'base64')`;
  if (family === 'scalarList:bigint' || family === 'scalarList:decimal') {
    return sql`${ref}::text[]`;
  }
  if (family === 'scalarList:bytes') {
    // Each element as base64, as the scalar rides (B368).
    return sql`case when ${ref} is null then null else array(select encode(e.v, 'base64') from unnest(${ref}) with ordinality as e(v, n) order by e.n) end`;
  }
  return ref;
}

/** A `LazyBytes` column's descriptor (specs/lazy-bytes.md): its size, the
 * row's `xmin` and primary key as text — never the value, on either
 * transport. `octet_length` reads the TOAST pointer. A handle is pinned to
 * `xmin`, which any update of the row moves, so a live query reading one
 * watches every column of the row. */
function lazyExpr(ctx: Ctx, scope: Scope, ref: Fragment): Fragment {
  const { sql } = ctx;
  const { model } = scope;
  if (ctx.footprint !== undefined) {
    recordAllColumns(
      ctx.footprint,
      model.meta.schema,
      model.meta.table,
      ctx.neutral,
    );
  }
  const keys = model.meta.primaryKey.map((key) => colRef(ctx, scope, key));
  let xmin: Fragment;
  if (scope.source === true) {
    // A `$raw` source's rows carry no xmin: the table's row by its key, in
    // the statement's snapshot. A row the source made up has none, and its
    // handle reads as changed.
    const row = model.meta.primaryKey.map((key, index) =>
      sql`x.${ident(sql, columnOf(model, key).column)} = ${keys[index]}`
    );
    xmin = sql`(select x.xmin from ${
      tableRef(ctx, model.meta.schema, model.meta.table)
    } as x where ${joinFragments(ctx, row, ' and ')})`;
  } else {
    scope.xmin = true;
    xmin = sql`${ident(sql, scope.alias)}.xmin`;
  }
  return sql`case when ${ref} is null then null else jsonb_build_array(octet_length(${ref}), ${xmin}::text, ${
    joinFragments(ctx, keys.map((key) => sql`${key}::text`), ', ')
  }) end`;
}

export function valueDecoder(
  ctx: Ctx,
  column: ColumnMeta,
  transport: Transport,
  model: string,
  prop: string,
): Decoder | undefined {
  const label = `${model}.${prop}`;
  if (column.lazy === true) {
    return lazyDecoder(lazyColumn(ctx.schema.models[model], prop));
  }
  // A value that arrives in another carrier than the artifact's family is
  // a column retyped under the client (B396) — unless the column is an
  // expression of the app's own (CustomSql), whose type is the app's.
  const site: DriftSite | undefined = column.custom === undefined
    ? { model, prop, column: column.column, pgType: column.pgType }
    : undefined;
  const stored = storedDecoder(ctx, column, transport, label, site);
  return column.codec === undefined
    ? stored
    : codecDecoder(ctx, column, stored, label);
}

/** A codec column (B358): the stored form as its family decodes it, then
 * the codec's `parse`. A stored form handed through by reference (a json
 * document) is copied first — the decoded value must be fresh, and a
 * `parse` may return its argument or part of it. */
function codecDecoder(
  ctx: Ctx,
  column: ColumnMeta,
  stored: Decoder | undefined,
  label: string,
): Decoder {
  const name = column.codec!;
  const codec = ctx.schema.codecs.get(name)!;
  const copy = stored === undefined && objectCarried(column.decode);
  return nullSafe((value) => {
    const raw = stored !== undefined
      ? stored(value)
      : copy
      ? structuredClone(value)
      : value;
    try {
      return codec.parse(raw);
    } catch (cause) {
      throw new CosmoError({
        reason: 'unexpected-value',
        message:
          `cosmo: ${label}: codecs['${name}'].parse threw on the stored value — ${
            cause instanceof Error ? cause.message : String(cause)
          }`,
        cause,
      });
    }
  });
}

function storedDecoder(
  ctx: Ctx,
  column: ColumnMeta,
  transport: Transport,
  label: string,
  site: DriftSite | undefined,
): Decoder | undefined {
  const family = column.decode;
  // Geo columns arrive as parsed GeoJSON on both transports.
  if (family === 'geometry' || family === 'geography') return undefined;
  if (family === 'opaque') {
    const codec = ctx.schema.scalars.get(column.pgType);
    return codec === undefined
      ? undefined
      : nullSafe((value) => codec.parse(value as string));
  }
  if (family === 'date' || family === 'scalarList:date') {
    const parse = dateParser(typesOf(ctx.schema)(column));
    const decode = nullSafe((value) => {
      const date = parse(value as string);
      if (date !== undefined) return date;
      // A text the column's type never prints: it was retyped (B396). A
      // CustomSql<Date> is read by its shape and always parses.
      throw readDrift(site!, `the text ${JSON.stringify(value)}`);
    });
    return family === 'date' ? decode : listDecoder(decode, label, site);
  }
  return decoderFor(
    family,
    transport,
    `${label} (${column.pgType} in the metadata artifact)`,
    isFloat(column.pgType),
    site,
  );
}

/** One column aggregate as a projected cell (specs/aggregates.md,
 * specs/relation-aggregates.md "Projection"), over where.ts#aggregateExpr
 * (the cast rules and the column checks the relation filter shares). On the
 * JSON transport (live groupBy pages, a nested level's projection) exact
 * carriers ride as text — jsonb would flatten bigint sums and decimal
 * strings into lossy JSON numbers — and the text is taken of the aggregate,
 * never aggregated: `max(x::text)` is `'9'` over 9 and 10. `at`, the
 * block's path, marks a relation aggregate, which refuses custom columns
 * (where.ts#aggregateOf). */
export function aggregateValue(
  ctx: Ctx,
  scope: Scope,
  block: ColumnAggregate,
  name: string,
  transport: Transport,
  at?: Path,
): {
  expr: Fragment;
  /** The aggregate itself, before any text form a projection reads it in:
   * what `having`, an order and a reference compare. A date's text orders
   * as text, and does not compare with a date at all. */
  compare: Fragment;
  decode: Decoder | undefined;
  column: ColumnMeta;
} {
  const { sql } = ctx;
  const { expr, column } = at === undefined
    ? aggregateExpr(ctx, scope, block, name)
    : aggregateOf(ctx, scope, block, name, at);
  const exact = transport === 'json' &&
    (column.decode === 'bigint' || column.decode === 'decimal');
  if (block === '_avg' || block === '_sum') {
    return {
      expr: exact ? sql`${expr}::text` : expr,
      compare: expr,
      // A plain numeric's is `float8`: on the JSON transport a `NaN` or an
      // infinity in the column arrives as its string (B141).
      decode: column.decode === 'bigint'
        ? decoderFor('bigint', transport, block)
        : column.decode === 'number' && transport === 'json'
        ? numberDecoder(`${scope.model.key}.${block}.${name}`, true)
        : undefined,
      column,
    };
  }
  // An opaque column reads in its text form on both transports, as a
  // plain read does (valueExpr), and orders by it.
  const opaque = column.decode === 'opaque'
    ? sql`${block === '_min' ? sql`min` : sql`max`}(${
      valueExpr(ctx, scope, name, undefined, transport)
    })`
    : undefined;
  return {
    // A date's aggregate is taken, then read as text like the column
    // (valueExpr).
    expr: opaque ??
      (exact || column.decode === 'date' ? sql`${expr}::text` : expr),
    compare: opaque ?? expr,
    decode: valueDecoder(ctx, column, transport, scope.model.key, name),
    column,
  };
}

/** Families whose transported value is an object rather than a primitive —
 * handed through by reference when no decoder rebuilds it (decode.ts
 * `shared`). `date`/`bytes` only reach this undecoded on the native
 * transport; scalar lists always arrive as arrays. */
function objectCarried(family: DecodeFamily): boolean {
  return family === 'json' || family === 'geometry' ||
    family === 'geography' || family === 'date' || family === 'bytes' ||
    family.startsWith('scalarList:');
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
  /** The rows skipped before the page (B254), instead of `page`. */
  offset?: number;
  distinct?: string[];
}

/** What a required translated column reports when it reads `null`
 * (B339): its row has no translation row, which cosmo's own writes never
 * leave. */
function requiredTranslation(
  ctx: Ctx,
  model: RuntimeModel,
  prop: string,
): (() => void) | undefined {
  const report = ctx.missingTranslation;
  if (
    report === undefined || !model.shadowProps.has(prop) ||
    columnOf(model, prop).nullable
  ) return undefined;
  return () => report(model.key, prop);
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

  const project = (
    prop: string,
    args: unknown,
    alias: string,
    argsAt?: Path,
  ) => {
    const column = columnOf(scope.model, prop);
    const expr = valueExpr(ctx, scope, prop, args, transport, argsAt);
    projection.items.push(
      transport === 'native'
        ? sql`${expr} as ${ident(sql, alias)}`
        : sql`${constant(alias)}::text, ${expr}`,
    );
    const decode = valueDecoder(ctx, column, transport, scope.model.key, prop);
    const plan: Extract<PropPlan, { kind: 'value' }> =
      decode === undefined && objectCarried(column.decode)
        ? { kind: 'value', alias, decode, shared: true }
        : { kind: 'value', alias, decode };
    // Natively, the result's column type tells a retype apart once per
    // statement (B396). A CustomSql expression's type is the app's, and a
    // LazyBytes column reads its descriptor, never the value.
    if (
      transport === 'native' && column.custom === undefined &&
      column.lazy !== true
    ) {
      const expect = nativeExpectation(column.decode, {
        model: scope.model.key,
        prop,
        column: column.column,
        pgType: column.pgType,
      });
      if (expect !== undefined) plan.expect = expect;
    }
    const onNull = requiredTranslation(ctx, scope.model, prop);
    if (onNull !== undefined) plan.onNull = onNull;
    projection.plan.props[alias] = plan;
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

  for (const { prop, args, argsAt } of selection.scalars) {
    project(prop, args, prop, argsAt);
  }

  for (const { prop, arg, at: argAt } of selection.relations) {
    const relation = scope.model.meta.relations[prop];
    const value = buildRelationValue(ctx, scope, relation, arg, argAt);
    projection.laterals.push(...value.laterals);
    projection.items.push(
      transport === 'native'
        ? sql`${value.expr} as ${ident(sql, prop)}`
        : sql`${constant(prop)}::text, ${value.expr}`,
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
    // A count of a relation this level also embeds shares the embed's
    // footprint scope (B92, footprint.ts#sharesEmbedScope).
    const embedded = new Set(selection.relations.map(({ prop }) => prop));
    const count = buildCount(
      ctx,
      scope,
      selection.count.arg,
      selection.count.at,
      embedded,
    );
    projection.laterals.push(...count.laterals);
    if (transport === 'native') {
      for (const entry of count.entries) {
        projection.items.push(sql`${entry.expr} as ${ident(sql, entry.alias)}`);
      }
      projection.plan.props['_count'] = {
        kind: 'count',
        entries: count.entries.map(({ name, alias }) => ({ name, alias })),
      };
    } else {
      const pairs = count.entries.map((entry) =>
        sql`${constant(entry.name)}::text, ${entry.expr}`
      );
      // A `_count` that counts nothing (`{ select: {} }`, or `true` on a
      // model with no list relation) is `{}`, as it is natively (B114).
      projection.items.push(sql`'_count', ${jsonObject(ctx, pairs)}`);
      projection.plan.props['_count'] = {
        kind: 'count',
        entries: count.entries.map(({ name }) => ({ name, alias: name })),
      };
    }
  }

  if (selection.aggregates.length > 0) {
    const embedded = new Set(selection.relations.map(({ prop }) => prop));
    const { laterals, cells } = buildAggregates(
      ctx,
      scope,
      selection.aggregates,
      transport,
      embedded,
    );
    projection.laterals.push(...laterals);
    projectAggregates(ctx, projection, cells, transport);
  }

  // App resolvers: PK + deps ride the statement (internal aliases when the
  // caller didn't select them), one batched call per column after decode.
  if (
    selection.customs.length > 0 && scope.model.meta.primaryKey.length === 0
  ) {
    throw new CosmoError({
      reason: 'invalid-query',
      message:
        `cosmo: model '${scope.model.key}' has no primary key — Custom columns need row identity (docs/custom-columns/configuring.md)`,
    });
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
        // The dep query is client config, not query input: its values are
        // constants of the shape (specs/statement-cache.md).
        const value = asConstant(
          ctx,
          () =>
            buildRelationValue(ctx, scope, relation, depArg, [
              '$custom',
              prop,
              dep,
            ]),
        );
        projection.laterals.push(...value.laterals);
        projection.items.push(
          transport === 'native'
            ? sql`${value.expr} as ${ident(sql, alias)}`
            : sql`${constant(alias)}::text, ${value.expr}`,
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
  hop: { path: string; relation: RuntimeRelation; arg: unknown },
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
    // The owner's join rows only, and of those only the ones naming the
    // target's type (B105): another arm's far value keys another table.
    for (const arm of [relation.throughArms?.near, relation.throughArms?.far]) {
      if (arm !== undefined) near.push(armPredicate(ctx, joinScope, arm));
    }
    const value = valueExpr(ctx, joinScope, throughProp, undefined, 'json');
    const lateral = nextAlias(ctx, 'm');
    const alias = `__i${nextAlias(ctx, '')}`;
    projection.laterals.push(
      sql`left join lateral (select jsonb_agg(${value}) as v from ${
        scopeFrom(ctx, joinScope)
      } where ${joinFragments(ctx, near, ' and ')}) as ${
        ident(sql, lateral)
      } on true`,
    );
    projection.items.push(
      transport === 'native'
        ? sql`${ident(sql, lateral)}.v as ${ident(sql, alias)}`
        : sql`${constant(alias)}::text, ${ident(sql, lateral)}.v`,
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

// ---------------------- relation `_count` (specs/aggregates.md) -----------

interface CountEntry {
  name: string;
  alias: string;
  expr: Fragment;
}

/** One projection lateral over a list relation's rows — a `_count` entry,
 * or the relation aggregates sharing one rows clause: the join, the rows
 * clause's soft-delete flags and `where` (which names the owner as
 * `$outer`), and the i18n lateral when the select list or the `where` read
 * a translated column. A relation the level also embeds shares the embed's
 * footprint scope (B92, footprint.ts#sharesEmbedScope). */
function relationLateral(
  ctx: Ctx,
  scope: Scope,
  relation: RuntimeRelation,
  rows: Rec,
  at: Path,
  shared: boolean,
  select: (target: Scope) => Fragment,
): { lateral: Fragment; alias: string } {
  const { sql } = ctx;
  const { target, from, joined } = relationJoin(
    ctx,
    scope,
    relation,
    relation.target,
    !shared,
  );
  target.outer = scope;
  const preds: Fragment[] = [joined];
  const softDelete = visibilityPredicate(ctx, target, rows);
  if (softDelete !== undefined) preds.push(softDelete);
  const where = compileWhere(ctx, target, rows.where as Rec | undefined, [
    ...at,
    'where',
  ]);
  if (where !== undefined) preds.push(where);
  const selected = select(target);
  const i18n = i18nLateral(ctx, target);
  const source = i18n === undefined ? from : sql`${from} ${i18n}`;
  const alias = nextAlias(ctx, 'c');
  return {
    lateral: sql`left join lateral (select ${selected} from ${source} where ${
      joinFragments(ctx, preds, ' and ')
    }) as ${ident(sql, alias)} on true`,
    alias,
  };
}

/** The list relation a `_count` or aggregate entry names. */
function listRelation(
  scope: Scope,
  block: string,
  prop: string,
): RuntimeRelation {
  const relation = scope.model.meta.relations[prop];
  if (
    relation === undefined ||
    (relation.kind !== 'hasMany' && relation.kind !== 'hasManyThrough')
  ) {
    throw new CosmoError({
      reason: 'invalid-query',
      message:
        `cosmo: ${block} needs a list relation, got '${scope.model.key}.${prop}'`,
    });
  }
  return relation;
}

function countLateral(
  ctx: Ctx,
  scope: Scope,
  prop: string,
  arg: unknown,
  at: Path,
  embedded: ReadonlySet<string>,
): { lateral: Fragment; expr: Fragment } {
  const { sql } = ctx;
  const relation = listRelation(scope, '_count', prop);
  const { lateral, alias } = relationLateral(
    ctx,
    scope,
    relation,
    arg === true ? {} : arg as Rec,
    at,
    embedded.has(prop) && sharesEmbedScope(relation),
    () => sql`count(*) as n`,
  );
  return { lateral, expr: sql`${ident(sql, alias)}.n` };
}

/** A `_count.select` entry: `true` or a rows clause, closed like every
 * option object (B319) — `{ wher: … }` counted every row. */
function countEntry(model: RuntimeModel, value: unknown, at: Path): void {
  if (value === true) return;
  if (!plainObject(value)) {
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: ${model.key}: \`${
        showPath(at)
      }\` must be true or { where, withDeleted?, onlyDeleted? }, got ${
        showValue(value)
      } (docs/querying/projection.md)`,
    });
  }
  closedOption(model.key, showPath(at), value as Rec, ROWS_CLAUSE);
}

function buildCount(
  ctx: Ctx,
  scope: Scope,
  arg: unknown,
  at: Path,
  embedded: ReadonlySet<string>,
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
    countEntry(scope.model, value, [...at, 'select', prop]);
    const { lateral, expr } = countLateral(ctx, scope, prop, value, [
      ...at,
      'select',
      prop,
    ], embedded);
    laterals.push(lateral);
    entries.push({ name: prop, alias: `__cnt_${prop}`, expr });
  }
  return { laterals, entries };
}

// ---------------------- relation aggregates (projection) -----------------

const ROWS_CLAUSE = ['where', 'withDeleted', 'onlyDeleted'];

interface AggregateCell {
  /** The pick's position in the query, which orders the result's keys. */
  seq: number;
  block: ColumnAggregate;
  relation: string;
  name: string;
  /** Where the cell's value sits: the lateral's output column. */
  expr: Fragment;
  decode: Decoder | undefined;
}

/** A column's pick: `true`, or a rows clause (`where` and the soft-delete
 * flags) — the `_count` select's filtered entry, per column. A clause with
 * nothing defined is `true`. */
function aggregatePick(
  model: RuntimeModel,
  value: unknown,
  at: Path,
): Rec | undefined {
  if (value === true) return undefined;
  if (!plainObject(value)) {
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: ${model.key}: \`${
        showPath(at)
      }\` must be true or { where?, withDeleted?, onlyDeleted? }, got ${
        showValue(value)
      } (docs/querying/projection.md)`,
    });
  }
  let defined = false;
  for (const [key, entry] of Object.entries(value as Rec)) {
    if (entry === undefined) continue;
    if (!ROWS_CLAUSE.includes(key)) {
      const near = nearestName(key, ROWS_CLAUSE);
      throw new CosmoError({
        reason: 'invalid-query',
        message: `cosmo: ${model.key}: \`${
          showPath(at)
        }\` has no option '${key}'${
          near === undefined ? '' : ` (did you mean '${near}'?)`
        } — an aggregated column takes true or ${ROWS_CLAUSE.join(', ')}`,
      });
    }
    defined = true;
  }
  return defined ? value as Rec : undefined;
}

/** The projected relation aggregates of one level
 * (specs/relation-aggregates.md "Projection"): per relation, every column
 * picked with `true` — across the four blocks — rides one lateral; a column
 * with its own rows clause rides its own. */
function buildAggregates(
  ctx: Ctx,
  scope: Scope,
  aggregates: Selection['aggregates'],
  transport: Transport,
  embedded: ReadonlySet<string>,
): { laterals: Fragment[]; cells: AggregateCell[] } {
  const { sql } = ctx;
  interface Pick {
    seq: number;
    block: ColumnAggregate;
    relation: string;
    name: string;
    at: Path;
  }
  // One group per lateral, in the order the query first names it.
  const groups: { relation: string; rows: Rec; at: Path; picks: Pick[] }[] = [];
  const plain = new Map<string, Pick[]>();
  let picks = 0;
  for (const { block, select, at } of aggregates) {
    for (const [prop, columns] of Object.entries(select)) {
      if (columns === undefined) continue;
      const relationAt = [...at, 'select', prop];
      listRelation(scope, block, prop);
      if (!plainObject(columns)) {
        throw new CosmoError({
          reason: 'invalid-query',
          message: `cosmo: ${scope.model.key}: \`${
            showPath(relationAt)
          }\` takes { <column>: true }, got ${showValue(columns)}`,
        });
      }
      for (const [name, value] of Object.entries(columns as Rec)) {
        if (value === undefined) continue;
        const pick = {
          seq: picks++,
          block,
          relation: prop,
          name,
          at: relationAt,
        };
        const rows = aggregatePick(scope.model, value, [...relationAt, name]);
        if (rows !== undefined) {
          groups.push({
            relation: prop,
            rows,
            at: [...relationAt, name],
            picks: [pick],
          });
          continue;
        }
        let shared = plain.get(prop);
        if (shared === undefined) {
          shared = [];
          plain.set(prop, shared);
          groups.push({
            relation: prop,
            rows: {},
            at: relationAt,
            picks: shared,
          });
        }
        shared.push(pick);
      }
    }
  }
  const laterals: Fragment[] = [];
  const cells: AggregateCell[] = [];
  for (const group of groups) {
    const relation = scope.model.meta.relations[group.relation];
    const values: { pick: Pick; decode: Decoder | undefined }[] = [];
    const { lateral, alias } = relationLateral(
      ctx,
      scope,
      relation,
      group.rows,
      group.at,
      embedded.has(group.relation) && sharesEmbedScope(relation),
      (target) =>
        joinFragments(
          ctx,
          group.picks.map((pick, index) => {
            const value = aggregateValue(
              ctx,
              target,
              pick.block,
              pick.name,
              transport,
              pick.at,
            );
            values.push({ pick, decode: value.decode });
            return sql`${value.expr} as ${sql(`v${index}`)}`;
          }),
          ', ',
        ),
    );
    laterals.push(lateral);
    values.forEach(({ pick, decode }, index) =>
      cells.push({
        seq: pick.seq,
        block: pick.block,
        relation: pick.relation,
        name: pick.name,
        expr: sql`${ident(sql, alias)}.${sql(`v${index}`)}`,
        decode,
      })
    );
  }
  return { laterals, cells: cells.sort((a, b) => a.seq - b.seq) };
}

/** The decode plan (and, on the JSON transport, the nested object) of the
 * projected aggregates: `row._avg.<relation>.<column>`, blocks and
 * relations in the order the query named them. */
function projectAggregates(
  ctx: Ctx,
  projection: Projection,
  cells: AggregateCell[],
  transport: Transport,
): void {
  const { sql } = ctx;
  const blocks = new Map<string, Map<string, AggregateCell[]>>();
  for (const cell of cells) {
    let relations = blocks.get(cell.block);
    if (relations === undefined) {
      relations = new Map();
      blocks.set(cell.block, relations);
    }
    relations.set(cell.relation, [
      ...(relations.get(cell.relation) ?? []),
      cell,
    ]);
  }
  let index = 0;
  for (const [block, relations] of blocks) {
    const plan: Extract<PropPlan, { kind: 'aggregate' }> = {
      kind: 'aggregate',
      relations: [],
    };
    const pairs: Fragment[] = [];
    for (const [relation, group] of relations) {
      const entries = group.map((cell) => ({
        name: cell.name,
        alias: transport === 'native' ? `__agg${index++}` : cell.name,
        decode: cell.decode,
      }));
      plan.relations.push({ name: relation, entries });
      if (transport === 'native') {
        group.forEach((cell, i) =>
          projection.items.push(
            sql`${cell.expr} as ${ident(sql, entries[i].alias)}`,
          )
        );
      } else {
        const columns = group.map((cell) =>
          sql`${constant(cell.name)}::text, ${cell.expr}`
        );
        pairs.push(
          sql`${constant(relation)}::text, ${jsonObject(ctx, columns)}`,
        );
      }
    }
    if (transport !== 'native') {
      projection.items.push(
        sql`${constant(block)}::text, ${jsonObject(ctx, pairs)}`,
      );
    }
    projection.plan.props[block] = plan;
  }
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
/** How deep `include` / `select` may nest relations, and how many relation
 * values one statement may build (B159). Neither was capped: a request that
 * included every relation at every level grew ~2.2× per level, and 14
 * levels (a 2.2 MB request) took 8 s of synchronous compile and 3.3 GB
 * before the statement was refused. Real reads nest a handful of levels and
 * build tens of relation values; request JSON gets a named refusal. */
export const MAX_INCLUDE_DEPTH = 16;
export const MAX_RELATION_VALUES = 1_000;

function relationBudget(ctx: Ctx, parent: Scope, at: Path): void {
  const depth = at.filter((key) => key === 'include' || key === 'select')
    .length;
  if (depth > MAX_INCLUDE_DEPTH) {
    // The path runs from the query's root, so the root model heads it, as
    // every nested refusal's does (B224) — the model where the cap was hit
    // read as the model the query was on (B242).
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: ${ctx.rootModel!}: \`${
        showPath(at)
      }\` nests relations ${depth} levels deep — ${MAX_INCLUDE_DEPTH} is the most one query includes; read deeper rows with a second query (docs/querying/projection.md)`,
    });
  }
  const count = (ctx.aliases.relations ?? 0) + 1;
  ctx.aliases.relations = count;
  if (count > MAX_RELATION_VALUES) {
    throw new CosmoError({
      reason: 'limit',
      message:
        `cosmo: ${parent.model.key}: the query includes more than ${MAX_RELATION_VALUES} relation values — narrow its include / select; a request that includes every relation at every level grows several-fold per level (docs/querying/projection.md)`,
    });
  }
}

function buildRelationValue(
  ctx: Ctx,
  parent: Scope,
  relation: RuntimeRelation,
  arg: unknown,
  at: Path,
): RelationValue {
  const { sql } = ctx;
  relationBudget(ctx, parent, at);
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
        at,
        sql`'__arm', ${constant(discValue)}::text`,
        !seenTargets.has(targetKey),
      );
      seenTargets.add(targetKey);
      laterals.push(...armValue.laterals);
      cases.push(
        sql`when ${disc}::text = ${constant(discValue)} then ${armValue.expr}`,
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
      at,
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
      recordTable(
        ctx.footprint,
        target.schema,
        target.table,
        ctx.neutral,
      );
      if (relation.through !== undefined) {
        const through = modelOf(ctx, relation.through).meta;
        recordTable(
          ctx.footprint,
          through.schema,
          through.table,
          ctx.neutral,
        );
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
  // The embed's `where` names its parent row as `$outer`
  // (specs/column-refs.md "The scope chain"); the parent's FROM is assembled
  // after its projection, so a translated prop read here has its lateral.
  target.outer = parent;
  const core = buildLevelCore(ctx, target, query, 'json', at, from, [joined]);
  const alias = nextAlias(ctx, 'r');
  const order = core.orderAliases.length === 0
    ? sql`sub.j`
    : sql`sub.j order by ${
      joinFragments(
        ctx,
        core.orderAliases.map((entry) =>
          sql`sub.${ident(sql, entry.alias)} ${sql.unsafe(entry.suffix)}`
        ),
        ', ',
      )
    }`;
  return {
    laterals: [
      sql`left join lateral (select coalesce(jsonb_agg(${order}), '[]'::jsonb) as v from (${core.query}) as sub) as ${
        ident(sql, alias)
      } on true`,
    ],
    expr: sql`${ident(sql, alias)}.v`,
    plan: { kind: 'row', alias: '', row: core.plan, many: true },
  };
}

function buildToOneLateral(
  ctx: Ctx,
  parent: Scope,
  relation: RuntimeRelation,
  targetKey: string,
  query: LevelQuery,
  at: Path,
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
  const selection = selectionOf(modelOf(ctx, targetKey), query, at);
  const projection = buildProjection(ctx, target, selection, 'json', query);
  const pairs = extraPair === undefined
    ? projection.items
    : [extraPair, ...projection.items];
  const preds: Fragment[] = [joined];
  const softDelete = visibilityPredicate(ctx, target, query);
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
      } limit 1) as ${ident(sql, alias)} on true`,
    ],
    expr: sql`${ident(sql, alias)}.v`,
    plan: projection.plan,
  };
}

// ---------------------- orderBy ----------------------

export interface OrderItem {
  expr: Fragment;
  dir: 'asc' | 'desc';
  nulls?: 'first' | 'last';
  /** The key is a column of the row itself that holds no NULLs: a keyset
   * compares it with a plain operator (B234). */
  total?: true;
  /** The key as a keyset compares it, where that differs from how it
   * orders: a domain over an enum, cast to the enum (qualify.ts
   * #comparable) — ordered bare, so an index on it still serves the sort. */
  compare?: Fragment;
}

/** Whether an orderBy (at any to-one depth) carries a `$sql` key — cursor
 * pagination cannot read an anchor value for a raw expression
 * (specs/raw-sql.md). The top level is typed away; this catches the nested
 * spelling. */
function hasRawOrder(orderBy: Rec): boolean {
  for (const [key, value] of Object.entries(orderBy)) {
    if (key === '$sql') return true;
    if (
      typeof value === 'object' && value !== null && !Array.isArray(value) &&
      hasRawOrder(value as Rec)
    ) {
      return true;
    }
  }
  return false;
}

export function orderDirOf(value: unknown, at: Path): {
  dir: 'asc' | 'desc';
  nulls?: 'first' | 'last';
} {
  if (value === 'asc' || value === 'desc') return { dir: value };
  const input = (typeof value === 'object' && value !== null ? value : {}) as {
    dir?: unknown;
    nulls?: unknown;
  };
  // A key the shape does not have (`collate`) was dropped in silence, while
  // every other closed key set refuses one (B136).
  for (const key of Object.keys(input)) {
    if (key === 'dir' || key === 'nulls' || input[key as 'dir'] === undefined) {
      continue;
    }
    const near = nearestName(key, ['dir', 'nulls']);
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: \`${showPath(at)}\`: unknown order key '${key}'${
        near === undefined ? '' : ` (did you mean '${near}'?)`
      } — an order object takes dir and nulls`,
    });
  }
  if (input.dir !== 'asc' && input.dir !== 'desc') {
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: \`${
        showPath(at)
      }\` must be 'asc', 'desc' or { dir, nulls }, got ${showValue(value)}`,
    });
  }
  // `nulls` reaches SQL as a bare word, so a wrong one is a syntax error
  // from the database rather than a wrong sort.
  if (
    input.nulls !== undefined && input.nulls !== 'first' &&
    input.nulls !== 'last'
  ) {
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: \`${
        showPath([...at, 'nulls'])
      }\` must be 'first' or 'last', got ${showValue(input.nulls)}`,
    });
  }
  return { dir: input.dir, nulls: input.nulls as 'first' | 'last' | undefined };
}

/** The direction of an order shape that takes no `nulls` (a distance, a
 * rank, a CustomSql with arguments). It reached the statement unchecked, so
 * a missing one was the text `undefined` in the SQL (B136). */
function plainDirOf(value: unknown, at: Path): 'asc' | 'desc' {
  if (value === 'asc' || value === 'desc') return value;
  throw new CosmoError({
    reason: 'invalid-query',
    message: `cosmo: \`${showPath(at)}\` must be 'asc' or 'desc', got ${
      showValue(value)
    }`,
  });
}

/** Refuse ordering or grouping (`what`) by a column Postgres cannot
 * compare. */
export function refuseUnorderable(
  scope: Scope,
  prop: string,
  column: ColumnMeta,
  at: Path,
  what: 'order' | 'group',
): void {
  refuseCodecColumn(
    scope.model.key,
    at,
    column,
    what === 'order' ? 'ordered' : 'grouped',
  );
  if (!unorderable(column)) return;
  const pgType = column.pgType.replace(/\[\]$/, '');
  throw new CosmoError({
    reason: 'invalid-query',
    message: `cosmo: \`${
      showPath(at)
    }\`: cannot ${what} by ${scope.model.key}.${prop} — Postgres has no ${
      what === 'order' ? 'ordering' : 'equality'
    } operator for ${column.pgType}${
      pgType === 'json'
        ? what === 'order'
          ? ' (order by a path into it, `{ path, dir }`, or make the column jsonb)'
          : ' (make the column jsonb)'
        : ''
    }`,
  });
}

/** What a to-many relation's order object takes. */
const RELATION_ORDER_KEYS: ReadonlySet<string> = new Set([
  '_count',
  '_avg',
  '_sum',
  '_min',
  '_max',
]);

export function orderSuffix(item: { dir: string; nulls?: string }): string {
  return item.nulls === undefined
    ? item.dir
    : `${item.dir} nulls ${item.nulls}`;
}

/** Compile one model level's OrderBy object into order items (scalar
 * columns, json paths, geo distance, tsvector rank, CustomSql, relation
 * columns via correlated subqueries, relation `_count`). A `distanceFrom` /
 * `rank` operand may name a column (specs/column-refs.md "Order operands"):
 * of the order key's own row, or — `group` — a grouped row's `by` column
 * or aggregate. */
export function buildOrder(
  ctx: Ctx,
  scope: Scope,
  orderBy: Rec | undefined,
  at: Path,
  group?: GroupRefs,
  /** The scope is a to-one hop's target: its leaves are scalar subqueries
   * that are NULL when the relation has no row, whatever the column. */
  hop = false,
): OrderItem[] {
  if (orderBy === undefined) return [];
  // Prisma's and Drizzle's spelling (B430): its indexes read as columns `0`,
  // `1`, … and the refusal sent the caller to re-run `generate`.
  if (Array.isArray(orderBy)) {
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: ${scope.model.key}: \`${
        showPath(at)
      }\` is one object, not an array — its key order is the sort order: { createdAt: 'desc', id: 'desc' } (docs/querying/projection.md)`,
    });
  }
  const { sql } = ctx;
  /** The column an operand at `operandAt` names, or undefined for a value. */
  const operandRef = (
    operand: unknown,
    operandAt: Path,
    want: string,
  ): Fragment | undefined =>
    refKeyOf(operand) === undefined ? undefined : orderRef(
      ctx,
      group === undefined ? { scope } : { group },
      operand,
      operandAt,
      want,
      scope.model.key,
    );
  const items: OrderItem[] = [];
  for (const [prop, value] of Object.entries(orderBy)) {
    if (value === undefined) continue;
    if (prop === '$sql') {
      // Raw order expressions (specs/raw-sql.md): each builder runs once
      // with the scope's column refs; direction and nulls as on any key.
      const entries = (Array.isArray(value) ? value : [value]) as {
        expr: RawBuilder;
        dir: unknown;
        nulls?: unknown;
        reads?: unknown;
      }[];
      if (entries.length === 0) continue;
      const col = rawColumnRef(ctx, scope);
      for (const entry of entries) {
        const what = `${scope.model.key}.orderBy.$sql`;
        if (typeof entry?.expr !== 'function') {
          throw new CosmoError({
            reason: 'invalid-query',
            message:
              `cosmo: ${what} takes { expr: (col, sql) => sql\`…\`, dir }, got ${
                showValue(entry)
              } (docs/raw-sql.md)`,
          });
        }
        // The tables the expression reads beyond this scope's own
        // (specs/raw-sql.md "Reading other tables").
        if (entry.reads !== undefined) {
          recordReads(
            ctx,
            Array.isArray(entry.reads) ? entry.reads : [entry.reads],
            `${scope.model.key}.orderBy.$sql`,
          );
        }
        // The order object's own message names `{ dir, nulls }`, the column
        // form; a raw order is `{ expr, dir }` (B252).
        if (entry.dir !== 'asc' && entry.dir !== 'desc') {
          throw new CosmoError({
            reason: 'invalid-query',
            message: `cosmo: \`${
              showPath([...at, '$sql', 'dir'])
            }\` must be 'asc' or 'desc' — a raw order is { expr, dir, nulls? }, got ${
              showValue(entry.dir)
            }`,
          });
        }
        const { dir, nulls } = orderDirOf({
          dir: entry.dir,
          nulls: entry.nulls,
        }, [...at, '$sql']);
        items.push({
          expr: sql`(${userFragment(sql, entry.expr(col, sql), what)})`,
          dir,
          nulls,
        });
      }
      continue;
    }
    const relation = scope.model.meta.relations[prop];
    if (relation !== undefined) {
      const many = relation.kind === 'hasMany' ||
        relation.kind === 'hasManyThrough';
      if (many) {
        // A to-many relation has no single row to read a column from: it
        // orders by how many rows it has, or by an aggregate of one column
        // (specs/relation-aggregates.md "orderBy"). Keys are sort keys in
        // object order, and columns in key order within a block.
        const keys = typeof value === 'object' && value !== null
          ? Object.keys(value as Rec).filter((key) =>
            (value as Rec)[key] !== undefined
          )
          : [];
        const blocks = keys.map((key) => [key, (value as Rec)[key]] as const);
        if (
          keys.length === 0 ||
          blocks.some(([key, block]) =>
            !RELATION_ORDER_KEYS.has(key) ||
            (key !== '_count' &&
              (typeof block !== 'object' || block === null ||
                Array.isArray(block)))
          )
        ) {
          throw new CosmoError({
            reason: 'invalid-query',
            message: `cosmo: \`${
              showPath([...at, prop])
            }\` is a to-many relation — order by its size or an aggregate of one column, \`{ ${prop}: { _count: 'asc' } }\` / \`{ ${prop}: { _avg: { <column>: 'desc' } } }\`, got ${
              showValue(value)
            }`,
          });
        }
        for (const [key, block] of blocks) {
          if (key === '_count') {
            const { dir } = orderDirOf(block, [...at, prop, '_count']);
            items.push({
              expr: aggregateRows(
                ctx,
                scope,
                relation,
                {},
                [...at, prop, '_count'],
                () => sql`count(*)`,
              ),
              dir,
            });
            continue;
          }
          for (const [name, entry] of Object.entries(block as Rec)) {
            if (entry === undefined) continue;
            const { dir, nulls } = orderDirOf(entry, [...at, prop, key, name]);
            items.push({
              // Live rows only: an order key has no rows clause.
              expr: aggregateRows(
                ctx,
                scope,
                relation,
                {},
                [...at, prop, key, name],
                (target) =>
                  aggregateOf(
                    ctx,
                    target,
                    key as ColumnAggregate,
                    name,
                    [...at, prop, key],
                  ).expr,
              ),
              dir,
              nulls,
            });
          }
        }
      } else {
        // to-one: recurse into the target's OrderBy; each leaf becomes a
        // correlated scalar subquery. A direction given here would recurse
        // into the string's own indices and report `unknown column <m>.0`.
        if (typeof value !== 'object' || value === null) {
          throw new CosmoError({
            reason: 'invalid-query',
            message: `cosmo: \`${
              showPath([...at, prop])
            }\` is a relation — order by one of its columns, \`{ ${prop}: { <column>: 'asc' } }\`, got ${
              showValue(value)
            }`,
          });
        }
        const { target, from, joined } = relationJoin(
          ctx,
          scope,
          relation,
          relation.target,
        );
        // A soft-deleted target is absent, as it is to a filter
        // (`{ Author: null }`) and to an include: it orders as NULL (B113).
        const softDelete = visibilityPredicate(ctx, target, {});
        const where = softDelete === undefined
          ? joined
          : sql`${joined} and ${softDelete}`;
        for (
          const leaf of buildOrder(
            ctx,
            target,
            value as Rec,
            [...at, prop],
            undefined,
            true,
          )
        ) {
          const i18n = i18nLateral(ctx, target);
          const source = i18n === undefined ? from : sql`${from} ${i18n}`;
          const read = (expr: Fragment) =>
            sql`(select ${expr} from ${source} where ${where} limit 1)`;
          items.push({
            expr: read(leaf.expr),
            dir: leaf.dir,
            nulls: leaf.nulls,
            ...(leaf.compare === undefined
              ? {}
              : { compare: read(leaf.compare) }),
          });
        }
      }
      continue;
    }
    const column = columnOf(scope.model, prop);
    refuseCodecColumn(scope.model.key, [...at, prop], column, 'ordered');
    const family = column.decode;
    if (family === 'geometry' || family === 'geography') {
      const { distanceFrom, dir } = value as {
        distanceFrom: Rec;
        dir: unknown;
      };
      const fromAt = [...at, prop, 'distanceFrom'];
      const ref = operandRef(distanceFrom, fromAt, classOf(column)!);
      if (ref === undefined && !isGeoJson(distanceFrom)) {
        throw new CosmoError({
          reason: 'invalid-query',
          message: `cosmo: ${scope.model.key}: \`${
            showPath(fromAt)
          }\` expects a GeoJSON geometry, { type, coordinates }, got ${
            showValue(distanceFrom)
          }`,
        });
      }
      items.push({
        expr: sql`${colRef(ctx, scope, prop)} ${
          sql.unsafe(extensionOperator(ctx, 'postgis', '<->'))
        } ${ref ?? geoExpr(ctx, column, distanceFrom, fromAt)}`,
        dir: plainDirOf(dir, [...at, prop, 'dir']),
      });
    } else if (family === 'vector') {
      // Distance ordering under the chosen metric
      // (specs/extensible-scalars.md); no nulls placement on this shape.
      const { distanceFrom, dir, metric } = value as {
        distanceFrom: unknown;
        dir: unknown;
        metric?: unknown;
      };
      const fromAt = [...at, prop, 'distanceFrom'];
      items.push({
        expr: vectorDistance(
          ctx,
          column,
          colRef(ctx, scope, prop),
          distanceFrom,
          metric,
          fromAt,
          operandRef(distanceFrom, fromAt, classOf(column)!),
        ),
        dir: plainDirOf(dir, [...at, prop, 'dir']),
      });
    } else if (family === 'tsvector') {
      const { rank, dir } = value as { rank: string; dir: unknown };
      const rankAt = [...at, prop, 'rank'];
      items.push({
        expr: sql`ts_rank(${colRef(ctx, scope, prop)}, ${
          tsQuery(ctx, column, rank, rankAt, operandRef(rank, rankAt, 'string'))
        })`,
        dir: plainDirOf(dir, [...at, prop, 'dir']),
      });
    } else if (
      family === 'json' && typeof value === 'object' && value !== null &&
      typeof (value as Rec).path === 'string'
    ) {
      const { path, dir } = value as { path: string; dir: unknown };
      const segments = path.split('.').slice(1);
      const { dir: dir_, nulls } = orderDirOf(dir, [...at, prop, 'dir']);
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
      const { args, dir } = value as { args: unknown; dir: unknown };
      items.push({
        expr: colRef(ctx, scope, prop, args, [...at, prop, 'args']),
        dir: plainDirOf(dir, [...at, prop, 'dir']),
      });
    } else {
      refuseUnorderable(scope, prop, column, [...at, prop], 'order');
      const { dir, nulls } = orderDirOf(value, [...at, prop]);
      // A NULLS clause on a column that holds no NULLs changes no order,
      // but Postgres matches an index on it: `desc nulls last` over a NOT
      // NULL column read every row and sorted where `desc` reads the index
      // (B240). Kept wherever the value can be NULL regardless of the
      // column — through a to-one hop, a translated column's fallback
      // lateral, a CustomSql expression.
      const total = !hop && !column.nullable && column.custom === undefined &&
        !scope.model.shadowProps.has(prop);
      const expr = colRef(ctx, scope, prop);
      const compare = comparable(ctx, column, expr);
      items.push({
        expr,
        dir,
        ...(total ? { total } : { nulls }),
        ...(compare === expr ? {} : { compare }),
      });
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

/** A pagination knob is a whole number: `positive` ones start at 1
 * (`page`), the rest at 0 (`pageSize`, `skip` — `pageSize: 0` is the empty
 * window an embed spells to read no rows). Postgres judges query *values*
 * (specs/errors.md), but a window is not a value: it decides which rows the
 * caller is shown, and getting it wrong is silent. */
export function wholeNumber(
  value: unknown,
  at: Path,
  positive: boolean,
): number {
  if (
    !Number.isInteger(value) || (value as number) < (positive ? 1 : 0)
  ) {
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: \`${showPath(at)}\` must be a ${
        positive ? 'positive' : 'non-negative'
      } integer, got ${showValue(value)}`,
    });
  }
  return value as number;
}

/** `(page - 1) * pageSize` — the offset parameter is a composite of two
 * query values (specs/statement-cache.md). */
export const offsetOf = (page: unknown, pageSize: unknown): number =>
  (((page as number | undefined) ?? 1) - 1) * (pageSize as number);

/** `offsetOf` as a `params` transform: of the `[page, pageSize]` pair. */
const pageOffset = ([page, pageSize]: readonly unknown[]): number =>
  offsetOf(page, pageSize);

/** The `limit … offset …` tail for a page/pageSize pair at `at`. Whether
 * the offset clause exists follows from page = 1 / pageSize = 0, both of
 * which the numeric shape markers carry. */
export function pageLimits(
  ctx: Ctx,
  page: number | undefined,
  pageSize: number | undefined,
  at: Path,
): Fragment | undefined {
  const { sql } = ctx;
  if (pageSize === undefined) {
    if (page !== undefined) {
      throw new CosmoError({
        reason: 'invalid-query',
        message: 'cosmo: `page` requires `pageSize`',
      });
    }
    return undefined;
  }
  // The top level is checked at intake, where the model and the verb are
  // known; an embed's window reaches the compiler unchecked, and a negative
  // or fractional one used to arrive at the driver as a `2201W`/`2201X` or a
  // silently wrong page (B65).
  wholeNumber(pageSize, [...at, 'pageSize'], false);
  if (page !== undefined) wholeNumber(page, [...at, 'page'], true);
  const limit = param(ctx, [...at, 'pageSize'], pageSize);
  return offsetOf(page, pageSize) === 0
    ? sql`limit ${limit}`
    : sql`limit ${limit} offset ${
      params(
        ctx,
        [[...at, 'page'], [...at, 'pageSize']],
        [page, pageSize],
        pageOffset,
      )
    }`;
}

function limitOffset(
  ctx: Ctx,
  query: LevelQuery,
  at: Path,
): Fragment | undefined {
  if (query.offset === undefined) {
    return pageLimits(ctx, query.page, query.pageSize, at);
  }
  return offsetLimits(ctx, query.offset, query.pageSize, query.page, at);
}

/** The `[limit …] offset …` tail of an arbitrary offset (B254): `pageSize`
 * rows (all of them, when it is absent) after the first `offset`. The
 * clause is there whenever the key is, so no value changes the text. */
function offsetLimits(
  ctx: Ctx,
  offset: number,
  pageSize: number | undefined,
  page: number | undefined,
  at: Path,
): Fragment {
  const { sql } = ctx;
  if (page !== undefined) {
    throw new CosmoError({
      reason: 'invalid-query',
      message: 'cosmo: `offset` cannot be combined with `page`',
    });
  }
  wholeNumber(offset, [...at, 'offset'], false);
  const skip = sql`offset ${param(ctx, [...at, 'offset'], offset)}`;
  if (pageSize === undefined) return skip;
  wholeNumber(pageSize, [...at, 'pageSize'], false);
  return sql`limit ${param(ctx, [...at, 'pageSize'], pageSize)} ${skip}`;
}

/** One level's compiled parts, before they are assembled into a SELECT:
 * shared by the plain level (`buildLevelCore`) and the live window
 * (`buildLiveWindow`). */
interface LevelParts {
  projection: Projection;
  order: OrderItem[];
  preds: Fragment[];
  distinctExprs: Fragment[];
  /** The rows' own FROM: the root (or an embed's join) and the i18n
   * lateral — what `where` and the order read. */
  base: Fragment;
  /** The i18n lateral, when the level reads a translated column. */
  i18n: Fragment | undefined;
}

function levelParts(
  ctx: Ctx,
  scope: Scope,
  query: LevelQuery,
  transport: Transport,
  at: Path,
  baseFrom: Fragment | undefined,
  basePreds: Fragment[],
  extraPredicate: Fragment | undefined,
): LevelParts {
  const selection = selectionOf(scope.model, query, at);
  // The projection (include laterals and nested levels included) shapes rows
  // without deciding which rows this level yields, nor where they sit: fully
  // neutral. The ordering is count-neutral too — it cannot change how many
  // rows there are — but it decides which of them a page holds, so it records
  // into `place` (specs/subscriptions.md "Count reuse", "Keyed refresh").
  // Nested levels run inside the root's region, so the region only widens: a
  // nested order cannot move a root row either.
  const neutral = ctx.neutral;
  ctx.neutral = true;
  const projection = buildProjection(ctx, scope, selection, transport, query);
  ctx.neutral = neutral === true ? true : 'order';
  const order = buildOrder(ctx, scope, query.orderBy, [...at, 'orderBy']);
  ctx.neutral = neutral;
  const preds = [...basePreds];
  const softDelete = visibilityPredicate(ctx, scope, query);
  if (softDelete !== undefined) preds.push(softDelete);
  const where = compileWhere(ctx, scope, query.where, [...at, 'where']);
  if (where !== undefined) preds.push(where);
  if (extraPredicate !== undefined) preds.push(extraPredicate);

  const distinctExprs = (query.distinct ?? []).map((prop, index) => {
    refuseLazy(
      scope.model.key,
      [...at, 'distinct', index],
      columnOf(scope.model, prop),
      'distinct',
    );
    return colRef(ctx, scope, prop);
  });

  // Everything that can reference the i18n lateral has compiled; assemble
  // the FROM clause now.
  const i18n = i18nLateral(ctx, scope);
  const root = baseFrom ?? scopeFrom(ctx, scope);
  return {
    projection,
    order,
    preds,
    distinctExprs,
    base: i18n === undefined ? root : ctx.sql`${root} ${i18n}`,
    i18n,
  };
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
  at: Path,
  baseFrom?: Fragment,
  basePreds: Fragment[] = [],
  extraPredicate?: Fragment,
  root?: RootPage,
): LevelCore {
  const { sql } = ctx;
  const { projection, order, preds, distinctExprs, base, i18n } = levelParts(
    ctx,
    scope,
    query,
    transport,
    at,
    baseFrom,
    basePreds,
    extraPredicate,
  );
  const distinct = query.distinct;
  const from = projection.laterals.length === 0
    ? base
    : sql`${base} ${joinFragments(ctx, projection.laterals, ' ')}`;

  const wherePart = allOf(ctx, preds);
  const limits = root?.tail ?? limitOffset(ctx, query, at);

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
    const walk = root?.walk;
    const orderProjection = [
      ...order.map((item, index) => sql`${item.expr} as ${sql(`__o${index}`)}`),
      ...(walk === undefined ? [] : compareProjection(ctx, order)),
    ];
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
    if (walk !== undefined) outer = sql`${outer} where ${walk.keyset}`;
    if (orderAliases.length > 0) {
      outer = sql`${outer} order by ${
        joinFragments(
          ctx,
          orderAliases.map((entry, index) =>
            sql`d.${ident(sql, entry.alias)} ${
              sql.unsafe(
                walk === undefined
                  ? entry.suffix
                  : orderSuffix(walk.order[index]),
              )
            }`
          ),
          ', ',
        )
      }`;
    }
    if (limits !== undefined) outer = sql`${outer} ${limits}`;
    return { query: outer, plan: projection.plan, orderAliases, scope };
  }

  // Laterals only: the i18n fallback joins the window's own rows too (a
  // `where` or an order may read it), so window first would not save it.
  if (
    root?.window === true && transport === 'native' && limits !== undefined &&
    projection.laterals.length > 0
  ) {
    return {
      query: windowFirst(ctx, scope, projection, order, base, wherePart, {
        limits,
        i18n,
      }),
      plan: projection.plan,
      orderAliases,
      scope,
    };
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

/** How an awaited read's root level is bounded (B282). `tail` is the limit
 * clause when the caller owns it (`findOne`'s `limit 1`, a cursor's take);
 * otherwise the level's own `page` / `pageSize` / `offset` give it.
 * `window` allows the window-first shape — not under `lock`, whose
 * `for update of <root>` must name the table, not a subquery. */
export interface RootPage {
  tail?: Fragment;
  window: boolean;
  /** A cursor over a `distinct` read (B398). */
  walk?: DistinctWalk;
}

/** A cursor walk over a `distinct` read (B398): the `distinct on` picks each
 * group's row in the caller's own order over the whole filtered set, and the
 * keyset and the walk's direction apply to the deduplicated rows — so a page
 * is a window of the plain `distinct` read. Applied inside, as before, each
 * page re-picked a representative among the rows past the anchor: a walk
 * repeated groups and never ended, and a backward page showed each group's
 * last row. */
export interface DistinctWalk {
  /** The keyset, over the outer layer's order aliases (`distinctRefs`). */
  keyset: Fragment;
  /** The walk's order items (flipped when it runs backwards). */
  order: OrderItem[];
}

/** The deduplicated layer's order keys, as a keyset compares them: `__k<i>`
 * where an item compares otherwise than it orders, else `__o<i>`. */
function distinctRefs(ctx: Ctx, order: OrderItem[], from = 'd'): Fragment[] {
  const { sql } = ctx;
  return order.map((item, index) =>
    sql`${ident(sql, from)}.${
      ident(sql, `${item.compare === undefined ? '__o' : '__k'}${index}`)
    }`
  );
}

/** The `__k<i>` projections `distinctRefs` reads: each order item that
 * compares otherwise than it orders, in its compared form. */
function compareProjection(ctx: Ctx, order: OrderItem[]): Fragment[] {
  const { sql } = ctx;
  return order.flatMap((item, index) =>
    item.compare === undefined
      ? []
      : [sql`${item.compare} as ${ident(sql, `__k${index}`)}`]
  );
}

/** A bounded root level with laterals, window first (B282, B233's live
 * shape for the awaited read): the page is chosen over the bare rows —
 * `<root>.*` and the order keys, filtered, ordered and limited — and the
 * projection (include laterals, `_count`, relation aggregates) runs over
 * those rows alone, under the root's own alias, so
 * every column reference compiled against the scope reads the window's row.
 * Built the other way round, Postgres runs each lateral for every matching
 * row and the limit throws all but a page away whenever the order is not
 * index-provided: 53 ms against 1.85 ms for a 20-row page of 2,000. */
function windowFirst(
  ctx: Ctx,
  scope: Scope,
  projection: Projection,
  order: OrderItem[],
  base: Fragment,
  where: Fragment | undefined,
  bounds: { limits: Fragment; i18n: Fragment | undefined },
): Fragment {
  const { sql } = ctx;
  const root = ident(sql, scope.alias);
  const aliases = order.map((_, index) => ident(sql, `__o${index}`));
  const sorted = (items: Fragment[]) =>
    joinFragments(
      ctx,
      items.map((expr, index) =>
        sql`${expr} ${sql.unsafe(orderSuffix(order[index]))}`
      ),
      ', ',
    );
  let window = sql`select ${
    joinFragments(
      ctx,
      [
        // Only `$raw` windows first, and its LazyBytes descriptors look
        // xmin up by key (`lazyExpr`): its source rows have none.
        sql`${root}.*`,
        ...order.map((item, index) => sql`${item.expr} as ${aliases[index]}`),
      ],
      ', ',
    )
  } from ${base}`;
  if (where !== undefined) window = sql`${window} where ${where}`;
  if (order.length > 0) {
    window = sql`${window} order by ${sorted(order.map((item) => item.expr))}`;
  }
  window = sql`${window} ${bounds.limits}`;
  // A lateral is there for a projected relation: the list is never empty.
  const page = sql`select ${joinFragments(ctx, projection.items, ', ')} from ${
    joinFragments(
      ctx,
      [
        sql`(${window}) as ${root}`,
        ...(bounds.i18n === undefined ? [] : [bounds.i18n]),
        ...projection.laterals,
      ],
      ' ',
    )
  }`;
  return order.length === 0
    ? page
    : sql`${page} order by ${
      sorted(aliases.map((alias) => sql`${root}.${alias}`))
    }`;
}

// ---------------------- row locking (specs/row-locking.md) ----------------

const LOCK_MODES = new Set(['update', 'no key update', 'share', 'key share']);

/** The locking clause of a read — `for <mode> of <root alias>` plus the
 * wait policy — or undefined without `lock`. Only the root is named:
 * includes are `left join lateral` subqueries, the nullable side of an
 * outer join, which Postgres refuses to lock. Every part is shape, not
 * value: the text changes with the knob, so the statement cache keys on
 * it. The guards are for untyped callers — the type layer confines the
 * knob to a transaction's clients and never-blocks `distinct` beside it. */
export function lockClause(
  ctx: Ctx,
  scope: Scope,
  query: Rec,
): Fragment | undefined {
  const lock = query.lock;
  if (lock === undefined) return undefined;
  const { sql } = ctx;
  const knob = (typeof lock === 'string' ? { mode: lock } : lock) as Rec;
  const mode = knob.mode;
  if (typeof mode !== 'string' || !LOCK_MODES.has(mode)) {
    throw new CosmoError({
      reason: 'invalid-query',
      message:
        'cosmo: `lock` mode must be one of update, no key update, share, key share',
    });
  }
  if (((query.distinct as unknown[] | undefined) ?? []).length > 0) {
    throw new CosmoError({
      reason: 'invalid-query',
      message:
        'cosmo: `lock` cannot be combined with `distinct` — Postgres does not allow FOR UPDATE with DISTINCT',
    });
  }
  const clause = sql`for ${sql.unsafe(mode)} of ${ident(sql, scope.alias)}`;
  return sql`${clause}${lockWait(ctx, knob)}`;
}

/** ` skip locked` / ` nowait` / nothing — shared by the read clause and the
 * bulk verbs' claim (specs/row-locking.md). */
export function lockWait(ctx: Ctx, knob: Rec): Fragment {
  const { sql } = ctx;
  if (knob.skipLocked === true && knob.nowait === true) {
    throw new CosmoError({
      reason: 'invalid-query',
      message: 'cosmo: `lock` takes `skipLocked` or `nowait`, not both',
    });
  }
  if (knob.skipLocked === true) return sql` skip locked`;
  if (knob.nowait === true) return sql` nowait`;
  return sql``;
}

// ---------------------- top-level reads ----------------------

export interface CompiledRead {
  statement: Fragment;
  plan: RowPlan;
  /** Cursor mode with negative take fetches reversed; rows flip back after
   * decode (specs/pagination.md). */
  reversed: boolean;
  /** `$raw`'s: the alias the source is wrapped under, which Postgres names
   * a column the source does not yield on (B183). */
  source?: string;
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
  const core = buildLevelCore(
    ctx,
    scope,
    query as LevelQuery,
    'native',
    [],
    undefined,
    [],
    undefined,
    { window: query.lock === undefined },
  );
  const lock = lockClause(ctx, scope, query);
  return {
    statement: lock === undefined ? core.query : ctx.sql`${core.query} ${lock}`,
    plan: core.plan,
    reversed: false,
  };
}

/** A raw row source (specs/raw-sql.md): the caller's fragment is the root
 * FROM (`(…) as "t0"`) — only the root; includes, through tables and i18n
 * laterals read their real tables. The soft-delete predicate is skipped: the
 * source is the row set. Never cached (the source is not part of the query
 * object) and never live. */
export function compileRaw(
  ctx: Ctx,
  model: RuntimeModel,
  source: Fragment,
  query: Rec,
): CompiledRead {
  if (query.lock !== undefined) {
    throw new CosmoError({
      reason: 'invalid-query',
      message:
        'cosmo: `lock` is not available on $raw — the source is a subquery with no root row to lock (docs/transactions/row-locks.md)',
    });
  }
  const scope = newScope(ctx, model);
  // The source's rows carry no xmin: a LazyBytes descriptor looks it up.
  scope.source = true;
  const from = ctx.sql`(${source}) as ${ident(ctx.sql, scope.alias)}`;
  const core = buildLevelCore(
    ctx,
    scope,
    { ...(query as LevelQuery), withDeleted: true },
    'native',
    [],
    from,
    [],
    undefined,
    { window: true },
  );
  return {
    statement: core.query,
    plan: core.plan,
    reversed: false,
    source: scope.alias,
  };
}

export function compileFindOne(
  ctx: Ctx,
  model: RuntimeModel,
  query: Rec,
): CompiledRead {
  const scope = newScope(ctx, model);
  const level: LevelQuery = { ...(query as LevelQuery) };
  const core = buildLevelCore(
    ctx,
    scope,
    level,
    'native',
    [],
    undefined,
    [],
    undefined,
    { tail: ctx.sql`limit 1`, window: query.lock === undefined },
  );
  const lock = lockClause(ctx, scope, query);
  const statement = core.query;
  return {
    statement: lock === undefined ? statement : ctx.sql`${statement} ${lock}`,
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
  return anchorQuery(ctx, model, cursor, (anchor) => {
    const item = buildOrder(ctx, anchor, orderBy, ['orderBy'])[index];
    return item.compare ?? item.expr;
  });
}

/** Whether the cursor's anchor row exists (B397): a keyset whose order is
 * all NOT NULL columns of the row is NULL against a missing anchor, but the
 * NULL-aware terms (`is not distinct from`, a nulls placement) are true
 * against one — a nullable key, a `_count`, a to-one hop, a relation
 * aggregate — and the page resumed mid-order where the spec promises none. */
function anchorExists(ctx: Ctx, model: RuntimeModel, cursor: Rec): Fragment {
  return ctx.sql`exists ${anchorQuery(ctx, model, cursor, () => ctx.sql`1`)}`;
}

/** `(select <selected> from <the anchor row> limit 1)`: the cursor's row,
 * read in a scope of its own, under the tenant's scope. */
function anchorQuery(
  ctx: Ctx,
  model: RuntimeModel,
  cursor: Rec,
  select: (anchor: Scope) => Fragment,
): Fragment {
  const { sql } = ctx;
  const anchor = newScope(ctx, model);
  const selected = select(anchor);
  const preds = Object.entries(cursor).map(([prop, value]) =>
    compileFieldCondition(ctx, anchor, prop, value, ['cursor', prop], {
      refused: 'a cursor names its anchor row by value',
    })
  );
  // Another tenant's row is no anchor: missing, so the page is empty
  // (specs/tenant-scopes.md "Edge cases").
  const tenant = tenantPredicate(ctx, anchor);
  if (tenant !== undefined) preds.push(tenant);
  const i18n = i18nLateral(ctx, anchor);
  const source = i18n === undefined
    ? scopeFrom(ctx, anchor)
    : sql`${scopeFrom(ctx, anchor)} ${i18n}`;
  return sql`(select ${selected} from ${source} where ${
    joinFragments(ctx, preds, ' and ')
  } limit 1)`;
}

/** Keyset predicate anchored at the cursor row (inclusive; `skip` walks
 * past it). The order ends in the primary key (`totalOrder`), so exactly
 * one row is equal to the anchor on every key. A missing anchor row means
 * no rows, Prisma's semantics: the keyset is conjoined with the anchor's
 * existence (B397). `negated` is the rows the keyset excludes — before the
 * anchor — and is empty without one too.
 *
 * Over keys that hold no NULLs and share one direction it is a row
 * comparison, `(a, id) >= (<anchor a>, <anchor id>)`, which a btree index
 * on those columns serves as an index condition. Otherwise it is the OR
 * over "equal on every prior key, strictly beyond on this one" plus the
 * anchor row itself, led by a sargable `a >= <anchor a>` when the first
 * key holds no NULLs. The disjunction alone — the only form before B234 —
 * no index condition can use: every page walked the order from the start
 * and filtered out every row before the cursor. */
function buildKeyset(
  ctx: Ctx,
  model: RuntimeModel,
  scope: Scope,
  cursor: CursorInput,
  effectiveOrder: Rec,
  negated = false,
  refs?: Fragment[],
): Fragment {
  const { sql } = ctx;
  const keyset = keysetTerms(ctx, model, scope, cursor, effectiveOrder, refs);
  // A value cursor is its own anchor: there is no row to be missing.
  if (cursor.values !== undefined) {
    return negated ? sql`not ${keyset}` : keyset;
  }
  // After the keyset, so its index condition leads; uncorrelated, the
  // server runs it once, as a gate on the whole scan.
  const exists = anchorExists(ctx, model, cursor.cursor);
  return negated
    ? sql`(not ${keyset} and ${exists})`
    : sql`(${keyset} and ${exists})`;
}

/** The keyset's comparisons; `refs`, when given, are the keys as an outer
 * layer projects them (a `distinct` walk, B398), in place of the scope's
 * own expressions. */
function keysetTerms(
  ctx: Ctx,
  model: RuntimeModel,
  scope: Scope,
  cursor: CursorInput,
  effectiveOrder: Rec,
  refs: Fragment[] | undefined,
): Fragment {
  const { sql } = ctx;
  // Compared, not ordered: each key as its comparison reads it.
  const items = buildOrder(ctx, scope, effectiveOrder, ['orderBy']).map((
    item,
    index,
  ) =>
    refs !== undefined
      ? { ...item, expr: refs[index] }
      : item.compare === undefined
      ? item
      : { ...item, expr: item.compare }
  );
  // A value cursor (B275) is its own anchor, and excludes it: `after` is
  // strictly beyond the values. A row cursor reads them off its row and
  // includes it (`skip: 1` steps past).
  const values = cursor.values;
  const anchorExprs = values === undefined
    ? items.map((_, index) =>
      cursorAnchorExpr(ctx, model, cursor.cursor, effectiveOrder, index)
    )
    : Object.keys(effectiveOrder).map((prop) =>
      columnValue(ctx, model, prop, values[prop], ['cursor', 'after', prop])
    );
  const exclusive = values !== undefined;
  const [lead] = items;
  const inclusive = sql.unsafe(lead.dir === 'asc' ? '>=' : '<=');
  if (items.every((item) => item.total && item.dir === lead.dir)) {
    const compare = exclusive
      ? sql.unsafe(lead.dir === 'asc' ? '>' : '<')
      : inclusive;
    if (items.length === 1) {
      return sql`${lead.expr} ${compare} ${anchorExprs[0]}`;
    }
    return sql`(${
      joinFragments(ctx, items.map((item) => item.expr), ', ')
    }) ${compare} (${joinFragments(ctx, anchorExprs, ', ')})`;
  }
  const equal = (index: number) =>
    items[index].total
      ? sql`${items[index].expr} = ${anchorExprs[index]}`
      : sql`${items[index].expr} is not distinct from ${anchorExprs[index]}`;
  const branches: Fragment[] = [];
  for (let index = 0; index < items.length; index++) {
    const parts: Fragment[] = [];
    for (let prior = 0; prior < index; prior++) parts.push(equal(prior));
    parts.push(afterAnchor(ctx, items[index], anchorExprs[index]));
    branches.push(sql`(${joinFragments(ctx, parts, ' and ')})`);
  }
  if (!exclusive) {
    branches.push(
      sql`(${
        joinFragments(ctx, items.map((_, index) => equal(index)), ' and ')
      })`,
    );
  }
  const disjunction = sql`(${joinFragments(ctx, branches, ' or ')})`;
  return lead.total
    ? sql`(${lead.expr} ${inclusive} ${anchorExprs[0]} and ${disjunction})`
    : disjunction;
}

/** The direction an order ends in: the tiebreaker the primary key joins it
 * with (`totalOrder`). Sharing it keeps an all-column order one row
 * comparison and one index scan direction. */
function lastDirection(value: unknown): 'asc' | 'desc' {
  if (value === 'desc') return 'desc';
  if (typeof value !== 'object' || value === null) return 'asc';
  const input = value as Rec;
  if (input.dir === 'asc' || input.dir === 'desc') return input.dir;
  // An empty one (`{ author: {} }`) ends in nothing: `asc`, above.
  return lastDirection(
    Object.values(input).filter((entry) => entry !== undefined).at(-1),
  );
}

/** A cursor walk's order: the caller's keys, then every primary-key column
 * the caller did not order by, in the last key's direction (B234). The
 * cursor names the anchor by its key, but the keyset compares on the
 * order: over an order with ties the anchor's equals sorted in any order,
 * and `cursor: endCursor, skip: 1` restarted inside them — a walk over 20
 * rows in four values of `k` visited 90 rows in 30 pages and never ended. */
function totalOrder(model: RuntimeModel, orderBy: Rec): Rec {
  const order: Rec = {};
  for (const [prop, value] of Object.entries(orderBy)) {
    if (value !== undefined) order[prop] = value;
  }
  const dir = lastDirection(order);
  for (const prop of model.meta.primaryKey) {
    if (order[prop] === undefined) order[prop] = dir;
  }
  return order;
}

/** `offset` for a cursor page's `skip`. The keyset is inclusive, so a
 * visible anchor row is the page's first row and `skip: 1` steps past it.
 * An anchor the query cannot see (soft-deleted, or failing `where`) is not
 * in the page, so it takes no part of the skip: `skip: n` offsets `n - 1`
 * there (B112). Stateless paging hands back the last page's end row; when
 * that row is deleted or edited out of the filter in between, `skip: 1`
 * used to drop the next live row. `skip` is at least 1 here. */
function cursorOffset(
  ctx: Ctx,
  model: RuntimeModel,
  query: Rec,
  cursor: Rec,
  skip: number,
): Fragment {
  const { sql } = ctx;
  const anchor = newScope(ctx, model);
  const preds = Object.entries(cursor).map(([prop, value]) =>
    compileFieldCondition(ctx, anchor, prop, value, ['cursor', prop], {
      refused: 'a cursor names its anchor row by value',
    })
  );
  const softDelete = visibilityPredicate(ctx, anchor, query);
  if (softDelete !== undefined) preds.push(softDelete);
  const where = compileWhere(
    ctx,
    anchor,
    query.where as Rec | undefined,
    ['where'],
  );
  if (where !== undefined) preds.push(where);
  const i18n = i18nLateral(ctx, anchor);
  const from = i18n === undefined
    ? scopeFrom(ctx, anchor)
    : sql`${scopeFrom(ctx, anchor)} ${i18n}`;
  return sql`(${
    param(ctx, ['skip'], skip)
  } - (not exists(select 1 from ${from} where ${
    joinFragments(ctx, preds, ' and ')
  }))::int)`;
}

/** Cursor pagination needs row identity for the keyset anchor
 * (specs/metadata.md edge cases — PK-less models reject it loudly). */
function requireCursorPk(model: RuntimeModel): void {
  if (model.meta.primaryKey.length === 0) {
    throw new CosmoError({
      reason: 'invalid-query',
      message:
        `cosmo: model '${model.key}' has no primary key — cursor pagination needs row identity (docs/querying/pagination.md)`,
    });
  }
}

interface CursorInput {
  take: number;
  skip: number;
  cursor: Rec;
  orderBy: Rec;
  /** A value cursor's anchor (B275): `cursor.after`, one value per key of
   * `orderBy` (the caller's keys and the primary key). */
  values?: Rec;
}

/** `{ after: { … } }`: a cursor anchored on values, not on a row. A primary
 * key named `after` takes a plain value, never an object. */
function isValueCursor(cursor: Rec): boolean {
  const keys = Object.keys(cursor);
  const after = cursor.after;
  return keys.length === 1 && keys[0] === 'after' &&
    typeof after === 'object' && after !== null && !Array.isArray(after) &&
    !(after instanceof Date) && !(after instanceof Uint8Array);
}

/** A value cursor's own checks (B275, specs/pagination.md "Value
 * cursors"): one value for every key of the walk's order — the caller's
 * keys and then the primary key — over the model's own columns, and no
 * `skip`, since there is no anchor row to step past. */
function valueCursorInput(
  model: RuntimeModel,
  values: Rec,
  orderBy: Rec,
  skip: number,
): void {
  const at = `cosmo: ${model.key}.findMany: `;
  if (skip !== 0) {
    throw new CosmoError({
      reason: 'invalid-query',
      message:
        `${at}\`cursor.after\` takes no \`skip\` — the walk starts strictly after the values, with no anchor row to step past (docs/querying/pagination.md)`,
    });
  }
  const keys = Object.keys(orderBy);
  for (const prop of keys) {
    const column = model.meta.columns[prop];
    const order = orderBy[prop];
    const plain = order === 'asc' || order === 'desc' ||
      (typeof order === 'object' && order !== null &&
        Object.keys(order).every((key) => key === 'dir' || key === 'nulls'));
    if (column === undefined || column.custom !== undefined || !plain) {
      throw new CosmoError({
        reason: 'invalid-query',
        message:
          `${at}\`cursor.after\` needs an order over the model's own columns — \`orderBy.${prop}\` is not one; anchor on a row with \`cursor: { <primary key> }\` (docs/querying/pagination.md)`,
      });
    }
  }
  const given = Object.keys(values);
  if (
    given.length !== keys.length || !keys.every((key) => given.includes(key))
  ) {
    throw new CosmoError({
      reason: 'invalid-query',
      message:
        `${at}\`cursor.after\` takes a value for every key of the order and the primary key (${
          keys.join(', ')
        }), got ${given.length === 0 ? 'nothing' : given.join(', ')}`,
    });
  }
  for (const prop of keys) {
    if (values[prop] === undefined) {
      undefinedFilter(undefined, model.key, ['cursor', 'after', prop]);
    }
    if (values[prop] === null && !model.meta.columns[prop].nullable) {
      throw new CosmoError({
        reason: 'invalid-query',
        message:
          `${at}\`cursor.after.${prop}\` is null, which ${prop} never is`,
      });
    }
  }
}

/** The cursor form's own inputs, read once for both the plain and the live
 * walk (B67). specs/pagination.md decides all three: `orderBy` is "required
 * in cursor mode" because "without a stable order a cursor silently
 * skips/repeats rows", the cursor is "exactly the primary key", and its
 * values are "plain (`{ id: 42 }`), not operator objects".
 *
 * The silent half is the third: a cursor naming a non-key column compiled a
 * perfectly good anchor subquery — `(select "t1"."id" … where "t1"."name" =
 * $1 limit 1)` — and paged from an arbitrary row of that name. */
function cursorInput(model: RuntimeModel, query: Rec): CursorInput {
  requireCursorPk(model);
  const at = `cosmo: ${model.key}.findMany: `;
  const take = query.take;
  if (take === 0 || !Number.isInteger(take)) {
    throw new CosmoError({
      reason: 'invalid-query',
      message: 'cosmo: cursor `take` must be a non-zero integer',
    });
  }
  const skip = query.skip === undefined
    ? 0
    : wholeNumber(query.skip, ['skip'], false);
  const cursor = query.cursor;
  if (
    typeof cursor !== 'object' || cursor === null || Array.isArray(cursor)
  ) {
    throw new CosmoError({
      reason: 'invalid-query',
      message: `${at}\`cursor\` must be an object, got ${showValue(cursor)}`,
    });
  }
  const valued = isValueCursor(cursor as Rec);
  const keys = Object.keys(cursor);
  for (const key of keys) {
    if ((cursor as Rec)[key] === undefined) {
      undefinedFilter(undefined, model.key, ['cursor', key]);
    }
  }
  const pk = model.meta.primaryKey;
  if (valued) return valueCursor(model, query, take as number, skip);
  if (
    keys.length !== pk.length || !pk.every((prop) => keys.includes(prop))
  ) {
    throw new CosmoError({
      reason: 'invalid-query',
      message: `${at}\`cursor\` must be exactly the primary key (${
        pk.join(', ')
      }), got ${
        keys.length === 0 ? 'nothing' : keys.join(', ')
      } — extra conditions belong in \`where\` (docs/querying/pagination.md)`,
    });
  }
  for (const prop of pk) {
    const value = (cursor as Rec)[prop];
    if (
      value === null ||
      (typeof value === 'object' && !(value instanceof Date) &&
        !(value instanceof Uint8Array))
    ) {
      throw new CosmoError({
        reason: 'invalid-query',
        message:
          `${at}\`cursor.${prop}\` must be a plain primary-key value, got ${
            showValue(value)
          } (docs/querying/pagination.md)`,
      });
    }
  }
  return {
    take: take as number,
    skip,
    cursor: cursor as Rec,
    orderBy: cursorOrder(model, query),
  };
}

/** The value-cursor half of `cursorInput`. */
function valueCursor(
  model: RuntimeModel,
  query: Rec,
  take: number,
  skip: number,
): CursorInput {
  const cursor = query.cursor as { after: Rec };
  const orderBy = cursorOrder(model, query);
  valueCursorInput(model, cursor.after, orderBy, skip);
  return { take, skip, cursor, orderBy, values: cursor.after };
}

/** A cursor walk's order, checked: required, real columns, then made
 * total (`totalOrder`). */
function cursorOrder(model: RuntimeModel, query: Rec): Rec {
  const at = `cosmo: ${model.key}.findMany: `;
  const orderBy = query.orderBy;
  if (
    typeof orderBy !== 'object' || orderBy === null ||
    Object.values(orderBy).every((value) => value === undefined)
  ) {
    throw new CosmoError({
      reason: 'invalid-query',
      message: `${at}cursor pagination needs a non-empty \`orderBy\`, got ${
        showValue(orderBy)
      } — without a stable order a cursor silently skips or repeats rows (docs/querying/pagination.md)`,
    });
  }
  if (hasRawOrder(orderBy as Rec)) {
    throw new CosmoError({
      reason: 'invalid-query',
      message:
        'cosmo: cursor pagination cannot order by a $sql expression — the keyset needs real columns (docs/raw-sql.md)',
    });
  }
  return totalOrder(model, orderBy as Rec);
}

function compileCursorFind(
  ctx: Ctx,
  model: RuntimeModel,
  query: Rec,
): CompiledRead {
  const { sql } = ctx;
  const input = cursorInput(model, query);
  const { take, skip, cursor, orderBy } = input;
  const reversed = take < 0;

  const scope = newScope(ctx, model);
  // In reverse mode every direction flips for the walk; rows are flipped
  // back after decode.
  const effectiveOrder: Rec = {};
  for (const [prop, value] of Object.entries(orderBy)) {
    effectiveOrder[prop] = reversed ? flipOrderValue(value) : value;
  }
  const distinct = query.distinct as string[] | undefined;
  const walk = distinctWalk(ctx, model, scope, input, effectiveOrder, distinct);
  const keyset = walk === undefined
    ? buildKeyset(ctx, model, scope, input, effectiveOrder)
    : undefined;

  const level: LevelQuery = {
    select: query.select as Rec | undefined,
    omit: query.omit as Rec | undefined,
    include: query.include as Rec | undefined,
    where: query.where as Rec | undefined,
    // A distinct walk picks its rows in the caller's order (B398).
    orderBy: walk === undefined ? effectiveOrder : orderBy,
    distinct,
    withDeleted: query.withDeleted,
    onlyDeleted: query.onlyDeleted,
  };
  const limit = param(ctx, ['take'], take, { transform: absOf });
  const tail = skip === 0
    ? sql`limit ${limit}`
    : sql`limit ${limit} offset ${
      cursorOffset(ctx, model, query, cursor, skip)
    }`;
  const core = buildLevelCore(
    ctx,
    scope,
    level,
    'native',
    [],
    undefined,
    [],
    keyset,
    { tail, window: query.lock === undefined, walk },
  );
  const lock = lockClause(ctx, scope, query);
  const statement = lock === undefined
    ? core.query
    : sql`${core.query} ${lock}`;
  return { statement, plan: core.plan, reversed };
}

/** The walk of a cursor over a `distinct` read (B398), or undefined for a
 * read without one. */
function distinctWalk(
  ctx: Ctx,
  model: RuntimeModel,
  scope: Scope,
  input: CursorInput,
  effectiveOrder: Rec,
  distinct: string[] | undefined,
  negated = false,
  from = 'd',
): DistinctWalk | undefined {
  if (distinct === undefined || distinct.length === 0) return undefined;
  const order = buildOrder(ctx, scope, effectiveOrder, ['orderBy']);
  return {
    keyset: buildKeyset(
      ctx,
      model,
      scope,
      input,
      effectiveOrder,
      negated,
      distinctRefs(ctx, order, from),
    ),
    order,
  };
}

const absOf = (take: unknown) => Math.abs(take as number);
/** |take| + 1: the window plus the peek row (live cursor surfaces). */
const fetchOf = (take: unknown) => Math.abs(take as number) + 1;

/** "sorts strictly after the anchor" for one order key, null-aware: a bare
 * `>` is NULL (false) whenever either side is NULL, which would strand the
 * walk at the first NULL sort key. Postgres defaults: NULLS LAST for asc,
 * NULLS FIRST for desc. A key that holds no NULLs takes the bare operator. */
function afterAnchor(
  ctx: Ctx,
  item: OrderItem,
  anchor: Fragment,
): Fragment {
  const { sql } = ctx;
  const strict = item.dir === 'asc'
    ? sql`${item.expr} > ${anchor}`
    : sql`${item.expr} < ${anchor}`;
  if (item.total) return strict;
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
  const softDelete = visibilityPredicate(ctx, scope, query);
  if (softDelete !== undefined) preds.push(softDelete);
  const where = compileWhere(ctx, scope, query.where as Rec | undefined, [
    'where',
  ]);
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

/** The page slice's bound parameters: `limit` always, `offset` only when
 * the caller decided the clause exists (a shape decision the callers make
 * from the numeric values). */
export interface LiveLimit {
  limit: Fragment;
  offset?: Fragment;
}

/** The live groupBy's statement: a page slice of the groups plus their
 * count, both over the grouped CTE `q` (row object `j` + projected order
 * keys; a group total needs every group anyway — the row surfaces window
 * first, `buildLiveWindow`). jsonb_agg re-asserts the order — one row out,
 * always. */
export function liveListStatement(
  ctx: Ctx,
  core: Pick<LevelCore, 'query' | 'orderAliases'>,
  limit: LiveLimit | undefined,
  extras: Fragment[] = [],
): Fragment {
  const { sql } = ctx;
  const order = core.orderAliases.length === 0 ? undefined : {
    slice: joinFragments(
      ctx,
      core.orderAliases.map((entry) =>
        sql`${ident(sql, entry.alias)} ${sql.unsafe(entry.suffix)}`
      ),
      ', ',
    ),
    agg: joinFragments(
      ctx,
      core.orderAliases.map((entry) =>
        sql`p.${ident(sql, entry.alias)} ${sql.unsafe(entry.suffix)}`
      ),
      ', ',
    ),
  };
  let slice = order === undefined
    ? sql`select * from q`
    : sql`select * from q order by ${order.slice}`;
  if (limit !== undefined) {
    slice = limit.offset === undefined
      ? sql`${slice} limit ${limit.limit}`
      : sql`${slice} limit ${limit.limit} offset ${limit.offset}`;
  }
  const agg = order === undefined
    ? sql`jsonb_agg(p.j)`
    : sql`jsonb_agg(p.j order by ${order.agg})`;
  const items = [
    sql`coalesce((select ${agg} from (${slice}) as p), '[]'::jsonb) as data`,
    ...extras,
    snapshotColumn(ctx),
  ];
  return sql`with q as (${core.query}) select ${
    joinFragments(ctx, items, ', ')
  }`;
}

/** A live row level (B233): the window is chosen over the bare rows and
 * JSON is built for the window alone. The shape before — every matching
 * row projected into a CTE that the page slice and the count both read —
 * made Postgres materialize the CTE, so a live feed over 1M posts built
 * JSON (includes and all) for every post before taking 20: 9.2 s a
 * refresh against 0.06 ms awaited, and a live KNN lost its HNSW order.
 *
 * The window reads `<root>.*` plus the order keys, ordered and limited
 * where the root's indexes can serve it; the projection runs over the
 * window under the root's own alias, so every column reference, lateral
 * and CustomSql expression compiled against the scope reads the window's
 * row. `count` and `any` read the bare `where`, never the projection. */
interface LiveWindow {
  /** The page as one jsonb array, in order (`'[]'` when empty). */
  data: Fragment;
  /** The total the page is out of: `count(*)` over the bare rows. */
  count: Fragment;
  /** Whether any row matches, page or not. */
  any: Fragment;
  plan: RowPlan;
}

function buildLiveWindow(
  ctx: Ctx,
  scope: Scope,
  query: LevelQuery,
  limit: LiveLimit | undefined,
  extraPredicate?: Fragment,
  walk?: DistinctWalk,
): LiveWindow {
  const { sql } = ctx;
  const { projection, order, preds, distinctExprs, base, i18n } = levelParts(
    ctx,
    scope,
    query,
    'json',
    [],
    undefined,
    [],
    extraPredicate,
  );
  const where = allOf(ctx, preds);
  const rows = where === undefined ? base : sql`${base} where ${where}`;
  const root = ident(sql, scope.alias);
  const aliases = order.map((_, index) => ident(sql, `__o${index}`));
  const keys = [
    sql`${root}.*`,
    // A LazyBytes descriptor names the row's xmin, which `*` omits.
    ...(scope.xmin === true ? [sql`${root}.xmin`] : []),
    ...order.map((item, index) => sql`${item.expr} as ${aliases[index]}`),
    ...(walk === undefined ? [] : compareProjection(ctx, order)),
  ];
  // A distinct walk picks its rows in the caller's order and pages them in
  // the walk's (B398).
  const sorted = (items: Fragment[], by = order) =>
    joinFragments(
      ctx,
      items.map((expr, index) =>
        sql`${expr} ${sql.unsafe(orderSuffix(by[index]))}`
      ),
      ', ',
    );
  const walked = walk?.order ?? order;
  const bounded = (select: Fragment) => {
    if (limit === undefined) return select;
    return limit.offset === undefined
      ? sql`${select} limit ${limit.limit}`
      : sql`${select} limit ${limit.limit} offset ${limit.offset}`;
  };
  let window: Fragment;
  let count: Fragment;
  let any = sql`exists(select 1 from ${rows})`;
  if (distinctExprs.length > 0) {
    // DISTINCT ON keeps one row per group by the order, and the window is
    // then taken in the order alone (buildLevelCore's two layers).
    const on = joinFragments(ctx, distinctExprs, ', ');
    const inner = sql`select distinct on (${on}) ${
      joinFragments(ctx, keys, ', ')
    } from ${rows} order by ${
      joinFragments(
        ctx,
        [on, ...(order.length === 0 ? [] : [sorted(order.map((i) => i.expr))])],
        ', ',
      )
    }`;
    const deduplicated = walk === undefined
      ? sql`select * from (${inner}) as d`
      : sql`select * from (${inner}) as d where ${walk.keyset}`;
    if (walk !== undefined) any = sql`exists(${deduplicated})`;
    const outer = order.length === 0
      ? deduplicated
      : sql`${deduplicated} order by ${
        sorted(aliases.map((alias) => sql`d.${alias}`), walked)
      }`;
    window = bounded(outer);
    count =
      sql`(select count(*) from (select distinct on (${on}) 1 from ${rows}) as c)`;
  } else {
    const select = sql`select ${joinFragments(ctx, keys, ', ')} from ${rows}`;
    window = bounded(
      order.length === 0
        ? select
        : sql`${select} order by ${sorted(order.map((item) => item.expr))}`,
    );
    count = sql`(select count(*) from ${rows})`;
  }
  const page = sql`select ${
    joinFragments(
      ctx,
      [
        sql`${jsonObject(ctx, projection.items)} as j`,
        ...aliases.map((alias) => sql`${root}.${alias} as ${alias}`),
      ],
      ', ',
    )
  } from ${
    joinFragments(
      ctx,
      [
        sql`(${window}) as ${root}`,
        ...(i18n === undefined ? [] : [i18n]),
        ...projection.laterals,
      ],
      ' ',
    )
  }`;
  const agg = order.length === 0
    ? sql`jsonb_agg(p.j)`
    : sql`jsonb_agg(p.j order by ${
      sorted(aliases.map((alias) => sql`p.${alias}`), walked)
    })`;
  return {
    data: sql`coalesce((select ${agg} from (${page}) as p), '[]'::jsonb)`,
    count,
    any,
    plan: projection.plan,
  };
}

/** A live row statement: the window's page, the surface's extras, and the
 * snapshot — one row out, always. */
function liveWindowStatement(
  ctx: Ctx,
  window: LiveWindow,
  extras: Fragment[],
): Fragment {
  const { sql } = ctx;
  return sql`select ${
    joinFragments(
      ctx,
      [sql`${window.data} as data`, ...extras, snapshotColumn(ctx)],
      ', ',
    )
  }`;
}

/** The snapshot every live statement reports (specs/subscriptions.md
 * "Redundant marks"): the MVCC snapshot the statement ran under, so the
 * engine can tell which replicated transactions its result already
 * reflects. `pg_current_snapshot()` is stable within the statement. */
export function snapshotColumn(ctx: Ctx): Fragment {
  return ctx.sql`pg_current_snapshot()::text as __snap`;
}

const countDecoder: Decoder = (value) => Number(value);
/** pageSize + 1: the page plus the row that says another page exists. */
const peekOf = (pageSize: unknown) => (pageSize as number) + 1;

/** The live-list page slice bounds for a top-level page/pageSize pair (the
 * live wrapper's counterpart of `pageLimits`). */
export function pageLimit(
  ctx: Ctx,
  page: number | undefined,
  pageSize: number | undefined,
  peek = false,
): LiveLimit | undefined {
  if (pageSize === undefined) return undefined;
  const limit =
    (peek
      ? param(ctx, ['pageSize'], pageSize, { transform: peekOf })
      : param(ctx, ['pageSize'], pageSize)) as unknown as Fragment;
  if (offsetOf(page, pageSize) === 0) return { limit };
  return {
    limit,
    offset: params(
      ctx,
      [['page'], ['pageSize']],
      [page, pageSize],
      pageOffset,
    ) as unknown as Fragment,
  };
}

/** `pageLimit` for an arbitrary offset (B254): `limit all` without a
 * `pageSize`. Intake checked both numbers. */
function offsetLimit(
  ctx: Ctx,
  offset: number,
  pageSize: number | undefined,
  peek: boolean,
): LiveLimit {
  const { sql } = ctx;
  const limit = pageSize === undefined
    ? sql`all`
    : peek
    ? param(ctx, ['pageSize'], pageSize, { transform: peekOf })
    : param(ctx, ['pageSize'], pageSize);
  return {
    limit: limit as unknown as Fragment,
    offset: param(ctx, ['offset'], offset) as unknown as Fragment,
  };
}

export interface CompiledLiveList {
  statement: Fragment;
  /** Wrapper plan — decodes the one result row to
   * `{ data: Rec[]; count: number }`. */
  plan: RowPlan;
  /** The row level's plan (the `data` entries) — membership extraction
   * walks it over the raw jsonb rows. */
  level: RowPlan;
}

/** Live offset findMany (the reactive PaginatedResult): the page and the
 * total ride ONE statement — an out-of-range page still reports the count,
 * which reads the bare `where` (`buildLiveWindow`). `count: false` is the
 * count-reuse variant (specs/subscriptions.md "Count reuse"): the page
 * alone, when the marks behind the refresh prove the total unchanged; its
 * plan has no `count` prop. `peek` is the uncounted surface's
 * (`subscribe: { count: false }`, B233): no total ever, and one row beyond
 * the page so `hasNext` needs none. */
export function compileLiveList(
  ctx: Ctx,
  model: RuntimeModel,
  query: Rec,
  count = true,
  peek = false,
): CompiledLiveList {
  const scope = newScope(ctx, model);
  const level: LevelQuery = { ...(query as LevelQuery) };
  const { page, pageSize, offset } = level;
  delete level.page;
  delete level.pageSize;
  delete level.offset;
  if (pageSize === undefined && page !== undefined) {
    throw new CosmoError({
      reason: 'invalid-query',
      message: 'cosmo: `page` requires `pageSize`',
    });
  }
  // The primary key rides every live list row (specs/subscriptions.md
  // "Delta emissions"): a delta names a departed row by its key, so the key
  // cannot depend on the caller's projection. Injected props are stripped
  // with the plan's internals after resolvers ran, exactly as the cursor
  // surface has always done.
  const injected = injectPk(model, level);
  const limit = offset === undefined
    ? pageLimit(ctx, page, pageSize, peek)
    : offsetLimit(ctx, offset, pageSize, peek);
  const window = buildLiveWindow(ctx, scope, level, limit);
  window.plan.internals.push(...injected);
  const statement = liveWindowStatement(
    ctx,
    window,
    count ? [ctx.sql`${window.count} as n`] : [],
  );
  const props: RowPlan['props'] = {
    data: { kind: 'row', alias: 'data', row: window.plan, many: true },
  };
  if (count) props.count = { kind: 'value', alias: 'n', decode: countDecoder };
  return {
    statement,
    plan: { props, customs: [], internals: [] },
    level: window.plan,
  };
}

/** Live findOne: the same one-row wrapper as the live list (`data` holds
 * the row, or is empty) so a miss still reports the statement's snapshot;
 * `limit 1` over the ordered set. Decodes to `{ data: Rec[] }`. */
export function compileLiveOne(
  ctx: Ctx,
  model: RuntimeModel,
  query: Rec,
): CompiledLiveList {
  const scope = newScope(ctx, model);
  const level: LevelQuery = { ...(query as LevelQuery) };
  // The key rides the row whatever the caller selected, as on the live list:
  // a keyed refresh addresses the row by it (specs/subscriptions.md "Keyed
  // refresh").
  const injected = injectPk(model, level);
  const window = buildLiveWindow(ctx, scope, level, { limit: ctx.sql`1` });
  window.plan.internals.push(...injected);
  return {
    statement: liveWindowStatement(ctx, window, []),
    plan: {
      props: {
        data: { kind: 'row', alias: 'data', row: window.plan, many: true },
      },
      customs: [],
      internals: [],
    },
    level: window.plan,
  };
}

/** Live count: the plain count statement plus the snapshot column. */
export function compileLiveCount(
  ctx: Ctx,
  model: RuntimeModel,
  query: Rec,
): Fragment {
  const { sql } = ctx;
  return sql`with q as (${compileCount(ctx, model, query)}) select q.n, ${
    snapshotColumn(ctx)
  } from q`;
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
  const input = cursorInput(model, query);
  const { take, skip, cursor, orderBy } = input;
  const reversed = take < 0;
  const scope = newScope(ctx, model);
  const effectiveOrder: Rec = {};
  for (const [prop, value] of Object.entries(orderBy)) {
    effectiveOrder[prop] = reversed ? flipOrderValue(value) : value;
  }
  const distinct = query.distinct as string[] | undefined;
  const walk = distinctWalk(ctx, model, scope, input, effectiveOrder, distinct);
  const keyset = walk === undefined
    ? buildKeyset(ctx, model, scope, input, effectiveOrder)
    : undefined;

  const level: LevelQuery = {
    select: query.select as Rec | undefined,
    omit: query.omit as Rec | undefined,
    include: query.include as Rec | undefined,
    where: query.where as Rec | undefined,
    orderBy: walk === undefined ? effectiveOrder : orderBy,
    distinct,
    withDeleted: query.withDeleted,
    onlyDeleted: query.onlyDeleted,
  };
  const injected = injectPk(model, level);
  const fetch = Math.abs(take);
  const limit: LiveLimit = {
    limit: param(ctx, ['take'], take, {
      transform: fetchOf,
    }) as unknown as Fragment,
  };
  if (skip !== 0) {
    limit.offset = cursorOffset(ctx, model, query, cursor, skip);
  }
  const window = buildLiveWindow(ctx, scope, level, limit, keyset, walk);
  window.plan.internals.push(...injected);

  // "Rows strictly before the anchor": everything the (inclusive) forward
  // keyset excludes. With a missing anchor row both are empty — no window
  // rows, no `outside` rows: the null-cursor state (specs/pagination.md
  // edge cases).
  const probeScope = newScope(ctx, model);
  const probePreds: Fragment[] = [];
  const probeSoftDelete = visibilityPredicate(ctx, probeScope, query);
  if (probeSoftDelete !== undefined) probePreds.push(probeSoftDelete);
  const probeWhere = compileWhere(
    ctx,
    probeScope,
    query.where as Rec | undefined,
    ['where'],
  );
  if (probeWhere !== undefined) probePreds.push(probeWhere);
  // Over a distinct read, the rows before the anchor are the deduplicated
  // ones (B398): a group whose first row lies past the anchor has no row
  // before it, whatever its other rows.
  const probeWalk = distinctWalk(
    ctx,
    model,
    probeScope,
    input,
    effectiveOrder,
    distinct,
    true,
  );
  const probeOrder = probeWalk === undefined
    ? []
    : buildOrder(ctx, probeScope, orderBy, ['orderBy']);
  // Before the i18n lateral is assembled: a translated key reads it.
  const on = probeWalk === undefined ? undefined : joinFragments(
    ctx,
    distinct!.map((prop) => colRef(ctx, probeScope, prop)),
    ', ',
  );
  if (probeWalk === undefined) {
    probePreds.push(
      buildKeyset(ctx, model, probeScope, input, effectiveOrder, true),
    );
  }
  const probeI18n = i18nLateral(ctx, probeScope);
  const probeFrom = probeI18n === undefined
    ? scopeFrom(ctx, probeScope)
    : sql`${scopeFrom(ctx, probeScope)} ${probeI18n}`;
  const probeWhereSql = allOf(ctx, probePreds);
  let probe: Fragment;
  if (probeWalk === undefined) {
    probe = sql`exists(select 1 from ${probeFrom} where ${probeWhereSql!})`;
  } else {
    const keys = joinFragments(
      ctx,
      [
        ...probeOrder.map((item, index) =>
          sql`${item.expr} as ${ident(sql, `__o${index}`)}`
        ),
        ...compareProjection(ctx, probeOrder),
      ],
      ', ',
    );
    const ordered = joinFragments(
      ctx,
      [
        on!,
        ...probeOrder.map((item) =>
          sql`${item.expr} ${sql.unsafe(orderSuffix(item))}`
        ),
      ],
      ', ',
    );
    const where = probeWhereSql === undefined
      ? sql``
      : sql` where ${probeWhereSql}`;
    probe =
      sql`exists(select 1 from (select distinct on (${on!}) ${keys} from ${probeFrom}${where} order by ${ordered}) as d where ${probeWalk.keyset})`;
  }

  const statement = liveWindowStatement(ctx, window, [
    sql`${window.any} as qne`,
    sql`${probe} as outside`,
  ]);
  return {
    statement,
    plan: {
      props: {
        data: { kind: 'row', alias: 'data', row: window.plan, many: true },
        qne: { kind: 'value', alias: 'qne', decode: undefined },
        outside: { kind: 'value', alias: 'outside', decode: undefined },
      },
      customs: [],
      internals: [],
    },
    level: window.plan,
    reversed,
    fetch,
  };
}
