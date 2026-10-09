// Shared compile machinery: scopes (one per table reference), column
// references (routing translated props to the i18n lateral and CustomSql
// props to their configured expressions), soft-delete predicates, and the
// relation join geometry. SQL is built exclusively from the driver's
// tagged-template fragments (specs/query-compilation.md runtime notes).
import type { Fragment, Sql } from 'postgres';
import type { ColumnMeta } from '../types/metadata.ts';
import type { Arm, RuntimeRelation } from './arms.ts';
import {
  type Footprint,
  recordAllColumns,
  recordColumn,
  recordScope,
  recordTable,
} from './footprint.ts';
import type { Region } from './footprint.ts';
import { CosmoError } from './errors.ts';
import { columnOf, type RuntimeModel, type RuntimeSchema } from './schema.ts';
import { ident, nearestName } from './names.ts';
import { filterCast } from './qualify.ts';

// Re-exported: every closed key set on the query surface imports it from
// here; it lives in a leaf module so `schema.ts#columnOf` can use it too.
export { nearestName } from './names.ts';

export interface Ctx {
  sql: Sql;
  schema: RuntimeSchema;
  /** Client-level default language (specs/i18n.md LangConfig). */
  defaultLang: string | undefined;
  /** The query's resolved language — top-level only, inherited by nested
   * reads. undefined on untranslated queries. */
  lang: string | undefined;
  /** Whether `lang` came from the query (`query.lang`) rather than the
   * client default — a query lang is a cacheable *value* at `['lang']`, a
   * default is a per-client constant (specs/statement-cache.md). */
  langFromQuery?: boolean;
  /** Statement-cache recording state (specs/statement-cache.md): set on a
   * cache miss, so every `param` site yields a Placeholder and records its
   * extraction path instead of embedding the value. Unset ⇒ values embed
   * directly (cache off, or unit compiles). */
  rec?: Recording;
  /** Report a required translated column that decoded null — its row has
   * no translation row (B339): once per model, through the client's
   * `onWarning`. Unset in unit compiles. */
  missingTranslation?: (model: string, prop: string) => void;
  /** Monotonic alias source; deterministic per query shape, so SQL text is
   * stable and prepared statements cache. The same per-statement object
   * carries the compile's running budgets (B159): query values bound so
   * far, and relation values built. */
  aliases: { count: number; params?: number; relations?: number };
  /** The model the compile started from — its first scope's (B224): what a
   * root-relative path in a message is relative to. */
  rootModel?: string;
  /** Live-query footprint (specs/subscriptions.md): when set, tableRef and
   * colRef record every table and column the compile touches. Ordinary
   * (non-subscription) compiles leave it unset. */
  footprint?: Footprint;
  /** Which footprint region the compile is recording into
   * (footprint.ts#Region): `true` for reads that shape rows without deciding
   * which exist or where they sit (projection, include laterals, aggregate
   * arguments), `'order'` for the ORDER BY — count-neutral, but it decides
   * which rows land on a page (specs/subscriptions.md "Count reuse",
   * "Keyed refresh"). Unset ⇒ every read decides rows, the conservative
   * default. */
  neutral?: Region;
  /** Mutation compiles under the self-write fast path
   * (specs/subscription-selfwrite.md): which written tables get image
   * columns, and the per-table row cap. Unset ⇒ mutation SQL is the plain
   * M3 shape. */
  selfWrite?: { watched(schema: string, table: string): boolean; cap: number };
  /** Live compiles with dynamic membership on
   * (specs/subscription-membership.md): every include hop's join keys ride
   * the projection as internal props and the row plans carry where to find
   * them (`RowPlan.membership`). */
  membership?: boolean;
  /** Post-mutation table sources (the mutation read-back,
   * specs/query-compilation.md "Writes"): data-modifying CTEs are invisible
   * to same-statement table reads, so every table the chain wrote is
   * re-routed to a snapshot ∪ CTE-delta subquery, keyed `schema.table`. */
  tableOverrides?: Map<string, Fragment>;
  /** How many `NOT`s enclose the predicate compiling now (`underNot`): a
   * rewrite that is equivalent only in two-valued logic — FALSE where the
   * plain predicate is NULL — holds outside every negation alone (B235). */
  negated?: number;
  /** Which client compiles (specs/tenant-scopes.md): a tenant scope's
   * column and value, `'unscoped'`, or — unset — the root client, which
   * refuses every tenant-scoped model a statement reaches. Read off the
   * query's reserved `$scope` member (execute.ts#ctxFor), so the scope is
   * part of the statement cache's shape and its value a parameter. */
  tenant?: TenantScope | 'unscoped';
}

/** A tenant scope as the compiler binds it: the tenant property (the
 * `$scope` member's key) and its value. */
export interface TenantScope {
  prop: string;
  value: unknown;
}

export interface Scope {
  model: RuntimeModel;
  alias: string;
  /** Set when the model is translated; `used` flips when a shadow-resident
   * column is referenced, which is what makes the lateral join appear. */
  i18n?: { alias: string; used: boolean };
  /** The rows a column reference may start from beside this one
   * (specs/column-refs.md "The scope chain"): `outer` is the row one level
   * out — the row enclosing a relation filter, or the parent of an include's
   * or a `_count` select's `where`; `root` is the row the enclosing `where`
   * filters at its top level, set below that top only. */
  outer?: Scope;
  root?: Scope;
  /** How a shadow-resident prop reads where the scope has no lateral to
   * join — a write's own row (specs/column-refs.md "Writes"): the UPDATE's
   * row reads a correlated pick of the shadow table (`shadowRead`), the
   * shadow upsert's source row the translated values its `sel` resolved. */
  shadow?: (prop: string) => Fragment;
  /** The level reads a `LazyBytes` descriptor (specs/lazy-bytes.md), which
   * names the row's `xmin`: a shape that reads the level's rows through a
   * subquery (`<root>.*` carries no system column) carries it too. */
  xmin?: true;
  /** The scope reads a `$raw` source's rows, which carry no `xmin`. */
  source?: true;
}

// ---------------------- values and shape (specs/statement-cache.md) --------

/** Where a value lives in the query object: object keys and array indices
 * from the root the cache keys on. */
export type Path = readonly (string | number)[];

/** A shape marker: the equivalence class of a value with respect to SQL
 * text, appended to the value's default marker in the shape key. Named so
 * repeated registrations of the same decision dedupe. */
export interface Marker {
  readonly name: string;
  of(value: unknown): string;
}

/** One recorded value site: read `paths` from the query (one path, or
 * several for a composite such as `offset = (page - 1) * pageSize`), apply
 * `transform`, and that is the parameter. `value` is what this compile
 * produced, for the miss-time extraction self-check. */
export class Placeholder {
  readonly paths: readonly Path[];
  /** Of the one value at `paths[0]`, or — `many` — of the array of the
   * values at every path (one argument: a spread of a 100,000-row batch's
   * column overflows the engine's argument limit, B245). */
  readonly transform: ((value: unknown) => unknown) | undefined;
  readonly many: boolean;
  readonly value: unknown;

  constructor(
    paths: readonly Path[],
    transform: ((value: unknown) => unknown) | undefined,
    many: boolean,
    value: unknown,
  ) {
    this.paths = paths;
    this.transform = transform;
    this.many = many;
    this.value = value;
  }
}

/** The trie of value paths a compile touched, with the markers registered
 * on each. The shape key masks exactly these subtrees. */
export interface ValueNode {
  children: Map<string | number, ValueNode>;
  /** Present ⇒ this node is a value; the markers refine its class. */
  markers?: Map<string, Marker>;
}

export interface Recording {
  values: ValueNode;
  /** The compile reached a CustomSql expression: user-built fragments have
   * no shape contract, so the result must not be cached. */
  bypass: boolean;
  /** > 0 while compiling client-constant input (a Custom dep's relation
   * query): values embed as constants, nothing is recorded. */
  constantDepth: number;
  /** Nodes in `values` — most of what a cache entry holds (B158). */
  nodes: number;
}

export function newRecording(): Recording {
  return {
    values: { children: new Map() },
    bypass: false,
    constantDepth: 0,
    nodes: 0,
  };
}

function valueNode(rec: Recording, path: Path): ValueNode {
  let node = rec.values;
  for (const step of path) {
    let child = node.children.get(step);
    if (child === undefined) {
      child = { children: new Map() };
      node.children.set(step, child);
      rec.nodes++;
    }
    node = child;
  }
  node.markers ??= new Map();
  return node;
}

export interface ParamOptions {
  /** Pure function of the value producing the parameter (array literal,
   * LIKE escaping, `sql.json`, …). */
  transform?: (value: unknown) => unknown;
}

/** Register a shape marker on a query path — for a bound value that also
 * steers text beyond its default marker (today: the lang decisions). */
export function mark(ctx: Ctx, path: Path, marker: Marker): void {
  const rec = ctx.rec;
  if (rec === undefined || rec.constantDepth > 0) return;
  valueNode(rec, path).markers!.set(marker.name, marker);
}

/** The one way a query value reaches a fragment (specs/statement-cache.md
 * "Values and shape"). Outside recording it returns the (transformed)
 * value for the driver to bind; in recording mode it returns a Placeholder
 * the renderer numbers, and records `path` as a value of the shape. Typed
 * `never` so it slots into any template position. */
export function param(
  ctx: Ctx,
  path: Path,
  value: unknown,
  options?: ParamOptions,
): never {
  const transform = options?.transform;
  const rec = ctx.rec;
  countParam(ctx);
  if (rec === undefined || rec.constantDepth > 0) {
    return (transform === undefined ? value : transform(value)) as never;
  }
  valueNode(rec, path);
  return new Placeholder(
    [path],
    transform,
    false,
    transform === undefined ? value : transform(value),
  ) as never;
}

/** The most bind parameters one statement carries: the protocol counts
 * them in an int16 (65,535), and the driver refuses 65,534 and up
 * (`MAX_PARAMETERS_EXCEEDED`). */
export const PARAM_CEILING = 65_533;

/** Count one query value toward the statement's parameters, refusing past
 * the protocol's limit while compiling (B159). The driver refused the same
 * statement only once it was built: a 300,000-entry `OR` took 2 s of
 * synchronous compile, and a deep include 8 s and 3.3 GB, before the
 * refusal. */
function countParam(ctx: Ctx): void {
  const count = (ctx.aliases.params ?? 0) + 1;
  ctx.aliases.params = count;
  if (count <= PARAM_CEILING) return;
  throw new CosmoError({
    reason: 'limit',
    message:
      `cosmo: the statement binds more than 65,533 values, the Postgres protocol's limit — a long \`OR\` of equalities is one \`{ in: [...] }\`, which binds any number of values as one array (refused while compiling)`,
  });
}

/** A parameter computed from several query values (each recorded as a
 * value of the shape). */
export function params(
  ctx: Ctx,
  paths: readonly Path[],
  values: readonly unknown[],
  transform: (values: readonly unknown[]) => unknown,
): never {
  const rec = ctx.rec;
  countParam(ctx);
  if (rec === undefined || rec.constantDepth > 0) {
    return transform(values) as never;
  }
  for (const path of paths) valueNode(rec, path);
  return new Placeholder(
    paths,
    transform as (value: unknown) => unknown,
    true,
    transform(values),
  ) as never;
}

/** A parameter that is a function of the shape (or of client config), not
 * of any query value: metadata literals, internal aliases, caps. Purely a
 * declaration for the raw-interpolation gate (tests/unit/param_gate_test);
 * the renderer stores it in the cache entry as a constant. */
export function constant(value: unknown): never {
  return value as never;
}

/** Compile `body` over client-constant input (a Custom column's dep
 * relation query — specs/custom-columns.md): its values embed as constants
 * and register nothing, since they are not in the query object. */
export function asConstant<T>(ctx: Ctx, body: () => T): T {
  const rec = ctx.rec;
  if (rec === undefined) return body();
  rec.constantDepth++;
  try {
    return body();
  } finally {
    rec.constantDepth--;
  }
}

/** The resolved lang as a parameter: a query value at `['lang']` when the
 * query supplied it, a client constant otherwise. Callers ensure a lang is
 * resolved (`requireLang`, or an `undefined` check). */
export function langParam(ctx: Ctx, options?: ParamOptions): never {
  if (ctx.langFromQuery === true) {
    return param(ctx, ['lang'], ctx.lang, options);
  }
  const transform = options?.transform;
  return (transform === undefined ? ctx.lang : transform(ctx.lang)) as never;
}

/** Register a marker on `['lang']` when the lang is a query value. */
export function markLang(ctx: Ctx, marker: Marker): void {
  if (ctx.langFromQuery === true) mark(ctx, ['lang'], marker);
}

export function nextAlias(ctx: Ctx, prefix: string): string {
  return `${prefix}${ctx.aliases.count++}`;
}

export function modelOf(ctx: Ctx, key: string): RuntimeModel {
  return ctx.schema.models[key];
}

/** `countScope: false` compiles a reference that shares its predicate with
 * one already counted — a polymorphic hop's second arm onto the same target
 * model (the hop's membership conjunct unions the arms, so the table still
 * plays one role — specs/subscription-membership.md). */
export function newScope(
  ctx: Ctx,
  model: RuntimeModel,
  countScope = true,
): Scope {
  ctx.rootModel ??= model.key;
  if (ctx.footprint !== undefined && countScope) {
    recordScope(
      ctx.footprint,
      model.meta.schema,
      model.meta.table,
      ctx.neutral,
    );
    // A plain view publishes nothing: its base tables are what a live query
    // on it watches, whole — any write to one marks it (B257).
    for (const base of model.meta.reads ?? []) {
      recordScope(ctx.footprint, base.schema, base.table, ctx.neutral);
      recordAllColumns(ctx.footprint, base.schema, base.table, ctx.neutral);
    }
  }
  tenantOf(ctx, model);
  const scope: Scope = { model, alias: nextAlias(ctx, 't') };
  if (model.meta.i18n !== undefined) {
    scope.i18n = { alias: `${scope.alias}_i18n`, used: false };
  }
  return scope;
}

export function tableRef(ctx: Ctx, schema: string, table: string): Fragment {
  if (ctx.footprint !== undefined) {
    recordTable(ctx.footprint, schema, table, ctx.neutral);
  }
  const override = ctx.tableOverrides?.get(`${schema}.${table}`);
  if (override !== undefined) return ctx.sql`(${override})`;
  return ctx.sql`${ident(ctx.sql, schema)}.${ident(ctx.sql, table)}`;
}

/** `"schema"."table" as "alias"` for a scope's own model. */
export function scopeFrom(ctx: Ctx, scope: Scope): Fragment {
  const { sql } = ctx;
  return sql`${
    tableRef(ctx, scope.model.meta.schema, scope.model.meta.table)
  } as ${ident(sql, scope.alias)}`;
}

/** The tables a user-built fragment reads beyond its scope's own, named by
 * model key — `reads` on a CustomSql expression or on a `$sql` entry. Each
 * is one more scope reading every column: a write there marks the query,
 * and equality narrowing on that table is off, since the fragment reads rows
 * no indexed conjunct filtered (specs/raw-sql.md "Reading other tables").
 * Without it the footprint cannot see past the fragment, and a live query
 * or a cached read over it would never hear of those writes. */
export function recordReads(
  ctx: Ctx,
  reads: readonly unknown[],
  where: string,
): void {
  for (const key of reads) {
    if (typeof key !== 'string' || !Object.hasOwn(ctx.schema.models, key)) {
      throw new CosmoError({
        reason: 'invalid-query',
        message: `cosmo: ${where}: \`reads\` names ${
          showValue(key)
        }, which is not a model (docs/raw-sql.md)`,
      });
    }
    if (ctx.footprint === undefined) continue;
    const meta = ctx.schema.models[key].meta;
    recordScope(ctx.footprint, meta.schema, meta.table, ctx.neutral);
    recordAllColumns(ctx.footprint, meta.schema, meta.table, ctx.neutral);
  }
}

const JSON_TEXT: ParamOptions = { transform: (value) => JSON.stringify(value) };

/** A value the shape key files as `{·}` (cache.ts#markerOf): not null, not
 * an array, a date or bytes — so the JSON transform is one decision per
 * shape. */
function isPlainObject(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value) &&
    !(value instanceof Date) && !(value instanceof Uint8Array);
}

/** The args a CustomSql expression is handed. A user-built fragment has no
 * shape contract by default, so the statement cache must not keep the
 * compile (specs/statement-cache.md) — the args reach the text as raw
 * values the cache cannot re-bind. A `pure` expression promises its text
 * depends on which args are present, never on their values: each arg is
 * handed over as a parameter recorded at its path in the query, so a hit
 * binds the next call's values (B96). A plain-object arg (a GeoJSON point,
 * a filter document) is bound as its JSON text: the driver would send it as
 * `[object Object]`, and a pure builder cannot stringify a parameter it
 * only interpolates. An args value that is not a plain object has no
 * per-key paths, and bypasses as before. */
function expressionArgs(
  ctx: Ctx,
  pure: boolean,
  args: unknown,
  argsAt: Path | undefined,
): unknown {
  if (!pure) {
    if (ctx.rec !== undefined) ctx.rec.bypass = true;
    return args;
  }
  if (args === undefined) return undefined;
  if (
    argsAt === undefined || typeof args !== 'object' || args === null ||
    Array.isArray(args)
  ) {
    if (ctx.rec !== undefined) ctx.rec.bypass = true;
    return args;
  }
  const bound: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    bound[key] = value === undefined ? undefined : param(
      ctx,
      [...argsAt, key],
      value,
      isPlainObject(value) ? JSON_TEXT : undefined,
    );
  }
  return bound;
}

/** Reference one column. Shadow-resident props resolve through the scope's
 * i18n lateral (and mark it used); CustomSql props interpolate the
 * configured expression with the use site's args
 * (specs/custom-columns.md). */
export function colRef(
  ctx: Ctx,
  scope: Scope,
  prop: string,
  args?: unknown,
  argsAt?: Path,
): Fragment {
  const column = columnOf(scope.model, prop);
  const meta = scope.model.meta;
  if (column.custom === 'sql') {
    // The expression is raw SQL over the model's table — the read set is
    // unknowable, so level-2 narrowing is off for this table.
    if (ctx.footprint !== undefined) {
      recordAllColumns(
        ctx.footprint,
        meta.schema,
        meta.table,
        ctx.neutral,
      );
    }
    const expression = ctx.schema.custom[scope.model.key]!
      .expressions![prop];
    if (expression.reads !== undefined) {
      recordReads(ctx, expression.reads, `${scope.model.key}.${prop}`);
    }
    // `col` is `$sql`'s helper over the same scope: a qualified reference
    // is what lets the fragment name its own row inside a subquery. The
    // read set is already every column (above).
    const bound = expressionArgs(ctx, expression.pure === true, args, argsAt);
    try {
      // Parenthesised (B341): a cast or operator after the expression
      // bound to its last operand — `a + b * c::text`.
      return ctx.sql`(${
        userFragment(
          ctx.sql,
          expression.sql(
            ctx.sql,
            bound,
            (column: string) => colRef(ctx, scope, column),
          ),
          `CustomSql column ${scope.model.key}.${prop}`,
        )
      })`;
    } catch (error) {
      if (args !== undefined || error instanceof CosmoError) throw error;
      // A column declared with arguments, read where none can be passed
      // (a groupBy's `by`): the builder dereferenced `undefined` and the
      // caller saw a bare TypeError from their own code (B136).
      throw new CosmoError({
        reason: 'invalid-query',
        message:
          `cosmo: CustomSql column ${scope.model.key}.${prop} failed to build without arguments (${
            (error as Error).message
          }) — a column that takes arguments needs them at its key, \`{ args, … }\`, and a groupBy's \`by\` has nowhere to pass them`,
        cause: error,
      });
    }
  }
  if (column.custom === 'app') {
    throw new CosmoError({
      reason: 'invalid-query',
      message:
        `cosmo: Custom column ${scope.model.key}.${prop} resolves in the application — it cannot appear in SQL`,
    });
  }
  if (scope.model.shadowProps.has(prop)) {
    if (scope.shadow !== undefined) return scope.shadow(prop);
    const i18n = meta.i18n!;
    if (!scope.i18n!.used && ctx.footprint !== undefined) {
      // The shadow table is one more scope per model scope that reads it —
      // its membership narrowing obeys the same single-scope rule as any
      // other table (specs/subscription-membership.md).
      recordScope(ctx.footprint, i18n.schema, i18n.table, ctx.neutral);
    }
    scope.i18n!.used = true;
    if (ctx.footprint !== undefined) {
      recordColumn(
        ctx.footprint,
        i18n.schema,
        i18n.table,
        column.column,
        ctx.neutral,
      );
    }
    return ctx.sql`${ident(ctx.sql, scope.i18n!.alias)}.${
      ident(ctx.sql, column.column)
    }`;
  }
  if (ctx.footprint !== undefined) {
    recordColumn(
      ctx.footprint,
      meta.schema,
      meta.table,
      column.column,
      ctx.neutral,
    );
  }
  return ctx.sql`${ident(ctx.sql, scope.alias)}.${
    ident(ctx.sql, column.column)
  }`;
}

/** The i18n fallback-chain lateral (specs/i18n.md read semantics): one row
 * from the shadow table — requested lang, else defaultLang, else the oldest
 * (smallest `lang`, the deterministic tiebreak recorded in
 * plans/history/journal.md). Returns undefined when the query never
 * touched a shadow-resident column. */
export function i18nLateral(ctx: Ctx, scope: Scope): Fragment | undefined {
  if (scope.i18n === undefined || !scope.i18n.used) return undefined;
  const { sql } = ctx;
  return sql`left join lateral (${shadowPick(ctx, scope, sql`s.*`)}) as ${
    ident(sql, scope.i18n.alias)
  } on true`;
}

/** One translated prop of a row that has no lateral to join — an UPDATE's
 * own row, which a FROM item cannot reference: the lateral's pick as a
 * correlated scalar, fallback chain and all. */
export function shadowRead(ctx: Ctx, scope: Scope, prop: string): Fragment {
  const { sql } = ctx;
  const column = columnOf(scope.model, prop).column;
  return sql`(${shadowPick(ctx, scope, sql`s.${ident(sql, column)}`)})`;
}

/** `select <item> from <shadow> as s where <joined to scope's row> order by
 * <fallback rank> limit 1`. */
function shadowPick(ctx: Ctx, scope: Scope, item: Fragment): Fragment {
  const { sql } = ctx;
  const i18n = scope.model.meta.i18n!;
  if (ctx.footprint !== undefined) {
    // The lateral's join and fallback-rank columns are reads too.
    recordColumn(
      ctx.footprint,
      i18n.schema,
      i18n.table,
      i18n.langColumn,
      ctx.neutral,
    );
    recordColumn(
      ctx.footprint,
      i18n.schema,
      i18n.table,
      i18n.parentColumn,
      ctx.neutral,
    );
  }
  const lang = sql`s.${ident(sql, i18n.langColumn)}`;
  const parentPk = columnOf(scope.model, scope.model.meta.primaryKey[0]);
  const join = sql`s.${ident(sql, i18n.parentColumn)} = ${
    ident(sql, scope.alias)
  }.${ident(sql, parentPk.column)}`;
  // Rank literals are spliced (not parameters): every CASE branch would be
  // an untyped parameter otherwise, which Postgres refuses to infer.
  const chain: Fragment[] = [];
  if (ctx.lang !== undefined) {
    chain.push(
      sql`when ${lang} = ${langParam(ctx)} then ${
        sql.unsafe(String(chain.length))
      }`,
    );
  }
  // Whether the default arm exists depends on the lang's value, so a query
  // lang carries that decision in its shape marker.
  markLang(ctx, {
    name: 'lang:default',
    of: (value) => value === ctx.defaultLang ? 'D' : '.',
  });
  if (ctx.defaultLang !== undefined && ctx.defaultLang !== ctx.lang) {
    chain.push(
      sql`when ${lang} = ${constant(ctx.defaultLang)} then ${
        sql.unsafe(String(chain.length))
      }`,
    );
  }
  const rank = chain.length === 0
    ? sql`${lang}`
    : sql`case ${joinFragments(ctx, chain, ' ')} else ${
      sql.unsafe(String(chain.length))
    } end, ${lang}`;
  return sql`select ${item} from ${
    tableRef(ctx, i18n.schema, i18n.table)
  } as s where ${join} order by ${rank} limit 1`;
}

/** Refuse a key of a nested option object outside `known` (B319): the top
 * level of every verb was closed, but `onConflict`, `subscribe`, `stream`,
 * `lock` and the like took anything — Drizzle's `onConflict: { where }`
 * ran the upsert without its condition. `hint` words a known foreign
 * spelling; `where` names the call (`task.createMany`). */
export function closedOption(
  where: string,
  path: string,
  value: object,
  known: readonly string[],
  hint: Readonly<Record<string, string>> = {},
): void {
  for (const key of Object.keys(value)) {
    if (known.includes(key)) continue;
    const near = nearestName(key, known);
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: ${where}: unknown option '${path}.${key}'${
        near === undefined ? '' : ` (did you mean '${path}.${near}'?)`
      }${
        Object.hasOwn(hint, key)
          ? hint[key]
          : ` — \`${path}\` takes ${known.join(', ')}`
      }`,
    });
  }
}

/** The tenant scope a statement reaching `model` binds, or undefined when
 * it binds none — an untagged model, or `$unscoped`. The root client
 * reaching a tagged model is refused here, before any SQL
 * (specs/tenant-scopes.md "Runtime"): `newScope` asks for every model a
 * compile reads, and the write sites for every table they write. */
export function tenantOf(
  ctx: Ctx,
  model: RuntimeModel,
): TenantScope | undefined {
  const prop = model.meta.tenant;
  if (prop === undefined || ctx.tenant === 'unscoped') return undefined;
  if (ctx.tenant !== undefined) return ctx.tenant;
  const column = model.meta.columns[prop].column;
  const via = ctx.rootModel === undefined || ctx.rootModel === model.key
    ? 'the root client does not reach it'
    : `this statement on ${ctx.rootModel} reaches it on the root client`;
  throw new CosmoError({
    reason: 'tenant-scope',
    message:
      `cosmo: ${model.key} is tenant-scoped (${column}): ${via} — use db.$scope({ ${prop} }) for one tenant's rows, or db.$unscoped for every tenant's (docs/tenancy/writes.md "\`$unscoped\`: every tenant's rows")`,
  });
}

/** `<scope>.<tenant column> = $n` under a tenant scope, or undefined. The
 * value is a parameter at the reserved `['$scope', prop]` path, so every
 * tenant shares the statement text; it was checked against the column's
 * family when the scope was made (tenancy.ts#scopeValue). */
export function tenantPredicate(
  ctx: Ctx,
  scope: Scope,
): Fragment | undefined {
  const tenant = tenantOf(ctx, scope.model);
  if (tenant === undefined) return undefined;
  const prop = scope.model.meta.tenant!;
  const column = scope.model.meta.columns[prop];
  return ctx.sql`${colRef(ctx, scope, prop)} = ${
    param(ctx, ['$scope', tenant.prop], tenant.value)
  }::${ctx.sql.unsafe(filterCast(ctx, column))}`;
}

/** `<scope>.<root key> = $n` when `scope` is the tenant root (B284) under a
 * tenant scope, or undefined: a scoped client addresses the root's writes
 * by the scope — its reads stay open, a workspace switcher lists them all.
 * The value is the scope's own parameter, cast to the root's key column. */
export function rootPredicate(ctx: Ctx, scope: Scope): Fragment | undefined {
  const tenant = ctx.tenant;
  const root = ctx.schema.metadata.tenantKey?.root;
  if (
    typeof tenant !== 'object' || root === undefined ||
    root.model !== scope.model.key
  ) return undefined;
  const column = scope.model.meta.columns[root.prop];
  return ctx.sql`${colRef(ctx, scope, root.prop)} = ${
    param(ctx, ['$scope', tenant.prop], tenant.value)
  }::${ctx.sql.unsafe(filterCast(ctx, column))}`;
}

/** Which rows of `scope` a statement sees: soft delete's implicit filter
 * (specs/soft-delete.md) — lifted by `withDeleted`, inverted by
 * `onlyDeleted` — and the tenant scope's equality
 * (specs/tenant-scopes.md), which no flag lifts. Undefined when neither
 * applies. */
export function visibilityPredicate(
  ctx: Ctx,
  scope: Scope,
  flags: Record<string, unknown>,
): Fragment | undefined {
  const tenant = tenantPredicate(ctx, scope);
  const deletedAt = scope.model.meta.deletedAt;
  if (deletedAt === undefined || flags.withDeleted === true) return tenant;
  const column = colRef(ctx, scope, deletedAt);
  const soft = flags.onlyDeleted === true
    ? ctx.sql`${column} is not null`
    : ctx.sql`${column} is null`;
  return tenant === undefined ? soft : ctx.sql`${soft} and ${tenant}`;
}

/** `<scope>.<disc> in (…)`: the rows of one arm of a polymorphic relation
 * (arms.ts). The values are client constants, one parameter each, so the
 * text depends on the relation alone. The column is read through `colRef`,
 * which puts it in a live query's read set: a write moving a row between
 * arms marks the side it moved to. */
export function armPredicate(ctx: Ctx, scope: Scope, arm: Arm): Fragment {
  const { sql } = ctx;
  const values = arm.values.map((value) => sql`${constant(value)}`);
  return sql`${colRef(ctx, scope, arm.column)} in (${
    joinFragments(ctx, values, ', ')
  })`;
}

/** `joined`, and the arm's predicate on `scope` when there is one. */
export function withArm(
  ctx: Ctx,
  joined: Fragment,
  scope: Scope,
  arm: Arm | undefined,
): Fragment {
  return arm === undefined
    ? joined
    : ctx.sql`${joined} and ${armPredicate(ctx, scope, arm)}`;
}

/** Join predicate + FROM pieces for reaching `relation` from `parent`.
 * Direct relations join on `pairs`; through relations add the join table
 * (near pairs against the parent, far pairs against the target). The
 * inverse of a polymorphic belongsTo adds its arm: on the target, or on the
 * join rows for a through hop (it is the join row that names each end's
 * type). */
export function relationJoin(
  ctx: Ctx,
  parent: Scope,
  relation: RuntimeRelation,
  targetKey: string,
  countScope = true,
): { target: Scope; from: Fragment; joined: Fragment } {
  const { sql } = ctx;
  const target = newScope(ctx, modelOf(ctx, targetKey), countScope);
  if (relation.through === undefined) {
    const preds = relation.pairs.map(([localProp, targetProp]) =>
      sql`${colRef(ctx, parent, localProp)} = ${
        colRef(ctx, target, targetProp)
      }`
    );
    return {
      target,
      from: scopeFrom(ctx, target),
      joined: withArm(
        ctx,
        joinFragments(ctx, preds, ' and '),
        target,
        relation.arm,
      ),
    };
  }
  const through = newScope(ctx, modelOf(ctx, relation.through));
  const far = relation.targetPairs!.map(([throughProp, targetProp]) =>
    sql`${colRef(ctx, through, throughProp)} = ${
      colRef(ctx, target, targetProp)
    }`
  );
  const near = relation.pairs.map(([localProp, throughProp]) =>
    sql`${colRef(ctx, parent, localProp)} = ${
      colRef(ctx, through, throughProp)
    }`
  );
  return {
    target,
    from: sql`${scopeFrom(ctx, through)} join ${scopeFrom(ctx, target)} on ${
      withArm(
        ctx,
        joinFragments(ctx, far, ' and '),
        through,
        relation.throughArms?.far,
      )
    }`,
    joined: withArm(
      ctx,
      joinFragments(ctx, [...near, ...tenantOn(ctx, through)], ' and '),
      through,
      relation.throughArms?.near,
    ),
  };
}

/** A join table's tenant predicate, as a list to spread: a through hop's
 * join rows are one tenant's too (specs/tenant-scopes.md). */
function tenantOn(ctx: Ctx, through: Scope): Fragment[] {
  const predicate = tenantPredicate(ctx, through);
  return predicate === undefined ? [] : [predicate];
}

/** Widest fragment `joinFragments` builds in one tag call. */
const JOIN_WIDTH = 32;

/** Synthetic template strings (`['', sep, …, sep, '']`, with `raw`) per
 * separator and width. Memoized, never built per call: the driver keys an
 * origin-stack cache on a tagged call's strings array in a module-level
 * `Map`, so a fresh array per call would be held forever. Bounded at five
 * separators × JOIN_WIDTH widths. */
const joinStrings = new Map<string, TemplateStringsArray>();

function stringsFor(separator: string, width: number): TemplateStringsArray {
  const key = `${width}|${separator}`;
  let strings = joinStrings.get(key);
  if (strings === undefined) {
    const parts = ['', ...Array(width - 1).fill(separator), ''];
    strings = Object.assign(parts, {
      raw: parts,
    }) as unknown as TemplateStringsArray;
    joinStrings.set(key, strings);
  }
  return strings;
}

export function joinFragments(
  ctx: Ctx,
  fragments: readonly Fragment[],
  separator: ', ' | ' and ' | ' or ' | ' ' | ' union all ' | ' || ',
): Fragment {
  // A caller with nothing to join has a condition it forgot to fold: the
  // logical blocks fold to TRUE/FALSE first (foldLogic), every other list is
  // non-empty by construction.
  if (fragments.length === 0) {
    throw new CosmoError({
      reason: 'internal',
      message: 'cosmo: internal: joinFragments over an empty list',
    });
  }
  // Flat, not a left-deep fold (specs/query-compilation.md "Writes"): N
  // nested pairs made N levels of nesting, which the driver's stringify and
  // the statement cache's render both recurse through, so a few thousand
  // parts overflowed the stack. Up to JOIN_WIDTH parts are one tag call; a
  // longer list joins JOIN_WIDTH-wide groups, log32(N) deep. The rendered
  // text is the same.
  let level = fragments;
  while (level.length > 1) {
    const next: Fragment[] = [];
    for (let start = 0; start < level.length; start += JOIN_WIDTH) {
      const group = level.slice(start, start + JOIN_WIDTH);
      next.push(
        group.length === 1
          ? group[0]
          : ctx.sql(stringsFor(separator, group.length), ...group),
      );
    }
    level = next;
  }
  return level[0];
}

/** Key/value pairs per `jsonb_build_object` call: Postgres caps a function
 *  call at 100 arguments (FUNC_MAX_ARGS), two per pair (B365). */
const OBJECT_PAIRS = 50;

/** A jsonb object from `'key'::text, value` pairs; past OBJECT_PAIRS it is
 *  `jsonb_build_object(…) || jsonb_build_object(…)`, the same object. */
export function jsonObject(ctx: Ctx, pairs: readonly Fragment[]): Fragment {
  if (pairs.length === 0) return ctx.sql`'{}'::jsonb`;
  const chunks: Fragment[] = [];
  for (let start = 0; start < pairs.length; start += OBJECT_PAIRS) {
    chunks.push(
      ctx.sql`jsonb_build_object(${
        joinFragments(ctx, pairs.slice(start, start + OBJECT_PAIRS), ', ')
      })`,
    );
  }
  return chunks.length === 1
    ? chunks[0]
    : ctx.sql`(${joinFragments(ctx, chunks, ' || ')})`;
}

export function allOf(ctx: Ctx, preds: Fragment[]): Fragment | undefined {
  if (preds.length === 0) return undefined;
  return joinFragments(ctx, preds, ' and ');
}

// ---------------------- logical blocks ----------------------

/** A condition block that holds for no row (specs/query-compilation.md
 * "Logical blocks"). */
export const FALSE: unique symbol = Symbol('cosmo.false');

/** A condition block's compiled truth: a fragment, `undefined` for TRUE (no
 * constraint — the caller skips the clause) or FALSE. */
export type Term = Fragment | undefined | typeof FALSE;

/** Fold an `AND`/`OR` block's parts by boolean algebra: the absorbing
 * element (FALSE for AND, TRUE for OR) wins outright, the identity drops,
 * and no parts left is the identity — so `OR: []` is FALSE and
 * `OR: [{}, x]` is TRUE. */
export function foldLogic(
  ctx: Ctx,
  key: 'AND' | 'OR',
  parts: readonly Term[],
): Term {
  const absorbing = key === 'AND' ? FALSE : undefined;
  const identity = key === 'AND' ? undefined : FALSE;
  const kept: Fragment[] = [];
  for (const part of parts) {
    if (part === absorbing) return absorbing;
    if (part !== identity) kept.push(part as Fragment);
  }
  if (kept.length === 0) return identity;
  return ctx.sql`(${
    joinFragments(ctx, kept, key === 'AND' ? ' and ' : ' or ')
  })`;
}

/** A block's own entries, ANDed bare (no parentheses): TRUE entries drop,
 * one FALSE makes the block FALSE. */
export function conjunction(ctx: Ctx, terms: readonly Term[]): Term {
  if (terms.includes(FALSE)) return FALSE;
  return allOf(ctx, terms.filter((term) => term !== undefined) as Fragment[]);
}

/** Compile `body` as the operand of a negation (`Ctx.negated`). */
export function underNot<T>(ctx: Ctx, body: () => T): T {
  ctx.negated = (ctx.negated ?? 0) + 1;
  try {
    return body();
  } finally {
    ctx.negated--;
  }
}

/** `NOT` over a block: TRUE and FALSE swap, a fragment is negated. */
export function negateTerm(ctx: Ctx, term: Term): Term {
  if (term === undefined) return FALSE;
  if (term === FALSE) return undefined;
  return ctx.sql`not (${term})`;
}

/** A term as a clause: FALSE is the literal `false`, TRUE stays undefined. */
export function termClause(ctx: Ctx, term: Term): Fragment | undefined {
  return term === FALSE ? ctx.sql`false` : term;
}

/** The head of a message about the condition at `at` on `model`. The path
 * runs from the query's root, so the root model heads it; a nested
 * condition names its own model beside it (B224, B278) —
 * `user: where.Author.email` on a post query read as a relation user does
 * not have. */
export function subjectAt(
  ctx: Ctx | undefined,
  model: string,
  at: Path,
): string {
  const root = ctx?.rootModel ?? model;
  return `${root}: \`${showPath(at)}\`${
    root === model ? '' : ` (on ${model})`
  }`;
}

/** `NOT` takes one condition object. An array there used to compile as an
 * empty object, so `NOT: [a, b]` read as `NOT {}`; either reading the caller
 * meant has its own spelling. */
export function refuseNotArray(
  ctx: Ctx,
  model: string,
  at: Path,
  value: unknown,
): void {
  if (!Array.isArray(value)) return;
  throw new CosmoError({
    reason: 'invalid-query',
    message: `cosmo: ${
      subjectAt(ctx, model, at)
    } takes one condition object, got an array — for "none of these" write NOT: { OR: [a, b] }, for "not all of these" NOT: { AND: [a, b] } (docs/querying/filters.md)`,
  });
}

// ---------------------- wrong-input messages ----------------------

/** How a rejected value is named in a message: the value itself when it is
 * small and unambiguous, its kind when printing it would be noise. Every
 * refusal on the read path says what arrived, so a caller can see which of
 * their values the compiler is talking about. */
let queryPrototype: object | undefined;

/** A builder's result, checked to be a fragment (B161). A builder that
 * forgot the `sql` tag returns a plain string, which type-checked and was
 * bound as one parameter: `where ($1)` read the string as a boolean —
 * `false`, so every row under a `NOT`, and a `deleteMany` written that way
 * removed them all — and an `orderBy` sorted by a constant. */
export function userFragment(
  sql: Sql,
  value: unknown,
  what: string,
): Fragment {
  queryPrototype ??= Object.getPrototypeOf(sql``) as object;
  if (
    typeof value === 'object' && value !== null &&
    Object.getPrototypeOf(value) === queryPrototype
  ) {
    return value as Fragment;
  }
  throw new CosmoError({
    reason: 'invalid-query',
    message: `cosmo: ${what} returned ${
      showValue(value)
    }, not a fragment — build it with the \`sql\` tag it is handed, (col, sql) => sql\`…\`; a plain template string would be bound as one value (docs/raw-sql.md)`,
  });
}

export function showValue(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  const type = typeof value;
  if (type === 'function') return 'a function';
  // JSON.stringify spells NaN and the infinities `null`, which reads as a
  // different wrong value than the one that arrived.
  if (type === 'number' && !Number.isFinite(value)) return String(value);
  if (type === 'bigint') return `${value as bigint}n`;
  if (type === 'object') {
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? 'an Invalid Date' : 'a Date';
    }
    if (value instanceof Uint8Array) return 'bytes';
    return 'an object';
  }
  // A request value reaches a refusal as it came (B377): past SHOWN_CHARS
  // the message carries its start and its length, not the whole of it.
  if (type === 'string' && (value as string).length > SHOWN_CHARS) {
    return `${JSON.stringify(`${(value as string).slice(0, SHOWN_CHARS)}…`)} (${
      (value as string).length
    } characters)`;
  }
  return JSON.stringify(value) ?? String(value);
}

/** The most of a string a refusal echoes (B377). */
const SHOWN_CHARS = 64;

/** A value's path in the query object as a caller wrote it —
 * `include.posts.where.title.contains`. Array steps read as `[0]`. */
export function showPath(at: Path): string {
  let text = '';
  for (const step of at) {
    text += typeof step === 'number'
      ? `[${step}]`
      : text === ''
      ? step
      : `.${step}`;
  }
  return text;
}

/** The built-in types with no btree operator class (probed on 18), the
 * runtime twin of the type layer's `UnorderablePgType` plus plain `json`,
 * which the types cannot tell from `jsonb`. Postgres can neither order nor
 * group by them, and said so as a raw `42883` (B135). An element type
 * carries over to its array. */
const UNORDERABLE_PG: ReadonlySet<string> = new Set([
  'json',
  'xml',
  'point',
  'line',
  'lseg',
  'box',
  'path',
  'polygon',
  'circle',
]);
export function unorderable(column: ColumnMeta): boolean {
  return UNORDERABLE_PG.has(column.pgType.replace(/\[\]$/, ''));
}

/** An `undefined` value where a filter is read (B132). It used to drop the
 * condition, so an unset variable (`where: { userId }` with no `userId`)
 * widened a bulk write or a `findOne` to every row. A filter now says so;
 * "no condition" is spelled by leaving the key out, or `{}`. The query's own
 * options stay optional: `where: undefined` is no `where`. */
export function undefinedFilter(
  ctx: Ctx | undefined,
  model: string,
  at: Path,
): never {
  throw new CosmoError({
    reason: 'invalid-query',
    message: `cosmo: ${
      subjectAt(ctx, model, at)
    } is undefined — a filter refuses an undefined value instead of dropping the condition, which would match every row; leave the key out, or write {} for no condition (docs/querying/filters.md)`,
  });
}

/** How deep a filter may nest, in path segments (`where.AND.0.NOT` is 4).
 * A filter 10,000 levels deep ended in a raw `RangeError` (stack overflow
 * near 2,000 segments, measured on Deno), and a relation filter 1,000 hops
 * deep exhausts the Postgres parser's memory. Real filters nest a few
 * levels; one built from request JSON gets a named refusal well before
 * either (B136). */
export const MAX_FILTER_DEPTH = 256;

/** The refusal names the query's root model: a filter compiles inside a
 * scope, and the first scope sets it. */
export function filterDepth(ctx: Ctx, at: Path): void {
  if (at.length <= MAX_FILTER_DEPTH) return;
  throw new CosmoError({
    reason: 'invalid-query',
    message: `cosmo: ${ctx.rootModel!}: \`${
      showPath(at.slice(0, 6))
    }…\` nests deeper than ${MAX_FILTER_DEPTH} keys — flatten it: \`AND\` and \`OR\` take a list of any length, and \`in\` any number of values`,
  });
}
