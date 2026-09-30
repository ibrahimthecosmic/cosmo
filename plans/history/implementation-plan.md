# Implementation plan — from typed contracts to a running ORM

Status: **complete** — M1–M12 closed by 2026-09-03, and each Deferred item
became one of M9–M11. M13 (migrations) followed on 2026-09-04 from its own spec.
Kept as the record of how the build was sequenced;
`plans/implementation-state.md` is where things stand.

Adopted 2026-07-20. Decisions were settled in a spec interview; the contracts
live in `specs/` (see `specs/README.md` "Settled decisions"). This document
sequences the build. Each milestone is independently shippable and gates the
next; within a milestone, work items are ordered by dependency.

## Ground rules

- Specs bind: non-goals are product decisions; "Runtime:" notes are obligations.
  Deviations go back through a spec change, not around it.
- The type layer is regression-pinned. Any type change (there are exactly two
  planned — see M4) goes through the probe → fix → pin loop in `CLAUDE.md`.
- Every milestone verifies on both runtimes: `deno task check` +
  `deno task test` (Deno) and `pnpm run build` (Node), plus integration tests
  against a real Postgres (dockerized fixture DB seeded to exercise the
  `tests/models.ts` patterns).
- **100% e2e/integration coverage is a gate, not a goal.** Every milestone's
  runtime code must reach full coverage under the integration suite before the
  milestone closes — see "Testing & coverage" below for what counts and how it's
  measured.

## Testing & coverage

Target: **100% line and branch coverage of `src/` runtime code** (`src/client/`,
`src/cli/`, `src/runtime/`, and the value-level parts of `src/mod.ts`) **from
the e2e/integration suite alone** — tests that drive the public surface (CLI
commands, `createClient` and its query/mutation/ subscription methods) against a
real Postgres. `src/types/` is type-only and is covered by its own regression
suite (`tests/type-tests.ts`), not by runtime coverage.

Mechanics:

- Coverage is collected with `deno test --coverage` (added to the `test` task as
  `deno task test:coverage`) and reported with `deno coverage --lcov`; the gate
  fails the run below 100% for the milestone's in-scope modules.
- The dockerized fixture DB is the substrate for all integration tests; unit
  tests may exist for tricky internals, but they do not count toward the gate —
  the 100% figure must be reproducible with unit tests excluded.
- Error paths count: connection failures, constraint violations, malformed
  metadata, `--check` failures, subscription reconnects. If a branch can't be
  driven end-to-end (e.g. a defensive throw for a state Postgres can't produce),
  it is either deleted or annotated with an explicit coverage-ignore comment
  naming why — annotations are reviewed at milestone close and are the only
  permitted exclusions.
- Scope grows with the plan: at each milestone's close, the gate covers every
  module that milestone touched plus all previously gated modules. CI runs the
  gate on every PR once M1 lands.

## M1 — schema pipeline (`metadata.md`, `cli.md`)

The value-level schema; nothing else can execute without it.

1. `CosmoMetadata` type (`src/types/metadata.ts`, exported from `src/mod.ts`),
   plus a `deno check` probe pinning a sample artifact `satisfies` it.
2. Introspection gap fixes in `src/cli/introspect.ts`: unique
   constraints/indexes, `pg_attribute.attgenerated`, `relreplident` (+ identity
   index).
3. `cosmo pull`: rename the current `generate` command; PG-type → tag mapping;
   relation derivation (BelongsTo/HasOne/HasMany, through-pairs); base-file
   emission (+ `--split`); entry-file append-only scaffold; introspection cache
   (`models.base.meta.json`).
4. `cosmo generate`: checker-based extraction (TS compiler API, CLI-only
   dependency); `sourceHash`; metadata module + `Models`/`ModelsCombined` wiring
   emission; `--check` mode.
5. `cosmo.json` loading (upward search, `env:` URLs, flag overrides).
6. `cosmo subscription-setup` (publication + replica identity) — small, lands
   here because it's pure CLI.

Acceptance: round-trip a fixture DB → `pull` → hand-add entry-file semantics
(Custom column, DeletedAt) → `generate` → emitted models and metadata pass
`deno task check` / `deno fmt --check`; `generate --check` goes red when a model
is edited without regenerating; re-`pull` after a DB migration touches only the
base file. Coverage gate: 100% e2e coverage of `src/cli/` and `src/runtime/`,
driven through the `pull`/`generate`/`subscription-setup` commands against the
fixture DB (including failure exits: bad `cosmo.json`, unreachable DB, `--check`
red).

## M2 — read path (`query-compilation.md`)

1. Metadata intake in `createClient` (validation, cached lookup structures,
   decode plans).
2. The read compiler: single-statement SELECT with LATERAL+jsonb relation
   projection, soft-delete/i18n/polymorphic/full-text/CustomSql composition,
   footprint emission (behind a flag until M4 consumes it).
3. Decode: top-level native columns + JSON-flattened rehydration per metadata
   `decode` families.
4. `QueryPromise` lazy dispatch (construction never executes — typed contract).
5. App-resolver `Custom` execution: dep merging, one batched resolver call per
   query, positional merge, failure semantics per `custom-columns.md`.
6. Surfaces: `findOne`, `findMany` (offset + cursor incl. the take+1 peek),
   `count`, `aggregate`, `groupBy`.

Acceptance: integration suite asserts statement count == 1 per contract
operation (driver-level counter) and result parity against naive multi-query
references; type-level result shapes already pinned. Coverage gate extends to
the read-path modules in `src/client/`: every compiler composition branch
(soft-delete/i18n/polymorphic/full-text/CustomSql), every decode family, and
resolver failure semantics exercised end-to-end.

## M3 — mutations (`mutations.md`, `mutation-payloads.md`, `transactions.md`)

1. Singular create/update/delete/restore with RETURNING read-shape projection;
   soft-delete rewriting + `force`.
2. Nested writes as data-modifying CTE chains (FK dependency order from the
   metadata relation graph).
3. Bulk forms (count-returning) and `stream: true` → `MutationStream`.
4. `$transaction`: callback form, tuple batch (adopting lazy QueryPromises),
   manual client + `$savepoint`, options (isolation/read-only/deferrable).
5. ScalarList ops and JSON `patch` (`jsonb_set`) payload compilation.

Acceptance: atomicity tests (nested create fails midway ⇒ nothing persisted, no
explicit transaction), statement-count checks, transaction isolation matrix.
Coverage gate extends to the mutation and transaction modules, including
rollback/savepoint-release branches and `MutationStream` teardown.

## M4 — subscriptions (`subscriptions.md`)

Order within the milestone follows the settled surface order:
findMany/findOne/count → paginate/cursor → groupBy/aggregate.

1. The two type-layer changes, probe → fix → pin:
   `subscribe?: true | { throttle?: number }` (+ the `Q['subscribe']`
   discriminant updates in `src/types/client.ts`) and the documented
   settled-flag semantics of `SubscriptionEvents.data`.
2. Registration: footprints from the M2 compiler into the three-level index
   (table → column → equality-value).
3. The consumer: transaction-event intake, per-(sub)xid buffering, abort
   discard, commit-time merge — no awaits, no SQL on this path.
4. The matcher: level-1 floor; identity-precise narrowing;
   `REPLICA IDENTITY
   FULL` full precision; TOAST/`undefined` conservatism;
   truncate.
5. The walker: trailing-edge throttle (1s default, per-client +
   per-subscription), dedupe, concurrency cap, failure → stay stale + retry next
   window.
6. Emit surface: initial `loading`/`data`, settled `last`, `patch()` runtime
   re-validation + re-registration, `reload()`, `destroy()`; publication
   lazy-verify with actionable error.
7. Reconnect: teardown → mark all stale → refresh on re-establish.
8. Paginated/CursorPaginated refresh; then groupBy/aggregate surfaces.

Acceptance: the matrix from `subscriptions.md` runtime notes — invalidation
correctness per command × replica-identity mode, streamed-transaction aborts,
reconnect reset, throttle bounds under sustained writes, consumer non-blocking —
against the fork (`../postgres`) on a real Postgres. Coverage gate reaches 100%
of all `src/` runtime code: registration/matcher/walker branches (including
TOAST conservatism and abort discard) driven by real streamed transactions, not
synthesized events.

## M5 — subscription index & shared refreshes (adopted 2026-08-28)

`specs/subscription-index.md` binds. Internals-only: no type-layer changes, no
emit-contract changes, existing `live_test.ts` assertions pass unchanged.

1. The predicate trie (`src/client/trie.ts`): adaptive discriminants, routing
   per command × identity, exact `matchChange` recheck on the routed subset;
   LiveEngine consumes it in place of the flat per-table maps.
2. Shared refreshes (`src/client/share.ts` + `subscription.ts` + ride
   bookkeeping in `live.ts`): canonical share keys, superset statements,
   leader/rider execution with per-member finish + projection.
3. Acceptance: the spec's runtime notes — one statement per coalesced window for
   twins, tier-2 projection, per-member failure retry, re-keying, plus the
   unchanged M4 matrix. Coverage gate unchanged (100% on `src/client/`).

## M6 — include precision & emit suppression (adopted 2026-09-02)

`specs/subscription-index.md` "Include precision" + "Emit suppression" and
`cli.md`'s `--tenant-key` bind. Runtime-internal plus one CLI flag; no
type-layer changes.

1. Footprint: nested-where conjuncts per include target; join-key propagation
   from a pinned root (first hop; hasMany/hasOne, belongsTo, through join
   table); single-scope rule unchanged.
2. `subscription-setup --tenant-key`: `(pk…, tenant)` unique index +
   `REPLICA IDENTITY USING INDEX`, idempotent, loud skips.
3. Emit suppression: canonical payload hash per subscription, settled-marker
   guarantee, unconditional explicit refreshes.
4. Acceptance per the spec's runtime notes; coverage gate unchanged.

## M7 — dynamic membership (adopted 2026-09-02)

`specs/subscription-membership.md` binds. Runtime-internal; no type-layer
changes.

1. Live compiles inject include join keys as internals; per-hop key extraction
   from raw rows (hasMany/hasOne, belongsTo, through join+far, polymorphic per
   arm, i18n shadow).
2. Post-statement resync before emit, change-detected; cap (256, knob) + warn
   once; `membership: false` opt-out.
3. Engine: running ⇒ floor on membership tables (the race rule); shadow-table
   TableInfo synthesis; incremental trie set/delete.
4. Acceptance per the spec's runtime notes; coverage gate unchanged.

## M8 — self-write fast path (adopted 2026-09-03)

`specs/subscription-selfwrite.md` binds. Runtime-internal; no type-layer
changes.

1. Mutation closers project per-table image columns (new / old / deleted) for
   watched tables under `Ctx.selfWrite`; `CompiledMutation.images`.
2. Sinks: immediate dispatch outside transactions; buffered and flushed after
   COMMIT for `$transaction` (all three forms) and `MutationStream`.
3. Engine: `selfWrite(images)` routes synthesized FULL-identity changes through
   the trie and matcher; `old: {}` encodes doubt; cap ⇒ table floor.
4. Acceptance per the spec's runtime notes on a replication-less client;
   coverage gate unchanged.

## M9 — statement cache (adopted 2026-09-03; closed 2026-09-03)

`specs/statement-cache.md` binds. Runtime-internal; no type-layer changes, no
SQL text changes (existing pins stay).

1. `ctx.value(path, value)` at every value interpolation site in `where` /
   `compile` / `agg` / `mutate` / `payload`, with a grep gate forbidding raw
   value interpolation in the compiler directories.
2. Recording mode: placeholders → text + extraction list; shape key (canonical
   query with value markers, shape bits kept); `cache.ts` LRU; dispatch via
   `sql.unsafe(text, values)` for hits and misses alike.
3. Shadow mode (`cache: { shadow: true }`, `COSMO_SHADOW_CACHE=1` in the
   harness): the whole e2e corpus as the equivalence proof.
4. Acceptance per the spec's runtime notes, including the hit-cost
   microbenchmark; coverage gate unchanged.

## M10 — class statics (adopted 2026-09-03; closed 2026-09-03)

`specs/class-statics.md` binds. Type-layer change (probe → fix → pin) plus one
emitter line and a small runtime helper module.

1. `generate --classes` emits `static readonly cosmoModel = '<key>' as const`.
2. `src/types/client.ts`: export `ModelCustomConfig`, add `CustomStatics`,
   `CustomSource`, `CustomFrom`, `CustomDeps`, `DefineCustomConfig`,
   `CustomDefiner`; `tests/type-tests.ts` pins the acceptance list.
3. `src/client/custom.ts`: `defineCustom<M>()` → `define(key, block)` (identity;
   infers deps-typed rows) and `customFrom` (merge with duplicate / missing-key
   `CosmoError`s); barrel exports.
4. Acceptance per the spec's runtime notes; coverage gate unchanged.

## M11 — durable slots (adopted 2026-09-03; closed 2026-09-03)

`specs/durable-slots.md` binds. Runtime-internal plus one CLI flag; no
type-layer changes, no SQL text changes. Fork prerequisite first.

1. Fork v3.7.1 (`../postgres`): `onsubscribe({ slot, resumed })` and
   invalidated-slot recreation (`wal_status = 'lost'` ⇒ drop + create,
   `resumed: false`), each with a regression test upstream; bump the
   `package.json` pin + lockfile, `deno task check` + `pnpm run build` green.
2. `src/client/mod.ts`: `subscribe.slot` — name validation (`[a-z0-9_]{1,63}`)
   and the instance-mismatch `CosmoError` at `createClient`.
3. `src/client/live.ts`: `{ slot }` on `sql.subscribe`; active-holder
   verification in `start()` (pid-naming `CosmoError`); `onSubscribed(info)`
   marks all stale only on a reconnect with `resumed: false`. The consumer's
   promise is already the ack (marks placed before it resolves) — pin that
   ordering in a comment, no plumbing.
4. `src/cli/subscription.ts` + `main.ts`: `--drop-slot <name>`
   (`pg_drop_replication_slot`; missing ⇒ reported, active ⇒ error with pid).
5. Acceptance per the spec's runtime notes (a)–(f) beside the existing reconnect
   step; temporary-mode steps untouched; coverage gate unchanged; Node smoke
   with a durable slot.

## M12 — client lifecycle (adopted 2026-09-03; closed 2026-09-03)

`specs/client-lifecycle.md` binds. One type-layer addition (probe → fix → pin)
plus runtime changes in `mod.ts` / `live.ts` / `subscription.ts`; no SQL text
changes.

1. `src/types/client.ts`: `Client<M, L>` gains
   `$disconnect(options?: { timeout?: number }): Promise<void>`; type-tests pin
   presence on `Client`, absence on `TransactionClient`.
2. `src/client/subscription.ts`: the `LiveContext` tracks this client's live
   subscriptions; `src/client/live.ts`: keep the fork's subscription handle,
   `stop()` (timers, queue, `unsubscribe()`, `register` throws), and the outage
   flag — one cosmo-worded `error` with `cause` per outage, reset on
   `onsubscribe`.
3. `src/client/mod.ts`: `$disconnect` — destroy subscriptions, `engine.stop()`,
   then `sql.end({ timeout })` only when cosmo constructed the instance;
   idempotent.
4. Acceptance per the spec's runtime notes (`lifecycle_test.ts`; the
   walsender-kill steps in the live and durable suites assert one error per
   subscription); Node smoke exits on its own; coverage gate unchanged.

## Deferred (settled as later, not lost)

- ~~Class statics as config sugar~~ — specified as M10
  (`specs/class-statics.md`).
- ~~Durable replication slots~~ — unblocked by fork 3.7.0 (issue #1 closed
  2026-09-03: named slots, resume from the confirmed LSN, consumer-driven acks,
  `drop()`); specified as M11 (`specs/durable-slots.md`). Two small fork
  follow-ups (`resumed` flag, invalidated-slot recreation) are M11's first step.
- ~~App-side compiled-statement cache~~ — specified as M9
  (`specs/statement-cache.md`); the sizing that motivated it: a three-level
  `findMany` compiles in ~620µs and a singular `update` in ~170µs on the dev
  machine, driver serialization ~65µs, ~340 fragment sites to route through
  `ctx.value`.
