# CLI — `cosmo pull` and `cosmo generate`

## Overview

Two commands with one seam between them:

- **`cosmo pull`** — DB → models. Introspects the connected database
  (`src/cli/introspect.ts`) and emits **generated base interfaces** carrying
  every tag introspection can prove (`PKey`/`Auto`/`Nullable`/`FKey`/
  relations/`Enum`/`Unique` groups/`PartitionKey`/view brands/…).
- **`cosmo generate`** — models → metadata. Reads the **final model interfaces**
  (base + user extensions) through the TypeScript checker and emits the
  value-level schema artifact (`metadata.md`) plus the `Models` registration
  wiring.

The DB owns structure; the user owns semantics the DB can't know. The split-file
convention below keeps both owners from overwriting each other — `pull` is a
sync tool forever, not a one-shot scaffold.

(The current `generate` command in `src/cli/main.ts` is this spec's `pull`
mid-implementation; it is renamed, and `generate` takes the new meaning.)

## Goals

- **Round-trip safety by construction**: re-running `pull` against a drifted DB
  updates generated code without touching a line the user wrote.
- **Checker-based extraction**: `generate` resolves each property's type via the
  TS compiler API and matches tag markers semantically. Tags hide behind aliases
  (`type Money = Numeric<bigint>`; `Unique<PKey<…>>` compositions) —
  syntax-level parsing is not an option. `typescript` is a dependency of the CLI
  only; nothing TS-aware ships in the runtime.
- **One config, flags override**: `cosmo.json` at the project root carries the
  paths and names every command needs; any flag overrides its config key.
- **Subscriptions prerequisites owned here**: publication creation and replica
  identity management are CLI surface (`subscriptions.md` defines what the
  runtime does with them).

## Non-goals

- **No seeding here.** `cosmo seed` is its own command with its own contract
  (`seeding.md`); it shares this file's config and URL resolution and nothing
  else.
- **No models → DB flow.** The database is the source of structural truth;
  schema changes flow DB → models, never models → DB. Schema changes themselves
  are hand-written SQL files applied by `cosmo migrate` (`migrations.md`), which
  hands off to `pull` afterwards. (Publication/replica-identity setup below is
  operational configuration, not schema migration.)
- **No AST merge.** `pull` never edits user-owned files; the interview
  explicitly chose the split-file convention over a TS-aware merge engine.
- **No class models.** Interfaces only (product decision; classes were
  considered and reverted — instance hydration costs touched every read path).
  The decorated-class _emitter_ half (shapes generated _from_ the models so
  GraphQL users don't write them twice) shipped as an **output format only**:
  `generate --classes` (`specs/decorated-classes.md`). Input stays interfaces.
- **No watch mode / daemon.** _Closed 2026-09-25_: both runtimes already re-run
  a one-shot command on a file change —
  `node --watch-path=src node_modules/cosmo/dist/cli/main.js generate` and
  `deno run -A --watch=src ./node_modules/cosmo/dist/cli/main.js generate`
  (probed on Node 26.5 and upstream Deno 2.9.7: one run per save). What stood in
  the way was `generate` itself: it rewrote its outputs on every run, so a
  watcher over the directory they live in restarted on its own writes (8 runs in
  15 s). A current output is now left untouched (B97). `pull` reads the
  database, which no file watcher sees, so it stays a command.

## Approach

### `cosmo.json`

```jsonc
{
  "url": "env:DATABASE_URL", // or a literal URL (discouraged)
  "models": {
    "base": "src/models.base.ts", // pull's output (generated, overwritten)
    "entry": "src/models.ts" // user-owned; what generate reads
  },
  "metadata": "src/cosmo.metadata.ts", // generate's output
  "seed": "src/seed.ts", // what `cosmo seed` runs (seeding.md)
  "publication": "cosmo", // publication name; generate carries it to the client
  "project": "orders", // this project's name in a database it shares (B263, B264)
  "relay": { // `cosmo relay` (relay.md)
    "listen": "127.0.0.1:7433",
    "slot": "cosmo_relay_cosmo",
    "token": "env:COSMO_RELAY_TOKEN", // env: reference only
    "replayBytes": 67108864,
    "socketBytes": 8388608,
    "txBytes": 4194304
  }
}
```

- `url` accepts `env:<NAME>` indirection so the config file never holds
  credentials; `--url` overrides. `relay.token` is `env:` **only** — a literal
  is a config error.
- All commands search for `cosmo.json` upward from cwd; `--config` overrides.
- Missing config + missing flags = the current behavior (`$DATABASE_URL`,
  stdout) so the CLI stays usable ad hoc.
- **Every key is known, at every depth.** One the file does not have is refused
  with the nearest one — `unknown key "model" (did you mean "models"?)`. Each
  known key was type-checked and nothing looked at the rest, so `model` for
  `models` sent `pull` to stdout and wrote nothing at exit 0, and `metadat` was
  never read at all (backlog B72). `publication` is held to the stream's rule
  (`subscriptions.md` "The publication name"), and `migrations.table` stays an
  identifier.
- **Tables pull leaves out** (B220): cosmo's own ledger (`migrations.table`),
  silently; other tools' ledgers in any schema — `_prisma_migrations`,
  `knex_migrations`, `knex_migrations_lock`, `SequelizeMeta`,
  `schema_migrations`, `ar_internal_metadata`, `django_migrations`,
  `flyway_schema_history`, `goose_db_version`, and
  `drizzle.__drizzle_migrations` — each named on stderr; and `pull.exclude`, a
  list of `name` (any schema) or `schema.name` patterns with `*` globs,
  silently. None is emitted, so `generate` never warns about one as
  unregistered. TypeORM's `migrations` is too common a real table name for the
  built-in list.
- **The connection URL is a Postgres URL.** Whichever source wins — `--url`,
  then `url` (directly or through `env:`), then `$DATABASE_URL` — it is not
  empty and its scheme is `postgres://` or `postgresql://`. The driver reads any
  string and ignores the scheme, so `mysql://…` failed as a DNS lookup, and an
  empty string connected as the operating-system user to the default database
  and failed as that login. Past the scheme, the URL is read the way the driver
  reads it (the first host of a multi-host list, `%`-decoded, through WHATWG
  `URL`, `client/options.ts#driverReads`): a malformed port or a bad escape made
  the driver throw a `TypeError` quoting the whole URL, password included
  (B156). The refusal names the source
  (`from env:DATABASE_URL (cosmo.json url)`) and never the URL, which carries
  credentials; as a backstop, any other error the CLI prints has a URL's
  password masked.

- **`project`** (B263, B264) names the project in a database other projects use
  too. `subscription-setup` records, per project, which tables it wants (see
  below) and keeps a table another project recorded; `migrate` tags its ledger
  rows with it and plans against its own (`migrations.md` "Ledger"). Unset, one
  app owns the database: nothing is told apart, as before. It has no default
  from the directory or the package name — those differ between a CI checkout
  and a deployment, and a ledger whose rows changed owner would re-apply every
  file.

### The command line

Each command takes the options its own help lists (`cosmo <command> --help`),
and `--url` and `--config` are every command's; anything else is refused, naming
the command that takes it:

```
cosmo migrate: --check is not a migrate option (generate takes it)
```

The refusal is the point: `--check` is generate's, migrate never read it, and
`cosmo migrate --check` applied every pending file; `pull --dry-run` wrote the
base it was asked to leave alone. `migrate` also takes the pull and generate
options its hand-off uses (`--base`, `--entry`, `--import`, `--schema`,
`--split`, `--no-scaffold`, `--metadata`, `--classes`, `--publication`), and its
subcommands take their own sets. The rest of what a command line carries is held
the same way:

- **A single-value option is given once.** A second `--url` used to replace the
  first in silence — the case a wrapper script that injects a default URL makes
  dangerous. A repeatable option (`--schema`, `--replica-identity-full`) and a
  repeated switch lose nothing, and pass.
- **A command takes the positionals it names**: `seed [file]`,
  `migrate new <name>`, `migrate status`, `migrate baseline`, `migrate reset`;
  none elsewhere. `cosmo pull models` pulled as if the word were not there, and
  `--replica-identity-full comments posts` — the spelling `docs/live-queries.md`
  printed — set `comments` and dropped `posts`; a word after a repeatable option
  is refused with "repeat it for each". An unknown migrate subcommand is named
  before its options are judged.
- **`subscription-setup` refuses the two pairs it can answer only one of**:
  `--drop-slot` drops the slot and does nothing else, so an action beside it
  (`--narrow`, `--all-tables`, `--tenant-key`, `--replica-identity-full`) was
  dropped; and `--narrow` and `--all-tables` ask for opposite publications.
  `--check` changes nothing, so any of those actions but `--tenant-key` (or
  `--drop-slot`, `--prune`) beside it is refused the same way; beside `--check`,
  `--tenant-key` names the column the check asks about (B437).
- **`--publication`** is held to the stream's rule, like the config key.
- **A value is never blank** (B418): every value-taking flag but `--url` (which
  names its source when empty) refuses an empty or whitespace value. An empty
  `--drop-slot` reported the slot "does not exist" at exit 0, `--import ""`
  wrote `from ''`, and `--ha-priority ""` read as 0. So does every `cosmo.json`
  string key that names something (B419: `"project": ""` was an identity of its
  own, distinct from leaving the key out). `env:` needs a variable name.
  `migrate new`'s name is a slug of at most 200 characters, refused as a usage
  error. `migrations.table` is at most 63 bytes, the length Postgres would
  truncate it to; `migrations.lockTimeout` / `statementTimeout` at most
  2,147,483,647 ms, the server's own cap; `relay.priority` / `--ha-priority` at
  most nine digits either side of zero (B417).

A failure is one line on stderr. The database's and the network's read as their
message and code; they used to read as a class name (`cosmo: PostgresError: …`,
`cosmo: Error: connect ECONNREFUSED …`), which looks like a crash inside cosmo:

```
cosmo pull: cannot connect to the database: password authentication failed for user "app" (28P01)
```

"cannot connect" marks the failures that happen before a connection is up: the
network's, the driver's connect timeout, SQLSTATE classes 08, 28 and 3D, `57P03`
and `53300`, and any other `FATAL` a server refuses a connection with — the set
the client calls a `ConnectionError` (B414). A failure without a code is a bug,
and keeps its class name for whoever reports it.

An unknown option is one line too, with the nearest flag cosmo knows, and an
unknown command names the nearest command; the help prints only for `--help` (on
stdout) and a bare `cosmo` (on stderr, a usage error). Node's own `parseArgs`
text — advice about `--` and positionals — followed by the whole help on stderr
was what both used to print (B230):

```
cosmo: unknown option --verison (did you mean --version?) — `cosmo <command> --help` lists a command's options
```

The help is one page per command (B431). `cosmo --help` lists the commands, one
line each, with the options every command takes and the exit codes;
`cosmo <command> --help` (and `cosmo migrate <subcommand> --help`) prints that
command's usage, its options, one example and the guide that explains it. A
page's options are the flags the parser accepts for that invocation
(`INVOCATIONS` in `src/cli/main.ts`), so the help cannot list a flag the command
refuses or miss one it reads. `migrate` lists the pull and generate flags its
hand-off passes on in one line, pointing at their pages. One text with every
command's options (8.3 KB) was what an agent asking about one command used to
read. A unit test holds every page to 3 KB and the overview to 1.5 KB.

`cosmo --version` (`-v`) prints the installed package's version — beside a
command too, but a word that is no command, or one the command does not take, is
refused (B418).

#### Exit codes

Scripts branch on the exit code, so it says which kind of outcome happened
(B230). Every failure used to exit 1, and `cosmo migrate status || ./apply.sh`
read a database outage as "migrations pending":

| Code | Meaning                                                                                                                                                                                           |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | Done.                                                                                                                                                                                             |
| 1    | The check found something: `migrate status` (pending, modified, out-of-order, renamed, a squash to record or blocked), `generate --check` (stale or missing artifact). Only a check exits 1.      |
| 2    | Usage or configuration: an unknown command, subcommand or option, an option given twice or with a bad value, a `cosmo.json` that does not parse, a path or connection URL that is not configured. |
| 3    | The database could not be reached or refused the login — the "cannot connect" failures above.                                                                                                     |
| 4    | The command ran and failed: a migration statement, a seed that threw, a refused model, a server refusal mid-command.                                                                              |
| 130  | Interrupted by SIGINT or SIGTERM (specs/migrations.md "Interruption").                                                                                                                            |

Usage errors are a class of their own in the source (`UsageError`, a
`CliError`), raised where the flag or key is judged; anything else a command
throws is 4 unless it is a connection failure.

### The split-file convention

`pull` owns `models.base.ts` (single file by default; `--split` emits
file-per-model under a directory + barrel, same ownership rules). It emits one
interface per table, suffixed `Base`, plus enum types:

```ts
// generated by cosmo pull — do not edit
export interface UserBase {
  /** The table this interface mirrors; relation targets resolve by it. */
  (table: never): 'public.users';

  id: PKey<Auto<Numeric<number>>>;
  name: string;
  email: Unique<string>;
  orgId: FKey<Numeric<number>>;
  createdAt: Auto<Date>;
  Org: BelongsTo<OrgBase, 'id', 'Users', UserBase, 'orgId'>;
}
```

Every base opens with **the table it was pulled from**, schema-qualified. It is
how a relation target finds its registered model: the client builds one table →
model index per registry and reads it, instead of scanning the registry for the
one model assignable to the target, which made including a hub cost time
quadratic in the schema's size (`deno task bench:types`). It is written as a
**call signature, never a property**, because every property of a base is a
column or a relation to `Select`, `Where` and the result types; `keyof`, `Pick`,
`Omit` and mapped types all drop call signatures, so it reaches none of them, it
cannot be selected or filtered on, it never appears in a result, and `generate`
does not see it as a column. The entry model inherits it by extending the base —
nothing to write by hand. A target with no brand (a hand-written model, a base
pulled before this) still resolves by the older structural scan.

The user owns the entry file, where models get their public names and authored
semantics:

```ts
// src/models.ts — user-owned; pull never touches it
import type { OrgBase, UserBase } from './models.base.ts';

export interface User extends UserBase {
  totalFBFriends: Custom<number>; // app resolver
  deletedAt: DeletedAt<Nullable<Date>>; // soft-delete election
}
export interface Org extends OrgBase {} // no additions — still extends

export type Models = { user: ModelEntry<User>; org: ModelEntry<Org> };
```

- **Every model goes through the entry file**, even when empty — `generate`
  reads only final interfaces, so public names and the `Models` registration
  stay stable while `pull` renames/regenerates freely underneath.
- `pull` scaffolds missing entry-file stubs **once** (append-only: a new table
  gets an empty `interface X extends XBase {}` added; existing entries are never
  modified) — the one sanctioned write to the user file, purely additive,
  skippable with `--no-scaffold`. Stub names and `Models` keys are
  **singularized** (`users` → `User extends UsersBase`,
  `user: ModelEntry<User>`; last PascalCase word only, small irregular table,
  `naming.ts#singularize`); base interfaces stay table-literal because they are
  generated and never typed by hand. When the singular is another model's
  literal name (`post` + `posts`) or two models share a singular, those stubs
  keep the literal name. A wrong guess is a stub the user renames once — the
  entry file is theirs.
- **A new table's vector columns are stubbed `Hidden`** (B241, decided
  2026-10-02): `embedding: Hidden<PlacesBase['embedding']>;` under a one-line
  comment saying why, so a list read does not carry ~6 KB a row (100 rows of
  `vector(1536)`: 20.9 ms against 0.6 ms without). In the stub, never the base:
  an entry can add a tag but not remove one (TS2430), and a re-pull would change
  every existing model's default read. The indexed-access spelling needs only
  `Hidden` imported, which an appendix adds when the entry lacks it. A vector
  column a migration adds to a table already modelled, which no stub covers, is
  named by a `pull` warning with the same spelling, unless an entry interface
  over the base declares the column already.
- Overriding a base member (e.g. narrowing a `Json` column's shape, wrapping a
  column in `DeletedAt`) uses TS's own rule: the extending interface may
  redeclare a property with a compatible type. Incompatible overrides fail
  `deno task check` — the type system is the merge conflict detector — and
  `generate` refuses to write an artifact from one, because it reads the same
  declarations the compiler rejected and the bad override would _win_: an
  `email: string` that drops the pulled `Unique` empties `uniques` while the
  database constraint stays, and a dropped `PKey` empties `primaryKey`, silently
  disabling cursor pagination and every unique selector.
- Relation properties in base interfaces reference `*Base` types; because the
  client consumes models through the `Models` registration, relation targets
  resolve to their **entry-file models** on both sides, so authored semantics
  apply through relation traversal too. `generate` matches by table identity.
  The types match by assignability (`ClientModel<Models, K>`,
  `src/types/client.ts`): each relation target becomes the one registered model
  assignable to it, recursively, at the client boundary — `include`, nested
  `select`, relation filters, `orderBy`, nested writes and results all see the
  entry model. No registered match (an unregistered table, e.g. a derived i18n
  table) or more than one (two tables with identical columns _and_ relations,
  the only way two entry models are both assignable to one base) keeps the
  declared `*Base` target; the escape hatch is to redeclare that relation in the
  entry file against the entry model. `ClientModel<Models, K>` is exported so a
  query's row type can be named exactly
  (`Result<ClientModel<Models, 'post'>,
  …>`).

### `cosmo pull`

Before it introspects, `pull` reads the migrations ledger when the project has a
migrations directory: ledger rows with no file mean the database ran migrations
this checkout lacks — another branch's, on a shared dev database — and the pull
is about to write their tables into this checkout. It warns
(`cosmo pull: the database has migrations this checkout lacks (<files>); pulling carries their schema into this checkout — \`cosmo
migrate reset\` rebuilds it from this checkout's
files`)
and pulls (B294). A check that cannot run (an invalid file, no ledger) says
nothing; the pull reports the server itself.`migrate`'s hand-off skips the pull
instead (`migrations.md`
step 8).

1. Introspect (existing `introspectTables`/`introspectTypes`), **plus the known
   gaps, which this spec turns into obligations** (tracked as TODOs in
   `src/cli/introspect.ts` since the 2026-07 audit):
   - unique constraints and unique indexes → `Unique<T>` tags / labeled compound
     groups (`unique.md`),
   - `pg_attribute.attgenerated` → stored generated columns (`TsVector`
     emission, `Auto`-like payload exclusion),
   - `relreplident` (+ identity index) per table → recorded into metadata by the
     next `generate` run (`subscriptions.md` precision selection).

   Partition children never become models — they surface through their parent's
   `partitions` list (`partitions.md`). A **legacy inheritance child**
   (`CREATE TABLE … INHERITS (…)`, no `relispartition`) is not modeled either,
   and `pull` warns once per child naming its parent: a child does not inherit
   the parent's primary key, so `id` is not unique across the hierarchy and no
   model could address one row (backlog B55).

   The schemas read are every user schema, or the `--schema` list. Postgres's
   own are exactly the `pg_` prefix and `information_schema` — the queries read
   `NOT LIKE 'pg_%'` until backlog B72, whose `_` is a wildcard, so a user
   schema named `pgboss` (pg-boss's) was skipped in silence. Each `--schema`
   names a user schema the database has: one it lacks pulled nothing and
   reported `0 models` at exit 0, over the base file it had just emptied, and is
   refused now with the nearest name or the list; one of Postgres's own is
   refused as that. A pull that finds no table or view says so on stderr and
   still exits 0 — a project before its first migration looks like that, and so
   does a URL naming the wrong database.
2. Map PG types → tag spellings (`scalars.md` families, `Enum<T>` for emitted
   enum types, range flavors, PostGIS types with SRID from `geometry_columns`,
   `ScalarList` for arrays of every element family a scalar column decodes —
   enums, dates, numerics, bytes, JSON documents, interval/time and
   inet/cidr/macaddr/citext text, a domain's base (B368), nested one array per
   extra dimension `pg_attribute.attndims` records (`int[][]` is
   `ScalarList<number[]>`, B376) — `Json` as `Json<unknown>` for the user to
   narrow, pgvector `Vector<n>`, and `Opaque<'<pgtype>'>` for everything else —
   `extensible-scalars.md`). The input is `format_type()` output, so a typmod
   spelled in words is still the same family (`interval year to month` is
   `Interval`), and a **user type whose name shadows a built-in**
   (`CREATE TYPE json AS ENUM …` in `public`, which an unqualified column
   resolves to) maps as the user's type, not the built-in. A column with
   `attgenerated <> ''` is `Generated<…>` rather than `Auto<…>`
   (`generated-columns.md`). A column is `Nullable` unless it is `NOT NULL` or
   carries a **validated** single-column `CHECK (col IS NOT NULL)` (B336) — the
   online way to add NOT NULL to a big table (`NOT VALID`, then `VALIDATE`),
   where many teams stop. Postgres guarantees no row breaks a validated check
   (it uses the same proof to skip the scan in `SET NOT NULL`); a `NOT VALID`
   one may still have NULL rows and stays nullable, as does a wider check.
3. Derive relations from FKs: `BelongsTo` on the FK side, `HasMany`/`HasOne`
   (unique FK ⇒ `HasOne`) inverses, join-table detection for `HasManyThrough`
   pairs (emitted alongside, not instead of, the direct relations). A join table
   has exactly two FKs and a key over them: either its primary key is made of FK
   columns, or it has a surrogate key and a unique constraint over exactly the
   two — the shape Rails, Django and most hand-written schemas produce (backlog
   B53). Naming: a `BelongsTo` drops the referenced column's suffix (`user_id` →
   `User`, and `warehouse_code` → `warehouses(code)` → `Warehouse`), a trailing
   `_fk`, and a leading `id_` / `fk_` (`id_ancestor` → `Ancestor`, TypeORM's
   closure tables; backlog B362 — a name an earlier pull recorded sticks, B318),
   falling back to the target model's name **singularized** — the relation holds
   one row. An inverse takes the owner's model name, pluralized for a `HasMany`
   and singularized for a `HasOne` (`profiles.user_id` unique → `User.Profile`;
   `HasOneThrough` likewise, backlog B117 — it was the table's name as is, so
   one row read plural), and the `Via<belongsToProp>` form whenever the plain
   name would be ambiguous: several FKs share it, a `BelongsTo` on the same
   model already claims it (backlog B54 — two properties of one name do not
   compile), or the relation points at its own model (`categories.parent_id`
   gives `Parent` and `CategoriesViaParent`, never `Categories`). A to-one `Ref`
   is `Nullable<…>` when the related row may be absent: always for a
   `HasOne`/`HasOneThrough` inverse, and for a `BelongsTo` exactly when one of
   its FK columns is nullable — Postgres's default MATCH SIMPLE satisfies the
   constraint with no referenced row at all (backlog B47).

   A compound key is named by the columns that tell it apart (B334): pairs whose
   local and referenced columns share a name — the tenant or partition column a
   key repeats, `(tenant_id, assignee_id) → users(tenant_id, id)` — are set
   aside, and a single pair left is named by the rule above (`Assignee`). When
   more are left and every local column is `<prefix>_<referenced column>` with
   one prefix, the prefix names it
   (`(auto_canceled_by_partition_id, auto_canceled_by_id) → (partition_id, id)`
   is `AutoCanceledBy`). Otherwise it is the target's name. Before, every
   compound key took the target's name, `Ref` telling them apart in key order,
   so GitLab's `p_ci_builds.PCiPipeline` was the pipeline that cancelled the
   build. Names a cache holds stay (below), so this moves only new relations and
   first pulls.

   Two foreign keys over the same `(columns → referenced columns)` are one
   relation (B331): the state a Rails FK swap leaves (a `NOT VALID` copy beside
   the original) describes one related row. The merged relation keeps the
   stronger of each action (cascade, then set null, then set default — any
   action over none), so the rows a delete changes are still marked (B320). Kept
   twice, they were named `Proj` and `ProjRef`, claimed one cache entry, and
   every pull after the first emitted `ProjRef` twice and failed `generate`.

   **Names stick to the committed cache** (B318, decided 2026-10-06). The rules
   above derive names from the schema alone, so an additive foreign key could
   move a name onto another key: `shipments.warehouse_code → warehouses(code)`
   sorts before `warehouse_id` and took `Warehouse`, and unchanged code read and
   wrote the other key. So `pull` reads the previous introspection cache first:
   a relation the previous pull named (the same kind, target and key pairs —
   through relations also the join table and its far pairs) keeps that name, and
   a new relation never takes a name a held one has — a `BelongsTo` gets the
   `Ref` suffix, an inverse the `Via` form. With no cache (a first pull, a
   deleted file) the names are the schema's alone, as before. Where the two
   differ, `pull` says so once, at the pull where they first part, and records
   the schema-only name in the cache (`derived`):
   `relation ShipmentsBase.Warehouse (belongsTo → WarehousesBase on
   (warehouseId)) keeps its name, as the last pull named it — derived from this
   schema alone it would be WarehouseRef`,
   and for the newcomer
   `… is new — derived from this schema alone it would be Warehouse, which
   ShipmentsBase.Warehouse keeps`.

   With `tenantKey` set (B323), a foreign key on the tenant column alone — the
   key to the tenant root `docs/tenancy.md` tells every tenant table to carry —
   does not count toward a join table's two, and the key over the pair may
   include the tenant column.
4. Emit base file (+ entry-file scaffold stubs), `deno fmt`-clean. Database
   comments (`COMMENT ON TABLE / COLUMN / TYPE`, read as `obj_description` /
   `col_description`) become `/** … */` JSDoc on the interface, the property and
   the enum alias, so hover shows the team's own documentation; a `*/` inside a
   comment is escaped (`*\/`). Comments live in the emitted text only — never in
   the introspection cache, the metadata artifact or `sourceHash` (step 3 of
   `generate`) — so a re-worded comment is a base-file diff and nothing else.
   The base is a `.ts` module and never the entry file, both checked before
   anything is read: the cache beside it is named by swapping `.ts` for
   `.meta.json`, so a base without the extension had the cache written over it,
   and a base that was the entry file overwrote the user's models — each at exit
   0 (backlog B72). With `--split` the base names a directory instead.

Naming: tables → PascalCase interfaces, columns → camelCase properties, with the
original names preserved in the mapping `generate` writes into metadata — the TS
side never needs to match DB spelling. A column named after a member of
TypeScript's `Object` (`constructor`, `toString`, `valueOf`, `hasOwnProperty`,
`isPrototypeOf`, `propertyIsEnumerable`, `toLocaleString`) gains a `_`
(`constructor_`), as a camelCase collision does (backlog B354): as an optional
key it met the literal's inherited member, and every literal on its model failed
to compile.

A Postgres identifier is not a TypeScript identifier, and emitted code must
still parse (backlog B51). A **property** position — an interface member, a
class field, a `Models` key — is quoted when it is not a TS identifier
(`'2faEnabled'`, `'order#'`, `''` for a column named `"_"`); a **type** position
— an interface, a type alias, a class — cannot be quoted, so every rejected
character becomes `_` and a name that cannot start an identifier gains a leading
one (`"2023_archive"` → `_2023ArchiveBase`). Emitted names also dodge the names
their own file imports: an enum alias dodges the type layer's (`Json` →
`JsonEnum`), an entry name dodges the scaffold's (`ModelEntry` → `ModelEntry_`).

Database text inside a string literal — an enum label, the table brand
`'schema.table'`, a unique-constraint label, a relation name built from an FK
column, an `Opaque` type name, a class's `cosmoModel` — goes through one escape
(`naming.ts#stringLiteral`, B152): `\` and the quote are escaped, CR/LF,
U+2028/2029 and every other control character become `\u` escapes, and the quote
is `deno fmt`'s preferSingle choice, so the file is already formatted. A label
with a trailing `\` used to close nothing (TS1002), `\s` read as `s`, and a
quote in a table name broke the base file while `pull` reported success; the
same union renders in the `--classes` module the app imports at runtime.

`Models` keys are unique after camelCasing (B168): tables `"foo bar"`, `foo_bar`
and `"FooBar"` get entry names `FooBar`, `FooBar_`, `FooBar__`, and camelCase
dropped the `_` that kept them apart — a key already taken gains it back
(`fooBar`, `fooBar_`, `fooBar__`). `--split` file names are unique ignoring
case, and apart from `enums.ts` and `mod.ts` (`Foobar.ts` and `FooBar.ts` are
one file on macOS and Windows).

### `cosmo generate`

1. Check the output paths, before anything is read: `--metadata` and `--classes`
   are overwritten without being read, so a path naming the entry file, the base
   file, the other output, or anything that is not a `.ts` module is refused
   rather than written. So is a `--metadata` whose data file (step 6) would be
   the introspection cache — `models.base.meta.ts` beside `models.base.ts` —
   since both are named by swapping `.ts` for a JSON extension.
2. Load the entry file through the TS compiler API (program + checker over the
   project's own tsconfig/deno config). **Parse errors stop it here** — every
   message below reads off a syntax tree. When extraction then fails, an import
   that resolves nowhere (TS2307 / TS2792, B168) is reported in its place: the
   extractor reads every type through the imports, and a wrong subpath
   (`cosmo/types`) surfaced as "has no withRelations slot". Only on failure —
   asking the checker for diagnostics before extracting changes the order it
   resolves members in, and with it an artifact's i18n column order.
3. For each model in the `Models` registration: resolve every property's type,
   classify against the tag markers (membership checks against the brand keys —
   the same discipline the type layer uses), unwrap to carrier types, and record
   the `metadata.md` fields. Facts the tags can't carry (table/column names,
   replica identity) come from the introspection cache `pull` writes alongside
   the base file (`models.base.meta.json`, generated, committed) — `generate`
   itself **does not need a live DB**.
4. **Refuse a rejected entry.** With the models extracted, ask the checker for
   the entry file's and the base file's semantic diagnostics, and fail on the
   first (tsc's own `file(line,col): error TSxxxx` rendering, plus a count of
   the rest). It runs _after_ extraction so cosmo's own account of a bad entry —
   which names the model, the property and the rule — is what a user sees
   wherever it has something to say, and _before_ anything is written, because
   the failure being fixed is a wrong artifact, not a crash. The two files are
   the ones this command reads; `deno task check` stays the gate over the rest
   of the project. An entry that extends `Omit<XBase, …>` or `Pick<XBase, …>` of
   a pulled base is named as such (B165): an entry extends its base whole, and
   the message names the recipe for another relation name (a second relation
   beside the pulled one) instead of "does not extend a pulled base interface".
   After a migration (B219) the two stale-entry refusals say what the cache
   shows rather than "re-run pull", which has just run: an entry extending an
   `XBase` pull no longer emits names it, says its table is gone (dropped or
   renamed), and lists the bases pull emitted that no entry extends; an override
   naming no column of its table says the database has none and lists the
   table's columns of the same family the entry does not override (the renamed
   one, usually). `pull` itself, holding the previous cache, prints each table
   and column gone since the last pull, a likely rename beside it (the one table
   gone from a schema and the one new in it; a column gone and the one new of
   the same type on its table), and the entry members left naming them
   (`src/cli/drift.ts#vanished`). On a model both pulls have, each relation the
   previous pull emitted and this one does not is reported
   (`drift.ts#relationChanges`, B323): under another name with the same key — a
   unique added turns a `HasMany` into a `HasOne` — as a rename, with the one
   entry line that keeps the old name
   (`Posts: HasMany<PostsBase,
   'Author'>;`); otherwise as gone, with why —
   its foreign key, its target or its join table is gone, or the join table is
   no longer one
   (`public.post_tags is no longer a
   join table: 3 foreign keys`). The last
   comes with the entry line that keeps the relation by hand, naming the entry
   models, since its rows still join:
   `TagsViaPostTags: HasManyThrough<Tag, 'id', 'PostsViaPostTags', PostTag,
   'postId' | 'tagId'>;`.
5. Report on stderr every pulled base no `Models` entry registers (i18n shadow
   tables aside), with the registered relations that point at it — the artifact
   leaves them out, and a relation into an unregistered table compiled and read
   as `unknown relation` (B162) — and the two lines that register it, named as
   `pull`'s scaffold would name them. Advisory: leaving a table out is
   legitimate. stderr, so ad-hoc mode's JSON on stdout stays clean.
6. Fingerprint what was extracted into `sourceHash`: sha256 over the canonical
   JSON (keys sorted at every level, `undefined` members dropped) of the models
   and enums. It hashes what the runtime will see, not the source bytes: a
   formatter pass, a comment, or a compile-time-only edit (a narrowed `Json`
   shape) leaves the artifact current; a new column, kind, relation or enum
   member changes it. Nothing path- or machine-dependent enters the digest, so
   an artifact generated on one machine verifies from any checkout.
7. Emit the artifact: its data as JSON (`cosmo.metadata.json` beside
   `cosmo.metadata.ts`, the `.ts` swapped for `.json`) and the module that
   imports it and re-exports `Models` — `metadata.md` "Artifact form" has the
   shape and the measurements behind the split (backlog B76). With no metadata
   path (ad hoc) the data is printed instead: the module means nothing without
   the file beside it. `cosmo.json#publication` (or `--publication`) rides along
   as `CosmoMetadata#publication` so the client reads the name the CLI uses
   instead of being told it a second time (backlog B48); an unconfigured project
   leaves the field out, and the runtime's own default (`cosmo`) stands. It is
   outside `sourceHash` — but `--check` diffs the rendered data, so changing it
   is still drift.
8. `--check`: re-derive and diff every rendered file instead of writing — the
   module, its data, and the classes when configured — and name the first that
   differs; nonzero exit on drift (CI's guard against stale metadata). A module
   that is current does not vouch for the data beside it: a schema change moves
   only the data. The full-text diff is deliberate: a cosmo upgrade that changes
   either file (a new field, a changed import — or the move from a literal to
   JSON) is drift too, and says "re-run generate" the same way. Without
   `--check`, a file whose rendered text is already current is not rewritten
   (B97), so its mtime moves only when its bytes do.

### `cosmo subscription-setup`

Runs on one reserved connection holding a session advisory lock,
`(0x636f736d, hashtext('publication:' || <name>))`, for the whole command
(B180): two runs at once — one per replica at boot, a deploy step and
`migrate`'s hand-off, which takes the same lock — take turns, and the second
prints `waiting for another run on publication "<name>" (pid <n>)`, then finds
the publication up to date and exits 0. (They used to race, and the losers
failed on `42710` / `23505` from the catalog.) The wait polls, as `migrate`'s
does (`migrations.md` step 3), so a waiter holds no snapshot the holder's
concurrent index build would wait on. SIGINT / SIGTERM cancel the statement in
flight and exit 130, and on Postgres 14+ the session sets
`client_connection_check_interval = '1s'`, as `migrate`'s does (B179).

Refuses a server whose `wal_level` is not `logical` before touching anything,
naming the setting and its managed spellings (B153): a publication can be
created without it — psql only warns — and the command used to report success on
a server no live query could stream from. The server's own `NOTICE` and
`WARNING` lines are printed as `server <severity>: <message>`, not dumped as the
driver's raw objects. Every table name is quoted one identifier per part
(`client/names.ts#ident`, B157): the driver's `sql(name)` splits a name on `.`,
so a table called `v1.2` stopped the publication for every table.

Reconciles the publication with the tables the models cover (`relay.md` "Step
1"): reads the metadata artifact (`cosmo.json#metadata`), takes every model of
kind table / partitioned table plus every i18n shadow table, and creates
`CREATE PUBLICATION <name> FOR TABLE … WITH (publish_via_partition_root
= true)`
(truncate covered by default) when the publication is missing, or
`ALTER PUBLICATION … ADD TABLE` / `DROP TABLE` it into agreement when it exists
as a table list — re-run it after adding a model. **Which project wants which
table** (B263) is recorded in the publication's comment
(`{"cosmo.members": {"<project>": [<table>, …]}}`, `''` for the unnamed
project): no table of cosmo's own, nothing for `pull` to skip, and it moves with
the publication. A published table no model of this artifact covers is dropped
unless another project's record wants it — then it is kept, and the line says
which project; `--prune` drops it anyway (the reconcile before B263). An unnamed
project's drop line adds that another app on the database needs a `project`. The
record is rewritten only when this project's set changed, and a rewrite is a
change the run prints (`→ recorded the tables …`), never "up to date";
`migrate`'s add-only reconcile (B221) only adds to it. A rewrite replaces
`cosmo.members` and keeps every other key of the record (B415): a later minor
may record more there, and an older cosmo deploying beside it must not erase
that (docs/compatibility.md "Between processes"). A comment cosmo did not write
— not JSON, or no `cosmo.members` object in it — is replaced, and said so. The
client checks the coverage it relies on again every `subscribe.publicationCheck`
ms (`subscriptions.md`), so a drop that happens anyway — another app without a
`project`, a hand `ALTER PUBLICATION` — is an outage on that table, not silence.
Every change is logged; a table the database lacks is reported and skipped, and
when it lacks every one the command stops with that (run `migrate` first)
instead of sending an empty table list. An existing `FOR ALL TABLES` publication
is reported and left alone; `--narrow` drops and recreates it as a table list
(every consumer reconnects once), `--all-tables` creates the `FOR ALL TABLES`
form without an artifact and skips reconciliation. It also applies replica
identity changes the user requests (`--replica-identity-full <table>`, once per
table, and `--tenant-key <column>` / `cosmo.json#subscription.tenantKey`: for
every table carrying that column and a primary key, create a unique index over
`(pk…, <column>)` named `<table>_cosmo_ri` — kept within 63 bytes: a longer name
keeps a prefix and gains an 8-character hash of the table name (B168; a 63-byte
table name truncated back to the table's own name) — if absent and set
`REPLICA IDENTITY USING INDEX` on it — idempotent. A unique the schema already
has on exactly those columns, in any order (valid, not partial, not deferrable,
no expression; INCLUDE columns aside), is used instead of creating ours — a
second index on the same columns only costs writes (B316); the first by name
wins, and a `<table>_cosmo_ri` that already exists is still preferred. A table
whose identity is already ours beside such a unique is reported provisioned,
with the two statements that move the identity and drop ours — never done for
you. The index is built `CONCURRENTLY`, outside any transaction, so the table's
writes go on during the build (B184; a plain build held a SHARE lock — every
write waited for it). A build that fails (a cancel, a deadlock, a timeout; a
duplicate `(pk…, key)` cannot happen) leaves an INVALID index, which is dropped
(`DROP INDEX CONCURRENTLY IF EXISTS`); that table is reported failed with
Postgres's message, the remaining tables go on, and the command exits 4 once
every table was tried. An existing `<table>_cosmo_ri` that is INVALID — an
earlier run killed mid-build — is dropped and rebuilt, never reused
(`REPLICA IDENTITY USING INDEX` rejects an invalid index); tables already `FULL`
are left alone; a nullable tenant column or a PK-less table is reported and
skipped, never silently. A primary key that already contains the column needs no
index: under the default identity it is reported as already exposed; under
NOTHING or a different USING INDEX it is reported and left alone — a
deliberately set identity is never overridden. Partitioned parents are excluded
(leaves are handled individually). The hints it prints
(`ALTER TABLE … SET NOT NULL`, `REPLICA IDENTITY DEFAULT`) quote their
identifiers, so they run as printed. This is what makes the trie's update/delete
routing precise without FULL — `subscription-index.md`). On Postgres 18 the
publication also publishes stored generated columns
(`publish_generated_columns = stored`, set on create and reconciled on an
existing publication of either form, logged): 18 refuses `UPDATE` and `DELETE`
on a table whose replica identity holds a generated column a covering
publication does not publish, and FULL holds every column. Older servers have
neither the option nor the rule — the catalog column is absent, so nothing is
set. For the same reason `--replica-identity-full` skips, with the reason, a
table that FULL would lock: one with a virtual generated column (18's new kind,
and what a bare `GENERATED ALWAYS AS` makes there — no publication can carry
it), or one with a stored generated column covered, directly or through a
partition ancestor, by another publication that publishes updates or deletes but
not generated columns (backlog B82). Requires elevated privileges by nature;
that's why it's a CLI step and not a runtime auto-create. The runtime only
**verifies** (lazily, at first `subscribe()`) and fails loudly with the exact
command to run (`subscriptions.md`). The command also owns the removal half of a
durable replication slot's lifecycle: `--drop-slot <name>` runs
`pg_drop_replication_slot` and nothing else in that invocation — a missing slot
is reported and not an error, an active one is an error naming the holder's pid
(`durable-slots.md`; the runtime creates and reuses the slot, never drops it).

`--check` (B434) asks instead of doing: is this database ready for the models'
live queries? It reads the catalog and changes nothing — no lock, no publication
created, no identity set — so a deploy step or an agent can run it anywhere. One
line per gap, prefixed `cosmo subscription-setup --check:`: `wal_level` is not
`logical`; the publication does not exist; a table the models read (a model's
table, its i18n table, a view's base tables) is not in the database, or not in
the publication (a `FOR ALL TABLES` one covers all, a partition counts through
an ancestor); a table without a replica identity, on which Postgres refuses
`UPDATE` and `DELETE` once published; a table-list publication that does not
publish via the partition root when a model is partitioned; with a tenant key
(`--tenant-key`, or the config's), each table `--tenant-key` would still give an
identity holding the column — what `migrate`'s hand-off names, read before it
trusts a pull (B437; the tables setup skips or leaves alone are its to report).
Then one verdict line, and exit **1** on any gap, **0** when ready. It needs the
artifact, like the reconcile; it does not check the connecting role's
`REPLICATION` privilege (the CLI usually runs as another role than the app) nor
the partition-retention marks table, which the reconcile installs.

### `cosmo relay`

One process per database that owns one durable replication slot and fans its
transactions out to app instances over WebSocket (`relay.md` "Step 2"). Flags,
each overriding the matching `cosmo.json#relay` key: `--listen host:port`
(default `127.0.0.1:7433`; port 0 binds a free one), `--slot name` (default
`cosmo_relay_<publication>`), `--token env:NAME` (the shared secret's
environment variable — a literal is refused), `--temporary` (the fork's
temporary slot, for development), `--replay-bytes n` / `--socket-bytes n` /
`--tx-bytes n` (positive integers; the replay buffer, the per-connection backlog
and what one transaction may buffer before it goes whole-table), and
`--insecure-no-auth` (run without a token; only on a loopback `listen`).
`--publication` / `cosmo.json#publication` name the publication as for
`subscription-setup`. The command runs until `SIGINT` or `SIGTERM` and then
shuts down in order; it exits non-zero only on a configuration error, a missing
publication (the error names `subscription-setup`), a held slot (another relay
is running), or a bind failure — never on stream loss. Lifecycle events go to
stderr one line each. The slot is removed with `subscription-setup --drop-slot`,
like any durable slot.

## Decisions

| Decision           | Choice                                         | Why                                                                                                    |
| ------------------ | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Round-trip         | Split files: generated base + user entry       | Zero merge logic; the type system itself flags conflicts; pull stays a sync tool forever.              |
| Model form         | Interfaces only                                | Matches the type layer; classes reverted after weighing hydration cost (interview).                    |
| Extraction         | TS checker, not syntax                         | Tags hide behind aliases; only semantic type identity is reliable.                                     |
| generate needs DB? | No — reads pull's introspection cache          | Metadata generation works offline/CI; only pull talks to Postgres.                                     |
| Entry-file stubs   | Append-only scaffold, `--no-scaffold` opt-out  | New tables appear without hand-wiring, and pull still never modifies existing user lines.              |
| Pull layout        | Single file default, `--split` optional        | Simple diffs and one import for most schemas; per-model files when scale demands.                      |
| Config             | `cosmo.json`, flags override, `env:` URLs      | Shared paths across commands without repeated flags; no credentials in the file.                       |
| Publication setup  | Dedicated CLI command, runtime verifies only   | Elevated privileges belong to an explicit operator action, not client startup.                         |
| Publication form   | `FOR TABLE` from the artifact, reconciled      | The artifact is the exact model-covered set; unmodeled tables are never decoded (`relay.md`).          |
| Relay as a command | `cosmo relay`, config under `relay`, env token | One slot per database is an operator's process, not a client mode; it shares the config and URL chain. |
| Naming             | Pascal/camel with mapping in metadata          | Idiomatic TS models; the mapping layer already exists for free in metadata.                            |

## Edge cases

- **Renamed table/column in DB**: base file changes; the entry file's `extends`
  breaks only if the user referenced the removed member — a compile error at the
  exact site, which is the intended drift signal. The scaffold never deletes
  stale entry stubs; `generate` errors on entries whose base vanished.
- **Tables cosmo can't model yet** (no PK and not a view). Column types are
  never a blocker: a type with no family of its own is emitted as the
  `Opaque<'<pgtype>'>` pass-through (`extensible-scalars.md`) — text-carried,
  identity-filterable, usable as pulled, narrowable to a carrier in the entry
  file with a client-side codec.
- **User adds a property that shadows a future DB column**: next `pull` emits
  the column in base; the extends-compatibility check catches type clashes (see
  convention above).
- **Multiple schemas**: qualified names collide post-PascalCase → `pull`
  prefixes the non-`public` schema (`AuthUserBase`), mapping preserved in
  metadata.
- **Partition parents/children**: parent emitted with `PartitionKey` tags,
  children never (matches introspection's exclusion).
- **Views/matviews**: emitted with `View`/`MaterializedView` brands;
  updatable-view detection is not attempted (all views read-only, per
  `views.md`).
- **A database encoding other than UTF-8** (B310): the server converts a
  statement's whole text to the database encoding, comments included, so one em
  dash in the introspection query's comments failed every `pull` on a LATIN1
  database (22P05). Every statement cosmo writes — the CLI's and the client's,
  and the file `migrate new` scaffolds — is ASCII, held by
  `tests/unit/ascii_sql_test.ts`; `pull` on a LATIN1 database is an e2e step.

## Interactions

- **`metadata.md`**: generate's output contract; the introspection cache and
  `sourceHash` definitions live here, the artifact shape there.
- **`seeding.md`**: `cosmo seed`, the fifth command — same config, same URL
  chain; it loads the artifact as a value and hands a client to one module.
- **`relay.md`**: `cosmo relay`, the sixth command — same config and URL chain,
  plus the `relay` block; `subscription-setup --drop-slot` removes its slot.
- **`subscriptions.md`**: `subscription-setup` provisions; `pull` records
  replica identity; runtime verifies lazily.
- **`unique.md`/`full-text-search.md`**: unblock their emissions via the
  introspection gap obligations above.
- **`custom-columns.md`**: custom columns live in the entry file only; `pull`
  never sees them, `generate` records kind flags.

## Runtime notes

- The introspection cache format (`models.base.meta.json`) is CLI-internal —
  committed for reproducible `generate`, but not a public contract; only the
  metadata artifact (its module and its data) is. It is at `cacheVersion: 3`.
  Version 2 (backlog B77): a column writes `nullable`, `auto` and `generated`
  only when they are true — three flags per column, nearly all unset, were most
  of the file, 804 KB at 200 tables beside a 156 KB base file, and 577 KB
  without them. `generate` still reads version 1, which wrote all three, and
  restores the absent ones as `false` on parse, so no reader sees the
  difference. Version 3 (B320) records a `belongsTo`'s foreign-key actions
  (`onDelete` / `onUpdate`), and a relation's schema-only name where the
  previous pull's was kept (`derived`, B318). `generate` reads 1 and 2 as well,
  warning that the actions are missing. Since 0.17 the cache records the release
  that wrote it (`generatedBy`, B357), and a cache from a newer cosmo (a version
  above the one this cosmo writes) is refused by name: `generate` names both
  versions and says to upgrade, and `pull` will not write it back down — that
  drops what the newer release recorded — unless `--force`. One part of the
  cache is covered by `docs/compatibility.md`: a later cosmo reads the relation
  names an earlier one recorded, since `pull` keeps them. A `bytea` column also
  records its `attstorage` letter (`storage`, B403): an optional field, so the
  version stays 3, and `generate` warns from it when a `LazyBytes` column is not
  `STORAGE EXTERNAL` (`lazy-bytes.md`). A cache written before it has no
  `storage`, and the warning waits for the next `pull`.
- Emitted files must pass `deno task check` + `deno fmt --check` untouched — the
  JSON ones too, whose layout is the one `deno fmt` keeps (`src/cli/json.ts`),
  so a project that formats its tree never sees generated files move. The M1
  acceptance test round-trips a fixture database, runs `deno fmt --check` over
  all five files and type-checks the output against the patterns in
  `tests/models.ts`.
