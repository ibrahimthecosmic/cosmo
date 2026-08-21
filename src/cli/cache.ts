// The introspection cache (`models.base.meta.json`) — written by `pull`
// alongside the base file, read by `generate` so metadata generation works
// offline (specs/cli.md). CLI-internal: committed for reproducibility, but
// only `cosmo.metadata.ts` is public contract.
import type {
  DecodeFamily,
  EnumMeta,
  ReplicaIdentity,
} from '../types/metadata.ts';

export interface CacheColumn {
  column: string;
  pgType: string;
  /** `null` when the PG type had no mapping — the column was emitted as
   * `unknown` and `generate` fails loudly if it is still `unknown`. */
  decode: DecodeFamily | null;
  nullable: boolean;
  auto: boolean;
  generated: boolean;
  srid?: number;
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
  partitionKey?: string[];
  /** Keyed by emitted relation property name. */
  relations: Record<string, CacheRelation>;
}

export interface PullCache {
  cacheVersion: 1;
  /** Keyed by emitted enum type name. */
  enums: Record<string, EnumMeta>;
  /** Keyed by base interface name (`XBase`). */
  models: Record<string, CacheModel>;
}
