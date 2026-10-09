# Querying and writing

This is the core query surface: the verbs, `where`, projection, ordering,
pagination, aggregates and nested writes. It stands on its own — if you also
know Prisma, [Coming from Prisma](from-prisma.md) is a faster read that shows
only where a Prisma reflex needs to change. This guide follows the blog
example's `Author`, `Post` and `Comment`; the contracts behind it are
[`specs/query-compilation.md`](../specs/query-compilation.md),
[`specs/mutations.md`](../specs/mutations.md),
[`specs/mutation-payloads.md`](../specs/mutation-payloads.md),
[`specs/pagination.md`](../specs/pagination.md),
[`specs/aggregates.md`](../specs/aggregates.md) and
[`specs/relation-aggregates.md`](../specs/relation-aggregates.md).

Topics owned by their own guide are linked, not repeated:
[live queries](live-queries.md), [transactions](transactions.md),
[raw SQL](raw-sql.md), [column references](column-references.md),
[streaming reads](streaming-reads.md), [soft delete](soft-delete.md) and
[errors](errors.md).

```ts
import process from 'node:process';
import { createClient } from 'cosmo';
import { metadata, type Models } from './cosmo.metadata.ts';
import { custom } from './custom.ts';

const client = createClient<Models, { langs: 'en' | 'bn'; defaultLang: 'en' }>(
  {
    connection: process.env.DATABASE_URL!,
    metadata,
    custom,
    defaultLang: 'en',
  },
);
```

## The client and its verbs

`client.<model>` exposes one method per verb. Every read is lazy: building the
call runs nothing until it is awaited (or adopted by a `$transaction` batch).

| Verb         | Shape                                     | Returns                                        |
| ------------ | ----------------------------------------- | ---------------------------------------------- |
| `findOne`    | `{ where?, orderBy?, … }`                 | `Result \| null`                               |
| `findMany`   | `{ where?, orderBy?, … }`                 | `Result[]` (or a paginated/live surface below) |
| `count`      | `{ where? }`                              | `number`                                       |
| `aggregate`  | `{ _count?, _avg?, _sum?, _min?, _max? }` | one row of the requested aggregates            |
| `groupBy`    | `{ by, having?, … }`                      | one row per group                              |
| `create`     | `{ data }`                                | the created row                                |
| `createMany` | `{ data: [] }`                            | affected-row `number` (or a stream, below)     |
| `update`     | `{ where, data }`                         | the updated row                                |
| `updateMany` | `{ where, data }`                         | affected-row `number` (or a stream)            |
| `upsert`     | `{ where, update, create }`               | the settled row                                |
| `delete`     | `{ where }`                               | the deleted row                                |
| `deleteMany` | `{ where }`                               | affected-row `number` (or a stream)            |

`findOne` is the only point read — there is no `findFirst`/`findUnique` split.
It takes any `where`, not just a unique one:

```ts
const bySlug = await client.post.findOne({ where: { slug: 'hello-cosmo' } });
const newest = await client.post.findOne({
  where: { publishedAt: { isNull: false } },
  orderBy: { publishedAt: 'desc' },
});
bySlug?.title;
newest?.slug;
```

Bulk `updateMany`/`deleteMany` require `where` — touching every row is the
explicit `where: {}`, never an omission:

```ts
const touched: number = await client.comment.updateMany({
  where: { body: { contains: 'spam' } },
  data: { body: '[removed]' },
});
// @ts-expect-error `where` is required on a bulk mutation
client.comment.deleteMany({});
```

The same goes for a value you meant to set and didn't. An `undefined` anywhere
in a filter is refused, naming its path, instead of being dropped: dropping it
would turn the ordinary request-handler shape below into "every comment". Leave
the key out, or write `{}`, when no condition is what you mean. `where` itself
stays optional (`findMany({ where: undefined })` reads everything), and an
`undefined` member of `data` still means "leave this column alone".

```ts
declare const authorId: number | undefined; // from a query string
// cosmo: comment: `where.authorId` is undefined — a filter refuses an
// undefined value instead of dropping the condition, which would match
// every row
await client.comment.deleteMany({ where: { authorId } }).catch(() => {});
// Say which you mean:
if (authorId !== undefined) {
  await client.comment.deleteMany({ where: { authorId } });
}
```

`update`, `delete` and `upsert` address exactly one row: `where` is a
`UniqueWhere` — the full primary key, a `Unique` column, or every column of one
compound unique group, spelled flat and plain (no operators). A `where` that
doesn't identify a unique row is a compile error, and a stale one — a unique the
database has since lost — fails at runtime rather than silently touching more
than one row.

```ts
await client.post.update({
  where: { slug: 'hello-cosmo' },
  data: { tags: ['orm'] },
});
// @ts-expect-error `authorId` is not a unique column
client.post.update({ where: { authorId: 1 }, data: {} });
```

`create` returns the row `Promise<Result>` — not `null` — because it always
succeeds or throws; `update`/`delete`/`upsert` likewise throw `NotFoundError`
when their `where` matches nothing ([errors](errors.md)).

## Filters (`where`)

Every scalar column takes an operator object. The families that matter here:

| Family          | Operators                                                                                                                                                                                                   |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| String          | `eq`, `neq`, `in`, `notIn`, `lt`/`lte`/`gt`/`gte` (collation order), `contains`, `startsWith`, `endsWith`, `iEq`, `iContains`, `iStartsWith`, `iEndsWith`, `like`, `iLike`, `similarTo`, `length`, `isNull` |
| Number / Date   | `eq`, `neq`, `in`, `notIn`, `lt`, `lte`, `gt`, `gte`, `isNull`                                                                                                                                              |
| `ScalarList<T>` | `eq`, `neq`, `lt`/`lte`/`gt`/`gte` (array order), `contains`, `containedBy`, `overlap`, `length`, `isNull`                                                                                                  |
| `Json<Shape>`   | `as` (which shape to read the value as) plus a `where` typed from that shape; see below                                                                                                                     |

`contains`, `startsWith` and `endsWith` — and their case-insensitive forms
`iContains`, `iStartsWith` and `iEndsWith` — match the text you give them: a
`%`, `_` or `\` in it is a character, so request text can go straight in. So
does `iEq`, case-insensitive equality: `email: { iEq: input }` is the login
lookup. `like`, `iLike` and `similarTo` take _patterns_, where `%` and `_` are
wildcards; never hand them request text, or a search for `%` matches every row:

```ts
const term = '100%'; // from a search box
await client.post.findMany({ where: { title: { iContains: term } } });
```

On a column under a nondeterministic collation (an ICU one with `ks-level2`,
say), the `i…` operators and `iLike` are refused before anything runs: Postgres
has no `ILIKE` there. `eq` already compares under the column's collation —
case-insensitively, for a case-insensitive one — and any other comparison is
`$sql` with an explicit `COLLATE`. Postgres 13–17 refuse `LIKE` there too
(`contains`, `startsWith`, `endsWith`, `like`); 18 runs it.

A plain value is always equality shorthand: `{ title: 'x' }` is
`{ title: { eq: 'x' } }`. A null test is the `isNull` operator, not
`null`/`{ not: null }` — Postgres's three-valued logic makes a dedicated
operator safer than overloading a value position:

```ts
await client.post.findMany({ where: { publishedAt: { isNull: false } } });
// @ts-expect-error null is not a filter value — use isNull
client.post.findMany({ where: { publishedAt: null } });
```

`AND`/`OR`/`NOT` combine conditions with SQL's own semantics for the empty case:
`{}` is true, so `OR: []` matches nothing and `NOT: {}` matches nothing.
`AND`/`OR` take one object or an array; `NOT` takes one object.

```ts
await client.post.findMany({
  where: {
    AND: [
      { publishedAt: { isNull: false } },
      {
        OR: [{ tags: { contains: ['postgres'] } }, {
          tags: { overlap: ['sql', 'orm'] },
        }],
      },
    ],
    NOT: { slug: { eq: 'draft-only' } },
  },
});
```

### `bigint` ids

A `bigserial` or `bigint` column reads as a JavaScript `bigint` (`pull` emits
`Numeric<bigint>`), because a `number` cannot hold every int8. Two things
follow: `JSON.stringify` throws on a row holding one, so serialize with a
replacer (`(_, v) => typeof v === 'bigint' ? String(v) : v`), and an id parsed
from a URL is a `BigInt(…)`, not a `Number(…)`. Every guide's schema uses
`serial`, which reads as `number`; [Postgres types](postgres-types.md) has the
full mapping.

### `ScalarList` and `Json`

Lists filter as a set: `contains` is "has every one of these", `overlap` is "has
any of these".

```ts
await client.post.findMany({ where: { tags: { contains: ['postgres'] } } });
```

`Json<Shape>` columns are filtered by first declaring **how to read** the value
(`as`), then a `where` typed from the column's own declared shape — `Post.meta`
is `Json<{ readingMinutes?: number; cover?: string }>`:

```ts
await client.post.findMany({
  where: {
    meta: {
      as: 'object',
      where: { filter: { key: 'readingMinutes', condition: { gte: 3 } } },
    },
  },
});
client.post.findMany({
  where: {
    meta: {
      as: 'object',
      // @ts-expect-error `readingCount` is not a key of the declared shape
      where: { filter: { key: 'readingCount', condition: {} } },
    },
  },
});
```

### Relation filters

A **to-one** relation (`BelongsTo`/`HasOne`) filters by nesting the related
model's own `where` directly — no `is`/`isNot` wrapper:

```ts
await client.post.findMany({
  where: { Author: { email: { endsWith: '@example.blog' } } },
});
```

A **list** relation (`HasMany`) takes `some`/`every`/`none`, each a `where` on
the related model:

```ts
await client.post.findMany({
  where: { Comments: { none: { body: { contains: 'spam' } } } },
});
await client.author.findMany({
  where: { Posts: { every: { publishedAt: { isNull: false } } } }, // nothing unpublished
});
```

`every` holds when the condition is **true** for every related row (and for a
row with none). A related row whose condition is SQL `NULL` —
`{ stars: { eq: 0
} }` on a note whose `stars` is `NULL` — counts against
`every`, as it counts against `some`; so no row is both `every: p` and `none: p`
unless it has no related rows. Prisma reads that `NULL` as satisfying `every`.

Beside those, a list relation takes `_count` — a plain number for "exactly this
many", the number operators otherwise, and an inner `where`/soft-delete flags to
count only some of the related rows — and `_avg`/`_sum`/`_min`/`_max`, which
compare what the related rows **add up to** rather than how many there are:

```ts
// Posts with three or more comments.
await client.post.findMany({ where: { Comments: { _count: { gte: 3 } } } });
// Authors with no posts at all.
await client.author.findMany({ where: { Posts: { _count: 0 } } });

// Posts whose approved comments average 200+ characters long.
await client.post.findMany({
  where: {
    Comments: {
      _avg: { bodyLength: { gte: 200, where: { body: { contains: '!' } } } },
    },
  },
});
// Authors who have not published since the start of the year.
await client.author.findMany({
  where: { Posts: { _max: { publishedAt: { lt: new Date('2026-01-01') } } } },
});
```

An aggregate over zero rows is SQL's `NULL`, which a comparison never matches —
`_max: { publishedAt: { isNull: true } }` finds "never published"; a comparison
meant to include empty relations needs an explicit `OR`. This and comparing a
filter against another column of the row it filters (`$ref`, `$outer`, `$root`)
are [column references](column-references.md)'s territory.

## Projection: `select`, `include`, `omit`, `_count`

`select` picks exactly the columns and relations named; `include` starts from
the default row and adds relations on top; the two are mutually exclusive.
`omit` removes named columns from the default row. Two things are never in a
default read regardless: [custom columns](custom-columns.md) and columns tagged
[`Hidden`](hidden-columns.md) — `Author.avatarUrl` and `Author.passwordHash`
here.

```ts
const bySelect = await client.post.findOne({
  where: { id: 1 },
  select: { title: true, Author: { select: { name: true } } },
});
bySelect?.title;
// @ts-expect-error select is exclusive with include
client.post.findOne({ select: { title: true }, include: { Author: true } });

const byOmit = await client.author.findMany({ omit: { createdAt: true } });
byOmit[0].email; // everything else stays
```

A pick can be conditional. `false` leaves the key out, and a key whose value is
a `boolean` — or that a conditional spread may leave out — is optional in the
row, so the compiler asks for the check the runtime needs:

```ts
declare const withBody: boolean;
const picked = await client.post.findMany({
  select: { title: true, body: withBody },
});
picked[0].title; // string
// @ts-expect-error `body` is there only when `withBody` was true
picked[0].body.length;
picked[0].body?.length; // number | undefined

const spread = await client.post.findMany({
  include: { ...(withBody ? { Author: true } : {}) },
});
spread[0].Author?.name; // the relation is optional too
```

The same holds for `include` and `omit`, and for a wide `Select<Model>` a helper
takes as a parameter: every key it may name is optional in the row.

`_count` is a pseudo-field beside the real columns, counting a model's list
relations — `true` for every one, or
`{ select: { <relation>: true | { where } } }` per relation:

```ts
const withCounts = await client.author.findOne({
  where: { id: 1 },
  include: {
    _count: {
      select: { Posts: { where: { publishedAt: { isNull: false } } } },
    },
  },
});
withCounts?._count.Posts; // number
```

`_avg`/`_sum`/`_min`/`_max` project the same aggregates `where` can filter by,
read back as values — one block per aggregate,
`{ select: { <relation>: { <column>: true | { where } } } }`:

```ts
const withAgg = await client.author.findMany({
  include: {
    _max: { select: { Posts: { publishedAt: true } } },
    _avg: {
      select: {
        Comments: { bodyLength: { where: { body: { contains: '!' } } } },
      },
    },
  },
});
const latest: Date | null = withAgg[0]._max.Posts.publishedAt;
const average: number | null = withAgg[0]._avg.Comments.bodyLength;
// @ts-expect-error no `true` shorthand — an average needs a column
client.author.findMany({ include: { _avg: true } });
```

Every aggregate value is nullable: a relation with no matching rows aggregates
to `null` (`_sum` included — that is Postgres's answer, not `0`).

## `orderBy`

`orderBy` is one object; key order is sort order — there is no array form.
Sorting through a to-one relation nests the same way filtering does; a list
relation sorts by `_count` or one of the four aggregate blocks. A nullable
column, a to-one hop with no row and an empty relation's aggregate are `NULL`,
which Postgres's `desc` puts **first** by default — `nulls: 'last'` is usually
what you want there. On a `NOT NULL` column the clause would change nothing, so
cosmo leaves it out of the statement: Postgres matches an index on the NULLS
placement too, and `desc nulls last` over a `NOT NULL` column would sort the
table where `desc` reads the index.

```ts
await client.post.findMany({
  orderBy: {
    publishedAt: { dir: 'desc', nulls: 'last' },
    Author: { name: 'asc' },
  },
});
await client.author.findMany({ orderBy: { Posts: { _count: 'desc' } } });
await client.author.findMany({
  orderBy: { Posts: { _max: { publishedAt: { dir: 'desc', nulls: 'last' } } } },
});
```

## Pagination

`findMany` paginates two ways, and the two are mutually exclusive at the type
level.

**Offset** is `page`/`pageSize` (1-based). It is the default shape and works on
every read, including nested ones:

```ts
const second = await client.post.findMany({
  page: 2,
  pageSize: 20,
  orderBy: { id: 'asc' },
});
```

A start that is not a page boundary — `?offset=37&limit=5`, infinite scroll by
count — is `offset` with `pageSize` as the limit. It takes the place of `page`,
never sits beside it, and works inside an include too. On a live query `next()`
/ `prev()` move the offset by `pageSize`:

```ts
const window = await client.post.findMany({
  offset: 37,
  pageSize: 5,
  orderBy: { id: 'asc' },
});
// @ts-expect-error `offset` and `page` are alternatives
client.post.findMany({ offset: 37, page: 2, pageSize: 5 });
```

**Cursor** anchors on a row's primary key and walks forward or backward from it
with `take` (signed — negative walks backward) and optional `skip`. `orderBy` is
required — there is no stable cursor without a stable order:

```ts
const after = await client.post.findMany({
  cursor: { id: 42 },
  take: 20,
  skip: 1, // exclude the cursor row itself; the cursor is inclusive by default
  orderBy: { id: 'asc' },
});
// @ts-expect-error `take` needs a `cursor`
client.post.findMany({ take: 20 });
// @ts-expect-error cursor mode needs `orderBy` — no stable order, no stable cursor
client.post.findMany({ cursor: { id: 42 }, take: 20 });
// @ts-expect-error mixing offset and cursor fields
client.post.findMany({
  cursor: { id: 42 },
  take: 20,
  page: 1,
  orderBy: { id: 'asc' },
});
```

The walk orders by your keys and then by the primary key, in the direction of
your last key: `orderBy: { createdAt: 'desc' }` walks `createdAt desc, id desc`,
so rows that tie on `createdAt` neither repeat nor vanish between pages. A first
page read without a cursor orders by exactly what it spells, so spell the same
order there:

```ts
const first = await client.post.findMany({
  orderBy: { createdAt: 'desc', id: 'desc' },
  pageSize: 20,
});
const next = await client.post.findMany({
  cursor: { id: first[first.length - 1].id },
  take: 20,
  skip: 1,
  orderBy: { createdAt: 'desc' }, // the walk appends `id: 'desc'` itself
});
```

So a handler whose cursor may be absent makes those two calls, not one call with
`cursor: undefined` (or a cursor spread in only when there is one): `take`
belongs to the cursor mode, and the compiler refuses it there.

```ts
declare const lastSeen: number | undefined; // from the request
const pageAfter = lastSeen === undefined
  ? await client.post.findMany({ orderBy: { id: 'asc' }, pageSize: 20 })
  : await client.post.findMany({
    cursor: { id: lastSeen },
    take: 20,
    skip: 1,
    orderBy: { id: 'asc' },
  });
client.post.findMany({
  orderBy: { id: 'asc' },
  // @ts-expect-error take needs a cursor; offset pages are page / pageSize
  take: 20,
  cursor: lastSeen === undefined ? undefined : { id: lastSeen },
});
```

A cursor page costs the same at any depth when an index covers the walk's order
(`(created_at, id)` here): the keyset is a row comparison on the order's columns
when they are `NOT NULL` and share one direction.

A row cursor reads its anchor's order values from the row, so the row has to
exist: when the end row of a page is hard-deleted before the next request, the
next page is empty and the walk ends early. An API that hands out a token
anchors on **values** instead — the order's keys and the primary key, as the
last row held them — and the page starts strictly after them, whether or not
that row is still there. `cursorOf` turns those values into the token: one
string, safe in a URL, that keeps every value exactly through JSON:

```ts
const listed = await client.post.findMany({
  orderBy: { createdAt: 'desc', id: 'desc' },
  pageSize: 20,
  select: { id: true, createdAt: true, title: true },
});
const end = listed[listed.length - 1];
// Hand `token` to the client; it sends it back for the following page.
const token = client.post.cursorOf({ createdAt: end.createdAt, id: end.id });
const following = await client.post.findMany({
  cursor: { after: token },
  take: 20, // exclusive already: no `skip`
  orderBy: { createdAt: 'desc' },
  select: { id: true, createdAt: true, title: true },
});
```

Hand out the token, not the values. A `default now()` timestamp holds
microseconds a `Date` cannot; cosmo keeps them on the `Date` it reads, but
`JSON.stringify` drops them, and values that crossed JSON on their own anchor
before every row of their millisecond — a walk over rows written in one
millisecond then returns the same page forever. The token carries the
microseconds (and bigints, `NaN` and the infinities), names its model, and is
refused when it was cut, altered or made for another model. It is not a secret:
anyone can read the values in it, and a forged one only moves where the walk
starts — the query's `where` and scope still apply.

`after` — spelled out or as a token — takes a value for every key of the walk's
order and the primary key — nothing more, nothing less — over the model's own
columns (a relation order anchors on a row). It compiles to the same keyset as a
row cursor, minus the anchor itself; a negative `take` walks back from the
values.

`distinct` (an array of scalar columns, `DISTINCT ON`-style) is available in
both modes.

Add `subscribe: true` and `findMany` stops being an awaitable array: it becomes
a reactive object that re-runs on every relevant write. The contract for _when_
it re-runs, throttling and reconnects is [live queries](live-queries.md) — the
shapes below are what pagination adds to that surface. Offset mode returns a
`PaginatedResult`:

```ts
const page = client.post.findMany({
  where: { tags: { overlap: ['postgres'] } },
  orderBy: { createdAt: 'desc' },
  pageSize: 20,
  subscribe: true,
});
page.on('data', ({ data, count }) => {/* … */});
// A stream the server refuses (no publication, `wal_level`) arrives here.
page.on('error', (error) => console.error(error.message));
page.pages; // total pages, from `count`
page.hasNext;
page.next(); // also: prev(), first(), last(), jump(n)
page.destroy();
```

The total is a `count(*)` over the query's `where`, and a refresh that an insert
or a delete caused re-counts — around 100 ms a refresh over a million rows. A
feed that needs no page count opts out with `count: false`: no refresh counts,
`data` carries no `count`, and `count`, `pages` and `last()` are typed away.
`hasNext` still works, from one row read past the page:

```ts
const uncountedFeed = client.post.findMany({
  orderBy: { createdAt: 'desc' },
  pageSize: 20,
  subscribe: { count: false },
});
uncountedFeed.on('data', ({ data }) => {/* … */});
uncountedFeed.hasNext;
uncountedFeed.next();
// @ts-expect-error no total, so no last page
uncountedFeed.last();
uncountedFeed.destroy();
```

Cursor mode returns a `CursorPaginatedResult` instead — no `count`/`pages`
(avoiding a total count is half the point of a cursor), `next()`/`prev()` are
sugar for re-anchoring at the window's edge:

```ts
const feed = client.post.findMany({
  cursor: { id: 42 },
  take: 20,
  orderBy: { id: 'asc' },
  subscribe: true,
});
feed.hasNext;
feed.endCursor; // UniqueWhere<Post> | null — null on an empty page
feed.next(); // re-anchors at endCursor
feed.destroy();
```

`groupBy` paginates the offset way too (`page`/`pageSize`, plain or
`subscribe: true`) — groups have no row identity, so there is no cursor form for
it.

**Keyset by hand** (`where: { createdAt: { gt: last.createdAt } }` ordered by
the same column) works over microsecond timestamps as long as `last` came from a
read: the value binds back with the microseconds the `Date` cannot hold. See
[Microseconds](typing.md#microseconds).

## Aggregates and `groupBy`

`aggregate()` takes `_count`/`_avg`/`_sum`/`_min`/`_max` field pickers and
returns one row. An empty table nulls every aggregate except `_count`:

```ts
const totals = await client.post.aggregate({
  _count: true,
  _avg: { version: true },
  _max: { publishedAt: true },
});
totals._avg.version; // number | null — null over an empty table
totals._max.publishedAt; // Date | null
// @ts-expect-error `_avg` needs a numeric column
client.post.aggregate({ _avg: { title: true } });
```

`groupBy` reuses the same field pickers plus `by` (non-empty) and `having`. A
group is never empty, so its aggregate results are non-null (unless the column
itself is nullable):

```ts
const perAuthor = await client.post.groupBy({
  by: ['authorId'],
  _count: true,
  _max: { publishedAt: true },
  having: {
    _count: { _all: { gt: 5 } },
    _max: { publishedAt: { gt: new Date('2026-01-01') } },
  },
  orderBy: { _count: { authorId: 'desc' } },
  page: 1,
  pageSize: 10,
});
for (const group of perAuthor) {
  group._max.publishedAt; // Date — a group always has rows
}
```

`having` only accepts aggregate blocks and plain conditions on the columns
listed in `by` — the SQL rule, enforced at compile time:

```ts
// @ts-expect-error `title` is not a `by` column
client.post.groupBy({ by: ['authorId'], having: { title: { contains: 'x' } } });
```

## Nested writes

A relation's payload nests inside `data` (`create`) or `update`/`upsert`'s
`update`/`create` halves. The verbs available depend on the relation kind:

| Verb                 | On                                                                                            | Does                                              |
| -------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `create`             | any relation                                                                                  | insert a new related row                          |
| `connect`            | any relation                                                                                  | `{ where: UniqueWhere }` — attach an existing row |
| `connect` + `create` | any relation                                                                                  | connect-or-create: `{ where, create }`            |
| `set`                | `HasMany`                                                                                     | replace the whole membership list                 |
| `disconnect`         | `HasMany` (a `where` filter, not a selector)                                                  | detach matching rows                              |
| `update`             | `HasMany` (`{ where, data }`) / `HasOne` (`{ update }`); a `BelongsTo` takes the bare payload | update matching related row(s)                    |
| `delete`             | `HasMany`                                                                                     | delete matching related rows                      |

```ts
const author = await client.author.create({
  data: {
    email: 'grace@example.blog',
    name: 'Grace',
    Posts: {
      create: {
        data: [{
          slug: 'from-scratch',
          title: 'From Scratch',
          body: '…',
          tags: [],
        }],
      },
    },
  },
  include: { Posts: { select: { id: true } } },
});

await client.comment.create({
  data: {
    body: 'Welcome!',
    Post: { connect: { where: { slug: 'from-scratch' } } },
    // connect-or-create: attach an existing author, or make one on the spot.
    Author: {
      connect: {
        where: { email: 'guest@example.blog' },
        create: { email: 'guest@example.blog', name: 'Guest' },
      },
    },
  },
});

await client.author.update({
  where: { id: author.id },
  data: {
    // A `HasMany` update filters the related rows: `{ where, data }`.
    Posts: {
      update: { where: { slug: 'from-scratch' }, data: { tags: ['intro'] } },
      delete: { slug: { eq: 'orphaned-draft' } },
    },
  },
});

await client.post.update({
  where: { slug: 'from-scratch' },
  // A `BelongsTo`/`HasOne` update takes the bare payload in the relation's
  // place: no `update` key.
  data: { Author: { name: 'Grace H.' } },
});
```

### The payload per relation kind

`create` and `connect` take a different shape on each kind of relation — a
to-one relation takes one row, a to-many a list, and a through relation wraps
each row with the join row beside it:

| Relation         | `create`                                                         | `connect`                                                | updating the related row               |
| ---------------- | ---------------------------------------------------------------- | -------------------------------------------------------- | -------------------------------------- |
| `BelongsTo`      | the row: `{ create: { email, name } }`                           | `{ where, create? }` — one selector, one row             | `Author: { name }`, bare               |
| `HasOne`         | the row, as `BelongsTo`                                          | `{ where, create? }`                                     | `{ update: { … } }`                    |
| `HasMany`        | `{ data: [rows], skipDuplicates? }`                              | `{ where: [selectors], create?: [rows] }`                | `{ where, data }`, a filter            |
| `HasManyThrough` | `{ data: [{ relation: row, join?: joinRow }], skipDuplicates? }` | `{ where: [selectors], create?: [{ relation, join? }] }` | `{ where, data: { relation, join? } }` |
| `HasOneThrough`  | `{ relation: row, join? }`                                       | `{ where, create?: { relation, join? } }`                | `{ update: { … } }`                    |

A to-one `create` wrapped like a to-many one —
`Author: { create: { data: {…} } }` — names the stray key in its error
(`unknown query key: data`). A through relation writes the far row and the join
row in one go; `join` carries the join table's own columns (a role, a position)
and may be left out when it has none:

```ts
await client.comment.create({
  data: {
    body: 'First!',
    Post: { connect: { where: { slug: 'from-scratch' } } },
    // A to-one create is the row itself.
    Author: { create: { email: 'new@example.blog', name: 'New' } },
  },
});
```

<!-- docs-check: skip -->

```ts
// A many-to-many through `task_labels` (not in the example schema).
await client.task.create({
  data: {
    title: 'Ship it',
    Labels: {
      create: {
        data: [{ relation: { name: 'urgent' }, join: { pinned: true } }],
      },
      connect: { where: [{ name: 'backend' }] },
    },
  },
});
```

Foreign keys are optional on `create`: pass the raw column (`authorId: 1`) or
wire the row through `connect` — whichever reads better at the call site. One or
the other, on every verb: `authorId` beside `Author` in one payload is refused,
on `create` and on `update` / `upsert` alike, whether `Author` holds a `connect`
or the parent's own fields (whose row the column would decide).

The whole payload is one statement, so it commits whole or not at all, inside a
`$transaction` or not: a `connect` that matches nothing throws `NotFoundError`
and nothing else in the call is kept. The same holds for a to-one `update` (a
`HasOne`, or a `BelongsTo`'s bare payload) with no related row to update — it
throws rather than doing nothing. A `HasMany` `update: { where, data }` is a
filter, and matching no rows is fine.

Filter ops — `disconnect`, `update`, `delete`, and `set`'s detach — see the rows
as they were before the call, so a row created in the same payload is out of
their reach. And one statement can apply only one change to a row: two ops that
reach the same row (a `delete` and an `update` of one post, an `update` and a
`disconnect`) throw a `CosmoError` naming both, and nothing is written. Split
the call, in a `$transaction` if the two must commit together. On a
many-to-many, linking a row (`set` keeping it, `connect`) beside unlinking or
deleting it is such a pair too, while one list naming a row twice (tags picked
twice, `{ id }` and `{ slug }` of one post) links it once.

Nothing nested under a half of the payload that does not run is written: an
`upsert`'s other branch, a connect-or-create's `create` when the row was found,
a row `skipDuplicates` skipped. A `skipDuplicates` row cannot `create` its
`BelongsTo` parent, which is inserted before the row and would stay when the row
is skipped; `connect: { where, create }` says "find the parent or create it",
either way.

**What a write returns is the database after it, foreign-key actions included.**
A delete that a key cascades from (`on delete cascade`, `set null`,
`set default`), or an update of a key an `on update` action follows, changes
rows the database's own way, at the end of the statement. cosmo then reads the
returned rows again, in a second statement inside the same transaction, so
`author.update({ data: { Posts: { delete: {} } }, include: { Comments: true } })`
no longer lists the comments the cascade removed with the posts. A deleted row
is returned as it was, and its relations as they are now. Writes that set off no
action stay one statement. `pull` reads the actions from the database, so re-run
`cosmo pull` and `cosmo generate` after upgrading from 0.16. A trigger that
writes other rows is not seen: query them after the write.

### Atomic update ops

Numeric columns take a plain replacement or an ops object
(`increment`/`decrement`/`multiply`/`divide`) so the database does the
arithmetic — no read-modify-write race:

<!-- docs-check: no-run -->

```ts
import type { Client, Decimal, ModelEntry, Numeric, PKey } from 'cosmo';

interface Product {
  id: PKey<Numeric<number>>;
  stock: Numeric<number>;
  price: Decimal;
}
declare const shop: Client<{ product: ModelEntry<Product> }>;

await shop.product.update({
  where: { id: 1 },
  data: { stock: { decrement: 1 } },
});
// Decimal columns take decimal-string operands, like their values.
await shop.product.update({
  where: { id: 1 },
  data: { price: { increment: '5.00' } },
});
```

`ScalarList` columns get `push`/`remove`/`set` instead of read-modify-write;
`remove` drops every occurrence and applies before `push` when both are given:

```ts
await client.post.update({
  where: { slug: 'hello-cosmo' },
  data: { tags: { remove: 'draft', push: ['published', 'orm'] } },
});
```

`Json<Shape>` columns get `{ patch: [...] }`: an ordered list of typed
`{ path, value }` pairs, applied as chained `jsonb_set` calls — the path is
computed from the column's own declared shape, so only real paths compile:

```ts
await client.post.update({
  where: { id: 1 },
  data: { meta: { patch: [{ path: '.readingMinutes', value: 4 }] } },
});
client.post.update({
  where: { id: 1 },
  // @ts-expect-error the shape is closed — no such key to patch
  data: { meta: { patch: [{ path: '.subtitle', value: 'x' }] } },
});
// Plain assignment is still whole-shape replacement — patch is the partial spelling.
await client.post.update({
  where: { id: 1 },
  data: { meta: { cover: 'x.png' } },
});
```

### The database clock

A date or timestamp column takes the server's clock instead of a value:
`{ now: true }`, or `{ now: { plus } }` offset by a number of milliseconds
(negative for the past). It works in a create or an update, `createMany` and the
bulk verbs included, and writes the same clock cosmo's own `UpdatedAt` stamps
do: `now()`, or its UTC wall clock or day for a naive `timestamp` or a `date`.
Use it wherever a stamp is later compared with the database's clock, since a
host's `new Date()` and the server's `now()` drift apart:

```ts
await client.post.update({
  where: { id: 1 },
  data: { publishedAt: { now: true } },
});
// Scheduled a minute ahead.
await client.post.update({
  where: { id: 2 },
  data: { publishedAt: { now: { plus: 60_000 } } },
});
client.post.update({
  where: { id: 1 },
  // @ts-expect-error the offset is milliseconds, a number
  data: { publishedAt: { now: { plus: '1 minute' } } },
});
```

A validator refuses it: the clock is the server code's choice, not a request
body's ([Validating payloads](validators.md)).

## Row-returning bulk writes

`createManyAndReturn`/`updateManyAndReturn` don't exist as such — `stream: true`
on any bulk verb switches its return from `Promise<number>` to a
`MutationStream<Result>` emitter, unlocking `select`/`include` on it. The whole
stream is one transaction; by default any row's failure rolls it back, and
`continueOnError: true` commits the survivors instead. Await the stream for its
rows, iterate it with `for await`, or listen to its events; await or iterate it
before its first event (in the same tick you create it) — nothing is held until
you do, so a stream read through its events alone keeps no rows.

Inside a `$transaction` a stream runs on the transaction's connection, in a
savepoint: a failure undoes the stream and the transaction goes on, and its rows
commit when the transaction does — so `finish` reports `committed: false` there.
Await or drain it before the transaction's next statement.

A stream writes 1,000 rows per statement and reads them back through your
projection, in order: the input's for `createMany` (10,000 rows: about 0.5 s),
the pick's for `updateMany`, `deleteMany` and `restore` — one statement to pick
and lock the rows, then one per slice (10,000 rows: about 0.7 s; a 10-row claim
is two statements). A slice whose rows it cannot pair with its input — a
`skipDuplicates` row skipped, a trigger that suppressed one, a picked row this
stream already removed — or that fails runs again row by row, so every `error`
still carries its row's index. A slice is one statement, so it behaves as the
counting form does over the same rows: a trigger one row fires that removes
another row of the slice runs after both were written. `continueOnError` streams
run one statement per row in a savepoint each (about 0.8 ms a row here). Stream
rows when you need them back; count them otherwise.

```ts
const stream = client.comment.createMany({
  data: [{ body: 'first', postId: 1, authorId: 1 }, {
    body: 'second',
    postId: 1,
    authorId: 1,
  }],
  stream: true,
  select: { id: true },
});
stream.on('data', (row, index) => console.log(index, row.id));
stream.on('error', (error, index) => console.error(index, error));
stream.on('finish', (count, committed) => console.log(count, committed));

// The same stream is a promise of its rows — `insert … returning` — and an
// async iterable of them: resolved on a committed finish (with
// `continueOnError`, the survivors), rejected with the first error otherwise.
const created = await client.comment.createMany({
  data: [{ body: 'third', postId: 1, authorId: 1 }],
  stream: true,
  select: { id: true },
});
console.log(created[0].id);
for await (
  const row of client.comment.updateMany({
    where: { postId: 1 },
    data: { body: 'edited' },
    stream: true,
    select: { id: true },
  })
) console.log(row.id);

// @ts-expect-error a projection on a count is a dead knob — needs `stream: true`
client.comment.createMany({ data: [], select: { id: true } });
```

For [streaming reads](streaming-reads.md), `findMany({ stream: true })` is the
unrelated read-side form: an async iterable over a server-side cursor, not an
emitter.

## Bulk upsert

A sync by natural key is one `createMany` with `onConflict`: `target` names the
primary key or a unique group, exactly, and `update` the columns a row that is
already there takes from the incoming one — `'all'` for every column the rows
set beyond the target. The count is the rows inserted plus the rows updated.
`UpdatedAt` and `Version` advance on the updated rows; a soft-deleted row that
holds the key is left alone and not counted. It is one batch statement: rows
with a nested write are refused, and so are `stream` and `skipDuplicates` (the
other answer to a conflict). Two rows of one call with the same key are a
`DatabaseError` — Postgres writes a row once per statement.

```ts
const synced: number = await client.author.createMany({
  data: [
    { email: 'ada@example.com', name: 'Ada Lovelace' },
    { email: 'new@example.com', name: 'Newcomer' },
  ],
  onConflict: { target: 'email', update: ['name'] },
});
client.author.createMany({
  data: [],
  // @ts-expect-error the target is a primary key or a unique column
  onConflict: { target: 'name', update: 'all' },
});
```

A translated model's rows each write a shadow row too, so a bulk upsert refuses
them; `upsert` per row is the form there.

## Batching point reads (N+1)

Every `findOne` is its own statement — Prisma's implicit batching of same-tick
`findUnique` calls has no counterpart. A resolver that loads each post's author
(a GraphQL field, a component per row) issues one statement per post. The batch
is a `findMany` over the keys, with the rows put back in the keys' order, `null`
where a key found nothing:

```ts
async function authorsById(ids: readonly number[]) {
  const rows = await client.author.findMany({
    where: { id: { in: [...ids] } },
  });
  const byId = new Map(rows.map((row) => [row.id, row]));
  return ids.map((id) => byId.get(id) ?? null);
}
```

[DataLoader](https://github.com/graphql/dataloader) turns the calls of one tick
into one such batch, with a per-request cache you can see — make one loader per
request:

<!-- docs-check: skip -->

```ts
import DataLoader from 'dataloader';

const authors = new DataLoader(authorsById);
const [ada, grace] = await Promise.all([authors.load(1), authors.load(2)]);
```

## Beyond the typed builder

The builder types one model's rows, their relations and their aggregates. Some
questions are not that shape: window functions over a result (`rank`,
`row_number`, `ntile`), `UNION`, `ROLLUP` and `GROUPING SETS`, recursive CTEs,
arithmetic over aggregates (`sum(a) / sum(b)`). For those, `client.$execute` is
the driver's tag, with the row type you give it:

```ts
type AuthorRank = { name: string; comments: string; rank: string };
const ranked = await client.$execute<AuthorRank[]>`
  select a.name, count(c.id) as comments,
         rank() over (order by count(c.id) desc) as rank
  from authors a left join comments c on c.author_id = a.id
  group by a.id, a.name
  order by rank`;
ranked[0]?.rank; // a bigint, as the driver's text
```

The type is a promise you make, not one the compiler checks, and the values are
the driver's, not cosmo's: a `bigint` or `numeric` arrives as a string, a naive
`timestamp` as host-local time ([Naive timestamps](typing.md#naive-timestamps)),
and nothing is translated, soft-delete-filtered or tenant-scoped. `.values()`
gives the rows as arrays. When the result _is_ one model's rows — a recursive
walk that ends in post ids, say — [`$raw`](raw-sql.md) keeps the typed row and
the decode.

```ts
await client.$disconnect();
```
