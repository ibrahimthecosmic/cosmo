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
how an app follows a relay pair — see [Running a set](#running-a-set-failover).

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
- **The relay's slot resumed behind what it decoded** (the database restored
  from a disk snapshot, a lagging standby promoted): `reset`, reason
  `history rewound` — resuming there would freeze every live query. So is an app
  reconnecting with a position **ahead** of a restarted relay's stream: the
  relay cannot tell a rewound database from one whose last acknowledgement was
  lost in the restart, and resets either way.

A quiet app is not left behind: when transactions it does not watch move the
stream, the relay sends it a position every few seconds, so a reconnect after an
idle hour still resumes.

**A link that stops delivering without closing** — a partition, a NAT or a
firewall dropping its state — is noticed from both ends. The relay writes to
every connection at least every 5 s (a position when there is nothing else), so
a client that hears nothing for 15 s drops the connection, reports one outage
and reconnects. The relay pings each app every 30 s and drops one that stopped
answering, freeing what it held.

## Running a set (failover)

One relay per slot is a single point of failure: while it is down, every app's
live results lag. Start two or more with `--ha` and they take turns instead.

```sh
# both machines, the same command
cosmo relay --ha --listen 0.0.0.0:7433 --token env:COSMO_RELAY_TOKEN
```

The **replication slot is the lock** — Postgres allows exactly one walsender on
it, so exactly one process can lead and the rest wait. A standby holds no slot
and no stream: it answers `/healthz` with `503` and `{"role":"standby"}`,
refuses WebSocket upgrades with `503 {"error":"not leader"}`, and polls the slot
once a second. When the leader lets go, one of them takes over. Three or more
work exactly like two — all but one stand by.

Point apps at all of them:

```ts
import process from 'node:process';
import { createClient } from 'cosmo';
import { metadata, type Models } from './cosmo.metadata.ts';
import { custom } from './custom.ts';

const paired = createClient<Models, { langs: 'en' | 'bn'; defaultLang: 'en' }>(
  {
    connection: process.env.DATABASE_URL!,
    metadata,
    custom,
    defaultLang: 'en',
    subscribe: {
      relay: {
        url: [
          'wss://relay-a.internal/v1/stream',
          'wss://relay-b.internal/v1/stream',
          'wss://relay-c.internal/v1/stream',
        ],
        token: process.env.COSMO_RELAY_TOKEN,
      },
    },
  },
);
```

One attempt tries each URL in order — a standby refuses before the handshake, so
moving on costs a round trip — and only a whole round of failures waits out the
backoff. The list has no favourite: the walk continues from wherever it last
worked, so a failover costs one refusal per standby it passes and
`$metrics().live.relay.failovers` counts the move, not the refusals. Behind a
load balancer you can keep a single URL instead and let the readiness probe on
`/healthz` do the routing; the standbys fail it by design.

**A handover keeps history.** The relay acknowledges the slot when it has
written a transaction to its sockets, so everything an app has not seen is still
WAL the slot retains. The next leader resumes exactly there, decodes that gap
under a longer takeover grace (`takeoverGrace`, 10 s) and replays it to each app
from where it was. An app that was connected and current at the failover resumes
without a reset — watch `$metrics().live.relay.resets` stay put while
`reconnects` and `failovers` move.

**A leader that goes blind stops serving.** If its own replication stream drops,
it tells every connected app at once (one `error` per subscription, and the read
cache stops admitting, since no invalidation can arrive). Then it fences itself:
as soon as its reconnect finds the slot held by another process — or after
`stallTimeout` (30 s) with no stream at all — it closes every connection with
`failover`, ends its pool and goes back to standby. Which signal fires depends
on how the database went away: a refused connection is reported and the relay
learns it was replaced within a second, while a connection that is accepted and
then dropped (a partition) leaves the driver retrying in silence, and the
timeout is the only signal there is. Nobody is left attached to a relay that
cannot invalidate anything.

**Moving leadership on purpose.** To drain a machine or roll a config change,
ask the leader to hand over rather than stopping it:

```sh
curl -fsS -XPOST -H "Authorization: Bearer $COSMO_RELAY_TOKEN" \
  http://relay-a.internal:7433/v1/step-down
# {"role":"standby","slot":"cosmo_relay_cosmo","position":"0/1A2B3C4D"}
```

It runs the same handover a failover does — apps are closed and find the other
relay on their next connect, history intact — and then leaves the slot alone for
`stepDownHold` (10 s) so the standby is the process that takes it. Afterwards it
polls like any standby, so if you step down the only relay you have, it takes
its own slot back after the hold instead of leaving the database unrelayed. The
listener stays up throughout, answering `503 {"error":"not leader"}`, which is
how an app that knows only that URL is told to look elsewhere.

Stepping down a process started without `--ha` is refused (`409`) — it has no
way back to leading, so stopping it is the operation it supports — and so is
stepping down a standby, which answers `409 {"error":"not leader"}` and the pid
it last saw. Point the call at every process and read which one acted.

**Preferring one of them.** By default whoever holds the slot keeps it, which is
right when the processes are interchangeable. When they are not — one sits in
the database's zone, the others are spares a region away — give the one you want
leading a higher priority:

```sh
# in the primary zone
cosmo relay --ha --ha-priority 10 --listen 0.0.0.0:7433 --token env:COSMO_RELAY_TOKEN
# the spares, anywhere
cosmo relay --ha --listen 0.0.0.0:7433 --token env:COSMO_RELAY_TOKEN
```

Higher wins; equal is no preference (the default, and exactly the behaviour
above). A negative priority — "lead only if nobody else can" — needs the `=`
form, `--ha-priority=-5`, because a bare `-5` reads as another flag. Two things
follow from a priority:

- **A spare that takes over gives the slot back.** Once the preferred process is
  up and healthy again for `failbackAfter` (30 s), the leader hands over through
  the same path `/v1/step-down` uses — apps are closed, walk their URL list and
  resume, so a connected, current app does not reset. Each process is offered
  the slot once: one that is up but does not take it — it lacks `REPLICATION`,
  say — is not offered it again while it stays up, and the leader keeps serving.
  Set `--failback-after 0` to switch failback off and still keep the preference
  below.
- **A free slot goes to the best-placed process.** When the slot frees, a
  standby that can see a healthier-placed one waits a few seconds instead of
  racing it, so leadership lands where you asked for it the first time rather
  than after a hand-over.

Each process advertises its role, priority and instance id in the
`application_name` of the connections it already holds, so they find each other
through `pg_stat_activity` with no extra port, protocol or connection:

```sh
psql -c "select pid, backend_type, application_name from pg_stat_activity
         where application_name like 'cosmo-relay %'"
#  pid  | backend_type   | application_name
#  1041 | walsender      | cosmo-relay leader p=10 s=8c1f0a42 id=3f9a2c71
#  1102 | client backend | cosmo-relay standby p=0 s=8c1f0a42 id=b7d41e08
```

`s=` fingerprints the slot, so two sets sharing one database (two slots, two
publications) never mistake each other for peers — they are still two
independent relays, as they always were.

**Run every relay of a set as the same database role.** Postgres shows
`application_name` to everyone, but shows _how recently a session was active_ —
which is how a relay tells a healthy peer from a hung one — only to the same
role or to a member of `pg_read_all_stats`. A relay running as a different role
is still seen and still races for the slot normally; it is just ignored when
preference is decided, and the relay says so once in its log.

| Flag                 | Config key              | Default | What it sets                                            |
| -------------------- | ----------------------- | ------- | ------------------------------------------------------- |
| `--ha`               | `relay.ha`              | off     | Stand by when the slot is held, instead of exiting      |
| `--acquire-interval` | `relay.acquireInterval` | 1000    | How often a standby asks whether the slot is free       |
| `--grace`            | `relay.grace`           | 2000    | Decode-everything window at start                       |
| `--takeover-grace`   | `relay.takeoverGrace`   | 10000   | The same window after taking over                       |
| `--stall-timeout`    | `relay.stallTimeout`    | 30000   | How long a leader with no stream serves before demoting |
| `--step-down-hold`   | `relay.stepDownHold`    | 10000   | How long a stepped-down process leaves the slot alone   |
| `--ha-priority`      | `relay.priority`        | 0       | Which process should lead; higher wins, equal is a tie  |
| `--failback-after`   | `relay.failbackAfter`   | 30000   | How long a preferred standby stands before taking over  |

Three things to know before you rely on it:

- **`wal_sender_timeout` is the failover bound, not the poll interval.** A relay
  that stops or crashes releases the slot with its TCP connection — tens of
  milliseconds — but a machine that vanishes without closing the connection
  holds it until the server times the walsender out, **60 s by default**. Lower
  `wal_sender_timeout` on the database if you want faster failover.
- **Every process must name the same database, publication and slot.** Two
  relays on two slots are not a set: they both lead, and the server decodes
  twice.
- **A failback is an outage, like any handover.** It costs each app a reconnect
  (no reset). If leadership moving on its own is not worth that to you, leave
  every priority at the default or set `--failback-after 0`.

## Health and metrics

Every endpoint takes the token as `Authorization: Bearer <token>`.

- `GET /healthz` answers
  `200 {"role":"leader","slot":"…","streaming":true,"connections":3,"leaderPid":null,"priority":0,"peers":[…]}`
  while the relay's replication stream is up, and `503` while it is reconnecting
  or while this process is a standby (`"role":"standby"`, with `leaderPid`
  naming the process that holds the slot) — a supervisor's readiness probe, and
  the routing signal for a load balancer in front of a set. `peers` is the rest
  of the set as this process last saw it: `id`, `priority`, `fresh` (it is
  polling), `leading` (it holds the slot) and `readable` (its health is visible
  to this relay's database role) — one request that answers "who else is up, and
  what do they prefer".
- `GET /metrics` answers JSON in either role: `role`, `roleSince`, `leaderPid`,
  `instance`, `priority`, `peers`, `failbacks` (times this process handed the
  slot to a higher priority), `deferrals` (polls on which it left a free slot to
  a better-placed peer), `promotions`, `demotions`, `stalls`, `transactions`,
  `oversized` (transactions past `txBytes`, sent as whole-table marks),
  `frames`, `bytesOut`, `connections`, `disconnects` by reason (`closed`,
  `protocol`, `backlog`, `shutdown`, `failover`), `outages`, `lagMs`, `quietMs`
  (since its replication stream last delivered anything, keepalives included —
  the stall signal, where `lagMs` holds between transactions), `replay`
  (`bytes`, `frames`, `baseLsn`, `floorLsn`, `headLsn`), `watched` (the tables
  being decoded, with how many connections watch each) and `clients` (per
  connection: `watched`, `backlogBytes`, `sinceLsn`, `sentLsn`, `connectedAt`).

**Scraping it.** Send an `Accept` naming a text format and the same numbers come
back as a Prometheus exposition instead:

```sh
curl -fsS -H "Authorization: Bearer $COSMO_RELAY_TOKEN" \
     -H 'Accept: text/plain' http://relay:7433/metrics
# cosmo_relay_leader 1
# cosmo_relay_priority 10
# cosmo_relay_peers 2
# cosmo_relay_failbacks_total 0
# cosmo_relay_connections 3
# cosmo_relay_disconnects_total{reason="backlog"} 1
# cosmo_relay_watchers{table="public.posts"} 2
# …
```

Every name is prefixed `cosmo_relay_`, counters end in `_total`, and a
Prometheus scrape config needs nothing but the bearer token. Anything that does
not ask for text — curl's own `*/*`, a dashboard reading JSON — gets the JSON
above, unchanged. Two things are only in the JSON: the LSNs (a 64-bit position
is not a float; `cosmo_relay_replay_span_bytes` is the part you can alert on)
and the per-connection rows, whose ids churn —
`cosmo_relay_client_backlog_bytes_max` carries what a backlog alert needs.

**Kicking a connection.** `POST /v1/clients/<id>/disconnect` (the `id` from
`clients` in `/metrics`) closes one socket. The app reconnects within a second
and resumes from the replay buffer, so nothing is invalidated — it is the way to
force a re-handshake, after a token rotation or for a connection stuck behind a
proxy, without restarting the relay under everyone else.

`disconnects.backlog` counting up means an app is not draining its socket: the
relay closes a connection whose unsent bytes exceed `socketBytes` rather than
let it hold the slot for everyone. On the client, `$metrics().live.relay` has
`reconnects`, `resumed`, `resets`, `framesIn`, `positionLsn`, and — for a pair —
`url` (the relay currently connected), `failovers` and `stalls` (see
[Observability](observability.md)).

## What you take on

- **One relay per slot, kept running.** Exactly one process may own the slot;
  run it under a supervisor that restarts it. While it is down, every app's live
  results lag and each subscription reports one `error`; when it is back they
  resume. There is no failover to a direct slot — that would quietly bring back
  the per-instance cost the relay removes. For failover without waiting for a
  restart, run two with `--ha` ([Running a set](#running-a-set-failover)).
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
