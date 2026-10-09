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
  PARAM_CEILING,
  params,
  type Path,
  rootPredicate,
  type Scope,
  scopeFrom,
  shadowRead,
  showPath,
  showValue,
  subjectAt,
  tableRef,
  tenantOf,
  tenantPredicate,
  type TenantScope,
  undefinedFilter,
  visibilityPredicate,
  withArm,
} from './context.ts';
import { columnOf, type RuntimeModel, type RuntimeSchema } from './schema.ts';
import type { ColumnMeta } from '../types/metadata.ts';
import {
  arrayLiteral,
  columnValue,
  compileFieldCondition,
  compileWhere,
} from './where.ts';
import {
  buildLevelCore,
  buildOrder,
  lockWait,
  orderSuffix,
} from './compile.ts';
import {
  batchColumn,
  isNowOp,
  nowExpr,
  updateValue,
  writeValue,
} from './payload.ts';
import { filterCast, paramCast } from './qualify.ts';
import { checkRelationOp, joinArms, type Verb } from './relation-ops.ts';
import type { RowPlan } from './decode.ts';
import { scopeReaches } from './tenancy.ts';
import { ident } from './names.ts';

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
  /** The op that wrote, for the overlap refusal (B123): `post.update` for
   * the root, `Posts.delete` for a nested op. Unset on inserts. */
  label?: string;
  /** The rows the write meant to reach, for the overlap refusal: its `sel`
   * CTE, or — for a write that addresses its rows directly — the select
   * that re-reads them, compiled only when a pair needs it. Not the
   * RETURNING rows: of two writes that reach one row, Postgres applies one
   * and the other's RETURNING silently lacks it. */
  pick?: string | (() => Fragment);
  /** The entries of one listed op (`connect: { where: [a, b] }`) share a
   * group: listing a row twice applies one change once (B296), so a pair
   * within a group is no overlap. */
  group?: number;
  /** The upsert branch the write sits on: writes on the two branches
   * never both run, so they are no overlap. */
  branch?: 'update' | 'create';
  /** An update's columns, when a payload set them: a referenced key among
   * them sets off an `ON UPDATE` action (B320). */
  sets?: readonly string[];
}

/** A must-match condition the statement checks (specs/query-compilation.md
 * "Checks raise inside the statement"). `connect`: a connect (or `set`) target that must exist —
 * `cte` holds the resolution rows and must count `expected`. `update`: a
 * to-one nested update that must reach its row (B128). `overlap`: two
 * write CTEs that must not reach one row (B123). A chain holding one write
 * projects each check and the runtime throws; a longer chain raises inside
 * the statement, so nothing it wrote survives (B121). */
export interface Check {
  kind: 'connect' | 'update' | 'overlap';
  cte: string;
  expected: number;
  label: string;
  alias: string;
  /** A third reason the row may not have matched, beside missing and
   * soft-deleted: a polymorphic arm it is not in (B105). */
  hint?: string;
  /** Projected as its boolean failure, not a count: a gated or non-connect
   * check on the runtime-checked path. */
  flag?: boolean;
  /** connect: the op that named the row, when it was `set` (B394) — the
   * refusal said `connect` for a `set` target that was not there. */
  op?: 'set';
  /** overlap: the two ops and the model whose row they both reach. */
  ops?: readonly [string, string];
  model?: string;
  key?: readonly string[];
}

/** A unique a lost insert race can hit (B122): the upsert's selector, or a
 * connect-or-create's `where`. A `23505` on exactly these props of this
 * model means another statement inserted the row first — or, when
 * soft-delete hid a row from the lookup (`certain: false`), that the hidden
 * row holds the key, which no re-run changes. */
export interface Race {
  model: string;
  props: readonly string[];
  certain: boolean;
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

interface Chain {
  ctes: { name: string; body: Fragment }[];
  writes: Map<string, Write[]>;
  checks: Check[];
  /** Each check's failure as a boolean, parallel to `checks`, and what its
   * raised marker carries after the index (an overlap's key). */
  failures: Fragment[];
  details: (Fragment | undefined)[];
  races: Race[];
  /** The last overlap group handed out (Write.group). */
  groups: number;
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
  /** Whether the checks (and the root's not-found) raise inside the
   * statement (B121): set when the chain holds more than one write. */
  raising?: boolean;
  /** The uniques a lost insert race hits (B122). */
  races: Race[];
  /** A foreign-key action the chain sets off reaches rows its projection
   * may read (B320): the row carries `__row`, the root as text, and the
   * runtime re-reads the returned tree in a second statement
   * (`compileReread`). */
  reread?: true;
}

function newChain(): Chain {
  return {
    ctes: [],
    writes: new Map(),
    checks: [],
    failures: [],
    details: [],
    races: [],
    groups: 0,
  };
}

/** The key a write addresses its rows by (B120): the primary key's
 * columns, or none for a model without one (addressed by `ctid`). */
function primaryColumns(model: RuntimeModel): string[] {
  return model.meta.primaryKey.map((prop) => columnOf(model, prop).column);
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
    throw new CosmoError({
      reason: 'invalid-query',
      message:
        `cosmo: model '${model.key}' has no primary key or unique group — cannot resolve written rows`,
    });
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

/** A connect's must-match check: `cte` must count `expected` rows. */
function addCheck(
  ctx: Ctx,
  chain: Chain,
  cte: string,
  expected: number,
  label: string,
  hint?: string,
  op?: 'set',
): void {
  pushCheck(
    chain,
    {
      kind: 'connect',
      cte,
      expected,
      label,
      alias: `__chk${chain.checks.length}`,
      ...(hint === undefined ? {} : { hint }),
      ...(op === undefined ? {} : { op }),
    },
    ctx.sql`(select count(*) from ${ident(ctx.sql, cte)}) <> ${
      ctx.sql.unsafe(String(expected))
    }`,
  );
}

function pushCheck(
  chain: Chain,
  check: Check,
  failed: Fragment,
  detail?: Fragment,
): void {
  chain.checks.push(check);
  chain.failures.push(failed);
  chain.details.push(detail);
}

/** Apply the checks added since `from` only when `gate` holds — the
 * checks of an upsert branch that did not run (B122). */
function gateChecks(ctx: Ctx, chain: Chain, from: number, gate: Fragment) {
  for (let index = from; index < chain.checks.length; index++) {
    chain.checks[index] = { ...chain.checks[index], flag: true };
    chain.failures[index] = ctx.sql`(${gate} and ${chain.failures[index]})`;
  }
}

/** `with a as (…), b as (…) <final>` — or the bare final when the chain is
 * empty (a mutation is never chainless, but the translation surfaces reuse
 * this). */
function assemble(ctx: Ctx, chain: Chain, final: Fragment): Fragment {
  const { sql } = ctx;
  if (chain.ctes.length === 0) return final;
  const items = chain.ctes.map((cte) =>
    sql`${ident(sql, cte.name)} as (${cte.body})`
  );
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
      // Re-pointing the tenant column through its relation would move the
      // row to another tenant (specs/tenant-scopes.md "Payloads"). A
      // composite key that carries the tenant column beside others
      // ((workspace_id, task_id) → tasks) re-points the others, and the
      // statement checks the row it names is in the row's own tenant
      // (`moveGuard`, B312).
      if (
        verb === 'update' && relation.kind === 'belongsTo' &&
        (value as Rec).connect !== undefined &&
        relation.pairs.every(([local]) => local === model.meta.tenant)
      ) {
        throw new CosmoError({
          reason: 'tenant-scope',
          message: `cosmo: ${model.key} update: ${
            showPath([...at, prop, 'connect'])
          } re-points ${model.meta.tenant}, the tenant column — rows never move between tenants through cosmo; $execute does it (docs/tenancy/writes.md)`,
        });
      }
      // From the parent's side too: linking or unlinking a child through a
      // key that is the child's tenant column moves the child. Through a
      // composite key the link writes the other columns, and the statement
      // checks the child is in the parent's tenant (B312).
      const child = modelOf(ctx, relation.target).meta.tenant;
      const linking = ['connect', 'set', 'disconnect'].find((op) =>
        (value as Rec)[op] !== undefined
      );
      if (
        relation.kind !== 'belongsTo' && relation.through === undefined &&
        linking !== undefined && child !== undefined &&
        relation.pairs.every(([, targetProp]) => targetProp === child)
      ) {
        throw new CosmoError({
          reason: 'tenant-scope',
          message: `cosmo: ${model.key} ${verb}: ${
            showPath([...at, prop, linking])
          } re-points ${relation.target}.${child}, the tenant column — rows never move between tenants through cosmo; $execute does it (docs/tenancy/writes.md)`,
        });
      }
      partition.relations.push([prop, relation, value]);
      continue;
    }
    if (verb === 'update' && prop === model.meta.tenant) {
      throw new CosmoError({
        reason: 'tenant-scope',
        message: `cosmo: ${model.key} update: ${
          showPath([...at, prop])
        } is the tenant column — rows never move between tenants through cosmo; $execute does it (docs/tenancy/writes.md)`,
      });
    }
    const column = columnOf(model, prop);
    if (column.custom !== undefined) {
      throw new CosmoError({
        reason: 'invalid-query',
        message:
          `cosmo: column ${model.key}.${prop} is a Custom column — it cannot be written`,
      });
    }
    // The database computes it and refuses the write with 428C9; say so
    // here, where the column has a name (specs/generated-columns.md, B52).
    if (column.generated) {
      throw new CosmoError({
        reason: 'invalid-query',
        message:
          `cosmo: column ${model.key}.${prop} is a generated column — the database computes it`,
      });
    }
    // A search column is filter/order-only on writes too (B359, completing
    // B335's select/omit refusal): the types take no tsvector in a payload,
    // and a JS caller's `{ fts: 'a b' }` was written as the lexemes 'a' 'b'.
    if (column.decode === 'tsvector') {
      throw new CosmoError({
        reason: 'invalid-query',
        message: `cosmo: ${model.key}: \`${
          showPath([...at, prop])
        }\` is a search column — it filters (\`where\`) and orders (\`orderBy: { rank }\`), and is filled by the database: a generated column or a trigger (docs/postgres-types/full-text-search.md)`,
      });
    }
    if (model.shadowProps.has(prop)) partition.shadow.push([prop, value]);
    else partition.scalars.push([prop, value]);
  }
  // A foreign key is written one way per payload (B295): beside its
  // relation's `connect` the column is assigned twice, and beside the bare
  // relation update it says which parent that update reaches. A create
  // refuses the same pair as it builds the row.
  if (verb === 'update') {
    for (const [prop, relation] of partition.relations) {
      if (relation.kind !== 'belongsTo') continue;
      const both = partition.scalars.find(([scalar]) =>
        relation.pairs.some(([local]) => local === scalar)
      );
      if (both === undefined) continue;
      throw new CosmoError({
        reason: 'invalid-query',
        message: `cosmo: ${model.key} update sets column '${
          columnOf(model, both[0]).column
        }' both directly (\`${
          showPath([...at, both[0]])
        }\`) and through a relation (\`${
          showPath([...at, prop])
        }\`) — write a foreign key one way per payload`,
      });
    }
  }
  return partition;
}

/** The query's resolved lang, required whenever a translated model is
 * written (specs/i18n.md write semantics). */
function requireLang(ctx: Ctx, model: RuntimeModel): never {
  if (ctx.lang === undefined) {
    throw new CosmoError({
      reason: 'invalid-query',
      message:
        `cosmo: writing translated model '${model.key}' needs a query lang or a client defaultLang`,
    });
  }
  return langParam(ctx);
}

// ---------------------- cosmo-owned columns ----------------------

/** The stamp cosmo writes into a timestamp column it maintains (UpdatedAt,
 * the soft-delete DeletedAt): `now()` for `timestamptz`. A naive
 * `timestamp` holds the UTC wall clock (B107), but `now()` converts to it in
 * the session's TimeZone — under `America/New_York` every stamp read back
 * four or five hours in the past (B212) — so it gets `now()` at UTC, and a
 * `date` the UTC day. */
function nowFor(ctx: Ctx, model: RuntimeModel, prop: string): Fragment {
  return nowExpr(ctx, columnOf(model, prop));
}

/** Insert values for the cosmo-maintained columns
 * (specs/timestamps-versions.md): the stamp for UpdatedAt, `1` for Version.
 * Payloads cannot carry either, so there is nothing to merge with. */
function ownedInserts(ctx: Ctx, model: RuntimeModel): [string, Fragment][] {
  const { sql } = ctx;
  const out: [string, Fragment][] = [];
  if (model.meta.updatedAt !== undefined) {
    out.push([
      columnOf(model, model.meta.updatedAt).column,
      nowFor(ctx, model, model.meta.updatedAt),
    ]);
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
    out.push(
      sql`${ident(sql, column)} = ${nowFor(ctx, model, model.meta.updatedAt)}`,
    );
  }
  if (model.meta.version !== undefined) {
    const column = columnOf(model, model.meta.version).column;
    out.push(
      sql`${ident(sql, column)} = ${ident(sql, alias)}.${
        ident(sql, column)
      } + 1`,
    );
  }
  return out;
}

// ---------------------- tenant scopes ----------------------

/** The scope's value as a typed operand (specs/tenant-scopes.md): the
 * parameter at the reserved `['$scope', prop]` path, cast to the column. */
function scopeOperand(
  ctx: Ctx,
  model: RuntimeModel,
  tenant: TenantScope,
): Fragment {
  const column = columnOf(model, model.meta.tenant!);
  return ctx.sql`${param(ctx, ['$scope', tenant.prop], tenant.value)}::${
    ctx.sql.unsafe(filterCast(ctx, column))
  }`;
}

/** True when `value` is the scope's tenant; otherwise the statement raises
 * (the `22P02` marker trick of B121's checks, execute.ts#markerError) and
 * writes nothing. Compiled into the statement rather than compared while
 * compiling: the statement cache binds a hit's values into a compile that
 * never saw them, and the value may be a row's — a parent's key, a
 * connected row's — which no compile sees at all. */
function tenantGuard(
  ctx: Ctx,
  value: Fragment,
  scope: Fragment,
  label: string,
): Fragment {
  return raiseUnless(ctx, ctx.sql`${value} = ${scope}`, `tenant:${label}`);
}

/** Two sources of one column must agree (B312): composite foreign keys that
 * share it — a join row's (workspace_id, task_id) → tasks and
 * (workspace_id, label_id) → labels — or the tenant column written beside
 * one. The column is written from the first source; a source that found no
 * row is its own op's to report, so a null on either side holds.
 * `label` is `<model>.<prop>:<first source>:<second source>`. */
function agreeGuard(
  ctx: Ctx,
  first: Fragment,
  second: Fragment,
  label: string,
): Fragment {
  return raiseUnless(
    ctx,
    ctx.sql`(${first} is null or ${second} is null or ${first} = ${second})`,
    `agree:${label}`,
  );
}

/** A link through a composite key that carries the tenant column writes the
 * key's other columns and leaves the tenant column as it is (B312), so the
 * row it names must be in the same tenant: `mismatch` selects a linked pair
 * whose tenants differ. Uncorrelated, so Postgres runs it once and never
 * against a row the write does not address. */
function moveGuard(ctx: Ctx, mismatch: Fragment, label: string): Fragment {
  return raiseUnless(ctx, ctx.sql`not exists (${mismatch})`, `move:${label}`);
}

/** True when `holds`; otherwise the statement raises the `cosmo:<marker>`
 * (execute.ts#markerError) and writes nothing. */
function raiseUnless(ctx: Ctx, holds: Fragment, marker: string): Fragment {
  const { sql } = ctx;
  const text = sql.unsafe(`'cosmo:${marker.replaceAll("'", "''")}'`);
  return sql`(case when ${holds} then true else ((select ${text}::text)::int)::boolean end)`;
}

/** The references a scoped write takes as plain columns (B283): a foreign
 * key written as a scalar into a column whose `belongsTo` targets a tagged
 * model must not name another tenant's row — `connect` looks its target up
 * through the scope, and the column is the same reference spelled without
 * the lookup. One guard per such relation the write touches, true unless
 * the row the columns name is another tenant's; a missing row is left to
 * the foreign key, as on any client.
 *
 * `written` is the props the payload sets as scalars; `valueOf` a prop's
 * value as the written row will hold it (the payload's, a stamp, or the
 * row's own for an update), undefined when the compile cannot say — a
 * create's column left to its default, whose relation is then not
 * guarded. */
function referenceGuards(
  ctx: Ctx,
  model: RuntimeModel,
  written: readonly string[],
  valueOf: (prop: string) => Fragment | undefined,
): Fragment[] {
  if (typeof ctx.tenant !== 'object' || written.length === 0) return [];
  const { sql } = ctx;
  const guards: Fragment[] = [];
  for (const relation of Object.values(model.meta.relations)) {
    if (relation.kind !== 'belongsTo') continue;
    const disc = relation.discriminator;
    const locals = relation.pairs.map(([local]) => local);
    const touched = locals.some((local) =>
      local !== model.meta.tenant && written.includes(local)
    ) || (disc !== undefined && written.includes(disc.column));
    if (!touched) {
      continue;
    }
    const targets: [string | undefined, string][] = disc === undefined
      ? [[undefined, relation.target]]
      : Object.entries(disc.map);
    for (const [discValue, targetKey] of targets) {
      const target = modelOf(ctx, targetKey);
      const tenant = tenantOf(ctx, target);
      if (tenant === undefined) {
        continue;
      }
      const values = relation.pairs.map(([local]) =>
        valueOf(local)
      );
      const discAt = disc === undefined ? undefined : valueOf(disc.column);
      if (values.includes(undefined) || (disc !== undefined && !discAt)) {
        continue;
      }
      const alias = nextAlias(ctx, 'r');
      const conds = relation.pairs.map(([, targetProp], index) =>
        sql`${ident(sql, alias)}.${
          ident(sql, columnOf(target, targetProp).column)
        } = ${values[index]!}`
      );
      if (discAt !== undefined) {
        conds.push(
          sql`${discAt} = ${constant(discValue)}`,
        );
      }
      conds.push(
        sql`${ident(sql, alias)}.${
          ident(sql, columnOf(target, target.meta.tenant!).column)
        } <> ${scopeOperand(ctx, target, tenant)}`,
      );
      guards.push(
        raiseUnless(
          ctx,
          sql`not exists (select 1 from ${
            tableRef(ctx, target.meta.schema, target.meta.table)
          } as ${ident(sql, alias)} where ${
            joinFragments(ctx, conds, ' and ')
          })`,
          `tenant-ref:${model.key}.${
            locals.filter((local) => local !== model.meta.tenant).join(', ')
          }:${target.key}`,
        ),
      );
    }
  }
  return guards;
}

/** A create on `$unscoped` that does not name its tenant: nothing stamps
 * one there, and the database would refuse the NOT NULL column. */
function unscopedCreate(model: RuntimeModel, at: Path): never {
  throw new CosmoError({
    reason: 'tenant-scope',
    message: `cosmo: ${model.key} create on $unscoped needs ${
      showPath(at)
    } — $unscoped stamps no tenant; name it, or create through db.$scope({ ${model.meta.tenant} }) (docs/tenancy/writes.md)`,
  });
}

/** The tenant column of a create (specs/tenant-scopes.md "Writes"). Under a
 * scope it is stamped with the scope's value, and a value the row gets any
 * other way — the caller's, a parent's key, a connected row's — must be
 * that value (`tenantGuard`). On `$unscoped` nothing stamps it: the row
 * names its tenant itself. */
function stampTenant(
  ctx: Ctx,
  model: RuntimeModel,
  columns: string[],
  values: Fragment[],
  guards: Fragment[],
  at: Path,
): void {
  const prop = model.meta.tenant;
  if (prop === undefined) return;
  const column = columnOf(model, prop).column;
  const index = columns.indexOf(column);
  const tenant = tenantOf(ctx, model);
  if (tenant === undefined) {
    if (index !== -1) return;
    unscopedCreate(model, [...at, prop]);
  }
  const scope = scopeOperand(ctx, model, tenant);
  if (index === -1) {
    columns.push(column);
    values.push(scope);
    return;
  }
  guards.push(
    tenantGuard(ctx, values[index], scope, `${model.key}.${prop}`),
  );
}

// ---------------------- unique where ----------------------

/** The AND of a UniqueWhere's entries. The type layer guarantees exactly one
 * selector; the runtime just compiles what it is handed — except a `null`,
 * which the types refuse and a JS caller, an `as any` or a selector built
 * from request input still reaches (B353). A unique column holds any number
 * of NULLs, so `{ slug: null }` names no row: compiled as `is null` it made
 * `upsert` update one of them, `connect` fail on a raw "more than one row"
 * (or bind the one NULL row), and `update` blame a dropped constraint.
 * `NULLS NOT DISTINCT` is not introspected (specs/unique.md non-goals). */
function uniquePredicate(
  ctx: Ctx,
  scope: Scope,
  where: Rec,
  at: Path,
): Fragment {
  const preds: Fragment[] = [];
  for (const [prop, value] of Object.entries(where)) {
    if (value === undefined) {
      undefinedFilter(ctx, scope.model.key, [...at, prop]);
    }
    if (value === null) {
      throw new CosmoError({
        reason: 'invalid-query',
        message: `cosmo: ${
          subjectAt(ctx, scope.model.key, [...at, prop])
        } is null — a unique selector names one row by value, and a unique column holds any number of NULLs, so null names none; find such rows with findMany({ where: { ${prop}: null } }) (docs/querying/verbs.md)`,
      });
    }
    preds.push(
      compileFieldCondition(ctx, scope, prop, value, [...at, prop], {
        refused: 'a unique selector names one row by value',
      }),
    );
  }
  const unique = tenantUnique(ctx, scope.model, where, at);
  if (preds.length === 0) {
    // A unique on the tenant column alone (one settings row per tenant):
    // inside a scope, the scope's equality is the whole selector.
    if (unique) return ctx.sql`true`;
    throw new CosmoError({
      reason: 'invalid-query',
      message: 'cosmo: a unique `where` cannot be empty',
    });
  }
  return joinFragments(ctx, preds, ' and ');
}

/** `where` names a unique group of a tenant-scoped model only with the
 * tenant column it leaves out: no group without it, some group with it. */
function completedByTenant(model: RuntimeModel, where: Rec): boolean {
  const prop = model.meta.tenant;
  if (prop === undefined || where[prop] !== undefined) return false;
  const named = new Set(
    Object.keys(where).filter((key) => where[key] !== undefined),
  );
  const groups = [model.meta.primaryKey, ...Object.values(model.meta.uniques)]
    .filter((group) => group.length > 0);
  const covers = (extra?: string) =>
    groups.some((group) =>
      group.every((key) => named.has(key) || key === extra)
    );
  return !covers() && covers(prop);
}

/** Whether a scope's equality completes `where` into a unique selector
 * (specs/tenant-scopes.md "Payloads and selectors"): the type layer makes
 * the tenant key optional in every branch, so `{ number }` names a row
 * through `(workspace_id, number)`. On `$unscoped` no scope completes it:
 * a selector unique only with the tenant column must name it. */
function tenantUnique(
  ctx: Ctx,
  model: RuntimeModel,
  where: Rec,
  at: Path,
): boolean {
  if (!completedByTenant(model, where)) return false;
  const prop = model.meta.tenant!;
  if (tenantOf(ctx, model) !== undefined) return true;
  throw new CosmoError({
    reason: 'tenant-scope',
    message: `cosmo: ${model.key}: ${
      showPath(at)
    } is unique only with ${prop}, and $unscoped has no tenant to supply it — name ${prop} (docs/tenancy/writes.md)`,
  });
}

// ---------------------- connect resolution ----------------------

/** Register the unique `where` names as one a lost insert race can hit
 * (B122). Soft-delete can hide a row from the lookup, and a `23505` may
 * then be that hidden row: such a race is not `certain`. */
function addRace(
  ctx: Ctx,
  chain: Chain,
  model: RuntimeModel,
  where: Rec,
  withDeleted = false,
): void {
  const props = Object.keys(where).filter((prop) => where[prop] !== undefined);
  // A scope completes the selector (`tenantUnique`): the unique a racing
  // insert hits holds the tenant column too.
  if (completedByTenant(model, where) && tenantOf(ctx, model) !== undefined) {
    props.push(model.meta.tenant!);
  }
  chain.races.push({
    model: model.key,
    props,
    certain: model.meta.deletedAt === undefined || withDeleted,
  });
}

/** Resolve a to-one `connect: { where, create? }` into a CTE holding the
 * target row. Plain connect registers a must-match check and contributes a
 * root guard (so the dependent write never lands on a missing target);
 * connect-or-create unions the found row with a guarded insert. `gate` is
 * what the dependent write itself runs under (B290): an upsert branch, a
 * connect-or-create's miss, the parent row having been written. Neither the
 * check nor the create holds where it does not. */
function resolveConnect(
  ctx: Ctx,
  chain: Chain,
  target: RuntimeModel,
  connect: { where: Rec; create?: unknown; op?: 'set' },
  at: { where: Path; create: Path },
  label: string,
  guards: Fragment[],
  gate: readonly Fragment[] = [],
): string {
  const { sql } = ctx;
  const scope = newScope(ctx, target);
  const preds: Fragment[] = [
    uniquePredicate(ctx, scope, connect.where, at.where),
  ];
  // Connect targets live rows only (specs/soft-delete.md edge cases).
  const soft = visibilityPredicate(ctx, scope, {});
  if (soft !== undefined) preds.push(soft);
  const sel = addCte(
    ctx,
    chain,
    sql`select ${ident(sql, scope.alias)}.* from ${
      scopeFrom(ctx, scope)
    } where ${joinFragments(ctx, preds, ' and ')}`,
  );
  if (connect.create === undefined) {
    addCheck(ctx, chain, sel, 1, label, tenantHint(ctx, target), connect.op);
    const held = allOf(ctx, [...gate]);
    if (held !== undefined) {
      gateChecks(ctx, chain, chain.checks.length - 1, held);
    }
    guards.push(sql`exists (select 1 from ${ident(sql, sel)})`);
    return sel;
  }
  addRace(ctx, chain, target, connect.where);
  const created = createChain(
    ctx,
    chain,
    target,
    connect.create as Rec,
    at.create,
    { guards: [...gate, sql`not exists (select 1 from ${ident(sql, sel)})`] },
  );
  // Both branches are physical-order row sets (alias.* and RETURNING * both
  // expand in attnum order), so the positional union is safe.
  return addCte(
    ctx,
    chain,
    sql`select * from ${ident(sql, sel)} union all select * from ${
      ident(sql, created)
    }`,
  );
}

/** The explicit physical column list of a model's parent table, for UNIONs
 * whose branches may carry extra bookkeeping columns. */
function physicalColumns(ctx: Ctx, model: RuntimeModel): Fragment {
  const cols: Fragment[] = [];
  for (const [prop, column] of Object.entries(model.meta.columns)) {
    if (column.custom !== undefined) continue;
    if (model.shadowProps.has(prop)) continue;
    cols.push(ctx.sql`${ident(ctx.sql, column.column)}`);
  }
  // A read-back's root rows: a LazyBytes descriptor names their xmin, which
  // the chain's rows carry (`returning`).
  if (hasLazy(model)) cols.push(ctx.sql`xmin`);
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
  /** An existing row with these columns' values is no conflict to raise:
   * ON CONFLICT (…) DO NOTHING on exactly them (a through connect, B249). */
  conflictColumns?: readonly string[];
  /** The polymorphic arms the row joins, and the relation that reaches it
   * (armStamps). */
  stamp?: Stamp;
  /** A join row a `connect` / `set` links (B291): its `on conflict do
   * nothing` is a write to the existing link it meets, for the overlap
   * refusal — the op, and the existing links it would meet. */
  reach?: { label: string; pick: () => Fragment; group?: number };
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
      throw new CosmoError({
        reason: 'invalid-query',
        message: `cosmo: \`${showPath([...at, arm.column])}\`: ${
          stamp!.label
        } reaches the ${model.key} rows whose ${arm.column} is ${
          showArm(arm)
        } — got ${showValue(given[1])}`,
      });
    }
    if (arm.values.length > 1) {
      throw new CosmoError({
        reason: 'invalid-query',
        message: `cosmo: \`${showPath(at)}\` needs \`${arm.column}\` — ${
          stamp!.label
        } reaches the ${model.key} rows whose ${arm.column} is one of ${
          showArm(arm)
        }, and cosmo cannot choose`,
      });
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
  const parents = options.parents ?? [];
  // What this row's insert runs under — its guards, and a row in every
  // parent it copies keys from. The writes made before the insert (a
  // parent it creates, a connect it checks) hold under the same, or a row
  // that is never written still writes them (B290).
  const gate = [
    ...guards,
    ...parents.map((parent) =>
      sql`exists (select 1 from ${ident(sql, parent.cte)})`
    ),
  ];

  // belongsTo halves feed the root's FK columns.
  // [local prop, value, the relation it came from, whether that key is
  // composite]
  const fkValues: [string, Fragment, string, boolean][] = [];
  for (const [prop, relation, op] of partition.relations) {
    if (relation.kind !== 'belongsTo') continue;
    const target = modelOf(ctx, relation.target);
    // Exactly one of the two, checked at intake (checkRelationOp).
    const entry = op as
      | { create: Rec; connect?: undefined }
      | { create?: undefined; connect: { where: Rec; create?: Rec } };
    // The parent is inserted before the row that may be skipped, and one
    // statement cannot take it back (B290).
    if (entry.create !== undefined && options.onConflictNothing === true) {
      throw new CosmoError({
        reason: 'invalid-query',
        message: `cosmo: \`${
          showPath([...at, prop, 'create'])
        }\`: a row \`skipDuplicates\` may skip cannot create its ${relation.target} — the ${relation.target} would be written either way. Use \`connect: { where, create }\`, which finds the ${relation.target} or creates it (docs/querying/bulk-writes.md)`,
      });
    }
    const source = entry.create !== undefined
      ? createChain(ctx, chain, target, entry.create, [
        ...at,
        prop,
        'create',
      ], { guards: gate })
      : resolveConnect(
        ctx,
        chain,
        target,
        entry.connect,
        connectPaths([...at, prop, 'connect']),
        `${model.key}.${prop}`,
        guards,
        gate,
      );
    for (const [localProp, targetProp] of relation.pairs) {
      fkValues.push([
        localProp,
        sql`(select ${ident(sql, columnOf(target, targetProp).column)} from ${
          ident(sql, source)
        })`,
        prop,
        relation.pairs.length > 1,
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
  // Where each column's value came from: a relation's name, or undefined
  // for the payload's own scalar. Composite keys may share a column (the
  // tenant column of a join row's two keys): it is written from the first
  // source and every later one must agree (B312). The payload's own value
  // beside a relation is refused (B295), but for the tenant column beside a
  // composite key, which names the row's tenant as well as the reference.
  const sources = new Map<string, string | undefined>(
    partition.scalars.map((
      [prop],
    ) => [columnOf(model, prop).column, undefined]),
  );
  const tenantColumn = model.meta.tenant === undefined
    ? undefined
    : columnOf(model, model.meta.tenant).column;
  const share = (
    prop: string,
    value: Fragment,
    source: string,
    composite: boolean,
    conflict: string,
  ): void => {
    const column = columnOf(model, prop).column;
    const index = columns.indexOf(column);
    if (index === -1) {
      columns.push(column);
      values.push(value);
      sources.set(column, source);
      return;
    }
    const first = sources.get(column);
    if (first === undefined && !(composite && column === tenantColumn)) {
      throw new CosmoError({
        reason: 'invalid-query',
        message:
          `cosmo: ${model.key} create sets column '${column}' ${conflict}`,
      });
    }
    guards.push(
      agreeGuard(
        ctx,
        values[index],
        value,
        `${model.key}.${prop}:${first ?? `data.${prop}`}:${source}`,
      ),
    );
  };
  for (const [prop, value, source, composite] of fkValues) {
    share(
      prop,
      value,
      source,
      composite,
      'both directly and through a relation',
    );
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
  parents.forEach((parent, index) => {
    for (const [childProp, parentProp] of parent.pairs) {
      share(
        childProp,
        sql`p${sql.unsafe(String(index))}.${
          ident(sql, columnOf(parent.model, parentProp).column)
        }`,
        parent.model.key,
        parent.pairs.length > 1,
        'both directly and through its parent relation',
      );
    }
  });

  stampTenant(ctx, model, columns, values, guards, at);
  guards.push(
    ...referenceGuards(
      ctx,
      model,
      partition.scalars.map(([prop]) => prop),
      (prop) => {
        const index = columns.indexOf(columnOf(model, prop).column);
        return index === -1 ? undefined : values[index];
      },
    ),
  );
  for (const [column, value] of ownedInserts(ctx, model)) {
    columns.push(column);
    values.push(value);
  }

  const target = tableRef(ctx, model.meta.schema, model.meta.table);
  const conflict = options.onConflictNothing === true
    ? sql` on conflict do nothing`
    : options.conflictColumns !== undefined
    ? sql` on conflict (${
      joinFragments(
        ctx,
        options.conflictColumns.map((column) => sql`${ident(sql, column)}`),
        ', ',
      )
    }) do nothing`
    : sql``;
  let body: Fragment;
  if (columns.length === 0) {
    // Every column its default. Under a guard (upsert's create branch, a
    // connect-or-create) a SELECT of no columns is the conditional
    // spelling: `default values` takes no WHERE (B338 — upsert refused an
    // empty `create` that `create({ data: {} })` takes). A parent always
    // shares a column, so none is here.
    const guard = allOf(ctx, guards);
    body = guard === undefined
      ? sql`insert into ${target} default values${conflict} returning ${
        returning(ctx, model)
      }`
      : sql`insert into ${target} select where ${guard}${conflict} returning ${
        returning(ctx, model)
      }`;
  } else {
    const colList = joinFragments(
      ctx,
      columns.map((column) => sql`${ident(sql, column)}`),
      ', ',
    );
    let select = sql`select ${joinFragments(ctx, values, ', ')}`;
    parents.forEach((parent, index) => {
      const from = sql`${ident(sql, parent.cte)} as p${
        sql.unsafe(String(index))
      }`;
      select = index === 0
        ? sql`${select} from ${from}`
        : sql`${select}, ${from}`;
    });
    const guard = allOf(ctx, guards);
    if (guard !== undefined) select = sql`${select} where ${guard}`;
    body =
      sql`insert into ${target} (${colList}) ${select}${conflict} returning ${
        returning(ctx, model)
      }`;
  }
  const root = addCte(ctx, chain, body);
  const reach = options.reach;
  recordWrite(chain, model.meta.schema, model.meta.table, {
    cte: root,
    kind: 'insert',
    keyColumns: keyColumnsOf(model),
    ...(reach === undefined ? {} : {
      label: reach.label,
      pick: reach.pick,
      ...(reach.group === undefined ? {} : { group: reach.group }),
    }),
  });

  // The i18n shadow row: create always writes exactly one translation row
  // for the resolved lang (specs/i18n.md).
  if (model.meta.i18n !== undefined) {
    const lang = requireLang(ctx, model);
    const i18n = model.meta.i18n;
    const parentPk = columnOf(model, model.meta.primaryKey[0]).column;
    const cols: Fragment[] = [
      sql`${ident(sql, i18n.parentColumn)}`,
      sql`${ident(sql, i18n.langColumn)}`,
    ];
    const vals: Fragment[] = [
      sql`p.${ident(sql, parentPk)}`,
      sql`${lang}::text`,
    ];
    for (const [prop, value] of partition.shadow) {
      const column = columnOf(model, prop);
      cols.push(sql`${ident(sql, column.column)}`);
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
        ident(sql, root)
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
  // A filter, not a `continue` in the loop: the coverage merge across test
  // isolates drops one of that loop's ranges.
  const referencing = partition.relations.filter(([, relation]) =>
    relation.kind !== 'belongsTo'
  );
  for (const [prop, relation, op] of referencing) {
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

/** A nested op's name for the overlap refusal (B123): `Posts.delete` from
 * the check label `author.Posts`. */
function opLabel(label: string, verb: string): string {
  return `${label.slice(label.indexOf('.') + 1)}.${verb}`;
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
    ctx.sql`${ident(ctx.sql, column.column)} = ${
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

/** The refusal a connect's must-match check adds under a tenant scope
 * (specs/tenant-scopes.md): another tenant's row is not found. */
function tenantHint(ctx: Ctx, target: RuntimeModel): string | undefined {
  return tenantOf(ctx, target) !== undefined ||
      (typeof ctx.tenant === 'object' && scopeReaches(ctx.schema, target))
    ? "another tenant's"
    : undefined;
}

/** A direct child's stamp: its one arm, when the relation has one. */
function childStamp(
  label: string,
  relation: RuntimeRelation,
): Stamp | undefined {
  return stampOf(label, relation.arm === undefined ? [] : [relation.arm]);
}

/** The child's foreign-key assignments for a has* link: each key column ←
 * the parent's. A composite key's tenant column is left as it is — rows do
 * not move between tenants — and `childMoveGuards` checks it (B312). */
function childSets(
  ctx: Ctx,
  parentModel: RuntimeModel,
  relation: RuntimeRelation,
  target: RuntimeModel,
  parentCte: string,
): Fragment[] {
  const { sql } = ctx;
  return relation.pairs
    .filter(([, targetProp]) => targetProp !== target.meta.tenant)
    .map(([localProp, targetProp]) =>
      sql`${ident(sql, columnOf(target, targetProp).column)} = (select ${
        ident(sql, columnOf(parentModel, localProp).column)
      } from ${ident(sql, parentCte)})`
    );
}

/** The guard a has* link through a composite key carrying the child's
 * tenant column needs (B312): no child the link addresses is in another
 * tenant than the parent. None when the key leaves the tenant column out. */
function childMoveGuards(
  ctx: Ctx,
  parentModel: RuntimeModel,
  relation: RuntimeRelation,
  target: RuntimeModel,
  parentCte: string,
  addressed: (scope: Scope) => Fragment[],
  label: string,
): Fragment[] {
  const { sql } = ctx;
  const pair = relation.pairs.find(([, targetProp]) =>
    targetProp === target.meta.tenant
  );
  if (pair === undefined) return [];
  const scope = newScope(ctx, target);
  return [
    moveGuard(
      ctx,
      sql`select 1 from ${
        tableRef(ctx, target.meta.schema, target.meta.table)
      } as ${ident(sql, scope.alias)} where ${
        joinFragments(ctx, addressed(scope), ' and ')
      } and ${ident(sql, scope.alias)}.${
        ident(sql, columnOf(target, pair[1]).column)
      } is distinct from (select ${
        ident(sql, columnOf(parentModel, pair[0]).column)
      } from ${ident(sql, parentCte)})`,
      label,
    ),
  ];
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
  verb: 'connect' | 'set' = 'connect',
  list?: Listed,
): string {
  const { sql } = ctx;
  const scope = newScope(ctx, target);
  const sets = childSets(ctx, parentModel, relation, target, parentCte);
  const addressed = (scope: Scope): Fragment[] => {
    const preds = [uniquePredicate(ctx, scope, where, whereAt)];
    const soft = visibilityPredicate(ctx, scope, {});
    if (soft !== undefined) preds.push(soft);
    return preds;
  };
  const preds = addressed(scope);
  preds.push(
    ...childMoveGuards(
      ctx,
      parentModel,
      relation,
      target,
      parentCte,
      addressed,
      label,
    ),
  );
  connectArm(ctx, target, scope, relation, sets, preds);
  // No parent row, no attach: the FK would be set to NULL.
  const parent = sql`exists (select 1 from ${ident(sql, parentCte)})`;
  preds.push(parent);
  const cte = addCte(
    ctx,
    chain,
    sql`update ${tableRef(ctx, target.meta.schema, target.meta.table)} as ${
      ident(sql, scope.alias)
    } set ${joinFragments(ctx, sets, ', ')} where ${
      joinFragments(ctx, preds, ' and ')
    } returning ${returning(ctx, target, scope.alias)}`,
  );
  recordWrite(chain, target.meta.schema, target.meta.table, {
    cte,
    kind: 'upsert',
    keyColumns: keyColumnsOf(target),
    label: opLabel(label, verb),
    // Only where the parent row was written: an untaken upsert branch, or a
    // create that did not run, reaches nothing.
    pick: () =>
      pickOf(ctx, target, (scope) => [
        ...connectPreds(ctx, scope, relation, where, whereAt),
        sql`exists (select 1 from ${ident(sql, parentCte)})`,
      ]),
    ...(list === undefined ? {} : { group: list.group }),
  });
  const hints = [armHint(relation), tenantHint(ctx, target)].filter((hint) =>
    hint !== undefined
  );
  addCheck(
    ctx,
    chain,
    cte,
    1,
    label,
    hints.length === 0 ? undefined : hints.join(', or '),
    verb === 'set' ? 'set' : undefined,
  );
  // With no parent row the root reports the miss, not the connect.
  gateChecks(ctx, chain, chain.checks.length - 1, parent);
  list?.push({ cte, check: chain.checks.length - 1, where, whereAt, parent });
  return cte;
}

/** The entries of one listed `connect` / `set` by foreign key (B296). */
type Listed = {
  cte: string;
  check: number;
  where: Rec;
  whereAt: Path;
  parent: Fragment;
}[] & { group: number };

function listOf(chain: Chain): Listed {
  return Object.assign([], { group: ++chain.groups });
}

/** A list that names one row twice — by two selectors, or by one written
 * twice — applies one change once (B296). Of the two updates that reach
 * the row Postgres applies one, so an entry's check reads the list's rows,
 * not its own RETURNING. */
function settleList(
  ctx: Ctx,
  chain: Chain,
  target: RuntimeModel,
  list: Listed,
) {
  if (list.length < 2) return;
  const { sql } = ctx;
  const rows = joinFragments(
    ctx,
    list.map((entry) => sql`select * from ${ident(sql, entry.cte)}`),
    ' union all ',
  );
  for (const entry of list) {
    const scope: Scope = { model: target, alias: '__r' };
    chain.failures[entry.check] =
      sql`(${entry.parent} and not exists (select 1 from (${rows}) as __r where ${
        uniquePredicate(ctx, scope, entry.where, entry.whereAt)
      }))`;
  }
}

/** What a connect by FK addresses, beside the arm's SET: its unique row,
 * live, and in the arm when the arm has several values (connectArm). */
function connectPreds(
  ctx: Ctx,
  scope: Scope,
  relation: RuntimeRelation,
  where: Rec,
  whereAt: Path,
): Fragment[] {
  const preds: Fragment[] = [uniquePredicate(ctx, scope, where, whereAt)];
  const soft = visibilityPredicate(ctx, scope, {});
  if (soft !== undefined) preds.push(soft);
  if (relation.arm !== undefined && relation.arm.values.length > 1) {
    preds.push(armPredicate(ctx, scope, relation.arm));
  }
  return preds;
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
  options: {
    onConflictNothing?: boolean;
    linkOnce?: boolean;
    /** A `connect` / `set` link, which may meet an existing one (B291). */
    reach?: { label: string; group?: number };
  } = {},
): string {
  const through = modelOf(ctx, relation.through!);
  const target = modelOf(ctx, relation.target);
  const reach = options.reach;
  return createChain(ctx, chain, through, joinData ?? {}, joinAt, {
    ...(reach === undefined ? {} : {
      reach: {
        ...reach,
        // The links the insert would meet: this parent's to this target.
        pick: () =>
          pickOf(ctx, through, (scope) => [
            rowIn(
              ctx,
              scope,
              through,
              relation.pairs.map((
                [localProp, throughProp],
              ) => [throughProp, localProp] as [string, string]),
              parentCte,
              parentModel,
            ),
            rowIn(
              ctx,
              scope,
              through,
              relation.targetPairs!.map((pair) => [...pair]),
              targetCte,
              target,
            ),
          ]),
      },
    }),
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
    conflictColumns: options.linkOnce === true
      ? linkKey(through, relation)
      : undefined,
    stamp: stampOf(label, joinArms(relation)),
  });
}

/** The join model's columns a link is unique on, when its primary key or a
 * unique group is exactly the near and far foreign keys (B249): connecting
 * a row that is already linked then inserts nothing, as `set` does, where
 * it raised the join key's unique violation — a retried request or a
 * double click failed. A join table keyed otherwise keeps the plain insert,
 * and any other unique it holds still raises. */
function linkKey(
  through: RuntimeModel,
  relation: RuntimeRelation,
): string[] | undefined {
  const link = new Set([
    ...relation.pairs.map(([, throughProp]) => throughProp),
    ...relation.targetPairs!.map(([throughProp]) => throughProp),
  ]);
  const groups = [
    through.meta.primaryKey,
    ...Object.values(through.meta.uniques),
  ];
  const key = groups.find((group) =>
    group.length === link.size && group.every((prop) => link.has(prop))
  );
  return key?.map((prop) => columnOf(through, prop).column);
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
  // A through relation's far rows are inserted before their join rows: they
  // copy no key from the root, so they say outright that it was written
  // (B290) — a skipped duplicate or an untaken branch writes nothing.
  const written = [ctx.sql`exists (select 1 from ${ident(ctx.sql, root)})`];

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
      const list = listOf(chain);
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
          list,
        );
      });
      settleList(ctx, chain, target, list);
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
      ], { guards: written });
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
        written,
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
    const group = ++chain.groups;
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
        written,
        group,
      );
    });
  }
  if (entry.create !== undefined) {
    entry.create.data.forEach((element, index) => {
      const elementAt = [...at, 'create', 'data', index];
      const created = createChain(ctx, chain, target, element.relation, [
        ...elementAt,
        'relation',
      ], {
        onConflictNothing: entry.create!.skipDuplicates,
        guards: written,
      });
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
  list?: Listed,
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
      'connect',
      list,
    );
    return;
  }
  // connect-or-create: try the FK update; when nothing matched, insert the
  // child attached to the root.
  const scope = newScope(ctx, target);
  const sets = childSets(ctx, model, relation, target, root);
  const addressed = (scope: Scope): Fragment[] => {
    const preds = [uniquePredicate(ctx, scope, connect.where, at.where)];
    const soft = visibilityPredicate(ctx, scope, {});
    if (soft !== undefined) preds.push(soft);
    return preds;
  };
  const preds = addressed(scope);
  preds.push(
    ...childMoveGuards(ctx, model, relation, target, root, addressed, label),
  );
  connectArm(ctx, target, scope, relation, sets, preds);
  preds.push(sql`exists (select 1 from ${ident(sql, root)})`);
  const updated = addCte(
    ctx,
    chain,
    sql`update ${tableRef(ctx, target.meta.schema, target.meta.table)} as ${
      ident(sql, scope.alias)
    } set ${joinFragments(ctx, sets, ', ')} where ${
      joinFragments(ctx, preds, ' and ')
    } returning ${returning(ctx, target, scope.alias)}`,
  );
  recordWrite(chain, target.meta.schema, target.meta.table, {
    cte: updated,
    kind: 'upsert',
    keyColumns: keyColumnsOf(target),
    label: opLabel(label, 'connect'),
    pick: () =>
      pickOf(ctx, target, (scope) => [
        ...connectPreds(ctx, scope, relation, connect.where, at.where),
        sql`exists (select 1 from ${ident(sql, root)})`,
      ]),
  });
  addRace(ctx, chain, target, connect.where);
  createChain(ctx, chain, target, connect.create, at.create, {
    parents: [childLink(root, model, relation)],
    guards: [sql`not exists (select 1 from ${ident(sql, updated)})`],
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
  gate: readonly Fragment[],
  group?: number,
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
    gate,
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
    {
      linkOnce: true,
      reach: {
        label: opLabel(label, 'connect'),
        ...(group === undefined ? {} : { group }),
      },
    },
  );
}

// ---------------------- row mutation (update / delete / restore) ----------

type RowAction =
  | { kind: 'update'; data: Rec; at: Path }
  | { kind: 'softDelete' }
  | { kind: 'hardDelete' }
  | { kind: 'restore' };

interface RowMutation {
  /** Matched rows: the full pre-image (plus `__toid`/`__tid` on a model
   * with no primary key), and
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

/** The claim's guards for untyped callers, shared with the streamed form's
 * pick (stream.ts): `orderBy` needs `limit`, and `limit` is a positive
 * integer. */
export function checkClaim(query: Rec): void {
  const limit = query.limit;
  if (query.orderBy !== undefined && limit === undefined) {
    throw new CosmoError({
      reason: 'invalid-query',
      message:
        'cosmo: `orderBy` on a bulk mutation needs `limit` — an order without a bound changes nothing (docs/transactions/row-locks.md)',
    });
  }
  if (
    limit !== undefined &&
    (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1)
  ) {
    throw new CosmoError({
      reason: 'invalid-query',
      message: 'cosmo: `limit` must be a positive integer',
    });
  }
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
  checkClaim(query);
  if (limit === undefined && lock === undefined) return sql``;
  let clause = sql``;
  if (limit !== undefined) {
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
  return sql`${clause} for update of ${ident(sql, scope.alias)}${
    lockWait(ctx, lock ?? {})
  }`;
}

/** The universal row-mutation primitive: a `sel` CTE matches rows through
 * the full read machinery (soft-delete visibility, i18n laterals, relation
 * predicates), the action addresses them by primary key with the addressing
 * re-applied (B120; `(tableoid, ctid)` for a model with no key), and update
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
    /** The op, for the overlap refusal (B123). */
    label: string;
    /** The overlap group of the op the action is part of (Write.group). */
    group?: number;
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
  // [column, value, the relation it came from]
  const fkSets: [string, Fragment, string][] = [];
  const bareBelongsTo: [string, RuntimeRelation, Rec][] = [];
  const guards: Fragment[] = [];

  // The sel CTE: matched rows + resolved translated values for the shadow
  // upsert's gap-fill (specs/i18n.md: unspecified columns copy from the
  // fallback-resolved row the caller was looking at).
  //
  // The addressing — unique where, parent joins, visibility, the caller's
  // `where`, the version guard — compiles twice: against `sel`'s scope, and
  // against the write's own row (B120). The write targets `sel`'s rows by
  // key and re-applies the addressing, so a row another transaction updated
  // meanwhile is found by identity and re-checked on its new version,
  // exactly as a plain `UPDATE … WHERE` is: still matching, it is written;
  // no longer matching, it is skipped.
  const addressing = (scope: Scope, version: boolean): Fragment[] => {
    const preds: Fragment[] = [...(options.extra?.(scope) ?? [])];
    if (action.kind === 'restore') {
      // Restore addresses only soft-deleted rows (specs/soft-delete.md: the
      // verbs partition the row space).
      preds.push(
        sql`${colRef(ctx, scope, model.meta.deletedAt!)} is not null`,
      );
      const tenant = tenantPredicate(ctx, scope);
      if (tenant !== undefined) preds.push(tenant);
    } else {
      const soft = visibilityPredicate(ctx, scope, options.flags);
      if (soft !== undefined) preds.push(soft);
    }
    // The tenant root's writes are the scope's own row (B284).
    const root = rootPredicate(ctx, scope);
    if (root !== undefined) preds.push(root);
    const where = compileWhere(
      ctx,
      scope,
      options.where,
      options.whereAt ?? [],
    );
    if (where !== undefined) preds.push(where);
    if (version && options.ifVersion !== undefined) {
      preds.push(
        sql`${colRef(ctx, scope, model.meta.version!)} = ${
          param(ctx, ['ifVersion'], options.ifVersion)
        }`,
      );
    }
    return preds;
  };
  if (options.ifVersion !== undefined && model.meta.version === undefined) {
    throw new CosmoError({
      reason: 'invalid-query',
      message:
        `cosmo: ${model.key} has no Version column — \`ifVersion\` needs one (docs/timestamps-versions.md)`,
    });
  }
  const scope = newScope(ctx, model);
  // The addressing without the version guard (unique where + visibility),
  // kept for `__present`.
  const presentPreds = options.ifVersion === undefined
    ? []
    : addressing(scope, false);
  const preds = addressing(scope, true);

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
  // A model with no primary key has nothing to address a row by but its
  // physical position (B120: a concurrent update then skips the row, and the
  // count says so).
  const key = primaryColumns(model);
  const physical = key.length === 0
    ? sql`${ident(sql, scope.alias)}.tableoid as __toid, ${
      ident(sql, scope.alias)
    }.ctid as __tid, `
    : sql``;
  // The addressed rows are the read-back's source when nothing is set (an
  // update of a streamed column alone, specs/lazy-bytes.md): `returning`'s
  // xmin rule holds for them too.
  let selBody = sql`select ${physical}${returning(ctx, model, scope.alias)}${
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
        // Resolved only for rows the addressing matched (B290): an upsert
        // that took its create branch creates no parent here.
        [sql`exists (select 1 from ${ident(sql, sel)})`],
      );
      for (const [localProp, targetProp] of relation.pairs) {
        const column = columnOf(model, localProp).column;
        const targetColumn = ident(sql, columnOf(target, targetProp).column);
        // A composite key's tenant column stays as it is; the row it now
        // names must be in this row's tenant (B312). A key that is the tenant
        // column alone was refused at intake.
        if (localProp === model.meta.tenant) {
          const [row, linked] = [nextAlias(ctx, 'm'), nextAlias(ctx, 'l')];
          guards.push(
            moveGuard(
              ctx,
              sql`select 1 from ${ident(sql, sel)} as ${ident(sql, row)}, ${
                ident(sql, resolved)
              } as ${ident(sql, linked)} where ${
                ident(sql, linked)
              }.${targetColumn} is distinct from ${ident(sql, row)}.${
                ident(sql, column)
              }`,
              `${model.key}.${prop}`,
            ),
          );
          continue;
        }
        const value = sql`(select ${targetColumn} from ${
          ident(sql, resolved)
        })`;
        // Composite keys sharing a column: set once, the rest agree (B312).
        const prior = fkSets.find(([set]) => set === column);
        if (prior !== undefined) {
          guards.push(
            agreeGuard(
              ctx,
              prior[1],
              value,
              `${model.key}.${localProp}:${prior[2]}:${prop}`,
            ),
          );
          continue;
        }
        fkSets.push([column, value, prop]);
      }
    } else {
      bareBelongsTo.push([prop, relation, entry]);
    }
  }

  // The parent-table action.
  const alias = nextAlias(ctx, 'u');
  const table = tableRef(ctx, model.meta.schema, model.meta.table);
  // References read the row through the UPDATE's own alias — the version
  // the statement writes, as Postgres's `set a = b` does; a translated
  // prop, which no FROM item can join to it, through a correlated pick
  // (specs/column-refs.md "Writes").
  const row: Scope = {
    model,
    alias,
    shadow: (prop) => shadowRead(ctx, row, prop),
  };
  // `UniqueWhere` is a type-level promise about the database, and a dropped
  // constraint breaks it without breaking the query: the addressing would
  // then match several rows and the write would hit all of them. One
  // uncorrelated count over the CTE the addressing already built keeps the
  // statement to a single row or none (specs/mutations.md "Singular
  // cardinality"); the close reports the count so the executor can tell a
  // stale unique from a plain miss.
  const only = options.singular === true
    ? [sql`(select count(*) from ${ident(sql, sel)}) = 1`]
    : [];
  const byKey = key.length === 0
    ? sql`(${ident(sql, alias)}.tableoid, ${
      ident(sql, alias)
    }.ctid) in (select __toid, __tid from ${ident(sql, sel)})`
    : sql`(${
      joinFragments(
        ctx,
        key.map((column) => sql`${ident(sql, alias)}.${ident(sql, column)}`),
        ', ',
      )
    }) in (select ${
      joinFragments(ctx, key.map((column) => sql`${ident(sql, column)}`), ', ')
    } from ${ident(sql, sel)})`;
  // The scalar assignments, built once: the SET carries them, and a scoped
  // write's reference guards (B283) read them as the row will hold them —
  // an unwritten column as the row holds it now.
  const assigned = new Map<string, Fragment>();
  for (const [prop, value] of partition.scalars) {
    const column = columnOf(model, prop);
    assigned.set(
      prop,
      updateValue(
        ctx,
        column,
        sql`${ident(sql, alias)}.${ident(sql, column.column)}`,
        value,
        [...dataAt, prop],
        { scope: row, model: model.key },
      ),
    );
  }
  guards.push(
    ...referenceGuards(
      ctx,
      model,
      [...assigned.keys()],
      (prop) =>
        assigned.get(prop) ??
          sql`${ident(sql, alias)}.${ident(sql, columnOf(model, prop).column)}`,
    ),
  );
  // A connect the write depends on gates the write itself, not the
  // addressing: an upsert whose update-branch connect missed still took the
  // update branch, and reports the miss (B122).
  const addressed = joinFragments(
    ctx,
    [byKey, ...only, ...addressing(row, true), ...guards.splice(0)],
    ' and ',
  );
  let out = sel;
  if (action.kind === 'hardDelete') {
    out = addCte(
      ctx,
      chain,
      sql`delete from ${table} as ${
        ident(sql, alias)
      } where ${addressed} returning ${returning(ctx, model, alias)}`,
    );
    recordWrite(chain, model.meta.schema, model.meta.table, {
      cte: out,
      kind: 'delete',
      keyColumns: keyColumnsOf(model),
      label: options.label,
      pick: sel,
      ...(options.group === undefined ? {} : { group: options.group }),
    });
  } else {
    // An update that sets no root column is a read (B218): no stamp, no
    // version bump, no UPDATE at all — so a find-or-create `upsert` with
    // `update: {}` takes no row lock, refreshes no live query and fails no
    // concurrent `ifVersion` edit. Nested writes still run; a translation
    // still stamps the parent, whose translated value changed.
    const changes = action.kind !== 'update' || partition.scalars.length > 0 ||
      fkSets.length > 0 || partition.shadow.length > 0;
    const sets: Fragment[] = changes ? ownedSets(ctx, model, alias) : [];
    if (action.kind === 'softDelete' || action.kind === 'restore') {
      const column = ident(sql, columnOf(model, model.meta.deletedAt!).column);
      // A re-delete keeps the first deletion time (B129): a purge by age
      // must not see a row it already outlived come back young.
      sets.push(
        action.kind === 'softDelete'
          ? sql`${column} = coalesce(${ident(sql, alias)}.${column}, ${
            nowFor(ctx, model, model.meta.deletedAt!)
          })`
          : sql`${column} = null`,
      );
    }
    for (const [prop, value] of assigned) {
      sets.push(
        sql`${ident(sql, columnOf(model, prop).column)} = ${value}`,
      );
    }
    for (const [column, value] of fkSets) {
      sets.push(sql`${ident(sql, column)} = ${value}`);
    }
    if (sets.length > 0) {
      out = addCte(
        ctx,
        chain,
        sql`update ${table} as ${ident(sql, alias)} set ${
          joinFragments(ctx, sets, ', ')
        } where ${addressed} returning ${returning(ctx, model, alias)}`,
      );
      recordWrite(chain, model.meta.schema, model.meta.table, {
        cte: out,
        kind: 'upsert',
        keyColumns: keyColumnsOf(model),
        old: sel,
        label: options.label,
        pick: sel,
        sets: [
          ...[...assigned.keys()].map((prop) => columnOf(model, prop).column),
          ...fkSets.map(([column]) => column),
        ],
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
      sql`${ident(sql, i18nMeta.parentColumn)}`,
      sql`${ident(sql, i18nMeta.langColumn)}`,
    ];
    const vals: Fragment[] = [
      sql`s.${ident(sql, parentPk)}`,
      sql`${lang}::text`,
    ];
    const conflictSets: Fragment[] = [];
    const translated = (prop: string) =>
      sql`s.${sql(`__tr_${columnOf(model, prop).column}`)}`;
    // References here read `sel`'s copy of the row, the translated props as
    // it resolved them — the snapshot the gap-fill reads too.
    const source: Scope = { model, alias: 's', shadow: translated };
    for (const prop of i18nMeta.columns) {
      const column = columnOf(model, prop);
      const current = translated(prop);
      cols.push(sql`${ident(sql, column.column)}`);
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
          sql`${ident(sql, column.column)} = excluded.${
            ident(sql, column.column)
          }`,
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
      }) select ${joinFragments(ctx, vals, ', ')} from ${ident(sql, sel)} as s${
        // Only the rows the parent write reached, when there was one (a row
        // it skipped on a concurrent change keeps its translation too).
        out !== sel
          ? sql` where s.${ident(sql, parentPk)} in (select ${
            ident(sql, parentPk)
          } from ${ident(sql, out)})`
          : options.singular === true
          ? sql` where (select count(*) from ${ident(sql, sel)}) = 1`
          : sql``} on conflict (${ident(sql, i18nMeta.parentColumn)}, ${
        ident(sql, i18nMeta.langColumn)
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
    const pairs = relation.pairs.map((
      [localProp, targetProp],
    ) => [targetProp, localProp] as [string, string]);
    const nested = applyUpdateData(
      ctx,
      chain,
      target,
      entry,
      [...dataAt, prop],
      (targetScope) => [rowIn(ctx, targetScope, target, pairs, out, model)],
      `${prop}.update`,
    );
    mustReach(
      ctx,
      chain,
      `${model.key}.${prop}`,
      out,
      target,
      (parent) =>
        ctx.sql`exists (select 1 from ${ident(sql, nested.sel)} as __s where ${
          pairsEqual(ctx, target, '__s', model, parent, pairs)
        })`,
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

/** `(a.x, …) = (b.y, …)` over `[aProp, bProp]` pairs. */
function pairsEqual(
  ctx: Ctx,
  aModel: RuntimeModel,
  a: string,
  bModel: RuntimeModel,
  b: string,
  pairs: readonly [string, string][],
): Fragment {
  const { sql } = ctx;
  const left = pairs.map(([aProp]) =>
    sql`${ident(sql, a)}.${ident(sql, columnOf(aModel, aProp).column)}`
  );
  const right = pairs.map(([, bProp]) =>
    sql`${ident(sql, b)}.${ident(sql, columnOf(bModel, bProp).column)}`
  );
  return sql`(${joinFragments(ctx, left, ', ')}) = (${
    joinFragments(ctx, right, ', ')
  })`;
}

/** A to-one nested `update` must reach a row under every parent row it ran
 * for (B128) — as `connect` must, and as Prisma's does. `reach` says, for
 * the parent row aliased by its argument, that the update matched one. */
function mustReach(
  ctx: Ctx,
  chain: Chain,
  label: string,
  parentCte: string,
  target: RuntimeModel,
  reach: (parent: string) => Fragment,
): void {
  const { sql } = ctx;
  // Under a scope the miss may be another tenant's row, and says so as
  // every other scoped miss does (B289).
  const hint = tenantHint(ctx, target);
  pushCheck(
    chain,
    {
      kind: 'update',
      cte: parentCte,
      expected: 0,
      label,
      alias: `__chk${chain.checks.length}`,
      flag: true,
      ...(hint === undefined ? {} : { hint }),
    },
    sql`exists (select 1 from ${ident(sql, parentCte)} as __p where not ${
      reach('__p')
    })`,
  );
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
    sql`${ident(sql, scope.alias)}.${
      ident(sql, columnOf(model, childProp).column)
    }`
  );
  const parentCols = pairs.map(([, parentProp]) =>
    sql`p.${ident(sql, columnOf(parentModel, parentProp).column)}`
  );
  return sql`(${joinFragments(ctx, childCols, ', ')}) in (select ${
    joinFragments(ctx, parentCols, ', ')
  } from ${ident(sql, parentCte)} as p)`;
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
  label: string,
  where?: Rec,
  whereAt?: Path,
): RowMutation {
  return mutateRows(ctx, chain, model, {
    extra,
    where,
    whereAt,
    flags: {},
    action: { kind: 'update', data, at: dataAt },
    label,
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
      }, opLabel(label, 'set'));
      const list = listOf(chain);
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
          'set',
          list,
        );
      });
      settleList(ctx, chain, target, list);
    }
    if (entry.disconnect !== undefined) {
      detachChildren(ctx, chain, relation, target, (scope) => {
        const preds = [parentJoin(scope)];
        const soft = visibilityPredicate(ctx, scope, {});
        if (soft !== undefined) preds.push(soft);
        const where = compileWhere(ctx, scope, entry.disconnect, [
          ...at,
          'disconnect',
        ]);
        if (where !== undefined) preds.push(where);
        return preds;
      }, opLabel(label, 'disconnect'));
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
      const list = listOf(chain);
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
          list,
        );
      });
      settleList(ctx, chain, target, list);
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
      const nested = applyUpdateData(
        ctx,
        chain,
        target,
        isScoped ? scoped.data as Rec : entry.update as Rec,
        isScoped ? [...at, 'update', 'data'] : [...at, 'update'],
        (scope) => {
          const preds = [parentJoin(scope)];
          const soft = visibilityPredicate(ctx, scope, {});
          if (soft !== undefined) preds.push(soft);
          return preds;
        },
        opLabel(label, 'update'),
        isScoped ? scoped.where : undefined,
        [...at, 'update', 'where'],
      );
      // A hasMany `update: { where, data }` is a filter: zero rows is fine.
      if (!isScoped) {
        mustReach(
          ctx,
          chain,
          label,
          parentCte,
          target,
          (parent) =>
            sql`exists (select 1 from ${ident(sql, nested.sel)} as __s where ${
              pairsEqual(ctx, target, '__s', model, parent, link.pairs)
            })`,
        );
      }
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
        label: opLabel(label, 'delete'),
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
  // Every join-row predicate: its arms, and the join table's tenant
  // (specs/tenant-scopes.md) — another tenant's link is no link.
  const withJoinArms = (joined: Fragment, scope: Scope) => {
    for (const arm of joinArms(relation)) {
      joined = withArm(ctx, joined, scope, arm);
    }
    const parts = [joined, tenantPredicate(ctx, scope)];
    return joinFragments(
      ctx,
      parts.filter((part): part is Fragment => part !== undefined),
      ' and ',
    );
  };
  // Writes that copy no key from the parent row say outright that it was
  // written (B290): an upsert that took its create branch, or an update
  // that matched nothing, links and creates nothing here.
  const written = [sql`exists (select 1 from ${ident(sql, parentCte)})`];
  const throughParentJoin = (scope: Scope) =>
    withJoinArms(
      rowIn(
        ctx,
        scope,
        through,
        relation.pairs.map((
          [localProp, throughProp],
        ) => [throughProp, localProp] as [string, string]),
        parentCte,
        model,
      ),
      scope,
    );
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
      const soft = visibilityPredicate(ctx, targetScope, {});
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
    // connect the list (idempotently — ON CONFLICT DO NOTHING). The two
    // halves are disjoint by construction: one op.
    const group = ++chain.groups;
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
      label: opLabel(label, 'set'),
      group,
    });
    entry.set.forEach((where, index) => {
      const guards: Fragment[] = [];
      const setAt = [...at, 'set', index];
      const resolved = resolveConnect(
        ctx,
        chain,
        target,
        { where, op: 'set' },
        { where: setAt, create: setAt },
        label,
        guards,
        written,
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
        {
          onConflictNothing: true,
          reach: { label: opLabel(label, 'set'), group },
        },
      );
    });
  }
  if (entry.disconnect !== undefined) {
    mutateRows(ctx, chain, through, {
      extra: joinRowPreds(entry.disconnect, [...at, 'disconnect']),
      flags: {},
      action: { kind: 'hardDelete' },
      label: opLabel(label, 'disconnect'),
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
    const group = ++chain.groups;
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
        written,
        group,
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
      ], { onConflictNothing: scoped.skipDuplicates, guards: written });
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
        const soft = visibilityPredicate(ctx, scope, {});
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
      label: opLabel(label, 'update'),
    });
    if (!isScoped) {
      // A hasOneThrough `update` must reach its row (B128): one of the
      // matched targets is joined to the parent row.
      mustReach(ctx, chain, label, parentCte, target, (parent) => {
        const joinScope = newScope(ctx, through, false);
        const joined = withJoinArms(
          pairsEqual(
            ctx,
            through,
            joinScope.alias,
            model,
            parent,
            relation.pairs.map((
              [localProp, throughProp],
            ) => [throughProp, localProp] as [string, string]),
          ),
          joinScope,
        );
        return sql`exists (select 1 from ${
          ident(sql, targetMutation.sel)
        } as __s where exists (select 1 from ${
          scopeFrom(ctx, joinScope)
        } where ${
          farJoin(joinScope, { model: target, alias: '__s' })
        } and ${joined}))`;
      });
    }
    if (isScoped && scoped.data!.join !== undefined) {
      mutateRows(ctx, chain, through, {
        extra: joinRowPreds(scoped.where, [...at, 'update', 'where']),
        flags: {},
        action: {
          kind: 'update',
          data: scoped.data!.join,
          at: [...at, 'update', 'data', 'join'],
        },
        label: opLabel(label, 'update'),
      });
    }
    if (isScoped && scoped.create !== undefined) {
      // The upsert-flavored nested update (src/types/inputs.ts): when the
      // scoped update matched nothing, create these rows instead.
      const guard = sql`not exists (select 1 from ${
        ident(sql, targetMutation.sel)
      })`;
      scoped.create.forEach((element, index) => {
        const elementAt = [...at, 'update', 'create', index];
        const created = createChain(ctx, chain, target, element, elementAt, {
          guards: [...written, guard],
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
          const soft = visibilityPredicate(ctx, scope, {});
          if (soft !== undefined) preds.push(soft);
          return preds;
        },
        where: entry.delete,
        whereAt: [...at, 'delete'],
        flags: {},
        action: { kind: 'softDelete' },
        label: opLabel(label, 'delete'),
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
        label: opLabel(label, 'delete'),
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
        label: opLabel(label, 'delete'),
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
  label: string,
): void {
  const { sql } = ctx;
  const scope = newScope(ctx, target);
  // A composite key's tenant column stays: the child keeps its tenant, and
  // the key's other columns going null detach it (B312).
  const sets = relation.pairs
    .filter(([, targetProp]) => targetProp !== target.meta.tenant)
    .map(([, targetProp]) =>
      sql`${ident(sql, columnOf(target, targetProp).column)} = null`
    );
  const cte = addCte(
    ctx,
    chain,
    sql`update ${tableRef(ctx, target.meta.schema, target.meta.table)} as ${
      ident(sql, scope.alias)
    } set ${joinFragments(ctx, sets, ', ')} where ${
      joinFragments(ctx, preds(scope), ' and ')
    } returning ${returning(ctx, target, scope.alias)}`,
  );
  recordWrite(chain, target.meta.schema, target.meta.table, {
    cte,
    kind: 'upsert',
    keyColumns: keyColumnsOf(target),
    label,
    pick: () => pickOf(ctx, target, preds),
  });
}

/** The rows a direct write addresses, re-read for the overlap refusal. */
function pickOf(
  ctx: Ctx,
  model: RuntimeModel,
  preds: (scope: Scope) => Fragment[],
): Fragment {
  const { sql } = ctx;
  const scope = newScope(ctx, model);
  return sql`select ${ident(sql, scope.alias)}.* from ${
    scopeFrom(ctx, scope)
  } where ${joinFragments(ctx, preds(scope), ' and ')}`;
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
  once: boolean,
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
        ctes.map((cte) =>
          sql`select to_jsonb(s) as j from ${ident(sql, cte)} as s`
        ),
        ' union all ',
      );
      const value =
        sql`(select coalesce(jsonb_agg(x.j), '[]'::jsonb) from (${rows} limit ${
          constant(watch.cap + 1)
        }) as x)`;
      // A many-row result carries the images on its first row alone.
      items.push(
        once
          ? sql`case when row_number() over () = 1 then ${value} end as ${
            ident(sql, alias)
          }`
          : sql`${value} as ${ident(sql, alias)}`,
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
  const model = ctx.schema.tables.get(`${schema}.${table}`);
  // The chain's rows of a LazyBytes model carry their xmin (`returning`).
  const xmin = model !== undefined && hasLazy(model) ? sql`, b.xmin` : sql``;
  let base = sql`select b.*${xmin} from ${ident(sql, schema)}.${
    ident(sql, table)
  } as b`;
  const exclusions: Fragment[] = [];
  for (const write of writes) {
    if (write.kind === 'insert') continue;
    const match = write.keyColumns.map((column) =>
      sql`x.${ident(sql, column)} = b.${ident(sql, column)}`
    );
    exclusions.push(
      sql`not exists (select 1 from ${ident(sql, write.cte)} as x where ${
        joinFragments(ctx, match, ' and ')
      })`,
    );
  }
  if (exclusions.length > 0) {
    base = sql`${base} where ${joinFragments(ctx, exclusions, ' and ')}`;
  }
  const unions = writes
    .filter((write) => write.kind !== 'delete')
    .map((write) => sql`select * from ${ident(sql, write.cte)}`);
  return joinFragments(ctx, [base, ...unions], ' union all ');
}

/** Whether a model has a `LazyBytes` column (specs/lazy-bytes.md). */
function hasLazy(model: RuntimeModel): boolean {
  return Object.values(model.meta.columns).some((column) =>
    column.lazy === true
  );
}

/** A write's `returning` list: its rows whole — and, for a model with a
 * `LazyBytes` column, the row's `xmin`, which `*` omits and the read-back's
 * descriptor names (specs/lazy-bytes.md). The new row version's `xmin` is
 * the writing transaction's: a handle the write returns reads it after
 * commit. */
function returning(ctx: Ctx, model: RuntimeModel, alias?: string): Fragment {
  const { sql } = ctx;
  const all = alias === undefined ? sql`*` : sql`${ident(sql, alias)}.*`;
  if (!hasLazy(model)) return all;
  return alias === undefined
    ? sql`${all}, xmin`
    : sql`${all}, ${ident(sql, alias)}.xmin`;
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

/** One overlap check per pair of writes that can reach one row of one
 * table (B123): Postgres applies only one modification per row per
 * statement, and which one wins is the plan's choice — so a pair that met
 * refuses the call instead. Inserts cannot meet an update (the statement
 * cannot see its own inserts) and two inserts meet as a unique violation;
 * a model with no primary key has no identity to compare. A join row a
 * `connect` / `set` links (`on conflict do nothing`) meets the link it
 * finds: beside a delete of that link, whether it survives is the plan's
 * choice too (B291); beside an update or another link it changes nothing.
 * The entries of one listed op are one change (B296). */
function addOverlaps(ctx: Ctx, chain: Chain): void {
  const { sql } = ctx;
  for (const [key, writes] of chain.writes) {
    const model = ctx.schema.tables.get(key);
    if (model === undefined || model.meta.primaryKey.length === 0) continue;
    if (`${model.meta.schema}.${model.meta.table}` !== key) continue;
    const labeled = writes.filter((write) => write.label !== undefined);
    const columns = primaryColumns(model);
    const using = joinFragments(
      ctx,
      columns.map((column) => sql`${ident(sql, column)}`),
      ', ',
    );
    const picks = new Map<Write, string>();
    const pickOf = (write: Write): string => {
      let name = picks.get(write);
      if (name === undefined) {
        // Every labeled write records its pick (recordWrite's callers).
        const pick = write.pick!;
        name = typeof pick === 'string' ? pick : addCte(ctx, chain, pick());
        picks.set(write, name);
      }
      return name;
    };
    for (let a = 0; a < labeled.length; a++) {
      for (let b = a + 1; b < labeled.length; b++) {
        const [x, y] = [labeled[a], labeled[b]];
        if (x.group !== undefined && x.group === y.group) continue;
        if (x.branch !== undefined && y.branch !== x.branch) continue;
        if (
          (x.kind === 'insert' || y.kind === 'insert') &&
          !(x.kind === 'delete' || y.kind === 'delete')
        ) continue;
        const pair = sql`${ident(sql, pickOf(labeled[a]))} as __a join ${
          ident(sql, pickOf(labeled[b]))
        } as __b using (${using})`;
        const text = joinFragments(
          ctx,
          columns.map((column) => sql`${ident(sql, column)}::text`),
          ', ',
        );
        pushCheck(
          chain,
          {
            kind: 'overlap',
            cte: labeled[a].cte,
            expected: 0,
            label: labeled[a].label!,
            alias: `__chk${chain.checks.length}`,
            flag: true,
            ops: [labeled[a].label!, labeled[b].label!],
            model: model.key,
            key: model.meta.primaryKey,
          },
          sql`exists (select 1 from ${pair})`,
          sql` || concat_ws(', ', ${text}) from ${pair} limit 1`,
        );
      }
    }
  }
}

/** The check columns of a close. A chain holding one write projects each
 * check for the runtime to test — nothing was written either way. A longer
 * chain raises inside the statement (B121): each failed check casts its
 * marker to int, and the `22P02` aborts the statement, rolling back every
 * write it made; the executor maps the marker back to the check's error.
 * The marker sits in a sub-select, so the planner cannot fold the cast
 * into a plan-time failure. `root` adds the singular verbs' not-found.
 * The overlap checks are added first (addOverlaps). */
function checkColumns(
  ctx: Ctx,
  chain: Chain,
  root?: { found: Fragment; matched?: string; present?: string },
): { items: Fragment[]; raising: boolean } {
  const { sql } = ctx;
  let writes = 0;
  for (const list of chain.writes.values()) writes += list.length;
  const raising = writes > 1;
  // Overlaps first: of two writes that met, the losing one can also look
  // like a connect that matched nothing — the overlap is the cause.
  const order = chain.checks.map((_, index) => index);
  order.sort((a, b) =>
    Number(chain.checks[b].kind === 'overlap') -
    Number(chain.checks[a].kind === 'overlap')
  );
  const items = order.map((index) => {
    const check = chain.checks[index];
    const failed = chain.failures[index];
    if (!raising) {
      return check.flag === true
        ? sql`(${failed}) as ${ident(sql, check.alias)}`
        : sql`(select count(*) from ${ident(sql, check.cte)}) as ${
          ident(sql, check.alias)
        }`;
    }
    const detail = chain.details[index];
    const marker = detail === undefined
      ? sql`(select ${sql.unsafe(`'cosmo:check:${index}'`)}::text)`
      : sql`(select ${sql.unsafe(`'cosmo:check:${index}:'`)}::text${detail})`;
    return sql`case when ${failed} then ${marker}::int end as ${
      ident(sql, check.alias)
    }`;
  });
  if (raising && root?.matched !== undefined) {
    const present = root.present === undefined
      ? sql`''`
      : sql`(exists (select 1 from ${ident(sql, root.present)}))::text`;
    items.push(
      sql`case when not ${root.found} then (select 'cosmo:check:root:'::text || (select count(*) from ${
        ident(sql, root.matched)
      }) || ':' || ${present})::int end as __root`,
    );
  }
  return { items, raising };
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
  // Before the overrides: an overlap's pick reads the table as the
  // statement found it, not the chain's post-state.
  addOverlaps(ctx, chain);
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
    sql`(${rootFrom}) as ${ident(sql, scope.alias)}`,
  );
  const found = sql`exists (select 1 from (${rootFrom}) as f)`;
  const spine: Fragment[] = [sql`${found} as __found`];
  if (present !== undefined) {
    spine.push(sql`exists (select 1 from ${ident(sql, present)}) as __present`);
  }
  // How many rows the `UniqueWhere` addressed: `1` on every healthy schema,
  // and the one number that tells a stale unique from a plain miss when the
  // cardinality guard held the write back (specs/mutations.md "Singular
  // cardinality").
  if (matched !== undefined) {
    spine.push(sql`(select count(*) from ${ident(sql, matched)}) as __matched`);
  }
  const checks = checkColumns(ctx, chain, { found, matched, present });
  spine.push(...checks.items);
  const { items, images } = imageColumns(ctx, chain, false);
  spine.push(...items);
  // Every CTE reads one snapshot, and the database's own foreign-key
  // actions run at statement end: the projection cannot see what they did
  // (B320). When the chain sets one off, the root rides out as text, and a
  // second statement reads the tree the write left.
  const reread = setsOffActions(ctx.schema, chain);
  if (reread) {
    const columns = physical(model).map(([, column]) =>
      sql`f.${ident(sql, column.column)}::text`
    );
    spine.push(
      sql`(select array[${
        joinFragments(ctx, columns, ', ')
      }] from (${rootFrom}) as f limit 1) as __row`,
    );
  }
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
    ...(checks.raising ? { raising: true } : {}),
    races: chain.races,
    ...(reread ? { reread: true } : {}),
  };
}

/** Per schema: each table's foreign-key actions, as the tables referencing
 * it declare them (B320) — whether a delete there sets one off, and which
 * of its columns an `ON UPDATE` action follows. */
const actionsOn = new WeakMap<
  RuntimeSchema,
  Map<string, { onDelete: boolean; onUpdate: Set<string> }>
>();

function fkActionsOf(
  schema: RuntimeSchema,
): Map<string, { onDelete: boolean; onUpdate: Set<string> }> {
  let found = actionsOn.get(schema);
  if (found !== undefined) return found;
  found = new Map();
  for (const model of Object.values(schema.models)) {
    for (const relation of Object.values(model.meta.relations)) {
      if (relation.onDelete === undefined && relation.onUpdate === undefined) {
        continue;
      }
      const target = schema.models[relation.target];
      const key = `${target.meta.schema}.${target.meta.table}`;
      const entry = found.get(key) ?? { onDelete: false, onUpdate: new Set() };
      if (relation.onDelete !== undefined) entry.onDelete = true;
      if (relation.onUpdate !== undefined) {
        for (const [, targetProp] of relation.pairs) {
          entry.onUpdate.add(columnOf(target, targetProp).column);
        }
      }
      found.set(key, entry);
    }
  }
  actionsOn.set(schema, found);
  return found;
}

/** Whether a write of the chain sets off a foreign-key action: a delete of
 * a table some key cascades or nulls from, or an update of a column an
 * `ON UPDATE` action follows. A trigger cannot be seen, and is not here. */
function setsOffActions(schema: RuntimeSchema, chain: Chain): boolean {
  const actions = fkActionsOf(schema);
  if (actions.size === 0) return false;
  for (const [key, writes] of chain.writes) {
    const on = actions.get(key);
    if (on === undefined) continue;
    for (const write of writes) {
      if (write.kind === 'delete' && on.onDelete) return true;
      if (write.sets?.some((column) => on.onUpdate.has(column)) === true) {
        return true;
      }
    }
  }
  return false;
}

/** The physical columns `physicalColumns` projects, with their props. */
function physical(model: RuntimeModel): [string, ColumnMeta][] {
  return Object.entries(model.meta.columns).filter(([prop, column]) =>
    column.custom === undefined && !model.shadowProps.has(prop)
  );
}

/** The returned tree of a write that set off a foreign-key action (B320),
 * read in a second statement after it — in its transaction, so nothing
 * else commits between. The root is the table's row by primary key, or
 * the write's own image of it (`image`, its columns as text) when it is
 * gone: a deleted root is returned as it was, its relations as the
 * database now has them. */
export function compileReread(
  ctx: Ctx,
  model: RuntimeModel,
  query: Rec,
  image: readonly (string | null)[],
): { statement: Fragment; plan: RowPlan } {
  const { sql } = ctx;
  const columns = physical(model);
  const table = tableRef(ctx, model.meta.schema, model.meta.table);
  const imaged = () =>
    sql`(select ${
      joinFragments(
        ctx,
        columns.map(([, column], index) =>
          sql`${param(ctx, ['__row', index], image[index])}::text::${
            sql.unsafe(paramCast(column))
          } as ${ident(sql, column.column)}`
        ),
        ', ',
      )
    }) as i`;
  const names = joinFragments(
    ctx,
    columns.map(([, column]) => sql`${ident(sql, column.column)}`),
    ', ',
  );
  const keys = model.meta.primaryKey.map((prop) =>
    ident(sql, columnOf(model, prop).column)
  );
  const same = () =>
    joinFragments(
      ctx,
      keys.map((key) => sql`t.${key} = i.${key}`),
      ' and ',
    );
  // A LazyBytes descriptor names the row's xmin (specs/lazy-bytes.md): the
  // table's, or none for a root that is gone — its handle reads as changed.
  const lazy = hasLazy(model);
  const rootFrom = keys.length === 0
    ? sql`select ${names} from ${imaged()}`
    : sql`select ${
      joinFragments(
        ctx,
        columns.map(([, column]) => sql`t.${ident(sql, column.column)}`),
        ', ',
      )
    }${
      lazy ? sql`, t.xmin` : sql``
    } from ${table} as t join ${imaged()} on ${same()} union all select ${names}${
      lazy ? sql`, null::xid as xmin` : sql``
    } from ${imaged()} where not exists (select 1 from ${table} as t where ${same()})`;
  const scope = newScope(ctx, model);
  const level: Rec = {
    select: query.select,
    omit: query.omit,
    include: query.include,
    withDeleted: true,
  };
  const core = buildLevelCore(
    ctx,
    scope,
    level,
    'native',
    [],
    sql`(${rootFrom}) as ${ident(sql, scope.alias)}`,
  );
  return { statement: core.query, plan: core.plan };
}

/** Close a bulk mutation with its count (+ checks). The count is the rows
 * the write changed, not the rows its addressing matched (B120): a row a
 * concurrent transaction moved out of the filter is not counted. */
function closeCount(
  ctx: Ctx,
  chain: Chain,
  count: Fragment,
): CompiledMutation {
  const { sql } = ctx;
  const items: Fragment[] = [sql`${count} as n`];
  addOverlaps(ctx, chain);
  const checks = checkColumns(ctx, chain);
  items.push(...checks.items);
  const imaged = imageColumns(ctx, chain, false);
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
    ...(checks.raising ? { raising: true } : {}),
    races: chain.races,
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
    ctx.sql`select * from ${ident(ctx.sql, root)}`,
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
    label: `${model.key}.update`,
  });
  return closeSingular(
    ctx,
    chain,
    model,
    query,
    ctx.sql`select ${physicalColumns(ctx, model)} from ${
      ident(ctx.sql, mutation.out)
    }`,
    mutation.present,
    mutation.matched,
  );
}

/** Mark the writes recorded so far, not yet on a branch, as `branch`'s. */
function branch(chain: Chain, name: 'update' | 'create'): void {
  for (const writes of chain.writes.values()) {
    for (const write of writes) write.branch ??= name;
  }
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
    label: `${model.key}.upsert`,
  });
  // The create branch runs exactly when the (visibility-scoped) update
  // matched nothing — a soft-deleted row without withDeleted looks missing,
  // so create runs (specs/soft-delete.md edge cases). With `ifVersion` it
  // keys on the row's presence instead: a present row with another version
  // creates nothing and the close reports the conflict.
  const taken = sql`exists (select 1 from ${
    ident(sql, mutation.present ?? mutation.sel)
  })`;
  // Each branch's checks hold only on the branch that ran (B122): the
  // create branch must not report the update branch's missing connect.
  gateChecks(ctx, chain, 0, taken);
  branch(chain, 'update');
  // The create branch's checks hold under its guard already: every write
  // and check under a create runs where its row was written (B290).
  const createRoot = createChain(ctx, chain, model, query.create as Rec, [
    'create',
  ], { guards: [sql`not ${taken}`] });
  branch(chain, 'create');
  // Two upserts racing on one new key both take the create branch; the
  // loser's insert hits the selector's own unique (B122).
  addRace(ctx, chain, model, query.where as Rec, query.withDeleted === true);
  const cols = physicalColumns(ctx, model);
  return closeSingular(
    ctx,
    chain,
    model,
    query,
    sql`select ${cols} from ${
      ident(sql, mutation.out)
    } union all select ${cols} from ${ident(sql, createRoot)}`,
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
    label: `${model.key}.delete`,
  });
  return closeSingular(
    ctx,
    chain,
    model,
    query,
    ctx.sql`select ${physicalColumns(ctx, model)} from ${
      ident(ctx.sql, mutation.out)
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
    label: `${model.key}.restore`,
  });
  return closeSingular(
    ctx,
    chain,
    model,
    query,
    ctx.sql`select ${physicalColumns(ctx, model)} from ${
      ident(ctx.sql, mutation.out)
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

export { PARAM_CEILING };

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
    // The database clock is an expression, not a text the batch's array can
    // carry (B286).
    if (isNowOp(column, value)) return true;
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

/** Most text one batch column's array literal holds, by `textWeight`'s
 * estimate (B402): each column ships as one string, and a string past V8's
 * limit (~512 MiB) cannot be built at all — six 100 MB values in one column
 * failed with a bare `RangeError: Invalid string length` where six
 * `create` calls worked. Well under the limit, so an estimate that is off
 * by the escaping still fits. */
export const BATCH_TEXT_BUDGET = 64 * 1024 * 1024;

/** An upper-bound estimate of the characters `value` adds to a batch
 * column's array literal (where.ts#arrayLiteral): a string quoted, bytes as
 * hex, a document by its leaves. */
export function textWeight(value: unknown): number {
  if (typeof value === 'string') return value.length + 3;
  if (value instanceof Uint8Array) return 2 * value.length + 5;
  if (typeof value !== 'object' || value === null || value instanceof Date) {
    return 40;
  }
  let weight = 3;
  for (const [key, entry] of Object.entries(value)) {
    weight += key.length + 4 + textWeight(entry);
  }
  return weight;
}

/** How `createMany`'s data splits into statements: consecutive slices,
 * each holding at most PER_ROW_CHUNK per-row elements whose parameters stay
 * under PARAM_CEILING, and batch elements whose values for any one column
 * stay under BATCH_TEXT_BUDGET (B402) — their column set binds one array
 * per column, so a row count alone never splits them. One slice for any
 * call the old single statement could run. The slices run in one
 * transaction (`model-client.ts#chunkedCreateMany`): the call stays
 * atomic. */
export function createManyChunks(
  model: RuntimeModel,
  data: readonly Rec[],
): Rec[][] {
  const chunks: Rec[][] = [];
  let current: Rec[] = [];
  let rows = 0;
  let weight = 0;
  let text = new Map<string, number>();
  const cut = () => {
    chunks.push(current);
    current = [];
    rows = 0;
    weight = 0;
    text = new Map();
  };
  for (const element of data) {
    if (perRow(model, element)) {
      const own = paramWeight(element);
      if (
        current.length > 0 &&
        (rows === PER_ROW_CHUNK || weight + own > PARAM_CEILING)
      ) cut();
      rows++;
      weight += own;
    } else {
      const own = Object.entries(element).map(([prop, value]) =>
        [prop, textWeight(value)] as const
      );
      if (
        current.length > 0 &&
        own.some(([prop, size]) =>
          (text.get(prop) ?? 0) + size > BATCH_TEXT_BUDGET
        )
      ) cut();
      for (const [prop, size] of own) {
        text.set(prop, (text.get(prop) ?? 0) + size);
      }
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
  upsert?: BulkUpsert,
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
    columns.push(sql`${ident(sql, column.column)}`);
    arrays.push(
      sql`${
        params(ctx, paths, raws, columnText(batch, indices, prop))
      }::text[]`,
    );
    values.push(
      sql`u.${ident(sql, name)}${sql.unsafe(`::${paramCast(column)}`)}`,
    );
  });
  // The tenant column (specs/tenant-scopes.md): stamped, or each row's
  // value guarded against the scope's.
  const guards: Fragment[] = [];
  const prop = model.meta.tenant;
  if (prop !== undefined) {
    const tenant = tenantOf(ctx, model);
    const position = props.indexOf(prop);
    if (tenant === undefined) {
      if (position === -1) unscopedCreate(model, ['data', indices[0], prop]);
    } else {
      const scope = scopeOperand(ctx, model, tenant);
      if (position === -1) {
        columns.push(sql`${ident(sql, columnOf(model, prop).column)}`);
        values.push(scope);
      } else {
        guards.push(
          tenantGuard(ctx, values[position], scope, `${model.key}.${prop}`),
        );
      }
    }
  }
  guards.push(
    ...referenceGuards(ctx, model, props, (written) => {
      const position = props.indexOf(written);
      if (position !== -1) return values[position];
      return written === prop && tenantOf(ctx, model) !== undefined
        ? values[props.length]
        : undefined;
    }),
  );
  const guard = guards.length === 0
    ? sql``
    : sql` where ${joinFragments(ctx, guards, ' and ')}`;
  for (const [column, value] of ownedInserts(ctx, model)) {
    columns.push(sql`${ident(sql, column)}`);
    values.push(value);
  }
  const names = props.map((_, position) => sql`${sql(`c${position}`)}`);
  const conflict = upsert !== undefined
    ? upsertClause(ctx, model, upsert, props)
    : onConflictNothing
    ? sql` on conflict do nothing`
    : sql``;
  const target = tableRef(ctx, model.meta.schema, model.meta.table);
  const root = addCte(
    ctx,
    chain,
    sql`insert into ${target}${
      upsert === undefined ? sql`` : sql` as ${ident(sql, UPSERT_ALIAS)}`
    } (${joinFragments(ctx, columns, ', ')}) select ${
      joinFragments(ctx, values, ', ')
    } from unnest(${joinFragments(ctx, arrays, ', ')}) as u(${
      joinFragments(ctx, names, ', ')
    })${guard}${conflict} returning ${returning(ctx, model)}`,
  );
  recordWrite(chain, model.meta.schema, model.meta.table, {
    cte: root,
    // An upserted row may be one that was there (specs/mutations.md "Bulk
    // upsert"): its image says changed, not inserted.
    kind: upsert === undefined ? 'insert' : 'upsert',
    keyColumns: keyColumnsOf(model),
  });
  return root;
}

/** One batch column's parameter transform: its values' text forms as one
 * array literal. Built out here, over the column's encoder, prop and row
 * indexes alone: a closure inside `batchInsert` held the call's `data`, and
 * a statement cache entry keeps the transform for the life of the shape
 * (B246). */
function columnText(
  batch: ReturnType<typeof batchColumn>,
  indices: readonly number[],
  prop: string,
): (values: readonly unknown[]) => string {
  return (all) =>
    arrayLiteral(
      all.map((raw, row) => batch.text(raw, ['data', indices[row], prop])),
    );
}

/** `createMany({ onConflict })` (B255, specs/mutations.md "Bulk upsert"):
 * the unique the conflict is on, and the columns a conflicting row takes
 * from the incoming one — `'all'` for every column the row sets beyond the
 * target. */
export interface BulkUpsert {
  target: readonly string[];
  update: 'all' | readonly string[];
}

/** The alias an upsert's existing row goes by in its `DO UPDATE`. */
const UPSERT_ALIAS = '__t';

/** ` on conflict (…) [where …] do update set …` for one column set: the
 * target is the primary key or a unique group, exactly (Postgres infers the
 * index from the column set, and a live-scoped one from its predicate —
 * B251); the set takes each update column from `excluded`, advances the
 * `UpdatedAt` / `Version` stamps, and leaves a soft-deleted row holding the
 * key alone, so it is neither updated nor counted. */
function upsertClause(
  ctx: Ctx,
  model: RuntimeModel,
  upsert: BulkUpsert,
  props: readonly string[],
): Fragment {
  const { sql } = ctx;
  const target = upsert.target;
  const updates = upsert.update === 'all'
    ? props.filter((prop) => !target.includes(prop))
    : upsert.update;
  for (const prop of updates) {
    if (!props.includes(prop)) {
      throw new CosmoError({
        reason: 'invalid-query',
        message:
          `cosmo: ${model.key}.createMany: \`onConflict.update\` names '${prop}', which a row of \`data\` does not set — its value would be the column's default`,
      });
    }
  }
  const sets = [
    ...updates.map((prop) => {
      const column = ident(sql, columnOf(model, prop).column);
      return sql`${column} = excluded.${column}`;
    }),
    ...ownedSets(ctx, model, UPSERT_ALIAS),
  ];
  if (sets.length === 0) {
    throw new CosmoError({
      reason: 'invalid-query',
      message:
        `cosmo: ${model.key}.createMany: \`onConflict\` has nothing to update — every column the rows set is the target; \`skipDuplicates: true\` keeps the rows that are there`,
    });
  }
  const columns = joinFragments(
    ctx,
    target.map((prop) => sql`${ident(sql, columnOf(model, prop).column)}`),
    ', ',
  );
  const deletedAt = model.meta.deletedAt === undefined
    ? undefined
    : ident(sql, columnOf(model, model.meta.deletedAt).column);
  const live = deletedAt !== undefined && liveGroupOf(model, target);
  // The row a conflict would update must be visible: live, and — under a
  // tenant scope — this tenant's. Postgres neither updates nor inserts a
  // conflicting row the WHERE rejects, and leaves it out of RETURNING, so
  // the count leaves it out too (specs/tenant-scopes.md "Writes").
  const conditions: Fragment[] = [];
  if (deletedAt !== undefined) {
    conditions.push(sql`${ident(sql, UPSERT_ALIAS)}.${deletedAt} is null`);
  }
  const tenant = tenantOf(ctx, model);
  if (tenant !== undefined) {
    conditions.push(
      sql`${ident(sql, UPSERT_ALIAS)}.${
        ident(sql, columnOf(model, model.meta.tenant!).column)
      } = ${scopeOperand(ctx, model, tenant)}`,
    );
  }
  // A conflict on the tenant root updates the scope's own row only (B284).
  const root = rootPredicate(ctx, { model, alias: UPSERT_ALIAS });
  if (root !== undefined) conditions.push(root);
  const visible = allOf(ctx, conditions);
  return sql` on conflict (${columns})${
    live ? sql` where ${deletedAt} is null` : sql``
  } do update set ${joinFragments(ctx, sets, ', ')}${
    visible === undefined ? sql`` : sql` where ${visible}`
  }`;
}

/** Whether `props` is exactly a unique group the database holds among live
 * rows only (B251). */
function liveGroupOf(model: RuntimeModel, props: readonly string[]): boolean {
  return (model.meta.liveUniques ?? []).some((label) =>
    sameProps(model.meta.uniques[label], props)
  );
}

function sameProps(
  group: readonly string[] | undefined,
  props: readonly string[],
): boolean {
  return group !== undefined && group.length === props.length &&
    group.every((prop) => props.includes(prop));
}

/** `onConflict` as written, checked (B255): a target that is the primary
 * key or a unique group, and an `update` of `'all'` or writable columns. */
function bulkUpsertOf(model: RuntimeModel, raw: unknown): BulkUpsert {
  const label = `cosmo: ${model.key}.createMany: \`onConflict\``;
  // An object: the intake checked it.
  const spec = raw as { target?: unknown; update?: unknown };
  const target = typeof spec.target === 'string' ? [spec.target] : spec.target;
  const keys = [
    model.meta.primaryKey,
    ...Object.values(model.meta.uniques),
  ];
  if (
    !Array.isArray(target) || target.length === 0 ||
    !keys.some((key) => sameProps(key, target as string[]))
  ) {
    throw new CosmoError({
      reason: 'invalid-query',
      message:
        `${label}.target must name the primary key or a unique group, exactly (${
          keys.filter((key) => key.length > 0).map((key) => JSON.stringify(key))
            .join(', ')
        }), got ${showValue(spec.target)}`,
    });
  }
  const update = spec.update;
  if (
    update !== 'all' &&
    !(Array.isArray(update) && update.length > 0 &&
      update.every((prop) =>
        typeof prop === 'string' && Object.hasOwn(model.meta.columns, prop)
      ))
  ) {
    throw new CosmoError({
      reason: 'invalid-query',
      message:
        `${label}.update takes 'all' or a non-empty list of columns, got ${
          showValue(update)
        }`,
    });
  }
  return { target: target as string[], update: update as BulkUpsert['update'] };
}

/** Whether every row can take a batch insert: none holds a nested write,
 * a geometry or no column, and the model is not translated. */
export function batchable(model: RuntimeModel, data: readonly Rec[]): boolean {
  return !data.some((element) => perRow(model, element));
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
  const upsert = query.onConflict === undefined
    ? undefined
    : bulkUpsertOf(model, query.onConflict);
  // Column sets in order of first appearance: a set's insert sits where its
  // first element does.
  const sets = new Map<string, { props: string[]; indices: number[] }>();
  const order: ({ set: string } | { index: number })[] = [];
  data.forEach((element, index) => {
    if (perRow(model, element)) {
      // A row the batch cannot take has no ON CONFLICT of its own to run.
      if (upsert !== undefined) {
        throw new CosmoError({
          reason: 'invalid-query',
          message:
            `cosmo: ${model.key}.createMany: \`onConflict\` takes rows of plain columns — \`data[${index}]\` holds a nested write, a geometry or no column, or is a translated model's row`,
        });
      }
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
      upsert,
    );
  });
  // The count is the sum of the root-insert counts (children, shadow rows
  // and skipped duplicates don't count — specs/mutations.md). A VALUES list,
  // not an N-deep `+` chain: Postgres's expression and set-operation trees
  // are both left-deep, and a few thousand terms hit its stack limit.
  const counts = roots.map((root) =>
    sql`((select count(*) from ${ident(sql, root)}))`
  );
  const summed = counts.length === 0
    ? sql`0::int8`
    : counts.length === 1
    ? sql`(select count(*) from ${ident(sql, roots[0])})`
    : sql`(select sum(c)::int8 from (values ${
      joinFragments(ctx, counts, ', ')
    }) as v(c))`;
  return closeCount(ctx, chain, summed);
}

/** A `createMany({ stream: true })` slice as one statement (B256): a batch
 * insert per column set, its rows read back through the projection in input
 * order. Postgres returns an `INSERT … SELECT`'s rows in the order it
 * inserted them, which is the select's — numbered per set (`__s`, `__r`) and
 * ordered by both; `order` lists the input index of each position. The
 * stream checks the row count against it (a skipped duplicate or a trigger
 * that suppressed a row breaks the pairing) and runs the slice row by row
 * instead. Every row must be `batchable`. */
export function compileCreateRows(
  ctx: Ctx,
  model: RuntimeModel,
  query: Rec,
): CompiledMutation & { order: number[] } {
  const { sql } = ctx;
  const data = query.data as Rec[];
  const chain = newChain();
  const sets = new Map<string, { props: string[]; indices: number[] }>();
  data.forEach((element, index) => {
    partitionData(ctx, model, element, 'create', ['data', index]);
    const props = Object.keys(element)
      .filter((prop) => element[prop] !== undefined)
      .sort();
    const key = props.join('\0');
    const set = sets.get(key);
    if (set === undefined) sets.set(key, { props, indices: [index] });
    else set.indices.push(index);
  });
  const groups = [...sets.values()];
  const roots = groups.map((set) =>
    batchInsert(
      ctx,
      chain,
      model,
      data,
      set.indices,
      set.props,
      query.skipDuplicates === true,
    )
  );
  buildOverrides(ctx, chain);
  const scope = newScope(ctx, model);
  const numbered = joinFragments(
    ctx,
    roots.map((root, set) =>
      sql`select ${
        sql.unsafe(String(set))
      } as __s, row_number() over () as __r, r.* from ${ident(sql, root)} as r`
    ),
    ' union all ',
  );
  const position = (column: string) => ({
    expr: () => sql`${sql.unsafe(column)}`,
    dir: 'asc',
  });
  const core = buildLevelCore(
    ctx,
    scope,
    {
      select: query.select as Rec | undefined,
      omit: query.omit as Rec | undefined,
      include: query.include as Rec | undefined,
      withDeleted: true,
      orderBy: { $sql: [position('__s'), position('__r')] },
    },
    'native',
    [],
    sql`(${numbered}) as ${ident(sql, scope.alias)}`,
  );
  return {
    ...closeRows(ctx, chain, core),
    order: groups.flatMap((set) => set.indices),
  };
}

/** Close a row-returning bulk write (`createMany`'s and the streams'
 * slices): the read-back's rows, each carrying the chain's self-write image
 * columns. */
function closeRows(
  ctx: Ctx,
  chain: Chain,
  core: { query: Fragment; plan: RowPlan },
): CompiledMutation {
  const { sql } = ctx;
  const { items, images } = imageColumns(ctx, chain, true);
  return {
    statement: assemble(
      ctx,
      chain,
      sql`select q.*${
        items.length === 0 ? sql`` : sql`, ${joinFragments(ctx, items, ', ')}`
      } from (${core.query}) as q`,
    ),
    plan: core.plan,
    checks: chain.checks,
    images,
    cap: ctx.selfWrite?.cap ?? 0,
    tables: [...chain.writes.keys()],
    races: chain.races,
  };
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
    label: `${model.key}.updateMany`,
  });
  return closeCount(
    ctx,
    chain,
    ctx.sql`(select count(*) from ${ident(ctx.sql, mutation.out)})`,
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
    label: `${model.key}.deleteMany`,
  });
  return closeCount(
    ctx,
    chain,
    ctx.sql`(select count(*) from ${ident(ctx.sql, mutation.out)})`,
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
    label: `${model.key}.restoreMany`,
  });
  return closeCount(
    ctx,
    chain,
    ctx.sql`(select count(*) from ${ident(ctx.sql, mutation.out)})`,
  );
}

// ---------------------- a stream's slice (B285) ----------------------

/** The slice form of an update / delete / restore stream (B285,
 * specs/mutations.md "Execution contract"): the rows of `query.keys` — the
 * stream's pick, by primary key — written by one statement and read back
 * through the stream's projection, the key props always among them so the
 * caller can pair each row with its key (`injected` names the ones the
 * projection left out). `batched` is false when the write carries a check
 * a row-by-row statement reports per row (a nested connect, a to-one
 * update): the caller then runs the slice row by row. Never cached — the
 * key list is the shape. */
export function compileStreamRows(
  ctx: Ctx,
  model: RuntimeModel,
  query: Rec,
  kind: 'update' | 'delete' | 'restore',
): CompiledMutation & { batched: boolean; injected: string[] } {
  const { sql } = ctx;
  const keys = query.keys as Rec[];
  const key = model.meta.primaryKey;
  const chain = newChain();
  const hard = model.meta.deletedAt === undefined || query.force === true;
  const mutation = mutateRows(ctx, chain, model, {
    extra: (scope) => {
      const columns = key.map((prop) => colRef(ctx, scope, prop));
      const rows = keys.map((row, index) =>
        sql`(${
          joinFragments(
            ctx,
            key.map((prop) =>
              columnValue(ctx, model, prop, row[prop], ['keys', index, prop])
            ),
            ', ',
          )
        })`
      );
      return [
        sql`(${joinFragments(ctx, columns, ', ')}) in (${
          joinFragments(ctx, rows, ', ')
        })`,
      ];
    },
    // The rows were picked under the stream's visibility already: address
    // them regardless of it, as the row-by-row statement does.
    flags: kind === 'restore' ? {} : { withDeleted: true },
    action: kind === 'update'
      ? { kind: 'update', data: query.data as Rec, at: ['data'] }
      : kind === 'delete'
      ? { kind: hard ? 'hardDelete' : 'softDelete' }
      : { kind: 'restore' },
    label: `${model.key}.${kind}Many`,
  });
  addOverlaps(ctx, chain);
  buildOverrides(ctx, chain);
  const scope = newScope(ctx, model);
  const level: Rec = {
    select: query.select,
    omit: query.omit,
    include: query.include,
    withDeleted: true,
  };
  const injected = withKey(model, level);
  const core = buildLevelCore(
    ctx,
    scope,
    level,
    'native',
    [],
    sql`(select ${physicalColumns(ctx, model)} from ${
      ident(sql, mutation.out)
    }) as ${ident(sql, scope.alias)}`,
  );
  return {
    ...closeRows(ctx, chain, core),
    // A foreign-key action reaching the rows the projection reads runs at
    // statement end (B320): row by row, each row is re-read after it.
    batched: chain.checks.length === 0 &&
      !setsOffActions(ctx.schema, chain),
    injected,
  };
}

/** The primary key's props into a read-back's projection, when its `select`
 * or `omit` leaves them out; returns the ones it put there. */
function withKey(model: RuntimeModel, level: Rec): string[] {
  const injected: string[] = [];
  const select = level.select as Rec | undefined;
  const omit = level.omit as Rec | undefined;
  for (const prop of model.meta.primaryKey) {
    if (select !== undefined ? select[prop] !== true : omit?.[prop] === true) {
      injected.push(prop);
    }
  }
  if (injected.length === 0) return injected;
  if (select !== undefined) {
    level.select = {
      ...select,
      ...Object.fromEntries(injected.map((prop) => [prop, true])),
    };
  } else {
    const kept = { ...omit };
    for (const prop of injected) delete kept[prop];
    level.omit = kept;
  }
  return injected;
}

// ---------------------- translation management (specs/i18n.md) ------------

function parentPkSelect(
  ctx: Ctx,
  model: RuntimeModel,
  where: Rec,
): { cte: Fragment; pkColumn: string } {
  const scope = newScope(ctx, model);
  const preds: Fragment[] = [uniquePredicate(ctx, scope, where, ['where'])];
  const soft = visibilityPredicate(ctx, scope, {});
  if (soft !== undefined) preds.push(soft);
  const pkColumn = columnOf(model, model.meta.primaryKey[0]).column;
  return {
    cte: ctx.sql`select ${ident(ctx.sql, scope.alias)}.${
      ident(ctx.sql, pkColumn)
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
    ident(sql, i18n.langColumn)
  } order by s.${ident(sql, i18n.langColumn)}) from ${
    tableRef(ctx, i18n.schema, i18n.table)
  } as s where s.${
    ident(sql, i18n.parentColumn)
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
  const langCol = ident(sql, i18n.langColumn);
  const parentCol = ident(sql, i18n.parentColumn);
  const langValue = () => param(ctx, ['lang'], lang);
  return sql`with p as (${parent.cte}), del as (delete from ${shadow} as s where s.${parentCol} = (select k from p) and s.${langCol} = ${langValue()} and (select count(*) from ${shadow} as c where c.${parentCol} = (select k from p)) > 1 returning s.${langCol} as lang) select exists (select 1 from p) as parent_found, exists (select 1 from ${shadow} as e where e.${parentCol} = (select k from p) and e.${langCol} = ${langValue()}) as existed, (select count(*) from del) as deleted, coalesce((select array_agg(r.${langCol} order by r.${langCol}) from ${shadow} as r where r.${parentCol} = (select k from p) and r.${langCol} not in (select lang from del)), '{}') as remaining`;
}
