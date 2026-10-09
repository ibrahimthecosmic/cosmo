# Cursor-based pagination

Status: **implemented** — `src/types/query.ts`, `src/types/inputs.ts`,
`src/types/results.ts`, `src/types/client.ts`.

## Overview

The ORM paginates two ways: offset (`page`/`pageSize` on `FindManyQuery`, or an
arbitrary `offset` with `pageSize` as the limit — B254 — backed by the reactive
`PaginatedResult` — `pages`, `count`, `jump`/`next`/`prev`/`first`/`last`), and
**Prisma-style cursor pagination**, anchoring at a known row via its primary key
and walking forward/backward from it. Offset degrades on large or fast-moving
tables (deep `OFFSET` scans, rows shifting between pages); cursor mode avoids
both. Reference semantics are Prisma's `cursor`/`take`/`skip`. A third way to
walk a large result — unbounded and forward-only, without holding it — is
`findMany({ stream })` (`streaming-reads.md`); it excludes both pagination
modes.

## Goals

- `findMany` accepts `cursor` + `take` (+ optional `skip`) as an alternative to
  `page`/`pageSize`, with Prisma's semantics.
- Cursor mode and offset mode are **mutually exclusive at the type level**.
- Cursor mode returns a dedicated `CursorPaginatedResult`; offset
  `PaginatedResult` is unchanged.
- `orderBy` is **required** in cursor mode (stricter than Prisma).
- `Where<Model, true>` requires the full PK — no `{}`-is-unique hole.

## Non-goals

- No cursor on `aggregate`/`groupBy`/relation includes — cursors need row
  identity; groups don't. Those stay offset-only.
- No standalone `take`/`skip` offset mode: `take`/`skip` only valid alongside
  `cursor`. An offset page is `page`/`pageSize`, or `offset`/`pageSize` for a
  start that is not a page boundary (B254, below).
- No opaque/encoded cursor strings (GraphQL-Relay style) — the cursor is the
  plain PK object.

## Approach

### Query shape (`query.ts`)

`FindManyQuery` is a union of two branches sharing the common fields
(`select`/`omit`/`include`/`lang`/`where`/`distinct`/`subscribe`). Each branch
`never`-blocks the other's discriminating fields — the same trick `CreateQuery`
uses for `skipDuplicates` — so mixing modes fails even under generic-constraint
checking, where excess-property freshness is skipped. `OffsetFindManyQuery` is
`FindOneQuery` plus `page`/`pageSize`/`distinct`, with `cursor`/`take`/`skip`
tombstoned to `never`; `CursorFindManyQuery` is the mirror image:

```ts
export type CursorFindManyQuery<Model> = QueryCommon<Model> & {
  where?: Where<Model>;
  orderBy: OrderBy<Model>; // required: no stable order ⇒ no stable cursor
  subscribe?: true;
  distinct?: ScalarKey<Model>[];
  cursor: UniqueWhere<Model>;
  take: number; // signed: negative walks backward from the cursor
  skip?: number;
  page?: never;
  pageSize?: never;
};

export type FindManyQuery<Model> =
  | OffsetFindManyQuery<Model>
  | CursorFindManyQuery<Model>;
```

### The cursor itself (`inputs.ts`)

A deliberately **minimal** shape rather than Prisma's filter-hybrid
`WhereUniqueInput`: the cursor is exactly the primary key, required and
plain-valued. Extra conditions belong in `where`.

```ts
export type UniqueWhere<Model> =
  & UnwrapModel<PKeyPart<Model>>
  & { [Key in Exclude<keyof Model, PKeyKey<Model>>]?: never };
```

- All PK columns required (composite PKs require every column); values plain
  (`{ id: 42 }`), not operator objects. Non-PK keys are `never`-blocked — a bare
  `UnwrapModel<PKeyPart<Model>>` lets extra fields through the client's generic
  inference, which skips excess-property freshness (the `skipDuplicates?: never`
  caveat).
- `Where<Model, true>` is `UniqueWhere<Model>`, closing the old
  `WhereCondition<PKeyPart<Model>>` hole (`{}`, all PK fields optional).

No unique-column tag beyond `PKeyTag` here — "unique" means "primary key".
`UniqueWhere` is the single widening point; specs/unique.md widens it to cover
`Unique` columns and compound uniques with no change to this query surface.

### Value cursors (B275, decided 2026-10-05)

`cursor: { after: { … } }` anchors on values rather than on a row (Kysely's
`(created_at, id) < ($1, $2)`): an API's keyset token survives the row behind it
being deleted, where a row cursor's walk ends ("Cursor row gone" below). The
type is `ValueCursor<Model>` (`inputs.ts`): the primary key required, any other
scalar column optional, each typed as the column. The runtime checks the rest:

- exactly one value per key of the walk's order — the caller's keys, then the
  primary key columns `totalOrder` appends — and nothing else;
- every key a plain own column (`'asc'`, `'desc'` or `{ dir, nulls }`): a
  relation order, a relation aggregate or a Custom column has no value the
  caller could hold, and is refused, naming the row cursor;
- `null` only where the column is nullable; no `skip` (there is no anchor row to
  step past).

It compiles to `buildKeyset`'s form with the values as typed parameters
(`(<param>)::<column type>`, the filter cast) and **exclusive**: the row
comparison is strict (`>` / `<`) and the "equal on every key" branch is left
out. A negative `take` flips the walk as for a row cursor, so it reads the rows
before the values. A live cursor surface opens on values too; its `next()` /
`prev()` anchor on `endCursor` / `startCursor`, which are rows the live result
holds. A token for a stateless API is built from the page's last row (its order
keys selected) with `cursorOf` ("Cursor tokens" below), not from `endCursor`,
which only the live surface has.

### Cursor tokens (B424, decided 2026-10-09)

A value cursor an API hands out crosses JSON, and a `Date` there keeps
milliseconds only: the microseconds a `default now()` column holds — which cosmo
keeps on the `Date` it reads (B146) — are dropped, so `after.createdAt` lands
before every row of its millisecond and a walk over rows written in one
millisecond returns the same page forever. `client.<model>.cursorOf(values)`
returns the anchor as one opaque string (`CursorToken`, a plain `string`), and
`cursor: { after }` takes that string wherever it takes the values, a live
surface's `patch` included.

- **Values.** The same object `after` takes (`CursorValues<Model>`), each value
  kept exactly: a `Date`'s instant and the microseconds it was read with, a
  bigint's digits, `NaN` and the infinities, text, booleans, `null`. A value no
  cursor key can hold (an object, bytes, an invalid `Date`) and a key that is
  not a column are refused at minting; which keys the walk needs is checked
  where the token is used, exactly as for values spelled out.
- **Format.** `c1.` and base64url over JSON `[model, [[key, value]…]]`, a
  non-JSON value as a one-key tag (`{ d, u }`, `{ b }`, `{ f }`). Safe in a URL
  unescaped. The prefix versions it: a token one 1.x release made is read by
  every later 1.x (docs/compatibility.md "Between processes").
- **Refusals** (`invalid-query`): a string cosmo did not make, or cut or altered
  (any part fails to decode), and a token made by another model's `cursorOf`.
- **Not a secret.** The values are readable, and a caller could spell them in
  `after` directly. A forged token moves where the walk starts and nothing else:
  its values bind as typed parameters, and the query's `where`, tenant scope and
  soft-delete visibility apply as to any cursor.
- **Where it decodes.** At `findMany`'s intake and in `patch`, before the
  statement cache reads the query, so the values bind along `cursor.after.<key>`
  like spelled-out ones and share their cache entries.

### Result surface (`results.ts`, `client.ts`)

`findMany` picks its return type from the query: a query with `cursor` yields
`CursorPaginatedResult`, otherwise the existing `PaginatedResult`.

```ts
export interface CursorPaginatedResult<Model, Query, Result>
  extends Subscription<Query, { data: Result[] }> {
  readonly hasNext: boolean;
  readonly hasPrev: boolean;
  readonly startCursor: UniqueWhere<Model> | null; // PK of first row, null when empty
  readonly endCursor: UniqueWhere<Model> | null; // PK of last row

  next(): void; // re-query anchored at endCursor
  prev(): void; // re-query anchored at startCursor, walking backward
}
```

Deliberately **no `count`/`pages`/`jump()`/`first()`/`last()`** — cursor
pagination exists to avoid total counts and random access on large or moving
data; callers needing a total call `model.count()`. Subscription payload is
`{ data: Result[] }`, not `{ data, count }`. `patch()` (inherited) still allows
changing `where`/`orderBy`/`cursor`/`take`/`skip`; `next()`/`prev()` are sugar
over patching the cursor. A patch that leaves out `take` keeps the window size,
and one that leaves out `cursor` restarts from the cursor the surface was opened
on (B130, `subscriptions.md`).

`subscribe` is the outer discriminator, the same `Q['subscribe'] extends true`
pattern `findOne`/`count`/`aggregate` use: omitted, `findMany` is a plain
awaitable row array; `subscribe: true` selects the reactive surface, cursor vs.
offset as above.

### Client-surface examples

```ts
await client.article.findMany({ page: 2, pageSize: 20 }); // offset, awaited
client.article.findMany({ page: 2, pageSize: 20, subscribe: true }); // offset, reactive

// cursor, reactive — walk a feed forward
const page = client.article.findMany({
  cursor: { id: 42 },
  take: 20,
  skip: 1, // exclude the cursor row itself (Prisma idiom; cursor is inclusive)
  orderBy: { id: 'asc' },
  subscribe: true,
});
page.next(); // anchors at page.endCursor
// take: -20 walks backward from the anchor

// compile errors:
client.article.findMany({ cursor: { id: 42 }, take: 20, page: 1, orderBy: { id: 'asc' } }); // mixing modes
client.article.findMany({ take: 20 }); // take without cursor
client.article.findMany({ cursor: { id: 42 }, take: 20 }); // missing orderBy
client.article.findMany({ cursor: {}, take: 20, orderBy: { id: 'asc' } }); // PK required
client.user.upsert({ where: {}, update: {}, create: /* … */ }); // now rejected
```

## Decisions

| Decision                       | Choice                                                | Why                                                                                               |
| ------------------------------ | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Syntax                         | Prisma's `cursor`/`take`/`skip` (signed `take`)       | Stated goal is Prisma parity.                                                                     |
| Mode mixing                    | Hard exclusion via `never` fields, two-branch union   | `never` survives generic-constraint checking where excess-property checks don't.                  |
| Result type                    | New `CursorPaginatedResult`, conditional on the query | `pages`/`jump`/`last` are offset concepts; typing them away beats a surface full of conditionals. |
| Cursor field                   | PK only, required, plain values (`UniqueWhere`)       | Minimal shape over Prisma's `AtLeast` filter-hybrid — extra filters go in `where`.                |
| `take`/`skip` standalone       | Rejected                                              | Would duplicate `page`/`pageSize`; Prisma's pair keeps its cursor meaning.                        |
| An arbitrary offset (B254)     | `offset` beside `pageSize`, exclusive with `page`     | `?offset=37&limit=5` is not a page; a port read two pages and sliced. Reopened 2026-10-02.        |
| `orderBy` in cursor mode       | Required                                              | No stable order ⇒ silent skip/repeat; cheap to enforce at compile time.                           |
| Total `count` in cursor result | Omitted                                               | Avoiding count queries is half the point of cursors; `model.count()` remains available.           |
| Scope                          | `findMany` only                                       | Groups/aggregates have no row identity to anchor.                                                 |
| `Where<Model, true>`           | Tightened to required plain PK                        | Closes the `{}`-is-unique hole in `upsert`.                                                       |

## Edge cases

- **`offset`** (B254): the rows skipped before the page, `pageSize` the limit
  (absent: every row after it). Beside `page` it is refused — the type at the
  `offset` key (`CursorlessPaging`), the runtime by name — and like `page` it is
  offset-arm only: a cursor or a stream refuses it. An include's window takes it
  the same way. The SQL is `limit $n offset $m` whatever the values, so the
  statement cache keeps one entry for every offset. On a live query `page` reads
  the page the offset falls in, `next()` / `prev()` move the offset by
  `pageSize` (never below 0), `hasNext` / `hasPrev` compare it with the count,
  and `jump(n)` lands on numbered page `n`, dropping the offset.

- **Prisma's `take` without a `cursor`** (B223): the client's `findMany` admits
  `take` / `skip` in the offset arm (`FindManyArgs`) so the query still matches
  it, and `CursorlessPaging<Q>` refuses them with the message as the type —
  "take needs a cursor; offset pages are page / pageSize" — on the `take` line.
  Against a `never` the failed match was reported at the literal's first key
  (`where` "is not assignable to undefined"). An include arm's offset query
  carries the same message on its `take`. The cost: a cursor query with a `$sql`
  order is now refused at the argument rather than at `orderBy`.

- **Cursor row gone** (hard-deleted, no such key): no rows. A value cursor
  ("Value cursors" above) has no row to lose. `startCursor`/`endCursor` are
  `null` on an empty page. The keyset reads the anchor's order values from the
  row itself, and there is none — and it is conjoined with
  `exists(<the anchor row>)` (B397): over `NOT NULL` keys a missing anchor made
  every comparison NULL, but the null-aware terms of a nullable key, a `nulls`
  placement, a `_count`, a to-one hop or a relation aggregate
  (`is not distinct
  from`, the nulls branches) were true against one, and the
  page resumed mid-order. Another tenant's row is missing the same way.
- **Cursor row invisible** (soft-deleted, or filtered out by `where`; user
  decision 2026-09-27, B112): the page starts at the row's position, since the
  row still has order values. An empty page here would read as "no more rows"
  and end a walk whose next rows exist. The spec used to promise that empty page
  "following Prisma", but the runtime never did it.
- **`skip` semantics**: cursor row included by default; `skip: 1` excludes it
  (Prisma idiom). `skip > 1` offsets further from the anchor. **The anchor
  counts toward `skip` only when the query sees it**. Against an invisible
  anchor, `skip: n` offsets `n - 1`, so the `endCursor` + `skip: 1` idiom never
  drops a row when the end row is deleted or edited out of the filter between
  requests (B112). Compiled as
  `offset ($skip - (not exists(<anchor row under the query's where and
  soft-delete>))::int)`.
- **Negative `take`** reverses walk direction. `take: 0` is type-legal but
  meaningless; the runtime refuses it ("cursor `take` must be a non-zero
  integer").
- **Non-unique `orderBy`**: types require _an_ `orderBy` but can't prove it's a
  total order, so the cursor mode makes it one (B234): every primary-key column
  the caller did not order by is appended as the final key, in the direction of
  the caller's last key (`orderBy: { createdAt: 'desc' }` walks
  `created_at desc, id desc`). The cursor names the anchor by its key while the
  keyset compares on the order, so over ties the anchor's equals sorted in any
  order and `cursor: endCursor, skip: 1` restarted among them — a walk over 20
  rows in four values visited 90 rows in 30 pages and never ended. A first page
  fetched without a cursor orders by what it spells, so it spells the same total
  order (`{ createdAt: 'desc', id: 'desc' }`) or its last ties can repeat on the
  next page. The tiebreaker changed which rows a page holds when the order has
  ties (before, arbitrary); `CHANGELOG.md` carries the upgrading note.
- **`hasNext`/`hasPrev`** imply the runtime peeks (`take` n+1 or an existence
  probe).
- **Composite PKs**: `UniqueWhere` requires every PK column, so compound cursors
  need no extra machinery.
- **`distinct` + cursor** is allowed in both branches, as in Prisma, and a page
  is **a window of the plain `distinct` read** (B398): the `distinct on` picks
  each group's row in the caller's order over the whole filtered set, and the
  keyset (on the projected order keys, against the anchor's values) and the
  walk's direction apply to the deduplicated rows. So a forward walk's union is
  the `distinct` read, a backward page shows the same rows, and the live
  surface's peeks look at the deduplicated rows too. The keyset used to sit
  inside the `distinct on`, so each page re-picked a representative among the
  rows past the anchor: a walk repeated groups and did not end, and a backward
  page showed each group's last row. An anchor that is not its group's row is
  still a position in the order: the page starts there.

## Runtime

### What the runtime refuses before compiling

A window is not a value: `page`/`pageSize`/`skip` decide which rows the caller
is _shown_, so a wrong one is either silent or a raw driver error about
something else. Every wrong window used to be one of those — `page: 1.5` read
page 1.5 (offset 5), `page: 0` and `page: -1` came back as `2201X`,
`pageSize: -5` as `2201W`, `pageSize: NaN` as a bigint syntax error, and an
embed's `pageSize: -1` did the same one level down. `page: 1e15` bound an offset
the driver had already rounded.

- `page`, `pageSize` and `skip` are **whole numbers in range**, checked by one
  `wholeNumber` behind `pageLimits`, so the root, an embed and a `groupBy` all
  read the same sentence. `pageSize: 0` stays the empty window an embed spells
  to read no rows.
- The **two modes stay alternatives**: `take`/`skip` need a cursor, and a cursor
  excludes `page`/`pageSize`. `pageSize` alone is unchanged — page one is the
  documented default, and every embed spells its window that way.
- The **cursor's three inputs** are read once, by `cursorInput`, for both the
  plain and the live walk — so the live `CursorPaginatedResult` inherits the
  same refusals, including the `$sql` order check that the plain walk already
  had and the live one did not:
  - `orderBy` is **required in cursor mode** (this section, above). Missing, it
    reached `Object.entries` on undefined; empty, `Reduce of empty array`.
  - the cursor is **exactly the primary key** — every column, no others. A
    cursor naming a non-key column compiled a perfectly good anchor subquery and
    paged from an arbitrary row of that value: a wrong page reported as a right
    one, which is the reason this one is checked at all. A partial composite
    cursor anchored on one column, and `cursor: '1'` reported
    `unknown column user.0` — a message about the wrong thing.
  - its values are **plain**, not operator objects.

`errors.md` "Input the database never sees" states the general line.

- Cursor queries compile to an **inclusive keyset over the total order**,
  anchored by one scalar subquery per key that reads the anchor row's value
  (`compile.ts#buildKeyset`). Over keys that hold no NULLs (NOT NULL columns of
  the row itself: not through a to-one, not translated, not CustomSql) in one
  direction it is a row comparison, `(created_at, id) <= (<anchor>, <anchor>)`,
  which a btree index on those columns serves as an index condition. Mixed
  directions or a nullable key take the expanded form — "equal on every prior
  key, strictly beyond on this one", null-aware where the key can be NULL — led
  by a sargable `a >= <anchor a>` when the first key holds no NULLs. Before B234
  every page was the null-aware disjunction alone, which no index can use: a
  page 500,000 rows deep filtered out every row before it (223 ms against 0.5 ms
  over 1M rows). `skip` offsets after the keyset (above); `hasNext` / `hasPrev`
  on the live surface peek one row beyond `take` and probe for rows before the
  anchor.
- Live updates against an open cursor window are `subscriptions.md`'s: the
  window re-runs from its anchor, and `next()`/`prev()` re-anchor at its edge.
