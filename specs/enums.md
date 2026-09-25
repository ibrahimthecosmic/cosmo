# Enums — `Enum<T>` and identity-only filtering

## Overview

An enum-typed column today is just a string column wearing a nicer TypeScript
type. Against `Revision.entity` (a TS string enum): the write side already
behaves — payloads demand real enum members — but the filter side leaks the full
`StringOperators` surface, because `WhereCondition`'s `[U] extends [string]`
branch catches anything string-shaped. All three of these compile today and none
should:

```ts
client.revision.findOne({ where: { entity: { contains: 'Art' } } });
client.revision.findOne({ where: { entity: { like: '%ticle' } } });
client.revision.findOne({ where: { entity: 'Bogus' } }); // not even a member
```

This spec adds an **`Enum<T>` column tag** — the first reuse of the
add-a-scalar-family recipe from `scalars.md` — mapping to a native
`CREATE TYPE … AS ENUM` column, with an identity-only operator set typed against
the enum's members. It closes both leaks: no substring/pattern operators, and no
arbitrary strings where a member is required.

## Goals

- `Enum<T>` declares a native-enum column over either spelling of a TS enum
  type: a `string` enum (`Enum<ArticleStatus>`) or a literal union
  (`Enum<'happy' | 'grumpy'>`).
- Filters are identity-only — `eq`/`neq`/`in`/`notIn`/`isNull` plus the house
  `NOT`/`AND`/`OR` closers and the plain-value shorthand — and every value
  position is typed `T`, not `string`: non-members are compile errors.
- Results and payloads keep the precise member type (`ArticleStatus`, not
  `string`) — already true today via `Unwrap`, preserved through the tag.
- `orderBy` stays available (`SortDir`), with the Postgres semantics —
  declaration order, not alphabetical — documented.

## Non-goals

- **No numeric enums** (`Enum<T extends string>` rejects them): a Postgres enum
  is a set of text labels; a numeric TS enum column is honestly a `Numeric`
  column with app-level meaning.
- No enum DDL concerns: member ordering, `ALTER TYPE … ADD VALUE`, renames —
  migration-tooling territory, not this spec's.
- No comparison operators (`lt`/`gt`): Postgres does order enums (by declaration
  position) and comparison filters would be implementable, but "status <
  Published" is a riddle, not a query. `orderBy` covers the real use (sorting),
  and `in` spells a range of members by naming them — which also survives a
  member being inserted mid-order. _Closed 2026-09-25._
- No `Enum` inside `Json` shapes or `ScalarList` element positions — see Edge
  cases.

## Approach

### Tag and tagger (`core.ts`)

The recipe, verbatim: unparameterized tag, joins `Tag`, carrier rides on
`JsonScalar`'s `string` so `Scalar` needs no change:

```ts
export type EnumTag = { __enum: true };
export type Enum<Type extends string> = Type & EnumTag;
```

`Unwrap`'s existing `infer U & Tag` catch-all strips it (unparameterized — the
`UniqueTag` trap doesn't apply). `Unwrap` recovers `ArticleStatus` from
`Enum<ArticleStatus>` and `Mood | null` from `Nullable<Enum<Mood>>` — the member
type survives, never widened to `string`.

### Operators (`operators.ts`)

```ts
export interface EnumOperators<E extends string> {
  eq?: E;
  neq?: E;
  in?: E[];
  notIn?: E[];
  isNull?: boolean;

  NOT?: Omit<EnumOperators<E>, 'NOT'>;
  AND?: EnumOperators<E>[] | EnumOperators<E>;
  OR?: EnumOperators<E>[] | EnumOperators<E>;
}
```

`isNull` and the logical closers are the house-wide baseline every operator set
carries; "identity only" means no string operators.

### `WhereCondition` branch (`inputs.ts`) — the distribution trap

One branch in the tag-check group, before the plain-unwrap fallthrough (the
recipe's ordering rule — placed after, the tag unwraps to a string and the
`StringOperators` leak returns). One trap to avoid: **the check must be
non-distributive.** `Enum<'a' | 'b'>` is itself a union (the tag intersection
distributes over the members), so a naked `extends` splits it and yields one
`EnumOperators` per member — making `in: [Draft, Archived]` uncallable (each
array element gets pinned to a different single member). Bracket it:

```ts
: [Unwrap<T, Enum<string>>] extends [Enum<string>]
  ? EnumOperators<Unwrap<T> & string> | (Unwrap<T> & string)
```

The value type is the _full_ unwrap (`Unwrap<T>` — the plain member type,
`ArticleStatus`); `& string` re-satisfies the `E extends string` bound after the
unconstrained `Unwrap`.

### Model-author syntax

`Revision.entity` is the in-repo example; the change is one tag:

```ts
enum RevisionTable {
  Article = 'Article',
  Video = 'Video',
  Comment = 'Comment',
}

interface Revision {
  // …
  entity: Enum<RevisionTable>; // was: RevisionTable
}
```

Both spellings are first-class:

```ts
interface Post {
  status: Enum<ArticleStatus>; // TS string enum
  mood: Nullable<Enum<'happy' | 'grumpy'>>; // literal union
}
```

### Client-surface examples

```ts
await client.revision.findMany({
  where: { entity: { in: [RevisionTable.Article, RevisionTable.Video] } },
});
await client.post.findMany({
  where: { mood: { isNull: true } },
  orderBy: { status: 'asc' }, // declaration order in Postgres, see Edge cases
});
const r = await client.revision.findOne({
  where: { entity: RevisionTable.Article }, // plain member shorthand
});
r?.entity satisfies RevisionTable; // results keep the member type

// Compile errors:
client.revision.findMany({ where: { entity: { contains: 'Art' } } }); // leak closed
client.revision.findMany({ where: { entity: { like: '%ticle' } } }); // leak closed
client.revision.findMany({ where: { entity: 'Bogus' } }); // members only
client.revision.findMany({ where: { entity: { eq: 'Article2' } } }); // members only, in operators too
client.post.findMany({ where: { mood: { eq: RevisionTable.Article } } }); // wrong enum
```

The assertions live in `tests/type-tests.ts` (`Revision.entity` carries the
TS-string-enum spelling, `Payment.status` the literal union).

## Decisions

| Decision             | Choice                                                     | Why                                                                                                                             |
| -------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Declaration          | Column-local `Enum<T>` tag over an existing TS type        | Matches every other tag; the TS enum/union stays the single source of the member set — no parallel member-list registration.    |
| Accepted carriers    | TS string enums and literal unions, `extends string`-bound | Both are how real codebases spell enums; the bound is what keeps numeric enums (not a Postgres enum concept) out.               |
| Operator set         | Identity + `isNull` + logical closers; shorthand kept      | An enum member is a name: substring/pattern/compare filters on names are bugs. Mirrors `UuidOperators` from the scalars recipe. |
| Comparison operators | Excluded                                                   | Postgres-legal but semantically opaque; `orderBy` serves the sorting need. Closed 2026-09-25 (Non-goals).                       |
| Value typing         | `E` everywhere, via the full `Unwrap`                      | Closing the `'Bogus'` hole is half the point; `string` value positions would keep it open.                                      |
| Branch check         | Bracketed (non-distributive)                               | Literal-union enums distribute under a naked `extends`, shattering the operator object per member (`in` becomes uncallable).    |
| SQL mapping          | Native `CREATE TYPE … AS ENUM`                             | Fixes an anchor for `orderBy` semantics (declaration order) and for introspection.                                              |
| `Scalar`/`Unwrap`    | Untouched                                                  | The recipe working with zero core changes beyond the `Tag` entry is the point of having the recipe.                             |

## Edge cases

- **`orderBy` on an enum column sorts by declaration order** (Postgres enum
  semantics), not alphabetically — `Draft < Published < Archived` in the
  example. The types can't surface this; documented as the one behavioral
  surprise an enum column carries.
- **Non-member strings in Postgres**: impossible by construction
  (`invalid input value for enum`), which is why identity-only filtering loses
  nothing — there is nothing sub-member to search for.
- **`Nullable<Enum<T>>`**: rescued by the standard `infer T | null` outer
  branch; `isNull` filters and `null` payload writes work unchanged.
- **`Enum` + `Unique`/`PKey` stacking**: type-legal like any tag stack (a unique
  enum column is just a strange, ≤ member-count-row table); single-member enums
  are legal and harmless the same way. `UniqueWhere` sees the plain member type
  via `Unwrap`.
- **`ScalarList<Enum<T>>`** (`status[]` arrays): same non-trap as
  `ScalarList<UUID>` (`scalars.md`) — full element `Unwrap` on both the filter
  and update sides strips the brand, so `ScalarList<Enum<'a' | 'b'>>` works as
  spelled.
- **Enums inside `Json` shapes**: a member union in a shape
  (`Json<{ status: 'a' | 'b' }>`) already filters member-typed through
  `JsonOperators`; `Enum` adds nothing there and isn't accepted (`JsonPure` has
  no tagged members).
- **`groupBy` / `distinct`**: enum columns are ordinary scalars —
  `by:
  ['entity']` and `distinct: ['entity']` work, and the group-by result
  carries the member type.

## Runtime

Enum introspection (`cosmo generate`) must read `pg_enum`'s declaration order
per type and emit the TS union/enum in that order — `orderBy` semantics rely on
it matching Postgres, and there is no way to recover it from the type layer
alone.
