// FK → relation derivation for `cosmo pull` (specs/cli.md): `BelongsTo` on
// the FK side, `HasOne`/`HasMany` inverses (unique FK ⇒ HasOne), and
// join-table through pairs — emitted alongside, not instead of, the direct
// relations.
import { pascalCase, pluralize, singularize } from './naming.ts';
import type { IntrospectedTable } from './introspect.ts';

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
  liftedFrom?: string;
}

interface TableInfo {
  table: IntrospectedTable;
  modelName: string;
  /** DB column name → emitted property name. */
  propOf: (column: string) => string;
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
): Map<string, DerivedRelation[]> {
  const infos = new Map<string, TableInfo>();
  for (const { table, modelName, propOf } of tables) {
    infos.set(`${table.schema}.${table.name}`, { table, modelName, propOf });
  }

  // Pass 1 — one FkRecord per FK, with belongsTo prop names deduped per owner.
  const fks: FkRecord[] = [];
  /** Names each model's own belongsTo props have claimed — an inverse
   * landing on one of them would declare the property twice (B54). */
  const belongsToProps = new Map<string, Set<string>>();
  for (const info of infos.values()) {
    const sorted = [...info.table.foreignKeys].sort((a, b) =>
      Object.keys(a.columns).join(',').localeCompare(
        Object.keys(b.columns).join(','),
      )
    );
    const taken = new Set<string>();
    belongsToProps.set(info.modelName, taken);
    for (const fk of sorted) {
      const target = infos.get(`${fk.schema}.${fk.table}`);
      if (target === undefined) continue;
      const columnPairs = Object.entries(fk.columns);
      const localColumns = columnPairs.map(([local]) => local);
      let prop = belongsToName(
        localColumns,
        columnPairs.map(([, foreign]) => foreign),
        target.modelName,
      );
      while (taken.has(prop)) prop = `${prop}Ref`;
      taken.add(prop);
      fks.push({
        owner: info,
        target,
        columnPairs,
        unique: isUniqueColumnSet(info.table, localColumns),
        belongsToProp: prop,
        inverseProp: '', // filled in pass 2
        inverseKind: 'hasMany',
        ...(fk.lifted === undefined ? {} : {
          liftedFrom:
            `${info.table.schema}.${info.table.name} (${fk.lifted.declaring} of ${fk.lifted.partitions})`,
        }),
      });
    }
  }

  // Pass 2 — inverse prop names on the target, deduped: when several FKs
  // produce the same inverse name on one target, every one gets a
  // `Via<belongsToProp>` suffix so the naming stays order-independent.
  const byTarget = new Map<string, FkRecord[]>();
  for (const fk of fks) {
    const key = fk.target.modelName;
    byTarget.set(key, [...byTarget.get(key) ?? [], fk]);
  }
  // A hasOne holds one row, so it is named in the singular, as a belongsTo
  // is (B56): `User.Profile`, not `User.Profiles` (B117).
  const inverseBase = (fk: FkRecord) =>
    fk.inverseKind === 'hasOne'
      ? singularize(fk.owner.modelName)
      : pluralize(fk.owner.modelName);
  for (const targetFks of byTarget.values()) {
    const nameCount = new Map<string, number>();
    for (const fk of targetFks) {
      fk.inverseKind = fk.unique ? 'hasOne' : 'hasMany';
      const base = inverseBase(fk);
      nameCount.set(base, (nameCount.get(base) ?? 0) + 1);
    }
    for (const fk of targetFks) {
      const base = inverseBase(fk);
      // The `Via` form when the plain name would be ambiguous or wrong:
      // several FKs share it, a belongsTo on the target already claims it
      // (B54), or the relation points at its own model, where the plain
      // name is the model's own (`Categories.Categories` for the children
      // of a `parent_id` — B56).
      const contested = (nameCount.get(base) as number) > 1 ||
        belongsToProps.get(fk.target.modelName)?.has(base) === true ||
        fk.owner.modelName === fk.target.modelName;
      fk.inverseProp = contested ? `${base}Via${fk.belongsToProp}` : base;
    }
  }

  const out = new Map<string, DerivedRelation[]>();
  const push = (model: string, rel: DerivedRelation) => {
    out.set(model, [...out.get(model) ?? [], rel]);
  };

  // Direct relations.
  for (const fk of fks) {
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
      pairs: fk.columnPairs.map((
        [local, foreign],
      ) => [fk.owner.propOf(local), fk.target.propOf(foreign)]),
      refCals: fk.columnPairs.map(([, foreign]) => fk.target.propOf(foreign)),
      ...lifted(fk),
    });
    push(fk.target.modelName, {
      prop: fk.inverseProp,
      kind: fk.inverseKind,
      target: fk.owner.modelName,
      nullable: fk.inverseKind === 'hasOne',
      reverseProp: fk.belongsToProp,
      pairs: fk.columnPairs.map((
        [local, foreign],
      ) => [fk.target.propOf(foreign), fk.owner.propOf(local)]),
      refCals: [],
      ...lifted(fk),
    });
  }

  // Through relations (join-table detection): a table with exactly two FKs
  // whose PK columns all belong to FK columns is a join table; both far ends
  // get a through relation per direction.
  const throughRels: { model: string; rel: DerivedRelation }[] = [];
  for (const info of infos.values()) {
    const joinFks = fks.filter((fk) => fk.owner === info);
    if (joinFks.length !== 2) continue;
    const fkColumns = new Set(
      joinFks.flatMap((fk) => fk.columnPairs.map(([local]) => local)),
    );
    // Either the primary key is made of FK columns, or — the shape Rails,
    // Django and most hand-written schemas produce — the table has a
    // surrogate key and a unique constraint over exactly the two FKs (B53).
    const keyedByFks = info.table.primaryKey.length > 0 &&
      info.table.primaryKey.every((column) => fkColumns.has(column));
    // A partial unique (B251) holds only live rows unique: no shape.
    const uniqueOverFks = info.table.uniques.some((unique) =>
      unique.whereNull === undefined &&
      unique.columns.length === fkColumns.size &&
      unique.columns.every((column) => fkColumns.has(column))
    );
    if (!keyedByFks && !uniqueOverFks) continue;
    for (
      const [near, far] of [[joinFks[0], joinFks[1]], [
        joinFks[1],
        joinFks[0],
      ]] as const
    ) {
      // Relation on near.target, through `info`, to far.target.
      const kind = near.unique ? 'hasOneThrough' : 'hasManyThrough';
      const selfJoin = near.target.modelName === far.target.modelName;
      const targetPart = throughPart(near.unique, far.target.modelName);
      const prop = `${targetPart}Via${info.modelName}` +
        (selfJoin ? far.belongsToProp : '');
      const nearPairs: [string, string][] = near.columnPairs.map((
        [local, foreign],
      ) => [near.target.propOf(foreign), info.propOf(local)]);
      const farPairs: [string, string][] = far.columnPairs.map((
        [local, foreign],
      ) => [info.propOf(local), far.target.propOf(foreign)]);
      throughRels.push({
        model: near.target.modelName,
        rel: {
          prop,
          kind,
          target: far.target.modelName,
          nullable: kind === 'hasOneThrough',
          // The reverse direction's through prop on the far target.
          reverseProp:
            `${
              throughPart(far.unique, near.target.modelName)
            }Via${info.modelName}` + (selfJoin ? near.belongsToProp : ''),
          pairs: nearPairs,
          refCals: far.columnPairs.map((
            [, foreign],
          ) => far.target.propOf(foreign)),
          through: info.modelName,
          targetPairs: farPairs,
          throughCals: [
            ...nearPairs.map(([, throughProp]) => throughProp),
            ...farPairs.map(([throughProp]) => throughProp),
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

const lifted = (fk: FkRecord) =>
  fk.liftedFrom === undefined ? {} : { liftedFrom: fk.liftedFrom };

/** A through relation's target part: singular when the near side is unique
 * (a `HasOneThrough` holds one row, B117), plural otherwise. */
function throughPart(unique: boolean, targetModel: string): string {
  return unique ? singularize(targetModel) : pluralize(targetModel);
}

/** `user_id` → `User`, and `warehouse_code` → `warehouses(code)` → also
 * `Warehouse`: the referenced column is the suffix to drop, which is `id`
 * only when the FK points at a surrogate key. A compound or unsuffixed FK
 * falls back to the target model's name, singularized — the relation holds
 * one row, so a plural there reads as a list that isn't (B56). */
function belongsToName(
  localColumns: string[],
  foreignColumns: string[],
  targetModel: string,
): string {
  if (localColumns.length === 1) {
    const local = localColumns[0];
    const stripped = /^(.+?)(?:_id|Id|_fk)$/.exec(local);
    // `||`: a column named exactly `_id` strips to nothing.
    if (stripped !== null) {
      return pascalCase(stripped[1]) || singularize(targetModel);
    }
    const suffix = `_${foreignColumns[0]}`;
    if (local.length > suffix.length && local.endsWith(suffix)) {
      return pascalCase(local.slice(0, -suffix.length));
    }
  }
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
