# Postgres types: Large binary values: LazyBytes

Part of [Postgres types](README.md).

## Large values

One value of any size Postgres stores reads and writes through cosmo, up to the
ceilings below. They are the runtime's and the transport's, not cosmo's:

| Where                                      | Ceiling                                       | Past it                                                    |
| ------------------------------------------ | --------------------------------------------- | ---------------------------------------------------------- |
| a field on the server (`text`, `bytea`, …) | 1 GB                                          | the server refuses the write                               |
| an include, or a live query's whole result | 256 MB as JSON (one `jsonb` value)            | `CosmoError`, reason `result-too-large`                    |
| one value read into JavaScript             | ~512 MiB of text; a `bytea` ~256 MiB (as hex) | `CosmoError`, reason `limit`, naming the candidate columns |
| `createMany`, one column's values together | none: split into statements of 64 MiB         | — (one transaction, still atomic)                          |

Top-level columns of an awaited read ride the native transport and stop only at
JavaScript's own limit; the same values nested in an include, or in any live
query, ride `jsonb` and stop at its cap. For a `bytea` too large to hold in
memory at once, tag the column `LazyBytes`: a read carries a handle that streams
the bytes in chunks ([Large binary values](#large-binary-values-lazybytes)). For
text, read it in parts with a `$sql` column of `substring(…)`.

## Large binary values: `LazyBytes`

The contract is [`specs/lazy-bytes.md`](../../specs/lazy-bytes.md). Tag a pulled
`bytea` column `LazyBytes` on the entry model and a read never carries its
value. The row holds a `BytesHandle` instead: the value's `size`, and its bytes
read on demand in chunks, one statement each. That holds for every read: a
default row, a `select`, an include, `stream: true`, a live query, and the row a
write returns.

<!-- docs-check: no-run -->

```ts
import type { LazyBytes } from 'cosmo';
import { BytesChangedError } from 'cosmo';

interface Upload {
  id: PKey<Auto<Numeric<number>>>;
  name: string;
  picture: LazyBytes;
  thumbnail: Nullable<LazyBytes>; // reads `BytesHandle | null`
}

declare const files: Client<{ upload: ModelEntry<Upload> }>;
declare const body: ReadableStream<Uint8Array>; // a request body, a file

const row = await files.upload.findOne({ where: { id: 1 } });
if (row !== null) {
  row.picture.size; // bytes, from the read; nothing else was fetched
  const head = await row.picture.slice(0, 16); // [start, end), as Blob.slice
  const tail = await row.picture.slice(-16); // a negative bound counts from the end
  const whole = await row.picture.bytes();
  // Pull-driven: a chunk is read when the consumer asks for one.
  const chunks = row.picture.stream({ chunk: 4 * 1024 * 1024 });
  void [head, tail, whole, chunks];
}

// A write takes a Uint8Array, or streams one in with flat client memory.
await files.upload.create({ data: { name: 'scan', picture: body } });

try {
  await row?.picture.bytes();
} catch (error) {
  if (error instanceof BytesChangedError) {
    // the row was updated or deleted since the read: read it again
  }
}

// Filters take `isNull` only; the column never orders, groups or aggregates.
await files.upload.findMany({ where: { thumbnail: { isNull: false } } });
await files.upload.findMany({
  // @ts-expect-error no value to compare
  orderBy: { picture: 'asc' },
});
```

- **One row version.** The read pins the row version it saw (`xmin`). A chunk
  read after the row has changed raises `BytesChangedError` (`model`, `prop`)
  rather than returning bytes from two versions. Any update of the row counts,
  even one that left this column alone.
- **Inside a `$transaction`** the handle reads on the transaction's connection
  and snapshot. It closes when the transaction ends, and a read after that is a
  `CosmoError` (`invalid-state`). A read routed to a replica reads its chunks
  from that replica.
- **A handle is not data.** `JSON.stringify` of a row holding one throws a
  `CosmoError` (`invalid-query`) naming the field. Read the bytes first, or
  leave the column out of the `select`. `structuredClone`, and so `postMessage`
  to a worker, cannot refuse it the same way: the handle arrives as a bare
  `{ size }` that cannot read its bytes.
- **Writes** take a `Uint8Array` anywhere, as any `bytea` column does. A
  `ReadableStream<Uint8Array>` or an `AsyncIterable<Uint8Array>` is taken by a
  top-level `create` or `update`, which writes the row and then `COPY`s the
  bytes in, all in one transaction. `createMany`, `upsert` and nested writes
  refuse a stream by name. The server's 1 GB field limit still applies.
- **Triggers fire twice on a streamed write.** The row is written first (a
  `create` with the column empty), then its bytes set by an `UPDATE`: row
  triggers see `INSERT` with an empty value, then `UPDATE` with the bytes, and a
  trigger that bumps `updated_at` or a version bumps it twice. No other session
  sees the empty value; both statements share one transaction.
- **A stalled source is cancelled.** The call's `signal` and `queryTimeout`
  cover the whole streamed write, the `COPY` included: an abort or the deadline
  aborts the `COPY`, rolls its transaction back and rejects with the signal's
  reason or a `QueryTimeoutError`. Any failure cancels a `ReadableStream` source
  and closes an `AsyncIterable`'s iterator.
- **Concurrency in a `$transaction`.** A statement issued on the transaction
  while a streamed write copies (a `Promise.all` beside it, a second streamed
  write) waits for the `COPY` to end and then runs.
- **Storage.** Chunked reads are cheap only on uncompressed out-of-line storage.
  `generate` warns when a `LazyBytes` column is not `STORAGE EXTERNAL` and names
  the `ALTER TABLE … ALTER COLUMN … SET STORAGE EXTERNAL` that fixes it for new
  writes. `generate` refuses the tag on anything but a `bytea` column of a table
  with a primary key, on a primary-key column, and on a translated column.

## What this doesn't cover

Types with no family of their own — `citext`, `ltree`, `hstore`, `inet`,
domains, pgvector's `vector` — are
[Opaque columns and vectors](../extensible-scalars/README.md): the `Opaque`
pass-through plus codecs, and the real `Vector<Dims>` family for embeddings.
Comparing two columns of any of the families above — `{ $ref: 'otherColumn' }`
in a filter, an order operand, an update value — is
[Column references](../column-references/README.md).
