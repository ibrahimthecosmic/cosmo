# The schema workflow: cosmo generate: models into the metadata artifact

Part of [The schema workflow](README.md).

## `cosmo generate`: models into the metadata artifact

`generate` loads the entry file through the TypeScript compiler API, classifies
every property against the tag markers, and emits the artifact `createClient`
consumes — `cosmo.metadata.ts` (a small module) plus `cosmo.metadata.json`
beside it (the data, JSON because every runtime parses it natively — an order of
magnitude faster to import than the equivalent TS literal at schema scale, per
`specs/metadata.md`'s own measurements):

<!-- docs-check: skip -->

```ts
// generated: cosmo.metadata.ts (the data is cosmo.metadata.json)
import type { CosmoMetadata } from 'cosmo';
import data from './cosmo.metadata.json' with { type: 'json' };

export const metadata = data as unknown as CosmoMetadata;

export type { Models } from './models.ts';
```

Per model, the artifact records table/column names, decode families, key groups,
relation join columns (including a polymorphic discriminator's map),
custom-column kinds, i18n wiring and replica identity — everything the
[`metadata.md`](../../specs/metadata.md) spec lists as a runtime obligation, so
nothing on the hot path re-reads TypeScript or the live database. The blog's own
`check` script runs the two things that keep the artifact honest:

```json
// examples/blog/package.json (scripts)
{
  "pull": "cosmo pull",
  "generate": "cosmo generate",
  "check": "tsc --noEmit -p tsconfig.json && cosmo generate --check",
  "seed": "cosmo seed",
  "start": "node src/main.ts"
}
```

`--check` re-derives the artifact and diffs it against what's on disk instead of
writing, naming the first difference and exiting nonzero — the CI guard against
a schema change that never got a `cosmo generate`. There's no watch mode: both
runtimes already re-run a one-shot command on a save, so `generate` only had to
stop rewriting a current output on every run (it used to, which made a watcher
restart on its own writes):

```sh
node --watch-path=src node_modules/cosmo/dist/cli/main.js generate
deno run -A --watch=src ./node_modules/cosmo/dist/cli/main.js generate
```

### Large schemas

`generate` reads the entry file with the TypeScript checker, so it needs about
the memory `tsc` needs to check the models: on a schema of 1,000 models,
`cosmo
generate` peaked at 554 MB, `tsc` on the entry file alone at 495 MB, and
type-checking a one-line file that calls `createClient` over them at 912 MB.
Node sizes its heap to about half of a container's memory, so in a 512 MB CI
container both abort with "JavaScript heap out of memory". Give them the heap
explicitly:

```sh
NODE_OPTIONS=--max-old-space-size=1536 pnpm exec cosmo generate --check
NODE_OPTIONS=--max-old-space-size=1536 pnpm exec tsc --noEmit
```

The running client is not affected: it reads the generated JSON, never the
TypeScript.

### `--classes` and class statics (optional)

`generate --classes <path>` emits one plain class per entry model, mirroring its
result shape with unwrapped carrier types — `declare`d fields, zero runtime
footprint, a token GraphQL/NestJS codebases can extend and decorate instead of
writing every model twice (`specs/decorated-classes.md`). The runtime client
never reads this file. If a project also uses `Custom`/`CustomSql` columns,
[`specs/class-statics.md`](../../specs/class-statics.md)'s `customFrom(...)`
reads a `cosmo` static off each emitted class's subclass and assembles the
`CustomConfig` `createClient` takes — resolvers and SQL expressions live next to
the class that carries the field, checked at `createClient`'s call site exactly
as a hand-written config object is.

## `subscription-setup`, `migrate`, `seed`

Three more commands share this file's config and URL chain:

- **`cosmo subscription-setup`** reconciles a Postgres publication with the
  tables the artifact covers, and applies replica-identity changes
  (`--replica-identity-full`, `--tenant-key`) — the provisioning step live
  queries need before their first `subscribe()`. See
  [Live queries](../live-queries/README.md) and
  [Durable slots](../durable-slots.md).
- **`cosmo migrate`** applies hand-written SQL files in order and records each
  in a ledger table; there is no models-to-database direction and no diff engine
  — the SQL you review is the SQL that runs, and `migrate` hands off to `pull`
  afterwards so the base file follows. See
  [Migrations](../migrations/README.md), and its "Working as a team" for merges,
  late migrations and a dev database shared across branches
  (`cosmo migrate reset`).
- **`cosmo seed`** builds a client from this same config and hands it to one
  module, which writes rows. See [Seeding a database](../seeding.md).
