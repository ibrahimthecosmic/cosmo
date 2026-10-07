# Relay — one replication slot per database, fanned out to app instances

> **Status (2026-09-14).** Both steps are **implemented**. Step 1 (the narrow
> publication, the widened runtime check) landed 2026-09-06; step 2
> (`cosmo relay`, the relay-mode client) landed 2026-09-14 on driver fork
> **3.8.2**. This spec describes the shipped contract; the paragraphs marked
> _built_ record where the build settled a detail differently from the design.

## Overview

Every cosmo client that runs a live query on its own holds a logical replication
slot on the publication (`subscriptions.md` "Transport"). That is the
transport's scaling ceiling: N app instances are N logical decoders on the
server, each decoding the whole WAL and each receiving every row change of every
published table, watched or not. It also excludes any deployment that cannot
hold a long-lived replication connection — serverless functions and edge workers
— and it makes every app's database role need `REPLICATION`.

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

In this spec the relay is a transport, not an index. It knows which tables each
connection watches and nothing about queries; the trie, share groups and refresh
logic stay in the app (`subscription-index.md`). Matching inside the relay is a
second, opt-in fan-out mode specified on its own in
[`relay-matching.md`](relay-matching.md); this spec's `tx` frame stays the
default and the fallback.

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

- **No matching in the relay** — in this spec. Registrations, the trie,
  footprints and share groups stay per client, and table-level filtering is the
  relay's whole knowledge of what apps want. Step 3 of the backlog item — the
  trie in the relay, registrations on the wire, stale marks instead of rows — is
  designed as a second, opt-in fan-out mode in
  [`relay-matching.md`](relay-matching.md); everything this spec describes is
  what that mode is built on and is unchanged by it.
- **No rows retained, no result state.** The relay buffers _changes_ (recent
  transactions, bounded by bytes) for reconnect replay; it never holds query
  results, and the app never applies replayed changes to rows
  (`subscriptions.md` "The tree holds no rows").
- **No high availability in v1.** Exactly one relay per slot; if it is down,
  apps degrade loudly and recover when it returns. A supervisor restarts it;
  leader election is not built. _Amended 2026-09-15:_ a pair of relays that take
  turns on one slot is designed in [`relay-ha.md`](relay-ha.md) as an opt-in
  `--ha` mode — the slot stays owned by exactly one process at a time, which is
  what this non-goal was protecting.
- **No fallback to a direct slot.** A relay-mode client that cannot reach the
  relay does not open its own replication connection — that would silently
  reintroduce the per-instance cost this spec removes.
- **No browser consumers.** The wire is WebSocket so serverless and edge
  runtimes can consume later without a wire change, but only Node and Deno are
  shipped and tested; a browser would need a per-user authorization story this
  spec does not have (`README.md` settled decision 4: cosmo is backend-only).
- **No TLS termination in the relay.** It listens on plain HTTP behind a
  TLS-terminating proxy (or on loopback).
- **No persistent relay state.** The replay buffer, the watch sets and the
  per-table decode history live in the process; what survives a restart is the
  durable slot's position, and the protocol is built so that is enough for an
  orderly restart.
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

### The fork's contract (shipped in fork 3.8.0 – 3.8.2, tracked there)

Four additions to `sql.subscribe('transaction')`, all in the fork and pinned:

1. **`subscribe_tables`** (3.8.0, predicate asked per change from 3.8.1): an
   array of `schema.table` names or a predicate `(schema, table) => boolean`.
   Insert/update/delete messages whose relation fails the predicate are skipped
   **before tuple decode**; `truncate` keeps only the passing relations and is
   skipped when none pass. A transaction all of whose changes were skipped still
   fires (empty iterator, then COMMIT) so the relay's position advances. The
   relay's predicate is the union of its connections' watch sets, which moves as
   connections come and go — the reason it is asked per change rather than once
   per relation: pgoutput announces a relation once per session, so a remembered
   verdict would freeze the relay's watch set at whatever it was when each table
   first changed.
2. **`subscribe_raw: true`** (3.8.0): rows are delivered undecoded — each column
   value is the pgoutput text (`string`), SQL `null`, or `undefined` for an
   unchanged TOASTed column — and `relation.columns[i].type` / `.atttypmod`
   carry the type OIDs as today. No parser runs in the fork.
3. **`TransactionInfo.end`** (3.8.2): the commit record's **end LSN** — the
   position a durable slot confirms for the transaction. `info.lsn` stays the
   commit LSN. _Built:_ the design keyed frames by the commit LSN; a slot never
   resumes _there_, it resumes at the end LSN, so a resume point spelled as a
   commit LSN was always behind what the slot would honor after a restart.
4. **`SubscriptionHandle.position`** (3.8.2): the LSN the stream will report as
   flushed and applied on its next status update — the durable slot's resume
   point, keepalive advances included. _Built:_ the design wanted a `position`
   frame "on every keepalive"; the fork exposes no keepalive hook, and polling
   `pg_replication_slots` would cost a statement and still lag the pong. The
   handle's position is exactly what the slot confirms, read for free.

Everything else (`slot`, `onsubscribe({ resumed })`, the promise-as-ack, lost
slot recreation, keepalive advance, backpressure) is used as `durable-slots.md`
describes.

### Step 2 — `cosmo relay`

```sh
cosmo relay                              # reads cosmo.json#relay + url
cosmo relay --listen 0.0.0.0:7433 --slot cosmo_relay_cosmo --token env:COSMO_RELAY_TOKEN
cosmo relay --temporary --insecure-no-auth   # development, loopback only
```

```jsonc
// cosmo.json
{
  "url": "env:DATABASE_URL",
  "publication": "cosmo",
  "relay": {
    "listen": "127.0.0.1:7433", // default
    "slot": "cosmo_relay_cosmo", // default: cosmo_relay_<publication>
    "token": "env:COSMO_RELAY_TOKEN", // env: reference only; required unless --insecure-no-auth
    "replayBytes": 67108864, // 64 MiB replay buffer, default
    "socketBytes": 8388608, // 8 MiB per-connection backlog cap, default
    "txBytes": 4194304 // 4 MiB a transaction may buffer before it goes whole-table, default
  }
}
```

The relay process, on start:

1. Resolves config; flags override file keys (`--listen`, `--slot`,
   `--token env:NAME`, `--temporary`, `--replay-bytes`, `--socket-bytes`,
   `--tx-bytes`, `--insecure-no-auth`). The token is `env:`-indirected like
   `url`; a literal token in `cosmo.json` or on the command line is rejected
   (credentials never live in the file — `cli.md`). Without a token the process
   refuses to start unless `--insecure-no-auth` is passed, and then it refuses
   any `listen` address that is not loopback (`127.0.0.0/8`, `::1`,
   `localhost`).
2. Connects with `max: 1`, verifies the publication exists (the error names the
   `subscription-setup` command), verifies the slot is not held
   (`pg_replication_slots.active_pid` — "another relay is running on it"), reads
   the slot's confirmed position (`pg_current_wal_lsn()` for a new or temporary
   slot) as the position history begins after, and subscribes with
   `{ slot, subscribe_raw: true, subscribe_tables: <the decode union> }`. The
   slot is durable by default — exactly one relay owns it, so the "no default
   slot name" rule of `durable-slots.md` (which exists to stop every ad-hoc
   client from leaking a WAL-pinning slot) does not apply; the name is
   `cosmo_relay_<publication>` unless overridden. `--temporary` opts into a
   temporary slot for development. Removal stays
   `cosmo subscription-setup --drop-slot <name>`.
3. Listens. Logs one line per lifecycle event (started, slot resumed/created,
   connection opened/ready/closed with reason, stream lost/restored, shutting
   down, stopped) to stderr as structured text; never per transaction.
4. Runs until `SIGINT` or `SIGTERM`, then shuts down in order: a final
   `position` frame to every connection, sockets closed, listener closed,
   consumer released, pool ended. It exits non-zero only on configuration
   errors, a missing publication, a held slot, or a listener bind failure —
   never on stream loss.

**Ack.** The relay's consume handler, per transaction: reads the iterator to
COMMIT, encodes one frame, appends it to the replay buffer, writes it to every
connection whose watch set intersects the transaction's tables, and then
resolves. **Resolution is the slot ack** (`durable-slots.md` "Ack discipline"):
written-to-socket is delivery. A connection that cannot take the frame is closed
(below), never waited for, so no app instance can stall the slot. Streamed
transactions (`info.streaming`) are buffered relay-side and forwarded whole at
COMMIT; a transaction aborted before commit is dropped. A transaction the fork
filtered wholesale (no watched table) still lands, empty, and only moves the
position.

**Two positions.** _Built._ The relay keeps the stream position apart from the
decode history, because keepalives move one and not the other:

- **`head`** — the stream position: the end LSN of the last consumed
  transaction, or the confirm position the CLI reads from `handle.position` on
  the watermark cadence (`Relay.advance`), whichever is later. `ready`,
  `watching` and `position` frames carry it; it is what an app hands back as
  `since`.
- **`decoded`** — the end LSN of the last consumed transaction. A table that
  joins the decode union is complete for every transaction after `decoded` (and
  for no earlier one: its changes in those were skipped before tuple decode).

**Replay buffer.** The relay keeps the most recent committed frames, oldest
evicted first, bounded by `replayBytes`, each keyed by its end LSN. Its **base**
is the position history starts after: the last evicted frame's LSN, else the
stream's start position. The buffer holds changes, not results, and is lost with
the process.

**Resumability.** _Built._ A connecting app sends the LSN of the last position
it learned (`since`, null for a first connect) and the tables it watches. The
relay answers `resumed: true` when **both** hold, else `resumed: false`:

1. `since >= base` — every frame after `since` is still retained, and `since` is
   **not ahead of the head**. An app ahead of the head saw history this stream
   has not reached: a database restored from a snapshot under a restarted relay,
   whose new transactions reuse xids the app's snapshots already count as
   visible (B340). It is reset, and logged. A relay that died between fan-out
   and ack reads the same way and costs the app one refresh per subscription,
   where the slot would have re-delivered the difference — the check leans
   toward resetting, because a missed rewind freezes every live query on rows
   that no longer exist. _(Until B340 this case was accepted as "provably
   nothing lost" on a durable slot; a rewound slot disproves it.)_
2. For every table in the hello's watch set, the table has been decoded
   continuously since a position at or before `since` — the relay tracks per
   table the position it is **complete from**: the `decoded` position when it
   joined the union (the start position during the grace, below). A table absent
   from the union counts as joining now, so it is complete from `decoded`, which
   qualifies only when nothing was consumed past `since` — a relay freshly
   resumed at the app's own position.

On `resumed: true` the relay replays every retained frame after `since` whose
tables intersect the watch set, in commit order, before any live frame; a
connection still behind the head after the replay gets a `position` through the
watermark. On `resumed: false` nothing is replayed and the app marks everything
stale. A first connect's live queries read before the connection was up, and a
commit in between is in no frame they will receive: the app marks the ones that
may have missed one, as a direct stream's first start does
(specs/durable-slots.md "Reconnect semantics", B194).

Two mechanisms keep the per-table rule from resetting more than it must:

- **Linger.** _Built._ When the last watcher of a table disconnects, the table
  stays in the decode union for `lingerMs` (default 30 s) with its "complete
  from" position intact, so the connection that comes straight back (the
  client's backoff caps at 1 s) resumes instead of resetting. Without it a
  `backlog` close would reset every app that was the sole watcher of a table.
- **Start-up grace.** _Built._ For `grace` (default 2000 — twice the client
  backoff cap) after start the relay decodes and buffers **every** table,
  whoever is connected: a durable slot's retained transactions stream in the
  moment the relay subscribes, while the apps take their backoff to reconnect
  and say what they watch. A table joining during the grace is complete from the
  start position. Without the grace an orderly restart with anything retained
  would reset every app.

**Filtering and the position watermark.** An app declares the tables it watches
(the trie's table set, `schema.table` names) and updates the declaration as the
trie gains or loses tables. A transaction goes to a connection only if it
touches one of that connection's tables — `truncate`, `abort` markers and the
`m` marker (below) follow the transaction. Because filtered-out transactions and
keepalives still move the stream, the relay sends a **`position`** frame (the
head alone) to a connection that had a transaction withheld, or fell behind an
`advance`, once no frame has been sent to it for `positionDelayMs` (default 5
s): the app's resume point tracks the stream even when nothing it watches
changes, so a reconnect after a quiet hour resumes instead of resetting.
_Built:_ the confirm position comes from the fork's `handle.position`, read on
the same cadence by the CLI; on shutdown the relay sends every connection the
final confirm position first, so an orderly restart resumes every app. A crash
within one watermark interval of a keepalive advance can still leave an app's
`since` behind the slot's confirmed point — that app resets once.

**Heartbeat.** _Built (B197)._ Neither side used to notice a link that stopped
delivering without closing — a partition, a NAT dropping state: the app's live
results went stale with no `error`, and the relay kept the connection, its
backlog and its watches. Both now watch for silence:

- The relay writes a `position` frame (the head) to a connection that has been
  sent nothing for `heartbeatMs` (default 5000), whatever it watches, and
  `ready` announces the interval as `heartbeat`. A busy connection carries no
  extra frames: every frame restarts its clock.
- The client treats three heartbeat intervals without a frame as a lost
  connection: it abandons the socket (closing it with 4000 `heartbeat`; a close
  handshake over a dead link could never complete), reports one outage, and
  reconnects as after any close. A relay that announces no heartbeat (an older
  one) gets no check.
- The relay pings each app socket every `pingMs` (default 30000) and drops one
  that has not answered the previous ping — the `ws` package's ping/pong under
  Node, `Deno.upgradeWebSocket`'s `idleTimeout` under Deno — which frees what it
  held.

**Watch acknowledgement.** The relay answers every `watch` frame with `watching`
carrying the position at which the new set took effect. The client waits for
that acknowledgement before the initial run of a subscription that introduced a
table new to the connection; subscriptions on already-watched tables run at
once. This closes the one race the extra hop adds — a transaction committing
after the initial run's snapshot but reaching the relay before the watch update
— at the cost of one round trip per newly watched table per connection, i.e. a
handful per process lifetime. _Built:_ the wait applies only while connected;
disconnected, the pending `hello` carries the whole table set and `ready`
acknowledges it, so no query ever hangs on a relay that is down.

**Streamed transactions and the `m` marker.** _Built._ A large (streamed)
transaction's changes are parsed before its commit, so a table that joins the
union while one is open has had its earlier changes in that transaction skipped.
The relay records the table as doubtful for every open streamed transaction and
appends `{ "c": "m", "schema", "table", "xid" }` — "changes to this table may be
missing" — to that transaction's frame at commit. The app turns it into a
truncate-shaped change and marks every query on the table. Never emitted during
the grace, when everything is being decoded whole.

**Transactions past `txBytes`** (B330). The relay holds a transaction's changes
until its COMMIT, then writes it as one frame. A transaction big enough (600k
rows of 1 KB) passed V8's string limit at encode: the frame threw, no app heard
anything, the slot stayed pinned at it while WAL grew, and every restart
replayed the same transaction. Each transaction may now buffer `txBytes`
(default 4 MiB, below `socketBytes`' default so one transaction alone never
trips the backlog cap) of change text. Past it the relay keeps none of its rows,
and every table it touched goes out as a `{ "c": "m" }` doubt marker — the
whole-table mark a lost decode already takes — in both modes: a matching
connection gets table-level marks, a transaction-mode one a frame with no rows
for them. Memory per transaction is the budget, the frame stays small and the
slot advances. A transaction that large refreshes most queries on its tables
anyway. `/metrics#oversized` counts them.

**Slow connections.** Each connection's unsent backlog is capped at
`socketBytes`; exceeding it closes the socket (code 1013, reason `backlog`). The
app reconnects and resumes from the buffer or resets. The relay never applies
backpressure to the walsender on behalf of one app; the fork's own high-water
mark still bounds the relay's memory against the server.

**Relay-side stream loss.** When the relay's own replication stream drops, it
keeps its sockets open, logs the outage once and answers `/healthz` with 503. If
the slot resumes (`resumed: true`) nothing is sent — the gap arrives as ordinary
transactions. If the slot was recreated (`resumed: false`, lost history), the
relay clears the replay buffer, restarts every table's history at the head and
sends a **`reset`** frame carrying that position to every connection; each app
marks everything stale once. Only lost history reaches the apps as an event; a
plain relay↔Postgres reconnect is invisible to them.

**Endpoints**, all on the listener, all requiring the token:

- `GET /v1/stream` → WebSocket upgrade (the transport). Any other path on an
  upgrade is 404; an upgrade without the `cosmo-relay.1` subprotocol is 400.
- `GET /healthz` → `200 {"slot":"…","streaming":true,"connections":3}` while the
  slot is streaming, `503` otherwise (a supervisor's readiness probe).
- `GET /metrics` → JSON, the shape under "Observability" below — or the
  Prometheus text exposition when the request's `Accept` names a text format
  ("Prometheus" below). _Landed 2026-09-16._
- `POST /v1/clients/<id>/disconnect` → `200 {"disconnected":<id>}`, or `404`
  when no connection has that id: the kick, over the `Relay.disconnect`
  primitive. The socket closes with 1008 `kicked`; the app reconnects and
  resumes from the replay buffer, so a kick costs a handshake and no
  invalidation. What it is for: a connection an operator wants re-handshaked (a
  rotated token, a client stuck behind a proxy) without restarting the relay
  under everyone else. _Landed 2026-09-16._
- `POST /v1/step-down` → give the slot to the standby, without a failure and
  without taking the listener down ([`relay-ha.md`](relay-ha.md) "Step-down").
  _Landed 2026-09-16._
- Anything else is 404; a wrong method on a path that exists is 405 naming the
  one it takes; a missing or wrong token is 401 with `{"error":"unauthorized"}`.

### The wire

WebSocket, text frames carrying JSON, subprotocol `cosmo-relay.1`. Every frame
has a `t` tag.

**The token.** _Built._ The design put the bearer token in an `Authorization`
header on the upgrade request; a browser-shaped `WebSocket` client cannot set
headers, and Deno's cannot. The token therefore rides the one header every
WebSocket client lets a caller set — the subprotocol list — as a second entry
`cosmo-relay-token.<base64url(token)>` beside `cosmo-relay.1`; the relay selects
`cosmo-relay.1` on accept. The upgrade also accepts `Authorization: Bearer` for
clients that can send it; `/healthz` and `/metrics` take the header only.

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
{ "t": "reset", "reason": "slot recreated", "position": "0/…" } // or "history rewound" (B340)
{ "t": "stalled", "reason": "walsender gone", "position": "0/…" } // relay-ha.md
{ "t": "streaming", "position": "0/…" }                           // relay-ha.md
{
  "t": "tx",
  "xid": 12345,
  "lsn": "0/1A2B3C4E", // the commit record's end LSN — the resume key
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
    { "c": "a", "xid": 12346 },
    { "c": "m", "schema": "public", "table": "posts", "xid": 12345 }
  ]
}
```

- **Values are pgoutput text**, `null`, or — for unchanged TOASTed columns —
  `null` in the array and listed by index in `unchanged`. The app decodes each
  value through **its own driver instance's parser** for the column's type OID
  (`sql.options.parsers[oid]`, text otherwise; array parsers take the text
  without its leading brace, as the driver's own row decoding hands it to them),
  so replication-decoded values and query parameters come from the same type
  configuration by construction (`subscriptions.md` "Parser parity"). JSON never
  carries a Date, bigint or byte value it would have to tag; `undefined`
  survives as the index list.
- **Relations are per frame**, keyed by an id local to the frame (`"1"`, `"2"`,
  … in order of first use — _built:_ the fork does not expose pgoutput's
  relation oid, and a frame-local id serves the same purpose), so a frame is
  self-describing and the app keeps no relation cache across frames (columns can
  change between transactions after DDL). `keys` is names only — the matcher
  reads `relation.keys[].name` and `relation.columns[].name` and compares their
  lengths for FULL detection (`subscription-index.md`), nothing more.
- **A delete's image travels as `old`** — the key (or, under FULL, the whole)
  image pgoutput ships with the delete; the app restores the fork's shape (`row`
  = that image, `old` = null).
- **xids are the database's**: the frame's `xid` is the top-level xid the
  snapshot test compares (`subscriptions.md` "Redundant marks"); each change
  carries its own (sub)xid so `abort` markers discard the right buffer. The
  relay and its apps share one database, so the xid space is the same.
- **Order** is commit order per connection, always; a replay is delivered before
  any live frame. `position` and `watching` frames interleave in stream order.
- A frame the relay cannot parse, a second `hello`, a `watch` before `hello`, or
  a table name that is not `schema.table` closes the connection (code 1008,
  reason `protocol`). Binary frames close it with 1003.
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
  `createClient` (a relay-mode client holds no slot); so is a `url` that is not
  a `ws://` or `wss://` URL. A URL with no path (`ws://relay:7433`, or
  `…:7433/`) dials the relay's own `/v1/stream` (B204): the relay answers any
  other path with a 404, which a WebSocket client sees only as a failed
  handshake (code 1006). Any other path is kept as given — a reverse proxy may
  map its own — and the unreachable-relay error names the stream path among its
  hints. `publication` is still used for the widened table verification, which
  runs against the client's own pool. The `postgres()` instance cosmo builds
  carries no `publications` in relay mode, and the engine's `publications`
  assertion is skipped.
- The engine takes its transactions from a **transport seam**
  (`src/client/transport.ts`): the direct transport (the fork's stream on the
  client's own slot) and the relay transport present one shape — an async
  iterable per transaction of the fork's own `TransactionChange` objects with
  driver-parsed values, `subscribed({ resumed })` per (re)connect, one `lost`
  per failure, `reset` for lost history, and `watch(added, removed)` for the
  table set. The engine does not know which transport it has; its only changes
  are publishing the trie's table set through `watch` and deferring the first
  read on an added table until the returned acknowledgement settles (the direct
  transport returns none, so direct mode stays synchronous).
- **Reconnect** uses the fork's backoff schedule (`50 << attempt`, capped at 1
  s), sends `hello` with the last position learned, and applies the
  `durable-slots.md` reconnect table with `ready.resumed` in place of the fork's
  `onsubscribe.resumed`: resumed → nothing; not resumed → mark all stale. A
  `reset` frame marks all stale without a reconnect. The first connect is never
  a reset. The first connect **failing** (the relay is down, the token is wrong)
  rejects the transport's start: the registering query gets one `error` worded
  `cosmo: cannot reach the relay at <url> (…) — is \`cosmo relay\` running, and
  does subscribe.relay.token match its
  token?`, and the next`subscribe()`retries the setup — the same shape a missing publication has.
  Every later loss is an outage: one`error`per outage per subscription,
  worded`cosmo:
  relay connection lost (…) — reconnecting; live results lag until the stream is
  back`, then reconnects until the relay is back.
- The client's resume point advances monotonically: to a `tx` frame's `lsn` once
  the engine has consumed it, to every `position`, to `ready.position` on a
  connect that did not resume, to `reset.position`.
- `client.$disconnect()` closes the socket (`client-lifecycle.md`: cosmo ends
  what it created); the relay drops the connection's watch set (into the
  linger).
- The global `WebSocket` client is used (Node ≥ 22, Deno), so the transport
  itself is runtime-agnostic; the relay's _server_ is the runtime-specific half
  and lives in `src/runtime/serve.ts` (Node: `node:http` + the `ws` package, a
  new dependency; Deno: `Deno.serve` + `Deno.upgradeWebSocket`).
- `$metrics().live.relay` is
  `{ reconnects, resumed, resets, framesIn,
  positionLsn }` in relay mode and
  `null` on a direct stream (`observability.md`).

### Observability

`GET /metrics` returns:

```jsonc
{
  "role": "leader", // relay-ha.md; "standby" before this process takes the slot
  "roleSince": 1757203200000,
  "leaderPid": null, // the pid holding the slot, while standing by
  "promotions": 1,
  "demotions": 0,
  "stalls": 0, // times this relay's own stream dropped under its apps
  "slot": "cosmo_relay_cosmo",
  "streaming": true,
  "transactions": 1204, // consumed (filtered-empty ones included)
  "oversized": 0, // transactions past txBytes, sent as whole-table marks (B330)
  "frames": 3880, // frames written to sockets, of every kind
  "bytesOut": 5120334,
  "connections": 3,
  "disconnects": { "closed": 2, "backlog": 1 }, // by reason: closed | protocol | backlog | shutdown | kicked
  "outages": 0, // relay-side stream losses
  "lagMs": 12, // now − commit time of the last consumed transaction; null before the first
  "replay": {
    "bytes": 81920,
    "frames": 41,
    "baseLsn": "0/…",
    "floorLsn": "0/…",
    "headLsn": "0/…"
  },
  "watched": [{ "table": "public.posts", "connections": 2 }], // the decode union, lingering tables included
  "clients": [
    {
      "id": 7,
      "watched": ["public.posts"],
      "backlogBytes": 0,
      "sinceLsn": "0/…",
      "sentLsn": "0/…",
      "connectedAt": 1757203200000
    }
  ]
}
```

_Built:_ the design listed a per-connection `lagMs`; fan-out is a synchronous
write to every socket inside the consume handler, so every connection is either
at the head or closed and the number would always be zero. `backlogBytes` (the
socket's unsent bytes) is the meaningful per-connection figure. `disconnects` is
keyed by reason; `kicked` comes from `Relay.disconnect(id)` — an in-process
admin primitive (the e2e suite's way to provoke a reconnect) that
`POST /v1/clients/<id>/disconnect` now also reaches. Close codes: 1013
`backlog`, 1001 `shutdown`, 1012 `failover`, 1008 `protocol` / kick.

**Prometheus.** _Landed 2026-09-16._ A scraper that sends an `Accept` naming a
text format (`text/plain`, `application/openmetrics-text`) gets that same
snapshot as a text exposition — `text/plain; version=0.0.4`, every name prefixed
`cosmo_relay_`, counters spelled `…_total` and everything else a gauge. Anything
else keeps the JSON, a wildcard `Accept` included, so curl, an operator's fetch
and a dashboard reading JSON are all unaffected. `disconnects` becomes one
series per `reason` and the decode union one `cosmo_relay_watchers` series per
table. Two things the JSON has and the exposition deliberately does not: the
**LSNs** — strings, and a 64-bit position is not a float;
`cosmo_relay_replay_span_bytes` (head − base) carries the part a scraper can act
on — and the **per-connection rows**, whose ids are ephemeral and would churn a
scraper's cardinality for a number only ever read as a maximum, which
`cosmo_relay_client_backlog_bytes_max` is.

## Decisions

| Decision                | Choice                                                               | Why                                                                                                                                                                                |
| ----------------------- | -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scope                   | Narrow publication + relay; matching stays in the app                | The trie-in-relay step ships registrations upstream and collides with per-client share groups; the two steps here remove the scaling ceiling alone.                                |
| Publication form        | `FOR TABLE` from the metadata artifact, reconciled every run         | The artifact is the exact model-covered set; diffing makes `subscription-setup` re-runnable after adding a model instead of create-once.                                           |
| `FOR ALL TABLES` legacy | Left alone; `--narrow` recreates, `--all-tables` opts back in        | Recreating a publication interrupts every consumer once; that is an operator's call, not a side effect of re-running setup.                                                        |
| Partition root          | `publish_via_partition_root = true`                                  | Leaves publish under the parent's name — the name the trie keys by. Fixes a latent miss for partitioned models.                                                                    |
| Transport               | WebSocket, JSON text frames                                          | Serverless and edge runtimes can consume without a wire change; the global `WebSocket` client makes the app side runtime-agnostic.                                                 |
| Token on the upgrade    | Subprotocol entry `cosmo-relay-token.<base64url>`; Bearer also taken | Deno's and any browser-shaped `WebSocket` cannot set headers; the subprotocol list is the one header every client controls. HTTP endpoints keep the Bearer header.                 |
| Values on the wire      | pgoutput text + type OID; the app parses                             | Parser parity with query parameters holds by construction; no tagged encoding for Date/bigint/bytes; TOAST `undefined` survives as an index list.                                  |
| Frame key               | The commit record's end LSN (fork 3.8.2 `info.end`)                  | It is the position a durable slot confirms and resumes from; a commit-LSN key was always behind the slot after a restart, so no restart could resume.                              |
| Ack                     | On fan-out (written to every connected socket)                       | A dead or slow app must never pin WAL for everyone; the replay buffer restores at-least-once within its horizon.                                                                   |
| Reconnect gaps          | Bounded replay buffer keyed by end LSN, else reset                   | Changes, not results — inside the "holds no rows" line; turns most app reconnects into ordinary invalidation.                                                                      |
| Resume rule             | `since >= base` and every watched table complete since ≤ `since`     | The decode union skips unwatched tables before tuple decode, so a frame is complete only for tables in the union when it was consumed; per-table history is what makes that safe.  |
| Linger and grace        | 30 s decode linger per table; 2 s decode-everything at start         | Both close reset storms the per-table rule would otherwise cause: the sole watcher's blip, and a restart with retained transactions streaming in before anyone reconnected.        |
| Streamed transactions   | `m` marker for a table that joined mid-transaction                   | Its earlier changes were skipped before decode; a table-wide mark is the smallest over-invalidation that still never under-invalidates.                                            |
| Position watermark      | `handle.position` on a 5 s cadence; final position on shutdown       | The fork exposes no keepalive hook; its handle reports exactly what the slot confirms, for free. The final frame makes an orderly restart resume every app.                        |
| Filtering               | Dynamic per-connection table sets, acknowledged                      | Forwards only what an app can use; the `watching` round trip closes the only race the extra hop adds, once per new table — and only while connected, so nothing hangs.             |
| Slow apps               | Per-connection byte cap, then close                                  | Head-of-line blocking across app instances is the coupling the relay exists to remove.                                                                                             |
| Relay slot              | Durable, default `cosmo_relay_<publication>`                         | Exactly one relay owns it, so the leak the no-default rule prevents cannot happen; a relay restart resumes instead of resetting every app.                                         |
| Auth                    | Token from env; TLS by proxy; loopback-only without                  | The relay carries every row change of the database; a shared secret is the minimum, and TLS belongs to the infrastructure layer the proxy provides.                                |
| Topology                | One relay; apps degrade loudly; no direct-slot fallback              | HA was the supervisor's job in v1 — since 2026-09-15 an opt-in relay set (`relay-ha.md`); a fallback would silently re-create per-instance slots.                                  |
| Consumer code           | In cosmo's `src/client/`, fork changes minimal                       | The fork stays a Postgres driver (four small additions); cosmo owns the wire, the core and the engine adapter.                                                                     |
| Observability           | `/healthz`, `/metrics` JSON, client relay counters                   | A supervisor needs readiness; operators need backlog per connection and the decode union; JSON matches `$metrics()`. The Prometheus exposition is that formatter, behind `Accept`. |
| Admin endpoints         | `POST`, token-authenticated, on the same listener                    | A kick and a step-down change who is served, so they are not GETs, and they ride the listener that already has the token — a second port would be a second thing to secure.        |

## Edge cases

- **App connects before the relay has ever seen a transaction**: `ready` carries
  the relay's start position (the slot's confirmed point); `since` on the next
  reconnect is that position, so a quiet start still resumes.
- **App's `since` is newer than the relay's head** (the relay restarted and its
  slot resumed behind where the app was): either the previous relay died between
  fan-out and ack, or the database's history was rewound under it. The relay
  cannot tell them apart, logs it and resets the app (B340, above).
- **The relay's own slot resumed behind the last transaction it decoded** (a
  snapshot restore or a lagging failover while the relay ran): `streamUp`
  compares the slot's confirmed position, read by the fork for the connect, with
  `decoded`, and below it sends every app `reset` with reason `history rewound`;
  the head and the replay buffer start over at the slot.
- **Watch set shrinks while a replay is in flight**: replay filters by the set
  current at each frame; a table removed mid-replay stops arriving, which is
  correct — no query watches it.
- **DDL between transactions**: relations are per frame; a column added or
  dropped changes the next frame's relation entry and nothing is cached.
- **Two relays started for one slot**: the second fails at the `active_pid`
  check naming the first's pid, before it listens.
- **Two relays on one port**: the second fails at bind (`cannot listen on …`)
  and releases the consumer it had registered.
- **Relay loses Postgres for longer than `max_slot_wal_keep_size` allows**: the
  fork recreates the slot, `resumed: false` → `reset` to every app, replay
  buffer cleared, every table's history restarted at the head.
- **Relay on a temporary slot restarts**: the new slot starts at the current
  position, so every reconnecting app's `since` is behind the base and every app
  resets once — the temporary slot's contract, as in direct mode.
- **Token rotation**: the relay reads its token at start; apps that fail the
  upgrade surface one `error` per outage (the first connect: the "cannot reach
  the relay" setup error; later: an outage) and keep retrying with backoff (the
  operator restarts the relay with the new token; both sides re-read env on
  their own restart).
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
- **A relay-mode client while the relay is down at first subscribe**: the live
  query still answers first (the initial read is unconditional), then emits the
  setup error; a later `subscribe()` or `reload()` retries the connection.
- **An update on a table without a FULL identity**: unchanged from direct mode —
  the old image names the key columns only, so an equality predicate on a
  non-key column is doubtful and refreshes (the e2e suite pins parity on a
  primary-key predicate for that reason).

## Interactions

- `subscriptions.md`: the transport section gains the relay as a second source
  of the same per-transaction shape through the transport seam; "Reconnect and
  verification" gains the table-membership check. Nothing in matching, walker,
  emit, redundant marks or count reuse changes.
- `durable-slots.md`: the "No cross-client slot sharing" non-goal is amended — a
  relay is the sanctioned way to share one slot's stream; clients still never
  share a slot directly. Its "No default slot name" rule stays for clients and
  is explicitly not applied to the relay.
- `client-lifecycle.md`: `$disconnect` closes the relay socket; one `error` per
  outage now covers the app↔relay link.
- `cli.md`: `subscription-setup` reads the metadata artifact; new flags
  `--narrow`, `--all-tables`; new command `relay` with its flags; new
  `cosmo.json#relay` keys. The "Publication setup" decision row's wording
  ("creates if missing") becomes "reconciles".
- `subscription-selfwrite.md`: unaffected — self-writes mark at commit through
  the same entry point in both modes.
- `observability.md`: `$metrics().live.relay`.
- `read-replicas.md`: a relay-mode refresh's barrier is the frame's end LSN — a
  standby past it has replayed the whole commit record, so the barrier is if
  anything stricter than the commit LSN direct mode uses.
- `metadata.md`: no artifact change; `subscription-setup` becomes its second CLI
  consumer (after `generate --check`).

## Out of scope / future work

- ~~**Matching in the relay**~~ (backlog B22 step 3) — **landed 2026-09-14** as
  [`relay-matching.md`](relay-matching.md): apps register self-describing
  footprints, the relay runs one trie per database and sends stale marks
  (subscription ids + neutrality + keyed rows) instead of rows, opt-in per
  client. Share groups stay per app; tables carrying dynamic membership
  conjuncts ride "rows mode" and are matched by the app as today. The `tx` frame
  stays the default and the fallback.
- ~~**Relay HA**~~ — **landed 2026-09-15** as [`relay-ha.md`](relay-ha.md): a
  standby that takes the slot when the leader's `active_pid` clears, apps with a
  list of relay URLs, and a `stalled` frame plus a fence so a leader that lost
  the stream stops serving. The `stalled` frame ships in both modes.
- ~~**Persistent replay buffer** across relay restarts (a file-backed ring)~~ —
  **closed 2026-09-15**, not deferred. The durable slot already re-delivers what
  a current app is missing: the ack is fan-out, so `confirmed_flush_lsn` never
  runs ahead of what every connected app received, and the next leader (or the
  restarted one) re-decodes that gap under the start-up grace and replays it. A
  file would rescue only apps that were **already behind** when the process went
  away — disconnected, or closed for `backlog` — and only where both processes
  share a volume; the other residual reset, a `since` lagging a keepalive
  advance inside the watermark interval, is not a buffering problem at all. A
  reset is correct over-invalidation, so the trade is a crash-safe on-disk ring
  against one refresh burst for apps that were already behind. Reopen if a
  deployment shows those resets mattering (`relay-ha.md` "Out of scope").
- **Browser consumers — closed 2026-09-25, not deferred.** The authorization
  layer they would need (which tables, which rows, per user) is not a relay
  feature waiting to be built: cosmo is backend-only (`README.md` "Settled
  decisions", item 4), so a browser never holds a connection to anything cosmo
  runs. The Non-goal above stands, and an app that wants to push changes to
  browsers does it from its own `Subscription`s, behind its own authorization.
- ~~**Prometheus exposition** on `/metrics` behind an `Accept` header~~ and
  ~~**a kick endpoint** over `Relay.disconnect`~~ — both **landed 2026-09-16**
  ("Endpoints" and "Prometheus", above), with the step-down endpoint
  [`relay-ha.md`](relay-ha.md) had left open.

## Runtime notes

- Modules: `src/relay/mod.ts` (the runtime-agnostic core — `ReplayBuffer`,
  `Relay`: connection registry, decode union with linger and grace, replay,
  watermark, routes, metrics), `src/relay/prometheus.ts` (the text exposition
  and the `Accept` test — pure, one snapshot in, one document out),
  `src/client/wire.ts` (the codec both sides share: frame types,
  `encodeTx`/`decodeTx`, the token subprotocol, LSN formatting),
  `src/client/transport.ts` (the `Transport` seam and `DirectTransport`),
  `src/client/relay.ts` (`RelayTransport`, the relay counters,
  `validateRelayOptions`), `src/runtime/serve.ts` (the listener adapters:
  `Deno.serve` + `Deno.upgradeWebSocket`; `node:http` + `ws`),
  `src/cli/relay.ts` (`startRelay` — checks, subscription, listener, the
  watermark poll, ordered shutdown — and the `relay` command over
  `onTerminate`), `src/runtime/env.ts#onTerminate` (SIGINT/SIGTERM on either
  runtime), `src/cli/config.ts` (`relay` keys, `resolveEnvRef`),
  `src/client/live.ts` (`LiveOptions.transport`, `watch` on index/deindex/swap
  with the net change, the acknowledgement gate on `runNow`, `markAllStale`),
  `src/client/mod.ts` (`subscribe.relay`, the transport choice, no
  `publications` on the instance in relay mode), `src/client/metrics.ts` +
  `src/types/client.ts` (`live.relay`). All join the coverage gate
  (`tests/coverage_gate.ts` gates `src/relay/` too); the Node listener and the
  Node signal path are `deno-coverage-ignore` ranges exercised by `pnpm test`.
- Dependencies: `ws` (+ `@types/ws`) for the Node listener only — loaded by
  dynamic import on the Node path, never under Deno or in the client. The fork
  is pinned at **3.8.2** (`TransactionInfo.end`, `SubscriptionHandle.position`).
- `cosmo relay` never exits on stream loss; it exits non-zero only on
  configuration errors, a held slot, a missing publication, or a listener bind
  failure.
- Tests. Unit (no Postgres): `tests/unit/wire_test.ts` — codec round trip
  including `unchanged`/TOAST, delete images, truncate, abort and `m`, the token
  subprotocol, LSN formatting; `tests/unit/relay_test.ts` — the core with fake
  sockets and a fake stream: replay buffer eviction and floor arithmetic,
  filtering including truncate/abort/`m`, watermark timing, protocol errors,
  routes and the token, backlog close, stream loss and the `reset` frame, linger
  and grace. E2e (`tests/integration/relay_test.ts`, the relay started
  in-process against the scratch database, on Deno and Node): start-time checks
  (no token, non-loopback without auth, bad listen, bad slot name, missing
  publication), a held slot and a taken port, endpoints and the token, relay ×
  slot exclusivity and URL validation, a wrong token as one loud error, two
  clients with disjoint watch sets, parser parity on a primary-key predicate,
  position frames on a quiet connection, a kicked connection resuming from the
  buffer, a relay restart on a durable slot resuming (with a transaction
  committed while it was down), `$disconnect`, a temporary slot's restart and
  recreation (`pg_terminate_backend` on its walsender → `reset`) both resetting,
  and the CLI command running until `SIGTERM` (config and flag validation, the
  ordered shutdown log).
