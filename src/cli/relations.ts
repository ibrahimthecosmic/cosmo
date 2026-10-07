// FK → relation derivation for `cosmo pull` (specs/cli.md): `BelongsTo` on
// the FK side, `HasOne`/`HasMany` inverses (unique FK ⇒ HasOne), and
// join-table through pairs — emitted alongside, not instead of, the direct
// relations.
import { pascalCase, pluralize, singularize } from './naming.ts';
import type { FkAction, IntrospectedTable } from './introspect.ts';

export interface DerivedRelation {
  prop: string;
  kind: 'hasOne' | 'hasMany' | 'belongsTo' | 'hasOneThrough' | 'hasManyThrough';
  /** Target model Pascal name (without `Base`). */
  target: string;
  /** Whether the relation's Ref is wrapped `Nullable<…>`. */
  nullable: boolean;
  /** The reverse relation prop on the target (type-arg `ReverseRel`/`Rel`). */
  reverseProp: string;
  /** Direct: [local prop, target prop]; through: [local prop, through prop]. */
  pairs: [string, string][];
  /** Direct belongsTo only: the target-side key props (`RefCal`). */
  refCals: string[];
  /** Through: the join model Pascal name + far pairs + `ThroughCal` props. */
  through?: string;
  targetPairs?: [string, string][];
  throughCals?: string[];
  /** Lifted from a foreign key this table's partitions declare (backlog
   * B115): the partitioned table and how many partitions carry it,
   * `public.payment (6 of 55)`. The base file says so on the relation. */
  liftedFrom?: string;
  /** A belongsTo's foreign-key actions that change this model's rows
   * (B320): what deleting or re-keying the referenced row does. */
  onDelete?: FkAction;
  onUpdate?: FkAction;
}

interface FkRecord {
  owner: TableInfo;
  target: TableInfo;
  /** [local column, foreign column] in constraint order. */
  columnPairs: [string, string][];
  unique: boolean;
  belongsToProp: string;
  inverseProp: string;
  inverseKind: 'hasOne' | 'hasMany';
  /** The names the previous pull gave this key's two relations (B318). */
  heldBelongsTo?: string;
  heldInverse?: string;
  liftedFrom?: string;
  onDelete?: FkAction;
  onUpdate?: FkAction;
}

interface TableInfo {
  table: IntrospectedTable;
  modelName: string;
  /** DB column name → emitted property name. */
  propOf: (column: string) => string;
}

/** What a relation is, apart from its name: the key it follows. Two pulls
 * that derive the same shape derived the same relation (B318). */
export interface RelationShape {
  kind: DerivedRelation['kind'];
  /** Target model Pascal name. */
  target: string;
  pairs: [string, string][];
  through?: string;
  targetPairs?: [string, string][];
}

export function shapeKey(shape: RelationShape): string {
  return JSON.stringify([
    shape.kind,
    shape.target,
    shape.pairs,
    shape.through ?? null,
    shape.targetPairs ?? null,
  ]);
}

export interface DeriveOptions {
  /** The names the previous pull gave, per model Pascal name: shape key →
   * property. A relation of the same shape keeps its name, and no new
   * relation takes one (B318) — without this, the names depend on the
   * schema alone and an additive foreign key could move a name onto
   * another key. */
  previous?: ReadonlyMap<string, ReadonlyMap<string, string>>;
  /** `cosmo.json#tenantKey`: a foreign key on that column alone (to the
   * tenant root) does not count toward a join table's two (B323). */
  tenantKey?: string;
}

/** Derive every relation property for every table. Returns relations keyed by
 * model Pascal name, in emission order (belongsTo in FK order, then inverses,
 * then throughs, each name-sorted). */
export function deriveRelations(
  tables: {
    table: IntrospectedTable;
    modelName: string;
    /** The shared column → property naming (emit.ts owns the dedupe). */
    propOf: (column: string) => string;
  }[],
  options: DeriveOptions = {},
): Map<string, DerivedRelation[]> {
  const infos = new Map<string, TableInfo>();
  for (const { table, modelName, propOf } of tables) {
    infos.set(`${table.schema}.${table.name}`, { table, modelName, propOf });
  }
  const held = (model: string, shape: RelationShape): string | undefined =>
    options.previous?.get(model)?.get(shapeKey(shape));
  /** Every name a model's relations hold or have been given so far. */
  const names = new Map<string, Set<string>>();
  const namesOf = (model: string) => {
    let set = names.get(model);
    if (set === undefined) names.set(model, set = new Set());
    return set;
  };
  /** A name not yet used on `model`: `Ref` appended until it is free. */
  const free = (model: string, prop: string) => {
    const used = namesOf(model);
    while (used.has(prop)) prop = `${prop}Ref`;
    used.add(prop);
    return prop;
  };

  // Pass 0 — one FkRecord per FK, and the names the previous pull gave
  // its two relations: held names are claimed before any new one is made.
  const fks: FkRecord[] = [];
  for (const info of infos.values()) {
    const sorted = [...info.table.foreignKeys].sort((a, b) =>
      Object.keys(a.columns).join(',').localeCompare(
        Object.keys(b.columns).join(','),
      )
    );
    for (const fk of sorted) {
      const target = infos.get(`${fk.schema}.${fk.table}`);
      if (target === undefined) continue;
      const columnPairs = Object.entries(fk.columns);
      const unique = isUniqueColumnSet(
        info.table,
        columnPairs.map(([local]) => local),
      );
      const record: FkRecord = {
        owner: info,
        target,
        columnPairs,
        unique,
        belongsToProp: '',
        inverseProp: '', // filled in pass 2
        inverseKind: unique ? 'hasOne' : 'hasMany',
        ...(fk.onDelete === undefined ? {} : { onDelete: fk.onDelete }),
        ...(fk.onUpdate === undefined ? {} : { onUpdate: fk.onUpdate }),
        ...(fk.lifted === undefined ? {} : {
          liftedFrom:
            `${info.table.schema}.${info.table.name} (${fk.lifted.declaring} of ${fk.lifted.partitions})`,
        }),
      };
      record.heldBelongsTo = held(info.modelName, belongsToShape(record));
      record.heldInverse = held(target.modelName, inverseShape(record));
      if (record.heldBelongsTo !== undefined) {
        namesOf(info.modelName).add(record.heldBelongsTo);
      }
      if (record.heldInverse !== undefined) {
        namesOf(target.modelName).add(record.heldInverse);
      }
      fks.push(record);
    }
  }
  const joins = joinTables(infos, fks, options.tenantKey);
  for (const join of joins) {
    for (const direction of join.directions) {
      direction.held = held(direction.near.target.modelName, direction.shape);
      if (direction.held !== undefined) {
        namesOf(direction.near.target.modelName).add(direction.held);
      }
    }
  }

  // Pass 1 — belongsTo prop names, deduped per owner (`Ref` on a collision,
  // in foreign-key column order).
  for (const fk of fks) {
    fk.belongsToProp = fk.heldBelongsTo ?? free(
      fk.owner.modelName,
      belongsToName(
        fk.columnPairs.map(([local]) => local),
        fk.columnPairs.map(([, foreign]) => foreign),
        fk.target.modelName,
      ),
    );
  }
  // Pass 2 — inverse prop names on the target, deduped: when several FKs
  // produce the same inverse name on one target, every one gets a
  // `Via<belongsToProp>` suffix so the naming stays order-independent.
  const byTarget = new Map<string, FkRecord[]>();
  for (const fk of fks) {
    const key = fk.target.modelName;
    byTarget.set(key, [...byTarget.get(key) ?? [], fk]);
  }
  for (const targetFks of byTarget.values()) {
    const nameCount = new Map<string, number>();
    for (const fk of targetFks) {
      const base = inverseBase(fk);
      nameCount.set(base, (nameCount.get(base) ?? 0) + 1);
    }
    for (const fk of targetFks) {
      if (fk.heldInverse !== undefined) {
        fk.inverseProp = fk.heldInverse;
        continue;
      }
      const base = inverseBase(fk);
      // The `Via` form when the plain name would be ambiguous or wrong:
      // several FKs share it, a belongsTo on the target already claims it
      // (B54) or a relation the previous pull named holds it (B318), or the
      // relation points at its own model, where the plain name is the
      // model's own (`Categories.Categories` for the children of a
      // `parent_id` — B56).
      const contested = (nameCount.get(base) as number) > 1 ||
        namesOf(fk.target.modelName).has(base) ||
        fk.owner.modelName === fk.target.modelName;
      fk.inverseProp = free(
        fk.target.modelName,
        contested ? `${base}Via${fk.belongsToProp}` : base,
      );
    }
  }

  const out = new Map<string, DerivedRelation[]>();
  const push = (model: string, rel: DerivedRelation) => {
    out.set(model, [...out.get(model) ?? [], rel]);
  };

  // Direct relations.
  for (const fk of fks) {
    const belongs = belongsToShape(fk);
    push(fk.owner.modelName, {
      prop: fk.belongsToProp,
      kind: 'belongsTo',
      target: fk.target.modelName,
      // A belongsTo is optional exactly when the FK can be unset: a nullable
      // column in the constraint means MATCH SIMPLE lets the whole reference
      // go null, so the related row may not exist (B47).
      nullable: hasNullableColumn(
        fk.owner.table,
        fk.columnPairs.map(([local]) => local),
      ),
      reverseProp: fk.inverseProp,
      pairs: belongs.pairs,
      refCals: fk.columnPairs.map(([, foreign]) => fk.target.propOf(foreign)),
      ...lifted(fk),
      ...(fk.onDelete === undefined ? {} : { onDelete: fk.onDelete }),
      ...(fk.onUpdate === undefined ? {} : { onUpdate: fk.onUpdate }),
    });
    push(fk.target.modelName, {
      prop: fk.inverseProp,
      kind: fk.inverseKind,
      target: fk.owner.modelName,
      nullable: fk.inverseKind === 'hasOne',
      reverseProp: fk.belongsToProp,
      pairs: inverseShape(fk).pairs,
      refCals: [],
      ...lifted(fk),
    });
  }

  // Through relations: both far ends of a join table get one per direction.
  // Each direction is named first, so the other can name it as its reverse.
  for (const join of joins) {
    for (const direction of join.directions) {
      const { near, far } = direction;
      const selfJoin = near.target.modelName === far.target.modelName;
      direction.prop = direction.held ?? free(
        near.target.modelName,
        `${
          throughPart(near.unique, far.target.modelName)
        }Via${join.info.modelName}` + (selfJoin ? far.belongsToProp : ''),
      );
    }
  }
  const throughRels: { model: string; rel: DerivedRelation }[] = [];
  for (const join of joins) {
    for (const [index, direction] of join.directions.entries()) {
      const { near, far, shape } = direction;
      throughRels.push({
        model: near.target.modelName,
        rel: {
          prop: direction.prop as string,
          kind: shape.kind,
          target: far.target.modelName,
          nullable: shape.kind === 'hasOneThrough',
          // The reverse direction's through prop on the far target.
          reverseProp: join.directions[1 - index].prop as string,
          pairs: shape.pairs,
          refCals: far.columnPairs.map((
            [, foreign],
          ) => far.target.propOf(foreign)),
          through: join.info.modelName,
          targetPairs: shape.targetPairs,
          throughCals: [
            ...shape.pairs.map(([, throughProp]) => throughProp),
            ...(shape.targetPairs as [string, string][]).map((
              [throughProp],
            ) => throughProp),
          ],
        },
      });
    }
  }
  for (const { model, rel } of throughRels) push(model, rel);

  // Emission order: belongsTo (FK order), then inverses, then throughs —
  // the latter two name-sorted for stability.
  for (const [model, rels] of out) {
    const belongs = rels.filter((r) => r.kind === 'belongsTo');
    const direct = rels
      .filter((r) => r.kind === 'hasOne' || r.kind === 'hasMany')
      .sort((a, b) => a.prop.localeCompare(b.prop));
    const through = rels
      .filter((r) => r.kind === 'hasOneThrough' || r.kind === 'hasManyThrough')
      .sort((a, b) => a.prop.localeCompare(b.prop));
    out.set(model, [...belongs, ...direct, ...through]);
  }
  return out;
}

/** A hasOne holds one row, so it is named in the singular, as a belongsTo
 * is (B56): `User.Profile`, not `User.Profiles` (B117). */
function inverseBase(fk: FkRecord): string {
  return fk.inverseKind === 'hasOne'
    ? singularize(fk.owner.modelName)
    : pluralize(fk.owner.modelName);
}

function belongsToShape(fk: FkRecord): RelationShape {
  return {
    kind: 'belongsTo',
    target: fk.target.modelName,
    pairs: fk.columnPairs.map((
      [local, foreign],
    ) => [fk.owner.propOf(local), fk.target.propOf(foreign)]),
  };
}

function inverseShape(fk: FkRecord): RelationShape {
  return {
    kind: fk.inverseKind,
    target: fk.owner.modelName,
    pairs: fk.columnPairs.map((
      [local, foreign],
    ) => [fk.target.propOf(foreign), fk.owner.propOf(local)]),
  };
}

interface ThroughDirection {
  near: FkRecord;
  far: FkRecord;
  shape: RelationShape;
  held?: string;
  prop?: string;
}

/** Join-table detection: a table with exactly two FKs whose key is made of
 * their columns is a join table, and each far end gets a through relation
 * per direction. Under tenant scopes a join table carries the tenant column
 * too, with its own FK to the tenant root, as docs/tenancy.md says to: that
 * FK (on the tenant column alone) does not count toward the two, and the
 * key may include the column (B323). */
function joinTables(
  infos: Map<string, TableInfo>,
  fks: FkRecord[],
  tenantKey: string | undefined,
): { info: TableInfo; directions: [ThroughDirection, ThroughDirection] }[] {
  const joins: {
    info: TableInfo;
    directions: [ThroughDirection, ThroughDirection];
  }[] = [];
  const tenantOnly = (fk: FkRecord) =>
    tenantKey !== undefined && fk.columnPairs.length === 1 &&
    fk.columnPairs[0][0] === tenantKey;
  for (const info of infos.values()) {
    const owned = fks.filter((fk) => fk.owner === info);
    const joinFks = owned.length === 2
      ? owned
      : owned.filter((fk) => !tenantOnly(fk));
    if (joinFks.length !== 2) continue;
    const fkColumns = new Set(
      joinFks.flatMap((fk) => fk.columnPairs.map(([local]) => local)),
    );
    // The tenant column may sit in the key beside the two foreign keys.
    const keyed = new Set(fkColumns);
    if (owned.length !== joinFks.length) keyed.add(tenantKey as string);
    // Either the primary key is made of FK columns, or — the shape Rails,
    // Django and most hand-written schemas produce — the table has a
    // surrogate key and a unique constraint over exactly the two FKs (B53).
    const keyedByFks = info.table.primaryKey.length > 0 &&
      info.table.primaryKey.every((column) => keyed.has(column));
    // A partial unique (B251) holds only live rows unique: no shape.
    const uniqueOverFks = info.table.uniques.some((unique) =>
      unique.whereNull === undefined &&
      fkColumns.size <= unique.columns.length &&
      unique.columns.length <= keyed.size &&
      unique.columns.every((column) => keyed.has(column)) &&
      [...fkColumns].every((column) => unique.columns.includes(column))
    );
    if (!keyedByFks && !uniqueOverFks) continue;
    const direction = (near: FkRecord, far: FkRecord): ThroughDirection => ({
      near,
      far,
      shape: {
        kind: near.unique ? 'hasOneThrough' : 'hasManyThrough',
        target: far.target.modelName,
        pairs: near.columnPairs.map((
          [local, foreign],
        ) => [near.target.propOf(foreign), info.propOf(local)]),
        through: info.modelName,
        targetPairs: far.columnPairs.map((
          [local, foreign],
        ) => [info.propOf(local), far.target.propOf(foreign)]),
      },
    });
    joins.push({
      info,
      directions: [
        direction(joinFks[0], joinFks[1]),
        direction(joinFks[1], joinFks[0]),
      ],
    });
  }
  return joins;
}

const lifted = (fk: FkRecord) =>
  fk.liftedFrom === undefined ? {} : { liftedFrom: fk.liftedFrom };

/** A through relation's target part: singular when the near side is unique
 * (a `HasOneThrough` holds one row, B117), plural otherwise. */
function throughPart(unique: boolean, targetModel: string): string {
  return unique ? singularize(targetModel) : pluralize(targetModel);
}

/** `user_id` → `User`, and `warehouse_code` → `warehouses(code)` → also
 * `Warehouse`: the referenced column is the suffix to drop, which is `id`
 * only when the FK points at a surrogate key. A leading `id_` / `fk_` drops
 * too (`id_ancestor` → `Ancestor`). A compound or unsuffixed FK
 * falls back to the target model's name, singularized — the relation holds
 * one row, so a plural there reads as a list that isn't (B56). */
function belongsToName(
  localColumns: string[],
  foreignColumns: string[],
  targetModel: string,
): string {
  // A compound key (B334) is named by the columns that tell it apart: a
  // pair whose two sides share a name — the tenant or partition column
  // `(tenant_id, assignee_id) → users(tenant_id, id)` repeats — says
  // nothing about which row it points at. The target's name, with `Ref` to
  // tell keys apart, hid that `PCiPipeline` was the pipeline that cancelled
  // the build, not the build's own.
  let pairs = localColumns.map((
    local,
    index,
  ) => [local, foreignColumns[index]]);
  if (pairs.length > 1) {
    const telling = pairs.filter(([local, foreign]) => local !== foreign);
    if (telling.length > 0) pairs = telling;
  }
  if (pairs.length === 1) {
    const [local, foreign] = pairs[0];
    const suffix = `_${foreign}`;
    const trailing = /^(.+?)(?:_id|Id|_fk)$/.exec(local)?.[1] ??
      (local.length > suffix.length && local.endsWith(suffix)
        ? local.slice(0, -suffix.length)
        : local);
    // A leading `id_` / `fk_` marks a key as plainly as a trailing `_id`
    // (B362): TypeORM's closure tables (`id_ancestor`, `id_descendant`),
    // `id_cliente`, `fk_customer`. Left on, both of a closure's keys fell
    // back to the target's name, `Category` and `CategoryRef`.
    const name = /^(?:id|fk)_(.+)$/.exec(trailing)?.[1] ??
      (trailing === local ? undefined : trailing);
    // `||`: a column named exactly `__id` strips to nothing.
    return name === undefined
      ? singularize(targetModel)
      : pascalCase(name) || singularize(targetModel);
  }
  // Every column the referenced one under one prefix:
  // `(auto_canceled_by_partition_id, auto_canceled_by_id) → (partition_id,
  // id)` is `AutoCanceledBy`.
  const prefixes = new Set(
    pairs.map(([local, foreign]) =>
      local.endsWith(`_${foreign}`) && local.length > foreign.length + 1
        ? local.slice(0, -foreign.length - 1)
        : undefined
    ),
  );
  const [prefix] = prefixes;
  if (prefixes.size === 1 && prefix !== undefined) return pascalCase(prefix);
  return singularize(targetModel);
}

/** True when any of `columns` is nullable — the FK reference is then optional
 * (Postgres's default MATCH SIMPLE: one NULL member satisfies the constraint
 * with no referenced row at all). */
function hasNullableColumn(
  table: IntrospectedTable,
  columns: string[],
): boolean {
  const set = new Set(columns);
  return table.columns.some((column) =>
    set.has(column.name) && column.nullable === true
  );
}

function isUniqueColumnSet(
  table: IntrospectedTable,
  columns: string[],
): boolean {
  const set = new Set(columns);
  const matches = (group: string[]) =>
    group.length === set.size && group.every((column) => set.has(column));
  return matches(table.primaryKey) ||
    table.uniques.some((unique) =>
      unique.whereNull === undefined && matches(unique.columns)
    );
}
