# Seeding a database

A seed script is mostly not about seeding. It reads a URL out of the
environment, imports the metadata artifact, calls `createClient` with the same
options the app passes, and — if you remember — calls `$disconnect()` at the end
so the process exits instead of hanging on an open pool. Then, somewhere in the
middle, it writes rows.

`cosmo seed` takes the first part. You point `cosmo.json` at a module, the
command builds the client and hands it to you:

<!-- docs-check: skip -->

```jsonc
// cosmo.json
{
  "url": "env:DATABASE_URL",
  "models": { "base": "src/models.base.ts", "entry": "src/models.ts" },
  "metadata": "src/cosmo.metadata.ts",
  "seed": "src/seed.ts"
}
```

```ts
// src/seed.ts
import { defineSeed } from 'cosmo';
import type { Models } from './cosmo.metadata.ts';
import { custom } from './custom.ts';

export default defineSeed<Models, { langs: 'en' | 'bn'; defaultLang: 'en' }>({
  options: { custom, defaultLang: 'en' },
  run: async (client) => {
    await client.author.create({
      data: { email: 'ada@example.blog', name: 'Ada' },
    });
  },
});
```

```sh
cosmo seed              # the module cosmo.json names
cosmo seed dev/demo.ts  # any module; the positional wins
```

The contract is [`specs/seeding.md`](../specs/seeding.md).

## `client` is the client

Not a restricted one. `run` receives the same `Client<Models, Lang>` the app
builds, so everything a query can do a seed can do — nested writes, translated
columns, transactions, `$raw`. Each `defineSeed` below is what the module
default-exports; they are named here only so this guide's snippets can share a
file:

```ts
const withPosts = defineSeed<Models, { langs: 'en' | 'bn'; defaultLang: 'en' }>(
  {
    options: { custom, defaultLang: 'en' },
    run: async (client) => {
      const ada = await client.author.create({
        data: {
          email: 'ada@example.blog',
          name: 'Ada',
          Posts: {
            create: {
              data: [{
                slug: 'hello-cosmo',
                title: 'Hello, cosmo',
                body: 'A type-first ORM for Postgres.',
                tags: ['postgres'],
              }],
            },
          },
        },
        include: { Posts: true },
      });
      // Typed all the way down: `ada.Posts[0].slug` is a string, and a column
      // that no longer exists does not compile.
      console.log(`${ada.name}: ${ada.Posts.length} post(s)`);
    },
  },
);
```

That is also why there is no implicit transaction. Wrapping `run` would mean
handing it a transaction client, and `$transaction`, savepoints and `retry`
would all disappear from the surface. A seed that wants to be all-or-nothing
says so, in one line:

```ts
const atomic = defineSeed<Models, { langs: 'en' | 'bn'; defaultLang: 'en' }>({
  options: { custom, defaultLang: 'en' },
  run: (client) =>
    client.$transaction(async (tx) => {
      const ada = await tx.author.create({
        data: { email: 'ada@example.blog', name: 'Ada' },
      });
      await tx.post.create({
        data: {
          slug: 'hello',
          title: 'Hello',
          body: '…',
          tags: [],
          authorId: ada.id,
        },
      });
    }),
});
```

## Why `options`

The command knows the URL and the artifact. It cannot know the things your model
set requires of `createClient`:

- **custom columns** — a model declaring `Custom` or `CustomSql` fails
  `createClient` without its resolvers and expressions
  ([guide](custom-columns/README.md)),
- **narrowed `Opaque` columns** — a carrier past `string` requires its codec in
  `scalars` ([guide](extensible-scalars/README.md)).

`options` is `createClient`'s options minus `connection` and `metadata`, so the
object your app already builds goes straight in. Everything else it accepts —
`defaultLang`, `cache`, `onQuery` — is available there too.

When a schema needs none of that, skip `defineSeed` and the import entirely:

<!-- docs-check: skip -->

```ts
// src/seed.ts — a schema with nothing to configure. The parameter needs a
// type under `strict`; `any` keeps the form bare (TS7006 otherwise).
// deno-lint-ignore no-explicit-any
export default async (client: any) => {
  await client.gadget.createMany({
    data: [{ name: 'sprocket' }, { name: 'widget' }],
  });
};
```

A bare default-exported function is the other accepted form. It is untyped,
which is the trade: `defineSeed<Models>` exists to infer `client`.

## Re-running it

`cosmo seed` keeps no ledger. Unlike `cosmo migrate` it does not record what
ran, does not order anything, and will happily run the same module twice — the
second run of the snippet above fails on the unique email, which is usually the
right answer for a script you meant to run once.

A seed you intend to re-run says so itself. Clearing first is the blunt version,
and reads the same as the example's:

```ts
const reRunnable = defineSeed<
  Models,
  { langs: 'en' | 'bn'; defaultLang: 'en' }
>({
  options: { custom, defaultLang: 'en' },
  run: async (client) => {
    // `force` hard-deletes soft-deletable rows; the FKs cascade to comments
    // and translations.
    await client.post.deleteMany({ where: {}, withDeleted: true, force: true });
    await client.author.deleteMany({ where: {} });
    await client.author.create({
      data: { email: 'ada@example.blog', name: 'Ada' },
    });
  },
});
```

`upsert` is the surgical version when only some rows are fixtures.

## Where it sits in the pipeline

```sh
cosmo migrate              # schema first — and `pull` + `generate --check` after it
cosmo subscription-setup   # once, and after adding a model
cosmo seed                 # rows
```

`migrate` never seeds: a migration file that inserts data is applied once, ever,
and recorded in the ledger — right for a lookup table that is part of the
schema, wrong for development fixtures you want to redo. Seeds are the second
kind.

Failures are ordinary. A seed that throws exits 4 with its error, the rows it
already wrote stay written (no implicit transaction), and the pool closes on the
way out either way.
