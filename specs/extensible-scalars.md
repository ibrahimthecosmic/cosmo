# Extensible scalars — `Opaque<PgType, T>` pass-through columns and `Vector<Dims>`

## Overview

Every Postgres type without a family of its own — `citext`, `ltree`, `hstore`,
`xml`, `inet`, `money`, composites, domains over any of these, arrays of them —
made `pull` emit `unknown` and `generate` refuse the model until the user
narrowed the column by hand. The narrowing lied about the type (an `xml` column
typed `string` grew `contains`) and lost the fact that cosmo had no idea what
the column was.

This spec closes the class with two additions, both following the `scalars.md`
recipe:

- **`Opaque<PgType, T>`** — the pass-through family. `pull` emits it for every
  type it has no family for; the value crosses the wire as Postgres's **text
  form**, identity operators only, and an optional per-type parser/serializer
  pair registered on the client turns the text into whatever carrier the entry
  declares.
- **`Vector<Dims>`** — pgvector's `vector(n)` as a first-class family:
  `number[]` carrier, distance-bounded filtering, distance ordering under the
  four pgvector metrics, and a runtime dimension check from the recorded `Dims`.

A third addition (B358) covers the columns whose Postgres type is mapped but
whose value is an encoding of the application's — a comma list in `text`, JSON
in `text`, cents in an `integer` behind a money class:

- **`Codec<Name, Carrier, Raw = string>`** — a per-column codec over any pulled
  column, keyed by a name the entry chooses rather than by Postgres type, read
  and written through the `codecs` option of `createClient`
  ([below](#codec--per-column-encodings-b358)).

## Goals

- No column type makes `generate` fail. A freshly pulled schema is usable
  without editing the base file, whatever it contains.
- The default is honest: an `Opaque<'xml'>` column reads and writes strings,
  compares by identity, and says so in its type.
- Parsing is opt-in and typed: the `scalars` option of `createClient` takes one
  `{ parse, serialize }` codec per Postgres type, checked against the carrier
  the models declare and required exactly when an entry declares a non-string
  carrier for that type.
- `Vector<3>` writes and `dWithin`/`distanceFrom` arguments are checked for
  length at runtime (the type layer cannot count a `number[]`).
- The two families join every existing surface (payloads, results, `orderBy`,
  live queries, `--classes`) through `Unwrap` alone, per the recipe.

## Non-goals

- **No per-type families for the contrib zoo.** _Closed 2026-09-25_, with the
  spelling that covers each. The type's own operators — `ltree`'s `<@` / `~`,
  `hstore`'s `?` / `->`, `inet`'s `<<` / `>>=`, `citext`'s case-insensitive
  `like` — are `where.$sql` (`raw-sql.md`, whose overview names the `ltree`
  ancestor test as a motivating case), with `col()` qualifying the column; the
  e2e pins `<@` on the fixture's `ltree` and `like` on its `citext`. A family
  would add typed operands and nothing a live query can use: `Opaque` equality
  has no canonical key (`footprint.ts#normalizeEq`), so these columns match at
  levels 1 and 2 either way. `citext` is the one where a family is tempting —
  every `String` operator means something on it, case-insensitively — and the
  one where it would be unsound: narrowing on it would need a key that folds
  case exactly as the database's collation-dependent `lower()` does, and a
  JavaScript fold that disagrees for one character is under-invalidation.
  `Opaque` keeps `eq` / `in` on it, with the database's own case-insensitive
  equality.
- **No `halfvec`, `sparsevec`, `bit` vectors.** They fall to `Opaque`; `Vector`
  covers the one type in production use.
- **No exact vector equality, no `in`.** Float equality on embeddings is a trap;
  `=` exists in pgvector and stays reachable through `$execute`.
- **No computed distance in results.** `CustomSql<number, { from: number[] }>`
  is the story, as `postgis.md` decided for `ST_Distance`.
- **No vector aggregates** (`avg`, `sum` over `vector`).
- **No parsed opaque values at level 3.** Equality conjuncts on
  `Opaque`/`Vector` columns have no canonical form; live queries on them stay at
  levels 1 and 2.

## Approach

### Tags and taggers (`core.ts`)

Both tags join `Tag` and `Scalar` — the carriers are arbitrary (`Opaque`) or an
array (`Vector`), so neither rides on `JsonScalar` (the `Bytes` rule).

```ts
export type OpaqueTag<PgType extends string = string, Carrier = unknown> = {
  __opaque: true;
  __opaqueType: PgType;
  __opaqueCarrier?: Carrier; // phantom — never present at runtime
};
export type OpaqueCarrier<Carrier> = [unknown] extends [Carrier] ? string
  : Carrier;
export type VectorTag<Dims extends number = number> = {
  __vector: true;
  __vectorDims: Dims;
};

/** A column of a Postgres type cosmo has no family for. `pull` emits
 * `Opaque<'citext'>`; an entry narrows to `Opaque<'ltree', string[]>`. */
export type Opaque<PgType extends string = string, Type = unknown> = OpaqueTag<
  PgType,
  Type
>;
/** pgvector `vector(Dims)`; bare `Vector` is a dimensionless column. */
export type Vector<Dims extends number = number> = number[] & VectorTag<Dims>;
```

**Why the carrier is a phantom, not an intersection member.** The entry file
narrows a pulled column through plain `extends`, and an interface may only
override a property with a subtype. Were `Opaque` spelled `Type & Tag`, the
pulled `string & Tag` could never be re-declared as `string[] & Tag`. With the
carrier as an optional phantom property defaulting to `unknown`, every
`Opaque<'ltree', X>` is a subtype of the pulled `Opaque<'ltree'>`, and `Unwrap`
resolves the default to the text form (`OpaqueCarrier`). `Unwrap` treats the tag
as a hard stop like `TsVector` — there is no intersection to strip.

`PgType` is the `format_type()` spelling `pull` saw (`'citext'`, `'ltree'`,
`'public.hstore'`, `'citext[]'`, a domain's own name). It is the key the
`scalars` config is typed and looked up by; it never reaches SQL from the type —
the artifact's `pgType` does. `Vector` is a plain `carrier & tag` intersection
(the `UniqueTag` maneuver in `Unwrap`): nothing about it is ever narrowed.

### Operator sets (`operators.ts`)

```ts
export interface OpaqueOperators<T> {
  eq?: T;
  neq?: T;
  in?: T[];
  notIn?: T[];
  isNull?: boolean;
  NOT?: Omit<OpaqueOperators<T>, 'NOT'>;
  AND?: OpaqueOperators<T>[] | OpaqueOperators<T>;
  OR?: OpaqueOperators<T>[] | OpaqueOperators<T>;
}

export type VectorMetric = 'l2' | 'cosine' | 'innerProduct' | 'l1';
export interface VectorOperators {
  /** `column <op> from <= distance` — `<->` (l2, the default), `<=>` (cosine
   * distance), `<#>` (NEGATIVE inner product, as pgvector defines it), `<+>`
   * (l1). */
  dWithin?: { from: number[]; distance: number; metric?: VectorMetric };
  isNull?: boolean;
  NOT?: Omit<VectorOperators, 'NOT'>;
  AND?: VectorOperators[] | VectorOperators;
  OR?: VectorOperators[] | VectorOperators;
}
```

### `WhereCondition` and `OrderByScalar` branches (`inputs.ts`)

In the tag-check group, before the plain-unwrap fallthrough. `Opaque` keeps the
plain-value shorthand only for primitive carriers — an object carrier's literal
would be indistinguishable from the operator object at runtime:

```ts
: [Unwrap<T, OpaqueTag>] extends [OpaqueTag]
  ? OpaqueOperators<Unwrap<T>> | (Unwrap<T> extends PGScalar ? Unwrap<T> : never)
: [Unwrap<T, VectorTag>] extends [VectorTag] ? VectorOperators
```

`orderBy`: an `Opaque` column sorts as a plain scalar (Postgres orders it by its
own type's ordering); a `Vector` column orders **by distance only** — plain
`asc`/`desc` on a vector is pgvector's lexicographic-ish comparison, typed away
exactly like the geo bounding-box sort:

```ts
: [Unwrap<NonNullable<_ScalarPart[Key]>, VectorTag>] extends [VectorTag]
  ? { distanceFrom: number[]; dir: SortDir; metric?: VectorMetric }
```

### The `scalars` client option (`client.ts`, `ClientOptions`)

```ts
export interface ScalarCodec<T> {
  /** Text form (Postgres output) → carrier. */
  parse(text: string): T;
  /** Carrier → text form (Postgres input). */
  serialize(value: T): string;
}
/** One entry per distinct `PgType` the models declare `Opaque` columns for:
 * required when any column of that type carries a non-`string` type,
 * optional (text pass-through) otherwise. The carrier is the union of every
 * such column's unwrapped type — one Postgres type, one carrier. */
export type ScalarsConfig<M extends ModelsCombined> = …;
```

A parser key that no column in the artifact carries is a `createClient` error
(typo defense). Config is keyed by the artifact's `pgType`, exactly as spelled
in `Opaque<…, PgType>`.

### Model-author syntax

```ts
// models.base.ts, emitted by pull for a table with citext / ltree / vector(3):
export interface DocumentsBase {
  id: PKey<Auto<Numeric<number>>>;
  handle: Unique<Opaque<'citext'>>;
  path: Opaque<'ltree'>;
  embedding: Nullable<Vector<3>>;
}

// models.ts: narrow the ltree carrier; leave citext as text.
export interface Document extends DocumentsBase {
  path: Opaque<'ltree', string[]>;
}

// createClient: ltree is now required, citext stays optional.
const client = createClient<Models>({
  connection,
  metadata,
  scalars: {
    ltree: {
      parse: (text) => text.split('.'),
      serialize: (path) => path.join('.'),
    },
  },
});
```

### Client-surface examples

```ts
// Opaque: identity operators over the declared carrier; shorthand for
// primitive carriers only.
await client.document.findMany({ where: { handle: 'Readme' } }); // citext =
await client.document.findMany({
  where: { path: { in: [['docs', 'api'], ['docs', 'guide']] } },
});
await client.document.create({
  data: {
    handle: 'Guide',
    path: ['docs', 'guide'],
    embedding: [0.1, 0.2, 0.3],
  },
});

// Vector: nearest-first, radius, metric choice.
const nearest = await client.document.findMany({
  where: {
    embedding: { dWithin: { from: q, distance: 0.5, metric: 'cosine' } },
  },
  orderBy: { embedding: { distanceFrom: q, dir: 'asc', metric: 'cosine' } },
  take: 10,
});
nearest[0].embedding satisfies number[] | null;

// Compile errors:
client.document.findMany({ where: { handle: { contains: 'Read' } } }); // identity only
client.document.findMany({ orderBy: { embedding: 'asc' } }); // distance only
client.document.findMany({ where: { path: 'docs.guide' } }); // carrier is string[]
createClient<Models>({ connection, metadata }); // scalars.ltree is required
```

## Runtime

### `pull` (`pgtypes.ts`, `emit.ts`)

- Any type `mapPgType` has no family for — including arrays of such elements and
  domains over them — maps to `Opaque<'<format_type>'>` with `decode: 'opaque'`.
  For a domain the recorded `PgType` is the **domain's** name (that is what the
  column casts to). The `// cosmo: unmapped type` comment is gone; the regular
  tag stack (`Nullable`, `Auto`, `Unique`, `PKey`, …) wraps the spelling like
  any other family.
- `vector(n)` (optionally schema-qualified) maps to `Vector<n>`, bare `vector`
  to `Vector`, `decode: 'vector'`, `dims: n` in the cache.

### `generate` (`extract.ts`, `metadata.md`)

- `DecodeFamily` gains `'opaque'` and `'vector'`; `ColumnMeta` gains
  `dims?: number` (the `srid` precedent).
- An `Opaque` column is `'opaque'` whatever carrier the entry declares — the
  carrier is the `scalars` codec's business. (Re-typing the column as a plain
  `string` is no longer expressible: an interface can only override a property
  with a subtype, and the honest spelling of "text" is the pulled `Opaque`
  itself.)
- `Dims` is read off `__vectorDims` when literal, else from the cache.
- `--classes` emits `unknown` for `Opaque` (the carrier is not in the artifact;
  the `json` precedent) and `number[]` for `Vector`.

### The client

- **Projection**: both families project as `column::text` on **both**
  transports, so the top-level native row and a nested jsonb row carry the same
  text (`to_jsonb` would otherwise route through a type's own json cast — hstore
  has one — and a driver-side custom parser would change the native shape).
- **Decode**: `'vector'` parses the text (`[1,2,3]`) to `number[]`; `'opaque'`
  runs the registered `parse` for the column's `pgType`, else hands the text
  through.
- **Encode** (payloads, `eq`/`neq`/`in`/`notIn`, `dWithin.from`,
  `distanceFrom`): `Opaque` values pass through the registered `serialize` (else
  `String`) and bind as text cast to the column's `pgType`; `Vector` values
  render as `[a,b,c]` cast to `vector`, after the **dimension check**: when the
  column records `dims` and the array's length differs, the compile throws
  `CosmoError` (`cosmo: document.embedding expects 3 dimensions, got 4`). The
  check runs inside the parameter transform, so cached statements re-check every
  execution. The **element check** runs first: the value must be an array of
  numbers before its length means anything — the literal being built is
  `[1,2,3]`, so the element type is part of the contract. A string measured its
  own characters and a number had no length at all.
- **Distance**: `dWithin` compiles to `column <op> $from <= $distance`,
  `distanceFrom` to `ORDER BY column <op> $from`, `<op>` from the metric
  (default `l2`). `nulls` placement is not offered on the distance shape.
- **Live queries**: `normalizeEq` has no canonical form for either family, so
  equality conjuncts on them never register at level 3; level 2 read-set
  filtering works as for any column (`valueChanged` treats an unknowable value
  as changed).
- **`scalars` intake**: `buildSchema` indexes codecs by `pgType`, fails on a key
  matching no column, and hands the map to the compiler through `RuntimeSchema`.

## `Codec` — per-column encodings (B358)

`scalars` is keyed by Postgres type, so a codec for `text` would hit every text
column, and an entry cannot re-type a pulled `string` as `Opaque<'text', …>`
(TS2430). TypeORM's `simple-array` / `simple-json` / `ValueTransformer`,
Drizzle's `customType` and Prisma's string-encoded fields all store such
columns; a port read the raw string or migrated the column under the ORM still
writing it.

### Types (`core.ts`, `client.ts`)

- `CodecTag<Name, Carrier, Raw>` joins `Tag`, with the carrier and the stored
  form as phantom properties (`__codecCarrier?`, `__codecRaw?`).
  `Codec<Name extends string, Carrier, Raw = string>` is
  `Tagged<Raw, CodecTag<Name, Carrier, Unwrap<Raw>>>`: the value is still the
  pulled type, so an entry narrows `labels: string` to
  `labels: Codec<'simpleArray', string[]>` with no TS2430, and `Raw` restates a
  non-text family (`Codec<'money', Money, Numeric<number>>`). The regular tag
  stack wraps it (`Nullable<Unique<Codec<…>>>`).
- `Unwrap` reads the carrier first (before every family branch), so results,
  payloads and filters all see `Carrier`.
- `CodecKey<Model>` selects the columns. `WhereCondition` gives them
  `OpaqueOperators<Carrier>` plus the shorthand when the carrier is a
  `PGScalar`; `orderBy`, `_min`/`_max`/`_sum`/`_avg`, `groupBy.by`, cursors and
  update ops exclude them; a column reference (`RefClassOf`) is `never`. The
  update branch takes the carrier whole.
- `ColumnCodec<T, Raw>` is `{ parse(raw: Raw): T; serialize(value: T): Raw }`,
  with `serialize` widened to `typeof JsonNull` when `Raw` admits `null` (a json
  column's document). `CodecsConfig<M>` maps every name the models declare to
  its codec, `T` / `Raw` the union over the name's columns; `CodecsOption<M>`
  makes `codecs` required exactly when some column declares a name, and it
  composes into `ClientOptions` and `SeedClientOptions`.

### `generate` (`extract.ts`)

- `ColumnMeta.codec?: string` records the name; the column keeps its stored
  family's `decode`, `pgType` and every other field, so the artifact describes
  the column the database has.
- The name must be a string literal. `generate` refuses a codec on a primary
  key, a tenant column, the columns cosmo maintains (`DeletedAt`, `UpdatedAt`,
  `Version`), a geometry and a Custom column — places where cosmo writes, keys
  or computes the stored value itself.
- `--classes` emits `unknown` (the carrier is not in the artifact; the `Opaque`
  precedent).

### The client

- **Intake** (`schema.ts#validateCodecs`): every name a column declares must be
  present
  (`codecs['box'] is missing — user.profile is declared Codec<'box',
  …>`), a
  name no column declares is rejected, and each entry needs both functions.
  `RuntimeSchema.codecs` carries the map.
- **Decode** (`compile.ts#codecDecoder`): the stored family decodes first, then
  `parse` runs on the result — on both transports, never on SQL `NULL`. An
  object-shaped stored value is copied (`structuredClone`) before `parse` sees
  it. A throw becomes `unexpected-value` naming the column and the codec.
- **Encode** (`payload.ts#codecWrite`, `codecOperand`): `null` stays SQL `NULL`;
  anything else goes through `serialize`, whose result is judged as a write to
  the stored family (shape check, the family's cast) — a carrier is never an op
  object, and `undefined` from `serialize` is refused. A throw becomes
  `invalid-query` naming the path. The batch path (`createMany`) serializes per
  row into the stored family's array text. Serialization happens in the
  parameter transform, so a cached statement re-serializes per execution.
- **Filters** (`where.ts#codecOps`): `eq` / `neq` / `in` / `notIn` / `isNull`
  over serialized operands; `in` renders one operand per element (`in ($1, $2)`,
  `in: []` is `false`), a json stored form compares `::jsonb`. Any other
  operator, an `orderBy`, an aggregate or a `groupBy` key on the column is
  refused at compile: "is a codec column (codecs['money']) — it filters by
  identity and is never ordered/aggregated/grouped".
- **Live queries**: `normalizeEq` returns no key for a codec column — the
  replicated value is the stored form, the operand a carrier — so equality on
  one registers at levels 1 and 2 only. `share.ts` treats class instances as
  uncanonical, so a query holding a carrier object is not shared by hash.

## Decisions

| Decision                         | Choice                                       | Why                                                                                                                                                    |
| -------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Default opaque carrier           | `string`, the Postgres text form             | Every type has one; it round-trips through `::type` casts; it is what `unknown`-narrowing produced in practice anyway.                                 |
| Carrier position                 | Phantom property on the tag                  | The one spelling an entry can narrow through `extends`; an intersection carrier would need `Omit` gymnastics on the base.                              |
| Codec registry key               | The artifact's `pgType` string               | One Postgres type, one carrier, wherever the column lives — and the key is visible in the model's own type.                                            |
| Codec requiredness               | Required iff a column carries non-`string`   | A declared `string[]` carrier with no parser would hand back strings at runtime — the type would lie; text carriers need nothing.                      |
| Opaque operators                 | Identity quartet + `isNull`                  | The only operators every Postgres type defines; comparisons exist on most but mean different things (ltree `<` is lexical), so they wait for families. |
| Opaque shorthand                 | Primitive carriers only                      | An object literal for an object carrier would be read as the operator object at runtime.                                                               |
| Arrays of unmapped elements      | `Opaque<'x[]'>`, text `{a,b}`                | Only for an element no list carries (composite, range, geometry, an `Opaque` type); every other element is a `ScalarList` (B368).                      |
| Vector carrier                   | `number[]`                                   | JSON-native, what every embedding API returns; `Float32Array` would need copies at both ends.                                                          |
| Vector `where`                   | `dWithin` only                               | Distance is the only predicate that means anything on an embedding; `postgis.md`'s shape, with the metric added.                                       |
| Vector `orderBy`                 | Distance only, plain sort rejected           | The geo bbox stance: a sort that looks meaningful and is not is typed away.                                                                            |
| Metric spelling                  | `'l2' \| 'cosine' \| 'innerProduct' \| 'l1'` | pgvector's own names; `innerProduct` documents the negative-value semantics rather than hiding them behind `similarity`.                               |
| Dimension check                  | Runtime, from `dims`, in the transform       | Types cannot count array length; the transform is the one place every value (fresh compile or cached execution) passes through.                        |
| Projection cast                  | `::text` on both transports                  | One wire shape regardless of json casts or driver-side type parsers. `inet`'s cast appends a full mask, so it reads through `format('%s', …)` (B375).  |
| Equality on a type with no `=`   | Refused at intake; `isNull` alone in types   | The geometric types and `xml` (B374): the identity ops reached Postgres as a raw `42883`; `groupBy`'s wording now refuses them by name.                |
| `--classes` carrier for `Opaque` | `unknown`                                    | The artifact does not carry the codec's type; `json` set the precedent.                                                                                |
| Column codec registry key        | A name the entry chooses (`Codec<Name, …>`)  | One stored type holds many encodings; a name shared by columns is one codec, so their carriers must agree.                                             |
| Column codec base                | Any pulled column, `Raw` its stored form     | `simple-array` is text, a money transformer integer, a boxed document jsonb; `parse` gets what the family already decodes.                             |
| Column codec operators           | Identity only, no sort/aggregate/group/ops   | The stored form orders and sums by its encoding, not by the carrier; an object carrier would read as an op object.                                     |
| Column codec live key            | None                                         | WAL carries the stored form and the operand is a carrier; comparing them would need `serialize` to be canonical, which nothing guarantees.             |

## Edge cases

- **Re-typing an Opaque column as another family** (`blob: Nullable<Json<…>>`
  over an `xml` column) is a type error at the entry's `extends` — the pulled
  spelling is the column's type; a different carrier goes through
  `Opaque<'xml', Shape>` plus a codec.
- **Two columns, one `PgType`, different carriers**: the config's carrier is the
  union; `parse` must return something assignable to it, which is only
  satisfiable when the carriers agree — declare them alike.
- **Domain over a mapped base** (`money_amount AS numeric`): still maps through
  the base (`Decimal`), not `Opaque` — unchanged.
- **Domain over an enum** (`account_tier AS tier`, or a domain over that): maps
  through the enum (`Enum<Tier>`, decode `enum:tier`). Postgres resolves an
  enum's `=`, `<`, `min` and `max` through `anyenum`, which a domain does not
  reach, so every comparison casts the column to its enum
  (`("t0"."tier")::"public"."tier" = $1`) — a relabel an index on the column
  still serves; `ORDER BY` stays on the bare column, which Postgres orders
  natively (B262).
- **`Vector` with no `Dims`** (bare `vector` column): no length check; pgvector
  rejects mismatched operands itself.
- **`null` writes and filters**: `null` bypasses the codec and the dimension
  check (a cast null parameter), as for every family.
- **`in: []`**: `false` (`notIn: []` is `true`), the `anyList` rule.
- **A codec over a json column whose document may be `null`**: `serialize`
  returns `JsonNull` for the JSON `null` document and `null` for SQL `NULL`
  (B360's split). Reading never calls `parse` with `null`: the JSON `null`
  document decodes to `null` as SQL `NULL` does, so the carrier reads `null`.
- **A codec column in a unique selector** (`where: { slug: … }` on a `Unique`
  codec column): the operand goes through `serialize`, like a filter.
- **A codec that is not deterministic** (`serialize` of equal carriers giving
  different stored forms): filters compare stored forms, so `eq` misses — the
  codec's contract, not cosmo's.

## Interactions

- **`scalars.md`**: the recipe; `Opaque` is its first pass-through instance and
  `Vector` its second array-carried one (after `ScalarList`).
- **`cli.md`**: the "tables cosmo can't model yet" edge loses its `unknown` half
  — only PK-less non-views remain unmodelable.
- **`metadata.md`**: `DecodeFamily` and `ColumnMeta.dims`.
- **`custom-columns.md`**: computed distances are `CustomSql`.
- **`subscriptions.md`**: no level-3 keys for either family (canonical-form
  rule).
- **`decorated-classes.md`**: `unknown` / `number[]` carriers (and `unknown` for
  a `Codec` column).
