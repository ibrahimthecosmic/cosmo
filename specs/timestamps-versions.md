# `UpdatedAt` and `Version` — cosmo-maintained columns and optimistic locking

## Overview

Two columns nearly every table carries have had no spelling beyond "the database
maintains it": an `updated_at` timestamp (a trigger, or forgotten on every
update path that bypasses it) and a `version` counter for optimistic locking
(hand-written `where version = $n` guards, easy to skip). This spec gives both a
tag. Tagged columns are **owned by cosmo**: excluded from payloads, written on
every create and update the client compiles, and — for `Version` — usable as a
guard on the singular verbs that fails with a typed error when the row has moved
on.

## Goals

- `UpdatedAt<Date>` — set to `now()` on create (unless the row supplied one — it
  cannot, see payloads) and on **every** update-kind mutation cosmo compiles:
  `update`, `updateMany`, `upsert`'s update branch, soft `delete`/`deleteMany`,
  `restore`/`restoreMany`, the stream forms, and translation-only updates (the
  model changed) — **unless the payload sets no column** (B218, below).
- `Version<number>` — `1` on create, `+ 1` on every update-kind mutation; an
  optional **`ifVersion`** on the singular verbs (`update`, `upsert`, `delete`,
  `restore`) adds `version = $expected` to the row addressing and raises
  `VersionConflictError` when the row exists but its version differs.
- Both stay readable and filterable like any column; both vanish from
  `CreatePayload` and `UpdatePayload`.
- No triggers, no DB defaults required (a DB default keeps working — cosmo's
  values simply win on the paths it compiles).

## Non-goals

- **No writes outside cosmo are covered.** A raw `UPDATE` through `$execute`
  neither touches `updated_at` nor bumps `version`; that is what a trigger is
  for, and the two compose (cosmo's `now()` and a trigger's `now()` agree).
- **No `ifVersion` on bulk verbs.** A bulk mutation has no single row to
  conflict on; `where: { version: n }` is an ordinary filter there and the count
  says how many rows still had it.
- **No `createdAt` tag.** `Auto<Date>` over a `default now()` column is already
  the spelling; nothing cosmo-side is needed.
- **No retry of its own.** `VersionConflictError` tells the caller to reload.
  The transaction retry policy (`transactions.md` "Retry", B19) is for
  serialization failures and deadlocks; `retry.on` can add this class for a
  callback that reloads before it writes.
- **No version on i18n shadow rows.** The parent row's version covers the model;
  translation writes bump it.

## Approach

### Tags (`core.ts`)

```ts
export type UpdatedAtTag = { __updatedAt: true };
export type VersionTag = { __version: true };

/** A timestamp cosmo sets on create and every update. Auto is built in —
 * the caller never writes it. */
export type UpdatedAt<Type extends Date = Date> = Type & UpdatedAtTag & AutoTag;
/** An optimistic-lock counter cosmo sets to 1 on create and increments on
 * every update. Auto is built in. */
export type Version<Type extends number = number> =
  & Numeric<Type>
  & VersionTag
  & AutoTag;

export type UpdatedAtKey<Model> = KeyOfType<Model, UpdatedAtTag>;
export type VersionKey<Model> = KeyOfType<Model, VersionTag>;
```

Both tags join `Tag`; the `infer U & Tag` catch-all strips them
(`Unwrap<UpdatedAt>` is `Date`, `Unwrap<Version>` is `number`). `AutoTag` is
part of the tagger so a pulled `Auto<Date>` / `Auto<Numeric<number>>` column can
be re-declared as `UpdatedAt<Date>` / `Version<number>` in the entry through
plain `extends` (the phantom-carrier lesson of `extensible-scalars.md`: the
override must be a subtype of the pulled type).

### Payloads (`inputs.ts`)

`UpdatedAtKey<Model>` and `VersionKey<Model>` join the `CreatePayload` and
`UpdatePayload` omission lists (beside `Custom`, `DeletedAt`, `TsVector`): the
columns are cosmo's. Reads show them; `where`/`orderBy` take them as the plain
`Date` / `number` they unwrap to; `select` may pick them.

### `ifVersion` (`query.ts`)

```ts
type VersionGuard<Model> = [VersionKey<Model>] extends [never]
  ? { ifVersion?: never }
  : { ifVersion?: number };

// UpdateQuery, UpsertQuery, DeleteQuery, RestoreQuery gain `& VersionGuard<Model>`.
```

A model without a `Version` column never-blocks the key (the `DeletedFilter`
pattern).

### Errors (`errors.md`, `errors.ts`)

```
CosmoError
├── NotFoundError
├── VersionConflictError   ifVersion given, the row exists, its version differs
└── DatabaseError …
```

`VersionConflictError` carries `model`, `verb`, `expected` (the `ifVersion`
value). Message:
`cosmo: post.update: expected version 3 but the row has moved on — reload and retry`.
It is a `CosmoError`, not a `DatabaseError`: no driver error is involved;
`retryable` is not claimed (a blind retry would clobber the other writer).

### Model-author syntax

```ts
// pull emits Auto<Date> / Auto<Numeric<number>> for columns with defaults;
// the entry elects them:
export interface Post extends PostsBase {
  updatedAt: UpdatedAt<Date>;
  version: Version<number>;
}
```

### Client-surface examples

```ts
const post = await client.post.create({ data: { slug: 'a', authorId: 1 } });
post.version; // 1
post.updatedAt; // now()

const next = await client.post.update({
  where: { id: post.id },
  ifVersion: post.version,
  data: { slug: 'b' },
});
next.version; // 2, updatedAt advanced

try {
  await client.post.update({
    where: { id: post.id },
    ifVersion: 1, // stale
    data: { slug: 'c' },
  });
} catch (error) {
  if (error instanceof VersionConflictError) {
    /* reload, merge, retry */
  }
}

// Every update path bumps: soft delete, restore, translations, bulk.
await client.post.delete({ where: { id: post.id } }); // version 3
await client.post.restore({ where: { id: post.id } }); // version 4
await client.post.updateMany({
  where: { authorId: 1 },
  data: { tags: { push: 'x' } },
});

// Compile errors:
client.post.create({ data: { slug: 'a', authorId: 1, version: 5 } }); // cosmo owns it
client.post.update({ where: { id }, data: { updatedAt: new Date() } }); // likewise
client.author.update({ where: { id }, ifVersion: 1, data: {} }); // Author has no Version
client.post.updateMany({ where: {}, ifVersion: 1, data: {} }); // singular verbs only
```

## Runtime

### `generate` (`extract.ts`, `metadata.md`)

- `ModelMeta` gains `updatedAt?: string` and `version?: string` — the property
  keys carrying the tags (the `deletedAt` precedent).
- `generate` rejects an `UpdatedAt` column whose decode is not `date` and a
  `Version` column whose decode is not `number`
  (`cosmo: post.version: Version
  needs an integer column, got 'text'`), and a
  `Version` column the database leaves nullable: the counter advances with
  `version = version + 1`, which is `NULL` on a `NULL` row, and `ifVersion` then
  matches nothing. `Version<…>` is itself never nullable, so the declaration is
  assignable to the nullable column and the compiler says nothing (backlog B71).

### Mutations (`mutate.ts`)

- **Create** (`compileCreate`, `compileCreateMany`, `upsert`'s create branch,
  nested creates): when the model has `updatedAt`, the insert's column list
  gains it with `now()`; when it has `version`, with `1`. (Payloads cannot carry
  either, so there is nothing to merge with.)
- **The stamp** (`mutate.ts#nowFor`, B212) is `now()` for a `timestamptz`
  column. A naive `timestamp` holds the UTC wall clock (`scalars.md` "Naive
  timestamps"), and `now()` converts to it in the session's `TimeZone`, so a
  naive column gets `(now() at time zone 'UTC')` and a `date` column
  `(now() at time zone 'UTC')::date`. The soft-delete `DeletedAt` stamp
  (`soft-delete.md`) is chosen the same way. Wherever the text below says
  `now()`, it means this stamp.
- **Update-kind actions** in `mutateRows` (`update`, `softDelete`, `restore`):
  the SET list gains `updated_at = now()` and `version = version + 1` before the
  caller's assignments — so a data-only-translations update still emits the root
  update.
- **An empty payload is a read** (B218). An `update` whose payload sets no root
  column — no scalar, no belongsTo `connect`, no translated value — stamps
  nothing and emits no UPDATE: the root is read from `sel`, so the row comes
  back, `NotFoundError` still fires on a miss, and `ifVersion` checks the
  version without bumping it (a stale guard still conflicts). This covers
  `update({ data: {} })`, `upsert({ update: {} })` (the find-or-create idiom:
  Prisma runs only SELECTs for it) and `updateMany({ data: {} })`, which returns
  the matched count. Nested writes under an empty root payload still run and
  leave the root unstamped. Before, every one of these took a row lock, advanced
  `updatedAt` and `version`, refreshed every live query reading the row, and
  failed a concurrent `ifVersion` edit though nothing had changed.
- **`ifVersion`**: `uniquePredicate` is joined by `version = $ifVersion` in the
  `sel` addressing. `closeSingular`'s spine gains `__present` —
  `exists(select 1
  from <table> where <unique where> [and visibility])` —
  computed only when `ifVersion` is present (a shape bit). `executeSingular`:
  `__found` false and `__present` true ⇒ `VersionConflictError`; both false ⇒
  `NotFoundError`. For `upsert`, a conflict is a conflict (the create branch
  must not run: the create guard already keys on the update having matched; with
  `ifVersion` it keys on `__present` instead — a present row with the wrong
  version creates nothing and throws).
- Self-write images are unaffected (they image the written rows); live queries
  see the touched columns as changed columns like any other.

### Statement cache

`ifVersion` is a value (`['ifVersion']`); its presence selects the extra
predicate and the `__present` column, which the shape key already reflects
(present keys are shape bits).

## Decisions

| Decision                    | Choice                                                             | Why                                                                                                                                       |
| --------------------------- | ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Auto built into the taggers | `UpdatedAt` / `Version` include `AutoTag`                          | The entry re-declares a pulled `Auto<…>` column; the override must be a subtype, and the caller indeed never writes them.                 |
| Guard spelling              | `ifVersion` beside `where`                                         | `UniqueWhere` is exactly-one-selector by construction; threading an optional extra key through its branches would fight that shape.       |
| Conflict vs not-found       | `__present` spine column                                           | Two failures with two remedies (reload vs. give up); one `exists` on the unique key tells them apart inside the same statement.           |
| Which verbs bump            | Every update-kind action that sets a column, translations included | A version that survives a soft delete or a translation edit would let a stale writer clobber a changed row.                               |
| Bulk `ifVersion`            | Not offered                                                        | No single row to conflict on; `where: { version: n }` + the count is the honest bulk spelling.                                            |
| Initial version             | `1`, written by cosmo                                              | "Born at 1" without a DB default; a DB default that says otherwise loses on cosmo's paths, which is the documented rule for both columns. |
| Error class                 | `VersionConflictError extends CosmoError`                          | No driver error involved; a `ConcurrencyError` (40001) would claim `retryable`, which a blind retry here would abuse.                     |
| Decode requirements         | `date` / `number` only, `Version` NOT NULL                         | `now()` into a non-timestamp or `+ 1` into a non-integer is a runtime error; `+ 1` on a NULL counter is no error at all, which is worse.  |

## Edge cases

- **`ifVersion` on a soft-deleted row without `withDeleted`**: the row is hidden
  by visibility, `__present` is false ⇒ `NotFoundError`, as any singular verb.
- **`upsert` with `ifVersion` and no row**: `__present` false ⇒ the create
  branch runs (version `1`), no error — the guard only speaks when a row exists.
- **`restore` with `ifVersion`**: the addressing is "soft-deleted rows"; a live
  row is `__present` false ⇒ `NotFoundError` (restore's usual answer).
- **Nested creates/updates through relations**: the target model's own tags
  apply (the insert/SET builders are shared).
- **A trigger also maintaining `updated_at`**: both write `now()` in the same
  transaction — identical values.

## Interactions

- **`soft-delete.md`**: delete/restore are update-kind actions here.
- **`mutation-payloads.md`**: the omission lists grow by two keys.
- **`errors.md`**: one new class under `CosmoError`.
- **`statement-cache.md`**: `ifVersion` presence as a shape bit.
- **`extensible-scalars.md`**: the subtype rule for entry overrides.
