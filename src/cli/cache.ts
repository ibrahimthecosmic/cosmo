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
import type { FkAction } from './introspect.ts';
import { renderJson, withoutBom } from './json.ts';
import { VERSION } from '../version.ts';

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
  /** A `bytea` column's `attstorage` (B403, specs/lazy-bytes.md). */
  storage?: string;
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
  /** A belongsTo's foreign-key actions that change rows (B320). Absent
   * on a `NO ACTION` / `RESTRICT` key, and in a cache before version 3. */
  onDelete?: FkAction;
  onUpdate?: FkAction;
  /** The name this schema alone derives, where the previous pull's name
   * was kept instead (B318). Recorded so `pull` says so once, at the pull
   * where the two first differ. */
  derived?: string;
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

/** The cache version this cosmo writes, and the oldest it reads. */
export const CACHE_VERSION = 3;
export const OLDEST_CACHE_VERSION = 1;

export interface PullCache {
  /** 2 leaves a column's unset flags out of the file; 1 wrote all three.
   * Both parse to the same value. 3 records foreign-key actions (B320): an
   * older cache cannot tell a key without one from a key it never read. */
  cacheVersion: 1 | 2 | 3;
  /** The cosmo release that wrote it (B357), so a refusal can name it.
   * Absent before 0.17. */
  generatedBy?: string;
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
  const { cacheVersion: _, generatedBy: __, ...rest } = cache;
  return renderJson({
    cacheVersion: CACHE_VERSION,
    generatedBy: VERSION,
    ...rest,
    models,
  });
}

/** A cache a newer cosmo wrote (B357): its version, and the release when it
 * says. Undefined for anything this cosmo writes or reads, and for a file
 * that is not JSON (parseCache's to report). */
export function newerCache(
  text: string,
): { version: number; by: string | undefined } | undefined {
  let parsed: { cacheVersion?: unknown; generatedBy?: unknown } | null;
  try {
    parsed = JSON.parse(withoutBom(text));
  } catch {
    return undefined;
  }
  const version = parsed?.cacheVersion;
  if (typeof version !== 'number' || version <= CACHE_VERSION) return undefined;
  return {
    version,
    by: typeof parsed?.generatedBy === 'string'
      ? parsed.generatedBy
      : undefined,
  };
}

/** `cache version 4, written by cosmo 0.18.0` — what a refusal names. */
export function describeNewer(
  newer: { version: number; by: string | undefined },
): string {
  return `cache version ${newer.version}, written by ${
    newer.by === undefined ? 'a newer cosmo' : `cosmo ${newer.by}`
  }; cosmo ${VERSION} reads versions ${OLDEST_CACHE_VERSION}–${CACHE_VERSION}`;
}

/** Parse a cache file `path` holds. Every object is prototype-less, because
 * every lookup into the cache is keyed by a name the database chose:
 * `columns['toString']` on a plain object answers with `Object.prototype`'s
 * method (backlog B50, `specs/metadata.md`). A format-2 column's absent
 * flags come back `false`, so no reader sees the difference. */
export function parseCache(text: string, path: string): PullCache {
  const parsed = JSON.parse(
    withoutBom(text),
    (_key, value) =>
      typeof value === 'object' && value !== null && !Array.isArray(value)
        ? Object.assign(Object.create(null), value)
        : value,
  ) as PullCache;
  const newer = newerCache(text);
  if (newer !== undefined) {
    // Re-running this cosmo's `pull` would write the cache back down,
    // dropping what the newer one recorded (B357).
    throw new CliError(
      `cosmo: ${path} is newer than this cosmo (${
        describeNewer(newer)
      }) — upgrade cosmo to the release that wrote it`,
    );
  }
  if (![1, 2, 3].includes(parsed.cacheVersion)) {
    throw new CliError(
      `cosmo: unsupported introspection cache version ${
        JSON.stringify(parsed.cacheVersion ?? null)
      } in ${path} (cosmo ${VERSION} reads versions ${OLDEST_CACHE_VERSION}–${CACHE_VERSION}) — re-run \`cosmo pull\``,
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
