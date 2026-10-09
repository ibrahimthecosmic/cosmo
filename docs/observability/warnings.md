# Observability: Client warnings

Part of [Observability](README.md).

## Request context, traces and stacks

Tracing and request-scoped logging read the current request from
`AsyncLocalStorage` (OpenTelemetry's Node context manager does). cosmo keeps
each piece of work in the context it belongs to:

- A query's hook event and its error belong to the code that awaited it, and the
  error's stack names that code — a connection failure too, as a
  `ConnectionError` ([errors](../errors/README.md)), where the driver's own
  error had only socket frames.
- A live query's refreshes are the client's work: they run in the context of the
  `createClient` call, not in that of whichever request subscribed first.
- A subscription's listeners run in the context it was created in: a `data`
  listener that asks "who is the current user?" gets the subscriber.
- A failure inside `$transaction` carries the frames of the code that called
  `$transaction`, beside the callback's own.

Create the client at startup, outside any request, and its refreshes start no
span of any request's.

## Server notices

Postgres sends `NOTICE` and `WARNING` messages alongside results:
`drop … if
exists` on something missing, a trigger's `RAISE NOTICE`, a
`ROLLBACK` with no transaction open. By default each is one line on stderr:

```
cosmo: server NOTICE: table "tmp_import" does not exist, skipping
```

`onNotice` routes them instead: into your logger, or nowhere at all.

```ts
const quiet = createClient({
  connection: process.env.DATABASE_URL!,
  metadata,
  custom,
  onNotice(notice) {
    // severity, code (the SQLSTATE), message, and detail / hint / where when sent
    if (notice.severity === 'WARNING') console.warn(notice.message);
  },
});
await quiet.$disconnect();
```

`onNotice: () => {}` drops them. The option applies to every pool cosmo builds
from a URL (the primary's and the replicas'). A `postgres()` instance you pass
in keeps its own `onnotice`.

## Client warnings

A client also speaks for itself: the read cache switching itself off (no
publication, the stream refused), a table's replica identity drifting from the
artifact, an include hop past `subscribe.membershipCap`, a live query failing
with no `error` listener, `$disconnect` waiting on a transaction never
committed, a relay declining this client's registrations. By default each is one
line on stderr. Give the client a `name` and every line says which client it was
— and so does every `QueryEvent`, as `client`:

```
cosmo [orders]: read cache disabled — cosmo: publication "cosmo" does not exist in this database …
```

`onWarning` routes them, with a stable `code` to switch on:

```ts
const named = createClient({
  connection: process.env.DATABASE_URL!,
  metadata,
  custom,
  name: 'orders',
  onWarning(warning) {
    // code: 'read-cache-disabled' | 'replica-identity-drift' | 'membership-cap'
    //     | 'unheard-live-error' | 'open-transactions' | 'relay-matching-declined'
    //     | 'replica-diverged' | 'missing-translation'
    //     | 'unpublished-generated-columns'
    // message: the line the default prints; client: 'orders'; error, when one caused it
    console.warn(
      JSON.stringify({ code: warning.code, client: warning.client }),
    );
  },
});
await named.$disconnect();
```

`onWarning: () => {}` drops them. A graceful `$disconnect` prints nothing.

## `toSQL()`

Every lazy query — reads, aggregates, singular and count-returning mutations,
`restore`, `$translations`, `$deleteTranslation` — exposes the statement it
would send, compiled through the statement cache and never executed:

```ts
const query = client.post.findMany({
  where: { authorId: 1, publishedAt: { isNull: false } },
  orderBy: { publishedAt: 'desc' },
  pageSize: 10,
});

const { text, params } = query.toSQL();
console.log(text); // select … from "public"."posts" … where … $1 … limit $2
console.log(params); // [1, 10]

const rows = await query; // still dispatches once, unchanged
rows.length;
```

`toSQL()` does not dispatch, so a described query is still adoptable by a batch
`$transaction`. Streams and subscriptions have no `toSQL()`: a stream runs many
statements and a subscription's refresh may be the share group's superset — the
hook reports what actually ran.
