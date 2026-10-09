# Typing application code: What a schema costs the type-check

Part of [Typing application code](README.md).

## What a schema costs the type-check

The type layer's cost grows with what a query touches, not with the schema: a
query over a small model costs a few thousand instantiations however many tables
the project has, and `createClient` about 400 per table. The first query in a
program also pays for the parts of the registry it reaches — its model's
relation targets, and whether `lang` is live on it, which is a search outward
from that model.

An **editor** pays more than a batch `tsc`: every edit gives TypeScript a fresh
checker, so the completion you ask for inside a query re-derives the client's
type and the call's inference each time. On a few-model schema that is about
100–200 ms per keystroke; at 200 tables, around a second, much of it the
registry-wide parts of `createClient`'s type (`deno task bench:editor` in the
repository measures it). Annotating the exported client —
`export const client: Client<Models, Lang> = createClient(…)` — keeps files that
import it from re-checking the `createClient` call.

Go-to-definition, find-references and rename work through queries: from a
`where`, `select`, `orderBy` or `data` key, and from a property of a result row,
they reach the model's declaration, so "find all references" on a column lists
every query that names it before you drop it.

Two shapes are worth knowing about:

- **A very wide table** costs in proportion to its columns: a query on a
  1,600-column table (Postgres's limit) takes about 117K instantiations. It
  checks fine, and every CLI command handles it; if a few such queries sit in
  one file, the editor feels it.
- **Hundreds of tables**: a 1,000-table registry checks in about 10 s (it took
  34 s before v0.14.0, B154); the relation types are the bulk of it.
  `deno task bench:types` in the repository measures a generated schema of any
  size (`--tables=N`).
