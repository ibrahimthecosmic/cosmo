# Typing application code

The interfaces in the entry file are declarations. Everything a query touches —
the row `findMany` returns, the object `create` accepts, the filter `where`
allows — is a type derived from them, and every one of those types is exported
from `cosmo` with the model as its first parameter. This guide is about which
model to hand them, the handful of aliases worth naming once, and the shapes a
component prop or a service signature should carry. Prisma's `PostGetPayload`
and Drizzle's `$inferSelect` live here.

```ts
import process from 'node:process';
import {
  type BaseClient,
  type Client,
  type ClientModel,
  createClient,
  type CreatePayload,
  type Exact,
  type FindManyQuery,
  type FindManyRow,
  type OrderBy,
  type QueryPromise,
  type Result,
  type Select,
  type TransactionClient,
  type UpdatePayload,
  type Where,
} from 'cosmo';
import { metadata, type Models } from './cosmo.metadata.ts';
import type { Author, Post } from './models.ts';
import { custom } from './custom.ts';

type Lang = { langs: 'en' | 'bn'; defaultLang: 'en' };
const client = createClient<Models, Lang>({
  connection: process.env.DATABASE_URL!,
  metadata,
  custom,
  defaultLang: 'en',
});
```

## The model the client sees

`Post` is what you wrote. `client.post` is typed against something slightly
different: `ClientModel<Models, 'post'>`, the same interface with every relation
re-pointed at the registered model that extends its target. A pulled base file
can only point `Post.Author` at `AuthorsBase`; the client resolves it to your
`Author`, with its `Hidden` password hash, its `Custom` avatar and whatever else
the entry file declares.

It finds it by table. Every pulled base opens with the table it mirrors, written
as a call signature — `(table: never): 'public.authors'` — and the client builds
one table-to-model index per registry, so resolving a relation is a single
lookup rather than a search through every registered model. You never write that
line: `pull` emits it, and your entry interface inherits it by extending the
base. It is not a column, and a call signature is dropped by `keyof` and by
every mapped type, so it can never be selected, filtered on, or returned in a
row.

Name these once, in a module next to the entry file:

```ts
type PostModel = ClientModel<Models, 'post'>;
type AuthorModel = ClientModel<Models, 'author'>;
```

The rule that follows: **anything handed to the client, or anything that crosses
a relation, is typed with `ClientModel`**. The bare entry interface is fine for
scalar-only facts about one model, and wrong as soon as a relation is involved:

```ts
type EntryView = Result<Post, undefined, undefined, { Author: true }>;
type ClientView = Result<PostModel, undefined, undefined, { Author: true }>;

// Through the entry interface the related author is the pulled base
// interface, password hash included …
const leaked: EntryView['Author']['passwordHash'] = null;
// … through the client model it is your Author, where the column is Hidden —
// and that is the row the query returns.
// @ts-expect-error passwordHash is Hidden on Author
const hidden: ClientView['Author']['passwordHash'] = null;
```

## Rows

`Result` mirrors the query: model, then `select`, `omit` and `include` in that
order, each `undefined` when the query does not use it. The default row is
`Result<Model>`.

```ts
type PostRow = Result<PostModel>;
type PostCard = Result<PostModel, { id: true; slug: true; title: true }>;
type PostWithAuthor = Result<
  PostModel,
  undefined,
  undefined,
  { Author: true; Comments: true }
>;

function renderCard(post: PostCard): string {
  return `${post.slug}: ${post.title}`;
}
function byline(post: PostWithAuthor): string {
  return `${post.Author.name}, ${post.Comments.length} comment(s)`;
}

async function cards(): Promise<string[]> {
  const rows = await client.post.findMany({
    select: { id: true, slug: true, title: true },
  });
  return rows.map(renderCard);
}
```

When the query lives in one place, let it name its own row. Every query is lazy,
so a function that builds one is a free type source:

```ts
const feed = () =>
  client.post.findMany({
    include: { Author: true },
    orderBy: { publishedAt: 'desc' },
    pageSize: 20,
  });
type FeedRow = Awaited<ReturnType<typeof feed>>[number];

function feedItem(post: FeedRow): string {
  return `${post.title} — ${post.Author.name}`;
}
```

Columns that are out of the default projection stay out of the default row.
`Custom` and `CustomSql` columns and `Hidden` ones appear only in the `Result`
of a `select` that names them:

```ts
type AuthorRow = Result<AuthorModel>;
type AuthorWithAvatar = Result<AuthorModel, { name: true; avatarUrl: true }>;

const avatar: AuthorWithAvatar['avatarUrl'] = 'https://…';
// @ts-expect-error avatarUrl is Custom: not in the default row
const missing: AuthorRow['avatarUrl'] = 'https://…';
// @ts-expect-error passwordHash is Hidden: not in the default row
const alsoMissing: AuthorRow['passwordHash'] = null;
```

### Naive timestamps

A `timestamp with time zone` column is an instant, and a `Date` is one too: the
two map exactly. A `timestamp without time zone` column stores a wall clock with
no zone, so cosmo fixes which one: **the `Date`'s UTC wall clock, both ways, on
every host.** Writing `new Date('2026-03-01T10:00:00Z')` stores
`2026-03-01 10:00:00`, and reading that value gives the same `Date` back,
whether the process runs in UTC or not, and whatever the server's `TimeZone`.
Filters, cursors, `groupBy` keys, aggregates, `tsrange` bounds and `$raw` read
it the same way. A `date` column takes the `Date`'s UTC day. A string without an
offset (`'2026-03-01T10:00:00'`, `'2026-03-01'`) is the wall clock it spells, as
Postgres reads it. `$execute` returns the driver's own parse, which takes the
value as host-local time.

If the column holds instants, `timestamptz` is the type that says so.

### Microseconds

A Postgres timestamp holds microseconds, and every `default now()` column uses
them. A `Date` holds milliseconds. A value **read through cosmo** keeps the
three digits the `Date` cannot hold, in a private field that no property
enumeration, JSON, `console.log` or deep-equality check sees (`deepStrictEqual`
against a `Date` you built passes), and binds them back wherever it goes, so it
round-trips exactly:

- a filter built from a read value finds its row (`where: { at: row.at }`);
- the keyset idiom `where: { at: { gt: last.at } }, orderBy: { at: 'asc' }`
  walks rows that share a millisecond once each, instead of looping;
- a copy (`create({ data: { at: row.at } })`) stores the microseconds, and a
  `tstzrange` a microsecond wide stays non-empty.

The digits belong to the instant they were read with. A `Date` you construct, or
one you move with `setTime`, binds its own milliseconds, and `new Date(d)` or
`structuredClone(d)` makes a copy without them. A value read from a
`timestamptz` column binds exactly into a `timestamp` one too (its UTC wall
clock). If milliseconds are all a column needs, `timestamp(3)` says so in the
schema.

### `infinity`

`infinity` and `-infinity`, the usual spelling of "open-ended" in a `date`,
`timestamp` or `timestamptz` column, read as JavaScript's latest and earliest
`Date`s, `new Date(8.64e15)` and `new Date(-8.64e15)`, on every read path, in
lists and as range bounds. They sort after and before every other date, and bind
back as `infinity`, so they filter and copy like any value; the strings
`'infinity'` and `'-infinity'` are accepted wherever a date string is. A stored
`+275760-09-13T00:00:00Z`, the one real date at that instant, reads the same.

### Every year JavaScript holds

A `Date` spans about 271,821 BC to 275,760 AD, and cosmo reads and writes all of
it, on every date family, in lists and as range bounds. A BC value reads as its
astronomical year (`0044-03-15 BC` is the year -43, and 1 BC is year 0), and a
`Date` before year 1 writes as `… BC`. Years past 9999 read and write in UTC
like any other. Only an instant outside JavaScript's range (a year past 275760)
reads as an Invalid Date, which a filter or a write refuses by name. A `Date`
Postgres cannot store (before 4713 BC) is the server's refusal.

### Server settings

What a read decodes depends on four server settings: `DateStyle`,
`IntervalStyle`, `bytea_output` and `extra_float_digits`. cosmo pins the first
two on the pools it opens, refuses an instance of yours whose server reports
other values, and `$verify()` reports the last two.
[Deploying against a real server](deployment.md#server-settings) has the table
and the fixes.

## Payloads

`CreatePayload` and `UpdatePayload` are what `create` and `update` take as
`data`. A service signature or a form's submit type carries them directly:

```ts
async function publish(data: CreatePayload<PostModel>) {
  return await client.post.create({ data });
}
async function edit(id: number, patch: UpdatePayload<PostModel>) {
  return await client.post.update({ where: { id }, data: patch });
}
```

What is in `CreatePayload`: every scalar the database needs from you is
required; columns with a default (`Auto`), nullable columns and foreign keys are
optional — a foreign key can also arrive as the relation's `connect`. Columns
cosmo maintains (`UpdatedAt`, `Version`, `DeletedAt`) and computed ones
(`Custom`, `CustomSql`) are not there at all:

```ts
const minimal: CreatePayload<PostModel> = {
  slug: 'typing',
  title: 'Typing application code',
  body: '…',
  Author: { connect: { where: { email: 'ada@example.blog' } } },
};
const rejected: CreatePayload<PostModel> = {
  slug: 'typing',
  title: 'Typing application code',
  body: '…',
  // @ts-expect-error version is cosmo's to write
  version: 1,
};
```

These are compile-time shapes. A request body typed as one is a cast, not a
check — [Validating payloads](validators.md) derives the runtime validator from
the same artifact.

## Filters and query pieces

`Where`, `OrderBy` and `Select` type the pieces a query is assembled from, so a
filter can be built in one place and combined in another:

```ts
const live: Where<PostModel> = { publishedAt: { isNull: false } };
const newestFirst: OrderBy<PostModel> = { publishedAt: 'desc' };
const card = { id: true, slug: true, title: true } satisfies Select<PostModel>;

async function recent(extra: Where<PostModel>) {
  return await client.post.findMany({
    where: { AND: [live, extra] },
    orderBy: newestFirst,
    select: card,
  });
}
```

A piece takes [column references](column-references.md) like an inline `where`
does, checked against the same model:

```ts
const edited: Where<PostModel> = { updatedAt: { gt: { $ref: 'publishedAt' } } };
await client.post.findMany({ where: { AND: [live, edited] } });
```

A whole query object is a `FindManyQuery` (`FindOneQuery`, `CountQuery`,
`CreateQuery`, … for the other verbs). Its second parameter is the client's
`langs` union and its third is whether `lang` is live on the model — `true` when
the model, or one it reaches through relations, is translated:

```ts
function pageOf(n: number): FindManyQuery<PostModel, Lang['langs'], true> {
  return {
    where: live,
    orderBy: newestFirst,
    page: n,
    pageSize: 20,
    lang: 'bn',
  };
}
async function secondPage() {
  const rows = await client.post.findMany(pageOf(2));
  return rows.map((post) => post.title);
}
```

The same rule as for rows applies, and here the compiler enforces it: a piece
typed off the entry interface points its relation filters at the pulled base
interfaces, and the client does not take it.

```ts
const entryWhere: Where<Post> = { publishedAt: { isNull: false } };
async function notAccepted() {
  // @ts-expect-error Where<Post> is the entry view; the client wants Where<PostModel>
  await client.post.findMany({ where: entryWhere });
}
```

## Clients

Three client types cover dependency injection:

- `Client<Models, Lang>` is what `createClient` returns — the models plus
  `$transaction`, `$disconnect`, `$metrics` and `$primary`. Type the app's
  singleton with it.
- `BaseClient<Models, Lang>` is the models alone. It is what a `$transaction`
  callback receives, what `$primary` is, and what a manual transaction client
  extends — so a function typed against it runs unchanged inside or outside a
  transaction, on the primary or a replica. Type the code under test with it
  ([Testing](testing.md) leans on this).
- `TransactionClient<Models, Lang>` is the manual form's handle: a `BaseClient`
  with `$commit`, `$rollback` and `$savepoint`.

```ts
async function slugs(db: BaseClient<Models, Lang>): Promise<string[]> {
  const rows = await db.post.findMany({ select: { slug: true } });
  return rows.map((post) => post.slug);
}

await slugs(client);
await slugs(client.$primary);
await client.$transaction((tx) => slugs(tx));
const manual: TransactionClient<Models, Lang> = await client.$transaction();
await slugs(manual);
await manual.$rollback();

function app(db: Client<Models, Lang>) {
  return db.$transaction((tx) => slugs(tx));
}
function narrow(db: BaseClient<Models, Lang>) {
  // @ts-expect-error a BaseClient has no $transaction: compose transactions at the edge
  return db.$transaction((tx) => slugs(tx));
}
```

The `Lang` parameter is the same object you pass to `createClient`'s generics;
declaring it once as a type alias, as this guide does, keeps the three client
types and the query types in step.

## Generic code

A helper that passes a query piece through to the client does not compile as the
obvious generic:

```ts
function cardsOf<S extends Select<PostModel>>(select: S) {
  // @ts-expect-error S may carry keys Select<PostModel> does not know
  return client.post.findMany({ select });
}
```

The client refuses a key a query's shape does not know, and TypeScript cannot
prove a type parameter carries none: `S extends Select<PostModel>` admits extra
keys. Accepting it would drop that check for every caller. So the check moves to
the helper's own signature, where the literal is written: constrain `Q`, take
`Exact<Q, Shape>`, cast once inside, and return the row the client would have
computed, `FindManyRow<Model, Q>` (`FindOneRow` for a `findOne`):

```ts
type PostQuery = FindManyQuery<PostModel, Lang['langs'], true>;

/** The caller's query, over published posts only. */
function published<Q extends PostQuery>(
  query: Exact<Q, PostQuery>,
): QueryPromise<FindManyRow<PostModel, Q>[]> {
  const wide = query as PostQuery;
  return client.post.findMany({
    ...wide,
    where: { AND: [wide.where ?? {}, { publishedAt: { isNull: false } }] },
  }) as never;
}

const teasers = await published({ select: { slug: true, title: true } });
teasers[0].title; // string — the caller's projection
// @ts-expect-error not selected
teasers[0].body;
// @ts-expect-error an unknown key is refused at the call, nested ones too
await published({ select: { slug: true, titel: true } });
```

The one cast is sound because a row never claims a key the query may leave out
(a conditional pick is optional in the row, see
[projection](querying.md#projection-select-include-omit-_count)).

Two shapes are not supported. An `any` query reads `any` rows — the projection
is unknowable — so it is an escape hatch, not a recipe. And a model chosen by a
generic name, `db[model].findMany(…)` with `model: K extends keyof Models`, is a
union of differently overloaded methods TypeScript cannot call: write one
function per model, or take the model's client as the parameter.

```ts
async function countOf(posts: BaseClient<Models, Lang>['post']) {
  return await posts.count();
}
await countOf(client.post);
await client.$transaction((tx) => countOf(tx.post));
```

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
