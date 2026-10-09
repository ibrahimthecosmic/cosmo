# The relay: Running a set (failover)

Part of [The relay](README.md).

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
