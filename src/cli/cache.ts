// The introspection cache (`models.base.meta.json`) — written by `pull`
// alongside the base file, read by `generate` so metadata generation works
// offline (specs/cli.md). CLI-internal: committed for reproducibility, but
// only the metadata artifact is public contract.
import type {
  DecodeFamily,
  EnumMeta,
  ReplicaIdentity,
} from '../types/metadata.ts';
import { CliError } from './config.ts';
import { renderJson } from './json.ts';

export interface CacheColumn {
  column: string;
  pgType: string;
  decode: DecodeFamily;
  nullable: boolean;
  auto: boolean;
  generated: boolean;
  srid?: number;
  dims?: number;
  /** Under a nondeterministic collation (backlog B106). */
  nondeterministic?: boolean;
  /** `pull` tagged it `Tenant<…>` (specs/tenant-scopes.md): `generate`
   * refuses an entry that re-declares it without the tag. */
  tenant?: boolean;
  /** The type spelled schema-qualified, and its `=` operator's schema
   * (backlog B142; `introspect.ts#introspectCasts`). */
  cast?: string;
  eqSchema?: string;
  /** TsVector facts parsed from the generated-column expression, when
   * recoverable. */
  sources?: string[];
  weights?: Record<string, 'A' | 'B' | 'C' | 'D'>;
  config?: string;
  configs?: Record<string, string>;
}

export interface CacheRelation {
  kind: 'hasOne' | 'hasMany' | 'belongsTo' | 'hasOneThrough' | 'hasManyThrough';
  /** Target base interface name (`XBase`). */
  target: string;
  /** [local property, target property] pairs; for through relations the near
   * join ([local property, through property]). */
  pairs: [string, string][];
  /** Through relations: the join model's base interface name. */
  through?: string;
  /** Through relations: [through property, target property] pairs. */
  targetPairs?: [string, string][];
}

export interface CacheModel {
  /** The model's Pascal name (base interface name minus `Base`). */
  name: string;
  table: string;
  schema: string;
  kind: 'table' | 'view' | 'materializedView' | 'partitionedTable';
  replicaIdentity: ReplicaIdentity;
  /** Keyed by emitted property name. */
  columns: Record<string, CacheColumn>;
  primaryKey: string[];
  /** Label → ordered property names. */
  uniques: Record<string, string[]>;
  /** Label → the property a partial unique holds null rows unique on
   * (`WHERE <column> IS NULL`, B251). Absent when no unique is partial. */
  uniquesWhereNull?: Record<string, string>;
  partitionKey?: string[];
  /** A plain view's base tables (B257). */
  reads?: { schema: string; table: string }[];
  /** Keyed by emitted relation property name. */
  relations: Record<string, CacheRelation>;
}

export interface PullCache {
  /** 2 leaves a column's unset flags out of the file; 1 wrote all three.
   * Both parse to the same value. */
  cacheVersion: 1 | 2;
  /** Keyed by emitted enum type name. */
  enums: Record<string, EnumMeta>;
  /** Keyed by base interface name (`XBase`). */
  models: Record<string, CacheModel>;
  /** Extension name → the schema it is installed in, for the extensions
   * cosmo emits calls for (backlog B142). Absent when none is installed. */
  extensions?: Record<string, string>;
}

/** The cache as `pull` writes it: `renderJson`'s layout, and no column flag
 * that is `false` (format 2, backlog B77). A column carries three flags and
 * almost every one is unset: at 200 tables, writing them all was 804 KB of
 * cache beside a 156 KB base file, and leaving the unset ones out is 577. */
export function renderCache(cache: PullCache): string {
  const models = Object.fromEntries(
    Object.entries(cache.models).map(([key, model]) => [key, {
      ...model,
      columns: Object.fromEntries(
        Object.entries(model.columns).map(([property, column]) => [
          property,
          Object.fromEntries(
            Object.entries(column).filter(([, value]) => value !== false),
          ),
        ]),
      ),
    }]),
  );
  return renderJson({ ...cache, cacheVersion: 2, models });
}

/** Relations the previous pull named differently: the same kind, target
 * and key pairs under a new property (B117's hasOne singular, a `Via`
 * suffix a new foreign key made necessary). An entry file or a call site
 * that names the old property stops compiling, so `pull` says which. Only a
 * one-to-one match counts: anything else is a relation that came or went. */
export function relationRenames(
  previous: PullCache,
  next: PullCache,
): { model: string; from: string; to: string }[] {
  const shape = (relation: CacheRelation) =>
    JSON.stringify([
      relation.kind,
      relation.target,
      relation.pairs,
      relation.through ?? null,
      relation.targetPairs ?? null,
    ]);
  const renames: { model: string; from: string; to: string }[] = [];
  for (const [key, model] of Object.entries(next.models)) {
    const before = previous.models[key];
    if (before === undefined) continue;
    const gone = Object.entries(before.relations).filter(([prop]) =>
      model.relations[prop] === undefined
    );
    const added = Object.entries(model.relations).filter(([prop]) =>
      before.relations[prop] === undefined
    );
    for (const [from, relation] of gone) {
      const matches = added.filter(([, candidate]) =>
        shape(candidate) === shape(relation)
      );
      const reverse = gone.filter(([, other]) =>
        shape(other) === shape(relation)
      );
      if (matches.length === 1 && reverse.length === 1) {
        renames.push({ model: model.name, from, to: matches[0][0] });
      }
    }
  }
  return renames;
}

/** Parse a cache file `path` holds. Every object is prototype-less, because
 * every lookup into the cache is keyed by a name the database chose:
 * `columns['toString']` on a plain object answers with `Object.prototype`'s
 * method (backlog B50, `specs/metadata.md`). A format-2 column's absent
 * flags come back `false`, so no reader sees the difference. */
export function parseCache(text: string, path: string): PullCache {
  const parsed = JSON.parse(
    text,
    (_key, value) =>
      typeof value === 'object' && value !== null && !Array.isArray(value)
        ? Object.assign(Object.create(null), value)
        : value,
  ) as PullCache;
  if (parsed.cacheVersion !== 1 && parsed.cacheVersion !== 2) {
    throw new CliError(
      `cosmo: unsupported introspection cache version in ${path} — ` +
        `re-run \`cosmo pull\``,
    );
  }
  for (const model of Object.values(parsed.models)) {
    for (const column of Object.values(model.columns)) {
      column.nullable ??= false;
      column.auto ??= false;
      column.generated ??= false;
    }
  }
  return parsed;
}
