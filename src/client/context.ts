// Shared compile machinery: scopes (one per table reference), column
// references (routing translated props to the i18n lateral and CustomSql
// props to their configured expressions), soft-delete predicates, and the
// relation join geometry. SQL is built exclusively from the driver's
// tagged-template fragments (specs/query-compilation.md runtime notes).
import type { Fragment, Sql } from 'postgres';
import type { RelationMeta } from '../types/metadata.ts';
import {
  type Footprint,
  recordAllColumns,
  recordColumn,
  recordScope,
  recordTable,
} from './footprint.ts';
import { CosmoError } from './errors.ts';
import { columnOf, type RuntimeModel, type RuntimeSchema } from './schema.ts';

export interface Ctx {
  sql: Sql;
  schema: RuntimeSchema;
  /** Client-level default language (specs/i18n.md LangConfig). */
  defaultLang: string | undefined;
  /** The query's resolved language — top-level only, inherited by nested
   * reads. undefined on untranslated queries. */
  lang: string | undefined;
  /** Monotonic alias source; deterministic per query shape, so SQL text is
   * stable and prepared statements cache. */
  aliases: { count: number };
  /** Live-query footprint (specs/subscriptions.md): when set, tableRef and
   * colRef record every table and column the compile touches. Ordinary
   * (non-subscription) compiles leave it unset. */
  footprint?: Footprint;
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
}

export interface Scope {
  model: RuntimeModel;
  alias: string;
  /** Set when the model is translated; `used` flips when a shadow-resident
   * column is referenced, which is what makes the lateral join appear. */
  i18n?: { alias: string; used: boolean };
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
  if (ctx.footprint !== undefined && countScope) {
    recordScope(ctx.footprint, model.meta.schema, model.meta.table);
  }
  const scope: Scope = { model, alias: nextAlias(ctx, 't') };
  if (model.meta.i18n !== undefined) {
    scope.i18n = { alias: `${scope.alias}_i18n`, used: false };
  }
  return scope;
}

export function tableRef(ctx: Ctx, schema: string, table: string): Fragment {
  if (ctx.footprint !== undefined) recordTable(ctx.footprint, schema, table);
  const override = ctx.tableOverrides?.get(`${schema}.${table}`);
  if (override !== undefined) return ctx.sql`(${override})`;
  return ctx.sql`${ctx.sql(schema)}.${ctx.sql(table)}`;
}

/** `"schema"."table" as "alias"` for a scope's own model. */
export function scopeFrom(ctx: Ctx, scope: Scope): Fragment {
  const { sql } = ctx;
  return sql`${
    tableRef(ctx, scope.model.meta.schema, scope.model.meta.table)
  } as ${sql(scope.alias)}`;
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
): Fragment {
  const column = columnOf(scope.model, prop);
  const meta = scope.model.meta;
  if (column.custom === 'sql') {
    // The expression is raw SQL over the model's table — the read set is
    // unknowable, so level-2 narrowing is off for this table.
    if (ctx.footprint !== undefined) {
      recordAllColumns(ctx.footprint, meta.schema, meta.table);
    }
    const expression = ctx.schema.custom[scope.model.key]!
      .expressions![prop];
    return expression.sql(ctx.sql, args) as Fragment;
  }
  if (column.custom === 'app') {
    throw new CosmoError(
      `cosmo: Custom column ${scope.model.key}.${prop} resolves in the application — it cannot appear in SQL`,
    );
  }
  if (scope.model.shadowProps.has(prop)) {
    const i18n = meta.i18n!;
    if (!scope.i18n!.used && ctx.footprint !== undefined) {
      // The shadow table is one more scope per model scope that reads it —
      // its membership narrowing obeys the same single-scope rule as any
      // other table (specs/subscription-membership.md).
      recordScope(ctx.footprint, i18n.schema, i18n.table);
    }
    scope.i18n!.used = true;
    if (ctx.footprint !== undefined) {
      recordColumn(ctx.footprint, i18n.schema, i18n.table, column.column);
    }
    return ctx.sql`${ctx.sql(scope.i18n!.alias)}.${ctx.sql(column.column)}`;
  }
  if (ctx.footprint !== undefined) {
    recordColumn(ctx.footprint, meta.schema, meta.table, column.column);
  }
  return ctx.sql`${ctx.sql(scope.alias)}.${ctx.sql(column.column)}`;
}

/** The i18n fallback-chain lateral (specs/i18n.md read semantics): one row
 * from the shadow table — requested lang, else defaultLang, else the oldest
 * (smallest `lang`, the deterministic tiebreak recorded in
 * plans/implementation-state.md). Returns undefined when the query never
 * touched a shadow-resident column. */
export function i18nLateral(ctx: Ctx, scope: Scope): Fragment | undefined {
  if (scope.i18n === undefined || !scope.i18n.used) return undefined;
  const { sql } = ctx;
  const i18n = scope.model.meta.i18n!;
  if (ctx.footprint !== undefined) {
    // The lateral's join and fallback-rank columns are reads too.
    recordColumn(ctx.footprint, i18n.schema, i18n.table, i18n.langColumn);
    recordColumn(ctx.footprint, i18n.schema, i18n.table, i18n.parentColumn);
  }
  const shadow = sql`${sql(scope.i18n.alias)}`;
  const lang = sql`s.${sql(i18n.langColumn)}`;
  const parentPk = columnOf(scope.model, scope.model.meta.primaryKey[0]);
  const join = sql`s.${sql(i18n.parentColumn)} = ${sql(scope.alias)}.${
    sql(parentPk.column)
  }`;
  // Rank literals are spliced (not parameters): every CASE branch would be
  // an untyped parameter otherwise, which Postgres refuses to infer.
  const chain: Fragment[] = [];
  if (ctx.lang !== undefined) {
    chain.push(
      sql`when ${lang} = ${ctx.lang} then ${sql.unsafe(String(chain.length))}`,
    );
  }
  if (ctx.defaultLang !== undefined && ctx.defaultLang !== ctx.lang) {
    chain.push(
      sql`when ${lang} = ${ctx.defaultLang} then ${
        sql.unsafe(String(chain.length))
      }`,
    );
  }
  const rank = chain.length === 0
    ? sql`${lang}`
    : sql`case ${joinFragments(ctx, chain, ' ')} else ${
      sql.unsafe(String(chain.length))
    } end, ${lang}`;
  return sql`left join lateral (select s.* from ${
    tableRef(ctx, i18n.schema, i18n.table)
  } as s where ${join} order by ${rank} limit 1) as ${shadow} on true`;
}

/** Soft-delete visibility (specs/soft-delete.md): the implicit filter, its
 * `withDeleted`/`onlyDeleted` overrides, or nothing on untagged models. */
export function softDeletePredicate(
  ctx: Ctx,
  scope: Scope,
  flags: Record<string, unknown>,
): Fragment | undefined {
  const deletedAt = scope.model.meta.deletedAt;
  if (deletedAt === undefined || flags.withDeleted === true) return undefined;
  const column = colRef(ctx, scope, deletedAt);
  return flags.onlyDeleted === true
    ? ctx.sql`${column} is not null`
    : ctx.sql`${column} is null`;
}

/** Join predicate + FROM pieces for reaching `relation` from `parent`.
 * Direct relations join on `pairs`; through relations add the join table
 * (near pairs against the parent, far pairs against the target). */
export function relationJoin(
  ctx: Ctx,
  parent: Scope,
  relation: RelationMeta,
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
      joined: joinFragments(ctx, preds, ' and '),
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
      joinFragments(ctx, far, ' and ')
    }`,
    joined: joinFragments(ctx, near, ' and '),
  };
}

export function joinFragments(
  ctx: Ctx,
  fragments: Fragment[],
  separator: ', ' | ' and ' | ' or ' | ' ' | ' union all ',
): Fragment {
  const { sql } = ctx;
  return fragments.reduce((left, right) =>
    separator === ', '
      ? sql`${left}, ${right}`
      : separator === ' and '
      ? sql`${left} and ${right}`
      : separator === ' or '
      ? sql`${left} or ${right}`
      : separator === ' union all '
      ? sql`${left} union all ${right}`
      : sql`${left} ${right}`
  );
}

export function allOf(ctx: Ctx, preds: Fragment[]): Fragment | undefined {
  if (preds.length === 0) return undefined;
  return joinFragments(ctx, preds, ' and ');
}
