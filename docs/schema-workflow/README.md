# The schema workflow

From an empty project to a working client, cosmo's schema pipeline has five
commands and one config file. The database is the source of structural truth:
`cosmo pull` introspects it into generated base interfaces, you extend those
with the semantics the database can't know (relations, soft delete, narrowed
JSON shapes, custom columns), and `cosmo generate` reads the result through the
TypeScript checker into the artifact `createClient` consumes. The contract is
[`specs/cli.md`](../../specs/cli.md); the worked example throughout is
[`examples/blog/`](../../examples/blog), a real consumer project installed from
GitHub.

## In this guide

- [cosmo.json](config.md)
- [cosmo pull: the database into base interfaces](cosmo-pull.md) — also: The
  entry file
- [Declaring relations](relations.md)
- [cosmo generate: models into the metadata artifact](cosmo-generate.md) — also:
  subscription-setup, migrate, seed
- [createClient options overview](client-options.md)
