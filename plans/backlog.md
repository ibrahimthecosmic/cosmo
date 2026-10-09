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
B-number in the archive, or in this file (B403 at this writing).

Ordering within a section is by judged value, highest first. Assessment rounds
file their findings as one section each, newest first.

The twenty-third round (B379–B394) and the twenty-second (B365–B378) landed
2026-10-08, after B364 (found building round 21), the twenty-first round
(B353–B363), the twentieth (B340–B352) and the nineteenth (B328–B339), which
landed 2026-10-07, and the eighteenth (B318–B327), the seventeenth (B299–B310)
and B316/B317, the sixteenth (B290–B298), the fifteenth (B282–B289), the
fourteenth (B263–B278), the thirteenth (B244–B259, with B262), the twelfth
(B233–B242, with B243), the eleventh (B225–B232) and the tenth (B208–B224); all
are archived in `plans/history/backlog-landed.md`.

## Randomized nested reads, one huge value, randomized schema evolution (assessment 2026-10-09, twenty-fourth round)

Three lenses no round had run, inline, Postgres 18 (`cosmo-postgis`, 5433) as
the referee. Probes are in `probe/round24/` (git-excluded); scratch databases
`cosmo_probe_r24_{nest,big,verify,entry,ret}` and
`cosmo_probe_r24_evo{1..6,99}`.

**Decided 2026-10-09** (the user delegated every choice): build all eight in one
pass on one branch, in this order — what kills the process or returns wrong data
first, then wrong pages, then failures and their wording: B395, B396, B397,
B398, B399, B401, B402, B400. B396 adds a read error where values used to come
back wrong, and B399 reclassifies a pass-through error, so this round cannot
ship as a 1.x patch and does not count toward the 1.0 exit rule. B403 (below,
requested) is built after this round merges, on its own branch, starting with
`specs/lazy-bytes.md` from its decided entry.

- **Randomized nested reads** (`nest/diff.mjs`, `nest/diffsd.mjs`). A seeded
  generator of `findMany`/`findOne` trees up to five relation levels deep over
  eight models (to-one, to-many, has-one, self-relations both ways, a
  many-to-many join table): per level `where` (scalar operators with 3VL,
  `AND`/`OR`/`NOT`, to-one filters and `null`, `some`/`none`/`every`, `_count`
  and `_avg`/`_sum`/`_min`/`_max` filters), `orderBy` (columns with `nulls`,
  to-one hops, `_count`, relation aggregates), `pageSize` with `offset`/`page`,
  `distinct`, `select`/`include`/`omit`, `_count` with a `where`, aggregate
  projections; at the root also cursor walks (`take` ±, `skip`, gone and
  invisible anchors). Checked against an in-memory reference evaluator, not SQL.
  A second pass tags four models `DeletedAt` and draws
  `withDeleted`/`onlyDeleted` at every level, on `_count` and on the root.
  - **Held:** 13,000 trees at depth 3–5, 6,000 more with soft delete at every
    depth, 1,400 through `stream: true`: **zero** mismatches outside the two
    classes below. Injected reference faults (offset by one, `nulls` default,
    `distinct` off, `every`'s NULL) are caught.
  - **The yield:** both in root cursor walks (B397, B398).
- **One huge value** (`big/`). `text`, `bytea`, `jsonb` (one long string, and
  650k small objects), `int[]` at 10 MB, 100 MB, 200–300 MB and 600 MB through
  `create` (with and without the returned row), `findOne`, `include`, a to-one
  `select`, `stream`, a `where` equality, `update`, `createMany`, a wrong-typed
  slot, live queries (`REPLICA IDENTITY FULL`: insert, update of another column,
  delete), the read cache's `maxBytes`, and 10M-element `in`/`notIn` lists.
  - **Held:** every native-transport path to 300 MB (text) and 200 MB (bytea),
    values exact; a live query over a 50 MB row through insert/update/delete;
    the read cache holds a 30 MB result and refuses 70 MB and 200 MB; heap
    returns to baseline after each value (the 200 MB external string V8 keeps
    after GC is the same under the raw driver, unreachable from JS); a 600 MB
    value that cannot become a JS string fails the read and leaves the pool
    healthy; `in` lists of 10M ids at ~1 µs per id, root and nested.
  - **The yield:** the JSON transport (B395, B399), error text (B401) and V8's
    string ceiling (B402).
- **Randomized schema evolution** (`evo/evo.mjs`). Six seeds × 40 random steps
  (add/drop/rename/retype columns, NOT NULL both ways, add/drop foreign keys,
  add/drop/rename tables, enum add/rename value, unique constraints, inserts),
  each a migration file through `cosmo migrate` → `generate` →
  `generate --check` → a second `pull` that must change nothing; then the fresh
  client's `$verify`, a read of every model compared value- and type-wise with
  `to_jsonb` of the rows, an include of every relation and a create read back
  raw; then the previous step's client (yesterday's artifact, still running)
  held to "`$verify()` reports the drift, or its reads and writes are right".
  Targeted beside it: entry annotations (`Hidden`, `Json<…>`, `DeletedAt`) over
  renamed, retyped and dropped columns and tables; `$verify` over eleven benign
  changes; an old build's reads over ten retypes.
  - **Held:** 240 steps — every migrate/pull/generate succeeded, `--check` and
    the re-pull never moved, every fresh client verified and round-tripped every
    model; the old build's `$verify` reported every incompatible step (96), and
    whenever it passed, the old build's reads and writes were right. Forcing the
    harness to ignore `$verify` shows it catches the incompatible steps (missing
    relations/columns raise `SchemaDriftError` at the statement). Renamed or
    retyped annotated columns and vanished tables are each named by `pull` and
    refused by `generate` with the fix.
  - **The yield:** `$verify`'s false alarms (B400) and a read path with no drift
    defense for retypes (B396).

### B395 — a large `bytea` read through an include or a live query kills the process (landed 2026-10-09)

- **Where from:** the huge-value lens (`big/big.mjs 100 b`, `big/liveb.mjs`).
- **What a user hits:** a 100 MB `bytea` that a plain `findOne` reads in 1.1 s
  takes the whole process down when it arrives nested — an `include`, or any
  live query (whose refresh rides the JSON transport):
  `FATAL ERROR: invalid
  array length Allocation failed - JavaScript heap out of memory`,
  exit 134, no catchable error. Below that it is ~130 ms per MB: a 10 MB file
  through an include is 1.35 s (69 ms plain), through a live query 1.8 s (179 ms
  awaited), 90 MB takes 11.4 s of blocked event loop.
- **Cause:** `decode.ts#base64Bytes` is `Uint8Array.from(atob(value), …)`:
  `from` over an iterable collects every byte into a temporary JS array first,
  which past ~2^27 elements cannot be allocated.
- **Candidate fix:** decode with `Uint8Array.fromBase64` (Node 26, Deno and Bun
  have it, and it skips the newlines Postgres's base64 carries), falling back to
  a loop that writes into a preallocated `Uint8Array` where it is absent
  (workerd unverified). Pin: a unit over a multi-megabyte value and Postgres's
  line-wrapped base64; an e2e reading 100 MB nested.
- **Decided (2026-10-09, delegated by the user):** Build as proposed:
  `Uint8Array.fromBase64` where present, a preallocated-buffer loop otherwise
  (runtime-agnostic, no `Buffer`). A plain bug fix.
- **Landed:** `decode.ts#base64Decoder` takes the host's `Uint8Array.fromBase64`
  (Node 26, Deno, Bun) and falls back to `base64Loop` (`atob` into one
  preallocated buffer) — no per-byte JS array either way. Pins: a decode unit
  over 3 MB of every octet in Postgres's line-wrapped base64, through the plan,
  the fallback and a host's own; `huge_test.ts` reads a 100 MB `bytea` through
  an include and a live query, byte-exact.

### B396 — a column retyped under a running build reads silently as its new type (landed 2026-10-09)

- **Where from:** the evolution lens with `$verify`'s answer ignored
  (`evo/evo_force.mjs`), then `ret/` over ten retypes on a default client.
- **What a user hits:** a build without `verifySchema` (the default) keeps
  reading after a migration retypes a column, and the values arrive in the new
  type under the old one's TypeScript type. A `boolean` column holding `false`
  retyped to `text` reads `"false"` — truthy, so `if (row.active)` takes the
  true branch; `date` → `timestamptz` reads `Invalid Date`; `jsonb` → `text`
  reads the JSON as a string; `text` → `boolean` reads a boolean. The same in
  includes and live queries. Writes to those columns already fail loudly
  (`SchemaDriftError`, mapped from `42804`), and so does every statement naming
  a missing column or table; `number` and `bigint` families coerce correctly.
  `specs/metadata.md` says drift "surfaced at whichever statement first touched
  a moved column" — for a retype, a read never does.
- **Cause:** the decoders trust the carrier: the `string`, `boolean` and `json`
  families pass through whatever the driver parsed from the column's actual OID,
  and the `date` decoder parses whatever text arrives.
- **Candidate fix:** check the result's column type OIDs against the artifact
  once per prepared statement on the native transport (the driver's
  RowDescription has them) and raise `SchemaDriftError` naming the column, as
  the write path does; on the JSON transport, have each family's decoder refuse
  a carrier of the wrong JS type (a `string` family receiving a boolean, a
  `boolean` family receiving a string, an unparseable date) with the same error.
  Decision: whether the read check is unconditional or rides `verifySchema`.
- **Decided (2026-10-09, delegated by the user):** Build, **unconditionally** —
  not behind `verifySchema`: a silently wrong value is the worst class this
  design can produce, and the check costs one comparison per prepared statement.
  The rule is the carrier, not the spelling: a read raises `SchemaDriftError`
  (naming the model, column, the artifact's type and the database's) when the
  column's current type would decode to a different JS carrier than the
  artifact's family promises; a change the family still decodes correctly
  (`integer` → `bigint`/`numeric` under `number`, `varchar` → `text`, an enum →
  `text`) passes. Native transport: compare the result's RowDescription OIDs
  once per prepared statement (and on re-prepare). JSON transport: each family's
  decoder refuses a carrier of the wrong JS type (a `string` family meeting a
  boolean, a `boolean` family meeting a string, a `date` decoder whose parse is
  invalid) with the same error. Live queries surface it as their `error`.
  `specs/metadata.md` and `errors.md` say reads are now defended.
- **Landed:** natively, `decode.ts#checkCarriers` compares each projected
  column's RowDescription OID (built-in types; enum and extension OIDs are not
  judged) against its family's carriers once per prepared statement and plan — a
  re-prepare after DDL is a new statement object in the driver, so it is checked
  again (`decodeRows` runs it at every native decode site; the plan's `expect`
  is set by `buildProjection`). On the JSON transport `jsonGuard` refuses a
  non-string for the string-carrier families and a non-boolean for `boolean`,
  `listDecoder` refuses a non-array, the `bigint` decoder a fraction or word;
  dates on both transports go through a strict `dateParser` (text the column's
  type never prints is drift; an out-of-range year still parses to an Invalid
  Date, B191). All raise `SchemaDriftError` (`42804`, model, prop, column) via
  `readDrift`; `CustomSql` columns are never judged. Pins: `read_drift_test.ts`
  (six retypes natively and nested, four benign retypes, a bigint holding a
  fraction, a live query's `error`), decode units for every branch. Specs:
  `metadata.md` "Drift defense on reads", `errors.md`.

### B397 — a cursor whose row is gone resumes mid-order instead of an empty page (landed 2026-10-09)

- **Where from:** the nested-reads lens (12 seeds, anchor id 9999), reduced in
  `nest/gone.mjs`.
- **What a user hits:** `specs/pagination.md` promises "Cursor row gone … no
  rows". That holds for an order over `NOT NULL` columns of the row; it fails
  when any order key is nullable, a `_count`, a to-one hop or a relation
  aggregate.
  `project.findMany({ orderBy: { ownerId: 'desc' }, cursor: { id:
  9999 }, take: 3 })`
  returns `[11, 6, 10]`; `nulls: 'first'`, `Tasks:
  { _count }` forward and
  `Owner: { name }`, `Tasks: { _max }` backward do the same. The `endCursor` +
  `skip: 1` walk whose last row was hard-deleted between requests restarts in
  the NULL region instead of ending (and repeats or skips rows). Another
  tenant's row as a cursor — documented as "missing, so the page is empty" —
  gives a non-empty page too, of the caller's own rows.
- **Cause:** `compile.ts#buildKeyset` relies on "a missing anchor row makes
  every comparison NULL ⇒ no rows". The NULL-aware branches
  (`is not distinct from`, the nulls-placement terms of `afterAnchor`) are true
  against a NULL anchor.
- **Candidate fix:** conjoin `exists(<anchor row>)` (the anchor subquery's own
  `from`/`where`, as `cursorAnchorExpr` builds it) to a row cursor's keyset;
  value cursors are unaffected. Pin: each key kind × both directions with a
  missing anchor, and a tenant-scoped cursor on another tenant's row.
- **Decided (2026-10-09, delegated by the user):** Build as proposed:
  `exists(<anchor row>)` conjoined to every row cursor's keyset. A plain bug fix
  (the spec already promises the empty page).
- **Landed:** `compile.ts#buildKeyset` conjoins `exists(<anchor row>)`
  (`anchorQuery`, shared with `cursorAnchorExpr`, so the tenant's scope applies
  to it) after the keyset — after, so the index condition still leads; the live
  probe takes `(not keyset and exists)`. Value cursors are unchanged. Pins:
  `cursor_walk_test.ts` (seven key kinds × both directions, a deleted
  `endCursor`), `tenant_test.ts` (another tenant's anchor over a nullable key),
  the cursor SQL units updated.

### B398 — `distinct` with a cursor dedupes after the keyset: a walk repeats groups (landed 2026-10-09)

- **Where from:** the nested-reads lens (38 seeds), reduced in `nest/walk.mjs`.
- **What a user hits:**
  `comment.findMany({ distinct: ['body'], orderBy: { id:
  'asc' } })` returns 8
  rows (8 distinct bodies); walking the same query with
  `cursor: endCursor, take: 3, skip: 1` returns 33 rows over ten pages and would
  keep going — `hay` at ids 1, 5, 8, 19, 27, … because each page re-picks a
  representative among the rows past the anchor. A backward page (`take: -3`)
  picks each group's _last_ row in the order, not its first.
  `specs/pagination.md` allows the combination "as in Prisma" without saying
  what a page is.
- **Cause:** the keyset is part of the `where` of the inner
  `select distinct on (…)`; the outer layer only re-orders and limits.
- **Candidate fix:** keep the inner `distinct on` over the whole filtered set in
  the user's order, and apply the keyset (on the projected `__o` order aliases
  and the anchor's) plus the walk direction in the outer layer — a page is then
  a window of the plain `distinct` read. Or refuse `distinct` with a cursor by
  name. Decision for the user; the spec gains the sentence either way.
- **Decided (2026-10-09, delegated by the user):** Fix the semantics, do not
  refuse (refusing breaks code that works on a single page): a cursor page is a
  window of the plain `distinct` read. The inner `distinct on` runs over the
  whole filtered set in the user's order; the keyset (on the `__o` aliases
  against the anchor's values, the anchor's own group representative included)
  and the walk direction apply in the outer layer, so a backward page shows the
  same representatives as the forward walk. `specs/pagination.md` gains the
  sentence; a walk's union equals the `distinct` read, pinned.
- **Landed:** a cursor over `distinct` builds a `DistinctWalk`: the level's
  `distinct on` runs in the caller's (unflipped) order, and the keyset — over
  the outer layer's `__o`/`__k` aliases (`distinctRefs`; `__k` is an item's
  compare form, a domain over an enum) — and the walk's direction apply in the
  outer layer (`buildLevelCore`, `buildLiveWindow`); the live `qne` and the
  `outside` probe read the deduplicated rows too. Pins: `cursor_walk_test.ts` (a
  forward walk's union is the plain read, backward pages, a descending nullable
  order, the live window and peeks), a compile unit for the SQL shape.
  `specs/pagination.md` gains the paragraph.

### B399 — the JSON transport's 256 MB cap fails includes and whole live queries with a raw error (landed 2026-10-09)

- **Where from:** the huge-value lens (`big/big.mjs 300 t`, `big/edge.mjs agg`,
  `big/live.mjs`, `big/live2.mjs`).
- **What a user hits:** a value over 256 MB in an `include`, or a to-many
  include whose rows together pass it (three 100 MB rows under one owner), fails
  with a raw `PostgresError 54000` ("string too long to represent as jsonb
  string" / "total size of jsonb array elements exceeds the maximum of 268435455
  bytes") while the plain read of the same rows works. Every live query
  aggregates its whole result into one `jsonb_agg`, so **any** live query whose
  result passes 256 MB as JSON fails — 30 rows of 10 MB, paged or not — where
  the awaited `findMany` returns all 30, and it then retries every 30 s forever
  (by B149's backoff, one `error` per streak). `specs/query-compilation.md` says
  the cap is "1GB".
- **Candidate fix:** map `54000` from a statement cosmo built on the JSON
  transport to a `CosmoError` naming the cap and the way out (the awaited read,
  `select` fewer columns, a smaller page), stop the live retry loop on it (it
  cannot succeed by waiting), correct the spec to 256 MB and say it in
  `docs/live-queries.md`. Moving the live statement onto the native transport is
  the larger alternative. Decision for the user.
- **Decided (2026-10-09, delegated by the user):** Map and stop the futile
  retries; keep the live statement on the JSON transport (moving it is a larger
  change with its own risks, out of scope). `54000` from a statement cosmo built
  with a JSON projection becomes a `CosmoError` (reason `result-too-large`)
  naming the 256 MB jsonb cap, the relation or live query, and the ways out (the
  awaited read, a narrower `select`, a smaller page). A live query that fails
  with it emits that error once and stops its timer-driven backoff: it re-runs
  only on a new stale mark (a write that may have shrunk the result), `patch()`,
  page navigation or `reload()`. `specs/query-compilation.md` corrects "1GB" to
  256 MB; `docs/live-queries.md` states the cap.
- **Landed:** reason `result-too-large` (`CosmoErrorReason`, pinned in
  `type-tests.ts`); `errors.ts#resultTooLarge` maps a read's `54000` carrying
  the server's jsonb-cap message (a write's passes through). A live query whose
  refresh fails with it sets `futile`, and `live.ts`'s `end` then skips the
  unconditional re-ask: it runs again only on a new stale mark, `patch()`, a
  page move or `reload()`. Pins: an errors unit (three messages, live, write,
  another `54000`), `huge_test.ts` (an include over 270 MB, a live query that
  errs once, does not retry for 1.5 s, and recovers on a shrinking write).
  `query-compilation.md` corrected to 256 MB; `live-queries.md` states it.

### B400 — `$verify` / `verifySchema` reports benign type-modifier changes as drift (landed 2026-10-09)

- **Where from:** the evolution lens's targeted `verify/` probe.
- **What a user hits:** after `varchar(20)` → `varchar(50)` or `text`,
  `numeric(10,2)` → `numeric(12,2)` or `numeric`, or `timestamp(3)` →
  `timestamp(6)`, an old build reads and writes exactly as before — and
  `$verify()` raises `SchemaMismatchError`. Under `verifySchema: true` that
  holds the client shut for good, so every pod of the previous build that
  restarts during a rolling deploy after a routine widening migration refuses to
  serve. (A check constraint, a default and `SET NOT NULL` pass, as specified;
  `integer` → `bigint` and an added enum label are mismatches by B215's rules
  and are not part of this item.)
- **Cause:** `specs/metadata.md` compares types "as `format_type()` spells
  them", typmod included.
- **Candidate fix:** compare the base type (and the decode family), and report a
  typmod change only in the narrowing direction (a shorter `varchar`, fewer
  digits or scale, less timestamp precision) — the direction where an old
  build's writes start failing. Decision for the user, since it changes what a
  mismatch is.
- **Decided (2026-10-09, delegated by the user):** Build: report a type-modifier
  change only when it narrows — a shorter `varchar(n)`/`bit varying(n)`, `text`
  → `varchar(n)`, fewer `numeric` digits or less scale (or unconstrained →
  constrained), less `timestamp`/`time`/`interval` precision; any change to
  `char(n)` or `bit(n)` (fixed width changes padding); a typmod change on any
  other type stays a mismatch (conservative). Widening passes. The base type is
  still compared exactly. `specs/metadata.md` "What it compares" gains the rule.
- **Landed:** `verify.ts#widens` parses the bounded families as `format_type`
  spells them (`varchar`/`text`, `bit varying`, `numeric`, `timestamp`/`time`
  with and without zone, `interval` with its fields) and passes a change that
  only widens, at the same array depth. Pins: a verify unit over 33 pairs and
  through `diff`; a `verify_test.ts` step (widen to `varchar(200)` and `text`
  pass, `varchar(60)` is the one difference). `metadata.md` "What it compares"
  gains the rule.

### B401 — a rejected value comes back whole in the error message (landed 2026-10-09)

- **Where from:** the huge-value lens (`badSlot`, `badWhere`).
- **What a user hits:** a 300 MB string sent to an `integer` slot, in `data` or
  a `where`, fails with `DataError 22P02` whose `message` is 314,572,905
  characters — Postgres echoes the input
  (`invalid input syntax for type
  integer: "bbbb…"`) and cosmo wraps it whole.
  A logger, Sentry or a JSON error response carries the full value; at 10 MB it
  is a 10 MB log line. cosmo's own refusals already show values truncated.
- **Candidate fix:** cap the quoted server text in the mapped message (the
  `showValue` length cosmo uses for its own), keeping the untruncated server
  error on `cause`. Pin: a 1 MB string into an integer column in `create` and in
  `where`; the message stays under a few hundred characters.
- **Decided (2026-10-09, delegated by the user):** Build as proposed: the mapped
  message quotes at most the `showValue` length of the server's text; the
  untruncated server error stays on `cause`.
- **Landed:** `errors.ts#serverText` caps the quoted server text at 128
  characters plus its length, in the `DataError`, unnamed-violation, `2200H`,
  `57014` and `55P03` messages; `cause` keeps it whole. Pins: an errors unit (a
  1 MB echo, each class), `huge_test.ts` (`create` and `where` with 1 MB into an
  integer column).

### B402 — values past V8's string limit fail with raw errors that name nothing (landed 2026-10-09)

- **Where from:** the huge-value lens (`big/many2.mjs`, `big/edge.mjs huge`,
  `big/many.mjs bytea`).
- **What a user hits:** `createMany` whose values for one column pass ~512 MB in
  total (6 × 100 MB) fails with a bare `RangeError: Invalid string length` from
  `where.ts#arrayLiteral` — each column ships as one text-array literal — where
  six `create` calls work. A read of a `text` over 512 MiB, or a `bytea` over
  256 MiB (its hex form), fails with Node's `ERR_STRING_TOO_LONG`, naming
  neither the model nor the column. The client and pool survive both.
- **Candidate fix:** `createMany` splits its statement by encoded size as well
  as by row count, inside one transaction (or refuses by name past a budget);
  map `ERR_STRING_TOO_LONG` at decode to a `CosmoError` naming the column and
  the way out (`$sql` `length()`/`substring()`, or a `select` without it).
  Document the ceilings in `docs/postgres-types.md`.
- **Decided (2026-10-09, delegated by the user):** Build both halves:
  `createMany` splits its statement by encoded column size as well as row count
  (budget well under V8's string limit, e.g. 64 MiB per column literal), all
  chunks in one transaction so the call stays atomic; `ERR_STRING_TOO_LONG` at
  decode becomes a `CosmoError` naming the model, column and size, pointing at
  `LazyBytes` (B403) and `$sql` `substring()`. `docs/postgres-types.md` states
  the ceilings.
- **Landed:** `mutate.ts#createManyChunks` also cuts a slice when any batch
  column's `textWeight` estimate passes `BATCH_TEXT_BUDGET` (64 MiB); the slices
  already ran in one transaction. A read's `ERR_STRING_TOO_LONG` maps to a
  `CosmoError` (reason `limit`) naming the model, verb and the wide columns of
  the statement's description (`errors.ts#stringTooLong`, `mapError`'s new
  `statement` argument). Pins: mutate units (by column, per column, one value
  alone, the estimate), an errors unit, `huge_test.ts` (3 × 30 MB → two
  statements, stored whole; a failing second slice commits nothing).
  `postgres-types.md` "Large values" states the ceilings.

## Requested (2026-10-09)

### B403 — `LazyBytes`: a `bytea` column read as a handle, streamed in chunks on demand

- **Where from:** the user, after round 24's huge-value lens (B395, B402): a
  large `bytea` today is bound as one parameter on write and arrives as one
  `DataRow` on read — 200 MB of hex text, then a 200 MB buffer — and
  `stream:
  true` streams rows, not a row's bytes. The ask: a find returns
  `{ name, age, picture: <handle> }` and the bytes load only when read.
- **What Postgres offers** (probed in `probe/round24/big/lazy.mjs`, 64 MB
  value): no streaming of one value in either direction on the wire. Partial
  reads exist — `substring(col from $o for $n)` — and their cost depends on
  storage: under `STORAGE EXTERNAL` a 1 MB slice costs 3–17 ms wherever it sits;
  under the default compressed storage it costs 8.6 ms at offset 0, 51 ms at 32
  MB, 64 ms at 63 MB (the prefix is decompressed each time), so a chunked read
  of a compressed value is quadratic. `xmin` moves on every update of the row, a
  no-op update included. COPY `FROM STDIN` streams a value in with flat client
  memory (the server still assembles it, 1 GB per field); large objects stream
  both ways without a size cap.
- **Decided (2026-10-09, the user delegated the choices):**
  - **The tag.** `picture: LazyBytes` in the entry file, on a `bytea` column
    only (`generate` refuses it elsewhere). The column leaves the default
    projection; reads — default rows, `select: { picture: true }`, includes,
    streams, live queries — carry a `BytesHandle` instead, or `null` when the
    column is NULL. The projection adds `octet_length(col)` (which reads the
    TOAST pointer, not the value), the primary key and `xmin`, so the handle
    knows its size and null-ness without a round trip and no byte rides the JSON
    transport (B395's path is never reached). Filters take `isNull` only;
    `orderBy`, `distinct`, `groupBy` and aggregates refuse the column by name.
  - **The handle.** `size` (a number, from the read), `stream({ chunk? })` → a
    web `ReadableStream<Uint8Array>` (pull-driven, default 1 MiB chunks, one
    pooled statement per chunk, no connection held between chunks, so it runs on
    Node, Deno, Bun and workerd alike), `slice(start, end)` → `Uint8Array`, and
    `bytes()` for the whole value. Each chunk is
    `select substring(col from $o for $n) from t where <pk> = $k and xmin = $x`.
  - **Consistency: pin the row version.** Outside a transaction a chunk that
    finds no row raises `BytesChangedError` (a `CosmoError`: the row was updated
    or deleted since the read; re-read it). Any update of the row counts, not
    only of this column — `xmin` cannot tell them apart, and a torn stream is
    the failure that must never happen. Inside a `$transaction` the handle reads
    on the transaction's connection and snapshot (consistent under repeatable
    read and serializable, pinned by `xmin` under read committed) and is closed
    when the transaction ends (a typed error after).
  - **Storage.** `generate` warns for each `LazyBytes` column whose `attstorage`
    is not `e`, naming the
    `ALTER TABLE … ALTER COLUMN … SET
    STORAGE EXTERNAL` to run (it affects
    new writes; existing values keep their storage until rewritten), with the
    measured cost in the docs. A warning, not a refusal: a column of small
    values loses nothing.
  - **Leaving the process.** `toJSON` throws a `CosmoError` naming the field — a
    silent marker in a JSON response would hide missing data. The read cache
    stores the descriptor (key, `xmin`, size) and builds a fresh handle per hit;
    a live query emits a fresh handle per emission, and a change to the row
    moves `xmin`, so it re-emits.
  - **Writes, second stage of the same item.** `create`/`update` accept a
    `Uint8Array` as today, and also a `ReadableStream<Uint8Array>` or
    `AsyncIterable<Uint8Array>` for a `LazyBytes` column: inside one
    transaction, the row is written without the column, the bytes are COPYed as
    hex into a `pg_temp` table, and one `UPDATE … FROM` sets the column — flat
    client memory, the server's 1 GB field cap stated in the docs. Not chunked
    `col = col || $chunk` (it rewrites the value per chunk).
  - **Not large objects.** An `oid` column would stream both ways without a cap,
    but logical decoding does not carry large objects (live queries and the
    relay would never see a change), and deleting the row orphans the object
    without a `lo_manage` trigger or `vacuumlo`. Left as a possible second tag
    if a user needs past 1 GB.
- **Fixes on the way:** B402's read ceiling disappears for tagged columns (a
  value over V8's string limit streams in chunks); B395 is still fixed on its
  own for untagged `bytea`.
- **Pins:** chunk reads equal the stored bytes at boundaries (empty value,
  exactly one chunk, chunk ± 1, 300 MB); `BytesChangedError` on an update and a
  delete between chunks; a handle inside a transaction under each isolation and
  after commit; `toJSON`; the read cache and a live query re-emitting after an
  update; the `generate` storage warning; type pins (`BytesHandle | null`, the
  refused operators); a streamed write of 300 MB with client memory flat.
