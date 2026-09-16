# Relay HA — a standby that takes the slot

> **Status (2026-09-15).** **Implemented.** `relay.md` shipped exactly one relay
> per slot ("No high availability in v1"); this spec makes a pair of relay
> processes interchangeable, with the replication slot itself as the lock. It
> changes no invalidation semantics: a failover is an outage and a resume, both
> already in the contract. Paragraphs marked _probed_ record what the fork and
> the server actually do, measured before the design was fixed; paragraphs
> marked _built_ record where the build settled a detail differently.

## Overview

`cosmo relay` is a single point of failure. While it is down every relay-mode
app degrades loudly and correctly — one `error` per outage, live results lag —
and recovers when a supervisor restarts it. That is honest, but it makes the
relay the one cosmo component an operator cannot lose, and the fix is not a
second decoder: two relays on two slots would decode the WAL twice, which is the
cost the relay exists to remove.

This spec runs **two processes on one slot**: both start with `--ha`, exactly
one holds the slot and serves apps, the other waits and takes over when the
first lets go. There is no coordinator, no quorum, no lease. Postgres allows one
walsender per replication slot and says so with SQLSTATE `55006` — that is the
lock, and it is the only one.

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
- **No automatic failback, no preferred leader.** Whoever holds the slot leads.
  After a failover the old leader is the standby; nothing moves back on its own.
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

The standby loop, every `acquireIntervalMs` (default 1000), on its own ordinary
pooled connection:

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
a cancellable query and abandoned after `max(2000, acquireIntervalMs × 3)`:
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

The one difference is the grace's length. `graceMs` (default 2000, twice the
client backoff cap) becomes a real configuration key rather than a test knob,
and takeover gets its own: **`takeoverGraceMs`, default 10000**. A failover's
reconnect is slower than a restart's — the app must notice a dead socket, walk
its URL list (or wait out an LB probe interval), and the standby's own poll
precedes all of it.

**Why a current app does not reset.** The relay acks on fan-out, so
`confirmed_flush_lsn ≤ since` for every connected app. The new leader's `base`
is that confirmed position, so rule 1 of `relay.md` "Resumability"
(`since >= base`) holds. During the grace every table is decoded, so each table
is complete from the base, which is at or before `since` — rule 2 holds. Both
rules hold for every app that reconnects inside the grace, which is what
`takeoverGraceMs` buys.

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
2. **`stallTimeoutMs` (default 30000) with no stream, whatever the cause.** This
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
and then **holds off**: for `stepDownHoldMs` (default 10 s) this process does
not attempt the slot again, so the standby's poll is the one that takes it.
After the hold it polls like any other standby, so a "pair" of one takes its own
slot back rather than leaving the database unrelayed.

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
`{"role","slot","streaming","connections","leaderPid"}` — so one probe tells a
supervisor both whether to route here and why not.

`/metrics` gains `role`, `leaderPid` (standby only, from the last poll),
`promotions`, `demotions`, `stalls`, and `roleSince`. A promoting standby
reports `standby` until its stream is up.

`$metrics().live.relay` gains `url` — the URL currently connected, `null` while
disconnected — and `failovers`, incremented when a connect lands on a different
URL than the previous one.

### Configuration

```jsonc
// cosmo.json
{
  "relay": {
    "ha": true, // stand by instead of exiting when the slot is held
    "acquireIntervalMs": 1000,
    "graceMs": 2000, // was a test knob; now configurable
    "takeoverGraceMs": 10000,
    "stallTimeoutMs": 30000,
    "stepDownHoldMs": 10000 // after a step-down, leave the slot alone this long
  }
}
```

Flags mirror them: `--ha`, `--acquire-interval`, `--grace`, `--takeover-grace`,
`--stall-timeout`, `--step-down-hold`. `lingerMs` and `positionDelayMs` stay
test knobs — nothing in this spec moves them.

`--ha --temporary` is refused at start: a temporary slot dies with the session
that made it, so there is nothing for a standby to take over.

### Operating a pair

- **Two processes, one command.** Identical config, identical flags; either may
  lead. A k8s Deployment with `replicas: 2` and a readiness probe on `/healthz`
  works as-is: the standby fails the probe, the Service routes to the leader,
  and apps need no list. Two systemd units on two hosts work too, with both URLs
  in `subscribe.relay.url`.
- **`wal_sender_timeout` is the failover bound**, not `acquireIntervalMs`. A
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

## Decisions

| Decision                | Choice                                               | Why                                                                                                                                                       |
| ----------------------- | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Election                | The slot itself; `55006` is the verdict              | Postgres already allows exactly one walsender per slot. Any other lock would be a second source of truth that can disagree with the one that matters.     |
| Standby warmth          | Cold — poll, then acquire                            | The slot's retained WAL is the handover, so a warm mirror buys only the apps that were _already behind_ at the failover, at the cost of a second fan-out. |
| Opt-in                  | `--ha` / `relay.ha`, symmetric                       | Both processes run one command, so a failed-over pair is still a pair. Without the flag a second relay still exits loudly naming the leader's pid.        |
| Acquisition instance    | A fresh `postgres()` per attempt                     | _Probed:_ the fork memoizes the failed connect; a reused instance returns the same rejection forever and could never promote.                             |
| Pre-check               | `active_pid` query before each attempt               | A bare attempt per second writes a server-side ERROR per second while the leader is healthy. The query is one round trip on a connection already held.    |
| Takeover grace          | Its own key, default 10 s                            | Failover reconnects are slower than restart reconnects (dead socket, URL walk, probe interval). Inside the grace every table is complete from the base.   |
| Stall frame             | Both modes, informational, advances the position     | A relay whose stream is down tells nobody today. The client already reports one error per outage; this gives it the event.                                |
| Fence signals           | `55006` from the reconnect loop, or `stallTimeoutMs` | The first is free where the database refuses connections; the second is the partition, where the fork's own reconnect hangs and no error ever arrives.    |
| Demotion teardown       | Close 1012, end the pool, drop all state             | _Probed:_ `sql.end()` is what stops the fork's reconnect loop. Anything less lets a demoted leader silently re-acquire the slot with a stale head.        |
| Standby on `/v1/stream` | `503 not leader`, no handshake                       | One HTTP round trip to move on, and no socket that looks alive but will never carry a frame. A redirect would need the leader to advertise an address.    |
| Client failover         | A round per attempt, no preference                   | Leadership does not return to `url[0]`; preferring it costs a wasted 503 on every reconnect and a second storm on failback.                               |
| Listener                | Bound once at start, in either role                  | Promotion never rebinds, so there is no window where the port is free and no EADDRINUSE race with the process being replaced.                             |
| Standby errors          | Never exit; keep polling                             | A standby exists for the case where something is wrong. Only start-time configuration is fatal, as it is for a leader.                                    |
| Hung polls              | Cancelled after `max(2 s, interval × 3)`             | _Probed:_ a connection accepted and then dropped leaves the driver queueing forever, so a poll that cannot be cancelled is a standby that never reports.  |
| Persistent buffer       | Not built — see "Out of scope"                       | The slot re-delivers everything a current app is missing; a file would rescue only apps already behind, and only when both relays share a volume.         |
| Step-down               | `POST /v1/step-down`, the fence's own teardown       | A planned handover and a fence differ in the trigger, not the work; reusing the path means one demotion to reason about and one to test.                  |
| Step-down hold-off      | `stepDownHoldMs`, default 10 s, then poll again      | Without it the stepping-down process races the standby for the slot it just released. After the hold a lone process takes its own slot back.              |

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
  demotion at `stallTimeoutMs` (or immediately if the fork's retry reaches the
  server and reports `55006`); apps move on the 1012 close.
- **Postgres down for everyone**: the leader stalls and demotes; both processes
  poll; apps report one outage each and retry. When the database returns, one
  wins the race and the other logs its pid.
- **Step-down with no standby running**: the process holds the slot off for
  `stepDownHoldMs` and then takes it back. Apps see one outage instead of
  waiting for an operator — the same shape as a relay restart.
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
  guide says to check `slot`; `/metrics` reports it.
- **`--ha --temporary`**: refused at start.
- **`--ha` with `--insecure-no-auth`**: allowed on loopback, where a pair on one
  host must use different ports; the app list carries both.
- **Postgres unreachable at process start**: unchanged from today — the
  publication check raises a `CliError` and the process exits non-zero in both
  modes, for the supervisor to restart. Only the **held-slot** check changes
  under `--ha`: it starts a standby instead of exiting.

## Interactions

- `relay.md`: the "No high availability in v1" non-goal is amended, and the
  "Relay HA" future-work entry becomes this spec. The `stalled` frame joins the
  wire for both modes; `graceMs` becomes configuration; the held-slot start
  error keeps its wording without `--ha`.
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
  relay's `/metrics` gains the role fields.
- `cli.md`: new `relay` flags and `cosmo.json#relay` keys.
- `read-replicas.md`: untouched — the barrier is still the frame's end LSN,
  whichever relay sent it.

## Out of scope / future work

- **Warm mirror standby.** The standby tails the leader's fan-out over a
  `mirror` connection, so its replay buffer and per-table history are a copy of
  the leader's and even a lagging app survives a failover without a reset. Costs
  a protocol addition, a second write per frame, and a mirror path that must not
  drift. Worth building only if failover resets are observed to hurt.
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
- **Failback and preference**: pinning leadership to a particular process or
  zone once it is healthy again.
- **Three or more relays**: nothing prevents it — all but one stand by — but
  only a pair is specified and tested.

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
  and `start(position, graceMs)` takes the grace to use, so promotion differs
  from a cold start by one argument. `src/client/wire.ts` gains the two frame
  types (the client's frame switch has no `default`, so an older client ignores
  them — neither needs negotiating). `src/client/relay.ts` gains the URL round,
  the stall latch and the three counters; `src/client/transport.ts` +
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
  loud start failure; `--ha --temporary` refused; exactly one of two `--ha`
  processes leads while the other reports the leader's pid and refuses the
  upgrade; a client holding both URLs finds the leader; **the handover with
  `resets === 0`** while `reconnects` and `failovers` move and a write committed
  during the gap still invalidates — the acceptance, since it is the only proof
  the handover kept history; and both fences behind a TCP proxy the test
  controls, which is what makes a partition deterministic: cutting it stalls the
  leader (the app hears it), the standby promotes, resuming it lets the old
  leader's own reconnect find `55006` and demote; then a second leader with a
  short `stallTimeoutMs` demoting on the timeout alone, its app closed with 1012
  `failover`, the failing poll reported once, and the demoted process
  re-acquiring the slot when the database comes back. **Step-down**: the
  endpoint's two refusals (no `--ha`, and a standby) in the unit route table,
  and in the pair's e2e a `POST /v1/step-down` that hands leadership over with
  `resets === 0` on a connected client — the same acceptance the fence has —
  while the stepped-down process stands by for its hold and the standby's
  `/metrics` reports the promotion.
- Coverage: `src/relay/` and `src/cli/` are gated at 100 % line and branch; the
  new paths join it. The Node listener halves stay `deno-coverage-ignore` ranges
  exercised by `pnpm test`, as today.
