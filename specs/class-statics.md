# Class statics — custom-column config colocated with the shape classes

## Overview

`CustomConfig<Models>` (`custom-columns.md`) is one object, keyed by model key,
that `createClient` consumes: every `Custom` column's batched resolver and every
`CustomSql` column's SQL fragment, for every model that declares one. Codebases
that also emit shape classes (`decorated-classes.md`, `generate --classes`)
already have one class per model and subclass it to decorate for GraphQL/NestJS
— the natural home for "how does `totalFBFriends` resolve" is next to the class
that carries the field, not a config object three files away.

This spec adds that sugar without touching the contract underneath: a class may
carry its model's custom config as a **static**, typed against the model, and a
helper assembles the `CustomConfig` `createClient` already takes from a list of
such classes. The runtime intake is unchanged — `createClient` still receives a
`CustomConfig` and validates it as today; the classes are read by the helper in
user code, never by the client. `decorated-classes.md`'s posture stands: classes
are not models, the runtime never reads the classes file, decorators are the
user's business.

## Goals

- Colocation: a model's resolvers and expressions can live on (a subclass of)
  its shape class, with full `CustomConfig`-grade typing — deps-typed rows,
  exact value and args types, unknown column names rejected.
- One line at the client: `createClient({ custom: customFrom(User, Place) })`.
- Completeness is checked at compile time: a model with custom columns whose
  class was not passed fails to type-check at the `createClient` call, exactly
  as an incomplete object literal does today.
- The generated classes gain one static so the helper can identify a class's
  model without the user repeating the key.
- Zero effect on projects that do not use it: the object form of `custom` stays
  primary; the helper is additive.

## Non-goals

- **No decorators.** `decorated-classes.md` emits framework-neutral classes;
  statics are plain TypeScript and need no decorator plumbing or `experimental`
  flags.
- **No runtime reading of the classes file** by the client. The helper runs in
  user code and returns a plain `CustomConfig`.
- **No behavior on the class token itself**: the static is data, not a mixin.
  Instances are never created by cosmo (fields remain `declare`d).
- **No per-instance resolvers.** The resolver contract stays batched and
  model-scoped.

## Approach

### The emitted static

`generate --classes` adds one runtime member to every emitted class:

```ts
export class Payment {
  static readonly cosmoModel = 'payment' as const;

  declare id: number;
  …
}
```

`cosmoModel` is the `Models` key (the same key `CustomConfig` uses). It is the
only non-erased member of an emitted class — a string literal, inherited by
subclasses, so `class Payment extends PaymentShape {}` in user code still knows
its model. Its presence is pinned by the classes e2e (the emitted file
type-checks, is fmt-clean, and `--check` still detects staleness).

### The static config block

A user subclass declares its config under a fixed static name:

```ts
import { Payment as PaymentShape, User as UserShape } from './models.classes.ts';
import { defineCustom } from 'cosmo';
import type { Models } from './models.ts';

// Once per project, next to Models — the definer knows the model set.
export const define = defineCustom<Models>();

export class User extends UserShape {
  static cosmo = define('user', {
    resolvers: {
      totalFBFriends: {
        deps: { FriendShips: true },
        resolve: (rows) => rows.map((row) => row.FriendShips.length),
      },
      mutualFriends: {
        resolve: (rows, { withUserId }) => …,
      },
    },
  });
}

export class Place extends PlaceShape {
  static cosmo = define('place', {
    expressions: {
      distance: { sql: (sql, { from }) => sql`ST_Distance(…)` },
      nameLength: { sql: (sql) => sql`char_length(name)` },
    },
  });
}
```

`defineCustom<M>()` returns the **definer** for a model set;
`define(model, config)` is an identity function whose job is typing: a static
initializer has no contextual type of its own, so the definer supplies the
model's slice of `CustomConfig<M>` — and does one thing the registry cannot: it
**infers each resolver's rows from its own `deps`**. `rows` in `totalFBFriends`
above is `(PK row & { FriendShips: FriendShip[] })[]` with no annotation; an
entry without deps sees the default row. Everything `custom-columns.md`
guarantees for an inline config entry (exact args and value types, total maps,
`never`-blocked unknown keys, no resolver-on-resolver deps) holds for the block,
and the returned value is exactly `CustomConfig<M>[K]`.

The model key is a **value**, and `M` lives on the outer call, because TS infers
all of a call's type arguments or none: `defineCustom<Models, 'user'>({ … })`
would leave nothing for the deps map to be inferred into. Inline,
`defineCustom<Models>()('user', { … })` works too; the once-per-project `define`
is the readable form.

### The assembler

```ts
const client = createClient({
  connection,
  metadata,
  custom: customFrom(User, Place),
});
```

`customFrom(...sources)` accepts:

- **classes** carrying `cosmoModel` and `cosmo` statics (a class with
  `cosmoModel` but no `cosmo` contributes nothing — a shape class passed for
  symmetry is fine; a plain `{ cosmoModel, cosmo }` object is read the same
  way);
- **plain partial configs** (`{ user: { resolvers: … } }`) for models whose
  config lives elsewhere, so a codebase can mix and migrate. (An inline object
  here has no contextual type — write its slices with `define`, or type them as
  `CustomConfig<Models>['user']`.)

It returns the intersection of the sources' contributions — `{ user: … }` for
`User` intersected with `{ place: … }` for `Place`, i.e.
`Pick<CustomConfig<M>, K>` for the covered keys `K` — and the type system then
decides whether that satisfies `createClient`'s `custom: CustomConfig<M>`: a
missing model with custom columns is a compile error at the call site (the same
"property is missing" a short object literal gets), a model without custom
columns is never required. No `M` is passed: the contributions are structural,
and `createClient` already holds the model set. At runtime the helper also
throws `CosmoError` when two sources claim one model (ambiguous merge is worse
than a loud one) and when a class has `cosmo` but no `cosmoModel` (an
un-generated class, or a stale classes file).

The runtime intake is untouched: `createClient` receives a plain object and
`buildSchema` validates it exactly as before (missing resolver/expression ⇒ the
existing "no resolver configured" error).

### Type-layer surface (`src/types/`)

- `ModelCustomConfig<M, K>` — exported (today an internal helper of
  `CustomConfig`), the per-model slice; `CustomConfig<M>[K]`.
- `CustomStatics<M, K>` —
  `{ readonly cosmoModel: K; readonly cosmo?: ModelCustomConfig<M, K> }`, the
  shape a class constructor must satisfy.
- `CustomSource` — what `customFrom` accepts: a class (or object) with
  `cosmoModel: string` and optional `cosmo`, or a plain object of slices.
- `CustomFrom<S extends readonly CustomSource[]>` — the return type: each
  source's contribution (a class's `{ [cosmoModel]: cosmo }`, an object itself,
  nothing for a bare shape class), intersected.
- `CustomDefiner<M>` — what `defineCustom<M>()` returns:
  `<K, const D>(model: K, config: DefineCustomConfig<M, K, D>) => ModelCustomConfig<M, K>`,
  where `D` (`CustomDeps<M, K>`, one slot per Custom column) is inferred `const`
  from the literal's `deps` so rows can be typed from them.
- `DefineCustomConfig<M, K, D>` — the definer's argument: the slice with a
  deps-precise resolver map.

`defineCustom` and `customFrom` are runtime exports of the barrel (`src/mod.ts`
via `src/client/`), typed with the above. Type tests pin: a block with a wrong
column name, a missing resolver, a wrong value type or a resolver-on-resolver
dep fails inside `define`; deps-typed rows inside a static block (plain, not
`readonly`, shapes); `customFrom(User)` alone fails against
`CustomConfig<Models>` when `Place` has custom columns;
`customFrom(User, Place)` passes; `customFrom(User, { place: … })` passes; a
class without `cosmo` is accepted and contributes no key; a class with `cosmo`
but no `cosmoModel` is rejected; `define('booking', {})` is the empty slice and
any block on it is an error.

## Decisions

| Decision               | Choice                                 | Why                                                                                                   |
| ---------------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Mechanism              | Statics + an assembler                 | Plain TS, framework-neutral, no decorators or reflection; the client contract is untouched.           |
| Model identity         | Emitted `static readonly cosmoModel`   | The user never repeats the key; subclasses inherit it; one literal per class is the whole cost.       |
| Typing the block       | `defineCustom<M>()` → `define(key, …)` | Static initializers lack contextual types; the definer supplies the slice and infers deps-typed rows. |
| Completeness           | Checked by `createClient`'s parameter  | Reuses the existing `CustomConfig` requirement; no second checker.                                    |
| Duplicates             | Runtime `CosmoError`                   | Two classes for one model is a wiring mistake, not a merge.                                           |
| Mixing objects         | Allowed in `customFrom`                | Migration path; a model's config can live wherever the team keeps it.                                 |
| Model key as a value   | `define('user', …)`, not `<M, 'user'>` | TS infers all type arguments or none; the deps map has to be inferred, so `M` alone is explicit.      |
| Runtime footprint      | One string static per emitted class    | The class token existed already; a literal is the smallest identity that survives subclassing.        |
| Where the helpers live | `src/client/` (runtime) + `src/types/` | The type layer stays type-only; the barrel exports both halves.                                       |

## Edge cases

- **Subclass overrides the static** (`static cosmo = …` redeclared): the
  subclass's block wins — ordinary static shadowing; the assembler reads the
  passed class only.
- **Two subclasses of one shape class both passed**: same `cosmoModel` ⇒
  duplicate ⇒ `CosmoError`.
- **A class passed whose model has no custom columns**: contributes nothing; a
  `cosmo` block on it is a type error (`ModelCustomConfig` for such a model is
  `{ resolvers?: never; expressions?: never }`).
- **Hand-written classes** (no generated shape): declare
  `static readonly cosmoModel = 'user' as const` yourself; the helper only needs
  the two statics.
- **Object source with a key also provided by a class**: duplicate ⇒ error.
- **`cosmo` present, `cosmoModel` missing**: `CosmoError` naming the class (and
  a type error — such a class fits neither `CustomSource` arm).
- **Static block under the wrong key** (`static cosmo = define('place', …)` on
  the user class): `customFrom` files the place slice under `user`, and
  `createClient`'s `CustomConfig<M>` rejects the mismatch.
- **Pascal-dodged class names** (`FooBar_`): irrelevant — identity is the
  static, not the class name.

## Interactions

- **`decorated-classes.md`**: the emitted shape gains `cosmoModel`; "zero
  runtime footprint" becomes "one string literal per class"; the decisions table
  gains the static. The runtime still never reads the classes file.
- **`custom-columns.md`**: the registry section points here for the colocated
  form; `ModelCustomConfig` becomes public.
- **`cli.md`**: no new flags; `--classes` output changes by one line per class.

## Out of scope

- Decorator-based registration.
- Statics for anything other than custom-column config (validation hooks,
  defaults) — no such runtime surfaces exist.
- Reading statics from the client at runtime.

## Runtime notes

- Modules: `src/cli/classes.ts` (emit `static readonly cosmoModel`),
  `src/types/client.ts` (`ModelCustomConfig` export, `CustomStatics`,
  `CustomSource`, `CustomFrom`, `CustomDeps`, `DefineCustomConfig`,
  `CustomDefiner`), `src/client/custom.ts` (new: `defineCustom`, `customFrom`
  with the duplicate/missing-key checks), `src/mod.ts` (exports). Type-layer
  change under the probe → fix → pin loop (`tests/type-tests.ts`).
- Deps inference mechanics: the deps map `D` is a `const` type parameter (so
  `true` stays `true` and nested selects keep their shape) inferred through a
  mapped type homomorphic in `D` — a reverse mapped type, which infers each slot
  from its entry's `deps` even though the sibling `resolve` arrow is
  context-sensitive (making the whole resolver map the type variable blocks
  inference in the first pass and rows come out as the constraint). The const
  inference leaves the literal `readonly`; the rows are computed from a writable
  copy intersected with the original, so they read as the plain shapes
  `CustomResolver` produces while the `Deps` constraint stays provable.
- Acceptance: type tests as listed above; e2e (`classes_test.ts`): the emitted
  file carries the static and still type-checks/fmt-cleans; a client built with
  `customFrom` over subclasses of the fixture's classes runs a Custom and a
  CustomSql read identically to the object form; duplicate and missing-key
  errors; the mixed class + object form. Unit: `customFrom` merge order and key
  collection. Coverage gate unchanged.
