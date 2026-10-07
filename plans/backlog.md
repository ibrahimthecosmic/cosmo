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
B-number in the archive, or in this file (B378 at this writing).

Ordering within a section is by judged value, highest first. Assessment rounds
file their findings as one section each, newest first.

B364 (found building round 21), the twenty-first round (B353–B363), the
twentieth (B340–B352) and the nineteenth (B328–B339) landed 2026-10-07, after
the eighteenth (B318–B327), the seventeenth (B299–B310) and B316/B317, the
sixteenth (B290–B298), the fifteenth (B282–B289), the fourteenth (B263–B278),
the thirteenth (B244–B259, with B262), the twelfth (B233–B242, with B243), the
eleventh (B225–B232) and the tenth (B208–B224); all are archived in
`plans/history/backlog-landed.md`.

## Randomized live queries, runtime error messages, a memory-starved host, every Postgres type (assessment 2026-10-08, twenty-second round)

Four lenses no round had run, inline, Postgres 18 (`cosmo-postgis`, 5433) as the
referee. Probes are in `probe/round22/` (git-excluded); scratch databases
`cosmo_probe_r22_{live,err,mem,big,types,wide,match}`.

**Decided 2026-10-08:** build all 14 in one pass on one branch, in this order —
the live blockers first, then error mapping, then the type surface: B365, B366,
B367, B369, B373, B374, B372, B371, B377, B370, B368, B375, B376, B378. B368 and
B370 change public types (B368 breaking for re-pulled columns), so this round
cannot ship as a 1.x patch.

- **Randomized live queries** (`live/run.ts`). A seeded generator of live-query
  shapes over seven related tables (to-one, to-many, self, many-to-many through
  a join table): `where` trees with `some`/`every`/`none`/`_count` and to-one
  filters, nested `include`/`select` with per-embed `where`/`orderBy`/
  `pageSize`/`offset`, `_count` and `_max`/`_min`/`_sum` projections, relation
  `orderBy`, offset/`count: false`/cursor pages, `distinct`, `findOne`, `count`,
  `aggregate`, `groupBy` with `having`. 60 subscriptions per seed, then 30
  rounds of 1–3 random write transactions (raw SQL through replication, client
  writes, nested creates, rolled-back transactions, primary-key changes,
  cascades) with `patch()` and page navigation mixed in. After every round each
  subscription's `current` must equal a fresh read, its replayed `delta` stream
  must equal `current`'s rows, and its last emission must be settled. A run with
  30% of subscriptions throttled to 60 s must fail (it does: 5 stale).
  - **Held:** 30 seeds on a direct slot (`DEFAULT` identity on five tables), 15
    with `FULL` identity everywhere (keyed refreshes 3–18 per seed), 10 through
    a relay — about 100,000 subscription checks, **zero** stale results, zero
    delta replays that disagree, every last emission settled. Deleting or
    re-keying a cursor's anchor row empties the window the same way a fresh read
    does.
  - **The yield:** a `patch()` that is refused still installs the refused query
    (B366). A `delta` on a projection without the key cannot be applied (B370).
- **Runtime error messages** (`err/p1.ts`). About 90 failures triggered from
  user code: every constraint kind (a partial unique index, an expression index,
  compound, primary key, `createMany`, nested, upsert; missing, referenced,
  composite and deferred foreign keys; not-null; column, named, table and domain
  checks; exclusion; trigger-raised SQLSTATEs), data errors, not-found,
  versions, every transaction failure, drift, views, pass-through, connection,
  intake refusals and options. Each was read for the model, the field, the fix,
  the call site in its stack, and whether a sentinel value leaked.
  - **Held:** every mapped class names the model, the properties and the
    constraint, and most name the fix. `TransactionAbortedError` names the
    earlier statement that aborted the transaction. A deferred FK failing at
    `COMMIT` maps with its model. Drift names the column and `pull` +
    `generate`. The connection errors name the query. No constraint message
    carries a value.
  - **The yield:** `ON DELETE RESTRICT` is unmapped (B367). Refusals and
    pass-through errors carry no caller frame (B371). A `DataError` names no
    model (B372). `subscribe` inside a transaction opens a live query anyway
    (B373). An `eq` on a type with no `=` leaks a raw `42883` (B374). Refusals
    echo the value they got, at any length (B377).
- **A memory-starved host** (`mem/`). Node 26 under `systemd-run` cgroup caps
  (`MemoryMax`, `CPUQuota`) against a 500k-row table and 1,000 boards × 50
  cards. Cosmo's array read peaks at 1.3× the raw driver (550 MB vs 415 MB for
  500k rows); `stream: true` reads all 500k in a 96 MB cap; offset pages in 160
  MB. A 500k-row `UPDATE` on a watched table leaves the live client flat (109
  MB) and refreshes within a second. 3,000 live subscriptions cost ~20 KB of
  heap each and a write touching all of them settles in 2.9 s (45 s at 10% of a
  CPU, no errors). `createMany` of 300k rows fits a 512 MB cap. An unbounded
  live `findMany` over 100k rows peaks at 1.6× the plain read (old and new
  result during a refresh). The built `dist/` adds 13 MB RSS over the bare
  driver. Everything held; the one sharp edge is `generate` on 1,000 models in a
  512 MB container (B378).
- **Every Postgres type** (`types/run.ts`, `wide/`, `match/`). One table with 87
  columns, one per type: every numeric, text, temporal, network, bit, geometric,
  range and multirange type, `oid`/`regclass`/`pg_lsn`/`int2vector`, json, xml,
  `ltree`/`hstore`/`vector`/PostGIS, an enum, a composite, domains, and 17 array
  types. Seeded rows of edge literals (NaN, ±Infinity, −0, `infinity` dates,
  microseconds, BC dates, 24:00, empty ranges, array NULLs, quoted array
  elements). Per value: the raw driver, a direct read, the same row through an
  `include`, a live query and a mutation's returned row; writing back what was
  read must store the same server text; `eq` on the read value must find the
  row. Then `orderBy`/`groupBy`/`distinct`/`_min`/`in` on every column, and a
  live-matcher matrix of 30 pairs Postgres calls equal but spells differently.
  - **Held:** the four decode paths agree on every type, apart from the
    documented `-0` through JSON. Write-back is identity everywhere except JS's
    own limits (−0, JSON numbers past 2^53, `json` text formatting). Every
    unorderable or ungroupable type is refused by name. The live matcher
    refreshes on all 30 pairs: `numeric` 1.1 vs 1.10, `-0`, `char(n)` padding,
    `yes` for true, `Jan 1 2026`, `+05:30` instants, `24:00`, `timetz`
    spellings, uuid case and braces, `interval` 1 day vs 24:00, citext.
  - **The yield:** a model read with more than 50 columns cannot be included or
    subscribed live at all (B365). Arrays of enums, dates, numerics and nine
    more element types are text in and out (B368). A domain over an array cannot
    be written (B369). Opaque `inet` gains a netmask (B375). `int[][]` is typed
    flat (B376).

### B365 — a model read with more than 50 columns cannot be included or subscribed live

- **Where from:** the types lens (`types/run.ts`, every row), isolated in
  `wide/p.ts` on a 61-column table.
- **What a user hits:** a table with more than 50 columns — common in real
  schemas (round 19's GitLab dump has hundreds) — reads fine directly, but every
  live query on it (`findOne`, `findMany`, any surface, default projection)
  fails with a raw `PostgresError 54023`, "cannot pass more than 100 arguments
  to a function". So does a to-one `include` of it from another model, and any
  `select` naming 51+ columns there. Measured: `select` of 50 columns works, 51
  fails. Direct reads, mutations' returned rows, the to-many embed and
  `stream: true` all work, so the failure appears only once an app goes live or
  adds the include.
- **Cause:** the JSON row is built with one `jsonb_build_object(k1, v1, …)`, two
  arguments per column, and Postgres caps a function call at 100
  (`FUNC_MAX_ARGS`).
- **Candidate fix:** build rows wider than 50 keys as
  `jsonb_build_object(…50 pairs…) || jsonb_build_object(…)` (every site that
  builds a row object: the to-one lateral, the live row shape, anything else a
  grep finds); pin a 120-column model through include, live (every surface),
  keyed refresh and delta in e2e.
- **Decided (2026-10-08):** Build. Chunk every row-object build site into
  `jsonb_build_object(≤50 pairs) || …` (grep every `jsonb_build_object` /
  `json_build_object` emitter: to-one lateral, live row shape, keyed refresh,
  delta, mutation return). Pin a 120-column model through include, every live
  surface, keyed refresh and delta. First in the build: it blocks live queries
  outright on real schemas.

### B366 — a refused `patch()` installs the refused query; the live query fails every refresh after

- **Where from:** the live lens: 1–3 stale subscriptions in 13 of the first 30
  seeds, every one with an `error` and a refused patch. Isolated in
  `live/patchfail.ts`.
- **What a user hits:** `sub.patch(q)` with a query the runtime refuses (an
  unknown column, `in: 3`, a cursor surface patched without `orderBy`) throws,
  as documented. But the subscription now holds the refused query: every refresh
  recompiles it and emits the same `error` with backoff, and `current` never
  moves again — on cursor, offset and `findOne` surfaces alike. An app that
  catches the throw, as it should, keeps a subscription that is silently dead.
- **Cause:** `move()` assigns `this.query` and leaves the share group before
  `buildTables()` compiles the new query (`src/client/subscription.ts`).
- **Candidate fix:** compile (and validate) the patched query fully before
  touching any state, so a refused patch throws and leaves the subscription on
  its old query, still refreshing. Check page navigation (`jump`, `next`/`prev`
  on cursor surfaces) for the same order. Pin: refused patch → write → the old
  query's fresh data arrives, with no `error`.
- **Decided (2026-10-08):** Build. `patch()` and navigation compile + validate
  the new query into locals first and only then swap state; a refusal throws and
  the subscription keeps refreshing its old query. Pin it on offset, cursor and
  `findOne` surfaces, plus `jump()` to an invalid page.

### B367 — `ON DELETE RESTRICT` (SQLSTATE 23001) passes through unmapped

- **Where from:** the errors lens (`err/p1.ts` "fk/composite referenced";
  single-column confirmed in `err/p2.ts`).
- **What a user hits:** deleting a row still referenced through a foreign key
  declared `ON DELETE RESTRICT` gets a raw `PostgresError` with code `23001`,
  not a `ForeignKeyError { kind: 'referenced' }`. There's no model, no relation,
  and no caller frame in its stack. `NO ACTION` (the default) maps fine.
  `RESTRICT` is what Prisma emits for every required relation, so every schema
  migrated from Prisma hits it (and `docs/from-prisma.md` sends those users
  here).
- **Candidate fix:** map `23001` like `23503`'s referenced case (the message
  names the constraint and the child table the same way); add it to
  `specs/errors.md` and the class table in `docs/errors.md`; pin single and
  composite.
- **Decided (2026-10-08):** Build. `23001` maps to
  `ForeignKeyError { kind: 'referenced' }`, exactly like `23503`'s referenced
  case; documented in both errors files; pinned single and composite.

### B368 — arrays of enums, dates, timestamps, numerics and nine more element types are text in and out

- **Where from:** the types lens (`types/run.ts` carriers; writes in
  `types/c.ts`).
- **What a user hits:** `pull` emits `ScalarList` only for text, varchar, char,
  the integers, the floats, bool and uuid elements
  (`src/cli/pgtypes.ts#ARRAY_ELEMENTS`); every other `elem[]` is `Opaque`.
  `color[]`, `date[]`, `timestamptz[]`, `numeric[]`, `jsonb[]`, `bytea[]`,
  `interval[]`, `inet[]`, `citext[]`, a composite's array, a domain's array and
  a range's array are `Opaque<'color[]'>`. They read as the Postgres array
  literal (`"{red,NULL}"`, `"{\"2026-01-01 00:00:00.123456+00\",infinity}"`),
  and a write must be a hand-quoted literal (`aEnum: ['red']` is refused,
  `'{red}'` works). The raw driver parses all of them into arrays. Enum lists
  especially are an everyday column (Prisma has them as `Color[]`).
- **Candidate fix (contract decision):** grow `ScalarList` to the element
  families cosmo already decodes. An enum array is `ScalarList<Color>`, with
  enum-typed `has`/`contains` filters. `date[]`/`timestamptz[]` give `Date[]`
  under the same decode rules (infinity, microseconds, naive). `numeric[]` gives
  `string[]` (Decimal). `jsonb[]` gives parsed values. `bytea[]` gives
  `Uint8Array[]`. `interval[]`/`inet[]`/`citext[]` give `string[]`. Composite,
  domain and range arrays stay `Opaque` or get decoded per element. Writes
  serialize element-wise. Pinned against the raw driver. The alternative is to
  keep `Opaque` but decode its arrays to `string[]` of element text.
- **Decided (2026-10-08):** Grow `ScalarList` (not Opaque → `string[]`).
  Elements: enum (`ScalarList<Color>`, enum-typed operators),
  `date`/`timestamptz`/`timestamp` (`Date[]` under the same infinity /
  microsecond / naive rules as the scalar), `numeric` (`string[]`, the Decimal
  carrier), `jsonb`/`json` (parsed values), `bytea` (`Uint8Array[]`),
  `interval`/`time`/`timetz`/`inet`/`cidr`/`citext`/`macaddr` (`string[]`), and
  a domain array resolves to its base element (`posint[]` → `number[]`).
  Composite, range and geometric arrays stay `Opaque`. Writes serialize
  element-wise; reads go through the four decode paths (direct, include, live,
  mutation) and are pinned against the raw driver with the round's edge values.
  A re-pull changes these columns' types: an upgrading note in `CHANGELOG.md`.

### B369 — a domain over an array is typed and read as a list, but every write is refused

- **Where from:** the types lens (`types/run.ts` "roundtrip-throws c_ilist";
  `types/c.ts`).
- **What a user hits:** `create domain intlist as int[]`; `pull` emits
  `ScalarList<number>`, and reads return `[1, 2]`. But `create`/`update` with
  `[1, 2]` — which the types accept — throws "a `intlist` column takes a single
  value, got an array — it would be stringified into the column". The payload
  check reads the column's declared type (the domain), not its base type.
- **Candidate fix:** resolve a domain to its base type in the write-side family
  check (the read side and the type layer already do); pin create, update and
  `push` on a domain-over-array column.
- **Decided (2026-10-08):** Build. The write-side family check resolves a domain
  to its base type, as the read side and types already do; pin create, update
  and `push`.

### B370 — a `delta` on a projection without the key cannot be applied

- **Where from:** the live lens (`live/run.ts` skips such subscriptions;
  isolated in `err/delta.ts`).
- **What a user hits:** `docs/live-queries.md` says `removed` carries primary
  keys "even when your projection leaves it out", and that applying a delta
  keeps a copy correct. With `select: { name: true }`, `added` and `changed`
  carry rows without the key. Two identical rows are added; then
  `removed: [{ id: 3 }]` and `changed: [{ name: 'renamed' }]` arrive, and the
  consumer cannot tell which of its two copies either refers to.
- **Candidate fix (contract decision):** give every `added`/`changed` entry its
  key. Either always include the key columns in delta rows (they're typed as the
  projection, so this widens the row), or keep the rows and add parallel
  `addedKeys`/`changedKeys`, or make each entry `{ key, row }` (breaking for the
  documented shape). Or document that a delta needs the key in the projection
  and refuse a `delta` listener on a key-less projection.
- **Decided (2026-10-08):** Delta rows carry the key: every `added`/`changed`
  row includes the primary-key columns even when the projection leaves them out,
  and the type says so (`Row & PrimaryKey<M>`, the shape `removed` already
  uses). Additive, no index coupling, and a consumer applies a delta with
  `map.set(row.id, row)`. Measure `bench:types` (the delta event type grows).
  `data` rows stay exactly the projection.

### B371 — refusals and pass-through errors carry no caller frame in their stack

- **Where from:** the errors lens: `site: NONE` across `err/p1.ts`.
- **What a user hits:** a mapped database error (unique, FK, drift, …) has the
  awaiting user frame in its stack (`at async handler (routes.ts:42)`), because
  it is built inside the awaited statement. Three kinds don't. Every intake
  refusal (`invalid-query`: unknown column, bad operator, a cursor without
  `orderBy`, an Invalid Date, …) is thrown from the thenable's `then`, so its
  stack is cosmo-internal only. Every driver pass-through (`P0001` from a
  trigger, `42883`, `42501`, `3D000`, `28P01`) keeps the driver's socket frames.
  And `QueryTimeoutError` is built in a timer. An error tracker groups all of
  them by cosmo's internal frame or the driver's, and the user cannot find the
  call. A trigger's `RAISE EXCEPTION` is the usual way business rules reach an
  app. A pass-through also names no model or verb.
- **Candidate fix:** run intake inside the same awaited path the statement runs
  in, so the async stack reaches the caller. Rethrow pass-throughs and timeouts
  from inside that await: the same object, with the caller's frames appended
  (the `transaction.ts` splice is the precedent), plus `model`/`verb` as
  properties. The driver's shape stays (`name`, `code`, fields), which is the
  pass-through contract. Live `error` events could carry the `subscribe` call
  site the same way. Measure the cost on the hot path (round 15's harness)
  before keeping any per-call capture.
- **Decided (2026-10-08):** Build, error path only — no per-call capture. (a)
  Intake runs inside the async function that awaits the statement, so V8's async
  stack trace reaches the caller for free. (b) A pass-through error gets the
  caller's frames appended in `runStatement`'s catch (an
  `Error.captureStackTrace` taken there includes the async frames; cost only on
  failure), plus `model`/`verb` properties; class, `name`, `code` and fields
  stay the driver's. (c) `QueryTimeoutError` is built in the awaiting function,
  not the timer. Live `error` events stay as they are. Verify (a) on the
  round-15 hot-path harness: no regression is allowed.

### B372 — a `DataError`, and a constraint error the server names no table for, carry no model

- **Where from:** the errors lens (`err/p1.ts` data/*, check/domain,
  check/trigger, unique/trigger).
- **What a user hits:** "cosmo: invalid data for Postgres — value too long for
  type character varying(5) (SQLSTATE 22001)" says which type but not which
  model, verb or column, and `DataError` has no `model` field at all. A wide
  payload leaves the user guessing. A domain's check and a trigger-raised
  `23514`/`23505` say "violated on the database" with no model, although the
  statement that failed was `account.update`. (Also: "references a org row" —
  the article is always "a".)
- **Candidate fix:** fill `model` and `verb` from the statement on every mapped
  error the server did not attribute. When a typmod error names a type that
  exactly one column of the payload has, name that column ("account.name
  (varchar(5))"). Fix the article.
- **Decided (2026-10-08):** Build. Every mapped error the server did not
  attribute gets `model`/`verb` from the statement; `DataError` gains both
  fields. A typmod error (22001/22003/22026) names the column when exactly one
  payload column has that type. Fix the article ("an org").

### B373 — `subscribe: true` on a transaction client opens a live query anyway

- **Where from:** the errors lens (`err/p2.ts`).
- **What a user hits:** `docs/live-queries.md`: "a live query never runs inside
  `$transaction`". But `tx.org.findMany({ subscribe: true })` inside a callback
  returns a working subscription. It emits `data` and outlives the transaction,
  with no error and no warning. Its first read's connection and snapshot are
  unclear (the transaction's, possibly uncommitted state).
- **Candidate fix:** refuse `subscribe` on a transaction-bound client
  (`invalid-state`, naming the root client as the place to open it), on every
  read verb; pin it.
- **Decided (2026-10-08):** Build. `subscribe` on a transaction-bound client is
  refused (`invalid-state`) on every read verb, naming the root client.

### B374 — `eq` / `neq` / `in` on a type with no `=` reaches Postgres as a raw `42883`

- **Where from:** the types lens (`types/run.ts` eq-throws; `types/agg.ts`).
- **What a user hits:** `where: { location: { eq: '(1,2)' } }` on a `point`
  (also `polygon`, `box`, `path`, `line`, `lseg`, `circle`, `xml`) is accepted
  by the types and fails with a raw `PostgresError` "operator does not exist:
  point = point", with no model and no caller frame. `groupBy`, `orderBy` and
  `distinct` on the same columns are refused by name ("Postgres has no equality
  operator for point").
- **Candidate fix:** apply the `groupBy` equality check to the equality
  operators (`eq`, `neq`, `in`, `notIn`) at intake; narrow the Opaque operator
  set at the type level for those pg types if `pull` can tell (it knows the
  type).
- **Decided (2026-10-08):** Build. Runtime: `eq`/`neq`/`in`/`notIn` on a type
  with no equality operator is refused at intake with the `groupBy` wording.
  Types: the Opaque operator set drops those operators for the built-in
  no-equality types (`point`, `line`, `lseg`, `box`, `path`, `polygon`,
  `circle`, `xml`) if `bench:types` stays flat; otherwise runtime only.

### B375 — an `Opaque` `inet` reads with its netmask (`10.0.0.1/32`)

- **Where from:** the types lens (`types/c.ts`).
- **What a user hits:** an IP stored as `'10.0.0.1'` reads as `'10.0.0.1/32'`
  (`'::1'` as `'::1/128'`), while `psql`, the raw driver and Postgres's own
  output print `10.0.0.1`. The opaque read goes through `::text`, and for `inet`
  that cast is `text(inet)`, which always appends the mask. An audit log that
  displays the IP shows the suffix.
- **Candidate fix:** read opaque columns through the type's output function
  (e.g. `format('%s', col)`, or `inet` → `host`-style only when the mask is full
  — check `cidr` stays as is), or map `inet` specially; pin both types.
- **Decided (2026-10-08):** Build. Opaque values render through the type's
  output function (`format('%s', col)` or equivalent) on every path, not the
  `::text` cast. Pin `inet`/`cidr` and that every Opaque type still reads as
  before.

### B376 — `int[][]` is typed as a flat list and reads nested

- **Where from:** the types lens (`types/run.ts` carriers, `a_int2d`).
- **What a user hits:** a multi-dimensional array column pulls as
  `ScalarList<number>` (`number[]`), but reads `[[1, 2], [3, 4]]`. Code typed
  from the model indexes into what it thinks are numbers. Postgres does not
  record dimensions in the type, so `pull` cannot know from `int[]` alone, but
  `int[][]` written in DDL is recorded as `attndims = 2`.
- **Candidate fix:** use `pg_attribute.attndims` (> 1) to emit a nested type, or
  `Opaque` with a note. Decide whether `ScalarList` operators apply.
- **Decided (2026-10-08):** Build, last. `pull` reads `attndims`: > 1 emits a
  nested carrier (`ScalarList<E, 2>`-style dims parameter, or the nested array
  type with only `eq`/`neq`/`isNull`). The doc notes that Postgres does not
  enforce dimensions, so `int[]` can still hold a nested value.

### B377 — a refusal echoes the value it got, at any length

- **Where from:** the errors lens (`err/p1.ts` "intake/in not a list").
- **What a user hits:** `where: { email: { in: req.body.email } }` with a string
  gets "expects an array, got "<the whole string>"" — a request value in the
  message, at any length (a 1 MB body is a 1 MB message), and in logs.
  `docs/errors.md` "What errors contain" lists where values go and doesn't list
  this.
- **Candidate fix:** `showValue` truncates strings (say 40 characters, then `…`)
  and names the type with the length beyond that. List it under "What errors
  contain".
- **Decided (2026-10-08):** Build. `showValue` caps strings at 64 characters
  (then `…` and the length); `docs/errors.md` "What errors contain" lists
  refusal messages.

### B378 — loose ends: `generate`'s memory on 1,000 models, stale embed prose

- **Where from:** the memory lens (`mem/big/`) and the live lens.
- **What a user hits:** `cosmo generate` on 1,000 models peaks at 554 MB RSS,
  and in a 512 MB container Node sizes its heap to ~256 MB and aborts with
  "JavaScript heap out of memory". That's the TypeScript checker: `tsc` on the
  entry file alone takes 495 MB, and type-checking a one-line client file takes
  912 MB. Separately, `specs/query-compilation.md` says a to-many embed applies
  `take`/`skip` (and "`take: 0` embeds"), while the runtime takes
  `pageSize`/`offset` and refuses `take` with a clear message.
- **Candidate fix:** a "large schemas" note in `docs/schema-workflow.md` (and
  `deployment.md`'s CI section): memory at 1,000 models, and
  `NODE_OPTIONS=--max-old-space-size=…`. Fix the spec prose to the embed's real
  options.
- **Decided (2026-10-08):** Docs only: the large-schemas note (`generate` ≈
  `tsc` memory, `NODE_OPTIONS=--max-old-space-size`) and the spec prose fix.
