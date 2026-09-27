# Streaming reads

A `findMany` hands you an array: every row decoded and in memory before the
first line of your loop runs. For an export, a backfill or a report over a large
table, ask for a stream instead. The same query compiles to the same statement;
the driver walks it through a server-side cursor, cosmo decodes one chunk at a
time, and you consume rows with `for await`. This guide follows the blog
example's `Post`; the contract is
[`specs/streaming-reads.md`](../specs/streaming-reads.md).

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

## Asking for a stream

Add `stream: true` to a `findMany`. Everything else on the query is what you
would write for the array form: `select`/`include`/`omit`, `where`, `orderBy`,
`distinct`, `lang`, the soft-delete flags. The element type is the array form's
element type.

```ts
for await (
  const post of client.post.findMany({
    where: { publishedAt: { isNull: false } },
    orderBy: { id: 'asc' },
    select: { id: true, slug: true, Author: { select: { name: true } } },
    stream: true,
  })
) {
  post.Author.name; // typed as in the array form
}
```

Rows arrive in chunks from the server; the object form sets how many per round
trip (the default is 100). Larger chunks mean fewer round trips and more memory;
the loop still sees one row at a time.

```ts
const wide = client.post.findMany({
  select: { id: true, body: true },
  stream: { chunk: 500 },
});
for await (const row of wide) {
  row.body;
}
```

Stopping early is fine. Leaving the loop with `break`, `return` or a thrown
error closes the cursor and returns the connection to the pool.

```ts
let seen = 0;
for await (const post of client.post.findMany({ stream: true })) {
  seen++;
  if (post.id > 1000) break;
}
```

`for await` calls the iterator's `return()` for you. If you drive the iterator
by hand, with `[Symbol.asyncIterator]()` and `next()`, call `return()` yourself
when you stop before the end. An abandoned iterator keeps its connection checked
out, and on a small pool the next query waits for it.

If the connection dies partway through, because of a restart, a failover or a
terminated backend, the stream throws the driver's error. It never ends early as
though it had finished.

A stream is lazy like every other query: nothing is sent until the first row is
asked for, and `toSQL()` shows the statement without running it. It is the
statement the array form would run — `stream` changes delivery, not the query.

```ts
const { text } = client.post.findMany({ stream: true }).toSQL();
text; // select … from "public"."posts" …
```

## Inside a transaction

The callback form of `$transaction` gives you clients bound to the transaction's
connection, so a stream there reads one snapshot alongside the writes.

```ts
await client.$transaction(async (tx) => {
  for await (const post of tx.post.findMany({ stream: true })) {
    await tx.comment.deleteMany({ where: { postId: post.id } });
  }
});
```

The batch form takes not-yet-dispatched query promises and a stream is not one;
use the callback form for streams.

## What does not combine

A stream is unbounded and forward-only, so the knobs that bound a result are
rejected beside it, as is `subscribe`: a live query has to hold the whole result
to diff it, which is the one thing a stream promises not to do.

```ts
// @ts-expect-error a stream is not a page
await client.post.findMany({ stream: true, page: 2, pageSize: 10 });
await client.post.findMany({
  stream: true,
  // @ts-expect-error a stream is not live
  subscribe: true,
});
// @ts-expect-error findMany only — one row has nothing to stream
await client.post.findOne({ where: { id: 1 }, stream: true });
```

A raw row source streams the same way:
`client.post.$raw(source, { stream:
true })` walks your `SELECT` through the
cursor, with the same rules (see
[Raw SQL](raw-sql.md#raw-a-typed-result-from-your-own-select)).

## Observability

One stream is one statement. The `onQuery` hook fires once, when the stream
closes, with `rows` set to how many rows you received and `durationMs` covering
the whole walk; `$metrics().statements` counts it once. A database error
surfaces from the loop as the same typed error the array form would throw.
