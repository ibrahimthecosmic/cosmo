// Query INPUT types: selection (select / include / omit), filtering (where),
// sorting (orderBy), and create / update payloads.
import type { Fragment, Sql } from 'postgres';
import type { UnionToIntersection } from 'utility-types';
import type {
  AutoPart,
  BelongsToTag,
  BytesTag,
  CodecKey,
  CodecTag,
  CustomKey,
  CustomSqlKey,
  CustomSqlTag,
  CustomTag,
  Decimal,
  DecimalTag,
  DeletedAtKey,
  EnumTag,
  FKeyKey,
  FKeyPart,
  GeneratedKey,
  GeographyTag,
  GeometryTag,
  GeoSubtype,
  HasManyTag,
  HasManyThroughTag,
  HasOne,
  HasOneThroughTag,
  IntervalTag,
  Json,
  JsonPure,
  JsonShape,
  JsonTag,
  KeyOfType,
  LazyBytesTag,
  NullableKey,
  Numeric,
  NumericPure,
  OpaqueTag,
  PartitionKeyKey,
  PGScalar,
  PKeyKey,
  RangeTag,
  Refused,
  RelationKey,
  RelationPart,
  Scalar,
  ScalarKey,
  ScalarList,
  ScalarListTag,
  ScalarPart,
  SingleUniqueKey,
  TenantKey,
  TimeTag,
  TsVectorKey,
  TsVectorTag,
  UniqueGroup,
  UniqueGroupKeys,
  UnorderablePgType,
  Unwrap,
  UnwrapModel,
  UpdatedAtKey,
  UuidTag,
  VectorTag,
  VersionKey,
  WriteModel,
} from './core.ts';
import type {
  BooleanOperators,
  BytesOperators,
  DateOperators,
  DecimalOperators,
  EnumOperators,
  GeoArg,
  GeographyOperators,
  GeometryOperators,
  IntervalOperators,
  JsonOperators,
  JsonUpdate,
  NoRefs,
  NumberOperators,
  OpaqueOperators,
  RangeFilterElement,
  RangeOperators,
  RefKit,
  ScalarListOperators,
  ScalarListUpdate,
  StringOperators,
  TimeOperators,
  TsVectorOperators,
  UuidOperators,
  VectorMetric,
  VectorOperators,
} from './operators.ts';
import type { OffsetFindManyQuery } from './query.ts';
import type { JsonNull } from '../client/json-null.ts';

// AND/OR are single-or-array, matching the field-level operator closers
// (audit B-7 — the array-only spelling was the odd one out).
// Raw SQL inside a typed query (specs/raw-sql.md). A fragment BUILDER rather
// than a fragment: table aliases are the compiler's and translated props live
// on a lateral, so only the compiler can hand out a correct column reference.
// `col` offers the model's real columns — Custom has no SQL, CustomSql needs
// its args (spell it as a typed key instead). `col` returns the driver's
// Fragment so it interpolates into the tag, and the builder returns one too:
// a forgotten tag returned a string, bound as a single value (B161).
/** @internal */
export type RawColumnProp<Model> = Exclude<
  ScalarKey<Model>,
  CustomKey<Model> | CustomSqlKey<Model>
>;
/** @internal */
export type RawColumnRef<Model> = (prop: RawColumnProp<Model>) => Fragment;
/** @internal */
export type RawFragment<Model> = (
  col: RawColumnRef<Model>,
  sql: Sql,
) => Fragment;
/** @internal */
export type RawOrder<Model> = {
  expr: RawFragment<Model>;
  dir: SortDir;
  nulls?: 'first' | 'last';
  /** Model keys whose tables the expression reads beyond its own. */
  reads?: readonly string[];
};
/** A raw predicate: the builder alone, or with the models whose tables it
 * reads beyond its own (a subquery, an `exists`) — a live query or cached
 * read over it is then invalidated by their writes too (specs/raw-sql.md
 * "Reading other tables"). Model keys are checked when the query compiles:
 * @internal
 * `Where<Model>` does not see the registry. */
export type RawPredicate<Model> =
  | RawFragment<Model>
  | { expr: RawFragment<Model>; reads: readonly string[] };

/** @internal */
export type LogicalOperator<
  Model,
  S extends RefScope = TopScope<Model>,
> = {
  AND?: WhereIn<Model, S>[] | WhereIn<Model, S>;
  OR?: WhereIn<Model, S>[] | WhereIn<Model, S>;
  NOT?: WhereIn<Model, S>;
  /** Raw predicate(s), ANDed with the rest (specs/raw-sql.md). */
  $sql?: RawPredicate<Model> | RawPredicate<Model>[];
};

// Filtering by a relation's count (specs/aggregates.md): a number is
// "exactly n"; the operator form takes the number operators, an inner
// `where` so only matching related rows count, and the counted relation's
// soft-delete flags. A count is never null and needs no nested logic — the
// parent filter's AND/OR/NOT do that — so those keys are omitted. `S` is the
// counted rows' scope: the owner row is their `$outer`.
// `O` is the owner row's scope: the count's operands are references there,
// and the shorthand takes one beside a number (specs/column-refs.md
// "Aggregates and counts").
/** @internal */
export type RelationCountFilter<
  Model,
  S extends RefScope = TopScope<Model>,
  O extends RefScope = never,
> =
  | number
  | Kit<O, 'numeric'>['eq']
  | (
    & Omit<
      NumberOperators<number, Kit<O, 'numeric'>>,
      'isNull' | 'AND' | 'OR' | 'NOT'
    >
    & { where?: WhereIn<Model, S> }
    & DeletedFilter<Model>
  );

// `S` is the related rows' scope (specs/column-refs.md "Which row"), `O` the
// owner row's.
/** @internal */
export type ArrayRelationOperator<
  Model,
  S extends RefScope = TopScope<Model>,
  O extends RefScope = never,
> = {
  some?: WhereIn<Model, S>;
  none?: WhereIn<Model, S>;
  every?: WhereIn<Model, S>;
  _count?: RelationCountFilter<Model, S, O>;
  _avg?: RelationAggNumeric<Model, S, O>;
  _sum?: RelationAggNumeric<Model, S, O>;
  _min?: RelationAggMinMax<Model, S, O>;
  _max?: RelationAggMinMax<Model, S, O>;
};

// Relation aggregates (specs/relation-aggregates.md): `_avg` / `_sum` /
// `_min` / `_max` of one related column, compared through that column's
// operator object — minus its nested logic, plus the `where` and soft-delete
// flags that pick the aggregated rows, as `_count`'s. Operands are the owner
// row's references (`O`); the inner `where` sees the related rows (`S`).
type RelationAggRows<Model, S extends RefScope> =
  & { where?: WhereIn<Model, S> }
  & DeletedFilter<Model>;

// Distributes over a column condition: the operator object takes the rows
// clause; a shorthand value (a primitive, a `Date`) and a reference (a
// `$ref`-keyed arm) stay as they are.
type RelationAggOps<T, Model, S extends RefScope> = T extends Date ? T
  : T extends object ? '$ref' extends keyof T ? T
    : Omit<T, 'AND' | 'OR' | 'NOT'> & RelationAggRows<Model, S>
  : T;

type RelationAggKey<Model> = Exclude<
  keyof Model,
  CustomKey<Model> | CustomSqlKey<Model>
>;

type RelationAggNumeric<Model, S extends RefScope, O extends RefScope> =
  & {
    [K in KeyOfType<Model, Numeric> & RelationAggKey<Model>]?: RelationAggOps<
      | NumberOperators<number, Kit<O, 'numeric'>>
      | number
      | Kit<O, 'numeric'>['eq'],
      Model,
      S
    >;
  }
  & {
    [K in KeyOfType<Model, Decimal> & RelationAggKey<Model>]?: RelationAggOps<
      | DecimalOperators<Kit<O, 'numeric'>>
      | string
      | number
      | Kit<O, 'numeric'>['eq'],
      Model,
      S
    >;
  };

type RelationAggMinMax<Model, S extends RefScope, O extends RefScope> = {
  [K in MinMaxKey<Model> & RelationAggKey<Model>]?: RelationAggOps<
    WhereCondition<Model, O>[K],
    Model,
    S
  >;
};

// ---------------------- Selection -------------------------

// Relation `_count` (specs/aggregates.md): a pseudo-field in select/include
// counting list relations (to-one is a null check, not a count), each
// countable outright or through a filter. `true` counts every list relation.
// The filtered entry carries the counted relation's DeletedFilter
// (specs/soft-delete.md): live rows by default, flags to count the rest.
/** @internal */
export type CountSelect<Model, _RelPart = RelationPart<Model>> = {
  [
    Key in keyof _RelPart as _RelPart[Key] extends Array<unknown> ? Key : never
  ]?: _RelPart[Key] extends Array<infer Ref> ?
      | true
      | ({ where: WhereIn<Ref, EmbedScope<Ref, Model>> } & DeletedFilter<Ref>)
    : never;
};

/** @internal */
export type CountArg<Model> = true | { select: CountSelect<Model> };

// Relation aggregates in the projection (specs/relation-aggregates.md
// "Projection"): `_avg` / `_sum` / `_min` / `_max` of a list relation's
// columns, over the column sets the relation filter takes. Each column is
// `true` or a rows clause — the `_count` select's filtered entry, per
// column as in the filter's operator object.
type AggProjectionRows<Ref, Model> =
  | true
  | ({ where?: WhereIn<Ref, EmbedScope<Ref, Model>> } & DeletedFilter<Ref>);

type AggProjectionKey<Ref, Block> = Block extends '_avg' | '_sum'
  ? KeyOfType<Ref, Numeric | Decimal>
  : MinMaxKey<Ref>;

/** @internal */
export type AggSelect<Model, Block, _RelPart = RelationPart<Model>> = {
  [
    Key in keyof _RelPart as _RelPart[Key] extends Array<unknown> ? Key : never
  ]?: _RelPart[Key] extends Array<infer Ref> ? {
      [K in AggProjectionKey<Ref, Block> & RelationAggKey<Ref>]?:
        AggProjectionRows<Ref, Model>;
    }
    : never;
};

/** @internal */
export type AggArg<Model, Block> = { select: AggSelect<Model, Block> };

/** The pseudo-fields `select` and `include` share: the relation `_count`
 * and the four relation aggregates. */
type ProjectionAggregates<Model> = {
  _count?: CountArg<Model>;
  _avg?: AggArg<Model, '_avg'>;
  _sum?: AggArg<Model, '_sum'>;
  _min?: AggArg<Model, '_min'>;
  _max?: AggArg<Model, '_max'>;
};

// To-many nested reads inherit `withDeleted`/`onlyDeleted` through the
// embedded OffsetFindManyQuery; the to-one branches intersect DeletedFilter
// directly (specs/soft-delete.md).

// The to-many embed. Offset-only: cursors live on top-level findMany
// (specs/pagination.md). `subscribe` is top-level-only too — the embed
// inherits FindOneQuery's knob but nothing consumes it nested, so it's
// tombstoned (rejected, not ignored).
// Its `where` names the parent row as `$outer` (specs/column-refs.md).
type NestedManyRead<Ref, Parent> =
  & SelectOmitInclude<Ref>
  & OffsetFindManyQuery<Ref, string, false, EmbedScope<Ref, Parent>>
  & { subscribe?: never };

export type Select<Model> =
  & {
    // TsVector columns are filter/order-only (specs/full-text-search.md):
    // never-blocked here, excluded from the default row in DefaultResult.
    // Custom columns (specs/custom-columns.md) are opt-in: argless ones
    // select with `true`, args-bearing ones take their args here — `true`
    // alone is rejected, so a required parameter can't be skipped.
    // `NonNullable` rescues nullable custom columns as usual.
    // `boolean` picks conditionally (B342): `false` leaves the key out, and
    // a key whose value may be `false` or absent is optional in the row.
    [Key in keyof Model]?: Model[Key] extends TsVectorTag ? never
      : NonNullable<Model[Key]> extends CustomTag<infer A>
        ? ([A] extends [never] ? boolean : { args: A })
      : NonNullable<Model[Key]> extends CustomSqlTag<infer A>
        ? ([A] extends [never] ? boolean : { args: A })
      : Model[Key] extends Scalar ? boolean
      : Model[Key] extends Array<infer T> ? NestedManyRead<T, Model> | boolean
      : NonNullable<Unwrap<Model[Key]>> extends infer Ref
        ? (SelectOmitInclude<Ref> & DeletedFilter<Ref>) | boolean
      : never;
  }
  & ProjectionAggregates<Model>;

// Mapped over `RelationKey` directly (no `Part = RelationPart<Model>`
// indirection like the sibling types): the extra defaulted parameter kept
// WebStorm from enumerating the relation keys in completions, offering only
// the pseudo-field half of the intersection (`_count`, `_avg`, …).
export type Include<Model> =
  & {
    [Key in RelationKey<Model>]?: Model[Key] extends Array<infer T>
      ? NestedManyRead<T, Model> | boolean
      : NonNullable<Unwrap<Model[Key]>> extends infer Ref
        ? (SelectOmitInclude<Ref> & DeletedFilter<Ref>) | boolean
      : never;
  }
  & ProjectionAggregates<Model>;

// TsVector and custom keys are excluded (specs/full-text-search.md,
// specs/custom-columns.md): neither is ever in a default result, so
// `omit`-ing one (or picking it in the aggregate blocks) would be a dead
// knob — rejected, per house policy, not ignored.
/** @internal */
export type SelectScalarFields<Model, Type = Scalar, Value = true> = Partial<
  Record<
    Exclude<
      KeyOfType<Model, Type>,
      TsVectorKey<Model> | CustomKey<Model> | CustomSqlKey<Model>
    >,
    Value
  >
>;

/** What `omit` takes: a flag per default-row column — `true` leaves it
 * out, `false` keeps it, and `boolean` makes it optional in the row (B342).
 * @internal */
export type OmitFields<Model> = SelectScalarFields<Model, Scalar, boolean>;

/** The argless CustomSql columns carrying `Type` (B349): an aggregate
 * picker takes them beside real columns — `_avg` / `_sum` over a number or
 * bigint carrier, `_min` / `_max` over those and a string or Date one — and
 * the result is typed like a real column of the carrier. An args-bearing
 * expression has nowhere to take its args here, as in a `by`. Relation
 * aggregates still refuse them (specs/relation-aggregates.md § Deferred).
 * @internal */
export type AggCustomSqlKey<Model, Type> =
  & Extract<
    KeyOfType<Model, CustomSqlTag<never>>,
    KeyOfType<Model, Type>
  >
  & keyof Model;

/** The `_avg` / `_sum` pickers: numeric and decimal columns, and the
 * numeric argless CustomSql columns (B349).
 * @internal */
export type AggNumericFields<Model, Value = true> =
  & Omit<
    SelectScalarFields<Model, Numeric | Decimal, Value>,
    CodecKey<Model>
  >
  & Partial<Record<AggCustomSqlKey<Model, NumericPure>, Value>>;

// The `_min`/`_max` key set (the scalars.md deferral, closed with audit B-7):
// every comparable scalar except UUID — Postgres defines min/max for interval
// and time but has no min(uuid)/max(uuid) — and Json, which `KeyOfType`'s
// `| undefined` rescue let in through the `string` member of its value union
// (no min(json)/min(jsonb) either; B135).
/** @internal */
export type MinMaxFields<Model, Value = true> =
  & Omit<
    SelectScalarFields<Model, Numeric | string | Date, Value>,
    KeyOfType<Model, UuidTag | JsonTag | CodecTag>
  >
  & Partial<
    Record<AggCustomSqlKey<Model, NumericPure | string | Date>, Value>
  >;

// `select` is mutually exclusive with `include`/`omit` (as in Prisma):
// either pick fields explicitly with `select`, or take the default selection and
// adjust it with `include` (relations) and/or `omit` (scalars) — never both.
// These three stay `never`-blocked, unlike the reasoned refusals elsewhere
// (B174): the checker picks the member to report against by the `undefined`
// they leave, and a reason in their place made five other messages worse —
// a misspelled include key was reported against the select branch too.
/** @internal */
export type SelectOmitInclude<Model> =
  | { select?: Select<Model>; include?: never; omit?: never }
  | {
    select?: never;
    include?: Include<Model>;
    omit?: OmitFields<Model>;
  };

// ---------------------- Column references (specs/column-refs.md) ----------

// A reference names a column by a dotted path — `'publishedAt'`,
// `'Post.publishedAt'` — and is legal where the operator takes the class the
// path ends on. Every union below is computed per (model, class) pair and
// cached by the checker, so a model pays once per class its filters use.

/** An Opaque column's type without `format_type`'s typmod, so `bit(8)` and
 * `bit(4)` are one class, as they are at runtime. */
type BaseType<PgType extends string> = PgType extends
  `${infer Head}(${string})${infer Tail}` ? `${Head}${Tail}`
  : PgType;

/** The class a column compares in (specs/column-refs.md "Classes"): two
 * columns meet when their classes are equal. `never` for what a reference
 * never names — Json, TsVector, Custom, CustomSql. Read off the family tags
 * directly: WhereCondition's `Unwrap` chain costs thousands of
 * instantiations per column type, and a path union classes every column it
 * @internal
 * reaches. Distributes, so an enum's class is one member per label. */
export type RefClass<T> = RefClassOf<NonNullable<T>>;

/** An enum's class: one member per label, which only `Unwrap` recovers.
 * The bare tag is refused first: it is what the checker substitutes when it
 * computes the constraint of RefClassOf's branch, and `Unwrap` makes no
 * progress on a bare tag. */
type EnumClass<T> = [EnumTag] extends [T] ? never
  : Unwrap<T> extends infer Label extends string ? `enum:${Label}`
  : never;

/** What a `ScalarList` holds (core.ts, B368). */
type ListElement = JsonPure | Date | Uint8Array;

/** A list element's class (B368: the tagged string families first — fully
 * unwrapped they are bare strings). A JSON element has none. */
type ElementClass<E> = E extends UuidTag ? 'uuid'
  : E extends EnumTag ? EnumClass<E>
  : E extends DecimalTag ? 'numeric'
  : E extends IntervalTag ? 'interval'
  : E extends TimeTag ? 'time'
  : E extends BytesTag ? 'bytes'
  : E extends Date ? 'date'
  : E extends string ? 'string'
  : E extends boolean ? 'boolean'
  : E extends NumericPure ? 'numeric'
  : never;

type RefClassOf<T> = T extends
  CustomTag | CustomSqlTag | JsonTag | TsVectorTag | CodecTag | LazyBytesTag
  ? never
  : T extends ScalarListTag
    ? T extends readonly (infer Element)[] ? `list:${ElementClass<Element>}`
    : never
  : T extends UuidTag ? 'uuid'
  : T extends DecimalTag ? 'numeric'
  : T extends BytesTag ? 'bytes'
  : T extends IntervalTag ? 'interval'
  : T extends TimeTag ? 'time'
  : T extends EnumTag ? EnumClass<T>
  : T extends GeometryTag<GeoSubtype, infer Srid> ? `geometry:${Srid}`
  : T extends GeographyTag<GeoSubtype, infer Srid> ? `geography:${Srid}`
  : T extends RangeTag<infer Flavor> ? `range:${Flavor}`
  : T extends OpaqueTag<infer PgType> ? `opaque:${BaseType<PgType>}`
  : T extends VectorTag<infer Dims> ? `vector:${Dims}`
  : T extends string ? 'string'
  : T extends boolean ? 'boolean'
  : T extends NumericPure ? 'numeric'
  : T extends Date ? 'date'
  : never;

// Members are sorted without `RelationKey` / `ScalarKey`: their `Scalar`
// test compares every member with object types, and a to-many relation on a
// client model is an array intersection whose every method TypeScript then
// builds — per relation, for a hub's hundreds, on a path that merely passes
// through it (bench/types.ts). Array-ness is decided first, by element type
// against primitives only; the rest by the to-one tags' marker properties.
type ToOneMarker =
  | { __belongsTo: true }
  | { __hasOne: true }
  | { __oneThrough: true };

/** The keys of `Model` that are not relations. A list column's elements are
 * primitives; a to-many relation's are rows. */
type ColumnKey<Model> = {
  [K in keyof Model]-?: NonNullable<Model[K]> extends readonly unknown[]
    ? NonNullable<Model[K]> extends
      readonly (PGScalar | Date | Uint8Array | null)[] ? K
    : never
    : NonNullable<Model[K]> extends ToOneMarker ? never
    : K;
}[keyof Model];

/** The columns of `Model` whose class is exactly `C` — both ways, so an
 * enum whose labels are a subset of another's does not pass for it. A
 * vector class is the exception: an undeclared vector (`vector:${number}`)
 * meets every vector, its dimensions left to pgvector at execution. */
type RefColumn<Model, C> = [C] extends [`vector:${number}`]
  ? VectorColumn<Model, C>
  : {
    [K in ColumnKey<Model>]: RefClass<Model[K & keyof Model]> extends
      infer Class ? [Class] extends [never] ? never
      : [Class] extends [C] ? [C] extends [Class] ? K : never
      : never
      : never;
  }[ColumnKey<Model>];

/** The vector columns meeting a vector of class `C`: its own dimensions,
 * or either side undeclared — one class within the other. */
type VectorColumn<Model, C> = {
  [K in ColumnKey<Model>]: RefClass<Model[K & keyof Model]> extends infer Class
    ? [Class] extends [never] ? never
    : [Class] extends [`vector:${number}`]
      ? [Class] extends [C] ? K : [C] extends [Class] ? K : never
    : never
    : never;
}[ColumnKey<Model>];

/** The relations a path steps through, each to its target: to-one and
 * monomorphic — a list has no single value, and a polymorphic target
 * depends on the row. The target comes off the tag's own `Ref` member. */
type RefHops<Model> = {
  [K in keyof Model]-?: NonNullable<Model[K]> extends readonly unknown[] ? never
    : NonNullable<Model[K]> extends { __belongsToRef: infer Target }
      ? NonNullable<Model[K]> extends BelongsToTag<
        unknown,
        unknown,
        unknown,
        unknown,
        unknown,
        unknown,
        infer DiscMap
      > ? [DiscMap] extends [never] ? NonNullable<Target> : never
      : never
    : NonNullable<Model[K]> extends { __hasOneRef: infer Target }
      ? NonNullable<Target>
    : NonNullable<Model[K]> extends { __oneThroughRef: infer Target }
      ? NonNullable<Target>
    : never;
};

/** Dotted paths from `Model` to a column of class `C`, through at most two
 * to-one hops (the runtime takes any depth; the cap keeps the union's growth,
 * @internal
 * fan-out to the power of the depth, off the checker). */
export type RefPath<Model, C, Depth extends 0[] = []> =
  | RefColumn<Model, C>
  | (Depth['length'] extends 2 ? never
    : RefHops<Model> extends infer Hops ? {
        [K in keyof Hops & string]: [Hops[K]] extends [never] ? never
          : `${K}.${RefPath<Hops[K], C, [...Depth, 0]> & string}`;
      }[keyof Hops & string]
    : never);

/** The rows a reference may start from at one point of a `where` tree
 * (specs/column-refs.md "Which row"): `$ref` the row the condition is on,
 * `$outer` the row one level out, `$root` the row the tree filters at its
 * @internal
 * top — `never` where there is no such row. */
export type RefScope = { self: unknown; outer: unknown; root: unknown };
/** @internal */
export type TopScope<Model> = { self: Model; outer: never; root: never };

/** One level into a relation filter from `S`, whose row is `Model`: the
 * related row is `$ref`, `Model` is `$outer`, and the tree's top stays
 * `$root` — `Model` itself when `S` is that top. A position without
 * references (`S = never`) stays without them. */
type Into<S extends RefScope, Target, Model> = [S] extends [never] ? never
  : {
    self: Target;
    outer: Model;
    root: [S['root']] extends [never] ? Model : S['root'];
  };

/** An include's or a `_count` select's `where`: its rows are the top of
 * their own tree, their parent the row one level out. */
type EmbedScope<Target, Parent> = {
  self: Target;
  outer: Parent;
  root: never;
};

/** One key's arm of a reference: `never` without a row to start from or a
 * path reaching the class. The other two keys are blocked, so a reference
 * carries exactly one. */
type RefArm<Key extends RefKeyName, Model, C, Eq extends boolean> =
  [Model] extends [never] ? never
    : RefPath<Model, C> extends infer Path ? [Path] extends [never] ? never
      : Eq extends true ? RefEqOperand<Key, Path>
      : RefOperand<Key, Path>
    : never;
/** Named so that an error prints `RefOperand<"$ref", "id">`, not the
 * intersection spelled out at every column the message lists (B174). The
 * equality shorthand's operand is its own name for the same reason: an
 * intersection with `{ nullsEqual }` outside the alias spelled it out again. */
type RefOperand<Key extends RefKeyName, Path> =
  & { [K in Key]: Path }
  & { [K in Exclude<RefKeyName, Key>]?: never };
type RefEqOperand<Key extends RefKeyName, Path> =
  & { [K in Key]: Path }
  & { [K in Exclude<RefKeyName, Key>]?: never }
  & { nullsEqual?: boolean };
type RefKeyName = '$ref' | '$outer' | '$root';

/** A reference operand of class `C` in scope `S`; `never` when no path
 * @internal
 * reaches that class from any row, so the operand does not appear at all. */
export type ColumnRef<S extends RefScope, C, Eq extends boolean = false> =
  | RefArm<'$ref', S['self'], C, Eq>
  | RefArm<'$outer', S['outer'], C, Eq>
  | RefArm<'$root', S['root'], C, Eq>;

/** A grouped row's scope (`having`): no row of its own to hop from or
 * @internal
 * around it — `$ref` names a `by` column or an aggregate of its rows. */
export type GroupScope<Model, By> = {
  self: never;
  outer: never;
  root: never;
  group: { model: Model; by: By };
};

/** The `_min` / `_max` columns: every comparable scalar except UUID and
 * Json (MinMaxFields). */
type MinMaxKey<Model> = Exclude<
  KeyOfType<Model, Numeric | string | Date>,
  KeyOfType<Model, UuidTag | JsonTag | CodecTag>
>;

/** What `_avg` / `_sum` take (AggNumericFields), as a key set. */
type AggNumericKey<Model> =
  | Exclude<KeyOfType<Model, Numeric | Decimal>, CodecKey<Model>>
  | AggCustomSqlKey<Model, NumericPure>;

/** The aggregate paths of class `C`: counts, sums and averages are
 * numeric; `_min` / `_max` keep the column's class. */
type AggPath<Model, C> =
  | ([C] extends ['numeric'] ?
      | '_count._all'
      | `_count.${RawColumnProp<Model> & string}`
      | `_sum.${AggNumericKey<Model> & string}`
      | `_avg.${AggNumericKey<Model> & string}`
    : never)
  | `${'_min' | '_max'}.${
    & RefColumn<Pick<Model, MinMaxKey<Model>>, C>
    & string}`;

/** A `having` operand of class `C`: a `by` column or an aggregate path. */
type GroupRef<Model, By, C> =
  (By & RefColumn<Model, C>) | AggPath<Model, C> extends infer Path
    ? [Path] extends [never] ? never
    : { $ref: Path; $outer?: never; $root?: never }
    : never;

/** The operand kit of one column class (operators.ts#RefKit); `NoRefs` when
 * the position takes none (`S = never`) or the column has no class. The
 * equality shorthand takes `eq` beside the plain value. */
type Kit<S extends RefScope, C> = [S] extends [never] ? NoRefs
  : [C] extends [never] ? NoRefs
  : S extends { group: { model: infer M; by: infer By } } ? {
      value: GroupRef<M, By, C>;
      eq: GroupRef<M, By, C> & { nullsEqual?: boolean };
      list: GroupRef<M, By, `list:${C & string}`>;
    }
  : ColumnKit<S, C>;

/** Named for the error text, like `RefOperand`. */
type ColumnKit<S extends RefScope, C> = {
  value: ColumnRef<S, C>;
  eq: ColumnRef<S, C, true>;
  list: ColumnRef<S, `list:${C & string}`>;
};

// ---------------------- Filter -------------------------

// CustomSql filters (specs/custom-columns.md): the operator set derives from
// the column's plain value type — CustomSql carriers are unbranded on purpose
// (a computed expression has no column tags of its own). Args-bearing columns
// take their `args` beside the operators, and the args are required.
type CustomSqlOperators<V, S extends RefScope> = [V] extends [string]
  ? StringOperators<Kit<S, 'string'>, Kit<S, 'numeric'>>
  : [V] extends [number] ? NumberOperators<number, Kit<S, 'numeric'>>
  : [V] extends [bigint] ? NumberOperators<bigint, Kit<S, 'numeric'>>
  : [V] extends [boolean] ? BooleanOperators<Kit<S, 'boolean'>>
  : [V] extends [Date] ? DateOperators<Kit<S, 'date'>>
  : never;

// The plain-value shorthand (`year: 2012` for `{ eq: 2012 }`) a real column
// of the carrier takes (B341); an args-bearing expression has nowhere to put
// its args, so it keeps the operator object.
type CustomSqlPlain<V> = [V] extends [string] ? string
  : [V] extends [number] ? number
  : [V] extends [bigint] ? bigint
  : [V] extends [boolean] ? boolean
  : [V] extends [Date] ? Date | string
  : never;

type CustomSqlCondition<V, Args, S extends RefScope> = [Args] extends [never]
  ? CustomSqlOperators<V, S> | CustomSqlPlain<V>
  : CustomSqlOperators<V, S> & { args: Args };

// `S` is where references start from (specs/column-refs.md "Which row");
// `never` takes none — `having` and partition pruning read the conditions
// without them.
/** @internal */
export type WhereCondition<
  Model,
  S extends RefScope = TopScope<Model>,
> = {
  // The family is read off the column's tags directly, bracketed so an
  // Enum or a Geometry subtype union does not distribute (B199): the old
  // `Unwrap<T, Family> extends Family` per family stripped the column's tags
  // one by one, against a different `Till` each time, about fifteen times
  // per column — the bulk of what an editor pays per keystroke, which
  // resolves every key's type on a fresh checker. A family test is true
  // exactly when the column carries the family's tag, which is what the
  // stripping found; the branches that extract something (a list's
  // element, a Json shape, a geometry's SRID, a range's flavor, an opaque's
  // type) keep their extraction behind the test.
  [Key in keyof Model]?: Model[Key] extends infer T | null
    // The plain value, unwrapped once for every branch that needs it.
    ? Unwrap<T> extends infer U
      // A codec column (B358) filters by identity over its carrier, through
      // `serialize` — first, since the raw column under it may be any
      // family. Opaque's shorthand rule: primitive carriers only.
      ? [T] extends [CodecTag] ?
          | OpaqueOperators<U>
          | (U extends PGScalar ? U
            : never)
      : [T] extends [ScalarListTag]
        ? Unwrap<T, ScalarList<ListElement>> extends ScalarList<infer Type>
          ? ScalarListOperators<
            Unwrap<Type>,
            Kit<S, RefClass<T>>,
            Kit<S, 'numeric'>
          >
        : never
      : [T] extends [JsonTag]
        ? Unwrap<T, Json<JsonPure>> extends Json<infer Shape extends JsonPure>
          ? JsonOperators<JsonShape<Shape>>
        : never
        // The tag-check group — scalar families (specs/scalars.md) and Enum
        // (specs/enums.md). Must run before the plain-unwrap fallthrough: fully
        // unwrapped, these carriers are bare strings and would leak
        // StringOperators. Mutually exclusive tags, so order-free among
        // themselves. Plain-value shorthands follow the StringOperators | string
        // convention; Bytes deliberately has none (equality-by-content on a
        // binary blob is almost never a real query). A reference takes the
        // shorthand's place wherever a plain value does (specs/column-refs.md).
      : [T] extends [UuidTag]
        ? UuidOperators<Kit<S, 'uuid'>> | string | Kit<S, 'uuid'>['eq']
      : [T] extends [DecimalTag] ?
          | DecimalOperators<Kit<S, 'numeric'>>
          | string
          | number
          | Kit<S, 'numeric'>['eq']
        // Lazy bytes (specs/lazy-bytes.md): whether there is a value, nothing
        // about it — a comparison would read the whole of it. Before Bytes,
        // whose tag it carries too.
      : [T] extends [LazyBytesTag] ? { isNull?: boolean }
      : [T] extends [BytesTag] ? BytesOperators<Kit<S, 'bytes'>>
      : [T] extends [IntervalTag] ?
          | IntervalOperators<Kit<S, 'interval'>>
          | string
          | Kit<S, 'interval'>['eq']
      : [T] extends [TimeTag]
        ? TimeOperators<Kit<S, 'time'>> | string | Kit<S, 'time'>['eq']
        // PostGIS (specs/postgis.md): Till is the bare tag — a geo column is an
        // intersection carrying it, so Unwrap stops immediately and the SRID
        // infers off the concrete tag. Bracketed: a bare Geometry (subtype-
        // union) column must not distribute. No plain-value shorthand (the
        // Bytes stance): there is no single obvious predicate a naked GeoJSON
        // literal would mean.
      : [T] extends [GeometryTag]
        ? [Unwrap<T, GeometryTag>] extends [GeometryTag<GeoSubtype, infer Srid>]
          ? GeometryOperators<
            Srid,
            Kit<S, `geometry:${Srid}`>,
            Kit<S, 'numeric'>
          >
        : never
      : [T] extends [GeographyTag] ? [Unwrap<T, GeographyTag>] extends [
          GeographyTag<GeoSubtype, infer Srid>,
        ] ? GeographyOperators<
            Srid,
            Kit<S, `geography:${Srid}`>,
            Kit<S, 'numeric'>
          >
        : never
        // Ranges (specs/ranges.md): Till is the bare tag, the flavor infers off
        // the concrete tag and picks the filter-element convention. Bracketed —
        // the carrier is a union (bounds | empty) and must not distribute.
      : [T] extends [RangeTag]
        ? [Unwrap<T, RangeTag>] extends [RangeTag<infer Flavor>]
          ? RangeOperators<
            RangeFilterElement<Flavor>,
            Kit<S, `range:${Flavor}`>,
            Kit<S, Flavor extends 'int4' | 'int8' | 'num' ? 'numeric' : 'date'>
          >
        : never
        // Full-text search (specs/full-text-search.md): the carrier is the tag
        // itself. No shorthand — `{ query }` is the only spelling.
      : [T] extends [TsVectorTag] ? TsVectorOperators<Kit<S, 'string'>>
        // Extensible scalars (specs/extensible-scalars.md): Opaque filters by
        // identity over the declared carrier — the plain-value shorthand only
        // for primitive carriers, since an object literal would be read as the
        // operator object at runtime. Vector filters by distance only.
      : [T] extends [OpaqueTag]
        ? [Unwrap<T, OpaqueTag>] extends [OpaqueTag<infer PgType>]
          // A type Postgres has no `=` for (B374): `isNull` alone — the
          // identity ops take no value (`never`).
          ? [PgType] extends [UnorderablePgType | `${UnorderablePgType}[]`]
            ? OpaqueOperators<never>
          :
            | OpaqueOperators<U, Kit<S, `opaque:${BaseType<PgType>}`>>
            | (U extends PGScalar
              ? U | Kit<S, `opaque:${BaseType<PgType>}`>['eq']
              : never)
        : never
      : [T] extends [VectorTag]
        ? [Unwrap<T, VectorTag>] extends [VectorTag<infer Dims>]
          ? VectorOperators<Kit<S, `vector:${Dims}`>, Kit<S, 'numeric'>>
        : never
        // Custom columns (specs/custom-columns.md): app-resolver values are
        // computed after the query runs — no SQL to filter on — so the key is
        // never-blocked, before the plain unwrap can leak the carrier's
        // operators. CustomSql expressions do run in SQL: they filter through
        // the value type's operator set, args required beside the operators.
      : [T] extends [CustomTag] ? never
      : [T] extends [CustomSqlTag]
        ? [Unwrap<T, CustomSqlTag>] extends [CustomSqlTag<infer A>]
          ? CustomSqlCondition<U, A, S>
        : never
        // Bracketed on purpose: Enum<'a' | 'b'> is itself a union (the tag
        // intersection distributes over the members), so a naked extends splits
        // it and pins each `in:` element to a different single member. The value
        // type is the full unwrap — the plain member type; `& string`
        // re-satisfies the bound after the unconstrained Unwrap.
      : [T] extends [EnumTag] ?
          | EnumOperators<U & string, Kit<S, `enum:${U & string}`>>
          | (U & string)
          | Kit<S, `enum:${U & string}`>['eq']
        // `[U] extends [...]` keeps the original non-distributive comparison
        // semantics.
      : [U] extends [string] ?
          | StringOperators<Kit<S, 'string'>, Kit<S, 'numeric'>>
          | string
          | Kit<S, 'string'>['eq']
      : [U] extends [boolean] ?
          | BooleanOperators<Kit<S, 'boolean'>>
          | boolean
          | Kit<S, 'boolean'>['eq']
      : [U] extends [number] ?
          | NumberOperators<number, Kit<S, 'numeric'>>
          | number
          | Kit<S, 'numeric'>['eq']
      : [U] extends [bigint] ?
          | NumberOperators<bigint, Kit<S, 'numeric'>>
          | bigint
          | Kit<S, 'numeric'>['eq']
        // Bare `Numeric` unwraps to the full number | bigint union, failing
        // both width checks above — catch it before the relation fallthrough
        // (audit B-7).
      : [U] extends [NumericPure] ?
          | NumberOperators<NumericPure, Kit<S, 'numeric'>>
          | NumericPure
          | Kit<S, 'numeric'>['eq']
      : [U] extends [Date] ?
          | DateOperators<Kit<S, 'date'>>
          | Date
          | string
          | Kit<S, 'date'>['eq']
      : T extends Array<infer Type>
        ? ArrayRelationOperator<Type, Into<S, Type, Model>, S>
      : WhereIn<NonNullable<U>, Into<S, NonNullable<U>, Model>> | null
    : never
    : never;
};

// One unique selector as a plain, fully-required value object — its columns
// required and non-null (a NULL never identifies one row), every other key
// `never`-blocked because generic inference through the client skips
// excess-property freshness (same caveat as CreateQuery.skipDuplicates).
//
// On a tenant-scoped model (specs/tenant-scopes.md) the tenant key is
// optional in every branch: a scoped client supplies it, so `{ number }`
// selects through the compound `(workspace_id, number)`. One type for every
// client — `$unscoped` checks at runtime that a branch unique only with the
// tenant column names it.
type UniqueBranch<Model, Keys extends keyof Model> = [TenantKey<Model>] extends
  [never] ?
    & { [Key in Keys]-?: NonNullable<Unwrap<Model[Key]>> }
    & { [Key in Exclude<keyof Model, Keys>]?: NotInUniqueWhere }
  :
    & {
      [Key in Exclude<Keys, TenantKey<Model>>]-?: NonNullable<
        Unwrap<Model[Key]>
      >;
    }
    & { [Key in TenantKey<Model>]?: NonNullable<Unwrap<Model[Key]>> }
    & {
      [Key in Exclude<keyof Model, Keys | TenantKey<Model>>]?: NotInUniqueWhere;
    };

type NotInUniqueWhere = Refused<
  'not in this unique where: it names one unique selector (the primary key, a unique column or a whole unique group) and nothing else'
>;

// The primary-key branch of UniqueWhere on its own: the row identity a live
// delta names a departed row by (specs/subscriptions.md "Delta emissions").
// `never` for a model with no PKey — which is exactly when the runtime has no
// key to report, so the delta event disappears from that surface with it.
/** @internal */
export type PrimaryKeyWhere<Model> = [PKeyKey<Model>] extends [never] ? never
  : UniqueBranch<Model, PKeyKey<Model>>;

// Exactly one unique selector (specs/unique.md): the full PK, one
// single-column Unique, or all columns of one compound group. Deliberately
// narrower than Prisma's WhereUniqueInput (no operators, no extra filters,
// no mixing selectors): conditions belong in `where`. The anchor for cursor
// pagination, the `where` of the singular mutations, and relation `connect`.
// A model with no PKey and no Unique columns has no unique where at all —
// `never` here disables those surfaces, instead of letting `{}` pass as a
// "unique" anchor.
/** A cursor anchored on values, not on a row (B275, specs/pagination.md
 * "Value cursors"): the walk starts strictly after them, so a token an API
 * handed out survives its row being deleted. One value per key of the
 * walk's order — the caller's keys, then the primary key; the type holds
 * the primary key and each value's type, the runtime the exact key set. */
export type ValueCursor<Model, _ScalarPart = ScalarPart<Model>> = {
  after: CursorValues<Model, _ScalarPart> | CursorToken;
};

/** A value cursor's anchor spelled out: the primary key required, any
 * other scalar column optional, each typed as the column. */
export type CursorValues<Model, _ScalarPart = ScalarPart<Model>> =
  & { [Key in PKeyKey<Model>]-?: NonNullable<Unwrap<Model[Key]>> }
  & {
    [Key in Exclude<keyof _ScalarPart, PKeyKey<Model>>]?: Unwrap<
      _ScalarPart[Key]
    >;
  };

/** What `client.<model>.cursorOf(values)` returns (B424, specs/pagination.md
 * "Cursor tokens"): a value cursor's anchor as one opaque string that
 * survives JSON — a timestamp keeps its microseconds — for an API to hand
 * out and take back as `cursor: { after: token }`. A plain `string`, so a
 * token read from a request needs no cast; the runtime refuses one cosmo
 * did not make, or one made for another model. */
export type CursorToken = string;

export type UniqueWhere<Model> =
  | PrimaryKeyWhere<Model>
  | (SingleUniqueKey<Model> extends infer Key
    ? Key extends keyof Model ? UniqueBranch<Model, Key> : never
    : never)
  | (UniqueGroup<Model> extends infer Group
    ? Group extends string ? UniqueBranch<Model, UniqueGroupKeys<Model, Group>>
    : never
    : never);

export type Where<Model, Unique = false> = Unique extends false
  ? WhereIn<Model, TopScope<Model>>
  : UniqueWhere<Model>;

/** A `where` object at one point of its tree: `S` says which rows its
 * @internal
 * references start from (specs/column-refs.md "Which row"). */
export type WhereIn<Model, S extends RefScope> =
  & WhereCondition<Model, S>
  & LogicalOperator<Model, S>;

// ---------------------- Having (specs/aggregates.md) ----------------------

// SQL allows only grouped columns or aggregates in HAVING: plain conditions
// are restricted to the `by` columns (`By`); everything else filters through
// the aggregate blocks. `_min`/`_max` compare in the column's own type. A
// reference names a `by` column or an aggregate (`R`, the group's kit —
// specs/column-refs.md "Aggregates and counts").
type HavingNumericOps<Keys extends PropertyKey, R extends RefKit> = {
  [K in Keys]?: NumberOperators<number, R> | number | R['eq'];
};

// avg()/sum() over a Decimal column produce numeric — comparisons follow the
// Decimal filter convention (string | number, specs/scalars.md).
type HavingDecimalOps<Keys extends PropertyKey, R extends RefKit> = {
  [K in Keys]?: DecimalOperators<R> | string | number | R['eq'];
};

/** @internal */
export type Having<Model, By extends keyof Model = never> =
  & Pick<
    WhereCondition<Model, GroupScope<Model, By>>,
    By & keyof WhereCondition<Model, GroupScope<Model, By>>
  >
  // Non-`by` scalar columns are never-blocked, not just omitted: generic
  // inference through the client skips excess-property freshness (the
  // established caveat), so omission alone would let them through.
  & { [K in Exclude<ScalarKey<Model>, By>]?: never }
  & HavingBlocks<Model, By, Kit<GroupScope<Model, By>, 'numeric'>>;

// A count is never NULL: no `isNull`, which could only compile a constant
// (B393).
interface CountOperators<R extends RefKit> {
  eq?: number | R['eq'];
  neq?: number | R['eq'];
  in?: number[] | R['list'];
  notIn?: number[] | R['list'];
  lt?: number | R['value'];
  lte?: number | R['value'];
  gt?: number | R['value'];
  gte?: number | R['value'];
  NOT?: Omit<CountOperators<R>, 'NOT'>;
  AND?: CountOperators<R>[] | CountOperators<R>;
  OR?: CountOperators<R>[] | CountOperators<R>;
}

type HavingCountOps<Keys extends PropertyKey, R extends RefKit> = {
  [K in Keys]?: CountOperators<R> | number | R['eq'];
};

type HavingBlocks<Model, By extends keyof Model, R extends RefKit> = {
  _count?:
    & { _all?: CountOperators<R> | number | R['eq'] }
    & HavingCountOps<ScalarKey<Model>, R>;
  _avg?:
    & HavingNumericOps<
      KeyOfType<Model, Numeric> | AggCustomSqlKey<Model, NumericPure>,
      R
    >
    & HavingDecimalOps<KeyOfType<Model, Decimal>, R>;
  _sum?:
    & HavingNumericOps<
      KeyOfType<Model, Numeric> | AggCustomSqlKey<Model, NumericPure>,
      R
    >
    & HavingDecimalOps<KeyOfType<Model, Decimal>, R>;
  // UUID keys are excluded like the `_min`/`_max` pickers (MinMaxFields).
  _min?: {
    [K in MinMaxKey<Model> | AggCustomSqlKey<Model, NumericPure>]?:
      WhereCondition<Model, GroupScope<Model, By>>[K];
  };
  _max?: {
    [K in MinMaxKey<Model> | AggCustomSqlKey<Model, NumericPure>]?:
      WhereCondition<Model, GroupScope<Model, By>>[K];
  };
  AND?: Having<Model, By>[] | Having<Model, By>;
  OR?: Having<Model, By>[] | Having<Model, By>;
  NOT?: Having<Model, By>;
  /** Raw group predicate(s), ANDed with the rest (specs/raw-sql.md): what
   * the blocks cannot spell — `count(distinct …)`, an aggregate `filter`,
   * arithmetic. A plain column outside an aggregate must be a `by` column;
   * Postgres enforces it (42803). */
  $sql?: RawPredicate<Model> | RawPredicate<Model>[];
};

// ---------------------- Partition pruning (specs/partitions.md) ----------

// Under `pruned: true`, every partition-key column must appear at the top
// level of `where` (operators allowed — a range is the typical predicate).
// Against constants only: Postgres prunes from comparisons with values, and a
// column-to-column comparison prunes nothing (specs/column-refs.md).
/** @internal */
export type PrunedWhere<Model> = {
  [Key in PartitionKeyKey<Model>]-?: NonNullable<
    WhereCondition<Model, never>[Key]
  >;
};

// Intersected onto every where-bearing query type. On non-partitioned models
// the flag is `never`-blocked, so even `pruned: false` is rejected rather
// than silently no-oping on the wrong model.
/** @internal */
export type PartitionPruning<Model> = [PartitionKeyKey<Model>] extends [never]
  ? {
    pruned?: Refused<'pruned needs a partitioned model, and this one is not'>;
  }
  : { pruned?: false } | { pruned: true; where: PrunedWhere<Model> };

// ---------------------- Soft delete (specs/soft-delete.md) ----------------

// Reads (and updates/deletes) exclude soft-deleted rows by default; these
// mutually-exclusive flags override per query. Never-blocked on untagged
// models, following the `pruned` precedent.
/** @internal */
export type DeletedFilter<Model> = [DeletedAtKey<Model>] extends [never]
  ? { withDeleted?: NoSoftDelete; onlyDeleted?: NoSoftDelete }
  :
    | { withDeleted?: true; onlyDeleted?: DeletedExclusive }
    | { withDeleted?: DeletedExclusive; onlyDeleted?: true };

type NoSoftDelete = Refused<
  'withDeleted, onlyDeleted and force need a DeletedAt (soft-delete) column, and this model has none'
>;
type DeletedExclusive = Refused<'withDeleted and onlyDeleted are exclusive'>;

// `force: true` turns a (default-soft) delete into a hard DELETE on tagged
// models; untagged models hard-delete unconditionally and reject the flag.
/** @internal */
export type HardDelete<Model> = [DeletedAtKey<Model>] extends [never]
  ? { force?: NoSoftDelete }
  : { force?: true };

// ---------------------- Sort -------------------------

export type SortDir = 'asc' | 'desc';

/** @internal */
export type SortInput = {
  nulls?: 'first' | 'last';
  dir: SortDir;
};

// `S` is what a `distanceFrom` / `rank` operand's reference resolves against
// (specs/column-refs.md "Order operands"): the order key's own row, or — in a
// groupBy — the group (a `by` column or an aggregate).
/** @internal */
export type OrderByScalar<
  Model,
  _ScalarPart = ScalarPart<Model>,
  S extends RefScope = TopScope<Model>,
> = {
  [Key in keyof _ScalarPart]?: Unwrap<
    NonNullable<_ScalarPart[Key]>,
    ScalarList<ListElement>
  > extends ScalarList<ListElement> ? SortDir | SortInput
    // NonNullable rescue as in the geo/tsvector/custom branches below: a
    // Nullable Json column is `X | null` here, and the null member would
    // otherwise dodge the Till check and fall through to plain SortDir.
    : Unwrap<NonNullable<_ScalarPart[Key]>, Json<JsonPure>> extends
      Json<JsonPure> ? { path: `.${string}`; dir: SortDir | SortInput }
    // A codec column has no sort (B358): its stored form orders by an
    // encoding, which says nothing about the carrier.
    : [NonNullable<_ScalarPart[Key]>] extends [CodecTag] ? never
    // Lazy bytes have no sort (specs/lazy-bytes.md): it would read the value.
    : [NonNullable<_ScalarPart[Key]>] extends [LazyBytesTag] ? never
    // Geo columns order by distance ONLY (specs/postgis.md): plain asc/desc
    // on geometry compares bounding boxes — a trap that looks meaningful
    // and isn't, so it's typed away rather than documented around.
    // NonNullable is the UpdatePayload maneuver: a Nullable geo column is
    // `X | null` here, and the null member would otherwise dodge the
    // Till check and fall through to SortDir.
    : [Unwrap<NonNullable<_ScalarPart[Key]>, GeometryTag>] extends
      [GeometryTag<GeoSubtype, infer Srid>] ? {
        distanceFrom: GeoArg<Srid> | Kit<S, `geometry:${Srid}`>['value'];
        dir: SortDir;
      }
    : [Unwrap<NonNullable<_ScalarPart[Key]>, GeographyTag>] extends
      [GeographyTag<GeoSubtype, infer Srid>] ? {
        distanceFrom: GeoArg<Srid> | Kit<S, `geography:${Srid}`>['value'];
        dir: SortDir;
      }
    // TsVector columns order by rank ONLY (specs/full-text-search.md): the
    // orderBy carries its own query text (the distanceFrom template) —
    // ts_rank over the declared weights, websearch semantics. A plain
    // asc/desc on a tsvector is a lexicographic-serialization trap, typed
    // away like the geo bbox sort.
    : [Unwrap<NonNullable<_ScalarPart[Key]>, TsVectorTag>] extends [TsVectorTag]
      ? { rank: string | Kit<S, 'string'>['value']; dir: SortDir }
    // Vector columns order by distance ONLY (specs/extensible-scalars.md):
    // the geo stance — a plain sort on an embedding looks meaningful and
    // isn't. Opaque columns fall through to the plain sort (Postgres orders
    // them by their own type's ordering).
    : [Unwrap<NonNullable<_ScalarPart[Key]>, VectorTag>] extends
      [VectorTag<infer Dims>] ? {
        distanceFrom: number[] | Kit<S, `vector:${Dims}`>['value'];
        dir: SortDir;
        metric?: VectorMetric;
      }
    // Custom columns (specs/custom-columns.md): app-resolver values don't
    // exist in SQL — no ordering. CustomSql expressions order like any
    // column; args-bearing ones carry their args at the column key.
    : [Unwrap<NonNullable<_ScalarPart[Key]>, CustomTag>] extends [CustomTag]
      ? never
    : [Unwrap<NonNullable<_ScalarPart[Key]>, CustomSqlTag>] extends
      [CustomSqlTag<infer A>]
      ? ([A] extends [never] ? SortDir | SortInput : { args: A; dir: SortDir })
    // An Opaque type Postgres cannot order (xml, the geometric types) has no
    // sort at all: `42883` "could not identify an ordering operator" (B135).
    : [Unwrap<NonNullable<_ScalarPart[Key]>, OpaqueTag>] extends [
      OpaqueTag<UnorderablePgType | `${UnorderablePgType}[]`>,
    ] ? never
    : SortDir | SortInput;
};

type RelationAggOrder<Model, Keys> = {
  [K in Keys & RelationAggKey<Model>]?: SortDir | SortInput;
};

export type OrderBy<
  Model,
  _RelationPart = RelationPart<Model>,
> =
  & OrderByScalar<Model>
  & {
    // A list relation orders by its size or an aggregate of one column
    // (specs/relation-aggregates.md "orderBy").
    [Key in keyof _RelationPart]?: _RelationPart[Key] extends Array<infer Ref>
      ? {
        _count?: SortDir;
        _avg?: RelationAggOrder<Ref, KeyOfType<Ref, Numeric | Decimal>>;
        _sum?: RelationAggOrder<Ref, KeyOfType<Ref, Numeric | Decimal>>;
        _min?: RelationAggOrder<Ref, MinMaxKey<Ref>>;
        _max?: RelationAggOrder<Ref, MinMaxKey<Ref>>;
      }
      : OrderBy<NonNullable<Unwrap<_RelationPart[Key]>>>;
  }
  & {
    /** Raw order expression(s) (specs/raw-sql.md); cursor pagination omits
     * this key — the keyset needs real columns. */
    $sql?: RawOrder<Model> | RawOrder<Model>[];
  };

// Each aggregate block orders by exactly the keys it can select, aligned with
// AggregateFields (audit B-7): `_count` over any countable column plus
// `_all`, `_avg`/`_sum` over the numeric-and-Decimal set, `_min`/`_max` over
// the UUID-less comparable set.
// The scalar half is restricted to the `by` columns, as `Having` is: a
// grouped query reads a plain column only where it is grouped (the runtime
// refuses the rest, agg.ts#groupedOnly). The aggregate blocks order by any
// column their aggregate takes.
//
// A non-`by` scalar is blocked with a marker, not `never` as in `Having`
// (probed, B80). The client re-checks `orderBy` through a parameter
// intersection whose keys depend on the inferred Q; while Q is inferred,
// every key reads that block's property type, and under `never` the `'asc'`
// in `{ id: 'asc' }` widens to `string`. The widened candidate fails Q's
// constraint, Q falls back to it — every column grouped — and the check
// passes whatever was written. A marker keeps the literal, and its name is
// the diagnosis at the offending key. `having`'s values are operator
// objects, which survive the widening.
type NotGrouped = { 'not one of the by columns': never };

/** @internal */
export type OrderByGroupBy<
  Model,
  By extends keyof Model = ScalarKey<Model>,
  _Num = AggNumericFields<Model, SortDir>,
  _MinMax = MinMaxFields<Model, SortDir>,
  _Scalar = OrderByScalar<Model, ScalarPart<Model>, GroupScope<Model, By>>,
> =
  & Pick<_Scalar, By & keyof _Scalar>
  & { [K in Exclude<ScalarKey<Model>, By>]?: NotGrouped }
  & {
    _count?: SelectScalarFields<Model, Scalar, SortDir> & { _all?: SortDir };
    _avg?: _Num;
    _sum?: _Num;
    _min?: _MinMax;
    _max?: _MinMax;
    /** Raw group order expression(s) (specs/raw-sql.md), as `Having`'s. */
    $sql?: RawOrder<Model> | RawOrder<Model>[];
  };

// ---------------------- Payload -------------------------

/** The `DiscMap` keys whose model is `Owner` (specs/polymorphic-relations.md
 * "Writes", B105): the arm a has-relation onto a polymorphic `BelongsTo`
 * reaches. Mutual assignability, so two structurally identical arm models
 * count as each other's — the type then requires the column, the safe
 * @internal
 * direction; the runtime compares model keys and stays exact. */
export type ArmValues<DiscMap, Owner> = {
  [K in keyof DiscMap]: [DiscMap[K]] extends [Owner]
    ? [Owner] extends [DiscMap[K]] ? K : never
    : never;
}[keyof DiscMap];

/** The discriminator's type, narrowed to the arm: an enum keeps its own
 * members (a TS string enum's are not assignable from the bare literal), a
 * plain string column takes the map keys themselves. */
type ArmColumn<Column, Arm> = string extends Column ? Arm & string
  : Extract<Column, Arm>;

/** A child row created through a has-relation whose reverse is `R`, minus
 * `Drop` (the FK back to the parent and the reverse relation). When `R` is
 * a polymorphic `BelongsTo`, the discriminator follows the owner's arm: one
 * value is cosmo's to write, so the key is gone; several are the caller's to
 * choose among, narrowed to the arm. An arm the type cannot pin (a nested
 * owner is an `Omit` of its model, which no map value equals) leaves the
 * column as it was. */
type ChildCreate<Ref, Drop extends PropertyKey, R, Owner> = R extends {
  __belongsToDisc(
    key: infer DiscKey extends PropertyKey,
    map: infer DiscMap,
  ): void;
} ? [DiscKey] extends [never] ? CreatePayload<Omit<Ref, Drop>>
  : ArmValues<DiscMap, Owner> extends infer Arm
    ? [Arm] extends [never] ? CreatePayload<Omit<Ref, Drop>>
    : [Arm] extends [UnionToIntersection<Arm>]
      ? CreatePayload<Omit<Ref, Drop | DiscKey>>
    :
      & CreatePayload<Omit<Ref, Drop | DiscKey>>
      & {
        [P in DiscKey & keyof Ref]: ArmColumn<Unwrap<Ref[P]>, Arm>;
      }
  : never
  : CreatePayload<Omit<Ref, Drop>>;

/** A polymorphic `BelongsTo`'s discriminator column as a payload writes it
 * (B337): one of the map's keys (or NULL, when the column allows it). The
 * read type already promised that — `Tagging.taggableType` reads as
 * `'Article' | 'Video'` — and a write of `'w91'` broke the promise: the row
 * read typed as a map key, with `Taggable` non-null and `null` at runtime.
 * An intersection member, so the column keeps its optionality from the
 * payload's other halves; an update may still copy another column in with
 * a `$ref`. `unknown` on a model with no polymorphic relation. */
type DiscWrite<Model, Ref = never> = UnionToIntersection<
  {
    [Key in RelationKey<Model>]: NonNullable<Model[Key]> extends BelongsToTag<
      unknown,
      unknown,
      unknown,
      unknown,
      unknown,
      infer DiscKey extends PropertyKey,
      infer DiscMap
    > ? [DiscMap] extends [never] ? never
      : {
        [P in DiscKey & keyof Model]?:
          | ArmColumn<NonNullable<Unwrap<Model[P]>>, keyof DiscMap>
          | (null extends Unwrap<Model[P]> ? null : never)
          | ([Ref] extends [never] ? never : ColumnDataRef<Model, P>);
      }
      : never;
  }[RelationKey<Model>]
>;

// The columns a payload leaves out, each refused with why (B174). Left out
// alone, `Strict` called them "unknown query key" — a real column, only not
// a writable one.
type Unwritable<Model> = {
  [
    Key in
      | CustomKey<Model>
      | CustomSqlKey<Model>
      | DeletedAtKey<Model>
      | GeneratedKey<Model>
      | TsVectorKey<Model>
      | UpdatedAtKey<Model>
      | VersionKey<Model>
  ]?: Key extends CustomKey<Model> | CustomSqlKey<Model> ? Refused<
      'not writable: a Custom column is computed when read, never stored'
    >
    : Key extends DeletedAtKey<Model>
      ? Refused<'not writable: delete and restore set the soft-delete column'>
    : Key extends UpdatedAtKey<Model> | VersionKey<Model>
      ? Refused<'not writable: cosmo sets this column on every write'>
    : Refused<'not writable: Postgres computes this column'>;
};

/** The database clock as a date/timestamp column's payload value (B286,
 * specs/mutation-payloads.md "The database clock"): `now()` on the server,
 * optionally offset by `plus` milliseconds — one clock for a claim's stamp
 * and the reclaim that compares against it, whatever each worker host's
 * clock says. */
export type DbNow = { now: true | { plus: number } };

/** A create payload's columns with `DbNow` beside every date-family
 * value. */
type WithNow<T> = {
  [K in keyof T]: [NonNullable<T[K]>] extends [Date] ? T[K] | DbNow : T[K];
};

export type CreatePayload<
  Model,
  _RelPart = RelationPart<Model>,
  _ScalarPart = Omit<
    ScalarPart<Model, true>,
    | CustomKey<Model>
    | CustomSqlKey<Model>
    | FKeyKey<Model>
    | DeletedAtKey<Model>
    | GeneratedKey<Model>
    | TenantKey<Model>
    | TsVectorKey<Model>
    | UpdatedAtKey<Model>
    | VersionKey<Model>
  >,
> =
  // FKey columns are optional on create: supply the raw FK value, or omit it and
  // wire the row up through the relation's `connect`. (TS can't express the
  // "exactly one of the two" constraint without Prisma's checked/unchecked split.)
  // DeletedAt is excluded like Custom: rows are born live, and the
  // delete/restore verbs own every deletedAt transition (specs/soft-delete.md).
  // Nullable columns are optional too (audit 2026-07 §4 point 5): omitting one
  // means implicit NULL, matching Prisma's optional-nullable convention —
  // split out of the required half the same way Auto/FKey already are below.
  & WithNow<WriteModel<Omit<_ScalarPart, NullableKey<Model>>>>
  & Partial<
    WithNow<
      WriteModel<Pick<_ScalarPart, NullableKey<Model> & keyof _ScalarPart>>
    >
  >
  // UpdatedAt / Version build Auto in, so they would resurface through the
  // Auto half — cosmo owns them (specs/timestamps-versions.md).
  & Partial<
    WithNow<
      WriteModel<
        Omit<
          AutoPart<Model>,
          UpdatedAtKey<Model> | VersionKey<Model> | GeneratedKey<Model>
        >
      >
    >
  >
  & Partial<UnwrapModel<FKeyPart<Model>>>
  // The tenant column (specs/tenant-scopes.md): a scoped client stamps it,
  // `$unscoped` requires it at runtime.
  & { [Key in TenantKey<Model>]?: Unwrap<Model[Key]> }
  & Unwritable<Model>
  & DiscWrite<Model>
  & {
    [Key in keyof _RelPart]?: _RelPart[Key] extends infer X | undefined
      ? X extends
        BelongsToTag<infer Ref, unknown, infer ReverseRel extends PropertyKey>
        ? {
          create?: CreatePayload<Omit<NonNullable<Ref>, ReverseRel>>;
          connect?: {
            where: UniqueWhere<NonNullable<Ref>>;
            create?: CreatePayload<Omit<NonNullable<Ref>, ReverseRel>>;
          };
        }
      : X extends HasManyThroughTag<
        infer Ref,
        unknown,
        infer ReverseRel extends PropertyKey,
        infer Through,
        infer ThroughCal extends PropertyKey
      > ? {
          create?: {
            data: {
              relation: CreatePayload<Omit<Ref, ReverseRel>>;
              join?: CreatePayload<Omit<Through, ThroughCal>>;
            }[];
            skipDuplicates?: boolean;
          };
          connect?: {
            where: UniqueWhere<Ref>[];
            create?: {
              relation: CreatePayload<Omit<Ref, ReverseRel>>;
              join?: CreatePayload<Omit<Through, ThroughCal>>;
            }[];
          };
        }
      : X extends HasOneThroughTag<
        infer Ref,
        unknown,
        infer ReverseRel extends PropertyKey,
        infer Through,
        infer ThroughCal extends PropertyKey
      > ? {
          // The join wrapper: a plain top-level create must be able to
          // spell through-table data, not just connect.create (below);
          // matches both connect.create and the HasManyThrough sibling.
          create?: {
            relation: CreatePayload<Omit<NonNullable<Ref>, ReverseRel>>;
            join?: CreatePayload<Omit<Through, ThroughCal>>;
          };
          connect?: {
            where: UniqueWhere<NonNullable<Ref>>;
            create?: {
              relation: CreatePayload<Omit<NonNullable<Ref>, ReverseRel>>;
              join?: CreatePayload<Omit<Through, ThroughCal>>;
            };
          };
        }
      : X extends HasOne<infer Ref, infer Rel>
        ? NonNullable<Ref>[Rel] extends infer R ? R extends BelongsToTag<
            unknown,
            unknown,
            unknown,
            unknown,
            // Read the back-reference key straight off the tag; constraining
            // it to `keyof CreatePayload<Ref>` forced a full child-payload
            // instantiation per relation at every depth (analysis §6).
            infer RefSelfCal extends PropertyKey
          > ? {
              create?: ChildCreate<
                NonNullable<Ref>,
                RefSelfCal | Rel,
                R,
                Model
              >;
              connect?: {
                where: UniqueWhere<NonNullable<Ref>>;
                create?: ChildCreate<
                  NonNullable<Ref>,
                  RefSelfCal | Rel,
                  R,
                  Model
                >;
              };
            }
          : never
        : never
      : X extends HasManyTag<infer Ref, infer Rel>
        ? Ref[Rel] extends infer R ? R extends BelongsToTag<
            unknown,
            unknown,
            unknown,
            unknown,
            infer RefSelfCal extends PropertyKey
          > ? {
              create?: {
                data: ChildCreate<Ref, RefSelfCal | Rel, R, Model>[];
                skipDuplicates?: boolean;
              };
              connect?: {
                where: UniqueWhere<Ref>[];
                create?: ChildCreate<Ref, RefSelfCal | Rel, R, Model>[];
              };
            }
          : never
        : never
      : never
      : never;
  };

// ---------------------- References in data ----------------------

// specs/column-refs.md "Writes": an update value, or an update op's operand,
// may name a column of the written row — `$ref` only, since data reads its
// own row. A NOT NULL column takes only paths that cannot be NULL.

/** The columns of class `C` whose type has no `null` — filtered after the
 * class, so a hub's hundreds of relations are never walked twice. */
type SolidColumn<Model, C> = RefColumn<Model, C> extends infer K
  ? K extends keyof Model ? null extends Model[K] ? never : K : never
  : never;

/** The hops a never-null path may take: a required, monomorphic belongs-to
 * into a model without soft delete — a `HasOne` may have no row, and a
 * soft-deleted parent reads as missing. */
type SolidHops<Model> = RefHops<Model> extends infer Hops ? {
    [K in keyof Hops]: [Hops[K]] extends [never] ? never
      : K extends keyof Model
        ? NonNullable<Model[K]> extends { __belongsToRef: infer Target }
          ? null extends Target ? never
          : [DeletedAtKey<Hops[K]>] extends [never] ? Hops[K]
          : never
        : never
      : never;
  }
  : never;

/** `RefPath` narrowed to paths that cannot be NULL. */
type SolidPath<Model, C, Depth extends 0[] = []> =
  | SolidColumn<Model, C>
  | (Depth['length'] extends 2 ? never
    : SolidHops<Model> extends infer Hops ? {
        [K in keyof Hops & string]: [Hops[K]] extends [never] ? never
          : `${K}.${SolidPath<Hops[K], C, [...Depth, 0]> & string}`;
      }[keyof Hops & string]
    : never);

/** A data reference to a column of class `C`: any path when the written
 * slot takes NULL, a never-null one when it does not. Spelled as an object
 * type literal with the paths inside it — not a conditional on them, nor
 * an alias taking them as an argument, both of which resolve on the spot:
 * a member resolves only when a value is compared with it, so a slot
 * written with a constant never computes a path (bench/types.ts). */
type DataRef<Model, C, Nullable> = {
  $ref: [Nullable] extends [true] ? RefPath<Model, C> : SolidPath<Model, C>;
  $outer?: never;
  $root?: never;
};

/** The reference a column's replacement (and a numeric op's operand, since
 * `col + NULL` is NULL) takes: its own class, its own nullability. */
type ColumnDataRef<Model, Key extends keyof Model> = DataRef<
  Model,
  RefClass<Model[Key]>,
  null extends Model[Key] ? true : false
>;

/** A list column's reference slots: the list itself as a replacement; an
 * element or a list to `push`, an element to `remove` — any nullability, as
 * neither can NULL the column. */
type ListDataRefs<Model, Key extends keyof Model> = RefClass<Model[Key]> extends
  infer C ? {
    set: ColumnDataRef<Model, Key>;
    push: {
      $ref: RefPath<Model, C> | RefPath<Model, ElementOf<C>>;
      $outer?: never;
      $root?: never;
    };
    element: DataRef<Model, ElementOf<C>, true>;
  }
  : never;
type ElementOf<C> = C extends `list:${infer E}` ? E : never;

export type UpdatePayload<
  Model,
  _RelPart = RelationPart<Model>,
  _ScalarPart = WriteModel<
    Omit<
      ScalarPart<Model>,
      | CustomKey<Model>
      | CustomSqlKey<Model>
      | DeletedAtKey<Model>
      | GeneratedKey<Model>
      | TenantKey<Model>
      | TsVectorKey<Model>
      | UpdatedAtKey<Model>
      | VersionKey<Model>
    >
  >,
> =
  & Unwritable<Model>
  & DiscWrite<Model, true>
  // Rows never move between tenants through cosmo (specs/tenant-scopes.md).
  & {
    [Key in TenantKey<Model>]?: Refused<
      'not writable: the tenant column — rows never move between tenants through cosmo; $execute does it'
    >;
  }
  & {
    // Structured-family update ops (specs/mutation-payloads.md): lists get
    // push/remove/set, Json gets shape-derived jsonb_set patches. These
    // branches consult the tagged Model[Key] (the WhereCondition maneuver) —
    // the pre-unwrapped _ScalarPart has already erased the tags they key on.
    // Extract<…, null> keeps the nullable contract: setting the column to
    // NULL is a replacement spelling, a sibling of the ops object. Ops are
    // update-only: CreatePayload keeps plain values (nothing to append to or
    // patch on a row that doesn't exist).
    // A codec column takes its carrier whole (B358): no ops, whatever the
    // raw column under it would offer.
    [Key in keyof _ScalarPart]?: Key extends keyof Model
      ? [NonNullable<Model[Key]>] extends [CodecTag] ? _ScalarPart[Key]
      : Unwrap<
        NonNullable<Model[Key]>,
        ScalarList<ListElement>
      > extends ScalarList<infer Type> ?
          | ScalarListUpdate<Unwrap<Type>, ListDataRefs<Model, Key>>
          | Extract<_ScalarPart[Key], null>
      : Unwrap<
        NonNullable<Model[Key]>,
        Json<JsonPure>
      > extends Json<infer Shape extends JsonPure> // The document `null` is `JsonNull`, and SQL NULL only a
        // Nullable column's (B360): both ride `_ScalarPart`.
        ?
          | JsonUpdate<Exclude<JsonShape<Shape>, null>>
          | Extract<_ScalarPart[Key], null | typeof JsonNull>
        // Decimal is string-carried, so the value type alone cannot tell it
        // from text: the tag decides (B91). Operands are decimal strings like
        // the value itself — Postgres does the arithmetic, exactly.
      : NonNullable<Model[Key]> extends DecimalTag ?
          | _ScalarPart[Key]
          | ColumnDataRef<Model, Key>
          | {
            increment?: string | ColumnDataRef<Model, Key>;
            decrement?: string | ColumnDataRef<Model, Key>;
            multiply?: string | ColumnDataRef<Model, Key>;
            divide?: string | ColumnDataRef<Model, Key>;
          }
      : _ScalarPart[Key] extends
        | infer X
        | undefined
        | null ?
          | (X extends number | bigint ?
              | X
              | {
                increment?: X | ColumnDataRef<Model, Key>;
                decrement?: X | ColumnDataRef<Model, Key>;
                multiply?: X | ColumnDataRef<Model, Key>;
                divide?: X | ColumnDataRef<Model, Key>;
              }
            : X extends Date ? X | DbNow
            : X)
          | ColumnDataRef<Model, Key>
          | Extract<_ScalarPart[Key], null>
      : never
      : never;
  }
  & {
    [Key in keyof _RelPart]?: _RelPart[Key] extends infer X | undefined
      // BelongsTo updates the related row's fields directly (the bare
      // payload spelling), or re-points the FK via `connect` — mirroring
      // CreatePayload's connect-or-create (audit B-7). No disconnect verb:
      // nulling the raw FK column already spells it.
      ? X extends
        BelongsToTag<infer Ref, unknown, infer ReverseRel extends PropertyKey> ?
          | UpdatePayload<Omit<NonNullable<Ref>, ReverseRel>>
          | {
            connect: {
              where: UniqueWhere<NonNullable<Ref>>;
              create?: CreatePayload<Omit<NonNullable<Ref>, ReverseRel>>;
            };
          }
      : X extends HasManyThroughTag<
        infer Ref,
        unknown,
        infer ReverseRel extends PropertyKey,
        infer Through,
        infer ThroughCal extends PropertyKey
      > ? {
          set?: UniqueWhere<Ref>[];
          disconnect?: Where<Ref>;
          connect?: {
            where: UniqueWhere<Ref>[];
            create?: {
              relation: CreatePayload<Omit<Ref, ReverseRel>>;
              join?: CreatePayload<Omit<Through, ThroughCal>>;
            }[];
          };
          create?: {
            data: {
              relation: CreatePayload<Omit<Ref, ReverseRel>>;
              join?: CreatePayload<Omit<Through, ThroughCal>>;
            }[];
            skipDuplicates?: boolean;
          };
          update?: {
            where: Where<Ref>;
            data: {
              relation: UpdatePayload<Omit<Ref, ReverseRel>>;
              join?: UpdatePayload<Omit<Through, ThroughCal>>;
            };
            create?: CreatePayload<Omit<Ref, ReverseRel>>[];
          };
          delete?: Where<Ref>;
        }
      : X extends HasOneThroughTag<
        infer Ref,
        unknown,
        infer ReverseRel extends PropertyKey,
        infer Through,
        infer ThroughCal extends PropertyKey
      > ? {
          disconnect?: Where<NonNullable<Ref>>;
          update?: UpdatePayload<Omit<NonNullable<Ref>, ReverseRel>>;
          // Same join-wrapper shape as CreatePayload's branch above.
          create?: {
            relation: CreatePayload<Omit<NonNullable<Ref>, ReverseRel>>;
            join?: CreatePayload<Omit<Through, ThroughCal>>;
          };
          connect?: {
            where: UniqueWhere<NonNullable<Ref>>;
            // Optional like every other connect's `create` (audit B-7 fixed
            // the one required outlier).
            create?: {
              relation: CreatePayload<Omit<NonNullable<Ref>, ReverseRel>>;
              join?: CreatePayload<Omit<Through, ThroughCal>>;
            };
          };
        }
      : X extends HasOne<infer Ref, infer Rel>
        ? NonNullable<Ref>[Rel] extends infer R ? R extends BelongsToTag<
            unknown,
            unknown,
            unknown,
            unknown,
            // Read the back-reference key straight off the tag; constraining
            // it to `keyof CreatePayload<Ref>` forced a full child-payload
            // instantiation per relation at every depth (analysis §6).
            infer RefSelfCal extends PropertyKey
          > ? {
              create?: ChildCreate<
                NonNullable<Ref>,
                RefSelfCal | Rel,
                R,
                Model
              >;
              update?: UpdatePayload<
                Omit<NonNullable<Ref>, RefSelfCal | Rel>
              >;
              connect?: {
                where: UniqueWhere<NonNullable<Ref>>;
                create?: ChildCreate<
                  NonNullable<Ref>,
                  RefSelfCal | Rel,
                  R,
                  Model
                >;
              };
            }
          : never
        : never
      : X extends HasManyTag<infer Ref, infer Rel>
        ? Ref[Rel] extends infer R ? R extends BelongsToTag<
            unknown,
            unknown,
            unknown,
            unknown,
            infer RefSelfCal extends PropertyKey
          > ? {
              disconnect?: Where<Ref>;
              set?: UniqueWhere<Ref>[];
              connect?: {
                where: UniqueWhere<Ref>[];
                create?: ChildCreate<Ref, RefSelfCal | Rel, R, Model>[];
              };
              create?: {
                data: ChildCreate<Ref, RefSelfCal | Rel, R, Model>[];
                skipDuplicates?: boolean;
              };
              update?: {
                where: Where<Ref>;
                data: UpdatePayload<Omit<Ref, RefSelfCal | Rel>>;
              };
              delete?: Where<Ref>;
            }
          : never
        : never
      : never
      : never;
  };
