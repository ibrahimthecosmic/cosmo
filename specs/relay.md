# Relay — one replication slot per database, fanned out to app instances

> **Status (2026-09-06).** Step 1 (the narrow publication, the widened runtime
> check) is **implemented**. Step 2 (`cosmo relay`) is **deferred**: designed
> here, not built — it pays off only past roughly ten live-query instances per
> database, for serverless consumers, or where app roles must not hold
> `REPLICATION`. Everything from "The fork's contract" down is the plan for when
> one of those arrives.

## Overview

Every cosmo client that runs a live query holds its own logical replication slot
on a `FOR ALL TABLES` publication (`subscriptions.md` "Transport"). That is the
transport's scaling ceiling: N app instances are N logical decoders on the
server, each decoding the whole WAL and each receiving every row change of every
table, watched or not. It also excludes any deployment that cannot hold a
long-lived replication connection — serverless functions and edge workers — and
it makes every app's database role need `REPLICATION`.

This spec changes the transport in two steps that leave the matching, throttle,
emit and durable-slot contracts untouched:

1. **A narrow publication.** `cosmo subscription-setup` publishes the tables the
   models cover — computed from the metadata artifact — instead of every table,
   and reconciles the publication on every run (`ADD TABLE` / `DROP TABLE`).
   Unmodeled tables are never decoded for cosmo again, and partitioned models
   start receiving their changes under the parent's name.
2. **`cosmo relay`.** One process per database owns one durable slot, decodes
   the stream once, and fans each committed transaction out over WebSocket to
   the app instances that watch a table it touched. An app instance in relay
   mode holds no slot, needs no `REPLICATION` privilege, and reconnects to the
   relay the way it reconnects to Postgres today: one `error` per outage, a
   reset only when history is genuinely gone.

The relay is a transport, not an index. It knows which tables each connection
watches and nothing about queries; the trie, share groups and refresh logic stay
in the app (`subscription-index.md`). Moving matching into the relay is recorded
as future work, not built.

## Goals

- **One decoder per database.** With the relay, the server runs one logical
  decoder for cosmo however many app instances exist; adding an instance adds a
  socket, not a walsender.
- **Same guarantees at the app.** A relay-mode client keeps every property of
  `subscriptions.md`: per-transaction delivery with the top-level xid, commit
  order, `abort` markers, `truncate`, `old` images and TOAST `undefined`, parser
  parity, redundant-mark dedup by snapshot, count reuse. No existing pin changes
  for a client that does not use the relay.
- **Never under-invalidate.** A change to a watched table reaches the app or the
  app resets; the relay never silently drops a transaction an app might need.
- **Loud degradation.** A dead relay, a slow app, a lost slot, a missing table
  in the publication — each is reported once, with the fix, to the party that
  can act on it.
- **Fewer privileges for apps.** An app in relay mode talks to Postgres only
  through its ordinary pool; the relay is the only holder of `REPLICATION`.

## Non-goals

- **No matching in the relay.** Registrations, the trie, footprints and share
  groups stay per client. Table-level filtering is the relay's whole knowledge
  of what apps want. (Step 3 of the backlog item — "move the trie into the
  relay" — would ship registrations upstream and is deferred; see "Future
  work".)
- **No rows retained, no result state.** The relay buffers _changes_ (recent
  transactions, bounded by bytes) for reconnect replay; it never holds query
  results, and the app never applies replayed changes to rows
  (`subscriptions.md` "The tree holds no rows").
- **No high availability in v1.** Exactly one relay per slot; if it is down,
  apps degrade loudly and recover when it returns. A supervisor restarts it;
  leader election is not built.
- **No fallback to a direct slot.** A relay-mode client that cannot reach the
  relay does not open its own replication connection — that would silently
  reintroduce the per-instance cost this spec removes.
- **No browser consumers.** The wire is WebSocket so serverless and edge
  runtimes can consume later without a wire change, but only Node and Deno are
  shipped and tested; a browser would need a per-user authorization story this
  spec does not have.
- **No TLS termination in the relay.** It listens on plain HTTP behind a
  TLS-terminating proxy (or on loopback).
- **No per-row events, no deltas** — unchanged from `subscriptions.md`.

## Approach

### Step 1 — the narrow publication

`cosmo subscription-setup` computes the **model table set** from the metadata
artifact (`cosmo.json#metadata`, the module `generate` wrote): every model of
kind `table` or `partitionedTable`, plus every i18n shadow table. Views and
materialized views are skipped (they cannot be published; matviews are already
outside replication — `subscriptions.md`). The command then reconciles:

- **No publication** → `CREATE PUBLICATION <name> FOR TABLE <t1>, <t2>, …` with
  `publish_via_partition_root = true`. An empty model set (no metadata yet) is
  an error naming `cosmo generate`, unless `--all-tables` is passed, which
  creates the pre-B22 `FOR ALL TABLES` publication and skips reconciliation.
- **Publication exists, table-list form** → diff `pg_publication_tables` against
  the model set. `ALTER PUBLICATION … ADD TABLE` for each missing table,
  `DROP TABLE` for each published table no model covers, and the
  `publish_via_partition_root` option set if unset. Every change is logged;
  nothing is silent. A table in the model set that does not exist in the
  database (metadata ahead of the schema) is reported and skipped.
- **Publication exists, `FOR ALL TABLES`** → reported and left alone. With
  `--narrow` the command drops and recreates it as the table-list form (Postgres
  cannot alter between the two forms). Dropping a publication that a slot is
  streaming makes that walsender fail; every consumer reconnects and, on a
  durable slot, resumes — the same outage handling as any other stream loss.

`--replica-identity-full`, `--tenant-key` and `--drop-slot` keep their existing
behavior (`cli.md`); `--drop-slot` still runs alone.

**Partitioned models.** `publish_via_partition_root = true` makes changes to
partition leaves arrive under the parent's relation name, which is the name the
trie keys by (`schema.table` from metadata). Under the old `FOR ALL TABLES`
publication they arrive under the leaf's name and a live query on a partitioned
model never sees them — a latent gap the narrow publication closes. The matcher
needs nothing new: the parent's column list is the leaf's.

**Runtime verification widens.** The lazy check at first `subscribe()` (today:
"does the publication exist") also reads the publication's table list
(`pg_publication_rel`) for every publishable model table when the transport
starts, so a model added after the last `subscription-setup` fails loudly with
the exact command instead of never refreshing: a live query on a table found
missing re-checks it once (the operator may have reconciled since) and errors
while it is still absent; queries on published tables are unaffected. One
statement per client at start, none per subscription; `FOR ALL TABLES`
publications skip it. Both direct and relay-mode clients run it against their
own pool.

### The fork's contract (**shipped in fork 3.8.0**, tracked there)

Two additions to `sql.subscribe('transaction')`, both instance options. Both
landed in fork 3.8.0 — issues
[#4](https://github.com/ibrahimthecosmic/postgres/issues/4) and
[#5](https://github.com/ibrahimthecosmic/postgres/issues/5) — and cosmo pins
that release, so nothing in this section waits on the driver any more.
`subscribe_raw` is the relay's alone; `subscribe_tables` is already used in
direct mode (`subscriptions.md` "Transport filtering"):

1. **`subscribe_tables`**: an array of `schema.table` names or a predicate
   `(schema, table) => boolean`. Insert/update/delete messages whose relation
   fails the predicate are skipped **before tuple decode**; `truncate` keeps
   only the passing relations and is skipped when none pass. A transaction all
   of whose changes were skipped still fires (empty iterator, then COMMIT) so
   the relay's position watermark advances. The relay derives the list from the
   watch sets of its connections (union), so the fork never decodes a tuple no
   app wants even if the publication is broader than the model set. That union
   moves as connections come and go, which is why the predicate form is asked
   **per change** rather than once per relation (fork ≥ 3.8.1): pgoutput
   announces a relation once per session, so a remembered verdict would freeze
   the relay's watch set at whatever it was when each table first changed.
2. **`subscribe_raw: true`**: rows are delivered undecoded — each column value
   is the pgoutput text (`string`), SQL `null`, or `undefined` for an unchanged
   TOASTed column — and `relation.columns[i].type` / `.atttypmod` carry the type
   OIDs as today. No parser runs in the fork.

Everything else (`slot`, `onsubscribe({ resumed })`, the promise-as-ack, lost
slot recreation, keepalive advance, backpressure) is used as `durable-slots.md`
describes.

### Step 2 — `cosmo relay`

```sh
cosmo relay                              # reads cosmo.json#relay + url
cosmo relay --listen 0.0.0.0:7433 --slot cosmo_relay_cosmo
```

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

The relay process, on start:

1. Resolves config; flags override file keys. The token is `env:`-indirected
   like `url`; a literal token in `cosmo.json` is rejected (credentials never
   live in the file — `cli.md`). Without a token the process refuses to start
   unless `--insecure-no-auth` is passed, and then it refuses any `listen`
   address that is not loopback.
2. Connects with `max: 1`, verifies the publication exists, verifies the slot is
   not held (`pg_replication_slots.active_pid`, the `durable-slots.md` check,
   worded for a relay: "another relay is running"), and subscribes with
   `{ slot, subscribe_raw: true, subscribe_tables: <union of watch sets> }`. The
   slot is durable by default — exactly one relay owns it, so the "no default
   slot name" rule of `durable-slots.md` (which exists to stop every ad-hoc
   client from leaking a WAL-pinning slot) does not apply; the name is
   `cosmo_relay_<publication>` unless overridden. `--temporary` opts into a
   temporary slot for development. Removal stays
   `cosmo subscription-setup --drop-slot <name>`.
3. Listens. Logs one line per lifecycle event (started, slot resumed/created,
   connection opened/closed with reason, stream lost/restored) to stderr as
   structured text; never per transaction.

**Ack.** The relay's consume handler, per transaction: reads the iterator to
COMMIT, encodes one frame, appends it to the replay buffer, writes it to every
connection whose watch set intersects the transaction's tables, and then
resolves. **Resolution is the slot ack** (`durable-slots.md` "Ack discipline"):
written-to-socket is delivery. A connection that cannot take the frame is closed
(below), never waited for, so no app instance can stall the slot. Streamed
transactions (`info.streaming`) are buffered relay-side and forwarded whole at
COMMIT; a transaction aborted before commit is dropped.

**Replay buffer.** The relay keeps the most recent committed frames, oldest
evicted first, bounded by `replayBytes`, each keyed by its commit LSN. A
connecting app sends the LSN of the last frame it applied; if that LSN is at or
after the buffer's floor, the relay replays the frames after it (filtered by the
new watch set) and reports `resumed: true`; if it is older than the floor, or
the app has none, `resumed: false`. The buffer holds changes, not results, and
is lost with the process: after a relay restart every app resets once.

**Filtering and the position watermark.** An app declares the tables it watches
(the trie's table set, `schema.table` names) and updates the declaration as the
trie gains or loses tables. A transaction goes to a connection only if it
touches one of that connection's tables — `truncate` and `abort` markers follow
the transaction. Because filtered-out transactions still advance the slot, the
relay sends a **`position`** frame (the LSN alone) whenever a transaction was
withheld from a connection and no frame has been sent to it for 5 seconds, and
on every keepalive: the app's resume point tracks the stream even when nothing
it watches changes, so a reconnect after a quiet hour resumes instead of
resetting.

**Watch acknowledgement.** The relay answers every `watch` frame with `watching`
carrying the position at which the new set took effect. The client waits for
that acknowledgement before the initial run of a subscription that introduced a
table new to the connection; subscriptions on already-watched tables run at
once. This closes the one race the extra hop adds — a transaction committing
after the initial run's snapshot but reaching the relay before the watch update
— at the cost of one round trip per newly watched table per connection, i.e. a
handful per process lifetime.

**Slow connections.** Each connection's unsent backlog is capped at
`socketBytes`; exceeding it closes the socket with reason `backlog`. The app
reconnects and resumes from the buffer or resets. The relay never applies
backpressure to the walsender on behalf of one app; the fork's own high-water
mark still bounds the relay's memory against the server.

**Relay-side stream loss.** When the relay's own replication stream drops, it
keeps its sockets open. If the slot resumes (`resumed: true`) nothing is sent —
the gap arrives as ordinary transactions. If the slot was recreated
(`resumed: false`, lost history), the relay sends a **`reset`** frame to every
connection and clears the replay buffer; each app marks everything stale once.
Only lost history reaches the apps as an event; a plain relay↔Postgres reconnect
is invisible to them.

**Endpoints**, all on the listener, all requiring the token:

- `GET /v1/stream` → WebSocket upgrade (the transport).
- `GET /healthz` → `200 {"slot":"…","streaming":true,"connections":3}` while the
  slot is streaming, `503` otherwise (a supervisor's readiness probe).
- `GET /metrics` → JSON: `transactions`, `bytesOut`, `frames`, `connections`,
  `disconnects` (by reason), `replay: { bytes, floorLsn, headLsn }`, `outages`,
  and per connection `{ id, watched, lagMs, backlogBytes, sinceLsn }`.

### The wire

WebSocket, text frames carrying JSON, subprotocol `cosmo-relay.1`. The token
travels in the `Authorization: Bearer` header of the upgrade request. Every
frame has a `t` tag.

App → relay:

```jsonc
{ "t": "hello", "since": "0/1A2B3C4D" | null, "watch": ["public.posts", …] }
{ "t": "watch", "add": ["public.comments"], "remove": ["public.tags"] }
```

Relay → app:

```jsonc
{ "t": "ready", "resumed": true, "slot": "cosmo_relay_cosmo", "position": "0/…" }
{ "t": "watching", "position": "0/…" }
{ "t": "position", "lsn": "0/…" }
{ "t": "reset", "reason": "slot recreated" }
{
  "t": "tx",
  "xid": 12345,
  "lsn": "0/1A2B3C4E", // commit end LSN — the resume key
  "date": 1757203200000, // commit timestamp, ms
  "relations": {
    "1": {
      "schema": "public",
      "table": "posts",
      "columns": [{ "name": "id", "type": 23, "atttypmod": -1 }, …],
      "keys": ["id"] // replica-identity column names
    }
  },
  "changes": [
    { "c": "i", "r": "1", "xid": 12345, "row": ["7", "hello", null] },
    { "c": "u", "r": "1", "xid": 12346, "row": [ … ], "old": null, "unchanged": [2] },
    { "c": "d", "r": "1", "xid": 12345, "old": ["7", null, null] },
    { "c": "t", "r": ["1", "2"], "xid": 12345 },
    { "c": "a", "xid": 12346 }
  ]
}
```

- **Values are pgoutput text**, `null`, or — for unchanged TOASTed columns —
  omitted from the array and listed by index in `unchanged`. The app decodes
  each value through **its own driver instance's parser** for the column's type
  OID (`sql.options.parsers[oid]`, text otherwise), so replication-decoded
  values and query parameters come from the same type configuration by
  construction (`subscriptions.md` "Parser parity"). JSON never carries a Date,
  bigint or byte value it would have to tag; `undefined` survives as the index
  list.
- **Relations are per frame**, keyed by the pgoutput relation id, so a frame is
  self-describing and the app keeps no relation cache across frames (columns can
  change between transactions after DDL). `keys` is names only — the matcher
  reads `relation.keys[].name` and `relation.columns[].name` and compares their
  lengths for FULL detection (`subscription-index.md`), nothing more.
- **xids are the database's**: the frame's `xid` is the top-level xid the
  snapshot test compares (`subscriptions.md` "Redundant marks"); each change
  carries its own (sub)xid so `abort` markers discard the right buffer. The
  relay and its apps share one database, so the xid space is the same.
- **Order** is commit order per connection, always; a replay is delivered before
  any live frame. `position` and `watching` frames interleave in stream order.
- Frames are text, not compressed; `permessage-deflate` is left to the WebSocket
  implementation's defaults.

### The client in relay mode

```ts
const client = createClient<Models>({
  connection: url,
  metadata,
  subscribe: {
    relay: {
      url: 'wss://relay.internal/v1/stream',
      token: process.env.COSMO_RELAY_TOKEN,
    },
  },
});
```

- `subscribe.relay` and `subscribe.slot` together are a `CosmoError` at
  `createClient` (a relay-mode client holds no slot). `publication` is still
  used for the widened table verification. The `postgres()` instance no longer
  needs `publications` in relay mode — the engine's `publications` assertion is
  skipped — and a URL connection is built without it.
- The engine gets its transactions from a **relay transport** in `src/client/`
  that presents the exact shape `LiveEngine.consume` takes today: one async
  iterable per transaction yielding `WireRowChange`-compatible objects with
  driver-parsed values, `onsubscribe({ resumed })`, one `onerror` per outage,
  `unsubscribe()`. The engine does not know which transport it has; the only
  engine change is publishing its table set (from the trie's index/deindex) to
  the transport and awaiting the `watching` acknowledgement for a subscription
  that introduced a new table.
- **Reconnect** uses the same backoff schedule as the fork (`50 << attempt`,
  capped at 1 s), sends `hello` with the last applied LSN, and applies the
  `durable-slots.md` reconnect table with `ready.resumed` in place of the fork's
  `onsubscribe.resumed`: resumed → nothing; not resumed → mark all stale. A
  `reset` frame marks all stale without a reconnect. The first connect is never
  a reset.
- `client.$disconnect()` closes the socket (`client-lifecycle.md`: cosmo ends
  what it created); the relay drops the connection's watch set.
- The global `WebSocket` client is used (Node ≥ 22, Deno), so the transport
  itself is runtime-agnostic; the relay's _server_ is the runtime-specific half
  and lives in `src/runtime/` (Node: `node:http` + the `ws` package as a new
  dependency; Deno: `Deno.serve` + `Deno.upgradeWebSocket`).
- `$metrics().live` gains
  `relay: { reconnects, resumed, resets, framesIn,
  positionLsn }`.

## Decisions

| Decision                | Choice                                                        | Why                                                                                                                                                 |
| ----------------------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scope                   | Narrow publication + relay; matching stays in the app         | The trie-in-relay step ships registrations upstream and collides with per-client share groups; the two steps here remove the scaling ceiling alone. |
| Publication form        | `FOR TABLE` from the metadata artifact, reconciled every run  | The artifact is the exact model-covered set; diffing makes `subscription-setup` re-runnable after adding a model instead of create-once.            |
| `FOR ALL TABLES` legacy | Left alone; `--narrow` recreates, `--all-tables` opts back in | Recreating a publication interrupts every consumer once; that is an operator's call, not a side effect of re-running setup.                         |
| Partition root          | `publish_via_partition_root = true`                           | Leaves publish under the parent's name — the name the trie keys by. Fixes a latent miss for partitioned models.                                     |
| Transport               | WebSocket, JSON text frames                                   | Serverless and edge runtimes can consume without a wire change; the global `WebSocket` client makes the app side runtime-agnostic.                  |
| Values on the wire      | pgoutput text + type OID; the app parses                      | Parser parity with query parameters holds by construction; no tagged encoding for Date/bigint/bytes; TOAST `undefined` survives as an index list.   |
| Ack                     | On fan-out (written to every connected socket)                | A dead or slow app must never pin WAL for everyone; the app-side replay buffer restores at-least-once within its horizon.                           |
| Reconnect gaps          | Bounded replay buffer keyed by commit LSN, else reset         | Changes, not results — inside the "holds no rows" line; turns most app reconnects into ordinary invalidation.                                       |
| Filtering               | Dynamic per-connection table sets, acknowledged               | Forwards only what an app can use; the `watching` round trip closes the only race the extra hop adds, once per new table.                           |
| Slow apps               | Per-connection byte cap, then close                           | Head-of-line blocking across app instances is the coupling the relay exists to remove.                                                              |
| Relay slot              | Durable, default `cosmo_relay_<publication>`                  | Exactly one relay owns it, so the leak the no-default rule prevents cannot happen; a relay restart resumes instead of resetting every app.          |
| Auth                    | Bearer token from env; TLS by proxy; loopback-only without    | The relay carries every row change of the database; a shared secret is the minimum, and TLS belongs to the infrastructure layer the proxy provides. |
| Topology                | One relay; apps degrade loudly; no direct-slot fallback       | HA is the supervisor's job in v1; a fallback would silently re-create per-instance slots.                                                           |
| Consumer code           | In cosmo's `src/client/`, fork changes minimal                | The fork stays a Postgres driver (two options: table predicate, raw rows); cosmo owns the wire and the engine adapter.                              |
| Observability           | `/healthz`, `/metrics` JSON, client relay counters            | A supervisor needs readiness; operators need lag per connection; JSON matches `$metrics()`. Prometheus exposition is a formatter away if wanted.    |

## Edge cases

- **App connects before the relay has ever seen a transaction**: `ready` carries
  the slot's current position; `since` on the next reconnect is that position,
  so a quiet start still resumes.
- **App's `since` is newer than the relay's head** (the relay restarted and its
  slot resumed behind where the app was): impossible on a durable slot — the
  relay acked those transactions, so the slot is at or past them; the relay
  treats it as `resumed: false` defensively and logs it.
- **Watch set shrinks while a replay is in flight**: replay filters by the set
  current at each frame; a table removed mid-replay stops arriving, which is
  correct — no query watches it.
- **DDL between transactions**: relations are per frame; a column added or
  dropped changes the next frame's relation entry and nothing is cached.
- **Two relays started for one slot**: the second fails at the `active_pid`
  check naming the first's pid, before it listens.
- **Relay loses Postgres for longer than `max_slot_wal_keep_size` allows**: the
  fork recreates the slot, `resumed: false` → `reset` to every app, replay
  buffer cleared.
- **Token rotation**: the relay reads its token at start; apps that fail the
  upgrade get `401` and surface one `error` per outage with the reason, and keep
  retrying with backoff (the operator restarts the relay with the new token;
  both sides re-read env on their own restart).
- **`--insecure-no-auth` with a non-loopback `listen`**: refused at start.
- **`hello` without `watch`** is legal (an app with no live query yet keeps the
  connection warm and receives `position` frames only).
- **A model table missing from the publication** fails the registering
  `subscribe()` with the `subscription-setup` command in the message; other
  subscriptions on published tables are unaffected.
- **Relay-mode client on a `FOR ALL TABLES` publication**: works; the relay's
  `subscribe_tables` union still keeps decode to watched tables.
- **`truncate` of a partitioned parent** arrives as the parent under
  `publish_via_partition_root`; the matcher's truncate path is unchanged.

## Interactions

- `subscriptions.md`: the transport section gains the relay as a second source
  of the same per-transaction shape; "Reconnect and verification" gains the
  table-membership check. Nothing in matching, walker, emit, redundant marks or
  count reuse changes.
- `durable-slots.md`: the "No cross-client slot sharing" non-goal is amended — a
  relay is the sanctioned way to share one slot's stream; clients still never
  share a slot directly. Its "No default slot name" rule stays for clients and
  is explicitly not applied to the relay.
- `client-lifecycle.md`: `$disconnect` closes the relay socket; one `error` per
  outage now covers the app↔relay link.
- `cli.md`: `subscription-setup` reads the metadata artifact; new flags
  `--narrow`, `--all-tables`; new command `relay`; new `cosmo.json#relay` keys.
  The "Publication setup" decision row's wording ("creates if missing") becomes
  "reconciles".
- `subscription-selfwrite.md`: unaffected — self-writes mark at commit through
  the same entry point in both modes.
- `observability.md`: `$metrics().live.relay`.
- `metadata.md`: no artifact change; `subscription-setup` becomes its second CLI
  consumer (after `generate --check`).

## Out of scope / future work

- **Matching in the relay** (backlog B22 step 3): apps register footprints with
  the relay, which runs one trie per database and sends stale marks
  (subscription ids + xid + neutrality) instead of transactions. Requires the
  trie's registration protocol on the wire and a relay-side story for share
  groups and membership conjuncts. The `tx` frame stays the fallback for apps
  that opt out.
- **Relay HA**: a standby that takes the slot when the leader's `active_pid`
  clears; apps with two relay URLs.
- **Persistent replay buffer** across relay restarts (a file-backed ring), so a
  relay upgrade does not reset every app.
- **Browser consumers**: a per-user authorization layer (which tables, which
  rows) that a shared bearer token cannot provide.
- **Prometheus exposition** on `/metrics` behind an `Accept` header.

## Runtime notes

- New source: `src/relay/` (server logic: replay buffer, connection registry,
  frame codec — runtime-agnostic, unit-tested) and `src/runtime/serve.ts` (the
  Node/Deno HTTP + WebSocket listener adapters). `src/client/relay.ts` is the
  app-side transport; `src/client/wire.ts` the codec both sides share. All join
  the coverage gate.
- `cosmo relay` never exits on stream loss; it exits non-zero only on
  configuration errors, a held slot, a missing publication, or a listener bind
  failure.
- Tests: unit — codec round trip incl. `unchanged`, replay buffer eviction and
  floor arithmetic, filtering incl. truncate/abort, watermark timing; e2e — the
  relay started in-process against the scratch database with two clients:
  commit-order barrier (`live_test.ts`'s `syncStream` pattern), watch
  acknowledgement race, socket kill → resume from buffer vs reset past the
  floor, `pg_terminate_backend` on the relay's walsender → resumed vs recreated
  (`reset`), backlog cap close, `401` on a bad token, `/healthz` states,
  publication reconcile (add, drop, `--narrow`, `--all-tables`, partitioned
  model receiving leaf changes), the widened table check.
- The fork's two options shipped in fork 3.8.0, and 3.8.1 made the predicate
  form a per-change question (which a moving watch-set union needs); cosmo pins
  3.8.1, so the relay has no driver work in front of it.
