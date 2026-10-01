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
B-number in the archive, or in this file (B204 at this writing).

Ordering within a section is by judged value, highest first. Assessment rounds
file their findings as one section each, newest first.

The eighth round (B186–B192) and what building it found (B193, B194) landed
2026-09-30 and are archived in `plans/history/backlog-landed.md`.

## A bad network, long uptime, cold start, the editor (assessment 2026-10-01, ninth round)

B186–B194 emptied the list, so this round ran four lenses at what every earlier
round held constant. Earlier rounds killed and restarted the _server_; none put
anything between the app and the server, so no connection had ever gone quiet
without closing. Throughput had been measured, leaks had not. Nobody had timed
how cosmo starts in a serverless process or a deploy step, and the type layer
was measured in instantiations, never in what an editor feels per keystroke. One
session, no agents. The probes live in the git-excluded `probe/round9/` until
these items land: `app/` is the blog example rewired to the source tree (scratch
databases `cosmo_probe_r9_net`, `cosmo_probe_r9_soak`), `net/proxy.ts` is a
fault-injecting TCP proxy (latency, stall without FIN/RST, reset, refuse,
round-trip counting, replication connections tagged), `churn/`, `cold/` and
`editor/` hold the other lenses (`editor/tsclient.ts` drives `tsserver` over its
protocol). Each item carries its own repro.

1. **A bad network.** Through the proxy: a half-open replication link, a
   half-open app↔relay WebSocket, one half-open connection in the pool (plain,
   signalled, transactional), RST and FIN on idle and busy connections, a
   refused listener, and 20 ms one-way latency with round trips counted per
   operation and the protocol messages decoded. Filed **B195**, **B196**,
   **B197**, **B200**, **B203**, **B204**. What held: an idle connection reset
   or closed by the far side is replaced by the next query; an RST mid-
   transaction rolls back and surfaces the driver's `CONNECTION_CLOSED`;
   `retry: true` does not retry a connection loss; a refused connect fails in 2
   ms and the pool recovers when the listener returns.
2. **Long uptime and churn.** Every kind of churn as its own phase, run twice
   (growth on the second run is a leak), heap after forced GC, active handles,
   server sessions and slots: whole clients with live queries (N=400), clients
   on one caller-owned instance (N=1,500), subscriptions with `patch`,
   signal-ended subscriptions, paginated navigation, transactions (commit,
   throw, retry, abort, manual), streams (walk, break, abort), a long-lived
   signal, mapped errors, refreshes under writes. Then a 20-minute mixed soak:
   50 standing live queries, ~45 writes/s, subscription and transaction churn.
   **It held** — every phase flat (≤150 B/iteration, noise), the soak's heap
   flat at 12.9 MB and RSS ~168 MB, no errors, the slot's lag bounded at ~47 KB,
   the pool never waiting. Its timing surfaced **B198**.
3. **Cold start and bundling.** Import time of `dist/` and of a bundle, time to
   the first query and its round trips, what a bundler keeps, and the CLI's own
   start-up. Filed **B202** (and the first query's round trips under B200). What
   held: the client bundles and runs as ESM, CJS and a Bun target (query and
   live query); 330 KB minified, 106 KB gzipped; the bundled import is 30 ms
   against 80 ms for `dist/` (module resolution over 43 files, not worth an
   item). Importing one error class drags the whole driver into a bundle, which
   matters only to a browser build cosmo does not have.
4. **The editor.** `tsserver` completion, hover, definition, references and
   rename timed at cursor positions, cold and after each edit, on the blog
   schema and on `bench/types.ts --emit` schemas of 25–400 tables (consumers
   importing `dist/*.d.ts`, as an installed app does), against a control with no
   cosmo types. Filed **B199** and **B201**. What held: completions offer
   exactly the right keys and operators, `$ref` paths complete, hovers of a
   result row print the plain row, diagnostics after an edit are fast.

### B195 — a live query on a half-open replication link goes stale forever, silently

- **What a user hits:** the network path to Postgres stops delivering without
  closing — a failover that moves the address, a NAT or firewall dropping state,
  a partition. Probed with the proxy stalling only the replication connection
  (`net/n3_live_stall.ts`): a row inserted every 10 s for 150 s, and the live
  query emitted no `data` and no `error`. The server dropped the walsender (and
  with it the temporary slot) at 60 s, `wal_sender_timeout`; the client never
  learned. In a real partition the socket dies only when TCP gives up
  retransmitting the heartbeat (`tcp_retries2`, ~15 minutes); until then every
  live result is silently stale, and `$metrics().live.outages` says nothing
  happened. The one-error-per-outage contract (`specs/client-lifecycle.md`)
  never fires because no outage is ever seen.
- **Where:** the fork's `subscribe.js` heartbeat (`setInterval(pong, 15000)`,
  ~line 520) only sends; nothing expects anything back. The walsender answers a
  status update that sets _reply requested_ with a keepalive at once.
- **Candidate fix:** the fork: the heartbeat's status update sets the
  reply-requested byte, and a stream that has received nothing (no XLogData, no
  keepalive) for a receive timeout is destroyed, which runs the existing
  `reestablish` and `onerror` path — cosmo then reports one outage and refreshes
  on resume as it does today. Decide: the timeout (2× the heartbeat, 30 s?
  configurable through `subscribe`?) and whether cosmo exposes it. Pins: a fork
  test with a stalling proxy; a cosmo e2e step asserting one `error` and a
  refresh after the stall heals.
- **Repro:** `probe/round9/net/n3_live_stall.ts`.

### B196 — a statement on a half-open pooled connection hangs without bound, and its abort never rejects it

- **What a user hits:** one connection of the pool goes half-open (same causes
  as B195). Every statement the pool routes to it hangs: `net/n2_pool_stall.ts`
  stalled one of ten and saw 1 of 12 sequential queries and 4 of 40 in a burst
  hang (the driver pipelines onto busy connections, so a dead one keeps
  collecting work), and twelve concurrent `$transaction`s hang together. The
  connection is never retired. Worse, the documented remedy fails:
  `net/n2b.ts sig` — a query with `signal: AbortSignal.timeout(1500)` that
  landed on the dead connection was still pending at 6 s.
  `specs/cancellation.md` says the `QueryPromise` rejects with the abort reason;
  it rejects only when the driver's statement settles, and the `CancelRequest`
  reaches a backend that is running nothing, so nothing ever settles.
  `$disconnect()` without a timeout waits on it too (`net/n7_disc.ts busy`).
  Signalled statements avoid busy connections (B169), so the abort is what is
  broken, not routing.
- **Where:** `src/client/execute.ts` (the runner awaits the statement, then
  `throwIfAborted` in the `catch`); the fork's pool (no notion of a connection
  that stopped answering).
- **Candidate fix:** two layers.
  1. **cosmo:** an abort rejects the caller at the abort (race the statement
     against the signal), leaving the statement to settle on its own; the hook
     and counters record it as today.
  2. **The fork:** a connection whose cancelled statement has not settled within
     a grace after the `CancelRequest` is destroyed (its queued statements fail
     with a connection error rather than hang), so a dead connection costs one
     deadline instead of the rest of its life. Decide: the grace; whether
     unsignalled statements get any bound (a `queryTimeout` client option, or
     documentation that a signal is the bound). Pins: a fork test (stalled
     socket, cancel, connection destroyed); a cosmo step: aborted query on a
     stalled connection rejects within the deadline.
- **Repro:** `probe/round9/net/n2_pool_stall.ts`, `n2b.ts sig|tx`,
  `n7_disc.ts busy`.

### B197 — a live query on a half-open relay connection goes stale forever, silently

- **What a user hits:** B195's failure on the relay transport.
  `net/n6_relay_stall.ts` stalled the app↔relay WebSocket: twelve inserts over
  60 s, no `data`, no `error` on the app; the relay kept listing the connection
  as open (`connection 1 closed` only when the probe destroyed it). Neither side
  pings. The relay already sends a `position` frame every 5 s
  (`specs/relay.md`), so silence is detectable without new frames.
- **Where:** `src/client/relay.ts` (`RelayTransport`), `src/cli/relay.ts` /
  `src/runtime/serve.ts` (the server side).
- **Candidate fix:** the client treats no frame for N position intervals as a
  lost connection (close, reconnect, one outage); the relay pings each app
  socket (`ws` ping/pong) and drops one that misses a pong, freeing its backlog
  and watchers. Decide N, and whether `position` stays the client's heartbeat on
  an idle relay or the relay sends an explicit one. Pins: e2e with a stalling
  proxy in front of the relay.
- **Repro:** `probe/round9/net/n6_relay_stall.ts`.

### B198 — `next()`, `reload()` or `patch()` called as a refresh lands waits a whole throttle window

- **What a user hits:** paging a live result from its own `data` handler — the
  natural "walk every page" or "prefetch the next page" — takes one throttle
  window per page (`churn/pages_t4.ts`: pages at 36, 1046, 2052, 3057 ms with
  the default 1 s). `reload()` or `next()` called right after awaiting `data`
  costs 1,005 ms at the default throttle and 2,006 ms at `throttle: 2000`
  (`pages_t3.ts`); the same call after one macrotask takes 2–8 ms
  (`pages_t2.ts`). `docs/live-queries.md` says `reload()` refreshes "now,
  outside the throttle window" and that navigation and `patch()` "always emit";
  `subscription.ts#move` says "answer immediately outside the window".
- **Where:** `src/client/live.ts#runNowUnblocked`:
  `if (state.running) return;
  // answered by the window after this refresh`.
  `data` is emitted while the refresh still counts as running, so any explicit
  ask made from a `data` listener — or in the same tick as the awaited `data` —
  is deferred to the next window.
- **Candidate fix:** an explicit ask that arrives while a refresh runs is run as
  soon as that refresh settles, not a window later (a flag the refresh's
  completion checks before opening a window). Pins: a unit step with a fake
  clock — `next()` from a `data` listener emits without advancing the clock by
  the throttle; the same for `reload()` and `patch()`.
- **Repro:** `probe/round9/churn/pages_t3.ts`, `pages_t4.ts`.

### B199 — every keystroke inside a query costs the editor 0.5–2.5 s of type inference

- **What a user hits:** typing inside `where: { … }` in VS Code (or any
  tsserver/Deno LSP client). `editor/edit_loop.ts` measures the completion after
  each edit (median of 7): on the blog schema (3 models) `post.findMany` 796 ms,
  `count`/`select` ~530 ms, `update`'s `data` 245 ms; on generated schemas 25
  tables 590–865 ms, 50 tables 900 ms, 200 tables 1.7–2.6 s. A control with a
  plain generic function: 16 ms. The same completion before any edit is 6 ms —
  each edit gives tsserver a fresh checker, so the enclosing call's inference is
  paid in full per keystroke.
- **Where it goes:** attributed on the blog's `post` (`editor/w_*`):
  `const w: Where<PostModel> = { | }` costs 37 ms per keystroke; a generic
  `<Q extends FindManyQuery<PostModel>>(q: Q)` costs 526 ms (the inference
  against the offset|cursor union); adding `Strict<Q, …>` (the exactness check,
  `src/types/query.ts:546`) brings it to 824 ms, the real `client.post.findMany`
  796 ms. Completion resolves the call twice (once with the cursor's argument
  blocked), which is why the editor pays ~6× what `tsc` does for the same query
  (~135 ms). On large schemas a fixed O(N) adds on top: the first query in a
  checker builds the registry's table→model index (`tsc`, empty `findMany`:
  +0.44 s at 25 tables, +1.13 s at 200, +2.55 s at 400), and in an editor every
  keystroke is a first query. `docs/typing.md` "What a schema costs" ("a query
  over a small model costs about 12K instantiations however many tables") is the
  marginal query, not the first.
- **Candidate fix:** a type-layer pass aimed at the per-call cost rather than
  instantiation totals: the query signature's constraint as one object type
  instead of the offset|cursor union, `Strict` evaluated only where it can
  reject (or once, not per resolution pass), and the O(N) index out of the
  first-query path. Measure with a new `bench:types` group (or a `bench:editor`
  task) that drives `tsserver` and gates the after-edit completion on a fixed
  fixture, so it cannot regress silently. Decide: whether a gate on milliseconds
  is acceptable (noisier than instantiation counts) or the gate counts
  instantiations of a completion-shaped request instead.
- **Repro:** `probe/round9/editor/edit_loop.ts` over `v_*`, `w_*`, `s25e`,
  `s50`, `s200`; `run.ts <dir>` for the full request set.

### B200 — an unprepared parameterized statement costs an extra round trip; on `?prepare=false` every query does

- **What a user hits:** latency to the database doubles for the statements that
  are not prepared. Decoded on the wire (`net/n5b.ts`, `n5c.ts`): a shape's
  first dispatch and every dispatch past `preparedShapes` send
  `Parse/Describe/Flush`, wait, then `Bind/Execute/Sync` — two round trips;
  prepared, it is one `Bind/Execute`. `docs/deployment.md`'s second pooler
  option is `?prepare=false`, and there **every** parameterized query takes two
  round trips: at 20 ms one way, `findMany` 85 ms instead of ~45, each write
  ~110 ms (`net/n5_turns.ts`). A cold first query is 6 round trips: SCRAM 3, the
  driver's array-type fetch 1, the query 2.
- **Where:** the fork's `connection.js#build`:
  `describeFirst = parameters.length
  && !q.prepared` — it describes to learn
  the server's parameter types and fills only the slots JS inference left at 0.
  The one-pipeline `unnamed()` path (Parse, Describe, Bind, Execute, Sync)
  already exists for parameterless statements.
- **Candidate fix:** the fork: skip `describeFirst` when every parameter
  serializes the same whatever the server type (strings, numbers, booleans,
  `null`, and the types inference already pins), and send the `unnamed()`
  pipeline; describe first only for values whose encoding needs the server's
  type (arrays of unknown element type, objects). cosmo may annotate the values
  it knows the column types of to widen that set. Pins: a fork test counting
  round trips on an unprepared statement; a cosmo step on `?prepare=false`.
- **Repro:** `probe/round9/net/n5_turns.ts` (`LAT=20`, `Q='?prepare=false'`),
  `n5b.ts`, `n5c.ts`, `cold/first.ts`.

### B201 — go-to-definition, find-references and rename never reach the model

- **What a user hits:** "find all references" on a column before dropping it —
  the first step of the migration workflow. `editor/refs_run.ts` on
  `T002Base.label` with six uses in `refs.ts` (`where`, `select`, `orderBy`,
  `data`, a result row's `.label`, a relation filter): references returns only
  the declaration; rename renames only the declaration; go-to-definition from a
  `where`/`select`/`data` key or from the result row's property lands on the
  query literal itself, never on the model.
- **Where:** `editor/links/` isolates it: homomorphic, `as`-remapped and
  `Pick`-shaped mapped types keep TypeScript's link to the declaration; a mapped
  type over an indexed key selector (`[K in ScalarKey<M>]`) loses it, and a
  generic call that infers `Q` from the literal contextualizes the literal by
  itself. cosmo's query inputs and the query signatures do both.
- **Candidate fix:** move the input types' key iteration to the forms that keep
  links (`[K in keyof M as …]`) where the selector filters, and give the query
  parameter a contextual type that carries the model's members (probe whether a
  `NoInfer` member alongside `Q` restores definition through the generic call
  without breaking `Q`'s inference — the reason `Strict` is wrapped in
  `NoInfer`). Pin with a tsserver-driven test (definition from a `where` key
  resolves into the model file). Decide: whether this is worth the type-layer
  churn, measured against B199's budget — the two touch the same signatures and
  should be built together.
- **Repro:** `probe/round9/editor/refs_run.ts`, `editor/links/run.ts`.

### B202 — every CLI command loads the TypeScript compiler; every app installs it

- **What a user hits:** `cosmo migrate status` in a deploy step, `cosmo seed`
  and the long-running `cosmo relay` all load `typescript.js` (traced with a
  resolve hook, `cold/trace.mjs`): ~280 ms and ~70 MB RSS per command; an idle
  relay sits at 133 MB RSS, about half of it a compiler it never calls. And
  `typescript` (23 MB) is a runtime dependency, so every app's production
  install carries it although no client module imports it.
- **Where:** `src/cli/main.ts` imports `generate` statically, which imports
  `extract.ts`, which imports `typescript` (`extract.ts:6`).
- **Candidate fix:** `generate` (and anything else that needs the compiler)
  loads `extract.ts` with a dynamic `import()`, so only `generate` and
  `migrate`'s post-pull step pay for it. Decide whether `typescript` moves to an
  optional peer dependency (the CLI then names the install when `generate` runs
  without it) or stays a dependency for the git install's simplicity. Pins: a
  test that `migrate status` and `relay` start without loading `typescript`
  (resolve hook or `process.moduleLoadList`).
- **Repro:**
  `node --import ./probe/round9/cold/trace.mjs dist/cli/main.js
  migrate status`.

### B203 — a transaction's `SET LOCAL` preamble is its own round trip

- **What a user hits:** `$transaction(cb, { statementTimeout })` takes 4 round
  trips for one statement (BEGIN, SET LOCAL, the statement, COMMIT) against 3
  without the option (`net/n5_turns.ts`) — 40 ms per transaction at a 20 ms
  one-way latency.
- **Candidate fix:** send the `SET LOCAL`s in the same pipeline as `BEGIN` (the
  driver's `begin` takes an options string; or queue them without awaiting
  before the callback's first statement). Small; build with B200 if the fork
  changes anyway.
- **Repro:** `probe/round9/net/n5_turns.ts`.

### B204 — a relay URL without its path is reported as an unreachable relay

- **What a user hits:** `subscribe.relay.url: 'ws://relay:7433/'` (no
  `/v1/stream`) fails with "cannot reach the relay … (code 1006) — is
  `cosmo
  relay` running, does subscribe.relay.token match…": every hint but
  the right one.
- **Candidate fix:** the relay answers an upgrade on any other path with a 404
  the client can read, and the client's message names the path when the
  handshake was refused that way (or validates the path at `createClient`, if
  `/v1/stream` is the only one). Pin: a client step with a pathless URL.
- **Repro:** `probe/round9/net/n6_relay_stall.ts` with the URL's path removed.
