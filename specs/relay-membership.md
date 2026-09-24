# Relay membership — dynamic key sets upstream

> **Status (2026-09-16).** Designed here, built in the same commit. This is the
> follow-up [`relay-matching.md`](relay-matching.md) left open ("Membership in
> the relay"): the last thing an app that opts into relay-side matching still
> matches for itself. The paragraphs marked _built_ record where the build
> settled a detail differently from the design.

## Overview

`relay-matching.md` moved the steady-state verdict into the relay, with one
exception: a table where a subscription holds **membership conjuncts**
(`subscription-membership.md` — `author_id ∈ {3, 17, 42}`, the parent keys of
the last result) registers in **rows mode**. Its row images cross the wire and
the app matches them itself.

That exception covers the table the traffic is on. The shape membership exists
for — `user.findMany({ where: { orgId }, include: { Articles: true } })` — has a
root table that is small and quiet and an include table that is large and busy,
and it is the busy one that rides rows mode. An app that opts into matching
therefore still receives every article write of the database, decodes it, and
runs its own trie over it; what it saves is the quiet half.

The reason was never that the relay cannot match a key set — a key set is an
equality conjunct, which is what the relay already matches. It was that the set
is **derived from the app's last result** and swapped on a lifecycle the relay
cannot see, with an **exposure window** between a refresh statement's issue and
its resync where the registered set is known to be stale and every change on the
table must reach the subscription anyway.

This spec ships the keys upstream and expresses the exposure window as a second
kind of mark, so nothing waits on a round trip:

- a membership table's registration carries its dynamic conjuncts in **`eqDyn`**
  beside the static `eq`, and the app re-sends it when the set changes — which
  is exactly when `subscription-membership.md` resyncs today;
- the relay holds **two** registrations for such a table — the full one
  (`eq ∧ eqDyn`) and the **floor** (`eq` alone) — and a change that matches the
  floor but not the full one produces an **exposure mark** (`"x": true`), which
  the app applies only while that subscription is exposed;
- the window **closes on the `registered` acknowledgement** rather than on the
  app's own resync: the relay must hold the new set before the app may trust it.

Rows mode does not disappear — a table with no `TableInfo` still has one — but
no table rides it for membership any more.

## Goals

- **The busy table matches in the relay too.** For the list-with-include shape,
  matching mode stops sending rows at all.
- **No latency added to a refresh.** The exposure window costs no round trip in
  the statement's path; the acknowledgement it closes on is already in flight.
- **Precision unchanged, in both phases.** Outside the window, membership
  narrows exactly as it does in-process. Inside it, the floor the relay applies
  is the same static registration the app's own `floors` map holds — neutrality
  and keyed rows included.
- **Never under-invalidate**, by the same rule as everywhere: every doubt
  floors, and the floor here is a registration the relay already holds.
- **No regression on a mixed deployment.** A client that meets a relay which
  does not answer for membership keeps today's rows mode.

## Non-goals

- **No relay-side exposure.** The relay is never told that a refresh is running.
  It could be — an `expose` frame the app waits for before issuing each
  statement — and that is the one design that removes the exposure marks from
  the wire; it also puts a relay round trip in front of **every refresh**, which
  is the hot path this whole feature exists to make cheaper. Unacknowledged
  hints are not an option: the window must start before the statement, and an
  unacknowledged hint cannot.
- **No rows retained, still.** A key set is not a row — it is the same data
  `subscription-membership.md` already keeps app-side ("only key sets are kept,
  never rows"), now also held by the process that matches. The relay gains
  registrations, never results.
- **No key extraction in the relay.** Which columns a hop keys on, the cap and
  its warning, the single-scope rule, the static-pin skip and the signature
  comparison all stay in the app. The relay learns a set of keys; it never
  learns what a refresh is.
- **No cross-app key sharing** beyond the content-hash dedup that already
  exists: two apps whose sets are identical share one trie entry, two apps whose
  sets differ by one key share nothing.
- **No new cap.** `membershipCap` (256) bounds what may be registered, so it
  bounds what may be sent.

## Approach

### The wire: `eqDyn`, and one more flag on a mark

A marks-mode table entry gains one optional field:

```jsonc
{
  "mode": "marks",
  "columns": ["id", "article_id", "user_id", "content"],
  "count": null,
  "eq": [{ "column": "article_id", "keys": ["n:12"] }], // static (M6)
  "eqDyn": [{ "column": "user_id", "keys": ["n:3", "n:17", "n:42"] }],
  "metas": [{ "column": "article_id", "pgType": "int4", "decode": "number" }, …]
}
```

`eqDyn` is exactly `eq`'s shape and normalizes the same way; `metas` covers
both. The **full** registration is `eq ++ eqDyn`, the **floor** is `eq` alone,
and the relay derives the floor rather than being sent it twice — dropping
`eqDyn` and the metas no other field names, which reproduces the canonical
serialization an entry with no dynamic keys would have had, so the two dedup
against each other.

A mark gains one flag:

```jsonc
{ "s": 7, "n": true, "k": ["7"] }   // matched the full registration
{ "s": 9, "n": false, "x": true }   // matched only the floor — while exposed
```

**Why a separate field and not more entries in `eq`.** A relay that predates
this spec ignores unknown keys in a table entry. With the dynamic conjuncts in
`eq` it would match on them and never send an exposure mark — the app's window
would have no floor, and a child write for a parent that entered the result
during a refresh would be dropped. With them in `eqDyn` it matches on the static
conjuncts alone: the floor, which over-invalidates and is sound. The field's
shape is what makes the mixed deployment safe before any negotiation runs.

### Negotiation

`hello` asks and `ready` answers, beside the `matching` pair:

```jsonc
{ "t": "hello", "matching": true, "membership": true, … }
{ "t": "ready", "matching": true, "membership": true, … }
```

A client starts **pessimistic**: until a `ready` confirms membership, a table
that gains membership conjuncts registers in rows mode, exactly as
`relay-matching.md` shipped it. That ordering is free in the common case —
membership appears on the first refresh's resync, which is necessarily after
`ready` — and it is what makes a reconnect to an older relay safe: the `hello`
of a client that was talking to a newer one does carry `eqDyn`, and the older
relay floors those tables (sound, as above).

The answer is per connection and can change on any reconnect. _Built:_ the
client does **not** re-publish when it changes — the next swap encodes the new
answer, and both intermediate states are sound: an older relay floors the
`eqDyn` it does not know, a newer one forwards the rows a rows-mode entry asks
for. Re-issuing every affected registration on the spot would have been a path
only a mixed-version pair could reach, and the correction is one resync away.
Nothing is warned about either — losing the capability costs no precision (rows
mode is what a v0.5 client always did); `/metrics`'s `matching.membership` is
where an operator sees whether the keys are upstream. A relay in `tx` mode
answers nothing here — there is no matching to have membership in.

### The exposure window, and what closes it

`subscription-membership.md` "The race" defines the window: from the moment a
refresh statement is **issued** until its rows **resync** the key sets, every
change on a table where the query holds membership conjuncts must reach it, at
its floor registration. A change consumed before the statement was issued
committed before its snapshot, so the statement already reflects it; a change
committed after may concern a parent that entered the result, which the stale
set would reject.

Two things change with the keys upstream.

**The floor arrives as a mark.** The app no longer sees the rows of that table,
so it cannot apply its floor registration itself. The relay applies it: for each
table entry carrying `eqDyn` it registers the floor alongside the full
registration, and a change that matches only the floor produces a mark carrying
`"x": true`. The app merges an exposure mark into the transaction's buffer when
the subscription is exposed and drops it otherwise. Merging the two is exactly
the verdict the app's own `routed()` union would have produced — the floor
matches a superset of the changes the full registration does, and each change's
neutrality and keyed row are the same under both registrations, which differ
only in the conjuncts.

**The window closes later.** Today it closes when the rows resync the sets; with
the relay holding them it must stay open until the relay **has** the new set,
which is what the `registered` acknowledgement of that swap says. So:

```
expose ─ statement issued ─ rows ─ resync + register ─────► registered ─ closed
         └──── the app floors on exposure marks throughout ─────────────┘
```

Every mark the relay computed from the old set was written to the socket before
the `registered` frame, so an app that applies frames in order has already
applied them under the floor. Nothing waits: the register frame is sent as the
rows are processed, and the refresh finishes and emits without regard to the
acknowledgement.

_Built:_ the client therefore resolves `registered` **on the same chain
transaction frames run on**. It did not before — acknowledgements were handled
synchronously off the socket, while frames queue behind an async chain — and a
`registered` overtaking a queued `marks` frame would close the window over marks
the old set produced. One line, and the invariant the whole window rests on.

_Built:_ the window is two conditions, not one: a refresh is in flight and has
not resynced, **or** a registration swap is unacknowledged. `end()` and `resync`
clear the first; the acknowledgement clears the second, and the engine keeps the
set of exposed ids from both, which the routed-set union and the exposure-mark
filter read alike.

_Built:_ **an exposure mark carries only what the ordinary one does not.** Every
change the membership keys accept matches the floor as well, so accumulating the
two sides independently would answer twice for every mark. The relay instead
gives a change to the exposure side only for the subscriptions its ordinary side
did not already answer **for that change** — the delta — which the app merges
into the same per-xid buffer while it is exposed. A transaction whose changes
all matched the keys therefore carries no exposure mark at all, and one that
mixes them carries two marks that compose, by the merge rule the app already
applies across changes.

### Registration and resync, as the app already does it

`subscription-membership.md` "Registration and resync" is unchanged, including
the cap, the warning, the single-scope rule, the static-pin skip and the
signature comparison that makes an unchanged set cost nothing. The one addition
is that a change to the set now also **publishes**: the engine re-encodes the
subscription's registration and sends it as a `register` swap at a higher epoch.
The relay applies registrations between transactions and ignores a stale epoch,
so a swap can never be applied halfway through a match.

A swap that **drops** membership (the cap crossed, the hop gone) is the same
event in reverse: the relay's old registration is narrower than the new floor,
and the exposure window — still open until the acknowledgement — floors on it.
Both directions of the swap are safe in flight for the same reason.

### Soundness

For a change _c_ on table _T_ where subscription _S_ holds membership conjuncts:

- _c_ matches the full registration ⇒ ordinary mark. ✔
- _c_ matches the floor only, and _S_ is **exposed** ⇒ exposure mark, applied. ✔
- _c_ matches the floor only, and _S_ is **not exposed** ⇒ dropped. Not exposed
  means the relay holds the key set of the most recently executed result (the
  acknowledgement said so), so _c_ concerns a parent outside that result. By
  `subscription-membership.md`'s invariant, a parent that entered the result
  after that execution did so through a root or upper-hop change committed at or
  after its entry — which marks _S_ through its own registration, and whose
  refresh resyncs the set. ✔
- _c_ matches neither ⇒ the static conjuncts reject it; the app would too. ✔
- Doubt of any kind (truncate, the `m` marker, a TOASTed or invisible value,
  replica-identity drift) ⇒ the relay floors **every** registration on the
  table, the full one included, so the ordinary mark carries it. ✔

The one new assumption is frame order: marks, `registered` and the app's
consumption of them are a single ordered sequence per connection. WebSocket
gives the first two; the built note above gives the third.

### Cost

- **Per transaction on a membership table**: marks instead of rows. A change the
  key set rejects still produces an exposure mark (~20 bytes) for each
  connection registered on the table, because the relay cannot know who is
  exposed — versus the whole row image today. A change the set accepts produces
  one mark.
- **Per resync**: one `register` frame per subscription whose set moved, bounded
  by `membershipCap` keys per conjunct. This is the one cost the feature adds —
  rows mode sent a frame only when a table _changed mode_, and a set that moves
  on every refresh now sends one every time. The comparison that matters is
  against what that table used to send back: every row image of every write to
  it. `subscription-membership.md`'s signature check still means a list whose
  parents are stable sends nothing at all.
- **Per app instance**: nothing, until the sets differ. Twelve instances of one
  dashboard whose parents agree share one registration, one trie path and one
  match, as `relay-matching.md` "Cost" describes; their exposure marks are
  addressed per connection.

### The delta

A resync re-sends the whole registration to move one key, and `bench/sizes.ts`
says what that costs: a registration carrying 1,000 membership keys is **11,428
bytes**, of which **96.7%** is the key set, at a flat 11 bytes a key. So a
subscription whose parents shift by one sends 11 KB to say 11 bytes, on every
refresh (B43).

`register-delta` says the movement instead:

```jsonc
{
  "t": "register-delta",
  "sub": 7,
  "epoch": 3,
  "base": "1a2b3c4d", // the key sets this was diffed against
  "tables": {
    "public.comments": [
      { "column": "author_id", "add": ["n:901"], "remove": ["n:900"] }
    ]
  }
}
```

**150 bytes for the same swap — 98.7%.** For comparison, in the same measurement
a shared dictionary over repeated column names gets 1.2% (it never touches the
keys, which is where the bytes are) and `deflate-raw` over the whole frame gets
80.7%. The dictionary is dropped on those numbers. Compression is not the
alternative it looks like either: `ws` has `perMessageDeflate` (off by default
since ws 7) and Deno's `upgradeWebSocket` has no equivalent, so it is a saving
available on one listener and not the other.

The rules, all of which fall back rather than guess:

- **Negotiated**, `hello.deltas` / `ready.deltas`, like everything else here. An
  older relay closes a connection that sends a frame it does not know, so the
  app sends one only after the relay has said it takes them.
- **Only the keys may move.** The app builds the delta against the last
  registration the relay _acknowledged_, and only when everything but `eqDyn` is
  byte-identical — same tables, same projection, same static conjuncts, same
  conjunct columns. Anything else is a whole `register`, which is always
  correct.
- **Only when it is smaller.** A swap that keeps nothing names every key twice,
  once removed and once added; the app sends whichever of the two frames is
  shorter.
- **`base` is a hash of the key sets, not an epoch.** An epoch is a statement
  about bookkeeping (and the two sides number a reconnect's registrations
  differently, since `hello` carries them and `ready` acknowledges the lot); a
  hash is a statement about content. The relay applies a delta only against
  exactly the sets it holds.
- **A delta that does not fit is a `resend`, never a guess.** Nothing held, a
  base mismatch, a table or a conjunct the base does not have: the relay sends
  `{ t: 'resend', sub, reason }` and the app answers with the whole registration
  at a new epoch. This is sound because the app is still _inside its exposure
  window_ when it happens — the window closes on `registered`, which a `resend`
  is not — so the interval is over-invalidated, never under. A stale epoch is
  ignored exactly as a stale `register` is; asking for a resend there would undo
  the newer registration that already landed.

The relay applies the delta to **the deduplicated entry**, which is where it
already holds the wire registration: N apps running one query hold one copy, so
taking deltas costs the relay no per-connection memory beyond a pointer per
table.

### Metrics

`/metrics`'s `matching` block gains two keys:

```jsonc
{
  "matching": {
    "membership": 12, // registrations carrying dynamic keys
    "exposures": 308 // exposure marks produced
  }
}
```

plus `membership_deltas_total` and `membership_resends_total` for the delta path
— a resend count that climbs means the two sides disagree about what is held,
which is sound (the fallback is the whole registration) but worth a look.

and `$metrics().live.relay` gains `exposed` — exposure marks this client
**applied** because a subscription was in its window — and `deltas` /
`deltaBytes` / `resends`, the swaps this client sent as a delta, the bytes that
saved against the frame it replaced, and the times it was asked for the
registration in full. The difference between the relay's `exposures` and the
apps' `exposed` is what the window costs; both being zero on a busy include
table means membership is doing its job.

## Decisions

| Decision           | Choice                                                     | Why                                                                                                                                                                                                                             |
| ------------------ | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Exposure           | App-side, from the relay's floor marks                     | The window must open before the statement is issued, so a relay-side window needs an acknowledged `expose` in front of every refresh. Marks cost bytes; that costs latency.                                                     |
| The floor          | Derived by the relay from `eqDyn`, registered beside it    | One entry on the wire, two in the trie. Deriving it guarantees floor ≡ full-minus-membership, which is what the soundness argument assumes.                                                                                     |
| Exposure mark      | A flag on an ordinary mark, not a frame of its own         | It merges into the same per-xid buffer by the same rule, so neutrality and keyed rows compose without a second code path.                                                                                                       |
| Window close       | The `registered` acknowledgement, in frame order           | The app may stop flooring only when the relay is matching with the new set; anything earlier is a hole exactly the width of the round trip.                                                                                     |
| `eqDyn` as a field | Separate from `eq`, ignored by older relays                | An older relay must land on the floor, not on a narrower registration it will never widen. The wire shape is the compatibility story.                                                                                           |
| Negotiation        | `hello.membership` / `ready.membership`, pessimistic       | Never a silent precision loss: unconfirmed means rows mode, which is what shipped. The first membership registration is always after `ready`, so the pessimism is free.                                                         |
| Key extraction     | Stays in the app, unchanged                                | It reads raw result rows through the compile plan; the relay has no result and no artifact. Only the outcome travels.                                                                                                           |
| Cap                | `membershipCap`, unchanged, enforced app-side              | What may be registered bounds what may be sent; a second cap in the relay would be a second answer to the same question.                                                                                                        |
| Rows mode          | Kept, for tables with no `TableInfo`                       | Out-of-artifact tables have no metas to canonicalize with; their floor rules are the app's own.                                                                                                                                 |
| Swap encoding      | `register-delta`, negotiated, hashed against the held sets | 98.7% of a 1,000-key registration, measured. A hash says what an epoch cannot: that the relay holds exactly the sets the app diffed against. A mismatch asks for the whole thing, which the exposure window already makes safe. |
| Replay             | Still `tx` frames, matched by the app                      | Unchanged from `relay-matching.md`: the app's matcher holds the current sets and its own exposure state, which is what makes replay precise.                                                                                    |

## Edge cases

- **Two apps, same query, different parents**: two registrations, two trie
  entries, no dedup — the hash is exact. They converge the moment their results
  do.
- **A hop crossing `membershipCap` mid-flight**: the next swap carries no
  `eqDyn`; the relay floors the table for that subscription, and the app's
  one-per-subscription warning is unchanged.
- **A registration swap that arrives out of order**: the relay ignores a stale
  epoch, and the client's window is still open (the acknowledgement it waits for
  is the newer one).
- **A subscription destroyed inside its window**: `deregister` removes both
  entries; a late acknowledgement finds no state and does nothing.
- **`patch()` / navigation**: `buildTables()` re-registers at the floor with no
  `eqDyn` and the first read waits for `registered`, as it does today; the first
  refresh after the move resyncs the sets.
- **An empty parent set** (an empty list page): `eqDyn` carries a conjunct with
  no keys, which matches nothing — the relay creates no trie branch for it and
  the table's changes reach nobody, which is the point of registering it.
- **A relay that answers `matching: true, membership: false`** (older, or in a
  mixed pair): those tables ride rows mode; everything else is matched.
- **A relay restart**: `hello` re-sends every registration including `eqDyn`,
  the replay arrives as `tx` frames the app matches itself, and live frames
  resume as marks. Unchanged.
- **A table that is a membership table for one subscription and a root table for
  another**: registrations are per subscription per table; the two are different
  entries with different hashes and do not interact.
- **A self-write on a membership table**: unchanged — self-writes never leave
  the app, route through its own trie (which holds the merged registration) and
  see the same exposure flag.

## Interactions

- **`relay-matching.md`**: its "No dynamic membership in the relay" non-goal and
  the rows-mode clause that implements it are superseded for tables with a
  `TableInfo`; its future-work entry closes. Everything else — the registration
  acknowledgement, the dedup, the `tx` fallback, replay, the `types` override
  rule — is unchanged and serves this too.
- **`subscription-membership.md`**: unchanged as a contract. Its exposure window
  gains a second closing condition (the acknowledgement) and its resync gains a
  publish; the cap, the extraction, the trie maintenance and the soundness
  argument are the same, now with the trie one process away.
- **`relay.md`**: unchanged. The decode union, linger, grace, replay and
  watermark are driven by `watch` frames, which registrations still do not
  replace.
- **`subscriptions.md`**: unchanged. Marks arrive the way they did; one of them
  is conditional on a flag the engine already keeps.
- **`read-cache.md`**: unaffected — a cache registration holds no membership.
- **`relay-ha.md`**: unaffected — a promoted relay receives every registration
  in the `hello` that follows the failover.

## Out of scope / future work

- **Suppressing exposure marks — closed on its numbers** (2026-09-25). The relay
  sends them because it cannot know who is exposed; an app could say so, with an
  unacknowledged `exposed: false` hint the relay acts on only while it holds it.
  `bench/sizes.ts` "Exposure marks" priced what that would save: an exposure
  mark is the frame an ordinary mark would be, **97 bytes** against 88, and one
  per transaction per app whatever the rows — against 1,156 for the row images
  the table sent before its key sets moved to the relay. Dropping it is a lookup
  in the app's exposed set. So a hint would save the same thing relay-side
  coalescing would have — a small frame, no matching, no refresh — for a
  protocol addition whose correctness rests on the relay honouring it only while
  it is current. Reopen with coalescing, for a deployment where frame count is
  the bottleneck.
- **Membership for relation filters and relation aggregates** (`some` / `none` /
  `every`, `_count`) — **closed with the app side**. The relay carries only the
  key sets the app computes, and `subscription-membership.md` rules these out
  there; the relay has nothing to add until the app has something to send.
  (B92's `include` + `_count` narrowing is the one `_count` the app does narrow,
  and it travels as an ordinary membership conjunct.)
- **A cross-app key-set union — parked on its counter** (2026-09-25). Twelve
  instances whose parents _nearly_ agree hold twelve registrations, and the
  relay could notice that two of them differ by one key and match the union
  once, narrowing per app. The delta above makes the resyncs cheap, not the
  registrations few, and each registration is already bounded by
  `membershipCap`. **Reopen when** `cosmo_relay_membership_registrations` runs
  close to `cosmo_relay_subscriptions` — nearly every subscription holding a
  registration of its own, nothing deduplicated — **and** the `mode` group of
  `bench/relay_bench.ts` puts that many registrations' match in the relay's
  critical path. The saving is match time, never wire bytes.

## Runtime notes

- Modules: `src/client/registration.ts` (`eqDyn` on the wire entry, the
  encoder's per-table plan, the decoder returning the full and floor
  registrations plus the floor's canonical hash), `src/relay/match.ts` (a second
  `Registered` per dynamic entry, its `exposers`, the `x` marks and the two
  counters), `src/relay/mod.ts` (the `membership` negotiation and the metrics
  block), `src/client/relay.ts` (the capability it reports, and `registered` on
  the transaction chain), `src/client/transport.ts`
  (`TransportSink.negotiated`), `src/client/live.ts` (the per-query dynamic
  conjuncts, the registration plan, the exposure window's second condition, and
  the exposure marks in `consume`), `src/client/subscription.ts` (`RegChange`
  carries the membership predicates it computed), `src/types/client.ts`
  (`live.relay.exposed`). No type-layer change.
- Tests. **Unit**: the wire round trip with `eqDyn` (including the derived
  floor's hash matching a natively-static entry's); the registry's two entries,
  their roles, dedup across roles and removal; mark assembly — an exposure mark
  where the floor matched alone, none where it would repeat the ordinary mark,
  and the floor path (truncate, `m`) marking through the full entry; the client
  asking for the capability, hearing a different answer on a reconnect, and
  releasing `registered` only behind a queued frame — the ordering the window
  rests on. **E2e** (`tests/integration/relay_match_test.ts`, where the
  rows-mode steps become membership steps — the shape the matching acceptance
  itself took, rather than a second run of the 962-line `membership_test.ts`): a
  child write for a parent outside the result staying silent **with no rows on
  the wire**, one inside it refreshing, the race (a child write committed during
  a slow statement) marking through an exposure mark, a hop crossing the cap
  putting its table back at the floor, and the relay's `matching.membership` /
  `matching.exposures` counters moving. The direct-mode matrix stays
  `membership_test.ts`'s, which is what the app-side half is still pinned by.
