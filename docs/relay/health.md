# The relay: Health and metrics

Part of [The relay](README.md).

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
[Observability](../observability/README.md)).

## What you take on

- **One relay per slot, kept running.** Exactly one process may own the slot;
  run it under a supervisor that restarts it. While it is down, every app's live
  results lag and each subscription reports one `error`; when it is back they
  resume. There is no failover to a direct slot — that would quietly bring back
  the per-instance cost the relay removes. For failover without waiting for a
  restart, run two with `--ha`
  ([Running a set](failover.md#running-a-set-failover)).
- **The slot's WAL retention**, as for any durable slot: while the relay is down
  the server keeps WAL for it. Drop it with `subscription-setup
  --drop-slot`
  when the relay is retired, and watch `pg_replication_slots.wal_status` as you
  would for any slot ([Durable slots](../durable-slots.md)).
- **The token's rotation**: both sides read it from the environment at start;
  restart the relay, then the apps.
- **Backend only.** The wire is a WebSocket so serverless and edge runtimes can
  consume it, but a browser must not: the token grants every row change of the
  database.
