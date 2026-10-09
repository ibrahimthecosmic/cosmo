// Foundational type algebra: column tags, scalars, taggers, relations, key
// selectors, and the tag-stripping Unwrap. Depended on by every other module.
import type { UnionToIntersection } from 'utility-types';
import type { JsonNull } from '../client/json-null.ts';

// ---------------- Data Types -----------------

// Scalar tags
/** @internal */
export type ScalarListTag = { __scalarList: true };
/** @internal */
export type NumericTag = { __numeric: true };
/** @internal */
export type AutoTag = { __auto: true };
/** @internal */
export type JsonTag = { __json: true };
/** The JSON document `null` as a member of a `Json` shape (B360). Not in
 * `Tag`: it is a whole member, not a brand on one, and `Unwrap` reads it
 * as `null`.
 * @internal */
export type JsonNullTag = { __jsonNull: true };
/** @internal */
export type PKeyTag = { __pKey: true };
/** @internal */
export type FKeyTag = { __fKey: true };
// Custom columns (specs/custom-columns.md). Two flavors, one Args convention:
// `Args = never` means argless. Defaults are wide (`unknown` — everything
// extends it) so every concrete tag matches the bare name in membership
// checks; both are parameterized, so both need explicit Unwrap branches.
// CustomTag: app-resolver columns — selectable (opt-in, batched resolver),
// never filterable/orderable. CustomSqlTag: runtime-configured SQL
// expressions — full surface (select / where / orderBy), args beside the
// operators.
/** @internal */
export type CustomTag<Args = unknown> = { __custom: true; __customArgs: Args };
/** @internal */
export type CustomSqlTag<Args = unknown> = {
  __customSql: true;
  __customSqlArgs: Args;
};
/** @internal */
export type PartitionKeyTag = { __partitionKey: true };
// Unique columns (specs/unique.md). The tag default is wide (`string`, the
// relation tags' `any` trick) so every concrete group matches bare
// `UniqueTag`; the tagger below defaults to '' — the reserved label meaning
// "its own single-column group". Columns sharing a non-'' label form one
// compound UNIQUE constraint.
/** @internal */
export type UniqueTag<Group extends string = string> = {
  __unique: true;
  __uniqueGroup: Group;
};
// Soft delete (specs/soft-delete.md): the column's presence is the model's
// opt-in — reads auto-exclude deleted rows, delete turns soft, restore appears.
/** @internal */
export type DeletedAtTag = { __deletedAt: true };
// Tenant scopes (specs/tenant-scopes.md): the column `cosmo.json#tenantKey`
// names, which `pull` tags on every table carrying it NOT NULL. A tagged
// model is missing from the root client; `db.$scope({ … })` filters it by
// the column and stamps the column on create.
/** @internal */
export type TenantTag = { __tenant: true };
// cosmo-maintained columns (specs/timestamps-versions.md): an `updated_at`
// stamp and an optimistic-lock counter cosmo writes on every create and
// update it compiles. The taggers below build Auto in — the caller never
// writes them, and an entry re-declares a pulled `Auto<…>` column with them.
/** @internal */
export type UpdatedAtTag = { __updatedAt: true };
/** @internal */
export type VersionTag = { __version: true };
// Stored generated columns (specs/generated-columns.md): the database
// computes the value from other columns and refuses every write to it —
// 428C9, on insert and on update alike. `Auto` means "optional on create";
// this means "not yours to write at all", so it is its own tag and the
// payloads drop the column (backlog B52). `pull` emits it for
// `attgenerated <> ''`.
/** @internal */
export type GeneratedTag = { __generated: true };
// Hidden columns (specs/hidden-columns.md): a first-class column no default
// projection reads — orthogonal to every other tag, so it composes by
// intersection and leaves the column's family, operators and carrier alone.
/** @internal */
export type HiddenTag = { __hidden: true };
// Scalar families (specs/scalars.md): unparameterized tags — there is no
// useful narrowing to thread — so tag and tagger collapse into one alias
// each (see the taggers below).
/** @internal */
export type DecimalTag = { __decimal: true };
/** @internal */
export type UuidTag = { __uuid: true };
/** @internal */
export type BytesTag = { __bytes: true };
// Lazy bytes (specs/lazy-bytes.md): a `bytea` column a read carries as a
// `BytesHandle` — its size, and its bytes streamed on demand — in place of
// the value. Its own family: filters take `isNull` alone, and no order,
// distinct, group or aggregate reads it.
/** @internal */
export type LazyBytesTag = { __lazyBytes: true };
/** @internal */
export type IntervalTag = { __interval: true };
/** @internal */
export type TimeTag = { __time: true };
// Native Postgres enums (specs/enums.md): the scalar-family recipe's first
// reuse; the carrier rides on JsonScalar's `string`.
/** @internal */
export type EnumTag = { __enum: true };
// PostGIS columns (specs/postgis.md). Parameterized like UniqueTag — and
// therefore subject to the same Unwrap trap (see the explicit branches in
// Unwrap below). Sub narrows the GeoJSON carrier; Srid is the identity-checked
// spatial reference id. Defaults are wide so concrete tags match the bare
// name in `Tag`/`Scalar` membership checks.
/** @internal */
export type GeometryTag<
  Sub extends GeoSubtype = GeoSubtype,
  Srid extends number = number,
> = {
  __geometry: true;
  __geoSubtype: Sub;
  __geoSrid: Srid;
};
/** @internal */
export type GeographyTag<
  Sub extends GeoSubtype = GeoSubtype,
  Srid extends number = number,
> = {
  __geography: true;
  __geogSubtype: Sub;
  __geogSrid: Srid;
};

// Range columns (specs/ranges.md). One parameterized tag — the flavor names
// which of the six built-in Postgres range types the column is, and decides
// the element carrier (see RangeElement below). Parameterized like UniqueTag,
// so it needs its own explicit Unwrap branch. The default is wide so every
// concrete tag matches the bare name in `Tag`/`Scalar` membership checks.
/** @internal */
export type RangeFlavor = 'int4' | 'int8' | 'num' | 'ts' | 'tstz' | 'date';
/** @internal */
export type RangeTag<Flavor extends RangeFlavor = RangeFlavor> = {
  __range: true;
  __rangeFlavor: Flavor;
};

// Full-text search (specs/full-text-search.md). The carrier IS the tag — the
// column is filter/order-only, never read or written, so there is no value
// shape to carry. `Sources` records the declared source keys (documentation;
// nothing downstream consumes it yet). Wide default as usual.
/** @internal */
export type TsVectorTag<Sources extends PropertyKey = PropertyKey> = {
  __tsVector: true;
  __tsVectorSources: Sources;
};

// Extensible scalars (specs/extensible-scalars.md). OpaqueTag marks a column
// of a Postgres type cosmo has no family for. The carrier rides the tag as a
// PHANTOM optional property rather than an intersection member, so an entry
// file can narrow a pulled `Opaque<'ltree'>` to `Opaque<'ltree', string[]>`
// through plain `extends` (an intersection carrier would make string[] fail
// to override string). The phantom's default `unknown` means "the text
// form": Unwrap resolves it to `string` (OpaqueCarrier) — a codec registered
// under `PgType` (the format_type spelling pull saw) is what makes any other
// carrier true at runtime. VectorTag is pgvector's `vector(Dims)` over a
// number[] carrier; Dims feeds the runtime length check. Wide defaults so
// concrete tags match the bare name in membership checks.
/** @internal */
export type OpaqueTag<PgType extends string = string, Carrier = unknown> = {
  __opaque: true;
  __opaqueType: PgType;
  __opaqueCarrier?: Carrier;
};
/** The read/write type of an Opaque column: the declared carrier, or the
 * @internal
 * Postgres text form when none was declared. */
export type OpaqueCarrier<Carrier> = [unknown] extends [Carrier] ? string
  : Carrier;
// Per-column codecs (specs/extensible-scalars.md "Codec", B358). A column
// whose stored value is an encoding of something else — TypeORM's
// `simple-array` / `simple-json`, any `ValueTransformer`, Prisma's
// string-encoded fields — keeps its pulled type as the raw form and carries
// the codec's NAME and CARRIER as phantoms (Opaque's maneuver), so an entry
// narrows `tags: string` to `tags: Codec<'tagList', string[]>` through plain
// `extends`. `Raw` is what the codec's `parse` receives and `serialize`
// returns: the column's own unwrapped type. Wide defaults so concrete tags
// match the bare name in membership checks.
/** @internal */
export type CodecTag<
  Name extends string = string,
  Carrier = unknown,
  Raw = unknown,
> = {
  __codec: true;
  __codecName: Name;
  __codecCarrier?: Carrier;
  __codecRaw?: Raw;
};
/** @internal */
export type VectorTag<Dims extends number = number> = {
  __vector: true;
  __vectorDims: Dims;
};

// Model-level brands (specs/views.md). Unlike column tags these mark the whole
// model; BaseClient strips their keys before the model reaches the query
// machinery so `__view` never surfaces in Select/Where/Result.
/** @internal */
export type ViewTag = { __view: true };
/** @internal */
export type MaterializedTag = { __materialized: true };

// Relation tags
//
// `Ref = any` on HasOneTag/HasManyTag is load-bearing: the `Rel` default is
// `RelationKey<Ref>`, which stays wide under `any` (so every concrete tag
// matches the bare default and `Ref[Rel]` indexing works at use sites) but
// collapses to `never` under `unknown`.
/** @internal */
export type HasOneTag<
  // deno-lint-ignore no-explicit-any
  Ref = any,
  Rel extends RelationKey<NonNullable<Ref>> = RelationKey<NonNullable<Ref>>,
> = {
  __hasOne: true;
  __hasOneRef: Ref;
  __hasOneRel: Rel;
};
/** @internal */
export type HasManyTag<
  // deno-lint-ignore no-explicit-any
  Ref = any,
  Rel extends RelationKey<Ref> = RelationKey<Ref>,
> = {
  __hasMany: true;
  __hasManyRef: Ref;
  __hasManyRel: Rel;
};
/** @internal */
export type HasOneThroughTag<
  Ref = unknown,
  RefCal = unknown,
  ReverseRel = unknown,
  Through = unknown,
  ThroughCal = unknown,
> = {
  __oneThrough: true;
  __oneThroughRef: Ref;
  __oneThroughRefCal: RefCal;
  __oneThroughReverseRel: ReverseRel;
  __oneThroughThrough: Through;
  __oneThroughThroughCal: ThroughCal;
};
/** @internal */
export type HasManyThroughTag<
  Ref = unknown,
  RefCal = unknown,
  ReverseRel = unknown,
  Through = unknown,
  ThroughCal = unknown,
> = {
  __manyThrough: true;
  __manyThroughRef: Ref;
  __manyThroughRefCal: RefCal;
  __manyThroughReverseRel: ReverseRel;
  __manyThroughThrough: Through;
  __manyThroughThroughCal: ThroughCal;
};
// `DiscKey`/`DiscMap` (specs/polymorphic-relations.md): the opt-in
// polymorphic-relation discriminator. The pair rides in ONE slot, and as a
// **method** rather than two plain properties, because a method's parameters
// are the one position TypeScript still compares *bivariantly* — and the two
// overrides this tag has to allow pull in opposite directions (B81):
//
//   - ADD a discriminator to a relation `pull` emitted monomorphic (`never`
//     in both slots) — single-table inheritance over a real FK. Needs the
//     widening direction: `never` is assignable to `'kind'` as a parameter.
//   - NARROW an already-discriminated relation's map from `*Base` targets to
//     the entry models (`{ Left: LeftBase }` → `{ Left: Left }`) — the escape
//     hatch `specs/cli.md` documents, pinned by `LinkFixed` in
//     `tests/models.split.ts`. Needs the narrowing direction.
//
// As properties only the second worked and the first was TS2430; strict
// contravariance would just trade one for the other. Bivariance is not a
// hole either way: a genuinely incompatible pair still fails (`'kind'` and
// `'other'` are assignable neither way), and an override that DROPS the pair
// was always accepted, since `never` extends anything.
//
// Wildcards are unaffected — bivariance means both `unknown` and `never` in
// these slots match any concrete tag, so partial applications like
// `BelongsToTag<infer Ref>` keep the `unknown` convention the other five
// params use.
/** @internal */
export type BelongsToTag<
  Ref = unknown,
  RefCal = unknown,
  ReverseRel = unknown,
  Self = unknown,
  SelfCal = unknown,
  DiscKey = unknown,
  DiscMap = unknown,
> = {
  __belongsTo: true;
  __belongsToSelf: Self;
  __belongsToRef: Ref;
  __belongsToSelfCal: SelfCal;
  __belongsToRefCal: RefCal;
  __belongsToReverseRel: ReverseRel;
  __belongsToDisc(key: DiscKey, map: DiscMap): void;
};

/** @internal */
export type RelationTag =
  | HasOneTag
  | HasManyTag
  | HasOneThroughTag
  | HasManyThroughTag
  | BelongsToTag;

/** @internal */
export type Tag =
  | AutoTag
  | ScalarListTag
  | NumericTag
  | JsonTag
  | PKeyTag
  | FKeyTag
  | RelationTag
  | CustomTag
  | CustomSqlTag
  | PartitionKeyTag
  | UniqueTag
  | DeletedAtTag
  | TenantTag
  | UpdatedAtTag
  | VersionTag
  | GeneratedTag
  | HiddenTag
  | DecimalTag
  | UuidTag
  | BytesTag
  | LazyBytesTag
  | IntervalTag
  | TimeTag
  | EnumTag
  | GeometryTag
  | GeographyTag
  | RangeTag
  | TsVectorTag
  | OpaqueTag
  | VectorTag
  | CodecTag;

// Scalars
/** @internal */
export type NumericPure<Num extends number | bigint = number | bigint> = Num;
export type PGScalar = string | NumericPure | boolean;
export type JsonScalar = PGScalar | null;
// A string index only: a number index signature refused an optional
// number-like key (`{ '404'?: string }` failed `JsonPure`, B307), and a
// numeric key is a string key in a JSON document anyway.
export type JsonObject = { [key: string]: JsonPure };
export type JsonPure = JsonScalar | JsonObject | readonly JsonPure[];

// GeoJSON carriers (specs/postgis.md). Positions are 2D with an optional Z
// (elevation); M-coordinates are out of scope. All seven RFC 7946 subtypes;
// GeometryCollection recurses over the full union.
export type GeoPosition = [number, number] | [number, number, number];
export type GeoSubtype =
  | 'Point'
  | 'LineString'
  | 'Polygon'
  | 'MultiPoint'
  | 'MultiLineString'
  | 'MultiPolygon'
  | 'GeometryCollection';
interface GeoShapeMap {
  Point: { type: 'Point'; coordinates: GeoPosition };
  LineString: { type: 'LineString'; coordinates: GeoPosition[] };
  Polygon: { type: 'Polygon'; coordinates: GeoPosition[][] };
  MultiPoint: { type: 'MultiPoint'; coordinates: GeoPosition[] };
  MultiLineString: { type: 'MultiLineString'; coordinates: GeoPosition[][] };
  MultiPolygon: { type: 'MultiPolygon'; coordinates: GeoPosition[][][] };
  GeometryCollection: {
    type: 'GeometryCollection';
    geometries: GeoJsonGeometry[];
  };
}
export type GeoShape<Sub extends GeoSubtype = GeoSubtype> = GeoShapeMap[Sub];
export type GeoJsonGeometry = GeoShape;

// Range carriers (specs/ranges.md): a typed bounds object. A `null` bound is
// unbounded; omitted `bounds` means '[)' (Postgres's own default). The empty
// range is a distinct variant — bounds on an empty range are meaningless — and
// each branch never-blocks the other's fields because generic inference
// through the client skips excess-property freshness.
export type RangeBounds = '[)' | '(]' | '[]' | '()';
export type RangeValue<Element> =
  | {
    lower: Element | null;
    upper: Element | null;
    bounds?: RangeBounds;
    empty?: never;
  }
  | { empty: true; lower?: never; upper?: never; bounds?: never };

// The element carrier per flavor: int4range ⇒ number, int8range ⇒ bigint,
// numrange ⇒ string (the Decimal stance — exact numerics are string-carried),
// ts/tstz/date ranges ⇒ Date.
/** @internal */
export type RangeElement<Flavor extends RangeFlavor = RangeFlavor> =
  Flavor extends 'int4' ? number
    : Flavor extends 'int8' ? bigint
    : Flavor extends 'num' ? string
    : Date;

// Taggers
export type Nullable<Type> = Type | null;
// Tagging is null-preserving. `null & Tag` reduces to `never`, so a bare
// intersection tagger wrapped around `Nullable<…>` would silently delete the
// null arm and let the *order* of the tags decide whether a column is
// nullable — `FKey<Nullable<T>>` non-null, `Nullable<FKey<T>>` nullable
// (B46). `Tagged` keeps the null outside the intersection, which is the shape
// `DeletedAt` has always had, so the two orders mean the same thing. Tag
// detection reads through it with the `NonNullable` rescue the key selectors
// below already use.
type Tagged<Type, TypeTag> = (Type & TypeTag) | Extract<Type, null>;
export type Auto<Type> = Tagged<Type, AutoTag>;
// A list's element (B368): a primitive, a `Date` (date and timestamp lists),
// a `Uint8Array` (bytea) or a JSON document (json/jsonb lists).
export type ScalarList<Type extends JsonPure | Date | Uint8Array> =
  & Type[]
  & ScalarListTag;
export type Numeric<
  Num extends NumericPure = NumericPure,
  N = NumericPure<Num>,
> = N & NumericTag;
// `patch` is JsonUpdate's op-form discriminant (operators.ts); a Shape that
// declares its own top-level `patch` key would collide with it, so it's
// rejected here rather than left ambiguous at the update call site (audit
// 2026-07 §4 point 4, specs/mutation-payloads.md Edge cases).
//
// The shape's own `null` — the JSON document `null` — is the tagged member
// `JsonNullTag & JsonTag`, never a bare `null` (B360): a bare `null` is the
// column's SQL NULL, which only `Nullable<…>` adds. `Json<JsonPure>` on a NOT
// NULL column used to carry a bare `null` and read as nullable, so a payload
// offered `null` and the database refused it. Reads unwrap the member to
// `null` (a JSON null document reads as `null`); payloads take the `JsonNull`
// sentinel for it.
export type Json<T extends JsonPure> = T extends { patch: unknown } ? never
  : T extends null ? JsonNullTag & JsonTag
  : T & JsonTag;
export type PKey<Type> = Tagged<Type, PKeyTag>;
export type FKey<Type> = Tagged<Type, FKeyTag>;
// Custom columns (specs/custom-columns.md): Args declared at the column ride
// the tag into select/where/orderBy, where they become required.
export type Custom<Type, Args = never> = Tagged<Type, CustomTag<Args>>;
export type CustomSql<Type, Args = never> = Tagged<Type, CustomSqlTag<Args>>;
// Scalar families (specs/scalars.md). String-carried on purpose: Decimal
// because a number literal has already lost precision before the ORM sees it;
// UUID/Interval/Time because no better cross-runtime carrier exists. Bytes is
// Uint8Array — the one binary type native to Node, Deno, and the browser.
// (Postgres bigint needs no family here: `Numeric<bigint>` is the spelling.)
export type Decimal = string & DecimalTag;
export type UUID = string & UuidTag;
export type Bytes = Uint8Array & BytesTag;

/** A `LazyBytes` column's value as a read carries it (specs/lazy-bytes.md):
 * the size, from the read, and the bytes, read in chunks on demand — one
 * statement each, pinned to the row version the read saw. */
export interface BytesHandle {
  /** The value's length in bytes. */
  readonly size: number;
  /** The bytes, pulled a chunk at a time (`chunk`, default 1 MiB). */
  stream(options?: { chunk?: number }): ReadableStream<Uint8Array>;
  /** Bytes `[start, end)`, its bounds read as `Blob.slice` reads them: a
   * negative bound counts from the end (`slice(-5)` is the last five
   * bytes), then both clamp to `[0, size]`; `end <= start` is empty. */
  slice(start: number, end?: number): Promise<Uint8Array>;
  /** The whole value. */
  bytes(): Promise<Uint8Array>;
  /** Throws: a handle is not data — read its bytes, or leave the column out
   * of the `select`. (`structuredClone`, and so `postMessage`, cannot be
   * refused: a handle clones as a bare `{ size }`.) */
  toJSON(): never;
}

/** A `bytea` column read as a `BytesHandle` (specs/lazy-bytes.md). The
 * stored type stays `Bytes` — an entry re-declares a pulled `bytea` column
 * with it, as `Hidden` or `Codec` do — and the read carrier is the handle,
 * the way a codec column reads as its carrier. */
export type LazyBytes = Bytes & LazyBytesTag;

/** What a write takes for a `LazyBytes` column: the bytes, or a source of
 * them that `create` and `update` stream in. */
export type LazyBytesWrite =
  | Uint8Array
  | ReadableStream<Uint8Array>
  | AsyncIterable<Uint8Array>;
export type Interval = string & IntervalTag;
export type Time = string & TimeTag;
// Native enum column (specs/enums.md) over a TS string enum or literal union;
// the `string` bound keeps numeric TS enums (not a Postgres enum concept) out.
export type Enum<Type extends string> = Type & EnumTag;
// PostGIS columns (specs/postgis.md): the carrier is the subtype's GeoJSON
// shape plus an optional `srid` — literal-checked against the column's SRID
// when a value spells it, assumed when omitted — so writes and filter
// arguments get the cross-SRID check without a wrapper. SRID defaults to
// 4326 (WGS84) for both families; geography distances are meters, geometry
// distances are SRID units.
export type Geometry<
  Sub extends GeoSubtype = GeoSubtype,
  Srid extends number = 4326,
> = GeoShape<Sub> & { srid?: Srid } & GeometryTag<Sub, Srid>;
export type Geography<
  Sub extends GeoSubtype = GeoSubtype,
  Srid extends number = 4326,
> = GeoShape<Sub> & { srid?: Srid } & GeographyTag<Sub, Srid>;
// Range columns (specs/ranges.md): six named taggers over the one tag, so a
// declaration reads Postgres-native. The flavor pins the element carrier.
export type Int4Range = RangeValue<number> & RangeTag<'int4'>;
export type Int8Range = RangeValue<bigint> & RangeTag<'int8'>;
export type NumRange = RangeValue<string> & RangeTag<'num'>;
export type TsRange = RangeValue<Date> & RangeTag<'ts'>;
export type TstzRange = RangeValue<Date> & RangeTag<'tstz'>;
export type DateRange = RangeValue<Date> & RangeTag<'date'>;
// Extensible scalars (specs/extensible-scalars.md). Opaque: a column whose
// Postgres type has no family here — `pull` emits `Opaque<'citext'>` (text
// carrier); an entry narrows to `Opaque<'ltree', string[]>` and registers the
// matching `scalars` codec. Identity operators only. Tag and tagger collapse
// (the carrier is the tag's phantom). Vector: pgvector `vector(Dims)`,
// number[]-carried, distance filters and ordering; a bare `Vector` is a
// dimensionless column.
export type Opaque<PgType extends string = string, Type = unknown> = OpaqueTag<
  PgType,
  Type
>;
export type Vector<Dims extends number = number> = number[] & VectorTag<Dims>;
/** A column read and written through the `codecs` entry `Name` of
 * `createClient` (B358): the database holds `Raw` (the pulled type, `string`
 * by default), the application sees `Carrier`. Filters are identity only
 * (`eq` / `neq` / `in` / `notIn` / `isNull`), through `serialize`; no sort,
 * no aggregate, no group. */
export type Codec<Name extends string, Carrier, Raw = string> = Tagged<
  Raw,
  CodecTag<Name, Carrier, Unwrap<Raw>>
>;
export type PartitionKey<Type> = Tagged<Type, PartitionKeyTag>;
export type Unique<Type, Group extends string = ''> = Tagged<
  Type,
  UniqueTag<Group>
>;
// Nullability is built in: NULL is the live state, so a non-nullable
// deletedAt column would be meaningless. Rows are born live; the
// delete/restore verbs own every transition (excluded from payloads).
export type DeletedAt<Type extends Date = Date> = Nullable<
  Type & DeletedAtTag
>;
// cosmo-maintained columns (specs/timestamps-versions.md). `UpdatedAt` is
// set to now() on create and on every update-kind mutation; `Version` is 1 on
// create and `+ 1` on every update, and gates the singular verbs through
// `ifVersion`. Both include AutoTag: the caller never writes them, and the
// entry's re-declaration must be a subtype of the pulled `Auto<…>` column.
export type UpdatedAt<Type extends Date = Date> = Type & UpdatedAtTag & AutoTag;
// A stored generated column — the database's own value. AutoTag rides along
// so an entry may still re-declare a pulled `Auto<…>` column, and because a
// generated column is by definition defaulted; the payload types drop it
// through `GeneratedKey`, Auto half included. Unlike UpdatedAt / Version it
// takes any carrier, so it is null-preserving (`Tagged`, B46).
export type Generated<Type> = Tagged<Type, GeneratedTag & AutoTag>;
export type Version<Type extends number = number> =
  & Numeric<Type>
  & VersionTag
  & AutoTag;
// Hidden columns (specs/hidden-columns.md): out of every default projection,
// reachable by naming it in `select`. Null-preserving like every other tagger,
// so `Hidden<Nullable<T>>` and `Nullable<Hidden<T>>` are the same column.
export type Hidden<Type> = Tagged<Type, HiddenTag>;
// The tenant column (specs/tenant-scopes.md): `pull` writes it outermost,
// `Tenant<PKey<Numeric<number>>>`; null-preserving like every tagger (a
// view's column reads nullable).
export type Tenant<Type> = Tagged<Type, TenantTag>;

// Full-text search (specs/full-text-search.md). A TsVector column is declared
// over the model itself (self-reference is house style — relations do it), so
// the weighted source keys are compile-checked: only string-valued or Json
// columns qualify (Postgres to_tsvector speaks text and jsonb). `NonNullable`
// rescues nullable text sources (the runtime coalesces). The tagger resolves
// to the bare tag — the column is filter/order-only, so there is no carrier.
export type TsWeight = 'A' | 'B' | 'C' | 'D';
/** @internal */
export type TsSourceKey<Model> = {
  [K in keyof Model]: NonNullable<Model[K]> extends string ? K
    : NonNullable<Model[K]> extends JsonTag ? K
    : never;
}[keyof Model];
// Without `Weights` (what `pull` emits when it parses no sources: a plain
// column an app fills itself, or an expression it cannot read) the sources
// are unknown: `keyof never` is every key, wide enough that an entry can
// narrow it to the sources it knows. `never` meets the constraint without
// naming a key, where `Record<PropertyKey, never>` met a column called
// `toString` as the inherited member (TS2344, B355), and without reading the
// model, which holds this very column (TS2502).
export type TsVector<
  Model,
  Weights extends Partial<Record<TsSourceKey<Model>, TsWeight>> = never,
> = TsVectorTag<keyof Weights & PropertyKey>;

export type View<Model> = Model & ViewTag;
export type MaterializedView<Model> = Model & ViewTag & MaterializedTag;

export type HasOne<Ref, Rel extends RelationKey<NonNullable<Ref>>> =
  & Ref
  & HasOneTag<Ref, Rel>;
export type HasMany<Ref, Rel extends RelationKey<Ref>> =
  & Ref[]
  & HasManyTag<Ref, Rel>;
export type HasOneThrough<
  Ref,
  RefCal extends ScalarKey<NonNullable<Ref>>,
  ReverseRel extends RelationKey<NonNullable<Ref>>,
  Through,
  ThroughCal extends ScalarKey<Through>,
> = Ref & HasOneThroughTag<Ref, RefCal, ReverseRel, Through, ThroughCal>;
export type HasManyThrough<
  Ref,
  RefCal extends ScalarKey<Ref>,
  ReverseRel extends RelationKey<Ref>,
  Through,
  ThroughCal extends ScalarKey<Through>,
> = Ref[] & HasManyThroughTag<Ref, RefCal, ReverseRel, Through, ThroughCal>;
// Polymorphic discriminator (specs/polymorphic-relations.md): opt-in, `never` by default so every
// existing (monomorphic) `BelongsTo` site is unaffected — and, because the
// tag's slot is bivariant, so that an entry model may still add the pair to a
// relation that was pulled without one (B81). `DiscKey` names the
// literal-valued column on `Self` that identifies which `Ref` member a given
// row actually points to (e.g. `'entity'`); `DiscMap` pairs each of that
// column's values to the concrete type it selects (e.g. `{ Article: Article,
// Video: Video, Comment: Comment }`). Read consumers (`results.ts`) use the
// pair to rebuild the fetched row as a real discriminated union, so
// `row.entity === 'Article'` narrows `row.Record` the ordinary TypeScript
// way. `Ref` stays the plain union either way — `DiscMap`'s values are
// bounded by it so a mismatched pairing is rejected, not silently accepted.
export type BelongsTo<
  Ref,
  RefCal extends ScalarKey<NonNullable<Ref>>,
  ReverseRel extends RelationKey<NonNullable<Ref>>,
  Self,
  SelfCal extends ScalarKey<Self>,
  DiscKey extends keyof Self = never,
  DiscMap extends Partial<Record<PropertyKey, Ref>> = never,
> =
  & Ref
  & BelongsToTag<Ref, RefCal, ReverseRel, Self, SelfCal, DiscKey, DiscMap>;

// `JsonScalar` (not `PGScalar`) is load-bearing here: it keeps the bare `null`
// type inside `Scalar`. Key selectors survive without it (the `infer T |
// undefined` branch of `KeyOfType`/`KeyNotOfType` rescues nullable columns),
// but the result path (`SelectResult`/`IncludeResult`) tests `Model[Key]
// extends Scalar` directly with no such rescue — so dropping `null` sends a
// nullable scalar like `Numeric<number> | null` into the relation branch and it
// recurses as if it were a model. Confirmed by probe; do not swap to `PGScalar`.
// Recipe rule (specs/scalars.md): a family whose carrier is string/number/
// boolean rides on JsonScalar for free; any other carrier (Bytes and the
// geo tags here; range objects later) must join explicitly, or it silently
// classifies as a "relation" on the result path. The geo families join via
// their bare tags (wide defaults), which every concrete column extends.
/** @internal */
export type Scalar =
  | Numeric
  | JsonScalar
  | Date
  | Bytes
  | LazyBytesTag
  | GeometryTag
  | GeographyTag
  | RangeTag
  | TsVectorTag
  // Custom columns join via their bare tags (specs/custom-columns.md) so
  // object-carried custom values classify as scalars, not relations.
  | CustomTag
  | CustomSqlTag
  // Extensible scalars (specs/extensible-scalars.md): an Opaque carrier is
  // arbitrary and a Vector carrier is an array — neither rides on JsonScalar.
  | OpaqueTag
  | VectorTag
  | Json<JsonPure>
  // Every list joins by its bare tag: a list of Dates or documents is no
  // `PGScalar[]`.
  | ScalarListTag;

// ---------------------- Utils ----------------------

/** A key a shape refuses, typed as the reason itself (B174): the checker
 * prints a string literal verbatim — "Type 'number' is not assignable to type
 * '"ifVersion needs a Version column…"'" — where a `?: never` block printed
 * only "…not assignable to type 'undefined'". No value a caller writes is
 * that sentence. A literal rather than an object brand (`Strict`'s spelling):
 * on a key whose real values are objects (`include`, `select`), an object
 * type in the union changes which member the checker reports against. And a
 * @internal
 * literal carries no alias, so a named reason still prints as its text. */
export type Refused<Why extends string> = Why;

/** @internal */
export type KeyOfType<Obj, Type> = {
  [Key in keyof Obj]: [Obj[Key]] extends [never] ? Key
    : [Obj[Key]] extends [RelationBrand] ? never
    : Obj[Key] extends Type ? Key
    : Obj[Key] extends infer T | undefined ? T extends Type ? Key
      : never
    : never;
}[keyof Obj];

/** @internal */
export type KeyNotOfType<Obj, Type> = {
  [Key in keyof Obj]: [Obj[Key]] extends [never] ? never
    : [Obj[Key]] extends [RelationBrand] ? Key
    : Obj[Key] extends Type ? never
    : Obj[Key] extends infer T | undefined ? T extends Type ? never
      : Key
    : never;
}[keyof Obj];

/** @internal */
export type ScalarKey<Model, OmitAuto = false> = OmitAuto extends false
  ? KeyOfType<Model, Scalar>
  : Exclude<KeyOfType<Model, Scalar>, KeyOfType<Model, AutoTag>>;

/** @internal */
export type AutoKey<Model> = KeyOfType<Model, AutoTag>;

/** @internal */
export type RelationKey<Model> = KeyNotOfType<Model, Scalar>;

/** @internal */
export type PKeyKey<Model> = KeyOfType<Model, PKeyTag>;

/** @internal */
export type FKeyKey<Model> = KeyOfType<Model, FKeyTag>;

// Plain union membership, not a tag check (`Nullable<Type> = Type | null` adds
// no brand) — every other Key selector here tests `extends Type`, this one
// tests the reverse (`null extends Model[Key]`) so it catches any column
// whose declared type includes `null` as a member, tagged or not (audit
// 2026-07 §4 point 5: CreatePayload's plain-scalar half needs this to
// optionalize nullable columns the same way Auto/FKey already are).
/** @internal */
export type NullableKey<Model> = {
  [Key in keyof Model]: null extends Model[Key] ? Key : never;
}[keyof Model];

// Computed / externally-sourced columns (specs/custom-columns.md). Read-only:
// excluded from create/update payloads and from default reads — selection is
// opt-in, with the column's Args required at the select site.
/** @internal */
export type CustomKey<Model> = KeyOfType<Model, CustomTag>;

/** @internal */
export type CustomSqlKey<Model> = KeyOfType<Model, CustomSqlTag>;

/** A CustomSql column declared with arguments: it has no expression until a
 * query passes them, so a position with nowhere to pass them (a groupBy's
 * @internal
 * `by`) cannot take it. */
export type ArgsCustomSqlKey<Model> = Exclude<
  CustomSqlKey<Model>,
  KeyOfType<Model, CustomSqlTag<never>>
>;

/** The built-in Postgres types with no btree operator class (probed on 18):
 * Postgres can neither order nor group by them — `42883` "could not identify
 * an ordering operator" (B135). Only an `Opaque` column can carry one here;
 * plain `json` is a `Json` column, which the types cannot tell from `jsonb`
 * @internal
 * (the runtime can, and refuses it). */
export type UnorderablePgType =
  | 'xml'
  | 'point'
  | 'line'
  | 'lseg'
  | 'box'
  | 'path'
  | 'polygon'
  | 'circle';

/** @internal */
export type UnorderableKey<Model> = KeyOfType<
  Model,
  OpaqueTag<UnorderablePgType | `${UnorderablePgType}[]`>
>;

/** Codec columns (B358): identity filters only.
 * @internal */
export type CodecKey<Model> = KeyOfType<Model, CodecTag>;

// Search columns (specs/full-text-search.md): filter/order-only — excluded
// from selection, results, and payloads alike.
/** @internal */
export type TsVectorKey<Model> = KeyOfType<Model, TsVectorTag>;

/** @internal */
export type PartitionKeyKey<Model> = KeyOfType<Model, PartitionKeyTag>;

// `NonNullable` rescue, as with nullable Unique columns: DeletedAt is `| null`
// by construction, which a plain `extends` would drop. `[…] extends [never]`
// on this key gates the whole soft-delete surface (specs/soft-delete.md).
/** @internal */
export type DeletedAtKey<Model> = {
  [Key in keyof Model]: NonNullable<Model[Key]> extends DeletedAtTag ? Key
    : never;
}[keyof Model];

// The tenant column's key (specs/tenant-scopes.md) — `never` on a model the
// scope does not reach. `NonNullable` rescue: a view's column is nullable.
/** @internal */
export type TenantKey<Model> = {
  [Key in keyof Model]: NonNullable<Model[Key]> extends TenantTag ? Key
    : never;
}[keyof Model];

// cosmo-owned columns (specs/timestamps-versions.md): excluded from payloads
// like DeletedAt; `[VersionKey<M>] extends [never]` gates `ifVersion`.
/** @internal */
export type UpdatedAtKey<Model> = KeyOfType<Model, UpdatedAtTag>;
/** @internal */
export type VersionKey<Model> = KeyOfType<Model, VersionTag>;
// Nullable-tagged like any other column, so the `NonNullable` rescue spells
// it out rather than leaning on KeyOfType's optional-property fallback.
/** @internal */
export type GeneratedKey<Model> = {
  [Key in keyof Model]: NonNullable<Model[Key]> extends GeneratedTag ? Key
    : never;
}[keyof Model];

// Lazy bytes (specs/lazy-bytes.md): `NonNullable` rescue, as for every tag
// a nullable column carries.
/** @internal */
export type LazyBytesKey<Model> = {
  [Key in keyof Model]: NonNullable<Model[Key]> extends LazyBytesTag ? Key
    : never;
}[keyof Model];

// Hidden columns (specs/hidden-columns.md): subtracted from the default row
// shape, nothing else. `NonNullable` rescue as usual — a nullable hidden
// column is still hidden.
/** @internal */
export type HiddenKey<Model> = {
  [Key in keyof Model]: NonNullable<Model[Key]> extends HiddenTag ? Key
    : never;
}[keyof Model];

// ---- Unique key selection (specs/unique.md) ----
// `NonNullable` rescues nullable/optional unique columns, which a plain
// `extends` would drop (KeyOfType's `infer T | undefined` trick only handles
// `undefined`; unique columns may also be `| null`).

/** @internal */
export type UniqueKey<Model> = {
  [Key in keyof Model]: NonNullable<Model[Key]> extends UniqueTag ? Key
    : never;
}[keyof Model];

// A column's labels — a *set*, because one column can belong to several
// constraints (`UNIQUE (workspace_id, number)` beside a replica-identity
// index on `(id, workspace_id)`). The tag carries them as a union, so the
// two selectors below ask "is this label among them", never "is this label
// exactly them".
type UniqueGroupOf<Model, Key extends keyof Model> =
  NonNullable<Model[Key]> extends UniqueTag<infer Group> ? Group : never;

// Columns carrying the '' label: each is its own single-column unique.
/** @internal */
export type SingleUniqueKey<Model> = {
  [Key in UniqueKey<Model>]: '' extends UniqueGroupOf<Model, Key> ? Key
    : never;
}[UniqueKey<Model>];

// The distinct non-'' labels — one compound constraint each.
/** @internal */
export type UniqueGroup<Model> = Exclude<
  { [Key in UniqueKey<Model>]: UniqueGroupOf<Model, Key> }[UniqueKey<Model>],
  ''
>;

/** @internal */
export type UniqueGroupKeys<Model, Group extends string> = {
  [Key in UniqueKey<Model>]: Group extends UniqueGroupOf<Model, Key> ? Key
    : never;
}[UniqueKey<Model>];

// ---- i18n derivation (specs/i18n.md) ----
// Translated columns are declared on the parent as ordinary columns; the
// shadow `${Table}I18n` table type is derived from them, so the two cannot
// drift. Value-shaping tags (Numeric, Json, Nullable) transfer; table-semantic
// tags don't — their meaning doesn't survive the move to the shadow table.

type UntranslatableTag =
  | PKeyTag
  | FKeyTag
  | AutoTag
  | UniqueTag
  | PartitionKeyTag
  | CustomTag
  // Computed and derived columns aren't value columns — nothing to translate
  // (specs/custom-columns.md, specs/full-text-search.md).
  | CustomSqlTag
  | TsVectorTag
  | DeletedAtTag
  | TenantTag
  | UpdatedAtTag
  | VersionTag
  | GeneratedTag;

// `NonNullable` rescue as usual (nullable translated columns stay legal).
/** @internal */
export type TranslatableKey<Model> = {
  [Key in ScalarKey<Model>]: NonNullable<Model[Key]> extends UntranslatableTag
    ? never
    : Key;
}[ScalarKey<Model>];

type IsSingleKey<K> = [K] extends [never] ? false
  : [K] extends [UnionToIntersection<K>] ? true
  : false;

// The derived shadow-table type, PK'd on (FK, lang). `lang` and the parent FK
// document the runtime convention (`${Table}I18n`, `${camel(Table)}Id`); only
// `Keys` feeds the type machinery. Compound-PK parents have no FK convention
// yet — the helper collapses to `never` rather than derive a broken FK.
export type I18nTable<
  Model,
  Keys extends TranslatableKey<Model>,
  FK extends string = 'parentId',
> = IsSingleKey<PKeyKey<Model>> extends false ? never
  :
    & { lang: PKey<string> }
    & { [K in FK]: PKey<FKey<Unwrap<Model[PKeyKey<Model>]>>> }
    & Pick<Model, Keys>;

export type Unwrap<Wrapped, Till = never> = [Wrapped] extends [Till] ? Wrapped
  : Wrapped extends infer _Wrapped | null
  // A codec column reads as its carrier (B358), whatever it is stored as —
  // before the document-null branch, since a Json column can be a codec's.
    ? _Wrapped extends CodecTag<string, infer C> ? C
      // A LazyBytes column reads as its handle (specs/lazy-bytes.md).
    : _Wrapped extends LazyBytesTag ? BytesHandle
      // A Json shape's document `null` (B360): read as `null`.
    : _Wrapped extends JsonNullTag ? null
    : _Wrapped extends BelongsToTag<infer Ref> ? Ref
    : _Wrapped extends HasOneTag<infer Ref> ? Ref
    : _Wrapped extends HasManyTag<infer Ref> ? Ref[]
    : _Wrapped extends HasOneThroughTag<infer Ref> ? Ref
    : _Wrapped extends HasManyThroughTag<infer Ref> ? Ref[]
      // UniqueTag is parameterized, so the `infer U & Tag` catch-all below
      // cannot strip it — an intersection member only matches a pattern member
      // that is *identical* to it, and `UniqueTag<'group'>` never equals the
      // bare `UniqueTag` constituent (probed; specs/unique.md). Infer the group
      // first, then strip with the exact tag. Must sit before the catch-all so
      // the catch-all never matches with no progress.
    : _Wrapped extends UniqueTag<infer G>
      ? _Wrapped extends infer U & UniqueTag<G> ? Unwrap<U, Till> : _Wrapped
      // GeometryTag/GeographyTag are parameterized like UniqueTag — same
      // maneuver (specs/postgis.md). Stripping leaves the GeoJSON shape plus
      // the optional srid property.
    : _Wrapped extends GeometryTag<infer S, infer R>
      ? _Wrapped extends infer U & GeometryTag<S, R> ? Unwrap<U, Till>
      : _Wrapped
    : _Wrapped extends GeographyTag<infer S, infer R>
      ? _Wrapped extends infer U & GeographyTag<S, R> ? Unwrap<U, Till>
      : _Wrapped
      // RangeTag is parameterized — same maneuver (specs/ranges.md). Stripping
      // leaves the RangeValue carrier.
    : _Wrapped extends RangeTag<infer F>
      ? _Wrapped extends infer U & RangeTag<F> ? Unwrap<U, Till> : _Wrapped
      // TsVector's carrier IS the tag (specs/full-text-search.md) — there is
      // nothing to strip, so this is a hard stop. Without it the `infer U &
      // Tag` catch-all matches the bare (non-intersection) tag with U = the
      // whole type and recurses forever: intersection inference only demands
      // an identical member when the source is itself an intersection.
    : _Wrapped extends TsVectorTag<PropertyKey> ? _Wrapped
      // The custom tags are parameterized too (specs/custom-columns.md) —
      // the UniqueTag maneuver again. Stripping recovers the value carrier.
    : _Wrapped extends CustomTag<infer A>
      ? _Wrapped extends infer U & CustomTag<A> ? Unwrap<U, Till> : _Wrapped
    : _Wrapped extends CustomSqlTag<infer A>
      ? _Wrapped extends infer U & CustomSqlTag<A> ? Unwrap<U, Till>
      : _Wrapped
      // Extensible scalars (specs/extensible-scalars.md). Opaque's carrier
      // is the tag's phantom, not an intersection member — a hard stop like
      // TsVector, resolving the phantom (text by default). Vector is
      // parameterized like UniqueTag: strip to the number[] carrier.
    : _Wrapped extends OpaqueTag<string, infer C> ? OpaqueCarrier<C>
    : _Wrapped extends VectorTag<infer D>
      ? _Wrapped extends infer U & VectorTag<D> ? Unwrap<U, Till> : _Wrapped
    : _Wrapped extends infer U & Tag ? Unwrap<U, Till>
      // A list's elements unwrap one by one (B368): an enum list's labels are
      // a union of tagged members, which no single `infer X & Tag` matches.
    : _Wrapped extends Array<infer U> ? Unwrap<U, Till>[]
    : _Wrapped extends infer X & Tag ? Unwrap<X, Till>
    : Wrapped
  : Wrapped;

/** A Json column's document shape, with any tag members intersected onto it
 * stripped. `Unwrap<T, Json<JsonPure>>` stops at the Json tag and so hands
 * the operators whatever else the column carries — `Hidden<Json<Shape>>`
 * would offer `__hidden` as a JSON key (specs/hidden-columns.md). The
 * @internal
 * document is the shape alone. */
export type JsonShape<Shape extends JsonPure> = Unwrap<Shape> extends
  infer Stripped extends JsonPure ? Stripped
  : Shape;

/** A Json column's whole document in a write payload. A top-level `patch`
 * key is the update op form at run time (`Json<T>` refuses a shape that
 * declares one), so an open object — a string index: `JsonPure`'s own, a
 * `Record` — cannot take it either: `{ patch: [...] }` on a `Json<JsonPure>`
 * column was a whole document to the types and an op to the runtime (B364).
 * @internal */
export type JsonDocument<Shape> = Shape extends unknown
  ? string extends keyof Shape ? Shape & { patch?: never } : Shape
  : never;

/** A column's value in a write payload: `Unwrap`'s, but a Json shape's
 * document `null` is the `JsonNull` sentinel (B360) — a bare `null` writes
 * SQL NULL, which only a `Nullable` column takes — and its document is a
 * `JsonDocument`.
 * @internal */
export type WriteValue<T> = T extends CodecTag ? Unwrap<T>
  : T extends LazyBytesTag ? LazyBytesWrite
  : T extends JsonNullTag ? typeof JsonNull
  : T extends JsonTag ? JsonDocument<Unwrap<T>>
  : Unwrap<T>;

/** `UnwrapModel` for a payload's scalar part (`WriteValue` per key).
 * @internal */
export type WriteModel<Model> = {
  [Key in keyof Model]: WriteValue<Model[Key]>;
};

export type UnwrapModel<Model, Nested = false> = {
  [Key in keyof Model]: Key extends ScalarKey<Model> ? Unwrap<Model[Key]>
    : Nested extends false ? Model[Key]
    : Model[Key] extends (infer U & Tag)[]
      ? UnwrapModel<Omit<U, keyof UnionToIntersection<Tag>>, Nested>[]
    : Model[Key] extends infer T & Tag
      ? UnwrapModel<Omit<T, keyof UnionToIntersection<Tag>>, Nested>
    : Model[Key];
};

/** @internal */
export type ScalarPart<Model, OmitAuto = false> = Pick<
  Model,
  ScalarKey<Model, OmitAuto>
>;

/** @internal */
export type RelationPart<Model> = Pick<Model, RelationKey<Model>>;

/** @internal */
export type AutoPart<Model> = Pick<Model, AutoKey<Model>>;

/** @internal */
export type PKeyPart<Model> = Pick<Model, PKeyKey<Model>>;

/** @internal */
export type FKeyPart<Model> = Pick<Model, FKeyKey<Model>>;

/** @internal */
export type PartitionKeyPart<Model> = Pick<Model, PartitionKeyKey<Model>>;

// The seam where view-branded models enter the query machinery: brand keys are
// ordinary properties and would otherwise show up in Select/Where/Result.
/** @internal */
export type StripModelTags<Model> = Omit<
  Model,
  keyof ViewTag | keyof MaterializedTag
>;

/** The relation tags' discriminants alone — what KeyOfType asks before a
 * structural `extends Scalar`, without referring to the tags' own generic
 * defaults (which are defined through the key selectors). */
type RelationBrand =
  | { __hasOne: true }
  | { __hasMany: true }
  | { __oneThrough: true }
  | { __manyThrough: true }
  | { __belongsTo: true };
