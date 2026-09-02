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

export class User extends UserShape {
  static cosmo = defineCustom<Models, 'user'>({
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
  static cosmo = defineCustom<Models, 'place'>({
    expressions: {
      distance: { sql: (sql, { from }) => sql`ST_Distance(…)` },
      nameLength: { sql: (sql) => sql`char_length(name)` },
    },
  });
}
```

`defineCustom<M, K>(config)` is an identity function whose only job is
contextual typing: a static initializer has no contextual type of its own, so
the helper supplies `ModelCustomConfig<M, K>` — the per-model slice of
`CustomConfig<M>` — and returns it unchanged. Everything `custom-columns.md`
guarantees for an inline config entry (deps-precise rows, exact args and value
types, `never`-blocked unknown keys) holds for the block.

### The assembler

```ts
const client = createClient({
  connection,
  metadata,
  custom: customFrom<Models>(User, Place),
});
```

`customFrom<M>(...sources)` accepts:

- **classes** carrying `cosmoModel` and `cosmo` statics (a class with
  `cosmoModel` but no `cosmo` contributes nothing — a shape class passed for
  symmetry is fine);
- **plain partial configs** (`{ user: { resolvers: … } }`) for models whose
  config lives elsewhere, so a codebase can mix and migrate.

It returns `Pick<CustomConfig<M>, K>` where `K` is the union of the sources'
model keys — the type system then decides whether that satisfies
`createClient`'s `custom: CustomConfig<M>`: a missing model with custom columns
is a compile error at the call site (the same "property is missing" a short
object literal gets), a model without custom columns is never required. At
runtime the helper also throws `CosmoError` when two sources claim one model
(ambiguous merge is worse than a loud one) and when a class has `cosmo` but no
`cosmoModel` (an un-generated class, or a stale classes file).

The runtime intake is untouched: `createClient` receives a plain object and
`buildSchema` validates it exactly as before (missing resolver/expression ⇒ the
existing "no resolver configured" error).

### Type-layer surface (`src/types/`)

- `ModelCustomConfig<M, K>` — exported (today an internal helper of
  `CustomConfig`), the per-model slice.
- `CustomStatics<M, K>` —
  `{ readonly cosmoModel: K; cosmo?: ModelCustomConfig<M, K> }`, the shape a
  class constructor must satisfy.
- `CustomFrom<M, S extends readonly unknown[]>` — the return type: the union of
  each source's keys (a class's `cosmoModel` literal, an object's keys), picked
  from `CustomConfig<M>`.

`defineCustom` and `customFrom` are runtime exports of the barrel (`src/mod.ts`
via `src/client/`), typed with the above. Type tests pin: a class with a wrong
column name fails inside `defineCustom`; `customFrom(User)` alone fails at
`createClient` when `Place` has custom columns; `customFrom(User, Place)`
passes; `customFrom(User, { place: … })` passes; deps-typed rows inside a static
block; a class without `cosmo` is accepted and contributes no key.

## Decisions

| Decision               | Choice                                 | Why                                                                                             |
| ---------------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Mechanism              | Statics + an assembler                 | Plain TS, framework-neutral, no decorators or reflection; the client contract is untouched.     |
| Model identity         | Emitted `static readonly cosmoModel`   | The user never repeats the key; subclasses inherit it; one literal per class is the whole cost. |
| Typing the block       | `defineCustom<M, K>` identity helper   | Static initializers lack contextual types; the helper supplies the per-model slice.             |
| Completeness           | Checked by `createClient`'s parameter  | Reuses the existing `CustomConfig` requirement; no second checker.                              |
| Duplicates             | Runtime `CosmoError`                   | Two classes for one model is a wiring mistake, not a merge.                                     |
| Mixing objects         | Allowed in `customFrom`                | Migration path; a model's config can live wherever the team keeps it.                           |
| Runtime footprint      | One string static per emitted class    | The class token existed already; a literal is the smallest identity that survives subclassing.  |
| Where the helpers live | `src/client/` (runtime) + `src/types/` | The type layer stays type-only; the barrel exports both halves.                                 |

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
- **`cosmo` present, `cosmoModel` missing**: `CosmoError` naming the class.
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
  `CustomFrom`), `src/client/custom.ts` (new: `defineCustom`, `customFrom` with
  the duplicate/missing-key checks), `src/mod.ts` (exports). Type-layer change
  under the probe → fix → pin loop (`tests/type-tests.ts`).
- Acceptance: type tests as listed above; e2e (`classes_test.ts`): the emitted
  file carries the static and still type-checks/fmt-cleans; a client built with
  `customFrom` over subclasses of the fixture's classes runs a Custom and a
  CustomSql read identically to the object form; duplicate and missing-key
  errors; the mixed class + object form. Unit: `customFrom` merge order and key
  collection. Coverage gate unchanged.
