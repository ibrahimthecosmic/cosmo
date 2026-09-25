// Field-level filter operators (string / number / date / json / scalar-list).
import type {
  GeoJsonGeometry,
  JsonObject,
  JsonPure,
  NumericPure,
  PGScalar,
  RangeFlavor,
  RangeValue,
} from './core.ts';

// ---------------------- Operators ----------------------

type JsonOperatorAs = 'string' | 'number' | 'boolean' | 'array' | 'object';

// Column references (specs/column-refs.md): an operand may name another
// column instead of carrying a value. Each operator set takes the operand
// kit its column's class allows — WhereCondition builds it from the model —
// and defaults to `NoRefs`, which is how every position where a reference
// means nothing (JSON filters, `having`, partition pruning) refuses one.
export type RefKit = {
  /** An ordering or pattern operand: a reference of the subject's class. */
  value: unknown;
  /** An equality operand: `value` plus the null-safe `nullsEqual`. */
  eq: unknown;
  /** An `in` / `notIn` operand: a reference to a list of that class. */
  list: unknown;
};
export type NoRefs = { value: never; eq: never; list: never };

// `L` is the kit of the number `length` derives from the string.
export interface StringOperators<
  R extends RefKit = NoRefs,
  L extends RefKit = NoRefs,
> {
  eq?: string | R['eq'];
  neq?: string | R['eq'];
  in?: string[] | R['list'];
  notIn?: string[] | R['list'];
  contains?: string | R['value'];
  startsWith?: string | R['value'];
  endsWith?: string | R['value'];
  like?: string | R['value'];
  iLike?: string | R['value'];
  similarTo?: string | R['value'];
  length?: Omit<NumberOperators<number, L>, 'AND' | 'OR' | 'NOT'>;
  isNull?: boolean;

  NOT?: Omit<StringOperators<R, L>, 'NOT'>;
  AND?: StringOperators<R, L>[] | StringOperators<R, L>;
  OR?: StringOperators<R, L>[] | StringOperators<R, L>;
}

export interface NumberOperators<
  Num extends NumericPure,
  R extends RefKit = NoRefs,
> {
  eq?: Num | R['eq'];
  neq?: Num | R['eq'];
  in?: Num[] | R['list'];
  notIn?: Num[] | R['list'];
  lt?: Num | R['value'];
  lte?: Num | R['value'];
  gt?: Num | R['value'];
  gte?: Num | R['value'];
  isNull?: boolean;

  NOT?: Omit<NumberOperators<Num, R>, 'NOT'>;
  AND?: NumberOperators<Num, R>[] | NumberOperators<Num, R>;
  OR?: NumberOperators<Num, R>[] | NumberOperators<Num, R>;
}

// Boolean columns: identity + isNull only (the Enum stance — nothing to
// compare or pattern-match on a truth value). The plain-`boolean` shorthand
// stays beside it in WhereCondition.
export interface BooleanOperators<R extends RefKit = NoRefs> {
  eq?: boolean | R['eq'];
  neq?: boolean | R['eq'];
  isNull?: boolean;

  NOT?: Omit<BooleanOperators<R>, 'NOT'>;
  AND?: BooleanOperators<R>[] | BooleanOperators<R>;
  OR?: BooleanOperators<R>[] | BooleanOperators<R>;
}

// Scalar-family operator sets (specs/scalars.md). House shape throughout:
// optional members, `isNull`, and the NOT/AND/OR closers.

// Comparison against a number is well-defined (Postgres promotes); equality
// on a fractional `number` is the caller's own risk.
export interface DecimalOperators<R extends RefKit = NoRefs> {
  eq?: string | number | R['eq'];
  neq?: string | number | R['eq'];
  in?: (string | number)[] | R['list'];
  notIn?: (string | number)[] | R['list'];
  lt?: string | number | R['value'];
  lte?: string | number | R['value'];
  gt?: string | number | R['value'];
  gte?: string | number | R['value'];
  isNull?: boolean;

  NOT?: Omit<DecimalOperators<R>, 'NOT'>;
  AND?: DecimalOperators<R>[] | DecimalOperators<R>;
  OR?: DecimalOperators<R>[] | DecimalOperators<R>;
}

// A uuid is a name, not a quantity or a text: identity operators only.
export interface UuidOperators<R extends RefKit = NoRefs> {
  eq?: string | R['eq'];
  neq?: string | R['eq'];
  in?: string[] | R['list'];
  notIn?: string[] | R['list'];
  isNull?: boolean;

  NOT?: Omit<UuidOperators<R>, 'NOT'>;
  AND?: UuidOperators<R>[] | UuidOperators<R>;
  OR?: UuidOperators<R>[] | UuidOperators<R>;
}

export interface BytesOperators<R extends RefKit = NoRefs> {
  eq?: Uint8Array | R['eq'];
  neq?: Uint8Array | R['eq'];
  in?: Uint8Array[] | R['list'];
  notIn?: Uint8Array[] | R['list'];
  isNull?: boolean;

  NOT?: Omit<BytesOperators<R>, 'NOT'>;
  AND?: BytesOperators<R>[] | BytesOperators<R>;
  OR?: BytesOperators<R>[] | BytesOperators<R>;
}

// Interval and Time share the comparison shape over string carriers
// (Postgres's own literal syntax is the least-opinionated carrier).
export interface IntervalOperators<R extends RefKit = NoRefs> {
  eq?: string | R['eq'];
  neq?: string | R['eq'];
  in?: string[] | R['list'];
  notIn?: string[] | R['list'];
  lt?: string | R['value'];
  lte?: string | R['value'];
  gt?: string | R['value'];
  gte?: string | R['value'];
  isNull?: boolean;

  NOT?: Omit<IntervalOperators<R>, 'NOT'>;
  AND?: IntervalOperators<R>[] | IntervalOperators<R>;
  OR?: IntervalOperators<R>[] | IntervalOperators<R>;
}

export interface TimeOperators<R extends RefKit = NoRefs> {
  eq?: string | R['eq'];
  neq?: string | R['eq'];
  in?: string[] | R['list'];
  notIn?: string[] | R['list'];
  lt?: string | R['value'];
  lte?: string | R['value'];
  gt?: string | R['value'];
  gte?: string | R['value'];
  isNull?: boolean;

  NOT?: Omit<TimeOperators<R>, 'NOT'>;
  AND?: TimeOperators<R>[] | TimeOperators<R>;
  OR?: TimeOperators<R>[] | TimeOperators<R>;
}

// Enum columns (specs/enums.md): identity-only, member-typed — an enum member
// is a name; substring/pattern/compare filters on names are bugs, and value
// positions typed `E` (not `string`) keep non-members out.
export interface EnumOperators<E extends string, R extends RefKit = NoRefs> {
  eq?: E | R['eq'];
  neq?: E | R['eq'];
  in?: E[] | R['list'];
  notIn?: E[] | R['list'];
  isNull?: boolean;

  NOT?: Omit<EnumOperators<E, R>, 'NOT'>;
  AND?: EnumOperators<E, R>[] | EnumOperators<E, R>;
  OR?: EnumOperators<E, R>[] | EnumOperators<E, R>;
}

// Spatial filters (specs/postgis.md). Arguments accept ANY geometry subtype —
// spatial predicates are inherently cross-subtype (point-in-polygon, radius
// around a point) — but must share the column's SRID: the optional `srid` is
// literal-checked against it when present, assumed when omitted. No
// plain-value shorthand and no eq/neq/in quartet: `=` on geometry compares
// serialized forms, a trap — `equals` (ST_Equals, spatial equality) is the
// honest spelling.
export type GeoArg<Srid extends number = number> =
  & GeoJsonGeometry
  & { srid?: Srid };

export interface GeometryOperators<Srid extends number = number> {
  dWithin?: { from: GeoArg<Srid>; distance: number }; // ST_DWithin — SRID units
  intersects?: GeoArg<Srid>; // ST_Intersects
  contains?: GeoArg<Srid>; // ST_Contains
  within?: GeoArg<Srid>; // ST_Within
  covers?: GeoArg<Srid>; // ST_Covers
  coveredBy?: GeoArg<Srid>; // ST_CoveredBy
  touches?: GeoArg<Srid>; // ST_Touches
  crosses?: GeoArg<Srid>; // ST_Crosses
  overlaps?: GeoArg<Srid>; // ST_Overlaps
  disjoint?: GeoArg<Srid>; // ST_Disjoint
  equals?: GeoArg<Srid>; // ST_Equals — spatial equality
  bboxIntersects?: GeoArg<Srid>; // && — bounding boxes only, index-cheap
  isNull?: boolean;

  NOT?: Omit<GeometryOperators<Srid>, 'NOT'>;
  AND?: GeometryOperators<Srid>[] | GeometryOperators<Srid>;
  OR?: GeometryOperators<Srid>[] | GeometryOperators<Srid>;
}

// Geography is restricted to its native operator set (the UUID-honesty
// stance): the rest of the DE-9IM family exists only through a ::geometry
// cast that silently defeats the geography index — reach for $execute if you
// really mean the cast. dWithin's distance is METERS here.
export interface GeographyOperators<Srid extends number = number> {
  dWithin?: { from: GeoArg<Srid>; distance: number }; // ST_DWithin — meters
  intersects?: GeoArg<Srid>;
  covers?: GeoArg<Srid>;
  coveredBy?: GeoArg<Srid>;
  bboxIntersects?: GeoArg<Srid>;
  isNull?: boolean;

  NOT?: Omit<GeographyOperators<Srid>, 'NOT'>;
  AND?: GeographyOperators<Srid>[] | GeographyOperators<Srid>;
  OR?: GeographyOperators<Srid>[] | GeographyOperators<Srid>;
}

// Extensible scalars (specs/extensible-scalars.md). Opaque columns get the
// identity quartet over the declared carrier — the only operators every
// Postgres type defines; comparisons mean different things per type (ltree
// `<` is lexical), and a type's own operators are `where.$sql`.
export interface OpaqueOperators<T, R extends RefKit = NoRefs> {
  eq?: T | R['eq'];
  neq?: T | R['eq'];
  in?: T[] | R['list'];
  notIn?: T[] | R['list'];
  isNull?: boolean;

  NOT?: Omit<OpaqueOperators<T, R>, 'NOT'>;
  AND?: OpaqueOperators<T, R>[] | OpaqueOperators<T, R>;
  OR?: OpaqueOperators<T, R>[] | OpaqueOperators<T, R>;
}

// pgvector distance operators: `<->` l2 (the default), `<=>` cosine distance,
// `<#>` NEGATIVE inner product (pgvector's own definition — smaller is more
// similar, values can be negative), `<+>` l1 (taxicab).
export type VectorMetric = 'l2' | 'cosine' | 'innerProduct' | 'l1';

// Vector columns filter by distance only (the postgis.md dWithin shape plus
// the metric): float equality on an embedding is a trap, and `in` even more
// so. No plain-value shorthand for the same reason.
export interface VectorOperators {
  dWithin?: { from: number[]; distance: number; metric?: VectorMetric }; // column <op> from <= distance
  isNull?: boolean;

  NOT?: Omit<VectorOperators, 'NOT'>;
  AND?: VectorOperators[] | VectorOperators;
  OR?: VectorOperators[] | VectorOperators;
}

// Full-text search (specs/full-text-search.md): one query flavor only —
// websearch_to_tsquery semantics (safe on raw user input, never throws;
// quoted phrases, OR, -negation come with it). Other tsquery constructors
// wait for demand; $execute spells a raw tsquery when it's really meant.
export interface TsVectorOperators {
  query?: string; // column @@ websearch_to_tsquery(…)
  isNull?: boolean;

  NOT?: Omit<TsVectorOperators, 'NOT'>;
  AND?: TsVectorOperators[] | TsVectorOperators;
  OR?: TsVectorOperators[] | TsVectorOperators;
}

// Range filters (specs/ranges.md). Filter arguments follow each element
// family's own filter convention — wider than the carrier where the family's
// operators are (Date | string for the date-ish flavors, string | number for
// numrange's Decimal-carried bounds).
export type RangeFilterElement<Flavor extends RangeFlavor = RangeFlavor> =
  Flavor extends 'int4' ? number
    : Flavor extends 'int8' ? bigint
    : Flavor extends 'num' ? string | number
    : Date | string;

// The native roster, house shape. Equality is honest on ranges (Postgres
// compares canonicalized values), so the identity quartet stays. No
// plain-value shorthand (the Bytes/geo stance): a naked bounds object has no
// single obvious predicate (eq? overlaps? contains?).
export interface RangeOperators<E> {
  eq?: RangeValue<E>;
  neq?: RangeValue<E>;
  in?: RangeValue<E>[];
  notIn?: RangeValue<E>[];
  overlaps?: RangeValue<E>; // &&
  contains?: RangeValue<E>; // @> (range ⊇ range)
  containsElement?: E; // @> (range ∋ element)
  containedBy?: RangeValue<E>; // <@
  adjacent?: RangeValue<E>; // -|-
  strictlyLeft?: RangeValue<E>; // <<
  strictlyRight?: RangeValue<E>; // >>
  notExtendsRight?: RangeValue<E>; // &<
  notExtendsLeft?: RangeValue<E>; // &>
  isNull?: boolean;

  NOT?: Omit<RangeOperators<E>, 'NOT'>;
  AND?: RangeOperators<E>[] | RangeOperators<E>;
  OR?: RangeOperators<E>[] | RangeOperators<E>;
}

export interface DateOperators<R extends RefKit = NoRefs> {
  eq?: Date | string | R['eq'];
  neq?: Date | string | R['eq'];
  in?: (Date | string)[] | R['list'];
  notIn?: (Date | string)[] | R['list'];
  lt?: Date | string | R['value'];
  lte?: Date | string | R['value'];
  gt?: Date | string | R['value'];
  gte?: Date | string | R['value'];
  isNull?: boolean;

  NOT?: Omit<DateOperators<R>, 'NOT'>;
  AND?: DateOperators<R>[] | DateOperators<R>;
  OR?: DateOperators<R>[] | DateOperators<R>;
}

// Advanced, structure-aware JSON filtering. A JSON column is filtered by first
// declaring how to read it (`as`), then applying a filter appropriate to that
// shape via `where`. The whole tree is driven by the column's concrete
// `Json<Shape>` type (WhereCondition threads `Shape` in — possible after the H1
// `Unwrap` fix), so `filter.key`/`filter.condition` are typed against the real
// object shape rather than an opaque `JsonObject`.
//
// `filter.key` and `filter.condition` are correlated: `filter` is a union of
// per-key `{ key; condition }` pairs (distributed over `keyof T`), so `key`
// acts as a discriminant and a mismatched pair is rejected.

// The `as` discriminant implied by a concrete JSON value type.
type JsonAsOf<T> = T extends NumericPure ? 'number'
  : T extends string ? 'string'
  : T extends boolean ? 'boolean'
  : T extends readonly unknown[] ? 'array'
  : T extends JsonObject ? 'object'
  : JsonOperatorAs;

type JsonObjectFilter<T extends JsonObject = JsonObject> = {
  filter?: {
    [K in keyof T]-?: {
      key: K;
      condition: JsonFilter<JsonAsOf<T[K]>, T[K]>;
    };
  }[keyof T];

  eq?: T;
  neq?: T;
  keys?: ScalarListOperators<string>;
  contains?: T;
};

type JsonArrayFilter<Element = JsonPure> = {
  filter?: {
    index: number;
    as: JsonAsOf<Element>;
    condition: JsonFilter<JsonAsOf<Element>, Element>;
  };

  eq?: JsonPure;
  neq?: JsonPure;
  contains?: JsonPure;
  length?: Omit<NumberOperators<number>, 'AND' | 'OR' | 'NOT'>;
};

type JsonFilter<As extends JsonOperatorAs, T = JsonPure> = As extends 'string'
  ? StringOperators
  : As extends 'number' ? NumberOperators<number>
  : As extends 'boolean' ? boolean
  : As extends 'array'
    ? JsonArrayFilter<T extends readonly (infer E)[] ? E : JsonPure>
  : As extends 'object'
    ? JsonObjectFilter<T extends JsonObject ? T : JsonObject>
  : never;

export type JsonOperators<T extends JsonPure = JsonPure> = {
  as: JsonAsOf<T>;
  where?: JsonFilter<JsonAsOf<T>, T>;
  isNull?: boolean;

  NOT?: Omit<JsonOperators<T>, 'NOT'>;
  AND?: JsonOperators<T>[] | JsonOperators<T>;
  OR?: JsonOperators<T>[] | JsonOperators<T>;
};

// Update-side field operators (specs/mutation-payloads.md). They live here
// beside their filter cousins: operators.ts is the field-operator module, and
// these are field-level operators for the write path.

// ScalarList columns update by whole-array replacement (the existing
// spelling), or atomically: `push` appends (array_cat), `remove` drops all
// occurrences (array_remove), `set` is the explicit replacement spelling.
// remove + push in one op is legal; remove applies first.
// `R` holds the column references each slot takes (specs/column-refs.md
// "Writes"; UpdatePayload builds it): a list for a replacement, an element
// or a list for `push`, an element for `remove`.
export type ListUpdateRefs = { set: unknown; push: unknown; element: unknown };
export type NoListUpdateRefs = { set: never; push: never; element: never };
export type ScalarListUpdate<
  Type extends PGScalar,
  R extends ListUpdateRefs = NoListUpdateRefs,
> =
  | Type[] // replace (existing spelling, unchanged)
  | R['set']
  | {
    push?: Type | Type[] | R['push'];
    remove?: Type | Type[] | R['element'];
    set?: Type[] | R['set']; // explicit replacement, for symmetry/readability
  };

// One typed patch: a dotted path into Shape plus the value at that path.
// `path` acts as the discriminant (the JsonObjectFilter.filter maneuver), so
// a mismatched pair is rejected and unknown paths don't exist as a type at
// all. Arrays contribute a numeric segment and recurse on the element type.
export type JsonPatch<T, P extends string = ''> = T extends readonly (infer E)[]
  ?
    | { path: `${P}.${number}`; value: E }
    | JsonPatch<E, `${P}.${number}`>
  : T extends JsonObject ? {
      [K in keyof T & string]:
        | { path: `${P}.${K}`; value: T[K] }
        | JsonPatch<T[K], `${P}.${K}`>;
    }[keyof T & string]
  : never;

// Json columns update by whole-Shape replacement (the existing spelling), or
// partially via `patch`: an ordered list compiled to chained jsonb_set calls
// (later patches see earlier results). No key deletion on purpose — the
// declared Shape is a closed contract and deletion would violate it.
export type JsonUpdate<Shape extends JsonPure> =
  | Shape // whole replacement (existing spelling, still the full shape)
  | { patch: JsonPatch<Shape>[] };

// `L` is the kit of the number `length` derives from the list.
export interface ScalarListOperators<
  Type extends PGScalar,
  L extends RefKit = NoRefs,
> {
  eq?: Type[];
  neq?: Type[];
  lt?: Type[];
  lte?: Type[];
  gt?: Type[];
  gte?: Type[];
  length?: NumberOperators<number, L>;
  contains?: Type[];
  containedBy?: Type[];
  overlap?: Type[];
  isNull?: boolean;

  NOT?: Omit<ScalarListOperators<Type, L>, 'NOT'>;
  AND?: ScalarListOperators<Type, L>[] | ScalarListOperators<Type, L>;
  OR?: ScalarListOperators<Type, L>[] | ScalarListOperators<Type, L>;
}
