# Implementation state

The living status ledger for `plans/implementation-plan.md`. A fresh session
starts here: what's done, what's next, the decisions the specs don't pin, and
what a machine needs before the suite runs. **Update this file at every
milestone close** (and mid-milestone if you stop with work in flight — add a
"work in flight" section and delete it when the milestone closes).

## Status

| Milestone                 | State                                        |
| ------------------------- | -------------------------------------------- |
| Type layer (`src/types/`) | ✅ complete, pinned by `tests/type-tests.ts` |
| M1 — schema pipeline      | ✅ closed 2026-08-21 (`737b5d0`)             |
| M2 — read path            | ✅ closed 2026-08-21                         |
| M3 — mutations            | ✅ closed 2026-08-21                         |
| M4 — subscriptions        | ✅ closed 2026-08-21                         |
| M5 — subscription index   | ✅ closed 2026-08-28 (`live/v2-index`)       |
| M6 — include precision    | ✅ closed 2026-09-02                         |
| M7 — dynamic membership   | ✅ closed 2026-09-02, merged to main         |
| M8 — self-write fast path | ✅ closed 2026-09-03                         |
| M9 — statement cache      | ✅ closed 2026-09-03                         |
| M10 — class statics       | ✅ closed 2026-09-03                         |
| M11 — durable slots       | ✅ closed 2026-09-03                         |
| M12 — client lifecycle    | ✅ closed 2026-09-03                         |
| M13 — migrations          | ✅ closed 2026-09-04                         |

## Releases

- **v0.13.0 — 2026-09-29.** Five assessment rounds (2026-09-27, four on
  2026-09-28), a real server as the referee. Fixed: **B110** (a connection dying
  mid-operation; fork v3.8.4), **B111**–**B118** (constant-folded aggregate
  conditions, cursor anchors, soft-deleted order targets, empty `_count`,
  partition FKs, text comparisons, singular hasOne names, unpopulated views),
  **B120**–**B131** (writes by key, whole-call rollback, upsert races, colliding
  nested ops, migrate session state, the splitter), **B132**–**B137** (untrusted
  input and types against runtime), **B138**–**B144** (server settings, poolers,
  `search_path`, carrier checks) and **B145**–**B150** (typmods, microseconds,
  nested arrays, `infinity`, refresh backoff, edge refusals; fork v3.8.5). CI
  moved onto the self-hosted runner (**B119**). **Breaking:** B113, B117, B120,
  B122, B123, B128–B130, B132, B136, B138, B139, B144–B146, B148, B149 — a
  minor, as 0.x allows; the changelog carries an upgrading note. The backlog is
  empty at the cut.
- **v0.12.0 — 2026-09-27.** Column references and relation aggregates, then
  three lenses with Postgres as the referee. Built: **B99** (`$ref` / `$outer` /
  `$root`: a column compared with a column, five stages), **B102** (relation
  `_avg` / `_sum` / `_min` / `_max` in filters and `orderBy`) and **B103** (the
  same blocks in `select` / `include`). Fixed: **B100** (a FULL-identity update
  marked every structured-column reader), **B101** (level 2 compared a `Date` to
  the millisecond), **B104** (destroying a live query mid-refresh crashed the
  process), **B106** (equality keys disagreed with Postgres `=` on seven column
  kinds), **B107** (naive timestamps shifted by the host offset), **B108**
  (`createMany` overflowed at a few thousand rows), **B109** (empty logical
  branches matched everything) and **B105** (a polymorphic inverse ignored the
  discriminator). **Breaking:** B105, B107, B109 — a minor, as 0.x allows; the
  changelog carries an upgrading note. The backlog is empty at the cut.
- **v0.11.0 — 2026-09-25.** The specs' "wait for demand" deferrals, settled:
  built where worth it, closed with a reason or parked on a named counter where
  not. Built: **B88** (a read-cache byte bound per model), **B91** (`Decimal`
  update ops), **B93** (`col` for a `CustomSql` expression's own row), **B94**
  (`$sql` in `groupBy` `having` / `orderBy`), **B95** (streaming `$raw`),
  **B96** (`pure: true`: a `CustomSql` column in the statement cache) and
  **B98** (`cosmo/migrate`, the migrator as functions). Fixed: **B86**
  (`migrate` on a fresh database with a tenant key), **B87** (a false "another
  database role" warning in an HA set), **B89** (a relay-matching test flake),
  **B90** (a fragment reading another table went stale live), **B92** (an
  include plus its `_count` floored the child table) and **B97** (`generate`
  rewrote current outputs, looping a watcher). Every spec future-work section
  now reads built, closed or parked; exposure marks were measured and closed
  (`bench/sizes.ts`). No breaking changes.
- **v0.10.1 — 2026-09-24.** The Postgres version sweep: the suite run on 13–18
  where CI had run one major. **B82**: on 18, `subscription-setup --full` made a
  generated-column table refuse every `UPDATE` and `DELETE` (the publication now
  publishes stored generated columns, gated on the catalog rather than a version
  number, and `--full` skips a table it would lock), and on 13–17 the matcher
  judged a change by columns replication never carries. **B83**: a 13–17 matrix
  workflow beside the main CI's 18. Plus **B84** (`migrate`'s `generate --check`
  ignored the configured publication) and **B85** (a relay whose stall timeout
  fired mid-poll ran two poll loops, which wedged the HA set). The 13 floor was
  kept by decision. No API changes.
- **v0.10.0 — 2026-09-23.** What three lenses found, each on an axis every
  earlier round held constant: **schema drift under a running client** (B58–B63,
  B79 in the fork — a failing cached read killed a Node process, a recreated
  table left its subscriptions silently stale, `int → bigint` turned numbers
  into strings), **the wrong-input sweep** (B64–B72, ~330 deliberately wrong
  inputs — `updateMany` without `where` rewrote the table, a singular write over
  a dropped unique rewrote every duplicate, `migrate --check` applied every
  file, and `$transaction`'s `isolationLevel` was an SQL injection on the manual
  form), and **a large schema** (B73–B77 — two quadratic type costs made linear,
  the include-the-hub query at 800 tables 4.56M → 118K instantiations, and the
  artifact's data moved to JSON, 128–180 → 8–10 ms to import on Deno). Plus
  relay HA phase 2 (priority, failback, three or more relays),
  `client.$verify()` / `verifySchema` (B78), and B80/B81 in the type layer.
  **The breaking change is intake**: every verb, `createClient`, `$transaction`,
  `cosmo.json` and CLI flag set is now closed and checked, so code that ran
  before may throw — each throw a query that was not doing what it said.
  Consumers also need a `module` setting that takes a JSON import attribute
  (`nodenext`, `node18/20`, `esnext` + bundler, `preserve`). Fork pinned at
  v3.8.3. The release's own CI run found one more thing, twice: on upstream Deno
  a node lost under a cursor can reach the driver as a bare `{ code: 'EPIPE' }`
  with no `syscall`, which the replica failover predicate did not count as a
  loss — it does now (`replicas.ts#SOCKET_CODES`). Not reproducible locally
  (flow, Node and upstream Deno 2.9.7 all answer `CONNECTION_CLOSED` 25/25 on
  the same kill), so the fix rests on CI's two reports. Tagged on the merge that
  carries it, not on the release commit.

- **v0.9.0 — 2026-09-18.** What handing the pipeline shapes it had never seen
  found. B49 came from re-pulling `examples/tasks` after
  `subscription-setup --tenant-key` had added its indexes — a column in two
  unique constraints kept one label, and the derived groups were _false_. The
  eight after it came from doing that deliberately: five scratch databases of
  legal Postgres the e2e fixture does not carry, run through `pull`, `generate`
  and the client. **B50** (a query key off `Object.prototype` escaped every
  guard, on any model; fixed at intake with prototype-less lookups) and **B51**
  (`pull` wrote base files that do not parse; `naming.ts` now owns the
  identifier rule) mattered most; **B52** adds `Generated<T>` for computed
  columns; **B53–B57** are join-table detection with a surrogate key, mutual-FK
  dedupe, inheritance children named instead of dropped, two derived relation
  names read right, and three type mappings gaining a family. **The breaking
  change is B56**: an FK to a natural key is singular (`Warehouse`) and a self
  relation always takes the `Via` form (`CategoriesViaParent`) — two renames
  consumers absorb with one `pull`. `tests/integration/shapes_test.ts` carries
  every shape end to end. Released on `082ca96`, CI run `35311603267`.

- **v0.8.0 — 2026-09-17.** What running the thing found. `examples/tasks` — a
  multi-tenant task tracker run as a fleet of two instances behind one
  `cosmo relay` — was built because the earlier backlog rounds came from reading
  the specs against Prisma/Drizzle and from benchmarks, and nothing had yet used
  cosmo the way an application does. It filed three items and all three are in
  this release, emptying the backlog's open list. **B46** and **B47** were one
  sentence down two paths — cosmo said non-null where Postgres says null:
  `null & Tag` is `never`, so every bare-intersection tagger deleted a
  `Nullable` it wrapped (and `pull`'s own house order is the destroying one),
  while `relations.ts` separately hardcoded `nullable: false` for every derived
  `belongsTo`. Between them an optional relation was mistyped on read and had no
  typed spelling for "set it to null" at all. **B48** carried
  `cosmo.json#publication` into the artifact, so the name is configured once
  instead of twice with the client's default winning silently. **This is a
  breaking type change**: a nullable FK that read `T` now reads `T | null`, so
  consumer code stops compiling — which is the fix working, since the runtime
  always returned the null. Consumers re-run `pull` (optional relations gain
  `Nullable<…>`) and `generate` (the artifact gains `publication`, but only if
  they configured one), then delete `subscribe.publication`. Released from a
  clean checklist on `0dbaeaa`, CI green on all six jobs (run `35178473939`).

- **v0.7.0 — 2026-09-16.** What measurement changed. `bench/` landed — the
  repo's first benchmark suite, and the gap behind every performance claim the
  specs made — and four of its numbers became changes, emptying the backlog's
  "Measured" section: **B42** (shared rows copy by carrier kind instead of
  through `structuredClone`, which was slower than the whole-row clone B27
  removed), **B44** (`cache.reads.maxBytes`, because one count bounded anything
  from 3 MB to 1,151 MB), **B43** (`register-delta` — a membership resync that
  shifts by one key sends one key, 150 bytes against 11,428 — and the shared
  dictionary dropped on the figures) and **B45** (emit suppression's hash folded
  in place; the claim it was re-examined to question held from one member up).
  No behaviour a query can see changes, and three of the four move public
  surface: `cache.reads.maxBytes`, `$metrics().readCache.bytes` / `oversized`,
  `$metrics().live.relay.deltas` / `deltaBytes` / `resends`, the relay's
  `register-delta` / `resend` frames and two Prometheus counters. The sections
  below record what each build settled, including the three wrong answers that
  were one mistake. Released from a clean checklist: `deno fmt --check`,
  `deno lint`, `deno task check`, `deno task check:docs` (169 snippets in 22
  guides), `deno check bench/`, `pnpm run build`, `bun test tests/unit/` (382),
  `deno task test:workers`, `deno task test:coverage` (448 passed, 0 failed; 56
  gated files fully covered) and `pnpm test` on Node (938 passed, 0 failed), on
  `e6f8c35`, which this commit does not touch. `examples/blog` is re-pinned to
  the tag in the commit that follows.
- **v0.6.0 — 2026-09-16.** Two pieces of relay work, neither of which changes
  what a live query does. **Relay membership** (`specs/relay-membership.md`,
  `relay-matching.md`'s own follow-up): a matching client's include tables stop
  riding rows mode — the parent key sets travel with the registration in their
  own `eqDyn` field, the relay registers the floor beside them, and the exposure
  window between a refresh's issue and the relay holding the new set arrives as
  _exposure marks_ the app applies only for that window, closing on the
  `registered` acknowledgement rather than on the resync. **Relay operator
  endpoints**: `POST /v1/step-down` (a planned handover with a hold-off),
  `POST /v1/clients/<id>/disconnect`, and the Prometheus exposition on
  `/metrics` behind an `Accept` header — the three items `relay.md` and
  `relay-ha.md` had left in their future work. Both sections below record what
  the builds settled. Released from a clean checklist: `deno fmt --check`,
  `deno lint`, `deno task check`, `deno task check:docs` (167 snippets in 22
  guides), `pnpm run build`, `bun test tests/unit/` (357),
  `deno task test:workers`, `deno task test:coverage` (423 passed, 0 failed; 56
  gated files fully covered) and `pnpm test` on Node (911 passed, 0 failed), on
  `b3f93df`, which this commit does not touch. `examples/blog` is re-pinned to
  the tag in the commit that follows.
- **v0.5.0 — 2026-09-16.** Relay HA (`specs/relay-ha.md`, the first of
  `relay.md`'s own future work): `cosmo relay --ha` makes two relay processes
  interchangeable, with the replication slot itself as the lock — Postgres
  allows exactly one walsender on it and refuses the second with `55006`, so one
  leads, the other polls, and split brain is impossible by construction. A
  handover keeps history because the ack is fan-out: the gap is WAL the slot
  still retains, re-decoded under `takeoverGraceMs` and replayed from each app's
  `since`, so a client that was connected and current does not reset. A blind
  leader fences itself — a `stalled` frame, then `55006` or `stallTimeoutMs` —
  and goes back to standby. `CHANGELOG.md` has the entry, the guide is
  `docs/relay.md` "Running a pair (failover)", and "Relay HA" below records what
  the build settled, including the probed driver asymmetry the whole feature
  turns on. The **persistent replay buffer** listed beside HA in `relay.md` was
  closed rather than deferred, with the reasoning in that spec's future work.
  Released from a clean checklist: `deno fmt --check`, `deno lint`,
  `deno task check`, `deno task check:docs` (167 snippets in 22 guides),
  `pnpm run build`, `bun test tests/unit/`, `deno task test:workers`,
  `deno task test:coverage` (413 passed, 0 failed; 55 gated files fully covered)
  and `pnpm test` on Node (898 passed, 0 failed), all on `bd22b74`, which this
  commit does not touch. `examples/blog` is re-pinned to the tag in the commit
  that follows.
- **v0.4.0 — 2026-09-14.** The invalidation-backed read cache (backlog **B30**,
  the last open item): `cache: { reads: { ttl, models } }` holds a non-live
  read's rows per client and evicts them by the same marks the live trie
  produces. `CHANGELOG.md` has the entry; the contract is `specs/read-cache.md`,
  the guide `docs/read-cache.md`, and "The read cache" below records what the
  build settled. **The backlog is now empty** — what remains lives in the specs'
  own future-work sections (`relay.md`, `relay-matching.md`, `read-cache.md`).
  Released from a clean checklist: `deno fmt --check`, `deno lint`,
  `deno task check`, `deno task check:docs` (166 snippets in 22 guides),
  `pnpm run build`, `deno task test:coverage` (405 passed, 0 failed; 55 gated
  files fully covered) and `pnpm test` on Node (882 passed, 0 failed), with CI
  green on `55ca4d3`. `examples/blog` is re-pinned to the tag in the commit that
  follows.
- **v0.3.0 — 2026-09-14.** Relay matching (backlog B22 step 3): the trie moves
  into the relay, opt-in per client and negotiated on the wire. `CHANGELOG.md`
  has the entry; the design and what the build settled are in
  `specs/relay-matching.md` and "Relay matching" below. After it the backlog
  holds one open item — **B30** (invalidation-backed read cache), still parked
  on a product decision because a cache holds rows — and `relay-matching.md`'s
  own future work (membership in the relay, relay-side coalescing, registration
  compression, cross-app share groups). Released from a clean checklist:
  `deno fmt --check`, `deno lint`, `deno task check`, `deno task check:docs`
  (162 snippets in 21 guides), `pnpm run build`, `deno task test:coverage` (388
  passed, 0 failed; 54 gated files fully covered) and `pnpm test` on Node (846
  passed, 0 failed). `deno lint` is what the build itself had left red — a
  `require-await` slip in a unit test, fixed in `c8a0db4` with three stale
  status lines. `examples/blog` is re-pinned to the tag in the commit that
  follows.
- **v0.2.0 — 2026-09-14.** Everything the two post-v0.1.0 assessments turned up
  (`plans/backlog.md` B1–B41), plus M13 (migrations), `cosmo seed` and the
  relay; `CHANGELOG.md` has the grouped summary. After it the backlog holds one
  open item — **B30** (invalidation-backed read cache), parked on a product
  decision because a cache holds rows — and the deferred work in
  `specs/relay.md` "Future work", chiefly **step 3** (matching inside the relay)
  — which landed the same day, unreleased at this writing (below). Released from
  a clean checklist: `deno fmt --check`, `deno lint`, `deno task check`,
  `deno task check:docs`, `pnpm run build`, `deno task test:coverage`,
  `pnpm test`, and CI green on `92bec4e`. `examples/blog` is re-pinned to the
  tag in the commit that follows it (a pin can only resolve once the tag is
  pushed).
- **v0.1.0 — 2026-09-03.** First tagged release: M1–M12, every spec implemented
  and gated at 100 % coverage.

## The Postgres version sweep (2026-09-23)

`specs/subscriptions.md` ("Live queries need Postgres 13 or newer") and
`specs/read-replicas.md` both claim **Postgres 13+**. CI has only ever run
**16**. This ran the whole e2e suite, unmodified, against every major in that
claim — one `postgis/postgis` container per major on its own port, pgvector
installed from PGDG exactly as `ci.yml` does it.

| Major | Server | Result                                                 |
| ----- | ------ | ------------------------------------------------------ |
| 13    | 13.23  | ✅ 571 passed, 0 failed                                |
| 14    | 14.24  | ✅ 571 passed, 0 failed                                |
| 15    | 15.19  | ✅ 571 passed, 0 failed                                |
| 16    | —      | ✅ the version CI already proves on every push         |
| 17    | 17.5   | ✅ 571 passed, 0 failed                                |
| 18    | 18.6   | ❌ 1 failed — backlog **B82**, `M7 dynamic membership` |

**Five of six majors pass the suite with no source change at all**, which is the
result worth keeping: cosmo compiles one SQL dialect and assumes one replication
behaviour — nothing in `src/` reads `server_version` — and across 13→17 that
assumption holds end to end, including the read compiler, the CTE-chain
mutations, logical replication and every live-query surface. The fork already
gates the one thing that needed it (`subscribe.js:205`: proto_version 2 with
`streaming 'on'` only from 14, so 13 runs v1), and the `lagMs`/`transactions`
widening on 14 and older that `specs/subscriptions.md:141` predicted did not
disturb a single assertion.

**What 18 breaks** is not a dialect difference but a publication rule: with
`REPLICA IDENTITY FULL` and a **generated** column the publication does not
publish, Postgres 18 refuses every `UPDATE` and `DELETE` on the table
(`Replica identity must not contain unpublished generated columns`). Both
ingredients are cosmo's own — `subscription-setup --full` sets the identity and
`Generated<T>` (B52) is a supported column kind, with a generated `tsvector` the
canonical case. Probed to the boundary: `DEFAULT` and `USING INDEX` identities
are unaffected; `publish_generated_columns = stored` fixes the **stored** case
and is rejected outright by 17, so any fix must be version-gated; and the
**virtual** case (18's new kind, and 18's _default_ when neither keyword is
given) has no publication option at all — `none` and `stored` are the only legal
values. Full write-up and the two-half fix: backlog **B82**; the missing CI
matrix that would have caught it: **B83**.

**What the sweep separately cleared:** `specs/generated-columns.md` predicted
its own future — "Postgres 16 has none; when it gains them the tag needs no
change — such a column is read like any other". Measured true on 18 with a
throwaway probe: `pull` reads `attgenerated = 'v'` through the same
`attgenerated <> ''` test, `generate` tags the column `generated`, reads return
the computed value, and all three of a virtual, a keyword-less and a stored
column are refused on write with cosmo's own message. The tag needed no change;
only the publication did.

**Resolved the same day (B82, decision: the floor stays 13).** Requiring 18 was
weighed and declined — it would have removed one gate and nothing else. The gate
reads the catalog, not a version: `to_jsonb(p) ->> 'pubgencols'` is null before
18, so `subscription-setup` sets `publish_generated_columns = stored` exactly
where the option exists, and `--full` skips (with the reason) a table it would
lock. The pin the backlog asked for — published generated columns through the
matcher and the relay — then found a bug the sweep could not: on **13–17** (and
CI's 16) a live query reading a generated column missed an external update that
moved only the column's inputs, because level-2 matching judged "changed" over
the streamed columns alone. Fixed in `matcher.ts#touches`; pinned in the unit
suite and in `relay_match_test.ts` on every major. CI now runs **18**.

**Every major in CI (B83, 2026-09-24).** `pg-matrix.yml` runs the Deno e2e suite
on 13–17 (`postgis/postgis:*-3.5`) weekly, on every release tag and on pushes
touching the version-sensitive files; `ci.yml` keeps 18 per push. Both start
Postgres through `.github/start-postgres.sh`. Verified locally through the
script before the push: 13.21, 14.18, 15.13, 16.9, 17.5 — 574 passed, 0 failed
on each.

## What's next (recorded 2026-09-03, after v0.1.0)

Every milestone is closed and the plan's Deferred list is empty; the next steps
are choices. Smaller open items (friction, gaps, ideas) live in
`plans/backlog.md`. Candidates in the order they were judged worth doing:

1. ~~**CI**~~ — landed 2026-09-03 (`cf16088`; first run green). The GitHub
   Actions workflow (`.github/workflows/ci.yml`) runs the milestone-close
   checklist on every push to `main`, tag and PR: `deno fmt --check`,
   `deno lint`, `deno task check`, `pnpm run build`, and the e2e coverage gate
   against a `postgis/postgis:16-3.4` container started with `wal_level=logical`
   (the same image and flag as the local `cosmo-postgis` container; a plain
   `docker run` because service containers cannot pass server flags). ~5 min per
   run. Note: the `gh` CLI's active account on ibrahim's machine is not the repo
   owner — address the runs with
   `GH_TOKEN=$(gh auth token --user ibrahimthecosmic)`. **Drift, 2026-09-12:**
   the first run after 2026-09-07 failed in both e2e jobs before a test ran —
   the `postgis/postgis:16-3.x` images are Debian bullseye, whose LTS ended
   2026-08-31, and `bullseye-security`'s Release file expired a week later, so
   `apt-get update` (for pgvector) exits 100. The jobs now drop that source
   first; the main repo must stay because the install upgrades the server
   package from it (probed: a PGDG-only index cannot resolve pgvector). The Bun
   job's first run also failed: the raw-interpolation gate exceeds Bun's 5 s
   per-test default on a shared runner (`--timeout 30000`), and the cache
   hit-cost bar on JavaScriptCore is now 50 %, since a runner measured 38 %.
2. ~~**Dogfood with a real consumer**~~ — landed 2026-09-03: `examples/blog/`,
   installed from GitHub the way the README describes, runs one script unchanged
   on Node 26 and Deno; the CI `example` job installs the commit under test
   through the git path and runs it on both. Findings below.
3. ~~**Node test parity**~~ — landed 2026-09-03: the unit + e2e suite runs
   unchanged on Node (`pnpm test`, `node --test` over the `.ts` sources; CI job
   `e2e-node`). Tests go through `tests/runtime.ts` (`Deno.test` / `node:test`)
   and `node:` builtins; `src/` is erasable-syntax-only so Node type-strips it
   unbuilt (pinned by tsc `erasableSyntaxOnly`). Coverage stays a Deno-only
   measurement. First Node-only bug found on the first run — see below.
4. ~~**User-facing docs**~~ — landed 2026-09-04: `docs/` (index + six guides),
   snippets type-checked against `examples/blog/` by `deno task check:docs` (CI
   `static` job). Findings below.
5. **A new spec** — the two obvious gaps for an ORM of this kind: a migrations
   story and RLS/session context. ~~Migrations~~: interviewed and written
   2026-09-04 as `specs/migrations.md` (hand-written SQL files, `cosmo migrate`
   with a checksummed ledger and per-file transactions, `status`/`new`/
   `baseline`, auto-`pull` afterwards; no downs, no diffing, CLI only) —
   implemented and closed the same day as **M13** (below). RLS/session context
   stays cut (`specs/README.md`) and would need its own interview to re-open.

## The schema check at the door (backlog B78, 2026-09-22)

`client.$verify()` and `createClient({ verifySchema: true })`: one `pg_catalog`
statement comparing the artifact to the database it is connected to, raising
`SchemaMismatchError` with every difference. Contract in `specs/metadata.md`
"Schema verification", classes in `specs/errors.md`, guide in `docs/errors.md`;
`plans/backlog.md` B78 has the reasoning. What the build settled:

- **Two surfaces, because the filed one cannot answer at boot.** `createClient`
  is synchronous, so `verifySchema: true` can only _gate_ — the check runs at
  construction and every statement waits on it (`execute.ts#runStatement` and
  `runCursor`, the one place a cosmo statement is awaited, so no verb, stream,
  mutation or live refresh escapes it). An app that serves no traffic yet learns
  nothing from a gate, which is exactly the deployment-ordering case, so
  `$verify()` is the awaited half. The gate keeps an `open` flag beside its
  promise: once the check has settled the gate is a field read, not an await per
  statement for the life of the client.
- **A new error class, decided with the user.** `SchemaDriftError` is a
  `DatabaseError` and its `code` (SQLSTATE) and `cause` (the driver's error) are
  both required — neither exists when cosmo read the catalog and did the
  comparing. The alternatives were inventing both or widening
  `DatabaseError.cause` to `Error | undefined` for every mapped error, a
  breaking type change for a feature nobody had asked for.
  `SchemaMismatchError extends CosmoError` carries `differences` instead, the
  way `ValidationError` carries `issues`, and the spec's future-work promise of
  "the same `SchemaDriftError`" is superseded with its reason recorded in the
  Decisions table.
- **`pg_catalog`, not the filed `information_schema.columns`.** Probed, both
  ways: `information_schema.columns` reports **no** materialized-view columns
  (cosmo has that model kind — every one would read as a dropped relation), and
  it is privilege-filtered (a role with `SELECT (id)` on a two-column table saw
  one column, so the other would read as dropped). `pg_attribute` covers every
  relkind, needs no privilege, and is the catalog `pull` itself read.
- **Existence and type, not nullability.** `extract.ts#tsVectorColumn` hardcodes
  `nullable: false`, and a generated column is nullable in the catalog unless
  declared `NOT NULL` (probed) — so a nullability comparison would fire on every
  schema with a full-text column, i.e. on the repo's own e2e fixture. Type
  comparison stays: it is the `ALTER COLUMN … TYPE` case that no 42703 raises
  and that B61 showed decoding silently wrong. `format_type()` qualifies a name
  the session's `search_path` cannot reach, so a qualifier on either side is
  compared away — a false alarm at boot would cost more than the schema-move
  case it gives up.
- **A failed check is not a mismatch.** Only `SchemaMismatchError` holds the
  gate shut; anything else (the database unreachable, the catalog read refused)
  opens it, because a client that swallowed a boot-time connection blip would
  answer every later statement with that stale error. The e2e proves it the
  honest way: a client built against a database that does not exist yet reports
  `3D000` from its own statement, and reads normally once the database is
  created under it.
- **What it cost to be right about the shapes:** the check found **zero**
  differences against the untouched e2e fixture on the first run — 23 relations,
  124 columns, including a view, a materialized view, the i18n shadow table
  (whose translated columns are declared on the parent model and expected on the
  shadow), Custom columns that exist in no table, PostGIS, vector and enum
  columns.

## The artifact's data and the cache, as JSON (backlog B76 + B77, 2026-09-22)

The two artifact-size items from the large-schema lens, in one branch because
they share a renderer. The full account, numbers included, is in
`plans/backlog.md` B76 and B77 and in `specs/metadata.md` "Artifact form"; the
short version:

- **`generate` writes `cosmo.metadata.json` beside `cosmo.metadata.ts`**, and
  the module imports it with `with { type: 'json' }`, casts it
  (`as unknown as CosmoMetadata`) and re-exports `Models`. User code imports the
  same module as before. On a 200-table schema the import went from 128–180 ms
  to 8–10 ms on Deno cold, from ~75 ms to ~5 ms on Node (beyond the ~48 ms any
  first `.ts` import costs there), and from 34 ms to 4–9 ms on Bun.
- **Both JSON files are in the layout `deno fmt` keeps** (`src/cli/json.ts`).
  The filed fixes for both items were compact JSON; `deno fmt` expands it again,
  and it runs over `examples/` in CI and over any Deno consumer's tree. That was
  put to the user, who chose the fmt-stable layout **plus** B77's content trim.
- **`cacheVersion: 2`** writes a column's `nullable`/`auto`/`generated` only
  when true: 804 → 577 KB at 200 tables. `parseCache` reads both versions and
  restores absent flags as `false`, so nothing downstream changed.

Decisions the specs don't pin:

- **The data file has no name of its own.** It is the module's path with `.json`
  for `.ts`/`.mts`/`.cts` — no flag, no `cosmo.json` key — the way the
  introspection cache is named after the base. The one collision that makes
  possible (`--metadata models.base.meta.ts` would write over the cache) is
  refused with the other output-path checks.
- **`--check` order is module, data, classes**, and it names the first that
  differs. A missing artifact is reported by the module's name (what the project
  configured, and what `migrate`'s verdict has always said); a changed schema by
  the data's, since the module does not move.
- **Ad-hoc `generate` prints the data.** The module would import a file that
  does not exist; the JSON is what one pipes into `jq`.
- **`loadMetadata` is unchanged.** It imports the module, which works for the
  new form and for a pre-B76 artifact alike — `seed` and `subscription-setup`
  ran on Node, Deno and Bun against `examples/tasks` with the new one.
- **The cache's writer and reader moved into `src/cli/cache.ts`** (`renderCache`
  / `parseCache`) — until now it held only the types, and the parse lived in
  `generate.ts`.
- **`renderValue` is gone.** The TS-literal renderer had no other caller.

How it was measured, for the next time: a SQL generator for 200 tables of 13–16
columns (text, enum, numeric, jsonb, `text[]`, uuid, timestamptz) chained by
`parent_id` and fanned out by `owner_id` to the first table — 298 FKs — loaded
into a scratch database on the 5433 container, then `pull` and `generate` from
the repo's source into a scratch project. Import cost is a fresh `DENO_DIR` per
run for Deno cold, `node`/`bun` on the same `performance.now()` around a dynamic
`import()`; `tsc --extendedDiagnostics` on a module that imports only the
artifact (a consumer importing `Models` too spends 5 s checking the entry, which
drowns the difference). Node's fixed first-`.ts` cost was measured on a one-line
module.

Two environment facts found on the way, neither a regression:

- **`deno task check` in an example fails through the local-checkout symlink**
  (`node_modules/cosmo -> <repo>`) with TS2307 on `dist/types/mod.ts`: Deno
  applies its npm `.d.ts` resolution only to a package that really lives under
  `node_modules`, and the symlink's target does not. Against the pinned install
  it passes, with the new artifact. `tsc`, `generate --check` and running the
  examples on all three runtimes work through the symlink.
- **`deno fmt` inside `tests/workers/` picks up no config** (already in the
  harness notes): check the new `cosmo.metadata.json` fixture there with
  `--config deno.json`.

## What the CLI and `$transaction` took on trust (backlog B72, 2026-09-21)

The last of the intake family. B64–B71 checked what comes in through a query,
the client's options and the entry file; B72 was what was left — `cosmo.json`,
the command line, `$transaction`'s arguments, and two names the driver writes
into its own commands. Every item was probed before it was changed, and two of
them turned out worse than filed.

- **`isolationLevel` was a working SQL injection on the manual form**, not just
  a value that reached the server. The manual form sends `BEGIN` through
  `reserved.unsafe(…)` with no parameters, and postgres.js runs a parameterless
  `unsafe()` over the simple protocol, where a semicolon starts a second
  statement:
  `$transaction({ isolationLevel: 'serializable; drop table t;
  commit' })`
  dropped the table and committed. The callback and batch forms went through the
  driver's own `begin`, which strips everything but letters, so there the same
  string was a `42601`. The level is now one of three spellings, checked by
  `beginOptions` — the function that writes it — and nothing is quoted or
  stripped into shape.
- **A publication name with a capital letter streamed nothing.**
  `subscription-setup` creates the publication quoted (`"MyPub"`) and the
  client's catalog check binds the name, so both passed; but the fork writes it
  into `START_REPLICATION`'s `publication_names` unquoted, Postgres folded it to
  `mypub`, and the fork reconnected in a loop —
  `publication "mypub" does not
  exist` on stderr, no `error` event, a
  subscription sitting on its first result. `a,b` was read as two publications
  and a quote was a `42601`. The rule is the fork's own slot-name rule,
  `[a-z0-9_]{1,63}`, which is exactly the set both readings agree on
  (digit-first and underscore-first names were probed and stream fine; a
  64-character name is truncated at `CREATE`).
- **`$transaction`'s other silences**, each probed: `retry: false` retried
  **three times** (it read as the object form with every default),
  `retry: {
  attemps: 5 }` retried three, `readOnly: 'yes'` was not read only
  and the write went through, `deferrable: true` alone was ignored by Postgres,
  an unknown key ran at the default level, and `$transaction(5)` or the
  options-first `$transaction(options, fn)` opened a manual transaction that
  never ran `fn` and never released its connection. All refused now, before
  anything is reserved, and a refused transaction is not counted.
- **The CLI's**: a misspelled `cosmo.json` key, a flag the command does not read
  (`migrate --check` **applied every pending file**; `--check` is generate's), a
  second `--url`, a stray positional, `--drop-slot` beside an action, `--narrow`
  beside `--all-tables`, an empty or `mysql://` URL (the driver ignores the
  scheme; an empty string connected as the OS user), and a `--schema` the
  database lacks (`0 models` at exit 0, over a base it had just emptied).
  `--url` and `--config` stay every command's — USAGE always listed them without
  a command, and a wrapper that passes one to every command is a real pattern.
  Failures from the database and the network now read as
  `cosmo <cmd>: [cannot connect to the database: ]<message> (<code>)` instead of
  a class name; anything without a code is a bug and keeps its name.

Four things came out of the probes that the item never named, and all four are
fixed here because each sat on a line being changed:

- **The manual form poisoned the pool on a failed `SET LOCAL`.** A timeout past
  Postgres's range fails after `BEGIN`; the catch released the reserved
  connection inside the aborted transaction, and every later query on it
  answered `25P02` — with `max: 1`, the whole client. It rolls back first now.
  This is also what keeps that catch reachable at all: the e2e step that pinned
  "a failed BEGIN releases the connection" used `isolationLevel: 'bogus level'`,
  which intake now refuses before anything is reserved, so the step pins the
  `SET LOCAL` failure instead, and a driver stand-in in the unit suite pins both
  arms (a `BEGIN` that fails is, after this, a connection that failed).
- **`pull` skipped any user schema starting with `pg` and one more character.**
  All three introspection queries excluded `NOT LIKE 'pg_%'`, and `_` is a LIKE
  wildcard: pg-boss keeps its queue in a schema named `pgboss`, and it was never
  pulled. Postgres reserves the literal `pg_` prefix; the queries read
  `left(nspname, 3) <> 'pg_'` now, and `--schema` is judged by the same rule.
- **`pull` overwrote files it was pointed at by mistake.** The cache is named by
  swapping `.ts` for `.meta.json`, so `--base models.base` wrote the cache over
  the base it had just written and reported `3 models`; and `--base` equal to
  `--entry` overwrote the user's own models. Both are refused before anything is
  read (`--split` names a directory, and is unaffected).
- **`createClient` repeated connection strings in its messages** — B70's
  `replicas: 'postgres://u:secret@…'` refusal quoted the password back. A string
  where a URL sits is now described (`got a string`), and the new scheme refusal
  names where the URL sits (`connection.replicas[1]`), never the URL.

**Decided against: a proxy that names an unknown model.** Code the client is
handed to probes it for optional members: a thenable check reads `.then`, CJS
interop `__esModule`, and Fastify's `decorate` reads `.getter` and `.setter` off
the value it is given (read in fastify@5's `lib/decorate.js`). A get trap that
throws on an unknown name crashes all of those; one that throws only on a near
miss crashes them depending on the schema's model names. The typed client
already rejects `client.nope`. Recorded in `specs/errors.md` Decisions.

**The coverage gate found one thing, and it was the merge, not the code.**
`urlMiss` was a `for…of` over `[path, url]` pairs with a `continue` and a
`return` inside; its zero-iteration branch (an empty `replicas: []`) was taken
twice when the unit suite ran alone and read as never taken in the full run's
merged coverage. The branch was tested either way, so the loop became a
`findIndex`, which has no loop ranges to merge, and the file measured 125/125
branches across isolates before the gate ran again.

Verified: `test:coverage` **548 passed (545 steps), 0 failed, 59 gated files
fully covered** (three runs: the first found the merged-coverage branch above,
the third followed the last change to `src/`), Node **1093 / 0**, Bun unit **465
/ 0**, workers smoke ok, `check:docs` 179 snippets in 23 guides, `bench:types`
ok on all five steps with its numbers unchanged, plus `deno task check`,
`deno check tests/unit tests/integration tests/*.ts`, lint, `deno fmt --check`,
`pnpm run build`, `generate --check` current on both examples, and `pull` re-run
against both example databases byte-identical. Pins:
`tests/unit/transaction_test.ts` (the intake, the dispatch, both failure arms of
the manual opening and the savepoint name, over a driver stand-in that records
what reached it), `tests/unit/client_options_test.ts` (the publication from both
sources, the URL scheme at every connection member, credentials never repeated),
`tests/integration/cli_test.ts` (flags per command, repeats, positionals,
`subscription-setup`'s pairs, the URL by source, and the failure lines against a
real server), `tests/integration/config_test.ts` (closed keys at every depth,
the publication), `tests/integration/pull_test.ts` (`--schema`, the empty pull,
`pgboss`, the base path) and `tests/integration/transaction_test.ts` (the
injection reaches nothing; a failed `SET LOCAL` leaves a one-connection pool
usable). `tests/integration/migrate_test.ts` passed `--url` twice on purpose to
override its base args, and now builds that command line with one. Docs:
`specs/cli.md` (the `cosmo.json` rules, a new "The command line", pull's schemas
and base path), `specs/transactions.md` ("Intake", the `SET LOCAL` edge case),
`specs/subscriptions.md` ("The publication name"), `specs/metadata.md` (the URL
scheme, both publication sources), `specs/errors.md` (four refusal rows, the
proxy decision), `docs/transactions.md`, `docs/errors.md`.

## `createClient` read its options and the artifact before checking either (backlog B70, 2026-09-20)

The same shape as B71, one layer in: the client took its own configuration on
trust. `createClient()` died reading `subscribe` off `undefined`,
`connection: { primary }` died in `replicas.map`, an artifact without `models`
died in `Object.entries(undefined)` — and the inputs that did not crash were
worse. `cache: true` was ignored, `onQuery: 'x'` was ignored, a `decode` family
this library does not know decoded that column as text and said nothing, a
`primaryKey` naming a column the artifact does not declare left cursor
pagination and every unique selector pointing at nothing, two models on one
`schema.table` made the model an error resolves to depend on declaration order,
and `subscribe: { throttle: -1 }` armed the live path's refresh window with it.

- **Two steps, both before anything is opened.** `src/client/options.ts` is the
  options step — a plain object, `connection` and `metadata` present, every key
  set closed at every depth with a did-you-mean, each member the container its
  key means (`connection` one of its three forms, a millisecond window a finite
  non-negative number, a cap a whole number, a concurrency a positive one).
  `buildSchema` is the artifact step — the members the client reads are there
  and are their kind, every member that names a column names a declared one,
  every `decode` is a family this library knows, each `schema.table` is claimed
  by one model. Both are a table plus one `switch`, which is how forty-odd
  checks come to seven throw sites — the rows are data, not branches.
- **The owner of a value keeps its rule, deliberately.** B71 discovered that a
  new gate can take an existing message's place; here that was designed for from
  the start. The options step closes key sets and checks containers and stops:
  the slot name stays the fork's regex, the relay's URLs stay
  `validateRelayOptions`'s, `cache.statements` stays `buildCache`'s,
  `cache.reads`'s values stay `resolveReadCache`'s — it resolves them against
  model keys this step has not seen — and the artifact's referential checks (a
  relation's target, a discriminator's map, an enum reference, an i18n column, a
  Custom column's configuration) keep the messages that name what does not
  resolve. Every one of those stayed reachable, and every existing pin stood.
- **One branch went dead anyway, and it is the interesting one.**
  `where.ts#rosterFor`'s "no operators for decode family" was the only thing in
  the client that ever noticed a bogus `decode` — and only if you filtered on
  that column. With the family checked at intake and `json` routed before the
  lookup, nothing can reach the throw. It is kept behind a
  `deno-coverage-ignore` range so that adding a family without a roster still
  fails by name, and the e2e case that used to pin the query-time message now
  pins the refusal at `createClient`.
- **Measured, because it is a cost every client pays.** The options walk is **3
  µs**, flat — it walks the options, not the schema. The artifact pass takes
  `buildSchema` from **0.77 ms to 1.57 ms at 200 tables / 2,400 columns / 398
  relations**, and from 49 µs to 123 µs at ten tables: roughly double, once per
  client, against the 140 ms importing a 200-table artifact costs in the first
  place (B76).
- **`column` and `pgType` are strings, not names.** The first draft required
  both to be non-empty and the unit fixture failed immediately: a Custom column
  has no counterpart in the database, and `generate` writes both empty for one.
  A rule the generator itself does not obey is the wrong rule.
- **What this makes redundant.** Requiring both members of the
  `{ primary,
  replicas }` form made `isReplicaConnection`'s
  `'primary' in connection` unreachable as a false answer, so it is the `typeof`
  alone; the "artifact's own invariant" guards in `relation-ops.ts` are now
  invariants something actually checks.

Verified: `test:coverage` **529 passed (541 steps), 0 failed, 59 gated files
fully covered**, Node **1070 / 0**, Bun unit **456 / 0**, workers smoke ok,
`check:docs` 179 snippets, `bench:types` ok on all five ceilings, plus
`deno task check`, `deno check tests/unit tests/integration tests/*.ts`, lint,
`deno fmt --check`, `pnpm run build`, and `generate --check` current on both
examples. The workers smoke test was the one thing that failed, and it was right
to: its hand-written fixture had never carried `uniques` or `replicaIdentity`,
both non-optional on `ModelMeta`, and `tests/workers` is the one file the root
`deno check` cannot see. The first coverage run also missed three lines in
`live.ts`/`transport.ts` — `lifecycle_test.ts`'s "disconnected before the
transport came up" step is a race against a fixed 400 ms settle wait, lost under
full-suite load; a re-run covered them.

Pins: `tests/unit/client_options_test.ts` (15 cases, 80 rows: every kind's
failure arm, every required member, the did-you-mean at three depths, and the
shapes a real artifact carries — an `index:` replica identity, a compound key, a
through relation, an i18n shadow, a Custom column), plus three doctored-
artifact cases in `tests/integration/read_test.ts` against a generated one.
Docs: `specs/metadata.md` "Runtime intake" (both steps, with the numbers),
`specs/metadata.md` edge cases (the unknown-`decode` bullet said the version
gate caught it, which was never true), `specs/errors.md` (two rows in the
refusal table), `docs/errors.md` ("The client's own options").

## `generate` had no opinion on a file the compiler rejects (backlog B71, 2026-09-20)

`generate` built a `ts.Program`, read every model's types through its checker,
and never asked it for a diagnostic. An entry file `deno check` rejects
therefore produced an artifact and exit 0 — and the artifact took the rejected
declaration: an `email: string` that drops the pulled `Unique` empties `uniques`
while the constraint stays in the database, and a dropped `PKey` empties
`primaryKey`, which silently disables cursor pagination and every
unique-selector check. The only open item breaking a written contract
(`specs/cli.md`, "incompatible overrides fail"), and the one whose failure is a
wrong artifact rather than a crash, so nothing downstream catches it.

- **The order is the whole design.** Parse errors are refused before extraction
  — every message the extractor can raise reads off a syntax tree, and `Models`
  itself is what failed to parse. Semantic diagnostics are refused _after_
  extraction, so cosmo's own account of a bad entry, which names the model, the
  property and the rule, is what a user sees wherever it has something to say.
  The first draft ran both first, and nine error-matrix fixtures changed their
  answer: `reverse relation 'Nope' not found on 'post'` became
  `Type '"Nope"' does not satisfy the constraint 'RelationKey<Post>'`. An entry
  file that does not type-check is precisely the file those messages exist for,
  so they keep their place and the compiler speaks for what it alone knows —
  before anything is written, which is what the item is about.
- **Scope is two files, and the reason is measured.** Semantics are asked of the
  entry and the base — the two files this command reads, where an override
  (TS2430) and a base pulled by a different cosmo version (TS2314) land. Inside
  the command, where extraction has already warmed the checker, that costs
  **0.12 s of `generate`'s 1.5 s on examples/blog**; the whole program instead
  measured **1.0 s against 0.71 s** on a project that imports cosmo as
  TypeScript source, and the difference was spent re-checking cosmo's own files,
  which a user cannot fix from here. `deno task check` stays the gate over the
  rest of the project.
- **Two more tag rules, and why they are kept even though the compiler would
  catch them.** `DeletedAt` now needs a nullable timestamp column — a live row
  is one whose column `is null`, so NOT NULL reads every row as deleted and
  `restore` cannot clear it — and `Version` a NOT NULL integer one, since
  `version + 1` is `NULL` on a `NULL` row and `ifVersion` then matches nothing.
  `DeletedAt<…>` already wraps its carrier in `Nullable`, so the first two are
  TS2430 as well; `Version<…>` is never nullable, so the third is type-legal and
  the compiler says nothing at all. They stay for the same reason `UpdatedAt`'s
  did: the file handed to this command is often one nobody has checked, and the
  domain message is the better one.
- **Output paths.** `--metadata` and `--classes` are overwritten without being
  read, so `--classes src/models.ts` ate the entry file and reported success,
  and `--metadata x.json` wrote a TypeScript module under a name nothing can
  parse. Both now refuse the entry file, the base file, each other, and any path
  that is not a `.ts` module — checked before extraction, so a bad path costs
  nothing, and under `--check` too, where the same path can only ever report
  "stale".
- **One capability came out.** The extractor had a branch reading a
  discriminator off a **cache-derived** relation, pinned by a fixture that had
  never type-checked. It is unreachable now and was removed: a cached relation
  is one the database constrains, a foreign key points at one table, and the
  override that would add a discriminator is TS2430 because `BelongsTo`'s two
  discriminator slots default to `never`. The polymorphic-FK case — no
  constraint, so `pull` emits nothing and the relation is authored whole — is
  untouched and is what `roundtrip_test.ts` exercises. Filed as **B81** with a
  candidate fix (move the slots into a contravariant position) for whoever wants
  single-table inheritance over a real foreign key.

Verified on the merged tree: `test:coverage` **514 passed (541 steps), 0 failed,
58 gated files fully covered**, Node **1055 / 0**, Bun unit **441 / 0**, workers
smoke ok, `check:docs` 178 snippets, `bench:types` ok on all five ceilings, plus
`deno task check`, `deno check tests/unit tests/integration tests/*.ts`, lint,
`deno fmt --check`, `pnpm run build`, and `generate --check` green on both
examples with their metadata artifacts unchanged. (`deno check tests/` fails on
`tests/workers/worker.ts`, whose deps belong to the workers pnpm workspace — it
did before this branch and `deno task check` does not include it.)

## What the 2026-09-18 round left open: B80, B68's relation half, B74 (2026-09-20)

Three items the round's branches filed or left on purpose, taken one at a time
after `relay-ha` merged: B80 and B68 finish the intake work `read-intake`
started, and B74 is the cap risk `type-cost` measured.

**B80 — groupBy's `orderBy` in the type layer** (`e88c665`). The runtime has
refused an ungrouped `orderBy` column since B69; the types now do too, by the
same parameter intersection `having` uses. The build found that the obvious
spelling fails silently: with `never` blocking the ungrouped keys, the client's
Q inference fell back to its constraint for **every** `orderBy`, grouped keys
included — the `'asc'` literal widens to `string` under a `never` contextual
type, and the widened candidate fails the constraint. A marker type keeps the
literal. The general lesson, worth checking wherever a parameter intersection
re-checks a member against the inferred Q: **a `never` block is safe only where
the values it sees are not literals the constraint depends on** — `having`'s
operator objects are, `orderBy`'s `'asc'` is not. The probe that finds it is
cheap: read `Q['by']` back from the call's return type; the wide constraint
tuple instead of `['articleId']` is the fallback.

**B68's relation half — relation ops at intake** (`5c164b9`). `read-intake`
checked the scalar op objects and left the relation walkers, which read
`connect.where`, `create.data` and the rest by casting. The check sits in
`partitionData`, the one split both walkers reach their relations through, so it
runs once per relation at every depth, with the path as written. Two things the
build settled:

- **The documented shapes already existed at runtime** — in `validate.ts`, the
  payload validators, whose `createShape`/`updateShape` mirror the type layer's
  relation halves. Writing a second table for the compiler would have been the
  drift this round keeps finding, so the table moved to `relation-ops.ts` and
  both read it. The compiler's walk throws at the first problem; the validators'
  collects every issue. The one place they disagreed — the validators accepted
  an empty nested write in an update — now agrees.
- **Two leniencies the walkers had, decided both ways.** A to-many
  connect-or-create writing `create: [undefined, { … }]` (that `where` only
  connects) is used by the e2e and is kept: the check skips a missing entry in
  that one list. A single-object `where` on a to-many `connect` in an update,
  which the update walker normalized, was undocumented — the types and the
  validators say a list — and no test used it; it is refused now, so the two
  walkers read one shape.

What it caught beyond the five named cases: an unknown op and an empty `{}` were
dropped with the write reporting success, and a create past the last `where` of
a connect-or-create was dropped the same way.

## What the type layer costs, measured (backlog B73–B75, 2026-09-20)

The first round about the type layer's _cost_ rather than its behaviour. The
2026-09-18 performance lens filed three items whose numbers came from a
throwaway N-model generator in a scratchpad that did not survive, so the first
deliverable was the probe itself: **`bench/types.ts`**, the first bench that
gates. It generates a hub-shaped schema of N tables — a hub every table belongs
to, a chain through the tables, an `Opaque` column on two tables in three,
optionally some translated — and checks a consumer of it with the `tsc` in
`node_modules`, one step at a time: the registry, `createClient`, a first query,
an include of the hub, three more queries. A step's cost is the difference
between two runs, so cosmo's own source and the lib files cancel out.
Instantiation counts are deterministic for one TypeScript version, so each step
has a ceiling ~10 % over what was measured, and CI's check job runs it
(`deno task bench:types`, ~30 s with four `tsc` at a time).

At 200 tables:

| step                              | before | after |
| --------------------------------- | -----: | ----: |
| createClient                      |   151K |  151K |
| first query, nothing translated   |   346K |   34K |
| first query, one model translated |   360K |  360K |
| include the hub                   |   301K |  301K |
| four-query consumer, all steps    |  1.04M | 0.73M |

- **B73 landed.** `Closure` ran its first round — every model's adjacency, each
  lookup an O(N) `RegisteredKey` scan — even when nothing is translated and the
  answer is `never` before it starts. It now answers the empty start first. The
  B9 note below, that the closure "costs N adjacency lookups", was wrong in the
  same way, and the doc comment on `LangLive` now says so.
- **B73's translated half moved to B74.** A schema with a translated model still
  pays the closure, quadratically: 360K / 1.27M / 4.78M at 200 / 400 / 800
  tables — 4 % under the 5M cap, in a 64-second check. The reversal the item
  proposed was probed 2.4× worse at the fixed point, and not built. `Adjacent`
  is the same scan as `Registered`, so B74's nominal index is the fix for both.
- **B74 is a cap risk after all.** It was filed as linear, which holds per
  relation target — but the hub has N of them, so including it costs 23K / 301K
  / 1.16M / 4.56M at 50 / 200 / 400 / 800 tables. **Fixed 2026-09-20** — see
  B74's own section above.
- **B75 closed without a change.** The call is two things, linear and paid once:
  the registry checked against `ModelsCombined` (47K) and `ScalarsOption`
  (104K). `CustomConfig`, which the item blamed, is never evaluated — `custom`
  is optional and absent. The proposed guard cannot skip the scan, because
  deciding that no model needs a surface _is_ the scan.

**B74 — the nominal registry index**. A relation target used to find its
registered model by comparing every registered model against it structurally, so
including a hub with N relations was N scans of N: 4.56M instantiations at 800
tables, against TypeScript's 5M cap. `pull` now writes the table into every base
and the client reads it through an index built once per registry.

- **The brand is a call signature, not a property** —
  `(table: never):
  'public.posts'`. Every property of a base is a column or a
  relation to the key selectors: `ScalarKey`/`RelationKey` split a model's keys
  by value type and `Select`/`WhereCondition` map over raw `keyof`, and
  `ResolveModel` does not strip tags, so a `__table` property would have been
  selectable in every nested model. `keyof`, `Pick`, `Omit` and mapped types all
  drop call signatures. The entry model inherits it by extending the base, and
  `getProperties()` — what `generate`'s extractor walks — cannot see it, which
  was checked against the TypeScript API before the emitter changed and
  confirmed end to end afterwards: `generate --check` is green on both examples
  with their metadata artifacts byte-identical.
- **Quadratic to linear, measured.** Including the hub: 23K / 301K / 1.16M /
  4.56M → **7.9K / 29.9K / 59.3K / 118.1K** at 50 / 200 / 400 / 800 tables (39×
  at 800; doubling the schema now doubles the cost). The first query: 34K →
  10.6K at 200. B73's translated half, the same scan inside `Adjacent`: 360K /
  1.27M → **95.6K / 185.1K** at 200 / 400. `createClient` does not move — it
  never retargets. Every `bench:types` ceiling dropped in the same commit.
- **The index is only as good as the lookup's spelling, and the two obvious
  spellings are worse than no index.** Measured on the 200-table translated
  first query, against 360K before the change:
  `TableIndex<M>[Id & keyof TableIndex<M>]` costs **1.06M** — intersecting a
  literal with the key union distributes over all N keys — and
  `Id extends keyof TableIndex<M> ? TableIndex<M>[Id] : never` costs **2.03M**.
  Both keep the indexed access total by walking the whole key union on every
  lookup, which is exactly the O(N) the index was built to remove.
  `TableIndex<M> extends Record<Id, infer K> ? K : never` is one property
  lookup: **95.6K**. The general form, worth carrying to any type that indexes a
  generated map: **making an indexed access total is not free, and the cost is
  per lookup.** The first spelling was written from the design notes and looked
  right; only the bench said otherwise, which is the same lesson the type-cost
  round left — measure the headline number before writing it down.
- **A near miss on the way.** The design's drafted code did not parse: in
  `Ref extends (table: never) => infer Id extends string ? … : …` the function
  type's return swallows the conditional's own `?`. Spelled in braces —
  `{ (table: never): infer Id extends string }` — it parses and infers the same.
  Worth knowing for any brand read back out of a call signature.
- **The tie rule shifts, in the direction we want.** Two models on _different_
  tables no longer tie merely because one is structurally assignable to the
  other's base — the polymorphic superset case, which used to fall back to the
  declared target. Two models registered on _one_ table still tie and still keep
  it. `tests/models.split.ts` now carries brands the way a pulled file does, so
  the whole B1 section exercises the index; `tests/models.ts` and its
  `TieModels` pair stay unbranded on purpose, so the structural fallback and its
  tie keep their pins, and `BrandedTieModels` / `BrandedSameTableModels` pin the
  two new answers.

Verified: `deno task check`, `deno check tests/unit/ tests/integration/`,
`check:docs` (178 snippets, against a schema that has a translated model, so
through the closure), the Node build, lint, fmt, and `bench:types`. No runtime
file changed; the e2e and coverage gates run on the merged result after
`relay-ha`.

## Wrong input on the read path (backlog B64–B69, 2026-09-19)

The sixth lens. The five before it handed cosmo schemas — legal ones, strange
ones, ones that changed underneath it — and read what came out. This one handed
it **queries**, and wrong ones: every verb called with a null, a string, a
misspelled option, a window that is not a number, a cursor on the wrong column,
a selection value that is not `true`, an op object with nothing in it, an
operator given the wrong container. The question was not whether cosmo rejects
them — it was what a caller sees when it does not.

Three answers came back, and the middle one is the reason this round exists.

1. **A TypeError from inside cosmo.** `in: 5` died in `values.map`,
   `contains: null` in `replaceAll`, `$sql: 'x'` in `build is not a function`,
   `patch: 'x'` inside `jsonPatch`. Loud, but it names a line in cosmo's source
   and not the key in the query object that caused it.
2. **Nothing at all — a query that compiled into legal SQL answering a different
   question.** `select: { id: false }` selected the column.
   `updateMany({ data })` with no `where` rewrote the table. A cursor naming a
   non-key column compiled a perfectly good anchor subquery and paged from an
   arbitrary row of that value: a wrong page, reported as a right one. An update
   op object with a typo'd key compiled to `set col = col` and reported success.
   A plain object written to a text column stored `[object Object]`. An embed's
   `limit: -1` and `take: 5` were dropped, so the embed read something other
   than what was asked for. A misspelled top-level option was ignored, which
   makes `wher` a full-table read wearing a typo.
3. **A raw SQLSTATE about something else.** `page: 0` came back as `2201X`,
   `pageSize: NaN` as a bigint syntax error, `_sum` on a text column as `42883`,
   `having` on an ungrouped column as `42803` — which names the column but says
   nothing about `by`, or even which clause it came from.

### Where the line is

The rule the round settled on, now stated in `specs/errors.md` under "Input the
database never sees": **cosmo judges the shape of the query object; Postgres
judges its values.** Two tests decide which side a case lands on.

- A value cosmo would have to **interpret** to judge belongs to Postgres. A
  string too long for the column, a number out of range, a malformed UUID, a
  foreign key to a missing row — the database already reports these with a code
  and a detail, and `errors.md`'s classes already carry them.
- A value whose shape **cosmo's own compilation depends on** belongs to cosmo,
  because compiling it is what breaks. `in: 5` never became SQL.

And the case that is neither: a shape cosmo **can** compile into legal SQL that
answers a different question than the one asked. That is cosmo's to refuse
however legal the SQL is, because the database has no way to know it was not
what the caller meant. Category 2 above is entirely this, and it is where the
real damage was.

### What it cost

One intake step per verb (`model-client.ts#INTAKE`), run before any compiler
sees the query — the shape B50 settled for unknown columns, applied to the query
object itself. The fifteen compiler sites behind it read members that are known
to exist and known to be the right container, and carry no guard of their own.
`showValue`, `showPath` and `nearestName` moved into `context.ts` so every
refusal names the model, the verb, the path as the caller wrote it
(`include.posts.where.title.contains`) and what arrived.

The checks that recurse could not live at the edge and did not: a selection is
checked where it is read, an operator's value shape by a
`shaped(expected, ok,
build)` wrapper around the roster's builders, a payload by
family in `updateValue`/`writeValue`, and a groupBy's `by` set threads through
the `having` compiler's own recursion so a nested condition is caught at its own
path.

### Decisions worth flagging

- **`tags: {}` is now refused, reversing `mutation-payloads.md`'s edge case**
  that read it as a no-op by analogy with `createMany`'s empty `data: []`. The
  two are not analogous: an empty collection is a caller passing an empty
  collection, and it writes nothing and says so in the count. An empty op object
  is a caller naming a column and then not saying how to change it.
- **`interval` is excluded from `_avg`/`_sum` although `avg(interval)` exists**
  — this compiler casts a non-decimal average to `float8` and `interval` has no
  such cast, so it is cosmo's limit and reads better as a rejection than as
  `cannot cast type interval to double precision`. An `opaque` column passes
  through: cosmo does not know its type.
- **`pageSize: 0` stays legal** — it is the empty window an embed spells to read
  no rows. `pageSize` alone stays legal too: page one is the documented default
  and every embed spells its window that way.
- **`where: {}` stays the explicit spelling for every row** on the bulk verbs.
  The point of requiring `where` is that the table-wide case be written down,
  not that it be unreachable.
- **A relation payload's own walkers were left alone** (B68's other half):
  `mutate.ts`'s nested-write walkers are a separate surface and a separate pass.

### What it left behind

**B80**, filed on the way: `OrderByGroupBy<Model>` takes no `By`, so the type
layer accepts a `groupBy` ordered by an ungrouped column although
`Having<Model,
By>` blocks the same thing in HAVING. The runtime refuses both
now, so this is the type layer catching up, not an open hole — and it is a
`src/types/` change, which means the probe → fix → pin loop and a
`tests/type-tests.ts` pin.

## Schema drift under a live client (2026-09-18)

The fifth lens, and the first pointed at **time** rather than shape: every
earlier round handed cosmo a schema and read what came out, but nothing had ever
changed a table _while the client was running_. The metadata artifact is a
snapshot, the compiler caches statements built from it, logical replication
keeps streaming, and the read cache, the matcher and the relay all hold state
derived from it — so a migration applied under a live app is the one event that
puts all of them out of date at once. One scratch schema, DDL on an admin
connection while subscriptions were live, ~20 changes (column added in three
forms, dropped, retyped, renamed; table renamed, dropped and recreated; enum
label added and renamed; NOT NULL added; DEFAULT dropped; unique dropped;
replica identity changed; `cosmo migrate` under a running app; the relay in
matching mode under all of it).

What held is most of it, and each was a live suspicion:

- **A column added** — nullable, with a default, NOT NULL with a default —
  changes nothing: live queries keep emitting, the pgoutput relation message
  carries the extra column harmlessly, `select` of the old columns still
  compiles, and `insert … returning *` keeps working because the driver
  re-describes its prepared statement.
- **A column dropped is loud, never silent**: the subscription emits `error` on
  every refresh (`refreshErrors` counts it) and a subscription whose `select`
  avoids the column keeps refreshing. (What that error _said_ is the one thing
  this round changed about it — see `SchemaDriftError` below.) The **matcher's
  replica-identity drift warning** fires exactly as `specs/subscriptions.md`
  promises when a FULL table goes DEFAULT, and the table degrades to level 1
  rather than under-invalidating.
- **An enum label added** works everywhere (read, `where`, `in`, `create`,
  `groupBy`) because payload validation is opt-in; a label renamed away is a
  typed `DataError`. **NOT NULL added** and **DEFAULT dropped** surface as
  `NotNullViolationError`, a narrowed type as `DataError`.
- **A table renamed** takes its live queries quiet (nobody watches the new
  relation) but every read fails loudly (`42P01`, now a `SchemaDriftError`), so
  it cannot be missed. Quiet-but-unreadable is an acceptable pair; quiet-and-
  readable is not, which is what the recreated-table case below turned out to
  be.
- **The relay** survives DDL untouched: `specs/relay.md`'s "relations are per
  frame" holds, and an eq column changing type (`int4 → int8 → numeric`) keeps
  matching because both sides canonicalize through the same function.
- **`cosmo migrate` under a running app** applies, re-pulls and reports the
  artifact verdict exactly as `specs/migrations.md` says, and the read cache's
  staleness stays inside the bound `specs/read-cache.md` sets (a DDL is not a
  replicated change, so an entry lives until a DML on the table evicts it or the
  TTL expires).

Six things did not hold, and all six landed the same day (**B58–B63** in
`plans/backlog.md`; one more, **B79**, belongs to the driver fork). What the
builds settled:

- **A stored promise that only one caller awaits still needs a handler**. The
  read cache's single-flight promise rejected on a failed statement whether or
  not a joiner existed, so any error on a cached model — a drifted column, a
  value out of range, a dropped connection — was an unhandled rejection, which
  under Node's default policy kills the process. It was not a drift bug at all;
  drift is what found it. The fix is one `rows.catch(() => {})`, and the rule
  generalizes: **a promise kept in a map for other callers is not the same
  object as the one you return.**
- **Publication membership follows the OID, not the name**. `DROP TABLE` +
  `CREATE TABLE` — a table rebuild, which migrations do — silently removes a
  table from a table-list publication. The running client never noticed: the
  unpublished set was read once at transport start, so its subscriptions on that
  table emitted their initial data and then nothing, forever, while plain reads
  kept working. Only a fresh client got the loud error. The **runtime** now
  re-checks a table the stream has not named since start (one catalog statement
  per such registration, none once a change on the table has streamed), and
  **`cosmo migrate` reconciles the publication in its hand-off**, so the state
  the migration creates lasts one command. The lesson is the shape of the bug:
  **a fact read once at start-up is a fact that can rot** — every such cache
  needs either an invalidation or a re-check on use.

  Where the check sits cost a round of measurement. Ordering the first read
  _behind_ it — so a doomed subscription could never emit before the error — was
  built and rejected: it puts every first subscription on a fresh client in its
  own tick, and identical subscriptions created together stopped sharing one
  statement, which `live_test.ts`'s late-joiner step caught (`+3` refreshes /
  `+1` ride where `+2`/`+2` was pinned). The check now rides alongside the first
  read. The cost of that choice is that the catalog statement lands wherever its
  round trip finishes, which is inside whatever window a statement-count pin
  happens to be measuring; the live matrix excludes it from the `debug` hook the
  way it already warms the array-type fetch away, because those pins are about
  the read path, not about every byte on the socket. A second, unrelated
  fragility surfaced on the way: two subscriptions' first reads race each other,
  and the i18n step waited for the second with `next()`, which only sees
  emissions after the call — it passed on the order the engine happened to
  produce. It uses `seen()` now.
- **A type-level promise about the database needs a runtime defense**.
  `UniqueWhere` says "exactly one row", the database dropped the constraint, and
  `update({ where: { email } })` renamed three rows while returning one — the
  worst possible combination, a silent multi-row write reported as a single-row
  one. The singular verbs now write through
  `… and (select count(*) from <sel>) = 1` over the CTE the addressing already
  built (one uncorrelated count, no extra round trip), and the close reports
  that count so the executor can tell a stale unique from a plain miss. **Where
  the type layer asserts a database invariant, the statement should assert it
  too** — that is the generalizable half.
- **"Carried faithfully" is an assumption about the column's type**. The
  `number` decode family had no decoder because int2/int4/float arrive as JS
  numbers; after `ALTER COLUMN … TYPE bigint` the driver hands back its int8
  form, a string, and every read returned `"7"` where the type promised `7` —
  while `_sum`/`_avg` over the same column still returned numbers, so two
  surfaces disagreed with no error anywhere. The family now takes a number or an
  exactly representable integer string and names the drift for anything else.
- **The first symptom of drift should not be a SQL alias**.
  `column t0.body does not exist` tells a user nothing: they never wrote `t0`.
  But cosmo compiles every identifier in its own statements from the artifact,
  so `42703`/`42P01` cannot mean "bad query" — they mean artifact vs database.
  `SchemaDriftError` resolves the server's name through the artifact (the op's
  own model first, the rest as fallback for an `include`, an ambiguous name
  reported as all candidates) and carries the `cosmo pull` + `cosmo generate`
  hint. This is the one place the round **moved a contract**:
  `specs/errors.md`'s "no wrapping of unknown SQLSTATEs" now has two exceptions,
  with the reason written down. `$execute` stays raw — its identifiers are the
  caller's.
- **A cached plan is transaction-scoped state too**. `ALTER COLUMN … TYPE`
  invalidates prepared statements; outside a transaction the driver re-prepares
  and retries invisibly, but inside one it cannot, because the server aborts the
  transaction first — so the caller got a raw `0A000` from a body that never
  ran. `$transaction`'s default retry predicate now accepts it beside
  `ConcurrencyError` (nothing executed, nothing committed, and the stale
  statement is gone by then). **Filed on the fork, not fixed here**: when a
  retry fails, `connection.js` reports the _original_ error, so a post-migration
  data error (a value too long for the narrowed column) reads as a plan-cache
  error. The one-line fix and its repro are **B79**.

**Not built, deliberately**: a startup drift check (`$verify()` /
`createClient({ verifySchema })`) reading `information_schema` once at connect.
It is a second contract with its own questions (cost per boot, what to do during
a partial rollout where failing loudly is worse than serving what still exists),
and `SchemaDriftError` already turns the silent case into a named one. It is
recorded as future work in `specs/errors.md`.

**How to re-run the lens**: the drift scenarios now live in the suite —
`subscription_test.ts` (recreated table under a live client), `migrate_test.ts`
(the publication reconcile), `mutation_test.ts` (a unique the database no longer
holds), `errors_test.ts` (dropped column and table, direct and through an
include), `transaction_test.ts` (a cached plan a migration invalidated) and the
unit pins in `decode_test.ts`, `errors_test.ts` and `read_cache_test.ts`. A new
one starts the same way: build a client through the real pipeline, wait for a
streaming walsender, then run DDL on a second connection while it is live.

## Relay HA: preference, failback, N relays (2026-09-18)

Two of the three items `relay-ha.md` left in its future work, closed together:
**failback and preference**, and **three or more relays**. The third — the warm
mirror standby — stays parked, and its bullet now says on what evidence it would
be reopened (`$metrics().live.relay.resets` against `failovers`, which every
deployment already has) rather than "if resets are observed to hurt".

The design held: no coordinator, no lease, no protocol addition, no state
handover. A per-process integer priority (`relay.priority` / `--ha-priority`,
default 0, higher wins) is advertised **through Postgres, on the connections
each process already holds**, and read back from `pg_stat_activity` on the poll
that already runs. A leader that sees a healthy standby of strictly higher
priority for `relay.failbackAfterMs` (default 30 s, `0` disables) steps down
through the **existing** `stepDown()`; a standby defers a free slot to a
better-placed peer for a bounded grace. Postgres's one-walsender-per-slot rule
is still the only lock.

Probed before the design was fixed (Postgres 16.15, the fork, two non-superuser
`REPLICATION` roles on the test server):

- **`application_name` is visible to every role.** A session under role B reads
  role A's `application_name` and `usename` fine — what it gets as `null` is
  `backend_type`, `state` and `state_change`. So **the priority is public and
  the health is not**, which is what shaped the requirement: a set runs as one
  role (or the relay's role has `pg_read_all_stats`), and a peer whose health
  cannot be read is ignored for preference and warned about once.
- **The walsender carries the startup `application_name`.** The fork's
  replication connection shows up in `pg_stat_activity` as
  `backend_type = 'walsender'` with the name intact, in `pg_stat_replication`
  too, and its pid **is** the slot's `active_pid`. The leader therefore
  advertises on the connection that holds the lock; no second connection and no
  fallback to the control connection were needed.
- **`set_config('application_name', …, false)` inside a `select` sticks** for
  the session, so the poll re-labels its own probe for free — which matters
  because the probe's role changes (standby → leader → standby) and because a
  reconnected probe would otherwise keep the startup label.
- **~2 ms per `pg_stat_activity` scan** (20 scans in 39 ms). The poll stayed one
  query: slot row and peer sessions in one round trip, with the `set_config`
  riding along.

What the build settled differently from the design as briefed:

- **The identity is an 8-hex instance id, not the OS pid.** The brief suggested
  `pid=…` in the advertisement. A pid is not unique across the hosts a set
  spans, and the e2e runs a whole set in one process, so every process draws an
  id at start (`newInstance()`); `/healthz` and `/metrics` report it as
  `instance`. The pid is still what `active_pid` matches against, through the
  sessions each peer holds.
- **The leader polls too.** The design said "the standby's one-per-second probe
  connection"; a leader that never polls cannot see a standby it should yield
  to. Under `--ha` the acquisition tick therefore runs in **both** roles — the
  same query, the same cadence, on the connection the process already holds —
  and a leader's tick can only do one thing: call the step-down path.
- **One hand-over per instance.** Not in the brief, and needed: a preferred
  standby that is up but cannot take the slot (its `subscribe` fails where its
  polls succeed) would otherwise be offered leadership every `failbackAfterMs`,
  one outage per period, forever. The leader remembers **every** instance it
  yielded to — a set, see below — and does not offer one again until that
  instance leads or disappears (a restart is a new id). This is the third leg of
  the no-flap argument in the spec, and it is what the "a dead preferred
  standby" e2e leans on.
- **The deferral's bound is `max(2 s, 3 × acquireIntervalMs)`** — the same bound
  a hung poll is already cancelled at, reused rather than given its own key.
  Freshness uses it too: a peer whose probe has not polled inside that window is
  not a candidate. One number, two uses, no new configuration.
- **`integerFlag` beside `byteFlag`.** The existing flag helper refuses anything
  below 1, which neither `--ha-priority` (any integer; a negative one is "never
  lead if anyone else can") nor `--failback-after` (0 disables) can use. A
  negative value has to be written `--ha-priority=-5`: `parseArgs` cannot tell a
  dashed value from a missing argument and says so itself, which the guide now
  spells out.
- **The advertisement carries the slot, not just the process.** Found by the
  e2e, and the only change to the shape the brief specified. `pg_stat_activity`
  is **database-wide**, so a relay on a second slot in the same database was
  read as a peer — and deferred to, and handed a slot it was never racing for. A
  set is the processes on **one** slot, so the advertisement carries an 8-hex
  FNV-1a fingerprint of the slot name (the name itself is up to 63 characters
  and `application_name` is truncated at 63 bytes; the whole advertisement is at
  most 56). The `--ha` guidance "same database, publication and slot" was until
  now only about decoding twice; with preference it would have been about two
  sets fighting.

Two regressions the leader's new poll caused, both found by the **pair's** e2e
running unchanged — which is exactly why it was left untouched:

- **The step-down hold-off stopped working.** A leader now has a poll timer
  pending at all times, and `schedule()` deliberately keeps an existing timer
  rather than stacking them. So the timer scheduled _before_ a step-down fired
  ~100 ms later without the hold, and the stepping-down process took back the
  slot it had just handed over, ahead of the standby it handed it to. A demotion
  now clears the pending timer, so the next one is computed with `holdUntil` —
  the hold is only real if the timer that honours it is created after it is set.
- **One "reported once" latch served two roles.** A leader's poll can reject
  _after_ the fence has demoted it (the rejection was in flight while the stall
  timer fired), and with a shared flag that rejection consumed the standby's own
  report of the same outage — the e2e's "the standby reports a failing poll"
  hung for 15 s. The roles now keep separate latches, both re-armed on a role
  change, and a poll that rejects after this process stopped leading says
  nothing at all: it is the standby's outage to report.

**The memory had to be a set (review, fixed 2026-09-20).** The first version
remembered only the instance it had yielded to **last**, and review found that
two standbys that are up but cannot acquire defeat it: yielding to the second
forgets the first, which is a candidate again at the next poll, so the leader
alternates between them for ever — one outage for the connected apps every
`failbackAfterMs` and a poll. Measured by replaying ten minutes of one-second
polls through `decideRole`: **19 hand-overs with one id, 2 with the set**. The
fix also moved the rule's bookkeeping into the pure half: `decideRole` now
returns `yieldedTo` beside the clock, already pruned by `stillYielded` (a peer
leaves the set when it leads or is gone from the poll, each on its own) and
grown by a hand-over, and the `Supervisor` only carries it from poll to poll.
Pinned twice, and each pin was checked against the defect it guards: the unit
suite replays the ten minutes (it fails on a single remembered id, and on a set
that never forgets), and a new e2e step puts two phantom sessions above a lone
leader on its own slot and asserts exactly two hand-overs, none over two more
periods, and one more when a phantom leaves and returns under the same id — it
fails with a third hand-over when the leader's poll stops carrying the set. The
whole gate on the branch rebased onto main (the first full run since
read-intake's merge): `test:coverage` **507 passed (531 steps), 0 failed, 57
gated files fully covered** — after one gap it found, the success path of
`integerFlag`: no run had ever passed either new flag a _valid_ value, so the
e2e now does, at both edges (`--ha-priority=-5`, `--failback-after 0`); the Node
suite **1038 passed**; the unit suite on Bun **434 passed**.

A finding from the client suite worth recording, because it changes what "a
round" means with more than two URLs: **a round spends after N failures counting
the drop of the live socket**, so a triple whose leader dies tries the other two
and then takes the backoff, rather than coming back to the URL it started from
within the same round. The walk resumes where it left off afterwards, so nothing
is skipped, and `failovers` still counts the move rather than the refusals. The
three-URL test pins it.

Files: `src/relay/preference.ts` (new, pure: `advertise` / `parseAdvertisement`,
`summarizePeers`, `candidates`, `stillYielded`, `decideRole`), the
`Supervisor`'s `observe()` / `oversee()` and the deferral in `src/cli/relay.ts`,
`instance` / `priority` / `observePeers()` / `noteDeferral()` / `noteFailback()`
and the health and metrics fields in `src/relay/mod.ts`, four families in
`src/relay/prometheus.ts`, the two keys in `src/cli/config.ts` and their flags
in `src/cli/main.ts`. Tests: `tests/unit/relay_preference_test.ts` (the round
trip and its rejections, the fold to peers, every `decideRole` branch, the
metrics and exposition), the three-URL round in
`tests/unit/relay_client_test.ts`, the two config keys in
`tests/integration/config_test.ts`, and
`tests/integration/relay_ha_preference_test.ts` (ports 7600–7699): the triple,
the failback with `resets === 0`, no flap over two further windows, the
deferral, a black-holed preferred standby not blocking the set, two stuck peers
costing two hand-overs, and `failbackAfterMs: 0`. The pair's e2e
(`relay_ha_test.ts`) is untouched and passes.

Counts, on Deno against the 5433 container: unit **403 passed (57 steps), 0
failed**; `relay_ha_preference_test.ts` **1 passed (11 steps), 0 failed**;
`relay_ha_test.ts` **1 passed (9 steps), 0 failed**; `config_test.ts` **12
passed**; `check:docs` **175 snippets in 23 guides**. Both e2e files pass on
Node too (`node --test`, exit 0: 11 steps and 9 steps). Coverage over the relay
sources from the unit suite plus the four relay e2e files: **`cli/relay.ts` 100
% branch / 100 % line, `relay/preference.ts` 100 / 100, `relay/prometheus.ts`
100 / 100, `relay/mod.ts` 99.8 / 100** — the one residual branch is the
pre-existing `matchers()` guard, and `cli/config.ts`'s residue is the
`migrations` block, whose own e2e was not in this run.

Closing the last four gaps was worth a note, because three of them needed a test
of the behaviour rather than an ignore. The **unreadable peer** path is
unreachable while the relays run as the harness's superuser — a superuser reads
everyone's `state_change` — so the step starts a relay under a restricted role
instead, which is the deployment the requirement is about. The **exhausted
deferral** cannot be reached by a failback: a leader that yields to a peer
excludes it afterwards, so it takes the slot straight back rather than leaving
it free for the grace; the step therefore frees the slot with an explicit
step-down, with a phantom session (an advertised `application_name`, kept fresh
by its own polling) standing in for the process that is up but never acquires.
The **leader's own "cannot read the set"** needs a leader whose polls fail while
it is still leading, which is a long `stallTimeoutMs` plus a cut tunnel. A note
for whoever writes the next e2e against a black hole: a proxy that swallows
bytes but leaves the socket open (which is what makes a peer go _stale_ rather
than disappear) also leaves the driver's own `cancel()` nowhere to connect, so a
standby's `close()` waits on a poll that can never settle — tear the tunnel down
**before** the process that is behind it.

## The schema-shape sweep (2026-09-17)

The fourth lens on the same codebase, chosen because the third one paid: B49 was
found by re-pulling a real database, so this round handed `pull`, `generate` and
the client a set of **legal Postgres shapes the e2e fixture does not carry** and
read what came out. Five scratch databases, ~25 shapes, no application. It filed
**B50–B57** in `plans/backlog.md`, and **all eight landed the same day**; the
records are there, what the builds settled is here.

What it proved holds is worth as much as what it found, because each of these
was a live suspicion when the round started:

- **Partial and expression unique indexes are already excluded** from `Unique`
  tags (`introspect.ts` has `indpred IS NULL AND indexprs IS NULL`), so the
  soft-delete unique — `CREATE UNIQUE INDEX … WHERE deleted_at IS NULL`, the
  commonest way a real schema spells a conditional unique — never becomes a
  single-row selector.
- **A nullable unique column is nullable on read and non-null in the selector.**
  B46 made `Unique<Nullable<string>>` carry its null; `UniqueWhere` is
  `NonNullable<Unwrap<…>>`, so `findOne({ where: { email: null } })` is rejected
  in both the unique and the plain `where` form (`isNull` is the filter).
  Nothing that landed the day before opened a hole here.
- **Reserved words survive end to end**: a table named `order` with columns
  `select` / `from` / `group` creates, filters, orders, aggregates, groups and
  joins. So do mixed-case database columns (`"firstName"`) and an enum label
  carrying a quote (`o'brien`, emitted `'o\'brien'`).
- Model-name and column-name collisions (`foo_bar` + `"fooBar"`) are deduped,
  composite types / `money` / `citext[]` pass through as `Opaque`, and a domain
  over an array maps through its base type.

### What the eight builds settled

- **Plain-object lookups keyed by user input are a bug class, not a bug** (B50).
  `meta.relations[prop]`, `meta.columns[prop]` and `schema.models[key]` were
  plain objects, so any key off `Object.prototype` — `toString`, `constructor`,
  `valueOf`, `hasOwnProperty` — read as a hit, took the relation branch, and
  died in `schema.models[undefined].meta`. It needed no odd schema:
  `findMany({ select: { toString: true } })` on an ordinary model raised a raw
  `TypeError` where `{ nope: true }` raised `CosmoError: unknown column`, and
  `create` accepted such a key and silently dropped it. **The fix belongs at
  intake** — `schema.ts` rebuilds `columns`, `relations`, a discriminator's
  `map` and the `models` record prototype-less, and every existing
  `x[prop] !== undefined` site is exact again. The rule generalizes: **the CLI
  had the same hole twice**, in the docs side channel (`extract.ts`, which is
  why a column named `constructor` crashed `generate` with
  `text.replaceAll is not a function`) and in the introspection cache, which
  `generate.ts` now parses through a null-prototype reviver. Anything keyed by a
  name the database chose gets the same treatment.
- **`include` had no fallthrough, so it never checked** (B50's neighbour). Every
  other surface tries `relations[prop]` and falls through to a column, which
  ends at `columnOf`'s error; `include` pushed each key straight into the
  relation builder, so `include: { nope: true }` — or a column named there —
  reached it as `undefined` and threw a `TypeError`. There is a `relationOf`
  beside `columnOf` now.
- **`pull` trusted the database's identifiers to be TypeScript's** (B51). A
  column named `2fa_enabled`, `order#` or `_` emitted a property that does not
  parse, and the failure took the whole base file with it while the command
  reported success. Three positions, three rules, all in `naming.ts`: properties
  quote (single quotes — verified `deno fmt` keeps them under this repo's
  config), type names sanitize (`_2023ArchiveBase`), and a class field takes the
  computed form for `constructor`, the one name a class body refuses. Two
  lessons past the rule: **an emitted name must also dodge the names its own
  file imports** (an enum alias vs the type layer's, an entry name vs the
  scaffold's), and **an empty property name is legal TypeScript but not legal
  SQL** — `select "_" as ""` is a syntax error, so a column whose camelCase is
  empty keeps its own spelling. The round-trip test found that one; the type
  check would never have.
- **The type layer could still permit a write Postgres refuses** (B52). A stored
  generated column emitted `Auto<…>` — optional, not read-only — so
  `create({ data: { total } })` compiled and failed with 428C9. `Generated<T>`
  is the fix and it is public surface (`specs/generated-columns.md`,
  `docs/generated-columns.md`, `examples/blog`'s `comments.body_length`). Two
  choices worth keeping: it carries `AutoTag` as well, so the metadata's `auto`
  flag and an entry's `Auto<…>` re-declaration are both unchanged, and the
  payload types drop it from the **Auto half** too — the half `UpdatedAt` and
  `Version` already had to be lifted out of. The tag counts beside the catalog
  in `generate`, which is what makes a trigger-maintained column declarable.
- **A spec's stated rule is the one to read, not the code's** (B53). The
  join-table detector required every PK column to be an FK column; `cli.md` said
  only "two-FK tables". The shape that fell through the gap — `id` +
  `UNIQUE (a_id, b_id)` — is what Rails, Django and most hand-written schemas
  produce. A unique group over exactly the FK columns now qualifies too, which
  the B49 fix had just made complete enough to rely on.
- **Two dedupe passes over one namespace are one dedupe pass short** (B54).
  belongsTo names were deduped per owner and inverse names per target, with
  nothing comparing the two, so mutual FKs emitted one property name twice and
  the file did not compile. Pass 2 now treats the target's own belongsTo names
  as contested, which routes them into the `Via<belongsToProp>` form that was
  already there for the several-FKs-one-name case.
- **Derived names are read before anything else** (B56), so the two that read
  wrong are worth a rename: an FK to a natural key drops the referenced column's
  name (`warehouse_code` → `Warehouse`, singularizing the fallback), and a self
  relation always takes the `Via` form (`CategoriesViaParent`, never
  `Categories`). Measured before committing — against the 23-model e2e fixture
  the change is exactly two lines of diff, which is what makes it safe to ship
  as a rename consumers absorb with one `pull`.
- **Silence is the worst answer** (B55). A legacy inheritance child was dropped
  from the pull with no model, no cache entry and no warning. It still is not
  modeled — a child does not inherit the parent's primary key, so no model could
  address one row — but `pull` now says which table that cost and why.
- **`format_type` output means what the column resolves to** (B57). Beyond the
  two mappings that gained a family (`uuid[]` → `ScalarList<string>`,
  `interval year to month` → `Interval`), the sweep's own fixture turned up a
  user enum named `json`: `public` precedes `pg_catalog` on the search path, so
  the column _is_ the enum and `format_type` prints it bare — and cosmo mapped
  it as the built-in. A public type that shadows a built-in now wins; anywhere
  else the name comes back qualified, which the registry already matched
  exactly.

How to re-run the lens: the throwaway schemas are gone, but
`tests/integration/shapes_test.ts` is the permanent version — one scratch
database carrying every shape this round found, driven pull → `deno check` →
generate → a client that reads and writes. Add the next awkward shape there.

## The second dogfood (`examples/tasks`, 2026-09-16)

A second consumer project, and the first thing to run cosmo the way an
application does. `examples/blog` is one script proving the surface works; this
one is a server — sessions, a tenant boundary, optimistic concurrency, work
claiming under contention — run as **a fleet of two instances behind one
`cosmo relay`**, with `src/drive.ts` asserting what each instance sees. It was
chosen over the other candidates (RLS, relay-membership precision, relay HA
phase 2) because the two earlier backlog rounds came from reading specs and from
benchmarks, and running a real app was the one lens never applied.

**How to run it** (own database, own publication `cosmo_tasks`, relay on 7434):

```sh
cd examples/tasks && pnpm install
export DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5433/cosmo_example_tasks
pnpm run migrate && pnpm run generate && pnpm run setup && pnpm run seed
pnpm run drive      # starts the relay + two instances, runs the scenario, tears down
```

`drive.ts` starts everything itself; `TASKS_FLEET=http://a,http://b` drives an
already-running fleet instead. The app runs unchanged on Node, Deno and Bun (all
three verified); `deno fmt`/`deno lint` cover it from the repo root, and
`tsconfig.json` sets `erasableSyntaxOnly` so Node's type stripping cannot be
broken by a parameter property.

**What it validated** — the parts nothing had exercised in anger held, and that
is the main result:

- **Relay fan-out across processes**: a live query on instance A saw a write
  made through instance B, as a `delta` naming the new row.
- **Cross-tenant precision**: with `cosmo.json#subscription.tenantKey` set to
  `workspace_id`, `subscription-setup` reported all four of its branches (index
  created for `tasks`/`labels`, "primary key already contains" for
  `memberships`, silence for the tables without the column), and the relay then
  proved that the other workspace's insert, update and delete concerned nobody
  here — **4 transactions matched, 1 mark sent, 0 spurious emissions**.
- **The outage path**: the relay killed → the subscriber got exactly the
  documented `relay connection lost … reconnecting` error; a write made while it
  was down arrived on resume (`resumed, since 12/646FA220`), no reset, nothing
  lost.
- **Row locking under contention**: 10 concurrent creates across both instances
  → 10 distinct per-workspace numbers (a `lock: 'update'` on the workspace row
  inside `$transaction`); 6 concurrent claims with `skipLocked` → 6 distinct
  tasks.
- **`ifVersion`**, the read cache (68 hits / 30 misses; a board whose `include`
  reaches an uncached model was never served stale), validators, streaming
  reads, `groupBy`/`aggregate`, and the typed-error → HTTP mapping.

**What it found** — three items, filed as **B46**, **B47**, **B48** in
`plans/backlog.md`. B46 and B47 are the same symptom (cosmo returns nulls its
types deny) down two independent paths: `null & Tag` reduces to `never`, so
every bare-intersection tagger destroys a `Nullable` it wraps and `pull` emits
that order; and `relations.ts:129` hardcodes `nullable: false` for every
`belongsTo`. Between them, an optional relation is mistyped on read and has no
typed spelling for "set it to null" — `UpdatePayload`'s own comment says nulling
the FK column is the disconnect verb, and the types reject it. B48 is the
publication name being configured twice, with a misleading error. **All three
landed 2026-09-17** (see below).

**Decisions taken while building it** (flag in review if disliked):

- The example is **not** wired into CI. It needs a relay process and two app
  instances, which is a different shape from the `example` job, and the repo's
  e2e suite already covers the relay; `drive.ts` is meant to be run by hand when
  the relay or the live path changes.
- Multi-tenancy is documented in `src/tenancy.ts` as two shapes — rooted at the
  tenant row (`workspace.findOne({ include })`, where the join is the scope) and
  rooted at the tenant's rows (`where: scope.task(…)`, needed for paging,
  aggregates and live queries). One generic helper over the tenant models does
  not type: with the model key only in the return position TypeScript has no
  inference site and falls back to the constraint, so the helper is one bound
  function per model.

## A column can be in two unique constraints (backlog B49, 2026-09-17)

`Unique<T, 'label'>` carried one label per column, so a column in two
constraints kept one of them — and `pull` then wrote down groups that are
**false**. Measured on a fixture with `UNIQUE (workspace_id, number)` and
`UNIQUE (workspace_id, slug)`: the old emitter produced
`ticketWorkspaceNumber: ['number']`, a group claiming uniqueness for a column
that has none, which `update({ where: { number } })` would then address rows by.
The tag now takes a **union** of labels.

What the build settled:

- **The limit was a spec decision, and both its premises were false.**
  `specs/unique.md` had "Groups per column — at most one", because overlaps are
  rare and unions "would force every group derivation to distribute". Overlaps
  are not rare: cosmo's own `subscription-setup --tenant-key` creates one on
  every tenant-keyed table that already had a business key. And nothing had to
  be taught to distribute — the probe ran **before** any change and showed
  `Unwrap` strips a union-labelled tag untouched, and `UniqueGroup` already
  flattens, because the mapped type's index access unions the per-key label
  unions and `Exclude` distributes over the result. Read a decision's stated
  reason as a claim to re-measure, not as a settled cost.
- **Two `extends` in the other direction** are the whole type-layer fix. A
  column's labels are a set, so membership is the question:
  `G extends UniqueGroupOf<…>` in `UniqueGroupKeys`, and
  `'' extends UniqueGroupOf<…>` in `SingleUniqueKey`. The old direction
  (`UniqueGroupOf<…> extends G`) silently dropped every multi-label column out
  of every group.
- **The cache was always right.** It records constraints, not tags, so only the
  emitted tag and the extraction were lossy — which is also why the member-set
  reconciliation in `extract.ts` now restores catalog column order instead of
  falling back to property order.
- **Emit order is sorted, `''` first**, so the union does not depend on the
  order the catalog hands constraints over in, and the emitted line stays
  `deno fmt`-stable when the wrapper breaks it across lines.
- **A 23505 names its group again.** `errors.ts` needs every column of a
  violated constraint to resolve before it will name a group; against a
  truncated group it resolved none, so an overlapped constraint reported no
  group at all.
- One degenerate shape changes meaning: `Unique<T, string>` (a wide, non-literal
  label — the e2e entry file's `nickname`, an entry-authored unique the database
  does not have) is now a single-column unique in the type layer. The metadata
  always treated it as one; the two agree now.

## One place to name the publication (backlog B48, 2026-09-17)

`cosmo.json#publication` is what every CLI command reads; `createClient` could
not see that file at all and defaulted to `'cosmo'`. `cosmo generate` now
carries the name into the artifact — optional `publication` on `CosmoMetadata` —
and `createClient` resolves
`subscribe.publication ?? metadata.publication ?? 'cosmo'`.

Two choices worth keeping:

- **The field is absent when unconfigured**, never `'cosmo'`. An artifact must
  not claim a name the project did not choose, and defaulting would have made
  every artifact generated before this one report as drift under
  `generate --check`.
- **It stays out of `sourceHash`.** That digest fingerprints the extracted
  schema, and a publication name is not schema. `--check` still catches a change
  to it, because it diffs the whole rendered module — which is why step 5 of
  `generate` diffs text rather than the hash.

Anything else `cosmo.json` should hand the runtime goes the same way: through
the artifact, undefaulted, outside `sourceHash`.

## Nullability survives tagging (backlog B46 + B47, 2026-09-17)

The one invariant to carry forward: **a tagger never decides whether a column is
nullable.** `null & Tag` is `never`, so a bare intersection deletes a `Nullable`
it wraps, and the order the tags were written in silently decided the answer —
with `pull`'s own house order
(`PKey < Unique < PartitionKey <
FKey < Auto < Nullable < carrier`) landing on
the destroying side.

- `src/types/core.ts` has one private helper,
  `Tagged<Type, TypeTag> = (Type & TypeTag) | Extract<Type, null>` — the shape
  `DeletedAt` always had, generalized. **Any new tagger that intersects a tag
  onto a caller-supplied `Type` goes through it**; the ones that don't
  (`Numeric`, `Enum`, `ScalarList`, `Vector`, the range/PostGIS families) are
  exempt only because their bounds reject a nullable argument outright, and
  `Opaque` because its carrier is a phantom, never an intersection member.
- **Tag detection reads through the union unchanged**, and this is worth knowing
  before touching `KeyOfType`: its `infer T | undefined` fallback binds the
  whole union to a type parameter, and the inner conditional _distributes_ over
  it, so `(T & FKeyTag) | null` still classifies as `FKeyTag`. That fallback
  exists for optional properties; nullable-tagged columns ride it by accident.
  If it is ever simplified away, every `*Key` selector needs the explicit
  `NonNullable` rescue `UniqueKey`/`HiddenKey`/`DeletedAtKey` already spell out.
- **`pull` still emits `Nullable` innermost** — now cosmetic, and the emitted
  file reads better for it (`emit.ts` says so at the tag-order comment).
- **Relation nullability was never the tagger's problem**: `Unwrap` recovers a
  to-one's `Ref` from the tag's phantom parameter, not from the carrier, so
  `BelongsTo<Nullable<X>, …>` kept its null all along. B47 was purely the CLI
  deciding the flag: a `belongsTo` is optional exactly when one of its FK
  columns is nullable (Postgres's default MATCH SIMPLE — one NULL member and
  there is no referenced row), which is what `relations.ts` now derives. The
  `hasOne`/`hasOneThrough` inverses' rule (always nullable) was already right.
- The regression pins are in `tests/type-tests.ts` (reverting `core.ts` alone
  turns 18 red), the pull expectation in `tests/integration/roundtrip_test.ts`,
  and the artifact expectation in `tests/integration/generate_test.ts`
  (`Custom<Nullable<…>>` records `nullable: true`, like `Nullable<Custom<…>>`).
  `tests/models.ts` deliberately carries **both** orders on real models.

## Copy-on-share, by carrier kind (backlog B42, 2026-09-16)

The benchmark suite's first finding, fixed the day it was found. `decodeValue`
copied every flagged carrier with `structuredClone`; `decode.ts#copyShared` now
copies each by its own kind, and the two whole-wrapper clones in
`subscription.ts` (live `aggregate`, live `groupBy`) call it too.

- **The defect was the call, not the walk.** `structuredClone` costs ~2–4 µs per
  call almost regardless of what it is handed, against tens of nanoseconds for
  the copy itself, and this path pays it once per carrier per row. B27 had
  removed a per-rider `structuredClone` of the whole raw row set and replaced it
  with per-carrier ones — fewer bytes copied, **many more calls**, and on
  balance slower: 1.7–2.3× slower than what it replaced, at one carrier a row.
- **A structural copy beat the JSON round trip by ~10×**, so the candidate fix
  the backlog proposed never landed. `JSON.parse(JSON.stringify(v))` is 0.70 µs
  on a flat three-key object where walking it is 0.072 µs; both beat
  `structuredClone`'s 3.9 µs, but only one of them by 54×.
- **`.slice()` on a byte carrier is an aliasing bug on Node and nowhere else.**
  The driver parses `bytea` with `Buffer.from`, and `Buffer.prototype.slice` is
  the deprecated alias of `subarray` — a **view**. Probed rather than assumed:
  `buf.slice()[0]` follows a write to `buf[0]`; `new Uint8Array(buf)` does not.
  Deno hands back a plain `Uint8Array`, where `.slice()` copies, so the bug
  would have passed every Deno run and shown up only under `pnpm test`.
- **Dispatch on the value, not on a compile-time family.** A per-family copier
  carried on the `PropPlan` measured 1.23× faster (0.416 µs against 0.512 µs for
  three carriers), which was not worth a plan-shape change and a second
  enumeration to keep in step with `objectCarried` — and a value that disagrees
  with its family (a `Date` under a `json` family, say) would be structurally
  copied into `{}` by the compile-time version, where dispatch just copies it.
- **The carrier set is closed, and was checked.** The driver's type table parses
  exactly four OID families into objects — json (`JSON.parse`), date
  (`new
  Date`), bytea (`Buffer.from`) and boolean — so interval, decimal,
  time, uuid and enum arrive as strings and are shared as they are. That matches
  `compile.ts#objectCarried` with nothing missing, so no latent aliasing hides
  behind the flag.
- **What it moved, measured:** 5–45× per carrier; the `share` group flips from
  1.4–2.3× _slower_ than clone-then-decode to **1.7–2.6× faster**;
  `specs/read-cache.md`'s "cheaper half to keep" argument is now a measurement,
  and `specs/subscription-index.md` step 3 records the copier.
- **Found on the way** (`plans/backlog.md` **B45**): decode got cheap enough
  that emit suppression's hash no longer obviously pays. Hashing a 50-row
  wrapper is 825 µs against 217 µs to decode it once — break-even near four
  members, on decode alone. Filed rather than chased: a suppressed emit skips
  the finish, the projection and the emit too, and none of that is measured yet.

## The benchmark suite (`bench/`, 2026-09-16)

The gap `plans/backlog.md` had been naming at its own end: every performance
claim in the specs was an argument. `bench/` makes them numbers —
`deno task bench` (timing, `deno bench` over `bench/*_bench.ts`) and
`deno task bench:sizes` (a byte report printed as markdown, `--expose-gc` for
the heap figures). `bench/README.md` maps every group to the spec sentence it
answers; the findings are `plans/backlog.md` "Measured" (B42–B45, all closed
2026-09-16 — the section has no open items left).

Deno-only, like `tests/coverage_gate.ts`: `deno bench` has no Node or Bun
equivalent. **Nothing gates CI** — a benchmark that fails a build is a flaky
test on a shared runner, and the cross-engine regression check already exists as
the ratio bar in `tests/unit/cache_test.ts`.

What the build settled:

- **The fixture is the unit suite's.** `bench/util.ts` re-exports
  `tests/unit/util.ts`'s metadata, schema and context factory, so a number here
  and a SQL pin there describe the same schema. The alternative — a fixture of
  its own — would have drifted the first time either moved.
- **The corpus verifies itself, because the compiler cannot.** The compiler
  takes untyped queries, so a corpus entry the _type layer_ rejects does not
  throw; it compiles to something smaller. Found the hard way: `select` beside
  `include` is never-blocked by `SelectOmitInclude`, and reaching the runtime
  past the types keeps the `select` and **drops the whole include subtree** — a
  three-level query benchmarked as a two-column one, 19 µs where the real shape
  costs 287 µs, and it looked like a plausible result. `take` in the offset form
  is the same trap one level down (cursor-only; `never`-blocked, silently
  ignored, no `limit` in the SQL). So every entry declares the number of lateral
  joins it must compile to, and `verifyCorpus()` checks every one of them at
  import.
- **`payloadHash` is exported** from `subscription.ts` for the `suppress` group.
  A pure helper, not re-exported by `mod.ts`, so no public surface moved.
- **Measure the alternative that existed, not a plausible one.** The `share`
  group's first draft compared copy-on-share against cloning the _decoded_
  result — which no version of the code ever did — and produced a confident
  wrong answer. What B27 removed was a `structuredClone` of the **raw** rows,
  per rider, before any finish; each rider still decoded. Corrected, the
  comparison is the one in B42, and it goes the other way from the spec's claim.
- **Both arms must do the same work.** The `dedup` group needed three drafts:
  the first gave one arm a query the transaction never touched (it won by
  matching nothing); the second gave both arms registrations that dedup (`a % 5`
  over 100 instances is five distinct registrations, not a hundred), so neither
  arm had the property under test. What it compares now is one registration
  against N differing only in a projected column — identical matching, different
  trie occupancy.
- **Heap needs `--expose-gc`, a module-scope sink and two collections.** A local
  array is dead after its last read and V8 duly frees it mid-measurement; one
  `gc()` is a scavenge, not a full collection; and a shape under ~32 MB of
  copies sits beneath the collector's noise floor (the first draft reported
  _negative_ bytes for the smallest entry). The column reports itself
  unavailable rather than printing noise when the flag is absent.
- **Read `p75`, not the mean.** The allocating groups (compile, decode) take a
  GC pause in some iteration every run, which drags the average far past the
  typical case — `bare` reports a 30 ms maximum against an 11 µs p75. The
  allocation-free groups are tight enough either way.

## What the benchmarks decided (2026-09-16, B42–B45)

The suite existed for a day before it overturned three things. All four items
are closed; `plans/backlog.md` carries the numbers, and each spec carries the
decision. What is worth keeping here is the shape of the mistakes, because they
are the kind a benchmark invites:

- **B42 — a fix measured against the wrong baseline** (landed the day it was
  filed). Copy-on-share called `structuredClone` per flagged carrier per row,
  and the fixed overhead of that call dwarfed the copy: the "cheaper" path was
  1.7–2.3× slower than the whole-row clone it replaced. `copyShared` now copies
  each carrier by its kind, 5–45× cheaper per carrier.
- **B44 — a proxy that held only for the corpus it was measured on.** The item
  proposed bounding the read cache on estimated bytes via "retained heap ≈
  1.3–1.6× the entry's JSON size". True for text; across carriers JSON is 0.01×
  a `bytea`'s real cost and 4.8× a `bigint`'s, and `JSON.stringify` **throws**
  on a `bigint`, so a sampled serialization would have crashed the admission
  path on the first `int8` column. `estimateBytes` prices by kind instead, and
  the bench now holds it against measured heap (JS heap **plus external**, which
  the original column could not see) shape by shape: 0.88–1.10×.
- **B43 — the candidate that lost to a general compressor, and the one that
  won.** The shared registration dictionary gets 59.7% where plain `deflate-raw`
  gets 98.1%, and 1.2% on the case the bytes had actually moved to. Dropped. The
  membership **delta** shipped instead: 150 bytes against 11,428, and it needs
  no transport compression to exist — `ws` has `perMessageDeflate`, Deno's
  `upgradeWebSocket` has no equivalent. Its `base` is a **content hash, not an
  epoch**, because the two sides number a reconnect's registrations differently
  by design: `hello` carries them all and the relay applies them at epoch 1
  while the app's counter keeps climbing.
- **B45 — a benchmark measuring one side of its own comparison.** "The hash only
  pays from four members up" compared the raw hash against the _decode_. A
  member that is not suppressed also hashes its own payload in `emitData`, so
  the raw hash replaces both: 1.33× at one member, 10.7× at eight. The claim
  never moved. The candidate fix landed anyway on separate evidence —
  `hashCanonical` folds the walk in place rather than building the
  serialization, 1.25–1.36×.

The pattern across all four: **the benchmark is only as good as the arm it is
compared against**, and three of the four wrong answers were an arm that did
less work than the real path (a clone that never existed, a corpus with no
carriers, a decode without the emit hash). The `bench/` notes above say the same
thing about the `share` and `dedup` groups' own drafts.

Corroboration worth keeping: M9 recorded "compile ≈ 260 µs, hit ≈ 12 µs" for a
three-level `findMany` on this machine. The suite's `cache` group, over a query
compiled independently a fortnight later, measures 274–287 µs against 7.8 µs —
the same figures, and a 37× ratio against the 10% bar `cache_test.ts` enforces.

## Relay membership (specs/relay-membership.md, 2026-09-16)

`relay-matching.md`'s own follow-up, and the last thing a matching client
matched for itself: the **parent-key sets** of `subscription-membership.md` now
travel to the relay, so the busy half of a list-with-include stops sending rows
too. Registrations carry them in **`eqDyn`**, apart from the static `eq`; the
relay registers the full set _and_ the floor (the entry minus `eqDyn`); a change
that matches the floor alone produces an **exposure mark** (`"x": true`), which
the app applies only while that subscription's key set is in flight.

What the build settled, beyond the spec's design:

- **The window is app-side, and that is the point.** The alternative — the app
  telling the relay it is exposed — cannot start the window before the statement
  is issued unless the app _waits_ for the acknowledgement, which puts a relay
  round trip in front of every refresh. Exposure marks cost bytes instead; the
  spec's non-goal records the trade.
- **Acknowledgements had to move onto the transaction chain.** The client
  applies frames through a promise chain but handled `registered` (and `ready`'s
  bulk acknowledgement) synchronously off the socket. With the window closing on
  that acknowledgement, a `registered` overtaking a queued `marks` frame would
  close it over exactly the marks it exists for. One line each, and the
  invariant the whole feature rests on.
- **The window is two conditions, not one**: a refresh in flight that has not
  resynced, **or** a registration swap the relay has not acknowledged. The
  engine keeps an `exposedIds` set maintained from both, which the routed-set
  union and the exposure-mark filter both read — and a set lookup also removes
  the "was this subscription destroyed mid-flight" branch a map lookup needed.
- **No re-publish when the capability changes.** A reconnect that lands on a
  relay with a different answer corrects itself at the next swap: an older relay
  floors the `eqDyn` it does not know (sound, less precise), a newer one
  forwards the rows a rows-mode entry asks for (precise, no saving). Re-issuing
  every registration on the spot would have been a loop nothing could reach in a
  test.
- **The floor entry dedups with a second app's static registration.** Dropping
  `eqDyn` _and_ the metas no other field names reproduces, byte for byte, the
  entry an app with no membership on that table would have sent — pinned in the
  unit suite both ways.
- **Two e2e facts the suite found.** The old "dynamic membership" step in
  `relay_match_test.ts` never had any: `where: { id }` on the root pins the join
  key, so M6 propagates a **static** conjunct and the membership resync skips
  the column — the test proved the static path. A prefix match on the root is
  what leaves the parent set to the result. And membership narrows an _update_
  only under a complete old image, so the race step sets `REPLICA IDENTITY FULL`
  on `places`, as `membership_test.ts` does for its whole run.

Files: `eqDyn` + `floorEntry` in `src/client/registration.ts`, the second
`Registered` and its `exposers` in `src/relay/match.ts`, the `membership`
negotiation in `src/relay/mod.ts`, the capability and the chained
acknowledgements in `src/client/relay.ts`, `TransportSink.negotiated` in
`src/client/transport.ts`, the dynamic conjuncts and the exposure set in
`src/client/live.ts`, `RegChange.dyn` in `src/client/subscription.ts`. Tests:
`tests/unit/registration_test.ts`, `tests/unit/relay_match_test.ts`,
`tests/unit/relay_client_test.ts`, and in
`tests/integration/relay_match_test.ts` the narrowing (with the relay's own
counters proving the keys are upstream) and the race — a child write committed
during a slow statement, which only an exposure mark can route.

## Relay operator endpoints (2026-09-16)

The three items `relay.md` and `relay-ha.md` left in their future work, none of
which touches an invalidation path:

- **`POST /v1/step-down`** (`relay-ha.md` "Step-down") runs the fence's own
  teardown and then holds the slot off for `stepDownHoldMs` (default 10 s) so
  the standby's poll is the one that takes it; afterwards the process polls like
  any standby, so stepping down a lone relay takes its own slot back. Refused
  409 without `--ha` (no acquisition loop to come back through) and on a standby
  (naming the pid it last saw). The e2e hands leadership over **and back** with
  `resets === 0` on a connected client.
- **`POST /v1/clients/<id>/disconnect`** puts `Relay.disconnect` behind the
  listener: the app reconnects and resumes from the replay buffer, so a kick
  costs a handshake and invalidates nothing.
- **Prometheus on `/metrics`**, behind an `Accept` naming a text format
  (`src/relay/prometheus.ts`, pure). A wildcard accept keeps the JSON. LSNs and
  per-connection rows stay JSON-only — a 64-bit position is not a float, and
  connection ids would churn a scraper's cardinality; `replay_span_bytes` and
  `client_backlog_bytes_max` carry what a scrape can act on.

Route dispatch now decides the method per path (405 names the verb that path
takes); `HttpRequest` carries `Accept` and `Route` an optional content type
through both listener adapters.

## Relay HA (specs/relay-ha.md, 2026-09-15)

`cosmo relay --ha`: two relay processes take turns on one slot, and a relay-mode
client takes a list of URLs. Not a backlog item — the backlog was empty; it is
`relay.md`'s own future work, chosen over a persistent replay buffer, which the
same pass **closed** rather than deferred.

Why the buffer is closed (the argument the whole design rests on): the relay
acks the slot on fan-out, so `confirmed_flush_lsn` never runs ahead of what
every connected app has received. Everything an app has not seen is therefore
WAL the slot still retains, the next leader resumes exactly there, and the
start-up grace — when every table is decoded whoever is watching — makes that
gap complete for every table before it is replayed. Nothing has to cross between
processes: no shared volume, no file, no mirror. A file would rescue only apps
that were **already behind** at the failover.

The decisions taken in the interview, all recorded in the spec's table: a cold
slot-race standby (Postgres allows one walsender per slot, so that is the lock
and split brain is impossible); clients take a URL list **and** the standby
refuses upgrades, so a pair works with or without a load balancer; a `stalled`
frame then a fence, on either `55006` or a stall timeout; a symmetric `--ha`
flag rather than a new default; a separate, longer takeover grace; a round per
attempt with no favourite URL.

Probed before the design was fixed (`fork` 3.8.2, the PostGIS container):

- A held slot **rejects the initial `subscribe`** with `55006` in ~13 ms — the
  fork's backoff loop only runs after an established stream drops.
- A second `subscribe` **on the same instance** returns the memoized rejection
  in 0 ms without contacting the server, so acquisition needs a **fresh
  `postgres()` per attempt** — a standby that reused its instance could never
  promote.
- `active_pid` cleared **51 ms** after SIGKILL, and the successor resumed at
  exactly the dead leader's position. `wal_sender_timeout` (60 s by default) is
  the real failover bound when a host vanishes without closing TCP.
- `sql.end()` sets the fork's `ended` flag and stops its reconnect loop — which
  is why a demotion ends the instance: otherwise the fork would re-acquire the
  slot behind the new leader and stream into stale in-memory state.

Two hangs the build found, both real outside the tests:

- **A poll must be cancellable.** A connection that is _accepted and then
  dropped_ (a partition, not a refusal) leaves the driver queueing the query and
  retrying forever — `connect_timeout` never fires, so a standby waits in
  silence and blocks its own shutdown. Each poll is now a cancellable query,
  abandoned after `max(2000, acquireIntervalMs × 3)`; `cancel()` ends it with
  57014. Ending the pool instead — the first fix tried — raises an unhandled
  rejection from inside the driver's connect retry, which is fatal on Node. The
  same asymmetry decides the fence: against a _refused_ database the fork
  reports every reconnect and the `55006` arrives within a second, while in a
  partition it reports nothing at all and the stall timeout is the only signal
  there is. The e2e drives both shapes through one TCP proxy (`cut` for the
  black hole, `refuse` for the closed port).
- **The client's backoff overflowed.** `50 << attempt` goes negative at attempt
  26 (~25 s of outage), so `Math.min(1000, …)` returned a negative delay and the
  reconnect became a hot loop. The shift is now bounded. Found by a
  `TimeoutNegativeWarning` in the e2e log, not by a test.

What the build settled beyond the design (all _built_ paragraphs in the spec):

- **A `streaming` frame had to join `stalled`.** Without it an app's outage
  never closes when the relay's own stream simply comes back, and an open outage
  means its read cache never admits again.
- **The `stalled` frame fixes a v0.4 bug in both modes**: a relay whose stream
  was down told nobody, so a client kept admitting read-cache entries no mark
  could evict and served them for a full TTL. That is why it is not gated behind
  `--ha`.
- **The role flips when the stream is up, not when the attempt begins** — an e2e
  caught a process reporting itself leader while another still held the slot.
- **Shutdown waits for an acquisition in flight**; a `subscribe` that resolved
  after `close()` held the slot for a process that was already gone (found the
  same way).
- **The listener now binds before the slot in both modes**, so a bind failure
  precedes any subscription and the held-slot error closes the listener.
- The client cannot see a refused upgrade's 503 through the `WebSocket` API, so
  the setup error names every URL tried and asks the third question — does the
  list include the leader's address — instead of claiming to detect a standby.

Files: `src/cli/relay.ts` (the `Supervisor` role machine: acquisition loop,
promotion, the fence, ordered shutdown), `src/relay/mod.ts` (`role`, `demote()`,
standby routes, the stall/streaming frames, the new counters),
`src/client/wire.ts` (`StalledFrame`, `StreamingFrame`), `src/client/relay.ts`
(URL round-robin, stall latch, `url`/`failovers`/`stalls`),
`src/client/transport.ts` + `src/client/live.ts` (the sink's `message` override,
and the outage closing on `reset`), `src/cli/config.ts` + `src/cli/main.ts`
(`ha`, `acquireIntervalMs`, `graceMs`, `takeoverGraceMs`, `stallTimeoutMs`),
`src/types/client.ts`. Tests: `tests/unit/relay_test.ts` (standby routes,
demote/promote hygiene), `tests/unit/relay_client_test.ts` (the stall latch, the
URL round, the one setup error), `tests/integration/relay_ha_test.ts` (a real
pair: the handover with `resets === 0`, both fences behind a TCP proxy the test
cuts and resumes). Guide: `docs/relay.md` "Running a pair (failover)".

E2e lesson: the partition cases are only deterministic with the leader's
Postgres connection behind a **proxy the test controls** — cutting it takes the
stream and the acquisition polls away without touching the standby, and resuming
it lets the old leader's own reconnect discover `55006`. Two other traps: a live
query always answers before the transport connects (wait for
`$metrics().live.relay.url`, not for the first `data`), and `deno fmt` between
edits silently un-matches later anchors — format last.

## The read cache (backlog B30, 2026-09-14)

`specs/read-cache.md`, built. `cache: { reads: { ttl, models } }` holds a
non-live read's **raw driver rows** per client; the footprint the compiler
already records is registered in the same tries a subscription uses, and a mark
that reaches it evicts the entry there and then. B30 had been parked since
2026-09-12 on product decisions, not on code — those are in the spec's table and
`plans/backlog.md`.

What the build settled, beyond the spec's design:

- **A cached read runs exactly the statement an uncached one runs.** Probed
  before building anything: asking the compiler for a footprint
  (`ctx.footprint = new Map()`) changes no SQL — identical text and parameters
  for `findMany`, `findOne`, `count`, and for an include that brings a second
  table into the footprint. That is what made it possible to drop the snapshot
  column a live refresh carries, and with it any divergence between a cached
  read and `toSQL()`.
- **Admission is an ordering argument, not a snapshot test.** The registration
  goes in **before** the statement dispatches, so every commit after the read's
  snapshot either lands as a mark while it runs (refused) or evicts the entry
  after it is admitted. The spec's "unless the snapshot saw that transaction"
  escape is an admission-rate optimization and is not built.
- **Cacheable reads go to the primary.** A standby can be behind a commit the
  engine has already marked, and the barrier `read-replicas.md` gives a live
  refresh is keyed to the LSN of the mark it answers — an admission has no mark
  to key on. These reads reach the database once per invalidation, so the
  primary carries them cheaply.
- **"Requires a transport" could not be a config error**, because `subscribe` is
  optional and defaulted: there is no config shape that means "no transport".
  Configuring `cache.reads` instead opens the stream with the client
  (`LiveEngine.warm`), and a stream that cannot be established empties the
  store, warns once, and leaves every read uncached.
- **The engine's registration interface was narrowed**, the cleaner of the two
  options the spec offered: `LiveQuery` now extends `Registration` (`id` +
  `tables`), which is all the trie, the watch set and a relay registration need
  — so a cache entry has no `refresh()` that never runs. `markStale` checks
  cache registrations first and evicts synchronously; a throttle window would
  serve stale rows for its length.
- **A hit decodes with `copy: true`** — B27's flag for riders on a shared
  refresh, which is exactly a cache hit's shape (many readers, one raw result).
  Every caller gets its own mutable rows and resolvers run per hit, so a
  resolver reading request-scoped state behaves as it always did.

E2e lesson: the gate is an **admission**, not a `data` event — the store admits
nothing until the stream is live, so the suite reads in a loop until
`$metrics().readCache.admitted` moves. And the cache opens the stream with the
client, so a suite passing its own `Sql` must end that pool in teardown or the
scratch database cannot be dropped.

Files: `src/client/read-cache.ts` (the store), `literalKey` in
`src/client/cache.ts`, `cached()` + `shapeRows()` in
`src/client/model-client.ts`, `registerCache` / `deregisterCache` / `admits` /
`warm` in `src/client/live.ts`, intake and `$cache` in `src/client/mod.ts`,
`readCache` in `src/client/metrics.ts` and `src/types/client.ts`. Tests:
`tests/unit/read_cache_test.ts`, `tests/integration/read_cache_test.ts`. Guide:
`docs/read-cache.md`.

## Relay matching (backlog B22 step 3, 2026-09-14)

`specs/relay-matching.md`, built. A relay-mode client that passes
`subscribe.relay.matching` registers its footprints; the relay runs one trie per
table for the whole database and sends `marks` frames — subscription ids, count
neutrality, keyed rows — instead of row images. Opt-in and negotiated in
`hello`, so a shipped relay's invalidation path does not change under anyone on
upgrade.

What the build settled, beyond the spec's design:

- **The relay runs the client's own matcher.** `src/relay/match.ts` imports
  `TableTrie` and `matchChange` from `src/client/` unchanged — the two sides
  cannot disagree about a verdict because there is only one implementation. The
  registry around them is the new code: dedup by content hash, the per-table
  metas merged out of registrations, the abort-marker discipline, per-connection
  assembly.
- **Canonicalization parity is by construction, and probed.** The relay
  canonicalizes with `parseValue(parsers, oid, text)` + `normalizeEq` — the
  app's two functions, on the driver's own parser table, which the CLI hands the
  relay from its `postgres()` instance. The probe (`subscribe_raw` against a
  scratch database) is what settled it: bigint/numeric/text/uuid/enum arrive as
  text the driver leaves alone; `bool` arrives as `t`/`f`; and the timestamp
  pair agrees **only** through the driver's parser — `new Date` reads a naive
  `timestamp` as local time where the driver reads UTC. Hence: parse, never
  re-implement.
- **Columns the registration never described get a string-family meta.** The
  effective `TableInfo` per relation shape is the registrations' metas plus a
  synthesized `string` meta for every other column, so `valueChanged` compares
  those two images by canonical text: equal text is provably the same value, and
  an object carrier (`normalizeEq` returns undefined for those) counts as
  changed. That keeps level-2 narrowing without shipping a meta per column.
- **The one parity hazard is refused per connection, not per column.** A
  caller-supplied `Sql` with custom `types` installs real driver parsers, and an
  app cannot map its columns to those OIDs (metadata records a `pgType` name).
  So `hello` carries `overrides` (from `sql.options.types`) and any entry is
  answered `matching: false` — full precision in `tx` mode, one warning. A
  cosmo-built instance declares none (probed: `types` is `{}` there).
- **Rows mode is decided dynamically, not guessed at.** A table registers in
  marks mode until a membership resync puts conjuncts on it, then swaps to rows
  mode at the next epoch (and back when they go). Both directions are safe in
  flight — the registration the relay still holds can only over-invalidate — so
  the swap needs no acknowledgement, only the initial registration does.
- **Replay stays `tx` frames.** The buffer holds transactions, not
  per-connection verdicts; a resumed reconnect replays them and the app matches
  them with its own registrations, which is both simpler and more precise than
  re-matching old transactions against today's registrations.

E2e lessons worth keeping. **Wait for the transport, not for the first `data`**
— the relay-mode twin of gating on a streaming walsender: a live query's initial
read is unconditional, so a write issued between that read and the client's
`ready` commits before the relay knows the connection exists and is never
delivered. The suite waits on `$metrics().live.relay.positionLsn !== null`
before its first write; the single-file run hid this and the full gate (which
runs the file earlier, under coverage) exposed it. Also: the resume-after-kick
step is only deterministic while the table stays in the relay's decode union — a
subscription destroyed between steps takes its table out (after `lingerMs`), and
the table rejoins at the current decoded position, so the reconnect correctly
resets. The suite now keeps one long-lived subscription on the table for the
run. Also: a fixture client needs `custom` resolvers or `createClient` refuses
the artifact, and a durable relay slot must be dropped in the test's own
teardown or the next run cannot drop the database.

Files: `src/client/registration.ts` (the codec, eligibility, dedup key),
`src/relay/match.ts` (the registry), frames in `src/client/wire.ts`,
negotiation + `register`/`deregister` in `src/client/relay.ts`, the publish and
gate in `src/client/live.ts`, `parsers` through `src/cli/relay.ts`. Tests:
`tests/unit/registration_test.ts`, `tests/unit/relay_match_test.ts`,
`tests/integration/relay_match_test.ts`.

## The relay (backlog B22 step 2, 2026-09-14)

`cosmo relay` and the relay-mode client, as `specs/relay.md` designed them, with
the deviations the build forced recorded there as _built_ paragraphs. Landed on
driver fork **3.8.2**, which added two things the design had not asked for:
`TransactionInfo.end` (the commit record's end LSN) and
`SubscriptionHandle.position` (what the stream confirms on its next status
update). Both exist because of what the e2e suite found:

- **The resume key must be what the slot confirms.** The first build keyed
  frames by `info.lsn` (the commit LSN). After a relay restart the slot resumed
  at its `confirmed_flush_lsn` — the commit record's _end_ LSN, always past the
  commit LSN — so every reconnecting app was behind the buffer's base and reset.
  Frames now carry `info.end`; a client's `since` is exactly a point the slot
  resumes from.
- **Keepalives move the confirmed position without a transaction.** The fork
  confirms the server's `walEnd` on an idle stream, so a quiet hour puts the
  slot far past the last frame anyone received — and a restart would reset
  everyone again. The relay reads `handle.position` on the watermark cadence
  (`Relay.advance`) and sends it as `position` frames; on shutdown it sends the
  final confirm position to every connection before closing, so an orderly
  restart resumes every app. A crash within one watermark interval of a
  keepalive advance still resets — documented.
- **Two positions, not one.** `head` (stream position: last consumed transaction
  or the confirm position) and `decoded` (the last _consumed_ transaction's end
  LSN). A table joining the decode union is complete from `decoded`, not `head`
  — a keepalive-only head moved nothing.
- **After a restart nobody watches anything yet.** A durable slot's retained
  transactions stream in immediately, while the apps take their reconnect
  backoff (≤ 1 s) to come back and say what they watch; with the union empty
  every one of them was skipped and every app reset — correctly, by the rule,
  and uselessly. The start-up **grace** (`graceMs`, default 2 s) decodes and
  buffers every table, so a table joining during it is complete from the start.
- **A table nobody watches lingers** (`lingerMs`, default 30 s) in the decode
  union, so a connection kicked for backlog or blipped off the network resumes
  instead of resetting when it is the only watcher of its tables.
- **A `since` ahead of the head is a resume**, not the defensive reset the
  design proposed: it is the relay-died-between-fan-out-and-ack case, and the
  slot re-delivers exactly the difference (the app dedups by snapshot).
- **The token rides a subprotocol entry.** Deno's `WebSocket` cannot set
  headers; `cosmo-relay-token.<base64url>` beside `cosmo-relay.1` works on every
  client. HTTP endpoints take `Authorization: Bearer`.
- **Streamed transactions and a widening union.** A table joining while a
  streamed (in-progress) transaction is open may have had its earlier changes
  skipped; the frame gains an `m` ("may be missing") change for it, which the
  client turns into a truncate-shaped mark.

Other facts worth keeping: `users` in the fixture carries a `USING INDEX`
identity, so an update's old image hides `id` and any update is doubtful for an
`id` predicate — the parity step pins routing on `labels` (primary-key
identity); `findMany`'s `data` payload is `{ data: rows, … }`; `Deno.serve`'s
`onListen` fires synchronously inside the call (read the address from its
argument, not from the not-yet-assigned server); the Node listener is
`node:http` + `ws` (a new dependency, Node only — Deno never loads it); the CLI
command is pinned end to end by sending the test process `SIGTERM` (works under
both runners' harnesses). Files: `src/relay/mod.ts`, `src/client/wire.ts`,
`src/client/transport.ts` (the `Transport` seam; `DirectTransport` is the old
in-engine code), `src/client/relay.ts`, `src/runtime/serve.ts`,
`src/cli/relay.ts`; tests `tests/integration/relay_test.ts`,
`tests/unit/wire_test.ts`, `tests/unit/relay_test.ts`; the gate now covers
`src/relay/`.

## Keyed refresh (backlog B28, 2026-09-13)

`specs/subscriptions.md` "Keyed refresh". A refresh whose every mark is an
update to a root-table row the last result held — delivered with a complete old
image, and touching no column that decides which rows the page holds or where
they sit — re-reads exactly those rows and splices them into the rows it kept,
instead of re-running the whole statement. Eligibility is a conjunction of six
facts and any doubt falls back; the statement is the query's own compiled shape
with the page bounds and ordering dropped and the `where` ANDed against the
keys, so the projection, the include laterals and the decode plan are identical
and the rows splice in place. What follows is the ordinary finish — decode,
resolvers, membership resync, emit suppression, delta — over the spliced rows,
which is why includes need no special handling.

The footprint gained a **placement** region to make this decidable.
`Ctx.neutral` is now `undefined | 'order' | true`: the predicates decide which
rows exist _and_ where they sit, the ORDER BY cannot change the count but does
decide which rows a page holds, and the projection/includes/aggregate arguments
touch neither. `FootprintEntry` carries `place`/`placed` beside
`count`/`counted`, and `TableReg` carries `place` plus `rootPk` — the latter set
only on the root table's registration, only while that table plays exactly one
role, and only for a surface that can splice (`findOne` and the offset list; the
cursor window's edges are decided by rows a splice never sees).

Two deliberate refusals, both in the decisions table. A keyed refresh **never
observes its snapshot**: it read some rows, so that snapshot proves nothing
about the rest, and letting it retire another transaction's mark would be silent
staleness. And it **never shares**: the keys, the retained rows and the splice
are one member's, so it takes no riders and records no in-flight statement.

The retained rows are the one place the live machinery holds rows — a member's
own, for its own next refresh, read by no matching decision and no other
subscription, bounded by `subscribe.keyedRefreshCap` (default 1000 rows, `0`
disables). The non-goal in the spec was reworded to own that precisely.

Building it also turned up a **pre-existing bug in count reuse**, which the
fallback e2e step exposed: `observe` retired every mark whose transaction the
statement's snapshot saw, but a count-reusing statement never recomputed the
total — so a delete committing between such a refresh's start and its snapshot
left the count one too high until the next count-moving change happened along.
`Marks.prune` now takes `neutralOnly`, and a count-reusing refresh retires only
the count-neutral marks it saw. Independent of B28, and now pinned in
`snapshot_test`.

Found by building it, and worth remembering: a **self-write is not enough on its
own**. It ships whole row images and names its row on any table, but replication
delivers the same transaction moments later and a refresh answers every mark
pending when it starts — so on a table without a complete identity the
replicated copy names no row and forces the full statement. The path is in
practice a `REPLICA IDENTITY FULL` feature; the first draft of the spec claimed
otherwise and the e2e disproved it. Second lesson from the same suite: assert on
the last statement _for a given table_, never on the last statement — the stream
barrier's own counter refreshes interleave with everything.

## Delta emissions (backlog B29, 2026-09-13)

`specs/subscriptions.md` "Delta emissions". The two row surfaces — offset and
cursor `findMany` — emit a `delta` right after every `data`, carrying
`{ added, changed, removed }` with the `data` event's settled flag: whole rows
for the first two buckets, primary keys alone for the third. `data` is unchanged
and still the contract; the delta describes a move between two payloads cosmo
already produced, which is why it imports none of IVM's problems.

Three decisions made the feature cheap enough to ship on by default. It is
**opt-in by listener**: `wantsDelta` is false until something calls
`on('delta')`, so a subscription nobody asked pays one boolean per emit, and a
listener that detaches drops the baseline with it (its first delta then lists
every row as `added` — documented, and pinned). What it **retains is not rows**:
one primary key and one payload hash per row of the last reported emission,
which is what makes `changed` decidable without the previous rows and what keeps
the "index holds no rows" non-goal true. And the **key never depends on the
projection**: `compileLiveList` now calls the cursor surface's existing
`injectPk`, so the key rides as a plan internal and is stripped after resolvers
— `select: { name: true }` still yields keyed `removed` entries while the
emitted rows carry only `name`.

Type layer: `Delta` / `DeltaEvents` in `results.ts`, and `PrimaryKeyWhere` in
`inputs.ts` (the primary-key branch of `UniqueWhere`, which `UniqueWhere` now
reuses). `Subscription` gained a third parameter for extra events; the two row
surfaces pass `DeltaEvents<Row, PrimaryKeyWhere<Model>>`, which is an empty
object for a model with no primary key, so the event disappears exactly where
the runtime has no key. Probed, not assumed: with the delta event in the map,
`SubscriptionData` became an **excessively deep instantiation** on the cursor
branch (inferring through `CursorPaginatedResult<any, any, infer R>` while the
key rode the `Model` slot). Two fixes together: the cursor surface takes the key
as its own fourth parameter, and each `SubscriptionData` branch is guarded on a
member only that surface has (`jump`, `startCursor`) before anything is
inferred.

Suppression composes as it should: an unchanged payload emits neither `data` nor
`delta` and moves no baseline, while explicit asks (`reload`, `patch`,
navigation) always emit — so a page move reads as the old page `removed` and the
new page `added`, which is the splice a consumer applies. A row whose payload
has no canonical form (an app resolver returned a function) is reported
`changed` every time, the same doubt-favouring stance emit suppression takes.
`tests/integration/delta_test.ts` drives all of it against the stream.

## `groupBy` offset pagination (backlog B41, closed 2026-09-13, no code)

The second gap assessment listed `page` / `pageSize` on `groupBy` as the one
Prisma `groupBy` knob missing. It was not: `GroupByQuery` keeps both through
`AggregateFields` (the `Omit` drops only `orderBy`, re-added as
`OrderByGroupBy`), `specs/aggregates.md` says so in its non-goals, the plain
compiler appends `pageLimits` after `having` and the live form threads
`pageLimit` into `liveListStatement` (the reactive `PaginatedResult` over
groups), and the pins were already there — `agg_test` "page requires pageSize",
`live_compile_test`'s grouped page, `read_test` "grouped paging", `live_test`'s
live `groupBy` page, and the type suite's "pagination over groups stays legal"
block. The entry's "orderBy required to paginate" rule does not exist on the
offset form of `findMany` either — only cursor mode requires an order — so
nothing was added there. The only change is `docs/from-prisma.md`, whose
pagination section now shows the `groupBy` page form. Lesson for the next
assessment: check the type by probe, not by reading the declaration — the `Omit`
line hid the inherited knobs.

## The typing and testing guides (backlog B39, 2026-09-12)

`docs/typing.md` and `docs/testing.md`, indexed in `docs/README.md`, every block
checked by `deno task check:docs` against `examples/blog` like the other guides.
The typing guide exists mostly for one fact the probes made unmissable:
`client.post` is typed against `ClientModel<Models, 'post'>`, the entry
interface with every relation re-pointed at the registered model, so a
`Where<Post>`, `OrderBy<Post>` or `CreatePayload<Post>` built off the bare entry
interface is **rejected** by the client (relation filters and nested writes
point at `AuthorsBase`, which lacks the entry model's `Custom` column), and
`Result<Post, …, { Author: true }>` shows the related author's `Hidden` password
hash that the real row does not carry. The guide names the aliases once
(`type PostModel = ClientModel<Models, 'post'>`) and pins both the accepted and
the rejected direction with `@ts-expect-error`. Also pinned:
`BaseClient<Models, Lang>` accepts the client, `$primary`, the callback's
transaction client and the manual `TransactionClient`, which is what makes the
testing guide's transaction-per-test pattern typecheck against real code.

The testing guide's snippets are a complete `node:test` file, and they were run
as one: the blocks concatenated into `examples/blog/src/` with the package
linked to the checkout, `TEST_ADMIN_URL` at the PostGIS container —
`cosmo migrate --no-pull` applied the blog's four files to the scratch database,
the seed module's `run` seeded it in-process, and the four tests passed (the
savepoint around an expected `UniqueViolationError` leaves the transaction
usable; `toSQL()` on a client with an unreachable URL renders without
connecting, `$1` being the i18n lateral's language). Closing the count-filter
gap it surfaced: `where.ts`'s count subquery joins the translation lateral only
when the inner `where` names a translated column, and no test did — the coverage
gate had that arm at zero hits (so B38 did not in fact close at 100 %);
`count_filter_test` now pins it in `en` and `bn`.

## Database comments as JSDoc (backlog B40, 2026-09-12)

`specs/cli.md` "pull" step 4. `introspect.ts` already read `obj_description` /
`col_description` (now the two-argument forms, `'pg_class'` / `'pg_type'`, the
one Postgres documents as non-deprecated); `emit.ts#renderDoc` turns the text
into a JSDoc block — one line as `/** … */`, several as a starred block with
inner blank lines kept as `*`, edges trimmed, `*/` broken as `*\/` — above the
base interface, each property and each enum alias. Every shape was probed
against `deno fmt` before the renderer was written, and the split-mode e2e still
runs `fmt --check` + `deno check` over the emitted files, so the escape is
proven, not assumed. Comments stay out of the introspection cache, so
`generate`'s artifact and `sourceHash` never see them (a pin in `pull_test`
checks the cache, one in `classes_test` the artifact).

`--classes` gets the same hover: `extract.ts` returns a `docs` side channel
beside `models` / `enums` — per model, `symbol.getDocumentationComment()` on
each property of the `withRelations` type and on the interface (the entry
interface's own block, else the directly-extended `XBase`'s). Inherited
properties resolve to the base declaration's symbol, so the database comments
arrive without any heritage walk, and a block the user writes in the entry file
(on a Custom column, on the interface) rides along the same way.
`renderClassesModule` takes `docs` as a required parameter, so a caller cannot
forget it. Nothing reached `src/types/` or the runtime.

## Relation `_count` in `where` (backlog B38, 2026-09-12)

`specs/aggregates.md` "Filtering by a relation's count". A list relation's
filter object takes `_count` beside `some` / `none` / `every`
(`RelationCountFilter`, `src/types/inputs.ts`): a number is "exactly n", the
operator form is `NumberOperators` minus `isNull` and the nested logic keys,
plus an inner `where` on the target and the target's soft-delete flags. The
compile (`where.ts#countRelation`) is `existsRelation`'s join geometry —
`relationJoin`, the target's soft-delete guard, the inner `where`, the i18n
lateral — with `(select count(*) …)` in place of `exists (select 1 …)`, then
`compileValueCondition` over `NUMBER_COLUMN`, the descriptor the `having`
compiler already uses, so every operator and the plain-value shorthand behave as
in `having._count._all`.

Nothing changed for live queries, and the pin proves why: the count subquery
reads the counted table through `colRef` / `scopeFrom`, so the footprint records
its join key and soft-delete column as counted (the same sets `some` records),
and the equality-pin walker skips relation predicates as it always did. The e2e
subscribes to "articles with two or more comments", inserts comments on a third
article and sees it join, deletes them and sees it leave.

## Row locking (backlog B37, 2026-09-12)

`specs/row-locking.md`. Two spellings. **`lock` on `findOne` / `findMany`**: the
bare mode (`'update'`, `'no key update'`, `'share'`, `'key share'`) or
`{ mode, skipLocked | nowait }`, compiled as `for <mode> of "t0"` after the
statement's limits (`compile.ts#lockClause`) — root alias only, because every
include and the i18n fallback are `left join lateral` subqueries, the nullable
side of an outer join, which Postgres refuses to lock. **The claim form** of
`updateMany` / `deleteMany`: `limit` (a cache _value_) with an optional
`orderBy`, and `lock` for the wait policy, appended to the bulk verbs' existing
`sel` CTE (`mutate.ts#claimClause`); a bounded pick is always `for update`, so
two claimants never agree on a row, and `stream: true` reports exactly the rows
taken.

**Where the knob is typed** was the design question. A lock outside a
transaction ends with its statement, so `BaseClient` gained a third parameter
`InTx` (default `false`), threaded into `ModelClient` and intersected with the
read shapes at the method (`Lockable<InTx>`); `TransactionClient` and the
callback's parameter are `BaseClient<M, L, true>`, the client and `$primary`
stay `false`. The runtime mirrors it with `ClientCore.transaction`, set by the
scopes `$transaction` builds, and the model client refuses `lock` at
construction elsewhere — so a batch adoption cannot rescue a lock the plain
client was handed. Exclusive with `subscribe` (a live query never locks) and
`distinct` (Postgres refuses `FOR UPDATE` with `DISTINCT`, and the distinct
form's outer layer has no root to name); allowed with `stream`.

Probed on Postgres 16, not assumed: `for update` after `limit … offset`, inside
the snapshot CTE, beside lateral includes and through the driver's cursor all
execute; `nowait` on a held row is SQLSTATE 55P03, the `lock_timeout` code, so
it surfaces as `LockTimeoutError`. Two lessons from the e2e run: a failing
assertion that leaves a manual transaction and the pool open makes `deno test`
hang without a report — the new test releases both in a `finally`; and the
cursor form includes the anchor row (as in Prisma), which the first expectation
forgot.

## Transport filtering (backlog B36, 2026-09-12)

`specs/subscriptions.md` gained "Transport filtering"; the change in cosmo is
one option on the instance `createClient` builds
(`subscribe_tables: (schema, table) => engine.watches(tableKey(schema, table))`,
`src/client/mod.ts`). The client's replication connection now decodes only the
tables its live queries are watching: a change to anything else is dropped as
its relation id is read, before a tuple is parsed. The publication stays the
whole model set — it is shared server state — and the trie is usually a fraction
of it.

**It changes no behaviour, by construction.** The predicate is the test
`consume()` already applied to every change (routed through `byTable`, or
dropped), moved ahead of decoding. The fork still fires a transaction whose
changes were all filtered, with an empty iterator, so commit LSN, `xid` and the
durable slot's ack are untouched. One nuance, probed on both servers rather than
assumed: **PG 16 sends nothing for a transaction with no changes for the
publication, PG 14 sends `BEGIN`/`COMMIT`** (15 added the skip), and the fork
fires those as empty events whenever a filter is set — so on PG ≤ 14 the
`transactions` / `lagMs` counters widen to include transactions that touched
nothing published. Counting empty iterators is the right side to err on: the
alternative (skip empty ones) would stop counting the transactions whose changes
were filtered, which is a real undercount on every server.

**The hazard the backlog flagged was real, and a probe confirmed it.** The fork
took a relation's verdict when pgoutput announced it (`R`) and remembered it —
and pgoutput announces each relation once per walsender session. A table
registered _after_ its `R` went by (the normal case: live queries come and go)
could never be decoded again on that connection. The mark would never arrive and
the query would sit on the rows it first read: silent staleness, the worst
failure this codebase has. The backlog offered two ways out — reconnect on every
widen, or fix the fork.

**Reconnect-on-widen was rejected once the cost was clear**, and it was not
cheap after all: cosmo shares one instance between queries and replication, so
there is no way to re-establish just the stream without `sql.close()` on the
whole pool; and with the default temporary slot every reconnect reports
`resumed: false`, which marks _every_ registered query stale — a refresh storm
per newly watched table, exactly during an app's warm-up burst.

**So the fork was fixed** (`43737f1`, **v3.8.1**): an array is a constant and
keeps its remembered verdict (the relay's zero-cost path), a **predicate is
asked per change** in the relation lookup I/D/U/T already do — still before a
single tuple is decoded — and the relation's columns are kept instead of
skipped, so a table can become interesting later. This is what the fork's own
README already promised ("the place to narrow a stream per connection, or to
change what you watch at runtime"); the implementation just never delivered the
second half. Fork regression test: widen the set after the relation has been
announced, then narrow it again.

- **Only instances cosmo builds are narrowed** — `connection: '<url>'` and the
  `{ primary }` of a replica set. A caller's own `Sql` may carry subscribers of
  its own and `subscribe_tables` narrows the whole stream, so cosmo leaves it
  alone (documented in `docs/live-queries.md`).
- **Test**: `live_test.ts` "the transport decodes only the tables the trie
  watches" — the predicate's answers before/after registering and after
  destroying, plus the end-to-end widen: write to `big_refs` while unwatched
  (that is where its relation is announced), then subscribe to it and write
  again. Against fork 3.8.0 that step times out; the same check in the fork's
  own suite fails without the fix.
- **Green:** `deno task check`, `pnpm run build`, `fmt --check`, `lint`,
  `check:docs` (135 snippets), `test:coverage` (gate OK, 46 gated files, 319
  tests), `pnpm test` 719/719, `bun test tests/unit` 263/263, `test:workers`.
  The fork's own suite: 277 ✅ / 0 failed (9 locally impossible tests skipped).

## Read replicas (backlog B21, 2026-09-12)

`specs/read-replicas.md`, `docs/read-replicas.md`, `src/client/replicas.ts`,
plus routing in `model-client.ts` / `subscription.ts` and the intake in
`mod.ts`. `connection: { primary, replicas }` beside today's `string | Sql`;
reads round-robin across the standbys, and everything that writes or must
observe a write stays on the primary.

**The decision the feature is really about.** Routing reads is easy; a standby
lagging is not. A live refresh served from a node that has not replayed the
change that triggered it emits the **old** rows and then goes quiet — the mark
has been answered — which is silent staleness, the failure this codebase treats
as the worst available. So a refresh reads a standby only once cosmo can prove
that node holds the change: every wire mark now carries its transaction's commit
LSN (fork `TransactionInfo.lsn`, which B21's entry wrongly claimed needed a fork
change), `Marks.barrier` is the highest across the marks a refresh answers, and
the router waits for `pg_last_wal_replay_lsn()` to pass it (250ms default)
before dispatching there. Timed out ⇒ the primary. A mark replication never
reported — a self-write, a reconnect reset, an explicit ask, the initial run —
has **no** barrier, which means the primary, not "no wait".

- **Two questions went to the user** (both taken as recommended): failover on a
  connection-level failure with a cooldown park, and `client.$primary` as the
  read-your-writes escape hatch rather than a per-query `primary: true` knob —
  which keeps the completed type layer's query shapes untouched and costs
  `Client` one member.
- **The failover discriminator was wrong on the first pass, and probing caught
  it.** The spec said `CONNECT_TIMEOUT` / `CONNECTION_*`; a probe against the
  fork showed a replica whose host is down raises a **raw Node socket error**
  (`ECONNREFUSED` with `syscall: 'connect'`, `ENOTFOUND` with `getaddrinfo`),
  passed through untouched — so the most common case would never have failed
  over. `syscall` is the discriminator, and it also excludes what `mapError`
  produces: a cosmo `DatabaseError` carries a SQLSTATE and no `syscall`, so a
  server answer never fails over even though its `name` is no longer
  `PostgresError`.
- **A node reporting no replay LSN is not an error and is not parked.** A
  primary listed by mistake, a pooler, or a promoted standby still answers reads
  correctly; it just can never satisfy a barrier, so its refreshes fall back
  (counted in `lsnFallbacks`) and the answer is remembered for one cooldown so a
  rebuilt standby recovers without a restart.
- **Testing a standby without a standby.** The scratch database is a primary,
  which covers the fallback half for free. The other half — a refresh actually
  running on a caught-up node — uses a `Proxy` over a real connection that
  answers `pg_last_wal_replay_lsn()` like a replayed standby; `control.mode`
  also routes the _dispatch_ to an ended pool (connection loss ⇒ failover) or to
  a statement the server refuses (42P01 ⇒ reaches the caller). Two traps worth
  keeping: the proxy must hijack **only** the cache's dispatch (three args, the
  `UNSAFE` options object) — the compiler reaches for `unsafe` too, and
  hijacking those calls fails shadow mode with a text mismatch; and a live e2e
  must gate on `pg_stat_replication.state = 'streaming'` before writing, because
  initial `data` does not mean the temporary slot is streaming yet and a write
  that commits first is never delivered at all.
- `mergeBarriers` (snapshot.ts) is a pure function precisely so the
  one-unprovable-rider case is a unit test rather than a timing race.
- **Green:** `deno task check`, `pnpm run build`, `fmt --check`, `lint`,
  `check:docs` (135 snippets), `test:coverage` (gate OK, 46 gated files, 319
  tests), `pnpm test` 718/718, `bun test tests/unit` 263/263, `test:workers`.

## Driver fork 3.8.0: the scope stall, and the relay's options (2026-09-12)

Three issues filed against the fork and resolved there; the cosmo side is the
`package.json` pin (`v3.7.5` → **`v3.8.0`**) and the lockfile — no client
change.

- **B35 — a cancel stalled a `begin` / `reserve` scope** (fork
  [#3](https://github.com/ibrahimthecosmic/postgres/issues/3), `8f173fe`). A
  statement cancelled while parked in a scope's **local** queue left that scope
  hung forever: it never committed, never rolled back, held its connection and
  its server-side locks, and every statement it issued afterwards queued behind
  the cancelled one. `cancel()` has no `query.state` for a query parked there,
  so it rejects it in place (the pool's queue is a different `Queue`), and the
  drain then spends its one `execute()` per `ReadyForQuery` on a query that
  writes nothing.
- **Reaching it needs nothing exotic**, which is why B34's session was wrong to
  file it as unreachable: `execute()` returns falsy for `q.cursorFn`, not only
  for a full socket, so **any cursor inside the scope** parks its connection in
  `full` for the cursor's whole run and anything dispatched alongside it lands
  in the local queue. All three shapes stall on v3.7.5 _and_ on upstream master
  (callback cursor, iterator cursor, `sql.reserve`). cosmo has every ingredient
  — `runCursor` walks the iterator form, `src/client/stream.ts` and
  `$transaction` run inside `sql.begin` / `sql.reserve`, and `signal` calls the
  driver's `cancel()`.
- **Worth keeping:** "two attempts could not reproduce it from our shapes" is
  not evidence of unreachability. Both earlier attempts went through
  `c.execute()` with `state` already set and concluded the local queue needed
  socket backpressure; the cursor path was sitting in the same `execute()`
  return expression the whole time. The fix is a shared `drain(c, queue)` that
  skips cancelled entries at both drains and returns `true` once it has
  dispatched — so a cursor dispatched _from_ the drain does not fall through to
  `move(c, reserved)`.
- **B22's fork half is done** — `subscribe_tables` and `subscribe_raw` (fork
  [#4](https://github.com/ibrahimthecosmic/postgres/issues/4),
  [#5](https://github.com/ibrahimthecosmic/postgres/issues/5), `07cb542`), filed
  because `specs/relay.md` says that contract is tracked in the fork. Two
  details beyond what the spec asked for: the filter decision is taken once per
  relation when the `R` message arrives (a rejected relation's columns are never
  read, so `I`/`D`/`U` drop on the lookup), and unqualified names throw at
  `postgres()` time instead of silently matching nothing. The semantic the issue
  flagged — a transaction whose changes were all filtered still fires, empty
  iterator then commit, so position and ack still advance — is implemented.
  `specs/relay.md` now says the relay has no driver work in front of it.
- **B21 needs nothing from the fork.** The backlog claimed exposing the commit
  LSN was a fork change; `TransactionInfo.lsn` has carried it all along
  (`'X/XXXXXXXX'`, set on the object the handler holds before its change
  iterator ends). Checked against a live subscription and compared to
  `pg_current_wal_lsn()` as a `pg_lsn`. Read replicas are unblocked.
- **Green on v3.8.0:** `deno task check`, `pnpm run build`, `fmt --check`,
  `lint`, `check:docs` (126 snippets), `test:coverage` (gate OK, 45 gated
  files), `pnpm test` 673/673, `bun test tests/unit` 242/242, `test:workers`.

## Seeding, and the Bun / Workers runtimes (backlog B20, 2026-09-11)

`specs/seeding.md`, `docs/seeding.md`, `src/cli/seed.ts`, `src/client/seed.ts`,
`tests/integration/seed_test.ts`, `examples/blog/src/seed.ts`, three CI changes.
Two halves of one backlog item: the missing command, and the two runtimes
nothing was testing.

### `cosmo seed`

- **The command** resolves the module (positional > `cosmo.json#seed`), imports
  it, loads the metadata artifact, builds the client, runs the default export
  and disconnects. The URL chain is every other command's (`--url` > config >
  `$DATABASE_URL`).
- **Two default-export forms**, both accepted: a bare function (a seed with
  nothing to configure imports nothing from cosmo), and
  `defineSeed({ run,
  options })`. `defineSeed` is an identity function; it
  exists so `run`'s parameter is inferred as `Client<M, L>` instead of
  annotated.
- **`options` is not optional in practice for some schemas**: `buildSchema`
  refuses an artifact whose `Custom`/`CustomSql` columns have no configuration,
  and `ScalarsOption` requires `scalars` for a narrowed `Opaque` column. Those
  are unknowable from `cosmo.json`, so the module carries them —
  `createClient`'s options minus `connection` and `metadata`.
- **No implicit transaction.** A wrapper would hand `run` a `BaseClient` and
  take `$transaction`, savepoints and `retry` off the surface; the one-line
  `client.$transaction(…)` inside `run` is strictly more capable. Recorded in
  the spec's decision table because it is the decision most likely to be
  second-guessed.
- **The artifact loader moved** to `src/cli/metadata.ts` (shared with
  `subscription-setup`, which had it privately) and takes the command name for
  its two messages.
- **Verified through the installed-package path**, not just the source: the
  local-checkout symlink recipe, `node dist/cli/main.js seed` in `examples/blog`
  — twice, since the example's seed is written to be re-runnable.

### Bun

- **The whole example runs on Bun unchanged** — including the live query over
  logical replication — and so does `cosmo seed`, from both `dist/` and the TS
  source. The fork's `"bun"` export condition resolves to its plain ESM build;
  nothing needed changing on either side. CI runs `bun src/main.ts` as a third
  runtime in the `example` job.
- **The unit suite runs on Bun too** (242/242), so CI gets a `bun` job: a third
  engine (JavaScriptCore) and a third module resolver over the compiler,
  matcher, decode and cache suites, with no Postgres.
- **Two tests had to stop being V8-specific** to get there, both fairly: a
  frozen-plan test pinned V8's wording of the `TypeError` ("object is not
  extensible"; JSC phrases it differently) and now asserts the throw and the
  absent property instead; and the statement-cache hit/miss ratio, calibrated at
  10% on V8, lands near 20% on JSC with enough spread to sit on a 20% bar — it
  gets 0.3 with headroom (`isJsc` in `tests/runtime.ts`), because the property
  under test is "a hit is several times cheaper", not the constant.

### Cloudflare Workers

- **The unit suite is the wrong vehicle**, and this is the "if the driver
  allows" answer the backlog asked for. Two blockers, one of them decisive:
  `tests/runtime.ts` needs `node:test`, which workerd does not have (fixable
  with a third branch), and `tests/unit/util.ts` renders SQL through
  `node_modules/postgres/src/types.js` **imported by path** — bypassing the
  export map, so the suite would exercise the node build under workerd and prove
  nothing about the `cf/` one.
- **What shipped instead** is a smoke worker (`tests/workers/`) that bundles
  `src/mod.ts` for the `workerd` condition and runs it: `createClient` over a
  metadata fixture, then `toSQL()` on a `findMany`, compared against the pinned
  statement. That covers the three things only workerd can show — no `node:`
  import anywhere under `src/client`/`src/types` (the bundle carries zero, and
  one would fail it), `postgres` resolving to the fork's `cf/` build (the bundle
  carries `cloudflare:sockets`), and the client actually executing there.
- **Connecting is out of scope**: workerd reaches TCP only through Hyperdrive or
  a bound socket, which is a deployment story, not a compiler one.
- **wrangler lives in `tests/workers/package.json`**, its own pnpm workspace
  like `examples/blog`. A git install of cosmo runs `prepare`, which installs
  the root devDependencies — wrangler's workerd binary is ~100 MB and has no
  business in a consumer's install. `deno task test:workers` /
  `pnpm run
  test:workers` drive it; both runtimes work.

## Driver fork: a cancelled query stranded its connection (backlog B34, 2026-09-11)

Fork release **v3.7.5** (`27ff466`, closing
<https://github.com/ibrahimthecosmic/postgres/issues/2>). The cosmo side is the
`package.json` pin and the lockfile — no client change was needed.

- **What it was.** `execute()` returns without writing when `q.cancelled` is
  already set, but both of its callers assume it wrote and that another
  `ReadyForQuery` will arrive to release the connection. `ReadyForQuery`'s
  `if (initial)` block returned straight after `execute(initial)`, so a query
  cancelled while its connection was still handshaking left that connection in
  the `connecting` queue for good: a lost pool slot per occurrence — every query
  hangs after `max` of them, 10 by default, 3 on Workers, immediately at
  `max: 1` — and an `end()` awaited meanwhile parked on a promise only
  `terminate()` settles. Separately, `cancel()` on a never-dispatched query
  rejected it but left it dispatchable, so a later `then()`/`catch()` still
  handed it to the pool and `go()`/`onopen()` parked that connection in `full`.
- **Both halves were needed**: `if (query || sent.length) return` in
  `connection.js` (the connection's own state, not a `cancelled` flag — the same
  early return also hung `sql.reserve()` under `fetch_types: false`, since
  `initial` is never executed for a reserve) and a `!this.cancelled` guard in
  `query.js`'s `handle()`. Neither covers the other's cases.
- **Upstream behaviour**, reproduced on pristine 3.4.9 as well as on the fork —
  not something the fork introduced. Five regression tests in the fork, each of
  which hangs to the harness timeout on `edc64c4`; full suite 279/279 on ESM,
  CJS and Deno.
- **The report's candidate diff was incomplete**, which is worth remembering the
  next time a fix is proposed from repros alone: a single `initial.cancelled`
  guard fixes both shapes the issue led with, and misses the `reserve` case and
  the whole `full`-queue family — an idle pooled connection, or a `sql.begin`
  scope that then never commits. Neither of those needs a cold connection, so
  they are the likelier shapes in an app. Confirmed here: both hang on v3.7.4
  and pass on v3.7.5.
- **Cosmo's exposure** was real but timing-bound. `awaitStatement`
  (`src/client/execute.ts`) keeps its abort listener live for the whole flight,
  so an abort landing after dispatch reached the driver's `cancel()`; the
  pre-dispatch `throwIfAborted` only stops an already-aborted query. Verified
  against the installed v3.7.5: every repro from the issue plus the two extra
  shapes now pass.
- **Residual gap** recorded as backlog **B35** — a cancel of a query already in
  a `begin`/`reserve` local queue. Two attempts to reach it from cosmo's shapes
  failed; it needs `c.queue === full`.

## Payload validators (backlog B16, 2026-09-10)

`specs/validators.md`, `docs/validators.md`, `src/types/validators.ts`,
`src/client/validate.ts`, `tests/unit/validate_test.ts`,
`tests/integration/validate_test.ts`.

- **The candidate fix was rejected, and the spec says why.** B16 asked for
  `generate --validators` emitting Zod. What landed is
  `createValidators<Models>(metadata)` — no codegen, no emitted file, no
  `--check` surface, no peer dependency. The artifact already carries every fact
  a check needs, and the interesting checks (int4 range, `numeric(p,s)` digits,
  `varchar(n)` length, `vector(n)` dims, GeoJSON carriers, range bounds) are
  `.refine()`s we would have had to emit anyway. A user who wants Zod types a
  hand-written schema against `CreatePayload<Model>`.
- **Standard Schema v1**, vendored not depended on (the spec ships types meant
  to be copied). `~standard` carries `version: 1`, `vendor: 'cosmo'` and a
  **synchronous** `validate`: `Validator` redeclares the props with the narrowed
  signature, which is assignable to the interface's `Result | Promise<Result>` —
  so a caller reaching through `~standard` gets a plain result to narrow. The
  docs snippet is what found that; the wide type made the guide's own example
  not compile.
- **The `types` witness is type-only.** Nothing sets it at runtime; the
  declaration is what lets a consumer's `InferOutput` name
  `CreatePayload<Model>`.
- **Views get no key at all** (`WritableModelKey<M>` drops every `ViewTag`;
  `MaterializedView` is `ViewTag & MaterializedTag`, so one test covers both),
  and the runtime builds no entry for `kind: 'view' | 'materializedView'`.
- **The op discriminant is shared, not re-derived**: `payload.ts#isOpObject` is
  now exported and validation calls it, so a validated payload takes the same
  branch the compiler will take. Copying that rule would have been the obvious
  place for the two to drift.
- **Chain-supplied keys.** A nested create must not require the FK the mutation
  chain writes: `supplied` names them per shape — a direct has\* child's FK
  (`pairs[i][1]`), a through join row's two FKs (`pairs[i][1]` plus
  `targetPairs[i][0]`). Found by a test: the join payload demanded `postId` and
  `tagId`.
- **Interpreter, not compiled schemas.** A validator walks the artifact per
  call; only the per-model key plan is memoized. Nested payloads recurse on the
  _input_, so a relation cycle needs no visited set — the spec's earlier claim
  about memoizing validators per verb was wrong and was corrected.
- **Two deliberate relaxations**, both on the accepting side: a nested payload's
  back-reference key is not flagged (the artifact records no reverse pointer,
  and reconstructing one is ambiguous with two relations to the same target),
  and a `Where` inside a nested relation op is checked for objectness and passed
  through (filters are a non-goal).
- **The case that justifies the feature**: every payload value is cast to its
  column type (`payload.ts#cast`), and a cast to `character varying(n)`
  **truncates** — `'x'.repeat(121)` becomes a 120-character row instead of
  raising 22001. Discovered by an e2e step written to assert the server would
  reject it; it did not. The step now pins the truncation, and the validator's
  `length` check is the only thing that catches it. Every other rejection in
  that suite is paired with the server's own (`smallint` overflow, a label
  outside an enum, a missing NOT NULL column all raise both ways).
- **Coercion is on by default** for the spellings JSON has no type for (ISO
  date, digit-string bigint, numeric string, `'true'`/`'1'`, base64/hex bytes,
  numeric-string vector elements). `coerce: false` requires the exact JS type.
  Unknown keys error by default, `unknownKeys: 'strip'` drops them.
- **`domainFamily` is a table, not a switch**: a domain checks its base type,
  and a lookup keyed by `format_type` spelling is one line of data instead of a
  dozen branches only a dozen fixtures could have covered.
- Coverage: `src/client/validate.ts` is at 100% line/branch/function; three
  ranges are `deno-coverage-ignore` (a non-writable decode family, and two
  artifact invariants the types cannot express — a through relation without a
  join model or without far pairs).

## Driver fork: `query.cancel()` returns its promise (backlog B33, 2026-09-10)

Fork release **v3.7.4** (`edc64c4`) plus the cosmo side in
`src/client/execute.ts` and `specs/cancellation.md`.

- Upstream's `cancel()` was
  `return this.canceller && (this.canceller(this), this.canceller = null)` — the
  comma operator evaluates the canceller for its effect and returns `null`,
  dropping the promise. That promise rejects when the second connection a
  CancelRequest needs cannot be opened, and an unhandled rejection is fatal on
  Node by default: a failed cancel could crash the process. The fork holds it in
  a local and returns it; `types/index.d.ts` widens to `Promise<void> | void`.
- cosmo swallows it: `cancelStatement` is
  `Promise.resolve(statement.cancel()).catch(() => {})` — `Promise.resolve`
  rather than `?.catch` so there is no version-dependent branch to cover, and it
  works against v3.7.3's `null` too. The caller already has the abort as its
  rejection; a cancel that could not be delivered adds nothing but a crash.
- Fork regression tests: "Cancel returns the CancelRequest promise" (queued,
  cancelled from inside a `begin()` — the shape the existing queued test proves
  does not wedge the pool) and the running-query sibling. Both assert
  `instanceof Promise` and await it; both fail on the old code with
  `'57014 false'`.
- **Found while probing, not fixed**: `sql.end()` hangs when the only query on a
  connecting connection was cancelled before dispatch — the connection reaches
  ready, `execute()` returns early on `q.cancelled`, and nobody settles the
  promise `end()` parked on. Same family as v3.7.3's fix, different trigger.
  Logged as backlog **B34** with the repro.

## Transaction ergonomics and cancellation (backlog B19, 2026-09-09)

`specs/transactions.md` (revised), the new `specs/cancellation.md`,
`docs/transactions.md`, `docs/cancellation.md`. B19 asked for three things —
retry, per-transaction timeouts, an `AbortSignal` on a query. They landed as one
change because the third one is what makes the other two coherent (a client-side
deadline needs no cosmo knob; a server-side one is `statementTimeout`).

- **`TransactionOptions` restructured.** The two-branch union (the `deferrable`
  pin) is now intersected with the three members both branches share —
  `statementTimeout`, `lockTimeout`, `signal`. Probed: the union stays weak, so
  the batch form's array argument still cannot fall through to the options
  overload, and every existing rejection still rejects.
- **`retry` is on the callback overload's options type only**, so
  `$transaction([q], { retry: true })` and `$transaction({ retry: true })` are
  excess-property errors — no `never`-tombstone needed. The runtime rejects it
  too, because an excess-property check does not fire on a pre-built options
  variable.
- **Retry semantics.** `attempts` counts the first attempt (so `attempts: 1` is
  "no retry"), `delay` is a number or a function of the attempt number (default
  0 — the transaction this one lost to has already ended), `on` defaults to
  `error instanceof ConcurrencyError`. Every attempt is a whole transaction with
  its own `BEGIN`, its own `BaseClient` and **its own self-write buffer**, so a
  failed attempt's row images are dropped with its rollback and only the
  committing attempt marks live queries.
- **Timeouts are `SET LOCAL` after `BEGIN`**, milliseconds, interpolated (SET
  takes no parameters) and therefore validated as non-negative integers first;
  `0` is emitted, being Postgres's own spelling for "no limit". Their failures
  join the mapped set: `QueryCancelledError` (57014) and `LockTimeoutError`
  (55P03), named after the SQLSTATE rather than one of its causes.
- **`signal` on every query shape** (`Cancellable` on `QueryCommon`, plus
  `CountQuery`, the aggregate field set and `BulkMutationMode`), honored by one
  helper in `execute.ts` that `runStatement` and `runCursor` both call. The
  rejection is the signal's `reason`, verbatim — deliberately not a
  `CosmoError`: cosmo did not fail, the caller withdrew. `mapError` already
  passes a non-`PostgresError` through, so the reason needs no special case.
- **Three details worth keeping.** (1) A `signal` cannot be an ordinary query
  value: an `AbortSignal`'s interface members are enumerable on the prototype,
  so the cache key walk would find functions there and every signalled query
  would be uncacheable — the walk skips the key at the top level. (2) `Strict`
  needed `AbortSignal` beside `Date` in its class-instance escape, or a signal
  _subclass_'s own members would be rejected as unknown query keys. (3) The
  driver dispatches on the first `then` (after a microtask), which is what makes
  "an aborted signal costs no round trip" true — and what made the first draft
  of the e2e test measure nothing until it forced dispatch.
- **Two places already skipped a knob, and both needed the same for `signal`**:
  the statement cache's key walk (above) and `share.ts#shareKey`, which skips
  `subscribe` — a signal is the member's own lifetime, and leaving it in would
  canonicalize to `{}` (no own enumerable members) and split a signalled
  subscription off the identical unsignalled group.
- **Two signals combine** with `AbortSignal.any`, in exactly one place:
  `queryPromise` takes the query's own signal and hands `run` the effective one,
  so batch adoption (where the query was built against the outer client) is the
  same code path as a transaction-scoped client.
- **Scope choices.** A statement that already succeeded resolves even if the
  abort raced in — cosmo cannot un-commit a row. Control statements (`BEGIN`,
  `COMMIT`, `ROLLBACK`, `SAVEPOINT`, the `SET LOCAL`s) are never cancelled; the
  signal is checked before `BEGIN` instead. A subscription's `signal` is its
  lifetime (abort → `destroy()`), read at subscribe time and not re-wired by
  `patch`.
- **`$metrics()` gained `transactions: { count, retries }`** — the retry loop's
  only report (`specs/observability.md`).
- **Tests.** `tests/unit/transaction_test.ts` (BEGIN suffix, the SET LOCAL
  statements and their validation, the retry plan, `anySignal`), a cache-key
  step in `cache_test.ts`, `tests/integration/cancel_test.ts` (11 steps,
  including `pg_stat_activity` proving the CancelRequest reached the backend)
  and seven new steps in `transaction_test.ts` — the serialization-failure retry
  is deterministic: a `repeatable read` holder commits while attempt 1 is
  blocked on its row lock, so attempt 1 always raises 40001 and attempt 2 always
  succeeds.

## Hidden columns (backlog B18, 2026-09-09)

`specs/hidden-columns.md`, `docs/hidden-columns.md`. B18 asked for Prisma's
client-level `omit` map. It cannot be built as asked: cosmo's clients name their
models explicitly (`createClient<Models, Lang>`), TypeScript has no partial
type-argument inference (probed), so an options-borne omit map could only reach
the type layer as a third written-out type argument on every call site.
Interviewed the choice and landed the tag instead — the declaration belongs with
the column, and the tag rides the path `Custom` / `CustomSql` / `TsVector`
already use.

- **Type layer.** `HiddenTag` / `Hidden<Type>` / `HiddenKey<Model>` in `core.ts`
  (unparameterized, so `Unwrap`'s catch-all strips it and the tag composes:
  `Hidden<Unique<UUID>>`, `Nullable<Hidden<Date>>`). The whole feature is one
  subtraction: `DefaultResult` in `results.ts` omits `HiddenKey<Model>`
  alongside the three exclusions already there, and every surface built on the
  default row inherits it — reads, mutation returns, `omit` rows, relation
  defaults, streams, live emissions.
- **A Json bug the tag exposed.** `WhereCondition` / `UpdatePayload` infer a
  Json column's shape with `Unwrap<T, Json<JsonPure>>`, which stops at the Json
  tag and so kept every _other_ tag intersected onto the column — the shape
  drove `JsonObjectFilter`'s `filter.key` and `JsonUpdate`'s whole replacement,
  so `__hidden` (or `__auto`) showed up as a document key and no object literal
  could satisfy the replacement arm. `core.ts#JsonShape` strips them at both
  sites. That is what `docs/from-prisma.md`'s "a partial object is not the
  shape" line was actually pinning; it now says the true thing (whole
  replacement replaces, `patch` changes one path).
- **Runtime.** One predicate, `schema.ts#defaultProjected`, is now the single
  answer to "does a projectionless query read this column" —
  `compile.ts#selectionOf` and `share.ts#defaultProps` both ask it, which is the
  drift those two had been risking by spelling the rule twice.
- **CLI.** `extract.ts` records `ColumnMeta.hidden` and rejects the tag where it
  is a no-op or a hazard: primary keys (row identity rides every projection),
  and `Custom` / `CustomSql` / `TsVector` columns and relations (already
  opt-in). Artifact format version unchanged — the field is additive and the
  source hash guards the pair.
- **Free property worth knowing.** A hidden column is absent from the statement,
  so it is absent from the footprint: a transaction touching only hidden columns
  marks nothing and refreshes no default subscription. Pinned in
  `tests/unit/compile_test.ts` (footprint) and e2e in `hidden_test.ts` against
  the FULL-identity table (only FULL gives the matcher a verifiable
  changed-column set).
- **Tests.** `tests/type-tests.ts` "Hidden columns" (shared-fixture columns on
  `User`/`Profile` plus a local `Vault` for composition and create
  requiredness), unit pins in `compile_test.ts` / `share_test.ts`, four
  rejection steps in `generate_test.ts`, and `tests/integration/hidden_test.ts`
  (six steps, pull → generate → client, including the live step). The blog
  example gained a migration, an `authors.password_hash` declared
  `Nullable<Hidden<string>>` and a step in `main.ts`, so CI runs the feature on
  both runtimes.

## Live-test stability (backlog B32, 2026-09-09)

Two `live_test.ts` share-group steps timed out waiting for `data` in about one
in three full gate runs while passing solo every time. Both causes were
wall-clock waits standing in for a cause, and both are gone:

- `watch()` grew `atLeast(type, n)` — the `n`th event of a type, past or future.
  `next()` only sees events that arrive after the call, so any wait that follows
  a sleep can miss the emission it is waiting for and then block for its whole
  budget. That was the late-joiner failure: `sleep(flight / 2)` (half of a
  previously measured flight) overshot under load, fa/fb had already emitted,
  and their `next('data', 20000)` waited for an emission that would never come.
- "mid-ride churn" armed its slow resolver, wrote, slept 200ms and wrote again,
  assuming the first refresh had dispatched. Under load the second mark could
  arrive first, both marks coalesced into one refresh, and one refresh emits
  once — so the second pair of waits timed out. The controllable resolver
  already has a one-shot hook; the test now waits for it, which fires inside the
  refresh and so proves dispatch. Either way the assertion holds: a mark landing
  during the finish phase reschedules, a later one leads its own refresh, and
  both paths emit twice.
- The step's four `sleep(500)` "drain the windows" waits became a `drain()` that
  polls `$metrics().live` until refreshes, rides and marks all hold still, and
  the two slow clients' watchers carry 20 s default budgets (the resolver sleeps
  300ms per call, `pg_sleep(0.4)` runs per row).

Removing the flight measurement also cut the late-joiner step from ~14 s to 10
s. Nothing in `src/` changed.

## Streaming reads (backlog B15, 2026-09-07)

`specs/streaming-reads.md`, guide `docs/streaming-reads.md`.
`findMany({ stream: true | { chunk } })` on the offset form returns a
`RowStream<R>` — an async iterable of the array form's rows with `toSQL()`:

- **Types.** `StreamKnob`, `StreamMode` (a never-block union like DeletedFilter:
  `stream` excludes `subscribe`/`page`/`pageSize`; the cursor form tombstones
  `stream`), `RowStream` in results.ts; the `findMany` overload discriminates on
  `Q['stream']` before `Q['subscribe']`. `findOne`/`$raw` reject the key through
  `Strict`.
- **Runtime.** `model-client.ts#rowStream` strips `stream` from the query before
  compiling through the cache (delivery is not shape — both forms share an
  entry), validates the knob (default chunk 100) and rejects the never-blocked
  knobs for untyped callers; `execute.ts#runCursor` is an async generator over
  the driver's `.cursor(chunk)` — decode + `runCustoms` per chunk, rows yielded
  singly, `delivered` counted before the yield so a break at a row counts it —
  with one `onQuery` event and one `statements` count per walk in `finally`
  (exhausted, broken, or failed; failures mapped through `mapError`). The
  callback `$transaction` form streams on the transaction's connection; the
  batch form rejects a stream as a non-QueryPromise.
- **Tests.** `tests/integration/stream_test.ts` (7 steps: chunk parity with the
  array form, includes + i18n + per-chunk resolvers, early exit releasing a
  `max: 1` pool, hook/metrics accounting incl. break and no-hook client, mapped
  error + toSQL parity, transactions, runtime guards), the streaming section in
  `tests/type-tests.ts`.

The 2026-09-07 run (B31 → B14 → B13 → B17 → B15) is complete; each item has its
own commit and section here.

## `UpdatedAt` / `Version` columns (backlog B17, 2026-09-07)

`specs/timestamps-versions.md`, guide `docs/timestamps-versions.md`. Two taggers
that make a column cosmo's:

- **Types.** `UpdatedAt<Date> = Date & UpdatedAtTag & AutoTag`,
  `Version<number> = Numeric<number> & VersionTag & AutoTag` — Auto is built in
  so an entry can re-declare a pulled `Auto<…>` column through plain `extends`
  (the subtype rule from extensible-scalars). Both keys join the
  Create/UpdatePayload omission lists **and** are cut from the Auto half of
  CreatePayload (they would otherwise resurface as optional). `VersionGuard`
  (`ifVersion?: number`, never-blocked without a Version column) sits on
  Update/Upsert/Delete/RestoreQuery; the bulk queries tombstone `ifVersion`.
- **Metadata.** `ModelMeta.updatedAt?` / `version?` (extract.ts collects like
  `deletedAt`; `generate` rejects a non-`date` / non-`number` decode).
- **Mutations.** `ownedInserts` adds `now()` / `1` to every insert
  (`createChain`, so nested creates and createMany too); `ownedSets` prepends
  `updated_at = now()`, `version = <alias>.version + 1` to the SET of every
  update-kind action in `mutateRows` (update, softDelete, restore, bulk; a
  translations-only update now writes the parent row). `ifVersion` is a `param`
  at path `['ifVersion']` ANDed into the sel addressing; `mutateRows` also emits
  a `present` CTE (the addressing _without_ the guard) and `closeSingular`
  reports it as `__present` beside `__found`; `executeSingular` takes the
  query's `ifVersion` and throws `VersionConflictError(model, verb, expected)`
  (a CosmoError; `!__found && __present`). The value must not ride on
  `CompiledMutation`: everything but the statement is cached shape — the shadow
  cache caught exactly that ("plan differs" between two guard values). Upsert's
  create guard keys on `present ?? sel`. Passing `ifVersion` on an untagged
  model is a CosmoError at compile time.
- **Fixtures.** Unit: `memo` model (updatedAt + version + deletedAt) in
  `tests/unit/util.ts`, pins in `tests/unit/versions_test.ts`. e2e: `articles`
  gained `version integer NOT NULL DEFAULT 1`, the fixture entry elects both
  columns on Article, `tests/integration/versions_test.ts` (7 steps), two
  generate error-matrix cases. examples/blog: migration
  `20260907000000_posts_versioning.sql`, Post elects both, main.ts asserts the
  bump + a stale `ifVersion` rejection (the pin bump follows the usual
  commit-then-repoint flow).

## Raw SQL inside typed queries (backlog B13, 2026-09-07)

`specs/raw-sql.md`, guide `docs/raw-sql.md`. Two escapes that stay inside the
single statement:

- **`where.$sql` / `orderBy.$sql`** — a fragment _builder_
  `(col, sql) => sql\`…\``(or an array), never a prebuilt fragment: aliases
  are the compiler's and translated props live on the i18n lateral, so only`colRef`can hand out a correct reference (`rawColumnRef`in where.ts —`col`returns the driver's`Fragment`so it interpolates into the tag;
  Custom/CustomSql props are excluded at the type level).`
  $sql` is one more
  logical key beside AND/OR/NOT, so it reaches relation filters and the bulk
  mutations' snapshot CTE for free; orderBy entries carry `dir`/`nulls`
  through `orderDirOf`. Footprint: the scope's table goes to `columns: 'all'`
  (the text may name columns without `col()`); level 3 ignores the key
  (sound: ANDed conjuncts). Statement cache: no flag — a function inside the
  query object is already uncanonical for the shape key. Cursor pagination:
  `Omit<OrderBy, '$sql'>`at the type level,`hasRawOrder` walk at runtime for the
  nested to-one spelling.
- **`model.$raw(source, query?)`** — `compileRaw` puts the caller's fragment in
  the root FROM through `buildLevelCore`'s `baseFrom` (only the root — the
  mutation read-back's `tableOverrides` redirects every reference, which is not
  wanted here), forces `withDeleted` (the source is the row set), and otherwise
  compiles `select`/`include`/`omit`/`where`/`orderBy`/`page` as `findMany`
  does. Not routed through the cache (the source is not in the query object),
  never live; a lazy `QueryPromise` with `toSQL()`, adopted by `$transaction`.
  On every client flavor (views included). `select.$sql` deliberately does not
  exist — custom-columns.md's ad-hoc-field non-goal stands; `CustomSql` is the
  declared form.

## Extensible scalars (backlog B14, 2026-09-07)

`specs/extensible-scalars.md`. Two families close the "unmapped type" class:

- **`Opaque<PgType, T>`** — `pull` emits `Opaque<'citext'>` (text carrier) for
  every type with no family, arrays of such elements (`Opaque<'citext[]'>`) and
  domains over them (under the domain's own name); no more `unknown` + comment,
  and `generate` never rejects a column type. Identity operators only; projected
  as `::text` on both transports (uniform wire shape); parameters bind as text
  cast to the column's `pgType`. The carrier rides the tag as a **phantom
  optional property** (`__opaqueCarrier?: T`, default `unknown` ⇒ `string` via
  `OpaqueCarrier`) rather than an intersection member: an entry can only
  override a base property with a subtype, and `string[] & Tag` is not a subtype
  of `string & Tag` — the phantom is the one spelling that lets
  `path: Opaque<'ltree', string[]>` narrow the pulled `Opaque<'ltree'>` through
  plain `extends`. `Unwrap` treats the tag as a hard stop (the TsVector
  maneuver). The client's `scalars` option registers `{ parse, serialize }`
  codecs by `pgType`; `ScalarsConfig<M>` computes the keys from the registry and
  makes a codec **required** exactly when some column of that type carries
  non-`string`, `ScalarsOption<M>` makes the whole option required in that case
  (`ClientOptions` became an intersection alias over `ClientOptionsBase`), and
  `buildSchema` rejects a key no Opaque column carries. Consequence recorded:
  re-typing a pulled column as a plain carrier (`legacyBlob: Nullable<string>`
  over xml — the old narrowed-unknown move) is no longer expressible; the e2e
  entry dropped both such overrides and the fixture's `timestamptz[]` now reads
  as its array-literal text.
- **`Vector<Dims>`** — pgvector `vector(n)`: `number[] & VectorTag<Dims>`,
  `dims` in the metadata (the `srid` precedent),
  `dWithin: { from, distance,
  metric? }` and
  `orderBy: { distanceFrom, dir, metric? }` over `<->` `<=>` `<#>` `<+>` (plain
  sort typed away like geo), values rendered `[a,b]` cast to `vector(n)`, and
  the dimension check inside the parameter transform so cached statements
  re-check every execution.

Infrastructure: the test Postgres needs **pgvector** — installed from the PGDG
repo into the `postgis/postgis:16-3.4` container
(`apt-get install
postgresql-16-pgvector`), which also refreshes the contrib
libraries, so the container must be **restarted** afterwards or `ltree.so` fails
to load against the older running postmaster. CI does install → restart → wait
in both e2e jobs. `--classes` emits `unknown` for Opaque (the json precedent)
and `number[]` for Vector. Guide: `docs/extensible-scalars.md` (self-contained
schema; the blog example has no such columns).

## Self-write images on default-identity tables (backlog B31, 2026-09-07)

`matcher.ts#identityOf` returned `'full'` only when the artifact recorded
REPLICA IDENTITY FULL, so a self-write image on any other table — complete as it
is — never reached level 2 or count neutrality: a projection-only update marked
every subscription on the table and always re-counted. Now the relation decides:
keys covering every column is `'full'` whatever the artifact says (a wire
relation does that only under FULL or an all-columns primary key, both complete;
a self-write relation always does), artifact-FULL with a narrower stream is
still `'drift'`, anything else is the live key set. Pinned by a matcher unit
test and a selfwrite_test step on `users` (identity USING INDEX): a name change
leaves an `{ id, email }` subscription silent and reuses the paginated total; an
email change refreshes both and re-counts.

## What M13 delivered (migrations, 2026-09-04)

- Spec: `migrations.md` (binding). `cli.md`'s "No migrations" non-goal narrowed
  to "no models → DB flow".
- `src/cli/migrate/`: `split.ts` (directives, the SQL-aware statement splitter,
  transaction-control / `COPY … FROM STDIN` detection, CRLF-normalized sha256),
  `ledger.ts` (lazy `CREATE TABLE IF NOT EXISTS`, read with `42P01` → empty,
  parameterized insert, checksum update), `mod.ts` (`loadMigrationFiles`
  aggregating every validation finding before any connection, `planMigrations` →
  applied / pending / modified / out-of-order / missing, `migrate`,
  `migrateStatus`, `migrateNew`, `migrateBaseline`). `main.ts` dispatches
  `migrate [status|new <name>|baseline]` and builds the pull hand-off from the
  config; `config.ts` validates `migrations.dir` / `migrations.table` (an
  identifier, interpolated quoted); `pull` takes `exclude` and drops the ledger
  table by name in every schema.
- Two implementation facts the spec did not anticipate, now in the code
  comments: the runner connects with **`max: 1`** — the driver refuses
  transaction control (`BEGIN` in a no-transaction file) on a pooled connection,
  and a no-transaction file's statements must share one session anyway — and
  with **`onnotice` silenced**, because the ledger's
  `CREATE TABLE IF NOT EXISTS` raises a NOTICE on every run after the first
  (postgres.js prints it as `[object Object]`).
- Tests: `tests/unit/split_test.ts` (quoting forms, nesting, line numbers, every
  error, directive placement, keyword detection, checksum);
  `tests/integration/migrate_test.ts` (18 steps: apply + quoting, rollback
  naming statement/line, dry-run, modified/`--repair`, out-of-order/
  `--allow-out-of-order`, missing warning, no-transaction incl. partial-failure
  wording and author-managed BEGIN/COMMIT, the race guard via a second
  connection holding an uncommitted ledger row for both modes, `new` (+ injected
  clock), `baseline`/`--force`, status before the ledger exists, config
  validation, the pull hand-off with ledger exclusion and every skip /
  did-not-run variant). Coverage gate: green (39 gated files, 214 steps); the
  same two files pass under `node --test` (28 tests).
- `examples/blog`: `schema.sql` → `migrations/20260904000000_initial_schema.sql`
  plus `20260904000100_posts_published_at_idx.sql` (`no-transaction`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS`); README and the CI `example` job
  apply the schema with `cosmo migrate` and gate on `migrate status`. Verified
  locally through the dist build on a fresh database: migrate → pull reproduces
  the committed base file byte for byte → `generate --check` current → the
  script runs on Node and Deno. The pin bump to the M13 commit is a follow-up
  commit (the committed pin predates `migrate`).
- Docs: `docs/migrations.md` (the loop, files, the no-transaction contract, the
  ledger's states table, adoption with `baseline`, CI); `docs/README.md`,
  `docs/from-prisma.md`, root README and CLAUDE.md updated.

## Shared-refresh efficiency (backlog B25–B27, 2026-09-06)

Three spec-neutral levers on the share-group refresh path
(`specs/subscription-index.md`), landed together. `live_test.ts` gains one step
("late joiners ride the statement in flight"); the observability step pins the
new initial-run counters.

- **Late joiners (B25).** A leader records its statement on the `ShareGroup`
  from issue to delivery (`InFlight`: superset, count variant, projected props,
  the `Delivered` promise). A member whose refresh starts in that interval joins
  it instead of issuing its own — the page-load fan-in of N identical
  subscriptions is one statement — when covered: exact groups always; union
  groups when its props are among the flight's; a paginated member never takes a
  count-less flight (its total was not among the ones the leader proved neutral
  — unreachable in practice anyway: a slim statement follows neutral marks,
  which mark every member at once, so a member arriving late is mid-flight
  itself and the leader joins _its_ flight); the leader must still be
  registered. Correctness: the flight's snapshot predates the joiner's marks, so
  `LiveEngine.attach` re-queues the joiner's causes plus the leader's mid-flight
  marks as pending, pruned by the delivered snapshot (the mid-flight rule of
  "Redundant marks"); survivors open a window. Explicit asks became their own
  kind of mark (`Marks.ask()`: initial run, reload/patch/navigation, failure
  retry): answered by any execution, never inherited (`Marks.absorb`). Why the
  leader's pending marks travel: a transaction committing after the snapshot may
  have been consumed before the joiner registered, marking only the leader; same
  group ⇒ same row-selecting query ⇒ the leader was marked too.
- **Raw-hash fast path (B26).** When the superset plan has no app resolver
  (`decode.ts#hasCustoms`; `CustomSql` is pure), the delivered wrapper row is
  hashed once (minus `__snap`); a participant whose last settled emit came from
  the same hash skips decode/finish/projection entirely and counts under
  `suppressed`. The payload hash stays the arbiter otherwise (superset columns a
  member does not keep, internal join keys). Both hashes reset together
  (`forget()`).
- **Copy-on-share decode (B27).** The per-rider `structuredClone(raw)` is gone.
  `decodeRow` never mutated its source; the only aliasing was object carriers
  handed through undecoded (json, GeoJSON, undecoded scalar lists, native
  Date/bytes). The compiler flags those value plans `shared`, and
  `decodeRow(…,
  copy)` copies exactly them — only when the rows have more than
  one reader. The aggregate/groupBy wrapper row is cloned whole when shared
  (tiny). **Measured and dropped:** the timer wheel (`setTimeout`+`clearTimeout`
  costs 0.3–1 µs on Node 26, ~3 µs on Deno per subscription; Node already
  buckets timers by duration) and the waiter ring buffer (`Array.shift` on a 20k
  queue: ~2 µs/op; the queue is only deep when thousands of refreshes wait on
  the concurrency cap, each costing a SQL round trip). Neither would be
  measurable.
- **Found on the way:** self-write images on a table without FULL identity never
  get a changed-column set (`identityOf` returns a key set, `matchChange` wants
  the literal `'full'`), contradicting `subscription-selfwrite.md` — backlog
  **B31**; the acceptance test moved its slim-flight scenario to `friend_ships`.
- **Tests.** `snapshot_test.ts` (ask/absorb), new `decode_test.ts`
  (copy-on-share, `hasCustoms`), `share_test.ts` (`props`), `live_test.ts`
  late-joiner step (initial fan-in for list, count, aggregate and groupBy twins;
  uncovered projection leads and is joined; paginated member leads past a slim
  flight — timing self-calibrated against the slow `noteLength`; destroyed
  leader; failing flight; per-participant copies of json/array values),
  `observability_test.ts` (shared initial run: 1 refresh, 1 ride).

## Narrow publication (backlog B22 step 1, 2026-09-06); the relay deferred

B22 was interviewed and written as `specs/relay.md` (two steps: a `FOR TABLE`
publication reconciled from the metadata artifact; `cosmo relay`, one durable
slot per database fanned out over WebSocket). Judged against cost, only step 1
landed; step 2 is designed in full and **deferred** until a deployment passes
roughly ten live-query instances per database, needs serverless consumers, or
must keep `REPLICATION` off app roles (the spec carries the status note).

- **CLI.** `subscription-setup` loads `cosmo.json#metadata` (dynamic import; the
  artifact has type-only imports so both runtimes load it as-is), takes models
  of kind table / partitionedTable plus i18n shadows, and reconciles: create
  `FOR TABLE … WITH (publish_via_partition_root = true)`, or `ADD TABLE` /
  `DROP TABLE` / set the root option against the explicit list in
  `pg_publication_rel` (not `pg_publication_tables`, which expands partitions).
  A table the database lacks is reported and skipped. An existing
  `FOR ALL TABLES` publication is left alone; `--narrow` drops and recreates it;
  `--all-tables` creates the old form without an artifact. Unusable artifacts
  (missing, no `metadata` export, views only) are `CliError`s.
- **Runtime.** `LiveEngine.start()` reads `puballtables`; for a table list it
  reads once which publishable model tables (`TableInfo.publishable`: tables and
  partitioned parents, i18n shadows; not views/matviews) the publication lacks.
  A query on a missing table re-checks it (the operator may have run setup) and
  fails with one `error` naming the command while it is still absent; queries on
  published tables are unaffected. The first design checked per query and broke
  the suites that count driver statements through the debug hook — the
  start-time read costs no statement per subscription. `swap()` (patch / page
  move) re-runs the per-query check for newly reached tables.
- **Found on the way:** a live query on a partitioned model never saw leaf
  changes under `FOR ALL TABLES` (pgoutput names the leaf; the trie keys by the
  parent). `publish_via_partition_root` on the table-list publication fixes it;
  pinned by the new live step.
- **Tests.** `subscription_test.ts`: eight new steps over a hand-written
  artifact (two schemas, i18n shadow, shadow that is also a model table, view,
  missing table): `--all-tables`, left-alone / `--narrow`, no-artifact error,
  create-as-list, up-to-date, add/drop/root reconcile, singular wording,
  unusable artifacts. `live_test.ts`: membership error on a fresh client and
  recovery after setup on the same client, partitioned delivery, matview outside
  the publication. Every other live suite passes `--metadata`;
  `lifecycle_test.ts` keeps `--all-tables` so the no-check path stays covered.
- **Docs/specs.** `cli.md` (command + decision row), `subscriptions.md`
  (verification bullet), `relay.md` (status note; start-time check),
  `docs/live-queries.md`, root README; backlog B22 rewritten as deferred with
  the trigger conditions.

## Redundant marks + count reuse (backlog B23/B24, 2026-09-06)

The two spec-neutral subscription-efficiency items of the 2026-09-05 assessment,
landed together; both are documented as new sections of `specs/subscriptions.md`
("Redundant marks", "Count reuse") rather than new specs.

- **Redundant marks (B23).** The backlog sketched an LSN comparison; the
  implementation uses the exact test instead — every live statement reports its
  own MVCC snapshot (`pg_current_snapshot()::text as __snap`, one column on the
  one-row wrapper every live surface now shares) and every wire mark carries the
  fork's top-level xid (`TransactionInfo.xid`, already exposed; no fork change).
  `snapshot.ts#visibleIn` places the 32-bit wire xid against the 64-bit snapshot
  by signed distance (`(xid − xmax_low) | 0`), so epoch boundaries are handled
  the way Postgres orders xids. `live.ts` replaced the `rerun` flag with two
  `Marks` sets per query — `pending` (what the next window answers; while
  running, marks that landed mid-flight) and `causes` (what the in-flight
  refresh answers). `observe(id, snapshot)` runs right after the statement
  returns, for the leader and every rider, and prunes `pending`; what survives
  starts the follow-up window, and `settled()` reads the pruned set. An idle
  query with a known snapshot drops a visible wire mark on arrival. Anonymous
  marks (self-write, reconnect, matview, `runNow`) are never dropped. Why
  exactness matters: `pg_current_wal_lsn()` at statement time is not ordered
  against the snapshot (a commit record can be written before the transaction is
  visible), so an LSN rule could under-invalidate; the snapshot cannot.
  Consequence pinned in `durable_test.ts`: a durable-slot replay after a restart
  no longer costs a refresh (the initial run already saw it) — the test used to
  assert the over-refresh, it now asserts `deduped`.
- **Count reuse (B24).** The footprint gained `counted`/`count` per table: reads
  made while `Ctx.neutral` is set (root projection + include laterals + ordering
  in `buildLevelCore`; aggregate arguments + group ordering in
  `compileGroupByLive`) join the level-2 `columns` set but not `count`; an
  unmarked read counts — conservative by default. `TableReg.count` is
  `ColumnSet | null` (null: the table never decides the root rows, so nothing on
  it moves the count). `matchChange` takes an optional `neutral` collector; the
  engine folds it per (transaction, query) into the mark. `ListLive` and
  `GroupByLive` compile a `slim` variant (a third cache operation next to
  `reg`/`run`) when the leader's and every rider's `causes` are neutral, reusing
  `this.count`. Failed refreshes, `runNow`, inserts/deletes/truncates,
  incomplete identities and CustomSql-in-where are all non-neutral, so a reused
  count always descends from a real one. A same-value update is neutral (the
  wire's changed set is empty) — correct, and a test pitfall.
- **Live findOne changed transport.** `FindOneLive` now compiles through
  `compileLiveOne` (json transport, `with q … limit 1`, the list wrapper) so a
  miss still reports a snapshot; `CountLive`/`AggregateLive` wrap their plain
  statements (`compileLiveCount`, `compileLiveAggregate`). No emitted-shape
  change; the M4 matrix passed unchanged.
- Counters: `$metrics().live.deduped`, `countsReused` (type + spec + doc).
- Tests: `tests/unit/snapshot_test.ts` (parse, visibility incl. epoch boundary,
  `Marks`), `live_compile_test.ts` (SQL pins for every live wrapper and both
  slim variants), matcher neutrality cases, footprint count-set cases
  (projection/order/include neutral; relation filter, distinct, groupBy
  by/having counted); `live_test.ts` steps "count reuse" (friend_ships, FULL
  identity: note update → slice-only statement + carried total; delete /
  filter-column update → re-count; groupBy under `count(note)`) and "redundant
  marks" (`concurrency: 1` + the slow place hog keeps the target waiting for the
  slot while a second write commits: one refresh, `last: true`, no follow-up,
  `deduped` bumped). Requires Postgres 13+ for live queries.

## Typed errors + observability (backlog B11/B12, 2026-09-05)

Two specs written and closed the same day, the first two items of the 2026-09-05
assessment (`plans/backlog.md`).

- **`specs/errors.md`** — `src/client/errors.ts` grows from one class to the
  hierarchy `CosmoError` → `NotFoundError` | `DatabaseError` → per-SQLSTATE
  classes (`UniqueViolationError`, `ForeignKeyError`, `NotNullViolationError`,
  `CheckViolationError`, `ExclusionViolationError`, `ConcurrencyError`,
  `DataError`). `mapError(schema, error)` resolves the server's `table_name`
  through a new `RuntimeSchema.tables` map (shadow tables → parent model),
  parses the constraint's columns from the English `detail` line (the server
  does not send them), and names unique groups / the primary key / the
  `belongsTo` relation only when **every** column resolved to a property. In the
  FK "referenced" direction the detail's columns are the parent's, so `props`
  stays empty and the relation is found through the child's `belongsTo` targets.
  Everything not in a listed class passes through unchanged (`unique.md`'s raw
  pass-through bullet superseded; `client-lifecycle.md` cross-references
  updated). Two facts the e2e suite taught: a `varchar(n)` overflow is
  **truncated** by the compiler's explicit cast, not rejected (the
  data-exception test uses a `smallint` overflow), and `sql.begin` rethrows the
  callback's error by identity, which is how `transaction.ts` tells a body error
  (already mapped, or the caller's own) from a `BEGIN`/`COMMIT` failure it must
  map itself.
- **`specs/observability.md`** — one statement runner,
  `execute.ts#runStatement(core, op, statement)`, is now the only place a cosmo
  statement is awaited: it times, counts into the per-client `Counters`
  (`metrics.ts`), maps the error, and fires `createClient({ onQuery })`. Text
  and params come from `cache.ts#describe`, which reads an `unsafe` dispatch's
  own text or renders a tagged fragment (cache off), unwrapping typed-parameter
  wrappers. `queryPromise(run, describe)` gives every lazy query `toSQL()`
  (compiles through the cache — the driver's `Query` executes only on `then`, so
  describing dispatches nothing). `client.$metrics()` snapshots statements, the
  cache's stats and the live counters (transactions/changes/marks in `live.ts`,
  refreshes/rides/suppressed in `subscription.ts`, outages, `lagMs` from the
  fork's `TransactionInfo.date` at iterator end). Type layer:
  `QueryPromise.toSQL()`, `CompiledSql`, `QueryEvent`, `Metrics`,
  `Client.$metrics()`, pinned at the end of `type-tests.ts`.
- Tests: `tests/unit/errors_test.ts` (every class and resolution branch over the
  unit fixture, `describe`, `toSQL` laziness);
  `tests/integration/errors_test.ts` (a real violation of each kind, in and out
  of `$transaction`, a write-skew serialization failure across two connections,
  a stream row error); `tests/integration/observability_test.ts` (hook events
  for reads/mutations/failure/stream/live, `toSQL` vs the driver's debug hook,
  `$metrics` including the live counters — which must wait for the temporary
  slot to stream before the wire write it expects to see).
- Docs: `docs/errors.md`, `docs/observability.md`; `from-prisma.md` gained the
  error-code and logging rows.

## The flaky "durable slot kept" (backlog B10, 2026-09-05)

`lifecycle_test.ts` failed `durable slot kept` about once in twelve runs
(reproduced: 1/12 on the committed test, and the mechanism caught in the act
with a probe). Neither suspect in the backlog item was it — no other file's
`DROP DATABASE` was involved (the file fails on its own), and the runtime never
drops a slot. **A `pg_replication_slots` row is not yet a durable slot.**
Postgres creates the slot ephemeral inside `CREATE_REPLICATION_SLOT` and
persists it only as the command returns (~25 ms here, ~90 ms after the first
`data` event); an ephemeral slot dies with its session. The test's gate —
`active_pid is not null` — was satisfied by that in-flight slot, so
`$disconnect()` ended the pool mid-command and Postgres took the slot with it. A
timeline of the whole bring-up, in case another gate ever needs one:

| t      | slot row | `active_pid` | `confirmed_flush_lsn` | `pg_stat_replication.state` | walsender query           |
| ------ | -------- | ------------ | --------------------- | --------------------------- | ------------------------- |
| +113ms | absent   | —            | —                     | —                           | (first `data` fires here) |
| +204ms | present  | set          | null                  | `startup`                   | `CREATE_REPLICATION_SLOT` |
| +210ms | present  | set          | **set**               | `startup`                   | `CREATE_REPLICATION_SLOT` |
| +217ms | present  | **null**     | set                   | —                           | (persisted, released)     |
| +221ms | present  | set          | set                   | `streaming`                 | `START_REPLICATION`       |

So both cheaper signals lie: `confirmed_flush_lsn` goes non-null while the slot
is still ephemeral, and `active_pid` drops back to null for a moment between the
two replication commands (which is a second latent flake — the instance- client
step asserted `active_pid != null` right after the same gate).
`pg_stat_replication.state = 'streaming'` is the discriminator, and it is now
the suite's one bring-up gate: `untilSlotStreaming` in
`tests/integration/
util.ts` (with `slotState`, replacing the two files' local
copies). Used by `lifecycle_test.ts` (both slot steps; the "released" poll now
asserts existence inside the loop, so a vanished slot fails where it happens)
and `durable_test.ts`, whose `end()` helper lost the bare `sleep(60)` that had
been masking the same race. After: 20/20 lifecycle runs and 8/8 durable runs
green.

Decided, and written into `specs/client-lifecycle.md` and `durable-slots.md`
("Creation"): the runtime does **not** grow a wait for the transport to finish
coming up. `$disconnect` during slot creation leaves no slot — the spec's
"before any live query" case one step later — because slot creation blocks on
the server for every running transaction, and a shutdown that can hang for
minutes is worse than a slot the next start recreates. A process exit in the
same window is unfixable anyway. `docs/durable-slots.md` says it in one clause.

## `lang` reaches through relations (backlog B9, 2026-09-04)

Writing `docs/i18n.md` found `lang` rejected on an untranslated model even when
an included relation was translated, so posts read through an author always
resolved in `defaultLang` — the runtime honors a top-level `lang` on any model;
only the types blocked it. Decided and landed: `lang` is live on a model when
it, or any model reachable from it through relations, has an `i18n` entry
(`specs/i18n.md` "lang reach"). `BaseClient` computes it once per registry as a
fixed point (`LangLive` in `src/types/client.ts`: translated keys, then every
key whose relation targets resolve to a live key, until nothing new joins), so
it costs N adjacency lookups, not a per-query walk. The never-block stays where
the knob is dead: a model reaching no translation table (`payment`, the views)
and every model of a client with no translated model. `$translations` /
`$deleteTranslation` stay bound to the model's own entry — `ModelClient` gained
a fourth parameter, `Translated`, defaulting to `HasI18n`. Pinned in the B9
section of `type-tests.ts`; cold `deno task check` 9.2 s → 9.3 s (noise).
`docs/i18n.md` now shows the author-in-Bengali read instead of the limitation.

## User-facing guides (2026-09-04)

`docs/` holds the guides item 4 asked for: `from-prisma.md` (backlog B6 — the
six Prisma-shaped guesses the specs reject, plus the rest of the surface
mapped), `live-queries.md`, `i18n.md`, `soft-delete.md`, `durable-slots.md`,
`custom-columns.md`, and `README.md` as the index. Decisions:

- **Snippets are real code, checked in CI.** `docs/check.ts` concatenates each
  guide's ```ts blocks (imports hoisted, `./x.ts` pointed at
  `examples/blog/src`, `cosmo` mapped to `src/mod.ts` through an import map on
  top of the repo's own `deno.json`) into `.docs-check/<guide>.ts` and
  `deno check`s it; diagnostics are mapped back to `docs/<guide>.md:<line>`.
  Rejections a guide demonstrates are written with `// @ts-expect-error`, so a
  guide fails the build both when a shown-accepted snippet breaks and when a
  shown-rejected one starts compiling. A `<!-- docs-check: skip -->` marker
  exempts a block that shows a file fragment. The probes must live under the
  repo root, not `$TMPDIR`: `deno check` resolves `node:` types and the driver
  through the config file's `node_modules`, and a config in a temp dir has none;
  the repo's `exclude` must not list `.docs-check/` either, because `deno check`
  silently skips excluded roots and reports success — the checker asserts every
  probe appears in the output.
- **The example is the guides' schema.** `examples/blog/` gained one custom
  column of each flavour (`Author.avatarUrl: Custom<string>`,
  `Post.ageDays: CustomSql<number, { asOf: Date }>`), configured through
  `defineCustom` in `src/custom.ts` and exercised by `main.ts` (select, where,
  orderBy with args; fixed `createdAt`s so `ageDays` is deterministic). No pin
  bump: the pinned cosmo already supports everything the example uses;
  `generate --check` passes against the regenerated artifact.
- **One type gap surfaced** (B9): `lang` was rejected on an untranslated model
  even when an included relation was translated. Closed the same day — see
  "`lang` reaches through relations" above.

## `sourceHash` fingerprints the extracted metadata (backlog B4, 2026-09-04)

`generate --check` went stale after Prettier or `deno fmt` touched the model
files: `sourceHash` was a content hash over the source bytes (entry + base +
imports), while `--check` already diffs the whole rendered artifact — so the
hash added exactly one thing, byte sensitivity. Decided (interview) and landed:
`sourceHash` is now sha256 over the canonical JSON (keys sorted, `undefined`
dropped) of the extracted models + enums (`generate.ts#hashMetadata`). A
formatter pass, a comment, or a compile-time-only edit (a narrowed `Json` shape
— the runtime routes the column the same way) leaves the artifact
byte-identical; a new column, relation, kind or enum member flips it stale.
`--check` keeps the full-text diff on purpose: a cosmo upgrade that changes the
emitted module is drift too. The field name and artifact version are unchanged
(the runtime never read the hash). `hashSources` and its path-relativity rule
(the 2026-09-03 CI fix) are gone — nothing path-dependent enters the digest.
Pinned by the round-trip test's four `--check` steps and
`tests/unit/generate_hash_test.ts` (insertion order, `undefined`, arrays).

## Relation targets at the type level (backlog B1, 2026-09-04)

The first typed consumer found that authored semantics did not cross relations
in the types: `pull` emits relations against `*Base` interfaces, so
`include: { Posts: { select: { title: true } } }` failed when `title` was a
translated column declared on the entry model. Decided (interview) and landed:

- **Resolve once, at the client boundary.** `ClientModel<M, K>`
  (`src/types/client.ts`) rewrites every relation member of a registered model —
  `Ref`, `Self`, `Through`, DiscMap values, per union member, `null` kept — to
  the registered entry model, recursively and lazily. `BaseClient`, the view
  clients, the transaction clients and the Custom registry all build on it; the
  17 relation-traversing sites in `inputs.ts` and `ModelClient` are untouched.
- **Structural match, unique or fall back.** The target becomes the one
  registered `withRelations` type assignable to it. None (an unregistered table)
  or several keep the declared base — today's behaviour — and the entry-file
  redeclaration is the documented escape hatch. A tie needs two entry models
  both assignable to one base, i.e. identical columns _and_ relations (relation
  keys and targets take part in the check), pinned by `TieModels` in
  `tests/models.split.ts`.
- **`ClientModel` is public** so a row type can be named precisely.
- **Check-time budget held after one fix.** Cold `deno task check`: 8.3 s → 8.7
  s; tsc instantiations on the type suite 751K → 855K. The first cut hit TS2589
  (6.1M instantiations, 22 s) at `defineCustom` alone: while `D` is still being
  inferred, the naked `Deps extends Select<Model>` in `CustomResolver`'s rows
  type is a deferred conditional whose constraint TS computes by substituting
  the whole `Select` of the resolved model — the entire schema graph. The tuple
  form `[Deps] extends [Select<Model>]` defers without the substitution; the
  Custom registry also reads keys and args from the raw registration and only
  rows from the resolved model.
- **Proof.** `tests/models.split.ts` is the pull/entry split as a fixture
  (translated columns, narrowed Json, DeletedAt, Custom, through relations, a
  polymorphic target, a tie and its escape hatch); the B1 section of
  `type-tests.ts` pins include/select/where/orderBy/nested writes/results
  against it. `examples/blog/` dropped its three redeclarations and runs
  unchanged on Node and Deno.

## What CI found on the example (2026-09-03)

The `example` job's first run failed at "Schema round-trip is current":
`generate --check` called the committed artifact stale although `pull` had
reproduced the base file byte for byte. Cause: `hashSources` fed **absolute**
file paths into `sourceHash`, so an artifact was only "current" in the directory
it was generated in (`/home/ibrahim/…` vs `/home/runner/…`). Paths now enter the
digest relative to the entry file's directory (`specs/cli.md`), pinned by the
round-trip test's "--check agrees from a different checkout path" step. Backlog
B4 (formatter-induced staleness) was a different cause, closed 2026-09-04. The
fixed job's first green run (`09683f1`) also closed B8: the example's Deno leg
now runs on upstream Deno in CI, not only on the local compatible runtime.

Landed the same day from the backlog: **B2** (`SubscriptionData<S>` /
`SubscriptionQuery<S>` exported from the type layer, branched per surface
because inference through the bare `Subscription` shape yields `unknown` for
`PaginatedResult`) and **B3** (singular scaffold names:
`User extends
UsersBase`, `user: ModelEntry<User>`; collisions keep the literal
name; `tests/unit/naming_test.ts` pins the rule table).

## What Node parity found (2026-09-03)

- **`sql.end()` hangs on Node after a refused connection.** `cosmo pull` against
  an unreachable URL exited 13 with no message on Node (Deno:
  `cosmo:
  … ECONNREFUSED`, exit 1). Cause, in the driver: `pull` opens two
  connections (`Promise.all` of the two introspection queries); the first
  refusal rejects and `end()` runs while the second is still connecting, so its
  `end()` parks on a promise only `terminate()` settles — and a connecting
  socket that then dies goes through `closed()` → `onclose()` without ever
  settling it. Deno's `node:net` delivers both refusals before `end()` runs,
  which is why the Deno suite never saw it. Fixed in the fork (`../postgres`,
  `src/connection.js#closed`: settle a pending `ended` when nothing is left to
  do; regression test "End settles while a connection is still failing to
  connect"). Released as fork `v3.7.3` (`0aa3dda`) and pinned in `package.json`
  the same day; the `e2e-node` job runs against it.

## What the dogfood found (2026-09-03)

`examples/blog/` is the first consumer outside `tests/`. The runtime passed
every step on the first run, on both runtimes; the friction was all at the edges
the e2e suite cannot see (it drives the client untyped and never installs the
package). The findings are tracked as items in **`plans/backlog.md`**: the
type-level relation-target gap (B1, landed 2026-09-04), the private-repo install
path (B5), plural scaffold names (B3), formatter-induced artifact staleness (B4,
landed 2026-09-04), the subscription payload utility type (B2), and the
Prisma-shaped guesses that need a guide (B6).

Confirmed good: `node src/main.ts` runs the Deno-style source unchanged (Node 26
type stripping + `.ts` import extensions); `pull` is byte-for-byte idempotent;
`generate --check` catches drift; `subscription-setup` is idempotent; the
`cosmo` bin, `exports`, and `dist/` types all resolve for tsc and for Deno
through `nodeModulesDir: manual`.

## Post-M4 spec-audit fixes (2026-08-21)

A full specs-vs-implementation audit found three unimplemented obligations; all
three are fixed and gated:

- **lang→regconfig mapping** (`full-text-search.md` runtime notes): `pull`
  parses the generated expression's `to_tsvector` config args
  (`pgtypes.ts#parseTsVectorConfig` — `'name'::regconfig` literal, or a per-lang
  `CASE` with its ELSE default; disagreement/unrecognized shapes record nothing)
  into the cache and `ColumnMeta.config`/`configs`; translated vectors read
  their pull facts through the shadow table's cache (`extract.ts`
  I18nExtraction.shadowCache). Query building (`where.ts#tsQuery`, used by the
  `query` operator and rank `orderBy`) passes the resolved lang's config to
  `websearch_to_tsquery`; no recorded config defers to the server's
  `default_text_search_config`. The fixture's `articles_i18n.search` now maps bn
  → 'simple' with default 'english', and read_test pins the stemming difference
  per lang.
- **`pageSize: 0` embeds record their footprint** (`query-compilation.md` edge
  cases): the constant-`'[]'` shortcut now records the relation's target (and
  through) tables so a live subscription still invalidates on them
  (`compile.ts`, live_test step).
- **Cursor pagination on PK-less models throws** (`metadata.md` edge cases):
  `compile.ts#requireCursorPk` guards both the plain and live cursor compilers
  with a CosmoError naming the model (read_test + live_test misuse entries on
  `apiKey`).

The audit's spec-vs-implementation deviations were resolved by amending the
specs to the implemented (and pinned) behavior: live `groupBy` rides
`PaginatedResult` (`subscriptions.md`), `distinct` excludes tsvector/custom keys
while `by` stays unguarded (`full-text-search.md`, `custom-columns.md`), the
i18n fallback tiebreak is smallest-`lang` not "oldest" (`i18n.md`),
`createClient` samples say `connection` (`metadata.md`), `sourceHash` drift
detection is `generate --check` only — no runtime hook (`metadata.md`), and
unique-violation errors are blessed as raw driver pass-through, no `P2002`
wrapper (`unique.md`).

Follow-ups on the audit's minor findings: the compiled-statement/decode-plan
cache is now on the plan's Deferred list and `query-compilation.md`'s runtime
note states the actual contract (per-statement alias counter ⇒ stable SQL text ⇒
the driver's prepared statements cache; the app-side cache needs a
value-placeholder refactor) — determinism itself is pinned by a read_test step
asserting identical SQL text across parameter values. Type-tests gained the two
unexercised claims: `FKey<UUID>`/uuid-keyed relations (synthetic
`UuidNode`/`UuidEntry` pair) and bare `Geometry` + `GeometryCollection`
(synthetic `GeoBag`). The "head-of-line safety" acceptance item stays untested
by design — structural (the stream consumer has no awaits/SQL), documented in
`live.ts`'s module header.

## What M12 delivered

- Spec: `client-lifecycle.md` (binding) — `client.$disconnect(options?)` and the
  one-error-per-outage rule for the live transport.
- `src/types/client.ts`: `Client<M, L>` gains
  `$disconnect(options?: { timeout?: number }): Promise<void>`; pinned in
  `tests/type-tests.ts` (present on the client, `@ts-expect-error` on
  `TransactionClient`).
- `src/client/mod.ts`: `$disconnect` — destroy every live subscription (the
  `LiveContext` now tracks them), `engine.stop()`, then `sql.end({ timeout })`
  only when `createClient` built the instance from a URL (ms → the driver's
  seconds); a caller-supplied `Sql` is left alone; idempotent through one shared
  promise.
- `src/client/live.ts`: keeps the fork's subscription handle; `stop()`
  unsubscribes this engine's consumer and flips `stopped` (a subscribe on a
  disconnected client throws `CosmoError` at registration, via `assertOpen()` in
  `BaseLive.start`); a subscribe that resolves after `stop()` (an instance
  client disconnected before its transport came up) releases the consumer at
  once. `onStreamError` forwards the first failure of an outage as one
  `CosmoError` ("replication stream lost (…) — reconnecting; live results lag
  until the stream is back", driver error as `cause`) and drops the rest until
  `onSubscribed`.
- **Fork release v3.7.2** (`../postgres` 7dda2d6, pinned; was v3.7.1): the array
  parser decodes an unquoted `NULL` element as `null` (was `NaN` / `'NULL'`, the
  M3-era quirk); the quoted literal string stays `"NULL"`. Cosmo pins the decode
  in `mutation_test.ts` next to the literal pin.
- Tests: `tests/integration/lifecycle_test.ts` (3 steps: URL client — destroy
  events, durable slot kept and released, `CONNECTION_ENDED` on a plain query,
  the cosmo error on a live query, idempotence, `timeout`, disconnect before any
  transport; instance client — the caller's pool answers and the stream stays
  active until their `end()`, plus disconnect before the transport came up). The
  live and durable suites' walsender-kill steps assert exactly one `error` per
  subscription with the cosmo wording (durable: the driver error as `cause`).
  Coverage gate: 100 % line+branch, unchanged.
- Node verified end-to-end: `dist/mod.js` — subscribe, `$disconnect`, return
  from the top level ⇒ the process exits on its own (exit 0, < 1 s).

## Decisions the specs don't pin (made in M12 — flag in review if disliked)

- **`stop()` does not sweep timers**: `$disconnect` destroys every subscription
  first, and `unregister` clears each timer; a sweep would be dead code under
  the coverage gate. The spec's order of operations is the guarantee.
- **After `stop()`, `ensureTransport` is not guarded**: registration is —
  `assertOpen()` runs before a subscription joins its share group, so nothing
  can reach the transport on a stopped engine.
- **Node smoke and the slot**: a `$disconnect` issued right after the first
  `data` (before the transport finished coming up) never creates the durable
  slot — the spec's "disconnect before any live transport" case; the e2e suite
  waits for the slot to be active before disconnecting to pin "kept".

## What M11 delivered

- Spec: `durable-slots.md` (binding), amended during the build for one thing:
  `--drop-slot` runs alone (no publication/identity work in that invocation).
- **Fork release v3.7.1** (`../postgres` 275b88f, pinned; was v3.6.1):
  `onsubscribe({ slot, resumed })` on every connect, and an invalidated slot
  (`wal_status = 'lost'`, PG ≥ 13) is dropped and recreated at the current
  position with `resumed: false` instead of retried forever. The new tests
  exposed a pre-existing reconnect bug, fixed alongside: `reestablish()` never
  refreshed `connection`, so a `subscribe()` after a reconnect re-installed the
  stream that had just closed and `drop()` then failed with COPY_IN_PROGRESS.
  Fork tests: resumed reporting across a walsender kill for a temporary and a
  durable slot side by side (the durable one replays the gap), and invalidation
  driven by `ALTER SYSTEM SET max_slot_wal_keep_size = '1MB'` + `pg_switch_wal`
  - `CHECKPOINT`, recovered by recreation.
- `src/client/mod.ts`: `subscribe.slot`; `resolveSlot` — configured name, else
  the postgres() instance's own `slot` option, else null (temporary); the fork's
  `[a-z0-9_]{1,63}` rule and an instance/config mismatch are `CosmoError`s at
  `createClient`.
- `src/client/live.ts`: `LiveOptions.slot`; `start()` verifies nobody holds the
  slot (`pg_replication_slots.active_pid`; `CosmoError` naming the pid) before
  passing `{ slot }` to `sql.subscribe`; `onSubscribed(info)` marks all stale on
  a reconnect only when `!info.resumed`. The consumer's promise was already the
  ack shape (marks placed before it resolves) — now load-bearing, documented at
  the subscribe call.
- `src/cli/subscription.ts` + `main.ts`: `--drop-slot <name>` — missing ⇒
  reported, exit 0; active ⇒ `CliError` with the holder's pid; else
  `pg_drop_replication_slot`.
- Tests: `tests/integration/durable_test.ts` (6 steps: configuration checks
  incl. adopting an instance-level slot; a resumed reconnect replays the gap —
  the affected subscription refreshes, the unaffected one stays quiet; a
  recreated slot resets every subscription; one consumer per slot; the
  process-restart replay; `--drop-slot` removes what `sql.end()` kept);
  `subscription_test.ts` gained the three `--drop-slot` steps. Coverage gate:
  100 % line+branch over `src/cli` / `src/runtime` / `src/client`, unchanged.
- Node verified end-to-end: `dist/mod.js` on a durable slot, walsender
  terminated, write in the gap ⇒ only the affected subscription refreshes.

## Decisions the specs don't pin (made in M11 — flag in review if disliked)

- **The slot check at transport start is a catalog query**, not the fork's
  error: the fork's `START_REPLICATION` on a held slot fails with `55006` and
  its reestablish loop retries forever, forwarding each attempt to `onerror`;
  one `pg_replication_slots` read before subscribing turns that into a single
  loud `CosmoError` with the pid. The check is a snapshot — a holder arriving
  between the read and `START_REPLICATION` still lands in the fork's retry loop
  (transport errors on every subscription, as before).
- **`max_replication_slots` exhaustion is not e2e-tested** (needs a server
  restart to reconfigure); the spec's edge case relies on the fork forwarding
  the `53400` to `onerror`, which the existing transport-error path surfaces.
- **e2e harness for the gap**: terminate the slot's own walsender
  (`pg_terminate_backend(active_pid)`), poll until `active_pid is null`, then
  write — deterministic "committed while nobody listens". The recreate step
  loops terminate + `pg_drop_replication_slot` until a drop lands before the
  fork's reconnect wins the race.
- **`--drop-slot` runs alone.** Creating a publication as a side effect of a
  drop would be surprising; the spec now says so.
- **e2e harness `DROP DATABASE` retries on `55006`** (`util.ts#dropDatabase`): a
  client ending its stream closes the socket, but the walsender releases its
  (temporary or durable) slot only as it exits, and `DROP DATABASE` checks for
  active slots before `WITH (FORCE)` terminates anything. The race was always
  there; fork 3.7.x's teardown (which forwards `{ timeout: 0 }` instead of
  dropping it) ends the connection fast enough to lose it — three suites (live,
  membership, suppress) failed at teardown on the first gate run with every step
  green.
- **Fork test recipe** (not in CI docs): a throwaway `postgres:16` container
  with `POSTGRES_HOST_AUTH_METHOD=trust` and
  `-c wal_level=logical -c max_prepared_transactions=100`, run with
  `PGHOST=127.0.0.1 PGPORT=<port> PGUSER=postgres node tests/index.js`. Four
  upstream tests hardcode port 5432 or a unix socket and the SSL test needs
  server certs — environmental, skipped locally; everything else (262 tests)
  passes. The harness's `ot` (only) works for a single test at a time.

## What M10 delivered

- Spec: `class-statics.md` (binding), amended during the build for the one thing
  TS forced (see decisions): the definer is curried —
  `const define = defineCustom<Models>()` once, then
  `static cosmo = define('user', { … })` — and `customFrom(...sources)` takes no
  `M`. `custom-columns.md`'s "a runtime should infer Deps per entry" note now
  points at `defineCustom` as that function.
- `src/cli/classes.ts`: every emitted class opens with
  `static readonly cosmoModel = '<key>' as const;` + blank line — the one
  non-erased member. Pinned in `classes_test.ts` (full fixture + naming fixture;
  the emitted file still `deno check`s and is fmt-clean untouched).
- `src/types/client.ts`: the registry entry is now
  `CustomEntry<Model, Resolvers>` with the resolver map as a seam; exported
  `ModelCustomConfig<M, K>` (= `CustomConfig<M>[K]`), `CustomStatics<M, K>`,
  `CustomSource`, `CustomFrom<S>` (per-source contributions intersected via
  `UnionToIntersection`; a bare shape class contributes `Record<never, never>`,
  not `unknown`), `CustomDeps<M, K>`, `DefineCustomConfig<M, K, D>`,
  `CustomDefiner<M>`. Deps inference: `const D` inferred through a reverse
  mapped type (`PreciseResolvers`, homomorphic in `D`), `Writable<X> & X` to
  hand `CustomResolver` plain (non-readonly) deps while keeping its constraint
  provable.
- `src/client/custom.ts` (new): `defineCustom<M>()` (identity definer) and
  `customFrom` (statics path for functions / `{ cosmoModel | cosmo }` objects,
  object path otherwise; `CosmoError` on a duplicate model or a `cosmo` block
  without `cosmoModel`, naming the class). Exported from `src/client/mod.ts` and
  `src/mod.ts`.
- Tests: `tests/type-tests.ts` M10 section (deps-typed rows inline, every
  registry rejection reproduced inside `define`, the empty slice for a
  custom-less model, `CustomStatics`, `customFrom` completeness/bare/missing-key
  pins, `CustomFrom` equals the `Pick`); `tests/unit/custom_test.ts` (key
  collection, source order, inheritance and override, bare/undefined
  contributions, statics objects, duplicate and missing-key errors incl. the
  anonymous-class wording); `classes_test.ts` new step — subclasses of the
  emitted classes + `customFrom` (classes, mixed, object forms) drive three
  clients over the seeded fixture and return identical Custom + CustomSql reads;
  the duplicate and missing-key errors at runtime. Coverage gate unchanged.

## Decisions the specs don't pin (made in M10 — flag in review if disliked)

- **Curried definer, key as a value** (the spec had the key as a type argument,
  `defineCustom<Models, 'user'>(block)`): TS infers all of a call's type
  arguments or none, and the deps map has to be inferred to give deps-typed rows
  — the spec's headline promise. With the original shape, rows would have been
  the PK row (the registry seam) and the spec's own `row.FriendShips.length`
  example would not compile. Verified by probe: the self-referential form
  (`R extends ResolversShape<Model, R>`) also fails — the whole resolver literal
  is non-inferrable in pass one because the `resolve` arrows are
  context-sensitive, so `R` falls back to its constraint and rows come out
  `never`.
- **`customFrom` takes no `M`** (spec had `customFrom<M>(...)`): same partial-
  inference limit; the contributions are structural and `createClient` checks
  them against `CustomConfig<M>` anyway. Consequence: an inline object source
  has no contextual type — type its slices with `define` (or
  `CustomConfig<Models>['user']`); documented in the spec.
- **`const D` + `Writable`**: without `const`, `true` in deps widens to
  `boolean` (the contextual type in pass one is the unresolved `D[Col]`) and the
  deps fail the Select check; `const` leaves the literal `readonly`, which
  `Result` would propagate into rows — stripped via `Writable<X> & X` (functions
  pass through; the intersection keeps the constraint provable where
  `Writable<X>` alone does not).
- **Statics objects are sources too**: a plain `{ cosmoModel: 'user', cosmo }`
  is read like a class (the runtime takes the statics path for any function and
  for any object carrying a `cosmoModel` or `cosmo` key — not on class-ness), so
  hand-written statics need no class.
- **Undefined slots are skipped**: `static cosmo = undefined` and
  `{ place: undefined }` contribute nothing rather than claiming a key.

## What M9 delivered

- Spec: `statement-cache.md` (binding) — two runtime clarifications folded in:
  shape keys keep object keys in insertion order (the compiler's traversal
  order), and the key is computed in two stages (structure bucket → per-entry
  shape key over the compile's recorded value paths). No type-layer changes, no
  SQL text changes (every existing unit pin unchanged).
- `src/client/context.ts`: the value primitive
  `param(ctx, path, value,
  { transform? })` (+ `params` for composites,
  `constant` for shape constants, `langParam`/`markLang` for the resolved lang,
  `asConstant` for client-config subtrees such as Custom dep queries). Outside
  recording it returns the transformed value; in recording mode a `Placeholder`
  and a value-path trie entry. `colRef` flags CustomSql reaches as `bypass`.
  `Ctx.langFromQuery` distinguishes a query lang (value at `['lang']`) from the
  client default (constant).
- `where.ts` / `payload.ts` / `compile.ts` / `agg.ts` / `mutate.ts`: every value
  interpolation routed through `param` with its query path threaded down (`at`);
  `compileCreate` reads `skipDuplicates` off the row query (stream rows carry
  it). ~330 template sites, gated.
- `src/client/cache.ts` (new): `structureKey` / `shapeKey` walkers, default
  markers (type class; numbers split by sign/0/1), a renderer mirroring the
  driver's `stringify` (classes learnt from probe instances — the package export
  map hides `src/types.js`), extraction (`readPath`, contract-violation throws),
  `StatementCache` (buckets + LRU, `run` with miss-time extraction self-check,
  shadow compare on hits, environment signature per entry), `compileThrough`
  (legacy path when off), `deepEqual`/`deepFreeze`, `attachCache`/`cacheOf` for
  test inspection.
- Dispatch: `model-client.ts` (every verb, `$translations`,
  `$deleteTranslation`), `stream.ts` (matcher find + per-row mutations),
  `subscription.ts` (`compile(query, register)` — registration compiles carry
  the footprint as a byproduct, refresh compiles are a distinct op),
  `execute.ts` (`ClientCore.cache`, `mutationEnv` = the watched written tables),
  `mod.ts` (`cache: { statements?: number | false; shadow? }`, default 512,
  shared by every transaction scope). Hits and misses alike execute
  `sql.unsafe(text, values, { prepare: true, simple: false })`.
- Tests: `tests/unit/cache_test.ts` (new, 27 tests: keys, markers, every surface
  miss→hit under shadow, list length vs. sign/page/pageSize splits, lang
  markers, JSON mode by type, LRU, off switch, CustomSql and uncanonical bypass,
  mutation environment, freezing, shadow mismatch messages, extraction contract,
  renderer, deepEqual, the hit-cost microbenchmark);
  `tests/unit/param_gate_test.ts` (new: TypeScript-checker gate over the six
  compiler modules — every `${…}` in a sql template must be a fragment, an
  identifier, a `never`-typed binding or a `sql.array` shape path);
  `tests/unit/util.ts#render` now cross-checks the cache renderer against the
  driver's `stringify` on every SQL pin. e2e: `CACHE_OPTIONS` in
  `tests/integration/util.ts` (`COSMO_SHADOW_CACHE=1` ⇒ shadow) on all 22
  clients, set by the `test` / `test:coverage` tasks — the whole corpus runs as
  the equivalence proof (zero mismatches); `live_test.ts` +1 step (refresh is a
  hit: compile counter unchanged, statement text identical). Coverage gate: 100%
  line+branch over all 35 gated files (193 tests / 178 steps, the whole corpus
  under `COSMO_SHADOW_CACHE=1`), no new coverage-ignore ranges.
  `deno task check`, `pnpm run build`, `deno lint`, `deno fmt --check` clean.
- Measured on the dev machine (unit fixture, three-level `findMany`): compile ≈
  260µs, hit ≈ 12µs (structure key 3µs, shape key 3µs, `unsafe` 1µs).

## Decisions the specs don't pin (made in M9 — flag in review if disliked)

- **Insertion-order keys** (spec said sorted): sorted keys would make the key
  coarser than the SQL text (`{a, b}` and `{b, a}` compile to different conjunct
  orders), and shadow mode would flag every such hit. Callers that vary key
  order get two entries, never a wrong one.
- **Two-stage key with a self-defining shape**: what the compiler binds via
  `param` is a value; everything else it read is literal in the key. A missed
  `param` site is therefore a fragmentation bug, not a correctness bug — the
  gate test and the miss-time extraction self-check make it a loud one.
- **Booleans share one marker; numbers split into `<0`, `0`, `1`, other; JSON
  filter samples split by type** — exactly the classes the compiler's text
  decisions read (`take` sign, `page = 1`, `pageSize`/`skip = 0`, JSON mode
  inference). `where: { id: 1 }` and `where: { id: 2 }` are two entries.
- **JSON write values split the _bucket_ by their structure** (the structure key
  descends into them before any compile can say they are values) — a known
  fragmentation for `data: { profile: <varying shape> }`, bounded by the LRU.
- **`statements: false` keeps the legacy path** (tagged fragment, no recording,
  no rendering) as an escape hatch; `shadow` and the on path share one execution
  route (`sql.unsafe`, prepared, extended protocol — `unsafe`'s defaults would
  have been unprepared and, parameterless, simple-protocol).
- **Own renderer instead of importing the driver's `stringify`**: the fork's
  export map does not expose `src/types.js`; the renderer mirrors `stringify`
  for the compiler's fragment subset (Query, Identifier, Parameter, raw values;
  Builders throw) and is pinned equal to the driver on every unit SQL pin.
- **Miss-time extraction self-check always on** (not just in shadow): the values
  extracted along the recorded paths must equal what the compile bound, so a
  wrong path fails on the first compile of a shape rather than on a later hit.
- **`constant()` is a type-level declaration** for shape-constant parameters
  (metadata literals, internal aliases, caps); the gate accepts `never`.
- **Benchmark bar under coverage instrumentation is 20%** (10% bare, as the spec
  says): instrumentation taxes the branch-dense hit path harder than the
  allocation-bound compile.
- **Custom dep relation queries compile as constants** (`asConstant`): they are
  client config, not query input, so their values embed as constants and
  register no paths.

## What M8 delivered

- Spec: `subscription-selfwrite.md` (new, binding) — the v2 upgrade
  `subscriptions.md` reserved: mutation-chain row images routed at commit
  through the same trie/matcher path. `subscriptions.md`'s non-goal and decision
  rows now point at it; plan gained M8. No type-layer changes.
- `src/client/mutate.ts`: under `Ctx.selfWrite` (a watched-table predicate +
  cap), `closeSingular`/`closeCount` append **image columns** per written table
  × kind — `ins` (insert CTEs), `new`/`old` (an update CTE and the `sel` CTE
  that addressed it; `Write.old` records the pairing), `upd` (updates with no
  pre-image: on-conflict upserts, connect FK re-points), `del` — each
  `jsonb_agg(to_jsonb(s))` over the `union all` of the group's CTEs,
  `limit cap + 1`. `CompiledMutation.images` + `cap`. Plain contexts compile
  byte-identical M3 SQL (unit pins unchanged).
- `src/client/execute.ts`: `SelfWriteContext { watched, cap, push }` on
  `ClientCore`; `ctxFor` threads the predicate; `executeSingular`/
  `executeCount` return `{ row | count, images }` with `rows: 'over'` past the
  cap. `model-client.ts` pushes images to the scope that ran the statement (the
  adopting transaction's for batch `$transaction`, else the core's).
  `query-promise.ts` threads the sink through adoption.
- `src/client/transaction.ts`: a per-transaction buffering scope for all three
  forms, flushed after COMMIT (callback return, batch completion, manual
  `$commit`), dropped on throw/`$rollback`. `stream.ts` buffers per stream and
  flushes at its commit.
- `src/client/live.ts`: `watches(key)`; `selfWrite(images)` groups by table,
  floors tables over the cap or without metadata (`markStale` on every reg),
  else routes `imageChanges(...)` — a pure exported function pairing `new`/`old`
  by key (unpaired post-image ⇒ insert, orphaned pre-image ⇒ delete), `upd` ⇒
  update with `old: {}` (every consumer reads the empty old side as doubt) —
  through `routed()` + `matchChange` under a synthesized all-columns identity,
  marking directly (no xid buffering: the images are the committed transaction).
- `createClient({ subscribe: { selfWrite (true), selfWriteCap (256) } })`.
- Tests: `selfwrite_test.ts` (new, 7 steps, on a client whose publication does
  not exist so every observed refresh is the fast path's): all singular verbs
  with statement-count proofs (write + one refresh), trie routing of images
  (equality, membership outside-parent, an update moving a row between parents
  marks both lists via the pre-image, bulk forms per row), cap ⇒ table floor,
  `$transaction` callback/batch/manual commit-vs-rollback timing,
  `MutationStream` finish vs abort, `selfWrite: false`, and a replication-live
  client pinning one coalesced refresh per self-write. Unit: `mutate_test.ts` +1
  (image-column SQL pins, kinds per shape, watched-only, plain),
  `selfwrite_test.ts` (new: pairing, key-change split, `over` skipped, the doubt
  encoding through `matchChange`). Coverage gate: 100% line+branch over all 34
  gated files (166 tests / 177 steps), no new coverage-ignore ranges.
  `deno task check`, `pnpm run build`, `deno lint` and `deno fmt --check` clean.

## Decisions the specs don't pin (made in M8 — flag in review if disliked)

- **Images only for watched tables, decided at compile time** — a subscription
  registering between compile and commit is covered by replication (sound, only
  the latency benefit is lost for that write).
- **`to_jsonb(s)` per CTE row, then `union all`** rather than `union all` of the
  CTEs' columns: `sel` CTEs carry `__toid`/`__tid`/`__tr_*` extras that differ
  per update, and a column-count mismatch would break the union.
- **The cap is a parameter** (`limit $n`), so the mutation SQL text stays stable
  across cap values (prepared-statement cache).
- **No image for `$deleteTranslation`** (replication covers it) and none for the
  count-only `sel` of a no-op update (an update whose data touches only
  translated columns writes no parent row ⇒ no parent images; the shadow upsert
  images as `upd`).
- **Test client design**: a nonexistent publication makes "quiet" assertions
  deterministic (no replication can ever mark), so the suite proves the fast
  path in isolation with 200ms silences instead of stream barriers.

## What M7 delivered

- Spec: `subscription-membership.md` amended to the built (and pinned) behavior
  where the build found the draft unsound or underspecified: through far targets
  key on the **join rows'** far values (a per-parent lateral over the join
  table), polymorphic arms are selected by the **parent's** discriminator (null
  children still key), i18n shadow membership applies to any level — root
  included — whose `where`/`orderBy`/`distinct` read no translated prop, and the
  race floor covers the **issued→resynced** window (a sub-window of `running`).
  No type-layer changes.
- `src/client/compile.ts`: with `ctx.membership`, `buildProjection` injects
  every hop's parent-side join columns (and the polymorphic discriminator, and a
  translated level's PK) as internal props via the hoisted `internalFor`, adds
  one `jsonb_agg(far)` lateral per through far pair, and records
  `RowPlan.membership: KeySource[]` (`decode.ts`) — alias, child column meta,
  list/arm flags, hop path. Custom-resolver relation deps are hops too;
  `pageSize: 0` embeds and family-mismatched pairs emit nothing.
- `src/client/footprint.ts`: `extractMembership(plan, rows)` walks the raw rows
  level by level (nested rows as the next parent level, polymorphic children per
  arm plan), skipping NULL join keys, doubting on non-canonical values;
  `membershipSignature` (canonical sorted text) drives the change-detected
  resync; `levelReadsShadow` is the shadow eligibility rule. `context.ts#colRef`
  records the shadow table as a scope the first time a model scope reads it
  (single-scope rule applies to shadows).
- `src/client/subscription.ts`: `BaseLive.resync(epoch, compiled, raw)` runs
  after the statement returns and before any finish (leader and riders): per
  eligible table (footprint scopes === 1, registered) it drops conjuncts whose
  column the base registration already pins, sums keys against `membershipCap`
  (warn once per subscription, floor), compares signatures, and hands the engine
  only the changed tables as `RegChange { reg, floor }`. `buildTables` bumps an
  epoch and resets the synced state (re-registration is at the floor); a refresh
  compiled before a move never resyncs the new registration. Row surfaces expose
  `CompiledRefresh.rows(raw)` (the cursor drops its peek row);
  count/aggregate/groupBy have none.
- `src/client/live.ts`: `expose(id)` before the statement is issued,
  `resync(query, changes)` swaps tries incrementally and maintains per-table
  floor holders, `routed()` unions exposed holders (at their static
  registration) into the trie's subset at consume time — allocation-free when
  nobody is exposed; `run()`/`endRide` close the window.
  `matcher.ts#
  buildTableInfos` synthesizes shadow-table infos (parent FK = PK
  meta under the shadow column name, lang as string, shadow-resident props).
- `src/client/trie.ts`: incremental `set`/`delete` — remove along the previous
  registration's paths with pruning, insert along the new ones, counts per
  column maintained, rebuild only when the derived discriminant order changes;
  empty key sets create no nodes. Fresh rebuild ≡ incremental structurally
  (randomized unit parity).
- `createClient({ subscribe: { membership (true), membershipCap (256) } })`.
- Tests: `membership_test.ts` (new, 12 steps, three extra clients for cap /
  opt-out / suppression); `live_test.ts` client opts out (`membership:
  false`)
  so the M4–M6 floors stay pinned; `trie_test.ts` +3 (empty set, no-rebuild
  resync, incremental parity); `footprint_test.ts` +10 (extraction shapes,
  signature, shadow eligibility, compile injection per hop kind incl. a
  polymorphic `note` model added to the unit fixture); coverage gate 100%
  line+branch over all 34 gated files (161 tests / 170 steps) with one new
  coverage-ignore (`subscription.ts`, extractor doubt path). Merged to main at
  close (`83380e8`), milestone branches deleted; `deno task check`,
  `pnpm run build`, `deno lint` and `deno fmt --check` clean.

## Decisions the specs don't pin (made in M7 — flag in review if disliked)

- **Membership on by default**; the M4–M6 acceptance matrix runs with
  `membership: false` (its "belongsTo unpinned ⇒ refresh" and similar floor pins
  are exactly what M7 removes), the new suite pins the precise side.
- **Exposure window instead of `running`**: the floor applies from statement
  issue to resync only — a change consumed before issue committed before the
  snapshot and is visible to it — so refreshes queued for a concurrency slot
  keep precise routing. Riders are exposed with their leader.
- **Resync before finish** (not before emit): finishes may mutate raw rows, and
  the extractor reads raw rows. The spec's "slow resolver" race test therefore
  had to become a slow _statement_ (CustomSql `pg_sleep`) to land a write inside
  the window.
- **The epoch guard is tidiness, not the soundness argument**: a stale resync (a
  refresh compiled before a `patch()`, or a rider moved mid-ride) would only
  ever be followed by the move's own refresh (`rerun`), whose snapshot sees
  every change consumed before its statement was issued and whose exposure
  covers the rest — so even without the guard nothing is missed. The guard keeps
  the stale rows off the new registration anyway (leader side; riders resync
  under their current epoch).
- **Static pin wins by column**: a membership conjunct on a column the base
  registration already constrains (M6 propagation or a nested `where` on the
  join column) is skipped rather than intersected — sound alone, no churn.
- **Cap counts the sum of keys** over a table's membership conjuncts (one per
  join column; composite joins are rare). Crossing back under the cap regains
  membership silently; the warning is once per subscription lifetime.
- **NULL join keys contribute nothing** (an equality join never matches NULL); a
  polymorphic discriminator outside the map keys nothing.
- **Through far set = join rows, FK-backed**: without FK constraints a dangling
  far value keys a nonexistent target — sound (over-approximate); the reverse (a
  far value missing from the set) cannot happen because the set is read from the
  join table itself.
- **Shadow eligibility is structural** (`levelReadsShadow` over the level's
  `where`/`orderBy`/`distinct`), emitted whether or not the lateral ends up used
  — an unused shadow is simply not in the footprint, and the subscription
  ignores sources on unregistered tables.
- **Trie empty sets create no nodes** (and `insert` returns early), so pruning
  parity with a fresh rebuild is exact; the "duplicate conjunct" intersection
  branch stays coverage-ignored (the static-pin skip keeps it unreachable).
- **Polymorphic arms sharing a target count as one scope**
  (`context.ts#
  newScope(…, countScope)` / `relationJoin`, threaded from
  `buildRelationValue` through `buildToOneLateral`): the fixture's `Comment` +
  `legacy-note` arms both hit `comments`; the hop emits one unioned conjunct, so
  the second arm is not a second role. Without this the single-scope rule
  floored every polymorphic table with aliased arms.
- **Update precision needs the join column in the identity**: under the default
  PK identity an update's old FK is invisible, so the trie doubts and routes
  every child update (M4 semantics — inserts/deletes narrow). The suite sets
  `REPLICA IDENTITY FULL` on the tables whose updates it asserts quiet;
  production gets the same from `--tenant-key`. Not an M7 regression, but the
  first place the floor-vs-precise difference is visible to a test.
- **Test barrier**: each client's `counters` sentinel proves its stream is live
  only after its _initial_ answer (which predates the slot) — the barrier
  re-inserts until the sentinel reflects the count, and statement proofs
  subtract the sentinel's own emits. Recorded because two flaky runs traced to
  this before the barrier was hardened.

## What M6 delivered

- Spec: `subscription-index.md` gained "Include precision (M6)" (nested-where
  conjuncts, first-hop join-key propagation, tenant-key replica identity) and
  "Emit suppression" (+ the `emitUnchanged` per-client opt-out, added after the
  build showed suppression removes the only per-refresh observable); `cli.md`'s
  `subscription-setup` gained `--tenant-key` with its edge cases;
  `subscriptions.md`'s emit contract notes suppression; plan gained M6. No
  type-layer changes.
- `src/client/footprint.ts`: `extractLiveEquality(schema, model, query)` →
  per-table `EqPredicate[]` — root `where` as before, plus each include's nested
  `where` on its target table, plus join-key propagation when the root pins the
  join's near column (hasMany/hasOne → far FK on the target; belongsTo → target
  PK; through → the join table's near column; polymorphic and
  belongsTo-via-pinned-PK: none). Keys re-normalize against the far column's
  meta. `subscription.ts#buildTables` applies the single-scope rule per table
  (an include plus its `_count` now counts as two scopes). Also fixed a literal
  NUL byte in `NULL_KEY` (`'\0null'` — the file had been binary to git since
  M4).
- Emit suppression (`subscription.ts`): `emitData(payload, settled)` hashes the
  final payload (`canonical()` → two independent 32-bit multiplicative hashes,
  16 hex chars) and skips the emit when equal to `lastHash`; `lastHash` stores
  the hash only for settled emits (`null` otherwise — the settled-marker
  guarantee in one field) and resets on `reload()`, `move()` (patch/navigation)
  and every error path. Unserializable payloads hash to `null` and always emit.
  `createClient({ subscribe: { emitUnchanged: true } })` (`mod.ts` →
  `LiveContext.emitUnchanged`) bypasses the compare. `share.ts` dropped the
  coverage-ignore on `canon()`'s function/symbol branch (now e2e-reached).
- `cosmo subscription-setup --tenant-key <column>` /
  `cosmo.json#subscription.tenantKey` (`src/cli/subscription.ts`, `config.ts`,
  `main.ts`): per table carrying the column with a PK — `CREATE UNIQUE INDEX
  <table>_cosmo_ri (pk…, col)` if absent + `REPLICA IDENTITY USING INDEX`;
  idempotent; FULL left alone; nullable column / PK-less table / PK-contains-
  column-under-NOTHING-or-other-index reported and skipped; partitioned
  parents excluded. `pull` records `index:<table>_cosmo_ri` unchanged.
- Built by three parallel agents off the spec commit (footprint in the main
  tree; suppression and tenant-key in worktrees, merged). The footprint agent
  was terminated by a session rate limit during its final verification; its
  finished work was verified and committed by the coordinator.
- Tests: `live_test.ts` +1 step (include-precision matrix: nested-where
  miss/hit, join-key per relation kind, single-scope demotion, no-propagation
  cases; M4 matrix clients opt out of suppression via `emitUnchanged`);
  `suppress_test.ts` (new, 5 steps: silent unchanged refresh with the SELECT
  proven via the debug hook, settled-marker guarantee, error reset, unhashable
  payload, navigation/reload/patch unconditional, twins/tier-2 suppression,
  opt-out); `subscription_test.ts` +5 (9-table tenant-key matrix incl. a
  non-public schema, idempotency, no-such-column, config vs flag precedence,
  pull records `index:`); `config_test.ts` +3; `footprint_test.ts` extended.
  Coverage gate: 100% line+branch over all 34 gated files (147 tests / 157
  steps).

## Decisions the specs don't pin (made in M6 — flag in review if disliked)

- **Emit-suppression observability**: with suppression on, a refreshed-but-
  unchanged subscription is indistinguishable from a not-refreshed one through
  the public surface. Resolved with the runtime-only `emitUnchanged` client knob
  (spec'd mid-build); the acceptance matrix opts out, the suppression suite does
  not. No `refresh` event was added (that would be a type change).
- **Hash state**: one field, `lastHash: string | null`; a non-settled emit
  stores `null` so the next refresh is unconditional — the guarantee needs no
  second flag. Unhashable payloads (a resolver returning a function) emit every
  refresh rather than suppressing on a guess.
- **`_count` on an include** is a second scope on the target table (footprint
  records it), so equality narrowing is dropped there — the count reads rows the
  include's `where` never filtered.
- **Join-key family mismatch** (FK and referenced column normalize under
  different families) ⇒ no propagation for that hop, rather than a best-effort
  key.
- **`--tenant-key` never overrides a deliberately set identity**: NOTHING or a
  different USING INDEX with a PK already containing the column is reported with
  the exact `ALTER TABLE … REPLICA IDENTITY DEFAULT` to run; default identity
  with the column in the PK needs nothing. Partitioned parents are skipped (a
  unique index there must include the partition key; leaves are handled
  individually). Index names are subject to Postgres's 63-byte truncation,
  unhandled.
- **Suppression suite lives in its own file** (`suppress_test.ts`) on a default
  client so the M4 matrix keeps its refresh observable and the suppression
  assertions stay real.

## What M5 delivered

- `specs/subscription-index.md` (new, binding) + amendments to
  `subscriptions.md` (result-caching non-goal wording, identical-queries edge
  case, logical-vs-physical index note): the per-table predicate trie and shared
  refresh executions. No type-layer changes; the M4 emit contract and
  invalidation fan-out are byte-identical (the trie is a superset pre-filter,
  `matchChange` re-runs on the routed subset for exactness).
- `src/client/trie.ts` (new): `TableTrie` — adaptive discriminants
  (registration-frequency desc, name asc; full rebuild on any registration
  change), branch-per-normalized-key insertion with `in` fan-out and wildcard
  levels, early membership at the deepest constrained column, per-command
  candidate-key routing (insert new-image; delete identity- visible old; update
  both-image union), bypasses (no TableInfo, drift, truncate) returning all
  regs. `matcher.ts` exports the shared `identityOf`/`oldValue`; `live.ts`'s
  `byTable` is now tries.
- `src/client/share.ts` (new): `canonical()` total deterministic query
  serialization, `scopeOf` (exact vs union projections), `shareKey`,
  `ShareRegistry`/`ShareGroup` with cached superset construction (select-union /
  omit-intersection / bare widening) and `projectRow`. `subscription.ts`:
  `compile(ctx, query)` threading, group join/re-key/leave on
  start/move/destroy, and the leader/rider `refresh` flow (riders =
  stale-with-open-window group mates via `beginRide`; one superset execution;
  `structuredClone` per rider before any finish; per-member finish +
  projection + settled flag; per-member failure isolation). `live.ts` gains
  `beginRide`/`endRide` mirroring `run()`'s bookkeeping.
- Built by three parallel agents (trie / sharing / e2e-coverage) off the spec
  commit; sharing landed via merge of `live/sharing`. Both `live/v2-index` and
  the independent `deferred/decorated-emitter` branch (decorated-class emitter,
  own spec) were merged to main before M6; every milestone branch was deleted at
  the M7 close (main is the only branch).
- Tests: three new `live_test.ts` steps (26 total) — trie discriminant
  descent/branch sharing/wildcards/adaptive reorder + FULL two-branch union
  routing; share-group coalescing with statement-count pins (tier-1 twins,
  tier-2 findOne/cursor pairs, omit-intersection pair, bare+narrow), patch
  re-keying, survivor/GC destroys; failure isolation on a dedicated
  flaky-resolver client (rider-only finish failure with solo retry, leader
  finish failure with riders unaffected, destroy mid-ride, mark-mid-ride
  reschedule, shared statement failure fan-out). Unit suites: `trie_test.ts`
  (incl. a 200-round seeded parity check vs `matchChange`-on-all) and
  `share_test.ts`. Coverage gate: 100% line+branch over all 33 gated files.
- Node verified end-to-end: `dist/mod.js` twin `label.count` subscriptions on a
  cold connection — one statement per coalesced refresh, twins agree (CLI
  untouched by M5; M4's dist CLI verification stands).

## Decisions the specs don't pin (made in M5 — flag in review if disliked)

- **The trie is a pure pre-filter**: routing must only be a superset of v1
  candidates; the unchanged `matchChange` re-runs on the routed subset, so
  observable fan-out is exactly M4's. Update routing takes the per-column union
  of both images (over-approximates either-side-matches by design).
- **Consumer stays id-based**: routing collects member ids per change into the
  existing per-(sub)xid buffers; node-level dirty marks with lazy expansion were
  considered and rejected for v1 (throttle state is per-sub, so leaf expansion
  happens regardless; the win is the O(paths) matching).
- **Adaptive order determinism**: registration-count desc, column name asc;
  rebuild-outright on register/swap/unregister (regs are few). Membership is
  stored at the node after the reg's deepest constrained column — no trailing
  wildcard chains.
- **Ride bookkeeping mirrors `run()`**: `beginRide` = stale-with-open-window ∧
  not running ∧ registered (clears the timer, flags running, no concurrency slot
  — the leader's slot covers the ride); `endRide` reopens a window on failure or
  mid-ride invalidation; a rider destroyed mid-ride has no state left to close.
  Riders never emit unless they were stale.
- **Share-key canonicalization**: `Date` → tagged epoch ms (total — ISO throws
  on invalid dates), `BigInt`/`Uint8Array` tagged, object keys sorted, undefined
  entries skipped; functions/symbols/reference cycles ⇒ unshareable (group of
  one; typed-surface-unreachable, coverage-ignored).
- **Union scope is bare-`true` scalar/custom entries only**: relation keys,
  `_count`, args-bearing values, and select+omit combinations fold the whole
  projection into the key (exact sharing). Undefined projection entries are
  skipped before classification.
- **Superset caching**: the group memoizes its superset query + union set,
  invalidated on any membership change. Riders decode from `structuredClone`d
  raw rows; the leader decodes the originals. Custom resolvers run per member
  per shared execution (the tier-2 union bounds which customs run; extras are
  stripped by projection).
- Two new coverage-ignore ranges: `share.ts#canon`'s function/symbol and cycle
  guards (typed-surface-unreachable, kept so an untyped caller lands unshareable
  rather than in a wrong group) and `trie.ts#candidateKeys`'s meta-undefined
  doubt guard (discriminants come from registrations resolved against the same
  artifact as `byDbColumn` — kept because "never under-invalidate" outranks
  dead-code hygiene, the matcher.ts precedent).

## What M1 delivered

- `cosmo pull` / `generate` / `subscription-setup` + `cosmo.json` (`src/cli/`),
  verified on Deno and on Node (`node dist/cli/main.js`).
- `CosmoMetadata` (`src/types/metadata.ts`) and the `ModelEntry` registration
  sugar (`src/types/client.ts`).
- The e2e suite: `tests/integration/` (fixture.sql + in-process CLI harness
  `util.ts#runCli` + roundtrip/cli/config/pull/generate/subscription tests) and
  `tests/coverage_gate.ts` — `deno task test:coverage` enforces **100%
  line+branch** on `src/cli/` + `src/runtime/`. The only coverage-ignore
  annotations are the four Node-only ranges in `src/runtime/env.ts`.

## What M2 delivered

- The read path in `src/client/`: `createClient` (metadata validation + cached
  lookups), the single-statement read compiler (LATERAL+jsonb relation embeds,
  per-family operator matrix, soft-delete/i18n/polymorphic/full-text/ CustomSql
  composition), transport-aware decode plans, lazy `QueryPromise`, batched
  app-resolver Custom columns, and the five surfaces (`findOne`/`findMany` incl.
  cursor mode/`count`/`aggregate`/`groupBy`) plus matview `$refresh`. Modules:
  `mod` (factory) / `schema` (metadata intake) / `context` (scopes, colRef, i18n
  lateral, joins) / `where` (operators + relation predicates) / `compile`
  (projection/laterals/orderBy/cursor) / `agg` / `decode` / `query-promise` /
  `model-client` / `errors`.
- `tests/integration/read_test.ts` (36 steps): every operator and decode family
  end-to-end, **statement count == 1 asserted per operation** via the driver's
  `debug` hook (pool pinned to `max: 1` — the array-type catalog fetch is per
  connection), parity vs. a naive multi-query reference, and the
  misuse/validation error surface. Coverage gate now includes `src/client/` at
  100% line+branch; no new coverage-ignore annotations.
- Node verified end-to-end: `dist/cli/main.js` pull/generate + `dist/mod.js`
  `createClient` reads against the fixture DB (Node 26 type-stripping imports
  the generated `.ts` metadata artifact directly).
- Fixture additions: `payments`/`places`/`bookings` gained a `user_id` FK so
  nested reads exercise every JSON-transport decode family; the fixture DB pins
  `default_text_search_config = 'simple'` to match its generated tsvectors.

## What M3 delivered

- The mutation path in `src/client/`: every mutation is ONE statement — a
  data-modifying CTE chain in FK dependency order closed by either the projected
  read-back (singular) or a count (bulk). New modules: `payload` (encode side of
  the decode families + numeric/ScalarList/JSON-patch ops), `mutate` (the chain
  compiler: create/update/upsert/delete/restore × singular/bulk, nested writes,
  connect/or-create resolution, i18n shadow upserts with gap-fill,
  `$translations`/`$deleteTranslation`), `execute` (run + check validation +
  decode), `stream` (MutationStream row-by-row in one transaction,
  savepoint-per-row under `continueOnError`), `transaction` (callback /
  tuple-batch / manual `$transaction`, `$savepoint`, options). `query-promise`
  gained batch adoption; `context.tableRef` gained post-mutation table overrides
  (see below).
- **The read-back visibility trick**: data-modifying CTEs are invisible to
  same-statement table reads, so the singular read-back re-routes every written
  table to a snapshot ∪ CTE-delta subquery (`Ctx.tableOverrides`: insert =
  union, update = anti-join + union, delete = anti-join). The top-level FROM is
  the root CTE itself; nested includes see the post-mutation state.
- **Strict connects are gated, not just checked**: a plain `connect` both
  projects a must-match count (`__chk<i>`, runtime throws not-found naming the
  relation) and contributes an `exists(sel)` guard to the dependent write, so a
  missing/soft-deleted target aborts the whole chain — nothing half-writes. The
  singular read-back rides a constant spine row (`__found` + checks readable
  even when nothing matched).
- Tests: `tests/integration/mutation_test.ts` (23 steps) + `transaction_test.ts`
  (5 steps) + shared `asserts.ts`; statement count == 1 asserted per non-stream
  mutation; the M3 acceptance atomicity tests (nested create fails midway ⇒
  nothing persisted); coverage gate stays 100% line+branch over all of `src/cli`
  / `src/runtime` / `src/client`.
- Fixture additions: `api_keys` (PK-less, unique-addressed), `counters`
  (all-defaults insert), `labels`/`article_labels` (untagged through-target),
  `articles_i18n` FK now `ON DELETE CASCADE` (the i18n.md DDL expectation).
- **Driver bug fixed in the compiler (M2 latent too)**: `sql.array`'s serializer
  needs the per-connection type fetch, which a fresh connection's first
  statement races (malformed literal). All array params now render as literal
  text (`where.ts#arrayLiteral`) + explicit cast. Known remaining driver quirk
  (fork-level, not fixed here): the array _parser_ feeds unquoted `NULL` tokens
  to element parsers, so NULL array elements decode as NaN/'NULL' on every read
  path.
- Node verified end-to-end: `dist/cli/main.js` pull/generate + `dist/mod.js`
  mutations (nested create, i18n update, batch + manual $transaction rollback,
  stream) against the fixture DB on a cold connection.

## What M4 delivered

- Live queries in `src/client/`: a `subscribe` knob (now
  `true | { throttle?: number }`) on every read surface returns the reactive
  Subscription / PaginatedResult / CursorPaginatedResult instead of a lazy
  promise. New modules: `footprint` (compile-time table/column recording +
  equality-conjunct extraction with per-family value normalization), `matcher`
  (change → candidates per command × replica identity, levels 1–3), `live`
  (LiveEngine: registration index, transaction-stream consumer with per-(sub)xid
  buffers, trailing-edge walker with a per-client concurrency cap, reconnect
  mark-all-stale, lazy publication verify), `subscription` (the surface objects:
  emit contract, patch/reload/destroy, offset/cursor/groupBy pagination).
  Compile additions: `compileLiveList` / `compileLiveCursor` (jsonb-wrapped
  single statements: page slice + count, or window+1 peek + anchored-outside
  probe) and `compileGroupByLive` (transport-aware aggregate cells; exact
  carriers ride text inside jsonb).
- Type-layer changes (both pinned): the knob widening in `query.ts`/`client.ts`
  (`SubscribeKnob`) and the documented settled-flag semantics on
  `SubscriptionEvents.data`.
- `createClient` gained
  `subscribe: { publication ('cosmo'), throttle (1000ms),
  concurrency (8) }`;
  string connections get `publications` configured automatically; matview
  `$refresh` marks its subscriptions stale.
- **Fork release v3.6.1** (pinned): the subscribe reconnect path had an
  unhandled rejection (Node process killer) plus a permanent hang —
  `stream.on('close', sql.close)` erased the already-closed connection from the
  queues, stranding the re-init's queries. Both close paths now funnel into one
  serialized, guarded `reestablish()` loop with backoff and fresh TEMPORARY slot
  names per attempt; attempt errors forward to the subscribers' onerror.
  Regression test upstream (walsender termination).
- Tests: `tests/integration/live_test.ts` (22 steps) — the acceptance matrix:
  invalidation per command × replica identity (default PK / USING INDEX / FULL /
  post-pull drift), TOAST conservatism, level-2 read-set precision, equality
  routing incl. IN / IS NULL / uuid case / `date` truncation, self-relation
  scope rule, i18n shadow + polymorphic + through footprints, matview
  `$refresh`, throttle bounds under sustained writes, concurrency cap, all
  reactive surfaces incl. page/cursor navigation and null-cursor state,
  patch/reload/destroy semantics, refresh-failure retry, streamed transactions
  (subxact abort markers, top-level abort) via `logical_decoding_work_mem`,
  reconnect reset via `pg_terminate_backend`, transaction-client scope, and the
  publication failure modes. Coverage gate: 100 % line+branch over all of
  `src/cli` / `src/runtime` / `src/client`.
- Node verified end-to-end: `dist/cli/main.js` pull/generate/subscription-setup
  - `dist/mod.js` live findOne (app resolver re-runs per emit), paginated live,
    and a self-write reaching the subscription via replication, on a cold
    connection.

## Decisions the specs don't pin (made in M4 — flag in review if disliked)

- **The level-3 "equality index" is per-registration value sets** (normalized
  keys checked per change), not a global table→column→value map — identical
  observable fan-out, O(regs-on-table) per change; the global map is a scale
  optimization deferred until profiling demands it.
- **Equality extraction**: top-level `eq` / `isNull: true` / `in` conjuncts
  only; every other conjunct (other operators, relation blocks, OR/NOT,
  full-text) is simply ignored — predicates AND together, so indexing a conjunct
  subset can only over-invalidate. Families with a canonical form:
  number/decimal (via Number), bigint, string, time, uuid (lowercased), boolean,
  date (`date` columns truncate to the day; timestamps key on epoch ms), enums.
  Everything else ⇒ no narrowing for that conjunct.
- **Root-single-scope rule**: equality narrowing turns off when the root table
  is read by a second scope (self-relation embed, cursor anchor, polymorphic
  self-arm) — those scopes read rows the root `where` never filtered. Scope
  counting rides the footprint.
- **Level-2 read sets** come from colRef during compile (predicates, order,
  projection, join columns); CustomSql marks the whole table 'all'. A
  predicate-less `count()` reads zero columns and is provably unaffected by
  updates under FULL — it refreshes only on insert/delete/truncate.
- **Drift detection is downgrade-only**: `pull` said FULL but the stream is not
  ⇒ warn once (console.warn) + degrade the table to level 1. The opposite
  direction is wire-indistinguishable from an all-columns PK, so a not-full
  artifact silently self-corrects to the live key set (safe under either
  reading; level 2 stays off).
- **Unknown tables** (i18n shadow tables, out-of-artifact tables) match at level
  1; unknown or json-family columns count as changed (doubt).
- **Walker mechanics**: a mark during a running refresh sets a rerun flag (one
  follow-up window); a failed refresh emits `error` and reschedules a window
  (retry by construction); reload/patch/page-navigation run immediately but
  still ride the concurrency cap.
- **PaginatedResult**: data + count are ONE statement (jsonb page slice +
  `count(*)` reading the same unlimited CTE — the count is known even on an
  out-of-range empty page). No `pageSize` ⇒ one page, `pageSize` property
  Infinity. `jump()` validates 1-based integers and allows beyond-range pages;
  `next`/`prev` clamp at the edges; page navigation emits loading + immediate
  data (no `patch` event). groupBy live rides the same wrapper with exact
  carriers (`sum(bigint)`, decimal strings) cast to text inside the json.
- **CursorPaginatedResult**: one statement fetches |take|+1 (peek) plus an
  anchored-outside existence probe (`not <keyset>`); reversed walks flip the
  peek onto hasPrev; `skip > 0` with a non-empty keyset counts as hasPrev
  (lead-in rows). `next()`/`prev()` keep the user's `skip` and force the take
  sign (with `skip: 0` the anchor row repeats — cursor is inclusive, Prisma
  parity). Empty window ⇒ null cursors, no peeks, `next`/`prev` no-op. PKs the
  projection omitted ride internally and are stripped after resolvers.
- **patch()** replaces the query wholesale except `select`/`include`/`omit`/
  `subscribe` (the originals win over anything a collapsed Omit let through),
  emits `patch` → `loading` → fresh data, and re-validates per surface: an
  offset list refuses cursor fields, a cursor surface requires `cursor`+`take`
  and refuses page fields, groupBy requires a non-empty `by`.
- **destroy() is idempotent**; patch/reload/jump/next/prev on a destroyed
  subscription throw CosmoError. Subscriptions created through a transaction
  client register on the client-scope engine and refresh on the pool connection
  (never the transaction's).
- **Publication wiring**: a hand-constructed postgres() instance must carry
  `publications: '<publication>'` (loud CosmoError otherwise, at first
  subscribe); transport setup failures are retried on the next subscribe or
  reload. The publication check + `sql.subscribe` are the sanctioned extra
  statements (once per client).
- Two coverage-ignore ranges added: the matcher's wire-doubt guards (states the
  registration side already excludes — kept because the values come off the
  wire) and the engine's markStale-after-destroy race (needs a mid-consume
  destroy no e2e sequencing can time).
- Test-local fixture DDL (not in fixture.sql): `friend_ships` gains
  `note text` + `meta jsonb` before `pull` (TOAST + json-doubt coverage), and
  the live entry file adds a CustomSql `noteLength` to FriendShip.

## Decisions the specs don't pin (made in M3 — flag in review if disliked)

- **Numeric op objects fold in a fixed order**: ((current + increment −
  decrement) × multiply ÷ divide); the types allow several keys at once.
- **Relation-op application order** inside one update payload entry: set,
  disconnect, connect, create, update, delete. `set` = detach-all-not-in +
  connect-each (through: delete join rows not-in + insert idempotently).
- **belongsTo update discrimination**: an op object with a `connect` key is the
  connect form; anything else is the bare related-row update. (A target model
  column literally named `connect` would be misread — same stance as the `patch`
  Shape key, but only runtime-deep.)
- **Pairwise connect-or-create**: to-many `connect.where[i]` falls back to
  `connect.create[i]`; elements without a create entry are strict connects.
- **createMany compiles one chain per element** (nested writes differ per
  element); count = sum of root-insert counts. Under `skipDuplicates`, a skipped
  root gates its children/shadow rows, but a belongsTo target _created before_
  the skipped root stays (it precedes the conflict).
- **Bulk row addressing** is `(tableoid, ctid) IN (select … from sel)` — the sel
  CTE carries the full read machinery (visibility flags, i18n laterals, relation
  predicates); works on partitioned tables.
- **Nested `delete` op** follows the verbs' soft-by-default rule on tagged
  targets (no `force` spelling exists in payloads). Through-`delete` on untagged
  targets removes join rows + targets in one chain (FK checks settle at
  statement end); on tagged targets it soft-deletes the targets and keeps the
  join rows.
- **hasManyThrough `update.create`** (the odd typed key) is implemented as
  upsert-flavored: the fallback rows are created only when the scoped update
  matched nothing.
- **`$translations` returns `[]` for a missing/hidden parent** (the ≥1 invariant
  makes [] unambiguous); `$deleteTranslation` throws not-found for a missing
  parent _or_ missing translation row, and the last-translation guard is
  enforced in-statement (the DELETE is inert unless another row remains).
- **Streams**: update/delete/restore streams fetch matched PKs first (ordered by
  PK) and run per-row singular mutations addressed by PK with
  `withDeleted: true`; `data` index is the batch index for createMany and the
  matched-row ordinal otherwise; executeSingular's `null` (a skipDuplicates
  conflict) is a silent skip. PK-less models reject row-addressed streams
  synchronously.
- **`readOnly`/`deferrable`/isolation** ride `BEGIN` via postgres.js's
  `begin(options)`; the manual form reserves a connection and speaks
  `begin/commit/rollback/savepoint` verbatim (savepoint names quote-escaped,
  generated as `cosmo_sp_<n>` when omitted).
- **updatedAt is not auto-touched** on update — no spec pins Prisma's
  auto-`@updatedAt` behavior; `Auto<Date>` columns are DB-supplied only.
- Two new coverage-ignore ranges in `mutate.ts`, both unreachable from the typed
  surface: keyColumnsOf on a model with neither PK nor unique, and a guarded
  all-defaults insert (CreatePayload demands required columns).

## Decisions the specs don't pin (made in M2 — flag in review if disliked)

- **Footprint emission deferred to M4**: plan §M2 item 2 wanted it behind a
  flag, but a flag no public surface reaches cannot hit 100% e2e coverage; the
  walk lands with its consumer (subscriptions).
- **`subscribe: true` throws** a clear "not implemented (lands in M4)" error on
  every read surface; mutations/`$transaction`/`$translations`/
  `$deleteTranslation` throw the M3 equivalent. Every throw is e2e-tested. The
  cursor take+1 peek (`hasNext`/`hasPrev`) belongs to the reactive surfaces and
  lands with them in M4.
- **i18n "oldest translation row" tiebreak**: shadow tables have no timestamp;
  the chain's third step orders by `lang` ascending (deterministic). With
  neither a query `lang` nor a client `defaultLang`, the chain is just that
  ordering.
- **`page` without `pageSize` is a runtime error** (`pageSize` alone means page
  1). Plain (non-subscribe) findMany with `page`/`pageSize` compiles to
  LIMIT/OFFSET; `count(*) OVER ()` waits for the reactive PaginatedResult.
- **`distinct` row order**: DISTINCT ON picks the representative row via
  distinct-keys-then-user-order; an outer wrapper restores the user's requested
  order and applies limits post-dedup — all one statement.
- **Relation-filter subqueries (`some`/`none`/`every`, to-one conditions) and
  relation `_count` default to live rows** on soft-deletable targets (the
  `_count` filter object carries the visibility flags; the filter operators
  don't — no typed spelling exists there).
- **Decimal `_avg`/`_sum` keep Postgres's text output verbatim**
  (`8.6725000000000000`, trailing zeros included); plain numerics cast to float8
  for the JS number carrier; `sum(bigint)` decodes BigInt.
- **CustomSql expressions see unqualified column names**: the expression
  interpolates into scopes where the model's table is the only unaliased name
  source; a fragment referencing other tables' columns is on the config author.
- **Compiled-statement caching** (decode plan per (model, select shape)) is
  deferred — correctness first; `query-compilation.md`'s runtime notes allow
  adding the cache later.
- **jsonb_build_object arity**: nested rows build one `jsonb_build_object` call
  — models are capped at 50 projected props per nesting level until chunking is
  needed (fixture max is ~20).

## Decisions the specs don't pin (made in M1 — flag in review if disliked)

- **Relation naming**: to-one props use the target model name verbatim, to-many
  pluralize; `pluralize` passes already-plural names through (`Users` stays
  `Users`, so with plural table names a HasOneThrough reads
  `UsersViaAssignments`). Ambiguous inverses get `Via<belongsToProp>` suffixes;
  self-join throughs append the near belongsTo prop.
- **i18n shadow tables are not scaffolded**: the entry scaffold and re-pull
  appendix skip `<Parent>I18n` models (specs/i18n.md: not a client model); they
  stay in the base file and cache.
- `ModelEntry<Model, I18n = never>` lives in `src/types/client.ts`; views
  register as `ModelEntry<View<X>>` / `ModelEntry<MaterializedView<X>>`.
- The metadata module ends with `export type { Models } from '<entry>';` — that
  plus ModelEntry is the "Models wiring" of `specs/cli.md` §generate.
- Emitted-file import specifier is configurable (`--import` /
  `cosmo.json#import`, default `'cosmo'`); tests pass a relative path into
  `src/types/mod.ts`; `hashSources` skips exactly that specifier.
- Relation extraction prefers the pull cache; tag parameters are the fallback
  for entry-authored relations. Authored through-relations must have exactly one
  near + one far column (union order through the checker is not trustworthy).
  Relations targeting unregistered models are silently dropped; a model whose
  base interface isn't in the cache is an error.
- Unique groups/PK membership come from authored tags; ordering comes from the
  cache when the member sets agree. Single-column unique label = prop name;
  compound label = camelCased constraint name.
- Bare `geometry`/`geography` records assumed SRID 4326 in metadata.
- `pull`/`generate` without output paths print to stdout (ad-hoc mode);
  `generate` creates the metadata directory if missing.
- Zero-member enums emit `export type X = never;`; PascalCase collisions: tables
  claim names first (`FooBar_` on collision), enums dodge with `FooBarEnum`.
- `carrierDecode`: unions decode as their members when all agree (that is how
  `Custom<boolean>` works — `boolean & brand` distributes into a union).

## Environment bootstrap (fresh machine / session)

- **Postgres**: 16.x superuser **with PostGIS** (fixture runs
  `CREATE EXTENSION postgis`). Tests default to
  `postgres://postgres:postgres@127.0.0.1:5432/postgres`; override with
  `COSMO_TEST_ADMIN_URL`. The suite creates/drops `cosmo_e2e_*` scratch DBs. On
  ibrahim's machine the main `postgres` container has no PostGIS — use the
  dedicated `cosmo-postgis` container (postgis/postgis:16-3.4, **port 5433**,
  password `postgres`, `wal_level=logical`):
  `COSMO_TEST_ADMIN_URL=postgres://postgres:postgres@127.0.0.1:5433/postgres`.
  If stopped: `docker start cosmo-postgis`. The fixture also needs **pgvector**
  (plus contrib `citext`/`ltree`, which the image ships): on a fresh container
  `docker exec cosmo-postgis apt-get install -y postgresql-16-pgvector`, then
  `docker restart cosmo-postgis` (the install refreshes the contrib `.so`s and
  the running postmaster cannot load the newer ones). **It does not restart with
  the machine** — a suite that dies in every e2e file within a minute with
  `ECONNREFUSED 127.0.0.1:5433` is the container being down, not a regression.
  It also holds a leftover `cosmo_relay_cosmo_tasks` slot in
  `cosmo_example_tasks` (the dogfood example, not the suite); leave it, and
  leave the other non-`cosmo_e2e_*` databases beside it — the suite drops only
  its own.
- **deno**: any Deno ≥ 2.9 works (`npm i -g deno@2` was enough on a bare box).
  On ibrahim's machine the `deno` on PATH is his own flow runtime, which wraps
  it; `export PATH="$HOME/.flow/bin:$PATH"` is what makes `deno task …` resolve.
- **pnpm install** needs the git-hosted postgres fork's build script allowed —
  `pnpm-workspace.yaml` (`allowBuilds: postgres: true`) is committed. Stale
  `node_modules` with typescript@7 breaks `extract.ts` (TS7 has no JS compiler
  API); typescript is a **runtime dep pinned ^5.9** — re-run `pnpm install` if
  `deno check` shows typescript namespace errors.
- **Node**: ≥ 26 (`node --test` over `.ts` with default type stripping).
  `pnpm test` needs the same Postgres (reads `COSMO_TEST_ADMIN_URL`) and `deno`
  on PATH (emitted-code checks); it runs one file at a time with a 5-minute
  per-test timeout, ~2 min in all. Deno and Node runs share the `cosmo_e2e_*`
  scratch names — run them one after the other.
- Milestone-close checklist: `deno task check` + `deno task test:coverage` +
  `pnpm test` + `deno lint` + `deno fmt --check` + `pnpm run build` green;
  review coverage-ignore annotations; update this file; push.
