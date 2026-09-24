# Streaming reads — `findMany({ stream: true })`

## Overview

A `findMany` materializes every row before the caller sees the first one. For an
export, a batch job or a backfill over a large table that is the wrong shape:
memory grows with the table, and nothing happens until the last row has arrived.
The bulk mutations already have a row-by-row spelling (`stream: true` →
`MutationStream`, `mutations.md`); reads have had none.

This spec adds `stream` to the offset form of `findMany`. The **same compiled
statement** runs through the driver's server-side cursor (`.cursor(n)`), rows
decode chunk by chunk through the model's plan (Custom resolvers included), and
the caller gets an **async iterable of rows** with `toSQL()` on it. Nothing else
about the query changes: `select`/`include`/`omit`, `where`, `orderBy`,
`distinct`, `lang`, the soft-delete flags and partition pruning compile exactly
as for the array form.

## Goals

- **One statement, streamed**: `stream` changes how the result is delivered,
  never what is asked. The statement text is the one `findMany` would run.
- **Bounded memory**: at most one chunk of decoded rows is alive at a time (plus
  whatever the driver buffers for the next fetch).
- **The whole read contract**: decoding, Custom resolvers (batched per chunk),
  typed rows, `onQuery`/`$metrics` accounting, typed error mapping, and
  `toSQL()`.
- **Early exit is clean**: `break`ing out of `for await` closes the portal and
  releases the connection.
- **Works inside `$transaction`'s callback form** — the stream runs on the
  transaction's connection like any other query the callback issues.

## Non-goals

- **No live streams.** `stream` and `subscribe` are mutually exclusive (a
  subscription needs the whole result to diff; a stream never holds it).
- **No pagination knobs.** `page`/`pageSize` and the cursor mode are
  never-blocked under `stream`: a page is a bounded array by definition, and the
  keyset form's `take` is the same idea. Stream the full ordered result and stop
  when you have enough.
- **No batch-`$transaction` adoption.** The tuple form adopts `QueryPromise`s; a
  stream is not one. Use the callback form.
- **No `stream` on `findOne`, `count`, aggregates or `groupBy`.** One row, one
  number, or a set of groups a page already bounds. `$raw`, deferred in the same
  bullet, **streams** since 2026-09-25 (B95, `raw-sql.md`): an export over a
  hand-written source (a CTE, a `union`) is exactly the unbounded read this spec
  exists for, and the walk needed nothing new — the same `rowStream`, with
  `page` / `pageSize` the only knobs blocked beside it.
- **No backpressure knob beyond `chunk`.** The driver fetches the next chunk
  when the consumer asks for it; `chunk` is the only tuning.

## Approach

### Types (`query.ts`, `results.ts`, `client.ts`)

```ts
/** `true` streams in chunks of the default size; the object form sets the
 * rows fetched per round trip. */
export type StreamKnob = true | { chunk?: number };

// The offset form of findMany either streams or paginates/subscribes —
// never both (the DeletedFilter never-block pattern).
type StreamMode =
  | { stream?: never }
  | { stream: StreamKnob; subscribe?: never; page?: never; pageSize?: never };

export type OffsetFindManyQuery<Model, Lang, HasI18n> =
  & FindOneQuery<Model, Lang, HasI18n>
  & StreamMode
  & { page?: number; pageSize?: number; distinct?: …; cursor?: never; … };

// CursorFindManyQuery gains `stream?: never`.

/** The streaming read: rows one at a time, `toSQL()` for the statement. */
export interface RowStream<R> extends AsyncIterable<R> {
  toSQL(): CompiledSql;
}

// ModelClient.findMany — `stream` discriminates first, then `subscribe`:
(query: Q): Q['stream'] extends StreamKnob ? RowStream<R>
  : Q['subscribe'] extends SubscribeKnob ? (Cursor)PaginatedResult<…>
  : QueryPromise<R[]>;
```

`RowStream` is an async iterable, not an emitter: the consumer's loop is the
backpressure, and `break`/`return` maps onto closing the portal — something an
emitter cannot express. (`MutationStream` is an emitter because its rows are
produced by a transaction the consumer does not drive.)

### Client surface

```ts
for await (const post of client.post.findMany({
  where: { publishedAt: { isNull: false } },
  orderBy: { id: 'asc' },
  select: { id: true, slug: true, Author: { select: { name: true } } },
  stream: { chunk: 500 },
})) {
  write(post); // typed as the array form's element
}

// Stop early: the cursor closes, the connection goes back to the pool.
for await (const post of client.post.findMany({ stream: true })) {
  if (post.id > 100) break;
}

// Inside a transaction's callback: same connection, same snapshot.
await client.$transaction(async (tx) => {
  for await (const row of tx.post.findMany({ stream: true })) { … }
});

const statement = client.post.findMany({ stream: true }).toSQL();

// Compile errors:
client.post.findMany({ stream: true, subscribe: true }); // one or the other
client.post.findMany({ stream: true, page: 2, pageSize: 10 }); // no pages on a stream
client.post.findMany({ stream: true, cursor: { id: 1 }, take: 10, orderBy: { id: 'asc' } }); // no keyset either
client.post.findOne({ where: { id: 1 }, stream: true }); // findMany only
```

## Runtime

### Dispatch (`model-client.ts`)

- `findMany` checks `stream` before `subscribe`. With `stream`, it compiles the
  query **without** the `stream` key through the statement cache — the key is
  delivery, not shape, so the array and streaming forms share a cache entry —
  and returns a `RowStream`.
- Runtime guards for what the type layer never-blocks: `stream` together with
  `subscribe`, `page`/`pageSize` or the cursor fields is a `CosmoError` at call
  time (`cosmo: post.findMany: stream cannot be combined with subscribe`).
- `chunk` must be a positive integer; the default is **100** rows per fetch.

### Execution (`execute.ts#runCursor`)

- The compiled statement is the driver's pending query (a fresh tagged template,
  or `sql.unsafe(text, params)` for a cache hit); `.cursor(chunk)` on it yields
  arrays of raw rows. `runCursor` is an async generator that decodes each chunk
  (`decodeRow`), runs the Custom resolvers over the chunk (`runCustoms`), then
  yields the rows one by one.
- **Accounting**: one `onQuery` event per stream, emitted when the iteration
  ends (exhausted, broken out of, or failed) with `rows` = rows delivered and
  `durationMs` = wall time from first fetch to close; `$metrics().statements`
  counts the stream once. A driver error is mapped through `mapError` like any
  statement's and thrown from the consumer's `next()`.
- **Early exit**: `return()` on the iterator forwards to the driver's iterator,
  which closes the portal; the `finally` block emits the hook event.
- The stream is lazy: nothing is dispatched until the first `next()`. `toSQL()`
  describes without dispatching, like every `QueryPromise`.

### Transactions

The callback form's `tx.<model>` clients dispatch on the transaction's
connection, so a stream there runs inside the transaction (one snapshot, no
extra connection). The batch form rejects a stream the way it rejects any
non-`QueryPromise` element.

## Decisions

| Decision                   | Choice                                 | Why                                                                                                          |
| -------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Result shape               | Async iterable + `toSQL()`             | The consumer's loop is the backpressure; `break` closes the cursor. An emitter cannot be paused or closed.   |
| Where the knob lives       | `stream` on the offset `findMany` only | Mirrors the bulk mutations' spelling; one row / one number / a raw source have nothing to stream.            |
| Exclusive with pages       | `page`/`pageSize`/cursor never-blocked | A bounded result is an array; mixing the two invites "why did my stream stop at 20".                         |
| Exclusive with `subscribe` | never-blocked                          | A diff needs the whole result in memory — the one thing a stream promises not to do.                         |
| Cache key                  | `stream` stripped before compile       | Delivery is not shape; the array and streaming forms of one query share an entry.                            |
| Chunk default              | 100 rows                               | Small enough to keep memory flat on wide rows, large enough that round trips do not dominate.                |
| Resolver batching          | Per chunk                              | Custom resolvers are batched per query today; per chunk keeps the batch bounded and the first row early.     |
| Hook cadence               | One `onQuery` per stream, at close     | A stream is one statement; per-chunk events would count one statement many times.                            |
| Batch `$transaction`       | Not adoptable                          | Adoption re-routes a `QueryPromise` onto the transaction connection; a stream has no single result to await. |

## Edge cases

- **Empty result** — the loop body never runs; the hook still fires with
  `rows: 0`.
- **`chunk` larger than the result** — one fetch, then done.
- **Throwing inside the loop body** — the `for await` calls `return()`; the
  cursor closes, the hook fires, the caller's error propagates.
- **`distinct` / `orderBy` / i18n laterals** — compiled as in the array form; a
  server-side cursor serves any statement.
- **A stream held open across other queries on the same client** — the pool
  hands the other queries another connection; the cursor's connection is busy
  until the stream closes.

## Interactions

- **`mutations.md`**: `stream: true` is now also a read spelling; the bulk
  verbs' `MutationStream` is unchanged.
- **`pagination.md`**: the third way to walk a large result — unbounded,
  forward-only.
- **`statement-cache.md`**: `stream` is not part of the compiled shape.
- **`observability.md`**: one `onQuery` per stream; `rows` counts delivered
  rows.
- **`transactions.md`**: callback form yes, batch form no.
- **`subscriptions.md`**: mutually exclusive with `subscribe`.
