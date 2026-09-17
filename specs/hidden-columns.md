# Hidden columns

`Hidden<Type>` marks a column that no default projection reads. A password hash,
an API secret, an internal note: the column stays a first-class column —
filterable, sortable, writable, selectable — but a read that did not ask for it
by name never carries it, at any depth, in any verb.

The problem it solves: without it every read of such a model has to enumerate
its projection (`select: { … }`) forever, and the one place someone forgets is
the place the secret leaks into a log, a JSON response or a cache.

## Type surface

```ts
export type HiddenTag = { __hidden: true };
export type Hidden<Type> = Type & HiddenTag;
export type HiddenKey<Model> = // NonNullable-rescued KeyOfType
```

Declared on the entry model, re-declaring the pulled column — the same move
`UpdatedAt` / `Version` / `Unique` use:

```ts
export interface User extends UsersBase {
  passwordHash: Hidden<string>;
  resetToken: Nullable<Hidden<string>>; // nullable — either order works
}
```

`Hidden` is orthogonal to every other tag and composes by intersection:
`Hidden<UUID<string>>`, `Hidden<Unique<string>>`, `Hidden<Json<Secrets>>` keep
their family's operators and their carrier. Nullability composes in either order
— every tagger keeps the null arm outside the intersection (the `DeletedAt`
rule, generalized in backlog B46), so `Nullable<Hidden<T>>` and
`Hidden<Nullable<T>>` are one type.

## Semantics

**Default projections drop it.** `Result<Model>` — the no-`select` row — omits
every hidden key, exactly as it already omits `Custom` / `CustomSql` (opt-in, so
a plain read implies no resolver round-trip) and `TsVector` (never in any
result). That one exclusion covers every surface built on the default row:

| Surface                                        | Carries a hidden column?                     |
| ---------------------------------------------- | -------------------------------------------- |
| `findOne()` / `findMany()` / `$raw(source)`    | no                                           |
| `create` / `update` / `delete` / `upsert` rows | no                                           |
| `include: { Rel: true }`, nested defaults      | no                                           |
| `omit: { … }` (default minus omissions)        | no                                           |
| live `data` emissions, streams, pages          | no                                           |
| `select: { passwordHash: true }` (any depth)   | **yes** — asking by name is the escape hatch |

**Everything else is unchanged.** A hidden column filters (`where`), sorts
(`orderBy`), aggregates (`_min` / `_max` / `_count`), groups (`by`), anchors a
cursor when it is unique, and is written by `create` / `update` like any column.
`omit` still accepts it (a no-op — it is already out). Custom resolver `deps`
may name it: deps are explicit selects, and they never widen the caller's
result.

**Live queries.** A hidden column is absent from the compiled statement, so it
is absent from the statement's footprint (`specs/subscriptions.md`
"Registration"): a transaction that touches only hidden columns marks nothing,
and a default-projection subscription does not refresh. A subscription that
selects the column reads it, footprints it, and refreshes on its change like any
other. Share groups compute a projectionless member's props from the same rule,
so a superset statement never re-introduces the column.

**Runtime intake.** `generate` records the tag as `ColumnMeta.hidden`
(`specs/metadata.md`); the artifact format version does not change — an older
runtime reading a newer artifact simply projects the column, which is why the
source-hash drift check is what guards the pair.

## Rejected at generate

`cosmo generate` fails on:

- **`Hidden` on a primary-key column.** Row identity has to ride every
  projection: the live cursor surface derives its cursors from the primary key,
  membership and dedup extract keys from raw rows, and app resolvers batch by
  it. A hidden primary key would make a default read identity-less.
- **`Hidden` on a `Custom`, `CustomSql` or `TsVector` column.** The first two
  are already opt-in and the third is never in a result; the tag would be a
  silent no-op.

## Non-goals

- **No client-level `omit` map** (`createClient({ omit: { user: { … } } })`,
  Prisma's shape). TypeScript has no partial type-argument inference, and
  cosmo's clients name their models explicitly (`createClient<Models, Lang>`),
  so the map could only reach the type layer as a third written-out type
  argument — a cost on every call site for a per-instance flexibility that
  `select` already covers. The declaration belongs with the column.
- **No per-query un-hide flag** (`omit: { passwordHash: false }`). `select` is
  the escape hatch, and one way to reach a column is enough.
- **`--classes` still declares the column.** A shape class describes the model's
  columns, not one query's projection — the same stance it takes for `Custom`
  columns. A GraphQL or DTO consumer exposes the fields it wants.
- **No DB-side declaration.** `pull` emits what Postgres knows; hidden is an
  application decision, so it lives in the entry model.
