# Querying and writing: Row-returning bulk writes

Part of [Querying and writing](README.md).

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

For [streaming reads](../streaming-reads.md), `findMany({ stream: true })` is
the unrelated read-side form: an async iterable over a server-side cursor, not
an emitter.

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
`timestamp` as host-local time
([Naive timestamps](../typing/rows.md#naive-timestamps)), and nothing is
translated, soft-delete-filtered or tenant-scoped. `.values()` gives the rows as
arrays. When the result _is_ one model's rows — a recursive walk that ends in
post ids, say — [`$raw`](../raw-sql.md) keeps the typed row and the decode.

```ts
await client.$disconnect();
```
