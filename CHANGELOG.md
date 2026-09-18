# Changelog

## v0.9.0 — 2026-09-18

What handing the pipeline shapes it had never seen found. B49 came from
re-pulling `examples/tasks` after `subscription-setup --tenant-key` had added
its indexes; the eight after it came from doing that deliberately — five scratch
databases of legal Postgres the e2e fixture does not carry, run through `pull`,
`generate` and the client, reading what came out. Every one of those shapes now
lives in `tests/integration/shapes_test.ts`, so the next awkward schema has a
place to go.

### Breaking: two derived relation names change (B56)

Both were naming, and both change what an entry file calls a relation. Re-run
`pull`, rename at the compile errors:

- An FK to a natural key no longer gets a plural name for a to-one:
  `shipments.warehouse_code → warehouses(code)` emits `Warehouse`, not
  `Warehouses`. The rule drops the referenced column's own name as a suffix (it
  used to strip only `_id` / `Id` / `_fk`) and singularizes the fallback.
- A self-referencing FK always takes the `Via` form:
  `categories.parent_id → categories` emits `Parent` and `CategoriesViaParent`,
  never `Parent` beside `Categories`.

Measured against the 23-model e2e fixture before committing: those two renames
are the whole diff.

### Any model: a query key off `Object.prototype` (B50)

`meta.relations[prop]`, `meta.columns[prop]` and `schema.models[key]` were
plain-object lookups, so `toString`, `constructor`, `valueOf` or
`hasOwnProperty` in a `select`, `where`, `orderBy` or `data` read as a hit, took
the relation branch and died in a raw `TypeError` — and `create` accepted such a
key and dropped it in silence. Every unknown key now gets the same answer a typo
always got: `CosmoError: unknown column user.toString`. Fixed at intake:
`createClient` rebuilds the artifact's `columns`, `relations`, a polymorphic
discriminator's `map` and the `models` record prototype-less. The CLI had the
same hole twice — the docs side channel of `generate --classes` (a column named
`constructor` crashed it) and the introspection cache, which now parses through
a null-prototype reviver.

Found beside it: `include` never checked its keys, so `include: { nope: true }`
or a column named there reached the relation builder as `undefined`. It says
`unknown relation post.title` now.

### `pull` writes files that parse (B51)

One column named `2fa_enabled`, `order#` or `we"ird`, or a table named
`2023_archive`, made `pull` report success and write a base file TypeScript
refuses — every model in it lost, and the only recourse was renaming the column.
`naming.ts` owns the rule now and every emitter goes through it: a property
position quotes (`'2faEnabled'`, `'order#'`), a type position sanitizes
(`_2023ArchiveBase`), and a class field takes the computed form for
`constructor`, the one name a class body refuses. Emitted names also dodge the
names their own file imports (an enum named `json` is `JsonEnum`; an entry that
would collide with the scaffold's `ModelEntry` is `ModelEntry_`), and a column
whose camelCase is empty (`"_"`) keeps its own spelling, because `''` is a legal
key and `select "_" as ""` is not legal SQL.

### `Generated<T>`: a computed column is read-only (B52)

`total numeric GENERATED ALWAYS AS (quantity * unit_price) STORED` used to emit
`Auto<…>` — optional on create, but writable — so a payload naming it compiled
and Postgres refused it (428C9). `pull` emits `Generated<T>` for
`attgenerated <> ''`; the tag drops the column from `CreatePayload` and
`UpdatePayload`, the mutation compiler refuses it by name for untyped callers,
and it reads, filters and sorts like any other column. An entry may also declare
it on a trigger-maintained column, and `generate` records that.
`specs/generated-columns.md`, `docs/generated-columns.md`; `examples/blog`
carries one (`comments.body_length`).

### Schema shapes `pull` now gets right

- **A join table with a surrogate key is a join table** (B53).
  `post_tags (id,
  post_id, tag_id, UNIQUE (post_id, tag_id))` got no
  `HasManyThrough` at either end because the detector required every primary-key
  column to be an FK; `specs/cli.md` had only ever said "two-FK tables". A
  two-FK table now qualifies when its primary key **or any unique group** covers
  exactly the two FK column sets.
- **Mutual foreign keys no longer emit one property twice** (B54). belongsTo
  names were deduped per owner and inverse names per target with nothing
  comparing the two, so `users.profiles_id → profiles` plus
  `profiles.user_id → users` produced a `Profiles` beside a `Profiles` (TS2300).
  The contested inverse takes the `Via` form it already used for
  several-FKs-one-name: `ProfilesViaUser`.
- **Inheritance children are named, not dropped** (B55).
  `CREATE TABLE … INHERITS (parent)` was skipped by the filter meant for
  partition children — no model, no cache entry, no warning. `pull` warns once
  per child, naming the parent; a child still is not modeled, and `specs/cli.md`
  says why (it does not inherit the parent's primary key, so no model could
  address one row).
- **Three type mappings gained a family** (B57). `uuid[]` is
  `ScalarList<string>`, `interval year to month` / `interval day to second(3)`
  are `Interval`, and a user type in `public` whose name shadows a built-in
  (`CREATE TYPE json AS ENUM (…)`) is the user type — `format_type` prints it
  bare, and cosmo used to map it as the built-in.

### A column can be in two unique constraints (B49)

`Unique<T, 'a' | 'b'>`. A column carried one label, `emit.ts` kept the last
writer, and `generate` derived groups that were **false** — measured:
`UNIQUE (workspace_id, number)` + `UNIQUE (workspace_id, slug)` became a group
over `number` alone, so `update({ where: { number: 3 } })` compiled and
addressed rows by a non-unique column. The limit was a spec decision
(`unique.md`, "Groups per column") whose two premises the fix falsified:
overlaps are what cosmo's own `subscription-setup --tenant-key` creates on every
tenant-keyed table with a business key, and the derivations already distributed.
`UniqueGroupKeys` / `SingleUniqueKey` ask membership instead of equality, the
emitter spells the label set as a sorted union, and a 23505 on an overlapped
constraint now names its group.

### Upgrading

1. `cosmo pull` — relation renames (B56) surface as compile errors in the entry
   file and in queries; computed columns gain `Generated<…>`; overlapping unique
   constraints gain their missing labels.
2. `cosmo generate` — the artifact gains the groups B49 lost and the `generated`
   flags.
3. Compile. A payload writing a generated column, or a selector leaning on a
   group the old emitter truncated, stops compiling — both are the fix working.

## v0.8.0 — 2026-09-17

What running the thing found. `examples/tasks` — a multi-tenant task tracker run
as a fleet of two instances behind one `cosmo relay` — was built because the
earlier backlog rounds came from reading the specs against Prisma and Drizzle
and from benchmarks, and nothing had yet used cosmo the way an application does.
Most of it held. Three things did not, and all three are in this release.

Two of them were the same sentence: **cosmo said non-null where Postgres says
null**. They reached it down independent paths — the type layer and the pull
emitter — and between them an optional relation was mistyped on read and had no
typed spelling for "set it to null" at all.

### Breaking: a nullable column now reads as nullable

**This will fail some compiles, and that is the point.** If a model has a
nullable column carrying any tag — most commonly a nullable foreign key, i.e.
every optional relation — its type changes:

```ts
// models.base.ts, unchanged — what `cosmo pull` has always emitted
assigneeId: FKey<Nullable<Numeric<number>>>;

// before: number        — and the row came back null anyway
// after:  number | null
task.assigneeId + 1; //  now an error, and always was a bug
```

The runtime never agreed with the old type: the artifact recorded
`nullable: true` and the decoder returned `null`. The fix is a null guard, not a
cast — a cast puts back exactly the bug the type was hiding.

Three surfaces move together:

- **Reads** are `T | null`.
- **`create`** accepts `null`, and the column stays optional.
- **`update`** accepts `null` — "unassign this row" is now spellable.
  `UpdatePayload` has always said the disconnect verb was omitted because
  "nulling the raw FK column already spells it"; until now it did not.

`Result`, `CreatePayload`, `UpdatePayload`, `Where` and `OrderBy` all follow
from the column type, so each picks this up without a knob.

### Nullability survives tagging (B46)

`null & Tag` reduces to `never` in TypeScript, so every bare-intersection tagger
deleted a `Nullable` it wrapped — and `pull`'s own documented house order
(`PKey < Unique < PartitionKey < FKey < Auto < Nullable < carrier`) is the
destroying one. Tag _order_ silently decided whether a column was nullable:
`Unwrap<FKey<Nullable<Numeric<number>>>>` was `number`, while
`Unwrap<Nullable<FKey<Numeric<number>>>>` was `number | null`.

`Auto`, `PKey`, `FKey`, `Custom`, `CustomSql`, `PartitionKey`, `Unique`,
`Hidden` and `Json` now keep the null arm outside the intersection — the shape
`DeletedAt` has always had. The two orders are one type, so an entry file may
spell either.

Every other tagger is unchanged, because none of them could lose a null in the
first place: `Numeric`, `Enum` and `ScalarList` bound their argument to a type
`null` does not satisfy, so a nullable argument is a compile error rather than a
silent drop; `Vector`, the six range taggers and the PostGIS families take no
wrappable type at all; and `Opaque` carries its type as a phantom on the tag,
never as an intersection member.

Emitting `Nullable` outermost would have been the cheaper half-fix. It was
rejected: it repairs the generated file and leaves every hand-written entry file
in the documented order silently wrong, which is this bug's worst property.

### An optional `belongsTo` is typed optional (B47)

`pull` hardcoded `nullable: false` for every derived `belongsTo`, so
`include: { Assignee: true }` on an unassigned row returned `null` while
`task.Assignee.name` type-checked — a TypeError waiting for the first unassigned
row, blessed by the type layer.

It is now derived: a `belongsTo` is optional exactly when one of its FK columns
is nullable, which is what Postgres's default MATCH SIMPLE means. **Re-run
`cosmo pull`** to pick it up; the inverse `HasOne` / `HasOneThrough` rule
(always optional) is unchanged.

### The publication is named once (B48)

`cosmo.json#publication` is what every CLI command reads — what
`subscription-setup` creates and what `relay` streams from — but `createClient`
never saw that file. Its own option was `subscribe.publication`, default
`'cosmo'`, so an app whose publication is called anything else passed the whole
CLI pipeline and then failed at the first live query, with an error naming the
default rather than the mismatch and advising that a _second_ publication be
created.

`cosmo generate` now carries the name into the artifact as an optional
`publication` on `CosmoMetadata` (additive; `version: 1` stays), and
`createClient` uses it when `subscribe.publication` is absent. **Re-run
`cosmo generate`**, then delete the `subscribe.publication` line — keep it only
to override the artifact for one deployment.

A project that configured no name leaves the field out rather than writing
`'cosmo'`: an artifact should not claim a name nobody chose, and defaulting
would have reported every existing artifact as drift. The field stays out of
`sourceHash`, which fingerprints the extracted schema; `generate --check`
catches a change to it anyway, because it diffs the rendered module.

### Upgrading

1. `cosmo pull` — optional relations gain `Nullable<…>`.
2. `cosmo generate` — the artifact gains `publication`.
3. Delete `subscribe: { publication }` from `createClient`.
4. Compile. Every new error is a real null the old types denied; fix each with a
   guard.

### Example

`examples/tasks` joins the repo — the app that found all three. A server with
sessions, a tenant boundary, optimistic concurrency and work claiming, run as a
fleet behind one relay, with `src/drive.ts` asserting what each instance sees.
It is not wired into CI (it needs a relay process and two app instances); it is
meant to be run by hand when the relay or the live path changes.

## v0.7.0 — 2026-09-16

The release measurement wrote. `bench/` landed — the repo's first benchmark
suite, and the honest gap behind every "cheaper", "flat" and "pays for itself"
in the specs — and four of its numbers then turned into changes: a copy that was
slower than the copy it replaced, a bound that meant 3 MB for one application
and 1,151 MB for another, a resync that sent a thousand keys to say one had
moved, and a hash that turned out to have been right all along. No behaviour a
query can see changes. The gate is unchanged — 100 % line/branch e2e coverage
against a real Postgres, on Deno and on Node, plus the Bun unit suite and the
workerd smoke test.

### Read cache

- **`cache.reads.maxBytes` bounds the store in bytes** (default **64 MiB**,
  `specs/read-cache.md` "Bounds", [guide](docs/read-cache.md)). `maxEntries`
  alone could not: retained heap per entry runs from **2,764 bytes** (10 rows ×
  5 columns) to **1,207,420** (1,000 rows × 20) — a **437× spread**, so the
  default `maxEntries: 1000` was a 3 MB cache for one application and a **1,151
  MB** one for another, with nothing in the configuration to say which. Both
  bounds evict LRU, whichever binds first.
  - An entry whose own estimate exceeds the whole bound is **never admitted** —
    storing it would empty the store to hold one answer — and is counted as
    `oversized`. `maxBytes: 0` removes the bound.
  - The estimate prices each value **by kind** — a string by length, a `bytea`
    by `byteLength`, a `Date` / `bigint` / non-Smi number by their own
    allocations, lists and json structurally — sampled at 16 rows **on a
    stride**, not the head: a page whose heavy rows are last must not be priced
    as though they were not there. The obvious proxy would not have worked; a
    sampled `JSON.stringify` is 0.01× a `bytea`'s real cost and throws on a
    `bigint` outright.
  - `$metrics().readCache` gains `bytes` (the gauge) and `oversized`.

### Relay

- **A membership resync that shifts by one key sends one key.** `register-delta`
  — `{ sub, epoch, base, tables }`, per column `{ add, remove }` — is negotiated
  through `hello.deltas` / `ready.deltas` and sent only when everything else is
  byte-identical to the last registration the relay **acknowledged** and the
  delta is the shorter of the two frames: **150 bytes against 11,428**, 98.7 %,
  for the swap `specs/relay-membership.md` measures ("The delta",
  [guide](docs/relay.md)).
  - `base` is a **content hash of the key sets, not an epoch**. The two sides
    number a reconnect's registrations differently by design — `hello` carries
    every registration the app holds and the relay applies them at epoch 1 while
    the app's own counter keeps climbing — so "the epoch the relay holds" is not
    a number the app knows, and a content hash is the stronger check anyway.
  - A delta that does not fit gets a **`resend`**, never a guess, and the app is
    still inside its exposure window when the resend arrives — the interval
    over-invalidates rather than under-.
  - It costs the relay **no per-connection memory**: a delta applies to the
    deduplicated registration entry, so N apps running one query still hold one
    copy.
  - `$metrics().live.relay` gains `deltas`, `deltaBytes` and `resends`;
    `/metrics` gains `membership_deltas_total` and `membership_resends_total`.
  - **The shared dictionary both relay specs parked on is dropped**, with
    figures rather than a plan: plain `deflate-raw` gets **98.1 %** of the
    dictionary's own target case where the dictionary gets 59.7 %, and on the
    case the bytes have actually moved to — one registration carrying 1,000
    membership keys — the dictionary gets 1.2 %.

### Performance

- **Shared rows copy by kind, not through `structuredClone`.** A shared live
  refresh — and by the same path every read-cache hit — was **1.7–2.3× slower**
  than the whole-row clone it replaced whenever a row carried a json, array,
  `Date` or `bytea` column: the copy is tens of nanoseconds and
  `structuredClone`'s per-call overhead is microseconds. `copyShared` copies
  each carrier by its own kind — **5–45× cheaper** per carrier — and the shared
  path now runs **1.7–2.6× faster** than clone-then-decode at 2 and 8 riders.
  The two whole-wrapper clones behind live `aggregate` and live `groupBy` went
  the same way.
- **Emit suppression's hash folds in place**, over the canonical walk instead of
  over a serialization built to be walked: **1.25–1.36×** across a 50-row
  wrapper, its decoded payload and a single row. The claim behind it holds from
  one member up — the raw hash replaces the decode **and** the payload hash an
  unsuppressed member computes anyway, which is 1.33× at one member and **10.7×
  at eight**.

### Benchmarks

- **`bench/` is the suite**: `deno task bench` times it, `deno task bench:sizes`
  weighs it, and its README maps every group to the spec sentence it answers.
  Deno-only, it reuses the unit suite's fixture so a number and a SQL pin
  describe the same schema, and it gates nothing — CI runs `deno check bench/`
  and the size report so the suite cannot rot, never a timing threshold on a
  shared runner.
- Two claims are now numbers rather than arguments. **The trie pays for
  itself**: routed-then-matched against matched-on-all is 15× at 100
  registrations, 44× at 1,000 and 64× at 10,000, and a membership resync that
  keeps the discriminant order is a ~1.7 µs branch edit against a ~410 µs
  rebuild. **The relay's fan-out is flat**: one transaction costs 13 µs at one
  app and 21 µs at a hundred, and marks mode puts **88 bytes** per transaction
  on each app's wire where rows mode puts 1,136 — 12.9× less, for the ~4× CPU
  the relay spends matching on their behalf.
- **Relay-side coalescing is closed on those numbers.** A connected app already
  receives exactly one frame per transaction in both modes, so coalescing K
  transactions would save K−1 frames of 88 bytes and no payload at all, against
  a protocol addition and a delay on every mark.

## v0.6.0 — 2026-09-16

Two pieces of relay work, neither of which changes what a live query does: the
last thing a matching client matched for itself moves into the relay, and the
three operator endpoints the relay specs had left in their future work land. The
gate is unchanged — 100 % line/branch e2e coverage against a real Postgres, on
Deno and on Node, plus the Bun unit suite and the workerd smoke test.

### Live queries

- **Dynamic membership matches in the relay** (`specs/relay-membership.md`,
  [guide](docs/relay.md)). A matching client's include tables used to ride "rows
  mode": their key sets change after every refresh, which is lifecycle the relay
  could not see, so their row images kept crossing the wire and every app
  matched them itself — and in the shape membership exists for, that is the busy
  table. The keys now travel with the registration in their own `eqDyn` field,
  and the relay matches them like any other conjunct.
  - **The exposure window costs no round trip.** Between a refresh being issued
    and the relay holding the key set it produced, the relay answers that
    subscription at its **floor** — the same registration minus the keys, which
    it registers alongside them — as an _exposure mark_ the app applies only for
    that window. The window closes on the registration acknowledgement instead
    of on the app's own resync, so the app never trusts a key set the relay does
    not have yet.
  - **Negotiated, and safe in both directions.** A relay that does not take key
    sets keeps those tables in the previous behaviour; because the keys live in
    their own field, an older relay matches on the static conjuncts alone, which
    over-invalidates rather than under-invalidates. No configuration, no
    decision.
  - `$metrics().live.relay` gains `exposed`; `/metrics`'s `matching` block gains
    `membership` and `exposures`.

### Relay

- **`POST /v1/step-down`** (`specs/relay-ha.md` "Step-down") hands the slot to
  the standby on purpose — the fence's own teardown, then a hold-off
  (`stepDownHoldMs` / `--step-down-hold`, default 10 s) so the standby's poll is
  the one that takes it. The listener stays up in the standby's role, so an app
  that knows only that URL is told to look elsewhere. Refused `409` without
  `--ha` and on a process that is already standing by.
- **`POST /v1/clients/<id>/disconnect`** closes one connection: the app
  reconnects and resumes from the replay buffer, so a kick costs a handshake and
  invalidates nothing.
- **`GET /metrics` answers Prometheus** when the request's `Accept` names a text
  format; anything else keeps the JSON it always answered with. Names are
  prefixed `cosmo_relay_`, counters end in `_total`, and `disconnects` and the
  decode union become one series each per reason and per table.

## v0.5.0 — 2026-09-16

Relay HA — two relay processes take turns on one replication slot, so the relay
stops being the one component a deployment cannot lose. The slot _is_ the lock:
Postgres allows exactly one walsender on it and refuses the second with `55006`,
so one process leads, the other stands by, and split brain is impossible by
construction — no coordinator, no quorum, no lease. `specs/relay-ha.md` is the
contract; the guide is [docs/relay.md](docs/relay.md) "Running a pair
(failover)". The gate is unchanged — 100 % line/branch e2e coverage against a
real Postgres, on Deno and on Node, plus the Bun unit suite and the workerd
smoke test.

### Relay

- **`cosmo relay --ha`** (`specs/relay-ha.md`, [guide](docs/relay.md)) — a
  process that finds the slot held becomes a **standby**: it polls for the slot,
  serves probes, and promotes itself the moment the slot clears. Two processes
  with the same config are interchangeable, and neither needs to know the other
  exists.
  - **A handover keeps history.** The relay acks the slot on fan-out, so
    `confirmed_flush_lsn` never runs ahead of what every connected app has
    received: the gap is WAL the slot still retains, which the new leader
    re-decodes under `takeoverGraceMs` and replays from each app's own `since`.
    A client that was connected and current **does not reset** — that is the e2e
    acceptance, asserted alongside a write committed during the gap still
    invalidating.
  - **A blind leader stops serving.** Losing the stream sends every app a
    `stalled` frame, and then the fence — the `55006` its own reconnect hits, or
    `stallTimeoutMs` with no stream at all — closes every connection with close
    code 1012 `failover`, ends the driver instance and returns the process to
    standby, where it competes for the slot again. A `streaming` frame ends a
    stall that healed without a demotion.
  - **A standby is visibly not the leader.** `/healthz` answers `503` with
    `role` and the leader's pid, `/v1/stream` is refused with
    `503 {"error":"not leader"}` **after** authentication, and a database error
    never exits the process. A pair therefore works behind one load-balanced URL
    as well as behind two.
  - New config keys and flags: `relay.ha` / `--ha`, `acquireIntervalMs`,
    `graceMs`, `takeoverGraceMs`, `stallTimeoutMs`. `--ha` requires a durable
    slot and is refused with `--temporary`.
  - `/metrics` and `/healthz` gain `role`, `roleSince`, `leaderPid`,
    `promotions`, `demotions` and `stalls`.
  - The real failover bound is Postgres's `wal_sender_timeout` (60 s by
    default), not the poll interval: a host that vanishes without closing TCP
    holds `active_pid` until the walsender times out.

### Live queries

- **`subscribe.relay.url` takes a list.** Every attempt walks the whole list
  once, in order, with no favourite and no stickiness, and backs off only after
  a full round — so a client survives the leader moving whether or not the pair
  sits behind a load balancer. A single string still works unchanged.
- **`stalled` reaches the app as one outage**, not a reconnect storm: the error
  says the relay's replication stream is down, the latch holds until `streaming`
  or a reconnect, and the read cache stops admitting for its duration.
- `$metrics().live.relay` gains `url` (the entry currently connected),
  `failovers` and `stalls`.

### Fixed

- **A relay whose own stream was down told nobody.** An app could not tell "no
  writes" from "no invalidation", so its read cache kept admitting entries that
  no mark could ever evict and served them for a full TTL. The `stalled` frame
  ships in **both** modes, HA or not, because of this.
- **The relay client's reconnect backoff overflowed.** `50 << attempt` goes
  negative at attempt 26, so roughly 25 s of outage turned the reconnect into a
  hot loop; the shift is now bounded.

## v0.4.0 — 2026-09-14

One feature: an invalidation-backed read cache (backlog B30, the last open
item). The gate is unchanged — 100 % line/branch e2e coverage against a real
Postgres, on Deno and on Node, plus the Bun unit suite and the workerd smoke
test.

### Client

- **An invalidation-backed read cache** (`cache: { reads: { ttl, models } }`,
  backlog B30, `specs/read-cache.md`, [guide](docs/read-cache.md)): a non-live
  read's rows are held per client and evicted the moment a write touches them,
  using the same footprints, trie and marks that drive live queries. Opt-in per
  model; `ttl` is the ceiling on what invalidation could not prove, not the
  freshness you get.
  - A hit is never knowingly stale: marks evict immediately, an outage or reset
    empties the store, and a read that raced a commit is refused rather than
    stored. The store switches itself off rather than lower the promise.
  - Your own writes evict at commit through the self-write path, so
    read-your-writes holds without waiting for replication.
  - `findOne` / `findMany` / `count` / `aggregate` / `groupBy` participate;
    transactions, `$sql` / `$raw`, streams and locking reads never do, and a
    cacheable read runs on the primary.
  - An entry holds the raw driver rows: decode and custom resolvers run per hit,
    so every caller gets its own mutable result and resolver semantics are
    unchanged.
  - `$metrics().readCache` reports entries, hits, misses, admissions, refusals,
    evictions, expiries and single-flight rides; `client.$cache.clear()` is the
    escape hatch for changes replication cannot see.

## v0.3.0 — 2026-09-14

Relay matching — the trie moves into the relay. Backlog B22's third and last
step, opt-in per client and negotiated on the wire, so a shipped relay's
invalidation path does not change under anyone on upgrade.
`specs/relay-matching.md` is the contract; `docs/relay.md` gains "Letting the
relay do the matching".

### Live queries

- **`subscribe.relay.matching`** — a relay-mode client registers its
  subscriptions' footprints instead of a bare table list, and the relay runs one
  trie per table for the whole database, sending **stale marks** (subscription
  ids, count neutrality, the keyed-refresh rows) in place of row images.
  Matching cost stops scaling with app instances: registrations dedupe by
  content hash, so twelve instances of one dashboard query cost one trie path
  and one match. An app that watches a hot table but subscribes to nothing it
  touches now receives an empty mark list instead of every row.
- **Nothing above the transport changes.** The throttle windows, share groups,
  refreshes, the snapshot test that drops redundant marks, count reuse, keyed
  refresh, self-writes, emit suppression and every event a consumer sees are
  untouched — the acceptance is the whole live invalidation matrix passing
  unchanged against a matching-mode client.
- **One matcher, one implementation.** The relay imports the client's own
  `TableTrie` and `matchChange`, and canonicalizes with the client's own
  `parseValue` + `normalizeEq` over the driver's parser table, so the two sides
  cannot reach different verdicts.
- **It degrades loudly, never silently.** An older relay answers
  `matching: false` and the client matches in-process after one `console.warn`.
  So does a client that built its own `postgres()` instance with custom `types`:
  that driver parses those OIDs its own way, so the connection keeps full
  precision in transport mode rather than risk a different verdict.
- **Include tables with dynamic membership stay in rows mode**, decided per
  table and per epoch rather than up front — their key sets turn over on every
  refresh, which the relay cannot see — so M7's include precision is unchanged.
- **Metrics**: `$metrics().live.relay` gains `marksIn`, `marked` and
  `registrations`; the relay's `/metrics` gains a `matching` block (connections,
  tables, registrations, subscriptions, matched, marks, floored).

## v0.2.0 — 2026-09-14

Everything two assessments turned up after v0.1.0 — the feature gaps against
Prisma and Drizzle, and the subscription-efficiency levers (`plans/backlog.md`
B1–B41) — plus migrations, seeding and the relay. The gate is unchanged: 100 %
line/branch e2e coverage against a real Postgres, now with the suite running on
Node as well as Deno, the unit suite on Bun, and a workerd smoke test.

### CLI

- **`cosmo migrate`** — hand-written SQL files applied in order against a
  checksummed ledger, one transaction per file (`-- cosmo: no-transaction` opts
  out), with `new` / `status` / `baseline`, `--dry-run`, and an automatic `pull`
  plus reported `generate --check` afterwards. `status` exits non-zero when
  anything is pending or modified, so CI can gate on it.
- **`cosmo seed`** — a module run against a client the command builds from
  `cosmo.json`, typed through `defineSeed<Models>`; no implicit transaction.
- **`cosmo relay`** — one durable replication slot per database, fanned out to
  many app instances (below).
- **`cosmo subscription-setup`** now reconciles a `FOR TABLE` publication from
  the metadata artifact (`--all-tables` keeps the old `FOR ALL TABLES` form,
  `--narrow` converts one), and the runtime checks membership when the transport
  starts.
- **`cosmo pull`** renders `COMMENT ON TABLE / COLUMN / TYPE` as JSDoc above the
  base interface, the property and the enum alias; `generate --classes` re-emits
  every JSDoc the checker sees onto the class and its fields.
- **`cosmo generate`**'s `sourceHash` fingerprints the extracted metadata and no
  longer depends on the checkout path, so the artifact stops churning.

### Types

- **Relation targets resolve to entry models**, so a relation reaches the entry
  file's model (tags, custom columns and all) without redeclaring it.
- **`lang` is live on any model that reaches a translated one** through
  relations, not only on the translated model itself.
- **New column tags**: `Hidden<T>` (no default projection reads it),
  `UpdatedAt<T>` / `Version<T>` (optimistic locking through `ifVersion`),
  `Opaque<T>` and typed codecs for extensible scalars, `Vector<Dims>` for
  pgvector.
- The `Json` shape rule — tags strip before a shape drives its operators — is
  written into the spec and pinned.

### Client

- **Typed errors**: `DatabaseError` subclasses mapped from SQLSTATE
  (`UniqueViolationError`, `LockTimeoutError`, …) on every surface.
- **Observability**: an `onQuery` hook, `toSQL()` on any query, and `$metrics()`
  counters for statements, cache and live queries.
- **Transactions** gained retry with backoff, `SET LOCAL` statement and lock
  timeouts, and an `AbortSignal` on every query shape.
- **Streaming reads**: `findMany({ stream })` over the driver's cursor.
- **Raw SQL inside typed queries**: `$sql` builders in `where` / `orderBy` and
  `model.$raw` sources.
- **Payload validators**: `createValidators` over the metadata artifact,
  Standard Schema v1, no codegen and no Zod dependency.
- **Read replicas**: `connection: { primary, replicas }` with round-robin reads,
  `client.$primary` for read-your-writes, failover with a cooldown park, and a
  commit-LSN barrier a live refresh proves before it reads a standby.
- **Row locking**: `lock` on `findOne` / `findMany` inside a transaction, and
  the claim form of `updateMany` / `deleteMany` (`limit` + `orderBy` + `lock`).
- **Filter by a relation's count**: `Comments: { _count: { gte: 3 } }`.

### Live queries

- **The relay** — `cosmo relay` holds one durable slot per database, decodes the
  stream once and fans it out over WebSocket to clients configured with
  `subscribe.relay`, which hold no slot and need no `REPLICATION` grant. Bounded
  replay keyed by the commit record's end LSN, per-connection table filtering, a
  position watermark, `/healthz` and `/metrics`, a bearer token.
- **Delta emissions**: a `delta` of `{ added, changed, removed }` beside every
  `data` on the row surfaces, opt-in per listener; what is retained is one key
  and one payload hash per row, never rows.
- **Keyed refresh**: when every mark behind a refresh is an update to a root row
  the last result held and no changed column decides membership or placement,
  the refresh re-reads those rows alone and splices them into the rows it kept
  (`subscribe.keyedRefreshCap`).
- **Transport filtering**: the replication connection decodes only the tables
  the trie watches, in direct mode as well as through the relay.
- **Cheaper invalidation**: redundant marks deduped by snapshot visibility,
  count reuse on paginated results, late joiners riding an in-flight refresh, a
  raw-hash fast path, copy-on-share decode instead of per-rider clones, and
  self-write images treated as complete on any replica identity.

### Docs, example, CI

- **`docs/`** — 21 task-oriented guides whose 161 snippets are type-checked
  against `examples/blog`'s schema by `deno task check:docs`, so a guide cannot
  drift from the types.
- **`examples/blog/`** — a consumer project installed from GitHub, whose schema
  arrives through migration files and whose script runs unchanged on Node, Deno
  and Bun in CI, `cosmo seed` included.
- **CI** runs the whole milestone-close checklist on every push, tag and PR:
  format, lint, type-check, the Node build, the coverage gate on Deno and on
  Node, the Bun unit suite, the workerd smoke test and the example.

### Driver

- The postgres.js fork moves **v3.7.2 → v3.8.2**: `sql.end()` settles after a
  refused connection, `query.cancel()` returns the CancelRequest's promise, a
  query cancelled mid-handshake no longer strands its connection, a query
  cancelled while parked in a scope's queue no longer stalls that scope, a
  `subscribe_tables` predicate that can widen at runtime, and — for the relay —
  `subscribe_raw`, `TransactionInfo.end` and `SubscriptionHandle.position`.

## v0.1.0 — 2026-09-03

First tagged release: every spec in `specs/` implemented and gated at 100 %
line/branch e2e coverage.

- Type layer: tagged interfaces as the schema; `Select`/`Include`/`Where`/
  `OrderBy`/mutation payloads/results inferred end to end.
- Runtime client: single‑statement reads (LATERAL + jsonb), CTE‑chain mutations,
  transactions (callback, batch, manual; savepoints), soft delete, i18n fallback
  chains, PostGIS, ranges, full‑text search, custom columns (app resolvers and
  SQL expressions, also as class statics), compiled‑ statement cache.
- Live queries: invalidation + re‑query over the driver fork's transaction
  events; predicate trie with adaptive discriminants, shared refreshes, emit
  suppression, include precision, dynamic membership, self‑write fast path,
  durable (named) replication slots, `client.$disconnect()`.
- CLI: `cosmo pull`, `cosmo generate` (`--check`, `--classes`),
  `cosmo subscription-setup` (`--tenant-key`, `--replica-identity-full`,
  `--drop-slot`).
- Driver: postgres.js fork v3.7.2 (transaction events, durable slots with
  consumer‑driven acks, NULL array elements decode as null).
