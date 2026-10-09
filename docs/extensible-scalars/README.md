# Opaque columns and vectors

Postgres has more column types than any ORM has families for: `citext`, `ltree`,
`hstore`, `xml`, `inet`, domains, composites, arrays of most of these — and
pgvector's `vector`. cosmo handles the whole class two ways:

- **`Opaque<PgType, T>`** is the pass-through. `pull` emits it for every type it
  has no family for. The value crosses the wire as Postgres's own text form, the
  only operators are identity (`eq`, `neq`, `in`, `notIn`, `isNull` — `isNull`
  alone on a type Postgres has no `=` for: the geometric types and `xml`), and a
  codec registered on the client can turn the text into any carrier you declare.
  An array of `inet`, `citext` or another type a list can carry is a
  `ScalarList` instead
  ([Arrays](../postgres-types/arrays.md#arrays-scalarlist)).
- **`Vector<Dims>`** is a real family for `vector(n)`: `number[]` in and out,
  distance filters and distance ordering under pgvector's four metrics, and a
  runtime check that every vector you pass has the declared dimensions.

And a column of an ordinary type that holds an encoding — a list in `text`, a
money class's cents in an `integer` — takes a per-column codec,
[`Codec<Name, Carrier>`](encoded-columns.md#columns-stored-as-an-encoding-codec).

The contract is
[`specs/extensible-scalars.md`](../../specs/extensible-scalars.md). The snippets
below declare their own small schema rather than the blog example's, because the
blog has no such columns.

## In this guide

- [Declaring a carrier](carriers.md) — also: What pull emits · Reading, writing
  and filtering Opaque columns
- [Vectors](vectors.md)
- [Columns stored as an encoding: Codec](encoded-columns.md) — also: A type's
  own operators · What this is not
