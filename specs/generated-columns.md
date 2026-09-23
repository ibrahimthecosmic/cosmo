# Generated columns

`Generated<Type>` marks a column the **database** computes — a stored generated
column (`GENERATED ALWAYS AS (…) STORED`), or any column a trigger owns. It
reads, filters, sorts and groups like every other column, and no payload may
write it.

The problem it solves: `Auto<Type>` says "optional on create" — a default the
caller may override. A generated column is not optional, it is **refused**:
Postgres answers `428C9 cannot insert a non-DEFAULT value into column "total"`,
and on update `428C9 column "total" can only be updated to DEFAULT`. Before this
tag, `pull` spelled such a column `Auto<…>`, so the type layer accepted a write
that could never succeed (backlog B52).

## Type surface

```ts
export type GeneratedTag = { __generated: true };
export type Generated<Type> = Tagged<Type, GeneratedTag & AutoTag>;
export type GeneratedKey<Model> = // NonNullable-rescued KeyOfType
```

`pull` emits it for every column with `pg_attribute.attgenerated <> ''`, in the
`Auto` slot of the house tag order:

```ts
export interface OrderLinesBase {
  id: PKey<Auto<Numeric<number>>>;
  quantity: Numeric<number>;
  unitPrice: Decimal;
  total: Generated<Nullable<Decimal>>;
}
```

`AutoTag` rides along, so the metadata's `auto` flag is unchanged and an entry
may still re-declare the column as `Auto<…>` (a widening the checker accepts).
The tag composes with every other tag and with nullability in either order —
`Nullable<Generated<T>>` and `Generated<Nullable<T>>` are one type (the
`DeletedAt` rule, generalized in backlog B46).

A **generated tsvector** keeps its own `TsVector<…>` spelling: that tag already
keeps the column out of every payload and every result.

## Semantics

**Reads are unchanged.** The column is in the default projection, in `select`,
in `include`d relations, in live emissions, in streams. `Result` gives it the
carrier and the nullability the column has.

**Filters are unchanged.** `where`, `orderBy`, `by` / `having`, aggregates, and
— when it also carries `Unique` — `UniqueWhere`. A generated business key is a
perfectly good way to address a row.

**Writes are gone.** `CreatePayload` and `UpdatePayload` drop every
`GeneratedKey`, the `Auto` half included (an `Auto`-tagged column otherwise
re-enters there, the way `UpdatedAt` / `Version` would). The same rule covers
nested writes, `upsert`, `createMany` and `updateMany`, because each is built
from those two payload types.

**The runtime says so too.** Reaching the compiler from untyped (plain JS) code,
a generated column in `data` raises
`cosmo: column <model>.<prop> is a generated column — the database computes it`
before any statement is built, and `createValidators` reports the key as owned
rather than unknown (`specs/validators.md`).

**Live queries.** A generated column is an ordinary column in the footprint: a
statement that reads it refreshes when it changes. Postgres writes the computed
value in the same row image as its inputs, so no extra transaction is involved.

## Runtime intake

`generate` records `ColumnMeta.generated` (`specs/metadata.md`) — from the
introspection cache, **or** from the tag when an entry declares it. Declaring
`Generated<…>` on a column Postgres calls ordinary is the supported way to say
"a trigger owns this": cosmo then never writes it, and the artifact records it
as generated.

## Non-goals

- **No expression in the type layer.** Postgres owns the expression; cosmo
  records that the column is computed, not how. A change to the expression is a
  migration, not a model edit.
- **Nothing specific to virtual generated columns.** Postgres 18 added them (and
  made them the default when `GENERATED ALWAYS AS` names neither kind); the tag
  needed no change — `pull` reads `attgenerated = 'v'` through the same test,
  and such a column is read like any other and refused on write (measured on
  18.6, 2026-09-23). What differs is replication: no publication can carry a
  virtual column, so a live query that reads one is never proved unaffected by
  an update (`subscriptions.md` "Matching a change to subscriptions"), and
  `subscription-setup --replica-identity-full` skips its table, since Postgres
  18 refuses `UPDATE` and `DELETE` under a FULL identity holding a column no
  publication publishes (`cli.md`, backlog B82). A stored generated column is
  published on 18 (`publish_generated_columns = stored`) and never before.
- **No write-through.** There is no "write the inputs and let cosmo compute it"
  mode: the inputs are ordinary columns and the caller writes those.
- **`--classes` still declares the field.** A shape class describes the model's
  columns, as it does for `Custom` and `Hidden` ones.
