# Lazy bytes

`LazyBytes` marks a `bytea` column whose value a read does not carry. A row
holds a **`BytesHandle`** in its place — the value's size, and the means to read
its bytes in chunks on demand — so a find returns `{ name, picture: <handle> }`
and the bytes load only when the application reads them (backlog B403).

The problem it solves: a large `bytea` is bound as one parameter on write and
arrives as one `DataRow` on read — 200 MB of hex text, then a 200 MB buffer —
and `stream: true` streams rows, not a row's bytes. A value past JavaScript's
string limit (~256 MiB of `bytea`, as hex) cannot be read at all (B402), and any
value rides an include or a live query as base64 inside `jsonb`, capped at 256
MB (B399).

## What Postgres offers

Probed on a 64 MB value (`probe/round24/big/lazy.mjs`): no streaming of one
value in either direction on the wire. Partial reads exist —
`substring(col from $o for $n)` — and their cost depends on storage: under
`STORAGE EXTERNAL` a 1 MB slice costs 3–17 ms wherever it sits; under the
default compressed storage it costs 8.6 ms at offset 0, 51 ms at 32 MB and 64 ms
at 63 MB (the prefix is decompressed each time), so a chunked read of a
compressed value is quadratic. `xmin` moves on every update of the row, a no-op
update included. `COPY FROM STDIN` streams a value in with flat client memory
(the server still assembles it, 1 GB per field). Large objects stream both ways
without a size cap, but logical decoding does not carry them (see "Not large
objects").

## Type surface

```ts
export type LazyBytesTag = { __lazyBytes: true };
export type LazyBytes = Bytes & LazyBytesTag; // read as BytesHandle, via Unwrap

export interface BytesHandle {
  /** The value's length in bytes, from the read. */
  readonly size: number;
  /** The bytes, pulled chunk by chunk (default 1 MiB). */
  stream(options?: { chunk?: number }): ReadableStream<Uint8Array>;
  /** Bytes `[start, end)`, read as `Blob.slice` reads its bounds. */
  slice(start: number, end?: number): Promise<Uint8Array>;
  /** The whole value. */
  bytes(): Promise<Uint8Array>;
  /** Throws: a handle is not data. */
  toJSON(): never;
}
```

`LazyBytes` intersects `Bytes`, so the entry model's override stays assignable
to the pulled base's `Bytes` column; `Unwrap` reads the tag as `BytesHandle`, as
it reads a codec's tag as the codec's type. Declared on the entry model over a
pulled `bytea` column, the `Hidden` move:

```ts
export interface Upload extends UploadsBase {
  picture: LazyBytes;
  thumbnail: Nullable<LazyBytes>; // a nullable column reads `BytesHandle | null`
}
```

- **Reads** carry `BytesHandle` (or `null` for a NULL value) wherever the column
  is read: default rows, `select: { picture: true }`, includes, `stream: true`,
  live queries, the returned rows of writes.
- **Filters** take `isNull` only. `orderBy`, `distinct`, `groupBy`, the
  aggregates and column references refuse the column: there is no value to
  compare, and a comparison would read the whole of it.
- **Writes** take a `Uint8Array`, as a `Bytes` column does, and also a
  `ReadableStream<Uint8Array>` or an `AsyncIterable<Uint8Array>` (see "Writes").

## `generate`

- The tag is refused on anything but a `bytea` column of a table with a primary
  key (a handle names its row by its key and `xmin`; a view has no `xmin`), on a
  translated column, and on a primary-key column.
- A `LazyBytes` column whose `attstorage` is not `e` (`EXTERNAL`: out of line,
  uncompressed) gets a **warning**, naming
  `ALTER TABLE … ALTER COLUMN … SET STORAGE EXTERNAL` — it affects new writes;
  existing values keep their storage until rewritten. A warning, not a refusal:
  a column of small values loses nothing. `pull` records a `bytea` column's
  storage in the introspection cache for it.
- The artifact marks the column `lazy: true`; its `decode` stays `bytes`.

## Reads

The projection never reads the value. In its place it reads a **descriptor**:

```sql
case when t0.picture is null then null
  else jsonb_build_array(octet_length(t0.picture), t0.xmin::text, t0.id::text)
end
```

`octet_length` reads the TOAST pointer, not the value. The same expression rides
both transports, so no byte of the value ever rides `jsonb` (B395/B399 never
reach it). The decoder builds a fresh `BytesHandle` from it per read — the read
cache stores the descriptor, and a hit builds new handles; a live query emits a
new handle per emission, and a change to the row moves `xmin`, so it re-emits.

Each chunk is one statement on the pool (no connection is held between chunks):

```sql
select substring(picture from $1 for $2) as b
from public.uploads where id = $3::integer and xmin = $4::xid
```

Each key binds as the text the descriptor read (`key::text`), typed `unknown`
and parsed by its cast (B404). Typed by the cast, the driver serialized the
string as that type: a `bool` key's `'true'` became `f`, and a handle read
another row's bytes; a timestamp went through `Date`, losing microseconds; a
`bytea` key was hex-encoded from its text's own characters.

**`slice(start, end)`** reads its bounds as `Blob.slice` does (B412): a negative
bound counts from the end of the value, then both clamp to `[0, size]`, and
`end <= start` is empty — `slice(-5)` is the last five bytes. A bound is
truncated to an integer, and `NaN` is `0`.

**Consistency: the row version is pinned.** Outside a transaction a chunk that
finds no row raises **`BytesChangedError`** (a `CosmoError` subclass carrying
`model` and `prop`): the row was updated or deleted since the read; read it
again. Any update of the row counts, not only of this column — `xmin` cannot
tell them apart, and a torn stream is the failure that must never happen.

**Inside a `$transaction`** the handle reads on the transaction's connection and
snapshot — consistent under `repeatable read` and `serializable`, pinned by
`xmin` under `read committed` — and is closed when the transaction ends: a read
after raises a `CosmoError` (`invalid-state`) saying so. A read routed to a
replica reads its chunks from that replica.

`stream()` is pull-driven: a chunk is fetched when the consumer asks for one,
and cancelling the stream stops it. Its argument is a closed `{ chunk }`, and
`bytes()` takes none (B413): an unknown key, a non-object and an argument to
`bytes()` are refused as `invalid-query` rather than ignored. A value of size 0
is an empty stream. It is a web `ReadableStream`, so it runs on Node, Deno, Bun
and workerd alike.

**Leaving the process.** `toJSON` throws a `CosmoError` (`invalid-query`) naming
the field — a silent marker in a JSON response would hide missing data. Read the
bytes, or leave the column out of the `select`. `structuredClone` — what
`postMessage` to a worker does — cannot be refused the same way: a class
instance clones as a plain object of its own fields, so a handle arrives as
`{ size }`, with no methods and no way to read its bytes (B412). Read the bytes
before handing a row to a worker.

## Writes

`create` and `update` accept a `ReadableStream<Uint8Array>` or an
`AsyncIterable<Uint8Array>` for a `LazyBytes` column. Inside one transaction
(the caller's, or one of its own):

1. the row is written without the column (`create`), or the rest of the payload
   is applied (`update`; with nothing else to set, the row is located by its
   `where`, and a miss is the `NotFoundError` an update raises);
2. the bytes are `COPY`ed as hex into a `pg_temp` table, one row per chunk, with
   flat client memory;
3. one `UPDATE … SET col = (select string_agg(b, '' order by n) from <temp>)`
   sets the column;
4. the row is read back with the call's `select` / `include` / `omit`.

Not chunked `col = col || $chunk`: that rewrites the value per chunk. The
server's 1 GB field limit stands. A stream value anywhere else — `createMany`,
`upsert`, a nested write — is refused by name; a `Uint8Array` works everywhere,
as on any `bytea` column.

**What triggers see** (B412). The row is written in two statements, so its row
triggers fire twice: a streamed `create` fires `INSERT` with the column empty
(`''::bytea`, the placeholder a `NOT NULL` column needs), then `UPDATE` with the
bytes; a streamed `update` fires `UPDATE` for the rest of the payload (when it
has any) and `UPDATE` again for the bytes. An audit trigger logs both, and a
`BEFORE UPDATE` trigger that bumps an `updated_at` or a version column bumps it
twice. Both statements run in one transaction, so no other session sees the
placeholder.

**Cancellation** (B407). The COPY waits on the app's source, which no statement
deadline sees: a stalled upload used to hold its connection, its transaction and
its row locks until the process ended. The call's `signal` and `queryTimeout`
now cover the whole streamed write — `queryTimeout` armed once, at the call's
start, over every statement and the COPY between them. On an abort or the
deadline the COPY is aborted (its transaction rolls back) and the call rejects
with the signal's reason or a `QueryTimeoutError`, as any statement does. Any
failure — an abort, a chunk that is not a `Uint8Array`, a COPY error — cancels a
`ReadableStream` source with the error and returns an `AsyncIterable`'s
iterator, so a file or network stream behind it is closed.

**Beside other statements in one transaction** (B408). A streamed write holds
its transaction's connection in COPY mode for as long as the source takes. A
statement issued meanwhile on that transaction — `Promise.all` over a streamed
`create` and a `count`, two streamed writes, a `$execute` — waits behind the
COPY and runs when it ends, in the order it came (driver fork v3.8.18; before,
it failed with the driver's raw `COPY_IN_PROGRESS`). Outside a transaction each
call takes a pool connection of its own.

## Not large objects

An `oid` column would stream both ways without a cap, but logical decoding does
not carry large objects — live queries and the relay would never see a change —
and deleting the row orphans the object without a `lo_manage` trigger or
`vacuumlo`. Left as a possible second tag if a user needs past 1 GB.

## Interactions

- **`hidden-columns.md`**: orthogonal; `Hidden<LazyBytes>` is out of the default
  row and a handle when selected.
- **`errors.md`**: `BytesChangedError`; the `limit` error of B402 points here.
- **`read-cache.md`** / **`subscriptions.md`**: the descriptor is the cached and
  hashed value; a row change moves `xmin` and so the payload.
- **`metadata.md`**: `lazy: true` on the column.
