# The relay: Running the relay

Part of [The relay](README.md).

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
    "socketBytes": 8388608, // 8 MiB per-connection backlog cap, default
    "txBytes": 4194304 // 4 MiB a transaction may buffer before it goes whole-table, default
  }
}
```

```sh
COSMO_RELAY_TOKEN=… pnpm exec cosmo relay
pnpm exec cosmo relay --listen 0.0.0.0:7433 --token env:COSMO_RELAY_TOKEN
pnpm exec cosmo relay --temporary --insecure-no-auth     # development, loopback only
```

Flags override the file: `--listen host:port`, `--slot name`,
`--token env:NAME`, `--temporary`, `--replay-bytes n`, `--socket-bytes n`,
`--tx-bytes n`, `--insecure-no-auth`.

A transaction bigger than `txBytes` (4 MiB of changed values by default) is not
sent row by row: the relay keeps none of its rows and marks its tables whole, so
every query on them refreshes once. That bounds the relay's memory and keeps the
slot moving whatever one transaction writes; `oversized` in `/metrics` counts
them.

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
  retire the relay. `--temporary` uses a throwaway slot for development. Slot
  names are cluster-wide: two databases on one server that both keep the
  publication `cosmo` would share the default, so the second relay fails at
  start naming both databases — give each database's relay its own `relay.slot`.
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

`url` must be `ws://` or `wss://`; one with no path (`ws://relay:7433`) means
the relay's `/v1/stream`, and any other path is used as given, for a proxy that
maps its own. `token` matches the relay's. `subscribe.relay` and
`subscribe.slot` are exclusive — a relay-mode client holds no slot, so naming
one is a `CosmoError` at `createClient`. `url` also takes a **list**, which is
how an app follows a relay pair — see
[Running a set](failover.md#running-a-set-failover).

Everything else about live queries is unchanged: `subscribe: true` on any read,
the same events, the same throttle, self-writes, keyed refreshes, count reuse.
Only the source of invalidations moved.
