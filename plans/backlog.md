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
B-number in the archive, or in this file (B278 at this writing).

Ordering within a section is by judged value, highest first. Assessment rounds
file their findings as one section each, newest first.

The thirteenth round (B244–B259) landed 2026-10-02, after the twelfth
(B233–B242, with B243), the eleventh (B225–B232) and the tenth (B208–B224); all
are archived in `plans/history/backlog-landed.md`.

## Randomized differential, porting from Kysely, many databases in one process, the docs executed (assessment 2026-10-04, fourteenth round)

Four lenses no round had used, run inline in one session, no agents, Postgres 18
(`cosmo-postgis`, 5433) as the referee. Probes in the git-excluded
`probe/round14/`, one database each: `cosmo_probe_r14_{diff,ky,ma,mb,docs}`.

1. **Randomized differential** (`diff/`): a 17-type table (int, int8, numeric,
   float8 with NaN/±Infinity/-0, text with `%`/`_`/`\`/ß/İ/ǅ, citext,
   `character(4)`, bool, timestamptz/timestamp/date with `infinity`, jsonb,
   `text[]`/`int[]` with NULL elements, enum, uuid, interval, bytea), owners and
   notes around it, seeded through raw SQL from a seeded PRNG. Random `where`
   trees (depth 3: AND/OR/NOT, empty arrays, two operators per field, to-one and
   `some`/`none`/`every`/`_count` relation filters from both roots) checked
   against an independently spelled SQL reference; JSON leaves against the
   documented leaf rules; cursor walks; `groupBy`/`aggregate`; and live queries
   plus the read cache under random raw and client write transactions. Filed
   **B265**, **B266**, **B267**, **B272**. What held: ~5,000 trees agree with
   the reference apart from those classes; 650 cursor walks (1–3 keys, mixed
   directions, `nulls` first/last on nullable columns, page size 1–7, forward
   and backward) each equal the full ordered read, with no repeats and no gaps;
   200 grouped reads agree on count/sum/avg/min/max (int8 sums past 2^53 exact,
   NaN as the float max); and the invariant the live machinery rests on held
   three times over — 40–60 write rounds, 71–85 live queries (33 of them
   equality-narrowed, over every type), 30 cached reads, `FULL` and `DEFAULT`
   replica identity, process zones +06:00, −02:30 and +13:45: **zero** stale
   live results and **zero** stale cached reads. Identity drift from the
   artifact degrades to table-level matching with a warning, as specified.
2. **Porting from Kysely** (`kysely/`): kysely 0.29.6 + pg 8.23 against an issue
   tracker (orgs, users, memberships, projects, issues with enum/`text[]`/
   `jsonb`/numeric, comments), 38 idiomatic Kysely queries and their cosmo
   ports, values diffed. Filed **B274**, **B275**, **B276**. What held: 27 of 38
   identical (filters built conditionally, `eb.or`/`eb.and`, inner/left joins as
   nested to-ones, `jsonArrayFrom`/`jsonObjectFrom` as includes, `exists` and
   `in (subquery)` as relation filters, `having`, `distinct on`, `nulls last`,
   `@>`, `->>`, related counts in projection and in `orderBy`, upserts,
   increments, join-updates and join-deletes as relation-filtered bulk verbs,
   `for update skip locked`, a CTE source through `$raw`). Value types differ
   only where pg returns `int8` and `count(*)` as strings and cosmo as
   `bigint`/`number`.
3. **Many databases, one process** (`multi/`): two databases whose `users`
   differ in columns and key type, a second schema with its own `users`, two
   cosmo projects, one app importing both; then two apps on one database; then a
   client per tenant. Filed **B263**, **B264**, **B269**, **B270**. What held:
   the same query shape compiles per schema (no statement- or compile-cache
   bleed); read caches stay per client; both generated schemas type-check side
   by side; `public.users` beside `reporting.users` pulls as `UsersBase` and
   `ReportingUsersBase`; 60 create → read → subscribe → destroy → `$disconnect`
   cycles leave no slot, walsender, connection or heap growth; a client past
   `max_wal_senders` gets an `error` event naming the setting.
4. **The docs, executed** (`docs/`): every guide's ```ts blocks concatenated the
   way `docs/check.ts` does, rejected statements commented out, blocks on a
   schema of their own dropped, then **run** against a seeded copy of
   `examples/blog` — each failure cut and the guide re-run, so every failing
   statement is listed — and the SQL each statement sent captured beside the
   guide line. Filed **B268**, **B271**, **B273**, **B277**, **B278**. What
   held: 26 of 31 runnable guides run top to bottom; most SQL the guides spell
   in comments is what is sent.

### B263 — another app's `subscription-setup` silently freezes this app's read cache and live queries

- **Where from:** lens 3 (`multi/t6.ts`).
- **What a user hits:** two services on one database, each with its own models
  and the default publication name `cosmo`. Service B deploys; `cosmo migrate`
  (or `subscription-setup`) "brings the publication into agreement" with B's
  artifact: `public.users → dropped (no model covers it)`. From then on service
  A's read cache serves stale rows — the cached read said `Ann-1` while the
  table said `Ann-2`, and a read shape first cached _after_ the drop went stale
  on the next write too — and A's live queries stop refreshing. No `error`
  event, no warning, `outages: 0`; the cache's TTL is the only bound. The next
  deploy of A puts the tables back and B's deploy removes them again.
- **Why:** the publication is one per database by name, and the reconcile treats
  "no model in _this_ artifact covers it" as "nobody needs it". The client
  checks membership once, on the first live query; the read cache never.
- **Candidate:** (a) reconcile adds, and drops only what _this_ artifact once
  added: record which artifact wanted which tables (a comment on the
  publication, or a small `cosmo_publication_members` table keyed by project)
  and drop a table only when no recorded artifact covers it; `--prune` for the
  old behaviour. (b) Client side: re-verify the publication's coverage of the
  models in use periodically (a cheap `pg_publication_tables` read) and treat a
  missing table as an outage — read cache fault, live `error` — rather than
  silence. (c) `docs/deployment.md`: two apps, one database (give each its own
  `publication`, or let one own it). Decision: which of (a)/(b) — (b) is cheap
  and also covers a hand `ALTER PUBLICATION`.
- **Decided (2026-10-05):** all three — (a), (b) and (c).

### B264 — two apps on one database share the migrations ledger and refuse each other's history

- **Where from:** lens 3.
- **What a user hits:** app B's `cosmo migrate` against the database app A
  migrates: A's applied file reads as `missing`, B's own first file is refused
  as `out-of-order` — and the error suggests adding a
  `-- cosmo: squashes
  20261001000000_a_things.sql .. …` header, which would
  retire A's ledger row from B's side. Following the hint corrupts the other
  app's history.
- **Why:** `migrations.table` defaults to `cosmo_migrations` for every project.
- **Candidate:** a ledger row records the project it came from (the `cosmo.json`
  directory name, or a `migrations.project` key); rows of another project are
  neither `missing` nor ordering constraints, and the squash hint never names
  them. At minimum: a `migrate` that finds rows it has no file for _and_ a
  pending file that sorts before them says "another project may share this
  ledger — set `migrations.table`" instead of the squash hint.

### B265 — JSON key conditions: `isNull` reads as a string leaf, a string `length` as an array

- **Where from:** lens 1 (`diff/src/jdiff.ts`, `j2.ts`; `types/json_probe.ts`).
- **What a user hits:** with `Json<{ votes: number | null; title: string }>`,
  both of these type-check:
  - `filter: { key: 'votes', condition: { isNull: false } }` returns only rows
    whose `votes` is a _string_ — every numeric `votes` is left out — and
    `isNull: true` returns every row whose `votes` is a number. Wrong rows,
    silently.
  - `filter: { key: 'title', condition: { length: { gt: 3 } } }` fails the whole
    query with `22023 cannot get array length of a scalar`.
- **Why:** `where.ts#inferJsonMode` picks the leaf's JSON type from the
  condition's operators; `isNull` alone falls through to `'string'` (and the
  string leaf is `case when jsonb_typeof(…) = 'string' then … end`, NULL for a
  number), and `length` maps to `'array'` before the string operators are
  consulted.
- **Also seen, same family:** on a `Json<unknown>` column (what `pull` emits) a
  row holding another JSON type makes `keys` (`jsonb_object_keys`) and an
  array's `length` (`jsonb_array_length`) fail the whole query with `22023`,
  where the guide promises "a row whose key holds another type is simply not a
  match — it does not make the query fail, as a cast would"; `as: 'object'` with
  `neq` matches arrays and scalars. And a `NOT` around a typed leaf leaves out
  rows whose key holds another type, which `docs/postgres-types.md` states only
  for a missing key.
- **Candidate:** `isNull` on a key is `(doc -> key) is null` (or
  `jsonb_typeof =
  'null'` — decide which `null`); `length` on a key that is
  not provably an array compiles both readings under a `jsonb_typeof` case;
  `keys`/array `length` guarded by `jsonb_typeof`; `as` narrows the row's type
  for every operator. Pin each with the reference rows of `jdiff.ts`.

### B266 — string operators on `character(n)` disagree about the padding

- **Where from:** lens 1.
- **What a user hits:** on a `character(4)` column holding `'a'` (stored
  `'a   '`), `eq: 'a'` and `length: { eq: 1 }` match, while `iEq: 'a'`,
  `endsWith: 'a'` and `iEndsWith: 'a'` do not; `contains`/`startsWith` happen to
  match. Postgres's `bpchar` `=` ignores trailing blanks, `LIKE` on `bpchar`
  keeps them.
- **Candidate:** the `LIKE`-based operators cast a `character(n)` subject to
  `text` (`expr::text`), which is what `=` and `char_length` already see. Pin
  the six operators on a padded value.

### B267 — `every` counts a child whose condition is NULL as satisfying it

- **Where from:** lens 1.
- **What a user hits:** `Notes: { every: { stars: { eq: 0 } } }` returns an item
  whose only note has `stars` NULL, while `some` with the same condition does
  not — so an item can be "every note has 0 stars" and "no note has 0 stars" at
  once. `every` compiles to `not exists (child where not (p))`, and `not (NULL)`
  is NULL, so a NULL child never counts against it. No spec or guide says which
  is meant; Prisma behaves the same.
- **Decision:** keep it (document the three-valued reading next to `NOT` in
  `docs/querying.md`) or make `every` mean "p is true for every child"
  (`… where (p) is not true`). The reference in `diff/src/gen.ts` has both.
- **Decided (2026-10-05):** strict — `p` must be true for every child (the live
  matcher too); an upgrading note, and `from-prisma.md` names the difference.

### B268 — the read cache admits nothing until its stream is up, and the guide's first example says otherwise

- **Where from:** lens 4 (`docs/blog/src/rc.ts`).
- **What a user hits:** `docs/read-cache.md` opens with two identical reads,
  "One statement." then "None." Run as written, both reach the database: for the
  first ~300–800 ms after `createClient` every read is a miss
  (`t=40ms`…`t=303ms` one statement each, `t=804ms` none). A test that creates a
  client and asserts a hit flakes the same way; a short-lived process (a
  serverless handler) may never get a hit.
- **Why:** admission waits for the replication stream — correct, and the same
  rule an outage follows — but nothing says so for start-up, and there is no way
  to wait for it.
- **Candidate:** a `client.$ready()` (or `$cache.ready()`) that resolves when
  the stream is live (and the live engine's equivalent), the guide's example
  awaiting it, and a sentence on the start-up window.

### B269 — the client's own warnings cannot be routed, and do not say which client

- **Where from:** lens 3.
- **What a user hits:** a process with two clients prints
  `cosmo: read cache
  disabled — publication "cosmo" does not exist in this database …`
  — which database? Every client warning (read cache fault, replica-identity
  drift, `membershipCap`, an unheard live error, `$disconnect` waiting on a
  transaction) is a hard-wired `console.warn`/`console.error`; only server
  notices have a hook (`onNotice`), and `QueryEvent` carries no client identity
  either.
- **Candidate:** `createClient({ name })`, prefixed to every warning and carried
  on `QueryEvent`; an `onWarning(warning)` hook (code, message, client name) in
  the shape of `onNotice`, defaulting to today's stderr line.

### B270 — a graceful `$disconnect` prints "read cache disabled"

- **Where from:** lens 3 (`multi/t12.ts`, `t13.ts`).
- **What a user hits:** `$disconnect()` on a client with `cache.reads` prints
  `cosmo: read cache disabled — write CONNECTION_ENDED 127.0.0.1:5433. Reads run
  uncached until the replication stream is available.`
  — right after the first read, and after a live query was opened and destroyed
  (not when the client sat idle for 1.5 s first). Every test that builds a
  client per case prints it.
- **Candidate:** the cache's `fault` ignores the stream ending because the
  client is closing; pin "no stderr on `$disconnect`" for a cache-enabled client
  in the three timings.

### B271 — leaving out `custom` type-checks and fails at runtime; a guide does it

- **Where from:** lens 4.
- **What a user hits:** `docs/observability.md:171` (`onNotice`) builds
  `createClient({ connection, metadata, onNotice })` against the blog schema,
  which has Custom columns; it type-checks (`check:docs` is green) and throws
  `invalid metadata — Custom column author.avatarUrl has no resolver configured`.
  So do `createClient<Models>({ connection, metadata })` and the two-generic
  form (`types/` probe). `docs/custom-columns.md` promises "leaving a model out
  is a compile error at the `createClient` call" — leaving `custom` out is not.
- **Candidate:** `custom` required in the options type when `Models` has a
  Custom column (and the bare call's `M` inferred from `metadata` if the
  artifact type can carry it); fix the guide snippet.

### B272 — a live query's rows have a different key order from the same plain read

- **Where from:** lens 1, then lens 4 (`docs/blog/src/keyorder.ts`).
- **What a user hits:** `select: { title, id, slug }` reads as
  `{"title":…,"id":…,"slug":…}` from `findMany` and as
  `{"id":…,"slug":…,"title":…}` from the same query with `subscribe: true`
  (`findOne` too). A server forwarding `JSON.stringify(data)` sends different
  bytes for one result depending on the surface — ETags, response caches and
  snapshot tests see a change that is not one.
- **Candidate:** the live decode keeps the projection's order (or the plain read
  sorts, but one order for both); a parity pin over each surface.

### B273 — a subscription has no current value, and the guide's `nextData` helper hangs

- **Where from:** lens 4.
- **What a user hits:** `docs/live-queries.md`'s `nextData(recent)` resolves on
  the _next_ `data`; called where the guide calls it, after `recent` has
  emitted, it waits for a write that never comes (the guide's run timed out
  there). A backend fanning one live query out to late joiners (an SSE endpoint
  per request) has to cache the last emission itself, because nothing exposes
  it.
- **Candidate:** a read-only `sub.current` (the last emitted payload, or
  `undefined` before the first) and a `sub.next()` / first-value promise that
  resolves immediately when one exists; the guide's helper rewritten on it.

### B274 — row-returning bulk writes are an emitter only

- **Where from:** lens 2 (cases 35, 37).
- **What a user hits:** Kysely's `insert … returning` / `update … returning`
  port to `createMany`/`updateMany` with `stream: true`, which returns a
  `MutationStream` emitter: not awaitable, not async-iterable — unlike
  `findMany({ stream: true })` two sections away. Every port wraps it in a
  hand-written promise (`data` into an array, `finish`/`error` to settle).
- **Candidate:** `MutationStream` is also `PromiseLike<Result[]>` (resolve on
  `finish` with the rows, reject on the first `error` unless `continueOnError`)
  and `AsyncIterable<Result>`, keeping the events.

### B275 — a cursor anchored on values, not on a row that may be gone

- **Where from:** lens 2 (cases 16, 16b, `kysely/src/cur.ts`).
- **What a user hits:** an API that hands out a keyset token — Kysely's
  `(created_at, id) < ($1, $2)` — has no cosmo spelling: `cursor` takes a
  primary key and reads the anchor's order values from the row, so the token
  must be a row that still exists. When the end row of a page is hard-deleted
  between requests, the next page is empty and the walk ends with rows still
  ahead (`specs/pagination.md` "Cursor row gone", by design). The hand-written
  `OR` form works but is not the row comparison the cursor compiles to.
- **Candidate:** `cursor: { after: { createdAt, id } }` (values for every order
  key plus the primary key), compiled to the same keyset as a row cursor, with
  `endCursor` able to emit it. Decision: worth a new cursor form before 1.0?
- **Decided (2026-10-05):** build it.

### B276 — `docs/from-kysely.md`

- **Where from:** lens 2.
- **What:** the 38-case mapping as a guide, beside `from-prisma.md` and
  `from-drizzle.md`: what ports directly (above), what needs an entry-file
  `CustomSql` column (aggregate `filter` in a projection, `date_trunc` grouping,
  `coalesce` in a projection, window functions — `rank() over (…)` has no form
  at all, `$raw` returns only model columns), what has no verb
  (`insert …
  select`: `$execute`), the cursor (B275), `.returning()` (B274),
  `orderBy` as an object (an array is refused) with `$sql` needing `dir`, and
  the value types (`int8` as `bigint`, counts as numbers).

### B277 — `check:docs --run`: execute the guides, not only type-check them

- **Where from:** lens 4 (`docs/exec.ts`, `docs/join.py`).
- **What:** type-checking let through a snippet that throws on its first line
  (B271), a helper that hangs (B273), a headline claim that is false at start-up
  (B268), `raw-sql.md`'s `%` needing `pg_trgm` (absent from the blog database),
  guides that create one slug twice (`read-replicas.md:80`,
  `timestamps-versions.md:67`) and slugs the blog seed never makes (`hello`,
  `versioned`, `drafts-are-fine`). A `--run` mode — the probe's approach:
  concatenate, comment out `@ts-expect-error` statements, run each guide against
  a freshly seeded blog database under a timeout, report each failing statement
  by guide line — in CI beside the e2e job, with a `<!-- docs-check: no-run -->`
  marker for blocks that are illustrative only. The blog seed gains the rows the
  guides name.

### B278 — two misleading error texts

- **Where from:** lenses 1 and 2.
- `having: { _count: { gt: 9 } }` (the spelling is
  `_count: { _all: { gt: 9 } }`) fails with
  `unknown column issue.gt — if the table has it, the metadata
  artifact is behind: re-run cosmo generate`
  — pointing at the artifact for a typo in an aggregate block.
- A refusal inside a relation filter names the related model with the root's
  path: querying `owner`, the message is
  ``cosmo: item:
  `where.AND[0].Items.none.i.notIn[0]` expects a whole number``
  — `item` has no `where.AND[0].Items`.
- **Candidate:** the aggregate block's own message ("`_count` in `having` takes
  `_all` or a column"); a nested refusal names the root model.

## Filed while building the thirteenth round (2026-10-02)

### B260 — tenant scopes: a default `where` per model, stamped on create

- **Where from:** B258's decision (2026-10-02): tenancy stays by hand for now,
  and the "scopes" alternative the RLS brainstorm (2026-09-27, kept closed)
  floated gets a spec of its own.
- **What a user hits:** a multi-tenant app writes the tenant `where` at every
  call site; `examples/tasks/src/tenancy.ts` concentrates it in bound helpers,
  and one forgotten call site reads another tenant's rows.
- **Candidate:** a client-side scope per model — a `where` ANDed into every read
  and write, a column stamped on every create (like soft delete's visibility and
  `UpdatedAt`'s stamp) — with exact live matching and no transaction per read,
  but not enforced by the database. Open questions for the spec: how a scope is
  bound (a scoped client, `db.$scope({ workspaceId })`), its interaction with
  relations into unscoped models, `$raw`, the read cache key, and the self-write
  images.
- **Specified (2026-10-03):** `specs/tenant-scopes.md`, with the user's four
  decisions: a `Tenant<…>` tag `pull` writes from `cosmo.json#tenantKey`; the
  root client refuses tagged models (`$unscoped` is the escape); direct column
  only (`generate` warns about a child without it); one value per scope. Next:
  the four-stage build in the spec's "Build plan", in a fresh session.

### B261 — `examples/blog`'s slug index goes partial at the v0.15.0 re-pin

- **Where from:** B251. `docs/soft-delete.md` recommends a partial unique, and
  the blog example uses a full `UNIQUE` on `posts.slug`.
- **Why not now:** the example installs cosmo `#v0.14.0`, whose `pull` drops a
  partial unique and whose artifact has no `liveUniques`; its CI would fail.
- **Fix:** in the re-pin commit after v0.15.0 is tagged, a migration
  `drop constraint posts_slug_key; create unique index posts_slug_live on posts
  (slug) where deleted_at is null`,
  then `cosmo pull` + `cosmo generate`.
