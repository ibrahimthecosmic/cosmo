# The relay: Letting the relay do the matching

Part of [The relay](README.md).

## What changes for the app

| Situation                           | Direct slot                                    | Relay mode                                                                                                  |
| ----------------------------------- | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Database privilege                  | `REPLICATION` on the app's role                | None beyond ordinary queries; the relay's role has `REPLICATION`                                            |
| Server cost                         | One logical decoder per instance               | One decoder per database                                                                                    |
| Connection URL / `postgres()`       | Carries `publications`                         | No `publications`; the instance is an ordinary pool                                                         |
| Publication check                   | On the app's pool, at first `subscribe`        | Same — the app still verifies its model tables are published                                                |
| Values                              | Parsed by the app's driver                     | Arrive as text with the type OID and are parsed by the app's own driver                                     |
| Stream lost                         | One `error` per outage, reconnect with backoff | Same wording pattern (`relay connection lost`), same backoff (50 ms → 1 s)                                  |
| Relay down at the first `subscribe` | —                                              | The query answers first, then one `error` naming the relay; retried on the next `subscribe()` or `reload()` |
| `$disconnect()`                     | Ends the stream, keeps a named slot            | Closes the socket; the relay forgets the connection                                                         |

The relay decodes a table only while some connected app watches it. When a
subscription introduces a table new to the connection, the client tells the
relay and waits for the acknowledgement before the first read — one round trip
per newly watched table per process, so no change committed between that read
and the relay learning about the table can be missed.

## Letting the relay do the matching

By default the relay is a transport: it forwards every transaction that touches
a table your app watches, and your app decides which of its live queries each
change concerns. With `matching: true` the app registers its queries' footprints
instead, and the relay answers the question once for everybody — sending stale
marks (which subscriptions, what it proved about the change) rather than row
images.

```ts
// `subscribe.relay`, with one key added:
const matchedRelay = {
  url: 'wss://relay.internal/v1/stream',
  token: process.env.COSMO_RELAY_TOKEN,
  matching: true,
};
```

What you get: row images stop crossing the wire, and matching cost stops scaling
with instances — twelve app instances running the same dashboard query cost the
relay one trie path and one match. An app that watches a hot table but
subscribes to nothing it touches receives a frame with an empty mark list
instead of every row.

What it does not change: the throttle windows, share groups, refreshes, the
snapshot test that drops redundant marks, count reuse, keyed refresh,
self-writes, emit suppression and every event your code sees. The same writes
move the same subscriptions.

Three things are worth knowing before you turn it on:

- **It is negotiated, and it degrades loudly.** An older relay — or one your
  client cannot safely share a canonical form with — answers "no" and the client
  runs as it does today, matching in-process, after one `console.warn` saying
  why. You never silently lose precision.
- **A client that builds its own `postgres()` instance with custom `types` runs
  in transport mode.** Its driver parses those types its own way, so the relay
  could reach a different verdict on an equality predicate; rather than risk it,
  the whole connection keeps matching in-process. A client cosmo built the
  instance for — a connection URL, the usual case — is never affected. Cosmo's
  own `scalars` codecs sit above the driver and never matter here.
- **Include tables with dynamic membership match in the relay too.** The parent
  keys of your last result (`docs/live-queries.md`) travel upstream with the
  registration and are re-sent whenever they change, so the busy table in a
  list-with-include — the one the rows were coming from — stops sending rows as
  well. Between a refresh being issued and the relay having the key set it
  produced, the relay answers that subscription at its floor instead, and your
  app applies those marks only for that window: the precision M7 gave you is
  unchanged, in both phases. A relay too old to take key sets keeps those tables
  in the previous behaviour (rows across the wire, matched in-process), which is
  why this needs no decision from you.
- **A key set that shifts by one key sends one key.** Those parent key sets are
  re-sent on every refresh that moves them, and a big one is almost entirely
  keys: 1,000 parents is an 11 KB registration. When nothing but the keys has
  moved, cosmo sends the difference instead — 150 bytes for the same swap — and
  falls back to the whole registration whenever it cannot, which includes a
  relay too old to take the short form. Nothing to configure; the results are
  identical either way.

`$metrics().live.relay` gains `marksIn`, `marked`, `registrations` and `exposed`
(marks that counted because a key set was in flight), plus `deltas`,
`deltaBytes` and `resends` for the short form above. The relay's `/metrics`
gains a `matching` block (registrations, how many of them carry key sets, the
subscriptions behind them, changes routed, marks produced, exposure marks, how
many reached the floor, and the delta counters).
