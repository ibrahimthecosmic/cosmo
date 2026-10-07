# Unique columns — `Unique<T>` and compound uniques

Status: **implemented** — `src/types/core.ts`, `src/types/inputs.ts`.

## Overview

Before this spec, "unique" meant "primary key": `UniqueWhere<Model>` — the
anchor for cursor pagination (specs/pagination.md) and the `where` of every
singular mutation (`update`, `delete`, `upsert`) — was exactly the full PK, and
relation `connect` took a general `Where<Ref>` filter that could match any
number of rows. There was no way to declare a `UNIQUE` column or constraint.

This spec adds a **`Unique<T>` column tag** with an optional **group label** for
compound uniques, widens `UniqueWhere` from "the PK" to "exactly one unique
selector", and switches every relation `connect` to unique keying. `UniqueWhere`
was designed as the single widening point (specs/pagination.md); cursor anchors,
`upsert`, and singular `update`/`delete` inherit the widening with no change to
their own surfaces.

## Goals

- `Unique<Type>` declares a single-column unique; `Unique<Type, 'label'>` puts
  the column in a named compound group — columns sharing a label form one
  `UNIQUE (…)` constraint. Column-local, like every existing tag.
- A column can be in **several** constraints at once, so the label parameter
  takes a union: `Unique<Type, 'a' | 'b'>` puts it in both groups, and
  `Unique<Type, '' | 'a'>` makes it its own single-column unique beside a
  compound one. Every group the column names addresses a row on its own.
  (Revised 2026-09-17, backlog B49. The original rule was one label per column,
  on the grounds that overlapping constraints are rare and that union labels
  would force every group derivation to distribute. Both premises were measured
  false: cosmo's own `subscription-setup --tenant-key` creates an overlapping
  index on every tenant-keyed table that already had a business key, and the
  derivations already distributed — two `extends` changed direction and `Unwrap`
  needed nothing. Keeping one label made `pull` record groups that are false,
  e.g. `UNIQUE (a, b)` + `UNIQUE (a, c)` recorded as a group over `b` alone.)
- `UniqueWhere<Model>` becomes a union of selector branches: the full PK, any
  one single-column unique, or all columns of one compound group. Exactly one
  selector — mixing two, or supplying part of a compound, is a compile error.
- Every relation `connect` (`belongsTo`, `hasOne`, `hasMany`, both `through`
  forms) takes `UniqueWhere<Ref>` instead of `Where<Ref>`. To-many `connect`
  takes an array (one unique selector per row to attach).
- Nullable unique columns are valid selectors with `null` stripped from their
  value type — `{ handle: null }` never identifies one row. The runtime refuses
  one that reaches it anyway (a JS caller, an `as any`, a selector built from
  request input) as `invalid-query` naming the column, on every verb that takes
  a unique selector, before any SQL (B353): compiled as `is null` it picked one
  of several NULL rows.
- The brand is invisible everywhere else: results, payloads, `orderBy`, and
  operators see the plain unwrapped type, exactly as with `PKey`/`FKey`.

## Non-goals

- **No `findUnique` method** — `findOne` already covers point reads; the read
  surface is unchanged. Cursor mode picks up unique anchors for free.
- **No Prisma `AtLeast` filter-hybrid** — extra conditions belong in `where`
  (specs/pagination.md).
- **No named-object compound spelling** (`{ userTitle: { userId, title } }`).
  Compounds are flat, matching how composite PKs already spell in `UniqueWhere`.
  The group label never appears in the query surface.
- No DDL/index concerns (`NULLS NOT DISTINCT`, partial/functional unique
  indexes, `citext` case-insensitivity) — runtime/introspection scope.
  `NULLS NOT DISTINCT` (PG 15+) in particular is not introspected, so `null`
  stays refused even in a group where Postgres treats NULL as a key (_decided
  2026-10-07_, B353).

## Approach

### The tag (`core.ts`)

```ts
export type UniqueTag<Group extends string = string> = {
  __unique: true;
  __uniqueGroup: Group;
};
export type Unique<Type, Group extends string = ''> = Type & UniqueTag<Group>;
```

- The **tag default is wide** (`string`, the relation tags' trick) so every
  concrete group matches bare `UniqueTag` in selectors; the **tagger defaults to
  `''`**, the reserved label meaning "its own single-column group".
- `UniqueTag` joins the `Tag` union (so `UnwrapModel`'s `Omit` path and
  `UnionToIntersection<Tag>` see its keys).
- **`Unwrap` needs a dedicated branch**: the `infer U & Tag` catch-all only
  strips a tag identical to a union constituent, so a parameterized
  `UniqueTag<'userTitle'>` never matches the bare `UniqueTag` member and the
  brand would leak into results/payloads (making `create` uncallable). Fix is a
  two-step infer-then-strip, alongside the relation-tag branches:

  ```ts
  : _Wrapped extends UniqueTag<infer G>
    ? _Wrapped extends infer U & UniqueTag<G> ? Unwrap<U, Till> : _Wrapped
  ```

Key selectors follow the `PKeyKey` conventions (`NonNullable` rescues nullable
unique columns, which a plain `extends` would drop): `UniqueKey<Model>` (all
tagged keys), `SingleUniqueKey<Model>` (keys whose group is `''`),
`UniqueGroup<Model>` (the distinct non-`''` labels), and
`UniqueGroupKeys<Model, G>` (keys in group `G`). A column's labels are a
**set**, so the last two ask membership, not equality —
`'' extends UniqueGroupOf<…>` and `G extends UniqueGroupOf<…>`. `UniqueGroup`
already flattens: the mapped type's index access unions the per-key label
unions, and `Exclude` distributes over the result.

### `UniqueWhere` (`inputs.ts`)

One branch shape serves all three selector kinds — the selector's columns
required, plain-valued, non-null; every other model key `never`-blocked (the
established generic-inference guard):

```ts
type UniqueBranch<Model, S extends keyof Model> =
  & { [K in S]-?: NonNullable<Unwrap<Model[K]>> }
  & { [K in Exclude<keyof Model, S>]?: never };

export type UniqueWhere<Model> =
  | ([PKeyKey<Model>] extends [never] ? never
    : UniqueBranch<Model, PKeyKey<Model>>)
  | (SingleUniqueKey<Model> extends infer K
    ? K extends keyof Model ? UniqueBranch<Model, K> : never
    : never)
  | (UniqueGroup<Model> extends infer G
    ? G extends string ? UniqueBranch<Model, UniqueGroupKeys<Model, G>> : never
    : never);
```

- The PK branch is the old `UnwrapModel<PKeyPart> & never-block` re-expressed
  through `UniqueBranch` (`NonNullable` is a no-op on PK columns).
- The conditional-distribution wrappers turn each single unique key and each
  group label into its own branch.
- A model with no PK **and** no uniques still has `UniqueWhere = never` (views,
  etc. — cursor mode and singular mutations stay disabled). A PK-less model
  _with_ a unique column regains singular addressing through it.

### Relation `connect` (`inputs.ts`)

Every `connect` site in `CreatePayload`/`UpdatePayload` switches its `where`
from `Where<Ref>`/`Where<NonNullable<Ref>>` to the `UniqueWhere` equivalent.
To-many sites (`hasMany`, `hasManyThrough`, to-many `connect` blocks in
`UpdatePayload`) take `UniqueWhere<Ref>[]` — one selector per row to attach.
`set` is optional, same `UniqueWhere<Ref>[]` shape — full replacement membership
list (omit to leave untouched; `[]` disconnects everything). `disconnect` keeps
general `Where` semantics (detaching _all matching_ is meaningful); `create`
alongside `connect` (connect-or-create) is untouched.

### Example models (`tests/models.ts`)

```ts
interface User {
  // …
  email: Unique<string>;
}

interface Article {
  id: PKey<Auto<Numeric<number>>>;
  slug: Unique<string>;
  // …
}

interface Video {
  id: PKey<Auto<Numeric<number>>>;
  authorId: Unique<FKey<Numeric<number>>, 'authorTitle'>;
  title: Unique<string, 'authorTitle'>;
  // …
}
```

Covers single-column, compound, and FKey-inside-compound. (The compound pair
sits on `Video` rather than `Article` because `Article.title` is a translated
column, per specs/i18n.md — `Unique` is not legal there.)

### Client-surface examples

```ts
// singular mutations by any unique key
client.user.update({ where: { email: 'a@b.c' }, data: { name: 'x' } });
client.article.delete({ where: { slug: 'hello-world' } });
client.video.upsert({
  where: { authorId: 1, title: 'Hi' }, // compound: flat, all columns required
  update: { url: '…' },
  create: videoPayload,
});

// cursor anchors on any unique key (pagination.md inherits the widening)
client.article.findMany({
  cursor: { slug: 'hello-world' },
  take: 20,
  orderBy: { slug: 'asc' },
});

// connect is unique-keyed; to-many connects take one selector per row
client.article.create({
  data: { /* … */ User: { connect: { where: { email: 'a@b.c' } } } },
});

// compile errors:
client.user.update({ where: { name: 'x' }, data: {} }); // not unique
client.article.delete({ where: { id: 1, slug: 's' } }); // two selectors
client.video.upsert({ where: { authorId: 1 } /* … */ }); // partial compound
client.user.update({ where: {}, data: {} }); // empty
client.article.create({
  data: { /* … */ User: { connect: { where: { name: 'x' } } } },
}); // connect must be unique-keyed
```

## Decisions

| Decision             | Choice                                                      | Why                                                                                                                                              |
| -------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Compound declaration | Group-labeled column tags (`Unique<T, 'label'>`)            | Column-local like every existing tag; no model-brand stripping seam, no string-literal key lists. Rejected `WithUniques<Model, [[…]]>` brand.    |
| Selector arity       | Exactly one selector; all other keys `never`-blocked        | Extends pagination.md's minimal philosophy; extra conditions belong in `where`. Rejected Prisma's `AtLeast` hybrid.                              |
| Compound spelling    | Flat columns (`{ userId: 1, title: 'Hi' }`)                 | Consistent with composite-PK cursors; the group label stays declaration-side only. Rejected Prisma's `{ userId_title: {…} }` synthetic key.      |
| `connect` scope      | `UniqueWhere` at every connect site; to-many takes an array | `connect` attaches specific rows — a filter that happens to match many is a bug the types can prevent. `disconnect`/`set` keep filter semantics. |
| `findUnique`         | Not added                                                   | `findOne` covers point reads; scope is tag + `UniqueWhere` + `connect`.                                                                          |
| Nullable uniques     | Valid selector, `null` stripped from the value              | Postgres allows many NULLs in a unique index (`NULLS DISTINCT`), so `{ col: null }` is not an address. Matches Prisma.                           |
| Groups per column    | A union of labels (revised 2026-09-17)                      | Was "at most one"; both premises measured false — `--tenant-key` creates overlaps, the derivations already distributed (B49).                    |
| `PKey` overlap       | PK implicitly unique; `Unique` on a PK column redundant     | The PK branch always exists; a redundant tag just yields a duplicate branch that collapses. No error machinery.                                  |
| Tag parameter        | Wide `string` default on the tag, `''` on the tagger        | Same trick as the relation tags: concrete groups must match bare `UniqueTag` in selectors; `''` is the reserved single-column label.             |
| `Unwrap` handling    | Dedicated infer-`G`-then-strip branch                       | The `infer U & Tag` catch-all cannot strip a parameterized tag (identity matching); without the branch the brand leaks and `create` breaks.      |

## Edge cases

- **`{ handle: null }`** on `Nullable<Unique<string>>` is a compile error
  (`NonNullable` in the branch value). The column still accepts `null` in
  `create`/`update` payloads and general `where` filters, unchanged.
- **Compound group with a nullable member**: the branch requires all columns
  non-null. Rows where the member IS NULL are unaddressable via that group —
  honest under `NULLS DISTINCT`.
- **A one-column labeled group** behaves like a single-column unique; group
  labels are otherwise invisible to callers (declaration-time only).
- **`Unique` on a `PKey` column** produces a branch identical to the PK branch;
  the union collapses. Redundant but harmless.
- **PK-less model with a unique column** (e.g. a view): `UniqueWhere` is no
  longer `never`, so cursor mode becomes available. Singular mutations remain
  absent on views via `ReadonlyModelClient` regardless.
- **General `where` on unique columns** is untouched: full operator sets still
  apply; uniqueness only adds selector branches.

## Runtime

- Uniqueness itself is enforced by the database (`UNIQUE`/PK constraints from
  the tag + group label); the type layer only shapes the query surface.
- Unique-violation errors on writes (SQLSTATE 23505) surface as
  `UniqueViolationError` — model, props and the group label resolved from the
  server's error, the driver's error as `cause` (`errors.md`; this superseded
  the earlier raw pass-through). `skipDuplicates` semantics stay with
  specs/mutations.md.
