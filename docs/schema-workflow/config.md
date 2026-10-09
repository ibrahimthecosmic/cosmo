# The schema workflow: cosmo.json

Part of [The schema workflow](README.md).

## `cosmo.json`

Every command searches for `cosmo.json` upward from the current directory
(`--config` overrides the search), and any flag overrides the matching config
key. Missing config and missing flags fall back to the ad-hoc behavior
(`$DATABASE_URL`, stdout), so the CLI stays usable without one. The blog's own
config uses five of the keys:

```jsonc
// examples/blog/cosmo.json
{
  "url": "env:DATABASE_URL",
  "models": {
    "base": "src/models.base.ts",
    "entry": "src/models.ts"
  },
  "metadata": "src/cosmo.metadata.ts",
  "seed": "src/seed.ts",
  "publication": "cosmo"
}
```

Every key the file can carry, at every depth (`src/cli/config.ts`):

| Key                      | Command                       | Meaning                                                                                                                                                 |
| ------------------------ | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `url`                    | all                           | Connection URL, or `env:<NAME>` indirection — never a literal secret checked in.                                                                        |
| `models.base`            | `pull`                        | `pull`'s output: the generated base interfaces (overwritten every run).                                                                                 |
| `models.entry`           | `generate`                    | The user-owned entry file `generate` reads.                                                                                                             |
| `metadata`               | `generate`                    | `generate`'s artifact output path (`.ts`; the `.json` beside it is implied).                                                                            |
| `classes`                | `generate --classes`          | Optional shape-classes output ([Decorated classes](cosmo-generate.md#--classes-and-class-statics-optional)).                                            |
| `seed`                   | `seed`                        | The module `cosmo seed` runs.                                                                                                                           |
| `publication`            | `subscription-setup`          | Publication name; `generate` carries it into the artifact so the runtime reads it in one place.                                                         |
| `tenantKey`              | `pull` / `subscription-setup` | The tenant column: `pull` tags it `Tenant` on every table with it NOT NULL, and it is the replica identity key ([Tenant scopes](../tenancy/README.md)). |
| `subscription.tenantKey` | `subscription-setup`          | Tenant column exposed via `REPLICA IDENTITY USING INDEX` on every table carrying it.                                                                    |
| `import`                 | `pull` / `generate`           | Import specifier emitted for cosmo's own types (default `'cosmo'`).                                                                                     |
| `pull.exclude`           | `pull`                        | Tables pull neither emits nor warns about: `name`, `schema.name`, `*` globs.                                                                            |
| `migrations.dir`         | `migrate`                     | Migration files directory, config-relative (default `migrations`).                                                                                      |
| `migrations.table`       | `migrate`                     | The ledger table name, an identifier (default `cosmo_migrations`).                                                                                      |
| `migrations.lockTimeout` | `migrate`                     | Milliseconds each statement waits for a lock before its file is retried (default 5000; `0` = forever).                                                  |
| `relay.*`                | `relay`                       | Listen address, slot, `env:`-only token, buffer caps, HA knobs — see [The relay](../relay/README.md).                                                   |

A key the file doesn't have is refused with the nearest match
(`unknown key "model" (did you mean "models"?)`), and `relay.token` must be an
`env:` reference — a literal there is a config error, not silently accepted. The
connection URL, from whichever source wins (`--url`, then `url`, then
`$DATABASE_URL`), must be non-empty and scoped `postgres://`/`postgresql://`; a
`mysql://…` URL used to fail as a bare DNS lookup instead of naming the
mismatch.
