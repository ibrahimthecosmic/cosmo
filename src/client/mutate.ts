// The mutation compiler (specs/mutations.md, specs/soft-delete.md,
// specs/i18n.md write semantics, and specs/query-compilation.md "Writes"):
// every mutation is ONE statement — a chain of data-modifying CTEs in FK
// dependency order, closed by either the projected read-back of the mutated
// row (singular forms) or a count (bulk forms). Data-modifying CTEs are
// invisible to same-statement table reads, so the read-back re-routes every
// written table to a snapshot ∪ CTE-delta source (Ctx.tableOverrides).
import type { Fragment } from 'postgres';
import { type Arm, inArm, type RuntimeRelation, showArm } from './arms.ts';
import { CosmoError } from './errors.ts';
import {
  allOf,
  armPredicate,
  asConstant,
  colRef,
  constant,
  type Ctx,
  i18nLateral,
  joinFragments,
  langParam,
  mark,
  modelOf,
  newScope,
  nextAlias,
  param,
  params,
  type Path,
  type Scope,
  scopeFrom,
  shadowRead,
  showPath,
  showValue,
  softDeletePredicate,
  tableRef,
  withArm,
} from './context.ts';
import { columnOf, type RuntimeModel } from './schema.ts';
import { arrayLiteral, compileFieldCondition, compileWhere } from './where.ts';
import {
  buildLevelCore,
  buildOrder,
  lockWait,
  orderSuffix,
} from './compile.ts';
import { batchColumn, updateValue, writeValue } from './payload.ts';
import { checkRelationOp, joinArms, type Verb } from './relation-ops.ts';
import type { RowPlan } from './decode.ts';

type Rec = Record<string, unknown>;

// ---------------------- the chain ----------------------

/** One write the chain performed on a table. `insert` rows are absent from
 * the statement snapshot (union suffices); `upsert` rows shadow their
 * snapshot versions (anti-join + union); `delete` rows leave the table
 * (anti-join only). Keys are the DB column names identity is matched on. */
interface Write {
  cte: string;
  kind: 'insert' | 'upsert' | 'delete';
  keyColumns: readonly string[];
  /** The `sel` CTE holding this update's pre-image rows, when the chain
   * addressed them through one (specs/subscription-selfwrite.md). */
  old?: string;
}

/** One self-write image column on a mutation's result row
 * (specs/subscription-selfwrite.md "Images in the chain"): a jsonb array of
 * row images for one written table and kind. `ins` are inserted rows,
 * `new`/`old` the post- and pre-images of updates addressed through a `sel`
 * CTE (paired by `key`), `upd` post-images of updates with no pre-image
 * (their old side is doubt), `del` the deleted rows. */
export interface ImageColumn {
  schema: string;
  table: string;
  alias: string;
  kind: 'ins' | 'new' | 'old' | 'upd' | 'del';
  key: readonly string[];
}

/** A connect that must have matched: `cte` holds the resolution rows, the
 * final statement projects its count, and the runtime throws not-found when
 * it differs from `expected` (specs/soft-delete.md: connect targets live
 * rows only — a missing/deleted target is a runtime not-found). */
export interface Check {
  cte: string;
  expected: number;
  label: string;
  alias: string;
  /** A third reason the row may not have matched, beside missing and
   * soft-deleted: a polymorphic arm it is not in (B105). */
  hint?: string;
}

interface Chain {
  ctes: { name: string; body: Fragment }[];
  writes: Map<string, Write[]>;
  checks: Check[];
}

export interface CompiledMutation {
  statement: Fragment;
  /** Decode plan for the read-back row; absent on count forms. */
  plan?: RowPlan;
  checks: Check[];
  /** Self-write image columns on the result row (empty unless the context
   * watches one of the written tables), and the row cap they were compiled
   * with (`cap + 1` rows in a column means over). */
  images: ImageColumn[];
  cap: number;
  /** Every table the chain wrote (`schema.table`, chain order) — the
   * statement cache keys a mutation on which of these are watched
   * (specs/statement-cache.md edge cases). */
  tables: string[];
  /** The properties a singular verb's `UniqueWhere` named, for the message
   * when the database no longer holds them unique. Shape, not values: two
   * queries sharing a compiled statement share these
   * (specs/mutations.md "Singular cardinality"). */
  unique?: readonly string[];
}

function newChain(): Chain {
  return { ctes: [], writes: new Map(), checks: [] };
}

function addCte(ctx: Ctx, chain: Chain, body: Fragment): string {
  const name = nextAlias(ctx, 'w');
  chain.ctes.push({ name, body });
  return name;
}

/** Identity columns for the anti-join in table overrides: the PK, else the
 * first unique group. Read-backs only happen for singular mutations, whose
 * UniqueWhere existence guarantees one of the two. */
function keyColumnsOf(model: RuntimeModel): string[] {
  const props = model.meta.primaryKey.length > 0
    ? model.meta.primaryKey
    : Object.values(model.meta.uniques)[0];
  // deno-coverage-ignore-start -- a model with neither PK nor unique has
  // UniqueWhere = never; no typed caller can route a written table with no
  // identity into a read-back.
  if (props === undefined) {
    throw new CosmoError(
      `cosmo: model '${model.key}' has no primary key or unique group — cannot resolve written rows`,
    );
  }
  // deno-coverage-ignore-stop
  return props.map((prop) => columnOf(model, prop).column);
}

function recordWrite(
  chain: Chain,
  schema: string,
  table: string,
  write: Write,
): void {
  const key = `${schema}.${table}`;
  const writes = chain.writes.get(key) ?? [];
  writes.push(write);
  chain.writes.set(key, writes);
}

function addCheck(
  chain: Chain,
  cte: string,
  expected: number,
  label: string,
  hint?: string,
): void {
  const alias = `__chk${chain.checks.length}`;
  chain.checks.push({
    cte,
    expected,
    label,
    alias,
    ...(hint === undefined ? {} : { hint }),
  });
}

/** `with a as (…), b as (…) <final>` — or the bare final when the chain is
 * empty (a mutation is never chainless, but the translation surfaces reuse
 * this). */
function assemble(ctx: Ctx, chain: Chain, final: Fragment): Fragment {
  const { sql } = ctx;
  if (chain.ctes.length === 0) return final;
  const items = chain.ctes.map((cte) => sql`${sql(cte.name)} as (${cte.body})`);
  return sql`with ${joinFragments(ctx, items, ', ')} ${final}`;
}

// ---------------------- payload partitioning ----------------------

interface Partition {
  scalars: [string, unknown][];
  shadow: [string, unknown][];
  relations: [string, RuntimeRelation, unknown][];
}

function partitionData(
  ctx: Ctx,
  model: RuntimeModel,
  data: Rec,
  verb: Verb,
  at: Path,
): Partition {
  const partition: Partition = { scalars: [], shadow: [], relations: [] };
  for (const [prop, value] of Object.entries(data)) {
    if (value === undefined) continue;
    const relation = model.meta.relations[prop];
    if (relation !== undefined) {
      // Every relation op is checked here, before either walker reads it
      // (src/client/relation-ops.ts, B68): both reach their relations
      // through this split, so one check covers every nesting depth.
      checkRelationOp(
        model.key,
        prop,
        relation,
        value,
        [...at, prop],
        verb,
        (key) => {
          const { meta } = modelOf(ctx, relation.target);
          return Object.hasOwn(meta.columns, key) ||
            Object.hasOwn(meta.relations, key);
        },
      );
      partition.relations.push([prop, relation, value]);
      continue;
    }
    const column = columnOf(model, prop);
    if (column.custom !== undefined) {
      throw new CosmoError(
        `cosmo: column ${model.key}.${prop} is a Custom column — it cannot be written`,
      );
    }
    // The database computes it and refuses the write with 428C9; say so
    // here, where the column has a name (specs/generated-columns.md, B52).
    if (column.generated) {
      throw new CosmoError(
        `cosmo: column ${model.key}.${prop} is a generated column — the database computes it`,
      );
    }
    if (model.shadowProps.has(prop)) partition.shadow.push([prop, value]);
    else partition.scalars.push([prop, value]);
  }
  return partition;
}

/** The query's resolved lang, required whenever a translated model is
 * written (specs/i18n.md write semantics). */
function requireLang(ctx: Ctx, model: RuntimeModel): never {
  if (ctx.lang === undefined) {
    throw new CosmoError(
      `cosmo: writing translated model '${model.key}' needs a query lang or a client defaultLang`,
    );
  }
  return langParam(ctx);
}

// ---------------------- cosmo-owned columns ----------------------

/** Insert values for the cosmo-maintained columns
 * (specs/timestamps-versions.md): `now()` for UpdatedAt, `1` for Version.
 * Payloads cannot carry either, so there is nothing to merge with. */
function ownedInserts(ctx: Ctx, model: RuntimeModel): [string, Fragment][] {
  const { sql } = ctx;
  const out: [string, Fragment][] = [];
  if (model.meta.updatedAt !== undefined) {
    out.push([columnOf(model, model.meta.updatedAt).column, sql`now()`]);
  }
  if (model.meta.version !== undefined) {
    out.push([columnOf(model, model.meta.version).column, sql`1`]);
  }
  return out;
}

/** SET items every update-kind action carries on a tagged model: the stamp
 * advances and the counter increments before the caller's assignments — so
 * a translations-only update still writes the parent row. */
function ownedSets(ctx: Ctx, model: RuntimeModel, alias: string): Fragment[] {
  const { sql } = ctx;
  const out: Fragment[] = [];
  if (model.meta.updatedAt !== undefined) {
    const column = columnOf(model, model.meta.updatedAt).column;
    out.push(sql`${sql(column)} = now()`);
  }
  if (model.meta.version !== undefined) {
    const column = columnOf(model, model.meta.version).column;
    out.push(sql`${sql(column)} = ${sql(alias)}.${sql(column)} + 1`);
  }
  return out;
}

// ---------------------- unique where ----------------------

/** The AND of a UniqueWhere's entries. The type layer guarantees exactly one
 * selector; the runtime just compiles what it is handed. */
function uniquePredicate(
  ctx: Ctx,
  scope: Scope,
  where: Rec,
  at: Path,
): Fragment {
  const preds: Fragment[] = [];
  for (const [prop, value] of Object.entries(where)) {
    if (value === undefined) continue;
    preds.push(
      compileFieldCondition(ctx, scope, prop, value, [...at, prop], {
        refused: 'a unique selector names one row by value',
      }),
    );
  }
  if (preds.length === 0) {
    throw new CosmoError('cosmo: a unique `where` cannot be empty');
  }
  return joinFragments(ctx, preds, ' and ');
}

// ---------------------- connect resolution ----------------------

/** Resolve a to-one `connect: { where, create? }` into a CTE holding the
 * target row. Plain connect registers a must-match check and contributes a
 * root guard (so the dependent write never lands on a missing target);
 * connect-or-create unions the found row with a guarded insert. */
function resolveConnect(
  ctx: Ctx,
  chain: Chain,
  target: RuntimeModel,
  connect: { where: Rec; create?: unknown },
  at: { where: Path; create: Path },
  label: string,
  guards: Fragment[],
): string {
  const { sql } = ctx;
  const scope = newScope(ctx, target);
  const preds: Fragment[] = [
    uniquePredicate(ctx, scope, connect.where, at.where),
  ];
  // Connect targets live rows only (specs/soft-delete.md edge cases).
  const soft = softDeletePredicate(ctx, scope, {});
  if (soft !== undefined) preds.push(soft);
  const sel = addCte(
    ctx,
    chain,
    sql`select ${sql(scope.alias)}.* from ${scopeFrom(ctx, scope)} where ${
      joinFragments(ctx, preds, ' and ')
    }`,
  );
  if (connect.create === undefined) {
    addCheck(chain, sel, 1, label);
    guards.push(sql`exists (select 1 from ${sql(sel)})`);
    return sel;
  }
  const created = createChain(
    ctx,
    chain,
    target,
    connect.create as Rec,
    at.create,
    { guards: [sql`not exists (select 1 from ${sql(sel)})`] },
  );
  // Both branches are physical-order row sets (alias.* and RETURNING * both
  // expand in attnum order), so the positional union is safe.
  return addCte(
    ctx,
    chain,
    sql`select * from ${sql(sel)} union all select * from ${sql(created)}`,
  );
}

/** The explicit physical column list of a model's parent table, for UNIONs
 * whose branches may carry extra bookkeeping columns. */
function physicalColumns(ctx: Ctx, model: RuntimeModel): Fragment {
  const cols: Fragment[] = [];
  for (const [prop, column] of Object.entries(model.meta.columns)) {
    if (column.custom !== undefined) continue;
    if (model.shadowProps.has(prop)) continue;
    cols.push(ctx.sql`${ctx.sql(column.column)}`);
  }
  return joinFragments(ctx, cols, ', ');
}

// ---------------------- create chains ----------------------

/** FK columns a child insert copies from a parent CTE's rows:
 * `[childProp, parentProp]`. */
interface ParentLink {
  cte: string;
  pairs: [string, string][];
  model: RuntimeModel;
}

interface CreateOptions {
  /** Conditions gating the root insert (upsert's create branch,
   * connect-or-create, strict-connect existence). */
  guards?: Fragment[];
  /** Parent CTEs the insert selects FROM (hasMany children: one; through
   * join rows: near + far). */
  parents?: ParentLink[];
  /** `skipDuplicates` → ON CONFLICT DO NOTHING. */
  onConflictNothing?: boolean;
  /** The polymorphic arms the row joins, and the relation that reaches it
   * (armStamps). */
  stamp?: Stamp;
}

/** A row created through the inverse of a polymorphic belongsTo
 * (specs/polymorphic-relations.md "Writes"): `label` names the relation,
 * `arms` the discriminators the row must carry — a child's one, or a join
 * row's near and far. */
interface Stamp {
  label: string;
  arms: readonly Arm[];
}

function stampOf(label: string, arms: readonly Arm[]): Stamp | undefined {
  return arms.length === 0 ? undefined : { label, arms };
}

/** The discriminator columns a create writes for its arms: one arm value is
 * cosmo's to write; several make the payload choose, within the arm; a
 * value outside the arm is refused, typed or not. Returns the columns the
 * payload left to cosmo. */
function armStamps(
  ctx: Ctx,
  model: RuntimeModel,
  scalars: readonly [string, unknown][],
  at: Path,
  stamp: Stamp | undefined,
): [string, Fragment][] {
  const out: [string, Fragment][] = [];
  for (const arm of stamp?.arms ?? []) {
    const given = scalars.find(([prop]) => prop === arm.column);
    if (given !== undefined) {
      // In or out of the arm is shape: a cached statement never takes a
      // value this compile would refuse.
      mark(ctx, [...at, arm.column], {
        name: `arm:${JSON.stringify(arm.values)}`,
        of: (value) => inArm(arm, value) ? 'in' : 'out',
      });
      if (inArm(arm, given[1])) continue;
      throw new CosmoError(
        `cosmo: \`${showPath([...at, arm.column])}\`: ${
          stamp!.label
        } reaches the ${model.key} rows whose ${arm.column} is ${
          showArm(arm)
        } — got ${showValue(given[1])}`,
      );
    }
    if (arm.values.length > 1) {
      throw new CosmoError(
        `cosmo: \`${showPath(at)}\` needs \`${arm.column}\` — ${
          stamp!.label
        } reaches the ${model.key} rows whose ${arm.column} is one of ${
          showArm(arm)
        }, and cosmo cannot choose`,
      );
    }
    const column = columnOf(model, arm.column);
    out.push([
      column.column,
      asConstant(ctx, () =>
        writeValue(ctx, column, arm.values[0], at, {
          scope: undefined,
          model: model.key,
        })),
    ]);
  }
  return out;
}

/** Compile one model row's create (plus its nested writes) into the chain;
 * returns the root CTE holding the inserted row. FK dependency order:
 * belongsTo targets first, the root insert, the i18n shadow row, then
 * children/connects/through rows referencing the root. */
function createChain(
  ctx: Ctx,
  chain: Chain,
  model: RuntimeModel,
  data: Rec,
  at: Path,
  options: CreateOptions = {},
): string {
  const { sql } = ctx;
  const partition = partitionData(ctx, model, data, 'create', at);
  const guards = [...(options.guards ?? [])];

  // belongsTo halves feed the root's FK columns.
  const fkValues: [string, Fragment][] = [];
  for (const [prop, relation, op] of partition.relations) {
    if (relation.kind !== 'belongsTo') continue;
    const target = modelOf(ctx, relation.target);
    // Exactly one of the two, checked at intake (checkRelationOp).
    const entry = op as
      | { create: Rec; connect?: undefined }
      | { create?: undefined; connect: { where: Rec; create?: Rec } };
    const source = entry.create !== undefined
      ? createChain(ctx, chain, target, entry.create, [
        ...at,
        prop,
        'create',
      ], { guards: options.guards })
      : resolveConnect(
        ctx,
        chain,
        target,
        entry.connect,
        connectPaths([...at, prop, 'connect']),
        `${model.key}.${prop}`,
        guards,
      );
    for (const [localProp, targetProp] of relation.pairs) {
      fkValues.push([
        columnOf(model, localProp).column,
        sql`(select ${sql(columnOf(target, targetProp).column)} from ${
          sql(source)
        })`,
      ]);
    }
  }

  // The root insert.
  const columns: string[] = [];
  const values: Fragment[] = [];
  for (const [prop, value] of partition.scalars) {
    const column = columnOf(model, prop);
    columns.push(column.column);
    values.push(
      writeValue(ctx, column, value, [...at, prop], {
        scope: undefined,
        model: model.key,
      }),
    );
  }
  for (const [column, value] of fkValues) {
    if (columns.includes(column)) {
      throw new CosmoError(
        `cosmo: ${model.key} create sets column '${column}' both directly and through a relation`,
      );
    }
    columns.push(column);
    values.push(value);
  }
  for (
    const [column, value] of armStamps(
      ctx,
      model,
      partition.scalars,
      at,
      options.stamp,
    )
  ) {
    columns.push(column);
    values.push(value);
  }
  const parents = options.parents ?? [];
  parents.forEach((parent, index) => {
    for (const [childProp, parentProp] of parent.pairs) {
      const column = columnOf(model, childProp).column;
      if (columns.includes(column)) {
        throw new CosmoError(
          `cosmo: ${model.key} create sets column '${column}' both directly and through its parent relation`,
        );
      }
      columns.push(column);
      values.push(
        sql`p${sql.unsafe(String(index))}.${
          sql(columnOf(parent.model, parentProp).column)
        }`,
      );
    }
  });

  for (const [column, value] of ownedInserts(ctx, model)) {
    columns.push(column);
    values.push(value);
  }

  const target = tableRef(ctx, model.meta.schema, model.meta.table);
  const conflict = options.onConflictNothing === true
    ? sql` on conflict do nothing`
    : sql``;
  let body: Fragment;
  if (columns.length === 0) {
    // deno-coverage-ignore-start -- CreatePayload always demands the required
    // columns; an all-defaults conditional insert cannot be spelled from the
    // typed surface.
    if (guards.length > 0 || parents.length > 0) {
      throw new CosmoError(
        `cosmo: ${model.key} create needs at least one column in this position`,
      );
    }
    // deno-coverage-ignore-stop
    body = sql`insert into ${target} default values${conflict} returning *`;
  } else {
    const colList = joinFragments(
      ctx,
      columns.map((column) => sql`${sql(column)}`),
      ', ',
    );
    let select = sql`select ${joinFragments(ctx, values, ', ')}`;
    parents.forEach((parent, index) => {
      const from = sql`${sql(parent.cte)} as p${sql.unsafe(String(index))}`;
      select = index === 0
        ? sql`${select} from ${from}`
        : sql`${select}, ${from}`;
    });
    const guard = allOf(ctx, guards);
    if (guard !== undefined) select = sql`${select} where ${guard}`;
    body =
      sql`insert into ${target} (${colList}) ${select}${conflict} returning *`;
  }
  const root = addCte(ctx, chain, body);
  recordWrite(chain, model.meta.schema, model.meta.table, {
    cte: root,
    kind: 'insert',
    keyColumns: keyColumnsOf(model),
  });

  // The i18n shadow row: create always writes exactly one translation row
  // for the resolved lang (specs/i18n.md).
  if (model.meta.i18n !== undefined) {
    const lang = requireLang(ctx, model);
    const i18n = model.meta.i18n;
    const parentPk = columnOf(model, model.meta.primaryKey[0]).column;
    const cols: Fragment[] = [
      sql`${sql(i18n.parentColumn)}`,
      sql`${sql(i18n.langColumn)}`,
    ];
    const vals: Fragment[] = [sql`p.${sql(parentPk)}`, sql`${lang}::text`];
    for (const [prop, value] of partition.shadow) {
      const column = columnOf(model, prop);
      cols.push(sql`${sql(column.column)}`);
      vals.push(
        writeValue(ctx, column, value, [...at, prop], {
          scope: undefined,
          model: model.key,
        }),
      );
    }
    const shadow = addCte(
      ctx,
      chain,
      sql`insert into ${tableRef(ctx, i18n.schema, i18n.table)} (${
        joinFragments(ctx, cols, ', ')
      }) select ${joinFragments(ctx, vals, ', ')} from ${
        sql(root)
      } as p returning *`,
    );
    recordWrite(chain, i18n.schema, i18n.table, {
      cte: shadow,
      kind: 'insert',
      keyColumns: [i18n.parentColumn, i18n.langColumn],
    });
  }
  // (An untranslated model cannot fill the shadow partition — shadowProps is
  // only populated when meta.i18n exists, so no else branch is needed.)

  // Children, connects and through rows referencing the root.
  for (const [prop, relation, op] of partition.relations) {
    if (relation.kind === 'belongsTo') continue;
    applyCreateRelationOp(
      ctx,
      chain,
      model,
      prop,
      relation,
      op as Rec,
      [...at, prop],
      root,
    );
  }
  return root;
}

/** The `where`/`create` paths of a `connect: { where, create? }` object at
 * `at` — or, for the list forms, of its `index`-th entry. */
function connectPaths(
  at: Path,
  index?: number,
): { where: Path; create: Path } {
  return index === undefined
    ? { where: [...at, 'where'], create: [...at, 'create'] }
    : { where: [...at, 'where', index], create: [...at, 'create', index] };
}

/** The child-side link for a direct has* relation: child FK props ← parent
 * props. */
function childLink(
  cte: string,
  model: RuntimeModel,
  relation: RuntimeRelation,
): ParentLink {
  return {
    cte,
    model,
    pairs: relation.pairs.map((
      [localProp, targetProp],
    ) => [targetProp, localProp] as [string, string]),
  };
}

/** What a connect through the inverse of a polymorphic belongsTo does to
 * the discriminator (specs/polymorphic-relations.md "Writes"): one arm value
 * is written, so connecting a row re-arms it; with several, cosmo cannot
 * choose — the row keeps its value if it is in the arm, and does not match
 * otherwise. */
function connectArm(
  ctx: Ctx,
  target: RuntimeModel,
  scope: Scope,
  relation: RuntimeRelation,
  sets: Fragment[],
  preds: Fragment[],
): void {
  const arm = relation.arm;
  if (arm === undefined) return;
  if (arm.values.length > 1) {
    preds.push(armPredicate(ctx, scope, arm));
    return;
  }
  const column = columnOf(target, arm.column);
  sets.push(
    ctx.sql`${ctx.sql(column.column)} = ${
      asConstant(ctx, () =>
        writeValue(ctx, column, arm.values[0], [], {
          scope: undefined,
          model: target.key,
        }))
    }`,
  );
}

/** The refusal a connect's must-match check adds when the arm can keep a
 * row out (connectArm). */
function armHint(relation: RuntimeRelation): string | undefined {
  const arm = relation.arm;
  return arm === undefined || arm.values.length === 1
    ? undefined
    : `its ${arm.column} is not ${showArm(arm)}`;
}

/** A direct child's stamp: its one arm, when the relation has one. */
function childStamp(
  label: string,
  relation: RuntimeRelation,
): Stamp | undefined {
  return stampOf(label, relation.arm === undefined ? [] : [relation.arm]);
}

/** `UPDATE target SET fk = parent.pk WHERE unique AND live` — the to-many /
 * hasOne connect (attach an existing row by re-pointing its FK). */
function connectByFk(
  ctx: Ctx,
  chain: Chain,
  parentModel: RuntimeModel,
  relation: RuntimeRelation,
  target: RuntimeModel,
  parentCte: string,
  where: Rec,
  whereAt: Path,
  label: string,
): string {
  const { sql } = ctx;
  const scope = newScope(ctx, target);
  const sets = relation.pairs.map(([localProp, targetProp]) =>
    sql`${sql(columnOf(target, targetProp).column)} = (select ${
      sql(columnOf(parentModel, localProp).column)
    } from ${sql(parentCte)})`
  );
  const preds: Fragment[] = [uniquePredicate(ctx, scope, where, whereAt)];
  const soft = softDeletePredicate(ctx, scope, {});
  if (soft !== undefined) preds.push(soft);
  connectArm(ctx, target, scope, relation, sets, preds);
  const cte = addCte(
    ctx,
    chain,
    sql`update ${tableRef(ctx, target.meta.schema, target.meta.table)} as ${
      sql(scope.alias)
    } set ${joinFragments(ctx, sets, ', ')} where ${
      joinFragments(ctx, preds, ' and ')
    } returning ${sql(scope.alias)}.*`,
  );
  recordWrite(chain, target.meta.schema, target.meta.table, {
    cte,
    kind: 'upsert',
    keyColumns: keyColumnsOf(target),
  });
  addCheck(chain, cte, 1, label, armHint(relation));
  return cte;
}

/** Insert one through-join row: near columns from the parent CTE, far
 * columns from the resolved/created target CTE, plus the join payload. */
function insertJoinRow(
  ctx: Ctx,
  chain: Chain,
  parentModel: RuntimeModel,
  relation: RuntimeRelation,
  label: string,
  parentCte: string,
  targetCte: string,
  joinData: Rec | undefined,
  joinAt: Path,
  options: { onConflictNothing?: boolean } = {},
): string {
  const through = modelOf(ctx, relation.through!);
  const target = modelOf(ctx, relation.target);
  return createChain(ctx, chain, through, joinData ?? {}, joinAt, {
    parents: [
      {
        cte: parentCte,
        model: parentModel,
        pairs: relation.pairs.map((
          [localProp, throughProp],
        ) => [throughProp, localProp] as [string, string]),
      },
      {
        cte: targetCte,
        model: target,
        pairs: relation.targetPairs!.map((
          [throughProp, targetProp],
        ) => [throughProp, targetProp] as [string, string]),
      },
    ],
    onConflictNothing: options.onConflictNothing,
    stamp: stampOf(label, joinArms(relation)),
  });
}

/** One nested relation op inside a create payload (everything but the
 * belongsTo half, which fed the root's FK columns). */
function applyCreateRelationOp(
  ctx: Ctx,
  chain: Chain,
  model: RuntimeModel,
  prop: string,
  relation: RuntimeRelation,
  op: Rec,
  at: Path,
  root: string,
): void {
  const target = modelOf(ctx, relation.target);
  const label = `${model.key}.${prop}`;

  if (relation.kind === 'hasOne') {
    const entry = op as {
      create?: Rec;
      connect?: { where: Rec; create?: Rec };
    };
    if (entry.create !== undefined) {
      createChain(ctx, chain, target, entry.create, [...at, 'create'], {
        parents: [childLink(root, model, relation)],
        stamp: childStamp(label, relation),
      });
    }
    if (entry.connect !== undefined) {
      connectOrCreateByFk(
        ctx,
        chain,
        model,
        relation,
        target,
        root,
        entry.connect,
        connectPaths([...at, 'connect']),
        label,
      );
    }
    return;
  }

  if (relation.kind === 'hasMany') {
    const entry = op as {
      create?: { data: Rec[]; skipDuplicates?: boolean };
      connect?: { where: Rec[]; create?: Rec[] };
    };
    if (entry.connect !== undefined) {
      entry.connect.where.forEach((where, index) => {
        connectOrCreateByFk(
          ctx,
          chain,
          model,
          relation,
          target,
          root,
          {
            where,
            create: entry.connect!.create?.[index],
          },
          connectPaths([...at, 'connect'], index),
          label,
        );
      });
    }
    if (entry.create !== undefined) {
      entry.create.data.forEach((element, index) => {
        createChain(ctx, chain, target, element, [
          ...at,
          'create',
          'data',
          index,
        ], {
          parents: [childLink(root, model, relation)],
          onConflictNothing: entry.create!.skipDuplicates,
          stamp: childStamp(label, relation),
        });
      });
    }
    return;
  }

  if (relation.kind === 'hasOneThrough') {
    const entry = op as {
      create?: { relation: Rec; join?: Rec };
      connect?: { where: Rec; create?: { relation: Rec; join?: Rec } };
    };
    if (entry.create !== undefined) {
      const created = createChain(ctx, chain, target, entry.create.relation, [
        ...at,
        'create',
        'relation',
      ]);
      insertJoinRow(
        ctx,
        chain,
        model,
        relation,
        label,
        root,
        created,
        entry.create.join,
        [...at, 'create', 'join'],
      );
    }
    if (entry.connect !== undefined) {
      connectThrough(
        ctx,
        chain,
        model,
        relation,
        root,
        entry.connect,
        connectPaths([...at, 'connect']),
        label,
      );
    }
    return;
  }

  // hasManyThrough
  const entry = op as {
    create?: {
      data: { relation: Rec; join?: Rec }[];
      skipDuplicates?: boolean;
    };
    connect?: {
      where: Rec[];
      create?: { relation: Rec; join?: Rec }[];
    };
  };
  if (entry.connect !== undefined) {
    entry.connect.where.forEach((where, index) => {
      connectThrough(
        ctx,
        chain,
        model,
        relation,
        root,
        {
          where,
          create: entry.connect!.create?.[index],
        },
        connectPaths([...at, 'connect'], index),
        label,
      );
    });
  }
  if (entry.create !== undefined) {
    entry.create.data.forEach((element, index) => {
      const elementAt = [...at, 'create', 'data', index];
      const created = createChain(ctx, chain, target, element.relation, [
        ...elementAt,
        'relation',
      ], { onConflictNothing: entry.create!.skipDuplicates });
      insertJoinRow(
        ctx,
        chain,
        model,
        relation,
        label,
        root,
        created,
        element.join,
        [...elementAt, 'join'],
        { onConflictNothing: entry.create!.skipDuplicates },
      );
    });
  }
}

/** hasOne/hasMany `connect: { where, create? }` — attach by FK update, or
 * create the child already attached when it does not exist. */
function connectOrCreateByFk(
  ctx: Ctx,
  chain: Chain,
  model: RuntimeModel,
  relation: RuntimeRelation,
  target: RuntimeModel,
  root: string,
  connect: { where: Rec; create?: Rec },
  at: { where: Path; create: Path },
  label: string,
): void {
  const { sql } = ctx;
  if (connect.create === undefined) {
    connectByFk(
      ctx,
      chain,
      model,
      relation,
      target,
      root,
      connect.where,
      at.where,
      label,
    );
    return;
  }
  // connect-or-create: try the FK update; when nothing matched, insert the
  // child attached to the root.
  const scope = newScope(ctx, target);
  const sets = relation.pairs.map(([localProp, targetProp]) =>
    sql`${sql(columnOf(target, targetProp).column)} = (select ${
      sql(columnOf(model, localProp).column)
    } from ${sql(root)})`
  );
  const preds: Fragment[] = [
    uniquePredicate(ctx, scope, connect.where, at.where),
  ];
  const soft = softDeletePredicate(ctx, scope, {});
  if (soft !== undefined) preds.push(soft);
  connectArm(ctx, target, scope, relation, sets, preds);
  const updated = addCte(
    ctx,
    chain,
    sql`update ${tableRef(ctx, target.meta.schema, target.meta.table)} as ${
      sql(scope.alias)
    } set ${joinFragments(ctx, sets, ', ')} where ${
      joinFragments(ctx, preds, ' and ')
    } returning ${sql(scope.alias)}.*`,
  );
  recordWrite(chain, target.meta.schema, target.meta.table, {
    cte: updated,
    kind: 'upsert',
    keyColumns: keyColumnsOf(target),
  });
  createChain(ctx, chain, target, connect.create, at.create, {
    parents: [childLink(root, model, relation)],
    guards: [sql`not exists (select 1 from ${sql(updated)})`],
    stamp: childStamp(label, relation),
  });
}

/** Through connect: resolve the target (or create it), then insert the join
 * row linking parent and target. */
function connectThrough(
  ctx: Ctx,
  chain: Chain,
  model: RuntimeModel,
  relation: RuntimeRelation,
  root: string,
  connect: { where: Rec; create?: { relation: Rec; join?: Rec } },
  at: { where: Path; create: Path },
  label: string,
): void {
  const target = modelOf(ctx, relation.target);
  const guards: Fragment[] = [];
  const resolved = resolveConnect(
    ctx,
    chain,
    target,
    connect.create === undefined
      ? { where: connect.where }
      : { where: connect.where, create: connect.create.relation },
    { where: at.where, create: [...at.create, 'relation'] },
    label,
    guards,
  );
  insertJoinRow(
    ctx,
    chain,
    model,
    relation,
    label,
    root,
    resolved,
    connect.create?.join,
    [...at.create, 'join'],
  );
}

// ---------------------- row mutation (update / delete / restore) ----------

type RowAction =
  | { kind: 'update'; data: Rec; at: Path }
  | { kind: 'softDelete' }
  | { kind: 'hardDelete' }
  | { kind: 'restore' };

interface RowMutation {
  /** Matched rows: `__toid`/`__tid` addressing, the full pre-image, and
   * `__tr_*` fallback-resolved translated values when the action needs them. */
  sel: string;
  /** Post-action rows (RETURNING), or `sel` when the action wrote nothing to
   * the parent table (a translated-columns-only update). */
  out: string;
  /** The CTE whose cardinality the singular verbs guard on: present only
   * when the caller asked for the guard (`singular`), and the source of the
   * `__matched` count the close reports. */
  matched?: string;
  /** With `ifVersion`: the rows the addressing matches *before* the version
   * guard — the singular close reports `__present` off it, telling a
   * conflict from a miss (specs/timestamps-versions.md). The guard's value
   * itself stays out of the compiled shape: the executor reads it off the
   * query, so a cached statement reports the caller's own `expected`. */
  present?: string;
}

/** The claim form of a bulk verb (specs/row-locking.md), appended to the
 * sel CTE: `order by … limit $n for update [skip locked | nowait]`. With a
 * bound the pick is always locked — two claimants must not pick the same
 * rows before the action reaches them — and `lock` only chooses the wait
 * policy; without one, `lock` alone still locks the pick, so `skipLocked`
 * can skip rows another transaction holds. Neither knob given: today's
 * SQL, unchanged. `limit` is a value (specs/statement-cache.md); the rest
 * is shape. */
function claimClause(ctx: Ctx, scope: Scope, query: Rec): Fragment {
  const { sql } = ctx;
  const limit = query.limit;
  const lock = query.lock as Rec | undefined;
  if (query.orderBy !== undefined && limit === undefined) {
    throw new CosmoError(
      'cosmo: `orderBy` on a bulk mutation needs `limit` — an order without a bound changes nothing (specs/row-locking.md)',
    );
  }
  if (limit === undefined && lock === undefined) return sql``;
  let clause = sql``;
  if (limit !== undefined) {
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1) {
      throw new CosmoError('cosmo: `limit` must be a positive integer');
    }
    const order = buildOrder(ctx, scope, query.orderBy as Rec | undefined, [
      'orderBy',
    ]);
    if (order.length > 0) {
      clause = sql` order by ${
        joinFragments(
          ctx,
          order.map((item) =>
            sql`${item.expr} ${sql.unsafe(orderSuffix(item))}`
          ),
          ', ',
        )
      }`;
    }
    clause = sql`${clause} limit ${param(ctx, ['limit'], limit)}`;
  }
  return sql`${clause} for update of ${sql(scope.alias)}${
    lockWait(ctx, lock ?? {})
  }`;
}

/** The universal row-mutation primitive: a `sel` CTE matches rows through
 * the full read machinery (soft-delete visibility, i18n laterals, relation
 * predicates), the action addresses them by (tableoid, ctid), and update
 * payloads fan out into shadow upserts and nested relation ops. */
function mutateRows(
  ctx: Ctx,
  chain: Chain,
  model: RuntimeModel,
  options: {
    /** Extra predicates against the sel scope (unique where, parent joins). */
    extra?: (scope: Scope) => Fragment[];
    where?: Rec;
    /** Path of `where` in the query. */
    whereAt?: Path;
    flags: Rec;
    action: RowAction;
    /** The singular verbs' optimistic-lock guard. */
    ifVersion?: number;
    /** A verb whose `where` is a `UniqueWhere`: the action is guarded to the
     * case where the addressing matched exactly one row, so a unique the
     * database no longer has cannot turn one write into many
     * (specs/mutations.md "Singular cardinality"). */
    singular?: boolean;
    /** The bulk verbs' claim form (specs/row-locking.md): the query's
     * `limit` / `orderBy` / `lock`, applied to the sel CTE. */
    claim?: Rec;
  },
): RowMutation {
  const { sql } = ctx;
  const action = options.action;
  const dataAt: Path = action.kind === 'update' ? action.at : [];
  const partition = action.kind === 'update'
    ? partitionData(ctx, model, action.data, 'update', dataAt)
    : { scalars: [], shadow: [], relations: [] } as Partition;

  // belongsTo ops inside update data: `connect` re-points the root's own FK
  // (a parent SET); the bare payload updates the related row (after sel).
  const fkSets: [string, Fragment][] = [];
  const bareBelongsTo: [string, RuntimeRelation, Rec][] = [];
  const guards: Fragment[] = [];
  for (const [prop, relation, op] of partition.relations) {
    if (relation.kind !== 'belongsTo') continue;
    const entry = op as Rec;
    if ('connect' in entry) {
      const target = modelOf(ctx, relation.target);
      const resolved = resolveConnect(
        ctx,
        chain,
        target,
        entry.connect as { where: Rec; create?: Rec },
        connectPaths([...dataAt, prop, 'connect']),
        `${model.key}.${prop}`,
        guards,
      );
      for (const [localProp, targetProp] of relation.pairs) {
        fkSets.push([
          columnOf(model, localProp).column,
          sql`(select ${sql(columnOf(target, targetProp).column)} from ${
            sql(resolved)
          })`,
        ]);
      }
    } else {
      bareBelongsTo.push([prop, relation, entry]);
    }
  }

  // The sel CTE: matched rows + resolved translated values for the shadow
  // upsert's gap-fill (specs/i18n.md: unspecified columns copy from the
  // fallback-resolved row the caller was looking at).
  const scope = newScope(ctx, model);
  const preds: Fragment[] = [...(options.extra?.(scope) ?? [])];
  if (action.kind === 'restore') {
    // Restore addresses only soft-deleted rows (specs/soft-delete.md: the
    // verbs partition the row space).
    preds.push(sql`${colRef(ctx, scope, model.meta.deletedAt!)} is not null`);
  } else {
    const soft = softDeletePredicate(ctx, scope, options.flags);
    if (soft !== undefined) preds.push(soft);
  }
  const where = compileWhere(ctx, scope, options.where, options.whereAt ?? []);
  if (where !== undefined) preds.push(where);
  // The addressing without the version guard (unique where + visibility),
  // kept for `__present`; the guard itself joins the sel predicates.
  const presentPreds = [...preds];
  if (options.ifVersion !== undefined) {
    if (model.meta.version === undefined) {
      throw new CosmoError(
        `cosmo: ${model.key} has no Version column — \`ifVersion\` needs one (specs/timestamps-versions.md)`,
      );
    }
    preds.push(
      sql`${colRef(ctx, scope, model.meta.version)} = ${
        param(ctx, ['ifVersion'], options.ifVersion)
      }`,
    );
  }
  preds.push(...guards.splice(0));

  const transNeeded = model.meta.i18n === undefined
    ? []
    : model.meta.i18n.columns;
  const transItems = action.kind === 'update' && partition.shadow.length > 0
    ? transNeeded.map((prop) => {
      const column = columnOf(model, prop);
      return sql`${colRef(ctx, scope, prop)} as ${
        sql(`__tr_${column.column}`)
      }`;
    })
    : [];
  const i18n = i18nLateral(ctx, scope);
  const from = i18n === undefined
    ? scopeFrom(ctx, scope)
    : sql`${scopeFrom(ctx, scope)} ${i18n}`;
  let selBody = sql`select ${sql(scope.alias)}.tableoid as __toid, ${
    sql(scope.alias)
  }.ctid as __tid, ${sql(scope.alias)}.*${
    transItems.length === 0
      ? sql``
      : sql`, ${joinFragments(ctx, transItems, ', ')}`
  } from ${from}`;
  const wherePart = allOf(ctx, preds);
  if (wherePart !== undefined) selBody = sql`${selBody} where ${wherePart}`;
  if (options.claim !== undefined) {
    selBody = sql`${selBody}${claimClause(ctx, scope, options.claim)}`;
  }
  const sel = addCte(ctx, chain, selBody);
  // Only the singular verbs pass `ifVersion`, and their `extra` always
  // carries the unique predicate — presentPreds is never empty here.
  const present = options.ifVersion === undefined ? undefined : addCte(
    ctx,
    chain,
    sql`select 1 from ${from} where ${
      joinFragments(ctx, presentPreds, ' and ')
    }`,
  );

  // The parent-table action.
  const alias = nextAlias(ctx, 'u');
  const table = tableRef(ctx, model.meta.schema, model.meta.table);
  // `UniqueWhere` is a type-level promise about the database, and a dropped
  // constraint breaks it without breaking the query: the addressing would
  // then match several rows and the write would hit all of them. One
  // uncorrelated count over the CTE the addressing already built keeps the
  // statement to a single row or none (specs/mutations.md "Singular
  // cardinality"); the close reports the count so the executor can tell a
  // stale unique from a plain miss.
  const only = options.singular === true
    ? sql` and (select count(*) from ${sql(sel)}) = 1`
    : sql``;
  const addressed = sql`(${sql(alias)}.tableoid, ${
    sql(alias)
  }.ctid) in (select __toid, __tid from ${sql(sel)})${only}`;
  let out = sel;
  if (action.kind === 'hardDelete') {
    out = addCte(
      ctx,
      chain,
      sql`delete from ${table} as ${sql(alias)} where ${addressed} returning ${
        sql(alias)
      }.*`,
    );
    recordWrite(chain, model.meta.schema, model.meta.table, {
      cte: out,
      kind: 'delete',
      keyColumns: keyColumnsOf(model),
    });
  } else {
    const sets: Fragment[] = ownedSets(ctx, model, alias);
    if (action.kind === 'softDelete' || action.kind === 'restore') {
      const column = columnOf(model, model.meta.deletedAt!);
      sets.push(
        action.kind === 'softDelete'
          ? sql`${sql(column.column)} = now()`
          : sql`${sql(column.column)} = null`,
      );
    }
    // References read the row through the UPDATE's own alias — the version
    // the statement writes, as Postgres's `set a = b` does; a translated
    // prop, which no FROM item can join to it, through a correlated pick
    // (specs/column-refs.md "Writes").
    const row: Scope = {
      model,
      alias,
      shadow: (prop) => shadowRead(ctx, row, prop),
    };
    for (const [prop, value] of partition.scalars) {
      const column = columnOf(model, prop);
      sets.push(
        sql`${sql(column.column)} = ${
          updateValue(
            ctx,
            column,
            sql`${sql(alias)}.${sql(column.column)}`,
            value,
            [...dataAt, prop],
            { scope: row, model: model.key },
          )
        }`,
      );
    }
    for (const [column, value] of fkSets) {
      sets.push(sql`${sql(column)} = ${value}`);
    }
    if (sets.length > 0) {
      out = addCte(
        ctx,
        chain,
        sql`update ${table} as ${sql(alias)} set ${
          joinFragments(ctx, sets, ', ')
        } where ${addressed} returning ${sql(alias)}.*`,
      );
      recordWrite(chain, model.meta.schema, model.meta.table, {
        cte: out,
        kind: 'upsert',
        keyColumns: keyColumnsOf(model),
        old: sel,
      });
    }
  }

  // The i18n shadow upsert (specs/i18n.md: update upserts the resolved
  // lang's row; a fresh insert copies unspecified columns from the
  // fallback-resolved values).
  if (partition.shadow.length > 0) {
    const lang = requireLang(ctx, model);
    const i18nMeta = model.meta.i18n!;
    const parentPk = columnOf(model, model.meta.primaryKey[0]).column;
    const specified = new Map(partition.shadow);
    const cols: Fragment[] = [
      sql`${sql(i18nMeta.parentColumn)}`,
      sql`${sql(i18nMeta.langColumn)}`,
    ];
    const vals: Fragment[] = [sql`s.${sql(parentPk)}`, sql`${lang}::text`];
    const conflictSets: Fragment[] = [];
    const translated = (prop: string) =>
      sql`s.${sql(`__tr_${columnOf(model, prop).column}`)}`;
    // References here read `sel`'s copy of the row, the translated props as
    // it resolved them — the snapshot the gap-fill reads too.
    const source: Scope = { model, alias: 's', shadow: translated };
    for (const prop of i18nMeta.columns) {
      const column = columnOf(model, prop);
      const current = translated(prop);
      cols.push(sql`${sql(column.column)}`);
      if (specified.has(prop)) {
        vals.push(
          updateValue(
            ctx,
            column,
            current,
            specified.get(prop),
            [...dataAt, prop],
            { scope: source, model: model.key },
          ),
        );
        conflictSets.push(
          sql`${sql(column.column)} = excluded.${sql(column.column)}`,
        );
      } else {
        vals.push(current);
      }
    }
    const shadow = addCte(
      ctx,
      chain,
      sql`insert into ${tableRef(ctx, i18nMeta.schema, i18nMeta.table)} (${
        joinFragments(ctx, cols, ', ')
      }) select ${joinFragments(ctx, vals, ', ')} from ${sql(sel)} as s${
        options.singular === true
          ? sql` where (select count(*) from ${sql(sel)}) = 1`
          : sql``
      } on conflict (${sql(i18nMeta.parentColumn)}, ${
        sql(i18nMeta.langColumn)
      }) do update set ${joinFragments(ctx, conflictSets, ', ')} returning *`,
    );
    recordWrite(chain, i18nMeta.schema, i18nMeta.table, {
      cte: shadow,
      kind: 'upsert',
      keyColumns: [i18nMeta.parentColumn, i18nMeta.langColumn],
    });
  }

  // Bare belongsTo updates and the has*/through nested ops, keyed on the
  // post-action rows.
  for (const [prop, relation, entry] of bareBelongsTo) {
    const target = modelOf(ctx, relation.target);
    applyUpdateData(
      ctx,
      chain,
      target,
      entry,
      [...dataAt, prop],
      (targetScope) => [
        rowIn(
          ctx,
          targetScope,
          target,
          relation.pairs.map((
            [localProp, targetProp],
          ) => [targetProp, localProp] as [string, string]),
          out,
          model,
        ),
      ],
    );
  }
  for (const [prop, relation, op] of partition.relations) {
    if (relation.kind === 'belongsTo') continue;
    applyUpdateRelationOp(
      ctx,
      chain,
      model,
      prop,
      relation,
      op as Rec,
      [...dataAt, prop],
      out,
    );
  }
  const matched = options.singular === true ? { matched: sel } : {};
  return present === undefined
    ? { sel, out, ...matched }
    : { sel, out, present, ...matched };
}

/** `(child cols…) in (select parent cols… from cte)` — the multi-row-safe
 * parent join for nested ops. Pairs are [childProp, parentProp]. */
function rowIn(
  ctx: Ctx,
  scope: Scope,
  model: RuntimeModel,
  pairs: [string, string][],
  parentCte: string,
  parentModel: RuntimeModel,
): Fragment {
  const { sql } = ctx;
  const childCols = pairs.map(([childProp]) =>
    sql`${sql(scope.alias)}.${sql(columnOf(model, childProp).column)}`
  );
  const parentCols = pairs.map(([, parentProp]) =>
    sql`p.${sql(columnOf(parentModel, parentProp).column)}`
  );
  return sql`(${joinFragments(ctx, childCols, ', ')}) in (select ${
    joinFragments(ctx, parentCols, ', ')
  } from ${sql(parentCte)} as p)`;
}

/** Recurse an UpdatePayload against rows matched by `extra` — the nested
 * `update`/bare-belongsTo entry point. */
function applyUpdateData(
  ctx: Ctx,
  chain: Chain,
  model: RuntimeModel,
  data: Rec,
  dataAt: Path,
  extra: (scope: Scope) => Fragment[],
  where?: Rec,
  whereAt?: Path,
): RowMutation {
  return mutateRows(ctx, chain, model, {
    extra,
    where,
    whereAt,
    flags: {},
    action: { kind: 'update', data, at: dataAt },
  });
}

/** One nested relation op inside an update payload (the has-and-through
 * kinds). Fixed application order: set, disconnect, connect, create,
 * update, delete. */
function applyUpdateRelationOp(
  ctx: Ctx,
  chain: Chain,
  model: RuntimeModel,
  prop: string,
  relation: RuntimeRelation,
  op: Rec,
  at: Path,
  parentCte: string,
): void {
  const { sql } = ctx;
  const target = modelOf(ctx, relation.target);
  const label = `${model.key}.${prop}`;
  const direct = relation.kind === 'hasOne' || relation.kind === 'hasMany';
  const link = childLink(parentCte, model, relation);
  const parentJoin = (scope: Scope) =>
    withArm(
      ctx,
      rowIn(ctx, scope, target, link.pairs, parentCte, model),
      scope,
      relation.arm,
    );

  if (direct) {
    const entry = op as {
      set?: Rec[];
      disconnect?: Rec;
      connect?: { where: Rec | Rec[]; create?: Rec | Rec[] };
      create?: Rec | { data: Rec[]; skipDuplicates?: boolean };
      update?: Rec | { where: Rec; data: Rec };
      delete?: Rec;
    };
    if (entry.set !== undefined) {
      // Full replacement membership (specs/unique.md): detach everything not
      // in the list, then attach the list.
      detachChildren(ctx, chain, relation, target, (scope) => {
        const preds = [parentJoin(scope)];
        if (entry.set!.length > 0) {
          const spared = entry.set!.map((where, index) =>
            sql`not (${
              uniquePredicate(ctx, scope, where, [...at, 'set', index])
            })`
          );
          preds.push(joinFragments(ctx, spared, ' and '));
        }
        return preds;
      });
      entry.set.forEach((where, index) => {
        connectByFk(
          ctx,
          chain,
          model,
          relation,
          target,
          parentCte,
          where,
          [...at, 'set', index],
          label,
        );
      });
    }
    if (entry.disconnect !== undefined) {
      detachChildren(ctx, chain, relation, target, (scope) => {
        const preds = [parentJoin(scope)];
        const soft = softDeletePredicate(ctx, scope, {});
        if (soft !== undefined) preds.push(soft);
        const where = compileWhere(ctx, scope, entry.disconnect, [
          ...at,
          'disconnect',
        ]);
        if (where !== undefined) preds.push(where);
        return preds;
      });
    }
    if (entry.connect !== undefined) {
      const listed = Array.isArray(entry.connect.where);
      const wheres = Array.isArray(entry.connect.where)
        ? entry.connect.where
        : [entry.connect.where];
      const creates = entry.connect.create === undefined
        ? []
        : Array.isArray(entry.connect.create)
        ? entry.connect.create
        : [entry.connect.create];
      wheres.forEach((where, index) => {
        connectOrCreateByFk(
          ctx,
          chain,
          model,
          relation,
          target,
          parentCte,
          {
            where,
            create: creates[index],
          },
          connectPaths([...at, 'connect'], listed ? index : undefined),
          label,
        );
      });
    }
    if (entry.create !== undefined) {
      if (relation.kind === 'hasOne') {
        createChain(
          ctx,
          chain,
          target,
          entry.create as Rec,
          [...at, 'create'],
          {
            parents: [link],
            stamp: childStamp(label, relation),
          },
        );
      } else {
        const scoped = entry.create as {
          data: Rec[];
          skipDuplicates?: boolean;
        };
        scoped.data.forEach((element, index) => {
          createChain(ctx, chain, target, element, [
            ...at,
            'create',
            'data',
            index,
          ], {
            parents: [link],
            onConflictNothing: scoped.skipDuplicates,
            stamp: childStamp(label, relation),
          });
        });
      }
    }
    if (entry.update !== undefined) {
      const isScoped = relation.kind === 'hasMany';
      const scoped = entry.update as { where?: Rec; data?: Rec };
      applyUpdateData(
        ctx,
        chain,
        target,
        isScoped ? scoped.data as Rec : entry.update as Rec,
        isScoped ? [...at, 'update', 'data'] : [...at, 'update'],
        (scope) => {
          const preds = [parentJoin(scope)];
          const soft = softDeletePredicate(ctx, scope, {});
          if (soft !== undefined) preds.push(soft);
          return preds;
        },
        isScoped ? scoped.where : undefined,
        [...at, 'update', 'where'],
      );
    }
    if (entry.delete !== undefined) {
      mutateRows(ctx, chain, target, {
        extra: (scope) => [parentJoin(scope)],
        where: entry.delete,
        whereAt: [...at, 'delete'],
        flags: {},
        action: target.meta.deletedAt === undefined
          ? { kind: 'hardDelete' }
          : { kind: 'softDelete' },
      });
    }
    return;
  }

  // Through kinds.
  const through = modelOf(ctx, relation.through!);
  // This relation's join rows: the parent's, and — when an end is
  // polymorphic — only the ones naming the owner's and the target's types.
  // Every join-row selection below starts here, so a `set` or a delete
  // never reaches another arm's rows that share the key.
  const throughParentJoin = (scope: Scope) => {
    let joined = rowIn(
      ctx,
      scope,
      through,
      relation.pairs.map((
        [localProp, throughProp],
      ) => [throughProp, localProp] as [string, string]),
      parentCte,
      model,
    );
    for (const arm of joinArms(relation)) {
      joined = withArm(ctx, joined, scope, arm);
    }
    return joined;
  };
  const farJoin = (joinScope: Scope, targetScope: Scope) =>
    joinFragments(
      ctx,
      relation.targetPairs!.map(([throughProp, targetProp]) =>
        sql`${colRef(ctx, joinScope, throughProp)} = ${
          colRef(ctx, targetScope, targetProp)
        }`
      ),
      ' and ',
    );
  /** Join rows for this parent whose target matches `where` (at `whereAt`). */
  const joinRowPreds =
    (where: Rec | undefined, whereAt: Path) => (joinScope: Scope) => {
      const targetScope = newScope(ctx, target);
      const targetPreds: Fragment[] = [farJoin(joinScope, targetScope)];
      const soft = softDeletePredicate(ctx, targetScope, {});
      if (soft !== undefined) targetPreds.push(soft);
      const compiled = compileWhere(ctx, targetScope, where, whereAt);
      if (compiled !== undefined) targetPreds.push(compiled);
      const i18n = i18nLateral(ctx, targetScope);
      const from = i18n === undefined
        ? scopeFrom(ctx, targetScope)
        : sql`${scopeFrom(ctx, targetScope)} ${i18n}`;
      return [
        throughParentJoin(joinScope),
        sql`exists (select 1 from ${from} where ${
          joinFragments(ctx, targetPreds, ' and ')
        })`,
      ];
    };
  /** Targets reachable from this parent through the join table. */
  const reachableTargets = (targetScope: Scope) => {
    const joinScope = newScope(ctx, through);
    return [
      sql`exists (select 1 from ${scopeFrom(ctx, joinScope)} where ${
        farJoin(joinScope, targetScope)
      } and ${throughParentJoin(joinScope)})`,
    ];
  };

  const entry = op as {
    set?: Rec[];
    disconnect?: Rec;
    connect?: { where: Rec | Rec[]; create?: unknown };
    create?: { relation: Rec; join?: Rec } | {
      data: { relation: Rec; join?: Rec }[];
      skipDuplicates?: boolean;
    };
    update?: Rec | {
      where: Rec;
      data: { relation: Rec; join?: Rec };
      create?: Rec[];
    };
    delete?: Rec;
  };

  if (entry.set !== undefined) {
    // Delete join rows whose target is not in the membership list, then
    // connect the list (idempotently — ON CONFLICT DO NOTHING).
    mutateRows(ctx, chain, through, {
      extra: (joinScope) => {
        const preds = [throughParentJoin(joinScope)];
        if (entry.set!.length > 0) {
          const targetScope = newScope(ctx, target);
          const uniques = entry.set!.map((where, index) =>
            uniquePredicate(ctx, targetScope, where, [...at, 'set', index])
          );
          preds.push(
            sql`not exists (select 1 from ${
              scopeFrom(ctx, targetScope)
            } where ${farJoin(joinScope, targetScope)} and (${
              joinFragments(ctx, uniques, ' or ')
            }))`,
          );
        }
        return preds;
      },
      flags: {},
      action: { kind: 'hardDelete' },
    });
    entry.set.forEach((where, index) => {
      const guards: Fragment[] = [];
      const setAt = [...at, 'set', index];
      const resolved = resolveConnect(
        ctx,
        chain,
        target,
        { where },
        { where: setAt, create: setAt },
        label,
        guards,
      );
      insertJoinRow(
        ctx,
        chain,
        model,
        relation,
        label,
        parentCte,
        resolved,
        undefined,
        setAt,
        { onConflictNothing: true },
      );
    });
  }
  if (entry.disconnect !== undefined) {
    mutateRows(ctx, chain, through, {
      extra: joinRowPreds(entry.disconnect, [...at, 'disconnect']),
      flags: {},
      action: { kind: 'hardDelete' },
    });
  }
  if (entry.connect !== undefined) {
    const listed = Array.isArray(entry.connect.where);
    const wheres = Array.isArray(entry.connect.where)
      ? entry.connect.where
      : [entry.connect.where];
    const creates = entry.connect.create === undefined
      ? []
      : Array.isArray(entry.connect.create)
      ? entry.connect.create as { relation: Rec; join?: Rec }[]
      : [entry.connect.create as { relation: Rec; join?: Rec }];
    wheres.forEach((where, index) => {
      connectThrough(
        ctx,
        chain,
        model,
        relation,
        parentCte,
        {
          where,
          create: creates[index],
        },
        connectPaths([...at, 'connect'], listed ? index : undefined),
        label,
      );
    });
  }
  if (entry.create !== undefined) {
    const scoped = entry.create as {
      data?: { relation: Rec; join?: Rec }[];
      skipDuplicates?: boolean;
    };
    const elements = scoped.data === undefined
      ? [[entry.create as { relation: Rec; join?: Rec }, [...at, 'create']]]
      : scoped.data.map((
        element,
        index,
      ) => [element, [...at, 'create', 'data', index]]);
    for (
      const [element, elementAt] of elements as [
        { relation: Rec; join?: Rec },
        Path,
      ][]
    ) {
      const created = createChain(ctx, chain, target, element.relation, [
        ...elementAt,
        'relation',
      ], { onConflictNothing: scoped.skipDuplicates });
      insertJoinRow(
        ctx,
        chain,
        model,
        relation,
        label,
        parentCte,
        created,
        element.join,
        [...elementAt, 'join'],
        { onConflictNothing: scoped.skipDuplicates },
      );
    }
  }
  if (entry.update !== undefined) {
    const isScoped = relation.kind === 'hasManyThrough';
    const scoped = entry.update as {
      where?: Rec;
      data?: { relation: Rec; join?: Rec };
      create?: Rec[];
    };
    const relationData = isScoped ? scoped.data!.relation : entry.update as Rec;
    const targetMutation = mutateRows(ctx, chain, target, {
      extra: (scope) => {
        const preds = reachableTargets(scope);
        const soft = softDeletePredicate(ctx, scope, {});
        if (soft !== undefined) preds.push(soft);
        return preds;
      },
      where: isScoped ? scoped.where : undefined,
      whereAt: [...at, 'update', 'where'],
      flags: {},
      action: {
        kind: 'update',
        data: relationData,
        at: isScoped
          ? [...at, 'update', 'data', 'relation']
          : [...at, 'update'],
      },
    });
    if (isScoped && scoped.data!.join !== undefined) {
      mutateRows(ctx, chain, through, {
        extra: joinRowPreds(scoped.where, [...at, 'update', 'where']),
        flags: {},
        action: {
          kind: 'update',
          data: scoped.data!.join,
          at: [...at, 'update', 'data', 'join'],
        },
      });
    }
    if (isScoped && scoped.create !== undefined) {
      // The upsert-flavored nested update (src/types/inputs.ts): when the
      // scoped update matched nothing, create these rows instead.
      const guard = sql`not exists (select 1 from ${sql(targetMutation.sel)})`;
      scoped.create.forEach((element, index) => {
        const elementAt = [...at, 'update', 'create', index];
        const created = createChain(ctx, chain, target, element, elementAt, {
          guards: [guard],
        });
        insertJoinRow(
          ctx,
          chain,
          model,
          relation,
          label,
          parentCte,
          created,
          undefined,
          elementAt,
        );
      });
    }
  }
  if (entry.delete !== undefined) {
    if (target.meta.deletedAt !== undefined) {
      // Soft-deletable targets: hide the rows, keep the join rows for
      // restore (specs/soft-delete.md: no cascade in either direction).
      mutateRows(ctx, chain, target, {
        extra: (scope) => {
          const preds = reachableTargets(scope);
          const soft = softDeletePredicate(ctx, scope, {});
          if (soft !== undefined) preds.push(soft);
          return preds;
        },
        where: entry.delete,
        whereAt: [...at, 'delete'],
        flags: {},
        action: { kind: 'softDelete' },
      });
    } else {
      // Hard-delete the targets and their join rows in one chain; FK checks
      // settle at statement end, after both CTEs ran.
      const targetMutation = mutateRows(ctx, chain, target, {
        extra: reachableTargets,
        where: entry.delete,
        whereAt: [...at, 'delete'],
        flags: {},
        action: { kind: 'hardDelete' },
      });
      mutateRows(ctx, chain, through, {
        extra: (joinScope) => [
          throughParentJoin(joinScope),
          rowIn(
            ctx,
            joinScope,
            through,
            relation.targetPairs!.map((
              [throughProp, targetProp],
            ) => [throughProp, targetProp] as [string, string]),
            targetMutation.out,
            target,
          ),
        ],
        flags: {},
        action: { kind: 'hardDelete' },
      });
    }
  }
}

/** SET the relation's FK columns to NULL on matching children (hasMany
 * `disconnect`/`set`). A NOT NULL FK fails in the database — the honest
 * error. */
function detachChildren(
  ctx: Ctx,
  chain: Chain,
  relation: RuntimeRelation,
  target: RuntimeModel,
  preds: (scope: Scope) => Fragment[],
): void {
  const { sql } = ctx;
  const scope = newScope(ctx, target);
  const sets = relation.pairs.map(([, targetProp]) =>
    sql`${sql(columnOf(target, targetProp).column)} = null`
  );
  const cte = addCte(
    ctx,
    chain,
    sql`update ${tableRef(ctx, target.meta.schema, target.meta.table)} as ${
      sql(scope.alias)
    } set ${joinFragments(ctx, sets, ', ')} where ${
      joinFragments(ctx, preds(scope), ' and ')
    } returning ${sql(scope.alias)}.*`,
  );
  recordWrite(chain, target.meta.schema, target.meta.table, {
    cte,
    kind: 'upsert',
    keyColumns: keyColumnsOf(target),
  });
}

// ---------------------- self-write images ----------------------

/** The image columns for every written table the context watches
 * (specs/subscription-selfwrite.md): per table and kind, one jsonb array
 * over the `union all` of the relevant CTEs, each row rendered by
 * `to_jsonb` so CTEs with differing extra columns (a `sel` with `__tr_*`
 * items) still union. `cap + 1` rows lets the runtime tell "over the cap"
 * from "exactly at it". */
function imageColumns(
  ctx: Ctx,
  chain: Chain,
): { items: Fragment[]; images: ImageColumn[] } {
  const { sql } = ctx;
  const items: Fragment[] = [];
  const images: ImageColumn[] = [];
  const watch = ctx.selfWrite;
  if (watch === undefined) return { items, images };
  for (const [key, writes] of chain.writes) {
    const dot = key.indexOf('.');
    const schema = key.slice(0, dot);
    const table = key.slice(dot + 1);
    if (!watch.watched(schema, table)) continue;
    const groups = new Map<ImageColumn['kind'], string[]>();
    const group = (kind: ImageColumn['kind'], cte: string) =>
      groups.set(kind, [...(groups.get(kind) ?? []), cte]);
    for (const write of writes) {
      if (write.kind === 'insert') group('ins', write.cte);
      else if (write.kind === 'delete') group('del', write.cte);
      else if (write.old !== undefined) {
        group('new', write.cte);
        group('old', write.old);
      } else group('upd', write.cte);
    }
    const base = nextAlias(ctx, '__sw');
    for (const [kind, ctes] of groups) {
      const alias = `${base}_${kind}`;
      const rows = joinFragments(
        ctx,
        ctes.map((cte) => sql`select to_jsonb(s) as j from ${sql(cte)} as s`),
        ' union all ',
      );
      items.push(
        sql`(select coalesce(jsonb_agg(x.j), '[]'::jsonb) from (${rows} limit ${
          constant(watch.cap + 1)
        }) as x) as ${sql(alias)}`,
      );
      images.push({ schema, table, alias, kind, key: writes[0].keyColumns });
    }
  }
  return { items, images };
}

// ---------------------- read-back ----------------------

/** The snapshot ∪ CTE-delta source for one written table. */
function overrideFor(
  ctx: Ctx,
  schema: string,
  table: string,
  writes: Write[],
): Fragment {
  const { sql } = ctx;
  let base = sql`select b.* from ${sql(schema)}.${sql(table)} as b`;
  const exclusions: Fragment[] = [];
  for (const write of writes) {
    if (write.kind === 'insert') continue;
    const match = write.keyColumns.map((column) =>
      sql`x.${sql(column)} = b.${sql(column)}`
    );
    exclusions.push(
      sql`not exists (select 1 from ${sql(write.cte)} as x where ${
        joinFragments(ctx, match, ' and ')
      })`,
    );
  }
  if (exclusions.length > 0) {
    base = sql`${base} where ${joinFragments(ctx, exclusions, ' and ')}`;
  }
  const unions = writes
    .filter((write) => write.kind !== 'delete')
    .map((write) => sql`select * from ${sql(write.cte)}`);
  return joinFragments(ctx, [base, ...unions], ' union all ');
}

function buildOverrides(ctx: Ctx, chain: Chain): void {
  const overrides = new Map<string, Fragment>();
  for (const [key, writes] of chain.writes) {
    const dot = key.indexOf('.');
    overrides.set(
      key,
      overrideFor(ctx, key.slice(0, dot), key.slice(dot + 1), writes),
    );
  }
  ctx.tableOverrides = overrides;
}

/** Close a singular mutation with its read-back: the mutated row projected
 * through the read compiler over the chain's post-state, plus the check
 * counts and a found flag on a constant spine row (readable even when the
 * mutation matched nothing). */
function closeSingular(
  ctx: Ctx,
  chain: Chain,
  model: RuntimeModel,
  query: Rec,
  rootFrom: Fragment,
  present?: string,
  matched?: string,
): CompiledMutation {
  const { sql } = ctx;
  buildOverrides(ctx, chain);
  const scope = newScope(ctx, model);
  const level: Rec = {
    select: query.select,
    omit: query.omit,
    include: query.include,
    // The mutated row is projected regardless of its (new) visibility — a
    // soft delete returns the now-deleted row.
    withDeleted: true,
  };
  const core = buildLevelCore(
    ctx,
    scope,
    level,
    'native',
    [],
    sql`(${rootFrom}) as ${sql(scope.alias)}`,
  );
  const spine: Fragment[] = [
    sql`exists (select 1 from (${rootFrom}) as f) as __found`,
  ];
  if (present !== undefined) {
    spine.push(sql`exists (select 1 from ${sql(present)}) as __present`);
  }
  // How many rows the `UniqueWhere` addressed: `1` on every healthy schema,
  // and the one number that tells a stale unique from a plain miss when the
  // cardinality guard held the write back (specs/mutations.md "Singular
  // cardinality").
  if (matched !== undefined) {
    spine.push(sql`(select count(*) from ${sql(matched)}) as __matched`);
  }
  for (const check of chain.checks) {
    spine.push(
      sql`(select count(*) from ${sql(check.cte)}) as ${sql(check.alias)}`,
    );
  }
  const { items, images } = imageColumns(ctx, chain);
  spine.push(...items);
  const statement = assemble(
    ctx,
    chain,
    sql`select ${
      joinFragments(ctx, spine, ', ')
    }, q.* from (select 1) as __one left join (${core.query}) as q on true`,
  );
  return {
    statement,
    plan: core.plan,
    checks: chain.checks,
    images,
    // `matched` is set for the singular verbs alone, and every one of them
    // takes a `UniqueWhere` — so the columns the guard names are always
    // there to name.
    ...(matched === undefined
      ? {}
      : { unique: Object.keys(query.where as Rec) }),
    cap: ctx.selfWrite?.cap ?? 0,
    tables: [...chain.writes.keys()],
  };
}

/** Close a bulk mutation with its count (+ checks). */
function closeCount(
  ctx: Ctx,
  chain: Chain,
  count: Fragment,
): CompiledMutation {
  const { sql } = ctx;
  const items: Fragment[] = [sql`${count} as n`];
  for (const check of chain.checks) {
    items.push(
      sql`(select count(*) from ${sql(check.cte)}) as ${sql(check.alias)}`,
    );
  }
  const imaged = imageColumns(ctx, chain);
  items.push(...imaged.items);
  return {
    statement: assemble(
      ctx,
      chain,
      sql`select ${joinFragments(ctx, items, ', ')}`,
    ),
    checks: chain.checks,
    images: imaged.images,
    cap: ctx.selfWrite?.cap ?? 0,
    tables: [...chain.writes.keys()],
  };
}

// ---------------------- the compiled surfaces ----------------------

/** `skipDuplicates` on a singular create is the createMany stream's per-row
 * form (stream.ts) — a shape bit of the row query. */
export function compileCreate(
  ctx: Ctx,
  model: RuntimeModel,
  query: Rec,
): CompiledMutation {
  const chain = newChain();
  const root = createChain(ctx, chain, model, query.data as Rec, ['data'], {
    onConflictNothing: query.skipDuplicates === true,
  });
  return closeSingular(
    ctx,
    chain,
    model,
    query,
    ctx.sql`select * from ${ctx.sql(root)}`,
  );
}

export function compileUpdate(
  ctx: Ctx,
  model: RuntimeModel,
  query: Rec,
): CompiledMutation {
  const chain = newChain();
  const mutation = mutateRows(ctx, chain, model, {
    extra: (scope) => [
      uniquePredicate(ctx, scope, query.where as Rec, ['where']),
    ],
    flags: query,
    action: { kind: 'update', data: query.data as Rec, at: ['data'] },
    ifVersion: query.ifVersion as number | undefined,
    singular: true,
  });
  return closeSingular(
    ctx,
    chain,
    model,
    query,
    ctx.sql`select ${physicalColumns(ctx, model)} from ${
      ctx.sql(mutation.out)
    }`,
    mutation.present,
    mutation.matched,
  );
}

export function compileUpsert(
  ctx: Ctx,
  model: RuntimeModel,
  query: Rec,
): CompiledMutation {
  const { sql } = ctx;
  const chain = newChain();
  const mutation = mutateRows(ctx, chain, model, {
    extra: (scope) => [
      uniquePredicate(ctx, scope, query.where as Rec, ['where']),
    ],
    flags: query,
    action: { kind: 'update', data: query.update as Rec, at: ['update'] },
    ifVersion: query.ifVersion as number | undefined,
    singular: true,
  });
  // The create branch runs exactly when the (visibility-scoped) update
  // matched nothing — a soft-deleted row without withDeleted looks missing,
  // so create runs (specs/soft-delete.md edge cases). With `ifVersion` it
  // keys on the row's presence instead: a present row with another version
  // creates nothing and the close reports the conflict.
  const created = createChain(ctx, chain, model, query.create as Rec, [
    'create',
  ], {
    guards: [
      sql`not exists (select 1 from ${sql(mutation.present ?? mutation.sel)})`,
    ],
  });
  const cols = physicalColumns(ctx, model);
  return closeSingular(
    ctx,
    chain,
    model,
    query,
    sql`select ${cols} from ${
      sql(mutation.out)
    } union all select ${cols} from ${sql(created)}`,
    mutation.present,
    mutation.matched,
  );
}

export function compileDelete(
  ctx: Ctx,
  model: RuntimeModel,
  query: Rec,
): CompiledMutation {
  const chain = newChain();
  const hard = model.meta.deletedAt === undefined || query.force === true;
  const mutation = mutateRows(ctx, chain, model, {
    extra: (scope) => [
      uniquePredicate(ctx, scope, query.where as Rec, ['where']),
    ],
    flags: query,
    action: { kind: hard ? 'hardDelete' : 'softDelete' },
    ifVersion: query.ifVersion as number | undefined,
    singular: true,
  });
  return closeSingular(
    ctx,
    chain,
    model,
    query,
    ctx.sql`select ${physicalColumns(ctx, model)} from ${
      ctx.sql(mutation.out)
    }`,
    mutation.present,
    mutation.matched,
  );
}

export function compileRestore(
  ctx: Ctx,
  model: RuntimeModel,
  query: Rec,
): CompiledMutation {
  const chain = newChain();
  const mutation = mutateRows(ctx, chain, model, {
    extra: (scope) => [
      uniquePredicate(ctx, scope, query.where as Rec, ['where']),
    ],
    flags: {},
    action: { kind: 'restore' },
    ifVersion: query.ifVersion as number | undefined,
    singular: true,
  });
  return closeSingular(
    ctx,
    chain,
    model,
    query,
    ctx.sql`select ${physicalColumns(ctx, model)} from ${
      ctx.sql(mutation.out)
    }`,
    mutation.present,
    mutation.matched,
  );
}

/** Most elements one per-row `createMany` statement holds
 * (specs/mutations.md "`createMany` at scale"): each is a chain of its own,
 * and Postgres plans a statement's CTEs in time that grows faster than
 * their count. */
export const PER_ROW_CHUNK = 100;

/** The most bind parameters one statement carries: the protocol counts
 * them in an int16 (65,535), and the driver refuses 65,534 and up
 * (`MAX_PARAMETERS_EXCEEDED`). */
export const PARAM_CEILING = 65_533;

/** Whether an element takes the per-row path: a translated model (every
 * create writes its shadow row), a nested write, a geometry or geography
 * column (an expression, not a parameter), no columns at all (`default
 * values`), or a name that is not a column (refused by name there). */
function perRow(model: RuntimeModel, element: Rec): boolean {
  if (model.meta.i18n !== undefined) return true;
  let columns = 0;
  for (const [prop, value] of Object.entries(element)) {
    if (value === undefined) continue;
    if (!Object.hasOwn(model.meta.columns, prop)) return true;
    const column = model.meta.columns[prop];
    if (column.decode === 'geometry' || column.decode === 'geography') {
      return true;
    }
    columns++;
  }
  return columns === 0;
}

/** An upper bound on the parameters a per-row element binds: one per leaf
 * value (a list, a document or an `in` list binds one for many), plus one
 * per object, which covers the lang a nested translated create binds. */
function paramWeight(value: unknown): number {
  if (
    typeof value !== 'object' || value === null || value instanceof Date ||
    value instanceof Uint8Array
  ) {
    return 1;
  }
  let weight = 1;
  for (const entry of Object.values(value)) {
    if (entry !== undefined) weight += paramWeight(entry);
  }
  return weight;
}

/** How `createMany`'s data splits into statements: consecutive slices,
 * each holding at most PER_ROW_CHUNK per-row elements whose parameters stay
 * under PARAM_CEILING. Batch elements never count toward either — their
 * column set binds one array per column. One slice for any call the old
 * single statement could run. */
export function createManyChunks(
  model: RuntimeModel,
  data: readonly Rec[],
): Rec[][] {
  const chunks: Rec[][] = [];
  let current: Rec[] = [];
  let rows = 0;
  let weight = 0;
  for (const element of data) {
    if (perRow(model, element)) {
      const own = paramWeight(element);
      if (
        current.length > 0 &&
        (rows === PER_ROW_CHUNK || weight + own > PARAM_CEILING)
      ) {
        chunks.push(current);
        current = [];
        rows = 0;
        weight = 0;
      }
      rows++;
      weight += own;
    }
    current.push(element);
  }
  chunks.push(current);
  return chunks;
}

/** One column set's batch insert (specs/mutations.md "`createMany` at
 * scale"): every element in `indices` sets exactly `props`, and each column
 * ships as one `text[]` of its values' text forms, cast back per column —
 * one SQL text for any number of rows. Returns the insert's CTE. */
function batchInsert(
  ctx: Ctx,
  chain: Chain,
  model: RuntimeModel,
  data: readonly Rec[],
  indices: readonly number[],
  props: readonly string[],
  onConflictNothing: boolean,
): string {
  const { sql } = ctx;
  const refs = { scope: undefined, model: model.key };
  const columns: Fragment[] = [];
  const arrays: Fragment[] = [];
  const values: Fragment[] = [];
  props.forEach((prop, position) => {
    const column = columnOf(model, prop);
    // perRow sent geometry and geography to the per-row path.
    const batch = batchColumn(ctx, column, refs);
    const paths = indices.map((index) => ['data', index, prop]);
    const raws = indices.map((index) => data[index][prop]);
    raws.forEach((raw, row) => batch.check(raw, paths[row]));
    const name = `c${position}`;
    columns.push(sql`${sql(column.column)}`);
    arrays.push(
      sql`${
        params(ctx, paths, raws, (...all) => arrayLiteral(all.map(batch.text)))
      }::text[]`,
    );
    values.push(sql`u.${sql(name)}${sql.unsafe(`::${column.pgType}`)}`);
  });
  for (const [column, value] of ownedInserts(ctx, model)) {
    columns.push(sql`${sql(column)}`);
    values.push(value);
  }
  const names = props.map((_, position) => sql`${sql(`c${position}`)}`);
  const conflict = onConflictNothing ? sql` on conflict do nothing` : sql``;
  const root = addCte(
    ctx,
    chain,
    sql`insert into ${tableRef(ctx, model.meta.schema, model.meta.table)} (${
      joinFragments(ctx, columns, ', ')
    }) select ${joinFragments(ctx, values, ', ')} from unnest(${
      joinFragments(ctx, arrays, ', ')
    }) as u(${joinFragments(ctx, names, ', ')})${conflict} returning *`,
  );
  recordWrite(chain, model.meta.schema, model.meta.table, {
    cte: root,
    kind: 'insert',
    keyColumns: keyColumnsOf(model),
  });
  return root;
}

/** `createMany` as one statement: a batch insert per column set of the
 * elements with no nested writes (specs/mutations.md "`createMany` at
 * scale"), a create chain per remaining element, and the count of every
 * root insert. The model client splits a call into statements first
 * (`createManyChunks`); each slice compiles here. */
export function compileCreateMany(
  ctx: Ctx,
  model: RuntimeModel,
  query: Rec,
): CompiledMutation {
  const { sql } = ctx;
  const chain = newChain();
  const data = query.data as Rec[];
  const onConflictNothing = query.skipDuplicates === true;
  // Column sets in order of first appearance: a set's insert sits where its
  // first element does.
  const sets = new Map<string, { props: string[]; indices: number[] }>();
  const order: ({ set: string } | { index: number })[] = [];
  data.forEach((element, index) => {
    if (perRow(model, element)) {
      order.push({ index });
      return;
    }
    // Checked as the per-row path checks it (a relation, a custom or a
    // generated column is refused by name).
    partitionData(ctx, model, element, 'create', ['data', index]);
    const props = Object.keys(element)
      .filter((prop) => element[prop] !== undefined)
      .sort();
    const key = props.join('\0');
    const set = sets.get(key);
    if (set === undefined) {
      sets.set(key, { props, indices: [index] });
      order.push({ set: key });
    } else {
      set.indices.push(index);
    }
  });
  const roots = order.map((entry) => {
    if ('index' in entry) {
      return createChain(
        ctx,
        chain,
        model,
        data[entry.index],
        ['data', entry.index],
        { onConflictNothing },
      );
    }
    const set = sets.get(entry.set)!;
    return batchInsert(
      ctx,
      chain,
      model,
      data,
      set.indices,
      set.props,
      onConflictNothing,
    );
  });
  // The count is the sum of the root-insert counts (children, shadow rows
  // and skipped duplicates don't count — specs/mutations.md). A VALUES list,
  // not an N-deep `+` chain: Postgres's expression and set-operation trees
  // are both left-deep, and a few thousand terms hit its stack limit.
  const counts = roots.map((root) =>
    sql`((select count(*) from ${sql(root)}))`
  );
  const summed = counts.length === 0
    ? sql`0::int8`
    : counts.length === 1
    ? sql`(select count(*) from ${sql(roots[0])})`
    : sql`(select sum(c)::int8 from (values ${
      joinFragments(ctx, counts, ', ')
    }) as v(c))`;
  return closeCount(ctx, chain, summed);
}

export function compileUpdateMany(
  ctx: Ctx,
  model: RuntimeModel,
  query: Rec,
): CompiledMutation {
  const chain = newChain();
  const mutation = mutateRows(ctx, chain, model, {
    where: query.where as Rec,
    whereAt: ['where'],
    flags: query,
    claim: query,
    action: { kind: 'update', data: query.data as Rec, at: ['data'] },
  });
  return closeCount(
    ctx,
    chain,
    ctx.sql`(select count(*) from ${ctx.sql(mutation.sel)})`,
  );
}

export function compileDeleteMany(
  ctx: Ctx,
  model: RuntimeModel,
  query: Rec,
): CompiledMutation {
  const chain = newChain();
  const hard = model.meta.deletedAt === undefined || query.force === true;
  const mutation = mutateRows(ctx, chain, model, {
    where: query.where as Rec,
    whereAt: ['where'],
    flags: query,
    claim: query,
    action: { kind: hard ? 'hardDelete' : 'softDelete' },
  });
  return closeCount(
    ctx,
    chain,
    ctx.sql`(select count(*) from ${ctx.sql(mutation.sel)})`,
  );
}

export function compileRestoreMany(
  ctx: Ctx,
  model: RuntimeModel,
  query: Rec,
): CompiledMutation {
  const chain = newChain();
  const mutation = mutateRows(ctx, chain, model, {
    where: query.where as Rec,
    whereAt: ['where'],
    flags: {},
    action: { kind: 'restore' },
  });
  return closeCount(
    ctx,
    chain,
    ctx.sql`(select count(*) from ${ctx.sql(mutation.sel)})`,
  );
}

// ---------------------- translation management (specs/i18n.md) ------------

function parentPkSelect(
  ctx: Ctx,
  model: RuntimeModel,
  where: Rec,
): { cte: Fragment; pkColumn: string } {
  const scope = newScope(ctx, model);
  const preds: Fragment[] = [uniquePredicate(ctx, scope, where, ['where'])];
  const soft = softDeletePredicate(ctx, scope, {});
  if (soft !== undefined) preds.push(soft);
  const pkColumn = columnOf(model, model.meta.primaryKey[0]).column;
  return {
    cte: ctx.sql`select ${ctx.sql(scope.alias)}.${
      ctx.sql(pkColumn)
    } as k from ${scopeFrom(ctx, scope)} where ${
      joinFragments(ctx, preds, ' and ')
    }`,
    pkColumn,
  };
}

/** `$translations`: the row's available langs, ordered. An empty array can
 * only mean "parent not found/visible" — every parent row keeps ≥ 1
 * translation by invariant. */
export function compileTranslations(
  ctx: Ctx,
  model: RuntimeModel,
  where: Rec,
): Fragment {
  const { sql } = ctx;
  const i18n = model.meta.i18n!;
  const parent = parentPkSelect(ctx, model, where);
  return sql`with p as (${parent.cte}) select coalesce((select array_agg(s.${
    sql(i18n.langColumn)
  } order by s.${sql(i18n.langColumn)}) from ${
    tableRef(ctx, i18n.schema, i18n.table)
  } as s where s.${
    sql(i18n.parentColumn)
  } = (select k from p)), '{}') as langs`;
}

/** `$deleteTranslation`: one statement — the delete is inert unless another
 * translation row remains (the ≥ 1 invariant), and the projection carries
 * everything the runtime needs to throw precisely. */
export function compileDeleteTranslation(
  ctx: Ctx,
  model: RuntimeModel,
  where: Rec,
  lang: string,
): Fragment {
  const { sql } = ctx;
  const i18n = model.meta.i18n!;
  const parent = parentPkSelect(ctx, model, where);
  const shadow = tableRef(ctx, i18n.schema, i18n.table);
  const langCol = sql(i18n.langColumn);
  const parentCol = sql(i18n.parentColumn);
  const langValue = () => param(ctx, ['lang'], lang);
  return sql`with p as (${parent.cte}), del as (delete from ${shadow} as s where s.${parentCol} = (select k from p) and s.${langCol} = ${langValue()} and (select count(*) from ${shadow} as c where c.${parentCol} = (select k from p)) > 1 returning s.${langCol} as lang) select exists (select 1 from p) as parent_found, exists (select 1 from ${shadow} as e where e.${parentCol} = (select k from p) and e.${langCol} = ${langValue()}) as existed, (select count(*) from del) as deleted, coalesce((select array_agg(r.${langCol} order by r.${langCol}) from ${shadow} as r where r.${parentCol} = (select k from p) and r.${langCol} not in (select lang from del)), '{}') as remaining`;
}
