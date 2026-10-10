# Querying and writing: Pagination

Part of [Querying and writing](README.md).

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
when they are `NOT NULL` and share one direction. A column the `where` pins to
one value leads that index — a post's comments by `createdAt, id` walk
`(post_id, created_at, id)`; without it a page reads past other posts' comments.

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

An API page that answers "is there more?" reads one row past the page: the extra
row says a next page exists, and the page's own last row anchors its token.

```ts
const PAGE = 20;
const feedOrder = { createdAt: 'desc', id: 'desc' } as const;
const feedPick = { id: true, createdAt: true, title: true } as const;

async function feedPage(after: string | null) {
  const rows = after === null
    ? await client.post.findMany({
      orderBy: feedOrder,
      pageSize: PAGE + 1,
      select: feedPick,
    })
    : await client.post.findMany({
      cursor: { after },
      take: PAGE + 1,
      orderBy: feedOrder,
      select: feedPick,
    });
  const items = rows.slice(0, PAGE);
  const last = items[items.length - 1];
  const next = rows.length > PAGE
    ? client.post.cursorOf({ createdAt: last.createdAt, id: last.id })
    : null; // the last page
  return { items, next };
}

const firstPage = await feedPage(null);
if (firstPage.next !== null) await feedPage(firstPage.next);
```

`after` — spelled out or as a token — takes a value for every key of the walk's
order and the primary key — nothing more, nothing less — over the model's own
columns (a relation order anchors on a row). It compiles to the same keyset as a
row cursor, minus the anchor itself; a negative `take` walks back from the
values.

`distinct` (an array of scalar columns, `DISTINCT ON`-style) is available in
both modes.

Add `subscribe: true` and `findMany` stops being an awaitable array: it becomes
a reactive object that re-runs on every relevant write. The contract for _when_
it re-runs, throttling and reconnects is
[live queries](../live-queries/README.md) — the shapes below are what pagination
adds to that surface. Offset mode returns a `PaginatedResult`:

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
[Microseconds](../typing/rows.md#microseconds).
