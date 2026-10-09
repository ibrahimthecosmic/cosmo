# Typing application code: Rows

Part of [Typing application code](README.md).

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

A `select` (or `include`) held in a variable needs `as const`. Without it,
TypeScript widens `true` to `boolean`, and a field the query may or may not pick
types as optional:

```ts
const pick = { id: true, title: true } as const;
const picked = await client.post.findMany({ select: pick });
const pickedTitle: string = picked[0].title;

const loose = { id: true, title: true }; // { id: boolean; title: boolean }
const unsure = await client.post.findMany({ select: loose });
// @ts-expect-error widened to boolean: title may be absent
const unsureTitle: string = unsure[0].title;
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
[Deploying against a real server](../deployment/server-settings.md#server-settings)
has the table and the fixes.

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
check — [Validating payloads](../validators.md) derives the runtime validator
from the same artifact.
