# The relay

Every cosmo client that runs a live query holds its own replication slot: the
server decodes the whole WAL once per app instance, every instance receives
every change of every published table, and every app role needs `REPLICATION`.
Ten instances are ten decoders. A serverless function cannot hold a replication
connection at all.

`cosmo relay` is one process per database that owns one durable slot, decodes
the stream once, and fans each committed transaction out over WebSocket to the
app instances that watch a table it touched. A client in relay mode holds no
slot, needs no `REPLICATION` privilege, and keeps every live-query guarantee it
has today. This guide covers when to run one, how, and what changes for the app;
the contract is [`specs/relay.md`](../specs/relay.md).

## When to run one

- **Many instances on one database.** Past roughly ten live-query instances the
  server's decoding cost is the ceiling; the relay makes it one decoder however
  many instances there are.
- **Consumers that cannot hold a replication connection** — serverless
  functions, edge workers — can hold a WebSocket.
- **Least privilege.** Only the relay's role needs `REPLICATION`; every app
  talks to Postgres through its ordinary pool.

One or two long-running instances do not need it: a direct slot per instance is
simpler and has one moving part fewer.

## Running the relay

The relay reads the same `cosmo.json` as every other command: `url` (or
`--url`), `publication`, and a `relay` block.

<!-- docs-check: skip -->

```jsonc
// cosmo.json
{
  "url": "env:DATABASE_URL",
  "publication": "cosmo",
  "relay": {
    "listen": "127.0.0.1:7433", // default
    "slot": "cosmo_relay_cosmo", // default: cosmo_relay_<publication>
    "token": "env:COSMO_RELAY_TOKEN", // required unless --insecure-no-auth
    "replayBytes": 67108864, // 64 MiB replay buffer, default
    "socketBytes": 8388608 // 8 MiB per-connection backlog cap, default
  }
}
```

```sh
COSMO_RELAY_TOKEN=… npx cosmo relay
npx cosmo relay --listen 0.0.0.0:7433 --token env:COSMO_RELAY_TOKEN
npx cosmo relay --temporary --insecure-no-auth     # development, loopback only
```

Flags override the file: `--listen host:port`, `--slot name`,
`--token env:NAME`, `--temporary`, `--replay-bytes n`, `--socket-bytes n`,
`--insecure-no-auth`.

- **The token is a shared secret** the apps present on connect. It is always an
  `env:` reference — a literal in `cosmo.json` or on the command line is
  refused, because the relay carries every row change of the database. Without a
  token the relay refuses to start unless `--insecure-no-auth` is passed, and
  then it only listens on a loopback address.
- **TLS is the proxy's job.** The relay speaks plain HTTP and WebSocket; put it
  behind a TLS-terminating proxy for anything that leaves the host, and give the
  apps a `wss://` URL.
- **The slot is durable** and defaults to `cosmo_relay_<publication>`. Exactly
  one relay owns it: a second relay on the same slot fails at start naming the
  first one's pid. It survives a relay restart — that is what lets a restart
  resume the apps instead of resetting them — and pins WAL while the relay is
  down, so remove it with `cosmo subscription-setup --drop-slot <name>` when you
  retire the relay. `--temporary` uses a throwaway slot for development.
- **The publication must exist**: run `cosmo subscription-setup` first. The
  relay decodes only the tables some connected app is watching, whatever the
  publication covers.

The process runs until `SIGINT` or `SIGTERM`, then shuts down in order (every
app learns the final stream position first, so an orderly restart resumes them
all). It exits non-zero only on a configuration error, a missing publication, a
held slot, or a port it cannot bind — never on a lost replication stream, which
it logs once and reconnects. One line per lifecycle event goes to stderr;
nothing per transaction.

## Pointing a client at it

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
    subscribe: {
      relay: {
        url: 'wss://relay.internal/v1/stream',
        token: process.env.COSMO_RELAY_TOKEN,
      },
    },
  },
);
```

`url` must be `ws://` or `wss://`; `token` matches the relay's.
`subscribe.relay` and `subscribe.slot` are exclusive — a relay-mode client holds
no slot, so naming one is a `CosmoError` at `createClient`.

Everything else about live queries is unchanged: `subscribe: true` on any read,
the same events, the same throttle, self-writes, keyed refreshes, count reuse.
Only the source of invalidations moved.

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
- **Include tables with dynamic membership keep matching in-process.** Their key
  sets change on every refresh (`docs/live-queries.md`), which is lifecycle the
  relay cannot see, so those tables' rows still travel and your app still
  matches them — the precision M7 gave you is unchanged. Everything else —
  root-table predicates, nested `where`, join-key propagation — matches in the
  relay.

`$metrics().live.relay` gains `marksIn`, `marked` and `registrations`, and the
relay's `/metrics` gains a `matching` block (registrations, the subscriptions
behind them, changes routed, marks produced, and how many reached the floor).

## Reconnects, resume and reset

The relay keeps a bounded buffer of recent transactions (`replayBytes`). When a
client reconnects it says where it was, and the relay either **replays** what it
missed — the app sees ordinary invalidation, exactly as a durable slot gives a
direct client — or tells it history is gone, and the app marks every
subscription stale once. In plain terms:

- **A network blip, or the relay closing a slow connection**: resumed from the
  buffer. The client watches its tables through `$metrics().live.relay.resumed`
  going up.
- **An orderly relay restart (`SIGTERM`, then start again) on the durable
  slot**: resumed. The apps reconnect within a second; the relay decodes and
  buffers everything for its first two seconds so what the slot retained while
  it was down is there to replay.
- **A relay crash during a write burst, or an app away long enough for the
  buffer to have evicted its position**: reset once — every subscription of that
  app refreshes.
- **The relay's own slot recreated** (Postgres invalidated it, or the relay runs
  on `--temporary` and its stream dropped): a `reset` to every app, counted in
  `$metrics().live.relay.resets`.

A quiet app is not left behind: when transactions it does not watch move the
stream, the relay sends it a position every few seconds, so a reconnect after an
idle hour still resumes.

## Health and metrics

Both endpoints take the token as `Authorization: Bearer <token>`.

- `GET /healthz` answers `200 {"slot":"…","streaming":true,"connections":3}`
  while the relay's replication stream is up and `503` while it is reconnecting
  — a supervisor's readiness probe.
- `GET /metrics` answers JSON: `transactions`, `frames`, `bytesOut`,
  `connections`, `disconnects` by reason (`closed`, `protocol`, `backlog`,
  `shutdown`), `outages`, `lagMs`, `replay` (`bytes`, `frames`, `baseLsn`,
  `floorLsn`, `headLsn`), `watched` (the tables being decoded, with how many
  connections watch each) and `clients` (per connection: `watched`,
  `backlogBytes`, `sinceLsn`, `sentLsn`, `connectedAt`).

`disconnects.backlog` counting up means an app is not draining its socket: the
relay closes a connection whose unsent bytes exceed `socketBytes` rather than
let it hold the slot for everyone. On the client, `$metrics().live.relay` has
`reconnects`, `resumed`, `resets`, `framesIn` and `positionLsn` (see
[Observability](observability.md)).

## What you take on

- **One relay per slot, kept running.** Exactly one process may own the slot;
  run it under a supervisor that restarts it. While it is down, every app's live
  results lag and each subscription reports one `error`; when it is back they
  resume. There is no failover to a direct slot — that would quietly bring back
  the per-instance cost the relay removes.
- **The slot's WAL retention**, as for any durable slot: while the relay is down
  the server keeps WAL for it. Drop it with `subscription-setup
  --drop-slot`
  when the relay is retired, and watch `pg_replication_slots.wal_status` as you
  would for any slot ([Durable slots](durable-slots.md)).
- **The token's rotation**: both sides read it from the environment at start;
  restart the relay, then the apps.
- **Backend only.** The wire is a WebSocket so serverless and edge runtimes can
  consume it, but a browser must not: the token grants every row change of the
  database.
