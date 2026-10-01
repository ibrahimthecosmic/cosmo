# Seeding

## Overview

`cosmo seed` runs one module against a client cosmo builds. Everything a seed
script otherwise repeats — reading the URL out of the environment, importing the
metadata artifact, `createClient`, and the `$disconnect` that keeps the process
from hanging at the end — moves into the command. What is left in the file is
the part that is actually the user's: which rows to write.

```jsonc
// cosmo.json
{
  "url": "env:DATABASE_URL",
  "metadata": "src/cosmo.metadata.ts",
  "seed": "src/seed.ts" // what `cosmo seed` runs
}
```

```ts
// src/seed.ts
import { defineSeed } from 'cosmo';
import type { Models } from './cosmo.metadata.ts';

export default defineSeed<Models>({
  run: async (client) => {
    await client.author.create({
      data: { email: 'ada@example.blog', name: 'Ada' },
    });
  },
});
```

```sh
cosmo seed                # the configured module
cosmo seed dev/demo.ts    # any module, config or not
```

## Goals

- **No client boilerplate in the seed file.** The command owns the connection
  URL (`--url` > `cosmo.json#url` > `$DATABASE_URL`, the same chain as every
  other command), the artifact, and the client's lifecycle.
- **Typed like the rest of cosmo.** `defineSeed<Models>` infers `run`'s
  parameter as `Client<Models>` — the seed writes against the same typed surface
  the app does, and a column that no longer exists is a compile error.
- **Any module, no ceremony.** A file that just needs a client default-exports a
  function; `defineSeed` is only needed when the client takes configuration.
- **One runtime story.** The module is imported, not shelled out to: Deno runs
  TypeScript natively and Node ≥ 22 strips types, so there is no bundler,
  `tsx`-style loader, or configured command to keep in sync.

## Non-goals

- **No seed data format.** No CSV/JSON loader, no faker integration, no `@seed`
  decorators. A seed is a program; cosmo hands it a typed client.
- **No ordering, tracking or idempotence.** Unlike migrations there is no
  ledger: `cosmo seed` runs what you point it at, every time. A seed that must
  be re-runnable writes it that way (`deleteMany` first, or upserts).
- **No implicit transaction.** See the decision below.
- **Not part of `migrate`.** `cosmo migrate` never seeds; seeding data through a
  migration file is still possible and still a user's choice (`migrations.md`),
  but the two commands stay separate.

## Approach

### The module contract

The module's **default export** is either form:

```ts
// Function form — a client is all it needs.
export default async (client) => { ... };

// Object form — `run`, plus client options the models require.
export default defineSeed<Models, Lang>({
  options: { custom, defaultLang: 'en' },
  run: async (client) => { ... },
});
```

`defineSeed` is an identity function; it exists for inference. Its `options` is
`SeedClientOptions<M, L>` — `createClient`'s options minus `connection` and
`metadata`, which the command supplies:

```ts
export type SeedClientOptions<
  M extends ModelsCombined,
  L extends LangConfig = LangConfig,
> =
  & Omit<ClientOptionsBase<M, L>, 'connection' | 'metadata'>
  & ScalarsOption<M>;
```

`options` is not decoration: a model set with `Custom`/`CustomSql` columns fails
`createClient`'s metadata validation without its `custom` entry
(`custom-columns.md`), and one that narrows an `Opaque` column past `string`
requires `scalars` (`extensible-scalars.md`). The same object the app passes to
`createClient` goes here, minus the two members the command owns. Everything
else `createClient` accepts — `defaultLang`, `cache`, `onQuery`, `subscribe` —
is available and rarely wanted.

### What the command does

1. Resolve the module: the positional argument (against cwd) if given, else
   `cosmo.json#seed` (against the config's directory). Neither is an error.
2. Import it and validate the default export. A module that is missing, fails to
   load, or exports neither form is a `CliError` — reported, exit 4, no stack.
3. Load the metadata artifact (`--metadata` > `cosmo.json#metadata`) the way
   `subscription-setup` does. No artifact configured is an error.
4. `createClient({ ...options, connection: url, metadata })`.
5. `await run(client)`, then `$disconnect()` in a `finally` — the pool the
   command opened is the command's to close, whether the seed succeeded or
   threw.
6. Exit 0, logging the module and the elapsed time. A seed that throws exits 4
   with its error.

## Decisions

| Decision            | Choice                                | Why                                                                                                                                         |
| ------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Running the file    | `import()` it in-process              | Both runtimes load TS directly; a configured command (Prisma's `"seed"`) is a second toolchain to keep working.                             |
| The client          | Built by the command, passed to `run` | The boilerplate is the whole point; the URL chain and `$disconnect` are already the CLI's.                                                  |
| Client options      | Optional `options` on the module      | `custom`/`scalars` are required by some model sets and unknowable from the config — but only those users pay for them.                      |
| Transaction         | None implicitly                       | A wrapper would hand `run` a `BaseClient`, taking away `$transaction`, savepoints and retry; `client.$transaction` is one line when wanted. |
| Both export forms   | Function _or_ `{ run, options }`      | The common case needs no import from cosmo at all; the object form is there when the client needs configuring.                              |
| Idempotence         | The seed's problem                    | Seeds differ (truncate-and-fill, upsert, append); a ledger would imply an ordering and a rollback story this does not have.                 |
| Multiple seed files | One module                            | A module that needs parts imports them; a list in config invents an ordering contract.                                                      |

## Edge cases

- **A seed wanting atomicity** writes it:
  `await client.$transaction(async (tx) => …)` inside `run`. All of
  `transactions.md` applies, `retry` included.
- **A seed that throws** propagates: exit 4, the error as reported by the CLI's
  usual handler, and the pool closed on the way out. Rows written before the
  throw stay written — that is what "no implicit transaction" means.
- **Live queries in a seed** work (the client is a full `Client`), and
  `$disconnect` destroys them. Nothing about seeding needs them.
- **The artifact is stale** (a column the model declares was dropped): the seed
  fails the way any client does, at the statement. `cosmo generate --check` is
  the guard, and it belongs in the pipeline before `seed`, not inside it.
- **A seed module that is plain JavaScript** works — the command imports it, and
  neither runtime cares which it is.
- **`cosmo seed` with no database** is not special-cased: it fails at connect
  like every other command that talks to Postgres.

## Interactions

- **`cli.md`**: `seed` is the fifth command, config key `seed`, same URL and
  `--config` resolution.
- **`metadata.md`**: the artifact is loaded as a value (the shared loader
  `subscription-setup` uses), so a seed sees exactly what the app's client sees.
- **`custom-columns.md` / `extensible-scalars.md`**: why `options` exists.
- **`migrations.md`**: schema first, then seed; `cosmo migrate` does not call
  this command.
- **`client-lifecycle.md`**: `$disconnect` is the command's obligation, not the
  module's.

## Runtime notes

- The module is imported once per invocation from a `file://` URL, so a seed's
  own top-level code runs exactly once, before `run`.
- Importing the module before connecting is deliberate: a typo in the seed file
  is reported without a round trip to the database.
