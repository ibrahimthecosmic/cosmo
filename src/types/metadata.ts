// The value-level schema (specs/metadata.md): the shape of the artifact
// `cosmo generate` emits and `createClient` consumes. Runtime-facing value
// types — plain `export type`, no tag machinery. Arrays are `readonly` so an
// `as const` artifact satisfies the contract directly.

/** How the runtime decodes a column's wire value. `enum:<name>` references a
 * key of the artifact's `enums`; `scalarList:<inner>` nests a scalar family.
 *
 * The runtime's copy of this list is `client/decode.ts#FAMILIES`, which
 * `createClient` checks every column against — a family outside it decoded as
 * text and said nothing (backlog B70). A family added here is added there. */
export type DecodeFamily =
  | 'number'
  | 'bigint'
  | 'string'
  | 'boolean'
  | 'date'
  | 'json'
  | 'bytes'
  | 'interval'
  | 'time'
  | 'uuid'
  | 'decimal'
  | `enum:${string}`
  | `range:${'int4' | 'int8' | 'num' | 'ts' | 'tstz' | 'date'}`
  | 'geometry'
  | 'geography'
  | 'tsvector'
  | 'opaque'
  | 'vector'
  | `scalarList:${string}`;

export type ColumnMeta = {
  /** attname — the DB spelling of the column. */
  column: string;
  /** `format_type()` output for the column's type, under `pull`'s search
   * path: the key of `scalars` codecs and `Opaque<'…'>` tags. */
  pgType: string;
  /** The same type schema-qualified, when it lives outside `pg_catalog`
   * (`public.payment_status`): what the compiler casts to, so no runtime
   * `search_path` can resolve another type or none (backlog B142). Absent
   * on a `pg_catalog` type, and on an artifact from before it — the
   * compiler then casts through `pgType`. */
  cast?: string;
  /** The schema of the type's own `=` operator, when that is not
   * `pg_catalog` (an extension type: citext, ltree) — the compiler spells
   * `OPERATOR(<schema>.=)` (backlog B142). */
  eqSchema?: string;
  decode: DecodeFamily;
  nullable: boolean;
  /** DB-supplied (serial/identity/default) — excluded from create requirements. */
  auto: boolean;
  /** Stored generated column — never in payloads. */
  generated: boolean;
  /** Spatial reference id, for geometry/geography columns. */
  srid?: number;
  /** Declared dimensions of a `vector(n)` column
   * (specs/extensible-scalars.md); absent on a bare `vector`. On a list
   * column, the array dimensions its DDL declared when more than one
   * (`int[][]` is 2, B376). */
  dims?: number;
  /** The column is under a nondeterministic collation: `=` compares by the
   * collation, not by text, so no equality key is sound for it
   * (specs/subscription-index.md "Canonical keys"). */
  nondeterministic?: true;
  /** Custom columns (specs/custom-columns.md): `app` never reaches SQL and
   * resolves via `CustomConfig`; `sql` interpolates the configured fragment. */
  custom?: 'app' | 'sql';
  /** Declared `Hidden<T>` (specs/hidden-columns.md): out of every default
   * projection; an explicit `select` still reaches it. */
  hidden?: boolean;
  /** Declared `LazyBytes` (specs/lazy-bytes.md, B403): a `bytea` column a
   * read carries as a `BytesHandle` — a descriptor (size, `xmin`, the
   * primary key) in place of the value. `decode` stays `bytes`. */
  lazy?: true;
  /** Declared `Codec<Name, …>` (specs/extensible-scalars.md "Codec", B358):
   * the `codecs` entry of `createClient` that reads and writes the column.
   * `decode` stays the stored form's family. */
  codec?: string;
  /** TsVector source property keys (specs/full-text-search.md). */
  sources?: readonly string[];
  /** TsVector per-source weights, keyed by source property. */
  weights?: Readonly<Record<string, 'A' | 'B' | 'C' | 'D'>>;
  /** TsVector regconfig the generated expression stems with — query building
   * passes it to `websearch_to_tsquery`. Absent when `pull` could not
   * recover one; the server's `default_text_search_config` then rules. */
  config?: string;
  /** TsVector per-lang regconfig map for translated sources (a `CASE` on the
   * shadow table's lang column); `config` carries the CASE's ELSE default. */
  configs?: Readonly<Record<string, string>>;
};

export type RelationMeta = {
  kind: 'hasOne' | 'hasMany' | 'belongsTo' | 'hasOneThrough' | 'hasManyThrough';
  /** Target model key (artifact `models` key). */
  target: string;
  /** Direct relations: [local property, target property] pairs. For through
   * relations: [local property, through property] pairs (the near join). */
  pairs: readonly (readonly [string, string])[];
  /** Through relations: the join model key. */
  through?: string;
  /** Through relations: [through property, target property] pairs (far join). */
  targetPairs?: readonly (readonly [string, string])[];
  /** A `BelongsTo`'s foreign-key actions that change this model's rows
   * (B320, format 4): what the database does here when the referenced row
   * is deleted / its key updated. Absent for `NO ACTION` / `RESTRICT`,
   * which refuse instead, and on a relation the entry declared by hand. A
   * write that sets one off re-reads its returned rows. */
  onDelete?: 'cascade' | 'setNull' | 'setDefault';
  onUpdate?: 'cascade' | 'setNull' | 'setDefault';
  /** Polymorphic `BelongsTo` (specs/polymorphic-relations.md). */
  discriminator?: {
    /** The discriminator property on this model. */
    column: string;
    /** Discriminator value → target model key. */
    map: Readonly<Record<string, string>>;
  };
};

export type ReplicaIdentity =
  | 'default'
  | 'full'
  | `index:${string}`
  | 'nothing';

export type ModelMeta = {
  /** relname — the DB spelling of the table. */
  table: string;
  schema: string;
  kind: 'table' | 'view' | 'materializedView' | 'partitionedTable';
  /** Column facts keyed by interface property name. */
  columns: Readonly<Record<string, ColumnMeta>>;
  /** Ordered property keys of the primary key ([] when the model has none). */
  primaryKey: readonly string[];
  /** Labeled unique groups (specs/unique.md): compound groups keyed by their
   * `Unique<T, Group>` label; single-column uniques are singleton groups keyed
   * by the property name. Values are ordered property keys. */
  uniques: Readonly<Record<string, readonly string[]>>;
  /** The `uniques` labels the database holds among live rows only — a
   * partial unique index `WHERE <the DeletedAt column> IS NULL` (B251,
   * specs/soft-delete.md "Uniqueness"). Absent when there is none. */
  liveUniques?: readonly string[];
  /** Property keys tagged `PartitionKey` (specs/partitions.md). */
  partitionKey?: readonly string[];
  /** The soft-delete property key, when `DeletedAt` is tagged. */
  deletedAt?: string;
  /** The tenant column's property key, when `Tenant` is tagged
   * (specs/tenant-scopes.md): the root client refuses the model, and a
   * `$scope` client filters and stamps it. */
  tenant?: string;
  /** The cosmo-maintained timestamp key, when `UpdatedAt` is tagged
   * (specs/timestamps-versions.md). */
  updatedAt?: string;
  /** The optimistic-lock counter key, when `Version` is tagged. */
  version?: string;
  relations: Readonly<Record<string, RelationMeta>>;
  /** Shadow-table wiring for translated models (specs/i18n.md). */
  i18n?: {
    /** relname of the shadow table (`${Table}I18n` by convention). */
    table: string;
    schema: string;
    /** The lang column's DB name. */
    langColumn: string;
    /** The parent-FK column's DB name in the shadow table. */
    parentColumn: string;
    /** Translated property keys (their `columns` entries live on the model). */
    columns: readonly string[];
  };
  /** Recorded by `pull`, consumed by the subscription matcher
   * (specs/subscriptions.md precision selection). */
  replicaIdentity: ReplicaIdentity;
  /** A plain view's base tables (B257, specs/views.md "Live queries"):
   * the tables its definition reads, which a live query on it watches whole.
   * Absent on tables and materialized views. */
  reads?: readonly { schema: string; table: string }[];
};

export type EnumMeta =
  | {
    kind: 'enum';
    /** typname — the DB spelling. */
    pgName: string;
    schema: string;
    /** Ordered member labels. */
    members: readonly string[];
  }
  | {
    kind: 'domain';
    pgName: string;
    schema: string;
    /** `format_type()` of the domain's base type. */
    baseType: string;
  };

/** The artifact envelope. `generate` writes it as JSON beside a module that
 * exports it as `metadata`; `createClient` validates it once and caches the
 * parsed form. */
export type CosmoMetadata<M = unknown> = {
  /** The artifact format (specs/metadata.md "Format version", B226). A
   * runtime reads a range of formats and refuses the rest by name — an older
   * one when a fix needs the artifact regenerated, a newer one rather than
   * dropping members it does not know. */
  version: 2 | 3 | 4;
  /** The cosmo version whose `generate` wrote the artifact, for the skew
   * message. `generate --check` does not compare it: a newer cosmo that
   * writes the same format finds the artifact current. */
  generatedBy: string;
  /** Content hash over the model sources `generate` read (drift defense). */
  sourceHash: string;
  /** The publication `cosmo.json#publication` names, carried so the client
   * does not have to be told a second time (backlog B48). `createClient`
   * uses it when `subscribe.publication` is absent; absent here means the
   * project never configured one, and the client's own default ('cosmo')
   * stands. */
  publication?: string;
  /** The tenant column (`cosmo.json#tenantKey`, specs/tenant-scopes.md):
   * its database name and the property every tagged model gives it. Absent
   * when no model is tagged. Format 3. `root` is the tenant root (B284):
   * the untagged model the tenant columns reference by foreign key, and the
   * property they reference — a scoped client addresses its writes by the
   * scope. Absent when no tenant column has a foreign key, or they
   * reference several tables. */
  tenantKey?: {
    column: string;
    prop: string;
    root?: { model: string; prop: string };
  };
  /** Keyed by model key — the `Models` registration key. */
  models: Readonly<Record<string, ModelMeta>>;
  /** Native enums + domains, keyed by the name `decode: 'enum:<name>'` uses. */
  enums: Readonly<Record<string, EnumMeta>>;
  /** Extension name → the schema it is installed in, for the extensions
   * cosmo emits calls for (`postgis`, `vector`): the compiler qualifies
   * their functions and operators (backlog B142). Absent when none is
   * installed, and on an artifact from before it. */
  extensions?: Readonly<Record<string, string>>;
  /** Type-only (B271): the `Models` the artifact was generated for, which
   * the module `generate` writes types it with (`CosmoMetadata<Models>`),
   * so `createClient({ connection, metadata })` infers its models — and
   * requires `custom` / `scalars` exactly when they need it — without the
   * explicit generic. Never present on the value. A method, so the
   * parameter is compared both ways: an artifact typed with the default
   * still passes where a `CosmoMetadata<Models>` is expected. */
  __models?(models: M): void;
};
