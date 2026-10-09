# Getting started

From an empty directory to a query and a live query, with nothing but the CLI
and an editor. You need Node 26 (24 works too), pnpm, and a Postgres 13 or newer
server; the live query at the end also needs `wal_level = logical` and a role
with `REPLICATION`
([deployment](deployment/poolers.md#live-queries-on-the-server)).

## 1. A project

```sh
mkdir notes && cd notes
pnpm init
```

Set `"type": "module"` in `package.json`: cosmo is ESM only. cosmo and its
Postgres driver both install from GitHub and build on install, which pnpm allows
only when the project says so. Create `pnpm-workspace.yaml`:

```yaml
blockExoticSubdeps: false # the driver fork is a git-hosted subdependency
allowBuilds:
  cosmo: true # `prepare` compiles dist/
  postgres: true # the fork regenerates its cjs/deno/cf outputs
```

Then install, and add the `tsconfig.json` from the
[README](../README.md#install-from-github--not-published-to-npm):

```sh
pnpm add 'cosmo@github:ibrahimthecosmic/cosmo#v0.16.0'
pnpm add -D typescript @types/node
```

## 2. `cosmo.json`

There is no `cosmo init`; the config is four paths and the URL's source:

```json
{
  "url": "env:DATABASE_URL",
  "models": { "base": "src/models.base.ts", "entry": "src/models.ts" },
  "metadata": "src/cosmo.metadata.ts",
  "publication": "cosmo"
}
```

## 3. The schema, as a migration

The database is the source of the schema: write SQL, and cosmo reads it back.

```sh
export DATABASE_URL=postgres://user:password@localhost:5432/notes
pnpm exec cosmo migrate new create_notes
```

Put the table in the file it scaffolded under `migrations/`:

```sql
CREATE TABLE notes (
  id serial PRIMARY KEY,
  title text NOT NULL,
  body text,
  created_at timestamptz NOT NULL DEFAULT now()
);
```

`pnpm exec cosmo migrate` applies it, then runs `pull`, which writes
`src/models.base.ts` (generated — never edit it) and scaffolds `src/models.ts`,
the entry file you own: `interface Note extends NotesBase {}` and its line in
`Models`. It ends by saying there is no metadata artifact yet, which is the next
step.

## 4. The artifact and the publication

```sh
pnpm exec cosmo generate            # src/cosmo.metadata.ts + .json
pnpm exec cosmo subscription-setup  # the publication live queries read
```

## 5. Code

`src/main.ts` — `custom` appears in other guides only because their example
schema has custom columns; without them this is the whole call:

<!-- docs-check: skip -->

```ts
import process from 'node:process';
import { createClient } from 'cosmo';
import { metadata, type Models } from './cosmo.metadata.ts';

const client = createClient<Models>({
  connection: process.env.DATABASE_URL!,
  metadata,
});

await client.note.create({ data: { title: 'First note' } });
const found = await client.note.findMany({
  where: { title: { iContains: 'first' } },
  orderBy: { createdAt: 'desc' },
});
console.log(found);

const live = client.note.findMany({ subscribe: true });
live.on('data', ({ data }) => console.log(data.length, 'notes'));
live.on('error', (error) => console.error(error.message));
await client.note.create({ data: { title: 'Second note' } }); // live: 2 notes

setTimeout(() => client.$disconnect(), 1000);
```

Run it with `node src/main.ts` — Node 26 runs TypeScript directly. On Deno, add
a `deno.json` with `"nodeModulesDir": "manual"` and run
`deno run -A src/main.ts`; the install stays pnpm's, since `deno install` cannot
fetch `github:` dependencies.

## 6. Every change after this

1. `pnpm exec cosmo migrate new <name>`, write the SQL.
2. `pnpm exec cosmo migrate` — applies it and runs `pull`. A new table gets a
   stub appended to `src/models.ts`; `generate` names every pulled table the
   entry does not register yet.
3. `pnpm exec cosmo generate`. `cosmo generate --check` in CI fails on a stale
   artifact, and a client built from one says `unknown column` with the same
   hint.
4. `pnpm exec cosmo subscription-setup` after adding a model live queries read.

An id column declared `bigserial` or `bigint` reads as a JavaScript `bigint`
([querying](querying/filters.md#bigint-ids)). From here,
[the schema workflow](schema-workflow/README.md) covers relations and the entry
file, and [querying](querying/README.md) the rest of the read and write surface.

## 7. Working with a coding agent

An agent (Claude Code, Codex, Cursor, …) has never seen cosmo: it knows what it
reads in your project. Paste this into the project's `CLAUDE.md` or `AGENTS.md`
so it reads the right small file first instead of guessing from another ORM's
habits or reading cosmo's type sources:

<!-- docs-check: skip -->

```md
## Database: cosmo

This project uses cosmo (a type-first Postgres ORM). Before writing or changing
a query, read `node_modules/cosmo/docs/agents.md` (a one-page map), then only
the one guide file it names for the question. Do not read cosmo's `src/` or
`dist/`, the generated `*.meta.json` / `cosmo.metadata.json`, or all of
`src/models.base.ts` (grep it for one interface).

Schema changes: `pnpm exec cosmo migrate new <name>` → write the SQL →
`pnpm exec cosmo migrate` → register a new model in `src/models.ts` →
`pnpm exec cosmo generate`. `pnpm exec cosmo generate --check` must pass before
a commit. An error message names the guide file that explains it.
```
