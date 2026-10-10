# Relay matching — the trie in the relay

> **Status (2026-09-14).** **Implemented.** This is step 3 of backlog B22,
> deferred by `relay.md` ("Out of scope / future work"). It adds a second
> fan-out mode to the shipped relay; step 2's `tx` frame stays the default and
> the fallback. This spec describes the shipped contract; the paragraphs marked
> _built_ record where the build settled a detail differently from the design.

## Overview

The relay of `relay.md` is a transport: it knows which **tables** each
connection watches and nothing about the queries behind them. Every app instance
therefore receives every committed transaction touching a table it watches,
decodes every row of it through its own parsers, routes each change through its
own trie and runs its own matcher — N app instances doing the same work N times
over the same bytes, to reach a verdict that is, for identical queries, the same
verdict.

This spec moves that verdict into the relay. An app that opts in **registers its
footprints** (what `subscriptions.md` "Registration" calls the index: the table
set, the per-table read set, the equality conjuncts, the count and placement
regions, the root primary key) instead of a bare table list. The relay holds one
trie per table for the whole database, runs `matchChange` once per change, and
sends each connection **stale marks** — subscription ids, the transaction's xid,
count neutrality, and the keyed-refresh row keys — instead of rows.

What the app keeps is everything that decides what to _do_ with a mark: the
walker and its throttle windows, share groups and refreshes, the snapshot test
that drops redundant marks, count reuse, keyed refresh, self-writes, emit
suppression. The relay answers one question — _which subscriptions may need a
refresh, and what can be proven about the change_ — and answers it once.

## Goals

- **One matcher per database.** Matching cost stops scaling with app instances;
  a transaction is routed once however many apps are connected.
- **Rows stop crossing the wire.** A mark frame is ids and flags; the row images
  that dominate today's frames are never sent to a matching-mode connection. An
  app that watches a hot table but subscribes to nothing it touches receives a
  frame with an empty mark list instead of every row.
- **Byte-identical fan-out.** For every registration the relay accepts, the
  marks it produces are the marks the app's own matcher would have produced from
  the same transaction. The invalidation matrix passes unchanged in both modes.
- **Never under-invalidate**, by the same rule as everywhere else: the relay
  narrows only where it can prove the narrowing, and every doubt — an unknown
  table, a drifted identity, an ineligible type, an unacknowledged registration
  — degrades to the floor.
- **No regression for anyone who does not opt in.** `tx` mode is untouched.

## Non-goals

- **No dynamic membership in the relay** (v1). `subscription-membership.md`
  registrations change after every refresh and carry an exposure window between
  a statement's issue and its resync; both are app-side lifecycle the relay
  cannot see. A table where a subscription holds membership conjuncts registers
  in **rows mode** (below) and is matched by the app exactly as today, so
  enabling matching costs no precision. Moving membership upstream is future
  work.
- **No result state, no rows retained** — unchanged from `relay.md`. The relay
  gains registrations (queries, key sets), never rows.
- **No query text, no SQL.** A registration is a footprint: table names, column
  names, canonical key strings. The relay never sees a statement, a projection
  or a value it did not need to compare.
- **No relay-side throttling, coalescing or refresh.** Marks go out per
  transaction; the walker stays in the app, per subscription.
- **No cross-app subscription identity.** Two apps running the same query share
  a relay-side _registration_ (a cost optimization, below), never a
  subscription: marks are addressed per connection.
- **No matching over replay.** A reconnect's replay is delivered as `tx` frames
  and matched by the app, which is what keeps replay precise (see "Reconnect").

## Approach

### The split

| Concern                                                 | Where, in matching mode |
| ------------------------------------------------------- | ----------------------- |
| Trie routing, `matchChange`, neutrality, keyed row keys | **Relay**               |
| Truncate, `m` (may-be-missing), abort markers           | **Relay**               |
| Walker, throttle windows, concurrency cap               | App                     |
| Share groups, superset statements, late joiners         | App                     |
| Redundant-mark dedup (the snapshot test), count reuse   | App                     |
| Keyed refresh (the splice), emit suppression, deltas    | App                     |
| Self-writes (`subscription-selfwrite.md`)               | App                     |
| Dynamic membership and its exposure window              | App (rows mode)         |
| Replay after a reconnect                                | App (`tx` frames)       |

The app keeps its whole matching stack — it is what serves rows-mode tables and
replay. Matching mode moves _where the steady-state verdict is computed_, not
which code exists.

### Registrations are self-describing

A registration carries everything the relay needs to match it. The relay loads
no metadata artifact and holds no schema of its own: two apps on different
artifacts (a rolling deploy) each describe the tables they read, and a
disagreement is detected rather than silently resolved.

Per subscription, per table:

```jsonc
{
  "mode": "marks", // or "rows" — see below
  "full": false, // the app's artifact recorded REPLICA IDENTITY FULL
  "columns": ["id", "title", "author_id"], // level-2 read set, or "all"
  "count": ["author_id"], // count region, "all", or null (count-neutral table)
  "place": ["author_id", "published_at"], // placement region, "all", or null
  "pk": [{ "column": "id", "oid": 23, "family": "number", "pgType": "int4" }],
  "eq": [ // static equality conjuncts, already normalized
    {
      "column": "author_id",
      "oid": 23,
      "family": "number",
      "pgType": "int4",
      "keys": ["n:5"]
    }
  ]
}
```

`columns` / `count` / `place` are column names — the matcher compares them
against the relation's own column names and never needs their types. `eq` and
`pk` carry types because values must be canonicalized: `keys` are the app's
`normalizeEq` output (`n:5`, `s:draft`, `d:2026-09-14`, the `NULL` key), and
`oid` / `family` / `pgType` are what lets the relay compute the same key from a
wire value.

**Canonicalization is the same two functions on both sides.** The relay
canonicalizes a wire value exactly as an app does:
`parseValue(parsers, oid,
text)` — the driver's own parser for that OID, from
`wire.ts` — then `normalizeEq(family/pgType, parsed)` from `footprint.ts`. Both
processes run the pinned fork, so the same text yields the same key by
construction. Probed rather than assumed (2026-09-14, `subscribe_raw` against
the fixture): `bigint`, `numeric`, `text`, `uuid` and enum labels arrive as text
the driver leaves alone, so both sides normalize the identical string;
`int4`/`float8` parse to the same number; `bool` arrives as `t`/`f` and the
driver's parser makes it a boolean; `date` arrives as `2026-09-14`;
`timestamptz` as `2026-09-14 08:30:44.354+00` and `timestamp` as
`2026-09-14 10:30:44.354`, both of which the driver — not a bare `new Date` —
turns into the epoch the app's conjunct was keyed by.

**The one way parity could break is excluded at the source.** Cosmo's `scalars`
codecs sit above the driver and never touch its parser table, and
`extensible-scalars.md` already bars `Opaque` / `Vector` columns from level 3,
so no cosmo feature diverges here. A caller-supplied `Sql` built with custom
`types`, however, installs real driver parsers, and the app cannot say which of
its columns they cover — metadata records a `pgType` name, not an OID. So the
declaration is per connection, not per column: `hello` carries `overrides`, the
OIDs the caller's `types` claim (`sql.options.types` — probed: `{}` on a
cosmo-built instance, the caller's keys otherwise, each naming its `from` OIDs).
**A connection declaring any override is answered `matching: false`** and runs
`tx` mode, where its own parsers decide and precision is unchanged; the client
logs one line naming the types and the reason. A client cosmo built the instance
for — every client that did not pass its own `Sql` — declares nothing and is
never affected.

**Eligibility.** A conjunct ships only when its family has a canonical form
(`normalizeEq` returns one) — the same families level 3 already accepts. An
ineligible conjunct is simply absent from `eq`; absent conjuncts only widen.
`eq: []` and `eq: null` both mean "no narrowing on this table".

### Rows mode

A table registered with `"mode": "rows"` behaves exactly as it does today: the
relay forwards its changes as row images inside the frame and the app matches
them itself. The client chooses rows mode for a table when:

- a subscription holds **membership conjuncts** there
  (`subscription-membership.md`) — dynamic key sets and the exposure window stay
  app-side, so matching mode costs no include precision;
- the table has **no `TableInfo`** in the app (out-of-artifact tables) — the
  app's floor rules for those are its own;
- the client set `subscribe: { membership: true }` (the default) and the table
  is an include target that will gain membership conjuncts on the first refresh.

Rows mode is per table per connection, so a query whose root table matches in
the relay and whose include tables ride rows mode is ordinary — and is the
common shape.

### The wire

Three frames are added to `cosmo-relay.1`; nothing existing changes shape.

App → relay:

```jsonc
{ "t": "hello", "since": …, "watch": [...], "matching": true, "overrides": [] }
{ "t": "register", "sub": 7, "epoch": 1, "tables": { "public.posts": { … } } }
{ "t": "deregister", "sub": 7 }
```

Relay → app:

```jsonc
{ "t": "ready", "resumed": true, "slot": "…", "position": "0/…", "matching": true }
{ "t": "registered", "sub": 7, "epoch": 1, "position": "0/…" }
{
  "t": "marks",
  "xid": 12345,
  "lsn": "0/1A2B3C4E",
  "date": 1757203200000,
  "marks": [
    { "s": 7, "n": true, "k": ["7"] },   // subscription, count-neutral, row keys
    { "s": 9, "n": false }
  ],
  "relations": { … },                    // rows-mode tables only, as in `tx`
  "changes": [ … ]                       // rows-mode tables only, as in `tx`
}
```

- **`matching` is negotiated.** A client that asks for it and a relay that
  supports it agree in `ready`; a relay that does not answers `matching: false`
  and the client runs `tx` mode with one `console.warn` naming the relay's
  version. The client never silently loses precision — `tx` mode is the full
  matcher.
- **A `marks` frame is one committed transaction**, atomic like `tx`: the marks
  the relay computed _and_ the rows the app must match itself. The app's
  consumer merges both into one per-xid buffer, so neutrality and keys compose
  across the two halves exactly as they compose across changes today.
- **`marks` is sent even when empty** (`"marks": []`, no `changes`) whenever the
  transaction touched a table this connection has registered. That is what lets
  the app move its resume point and, for a rows-mode table, see that a
  transaction it might have been exposed to went by.
- `k` is the keyed-refresh row keys (`matcher.ts#rowKey` form) when every change
  behind that mark named a row, absent otherwise. `n` is the merged count
  neutrality.
- A `register` for a subscription id already registered on the connection is a
  **swap** (`patch()`, navigation, a membership resync that changes modes); the
  epoch increases monotonically and a stale epoch is ignored. `deregister`
  removes it.
- A `register` before `hello`, a malformed table entry, an unknown mode, or a
  `marks`-mode table with an `eq` entry whose family has no canonical form
  closes the connection (1008, `protocol`) — the client never sends one, so this
  is an implementation bug, loud.

### Ordering: the registration acknowledgement

Step 2 closed one race with the `watching` acknowledgement: a first read must
not run until the relay is decoding the table, or a transaction committing after
the read's snapshot could be dropped before anyone watched it. Matching mode
adds the same race one level down — a _new subscription on an already-watched
table_ — because the relay now needs the registration, not just the table, to
produce that subscription's mark.

`registered` closes it, and the client's existing gate carries it: the initial
run of a subscription waits for its own `registered` (or its table's `watching`,
whichever is outstanding) exactly as `runNow` waits today. One round trip per
subscription start, none per refresh, and — as with `watching` — the wait
applies only while connected: a disconnected client's pending `hello` carries
every registration, and `ready` acknowledges them all, so no query hangs on a
relay that is down.

_Built (B435):_ "disconnected" ends when the `hello` is sent, not when `ready`
arrives. A registration, a deregistration or a watch made between the two is in
neither the `hello` (built before it) nor any frame (nothing is sent before
`ready`), so `ready` sends the difference — the table set's change as one
`watch`, each registration made or replaced as a `register`, each dropped one as
a `deregister` — and whoever waited on those changes waits for the relay's
answer to them. Before this, `ready` recorded such a registration as held: a
subscription made in that window was never marked, and a cached read was
admitted and never evicted. The read cache rides the same gate (`read-cache.md`
"Admission").

### Reconnect, replay and resets

`hello` carries `matching: true`, the `since` position and **every current
registration** (the connection is new; the relay holds nothing for it). Resume
rules are unchanged — `since >= base`, and every registered table complete since
at or before `since`.

**Replay is delivered as `tx` frames**, matched by the app. The relay's replay
buffer holds transactions, not per-connection verdicts, and re-matching an old
transaction against today's registrations is not the question the app asked. The
app already owns a matcher for rows mode; replay uses it. Live frames after the
replay are `marks` again, in stream order.

`reset` is unchanged: everything stale, registrations re-sent with the next
`hello`.

### Doubt, and what the relay must never narrow

Every rule below is the relay reaching the floor — marking every registration on
the table with `n: false` and no keys:

- a table with **no registration** on the connection: nothing is sent for it
  (its changes reach nobody, exactly as an unwatched table does today);
- **`truncate`** of a registered table;
- the **`m` marker** (a table that joined the decode union mid-streamed
  transaction);
- **replica-identity drift** — the registration says `full: true`, the wire
  relation says otherwise. Apps disagreeing about a table's identity resolve by
  `full: true` (drift is the safe side), and the relay logs it once naming the
  table and the apps' disagreement;
- an **`eq` key the relay cannot compute** for a change (a TOASTed value, an
  invisible old side, a value with no canonical form) — the existing
  `sideMatches` doubt rules, unchanged, because it is the same function;
- a registration whose **epoch is mid-swap** (a `register` being applied while a
  transaction is matched): the relay applies registrations between transactions,
  never during one.

### Cost: one registration for N apps

Registrations are deduplicated relay-side by a content hash of the registration
(the canonical serialization of the table entry, the same discipline `share.ts`
uses for share keys). The trie stores hash ids; each hash carries the
`(connection, subscription)` pairs behind it. Twelve app instances running the
same dashboard query cost one trie path and one match, then twelve mark entries
— which is the property that makes relay-side matching worth the hop. The dedup
is invisible on the wire: an app addresses its own subscription ids and never
learns another app's.

### Metrics

`GET /metrics` gains, alongside the existing keys:

```jsonc
{
  "matching": {
    "connections": 3, // of `connections`, in matching mode
    "registrations": 48, // distinct (deduplicated) registrations
    "subscriptions": 120, // (connection, subscription) pairs behind them
    "tables": 9, // tables with at least one marks-mode registration
    "matched": 88102, // changes routed through the relay's tries
    "marks": 12043, // marks produced
    "floored": 17 // changes that reached the floor (doubt), by count
  }
}
```

`$metrics().live.relay` gains `{ marksIn, marked, registrations }` — frames of
kind `marks`, marks received, registrations currently held by the relay for this
client — so an app can see its own share of the above.

## Decisions

| Decision              | Choice                                                              | Why                                                                                                                                                                                                                                                             |
| --------------------- | ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Opt-in                | Per client, `subscribe.relay.matching`, negotiated in `hello`       | A shipped relay's invalidation path must not change under anyone on upgrade; the people who want the saving ask for it, and both modes stay pinned.                                                                                                             |
| Schema source         | Self-describing registrations; the relay loads no artifact          | A rolling deploy legitimately runs two artifacts at once; an app describing its own tables cannot disagree with itself, and two apps disagreeing is data.                                                                                                       |
| Canonicalization      | The app's own two functions, run relay-side on the driver's parsers | Parity by construction rather than by a second implementation; the probe pins every family's text form.                                                                                                                                                         |
| Caller `types`        | A connection declaring overrides runs `tx` mode                     | The one way a custom parser can make two sides disagree. The app knows its OIDs, not its columns' — so the whole connection steps back to the mode where its own parsers decide, losing nothing.                                                                |
| Membership            | Rows mode for tables holding membership conjuncts                   | Dynamic sets and the exposure window are refresh lifecycle; keeping them app-side means opting in costs no include precision. _Amended 2026-09-16: the keys ship upstream (`relay-membership.md`); rows mode is what a relay that cannot take them still gets._ |
| Rows mode granularity | Per table, per connection, inside the same frame                    | One transaction stays one frame and one per-xid buffer, so neutrality and keys compose as they do today.                                                                                                                                                        |
| Empty frames          | Sent whenever a registered table was touched                        | The app's resume point tracks the stream, and an exposed rows-mode query still learns that something happened.                                                                                                                                                  |
| Replay                | `tx` frames, matched by the app                                     | The buffer holds transactions, not verdicts; the app's matcher is right there and re-matching old transactions against new registrations answers nothing.                                                                                                       |
| Acknowledgement       | `registered` gates a subscription's initial run                     | The `watching` race, one level down; the gate already exists and costs one round trip per subscription, not per refresh.                                                                                                                                        |
| Dedup                 | Content-hash registrations, shared trie entries                     | The whole point: N instances of one query cost one match. Mirrors `share.ts`'s canonicalization discipline.                                                                                                                                                     |
| Doubt                 | Floor, always, and the same `matchChange` code                      | "Never under-invalidate" is not re-proved here — the relay runs the function the app's suite already pins.                                                                                                                                                      |

## Edge cases

- **A subscription registered while a transaction is mid-match**: registrations
  apply between transactions; the app's `registered` position tells it which
  transaction it is covered from, and its initial run waits for exactly that.
- **An app registers a table the relay does not watch yet**: the decode union is
  still driven by the `watch` frames of `relay.md` — registrations add detail
  about tables, they do not replace the set — so `watching` and `registered`
  both land and the start-up grace / linger rules are unchanged. _Built:_ the
  design left this implicit; keeping one channel for the union means the linger,
  grace and resumability machinery needed no changes at all.
- **Two apps, one table, different `full`**: the relay takes `full: true` and
  floors the table when the wire disagrees — the conservative resolution, logged
  once.
- **An app with matching on and no eligible conjuncts anywhere**: every table
  registers at the floor, marks are table-level, and the saving is the rows that
  no longer cross the wire. Still a win; never a loss.
- **A caller-supplied `Sql` with custom `types`**: `ready` answers
  `matching: false`, the client warns once naming the types, and runs `tx` mode
  — full precision, no saving.
- **`patch()` / navigation**: a `register` swap at a higher epoch; the initial
  run of the new shape waits for its `registered`, as a fresh subscription does.
- **A rows-mode table whose registration later loses its membership conjuncts**:
  a swap to marks mode at the next epoch; nothing else changes.
- **Relay restart**: apps reconnect, re-send registrations in `hello`, resume
  from the buffer as `tx` frames and continue in marks mode — the restart is one
  replay window of app-side matching.
- **`deregister` for an unknown id**: ignored (a destroy racing a reconnect).
- **An app that never registers anything** (`hello` with matching and no
  subscriptions): receives `position` frames only, as today.

## Interactions

- **`relay.md`**: the "No matching in the relay" non-goal becomes "matching is
  opt-in per connection, see `relay-matching.md`"; the future-work entry closes.
  Every step-2 mechanism — replay, linger, grace, the watermark, backlog caps,
  `reset`, the token — is unchanged and serves both modes.
- **`subscriptions.md`**: the contract is untouched. Marks arrive from a second
  source; the snapshot test, count reuse, keyed refresh and the walker read them
  the same way. "Transport filtering" gains registrations as the finer filter.
- **`subscription-index.md`**: the trie and `matchChange` gain a second host.
  The modules move to a shared location; share groups stay per client.
- **`subscription-membership.md`**: unchanged as a contract. Its move into the
  relay is [`relay-membership.md`](relay-membership.md), which leaves the key
  extraction, the cap and the exposure window itself exactly where they are.
- **`extensible-scalars.md`**: its level-3 exclusion for `Opaque` / `Vector` is
  what keeps cosmo's own codecs out of the parity question.
- **`observability.md`**: `$metrics().live.relay` gains three counters;
  `/metrics` gains the `matching` block.
- **`durable-slots.md`**, **`read-replicas.md`**,
  **`subscription-selfwrite.md`**: unaffected — the slot, the LSN barrier and
  self-write marking are all outside this change.

## Out of scope / future work

- ~~**Membership in the relay**~~ — **landed 2026-09-16** as
  [`relay-membership.md`](relay-membership.md): the key sets travel in `eqDyn`,
  the relay registers the floor beside them, and the exposure window — still the
  app's — closes on the registration acknowledgement instead of on the resync.
- **Relay-side coalescing — closed on its numbers** (2026-09-16, recorded here
  2026-09-25): one mark frame per app per throttle window instead of per
  transaction. `bench/sizes.ts` "Frames per transaction" measured what it would
  save: an app receives exactly one frame per transaction, 88 bytes in marks
  mode, so a window covering K transactions saves K−1 frames of 88 bytes and no
  payload — against the walker's windows on the wire and a delay on every mark.
  Reopen only for a deployment whose transaction rate makes frame count itself
  the bottleneck.
- ~~**Registration compression**: a shared dictionary for repeated column names
  across registrations.~~ **Measured and dropped** (B43, `bench/sizes.ts`). Over
  fifty bare registrations the dictionary gets 59.7% and plain `deflate-raw`
  over the same bytes gets **98.1%** — a batch of registrations is mostly
  repeated short strings, which is what a general compressor is for. On the case
  the bytes have actually moved to — one registration carrying 1,000 membership
  keys — the dictionary gets 1.2%. What shipped instead is
  `relay-membership.md`'s **delta**, which beats even deflate there (98.7%
  against 80.7%) and needs no transport compression to exist.
- **Cross-app share groups — closed 2026-09-25, folded into the relay-hosted
  cache.** The relay knows two apps ask the identical question and could say so.
  Staggering them saves nothing: each app still runs the refresh, so the
  database answers the question once per app either way, only at different
  moments. What would cut that is one answer shared by every app, and a shared
  answer is a cache — the relay-hosted one `read-cache.md` parks, with the
  admission rule that makes it correct. That bullet is where this reopens.

## Runtime notes

- Modules: `trie.ts`, `matcher.ts` and the pure half of `footprint.ts`
  (`normalizeEq`, key shapes) move to a location both sides import — the
  simplest shape that keeps `src/client/` runtime-agnostic is to leave them
  where they are and have `src/relay/` import them, as `src/relay/mod.ts`
  already imports `src/client/wire.ts`. New: `src/relay/match.ts` (the
  registration registry, dedup, per-connection mark assembly),
  `src/client/registration.ts` (footprint → wire registration, eligibility and
  the `types` exclusion), frames in `src/client/wire.ts`, negotiation and the
  registration gate in `src/client/relay.ts` + `src/client/live.ts`.
- The coverage gate covers `src/relay/` already; the new modules join it at 100
  % line and branch like everything else.
- Tests. Unit: registration encode/decode round trip including every family's
  eligibility and the `types` exclusion; the relay's registry (dedup, epochs,
  swap, deregister, drift resolution); mark assembly from fake transactions
  including truncate, `m`, aborts and the neutrality/keys merge. E2e: the
  **whole `live_test.ts` invalidation matrix run against a matching-mode
  client** — the acceptance is that it passes unchanged, which is the only proof
  that fan-out is byte-identical — plus the registration gate (a subscription
  created on an already-watched table does not miss a transaction committing
  immediately after), rows-mode include precision (a membership-bearing query
  keeps its M7 precision with matching on), replay after a kick arriving as `tx`
  frames, a relay that answers `matching: false`, and two clients whose
  identical queries share one relay-side registration (`/metrics` proves the
  dedup).
