# Metadata — the value-level schema

## Overview

The type layer erases at compile time: table/column names, relation join
metadata, PK/FK/unique groups, enum members and every other runtime-critical
fact ride branded tags the runtime can never see (`README.md` "Notes for the
runtime"). This spec defines the **metadata artifact** that closes that gap: a
generated, serializable description of the models that `cosmo generate` extracts
from the interfaces (via the TypeScript checker — see `cli.md`) and
`createClient` consumes. It is the schema source — settling the repo's former
open decision "codegen vs. runtime schema DSL" in favor of codegen.

Nothing in production parses TypeScript: the CLI (dev-time) does the extraction
once; the runtime imports the artifact, validates it, and caches it for the
client's lifetime.

## Goals

- **Complete**: every "Runtime:" obligation in the other specs that depends on
  schema facts must be answerable from the metadata alone — the runtime never
  introspects the live DB on the hot path.
- **Explicitly delivered**: the artifact is imported by user code and passed to
  `createClient({ metadata, … })`. No filesystem discovery, no config-path
  loading in prod — bundler-, Deno- and edge-safe by construction.
- **Drift-defended**: the artifact carries a format version and a hash of the
  model sources; `createClient` fails loudly when the models changed but
  `generate` wasn't re-run, or when the artifact predates a breaking format
  change. Decode carries the same stance per value: the `number` family accepts
  a JS number and an exactly representable integer string (what `int4 → int8`
  starts sending), and raises a `CosmoError` naming the column and the re-pull
  hint for anything else — a column whose type moved under a running client must
  not reach the caller as a value of the wrong JS type.
- **Loaded once**: parsed/validated a single time at client construction; every
  query compiles against the cached in-memory form.

## Non-goals

- **No runtime schema DSL.** Interfaces + generated metadata are the only schema
  inputs. (A hand-written metadata object is technically possible — it's just a
  value — but unsupported and undocumented.)
- **No live-DB validation at init.** Verifying metadata against the connected
  database is a CLI concern (`pull` regenerates; diffing belongs there), not a
  client-startup cost. The one exception is the subscriptions publication check,
  which is lazy at first `subscribe()` (`subscriptions.md`).
- **No type-level args/value information for custom columns.** `Custom`'s `Args`
  and value types are compile-time contracts; the metadata records only what the
  runtime needs — that the column is not a SQL column (see kinds).
- **No migrations state.** The metadata describes the schema; it does not
  version or diff it.

## Approach

### Artifact form

`generate` emits two files: the artifact's **data**, as JSON, and a small
**module** that imports it and is what user code imports. The module is the path
`--metadata` / `cosmo.json#metadata` names; the data takes that name with
`.json` for `.ts`, beside it. Both are generated and committed.

```ts
// generated: cosmo.metadata.ts (the data is cosmo.metadata.json)
import type { CosmoMetadata } from 'cosmo';
import type { Models } from './models.ts';
import data from './cosmo.metadata.json' with { type: 'json' };

export const metadata = data as unknown as CosmoMetadata<Models>;

export type { Models };
```

`CosmoMetadata` is a **runtime-facing value type** exported from `src/mod.ts` (a
new `src/types/metadata.ts` module — value-level, so plain `export type`
consumed by runtime code; it does not join the tag machinery). Its one parameter
is type-only (B271): the module types the value with the project's `Models` (a
phantom method member, `__models?(models: M): void`, never on the value), so
`createClient({ connection, metadata })` infers its models from the artifact and
requires `custom` / `scalars` exactly when they are needed, with no generic. A
method's parameter compares both ways, so an artifact module from before it —
typed with the default, `CosmoMetadata<unknown>` — still passes where a typed
one is expected; it just infers nothing.

**Why the data is JSON (backlog B76).** It used to be a TypeScript literal in
the module, `export const metadata = {…} as const satisfies CosmoMetadata`, so
every process that imported it transpiled and evaluated it on start. On a
200-table schema (~3,000 columns, 298 foreign keys) that module was 703 KB and
cost **128–180 ms to import on Deno cold, ~75 ms on Node** (122–127 ms, less the
~48 ms any first `.ts` import costs there) **and 34 ms on Bun, against 3.6 ms to
`JSON.parse` the same value** — the largest cold-start cost a client had, 20×
the whole of `createClient`. A JSON module is parsed natively by every runtime
cosmo runs on — Deno, Node ≥ 26 (stable, no flag), Bun, and workerd through
wrangler's bundle (`tests/workers`) — and the same import now costs **8–10 ms on
Deno cold, ~5 ms on Node and 4–9 ms on Bun**.

**The type moves out of the value.** `as unknown as CosmoMetadata` tells the
compiler what the value is instead of asking it to prove it line by line: the
value is checked where it is made (`generate` builds a typed `CosmoMetadata`)
and where it is read (`createClient`'s intake, below). A consumer's type-check
sheds the proof — 0.2–0.3 s at 200 tables in `tsc` and `deno check` alike, while
the instantiation count barely moves (−102). `metadata` is therefore typed
`CosmoMetadata`, not the literal type the `as const` form exported; nothing in
the library reads the literal.

**What it asks of a consumer's TypeScript:** an import attribute, which `tsc`
accepts when `module` is `esnext`, `node18`, `node20`, `nodenext` or `preserve`
— what a cosmo project already runs (NodeNext, or a bundler resolution) — and
refuses under `es2022` and older (TS2823). `resolveJsonModule` is implied by
each of those; Deno needs nothing.

**Both files are in the layout `deno fmt` keeps** (`src/cli/json.ts`: an object
one member per line, an array inline while its line fits in 80 columns), so a
formatter pass over a project leaves them byte-identical and `generate --check`
green. Compact JSON would be 44 % smaller, and `deno fmt` would expand it again
on the next run. The data is 749 KB at 200 tables — 6 % more than the literal,
because JSON quotes its keys.

### Envelope

```ts
type CosmoMetadata = {
  version: 3; // the artifact format; a runtime reads a range and refuses the rest
  generatedBy: string; // the cosmo version whose generate wrote it
  sourceHash: string; // hash over the model source files generate read
  publication?: string; // cosmo.json#publication, for createClient
  tenantKey?: {
    column: string;
    prop: string;
    root?: { model: string; prop: string };
  }; // cosmo.json#tenantKey, when a model is tagged Tenant
  models: Record<string, ModelMeta>; // keyed by model (interface) name
  enums: Record<string, EnumMeta>; // native enums + domains
};
```

- `version` gates library ↔ artifact compatibility; see "Format version" below.
- `sourceHash` is the artifact's fingerprint: sha256 over the canonical JSON of
  the extracted `models` + `enums` (definition in `cli.md`). It changes exactly
  when something the runtime would see changes; formatting and compile-time-only
  edits to the model sources do not move it. The dev-mode helper
  `cosmo generate --check` re-derives the artifact and diffs it; the runtime
  itself cannot re-derive in prod and does not try — its drift defense is the
  `version` gate.
- `publication` carries `cosmo.json#publication` so the name is configured in
  one place (backlog B48). Every CLI command reads that key; `createClient`
  cannot see the config file at all, and used to default to `cosmo` — so an app
  whose publication is named anything else passed the whole pipeline and failed
  at the first live query, with an error naming the default rather than the
  mismatch. `subscribe.publication` still overrides it, and the field is
  **absent** when the project configured no name, so the client's own default
  stands and a pre-existing artifact is not drift. It sits outside `sourceHash`
  (which fingerprints the extracted schema); `--check` catches a change to it
  the same way it catches any other, by diffing the rendered artifact.
- `tenantKey` (format 3, B260) names the tenant column and the property `$scope`
  takes, present when some model carries a `Tenant` column (`tenant-scopes.md`).
  Its presence is what gives the root client `$scope` and `$unscoped` and takes
  the tagged models off it. `root` (B284) names the tenant root, the untagged
  model the tenant columns reference by foreign key and its referenced property;
  a scoped client addresses that model's writes by the scope. It is optional
  within format 3, an addition before any release carried format 3.

### Format version

`version` is the artifact format, and `generatedBy` the cosmo that wrote it
(B226). Each cosmo writes one format (`ARTIFACT_FORMAT`: 2 in 0.15, 3 since
tenant scopes, B260, 4 since foreign-key actions, B320) and reads a range, from
the oldest it trusts (`OLDEST_ARTIFACT_FORMAT`) up to its own. `createClient`,
`createValidators` and the CLI's artifact loader (`subscription-setup`, `seed`)
refuse anything outside it, naming both versions:

```
cosmo: unsupported metadata version 1: the artifact was written by a cosmo older than 0.15, and cosmo 0.16.0 reads format 2–4 — re-run `cosmo generate` (after `cosmo pull`, if the schema moved)
```

The rules for moving the numbers:

- **Every change to what the artifact records bumps the format**, an additive
  member included. A runtime refuses a newer format instead of reading it: the
  members it does not know are facts the newer generator recorded for a runtime
  to act on, and dropping them is a silent wrong result. Before this, `version`
  stayed 1 through every additive change, and an older runtime read an artifact
  with three unknown members and returned rows.
- **A fix that needs a regenerate raises the floor.** A member added since an
  older format is optional to the reader, and its absence means the old
  behaviour, so an un-regenerated artifact brings a fixed bug back without a
  word (an artifact from before B142 casts through the unqualified `pgType`
  again; one from before B106 gives a nondeterministic column an equality key in
  live queries). Raising `OLDEST_ARTIFACT_FORMAT` turns the release's "re-run
  `cosmo generate`" upgrading note into the error itself. Format 4 (B320) left
  the floor at 2: its member comes from `pull`, not `generate` alone, so raising
  the floor would have sent every project through a regenerate that could not
  supply it. An artifact without it returns the rows the statement saw, as
  before B320; `generate` says so when the cache it reads predates the actions
  (`cacheVersion` below 3).
- **`generatedBy` is not compared by `generate --check`.** It says who wrote the
  artifact, not what it records, so a newer cosmo that writes the same format
  finds the artifact current and a dependency bump alone does not fail a CI
  gate. It is required in format 2, and only the messages read it.

`$verify()` needs no check of its own: a client exists only once its artifact
passed this gate.

### Per-model contents

`ModelMeta` records, per model:

- **Identity**: `table` (relname), `schema`, `kind`
  (`table | view | materializedView | partitionedTable`), and the model-key ↔
  column-name mapping (`columns`, keyed by interface property name).
- **Columns** (`ColumnMeta`): `column` (attname), `pgType` (the `format_type()`
  string), `decode` (the runtime decode family —
  `number | bigint | string | boolean | date | json | bytes | interval |
  time | uuid | decimal | enum:<name> | range:<flavor> | geometry | geography
  | tsvector | scalarList:<inner>`),
  `nullable`, `auto` (DB-supplied: serial/identity/default — excluded from
  create requirements), `generated` (stored generated column — never in
  payloads), `hidden` (declared `Hidden<T>` — out of every default projection,
  `hidden-columns.md`), `lazy` (declared `LazyBytes` on a `bytea` column — read
  as a descriptor and decoded into a `BytesHandle`, `lazy-bytes.md`), plus
  per-family extras: `srid` for geo columns, `dims` for `vector(n)` columns
  (`extensible-scalars.md`), `members` reference for enums, `weights`/`sources`
  for tsvector.
- **Keys**: `primaryKey` (ordered column list), `uniques` (labeled groups — the
  `Unique<T, Group>` labels; single-column uniques are singleton groups),
  `liveUniques` (the labels the database holds unique among live rows only — a
  partial index `WHERE <the DeletedAt column> IS NULL`, B251; absent when none),
  `partitionKey` (when `PartitionKey` is tagged), `deletedAt` (the soft-delete
  column key, when `DeletedAt` is tagged), `tenant` (the tenant column key, when
  `Tenant` is tagged — `tenant-scopes.md`), `updatedAt` / `version` (the
  cosmo-maintained column keys, when `UpdatedAt` / `Version` are tagged —
  `timestamps-versions.md`).
- **Relations** (`RelationMeta`, keyed by relation property name): `kind`
  (`hasOne | hasMany | belongsTo | hasOneThrough | hasManyThrough`), `target`
  model key, local/foreign column pairs, and for through-relations the join
  model + both column pairs; for polymorphic `BelongsTo`, the discriminator
  column and the `DiscMap` (discriminator value → model key). A discriminator
  only ever rides an **entry-authored** relation: a relation `pull` found is one
  the database constrains, and a foreign key points at exactly one table. A
  pulled `BelongsTo` carries its foreign key's actions that change rows (format
  4, B320): `onDelete` / `onUpdate`, each `cascade | setNull |
  setDefault`,
  absent for `NO ACTION` / `RESTRICT` (which refuse instead) and on an
  entry-authored relation. A singular write whose chain deletes a row an
  `onDelete` key references, or sets a column an `onUpdate` key follows,
  re-reads its returned tree (`query-compilation.md` "Writes: CTE chains").
- **Custom columns**: `custom: 'app' | 'sql'` on the column entry — the only
  fact the runtime needs (app: never in SQL, resolve via `CustomConfig`; sql:
  interpolate the configured fragment). Everything else about them is
  compile-time.
- **i18n**: for `I18nTable`-derived models, the shadow-table wiring — base
  table, lang column, translated column set (`i18n.md`).
- **Subscriptions support**: `replicaIdentity`
  (`default | full | index:<name> | nothing`) — recorded by `pull`, consumed by
  the invalidation matcher to decide precise vs. table-level fallback
  (`subscriptions.md`).
- **View reads** (B257): a plain view's `reads`, the `{ schema, table }` list of
  the base tables its definition reads (`pull`, from `pg_depend` over the view's
  rewrite rule) — a live query on the view watches them whole (`views.md` "Live
  queries"). Absent on every other kind.

`EnumMeta` carries `pgName`, `schema`, `members` (ordered); domains carry
`baseType` instead of members.

### Runtime intake

```ts
const client = createClient({ connection, metadata, custom: customConfig });
```

- `createClient` validates the envelope (version, structural sanity) once,
  builds the internal lookup structures (model → table map, relation graph,
  decode plan per model), and caches them on the client. "Loaded once" is a
  property of module import + client construction — there is no reload path; new
  metadata means a new client.
- The lookup records a caller's keys index — a model's `columns` and
  `relations`, the model map itself, a polymorphic discriminator's `map` — are
  built **prototype-less**. A plain object answers `relations['toString']` with
  `Object.prototype`'s method, which reads as a hit and sends the compiler down
  the relation branch; with no prototype every `x[prop] !== undefined` lookup in
  the client is exact, and a key that is not a column is reported as one
  (backlog B50).
- The `Models` type-registration (`ModelsCombined`) and the metadata are emitted
  by the same `generate` run, so the type-level and value-level schemas cannot
  drift from each other — only from the DB, which `pull` owns.
- The reserved `base`/`unwrapped` slots in `ModelsCombined`
  (`src/types/client.ts`) remain the codegen surface: `generate` fills `base`
  with the tagged interface and `unwrapped` with its `UnwrapModel`. The module
  casts its data to `CosmoMetadata`; `generate` and the intake below are what
  check it. The "later hardening pass" that would correlate the data's type
  against those slots is _closed 2026-09-25_: both halves come out of one
  `generate` run (the bullet above), so they can disagree only after a hand edit
  to the generated module, which `generate --check` reports as a diff (`cli.md`
  "generate", step 7); a data–database disagreement is `$verify()`'s (B78) and a
  malformed artifact the intake's (B70). A type-level correlation would add
  instantiations to every consumer's check to catch neither.

**The options are read once, before anything is opened** (`client/options.ts`).
`createClient` used to read its own configuration the way the verbs used to read
a query: `createClient()` died on a property read, `connection: { primary }`
died in `replicas.map`, and `cache: true`, `onQuery: 'x'` and
`subscribe: { throttle: -1 }` were taken as configuration — the last one then
armed the live path's timer with it (backlog B70). The step is
`query-compilation.md`'s, one layer out, and runs before a pool is opened, the
artifact is walked or a timer is armed:

- the options are a plain object, and `connection` and `metadata` are there;
- every key set is closed, at every depth, with a did-you-mean —
  `subscribe: { throtle: 50 }` is a knob that reads as configured and is not,
  which is the failure this whole class is about. That includes the objects
  nested inside a checked member (B413): `subscribe.relay` (`url`, `token`,
  `matching` — `tokn` connected with no token), and the members keyed by names
  the artifact defines, closed by `buildSchema` once it is read: each `codecs`
  and `scalars` entry (`parse`, `serialize`), and `custom`, whose keys are
  models, whose entries hold `resolvers` and `expressions`, whose resolvers name
  the model's Custom columns and expressions its CustomSql ones, each with its
  own closed keys. `tests/unit/client_options_test.ts` walks the schema and
  fails on an object-valued member that carries no key set;
- each member carries the container its key means: `connection` one of its three
  forms (a URL, a `postgres()` instance, or `{ primary, replicas }` with both),
  `onQuery` a function, `cache`/`subscribe` objects, a millisecond window a
  finite non-negative number, a cap a whole number, a concurrency a positive
  one;
- every connection URL — `connection`, `primary`, each of `replicas` — is a
  `postgres://` or `postgresql://` URL. The driver takes the host, port,
  credentials and database from any string and never reads its scheme, so a
  `mysql://…` URL was dialled as Postgres and failed as a DNS lookup or a
  refused login (backlog B72). Only the scheme is judged: the driver's
  multi-host form (`h1:5432,h2:5433`) is no WHATWG URL, and the rest is the
  server's to refuse. A refusal names where the string sits
  (`connection.replicas[1]`) and **never repeats it** — a connection string
  carries credentials, and before this `replicas: 'postgres://u:secret@…'` put
  the password in the message.

What a value _means_ stays with whoever owns it: the slot name goes on to the
fork's own rule (`durable-slots.md`), the publication — `subscribe.publication`
and the artifact's own `publication` alike, whichever one wins — to the
replication stream's (`subscriptions.md` "The publication name"), the relay's
URLs to `relay.md`'s check, `cache.statements` to `statement-cache.md`,
`cache.reads`'s values to `read-cache.md`'s resolver — which resolves them
against model keys this step has not seen yet — and the artifact to the pass
below. The whole step is a walk of the options object: **3 µs**, measured.

**The artifact is checked before it is read, not as it is used.** It is
generated, but it is also hand-edited, copied between projects and
version-skewed, and every member is one the client then reads without asking
again. A member that was missing died on a property read somewhere far from here
(`columns`, a column's `decode`); a member that was present and wrong was taken
at face value — an unknown `decode` family decoded every value of that column as
text, a `primaryKey` naming a column the artifact does not declare disabled
cursor pagination and every unique selector, and two models on one
`schema.table` left the table map answering for whichever was registered last.
So `buildSchema` checks, per model: the members it declares are there and are
the kind the type above says (`kind` one of the four, `replicaIdentity` one of
its forms, a relation's `kind` one of the five and its `pairs` a non-empty list
of pairs, both halves of a through relation present); every member that names a
column names one the model declares (`primaryKey`, `uniques`, `partitionKey`,
`deletedAt`, `updatedAt`, `version`); every `decode` is a family this library
knows; and each `schema.table` is claimed by one model. The referential checks
below it — a relation's target, a discriminator's map, an enum reference, an
i18n column, a Custom column's configuration — keep their own messages, which
name what does not resolve. `column` and `pgType` are strings, not names: a
Custom column has no counterpart in the database and `generate` writes both
empty for one. The pass costs **0.8 ms at 200 tables and 2,400 columns, 74 µs at
ten tables**, once, against the 0.77 ms the rest of `buildSchema` already cost
at that size.

### Search-path-independent spellings (B142, built 2026-09-28)

`pgType` is `format_type()` under `pull`'s session path, so a `public` type is
bare. The compiler cast to it and called PostGIS by bare name, and both resolved
through the **runtime** session's `search_path`: a role whose path reached a
same-named enum first (`auth, public`) cast to the wrong type, and an empty path
found no `payment_status`, `citext` or `ST_AsGeoJSON`.

`pgType` keeps its spelling — it keys `scalars` codecs and `Opaque<'…'>` tags.
Beside it, `pull` records (read in its own transaction with
`search_path = pg_catalog`, `introspect.ts#introspectCasts`):

- `ColumnMeta.cast` — the type schema-qualified (`public.payment_status`,
  `public.vector(3)`, `public.citext[]`), only when it differs from `pgType`;
- `ColumnMeta.eqSchema` — the schema of the type's own `=` when that is not
  `pg_catalog` (citext, ltree): equality spells `OPERATOR("public".=)`, since an
  unqualified `=` under a path without `public` fell back to `text = text`
  through citext's implicit cast, case-sensitive and silent;
- `CosmoMetadata.extensions` — `postgis` / `vector` → their schema: `ST_*`
  calls, `geometry`/`geography` casts and the extension operators (`&&`, `<->`,
  the pgvector metrics) are qualified by it.

An artifact without them compiles as before (`qualify.ts`). `$verify()` also
checks that every `cast` resolves (`to_regtype`). Not qualified: `_min` / `_max`
over an extension type call the aggregate by bare name.

### Schema verification

```ts
const client = createClient({ connection, metadata, verifySchema: true });
await client.$verify();
```

The artifact is the database's shape as it was at `cosmo pull` time, and nothing
had ever checked that claim against the database the client connects to. Drift
surfaced at whichever statement first touched a moved column (a read of a
retyped one too, since B396 — below), as the `SchemaDriftError` `errors.md` maps
— which is the right answer to the wrong question when the cause is deployment
ordering ("my app booted on yesterday's artifact"). Both surfaces below ask the
question up front, and answer it for the whole artifact at once (backlog B78):

- **`client.$verify()`** runs the check on demand and resolves when the database
  matches. It is always there, whatever the client was configured with — whether
  the question is worth asking is the caller's call — and it is always a fresh
  read, because it is what a boot sequence awaits and what a readiness probe
  calls.
- **`createClient({ verifySchema: true })`** runs it once, at `createClient`,
  and **every statement of that client waits for the answer** before it
  dispatches. `createClient` is synchronous and has nothing to throw from, so
  the gate sits in the one place a cosmo statement is awaited
  (`execute.ts#runStatement`, and the cursor walk beside it): the first query
  reports the drift instead of the driver's alias message, and so does every
  query after it. Off by default, and never turned on by an environment: a
  client that read one would have to reach a runtime API, and `src/client` holds
  none by design (they live in `src/runtime/`) — workerd has no ambient
  environment to read at all, so the default would differ per runtime.

**What it compares.** Every relation the artifact names — each model's
`schema.table` and each translated model's i18n shadow table — must exist, and
every column the artifact declares on it must exist with the type the artifact
records. Nothing else:

- A **missing relation** is one difference, not one per column it holds.
- A **column's location** follows `i18n.md`: a translated column is declared on
  the parent model and expected on the shadow table, tsvectors over translated
  sources included. The shadow's two wiring columns (`lang`, the parent key) are
  checked too, named by their role since no property spells them.
- **Custom columns** (`custom-columns.md`) are expected nowhere: `app` resolves
  in the application and `sql` is an expression, and `generate` writes both with
  an empty `column` and `pgType`.
- **A wider database is not drift.** Tables and columns the artifact does not
  name are none of its business — `pull` selects what it was pointed at.
- **Types** are compared as `format_type()` spells them, which is what `pull`
  recorded. That function qualifies a name the session's `search_path` does not
  reach, so `pull` and the client can spell one type two ways: a qualifier on
  either side is compared away. The cost is that a type moved between schemas
  under one name reads as unchanged, which is rarer than the false alarm it
  prevents. **A type modifier is compared by direction** (B400,
  `verify.ts#widens`): a change that only widens what the column holds — a
  longer or unbounded `varchar` (`text` counts as unbounded), more `numeric`
  digits on both sides of the point or none at all, more
  `timestamp`/`time`/`interval` precision (bare is 6), the same at any array
  depth — is no mismatch, since an old build reads and writes exactly as before
  across it. Under `verifySchema` such a routine widening held every pod of the
  previous build shut through a rolling deploy. A narrowing is a mismatch (the
  old build's writes start failing), and so is any change to `char(n)` or
  `bit(n)` (the width changes padding) or to any other type's modifier
  (`vector(3)` → `vector(4)`, a `geometry` subtype). The family itself still
  compares exactly: `integer` → `bigint` is one (B215).
- **A nondeterministic collation** the artifact does not record is a `collation`
  difference (B106): live queries and the read cache would key the column as
  plain text, where `=` compares under the collation (`subscription-index.md`
  "Canonical keys"). The reverse is not drift: an artifact that calls a column
  nondeterministic only stops pinning it.
- **Nullability, in the dangerous direction** (B215): a column the database
  allows NULL in and the artifact says never holds one is a `nullability`
  difference — a build from before a `DROP NOT NULL` reads `null` into a field
  typed without it. The reverse only refuses writes the types still allow, and
  the server says so (`23502`). Two exceptions: a view's or materialized view's
  columns, which the catalog always calls nullable, and a `TsVector`, which
  `generate` records as non-null whatever the generated column allows and no
  read ever projects.
- **Enum labels** (B215): for every enum a column decodes through, a label the
  artifact lists that the database lacks (renamed or dropped: every query naming
  it fails) and one the database has that the artifact lacks (added: it reads
  into a union that does not list it) are one `enum` difference, reported
  against the first column that uses the enum. Label order is not compared. An
  enum the database lacks is left to the columns' own type differences.

**Drift defense on reads** (B396). Without `verifySchema` a write to a retyped
column fails at the server (`42804`), and so does every statement naming a
column or table that is gone — but a read of a retyped column did not: the value
arrived in the new type under the old one's TypeScript type (a `boolean` holding
`false` retyped to `text` read `"false"`, which is truthy; `date` →
`timestamptz` read an Invalid Date). Reads are defended unconditionally, by the
**carrier, not the spelling**: a read raises `SchemaDriftError` when the
column's current type reaches cosmo as another JavaScript type than the
artifact's family promises, and a change the family still decodes right passes
(`integer` → `bigint`/`numeric` under `number`, `varchar` → `text`, an enum →
`text`, `bigint` → `numeric` while the values are whole).

- **Native transport** (top-level columns): the result's column type OIDs are
  compared with each projected column's family once per prepared statement, and
  again after a re-prepare (`decode.ts#checkCarriers`). Built-in types only; an
  enum or extension type's OID is not judged, and a family the projection reads
  through a cast (`date`, `opaque`, `vector`, geo) is judged by its decoder.
- **JSON transport** (includes, live queries, `groupBy` keys): the value is all
  there is — a family whose JSON form is a string refuses anything else, a
  `boolean` anything but a boolean, a list anything but an array, a `bigint` a
  fraction. A `json` column cannot tell (a document may be a string).
- **Dates, on both**: a date-family value's text must be one its column's type
  prints — no time on a `date`, an offset on a `timestamptz`, none on a
  `timestamp`.

A live query reports it as its `error`. `CustomSql` columns are never judged:
their type is the app's expression's.

**`pg_catalog`, not `information_schema`.** Both were probed against the test
server. `information_schema.columns` does not report materialized-view columns
at all — cosmo has a `materializedView` model kind, so every such model would
read as a missing relation — and it reports only the columns the connecting role
has privileges on, so a least-privilege app role would see its own columns as
dropped. `pg_attribute` answers for every relkind and does not depend on
privileges, and `pull` read the same catalog through the same `format_type()`.

**What a failure is.** A difference raises `SchemaMismatchError` (`errors.md`),
a `CosmoError` carrying every difference found: no statement failed, so there is
no SQLSTATE and no driver error under it. A mismatch found by `verifySchema`
holds the client shut for good — the artifact is fixed at module import, so the
answer cannot change under a running client. **A check that could not be made is
not a mismatch**: the database being unreachable or the catalog read being
refused opens the gate, because a client that swallowed a boot-time connection
blip would answer every later statement with that stale error, and the statement
that follows meets the same failure and reports it as its own. The check's own
statement is neither reported to `onQuery` nor counted in `$metrics()`: both are
about the statements cosmo compiles for a model (`observability.md`), and the
live engine's publication checks sit outside them for the same reason.

**Server settings (B140, 2026-09-28).** Two settings the readers depend on are
not reported by the server on connect: `bytea_output` (cosmo reads `hex`) and
`extra_float_digits` (cosmo needs 1 or more). The check reads both with
`current_setting` and reports a wrong value as a `kind: 'setting'` difference
(`column` names the setting, `model`/`relation` are empty), with the
`ALTER DATABASE`/`ALTER ROLE` fix. They are never pinned as startup parameters:
a pooler refuses a parameter it does not track. The two it does track,
`DateStyle` and `IntervalStyle`, are pinned on every pool cosmo opens (and its
replication connection); on a caller's instance the server's reported values are
checked around every statement (`settings.ts`), and a non-ISO `DateStyle` or a
non-`postgres` `IntervalStyle` refuses it (`docs/deployment.md`).

**Writable under the publication (B345, 2026-10-07).** From Postgres 18 a table
whose replica identity holds a generated column a publication covering it does
not publish refuses every `UPDATE` and `DELETE` (`42P10`), and
`REPLICA IDENTITY FULL` holds every column. A database `subscription-setup` set
up on 17 or older and then moved to 18 — dump and restore, or `pg_upgrade`,
which carry the publication's definition without `publish_generated_columns` —
lands there. The check reads the client's publication (`subscribe.publication`,
else the artifact's) and reports each model table with FULL identity and a
stored generated column it does not publish, or a virtual one no publication can
carry, as a `kind: 'replication'` difference naming `cosmo subscription-setup`
(`verify.ts#unpublishedGenerated`). Like a `setting`, it is a server-side fix: a
mismatch made only of the two says so in its headline instead of sending the
reader to pull + generate. The live engine runs the same read beside its stream
at start and warns (`unpublished-generated-columns`) instead: reads and inserts
still work. Not a mapping of `42P10`: that SQLSTATE is generic, and only its
localised DETAIL names this case (message text is not a contract, `errors.md`).

**Cost.** One statement per check, on the primary (a standby is a copy, and DDL
reaches one through the same WAL): against the 23-relation e2e fixture it
returns 124 rows, and the comparison is a walk of the artifact. The settings
read, and the `to_regtype` read of the qualified casts (B142), ride beside it in
parallel.

## Decisions

| Decision           | Choice                                   | Why                                                                                                                                                                |
| ------------------ | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Schema source      | Codegen (interfaces → metadata)          | Interfaces stay the single authored truth; no second DSL to keep in sync; settles README open item 1.                                                              |
| Artifact form      | Generated `.ts` module over `.json` data | Explicit import everywhere; each runtime parses the JSON natively — 40× cheaper than a TS literal (B76).                                                           |
| Delivery           | Explicit `createClient({ metadata })`    | No fs/config discovery in prod; caching falls out of module semantics.                                                                                             |
| Drift defense      | `version` + `sourceHash`                 | Loud failure beats silently stale schema — the worst bug class this design can produce.                                                                            |
| Custom columns     | Kind flag only                           | Args/value types are compile-time; the runtime only routes (skip SQL / interpolate fragment).                                                                      |
| Replica identity   | Recorded per table                       | Lets the subscription matcher auto-select precision without a live catalog query (`subscriptions.md`).                                                             |
| Live-DB validation | Opt-in, never a default                  | Startup cost + a round trip per boot, and a default that depends on `process.env` would fire in some runtimes and not others. `pull`/CLI still own DB truth (B78). |

## Edge cases

- **Model without a PK** (possible for views): `primaryKey: []`; the runtime
  rejects operations that require row identity (custom-column resolution, cursor
  pagination) with a clear error naming the model.
- **Cross-schema homonyms**: models are keyed by interface name; `schema` +
  `table` disambiguate at the SQL layer. `pull` is responsible for emitting
  distinct interface names (`cli.md`).
- **Enum/domain referenced but not emitted**: structural validation at
  `createClient` fails — every `enum:<name>`/domain reference must resolve
  within the artifact.
- **Unknown `decode` family** (artifact newer than library, or hand-edited):
  named at `createClient`, per column. The format gate catches an artifact that
  says it is newer; a family outside the set is what a same-version artifact
  with a typo in it carries, and nothing rejected it — the decoder's default arm
  hands the wire value through untouched, so the column decoded as text and said
  nothing.
- **Partition children**: not models — the parent records
  `kind:
  'partitionedTable'` and `partitionKey`; children never appear
  (mirrors introspection, which excludes them).

## Interactions

- **`cli.md`**: `generate` produces this artifact; `pull` produces the
  interfaces it is extracted from and records `replicaIdentity`.
- **`errors.md`**: `SchemaMismatchError` is the verification's failure, and
  `SchemaDriftError` the same drift met at a statement; that spec owns both
  classes.
- **`query-compilation.md`**: the compiler reads name mappings, relation join
  metadata, decode plans, and soft-delete/partition/i18n wiring from the cached
  metadata.
- **`subscriptions.md`**: consumes `table`/`schema` (footprint matching) and
  `replicaIdentity` (precision selection).
- **`custom-columns.md`**: the kind flag routes execution; `CustomConfig` stays
  the behavior registry.
- **`unique.md` / `soft-delete.md` / `partitions.md` / `i18n.md` / `enums.md` /
  `postgis.md` / `full-text-search.md`**: each spec's runtime-obligated facts
  appear as the fields listed above.

## Runtime notes

- The internal post-validation representation (maps, decode plans) is an
  implementation detail — only `CosmoMetadata`'s shape is contract.
- Hashing algorithm and file-set definition for `sourceHash` live in `cli.md`
  (generate owns both ends of the comparison).
- A `deno check` probe pinning `CosmoMetadata`'s shape (a sample artifact
  `satisfies` it) lands with the M1 implementation; the type is value-facing and
  additive, so no existing pins move.
