# examples/blog

A small blog on cosmo, installed from GitHub exactly the way the
[README](../../README.md#install-from-github--not-published-to-npm) describes,
and run unchanged on **Node.js** and **Deno**. `src/main.ts` walks the surface a
consumer touches first — nested creates, translated columns, typed reads with
includes and counts, aggregates, custom columns, scalar-list and JSON updates,
soft delete, a transaction, a paginated result and a live query — asserting as
it goes, so it doubles as a smoke test of the installed package. CI runs it on
every push, and the guides in [`docs/`](../../docs/README.md) type-check their
snippets against this schema.

## Files

| File                        | Owner            | Purpose                                                       |
| --------------------------- | ---------------- | ------------------------------------------------------------- |
| `migrations/*.sql`          | you              | The database, as SQL migration files `cosmo migrate` applies. |
| `cosmo.json`                | you              | Paths and the publication name every `cosmo` command reads.   |
| `src/models.base.ts`        | `cosmo pull`     | Generated base interfaces — never edit.                       |
| `src/models.base.meta.json` | `cosmo pull`     | Introspection cache `generate` reads — commit it.             |
| `src/models.ts`             | you              | Entry file: public names + the semantics the DB cannot know.  |
| `src/cosmo.metadata.ts`     | `cosmo generate` | The artifact `createClient` consumes — commit it.             |
| `src/cosmo.metadata.json`   | `cosmo generate` | The artifact's data, which that module imports — commit it.   |
| `src/custom.ts`             | you              | Resolver + SQL expression behind the two custom columns.      |
| `src/seed.ts`               | you              | The module `cosmo seed` runs — rows, not client wiring.       |
| `src/main.ts`               | you              | The app.                                                      |
| `pnpm-workspace.yaml`       | you              | The two pnpm settings a git install of cosmo needs.           |

## Run it

You need Postgres 18 or newer with `wal_level = logical` (live queries ride
logical replication), Node ≥ 26, pnpm, and, for the Deno side, Deno 2.

```sh
# 1. An empty database
createdb cosmo_example_blog
export DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/cosmo_example_blog

# 2. Install — the repo is private: your git needs access to it (an SSH key,
#    or a token; see the root README). pnpm builds cosmo and the driver fork
#    on install; expect a minute the first time.
pnpm install

# 3. The schema: applies migrations/*.sql in order, then re-runs `pull`
#    (which reproduces the committed src/models.base.ts) and reports whether
#    the artifact is current
pnpm exec cosmo migrate

# 4. The publication live queries need, over the model tables the committed
#    artifact declares (idempotent; re-run after adding a model)
pnpm exec cosmo subscription-setup

# 5. Rows to start from: runs src/seed.ts against a client cosmo builds
pnpm exec cosmo seed

# 6. Run
pnpm start          # node src/main.ts
deno task start     # the same file under Deno
```

Expected output ends with `ok`. The script resets its own rows, so it is safe to
run repeatedly.

## The schema round-trip

The generated files are committed, but this is how they came to be, and what you
run after changing the database:

```sh
pnpm exec cosmo migrate new add_tags   # scaffold migrations/<timestamp>_add_tags.sql; write the SQL
pnpm exec cosmo migrate       # apply it; `pull` runs afterwards on its own
pnpm exec cosmo pull          # DB → src/models.base.ts (+ cache, + entry stubs for new tables)
#   edit src/models.ts        # rename, extend, elect soft-delete, declare translations…
pnpm exec cosmo generate      # models → src/cosmo.metadata.ts + .json
pnpm run check                # tsc --noEmit + `cosmo generate --check` (fails if the artifact is stale)
deno task check               # the same type-check under Deno
```

Two things `src/models.ts` shows that the spec convention implies but a first
read may miss:

- **Model names are yours.** `pull` scaffolds a singular stub per table
  (`Author extends AuthorsBase`, registered as `author`); rename anything you
  like. Only the entry file and its `Models` registration are read by
  `generate`, so `pull` can keep regenerating underneath.
- **Relations see your entry models.** The base file's relations reference
  `*Base` types, but `Post` adds translated columns, a narrowed JSON shape and a
  soft-delete marker, and `include: { Posts: … }` on an author sees all of them:
  the client resolves each relation target to the registered model that extends
  it (the runtime matches by table identity, the types by assignability). Only
  when two registered models are both assignable to one base — two tables with
  identical columns and relations — does a target stay on its base; redeclare
  that one relation in the entry file (`Posts: HasMany<Post, 'Author'>`) to
  pick. `ClientModel<Models, 'post'>` names what `client.post` is typed against,
  for annotations.

`migrations/` holds two files on purpose: the schema, and a
`-- cosmo: no-transaction` file with a concurrent index, so both execution paths
run in CI. `cosmo migrate status` exits 1 when anything is pending or an applied
file was edited ([guide](../../docs/migrations/README.md)).

`generate` fingerprints the extracted schema, not the source bytes, so a
formatter pass over the model files leaves the committed artifact current;
`cosmo generate --check` only goes red when something the runtime would see
changed (a column, a relation, a Custom column, an enum).
