# Relay HA — a standby that takes the slot

> **Status (2026-09-18).** **Implemented.** `relay.md` shipped exactly one relay
> per slot ("No high availability in v1"); this spec makes a set of relay
> processes interchangeable, with the replication slot itself as the lock. It
> changes no invalidation semantics: a failover is an outage and a resume, both
> already in the contract. Paragraphs marked _probed_ record what the fork and
> the server actually do, measured before the design was fixed; paragraphs
> marked _built_ record where the build settled a detail differently.
> **2026-09-18:** "Preference and failback" and "Three or more relays" landed —
> a per-process priority advertised through Postgres, a leader that hands the
> slot to a healthier-placed standby, and the pair generalized to a set.

## Overview

`cosmo relay` is a single point of failure. While it is down every relay-mode
app degrades loudly and correctly — one `error` per outage, live results lag —
and recovers when a supervisor restarts it. That is honest, but it makes the
relay the one cosmo component an operator cannot lose, and the fix is not a
second decoder: two relays on two slots would decode the WAL twice, which is the
cost the relay exists to remove.

This spec runs **two or more processes on one slot**: all start with `--ha`,
exactly one holds the slot and serves apps, the others wait and one of them
takes over when the leader lets go. There is no coordinator, no quorum, no
lease. Postgres allows one walsender per replication slot and says so with
SQLSTATE `55006` — that is the lock, and it is the only one.

**The durable slot is also the handover medium.** The relay acks on fan-out
(`relay.md` "Ack"), so `confirmed_flush_lsn` never runs ahead of what every
connected app has received: everything an app has not seen is WAL the slot still
retains. The new leader resumes at exactly that position, re-decodes the gap
under its start-up grace — when every table is decoded whatever anyone watches —
and replays it to each app from the `since` in its `hello`. No relay state
crosses the handover, so there is nothing to persist, share or synchronize.

_Probed:_ a killed leader's `active_pid` cleared in **51 ms**, and the successor
resumed the slot at exactly the dead leader's last position (`resumed: true`,
same LSN).

## Goals

- **Failover without an operator.** A leader that stops, crashes or loses
  Postgres is replaced by its standby within a poll interval, and apps follow on
  their own reconnect.
- **No reset for a current app.** An app that was connected and up to date at
  the failover resumes from its `since` through the new leader's replay — the
  same `resumed: true` path a relay restart already takes.
- **No second decoder, ever.** The standby holds no slot and no stream; it costs
  a process and one `pg_replication_slots` query per second.
- **Never two leaders.** Split brain is impossible by construction, and a leader
  that has lost the slot stops serving rather than serving blind.
- **Never silently stale.** An app whose relay has stopped streaming learns
  immediately, and is moved off a relay that cannot get the stream back.
- **Unchanged without the flag.** Every behavior, error and pin in `relay.md`
  stands for a relay started without `--ha`.

## Non-goals

- **No election beyond the slot.** No etcd, no Consul, no advisory-lock
  protocol, no fencing tokens, no lease renewal. If Postgres is unreachable
  there is nothing to lead and no one to arbitrate.
- **No state handover.** No shared volume, no persistent replay buffer, no
  mirror stream between relays. The slot's retained WAL is the handover
  (Overview); a warm mirror is future work, and the file-backed buffer
  `relay.md` listed is closed rather than deferred — see "Out of scope".
- **No redirect, no proxy.** A standby does not forward to the leader or tell an
  app where it is; it refuses, and the app tries the next URL it was given.
- **No election beyond the slot, even with preference.** A priority ("Preference
  and failback") says who _should_ lead when more than one process could; it
  never overrides who _does_. Whoever holds the slot leads until it lets go, and
  the only way a preferred process gets the slot is the one every standby has:
  the leader releases it and the standby's `subscribe` wins. With every priority
  equal — the default — nothing moves back on its own.
- **No HA for Postgres.** A relay pair survives the loss of a relay, not of the
  database. `read-replicas.md` covers reads; a replication slot lives on the
  primary and nowhere else.
- **No load balancing.** Only one relay is ever serving, so there is nothing to
  balance. A pair behind an LB works because the standby fails the health check,
  not because traffic is shared.
- **No more than the client's own reconnect.** Failover is not a new client
  state machine: it is the existing outage, with more than one address to try.

## Approach

### Roles

One process, two states.

- **Leader** — holds the slot, streams, serves WebSocket connections: today's
  relay, unchanged.
- **Standby** — no slot, no stream, listener up. It answers `/healthz` with
  `503 {"role":"standby",…}`, `/metrics` with `200` (an operator wants the
  standby's numbers too), and refuses `/v1/stream` with
  `503 {"error":"not leader"}` — an HTTP response, before any WebSocket
  handshake, so an app spends one round trip and moves on.

**The listener binds once, at start, in either role.** Only the route answers
depend on the role, so promotion never rebinds the port and a readiness probe
works from the process's first second. _Built:_ this became the order in
**both** modes — bind, then take the slot — rather than an HA-only path. A bind
failure now happens before any subscription exists (so there is no consumer to
release), and the held-slot error closes the listener on its way out; every
start-time check of `relay.md` keeps its wording and its exit code.

Authorization runs first in both roles: a missing or wrong token is `401` on a
standby exactly as on a leader, so a rotated token never reads as "not leader".

### Acquisition

The standby loop, every `acquireInterval` (default 1000), on its own ordinary
pooled connection. It is **one loop in either role**: a poll reschedules itself
when it ends, and nothing else starts a poll while one runs — a demotion that
fires mid-poll replaces only a _pending_ poll (backlog B85).

1. `select active_pid from pg_replication_slots where slot_name = $1`.
   - A non-null `active_pid` → stay standby. The pid is logged once per leader,
     not per poll, and is reported by `/healthz` and `/metrics`.
   - No row → the slot does not exist yet; attempt (the fork creates it).
   - Null → attempt.
2. An attempt builds **a fresh `postgres()` instance** and subscribes with
   `{ slot }` exactly as a cold start does.
   - Success → promote.
   - `55006` (`replication slot "…" is active for PID n`) → another process won
     the race. End the instance, stay standby, log once per pid.
   - Anything else — connection refused, authentication, a publication dropped
     under it — → log, end the instance, stay standby, keep polling. **A standby
     never exits on a database error**; only its start-time configuration checks
     exit non-zero.

_Probed, and load-bearing:_

- A held slot **rejects the initial `subscribe`** with `55006` in ~13 ms. The
  fork's backoff loop only runs after an established stream drops, so nothing
  retries on its own.
- A second `subscribe` **on the same instance returns the memoized rejection in
  0 ms**, without contacting the server (the stale pid is still in the message):
  the fork assigns `connection = init(…)` once. A standby that reused its
  instance could never promote — hence a fresh instance per attempt, and ending
  the loser.
- The `active_pid` pre-check is not an optimization, it is hygiene: a bare
  attempt every second writes a server-side `ERROR` to the Postgres log for as
  long as the leader is healthy. The pre-check is one cheap query on a
  connection the process already holds.

_Built:_ **a poll must be cancellable.** The driver answers a refused connection
in milliseconds, but a connection that is **accepted and then dropped** — a
partition, a firewall cutting an established connection — leaves it queueing the
query and retrying the connection forever: `connect_timeout` never fires,
because connecting succeeded. A standby would then wait in silence, never
report, never retry, and block its own shutdown. Each poll is therefore held as
a cancellable query and abandoned after `max(2000, acquireInterval × 3)`:
`cancel()` rejects it at once (57014) and the loop reports and reschedules.
Probed both ways — the hang itself, and that cancelling is what ends it without
an unhandled rejection (ending the pool instead raises one from inside the
driver's own connect retry, which is fatal on Node). The same black hole makes a
**graceful** pool shutdown never return, so a standby's probe pool is destroyed
rather than drained when the process stops; its acquisition has been settled by
then, so nothing in flight is lost.

### Promotion and the takeover grace

A promoted standby starts exactly as a cold start does (`relay.md` step 2): the
slot's confirmed position becomes the replay buffer's `base` and the `head`,
every table is decoded during the grace, and each connecting app replays from
its `since`.

The one difference is the grace's length. `grace` (default 2000, twice the
client backoff cap) becomes a real configuration key rather than a test knob,
and takeover gets its own: **`takeoverGrace`, default 10000**. A failover's
reconnect is slower than a restart's — the app must notice a dead socket, walk
its URL list (or wait out an LB probe interval), and the standby's own poll
precedes all of it.

**Why a current app does not reset.** The relay acks on fan-out, so
`confirmed_flush_lsn ≤ since` for every connected app. The new leader's `base`
is that confirmed position, so rule 1 of `relay.md` "Resumability"
(`since >= base`) holds. During the grace every table is decoded, so each table
is complete from the base, which is at or before `since` — rule 2 holds. Both
rules hold for every app that reconnects inside the grace, which is what
`takeoverGrace` buys.

Two apps still reset once, exactly as they do across a restart today:

- one whose `since` predates the base — it was disconnected long enough for the
  leader to ack past it, or it was closed for `backlog`;
- one whose `since` lags a keepalive advance the watermark had not yet delivered
  (`relay.md` "Position watermark", unchanged).

### Demotion: the stall frame, then the fence

A leader that is not streaming must not keep apps attached. They are not being
invalidated, and under HA someone else may already be serving everyone else.

**The stall frame — both modes, not only HA.** The moment the stream drops, the
relay sends every ready connection

```jsonc
{
  "t": "stalled",
  "reason": "replication stream lost",
  "position": "0/1A2B3C4D"
}
```

and the app reports one `error` per subscription, worded for the relay's own
stream
(`cosmo: the relay's replication stream is down (…) — live results lag
until it is back`).
`position` is the head at the stall and advances the client's resume point under
the same rule a `position` frame does: everything up to the head was decoded and
fanned out. This closes a gap that exists today in both modes — a relay whose
stream is down keeps every socket open and tells nobody.

**One outage, one error.** A stall latches on the socket; the close that follows
a demotion does not report a second error for the same event.

**The stall needs an end.** _Built:_ the design had only the `stalled` frame,
which leaves the app's outage open forever when the relay's own stream simply
comes back — and an open outage means its read cache never admits again. The
relay therefore sends a counterpart when its stream is restored with history
intact:

```jsonc
{ "t": "streaming", "position": "0/1A2B3C4D" }
```

which the app turns into the `resumed: true` of an ordinary reconnect, without a
reconnect. A stream that came back having _lost_ history sends `reset` as
before, and that ends the stall too. Neither frame needs negotiating: the
client's frame switch has no default case, so a v0.4 client ignores both.

**What the stall frame fixes beyond HA.** _Built:_ a relay whose stream is down
told nobody, and an app cannot tell the difference between "no writes" and "no
invalidation" — so its read cache (`read-cache.md`) kept admitting entries that
no mark could ever evict, serving them for a full TTL. The engine's outage path
already empties the store and refuses admission; the frame is what reaches it.
That is why this frame ships in both modes.

**The fence — HA only.** Either signal demotes:

1. **A `55006` from the fork's own reconnect loop.** The fork retries an
   established stream with backoff and reports every failure to `onerror`; once
   that error is "the slot is active for PID n", another process is streaming
   and this one is finished. No extra query and no timer — the error the fork
   already delivers is the whole verdict. _Built:_ the demotion log says only
   that the slot is held by another process; which one is the next standby
   poll's news, and printing it twice would mean parsing a server message for a
   number `/healthz` already reports.
2. **`stallTimeout` (default 30000) with no stream, whatever the cause.** This
   is the partition case: a leader that cannot reach Postgres cannot learn that
   it has been replaced, and its apps must not wait for it. _Built, and the
   reason this signal is not a belt-and-braces one:_ a connection that is
   accepted and then dropped leaves the fork's own reconnect queued rather than
   failing, so in a true partition the `55006` may never arrive at all — the
   timeout is the only signal there is. Signal 1 covers the case where the
   database refuses connections outright, where the fork does report every
   attempt.

Demoting, in order: close every connection with **1012 `failover`** (WebSocket
1012 is Service Restart; the client treats it as an outage and reconnects,
walking its URL list); **end the replication instance**; drop the replay buffer,
the per-table history, the decode union and the head; enter the standby loop.

_Built:_ **shutdown waits for an acquisition in flight.** An attempt is a
`subscribe` in flight; one that resolves after `close()` has run installs a
stream nothing will ever tear down, and the slot stays held by a process that is
gone — which is what an e2e saw as a successor that could never acquire. The
supervisor keeps the attempt's promise and awaits it before it closes anything.

_Probed:_ ending the pool is not housekeeping, it is the fence. `sql.end()` sets
the fork's `ended` flag and stops its reconnect loop; without it the fork would
re-acquire the slot on its own schedule, whenever the new leader let go, and
resume streaming into stale in-memory state — a head and a buffer from before
the gap. A demotion therefore tears everything down, and a promotion rebuilds
from the slot. That is why the two states share no structures.

Without `--ha` nothing above the stall frame happens: sockets stay open,
`/healthz` says 503, and the process waits for its own stream, as today.

### Step-down: a planned handover

Every demotion so far has one trigger: something went wrong. A planned move —
draining a node, rolling a config change, upgrading one process at a time — has
no reason to wait for a stall, and SIGTERM is a blunt instrument for it: it
takes the listener down with the slot, so an app pointed at that URL alone has
nowhere to go until the process comes back.

```sh
curl -fsS -XPOST -H "Authorization: Bearer $COSMO_RELAY_TOKEN" \
  http://relay-a.internal:7433/v1/step-down
# {"role":"standby","slot":"cosmo_relay_cosmo","position":"0/1A2B3C4D"}
```

`POST /v1/step-down` runs exactly the demotion the fence runs — no `stalled`
frame (nothing stalled), every connection closed with 1012 `failover`, the
subscription released and the instance ended, which is what frees `active_pid` —
and then **holds off**: for `stepDownHold` (default 10 s) this process does not
attempt the slot again, so the standby's poll is the one that takes it. After
the hold it polls like any other standby, so a "pair" of one takes its own slot
back rather than leaving the database unrelayed.

The listener stays up throughout, in the standby's role: `/healthz` answers
`503`, `/metrics` reports `role: "standby"`, and `/v1/stream` refuses upgrades
with `503 not leader` — so an app holding both URLs finds the other process on
its first reconnect, which is the same path a failover takes. The response body
carries the position this leader was at: what the next one resumes from, and
what an operator can watch appear in the other process's log.

Two refusals, both `409`, because both mean "this changes nothing":

- **`{"error":"step-down needs --ha"}`** — a process without the flag has no
  acquisition loop, so stepping it down would leave the database with no relay
  at all. Stopping it is the operation that process supports.
- **`{"error":"not leader","leaderPid":…}`** — it is already standing by. An
  operator can therefore POST to every process in the pair and read which one
  acted, without knowing beforehand which leads.

It is a `POST`, not a `GET`: it changes who serves. Like every other endpoint it
takes the token, and it is on the same listener — a second admin port would be a
second thing to secure for one call an operator makes by hand.

### The client: a list of relay URLs

```ts
subscribe: {
  relay: {
    url: ['wss://relay-a.internal/v1/stream', 'wss://relay-b.internal/v1/stream'],
    token: process.env.COSMO_RELAY_TOKEN,
  },
}
```

- `url` widens to `string | string[]`. Every entry must be a `ws:`/`wss:` URL;
  an empty array is a `CosmoError` at `createClient`, as a non-URL entry already
  is. One string behaves exactly as today.
- **A round per attempt.** One attempt tries each URL in order until one
  connects; only when the whole round has failed does the backoff step (the
  fork's `50 << attempt`, capped at 1 s). A `503 not leader` is a failure like
  any other and costs one HTTP round trip.
- **No favourite.** After a failover the old leader is the standby, so
  preferring `url[0]` would add a wasted 503 to every reconnect and a second
  reconnect storm whenever leadership moved back.
- The unreachable-relay setup error names every URL tried, in order, with each
  one's reason. _Built:_ the design had it call out "every URL answered
  `503 not leader`" as the misconfiguration it is; a `WebSocket` client cannot
  see the status of a refused upgrade (the close is a bare 1006), so the message
  instead always asks the third question beside the other two — is `cosmo relay`
  running, does the token match, **and does `subscribe.relay.url` list the
  leader's address**. Pointing an app at a standby alone is the one
  misconfiguration this feature invites, and that is where it is named.
- Everything else is unchanged: `hello` carries the whole table set and every
  registration, so a failover re-declares watches and re-registers footprints
  (`relay-matching.md`) with the new leader without a new mechanism.

### Endpoints, health and metrics

| Endpoint             | Leader streaming | Leader stalled | Standby                                     |
| -------------------- | ---------------- | -------------- | ------------------------------------------- |
| `/healthz`           | `200`            | `503`          | `503`                                       |
| `/metrics`           | `200`            | `200`          | `200` (role, leaderPid, counters)           |
| `/v1/stream`         | upgrade          | upgrade        | `503 {"error":"not leader"}` — no handshake |
| `POST /v1/step-down` | `200`            | `200`          | `409 {"error":"not leader"}`                |

`/healthz`'s body is the same shape in every cell —
`{"role","slot","streaming","connections","leaderPid","priority","peers"}` — so
one probe tells a supervisor both whether to route here and why not, and which
other relays this one can see ("Preference and failback").

`/metrics` gains `role`, `leaderPid` (standby only, from the last poll),
`promotions`, `demotions`, `stalls`, and `roleSince`; with preference,
`instance`, `priority`, `peers`, `failbacks` and `deferrals`. A promoting
standby reports `standby` until its stream is up.

`$metrics().live.relay` gains `url` — the URL currently connected, `null` while
disconnected — and `failovers`, incremented when a connect lands on a different
URL than the previous one.

### Configuration

```jsonc
// cosmo.json
{
  "relay": {
    "ha": true, // stand by instead of exiting when the slot is held
    "acquireInterval": 1000,
    "grace": 2000, // was a test knob; now configurable
    "takeoverGrace": 10000,
    "stallTimeout": 30000,
    "stepDownHold": 10000, // after a step-down, leave the slot alone this long
    "priority": 0, // higher wins; equal is no preference (see below)
    "failbackAfter": 30000 // hand over to a higher priority up this long; 0 disables
  }
}
```

Flags mirror them: `--ha`, `--acquire-interval`, `--grace`, `--takeover-grace`,
`--stall-timeout`, `--step-down-hold`, `--ha-priority`, `--failback-after`.
`priority` is an integer from −999,999,999 to 999,999,999 (negative included —
"never lead if anyone else can" is a legitimate wish for a cross-region spare;
the bound is the nine digits the advertisement below parses, B417: a wider one
advertised a label no peer read, and its relay dropped out of the set);
`failbackAfter` is a non-negative integer, and `0` disables failback while
keeping the acquisition preference. _Built:_ a negative value needs the `=` form
— `--ha-priority=-5`, not `--ha-priority -5` — because `parseArgs` cannot tell a
dashed value from a missing one; it says so itself, and the guide spells it out.
`lingerMs` and `positionDelayMs` stay test knobs — nothing in this spec moves
them.

`--ha --temporary` is refused at start: a temporary slot dies with the session
that made it, so there is nothing for a standby to take over.

### Operating a set

- **Two or more processes, one command.** Identical config, identical flags
  (priority aside); any may lead. A k8s Deployment with `replicas: 2` — or 3 —
  and a readiness probe on `/healthz` works as-is: the standbys fail the probe,
  the Service routes to the leader, and apps need no list. Systemd units on
  separate hosts work too, with every URL in `subscribe.relay.url`.
- **`wal_sender_timeout` is the failover bound**, not `acquireInterval`. A
  leader that stops or crashes releases the slot with its TCP connection —
  _probed at 51 ms_ — but a host that vanishes without closing TCP holds
  `active_pid` until the server times the walsender out, **60 s by default**.
  Lower it on the database if faster failover matters; the guide says so.
- **Both relays must point at the same database, publication and slot.** Two
  relays on two slots are not a pair — they are two decoders, each correct, each
  costing what the relay exists to save.
- **Move leadership on purpose with `POST /v1/step-down`** (above) rather than
  by stopping the leader: the listener stays up to answer `503 not leader`,
  which is how an app holding one URL still gets told to look elsewhere.
- **Pin it somewhere with a priority** ("Preference and failback", below) when
  one placement is better than the others — nearer the database, on the bigger
  machine, in the primary zone. Without one, whoever takes the slot keeps it.

### Preference and failback

Whoever holds the slot leads — that stays the whole election. But a set of
relays is rarely symmetric: one runs in the database's zone and the others are
spares a region away; one is the machine sized for the fan-out and the others
are what was left. After a failover the spare leads, and with equal standing it
keeps leading until it, too, fails. This section lets an operator say which
process _should_ lead, and lets the set move leadership there on its own once
that process is healthy again — without adding a coordinator, a lease, a wire
frame or any state that crosses between processes.

**The priority.** `relay.priority` / `--ha-priority <n>`, an integer of up to
nine digits either side of zero (B417), default `0`. Higher wins; equal is no
preference and is exactly today's behaviour: a set whose members all run the
default cannot tell that this section exists.

**Advertised through Postgres, on connections the processes already hold.**
Every relay process already has two sessions on the primary: the probe
connection its acquisition loop polls on, and — while leading — the walsender
that holds the slot. Each carries an `application_name` of the form

```
cosmo-relay <leader|standby> p=<priority> s=<slot> id=<instance>
```

so `pg_stat_activity` _is_ the membership list: every relay can read who else is
up, what each prefers, and — through the slot's `active_pid` — which of them is
streaming. _Built:_ **`s=` is a fingerprint of the slot name, and it is not
decoration.** `pg_stat_activity` is database-wide, so a second set on a second
slot in the same database is visible to the first; without the slot in the
advertisement a relay would defer to, and hand its slot to, a process that was
never racing it for anything. A set is the processes on **one** slot, so that is
what a peer is matched on. The name itself would not fit beside the rest —
`application_name` is truncated at 63 bytes and a slot name may be 63 — so it
travels as 8 hex characters (FNV-1a); the whole advertisement is at most 55
bytes, the widest priority included. _Built (B416):_ a later 1.x minor may add
trailing `key=value` fields (`[a-z][a-z0-9]*=` and no space in the value), and a
relay reads past the ones it does not know, so the peers of a rolling upgrade
still recognise each other (docs/compatibility.md "Between processes"). The
`cosmo-relay` prefix stays: it is the `LIKE` filter every released relay polls
with. The room a field has is what the bounded priority leaves — eight bytes at
the widest, more for a typical one. The poll's one query re-asserts the name
with `set_config` as it reads the slot and the peers, so a reconnected probe
session is correctly labelled again on its next poll, and the leader's walsender
gets it from the startup packet of the instance built for the attempt. There is
no new connection and no new query: the standby's poll grows two columns, and
under `--ha` the leader runs the same poll on the same cadence (it has to, to
see a standby it should yield to — one query per second on a connection it
already holds).

_Probed_ (Postgres 16.15, the fork, two `REPLICATION` roles without superuser):

- A session's `application_name` is visible to **every** role — it is in the
  column set `pg_stat_activity` does not protect, beside `pid` and `usename`.
  What another role does **not** see is `backend_type`, `state` and
  `state_change`: all `null`. The same role sees everything about its own
  sessions, as does `pg_read_all_stats`.
- _Probed later_ (13.23 and 18.6, B87): a **starting** session shows its
  `application_name` before its first `state_change` — for a few milliseconds a
  same-role session reads exactly like another role's, and on 18 not even its
  `usesysid` is set yet. A null age therefore does not say "another role": the
  poll applies the server's own permission rule to the session's role —
  `pg_has_role(usesysid, 'USAGE') or pg_has_role('pg_read_all_stats',
  'USAGE')`
  — and only a `false` there makes a peer unreadable; `null` (role not known
  yet) is a peer still starting, readable and not yet fresh. Without it, one in
  twenty relay starts beside a polling set drew the another-role warning below,
  once and for good.
- The fork's walsender **carries the startup `application_name`**: it appears in
  `pg_stat_activity` as `backend_type = 'walsender'` with the name intact, and
  in `pg_stat_replication`, and its `pid` is the slot's `active_pid`. The leader
  therefore needs no second connection to advertise; the one that holds the lock
  says who holds it.
- `set_config('application_name', …, false)` in a `select` sticks for the
  session, so the poll re-labels itself for free.
- Twenty `pg_stat_activity` scans took **39 ms** (~2 ms each); the poll's cost
  is unchanged at the resolution a standby cares about.

**Health is freshness.** A standby is healthy when its probe session has run a
query recently: `state_change` is at most `staleAfterMs` old, where
`staleAfterMs = max(2000, 3 × acquireInterval)` — the bound a hung poll is
already cancelled at. That is the health that matters: a process that is polling
the primary every second can take the slot from it; a process whose session is
idle for longer is hung, partitioned or gone, whatever `kill -0` would say about
it. The leader is never judged by freshness — the slot's `active_pid` says who
leads, and a walsender's `state_change` is its start time.

**The role-visibility requirement.** Freshness is exactly the column another
role cannot read. So **every relay of a set runs as one database role** (the
normal deployment: one command, one credential) — or the relay's role is granted
`pg_read_all_stats`. A relay under another role is still seen (its name, so its
priority and id, is public) but its health is not, so it is **ignored for
preference** and named **once** in the log:
`relay <id> (priority n) runs as another database role — its health cannot be
read, so it is ignored for preference`.
Everything else about it — the slot race, the fence, the step-down — works as
before; only the preference is inert towards it.

**Acquisition preference among N.** When the slot is free, a standby that sees
another **healthy** standby with a **strictly higher** priority defers its own
attempt, so the preferred one wins the race when the slot frees. The deferral is
bounded: after `deferMs = staleAfterMs` of deferring with the slot still free,
the standby attempts anyway — the preferred one is up but is not taking it, and
a set with a free slot and nobody streaming is the one state this spec exists to
end. A **dead** preferred standby never costs even that: its sessions leave
`pg_stat_activity` with its TCP connections, or go stale in `staleAfterMs` if
the host vanished, and a peer that is not fresh is not a candidate. Ties fall
back to today's first-come race.

**Failback.** A leader that sees a healthy standby with a strictly higher
priority present for `failbackAfter` (default 30 000) steps down through the
existing step-down path — the same `demote()` plus the same `stepDownHold`
hold-off — so that standby's poll is the one that takes the slot. Nothing about
the handover is new: apps are closed with 1012 `failover`, walk their URL list,
find the new leader and resume from their `since` under the takeover grace, so
**a connected, current app does not reset** — the acceptance the e2e pins.
`failbackAfter: 0` disables failback while keeping the acquisition preference,
for an operator who wants the preferred process to win a race but never wants
leadership to move on its own. The wait exists so a standby that flickers into
view does not cost an outage: thirty seconds of continuous health is the bar.

**Why this cannot ping-pong.** Three facts make a flap impossible:

1. Only a _standby_ with a _strictly higher_ priority moves a leader. Once the
   preferred process leads, no one outranks it, and it stays.
2. The stepping-down leader holds off for `stepDownHold`, and its own deferral
   applies when it polls again: as a standby that sees the preferred process
   leading, it waits (the slot is held); as one that sees the slot still free
   with the preferred process present, it defers for `deferMs` and then takes
   the slot back — one bounded outage, the shape a step-down with no standby
   already has.
3. **A leader hands over to a given standby once.** It remembers **every**
   instance it has yielded to, as a set; if it finds itself leading again with
   one of them still present, that standby was up but could not take the slot,
   and a second hand-over would be a second outage for nothing. Each instance
   leaves the set on its own — when it leads (it did take the slot, later) or
   disappears (it restarted: a new instance id is a new chance) — so one coming
   back does not re-arm the rest. With every outranking standby in the set there
   is no candidate and the leader keeps serving: k standbys that are up but
   cannot take the slot cost at most k hand-overs while they stay up, then none.

   _Built, after review:_ the first version remembered only the instance it had
   yielded to **last**, which does not survive two stuck standbys (up, healthy,
   and unable to acquire — no `REPLICATION`, say). Yielding to the second
   forgets the first, which is a candidate again at the next poll, so the leader
   alternates between them for ever, closing the connected apps once every
   `failbackAfter` and a poll. Replayed over ten minutes of one-second polls,
   the single memory hands over 19 times and the set twice. `decideRole` now
   returns the set to carry to the next poll, already pruned and grown, so the
   whole rule lives in the pure half and the unit suite replays those ten
   minutes.

_Built:_ **the identity is an instance id, not the OS pid.** The brief's `pid=…`
would have been an operator's convenience, but a pid is not unique across the
hosts a set spans, and the e2e runs a whole set in one process. The
advertisement carries `id=<8 hex chars>`, drawn at start; `/healthz` and
`/metrics` report it as `instance`, and the log names peers by it.

**What it costs.** One integer per process, two columns on a query that already
runs, and — under `--ha` — the same query on the leader. No frame, no endpoint,
no file, no shared state.

### Three or more relays

Nothing in the pair's design was a pair: the lock is the slot, every standby
polls it, and the loser of a race learns so from `55006`. The generalization to
N is therefore a set of pins rather than a mechanism, and this section records
them.

- **Exactly one leads.** N processes started together: one wins the slot, N−1
  learn the winner's pid from the pre-check and stand by. The e2e runs a triple
  and asserts one leader, two standbys each naming it, and `peers` on every
  member listing the other two.
- **The client takes N URLs.** `subscribe.relay.url` was already a list; a round
  is N failures, walked in order from the one that last worked, and only a whole
  round takes the backoff. _Built, and worth knowing with more than two:_ **the
  drop of the live socket is the first failure of the round**, so a failover
  tries the other N−1 and then waits out one backoff rather than returning to
  where it started inside the same round. The walk resumes where it stopped, so
  nothing is skipped. `failovers` counts a connect that landed on a different
  URL than the previous one — a move from `a` to `c` is one failover, however
  many refusals lay between, and a reconnect to the same URL is none. Pinned in
  the unit suite with three URLs and in the triple's e2e.
- **Preference is well-defined among N.** Candidates are the healthy standbys
  with a priority strictly above the observer's; the preferred one is the
  highest, and equal highest priorities race as they do today. With
  `L(1), S₁(5), S₂(3)`: L yields, S₂ defers to S₁, S₁ leads. With S₁ dead, S₂
  attempts as soon as S₁ is stale. With `S₁(5), S₂(5)`: L yields, both attempt,
  one wins — and the loser is not a candidate for a second failback, because it
  does not outrank the winner.
- **A lone survivor takes its own slot back.** Whatever N was, a set of one
  behaves as the pair's edge case already did: hold, poll, acquire.
- **`wal_sender_timeout` is still the failover bound**, and now the bound for
  the whole set: however many standbys wait, none can take a slot the server
  still believes a vanished leader holds.

## Decisions

| Decision                | Choice                                               | Why                                                                                                                                                            |
| ----------------------- | ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Election                | The slot itself; `55006` is the verdict              | Postgres already allows exactly one walsender per slot. Any other lock would be a second source of truth that can disagree with the one that matters.          |
| Standby warmth          | Cold — poll, then acquire                            | The slot's retained WAL is the handover, so a warm mirror buys only the apps that were _already behind_ at the failover, at the cost of a second fan-out.      |
| Opt-in                  | `--ha` / `relay.ha`, symmetric                       | Both processes run one command, so a failed-over pair is still a pair. Without the flag a second relay still exits loudly naming the leader's pid.             |
| Acquisition instance    | A fresh `postgres()` per attempt                     | _Probed:_ the fork memoizes the failed connect; a reused instance returns the same rejection forever and could never promote.                                  |
| Pre-check               | `active_pid` query before each attempt               | A bare attempt per second writes a server-side ERROR per second while the leader is healthy. The query is one round trip on a connection already held.         |
| Takeover grace          | Its own key, default 10 s                            | Failover reconnects are slower than restart reconnects (dead socket, URL walk, probe interval). Inside the grace every table is complete from the base.        |
| Stall frame             | Both modes, informational, advances the position     | A relay whose stream is down tells nobody today. The client already reports one error per outage; this gives it the event.                                     |
| Fence signals           | `55006` from the reconnect loop, or `stallTimeout`   | The first is free where the database refuses connections; the second is the partition, where the fork's own reconnect hangs and no error ever arrives.         |
| Demotion teardown       | Close 1012, end the pool, drop all state             | _Probed:_ `sql.end()` is what stops the fork's reconnect loop. Anything less lets a demoted leader silently re-acquire the slot with a stale head.             |
| Standby on `/v1/stream` | `503 not leader`, no handshake                       | One HTTP round trip to move on, and no socket that looks alive but will never carry a frame. A redirect would need the leader to advertise an address.         |
| Client failover         | A round per attempt, no preference                   | Leadership does not return to `url[0]`; preferring it costs a wasted 503 on every reconnect and a second storm on failback.                                    |
| Listener                | Bound once at start, in either role                  | Promotion never rebinds, so there is no window where the port is free and no EADDRINUSE race with the process being replaced.                                  |
| Standby errors          | Never exit; keep polling                             | A standby exists for the case where something is wrong. Only start-time configuration is fatal, as it is for a leader.                                         |
| Hung polls              | Cancelled after `max(2 s, interval × 3)`             | _Probed:_ a connection accepted and then dropped leaves the driver queueing forever, so a poll that cannot be cancelled is a standby that never reports.       |
| One poll at a time      | The running poll schedules the next                  | A stall demotion mid-poll once started a second loop: on recovery the loser's `55006` demoted the winner, whose stream kept the slot (B85).                    |
| Persistent buffer       | Not built — see "Out of scope"                       | The slot re-delivers everything a current app is missing; a file would rescue only apps already behind, and only when both relays share a volume.              |
| Step-down               | `POST /v1/step-down`, the fence's own teardown       | A planned handover and a fence differ in the trigger, not the work; reusing the path means one demotion to reason about and one to test.                       |
| Step-down hold-off      | `stepDownHold`, default 10 s, then poll again        | Without it the stepping-down process races the standby for the slot it just released. After the hold a lone process takes its own slot back.                   |
| Preference              | An integer priority per process; higher wins         | The only question an operator has is "which of these should lead when it can"; one number answers it and the default answers "no preference".                  |
| Advertisement           | `application_name` on the sessions already held      | _Probed:_ the walsender carries the startup name and is the slot's `active_pid`; the poll re-labels the probe with `set_config`. No channel, no frame.         |
| Health                  | `state_change` within `max(2 s, 3 × interval)`       | A standby that polls can take the slot; one that has not polled is hung, partitioned or gone. The same bound the hung poll is cancelled at.                    |
| Role visibility         | One role per set, or `pg_read_all_stats`; else inert | _Probed:_ another role's `application_name` is public but its `state_change` is not — priority is readable, health is not. An unreadable peer is warned once.  |
| Failback                | The step-down path after `failbackAfter`             | A planned handover already exists and is tested with `resets === 0`; a failback is that handover with a different trigger. `0` keeps the acquisition side.     |
| Deferral                | Bounded at `deferMs = staleAfterMs`, then attempt    | A preferred standby that is up and not taking a free slot must not keep the set unrelayed; a dead one leaves or goes stale before the bound is reached.        |
| One hand-over per peer  | Remember every instance yielded to, as a set         | A standby that was present and did not take the slot would otherwise be offered it every `failbackAfter`; one remembered id lets two such alternate.           |
| Slot in the name        | An 8-hex fingerprint of the slot                     | _Built:_ `pg_stat_activity` is database-wide, so two sets sharing a database would otherwise defer and hand over to each other. A set is one slot's processes. |
| Identity                | An 8-hex instance id, not the OS pid                 | _Built:_ pids are not unique across hosts, and the e2e runs a set in one process.                                                                              |

## Edge cases

- **Both processes start at once**: one wins. The loser normally learns it from
  the pre-check (`active_pid`) rather than from `55006`, and logs one line
  naming the winner's pid; losing between the pre-check and `START_REPLICATION`
  is the race the `55006` branch exists for.
- **The slot does not exist yet**: whoever attempts first creates it (the fork's
  `CREATE_REPLICATION_SLOT` / `42710` path); the loser sees `55006` as usual.
- **Leader stopped cleanly (SIGTERM)**: it sends the final `position` to every
  connection and closes with 1001 `shutdown` (unchanged); the slot frees with
  the process, the standby promotes within one poll, and apps that reconnect
  inside the takeover grace resume without a reset.
- **Leader partitioned from Postgres, reachable by apps**: `stalled` at once;
  demotion at `stallTimeout` (or immediately if the fork's retry reaches the
  server and reports `55006`); apps move on the 1012 close.
- **Postgres down for everyone**: the leader stalls and demotes; both processes
  poll; apps report one outage each and retry. When the database returns, one
  wins the race and the other logs its pid.
- **Step-down with no standby running**: the process holds the slot off for
  `stepDownHold` and then takes it back. Apps see one outage instead of waiting
  for an operator — the same shape as a relay restart.
- **Step-down on a process that is not leading**: `409` naming the pid its last
  poll saw; nothing moves, and the operator's script can POST to both.
- **Step-down between `onsubscribe` and the role machine recording the stream**:
  `409`, because there is no stream to release yet; the caller retries. The
  window is one `await` wide.
- **The standby's own connection drops**: it keeps polling; a failed poll is
  logged once, not per interval, and is not an exit.
- **A demoted leader re-acquires later**: allowed and safe — promotion rebuilds
  base, head, buffer and per-table history from the slot, which is exactly why
  demotion drops them.
- **An app configured with one URL that is now the standby**: it gets
  `503 not leader` every round and never connects. The setup error says so in
  those words, naming the missing-leader misconfiguration.
- **An app connected when its leader demotes**: 1012 `failover` is an outage,
  not a reset; no data is lost, because the new leader replays from `since`.
- **Two relays on different slots, both `--ha`**: both lead, each on its own
  slot, each correct and each decoding — not a failure, but not a pair. The
  guide says to check `slot`; `/metrics` reports it. With preference they are
  also **not peers**: the advertisement carries the slot, so neither defers to
  nor hands anything to the other, whatever their priorities.
- **`--ha --temporary`**: refused at start.
- **`--ha` with `--insecure-no-auth`**: allowed on loopback, where a pair on one
  host must use different ports; the app list carries both.
- **Postgres unreachable at process start**: unchanged from today — the
  publication check raises a `CliError` and the process exits non-zero in both
  modes, for the supervisor to restart. Only the **held-slot** check changes
  under `--ha`: it starts a standby instead of exiting.
- **A preferred standby joins a running lower-priority leader**: the leader sees
  it healthy for `failbackAfter`, steps down, holds off; the standby's next poll
  finds the slot free with no one above it and takes it. A connected app follows
  with `resets === 0` (the e2e's acceptance).
- **The preferred process crashes right after the leader stepped down**: its
  sessions vanish; nobody takes the slot during the hold; after it the old
  leader polls, sees no candidate, and takes the slot back — one hold-off of an
  outage, the shape "step-down with no standby" already has.
- **The preferred process is up but cannot take the slot** (its `subscribe`
  fails for a reason its polls do not share): the old leader takes the slot back
  after the hold and remembers the instance; no second hand-over to it until it
  leads or restarts. Logged once.
- **Two standbys share the top priority**: the leader yields, both see a free
  slot with no one strictly above them, both attempt, one wins by `55006`. The
  loser stands by and does not outrank the winner, so nothing moves again.
- **A leader's own priority is raised by a restart**: a restart is a new process
  that starts as a standby (the other holds the slot); the leader sees a
  healthier-placed standby and yields after `failbackAfter`. That is the
  operator's way to move leadership durably: change the priority, restart.
- **`POST /v1/step-down` on the preferred leader**: it hands over and holds off;
  the lower-priority process defers `deferMs` (the preferred one is still
  present) and then takes the slot; after `failbackAfter` of the preferred
  process standing healthy, leadership returns to it. A step-down moves
  leadership for at most one failback period against a priority — to move it for
  longer, stop the process or lower its priority.
- **`failbackAfter: 0`**: the leader keeps the slot with a higher-priority
  standby healthy beside it, indefinitely; its `/metrics` shows the peer. The
  acquisition preference still decides the next free slot.
- **A relay under another database role**: seen (public `application_name`),
  health unreadable, ignored for preference, warned once per instance. It still
  races for the slot exactly as before.
- **A slot of the same name in another database** (B333): slot names are
  cluster-wide, and the default is `cosmo_relay_<publication>`, so two apps on
  two databases of one cluster that both keep the publication `cosmo` share
  `cosmo_relay_cosmo`. The poll reads the slot's database, and a slot that
  belongs to another one fails start on every path — free, held, with or without
  `--ha` — naming both databases and `relay.slot`; a standby that meets it later
  reports it as it does any failed poll. Peers are read from this database's
  sessions only. Before, the second relay was told the slot was held and to pass
  `--ha`, and under `--ha` the two formed one set: a higher priority on the
  second made the first step down to a process that could never take the slot,
  and the first database's apps went dark. The default name stays: an existing
  relay upgraded to a new default would create a new slot and abandon the old
  one, which pins WAL until the disk fills.
- **A stale preferred standby** (its host vanished with the session open): its
  probe session lingers in `pg_stat_activity` idle; after `staleAfterMs` it is
  not fresh, so it is neither yielded to nor deferred to. The e2e pins it by
  black-holing a standby's proxy — the client side torn down, the server side
  left open — and watching the third process take the slot anyway.
- **Without `--ha`**: the process advertises (an operator reading
  `pg_stat_activity` sees `cosmo-relay leader p=… id=…` on its walsender) and
  reads nothing: no poll, no failback, no deferral, exactly as before.

## Interactions

- `relay.md`: the "No high availability in v1" non-goal is amended, and the
  "Relay HA" future-work entry becomes this spec. The `stalled` frame joins the
  wire for both modes; `grace` becomes configuration; the held-slot start error
  keeps its wording without `--ha`.
- `relay-matching.md`: nothing new. Registrations are per connection and a
  reconnect's `hello` carries them all, so a failover re-registers every
  footprint with the new leader through the path a reconnect already uses.
- `durable-slots.md`: unchanged. The slot is still owned by exactly one process
  at a time; HA is about which process that is.
- `subscriptions.md`: unchanged. A failover is an outage plus a resume, both
  already in the transport contract; no matching, walker or emit behavior moves.
- `client-lifecycle.md`: `$disconnect` closes whichever relay socket is open;
  the URL list does not change lifecycle.
- `observability.md`: `$metrics().live.relay` gains `url` and `failovers`; the
  relay's `/metrics` gains the role fields, and with preference `instance`,
  `priority`, `peers`, `failbacks`, `deferrals` (Prometheus:
  `cosmo_relay_priority`, `cosmo_relay_peers`, `cosmo_relay_failbacks_total`,
  `cosmo_relay_deferrals_total`).
- `cli.md`: new `relay` flags and `cosmo.json#relay` keys, `--ha-priority` and
  `--failback-after` among them.
- `read-replicas.md`: untouched — the barrier is still the frame's end LSN,
  whichever relay sent it.

## Out of scope / future work

- **Warm mirror standby — parked on evidence any deployment can gather.** The
  standby would tail the leader's fan-out over a `mirror` connection, so its
  replay buffer and per-table history are a copy of the leader's and even an app
  that was _already behind_ at the failover survives it without a reset. Costs a
  protocol addition, a second write per frame, and a mirror path that must not
  drift. The number that decides it is already exposed: watch
  `$metrics().live.relay.resets` against `failovers` on the apps. A current app
  resets on failover only in the two residual cases "Promotion" names, so
  `resets` staying at zero while `failovers` climbs means the slot's retained
  WAL is doing the handover and a mirror would buy nothing. If `resets` is
  non-zero across failovers **and** the refresh bursts it causes are felt, a
  mirror is the answer, and this is the bullet to reopen.
- **Persistent replay buffer — closed, not deferred.** `relay.md` listed a
  file-backed ring so a relay restart with more retained than the grace covers
  would not reset. The slot makes it nearly redundant: everything a connected,
  current app has not seen is WAL the slot retains and re-delivers to the next
  leader, which the takeover grace decodes and replays. What a file would add is
  the apps that were _already behind_ at the failover (disconnected, or closed
  for `backlog`), and only when both processes share a volume — while the other
  residual reset, a `since` lagging a keepalive advance, is not a buffering
  problem at all. A reset is correct over-invalidation, so the trade is a
  crash-safe on-disk ring against one refresh burst for apps that were already
  behind. Reopen if a deployment shows those resets mattering.
- ~~**A step-down endpoint** (`POST /v1/step-down`) for planned maintenance~~ —
  **landed 2026-09-16** ("Step-down: a planned handover", above): the fence's
  own teardown behind an authenticated `POST`, followed by a hold-off so the
  standby is the process that takes the slot.
- ~~**Failback and preference**: pinning leadership to a particular process or
  zone once it is healthy again~~ — **landed 2026-09-18** ("Preference and
  failback", above): an integer priority advertised through `application_name`
  on the sessions each process already holds, a bounded acquisition deferral,
  and a failback through the step-down path.
- ~~**Three or more relays**: nothing prevents it — all but one stand by — but
  only a pair is specified and tested~~ — **landed 2026-09-18** ("Three or more
  relays", above): specified as a set, preference well-defined among N, a triple
  in the e2e.

## Runtime notes

- Modules. `src/cli/relay.ts` grows the role machine: a `Supervisor` that owns
  the probe instance, the acquisition loop (cancellable, bounded), promotion,
  the fence, the step-down (`stepDown()`: the same `demote()`, plus a
  `holdUntil` the acquisition timer reads) and an ordered shutdown, and wires
  the fork's `onerror` to both `relay.streamLost` and that fence. The core
  reaches the step-down through `RelayOptions.stepDown`, which `startRelay`
  passes only under `--ha`. `src/relay/mod.ts` gains `role`, `demote()`,
  `observeLeader()`, the standby route answers and the new counters;
  `streamLost` sends the `stalled` frames and `streamUp` the `streaming` one,
  and `start(position, grace)` takes the grace to use, so promotion differs from
  a cold start by one argument. `src/client/wire.ts` gains the two frame types
  (the client's frame switch has no `default`, so an older client ignores them —
  neither needs negotiating). `src/client/relay.ts` gains the URL round, the
  stall latch and the three counters; `src/client/transport.ts` +
  `src/client/live.ts` the sink's message override and the outage closing on
  `reset`; `src/cli/config.ts` + `src/cli/main.ts` the five keys and their
  flags; `src/types/client.ts` the widened `url` and the metric fields.
- The two roles share no structures, so `demote()` must leave the core in the
  state a fresh process has — the unit suite asserts that by promoting a demoted
  core and comparing `/metrics` against a fresh one.
- The step-down endpoint builds its response body **before** calling the
  handler: the demotion resets the head it reports.
- Tests. **Unit** (no Postgres): the standby route table (503 shapes, health and
  metrics by role, 401 before 503, 404 before the role); demote closing every
  connection with 1012 and leaving the state a fresh process has, then promoting
  again on a longer grace; a demote that never led saying nothing; the client's
  stall latch (one outage for the stall and the close that follows, `streaming`
  ending it); its URL round (each URL once per attempt, backoff only after a
  whole round, `url` / `failovers`); the list's validation. **E2e**
  (`tests/integration/relay_ha_test.ts`, a real pair in-process against the
  scratch database, on Deno and Node): a slot belonging to another database as a
  loud start failure, free or held by that database's relay, with and without
  `--ha` (B333); `--ha --temporary` refused; exactly one of two `--ha` processes
  leads while the other reports the leader's pid and refuses the upgrade; a
  client holding both URLs finds the leader; **the handover with
  `resets === 0`** while `reconnects` and `failovers` move and a write committed
  during the gap still invalidates — the acceptance, since it is the only proof
  the handover kept history; and both fences behind a TCP proxy the test
  controls, which is what makes a partition deterministic: cutting it stalls the
  leader (the app hears it), the standby promotes, resuming it lets the old
  leader's own reconnect find `55006` and demote; then a second leader with a
  short `stallTimeout` demoting on the timeout alone, its app closed with 1012
  `failover`, the failing poll reported once, and the demoted process
  re-acquiring the slot when the database comes back. **Step-down**: the
  endpoint's two refusals (no `--ha`, and a standby) in the unit route table,
  and in the pair's e2e a `POST /v1/step-down` that hands leadership over with
  `resets === 0` on a connected client — the same acceptance the fence has —
  while the stepped-down process stands by for its hold and the standby's
  `/metrics` reports the promotion.
- **Preference (2026-09-18).** `src/relay/preference.ts` is the pure half:
  `advertise` / `parseAdvertisement` (the `application_name` round trip —
  garbage in is `null` out), `summarizePeers` (sessions grouped by instance id
  into `Peer`s: priority, advertised role, pids, age, `fresh`, `leading` from
  the slot's `active_pid`, `readable`), and
  `decideRole(self, peers, slotHeld,
  now, timing, clock)` — every rule above
  as one function over plain values, returning the verdict and what to carry to
  the next poll (the clock, and `yieldedTo` pruned by `stillYielded` and grown
  by a hand-over), so the unit suite pins it exhaustively without a clock or a
  database. The `Supervisor` in `src/cli/relay.ts` owns the impure half: the
  poll is one query returning the slot **and** the peers with `set_config`
  riding along (`observe()`); `attempt()` consults the verdict before
  subscribing and answers `deferred` beside `held`; the tick runs in **both**
  roles under `--ha` — a leader's tick observes and may `stepDown()` through the
  existing path (`failbacks` counted); the instance built for an attempt carries
  the leader advertisement in its startup `connection`. The core
  (`src/relay/mod.ts`) gains `instance`, `priority`, `observePeers()`,
  `noteDeferral()`, `noteFailback()`, the fields on `/healthz` and `/metrics`
  and the four Prometheus families. `src/cli/config.ts` + `main.ts` the two keys
  and flags (`priority` an integer, bounded to nine digits by B417;
  `failbackAfter` ≥ 0 — a new `integerFlag` beside `byteFlag`).
- Tests for preference. **Unit** (`tests/unit/relay_preference_test.ts`, no
  Postgres): the advertisement round trip and its rejections; peer summary (self
  excluded, sessions grouped, the walsender's pid making `leading`, freshness at
  the bound, an unreadable peer); `decideRole` over every branch — no
  candidates, an equal priority, a higher but stale one, a higher one leading,
  failback disabled, the timer running out, `yieldedTo` excluded, the standby's
  wait / attempt / defer / exhausted; two stuck standbys replayed over ten
  minutes of polls (two hand-overs, then none; one more when a peer leaves and
  comes back), and `stillYielded` forgetting a peer that leaves or leads and
  keeping one that only went stale; the health and metrics fields and the
  exposition's new families; the client's round with three URLs. **E2e**
  (`tests/integration/relay_ha_preference_test.ts`, ports 7600–7699): a triple
  where exactly one leads and each member lists the other two; a preferred
  standby joining a lower-priority leader and taking over inside `failbackAfter`
  with `resets === 0` on a connected client, then no further movement for two
  more periods (no flap); `failbackAfter: 0` leaving the leader alone; a stale
  preferred standby (black-holed proxy) not blocking a third process's
  acquisition; the two flags' validation. The pair's e2e passes untouched.
- Coverage: `src/relay/` and `src/cli/` are gated at 100 % line and branch; the
  new paths join it. The Node listener halves stay `deno-coverage-ignore` ranges
  exercised by `pnpm test`, as today.
