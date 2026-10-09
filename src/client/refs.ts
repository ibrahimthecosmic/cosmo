// Column references (specs/column-refs.md): an operand that names a column
// instead of carrying a value. `{ $ref: 'path' }` reads the row the
// condition is on, or a row reached from it through to-one relations; the
// reference is checked against the class its operand position takes, and
// compiles to the column itself or to a correlated scalar subquery per hop —
// inside the one statement, never a parameter. Everything the compile reads
// here (the key, the path, `nullsEqual`) stays literal in the statement
// cache's shape key.
import type { Fragment } from 'postgres';
import type { ColumnMeta, DecodeFamily } from '../types/metadata.ts';
import type { RuntimeRelation } from './arms.ts';
import { CosmoError } from './errors.ts';
import {
  colRef,
  type Ctx,
  i18nLateral,
  joinFragments,
  nearestName,
  type Path,
  relationJoin,
  type Scope,
  showPath,
  showValue,
  visibilityPredicate,
} from './context.ts';
import { comparable } from './qualify.ts';
import { REF_KEYS, type RefKey, refKeyOf } from './ref-shape.ts';
import type { RuntimeModel } from './schema.ts';
import { lookup } from './lookup.ts';

type Rec = Record<string, unknown>;

/** What a position does with a reference: `scope` is the row `$ref` starts
 * from, and its chain holds the `$outer` and `$root` rows; `refused` keeps
 * the keys reserved in a position that takes none — a unique selector, a
 * cursor — so a reference-shaped value is refused by name instead of
 * stringified into a parameter. JSON positions pass no site at all: there
 * the keys are a document's own. */
export type RefSite = { scope: Scope } | { refused: string } | {
  group: GroupRefs;
};

/** What a `having` reference resolves against (specs/column-refs.md
 * "Aggregates and counts"): the grouped row's `by` columns, and the
 * aggregates of its rows through `aggregate` — agg.ts's own compiler, handed
 * in so this module needs nothing of it. */
export interface GroupRefs {
  scope: Scope;
  by: ReadonlySet<string>;
  aggregate(
    block: string,
    name: string,
  ): { expr: Fragment; column: ColumnMeta };
}

const AGG_BLOCKS: readonly string[] = [
  '_count',
  '_avg',
  '_sum',
  '_min',
  '_max',
];

/** A reference as written, checked for shape. */
export interface ColumnRefValue {
  key: RefKey;
  path: string;
  nullsEqual: boolean;
}

/** A resolved reference operand. */
export interface RefOperand {
  expr: Fragment;
  nullsEqual: boolean;
}

function refuse(model: string, at: Path, message: string): never {
  throw new CosmoError({
    reason: 'invalid-query',
    message: `cosmo: ${model}: \`${
      showPath(at)
    }\` ${message} (docs/column-references/outer-row.md)`,
  });
}

// ---------------------- classes ----------------------

const FAMILY_CLASSES: Readonly<Record<string, string>> = lookup({
  number: 'numeric',
  bigint: 'numeric',
  decimal: 'numeric',
  string: 'string',
  boolean: 'boolean',
  date: 'date',
  time: 'time',
  interval: 'interval',
  uuid: 'uuid',
  bytes: 'bytes',
});

/** `format_type`'s spelling without its typmod: `bit(8)` → `bit`,
 * `character varying(20)[]` → `character varying[]`. */
export function baseType(pgType: string): string {
  return pgType.replace(/\([^()]*\)/g, '');
}

/** The class a column compares in (specs/column-refs.md "Classes"): its
 * decode family, refined by what the metadata knows and the types cannot —
 * the enum type, the SRID, the declared dimensions, the Opaque type, and a
 * `uuid[]`, which `pull` carries as a list of strings. Undefined for a
 * family no reference names (json, tsvector), and for a codec column. A
 * CustomSql column's family is
 * its value type's, which is its class as a subject. */
export function classOf(column: ColumnMeta): string | undefined {
  // A codec column (B358) compares by its carrier, which no other column
  // shares: no reference names one.
  if (column.codec !== undefined) return undefined;
  const family = column.decode;
  // A list element's pgType, below: `uuid[]` rides `scalarList:string`.
  if (family === 'string' && column.pgType === 'uuid') return 'uuid';
  const plain = FAMILY_CLASSES[family];
  if (plain !== undefined) return plain;
  if (family.startsWith('enum:') || family.startsWith('range:')) return family;
  if (family === 'geometry' || family === 'geography') {
    return `${family}:${column.srid}`;
  }
  if (family === 'vector') return `vector:${column.dims ?? '*'}`;
  if (family === 'opaque') return `opaque:${baseType(column.pgType)}`;
  if (family.startsWith('scalarList:')) {
    const element = classOf({
      ...column,
      decode: family.slice('scalarList:'.length) as DecodeFamily,
      pgType: column.pgType.slice(0, -'[]'.length),
    });
    return element === undefined ? undefined : `list:${element}`;
  }
  return undefined;
}

/** A class as a message spells it. */
function describe(cls: string): string {
  if (cls.startsWith('list:')) return `a list of ${describe(cls.slice(5))}`;
  const colon = cls.indexOf(':');
  if (colon === -1) return cls;
  const kind = cls.slice(0, colon);
  const detail = cls.slice(colon + 1);
  if (kind === 'geometry' || kind === 'geography') {
    return `${kind} (SRID ${detail})`;
  }
  if (kind === 'vector') {
    return detail === '*' ? 'vector' : `vector(${detail})`;
  }
  return kind === 'opaque' ? detail : `${kind} ${detail}`;
}

// ---------------------- reading ----------------------

/** Check a reference-shaped value's shape: exactly one of the three keys
 * with a non-empty string path, and nothing else but a boolean
 * `nullsEqual` in an equality position. */
export function readRef(
  value: Rec,
  at: Path,
  model: string,
  equality: boolean,
): ColumnRefValue {
  const key = refKeyOf(value)!;
  for (const [name, entry] of Object.entries(value)) {
    if (entry === undefined || name === key) continue;
    if ((REF_KEYS as readonly string[]).includes(name)) {
      refuse(
        model,
        at,
        `carries both \`${key}\` and \`${name}\` — a reference is exactly one of { $ref: 'path' }, { $outer: 'path' } and { $root: 'path' }`,
      );
    }
    if (name !== 'nullsEqual') {
      refuse(
        model,
        at,
        `has '${name}' beside \`${key}\` — a reference carries its path${
          equality ? ' and `nullsEqual`' : ''
        }, and an operator takes it as its value`,
      );
    }
    if (!equality) {
      refuse(
        model,
        [...at, name],
        'is null-safe equality, which exists for `eq`, `neq` and the equality shorthand only',
      );
    }
    if (typeof entry !== 'boolean') {
      refuse(
        model,
        [...at, name],
        `expects true or false, got ${showValue(entry)}`,
      );
    }
  }
  const path = value[key];
  if (typeof path !== 'string' || path === '') {
    refuse(
      model,
      [...at, key],
      `expects a dotted path — 'column' or 'Relation.column' — got ${
        showValue(path)
      }`,
    );
  }
  return { key, path, nullsEqual: value.nullsEqual === true };
}

// ---------------------- resolving ----------------------

/** The to-one relation a path segment steps through, refusing everything
 * else by name. */
function hopOf(
  model: string,
  at: Path,
  ref: ColumnRefValue,
  current: RuntimeModel,
  segment: string,
): RuntimeRelation {
  const relation = current.meta.relations[segment];
  if (relation === undefined) {
    if (current.meta.columns[segment] !== undefined) {
      refuse(
        model,
        at,
        `references '${ref.path}': '${segment}' is a column of ${current.key}, not a relation — a path steps through to-one relations and ends on a column`,
      );
    }
    unknownSegment(model, at, ref, current, segment);
  }
  if (relation.discriminator !== undefined) {
    refuse(
      model,
      at,
      `references '${ref.path}': '${segment}' is a polymorphic relation of ${current.key} — its target depends on the row; filter through \`${segment}: { … }\` and name this row there with \`$outer\``,
    );
  }
  if (relation.kind === 'hasMany' || relation.kind === 'hasManyThrough') {
    refuse(
      model,
      at,
      `references '${ref.path}': '${segment}' is a to-many relation of ${current.key} — a list has no single value; filter through \`${segment}: { some: … }\` and name this row there with \`$outer\``,
    );
  }
  return relation;
}

function unknownSegment(
  model: string,
  at: Path,
  ref: ColumnRefValue,
  current: RuntimeModel,
  segment: string,
): never {
  const known = [
    ...Object.keys(current.meta.columns),
    ...Object.entries(current.meta.relations)
      .filter(([, relation]) =>
        relation.discriminator === undefined &&
        relation.kind !== 'hasMany' && relation.kind !== 'hasManyThrough'
      )
      .map(([name]) => name),
  ];
  const near = nearestName(segment, known);
  refuse(
    model,
    at,
    `references '${ref.path}': ${current.key} has no column or to-one relation '${segment}'${
      near === undefined ? '' : ` (did you mean '${near}'?)`
    }`,
  );
}

/** Why a column is no reference's target, or undefined when it is one. */
function untargetable(column: ColumnMeta): string | undefined {
  if (column.custom === 'app') {
    return 'a Custom column, resolved in the application — it has no SQL value';
  }
  if (column.custom === 'sql') {
    return 'a CustomSql column — its expression takes arguments a reference cannot carry';
  }
  if (column.decode === 'json') {
    return 'a Json column — a document has no comparison class';
  }
  if (column.decode === 'tsvector') {
    return 'a TsVector column — it has no comparison class';
  }
  if (classOf(column) === undefined) {
    // A list of an element with no class: `jsonb[]`.
    return `a ${column.pgType} column — its elements have no comparison class`;
  }
  return undefined;
}

/** Resolve a reference in an operand position of class `want` — or of any
 * of several, as a list `push` takes an element or a list (the operator's
 * name is the last step of `at`): walk the path, check the target's class,
 * and build the fragment — the column itself, through `colRef` exactly as a
 * filter on it would read it, or a scalar subquery per to-one hop. */
export function resolveRef(
  ctx: Ctx,
  scope: Scope,
  ref: ColumnRefValue,
  at: Path,
  want: string | readonly string[],
  model: string,
): Resolved {
  const base = baseOf(scope, ref, at, model);
  const segments = ref.path.split('.');
  const hops: RuntimeRelation[] = [];
  let current = base.model;
  for (const segment of segments.slice(0, -1)) {
    const relation = hopOf(model, at, ref, current, segment);
    hops.push(relation);
    current = ctx.schema.models[relation.target];
  }
  const last = segments[segments.length - 1];
  if (current.meta.relations[last] !== undefined) {
    refuse(
      model,
      at,
      `references '${ref.path}': '${last}' is a relation of ${current.key} — a path ends on a column`,
    );
  }
  const column = current.meta.columns[last];
  if (column === undefined) unknownSegment(model, at, ref, current, last);
  const why = untargetable(column);
  if (why !== undefined) {
    refuse(model, at, `references '${ref.path}', ${why}`);
  }
  const cls = checkClass(model, at, ref, classOf(column)!, want);
  return {
    expr: hops.length === 0
      ? colRef(ctx, base, last)
      : hop(ctx, base, hops, last),
    cls,
    column,
  };
}

/** A reference's fragment, the class it resolved in and its column. */
export interface Resolved {
  expr: Fragment;
  cls: string;
  column: ColumnMeta;
}

/** `cls`, when it is the one — or one of those — the position takes. */
function checkClass(
  model: string,
  at: Path,
  ref: ColumnRefValue,
  cls: string,
  want: string | readonly string[],
): string {
  const wants = typeof want === 'string' ? [want] : want;
  if (!wants.some((wanted) => meets(cls, wanted))) {
    refuse(
      model,
      at,
      `takes ${wants.map(describe).join(' or ')}; '${ref.path}' is ${
        describe(cls)
      }`,
    );
  }
  return cls;
}

/** Whether a column of class `cls` meets a position of class `want`: the
 * same class — or two vectors, one of them undeclared, whose dimensions
 * pgvector checks at execution (specs/column-refs.md "Classes"). */
function meets(cls: string, want: string): boolean {
  if (cls === want) return true;
  const vector = (c: string) => c.startsWith('vector:');
  return vector(cls) && vector(want) &&
    (cls === 'vector:*' || want === 'vector:*');
}

/** The row a reference starts from (specs/column-refs.md "Which row"):
 * `$ref` the condition's own, `$outer` the one enclosing it, `$root` the top
 * of the `where` tree — refused where the chain has no such row, saying
 * which rows there are. */
function baseOf(
  scope: Scope,
  ref: ColumnRefValue,
  at: Path,
  model: string,
): Scope {
  if (ref.key === '$ref') return scope;
  if (ref.key === '$outer') {
    if (scope.outer !== undefined) return scope.outer;
    refuse(
      model,
      at,
      "references the enclosing row with `$outer`, but no row encloses this `where` — `$outer` exists inside a relation filter (`X: { some: … }`, a to-one `X: { … }`, `_count`'s or an aggregate's `where`) and in an include's or a `_count` select's `where`",
    );
  }
  if (scope.root !== undefined) return scope.root;
  refuse(
    model,
    at,
    `references the top row with \`$root\`, but this is the top of the \`where\` — here that row is \`$ref\`${
      scope.outer === undefined ? '' : ', and the row enclosing it is `$outer`'
    }`,
  );
}

/** `(select <value> from <target> where <join> and <visible> limit 1)`,
 * one level per hop: each is a counted scope on its table, reads the target
 * the way a relation filter does (a soft-deleted row is missing), and a
 * missing row anywhere makes the value NULL. `limit 1` keeps a `HasOne` the
 * database does not constrain from raising 21000. */
function hop(
  ctx: Ctx,
  scope: Scope,
  hops: RuntimeRelation[],
  prop: string,
): Fragment {
  const { sql } = ctx;
  const [relation, ...rest] = hops;
  const { target, from, joined } = relationJoin(
    ctx,
    scope,
    relation,
    relation.target,
  );
  const value = rest.length === 0
    ? colRef(ctx, target, prop)
    : hop(ctx, target, rest, prop);
  const preds = [joined];
  const soft = visibilityPredicate(ctx, target, {});
  if (soft !== undefined) preds.push(soft);
  const i18n = i18nLateral(ctx, target);
  const source = i18n === undefined ? from : sql`${from} ${i18n}`;
  return sql`(select ${value} from ${source} where ${
    joinFragments(ctx, preds, ' and ')
  } limit 1)`;
}

/** The reference-shaped `value` at `at`, resolved for a position of class
 * `want` — or refused, where the position takes none. */
export function refOperand(
  ctx: Ctx,
  site: RefSite,
  value: unknown,
  at: Path,
  want: string,
  model: string,
  equality: boolean,
): RefOperand {
  if ('refused' in site) refusedRef(model, at, site);
  const ref = readRef(value as Rec, at, model, equality);
  if ('group' in site) {
    return {
      expr: resolveGroupRef(ctx, site.group, ref, at, want, model),
      nullsEqual: ref.nullsEqual,
    };
  }
  // An operand is compared: a domain over an enum as its enum (B262).
  const { expr, column } = resolveRef(ctx, site.scope, ref, at, want, model);
  return { expr: comparable(ctx, column, expr), nullsEqual: ref.nullsEqual };
}

/** A reference in a write's data (specs/column-refs.md "Writes"), resolved
 * against the written row's `scope` for a position of class `want` — or
 * refused where `scope` is undefined: a create has no row to read yet. Data
 * reads its own row only; `$outer` / `$root` there are deferred. */
export function dataRef(
  ctx: Ctx,
  scope: Scope | undefined,
  value: unknown,
  at: Path,
  want: string | readonly string[],
  model: string,
): Resolved {
  if (scope === undefined) {
    refusedRef(model, at, {
      refused:
        'a create writes a row that does not exist yet, so there is no column to read; references in data are for `update`',
    });
  }
  const ref = readRef(value as Rec, at, model, false);
  if (ref.key !== '$ref') {
    refuse(
      model,
      at,
      `references \`${ref.key}\` in data — a write reads its own row, named with \`$ref\` (a parent row in a nested write's data is not reachable yet)`,
    );
  }
  return resolveRef(ctx, scope, ref, at, want, model);
}

/** A reference in an order operand — `distanceFrom`, `rank`
 * (specs/column-refs.md "Order operands"): the order key's own row, named
 * with `$ref`, hops allowed; in a `groupBy`, a `by` column or an aggregate.
 * An include's rows have their parent as `$outer`, but an order operand
 * reads its own row only (the enclosing row there is deferred). */
export function orderRef(
  ctx: Ctx,
  site: { scope: Scope } | { group: GroupRefs },
  value: unknown,
  at: Path,
  want: string,
  model: string,
): Fragment {
  const ref = readRef(value as Rec, at, model, false);
  if ('group' in site) {
    return resolveGroupRef(ctx, site.group, ref, at, want, model);
  }
  if (ref.key !== '$ref') {
    refuse(
      model,
      at,
      `references \`${ref.key}\` in an order operand — an order key reads its own row, named with \`$ref\` (an enclosing row is not reachable there yet)`,
    );
  }
  return resolveRef(ctx, site.scope, ref, at, want, model).expr;
}

/** A `having` reference: a `by` column, or an aggregate of the group's rows
 * — `'_count._all'`, `'_count.<col>'`, `'_sum.<col>'`, `'_avg.<col>'`,
 * `'_min.<col>'`, `'_max.<col>'` — in the class the aggregate produces. A
 * group has no row of its own, so no hop and no `$outer` / `$root`. */
function resolveGroupRef(
  ctx: Ctx,
  group: GroupRefs,
  ref: ColumnRefValue,
  at: Path,
  want: string,
  model: string,
): Fragment {
  const { scope, by } = group;
  const grouped = [...by].join(', ');
  const vocabulary =
    `a group's reference names a grouped column (${grouped}) or an aggregate — '_count._all', '_sum.<column>', '_avg.<column>', '_min.<column>', '_max.<column>', '_count.<column>'`;
  if (ref.key !== '$ref') {
    refuse(
      model,
      at,
      `references \`${ref.key}\`, but a group has no enclosing row — ${vocabulary}`,
    );
  }
  const segments = ref.path.split('.');
  const [head, name] = segments;
  let expr: Fragment;
  let column: ColumnMeta;
  if (AGG_BLOCKS.includes(head)) {
    if (segments.length !== 2 || name === '') {
      refuse(model, at, `references '${ref.path}' — ${vocabulary}`);
    }
    if (!(head === '_count' && name === '_all')) {
      const target = scope.model.meta.columns[name];
      if (target === undefined) {
        const near = nearestName(name, Object.keys(scope.model.meta.columns));
        refuse(
          model,
          at,
          `references '${ref.path}': ${scope.model.key} has no column '${name}'${
            near === undefined ? '' : ` (did you mean '${near}'?)`
          }`,
        );
      }
      if (target.custom !== undefined) {
        refuse(
          model,
          at,
          `references '${ref.path}', ${untargetable(target)}`,
        );
      }
      // Before the aggregate is built: its own refusal (a family Postgres
      // cannot order) would not say where the reference sits.
      if (
        (head === '_min' || head === '_max') && classOf(target) === undefined
      ) {
        refuse(
          model,
          at,
          `references '${ref.path}', which has no comparison class`,
        );
      }
    }
    ({ expr, column } = group.aggregate(head, name));
  } else {
    if (segments.length > 1) {
      refuse(
        model,
        at,
        `references '${ref.path}', but a group has no row to step through relations from — ${vocabulary}`,
      );
    }
    if (!by.has(head)) {
      refuse(
        model,
        at,
        `references '${ref.path}', which is not one of the grouped columns — ${vocabulary}`,
      );
    }
    column = scope.model.meta.columns[head];
    const why = untargetable(column);
    if (why !== undefined) {
      refuse(model, at, `references '${ref.path}', ${why}`);
    }
    expr = comparable(ctx, column, colRef(ctx, scope, head));
  }
  // Every column reaching here has a class: a `by` column passed
  // `untargetable`, an aggregate's column the check above.
  checkClass(model, at, ref, classOf(column)!, want);
  return expr;
}

/** The refusal of a reference in a position that takes none. */
export function refusedRef(
  model: string,
  at: Path,
  site: { refused: string },
): never {
  refuse(model, at, `does not take a column reference — ${site.refused}`);
}
