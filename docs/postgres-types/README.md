# Postgres types

Beyond the plain scalars (`string`, `number`, `boolean`, `Date`) and the branded
scalar families (`Decimal`, `UUID`, `Bytes`, `Interval`, `Time`), cosmo models
six more Postgres column kinds with their own tag, their own operator set, and —
for two of them — their own `orderBy` shape: PostGIS geometry/geography,
full-text search, ranges, native enums, typed JSONB, and arrays. None of these
exist in [`examples/blog/`](../../examples/blog)'s schema, so each section below
declares a small schema of its own, the way
[Column references](../column-references/README.md) (`Store`) and
[Opaque columns and vectors](../extensible-scalars/README.md) (`Document`) do.
The arrays section is the exception — the blog's `Post.tags` already is one.

## In this guide

- [PostGIS: Geometry and Geography](postgis.md)
- [Full-text search: TsVector](full-text-search.md)
- [Ranges and multiranges](ranges.md)
- [Enums](enums.md)
- [Typed JSONB: Json<Shape>](jsonb.md)
- [Arrays: ScalarList](arrays.md) — also: Numeric, decimal, bigint and
  timestamps
- [Large binary values: LazyBytes](lazy-bytes.md) — also: Large values · What
  this doesn't cover
