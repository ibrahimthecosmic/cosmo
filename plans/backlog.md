# Backlog

Open items that are not milestone work: friction, gaps and ideas found while
using cosmo, with enough context to pick one up cold. Each item names where it
came from, what a user hits, and the candidate fix.

**When an item lands**, record what the build did in its entry (the commit, what
the fix turned out to be, what it found on the way), mark its heading
`(landed <date>)`, and move the entry — with its section intro, once the whole
section has landed — to the top of `plans/history/backlog-landed.md`. An item
decided against moves there too, with the reason in the entry and, where it
settles a contract, in the relevant spec. Numbering continues from the highest
B-number in the archive, or in this file (B194 at this writing).

Ordering within a section is by judged value, highest first. Assessment rounds
file their findings as one section each, newest first.

The eighth round (B186–B192) landed 2026-09-30 and is archived in
`plans/history/backlog-landed.md`; building it found B193 and B194.

## Found building the eighth round (2026-09-30)

### B194 — a commit before a client's first replication stream starts is never delivered to its live queries

- **What a user hits:** a live query's first read and the replication stream
  start together (`live.ts#ensureTransport`: the read does not wait for
  `start()`). A write that commits after the first read's snapshot but before
  the temporary slot is streaming is never delivered, so the live query shows a
  stale result until some later change touches it. A test that subscribes,
  awaits the first `data` and writes hits it every few runs: the suite gates on
  `pg_stat_replication` (`tests/integration/util.ts#untilStreaming`), and
  `docs/testing.md`'s live-query recipe now has to do the same by hand. An app
  that starts a client under load has the same window at boot. Earlier sessions
  recorded it as the temporary slot's at-most-once contract, but on a first
  start nothing was missed yet that a re-read could not recover.
- **Where:** `src/client/live.ts#onSubscribed`: on the first successful
  subscribe (`!this.connected`) it only sets `connected`. A reconnect with a
  temporary slot already calls `markAllStale()`.
- **Candidate fix:** (a) on the first stream start, mark every registration that
  exists by then stale, the way a reconnect does. That is one extra refresh per
  live query registered before the stream came up, and emit suppression hides it
  when nothing changed. Or (b) expose readiness (`client.$live.ready`, or a
  `ready` event per subscription) and document waiting for it. (a) closes the
  window for apps and tests alike; (b) keeps the cost at zero and leaves the
  gate to the caller. Relay mode has the same window (`positionLsn` is its
  gate).
- **Repro:** `tests/integration/setup_api_test.ts`'s recipe step without its
  `untilStreaming` call, run a few times.

### B193 — a rest-parameter listener on a live query gets no arguments once a second listener is attached

- **What a user hits:** `sub.on('data', (...args) => …)` receives `args` while
  it is the only `data` listener. Once a second listener is added, it is called
  with none: `args` is `[]`, and `const [value] = args` is `undefined`. Found
  while building B190's test (a shared `next(sub, type)` helper). The emitter is
  `tseep`, which compiles each event's dispatch from its listeners' declared
  arity (`fn.length`), and a rest parameter declares none. A single listener is
  called directly with all arguments, which hides it. Node's `EventEmitter`,
  which the type claims (`IEventEmitter`), passes everything.
- **Where:** `src/client/subscription.ts` (`BaseLive extends EventEmitter` from
  `tseep`), and `src/client/stream.ts`'s emitter if it is the same.
- **Candidate fix:** check tseep's options for a no-arity mode first. Failing
  that, override `on` / `addListener` / `once` so a listener with `length === 0`
  is wrapped to receive the full argument list (measure the emit cost), or
  document "declare your parameters" in `docs/live-queries.md`. Pin a
  two-listener `(...args)` case on `data`, `error` and `delta`.
- **Repro:** `tests/integration/setup_api_test.ts` with `next()`'s listener
  written as `(...args) => resolve(args)`.
