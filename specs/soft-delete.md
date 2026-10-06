# Soft delete — `DeletedAt<T>`, auto-exclusion, `restore`

## Overview

A **`DeletedAt<T>` column tag** marks a model soft-deletable. On tagged models:

- reads (`findOne`/`findMany`/`count`/`aggregate`/`groupBy`, and nested relation
  reads) **exclude soft-deleted rows by default**, with `withDeleted: true` /
  `onlyDeleted: true` escape hatches everywhere;
- `delete`/`deleteMany` **soft-delete by default** (`SET deletedAt = now()`);
  `force: true` performs a real `DELETE`;
- `restore`/`restoreMany` mirror the singular/bulk split of specs/mutations.md;
- `update`/`updateMany`/`upsert` skip soft-deleted rows unless opted in.

On untagged models every new flag is `never`-blocked (the `pruned` pattern) and
`delete` stays a hard DELETE — the whole surface is invisible unless the column
exists.

## Goals

- `deletedAt: DeletedAt<Date>` declares a **nullable** timestamp (`null` =
  live), auto-managed by delete/restore. Column-local like every other tag; its
  presence is the opt-in.
- Auto-exclusion is a **default, not a wall**: `deletedAt` stays selectable,
  filterable (`where: { deletedAt: { lt: … } }`), sortable — flags override the
  default per query.
- `withDeleted` / `onlyDeleted` are mutually exclusive, available on every read
  op **and** inside nested relation reads
  (`include: { Articles: { onlyDeleted:
  true } }`).
- `restore({ where: UniqueWhere, …projection })` resolves the restored row;
  `restoreMany({ where })` resolves a count, or streams with `stream: true` —
  exactly the mutations.md split. Both exist only on tagged models.
- Uniqueness means **among live rows** (partial unique indexes
  `WHERE "deletedAt" IS NULL` are the documented DDL expectation); a deleted
  row's `slug` is immediately reusable, and `restore` may fail with a
  unique-violation at runtime.

## Non-goals

- **No cascade**: soft-deleting a parent does not touch its children; restore
  restores only the addressed rows. Children of a deleted `Article` remain live
  and reachable — hiding them is the application's modeling choice (tag
  `Comment` too, or filter through the relation).
- **No type-narrowing under `onlyDeleted`** (`deletedAt: Date` instead of
  `Date | null`) — not worth threading the flag into `Result`.
- **No retention/TTL machinery** (auto-purge after N days).
- **No `deletedBy`/audit columns** — cut from the roadmap along with first-class
  revisions ("Revision is just a table").

## Approach

### The tag (`src/types/core.ts`)

```ts
export type DeletedAtTag = { __deletedAt: true };
// Nullability is built in: NULL is the live state.
export type DeletedAt<Type extends Date = Date> = Nullable<
  Type & DeletedAtTag
>;

export type DeletedAtKey<Model> = {
  [K in keyof Model]: NonNullable<Model[K]> extends DeletedAtTag ? K : never;
}[keyof Model];
```

`DeletedAtTag` joins the `Tag` union; the existing `infer U & Tag` catch-all in
`Unwrap` strips it (`Unwrap<DeletedAt<Date>>` is `Date | null`). The key
selector uses `NonNullable` to see through the built-in `| null` — same trap as
nullable `Unique` columns. `[DeletedAtKey<Model>] extends [never]` gates the
entire surface.

### Read-side flags (`src/types/inputs.ts`)

```ts
export type DeletedFilter<Model> = [DeletedAtKey<Model>] extends [never]
  ? { withDeleted?: never; onlyDeleted?: never } // untagged: reject even `false`
  :
    | { withDeleted?: true; onlyDeleted?: never }
    | { withDeleted?: never; onlyDeleted?: true };
```

No flag ⇒ implicit `WHERE deletedAt IS NULL`; `withDeleted: true` ⇒ no implicit
filter; `onlyDeleted: true` ⇒ `WHERE deletedAt IS NOT NULL`. An explicit
`where: { deletedAt: … }` composes with (does not replace) the implicit filter —
to query deleted rows by deletion time, combine `onlyDeleted: true` with the
condition.

Carriers: `FindOneQuery`, both `FindManyQuery` branches, `CountQuery`,
`AggregateQuery`, `GroupByQuery`, and the mutation queries below. Nested
relation reads get the flags via `Include`/`Select`: the to-many branch embeds
`OffsetFindManyQuery<T>` (inherits for free); the to-one branch's
`SelectOmitInclude<…>` gains `& DeletedFilter<…>`.

### Delete verbs (`src/types/query.ts`)

```ts
export type HardDelete<Model> = [DeletedAtKey<Model>] extends [never]
  ? { force?: never } // untagged: hard-deletes unconditionally, flag rejected
  : { force?: true };

export type DeleteQuery<Model> =
  & QueryCommon<Model>
  & DeletedFilter<Model>
  & HardDelete<Model>
  & { where: UniqueWhere<Model>; stream?: never; continueOnError?: never };
// DeleteManyQuery identically gains DeletedFilter + HardDelete, keeping its
// BulkMutationMode / PartitionPruning intersections.
```

- Tagged, no flags: soft delete, addressing live rows only.
- `force: true`: hard DELETE, still live rows only.
- `force: true, withDeleted: true`: hard DELETE addressing all rows — the
  **purge** spelling for physically removing already-soft-deleted rows.
- `withDeleted`/`onlyDeleted` without `force` re-scope which rows the soft
  delete addresses (re-deleting a deleted row is a timestamp no-op: the write is
  `deletedAt = coalesce(deletedAt, now())`, so the first deletion time stands
  and a purge by age still sees the row's real age — B129; the singular form
  still reports not-found if `where` matches nothing visible).

### Restore verbs (`src/types/query.ts`, `src/types/client.ts`)

```ts
export type RestoreQuery<Model, Lang, HasI18n> =
  & QueryCommon<Model, Lang, HasI18n> // projection + lang (specs/i18n.md)
  & {
    where: UniqueWhere<Model>; // addresses soft-deleted rows only
    withDeleted?: never; // the verbs partition the row space — no flags
    onlyDeleted?: never;
    pruned?: never; // pruning is bulk-only (specs/mutations.md)
  };
export type RestoreManyQuery<Model, Lang, HasI18n> =
  & BulkMutationMode<Model>
  & PartitionPruning<Model>
  & I18nLang<Lang, HasI18n>
  & { where: Where<Model>; withDeleted?: never; onlyDeleted?: never };
```

Visibility flags and singular `pruned` are tombstoned, not omitted — a dead knob
must fail to compile, never silently no-op. `ModelClient` grows the pair
conditionally, the same trick that puts `$refresh` only on materialized views
(specs/views.md): `unknown` (identity under intersection, members absent) when
`[DeletedAtKey<Model>] extends [never]`, else `{ restore; restoreMany }`.

`restore` sets `deletedAt = NULL`, resolves the projected row (not-found like
singular `update`); `restoreMany` counts. Restore addresses **only deleted
rows** — restoring a live row is a not-found, no flag needed (delete sees live,
restore sees deleted).

### Updates and upsert

`UpdateQuery`, `UpdateManyQuery`, `UpsertQuery` gain `DeletedFilter<Model>`:
soft-deleted rows are invisible to updates by default; `withDeleted: true` opts
in (e.g. fixing data on archived rows). For `upsert`, visibility decides the
branch: a deleted row without `withDeleted` looks missing, so **create** runs —
which can then hit a live-scoped unique conflict only if a live row also holds
the key (see edge cases).

### Payload exclusion (`src/types/inputs.ts`)

`deletedAt` is **not writable through payloads**: `CreatePayload`/
`UpdatePayload` add `DeletedAtKey<Model>` to their existing `CustomKey<Model>`
omission. Rows are born live; delete/restore own every transition. Reads are
untouched — the column appears in `DefaultResult` as `Date | null`.

### Model-author syntax (`tests/models.ts`)

```ts
interface Article {
  id: PKey<Auto<Numeric<number>>>;
  // …
  deletedAt: DeletedAt<Date>;
}
```

`Article`'s `Comments` stay untouched by design — the no-cascade decision made
visible.

### Client-surface examples

```ts
// Default read excludes deleted rows; escape hatches, top-level and nested:
const live = await client.article.findMany({});
const trash = await client.article.findMany({
  onlyDeleted: true,
  orderBy: { deletedAt: 'desc' },
});
const user = await client.user.findOne({
  where: { id: 1 },
  include: { Articles: { onlyDeleted: true } },
});

// Soft delete, hard delete, purge:
const archived = await client.article.delete({ where: { id: 1 } });
await client.article.delete({ where: { id: 2 }, force: true });
const purged: number = await client.article.deleteMany({
  where: { deletedAt: { lt: new Date('2025-01-01') } },
  onlyDeleted: true,
  force: true,
});

// Restore:
const back = await client.article.restore({
  where: { slug: 'hello-world' },
  select: { id: true, title: true },
});
const n: number = await client.article.restoreMany({ where: { userId: 7 } });

// Compile errors:
client.user.delete({ where: { id: 1 }, force: true }); // untagged model
client.article.findMany({ withDeleted: true, onlyDeleted: true }); // exclusive
client.article.restore; // absent on untagged models
client.article.create({ data: { deletedAt: new Date() /* … */ } }); // not writable
```

## Decisions

| Decision           | Choice                                               | Why                                                                                                                                       |
| ------------------ | ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Opt-in mechanism   | `DeletedAt<T>` column tag                            | Column-local like every existing tag; key selector gates the surface. Rejected a model-level brand — the column must exist anyway.        |
| Default delete     | Soft on tagged models; `force: true` hard-deletes    | The tag is the intent declaration; making destruction explicit is the feature's point. Rejected per-call `soft: true` and separate verbs. |
| Flag placement     | All read ops + nested relation reads + update/delete | A default you can't locally override breeds raw-SQL escapes; `deletedAt` stays queryable for the same reason.                             |
| Restore surface    | `restore`/`restoreMany`, full mutations.md mirror    | Singular/bulk + `stream` split is settled house grammar.                                                                                  |
| Update visibility  | Deleted rows excluded; `withDeleted` opts in         | Mutating what reads can't see is a footgun; opt-in keeps archived-data fixes possible.                                                    |
| Uniqueness scope   | Live rows only (partial unique indexes)              | Blocking a slug forever behind invisible rows is worse; the restore-conflict is accepted and documented.                                  |
| Cascade            | None                                                 | A per-relation cascade config is its own spec; children staying live is predictable and composes with tagging children directly.          |
| `deletedAt` writes | Excluded from create/update payloads                 | The verbs own the lifecycle; payload writes would bypass restore's not-found/conflict semantics.                                          |
| Purge spelling     | `force: true` + `withDeleted`/`onlyDeleted`          | Composes from existing pieces instead of a fourth verb.                                                                                   |

## Edge cases

- **Live-scoped uniques** (B251; user decision 2026-10-02: runtime refusal).
  `pull` reads a partial unique index whose predicate is exactly
  `<column> IS
  NULL` as `Unique` (and records the column in the cache,
  `uniquesWhereNull`); `generate` lists the group in `ModelMeta.liveUniques`
  when that column is the `DeletedAt` one; otherwise such a key repeats among
  the rows outside the index, and `generate` leaves the group out of the
  artifact with a warning (not a refusal: `pull`'s scaffold tags no `DeletedAt`,
  and the cardinality guard still stops a write that addresses two rows). A full
  unique on the same columns wins over a partial one. The singular writes
  (`update`, `upsert`, `delete`, `restore`) refuse a selector that is exactly a
  live-scoped group when they reach deleted rows — `withDeleted`, `onlyDeleted`,
  or `restore` itself — before any SQL: there the key may repeat, and the
  cardinality guard caught it only once it did, under a message about a dropped
  constraint. Not a type-level refusal: the selector type would have to read a
  sibling flag of the same object. `createMany({ onConflict })` on such a target
  carries the index predicate.
- **Restore into a unique conflict**: delete `slug: 'x'`, create a new live
  `'x'`, restore the old row ⇒ runtime unique-violation. Documented, not typed.
- **Upsert on a soft-deleted row** (no `withDeleted`): looks missing ⇒ create
  branch ⇒ with live-scoped uniques the create succeeds, leaving a deleted and a
  live row sharing the key (legal by design). With `withDeleted: true` the
  update branch fires on the deleted row (no implicit restore).
- **Singular delete/restore no-match** follows mutations.md: it rejects with
  `NotFoundError` (`errors.md`), whose message names the visibility default — a
  row that default hides counts as missing.
- **`connect` targets live rows only**: connecting a deleted row is a runtime
  not-found; no `withDeleted` inside `connect` — restore first.
- **Cursor anchored on a row that gets soft-deleted** behaves like the
  deleted-anchor case in specs/pagination.md; no new machinery.
- **Relation `_count`** (specs/aggregates.md) counts live rows on tagged
  relations; the filtered-count object carries the same nested `DeletedFilter`.
- **A to-one relation to a soft-deletable target is `| null`** (B332): a deleted
  target reads `null` in an include, a `select` and at every depth, whatever the
  foreign key's nullability, so `Result` types a `BelongsTo` / `HasOne` whose
  target has a `DeletedAt` key as `| null` unless the relation's argument says
  `withDeleted: true` (`onlyDeleted: true` keeps it: a live target reads `null`
  there). `comment.Author.name` compiled and threw on the first comment whose
  author was deleted. Breaking for code that read through such a relation
  unguarded, which is the point — the compiler names every read that needs the
  check. A to-many relation is unchanged: a deleted row is simply absent.
- **Ordering through a to-one relation** (`orderBy: { Author: { name } }`) reads
  a live target only. A soft-deleted target is absent to the order key as it is
  to a filter (`{ Author: null }`) and to an include (`Author: null`), so it
  sorts as NULL under the key's nulls placement (B113; it sorted by the deleted
  row's column before).
- **Aggregates/groupBy** exclude deleted rows by default; `groupBy` with
  `onlyDeleted: true` + `by: ['deletedAt']` is a valid trash report.
- **Views over soft-deletable tables** are separate models with no tag — nothing
  is auto-filtered; the view's own SQL decides.
- **i18n interplay** (specs/i18n.md): translation rows have no `deletedAt` of
  their own; parent visibility governs. Hard-deleting the parent cascades
  translation rows at the DB level.
- **`DeletedAt` on multiple columns** of one model: the key selector yields a
  union and every derived surface misbehaves — declared invalid, one column per
  model (not enforced by types; same stance as duplicate `PartitionKey`).

## Runtime

- `generate` rejects a `DeletedAt` column whose decode is not `date`, and one
  the database declares NOT NULL: a live row is one where the column `is null`,
  so NOT NULL reads every row as deleted and `restore` cannot clear it.
  `DeletedAt<…>` already wraps its carrier in `Nullable`, so a pulled NOT NULL
  column is one the compiler rejects too — the message names the model, the
  property and the rule instead (backlog B71).
- Implicit `IS NULL`/`IS NOT NULL` predicate injection, `now()` sourcing, and
  partial unique index DDL (`WHERE "deletedAt" IS NULL`) are runtime/migration
  responsibilities.
- Cascade/propagation config stays out (product decision). First-class revision
  capture / `restore(revisionId)` was cut from the roadmap — "Revision is just a
  table" (see `tests/models.ts`) is the supported modeling.
- Typed errors for restore come from the general surface (`errors.md`): no match
  is `NotFoundError`, and a restore into a unique conflict is
  `UniqueViolationError`, whose `props` name the colliding key.
