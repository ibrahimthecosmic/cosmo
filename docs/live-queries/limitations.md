# Live queries: Limitations worth knowing

Part of [Live queries](README.md).

## Shutting down

```ts
await client.$disconnect();
```

`$disconnect()` destroys every live subscription of the client (each emits
`destroy`), stops the replication consumer, and ends the connection pool when
the client was created from a URL. A process with nothing else open then exits
on its own. A named replication slot is kept; a caller-supplied driver instance
is never ended.

## Limitations worth knowing

- **A live result rides one `jsonb` value**, which Postgres caps at 256 MB
  (268,435,455 bytes) — the whole result of a live query, paged or not, as JSON.
  Thirty rows of 10 MB each read fine through an awaited `findMany` (top-level
  columns ride the native transport) and fail as a live query, with a
  `CosmoError` of reason `result-too-large`. `select` the large columns out of
  the live query, take a smaller page, or read the large values on their own.
  The same cap holds for an include, awaited or live: a value over 256 MB, or a
  to-many include whose rows together pass it.
- **Materialized views** are outside logical replication. A subscription on one
  refreshes when `$refresh()` is called through this client and is blind to
  refreshes from elsewhere.
- **Deltas describe, they do not replace.** Every `data` still carries the whole
  result; the `delta` beside it says what moved. For a large feed, use cursor
  pagination and keep the window small.
- **One stream per client.** A consumer that stalls in a `data` handler delays
  invalidation for every subscription on the client; keep handlers quick and
  push work onto your own queue.
- **Two identical subscriptions** share one statement execution per refresh but
  remain independent emitters; destroying one leaves the other live. A
  subscription created while its twin's statement is still running joins that
  statement instead of issuing its own, so a page mounting many identical live
  queries costs one query.
