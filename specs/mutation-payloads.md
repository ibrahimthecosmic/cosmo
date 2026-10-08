# Mutation payloads — `ScalarList` update ops and JSON path updates

Status: **implemented** — `src/types/operators.ts`, `src/types/inputs.ts`.

## Overview

specs/mutations.md settles the mutation _verbs_ (singular/bulk split, streams,
counts) and deliberately leaves the _payloads_ untouched. Without this spec, the
payload story for the two structured column families is replacement-only:

- A `ScalarList<T>` column updates only by whole-array replacement
  (`tags: ['a']`); no append or remove without reading the row first — a
  read-modify-write race for what Postgres does atomically with
  `array_cat`/`array_remove`.
- A `Json<Shape>` column updates only by whole-shape replacement — a _partial_
  object is rejected (the shape is required in full), so touching one key means
  writing all of them. Postgres does single-key writes atomically with
  `jsonb_set`.

Numbers already have the answer: `UpdatePayload` gives numeric columns
`X | { increment / decrement / multiply / divide }` — `Decimal` included since
2026-09-25 (B91), with string operands like its values; the branch keys on
`DecimalTag`, since the carrier is the same string a text column has. This spec
extends that established plain-value-or-ops pattern to `ScalarList` and `Json`
columns — `push`/`remove`/`set` for lists, typed `jsonb_set` patches for JSON —
with the JSON patch paths **derived from the column's declared `Shape`**, the
same shape-driven philosophy as `JsonOperators` on the filter side.

## Goals

- `ScalarList<T>` columns accept, besides `T[]` replacement, an ops object:
  `push` (append, one or many), `remove` (drop all occurrences, one or many),
  `set` (explicit replacement spelling). Element types are enforced.
- `Json<Shape>` columns accept, besides whole-`Shape` replacement,
  `{ patch: [...] }` — an ordered list of `{ path, value }` pairs compiled to
  chained `jsonb_set` calls, where `path` is a dotted path **computed from
  `Shape`** (array elements addressed by numeric segment: `.keywords.0`) and
  `value` is typed against exactly what lives at that path.
- Ops are **update-only**: `CreatePayload` keeps plain values (nothing to
  increment, append to, or patch on a row that doesn't exist).
- Nullable columns keep their `| null` branch alongside the ops object.
- Everything else in `UpdatePayload` — numeric ops, plain scalars, the whole
  relation half — is untouched.

## Non-goals

- **No JSON key deletion** (`jsonb #- path` / `- key`): the column's `Shape` is
  a closed contract, and deleting a key would make the stored value violate it.
  Shape-driven typing makes deletion unsound by construction, not just
  unimplemented. (Optional `Shape` keys are the escape: patch them, or replace
  the whole column.)
- No list positional ops (`unshift`, insert-at, `pop`) — `push`/`remove` cover
  the roadmap; positions in a set-like array column are usually incidental.
- No `jsonb ||` whole-object merge op — partial merge is exactly what `patch`
  expresses, with better typing.
- No filter-side changes: `ScalarListOperators`/`JsonOperators` in
  `operators.ts` stay as they are.

## Approach

### Op types (`operators.ts`)

The update ops live beside their filter cousins — `operators.ts` is the
field-operator module, and these are field-level operators for the write path:

```ts
export type ScalarListUpdate<Type extends JsonPure | Date | Uint8Array> =
  | Type[] // replace (existing spelling, unchanged)
  | {
    push?: Type | Type[];
    remove?: Type | Type[];
    set?: Type[]; // explicit replacement, for symmetry/readability
  };

// One typed patch: a path into Shape plus the value at that path. Arrays
// contribute a numeric segment and recurse on the element type. Two
// spellings (B307): a segment list (any key), and the dotted string, offered
// only while every key on the way holds no dot and does not look like a
// number (`P` turns `never` past one). An unnarrowed subtree (`JsonPure`)
// takes any path below it, with any document as the value (B364).
export type JsonPatch<
  T,
  P extends string = '',
  S extends JsonPathSegment[] = [],
> = [JsonPure] extends [T] ? {
    path:
      | `${P}.${string}`
      | readonly [...S, JsonPathSegment, ...JsonPathSegment[]];
    value: JsonPure;
  }
  : T extends readonly (infer E)[] ?
      | { path: `${P}.${number}` | readonly [...S, number]; value: E }
      | JsonPatch<E, `${P}.${number}`, [...S, number]>
  : T extends JsonObject ? {
      [K in keyof T & string]:
        | { path: DottedKey<P, K> | readonly [...S, K]; value: T[K] }
        | JsonPatch<T[K], DottedKey<P, K>, [...S, K]>;
    }[keyof T & string]
  : never;

export type JsonUpdate<Shape extends JsonPure> =
  | JsonDocument<Shape> // whole replacement (still the full shape)
  | { patch: JsonPatch<Shape>[] }; // ordered, chained jsonb_set
```

`JsonPatch` distributes `{ path; value }` pairs over the shape the same way
`JsonObjectFilter.filter` correlates `key`/`condition` — `path` acts as the
discriminant, so a mismatched pair is rejected, and unknown paths don't exist as
a type at all.

**The Shape is the document, not the column**: a Json column is an intersection,
and a column may carry other tags — `Auto<Json<Shape>>`, `Hidden<Json<Shape>>`.
The inference that recovers `Shape` (`Unwrap<T, Json<JsonPure>>`) stops at the
Json tag, so it hands back whatever else the column carries; both sides strip
those tag members first (`core.ts#JsonShape`). Without that, `__auto` /
`__hidden` is a patch path and a key of `JsonObjectFilter.filter`, and no object
literal satisfies the whole-replacement arm at all — a tagged Json column can
then only be patched (found while adding `Hidden`, backlog B18).

**`patch` as a Shape key**: `JsonUpdate` discriminates whole-replacement from
the op form by "has a `patch` key" — ambiguous if a declared `Shape`
legitimately has one of its own. Rather than leave that to a runtime tie-break
rule, `Json<T>` (`core.ts`) rejects the shape outright at the type layer:

```ts
export type Json<T extends JsonPure> = T extends { patch: unknown } ? never
  : T & JsonTag;
```

Blunt on purpose: it blocks a top-level `patch` key regardless of arity or the
key's value type — the same "reject, don't guess" stance as the dead-knob
tombstones elsewhere in this layer. A model author who wants a JSON field with
that name has to rename it; the ambiguity can no longer be authored, so there's
nothing left for a runtime to resolve.

An **open** shape declares no keys to reject — `JsonPure` (what `pull` emits for
every json column), a `Record<string, …>` — yet its index signature accepted
`{ patch: [...] }` as a whole document, which the runtime reads as the op form
(and `create` refuses). So a write payload's whole document is
`core.ts#JsonDocument<Shape>`: a top-level object with a string index carries
`patch?: never` (B364). A `patch` key deeper in the document is only a key.

### `UpdatePayload` scalar half (`inputs.ts`)

The scalar half consults the tagged `Model[Key]` per key — the exact maneuver
`WhereCondition` already performs with `Unwrap<T, Till>` — and only then falls
through to the existing number/plain branches:

```ts
{
  [Key in keyof _ScalarPart]?: Key extends keyof Model ? Unwrap<
      NonNullable<Model[Key]>,
      ScalarList<ListElement> // JsonPure | Date | Uint8Array (B368)
    > extends ScalarList<infer Type> ?
        | ScalarListUpdate<Unwrap<Type>>
        | Extract<_ScalarPart[Key], null>
    : Unwrap<
      NonNullable<Model[Key]>,
      Json<JsonPure>
    > extends Json<infer Shape extends JsonPure> ?
        | JsonUpdate<Shape>
        | Extract<_ScalarPart[Key], null>
    : /* existing number-ops / plain-value branches, unchanged */
    : never;
}
```

`NonNullable` + `Extract<_ScalarPart[Key], null>` preserve the nullable
contract: a nullable list/JSON column still accepts `null` (set the column to
NULL) alongside the ops object.

The list-element unwrap is the untargeted `Unwrap<Type>`, not
`Unwrap<Type, PGScalar>` — a `Till` bound would stop at the first
`PGScalar`-assignable type, which a branded element (`UUID`, `Enum<T>`) already
is, leaking the brand into `push`/`remove`/`set`. Same fix as the filter-side
`ScalarListOperators` (specs/scalars.md).

`CreatePayload` is untouched: it already takes plain `T[]`/whole `Shape` values
through `UnwrapModel`, which is the correct create-side surface.

### Client-surface examples

```ts
// ScalarList — atomic list surgery, no read-modify-write
await client.user.update({
  where: { id: 1 },
  data: { tags: { push: 'typescript' } },
});
await client.user.update({
  where: { id: 1 },
  data: { tags: { remove: ['spam', 'test'], push: 'clean' } }, // remove, then push
});

// Json — typed jsonb_set patches
await client.user.update({
  where: { id: 1 },
  data: {
    settings: {
      patch: [
        { path: '.theme', value: 'dark' },
        { path: '.notifications', value: false },
      ], // applied in order
    },
  },
});

// Replacement spellings still work exactly as before
await client.user.update({
  where: { id: 1 },
  data: { tags: ['a'], settings: { theme: 'light', notifications: true } },
});

// Compile errors:
client.user.update({ where: { id: 1 }, data: { tags: { push: 1 } } }); // element type enforced
client.user.update({
  where: { id: 1 },
  data: { settings: { patch: [{ path: '.theme', value: 1 }] } }, // value typed against the path
});
client.user.update({
  where: { id: 1 },
  data: { settings: { patch: [{ path: '.nope', value: 'x' }] } }, // unknown path
});
client.user.update({
  where: { id: 1 },
  data: { settings: { theme: 'dark' } }, // partial whole-shape still rejected — patch is the partial spelling
});
client.user.create({ data: { /* … */ tags: { push: 'a' } } }); // ops are update-only
```

## Decisions

| Decision                | Choice                                                      | Why                                                                                                                                                                                                                                        |
| ----------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Op spelling             | Plain value \| ops object, per column                       | The pattern numeric columns already established (`X \| { increment … }`); no new payload-wide syntax to learn.                                                                                                                             |
| Ops placement           | `operators.ts`, beside the filter operators                 | Field-level operators; keeps `inputs.ts` about assembling payloads, not defining op vocabularies.                                                                                                                                          |
| List `remove`           | Drops **all** occurrences (`array_remove` semantics)        | Matches the Postgres primitive 1:1; remove-first-occurrence has no native spelling and would imply read-modify-write.                                                                                                                      |
| List op mixing          | `remove` + `push` legal in one op; remove applies first     | "Replace these members" is the common real use; fixed order makes it deterministic. `set` with either is legal type-wise but pointless.                                                                                                    |
| JSON partial spelling   | `{ patch: [{ path, value }] }`, paths computed from `Shape` | Correlated-pair discrimination is the house JSON style (`JsonObjectFilter.filter`); untyped `` `.${string}` `` paths rejected — the shape is right there. Under an unnarrowed `JsonPure` there is no shape: any path below it goes (B364). |
| Patch list, not one     | Always an array, applied in order                           | Multi-key touches are the norm; order resolves overlapping paths (last write wins, chained `jsonb_set`).                                                                                                                                   |
| JSON key deletion       | Excluded                                                    | Would violate the declared `Shape` — unsound under shape-driven typing, not just unimplemented.                                                                                                                                            |
| Create side             | Plain values only, unchanged                                | Ops describe a delta against an existing value; a create has none.                                                                                                                                                                         |
| Nullable columns        | `null` stays a sibling of the ops object                    | Setting a nullable column to NULL is a replacement, not an op; `Extract<…, null>` carries it through the new branches.                                                                                                                     |
| `patch`-named Shape key | Rejected outright (`Json<T>` collapses to `never`)          | A Shape's own `patch` key collides with the op-form discriminant. Blocking the name at authoring time beats a runtime guessing rule.                                                                                                       |

## The database clock (B286)

A date-family column (`date`, `timestamp`, `timestamptz`, a domain over one)
takes the server's clock as its value in a create or an update payload — and so
in `createMany`, `upsert`, the bulk verbs and the claim form:

```ts
client.job.updateMany({
  where: { status: 'queued' },
  data: { status: 'running', lockedAt: { now: true } },
  limit: 10,
  lock: { skipLocked: true },
});
client.job.update({
  where: { id },
  data: { runAt: { now: { plus: 30_000 } }, attempts: { increment: 1 } },
});
```

- **What it compiles to**: `now()` for `timestamptz`; the UTC wall clock for a
  naive `timestamp` (`now() at time zone 'UTC'`, B107/B212); the UTC day for a
  `date` — the same expression cosmo's own stamps write (`UpdatedAt`,
  `DeletedAt`; `payload.ts#nowExpr`). `plus` is a bound parameter,
  `$n::float8 * interval '1 millisecond'`, added before the conversion; it may
  be negative.
- **Why**: a visibility timeout compares a claim's stamp with the clock at
  reclaim time (`lockedAt < now() - interval '30 seconds'`). The reclaim can
  read the database's clock (`where.$sql`); before this the claim could only
  write a worker host's `new Date()`, and a host 40 s behind had its fresh
  claims reclaimed at once — two workers ran the job.
- **Spelling**: `{ now: true }` or `{ now: { plus: number } }` — milliseconds,
  the unit every other duration in the API uses; a string interval would be a
  second vocabulary. `true` is shape (the statement cache keeps the leaf
  literal); `plus` is a value, checked finite on every execution.
- **Types**: `DbNow` beside `Date` on every date-family column of
  `CreatePayload` and `UpdatePayload`; nowhere else.
- **Refused**: any other key, `now: false`, a non-finite `plus` — an
  `invalid-query` naming the path. On a column of another family the object is
  that family's own refusal (an unknown op, or the scalar-container rule below).
  A validator refuses it (`validators.md`): the clock is the server code's to
  choose, as a reference's source is, not a request body's.
- **`createMany`**: an element carrying `{ now }` takes the per-row path — the
  batch path ships each column as one `text[]`, which holds values, not
  expressions.

## Edge cases

- **An unnarrowed document** (B364): `Json<JsonPure>`, and a `JsonPure` key
  inside a narrowed shape, have no keys to derive paths from — walking the
  recursive union's string index made every `patch` on such a column TS2589.
  Below an open subtree a path is any dotted path or non-empty segment list, and
  the value any JSON document; a narrowed part beside it keeps its typed paths.
  Missing parents are created as for any patch (B127), an object or an array by
  the next segment.

- **The JSON document `null`** (B360): a payload's bare `null` is SQL NULL, and
  only a `Nullable` column takes it (types and database agree). The document
  `null` is the exported sentinel `JsonNull`, written as the text `null` cast to
  the column's type (`'null'::jsonb`), in a plain write, a `createMany` batch
  and a `$validate`d payload alike. The types offer it exactly where the shape
  admits `null` (`Json<JsonPure>`, `Json<Shape | null>`): `Json<T>` keeps the
  shape's own `null` as a tagged member (`JsonNullTag`) instead of a bare
  `null`, so a NOT NULL `Json<JsonPure>` is no longer read as a nullable column
  — it is required in a create, as any NOT NULL column is. Reads are unchanged:
  a JSON null document reads as `null`, and `isJsonNull` finds it. `JsonNull` on
  a column that is not json/jsonb, or inside a document (where the JSON null is
  a plain `null`), is refused as `invalid-query` by its path.
- **`push` on a NULL list column**: `array_cat(NULL, …)` is NULL in Postgres;
  the runtime coalesces (`COALESCE(col, '{}')`) before appending, so `push` on
  NULL yields a one-element list. `remove` on NULL stays NULL.
- **Patching an optional `Shape` key**: legal — `jsonb_set`'s `create_missing`
  default inserts it. Paths are shape-derived, so a patch can never address a
  path whose _parents_ are absent-by-type — but an optional parent is absent at
  runtime, and `jsonb_set` creates only the last key: under a missing parent it
  returned the document unchanged (B127). Each deeper patch therefore first sets
  every missing parent, `coalesce(doc #> '{prefix}', <empty>)` with `'[]'` when
  the next segment is an index and `'{}'` otherwise, read off the path alone: in
  a segment list an index is a number and a key a string, so an object key `'0'`
  makes an object (B307); in the dotted spelling a digit segment is an index,
  which the type layer keeps true by offering that spelling only for keys that
  do not look like a number.
- **A key holding a dot** (`'com.example.flag'`, an e-mail, a domain): reached
  only by a segment list (`['com.example.flag']`). The dotted spelling splits on
  every dot, so it would write `{ com: { example: { flag } } }`, a document that
  no longer matches its shape; the type layer refuses it for such a key and for
  any path through one (B307). The document is named once, in a sub-select, so a
  chain of patches never repeats it. A typed patch always lands. A parent that
  exists but holds a scalar or JSON `null` (a shape violation already in the
  data) keeps `jsonb_set`'s behaviour: nothing changes.
- **Array-index paths past the end** (`.keywords.99` on a 2-element array):
  type-legal (`${number}` can't know lengths); `jsonb_set` appends at the end
  for out-of-range indices — documented runtime semantics, not a type error.
- **Overlapping patches** (`.a` then `.a.b`): applied in order, later patches
  see earlier results — the only coherent reading under chained `jsonb_set`.
- **`remove` then `push` of the same element**: net effect "move to end" — falls
  out of the fixed order.
- **Empty ops object** (`tags: {}`): **refused** (see "What the runtime
  refuses", below). This reverses the earlier reading of it as a no-op by
  analogy with `createMany`'s empty `data: []`. The two are not analogous: an
  empty `data: []` is a caller passing an empty collection, which happens, and
  it writes nothing and says so in the count. An empty op object is a caller
  naming a column to update and then not saying how — it compiled to
  `set col = col` and reported success, so the write appeared to happen.
- **Bulk forms**: `updateMany` carries the same `UpdatePayload`, so ops apply
  per matched row — the atomic win (`tags: { push: 'x' }` on a thousand rows is
  one statement, no reads).

## What the runtime refuses

The payload compilers read the payload once, per family, before compiling it.
Everything here failed silently or as a TypeError from inside cosmo; `errors.md`
"Input the database never sees" states the general line between this and what
Postgres judges.

**The op object** (`updateValue`):

- **only keys the family has**, with a did-you-mean. A typo (`incremnt`) and a
  key from another family (`set` beside `increment` on a numeric column) were
  dropped, so the object compiled to `set col = col` and reported success.
- **at least one of them** — see the empty-object edge case above.
- `set` on a list is **an array**; `patch` is a **non-empty list of
  `{ path, value }`** whose `path` starts with `.`, or is a non-empty list of
  string keys and integer indexes. `patch: 'x'` and an entry with no `path` were
  raw TypeErrors out of `jsonPatch`, and a path without the leading dot split to
  an empty array, so `jsonb_set` replaced the whole document.

Several keys stay legal wherever this spec folds them: the numeric order
(`(current + increment − decrement) × multiply ÷ divide`) and `remove` before
`push` are its own examples, and both compile exactly as before.

**An op object where a value belongs** (`writeValue`): refused outright. Ops are
update-only — there is nothing to increment, append to, or patch on a row that
does not exist — but `create` used to store the op object itself:
`{"increment":1}` into an integer column (a `22P02` from the driver), and
`{"patch":[]}` as the document.

**A written value's container** (`writeValue`):

- a **list column takes a list**. A bare element reached `arrayLiteral` and died
  as `values.map is not a function`. (`push` and `remove` do take a bare
  element, by design; they bind their own parameter and do not come through
  here.)
- a **scalar column does not take an object or an array**. It bound as a
  parameter, the driver stringified it, and `[object Object]` landed in the
  column as a successful write. The rule is exact rather than family-by-family:
  every family reaching that point carries a primitive, a `Date` or a
  `Uint8Array`, because geo, ranges, lists and JSON have all been handled above
  it — so the carriers that legitimately are objects are unaffected.

## Out of scope

- Soft-delete interplay — owned by specs/soft-delete.md. (First-class revision
  capture was cut from the roadmap; "Revision is just a table".)
