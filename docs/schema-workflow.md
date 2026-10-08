# The schema workflow

From an empty project to a working client, cosmo's schema pipeline has five
commands and one config file. The database is the source of structural truth:
`cosmo pull` introspects it into generated base interfaces, you extend those
with the semantics the database can't know (relations, soft delete, narrowed
JSON shapes, custom columns), and `cosmo generate` reads the result through the
TypeScript checker into the artifact `createClient` consumes. The contract is
[`specs/cli.md`](../specs/cli.md); the worked example throughout is
[`examples/blog/`](../examples/blog/), a real consumer project installed from
GitHub.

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

| Key                      | Command                       | Meaning                                                                                                                                       |
| ------------------------ | ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `url`                    | all                           | Connection URL, or `env:<NAME>` indirection — never a literal secret checked in.                                                              |
| `models.base`            | `pull`                        | `pull`'s output: the generated base interfaces (overwritten every run).                                                                       |
| `models.entry`           | `generate`                    | The user-owned entry file `generate` reads.                                                                                                   |
| `metadata`               | `generate`                    | `generate`'s artifact output path (`.ts`; the `.json` beside it is implied).                                                                  |
| `classes`                | `generate --classes`          | Optional shape-classes output ([Decorated classes](#--classes-and-class-statics-optional)).                                                   |
| `seed`                   | `seed`                        | The module `cosmo seed` runs.                                                                                                                 |
| `publication`            | `subscription-setup`          | Publication name; `generate` carries it into the artifact so the runtime reads it in one place.                                               |
| `tenantKey`              | `pull` / `subscription-setup` | The tenant column: `pull` tags it `Tenant` on every table with it NOT NULL, and it is the replica identity key ([Tenant scopes](tenancy.md)). |
| `subscription.tenantKey` | `subscription-setup`          | Tenant column exposed via `REPLICA IDENTITY USING INDEX` on every table carrying it.                                                          |
| `import`                 | `pull` / `generate`           | Import specifier emitted for cosmo's own types (default `'cosmo'`).                                                                           |
| `pull.exclude`           | `pull`                        | Tables pull neither emits nor warns about: `name`, `schema.name`, `*` globs.                                                                  |
| `migrations.dir`         | `migrate`                     | Migration files directory, config-relative (default `migrations`).                                                                            |
| `migrations.table`       | `migrate`                     | The ledger table name, an identifier (default `cosmo_migrations`).                                                                            |
| `migrations.lockTimeout` | `migrate`                     | Milliseconds each statement waits for a lock before its file is retried (default 5000; `0` = forever).                                        |
| `relay.*`                | `relay`                       | Listen address, slot, `env:`-only token, buffer caps, HA knobs — see [The relay](relay.md).                                                   |

A key the file doesn't have is refused with the nearest match
(`unknown key "model" (did you mean "models"?)`), and `relay.token` must be an
`env:` reference — a literal there is a config error, not silently accepted. The
connection URL, from whichever source wins (`--url`, then `url`, then
`$DATABASE_URL`), must be non-empty and scoped `postgres://`/`postgresql://`; a
`mysql://…` URL used to fail as a bare DNS lookup instead of naming the
mismatch.

## `cosmo pull`: the database into base interfaces

`pull` introspects every table, view and materialized view the connection can
see and writes `models.base.ts` — one interface per relation, suffixed `Base`,
carrying every tag introspection can prove: `PKey`/`Auto`/`Nullable`/`FKey`,
relations, `Enum<T>` for emitted enum types, PostGIS SRIDs, range flavors,
`Unique` groups, `PartitionKey`, view brands. It also writes an introspection
cache (`models.base.meta.json`) that `generate` reads later, so `generate` never
needs a live database connection. The cache names the cosmo that wrote it: in a
team mid-upgrade, an older cosmo refuses a newer one's cache and says which
release to install, and its `pull` will not write that cache back down unless
`--force`. The blog's base file:

<!-- docs-check: skip -->

```ts
// generated by cosmo pull — do not edit
import type {
  Auto,
  BelongsTo,
  FKey,
  Generated,
  HasMany,
  Json,
  JsonPure,
  Nullable,
  Numeric,
  PKey,
  ScalarList,
  Unique,
} from 'cosmo';

export interface AuthorsBase {
  /** The table this interface mirrors; relation targets resolve by it. */
  (table: never): 'public.authors';

  id: PKey<Auto<Numeric<number>>>;
  email: Unique<string>;
  name: string;
  createdAt: Auto<Date>;
  passwordHash: Nullable<string>;

  Comments: HasMany<CommentsBase, 'Author'>;
  Posts: HasMany<PostsBase, 'Author'>;
}

export interface PostsBase {
  /** The table this interface mirrors; relation targets resolve by it. */
  (table: never): 'public.posts';

  id: PKey<Auto<Numeric<number>>>;
  authorId: FKey<Numeric<number>>;
  slug: Unique<string>;
  tags: Auto<ScalarList<string>>;
  meta: Auto<Json<JsonPure>>;
  publishedAt: Nullable<Date>;
  deletedAt: Nullable<Date>;
  createdAt: Auto<Date>;
  updatedAt: Auto<Date>;
  version: Auto<Numeric<number>>;

  Author: BelongsTo<AuthorsBase, 'id', 'Posts', PostsBase, 'authorId'>;
  Comments: HasMany<CommentsBase, 'Post'>;
}
```

Every base opens with a **call signature** naming the table it mirrors —
`(table: never): 'public.posts'` — never a property, because a property would be
a column or relation `Select`/`Where`/the result types would have to account
for. A call signature is dropped by `keyof` and every mapped type, so it reaches
none of them: it exists purely so the client can resolve a relation target to
its registered model by a table lookup instead of a structural scan.

**Naming.** Tables become PascalCase interfaces, columns camelCase properties,
with the original DB spelling preserved in the metadata mapping — the TypeScript
side never has to match database spelling. A `BelongsTo` drops the referenced
column's suffix (`author_id` → `Author`); an inverse takes the owner's model
name, pluralized for `HasMany` and **singularized for `HasOne`**, and a `Via`
form (`PostsViaEditor`) when two relations would share one name.

**Names stick.** A relation keeps the name the last pull gave it, read from the
committed introspection cache, so a migration that only adds never moves a name
your code uses onto another key. Add a second foreign key from `shipments` to
`warehouses` and the new one is `WarehouseRef`, while `Warehouse` still follows
the key it always did; `pull` says which name it held and what the schema alone
would have called it:

```
relation ShipmentsBase.Warehouse (belongsTo → WarehousesBase on (warehouseId)) keeps its name, as the last pull named it — derived from this schema alone it would be WarehouseRef
```

Keep `models.base.meta.json` under version control: without it, `pull` names by
the schema alone. A relation that is gone since the last pull is reported with
the reason, and when a join table stops being one (a third foreign key, such as
an `added_by` audit column) with the entry line that keeps its relation by hand:

```
relation PostsBase.TagsViaPostTags (table public.posts) is gone since the last pull (public.post_tags is no longer a join table: 3 foreign keys) — its rows still join; keep it with one line in the entry model: `TagsViaPostTags: HasManyThrough<Tag, 'id', 'PostsViaPostTags', PostTag, 'postId' | 'tagId'>;`
```

`pull` never edits the entry file except to **scaffold** a stub for a table with
none yet — an empty `interface X extends XBase {}`, appended once and never
touched again (`--no-scaffold` to skip it). Overriding a base member (narrowing
a `Json` shape, electing `DeletedAt`) uses TypeScript's own rule that an
extending interface may redeclare a property with a compatible type; an
incompatible override fails `deno task check` and `generate` refuses to read
past it — the type system is the merge-conflict detector between what the
database says and what the entry file claims.

## The entry file

`generate` reads only the entry file's final interfaces — `pull` regenerates the
base file freely underneath, and the entry file's public names and the `Models`
registration stay put. The blog's:

<!-- docs-check: skip -->

```ts
// cosmo entry file — user-owned. `cosmo pull` appends stubs for new tables
// but never edits existing lines; every model gets its public name and the
// semantics the database cannot know here.
import type {
  Auto,
  Custom,
  CustomSql,
  DeletedAt,
  Hidden,
  I18nTable,
  Json,
  ModelEntry,
  Nullable,
  UpdatedAt,
  Version,
} from 'cosmo';
import type { AuthorsBase, CommentsBase, PostsBase } from './models.base.ts';

export interface Author extends AuthorsBase {
  avatarUrl: Custom<string>; // an app resolver, opt-in, never a default read
  passwordHash: Nullable<Hidden<string>>; // out of every default projection
}

export interface Comment extends CommentsBase {}

export interface Post extends PostsBase {
  meta: Auto<Json<{ readingMinutes?: number; cover?: string }>>; // narrowed
  deletedAt: DeletedAt<Date>; // soft-delete election
  title: string; // translated — lives in posts_i18n
  body: string; // translated
  ageDays: CustomSql<number, { asOf: Date }>; // a parameterized SQL expression
  updatedAt: UpdatedAt<Date>; // cosmo writes it on every create/update
  version: Version<number>; // optimistic-lock counter
}
export type PostI18n = I18nTable<Post, 'title' | 'body', 'postId'>;

export type Models = {
  author: ModelEntry<Author>;
  comment: ModelEntry<Comment>;
  post: ModelEntry<Post, PostI18n>;
};
```

Every model goes through the entry file **even when empty** (`Comment` above) —
`generate` reads final interfaces only, so a model with nothing to add still
needs the `extends` and the `Models` entry. Relations in the base file point at
`*Base` targets; because the client consumes models through `Models`, a relation
resolves to the **entry-file** model on both sides — `Post.Author` reaches the
real `Author`, `Hidden` password hash and all — without redeclaring the
relation.

## Declaring relations

`BelongsTo`, `HasOne` and `HasMany` are what `pull` already emits from foreign
keys (`Post.Author`/`Author.Posts` above), and `HasManyThrough` from a join
table (below); `HasOneThrough` and a hand-written `HasManyThrough` reach a
target through a join row, and a `BelongsTo` can carry an **opt-in discriminator
pair** for a polymorphic column — one FK, several possible target tables. None
of these exist in the blog's schema, so here's a schema of comparable shape
declaring one of each (`specs/polymorphic-relations.md` is the contract for the
last one):

```ts
import type {
  Auto,
  BelongsTo,
  Client,
  FKey,
  HasMany,
  HasManyThrough,
  HasOne,
  ModelEntry,
  Nullable,
  Numeric,
  PKey,
} from 'cosmo';

interface Writer {
  id: PKey<Auto<Numeric<number>>>;
  name: string;

  Profile: HasOne<Nullable<Profile>, 'Writer'>;
  Articles: HasMany<Article, 'Writer'>;
  // A self-through relation: friendship pairs writers with writers, through
  // the join row below, in each direction.
  Friends: HasManyThrough<
    Writer,
    'id',
    'FriendsReverse',
    Friendship,
    'writerId' | 'friendId'
  >;
  FriendsReverse: HasManyThrough<
    Writer,
    'id',
    'Friends',
    Friendship,
    'friendId' | 'writerId'
  >;
  Friendships: HasMany<Friendship, 'Writer'>;
  FriendshipsRef: HasMany<Friendship, 'Friend'>;
}

interface Profile {
  id: PKey<FKey<Numeric<number>>>;
  bio: Nullable<string>;
  Writer: BelongsTo<Writer, 'id', 'Profile', Profile, 'id'>;
}

interface Friendship {
  writerId: PKey<FKey<Numeric<number>>>;
  friendId: PKey<FKey<Numeric<number>>>;
  Writer: BelongsTo<Writer, 'id', 'Friendships', Friendship, 'writerId'>;
  Friend: BelongsTo<Writer, 'id', 'FriendshipsRef', Friendship, 'friendId'>;
}

interface Article {
  id: PKey<Auto<Numeric<number>>>;
  writerId: FKey<Numeric<number>>;
  title: string;
  Writer: BelongsTo<Writer, 'id', 'Articles', Article, 'writerId'>;
  Revisions: HasMany<Revision, 'Record'>;
}

interface Video {
  id: PKey<Auto<Numeric<number>>>;
  url: string;
  Revisions: HasMany<Revision, 'Record'>;
}

interface Note {
  id: PKey<Auto<Numeric<number>>>;
  body: string;
  Revisions: HasMany<Revision, 'Record'>;
}

interface Revision {
  id: PKey<Auto<Numeric<number>>>;
  entity: 'Article' | 'Video' | 'Note'; // the discriminator column
  createdAt: Auto<Date>;

  // `entity`'s value picks which of Article/Video/Note `Record` resolves to
  // on a fetched row — the two trailing params are the discriminator's
  // column and its value-to-model map.
  Record: BelongsTo<
    Article | Video | Note,
    'id',
    'Revisions',
    Revision,
    'id',
    'entity',
    { Article: Article; Video: Video; Note: Note }
  >;
}

declare const wiki: Client<{
  writer: ModelEntry<Writer>;
  profile: ModelEntry<Profile>;
  friendship: ModelEntry<Friendship>;
  article: ModelEntry<Article>;
  video: ModelEntry<Video>;
  note: ModelEntry<Note>;
  revision: ModelEntry<Revision>;
}>;
```

A fetched row's polymorphic relation narrows the ordinary TypeScript way once
both the discriminator column and the relation are read — `select`/`include`
authoring still only reaches the fields every possible target shares, since
there's no row yet to narrow against:

<!-- docs-check: no-run -->

```ts
const row = await wiki.revision.findOne({ include: { Record: true } });
if (row?.entity === 'Article') row.Record.title; // narrowed to Article
if (row?.entity === 'Video') row.Record.url;

if (row?.entity === 'Article') {
  // @ts-expect-error narrowed to Article — Video's field isn't visible here
  row.Record.url;
}

const withFriends = await wiki.writer.findMany({ include: { Friends: true } });
withFriends[0]?.Friends[0]?.name;
```

`HasOneThrough` follows the same four-parameter shape as `HasManyThrough` above
(target, target's key, the reverse relation name, the join model, the join
model's own key(s)) for a to-one reach through a join row — the blog has neither
a through relation nor a polymorphic one, so both are left to this synthetic
schema; see `specs/polymorphic-relations.md` for the write-side rules (a nested
`create`/`connect` through the inverse stamps or checks the discriminator) and
its edge cases (query-authoring narrowing stays out of scope; write-side
`entity`/`Record` agreement is unenforced).

### Join tables `pull` finds

A table whose key is two foreign keys (or that carries the pair as a unique key,
with a surrogate id) is a join table, and `pull` emits a `HasManyThrough` across
it on both sides, named `<Target>Via<JoinTable>`: `task_labels` between `tasks`
and `labels` gives `Task.LabelsViaTaskLabels` and `Label.TasksViaTaskLabels`.
The long name is on purpose — two join tables between the same pair would
otherwise collide — and it is stable across pulls.

For a shorter name, keep the pulled relation and declare yours beside it in the
entry file, with the same parameters as the pulled one (copy them from the base
file):

<!-- docs-check: skip -->

```ts
export interface Task extends TasksBase {
  Labels: HasManyThrough<
    LabelsBase,
    'id',
    'TasksViaTaskLabels',
    TaskLabelsBase,
    'taskId' | 'labelId'
  >;
}
```

Both names then read and write the same rows. `Omit`-ting the pulled relation
instead (`extends Omit<TasksBase, 'LabelsViaTaskLabels'>`) is not supported: an
entry extends its base whole, and `generate` says so.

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
[`metadata.md`](../specs/metadata.md) spec lists as a runtime obligation, so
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
[`specs/class-statics.md`](../specs/class-statics.md)'s `customFrom(...)` reads
a `cosmo` static off each emitted class's subclass and assembles the
`CustomConfig` `createClient` takes — resolvers and SQL expressions live next to
the class that carries the field, checked at `createClient`'s call site exactly
as a hand-written config object is.

## `subscription-setup`, `migrate`, `seed`

Three more commands share this file's config and URL chain:

- **`cosmo subscription-setup`** reconciles a Postgres publication with the
  tables the artifact covers, and applies replica-identity changes
  (`--replica-identity-full`, `--tenant-key`) — the provisioning step live
  queries need before their first `subscribe()`. See
  [Live queries](live-queries.md) and [Durable slots](durable-slots.md).
- **`cosmo migrate`** applies hand-written SQL files in order and records each
  in a ledger table; there is no models-to-database direction and no diff engine
  — the SQL you review is the SQL that runs, and `migrate` hands off to `pull`
  afterwards so the base file follows. See [Migrations](migrations.md), and its
  "Working as a team" for merges, late migrations and a dev database shared
  across branches (`cosmo migrate reset`).
- **`cosmo seed`** builds a client from this same config and hands it to one
  module, which writes rows. See [Seeding a database](seeding.md).

## `createClient` options overview

Once `metadata` exists, `createClient` builds the client. Its options split
across concerns each guide below owns; this is the map:

| Option         | For                                                                                                             | Owning guide                                                      |
| -------------- | --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `connection`   | A URL, an existing driver instance, or `{ primary, replicas }`.                                                 | [Read replicas](read-replicas.md)                                 |
| `metadata`     | The artifact `cosmo generate` emitted.                                                                          | this guide, above                                                 |
| `custom`       | App resolvers / SQL expressions for `Custom`/`CustomSql` columns, required exactly when the models declare one. | [Custom columns](custom-columns.md)                               |
| `defaultLang`  | What an omitted `lang` resolves to on translated models.                                                        | [Translated columns](i18n.md)                                     |
| `subscribe`    | Live-query knobs: publication/slot override, throttle, concurrency, membership, keyed-refresh cap, `relay`.     | [Live queries](live-queries.md), [The relay](relay.md)            |
| `cache`        | The statement cache (`statements`, `shadow`) and `cache.reads`.                                                 | [Caching reads](read-cache.md)                                    |
| `verifySchema` | Check the artifact against the live database at connect.                                                        | [`specs/metadata.md`](../specs/metadata.md) "Schema verification" |
| `onQuery`      | A read-only hook called once per dispatched statement.                                                          | [Observability](observability.md)                                 |
| `scalars`      | Codecs for an `Opaque` column narrowed past `string`.                                                           | [Opaque columns and vectors](extensible-scalars.md)               |

```ts
import process from 'node:process';
import { createClient } from 'cosmo';
import { metadata, type Models } from './cosmo.metadata.ts';
import { custom } from './custom.ts';

const client = createClient<Models, { langs: 'en' | 'bn'; defaultLang: 'en' }>(
  {
    connection: process.env.DATABASE_URL!,
    metadata,
    custom, // only a schema with custom columns needs it
    defaultLang: 'en',
    cache: { statements: 512 },
    subscribe: { throttle: 500 },
    onQuery: (event) => {
      if (event.durationMs > 100) console.warn(event.model, event.verb);
    },
  },
);

await client.$disconnect();
```

`$disconnect()` is the client's one lifecycle method — it destroys every live
subscription, stops the engine, and (for a URL connection) ends the pool; a
durable replication slot survives it, and a hand-constructed driver instance is
never ended on the caller's behalf. See
[`specs/client-lifecycle.md`](../specs/client-lifecycle.md).
