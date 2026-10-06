# Polymorphic relations — the `BelongsTo` discriminator

## Overview

`Revision.Record: BelongsTo<Article | Video | Comment, …>` (`tests/models.ts`)
is a polymorphic association: one FK column, three possible targets.
`Select`/`Include`/`WhereCondition` are mapped types written directly over the
model type parameter, and `keyof (Article | Video | Comment)` collapses to the
constituents' _common_ keys — `id`/`createdAt`/`updatedAt`/`Revisions` only.
Article-only (`slug`), Video-only (`url`), Comment-only fields are unreachable
through `Record` anywhere, with no way to tell the type system "but I know this
row is an Article."

This spec adds an **opt-in discriminator pair** to `BelongsTo` and teaches the
_read_ path (`Result`) to rebuild a fetched row as a genuine discriminated union
off that pair — so `row.entity === 'Article'` narrows `row.Record` the ordinary
TypeScript way.

## Goals

- `BelongsTo`'s two new trailing params, `DiscKey`/`DiscMap`, are optional and
  default to `never` — every existing (monomorphic) `BelongsTo` site is
  untouched.
- A fetched row's relation field narrows correctly off the discriminator column:
  `if (row.entity === 'Article') { row.Record.slug }` type-checks; cross-variant
  field access (narrowed or not) is rejected.
- The mechanism is generic — it reads off the tag, not off `Revision`
  specifically — so a second polymorphic relation would get the same narrowing
  for free (single-discriminator-per-model, see Non-goals).

## Non-goals

- **Query-authoring narrowing** (`select`/`include`/`where`/`create` reaching a
  type-specific field _before_ a row exists) — out of scope, see Edge cases.
  There's no row yet at query-authoring time to narrow against; Prisma has the
  same limitation over the same relation shape.
- **Write-side correlation** (forcing `entity` and `Record`'s
  `connect.where`/`create` target to agree) — out of scope. Nested
  `create`/`connect` under `Record` still collapse to the common keys. The
  discriminator column itself is narrowed (below, B337).
- **More than one discriminated relation per model** — nothing in this codebase
  needs it; the mechanism assumes at most one.

## Approach

### Tag and tagger (`core.ts`)

`BelongsToTag` has two trailing params, defaulting to `unknown` — the same
wildcard convention its other four params already use, load-bearing for the same
reason: partial applications like `BelongsToTag<infer Ref>` must keep matching
concrete tags regardless of what's in the unfilled slots.

The pair rides in **one slot, declared as a method** — `__belongsToDisc` —
because a method's parameters are the one position TypeScript still compares
_bivariantly_, and this tag has to accept overrides that pull in opposite
directions (B81, see "The override direction" below):

```ts
export type BelongsToTag<
  Ref = unknown,
  RefCal = unknown,
  ReverseRel = unknown,
  Self = unknown,
  SelfCal = unknown,
  DiscKey = unknown,
  DiscMap = unknown,
> = {
  __belongsTo: true;
  __belongsToSelf: Self;
  __belongsToRef: Ref;
  __belongsToSelfCal: SelfCal;
  __belongsToRefCal: RefCal;
  __belongsToReverseRel: ReverseRel;
  __belongsToDisc(key: DiscKey, map: DiscMap): void;
};
```

Bivariance costs the wildcards nothing: both `unknown` and `never` in those two
slots match any concrete tag, so the `unknown` convention above still holds.
`extract.ts#discriminatorOf` reads the pair off that method's two parameters.

The `BelongsTo` tagger is where the "no discriminator" default lives — `never`,
not `unknown`, so an ordinary relation's tag carries `never` in both slots
(assignable to the `unknown` wildcard above, so pattern matches on ordinary
relations are unaffected):

```ts
export type BelongsTo<
  Ref,
  RefCal extends ScalarKey<NonNullable<Ref>>,
  ReverseRel extends RelationKey<NonNullable<Ref>>,
  Self,
  SelfCal extends ScalarKey<Self>,
  DiscKey extends keyof Self = never,
  DiscMap extends Partial<Record<PropertyKey, Ref>> = never,
> =
  & Ref
  & BelongsToTag<Ref, RefCal, ReverseRel, Self, SelfCal, DiscKey, DiscMap>;
```

`Ref` stays the plain union either way — `DiscMap`'s bound
(`Partial<Record<PropertyKey, Ref>>`) requires every mapped value to be one of
`Ref`'s members, so a mismatched pairing is rejected at the declaration site.

### The override direction (`core.ts`, B81)

An entry model redeclaring a pulled relation (`specs/cli.md`, "Overriding a base
member") has to be able to move the pair **both ways**, which is why the slot is
bivariant rather than simply covariant or contravariant:

- **Add** a discriminator to a relation `pull` emitted monomorphic —
  single-table inheritance over a _real_ foreign key, where `posts.author_id`
  has a constraint but `posts.kind` is what says whether the row it points at is
  an `Admin` or a `Member`. The base carries `never` in both slots; the override
  carries `'kind'` and a map. Needs the widening direction.
- **Narrow** an already-discriminated relation's map from `*Base` targets to the
  entry models (`{ Left: LeftBase }` → `{ Left: Left }`) — the escape hatch for
  an unresolvable relation target that `specs/cli.md` documents. Needs the
  narrowing direction.

As two plain properties only the second worked; the first was **TS2430**
(nothing but `never` is assignable to `never`), so the shape could not be
written down at all. Strict contravariance would trade one for the other.
Bivariance is not a hole either way: two concrete keys are assignable in neither
direction, so a rename is still rejected, and an override that _drops_ the pair
was always accepted, since `never` extends anything. Both directions and the
rename are pinned in `tests/type-tests.ts` against `StiPost` / `LinkFixed`
(`tests/models.split.ts`).

### Model-author syntax (`tests/models.ts`)

```ts
interface Revision {
  id: PKey<Auto<Numeric<number>>>;
  entity: Enum<RevisionTable>;
  data: Json<{ comment: string }>;
  createdAt: Auto<Date>;

  Record: BelongsTo<
    Article | Video | Comment,
    'id',
    'Revisions',
    Revision,
    'id',
    'entity', // DiscKey: the column that picks the variant
    { Article: Article; Video: Video; Comment: Comment } // DiscMap
  >;
}
```

Every other `BelongsTo` site is unchanged — the two new params are only supplied
for a genuinely polymorphic relation.

### Read-path correlation (`results.ts`)

`Select`/`Include`/`WhereCondition` are untouched (see Non-goals) — they still
compute over `Article | Video | Comment` and collapse to the common keys. The
new logic sits in `Result`, the _fetched-row_ type, which has a specific
relation key (`Record`) and the model's own discriminator field (`entity`)
merged into one concrete object already. Three pieces:

- `DiscriminatedRelationKey<Model>` — the relation key on `Model` carrying a
  real (non-`never`) `DiscMap`, or `never` for every ordinary model.
- `RelationArg<Model, Key, _Select, _Include>` — the original `select`/
  `include` argument for `Key` (`true` if unspecified). Needed because by the
  time `Base[Key]` exists it's already the merged union of every possible
  member's sub-result, so recovering a per-variant slice means re-resolving from
  the source argument, not slicing the built union.
- `ApplyDiscriminatedRelation<Model, Key, Base, Arg>` — for each member of
  `DiscMap`, rebuilds one branch: other fields untouched, the discriminator
  field narrowed to that member, `Key` re-resolved against that member's
  concrete type and `Arg`.

One inference detail determines whether narrowing fires at all:
**`Extract<Base[DiscKey], Variant>`, not the bare `Variant` map key.**
`Revision.entity` unwraps to the real TS string enum (`RevisionTable`), not a
plain string-literal union, and a string enum is assignable _to_ its own literal
but not _from_ it:

```ts
const a: 'Article' | 'Video' | 'Comment' = RevisionTable.Article; // ✓ (enum → literal)
const b: RevisionTable = 'Article'; // ✕ (literal → enum, needs a member)
```

So building a branch's discriminator field as the bare object-literal key
(`'Article'`) would leave it a plain string literal that never narrows against
the real enum member application code compares.
`Extract<Base[DiscKey],
Variant>` recovers the real enum member
(`RevisionTable.Article`) by filtering the discriminator field's own union — the
direction that works.

```ts
type CorrelateDiscriminator<Model, Base, _Select, _Include> =
  DiscriminatedRelationKey<Model> extends infer Key extends keyof Model
    ? [Key] extends [never] ? Base
    : ApplyDiscriminatedRelation<
      Model,
      Key,
      Base,
      RelationArg<Model, Key, _Select, _Include>
    >
    : Base;
```

`Result` runs this once, after the existing `select`/`omit`/`include` merge —
every other model passes through unchanged (`DiscriminatedRelationKey` resolves
to `never`).

### Client-surface examples

```ts
const row = await client.revision.findOne({ include: { Record: true } });
if (row?.entity === 'Article') row.Record.slug; // narrowed — Article-only field
if (row?.entity === 'Video') row.Record.url;

// Compile errors:
if (row?.entity === 'Article') row.Record.url; // ✕ Video's field isn't visible when narrowed to Article
row?.Record.slug; // ✕ unnarrowed — Record could be any of the three variants

// Unchanged (the deliberate residual, see Non-goals): query-authoring still
// only reaches the common keys, since there's no row yet to narrow against.
client.revision.findMany({
  include: { Record: { select: { id: true, slug: true } } }, // ✕ still common-keys-only
});
```

## The inverse side (B105, specified and built 2026-09-27)

Everything above is about the owning side, `Revision.Record`. Its inverse,
`Article.Revisions: HasMany<Revision, 'Record'>` (and a `HasOne` the same way),
had no contract. `extract.ts` inverts the reverse `BelongsTo`'s pairs and
nothing else, so the relation joins on `revisions.record_id = articles.id`
alone. Article 1 therefore "has" video 1's revision and every `legacy-note` row
with `record_id = 1`, and every reader of the relation agrees on that wrong set:

- `include`
- `_count`, including as an order key
- `some` / `none` / `every`
- all four relation aggregates, in filters, ordering and projection
- nested writes (below)

The suite has worked around it since `read_test.ts` "relation _count" (it spells
`Revisions: { where: { entity: 'Article' } }`).

### Contract

A has-relation whose reverse is a polymorphic `BelongsTo` reaches only its
**arm**: the rows whose discriminator is one of the `DiscMap` keys that map to
the owning model. For the fixture's
`{ Article, Video, Comment, 'legacy-note': Comment }`, those are:

| Owner     | Arm values                   |
| --------- | ---------------------------- |
| `article` | `['Article']`                |
| `video`   | `['Video']`                  |
| `comment` | `['Comment', 'legacy-note']` |

The same holds for a through relation whose join model reaches either end
through a polymorphic `BelongsTo` (a
`taggings(tag_id, taggable_type,
taggable_id)` join): the near hop filters the
join rows to the owner's arm, and the far hop to the target's arm.

### Where the arm comes from: runtime intake, not the artifact

`schema.ts` derives it once, at `createClient`. For each `hasOne`/`hasMany`
relation of model `M` onto `T`, it looks for the `belongsTo` on `T` that carries
a `discriminator` and whose pairs are the relation's pairs inverted. For a
through relation it does the same on the join model, once per hop. The arm is
`{ column: <discriminator prop>, values: <map keys whose value is M> }`, kept on
the runtime relation beside `pairs` (`RuntimeRelation.arm`,
`throughArms.near/far`).

Why not a new artifact field: every artifact already carries the owning side's
`discriminator.map`, so the fact is derivable. Deriving it fixes existing
artifacts without a `generate`, and it leaves the metadata shape, the
`generate --check` output and the relay's registration shape untouched. If the
derivation finds a polymorphic reverse whose map names no value for `M`, the
artifact is inconsistent: intake throws a `CosmoError` naming the relation and
the map. `generate` refuses the same shape earlier, at the entry file
("`Article.Revisions`: `Revision.Record`'s DiscMap maps no value to `Article`").

### Reads

`context.ts#relationJoin`, the one join every read path shares (includes,
relation filters, `countRelation`, `aggregateRows`, `relationLateral`, the
membership key laterals), adds `and <target>.<disc> in (<values>)`, bound as
parameters, one per value. The statement text depends only on the relation,
never on data. For a through relation the near arm goes on the join table alias
and the far arm on the join table too (it is the join row that names the
target's type). Before the build, grep every `pairs` consumer; the list at
specification time was `compile.ts` (5), `context.ts` (3), `footprint.ts` (3),
`mutate.ts` (14), `relation-ops.ts` (5), `errors.ts` (2), `validate.ts` (1) and
`schema.ts` (1). Each one either goes through `relationJoin` or gets the arm by
hand.

### Live queries

- The arm column is read through `colRef`, so it joins the relation scope's
  level-2 read set. A write that moves a row between arms (`entity` from
  `'Video'` to `'Article'`) marks the article side.
- The arm is also a **static equality conjunct** on the target's registration
  (`entity ∈ {'Article'}`): `footprint.ts#relationEntries` adds it the way a
  nested `where` pin is added. A Video revision write then never marks an
  article's `Revisions` include. The level-3 key is the enum family's
  `s:<value>`, so nothing new is needed on the relay.
- The membership conjunct (`record_id ∈ {parent keys}`) is unchanged; the two
  conjuncts are ANDed.

### Writes

Nested ops through the inverse act on the arm, and a nested create or connect
stamps the discriminator:

| Op                                                                  | Behavior                                                                                                                                                                                                                                                              |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create` (and `connect.create`, a hasOne `create`)                  | One arm value: cosmo writes it, and the column is omitted from the nested payload type. Several: the column is required, typed as those values only. A value outside the arm, typed or untyped, is refused (`CosmoError` naming the relation, the value and the arm). |
| `connect`                                                           | Sets the FK and, with one arm value, the discriminator, so connecting an existing row re-arms it. With several arm values, the row's current value is kept if it is in the arm, and the connect is refused otherwise (cosmo cannot choose).                           |
| `set`, `disconnect`, `update`, `updateMany`, `delete`, `deleteMany` | The row selection gains the arm predicate: `set: []` detaches only the owner's arm, never video 1's revisions that share `record_id = 1`.                                                                                                                             |

The type layer derives the arm from the tag, as the probe at specification time
verified: `ArmValues<DiscMap, Owner>` is the keys `K` where `DiscMap[K]` and
`Owner` are mutually assignable. It gives `'Article'` for Article and
`'Comment' | 'legacy-note'` for Comment. The nested create payload under a
`HasManyTag` / `HasOneTag` whose `Ref[Rel]` is a discriminated `BelongsTo` omits
`DiscKey` when `ArmValues` is a single key, and otherwise replaces it with
`Extract<Ref[DiscKey], ArmValues>` (the enum-member recovery of "Recovering the
real enum member" above). Limitation, pinned in `type-tests.ts`: two
structurally identical arm models count as each other's arm in the type. The
type then requires the column (the safe direction), while the runtime, which
compares model keys, stays exact.

### Out of scope, unchanged

The owning side's write correlation (`Revision.create` with `entity: 'Video'`
and a `Record.connect` to an Article) stays the open edge case below. The
inverse fixes the direction whose owner is known from the relation itself.

### Tests

- **e2e (`read_test.ts`):** drop the `where: { entity: 'Article' }` workaround,
  then pin include, `_count`, `some`/`every`, `_max` and ordering by `_count`
  for article, video and comment (comment reaches both of its values).
- **e2e (`mutation_test.ts`):** a stamped create, a refused foreign value, the
  required-and-narrowed comment case, re-arming `connect`, and a `set: []` that
  leaves video 1's revision alone.
- **e2e (`membership_test.ts`):** a Video revision write never marks an article
  subscription.
- **e2e (through case):** a `taggings` join model in the fixture covering the
  through hops.
- **Unit:** `tests/unit/polymorphic_inverse_test.ts`, on its own fixture
  (`poly_fixture.ts`): intake, SQL pins for every reader and nested write, the
  footprint conjunct, the validators, the statement-cache marker.
- **Types (`type-tests.ts`):** the payload types, both directions.

### As built

- The derivation is `src/client/arms.ts#withArms`, one pure function over the
  artifact's models. Three readers call it: `buildSchema` (the client's intake),
  `createValidators` (which reads the artifact without a client), and, through
  the same rule on the entry file's tags, `extract.ts#checkArm`. The relation
  type the client holds is `RuntimeRelation` (arms.ts), the artifact's
  `RelationMeta` plus `arm` / `throughArms`.
- The refusal at intake reads
  `relation video.revisions is the inverse of revision.record, whose
  discriminator map {…} names no value for 'video'`;
  `generate`'s reads
  `relation user.Links: tagLink.Owner is polymorphic, and its DiscMap maps no
  value to 'user'`,
  or `box.Owners: tagLink's 'ownerId' is polymorphic, …` for a through hop.
- `context.ts#armPredicate` is the one predicate: `<column> in ($1, …)` with
  client constants, so the text depends on the relation only. `relationJoin`
  puts it on the target, or on the join rows (the far arm inside the join's
  `on`, the near arm beside the near pairs). The membership lateral of a through
  hop (`compile.ts#hopSources`) filters its join rows by both arms.
- Every nested write that selects join rows of a through relation starts from
  one predicate carrying the parent join and both arms, so `set`, `disconnect`,
  `update`'s join payload and `delete`'s join cleanup never reach another arm's
  rows under the same key.
- A connect with several arm values adds the arm to its match; the must-match
  check carries the reason, and the `NotFoundError` reads
  `matched no row
  (missing, soft-deleted, or its entity is not 'Comment', 'legacy-note')`.
- In or out of the arm is part of a create's statement-cache shape (a marker on
  the discriminator's value): a cached statement compiled for an in-arm value
  never serves an out-of-arm one, whose compile refuses it.
- The static conjunct only narrows where the change carries the column: an
  `UPDATE` under `DEFAULT` replica identity has no old image, so it still marks
  (the membership e2e sets `FULL` on `revisions` and `taggings`).
- Types: a text discriminator narrows to the map keys themselves (`ArmColumn`).
  A nested owner is an `Omit` of its model, which no map value equals;
  `ArmValues` is then empty and the column keeps its declared type (the runtime
  still stamps and checks it). Both are pinned in `type-tests.ts`.
- Found while building the through fixture: `extract.ts` read an authored
  through relation's near and far columns in `ThroughCal`'s union order, which
  is the order the checker first met the literals, not the written order. It now
  takes as near the column whose `BelongsTo` on the join model points back at
  the owner (a polymorphic one through its map), and the written order only when
  both or neither do.

## Decisions

| Decision                                   | Choice                                                          | Why                                                                                                                                                                                               |
| ------------------------------------------ | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scope of the fix                           | Read/`Result` side only                                         | Discriminated-union narrowing is idiomatic on _values_, not on a _schema being authored_ — matching Prisma's own stance rather than inventing a bigger mechanism.                                 |
| Where the pair lives                       | Two new opt-in `BelongsTo` params, default `never`              | Single choke point, zero ripple: every other `BelongsTo` site is byte-for-byte unaffected.                                                                                                        |
| Tag defaults vs. tagger defaults           | `unknown` on `BelongsToTag`, `never` on `BelongsTo`             | `unknown` keeps partial-application patterns matching regardless of what a concrete tag carries; `never` is the semantically correct "off" value for an actual relation.                          |
| How the pair sits in the tag               | One **method** slot, `__belongsToDisc(key, map)`                | A method's parameters are the only bivariant position left, and both override directions have to type-check (B81). Properties allowed only the narrowing one.                                     |
| `DiscMap` keying                           | Plain string keys, bound to `Ref`                               | Author-ergonomic; the mismatch-typo protection comes from the bound, not from matching the enum's nominal type directly.                                                                          |
| Recovering the real enum member            | `Extract<Base[DiscKey], Variant>` per branch, not the bare key  | A string enum member is assignable to its own literal but not the reverse — the bare literal wouldn't share a nominal type with what application code compares against.                           |
| `Ref` kept as an explicit param            | Yes, alongside `DiscMap` (redundant with its values)            | Avoids restructuring every other `BelongsTo`-consuming site around deriving `Ref` from a map; the redundancy is bounded by `DiscMap`'s own bound.                                                 |
| Multiple discriminated relations per model | Not handled (documented assumption)                             | Nothing in this codebase needs it; `DiscriminatedRelationKey` would infer a unioned key rather than compound correctly.                                                                           |
| The inverse's arm (B105)                   | Derived at runtime intake from the owning side's `DiscMap`      | The artifact already holds the map. Deriving fixes existing artifacts without a regenerate, and leaves the metadata shape and the relay registration untouched.                                   |
| Stamping several arm values (B105)         | One value is stamped; several are required, narrowed to the arm | Picking the "first" key would make a map's key order meaningful. Requiring the column only when it is ambiguous keeps the common case free and the rare case explicit (user decision 2026-09-27). |

## Edge cases

- **Query-authoring still collapses to common keys** — deliberately left open
  (see Non-goals): nothing to narrow against before a row exists. Closing this
  needs a per-variant fragment spelling (GraphQL-inline- fragment-style
  `on: { Article: {...}, Video: {...} }`) — a materially bigger feature, left as
  a future spec if a real need shows up.
- **Write-side `entity`/`Record` agreement is still unenforced.** Nothing stops
  writing `entity: 'Video'` alongside a `Record.connect.where` that resolves to
  an Article — `CreatePayload`'s `BelongsToTag` branch doesn't consume
  `DiscKey`/`DiscMap` at all. Same "needs the bigger feature" story.
- **The discriminator column writes one of the map's keys** (B337). The read
  type already says it holds one — `Tagging.taggableType` reads as
  `'Article' | 'Video'` — and `create`/`update` accepted any string: a write of
  `'w91'` succeeded, and the row then read typed as a map key, with `Taggable`
  non-null and `null` at runtime. `CreatePayload` and `UpdatePayload` now narrow
  the column to the map's keys (a Postgres enum keeps its own members, narrowed
  to the map's; NULL where the column allows it; an update may still copy a
  column in with a `$ref`), and the runtime refuses an unmapped value on every
  write path — `create`, `update`, `upsert`, `createMany`'s batch — at bind
  time, so a cached statement checks it too. A row written outside cosmo can
  still hold another value; keeping those out is the database's job (a `CHECK`,
  or an enum).
- **`omit`-ing the discriminator column**: `CorrelateDiscriminator` finds
  `DiscKey` no longer in `Base` and returns `Base` unchanged — a query that
  doesn't fetch the discriminator gets the uncorrelated union back (the only
  sound option — nothing to narrow on).
- **Not `include`-ing the relation at all**: same story — `Key` isn't in `Base`,
  `CorrelateDiscriminator` is a no-op. Relations stay opt-in.
- **A model with no discriminated relation**: `DiscriminatedRelationKey`
  resolves to `never`, `CorrelateDiscriminator` returns `Base` unchanged — every
  model but `Revision` today.
- **An override that drops the pair** (a base declares a discriminator, the
  entry model redeclares the relation without one) is accepted — it always was,
  under properties as much as under the method, because `never` extends
  anything. The read path then simply doesn't narrow, which is the honest answer
  for a model that no longer claims a discriminator.
