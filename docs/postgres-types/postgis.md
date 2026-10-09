# Postgres types: PostGIS: Geometry and Geography

Part of [Postgres types](README.md).

## PostGIS: `Geometry` and `Geography`

The contract is [`specs/postgis.md`](../../specs/postgis.md). Two tags mirror
Postgres's planar/geodetic split, `Geometry<Sub, Srid>` and
`Geography<Sub, Srid>`: `Sub` is one of the seven RFC 7946 GeoJSON subtypes
(defaulting to the union of all of them, for a mixed-geometry column) and `Srid`
a number literal defaulting to `4326`. Reads, writes and filter arguments all
speak the same typed GeoJSON object —
`{ type: 'Point'; coordinates: [13.4, 52.5] }` — and every value position
carries an optional `srid` property, literal-checked against the column's own
SRID when present.

`pull` reads the column's type spelling (`geometry(Point,4326)`) for the subtype
and the SRID from `geometry_columns`, emitting `Geometry<'Point', 4326>` /
`Geography<'Point', 4326>` directly — no `unknown` to narrow, unlike `Json`. The
decode family is `geometry` / `geography`.

```ts
import type {
  Auto,
  Client,
  Geography,
  Geometry,
  ModelEntry,
  Nullable,
  Numeric,
  PKey,
} from 'cosmo';

interface Place {
  id: PKey<Auto<Numeric<number>>>;
  name: string;
  location: Geography<'Point'>; // geography(Point, 4326)
  footprint: Nullable<Geometry<'Polygon', 3857>>; // geometry(Polygon, 3857)
}

declare const geo: Client<{ place: ModelEntry<Place> }>;
```

`geometry` gets the full DE-9IM roster (`intersects`, `contains`, `within`,
`covers`, `coveredBy`, `touches`, `crosses`, `overlaps`, `disjoint`, `equals`)
plus `dWithin` and the index-only `bboxIntersects`; `geography` is restricted to
its **native** set (`dWithin`, `intersects`, `covers`, `coveredBy`,
`bboxIntersects`) — the rest exists only through a `::geometry` cast that
silently defeats the index, so the types refuse to imply it. Arguments accept
any subtype (point-in-polygon is the point of the feature), as long as the SRID
agrees. Neither family has the identity quartet (`eq`/`neq`/`in`/`notIn`) or a
plain-value shorthand: `=` on geometry compares serialized forms, not spatial
equality, so `equals` (`ST_Equals`) is the honest spelling, geometry-only.

<!-- docs-check: no-run -->

```ts
const nearby = await geo.place.findMany({
  where: {
    location: {
      dWithin: {
        from: { type: 'Point', coordinates: [13.4, 52.5] },
        distance: 5000, // geography: meters
      },
    },
  },
  orderBy: {
    location: {
      distanceFrom: { type: 'Point', coordinates: [13.4, 52.5] },
      dir: 'asc',
    },
  },
});
nearby[0].location.coordinates; // [number, number] | [number, number, number]

// Cross-subtype: point-in-polygon on the geometry column.
await geo.place.findMany({
  where: { footprint: { contains: { type: 'Point', coordinates: [1, 2] } } },
});

await geo.place.create({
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
```

Ordering by distance is a column-keyed object, `{ distanceFrom, dir }` — a plain
`'asc' | 'desc'` on a geo column is rejected, because a bare `ORDER BY` on
geometry compares bounding boxes, which looks meaningful and isn't:

```ts
await geo.place.findMany({
  where: {
    // @ts-expect-error geography lacks the full DE-9IM set — contains needs geometry
    location: { contains: { type: 'Point', coordinates: [1, 2] } },
  },
});
await geo.place.findMany({
  // @ts-expect-error geo columns reject plain sort — bbox comparison, not distance
  orderBy: { location: 'asc' },
});
await geo.place.create({
  data: {
    name: 'x',
    // @ts-expect-error SRID mismatch — the column is 4326
    location: { type: 'Point', coordinates: [1, 2], srid: 3857 },
  },
});
```

The distance itself, in metres, is a [`CustomSql`](../custom-columns/README.md)
column selected beside the order, which a GiST index on the column still serves
(it matches `<->` in `ORDER BY`, so order by `distanceFrom`, not by the custom
column). A GeoJSON argument of a `pure` expression is bound as its JSON text,
ready for `ST_GeomFromGeoJSON`:

<!-- docs-check: no-run -->

```ts
import type { CustomSql } from 'cosmo';
import { defineCustom } from 'cosmo';

type Point = { type: 'Point'; coordinates: [number, number] };

interface Shop {
  id: PKey<Auto<Numeric<number>>>;
  name: string;
  location: Geography<'Point'>;
  metres: CustomSql<number, { from: Point }>;
}
type ShopModels = { shop: ModelEntry<Shop> };

const shopCustom = {
  shop: defineCustom<ShopModels>()('shop', {
    expressions: {
      metres: {
        pure: true,
        sql: (sql, { from }) =>
          sql`ST_Distance(location, ST_GeomFromGeoJSON(${from})::geography)::float8`,
      },
    },
  }),
};
void shopCustom;

declare const shops: Client<ShopModels>;
const here: Point = { type: 'Point', coordinates: [13.4, 52.5] };
const closest = await shops.shop.findMany({
  select: { name: true, metres: { args: { from: here } } },
  where: { location: { dWithin: { from: here, distance: 2000 } } },
  orderBy: { location: { distanceFrom: here, dir: 'asc' } },
  pageSize: 5,
});
closest[0].metres satisfies number;
```

`dWithin` on a geography column is in metres too, and uses the same index.
