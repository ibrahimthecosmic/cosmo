# PostGIS — `Geometry` / `Geography` columns, spatial filters, distance ordering

## Overview

Postgres with PostGIS speaks two spatial column families — planar `geometry` and
geodetic `geography`. This spec gives both a spelling in the type layer: two
parameterized tags carrying a typed GeoJSON object, subtype-narrowed and
SRID-checked, with per-family spatial operator sets and a distance-based
`orderBy` shape.

It reuses the scalars.md recipe on the first non-string, non-trivial carrier,
exercising two of its known sharp edges: the object carrier must join `Scalar`
explicitly (the `Bytes` rule), and parameterized tags need their own `Unwrap`
branches (the `UniqueTag` trap).

## Goals

- `Geometry<Sub, Srid>` (`geometry(Sub, Srid)`) and `Geography<Sub, Srid>`
  (`geography(Sub, Srid)`): separate tags mirroring the Postgres split. `Sub` is
  one of the seven RFC 7946 GeoJSON subtypes and narrows the carrier; `Srid` is
  a number literal defaulting to `4326`.
- **Typed GeoJSON carrier**: reads and writes speak
  `{ type: 'Point'; coordinates: [13.4, 52.5] }`-shaped objects — structural,
  runtime-agnostic, subtype-narrowed. Positions are 2D with an optional Z.
- **SRID identity-checking**: every value position (writes, filter arguments,
  `distanceFrom`) carries an optional `srid` property literal-checked against
  the column's SRID — omitted means "the column's SRID", present-but-wrong is a
  compile error.
- **Spatial `where` operators**, cross-subtype arguments (point-in-polygon is
  the point of the feature): the full DE-9IM roster plus `dWithin` and the
  index-only bbox test on `geometry`; the **native set only** on `geography`.
- **Distance-based ordering**: `orderBy: { location: { distanceFrom, dir } }`;
  plain `'asc' | 'desc'` is **rejected** on geo columns (bbox-comparison trap).

## Non-goals

- **No coordinate validation** (ranges, ring closure, winding order) — the
  `UUID` pattern-types stance: PostGIS validates authoritatively.
- **No M-coordinates**, no 4D positions: `[x, y]` and `[x, y, z]` only.
- **No unit typing on `dWithin`**: one `{ from, distance }` shape for both
  families; the meters-vs-SRID-units difference is documented, not typed.
- **No computed distance in results** (selecting `ST_Distance`) — the
  `Custom<T>` story, owned by `custom-columns.md`.
- **No geography escape hatch** for the missing DE-9IM operators: `::geometry`
  silently defeats the geography index; `$execute` spells the cast when really
  meant.
- No spatial aggregates (`ST_Extent`, `ST_Union`, `ST_Collect`), no
  geometry-valued expressions (`ST_Buffer`, `ST_Centroid` as filter inputs) — no
  function-expression story exists yet for any operator set.

## Approach

### GeoJSON carriers (`core.ts`)

```ts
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
export type GeoJsonGeometry = GeoShape; // the full 7-subtype union
```

`GeoShape` distributes over a `Sub` union via the indexed access, so bare
`Geometry` (defaulted `Sub`) is a legal mixed-geometry column carrying the whole
union; `GeometryCollection` recurses through the interface.

### Tags and taggers (`core.ts`)

Parameterized (`Sub` narrows the carrier, `Srid` is the identity check), so tag
and tagger can't collapse into one alias:

```ts
export type GeometryTag<
  Sub extends GeoSubtype = GeoSubtype,
  Srid extends number = number,
> = { __geometry: true; __geoSubtype: Sub; __geoSrid: Srid };
export type GeographyTag<
  Sub extends GeoSubtype = GeoSubtype,
  Srid extends number = number,
> = { __geography: true; __geogSubtype: Sub; __geogSrid: Srid };

export type Geometry<
  Sub extends GeoSubtype = GeoSubtype,
  Srid extends number = 4326,
> = GeoShape<Sub> & { srid?: Srid } & GeometryTag<Sub, Srid>;
export type Geography<
  Sub extends GeoSubtype = GeoSubtype,
  Srid extends number = 4326,
> = GeoShape<Sub> & { srid?: Srid } & GeographyTag<Sub, Srid>;
```

Tag defaults are wide (`GeoSubtype`, `number` — the `UniqueTag` trick) so every
concrete column extends the bare tag name, which is what `Tag`/`Scalar`
membership and the `WhereCondition` `Till` checks test against.
`{ srid?:
Srid }` lives on the carrier itself, not just filter arguments, so
`Unwrap` recovers it everywhere — create/update payloads included get the SRID
check for free; a plain literal with no `srid` always means "the column's SRID".

Being parameterized, neither tag can be stripped by the `infer U & Tag`
catch-all (which only matches an identical pattern member — the `UniqueTag`
finding), so each gets an explicit infer-then-strip branch beside `UniqueTag`'s:

```ts
: _Wrapped extends GeometryTag<infer S, infer R>
  ? _Wrapped extends infer U & GeometryTag<S, R> ? Unwrap<U, Till> : _Wrapped
: _Wrapped extends GeographyTag<infer S, infer R>
  ? _Wrapped extends infer U & GeographyTag<S, R> ? Unwrap<U, Till> : _Wrapped
```

### `Scalar` membership — the `Bytes` rule, applied

The carrier is an object, so without an explicit entry a geo column would
silently classify as a _relation_ on the result path. Both families join
`Scalar` via their bare tags:

```ts
export type Scalar =
  | Numeric
  | JsonScalar
  | Date
  | Bytes
  | GeometryTag
  | GeographyTag
  | Json<JsonPure>
  | ScalarListTag; // was ScalarList<PGScalar> until B368
```

### Operator sets (`operators.ts`)

One argument type serves every operator — any subtype, same SRID (see
Decisions):

```ts
export type GeoArg<Srid extends number = number> = GeoJsonGeometry & {
  srid?: Srid;
};
```

`GeometryOperators<Srid>` — the full roster, house shape (`isNull`,
`NOT`/`AND`/`OR` closers):

| Operator         | PostGIS         | Notes                            |
| ---------------- | --------------- | -------------------------------- |
| `dWithin`        | `ST_DWithin`    | `{ from, distance }`, SRID units |
| `intersects`     | `ST_Intersects` |                                  |
| `contains`       | `ST_Contains`   |                                  |
| `within`         | `ST_Within`     |                                  |
| `covers`         | `ST_Covers`     | edge-robust containment          |
| `coveredBy`      | `ST_CoveredBy`  |                                  |
| `touches`        | `ST_Touches`    |                                  |
| `crosses`        | `ST_Crosses`    |                                  |
| `overlaps`       | `ST_Overlaps`   |                                  |
| `disjoint`       | `ST_Disjoint`   |                                  |
| `equals`         | `ST_Equals`     | spatial equality                 |
| `bboxIntersects` | `&&`            | bounding boxes, index-only       |

`GeographyOperators<Srid>` is **restricted to geography's native set**:
`dWithin` (meters), `intersects`, `covers`, `coveredBy`, `bboxIntersects`,
`isNull`, closers — the rest of DE-9IM exists on geography only through a
`::geometry` cast that defeats the index, so the types refuse to imply it.
Neither family has the identity quartet (`eq`/`neq`/`in`/`notIn`) or a
plain-value shorthand (see Decisions).

### `WhereCondition` branches (`inputs.ts`)

`Till` is the bare tag: a geo column is an intersection carrying it, so `Unwrap`
stops at the first check with the tags intact and the SRID infers off the
concrete tag. Bracketed so a bare-`Geometry` (subtype-union) column doesn't
distribute:

```ts
: [Unwrap<T, GeometryTag>] extends [GeometryTag<GeoSubtype, infer Srid>]
  ? GeometryOperators<Srid>
: [Unwrap<T, GeographyTag>] extends [GeographyTag<GeoSubtype, infer Srid>]
  ? GeographyOperators<Srid>
```

Must precede the plain-unwrap fallthrough — here the failure mode is nastier
than a leak: fully unwrapped, the object carrier would fall into the _relation_
`Where` branch.

### Distance ordering (`OrderByScalar`, `inputs.ts`)

Geo columns get an object value at the column key and **lose** plain `SortDir`
(see Decisions — plain sort on geo):

```ts
: [Unwrap<NonNullable<_ScalarPart[Key]>, GeometryTag>] extends
  [GeometryTag<GeoSubtype, infer Srid>]
  ? { distanceFrom: GeoArg<Srid>; dir: SortDir }
: // …same for GeographyTag
```

`NonNullable` matters because `_ScalarPart[Key]` here is still `X | null` for a
`Nullable` geo column (unlike `WhereCondition`'s pre-stripped mapped type);
without it the `null` member dodges the `Till` check and reopens the bbox trap
on exactly the nullable spelling.

Runtime contract: `ORDER BY column <-> distanceFrom` (KNN operator,
`ST_Distance` semantics — meters on geography, SRID units on geometry) with
`asc`/`desc` from `dir`; no `nulls` placement on the spatial shape (KNN on NULL
rows is undefined ordering anyway).

### Model-author syntax and client surface

```ts
interface Place {
  id: PKey<Auto<Numeric<number>>>;
  name: string;
  location: Geography<'Point'>; // geography(Point, 4326)
  footprint: Nullable<Geometry<'Polygon', 3857>>; // geometry(Polygon, 3857)
  createdAt: Auto<Date>;
}

// Radius search (geography: meters) + nearest-first ordering
const nearby = await client.place.findMany({
  where: { location: { dWithin: { from: here, distance: 5000 } } },
  orderBy: { location: { distanceFrom: here, dir: 'asc' } },
});
nearby[0].location.coordinates; // [number, number] | [number, number, number]

// Cross-subtype: point-in-polygon on the geometry column
await client.place.findMany({
  where: { footprint: { contains: { type: 'Point', coordinates: [1, 2] } } },
});

// Writes are plain GeoJSON literals; srid is optional and checked
await client.place.create({
  data: {
    name: 'Berlin HQ',
    location: { type: 'Point', coordinates: [13.4, 52.5] },
    footprint: {
      type: 'Polygon',
      coordinates: [[[0, 0], [0, 1], [1, 1], [0, 0]]],
      srid: 3857,
    },
  },
});

// Compile errors:
client.place.findMany({ where: { location: { contains: pt } } }); // geography lacks contains
client.place.findMany({ orderBy: { location: 'asc' } }); // bbox trap, typed away
client.place.create({
  data: {
    name: 'x',
    location: { type: 'Point', coordinates: [1, 2], srid: 3857 },
  },
}); // SRID mismatch — column is 4326
client.place.create({
  data: { name: 'x', location: { type: 'Polygon', coordinates: [[[0, 0]]] } },
}); // wrong subtype — column is Point
```

## Decisions

| Decision              | Choice                                                        | Why                                                                                                                                                       |
| --------------------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Carrier               | Typed GeoJSON object                                          | Honest structural TS with per-subtype narrowing and typed coordinate access; WKT strings are opaque.                                                      |
| Families              | Two tags, `Geometry` + `Geography`                            | Mirrors the Postgres split; operator sets genuinely differ (native geography set).                                                                        |
| Subtype               | Type parameter narrowing the carrier                          | `Geometry<'Point'>` reads back as a Point, not "some geometry"; bare `Geometry` stays legal for mixed columns.                                            |
| SRID                  | Number-literal parameter, identity-checked, default 4326 both | Cross-SRID comparison is a runtime error the types can catch; WGS84 is one mental default (Postgres's own geometry default of 0 would disable the check). |
| SRID on values        | Optional `srid` property on the carrier, checked when present | Required would be noise for single-SRID apps; living on the carrier (not just `GeoArg`) makes writes SRID-checked for free.                               |
| Argument subtype      | Any subtype, same SRID (`GeoArg`)                             | Spatial predicates are inherently cross-subtype; a per-operator argument matrix is spec surface without safety.                                           |
| Geography operators   | Native set only                                               | Missing operators imply `::geometry` casts that defeat the index; `$execute` spells the cast when really meant.                                           |
| `dWithin` shape       | `{ from, distance }` on both families                         | One spelling; unit difference documented, not typed via per-family key names.                                                                             |
| Identity quartet      | None — no `eq`/`neq`/`in`/`notIn`                             | `=` on geometry compares serialized forms, not spatial equality; `equals` (ST_Equals) is the honest spelling, geometry-only.                              |
| Plain-value shorthand | None (the `Bytes` stance)                                     | No single obvious predicate a naked GeoJSON literal would mean — forcing the operator name keeps queries readable.                                        |
| Distance ordering     | `{ distanceFrom, dir }` at the column key                     | Stays column-keyed like every other `orderBy`; a top-level `_distance` entry would be a reserved, stringly column reference.                              |
| Plain sort on geo     | Rejected                                                      | Bare geometry `ORDER BY` compares bounding boxes — looks meaningful, isn't.                                                                               |
| Coordinates           | 2D + optional Z, no M                                         | Covers real data (elevation) without measured-geometry exotica.                                                                                           |
| Subtype roster        | All seven, incl. `GeometryCollection`                         | The collection recursion costs one interface property; omitting it makes a legal column type unspellable.                                                 |

## Edge cases

- **Nullable geo columns in `orderBy`**: the `NonNullable` maneuver above —
  without it, `Nullable<Geometry<…>>` falls through to plain `SortDir`,
  reopening the bbox trap on exactly one spelling.
- **`Auto`/`Unique`/`PKey` stacking** works by intersection like every family;
  `Auto<Geography<…>>` (e.g. trigger-derived) unwraps clean.
- **Bare `Geometry` / mixed-geometry columns**: legal — carrier is the full
  union, filters still work (the bracketed check deliberately doesn't
  distribute; `Srid` still infers), writes accept any subtype.
- **Aggregates**: `_min`/`_max` key on `Numeric | string | Date`, which the
  object carrier doesn't match — geo columns are excluded automatically and
  correctly (no `min(geometry)` in Postgres).
- **`ScalarList` of a geo type** (`geometry[]`) is unspellable — `ScalarList`'s
  `PGScalar` bound rejects object carriers. Acceptable loss;
  `MultiPoint`/`MultiPolygon` is usually the honest model.
- **Geo shapes inside `Json<Shape>`** are just JSON — `JsonOperators`, no
  spatial filtering (scalars.md stance, same as UUID-in-JSON); the `Json` branch
  runs before the geo branches, so a `Json<{type: 'Point'; …}>` column never
  reaches them.
- **`srid` in results** types `Srid | undefined` since it's an optional carrier
  property; a runtime may or may not populate it.

## Interactions

- **`scalars.md`**: the recipe's object-carrier stress test; both pre-recorded
  sharp edges fire exactly as documented there.
- **`full-text-search.md`**: the distance `orderBy` shape is the template for
  rank ordering there.
- **`custom-columns.md`**: owns selecting computed distance as a result value;
  this spec ships ordering-by-distance without selecting-distance.
- **`partitions.md`**: `PartitionKey<Geometry<…>>` is type-legal but Postgres
  cannot range/hash-partition on geometry — no type-layer guard.
- **`i18n.md`**: geo columns are translatable like any scalar; value-shaping
  tags transfer to the shadow table by the existing rule.

## Runtime notes

- DDL/introspection must emit `geometry(Point, 4326)`-style column defs, GiST
  indexes, and `AddGeometryColumn`/typmod syntax.
- Geometry construction/mutation functions (`ST_Buffer`, `ST_Transform`,
  `ST_Centroid`), SRID reprojection, and WKT/WKB codecs are driver concerns —
  the type layer fixes only the wire shape (GeoJSON).
