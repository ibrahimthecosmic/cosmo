# Changelog

## Unreleased

## v1.0.1 — 2026-10-10

A patch: what cutting 1.0 found. Nothing to upgrade beyond the install line.

### Fixed

- **`subscription-setup --check` checks the tenant-key identity** (B437). With a
  tenant key (`tenantKey` / `subscription.tenantKey`, or `--tenant-key` beside
  `--check`, no longer refused there), each table `subscription-setup` would
  still give a replica identity holding the column is a gap, exit 1. It answered
  "ready" while one was missing — the gap `migrate`'s own hand-off names — so a
  deploy step gating on it let a tenant-scoped app through without it.

## v1.0.0 — 2026-10-10

The first stable release: from here on, every 1.x keeps what
[`docs/compatibility.md`](docs/compatibility.md) promises, and only a 2.0 breaks
it. What it adds since v0.16.0: the eighteenth assessment's findings
(B318–B327), the first round judged against the 1.0 bar: what 1.0 would freeze
that a later release could only change by breaking it; then the nineteenth's
(B328–B339): the WAL's odd shapes, a real-world schema (GitLab's), types against
runtime at random, and isolation under real anomalies; then the twentieth's
(B340–B352): code generic over cosmo, the database's own history, a frozen
process, real hand-written queries, libraries around cosmo, and files from
another OS; then the twenty-first's (B353–B363): randomized schemas, upgrading
from v0.16.0, and porting from TypeORM; then the twenty-second's (B365–B378):
randomized live queries, runtime error messages read, a memory-starved host, and
every Postgres type; then the twenty-third's (B379–B394): randomized aggregates
and concurrency, injection fuzz, DDL under a warm app, sharing the database, a
year compressed, an agent writing the app, and the suite mutated; then the
twenty-fourth's (B395–B402): randomized nested reads, one huge value, and
randomized schema evolution; `LazyBytes` (B403), the large `bytea` it called
for; the twenty-fifth's (B404–B412): `LazyBytes` attacked, values JavaScript and
Postgres disagree on, and the migration pipeline fuzzed; and the twenty-sixth's
(B413–B423), the last before 1.0: the 1.0 surface swept again, the formats that
must last through 1.x, the upgrade to 1.0 executed, and defaults and config
fuzzed; and the twenty-seventh's (B424–B433): coding agents as the users, what
they pay in context to learn cosmo, and the repositories going public; and what
building it found (B434–B436): a relay registration lost while the connection
came up, and what the re-measured agents still looked for.

**The supported Postgres is 18 or newer** (it was 13): CI tests 18 only, and the
weekly 13–17 matrix is retired. Nothing in cosmo checks the server's version,
but a failure on 13–17 is no longer a break of `docs/compatibility.md`.

**Upgrading:** re-run `cosmo pull`, then `cosmo generate`. Pull now records
foreign-key actions (introspection cache version 3) and the artifact carries
them (format 4, B320); a format-3 artifact still reads, without the re-read
below. Several spellings change: `relay.graceMs` and the other relay durations
lose their `Ms` (`relay.grace`, `relay.stallTimeout`, …), and `DbNow`'s
`{ now: { plusMs } }` is `{ now: { plus } }` (B326) — each old spelling is
refused by name, pointing at the new one. `db.$unscoped` no longer has
`$disconnect`, `$metrics`, `$cache`, `$ready` or `$verify` (B321): use them on
`db`. A tenant refusal's `reason` is `'tenant-scope'`, not `'invalid-query'`
(B322). Unknown keys inside `onConflict`, `subscribe`, `stream`, `lock`,
`$disconnect()` and a `_count.select` entry are refused (B319).

A to-one relation (belongsTo or hasOne) whose target model is soft-deletable is
typed `| null` unless its argument says `withDeleted: true` (B332): `null` is
what the runtime returns for a soft-deleted target, and the compiler now points
at each read that needs a narrowing. A polymorphic discriminator column accepts
only its map's keys on write, in the types and at runtime (B337).
`aggregate({})` and `aggregate()` no longer type-check (B338); the runtime
always refused them. On the next `pull`, a compound foreign key that no cached
name holds is named from its own columns (`AutoCanceledBy`, `Assignee`) instead
of its target's (B334); names a cache already holds stay. Two foreign keys on
the same columns become one relation (B331), and a column with a validated
`CHECK (col IS NOT NULL)` pulls as non-null (B336). A relay whose slot belongs
to another database of the cluster now fails to start (B333): give each
database's relay its own `relay.slot`.

A key a query may leave out is optional in its row (B342): a `boolean` pick (now
accepted), a key a conditional spread may drop, every key of a wide
`Select<Model>` / `Include<Model>` parameter. The compiler points at each read
of such a key that needs a check — it was typed present and crashed at runtime.
`select: { x: false }` leaves `x` out instead of being refused. The driver fork
moves to **v3.8.15** (B344). An app that reconnects to a restarted relay with a
position ahead of the relay's stream is reset, where it used to resume (B340).

A column named after an `Object.prototype` member (`constructor`, `toString`,
`valueOf`, …) pulls as `constructor_` on the next `pull` (B354): code reading
such a column reads the new key. Every literal on such a model failed to
compile. On a `NOT NULL` json column, a top-level `null` in a payload no longer
type-checks (B360) — it was a `NotNullViolationError` at runtime; write
`JsonNull` for the JSON `null` document. `null` in a unique selector (`update`,
`delete`, `upsert`, `connect`) is refused (B353). A `tsvector` in a payload is
refused (B359). `pull` refuses to replace a cache a newer cosmo wrote unless
`--force` (B357).

Arrays of enums, dates, timestamps, numerics, `jsonb`, `bytea`, intervals,
times, `inet` / `cidr` / `macaddr` / `citext` and a domain's base type pull as
`ScalarList` instead of `Opaque<'x[]'>` on the next `pull` (B368): they read as
arrays of the element's carrier (`Mood[]`, `Date[]`, `string[]`, `Uint8Array[]`,
documents) and write as arrays, where they read and wrote the Postgres array
literal. A column declared `int[][]` pulls as `ScalarList<number[]>` (B376). An
`inet` reads `10.0.0.1`, not `10.0.0.1/32` (B375). A live delta's `added` /
`changed` rows always carry the primary key (B370). `subscribe` on a
transaction's client now throws (B373); open the subscription on the root
client. On an `Opaque` geometric or `xml` column, `eq` / `neq` / `in` / `notIn`
no longer type-check (B374) — Postgres has no `=` for them, and the runtime
refuses them by name.

The driver fork moves to **v3.8.17** (B379, B380, B382, B387). Some input
accepted until now is refused, each because it was silently wrong: a
`$savepoint` name past 63 bytes or holding a NUL (B384), a duration past
2,147,483,647 ms — `queryTimeout: Number.MAX_SAFE_INTEGER` among them; leave the
option out for no limit — (B385), a range `bounds` other than `[]` `[)` `(]`
`()` (B392), an empty `groupBy` `by`, a picker value other than `true`
(`_avg: { score: false }`) and an unknown block in `having` (B393). `isNull` on
a `_count` in `having` no longer type-checks (B393): a count is never null. Two
errors that passed through now map: a value an extension type's input function
refuses (`ltree`, `hstore`, `tsquery`: `42601` / `42622` with no position) is a
`DataError` (B388), and a `42883` / `42804` on a column whose type changed under
the client is a `SchemaDriftError` naming it (B389) — code that matched the raw
`PostgresError` codes there sees the cosmo class.

A read of a column whose type changed under the running build now raises
`SchemaDriftError` where its value used to arrive in the new type (B396): a
`boolean` retyped to `text` read `"false"`, which is truthy. A retype the
property's type still holds (`integer` → `bigint`, `varchar` → `text`, an enum →
`text`) reads on. A `54000` from an include or a live query past `jsonb`'s 256
MB cap is a `CosmoError` of reason `result-too-large` (B399), and a live query
failing with it no longer retries on a timer. A cursor over a `distinct` read
pages through the rows of the plain `distinct` read (B398): each group once, a
backward page the same rows.

`BytesHandle.slice()` reads its bounds as `Blob.slice` does (B412): a negative
bound counts from the end (`slice(-5)` is the last five bytes) where it clamped
to 0. A streamed `LazyBytes` write obeys its `signal` and `queryTimeout`, which
covers the whole write (B407): a stalled source used to hold its connection and
transaction forever; it now rejects with the signal's reason or a
`QueryTimeoutError`, and a failed write cancels its source. A handle over a
`bool`, timestamp, `date` or `bytea` primary key reads its own row (B404; a
`bool` key read another row's bytes). A live query keyed by a `numeric` past
2^53 or by timestamps microseconds apart follows every row again (B405; an
update could leave it stale). The driver fork moves to **v3.8.18** (B408): a
statement issued in a `$transaction` beside a streamed write waits for its
`COPY` instead of failing with the driver's `COPY_IN_PROGRESS`.

`cosmo migrate` runs each file with `statement_timeout = 0` (B411): a database's
or role's own cap no longer kills a long index build;
`migrations.statementTimeout` or `-- cosmo: statement-timeout <ms>` sets one. A
`-- cosmo: no-transaction` file that leaves its own `BEGIN` open now fails by
name and is rolled back (B406) — it used to be reported applied while its ledger
row rolled back with it. A file that runs `SET SESSION AUTHORIZATION` records
(B409). The splitter takes non-ASCII dollar-quote tags and an `E''` string
continued across a newline (B410), both refused before.

`23001` (`ON DELETE RESTRICT`, what Prisma emits for every required relation) is
a `ForeignKeyError` with `kind: 'referenced'` (B367) where it passed through as
the driver's `PostgresError`. `$transaction`'s `retry` re-runs the callback on a
`ConnectionError` whose `retryable` is `true` — a connection lost before
`COMMIT` was sent — as well as on a `ConcurrencyError` (B343): a callback with a
side effect outside the database (an email, a webhook) can now run twice where
it ran once, so keep such effects after the transaction (B422).

A server that refuses the connection — too many connections (`53300`), no such
database (`3D000`), a refused login (class `28`), no `CONNECT` privilege — is a
`ConnectionError` with the SQLSTATE as `code`, the driver's error as `cause` and
`retryable: false` (B414); it passed through as the driver's `PostgresError`.
Option objects nested inside a checked one are closed (B413): an unknown key in
`subscribe.relay` (`tokn` connected with no token), in a `codecs` or `scalars`
entry, in `custom` (a model or a column the artifact does not have) or in
`BytesHandle.stream()` is refused, and `bytes()` takes no argument. `cosmo.json`
refuses a blank string key (`"project": ""` was an identity of its own; leave
the key out), a `migrations.table` past 63 bytes, a `migrations.lockTimeout` or
`statementTimeout` past 2,147,483,647 ms, and a `relay.priority` past nine
digits (B417, B419); `--ha-priority` is bounded the same way. A blank value for
a flag, `env:` with no variable name, a bad `migrate new` name and a stray word
beside `--version` are usage errors, exit 2 (B418), where some were exit 4. A
subscription-setup that rewrites the publication's record says so instead of "up
to date", and keeps the keys of it a newer cosmo wrote (B415).

### Added

- **`cosmo subscription-setup --check`** (B434): is this database ready for live
  queries? One line per gap — `wal_level`, the publication, a model table not in
  it or not in the database, a table without a replica identity — and exit 1 on
  any, 0 when ready. It reads the catalog and changes nothing. The guides answer
  what the re-measured agents still had to dig for: what `createMany` with
  `skipDuplicates` returns and which error an `ifVersion` miss raises (in
  `docs/agents.md`), an API page with a next token (`pagination.md`), counting
  two relations away and soft-deleted rows in relation counts (`projection.md`),
  and what re-runs a live query (`live-queries/README.md`); then what their
  re-run still asked (B436): the live `data` payload and the top-N form on the
  map, that the bulk verbs return a count, a per-author report in
  `projection.md`, and the index a keyset walk under a `where` wants.
- **A license** (B429): cosmo is under the Apache License 2.0 from 1.0.0 on;
  earlier releases had none. The code in `docs/` and everything under
  `examples/` is under 0BSD, so a snippet pasted into an app carries no notice.
- **The guides ship in the package, cut for coding agents** (B426, B427): the
  installed package carries `docs/`, so an agent reads
  `node_modules/cosmo/docs/` instead of the type sources. The nineteen largest
  guides are directories now, one file per part of at most about 3k tokens, in
  the order `README.md`'s "In this guide" lists (`docs/querying.md` is
  `docs/querying/README.md`, its pagination `docs/querying/pagination.md`, …).
  `docs/agents.md` is the one-page map — the files of a project, the schema
  loop, the client on one screen, the habits from other ORMs that do not compile
  — and getting-started ends with a block to paste into a project's `CLAUDE.md`
  or `AGENTS.md`.
- **`SECURITY.md` and `CONTRIBUTING.md`** (B433): report a vulnerability
  privately through GitHub; the gate a pull request passes.
- **Cursor tokens: `client.<model>.cursorOf(values)`** (B424): a value cursor's
  anchor as one opaque string, safe in a URL, that `cursor: { after: token }`
  takes back — for an API that hands out page tokens. Values that crossed JSON
  on their own lost a timestamp's microseconds, and a walk over rows written in
  one millisecond returned the same page forever; the token keeps them, and
  bigints, `NaN` and the infinities. A token cut, altered or made for another
  model is refused. Tokens a 1.x release made are read by every later 1.x.
- **`migrations.statementTimeout` and `-- cosmo: statement-timeout <ms>`**
  (B411): a cap on each migration statement, `0` (none) by default whatever the
  server's own. And two hints on a failed file: a statement that cannot run
  inside a transaction names `-- cosmo: no-transaction`, and a new enum value
  used where it is added says to move its first use into a later file.
- **`LazyBytes`** (B403, `specs/lazy-bytes.md`): tag a `bytea` column and a read
  carries a `BytesHandle` in its place — the value's `size`, and `stream()`,
  `slice()` and `bytes()` reading it in chunks, one statement each, pinned to
  the row version the read saw (a changed row is `BytesChangedError`). `create`
  and `update` take a `ReadableStream` or `AsyncIterable` of `Uint8Array` for
  it, `COPY`ed in with flat client memory. Filters take `isNull` only. `pull`
  records a `bytea` column's storage, and `generate` warns when a `LazyBytes`
  column is not `STORAGE EXTERNAL`. `docs/postgres-types.md` "Large binary
  values".
- **Reason `result-too-large`** (B399): a result past what its transport carries
  — an include, or a live query's whole result, rides one `jsonb` value, which
  Postgres caps at 256 MB. The message names the way out: the awaited read,
  fewer columns, a smaller page.

- **`relay.txBytes` (`--tx-bytes`, default 4 MiB)** (B330): the encoded change
  one transaction may buffer in the relay. Past it the relay keeps none of its
  rows and sends its tables as whole-table marks, in both modes; `/metrics`
  counts it as `oversized`, Prometheus as `oversized_transactions_total`.
- **The `missing-translation` warning** (B339): a required translated column
  that reads `null` because its row has no translation row (one written by a SQL
  seed, a migration or another app) warns once per model through `onWarning`.
  The type stays `string`.

- **`Exact<Q, Shape>`, `FindManyRow<Model, Q>` and `FindOneRow<Model, Q>`**
  (B347): what a helper generic over a query takes and returns — the excess-key
  check moves to the helper's call site, and the row is the one the client
  computes. `docs/typing.md` "Generic code" has the recipe. An `any` query reads
  `any` rows instead of TS2589 / TS2615.
- **Aggregates over an argless `CustomSql` column** (B349): `_sum` / `_avg` over
  a `number` or `bigint` carrier, `_min` / `_max` also `string` and `Date`, in
  `aggregate()`, `groupBy`, `having` and `orderBy`. And the plain-value
  shorthand on one (`year: 2012`), as a column takes (B341).
- **`ConnectionError.retryable`** (B343): `true` when the connection was lost
  inside a transaction before `COMMIT` — rolled back for certain — and
  `$transaction`'s `retry` now runs such a callback again.
- **A `replication` schema difference and the `unpublished-generated-columns`
  warning** (B345): from Postgres 18, a table whose `REPLICA IDENTITY FULL`
  holds a generated column the publication does not publish refuses every UPDATE
  and DELETE — what a database set up on 17 and moved to 18 gets. `$verify()`
  reports it and the live engine warns at start, each naming
  `cosmo subscription-setup`; `docs/deployment.md` has "Moving to a new Postgres
  major".
- **`os-smoke.yml`: the unit suite and a CLI smoke on macOS and Windows**
  (B352), from a path with a space and `ü`, on Windows with a CRLF checkout.
  macOS and Windows are not yet covered by `docs/compatibility.md` (B421): 1.0
  promises Linux, and a later minor may widen it. Until then the workflow runs
  only when dispatched by hand.
- **`docs/compatibility.md` "Between processes"** (B416): a relay and its apps
  of one major interoperate in either order of upgrade, the relays of an `--ha`
  set recognise each other, and the relay's `/metrics` is covered on
  `$metrics()`'s terms. An HA advertisement may carry trailing `key=value`
  fields a later minor adds. The page also states the floors of Bun (≥ 1.4) and
  workerd (`compatibility_date` 2026-09-01, wrangler ≥ 4.130), which CI runs
  beside the newest (B421), and lists the CLI's commands, flags, `cosmo.json`
  keys and exit codes, held to the code by a unit test (B420).
- **Per-column codecs: `Codec<Name, Carrier, Raw>` and the `codecs` option**
  (B358): a column whose value is an encoding of the application's — TypeORM's
  `simple-array` and `simple-json`, a `ValueTransformer`, Drizzle's `customType`
  — reads and writes its carrier through `{ parse, serialize }` registered by
  name on `createClient`. Any pulled column can carry one; it filters by
  identity (`eq`, `neq`, `in`, `notIn`, `isNull`) and has no sort, aggregate,
  `groupBy` or update ops.
- **`JsonNull`** (B360): writes the JSON `null` document (`'null'::jsonb`),
  where `null` writes SQL `NULL`.
- **`cosmo pull --force`** (B357): replace an introspection cache a newer cosmo
  wrote. The cache records `generatedBy`, and a cache from a newer cosmo is
  refused naming both versions and the upgrade.
- **Guides**: coming from TypeORM (B361) — the decorator map, find options as
  filters, the join-table name, the `migrations` table, and the encoded columns
  through a `Codec`.
- **Guides**: batching point reads with DataLoader, Prisma's same-tick batching
  being gone (B350); what the typed builder does not express — window functions,
  `UNION`, `ROLLUP`, recursive CTEs — and `$execute` with a row type (B351).
- **Guides**: large schemas (B378) — `generate` needs about the memory `tsc`
  needs to check the models (554 MB at 1,000 models), and the
  `NODE_OPTIONS=--max-old-space-size` that keeps it inside a 512 MB container.

### Changed

- **An error message names the guide file that explains it** (B426, B432):
  `(docs/querying/verbs.md)`, a path inside the installed package, where
  messages cited `specs/` files that do not ship, guides by their old single
  file, or a backlog number (`(B320)`) that meant nothing outside this
  repository.
- **Other ORMs' spellings are refused with cosmo's** (B430): `findFirst`,
  `findUnique` and their `OrThrow` forms are typed as not callable, the type
  naming `findOne`, and a call throws a `CosmoError` saying so (it was
  `TypeError: … is not a function`); `mode: 'insensitive'` beside an operator
  names `iContains` / `iEq` / …; an unknown operator another ORM spells
  (`equals`, `not`, `has`, `hasSome`, `hasEvery`, `isEmpty`) names cosmo's at
  runtime; and an `orderBy` list says its key order is the sort order.
- **`cosmo <command> --help` prints that command's page** (B431): its usage, its
  options, an example and its guide, a few hundred bytes to 2.7 KB, where every
  command printed all 8.3 KB. `cosmo --help` lists the commands. A refused flag
  names its command's page.
- **A server's refusal at connection start is a `ConnectionError`** (B414):
  `53300`, `3D000`, class `28`, and any other `FATAL` a server answers a new
  connection with, with `retryable: false`. The CLI exits 3 on the same set, so
  the two agree; an app that backs off on `ConnectionError` now sees the
  capacity failure (`53300`) that comes and goes.
- **Nested option objects are closed** (B413): `subscribe.relay`, each `codecs`
  and `scalars` entry, `custom`'s models, columns and entries, and
  `BytesHandle.stream()`'s options refuse an unknown key with the nearest name;
  a unit test walks the option schema so no object-valued member ships open.
- **Blank and oversized config values are refused** (B417–B419): a blank string
  key, a ledger table past 63 bytes, the migration timeouts past 2,147,483,647
  ms, a relay priority past ±999,999,999, a blank flag value, `env:` with no
  name, and a `migrate new` name that is not a slug or is past 200 characters —
  each exit 2, naming the key or flag.
- **Durations are bounded by what a timer keeps** (B385): every millisecond
  option that reaches a timer — `queryTimeout`, `retry.delay` and its function's
  answer, `subscribe.throttle` and `every`, the `$disconnect` timeout, the read
  replicas' `cooldown` and `lsnTimeout`, and the relay's durations — is refused
  above 2,147,483,647 (about 24.8 days). Past it every runtime fires at once:
  `queryTimeout: Number.MAX_SAFE_INTEGER` failed every query on the spot as a
  timeout. A per-query `subscribe.throttle` is checked at all now; `'100'`
  reached the timer as a string.
- **Extension-type input errors are `DataError`s** (B388): `42601` / `42622`
  with no position in the statement come from a value's input function (a bad
  `ltree` or `hstore` from a request), not cosmo's SQL — an app paging on "cosmo
  emitted bad SQL" paged on user input. A positioned one still passes through.
  `$execute` is unchanged.
- **A type change is drift** (B389): on a compiled statement's `42883` /
  `42804`, cosmo reads the model's column types from the catalog — through an
  idle pool connection, on the error path only — and a column that no longer has
  the artifact's type makes it a `SchemaDriftError` naming the column and both
  types. When none differs, or no connection is idle, the error passes through.
- **Messages that misdirected** (B391, B394): an unknown relation or column that
  is no typo away lists the names that contain it and the model's own names when
  short, before the stale-artifact advice; sequence exhaustion (`2200H`) says
  the id space is gone and to widen to `bigint`; a through-relation `set` naming
  a missing row says `set`, not `connect`; and `subscription-setup` dropping a
  table another consumer added suggests a publication of its own (`--add-only`
  keeps tables you added).
- **A maybe-undefined cursor is refused on `take`** (B386): the "first page has
  no cursor" shape blamed `where`. `docs/querying.md` shows the two-call form.
- **Arrays are lists of every element family** (B368): `ScalarList` takes enum,
  date and timestamp, numeric, json, bytea, interval, time and inet-family
  elements, and a domain's base; reads go through the four decode paths (direct,
  include, live, a mutation's row) as the scalar would, writes and `push` /
  `remove` serialize element by element, and filters bind the same literal.
  `ScalarList`'s element bound is `JsonPure | Date | Uint8Array`.
- **`int[][]` is a list of arrays** (B376): `pull` reads
  `pg_attribute.attndims`, and the artifact records it as the column's `dims`.
- **A delta row names its row** (B370): `added` / `changed` carry the key
  columns even when the projection leaves them out (typed `Row & Key`); `data`
  stays the projection.
- **`subscribe` inside `$transaction` is refused** (B373, `invalid-state`): it
  opened a client-scope subscription whose first read raced the transaction.
- **Errors name the statement** (B372): a failure the server names no table for
  (a domain's check, a trigger's raise, a rejected value) carries the
  statement's `model`, and every mapped error its `verb`; a `DataError` names
  the payload column when exactly one has the rejected type
  (`invalid data for account.name (character varying(5))`). "references an org
  row", not "a org".
- **Refusals echo at most 64 characters of a string** (B377), then `…` and the
  length; `docs/errors.md` lists them under "What errors contain".
- **Unreleased `main` calls itself `0.17.0-dev`** (B363): an artifact generated
  from a commit between releases is no longer stamped with the last release,
  which that release then refused as newer than itself.
- **Inherited names are suffixed** (B354): a column `constructor`, `toString`,
  `valueOf`, `hasOwnProperty`, `isPrototypeOf`, `propertyIsEnumerable` or
  `toLocaleString` pulls as `<name>_`; the database spelling stays in the
  mapping.
- **A key spelled `id_<name>` or `fk_<name>` names its relation** (B362):
  `id_ancestor` gives `Ancestor`, `fk_customer` `Customer`, `buyer_fk` `Buyer` —
  TypeORM's closure tables among them. Names a cache already holds stay.
- **A `NOT NULL` json column's payload type leaves out `null`** (B360).
- **A key a query may leave out is optional in the row** (B342); `boolean` and
  `false` picks are accepted (`false` leaves the key out).
- **A slot that resumed behind what was applied resets** (B340): a database
  restored from a disk snapshot, or a lagging standby promoted, kept its slot at
  an older position, and every live query froze on rows that no longer exist —
  no error — until writes pushed transaction ids past the old horizon. The
  direct transport and the relay compare the slot's position with the last
  commit they applied and reset below it; an app ahead of a restarted relay's
  stream resets too.
- **The driver fork is v3.8.15** (B344): a statement answered `57P05` (the
  server reaped an idle session under a frozen process) is sent again once on a
  fresh connection.
- **A soft-deletable to-one target is `| null` in the result type** (B332),
  unless the relation's argument carries `withDeleted: true`.
- **A polymorphic discriminator writes only its map's keys** (B337); an unmapped
  value is refused by the types and, for JS callers, at bind time.
- **Compound foreign keys are named from their columns** (B334): the pairs a key
  shares with its target (a tenant or partition column) are dropped, and what is
  left names it, so `(tenant_id, assignee_id)` is `Assignee`, not `User`.
- **Relation names stick to the committed cache** (B318). `pull` keeps the name
  the previous pull gave a relation, and a new one never takes a held name: a
  second key from `shipments` to `warehouses` is `WarehouseRef`, and `Warehouse`
  keeps following the key it always did. Derived from the schema alone, the new
  key sorted first and took the name, and unchanged code read and wrote the
  other key. `pull` says once where the two differ.
- **`db.$unscoped` is a view on the root, like a scoped client** (B321): models,
  `$execute`, `$transaction` and `$primary`, typed `UnscopedClient`.
  `db.$unscoped.$disconnect()` ended the app's pool.
- **Tenant refusals carry `reason: 'tenant-scope'`** (B322), so a cross-tenant
  attempt can be told from a typo.
- **Duration options are bare, readings carry `Ms`** (B326): the relay's
  `cosmo.json` keys match their flags, and `DbNow` takes `{ plus }`.
- **`TenantKey`, `CustomOption` and `TenancyClient` are machinery** (B324);
  `ScopedTransactionClient` names what `tx.$scope(…)` returns.
- **`docs/compatibility.md`** covers `cosmo.json#project`, the warning codes'
  growth, the derived names and the duration rule (B325).

### Fixed

- **A subscription or cached read made while the relay connection was coming up
  was never marked** (B435): a registration or watch made after the `hello` went
  out and before `ready` came back rode neither, and `ready` recorded it as held
  — the subscription missed every change until a reconnect, and a cached read
  was admitted and never evicted before its TTL. `ready` now sends what changed
  meanwhile, and the first read waits for the relay's answer. Two orderings the
  read cache's admission leaned on are now enforced: over a matching relay a
  miss waits for the relay to hold its registration before the statement runs
  (one round trip to the relay), and a statement sent before the stream was live
  is refused even if the stream is up when its rows land.
- **A hard delete of a translated row returned its translated columns as
  `null`** (B425): when another table cascades from the model, the delete
  re-reads its tree after the action ran (B320) — after the translation rows had
  gone with the row — and warned that the row had none. The returned row now
  carries the translations it had, and nothing is blamed on the data.
- **A filter operator named after an `Object.prototype` member was not refused**
  (B430): `where: { title: { toString: 'x' } }` read the prototype's function as
  the operator and bound what it returned into the statement. It is an unknown
  operator now, like any other.
- **`subscription-setup` erased what a newer cosmo records in the publication's
  comment** (B415): a reconcile rewrote the record from scratch, so an older app
  deploying undid a newer one's keys. It replaces only `cosmo.members` now, and
  a rewrite counts as a change, where it printed "up to date".
- **A relay priority past nine digits dropped its relay out of its HA set**
  (B417): it advertised a label no peer parsed. The config and `--ha-priority`
  bound it to ±999,999,999.
- **A `Codec` on a column with a default** (B423): the guide now shows that a
  codec keeps the pulled wrappers outside it, `Auto<Codec<…>>`, where the raw
  error said `Property '__auto' is missing`.
- **A large `bytea` through an include or a live query killed the process**
  (B395): its base64 was decoded through a JS array of every byte — 130 ms a MB,
  and past ~128 MB `FATAL ERROR: invalid array length`, exit 134. It decodes
  straight into one buffer (`Uint8Array.fromBase64` where the runtime has it).
- **A cursor whose row was gone resumed mid-order** (B397) when the order had a
  nullable key, a `nulls` placement, a `_count`, a to-one hop or a relation
  aggregate: the page is empty, as specified — and so is one anchored on another
  tenant's row.
- **`$verify()` and `verifySchema` reported a widened type as drift** (B400):
  `varchar(20)` → `varchar(50)` or `text`, `numeric(10,2)` → `numeric(12,2)`,
  `timestamp(3)` → `timestamp(6)`. An old build reads and writes across one as
  before; a narrowing is still a mismatch.
- **A rejected value came back whole in the error message** (B401): a 300 MB
  string sent to an integer column made a 300 MB `message`. The server's text is
  quoted to 128 characters and its length; `cause` keeps it whole.
- **`createMany` failed past ~512 MB in one column** (B402) with a bare
  `RangeError`: its statements now split by size too, in one transaction. A
  value read past JavaScript's string limit is a `CosmoError` (reason `limit`)
  naming the columns that can hold it, where it was a bare
  `ERR_STRING_TOO_LONG`.
- **An abort cancelled another request's statement** (B379). An `AbortSignal` on
  a read, a write or a `$transaction` sent a CancelRequest and returned the
  connection to the pool at once; the signal landed on whatever the next
  borrower ran — 1–9 innocent transactions per thousand failed `57014` beside
  aborted ones. The driver now sends nothing more on a connection until its
  CancelRequest has landed, and writes nothing behind a cancellable statement.
- **A cancel that landed on COMMIT stranded or poisoned a connection** (B380).
  The session stayed in its transaction, aborted: the callback and batch forms
  kept the connection reserved for good (a lost pool slot; `$disconnect()`
  hung), and the manual form put it back in the pool, where every later `BEGIN`
  failed `25P02` — once 7,076 times in a row. Such a connection is closed now,
  which rolls the transaction back, and the error says nothing was committed.
- **Every raw error leaving `$transaction` was a `TypeError`** (B381): appending
  the caller's frames assigned the driver's read-only `stack`. A `$execute`
  error, a trigger's `RAISE`, an unmapped SQLSTATE keep their class and code
  again.
- **Replication slots exhausted by other consumers killed live queries for the
  process's life** (B382): the failure was raw, never retried, and replayed to
  every later `subscribe`. It is a `CosmoError` naming `max_replication_slots`,
  counted in `setupFailures`, retried in the background on the stream's backoff,
  and a new `subscribe` tries again. A walsender shortage (`53300`) reaches the
  `error` event only as "replication stream lost" (B394).
- **A singular write's re-read failed `25P02` after an in-place column type
  change** (B383): the write and its re-read run in cosmo's own transaction,
  where the driver cannot re-prepare a stale plan. Cosmo runs it again, once per
  stale statement; chunked `createMany` shares it.
- **`$savepoint` names past 63 bytes were one savepoint** (B384): Postgres
  truncates names, so rolling back to one rolled back to the other. Such names,
  and names holding a NUL, are refused.
- **Range `bounds` reached Postgres unchecked** (B392): `bounds: "'"` failed as
  a DataError with JavaScript's `undefined` in its message.
- **Four aggregate intake gaps** (B393): an empty `by` failed as an internal
  error; `_avg: { score: false }` computed the average; `having: { _median }`
  was "not one of the grouped columns";
  `having: { _count: { _all: { isNull:
  true } } }` compiled a constant.
- **The stream's reconnect backoff overflowed** (B387) past 25 attempts: four
  immediate retries in every 32 and a `TimeoutNegativeWarning`.
- **The getting-started guide installed v0.14.0** (B390); a unit test holds
  every install line to the newest release.
- **A model read with more than 50 columns could not be included or live**
  (B365): every live query on it and every to-one include of it failed with a
  raw `54023`, "cannot pass more than 100 arguments to a function". A row object
  is built in 50-pair `jsonb_build_object` calls joined by `||`.
- **A refused `patch()` installed the refused query** (B366): the throw left the
  subscription refreshing a query it could not compile, an `error` per refresh
  and `current` frozen. A patch or a page move compiles first and leaves the old
  query running when refused.
- **`ON DELETE RESTRICT` passed through** (B367): `23001` is a
  `ForeignKeyError { kind: 'referenced' }` — what every Prisma-migrated required
  relation raises.
- **A domain over an array could not be written** (B369): its payload check read
  the domain, not the array under it.
- **Stacks ended inside cosmo or the driver** (B371): a refusal, a pass-through
  (a trigger's `RAISE`, a missing function) and a `QueryTimeoutError` carry the
  frames of the code that awaited the query; a pass-through also gains `model`
  and `verb`. Nothing is captured until something fails.
- **Equality on a type with no `=`** (B374): `eq` / `neq` / `in` / `notIn` on a
  `point`, `polygon`, `box`, `path`, `line`, `lseg`, `circle` or `xml` column,
  and any filter on a `json[]` list, reached Postgres as a raw `42883`.
- **An `Opaque` `inet` read with its netmask** (B375).
- **`generate --classes` crashed on an enum list**, and the artifact left out an
  enum used only by a list (found building B368).
- **`patch` on an unnarrowed json column was TS2589** (B364): on
  `Json<JsonPure>`, what `pull` emits for every json column, any `update` with
  `{ patch: [...] }` failed to compile. Under an unnarrowed document (or a
  `JsonPure` key inside a narrowed shape) a patch takes any dotted path or
  non-empty segment list and any JSON value. Such a column's whole-document
  write no longer accepts a top-level `patch` key, which the runtime reads as
  the op (and `create` refuses).
- **`null` in a unique selector** (B353): `update` / `delete` blamed a dropped
  constraint, `upsert` updated one of the NULL rows, and `connect` leaked the
  driver's "more than one row returned by a subquery" or connected to the one
  NULL row. Every unique selector now refuses `null`, naming the column, before
  any statement runs.
- **`Object.prototype` names crashed `pull` or broke its output** (B355): a
  table named `constructor` crashed it, an array of a type named `constructor`
  emitted `ScalarList<undefined>`, and a `tsvector` with no parsed sources
  beside a `toString` column failed TS2344. The constant tables are
  null-prototype and `TsVector<Model>` takes one argument.
- **`migrate` re-recorded a ledger row hashed over a BOM** (B356), after which
  an older cosmo on the same database refused to migrate. The row is left as
  written and either hash matches.
- **A cache from a newer cosmo** (B357) was told to re-run `pull`, which
  downgraded it.
- **A `tsvector` in a payload was written** (B359); it is refused, and `pull`
  warns about a `NOT NULL` search column nothing can fill (no default, generated
  expression or insert trigger).
- **`CustomSql` filters compiled to SQL Postgres rejects** (B341): `in` /
  `notIn` on every carrier (`= any($1::[])`), every `Date` operator (`$1::`),
  and a `Date` expression built from operators projected with `::text` bound to
  its last operand. Operands take the carrier's cast — a `Date` binds untyped,
  read as the expression's own type — and the expression is parenthesised.
- **`$transaction` rejected with the driver's raw error when its connection died
  between statements** (B343) — a terminated backend, an idle-transaction
  timeout, a frozen process — not `ConnectionError`; the callback's next
  statement was told to "await it inside". Both are cosmo's now, and a manual
  transaction's statement and `$commit` map the same way.
- **`57P05` and `25P03` were not connection errors** (B344): after a freeze past
  `idle_session_timeout` the first read failed raw on a statement that never
  ran. Both are `ConnectionError` now (a replica sending one is marked down),
  and the fork resends the `57P05` one.
- **A CRLF checkout of a current artifact was stale to `generate --check`**
  (B346), so every Windows developer saw drift on every `migrate`. Line endings
  are normalised in the comparison; the documented `.gitattributes` lines add
  `eol=lf`.
- **A UTF-8 BOM broke `cosmo.json` and changed a migration's checksum** (B348).
  Config, cache, artifact and migrations are read past it; a ledger row an older
  cosmo hashed over a BOM still matches and is re-recorded quietly.
- **`pull` appended LF stubs to a CRLF entry file** (B352); it keeps the file's
  own line ending.
- **`$commit` resolved on a transaction Postgres had rolled back** (B328). A
  failure caught inside a manual transaction aborts it, and Postgres answers the
  COMMIT with `ROLLBACK`; `$commit` now rejects with `TransactionAbortedError`,
  the failure as its `cause`.
- **A mutation stream inside a transaction never settled** (B329). It now runs
  on the transaction's connection in a savepoint, and its `finish` reports
  `committed: false`: its rows commit with the enclosing transaction.
- **The relay lost a transaction too big to frame and pinned its slot** (B330).
  A 600k-row transaction threw building its frame, no app heard of it, and every
  restart replayed it; see `relay.txBytes` above.
- **Two foreign keys on the same columns broke every pull after the first**
  (B331), with a duplicate identifier in the generated code. They are one
  relation now, with the stronger of their actions.
- **Relays on two databases with one slot name formed a phantom HA set** (B333),
  in which one could demote the other for good. HA peers are filtered to the
  same database, and a slot of another database is a start failure that names
  both.
- **A tsvector column could be selected or omitted at runtime** (B335), which
  the types and `full-text-search.md` refuse; the runtime refuses it too.
- **A NOT NULL spelled as a validated CHECK pulled as nullable** (B336), so a
  missing value type-checked and failed on the check. A `NOT VALID` check still
  pulls as nullable.
- **`upsert` refused an empty `create`** (B338) that `create({ data: {} })`
  accepts; it inserts the defaults.
- **A write's returned rows ignored its own foreign-key actions** (B320). A
  cascade, `set null` or `on update cascade` runs at statement end, after the
  projection read:
  `author.update({ data: { Posts: { delete: {} } }, include:
  { Comments: true } })`
  returned the comments the cascade had removed. A write that sets one off now
  re-reads its returned tree in a second statement, in its transaction; one that
  sets none off stays one statement.
- **Nested option objects accepted unknown keys** (B319). Drizzle's
  `onConflict: { target, update, where }` ran the upsert without the `where`,
  and `subscribe: { throtle: 100 }` ran unthrottled.
- **`pull` dropped relations without a word** (B323), and a join table that
  carries the tenant column with its key to the root — what `docs/tenancy.md`
  says to do — lost its through relations. With `tenantKey` set that key does
  not count against the join-table rule; a relation that is gone is reported
  with why, and a join table that stopped being one with the line that keeps its
  relation by hand.
- **`$primary` with read replicas lacked members its type names**:
  `db.$primary.$scope` and a scoped client's `$primary.$transaction` were
  undefined.

- **`subscription-setup --tenant-key` built a second index beside a unique on
  the same columns** (B316). A table with `unique (workspace_id, id)` — the
  composite foreign-key target `docs/tenancy.md` recommends — got
  `<table>_cosmo_ri` on `(id, workspace_id)` too, and every write paid for both.
  A unique the schema already has on exactly `(pk…, tenant)`, in any order, now
  becomes the identity instead. A database an earlier setup already provisioned
  is left as it is: the run reports it provisioned and prints the two statements
  that move the identity to your unique and drop ours.
- **`cosmo migrate` named `subscription.tenantKey` when the config set
  `tenantKey`** (B317). The hand-off line for a tenant table still waiting on
  `subscription-setup` now names the key `cosmo.json` actually sets.

## v0.16.0 — 2026-10-06

Tenant scopes (B260), the multi-tenant filter moved from every call site into
the client; then the fifteenth assessment's findings (B282–B289): tenant scopes
attacked, job queues and background work, and the hot path under a profiler;
then the sixteenth's (B290–B298): randomized writes, a team on one schema, and
observability in production; then the seventeenth's (B299–B310): text beyond
ASCII, time passing, and a primary with a real streaming standby; then what
shipping it found (B312–B314): writes over composite keys that share a column,
and `pull`'s line wrapping.

**Upgrading:** re-run `cosmo generate`. The artifact is format 3, which this
cosmo writes and a format-2 artifact still reads; a cosmo before this release
refuses a format-3 artifact by name, so deploy the runtime with the artifact.
Nothing else changes unless you set `cosmo.json#tenantKey`. An awaited read with
a limit and an include compiles to a new statement text (window first, B282),
and an `updateMany` / `deleteMany` / `restore` stream writes a slice of up to
1,000 rows per statement (B285): a trigger or cascade one row of a slice fires
that removes another row of the same slice now runs after both were written, as
it does under the counting form. A lost connection rejects with a
`ConnectionError` (B298) where the driver's own error passed through: its `code`
is the one the driver's error carried and `cause` is that error, so a check of
`error.code === 'CONNECTION_ENDED'` still holds, and one of
`error.name === 'PostgresError'` for a class-`08` / `57P01` failure does not. A
payload naming a foreign key beside its relation is refused on `update` /
`upsert` too (B295), and `skipDuplicates` refuses a `BelongsTo` `create` (B290).
The driver fork moves to **v3.8.14** (B300, B306). A string holding a lone
surrogate is refused before it binds (B308); a JSON `patch` path through a key
that contains a dot or looks like a number no longer type-checks in its dotted
spelling — write it as a segment list (`['com.example.flag']`, B307); and the
case-insensitive pattern operators are refused on a nondeterministic collation,
where Postgres refused them anyway (B309).

### Added

- **Tenant scopes** (B260, [docs/tenancy.md](docs/tenancy.md)).
  `cosmo.json#tenantKey` names the tenant column, and `cosmo pull` tags it
  `Tenant<…>` on every table where it is NOT NULL. The tagged models leave the
  root client, in its type and at runtime. `db.$scope({ workspaceId })` returns
  a client that ANDs the tenant equality into every read and write at every
  level a statement reaches a tagged model, stamps the column on every create,
  and refuses a different tenant value inside the statement. `db.$unscoped`
  reaches every tenant's rows. Inside a scope a unique selector may leave the
  tenant column out (`{ number }` through a `(workspace_id, number)` unique),
  and an update cannot move a row between tenants. Tenants share one compiled
  statement per shape, and live queries stay exact: a write in one tenant never
  refreshes another's. `cosmo generate` warns about a table that belongs to a
  tenant-scoped one without the column. The types `Tenant`, `TenantKey`,
  `ScopedClient`, `ScopeValue`, `Tenancy` and `TenancyClient`; `Client` takes
  the tenancy as an optional third parameter.
- **The database clock in a payload** (B286). A date or timestamp column takes
  `{ now: true }` or `{ now: { plusMs } }` in any create or update payload, the
  claim form and `createMany` included, so a claim's stamp and the reclaim that
  compares it read one clock. Type `DbNow`. A validator refuses it as it does a
  column reference.
- **`cosmo migrate reset`** (B294): a development database rebuilt from this
  checkout — every schema dropped (or, with `--database`, the database itself),
  every file applied, the pull hand-off, then the seed `cosmo.json` names.
  Refused without `--force` on a host that is not this machine or a ledger
  another project shares.
- **A renamed migration is recognized** (B293). A pending file with the checksum
  of a missing ledger row — the same file, re-timed before a late merge — moves
  the row to its new name and runs nothing; `status` lists it as `renamed`, and
  `cosmo/migrate` reports `renamed` on both results.
- **`ConnectionError`** (B298), a `DatabaseError` for a statement whose
  connection failed, built where the caller awaited it: the message names the
  model and verb, and the stack the call site. A failure inside `$transaction`
  now carries the frames of the code that called it too.
- **Working as a team** in [docs/migrations.md](docs/migrations.md) (B297):
  merging the generated files by regenerating, late merges, one dev database
  across branches, and the CI job that holds the base file to the migrations.
- **A randomized write differential in the suite**
  (`tests/integration/write_differential_test.ts`): seeded random writes with
  every nested op over every relation kind, checked against a reference model of
  the documented semantics.
- **`subscribe: { every }`** (B303): a live query re-runs on an interval as well
  as on change, for a query whose answer moves with the clock (`now()` in a
  `$sql` fragment, a view over `now()`, a `CustomSql` such as
  `run_at <=
  now()`), which no write marks. An unchanged result stays quiet.
  The guides say where the clock hides: [live queries](docs/live-queries.md),
  the [read cache](docs/read-cache.md), [raw SQL](docs/raw-sql.md) and the queue
  wake-up in [docs/queues.md](docs/queues.md).
- **`$metrics().live.quietMs`** (B306): milliseconds since the stream (or the
  relay connection) last delivered anything, keepalives included — the stall
  signal `lagMs` could never be, since it holds its value between transactions.
  A `cosmo relay` reports the same for its own stream. Fork v3.8.14's
  `SubscriptionHandle.quietMs` underneath.
- **A JSON patch path as a segment list** (B307): `path: ['a.b', 0, 'c']`, typed
  from the shape like the dotted string, names a key holding a dot and tells an
  object key `'0'` from an array index. An optional number-like key
  (`Json<{ '404'?: string }>`) satisfies `JsonPure` now.
- **Read replicas against a real standby** (B299, B301, B304): a read the
  standby cancels on a conflict with recovery is retried on the primary
  (`$metrics().replicas.conflicts`); a standby promoted beside the live primary
  is parked as `diverged` and named through `onWarning` (`replica-diverged`),
  while the primary listed as a replica keeps serving. CI and the `pg-matrix`
  run the replica e2e against a streaming standby (`.github/start-standby.sh`,
  `tests/integration/standby_test.ts`).
- **Fake timers** in [docs/testing.md](docs/testing.md) (B300).
- **A guide to queues and background work** (B287,
  [docs/queues.md](docs/queues.md)): the claim, short claims, retries with
  backoff, reclaiming on the database clock, deadlocks, advisory locks (and the
  session-lock-on-a-pool trap), LISTEN/NOTIFY wake-ups, draining.

### Fixed

- **A scalar foreign key could write a cross-tenant reference** (B283). A scoped
  client refused `connect` to another tenant's row but accepted the same
  reference as a column (`comment.create({ data: { taskId } })`). Every scoped
  write that sets such a column now raises when the row it names is another
  tenant's, and `cosmo generate` warns about a tenant table's foreign key into
  another that leaves the tenant column out, the composite key under which
  Postgres refuses it on every path.
- **Writes over a composite key that shares a column were refused** (B312),
  found moving `examples/tasks` onto tenant scopes. The key B283's warning asks
  for — `(workspace_id, task_id) → tasks (workspace_id, id)` — could not link a
  task to a label (the join row's two keys both set `workspace_id`), create a
  join row by both of its parents, or move a comment to another task of its own
  workspace (refused as re-pointing the tenant column). A column two keys share
  is now written once and every other source must agree, inside the statement. A
  link over a key carrying the tenant column leaves that column as it is, and
  through `$unscoped` refuses a row of another tenant with nothing written. Any
  two keys sharing a column are covered, tenant or not.
- **`cosmo pull` wrote a line `deno fmt` rewraps** (B314): a tag stack over
  several unique groups (`Tenant<Unique<…, 'a' | 'b' | 'c'>>`) ran past 80
  columns inside its one break. Every type arg that runs past the width breaks
  again, and a relation's key union names each column once.
- **The tenant root was writable from every scope** (B284).
  `db.$scope({ workspaceId: 1 }).workspace.delete({ where: { id: 2 } })` deleted
  tenant 2's workspace and, by cascade, all of its rows. `generate` records the
  table the tenant columns reference as the root (`tenantKey.root`), and a
  scoped client addresses its writes by the scope; its reads stay open and a
  create is allowed.
- **An awaited page with an include built the include for every matching row**
  (B282). Under an order no index provides, a 20-row page of 2,000 took 53 ms;
  the page is now chosen first, as the live window already was (B233): 0.6 ms.
- **A streamed `updateMany` / `deleteMany` ran a statement per row** (B285): a
  10-job claim that says which jobs it took was eleven statements. The rows are
  now written a slice per statement with B256's savepointed fallback, so a
  failure's index stays exact: 8 workers over 2,000 jobs went from 474–911 ms to
  about 370 ms.
- **Decode walked every row's props twice when nothing resolved** (B288): a
  200-row `findMany` ran at 1.78× the raw driver; the props are built once per
  plan and the post-pass skips a plan with nothing to do.
- **`$scope` edges** (B289): a value past the key column's range (`2 ** 31` for
  an `integer`) is refused by `$scope`, not by Postgres at the first query; an
  inherited key is not read; a nested to-one update that misses another tenant's
  row says "or another tenant's" like every other scoped miss.
- **Writes nested under a half of a payload that did not run were written**
  (B290). An `upsert` that took its update branch inserted the labels under its
  `create`; a connect-or-create that found its row still inserted the through
  rows under its `create`, and checked its nested `connect`s (a missing one
  failed the call); a row `skipDuplicates` skipped kept its through rows. Every
  write under such a half now runs only where its parent row was written.
- **Linking a row beside unlinking it gave the plan's answer** (B291). On a
  many-to-many, `set: [l1, l2]` beside `disconnect` of `l1` re-created `l1`'s
  join row with its columns reset, and `set: []` beside `connect: [l1]` left
  nothing; they refuse now, as on a `HasMany`. An update of the join row beside
  `set` keeping it is no conflict and runs.
- **A `connect` or `set` list naming one row twice was refused** (B296) with
  "split the call"; it links the row once, as a through relation's list always
  did.
- **A foreign key beside its relation in an `update`** (B295) reached Postgres
  as a raw `42601`, or silently updated the new parent; refused at intake, in
  create's words.
- **The two branches of an `upsert` could refuse each other** as overlapping
  writes, and a connect under a create that did not run could too.
- **Live refreshes ran in the first subscriber's async context** (B292): every
  refresh's hook event, and every subscription's listeners, ran in the
  `AsyncLocalStorage` context of whichever request started the stream — a trace
  parented every refresh under that request, and a `data` listener asking for
  the current user got that request's. Refreshes now run in the `createClient`
  call's context, and each subscription's listeners in its subscriber's.
- **`cosmo migrate` pulled another branch's schema into this checkout** (B294)
  when its dev database had run that branch's files. A ledger holding files this
  checkout lacks now skips the pull hand-off and says why; `cosmo pull` warns.
- **A live refresh could read a standby that had not replayed its cause**
  (B299). The barrier was the commit record's start, and a standby that had
  replayed everything up to the commit but not the commit itself reports exactly
  that: the refresh read it, emitted the old rows and went quiet. It is the
  commit record's end now.
- **Every cosmo call hung under a test runner's fake timers** (B300). The driver
  batched writes with `setImmediate` and connected with `setTimeout`, and
  cosmo's refresh window, `loading` and timeouts used the globals too. Both take
  their timers once at load now (fork v3.8.14), so database work keeps real time
  under `vi.useFakeTimers()`, Jest, `@sinonjs/fake-timers` and Deno's
  `FakeTime`.
- **A standby promoted beside the primary served every read, silently** (B301):
  every read saw a forked history. See "Added".
- **`groupBy` on a `citext`, `ltree`, `hstore`, `inet` or `money` column**
  (B302): an `orderBy` on the grouped column failed with 42803, and `citext`
  grouped by its text, so `Alice` and `alice` were two groups. Such a column now
  groups by itself and projects its text.
- **A standby's recovery conflict read as "retry the transaction"** (B304), with
  no transaction and no concurrent write in sight, and did not fail over. It is
  retried on the primary, and where it cannot be, says what it is.
- **Durations on the wall clock** (B305): a host clock stepped back (an NTP
  step, a VM resume) kept a read-cache entry alive past its TTL, stretched a
  live refresh's `lsnTimeout`, kept a parked replica parked and hid a silent
  relay. Durations read the monotonic clock; the read-cache TTL ends on
  whichever clock ends it first.
- **`lagMs` was documented as a stall signal it cannot be** (B306); the guide
  points at `quietMs` and says `lagMs` carries clock skew.
- **A JSON patch path split on the dots inside a key** (B307): `'.a.b'` for a
  key `'a.b'` wrote `{ a: { b } }`, and an object key `'0'` under a missing
  parent created an array.
- **A lone surrogate was stored as U+FFFD** (B308), after which a filter with
  the same string matched a row holding a different one; in `jsonb` it failed as
  a causeless 22P02. A string that is not well-formed UTF-16 — in a value, a
  filter, a list or a JSON key — is refused by its path and offset.
- **`iEq` / `iContains` / `iStartsWith` / `iEndsWith` / `iLike` on a
  nondeterministic collation** (B309) failed as a bare 0A000 from Postgres. They
  are refused before anything runs, naming `eq` and `$sql` with an explicit
  `COLLATE`.
- **`cosmo pull` failed on a LATIN1 database** (B310): the introspection query's
  comments carried em dashes, which the server converts with the rest of the
  statement. Every statement cosmo writes is ASCII, held by a unit test.

## v0.15.0 — 2026-10-05

The tenth to fourteenth assessments, B206–B278 (with B243 and B262). These need
the driver fork's v3.8.13. Every artifact needs one `cosmo pull` and one
`cosmo generate`; each round's upgrading note below says what else changes.

The tenth assessment's findings (B208–B224). It followed one project through
eleven migrations, with a build from before each change still running. It pulled
a Prisma-made database and checked the queries that compile and then behave
differently. It ran transactions that compete for the same rows. And it tried
one option against every verb that takes it. These need the driver fork's
v3.8.11.

**Upgrading:** re-run `cosmo pull` and `cosmo generate`. A quoted enum or domain
(every Prisma enum) now gets its union type. Tables of other tools' migration
ledgers (`_prisma_migrations` and the like) stop being pulled. `retry: true` now
makes ten attempts with a jittered backoff, and an object form without `delay`
waits too (pass `delay: () => 0` for the old timing). A call on the outer client
inside a `$transaction` callback now throws, where it used to run outside the
transaction. An update whose payload sets nothing no longer writes, so it bumps
neither `UpdatedAt` nor the version. See Breaking.

The eleventh assessment's findings (B225–B232) follow: the review that freezes
what 1.0 promises, and cosmo under a consumer's compilers.

**Upgrading (B225–B232):** re-run `cosmo generate` once. The artifact is format
2, and this cosmo refuses a format-1 artifact by name instead of reading one
without the facts later fixes added. Error constructors take one options object
(`new NotFoundError({ model, verb })`). CLI exit codes say what happened: a
script that read any non-zero `migrate status` as "pending" should test for 1.
See Breaking.

The twelfth assessment's findings (B233–B242) follow: query plans measured at
volume (1M posts, 4M comments), extension workloads (pgvector, PostGIS,
full-text), the 3am incident, and the specs read as the 1.0 contract.

**Upgrading (B233–B242):** a cursor walk now orders by your keys and then the
primary key, so rows that tie on your order come in key order, where they came
in any order before — spell a first page's order the same way. A typed JSON
filter compares only the JSON type it names: `condition: true` stops matching
`"true"` and `1`, and `5` stops matching `"5"`. `cosmo migrate` waits at most 5
s for a table lock and then retries the file (set `migrations.lockTimeout: 0`
for the old wait-forever). Sessions cosmo opens are named `cosmo` in
`pg_stat_activity`, not `postgres.js`. A `$transaction` callback is abandoned
the moment its `signal` aborts. See Breaking.

The thirteenth assessment's findings (B244–B259) follow: the patterns an app
writes under a 20-way race, a port from Drizzle, a million rows moved in bulk,
and Postgres beyond plain tables (domains, triggers, partitions, views,
inheritance). These need the driver fork's v3.8.13.

**Upgrading (B244–B259):** re-run `cosmo pull`, `cosmo generate` and
`cosmo subscription-setup`. A partial unique index `WHERE <column> IS NULL` now
pulls as `Unique`; `generate` leaves one whose column is not the model's
`DeletedAt` out of the artifact, and says so — tag the column `DeletedAt` if it
is your soft delete. Setup publishes model tables `ONLY`, so an inheritance
child an earlier run published is dropped from the publication; it installs a
`__cosmo_marks` table and triggers beside partitioned models, and publishes the
base tables plain views read. See Breaking.

The fourteenth assessment's findings (B263–B278) follow: random `where` trees
checked against hand-written SQL, a port from Kysely, many databases and many
apps in one process, and the guides executed rather than only type-checked.

**Upgrading (B263–B278):** re-run `cosmo generate`: the artifact module now
types `metadata` with your `Models`. A `createClient` call that leaves out
`custom` while a model has a Custom or CustomSql column is now a compile error
(it threw at run time). `every` holds only when its condition is true for every
related row: a related row whose condition is `NULL` now counts against it. Two
apps on one database each set a `project` in `cosmo.json` — with it,
`subscription-setup` keeps the tables the other wants and `cosmo migrate` plans
against each project's own ledger rows. See Breaking.

### Fixed

- **A streamed claim wrote rows it had not locked** (B208). `updateMany` /
  `deleteMany` with `stream` ignored `limit`, `orderBy` and `lock`, so a
  `limit: 5, lock: { skipLocked: true }` claim wrote every matching row,
  including rows other workers held and rows its `where` no longer matched. The
  stream now picks with the claim's own `where`, `orderBy`, `limit` and lock on
  its transaction, and a row that is gone by the time its write runs is skipped.
- **`?max=20` on the connection URL built a pool of one connection** (B209). The
  driver read `max` from a URL as a string. Fork v3.8.10 reads it as a number
  (and `PGMAX` too). `createClient` refuses a URL `max` that is not a positive
  integer. `docs/deployment.md` gains "Sizing the pool".
- **`retry: true` lost most transactions under contention** (B210). Three
  immediate attempts lost 16 of 20 transactions on one hot row, because losers
  that restart together collide again. Ten attempts with full-jitter backoff
  (`random() · min(1000, 10 · 2^attempt)` ms) lost none at 20 or 40.
- **`pull` typed an enum whose name needs quoting as `Opaque`** (B211): every
  Prisma enum (`"Role"`), a reserved word (`"order"`), and the same names in
  another schema and as domains. They are now `Enum<…>`. Arrays of enums stay
  `Opaque`, as they were for every enum.
- **`UpdatedAt` and soft-delete stamps on a naive `timestamp` were shifted by
  the server's `TimeZone`** (B212). cosmo now writes `now() at time zone 'UTC'`
  (`::date` for a date column), which matches how naive timestamps are read.
- **The outer client inside a `$transaction` callback deadlocked the pool** at
  pool-size concurrency, and even below that it could not see the transaction's
  writes (B213). It now throws: "`client.user.count()` inside a `$transaction`
  callback runs outside the transaction and can deadlock the pool — use the
  callback's `tx`". The check needs `AsyncLocalStorage`. A host without it
  (workerd without `nodejs_compat`) skips the check.
- **A `Custom` column silently shadowed a real column that a later migration
  added** (B214). `generate` refuses it, naming the column and both ways out,
  and `pull` prints the same line.
- **`$verify` missed enum and nullability drift** (B215). It now reports
  `kind: 'enum'` (labels missing on either side) and `kind: 'nullability'` (the
  database allows NULL where the types say never). A query on an enum label the
  database no longer has is a `SchemaDriftError`, not a `DataError`.
- **The documented adopt-a-database recipe produced a file `migrate` refused**
  (B216). pg_dump's `\restrict` / `\unrestrict` lines are skipped, and the
  recipe excludes `cosmo_migrations`.
- **An empty update wrote** (B218). `data: {}` and find-or-create's
  `upsert({ update: {} })` bumped `UpdatedAt` and the version and refreshed live
  queries. An empty payload is now a read: it returns the row, and
  `NotFoundError` and `ifVersion` still apply.
- **After a migration dropped or renamed something, `generate` said to re-run
  the `pull` that had just run** (B219). `pull` now names each table and column
  gone, a likely rename, and the entry members still naming it; a renamed
  relation's line carries the one entry line that keeps the old name.
  `generate`'s messages say what the cache shows.
- **Other tools' migration ledgers became models** (B220), and `generate` warned
  about them on every run. `pull` skips the well-known ones and names what it
  skipped.
- **`migrate` dropped a renamed table from the publication** and told nobody
  (B221). Its reconcile now only adds; a table it skips says to run
  `cosmo subscription-setup` after `cosmo generate`.
- **`take` without `cursor` was reported against the query's first key** (B223).
  The error is now on `take`, and says offset pages are `page` / `pageSize`.
- **After a caught error inside a transaction, the next statement threw the
  driver's raw `25P02`** (B224). It is now a `TransactionAbortedError` naming
  the statement that aborted the transaction, with that statement's error as its
  `cause`. An `undefined` deep in a filter is reported with the query's root
  model, and the nested model beside the path (`post: \`where.Author.email\` (on
  user)`).

- **Declaration emit failed on a live query or an aggregate** (B228):
  `TS4023 … has or is using name 'ResolveMembers' … but cannot be named`. The
  type is exported, and a consumer-compiler check pins declaration emit.
- **`strictNullChecks` off produced fifty errors inside cosmo's types** (B227).
  `createClient` now refuses the setting in one error that names it
  (`cosmo requires strictNullChecks (or strict) in tsconfig.json`), and hands
  back an untyped client so nothing else errors.
- **Three type-test pins failed under plain `tsc` 5.9** (B229), because 5.9 puts
  the error on the argument, not the property. They are one-line calls now, and
  CI checks the types with `tsc` 5.9.3 and 7 (`tests/consumer/`).
- **`require('cosmo')` failed with `ERR_PACKAGE_PATH_NOT_EXPORTED`** although
  `tsc` accepted it (B232). Both exports entries carry `default`, so Node's
  `require(esm)` loads them, and CI requires both from a `.cjs` file.
- **A metadata artifact from another cosmo was read without a word** (B226): an
  older one brought fixed bugs back, and a newer one's unknown members were
  dropped. See Breaking.
- **Every CLI failure exited 1** (B230), so `migrate status || apply` read a
  database outage as "pending". An unknown option printed node's `parseArgs`
  text and the whole help.
- **A live feed over a large table took seconds a refresh** (B233). The live
  statement projected every matching row to JSON (includes and all) before it
  took the page: 9.2 s for 20 of 1M posts, every refresh, holding a connection;
  a live KNN lost its HNSW order (1.7 s against 2.7 ms). The window is now
  chosen over the bare rows and JSON built for it alone: 112 ms with the count,
  6.6 ms without (`subscribe: { count: false }`, Added).
- **A cursor page cost as much as every row before it, and a walk over ties
  never ended** (B234). The keyset was a NULL-aware disjunction no index could
  use (223 ms at depth 500k, now 0.5 ms), and over an order with ties
  `cursor: endCursor, skip: 1` restarted among the anchor's equals: 90 rows
  visited in 30 pages of a 20-row table. See Breaking.
- **One malformed JSON value broke every typed filter on the table** (B235):
  `"maybe"` under a boolean key was `22P02` for every query, and `true` matched
  `"true"` and `1`. Leaves are type-exact now, and an equality on a key directly
  under the column also compiles to `@>`, which a GIN index serves (415 ms to
  0.05 ms over 1M rows). See Breaking.
- **`cosmo migrate` behind a long transaction was the outage** (B236): it waited
  for its `ALTER TABLE` lock with no timeout and no word, and every app query on
  the table queued behind it. Each statement now runs under `lock_timeout` (5
  s), a transactional file that trips it is retried up to 5 times with jittered
  backoff, and while it waits `migrate` prints the session holding the lock
  (pid, `application_name`, state, how long its transaction has been open).
- **A transaction's `signal` was not a deadline** (B237): with the callback
  awaiting anything but a statement, the abort reached nothing, and the
  transaction held its connection. The callback form now rejects with the reason
  and rolls back at once.
- **A query starved of a connection was reported as slow** (B238):
  `QueryTimeoutError` now carries `started`, and one that never started says it
  waited for a connection and prints the pool (`busy 2, idle 0, waiting 1`).
- **A deadline on a statement queued inside a transaction failed the
  transaction** (B243). The statement waiting behind an earlier one of its
  `$transaction` rejected with `QueryTimeoutError`, and a callback that caught
  it and returned still saw the transaction reject, with the driver's raw
  `57014`, though the statement never reached the server. Fork v3.8.11 leaves a
  statement cancelled before it was written out of its transaction's outcome:
  caught, the callback carries on and commits. A statement cancelled while
  running still fails the transaction, as the server aborted it.
- **`nulls: 'last'` on a `NOT NULL` column turned an index read into a sort**
  (B240): 316 ms against 0.06 ms. The clause is dropped where the column holds
  no NULLs.
- **Specs and messages that said what the code no longer does** (B242): the
  include-depth cap, the parameter limit (65,533), `take: 0`, RLS, B19's retry,
  a renamed function; the include-depth refusal now names the query's model, and
  `include: { where }` says the key belongs one level down instead of blaming
  the artifact.

- **Every `CustomSql<Date>` read as an Invalid Date** (B244). A custom column
  has no Postgres type in the artifact, and the date parser read that as a
  `date`, so a timestamp expression's text did not parse. An unknown type now
  reads by its shape: a day, an instant with an offset, or a naive timestamp's
  UTC wall clock.
- **`createMany` overflowed the stack past ~100,000 rows** (B245), since each
  column's values reached its parameter transform as spread arguments. They go
  as one array now, and a call past 1,000 rows compiles outside the statement
  cache, whose shape for it was a value per row and column: 100,000 rows take
  3.1 s and 278 MB where they took 4.0 s and ~600 MB, and 250,000 succeed.
- **The driver kept the first call of every statement alive** (B246): after one
  100,000-row `createMany`, 404 MB stayed on the heap for the life of the
  process. Its per-statement origin `Error` held the call's frames, and through
  their closures the arguments. Fork v3.8.13 keeps the stack's text instead (on
  Deno an Error holds its frames even once formatted), and a cached batch shape
  no longer holds the call's `data`.
- **Live queries on a partitioned model missed partition retention** (B247): a
  leaf `TRUNCATE`, and `DROP` / `DETACH` / `ATTACH PARTITION`, left the result
  stale indefinitely. `subscription-setup` installs the triggers that turn each
  into a mark (see Added), and the guide no longer says the leaves are
  published.
- **`in` / `notIn` on a domain column ran the domain's check on the list**
  (B248): one malformed value from a request failed the lookup as a
  `CheckViolationError`. Filter values are cast to the domain's base type;
  writes keep the domain.
- **A column typed by a domain over an enum could not be filtered** (B262):
  Postgres resolves an enum's `=`, `<`, `min` and `max` through `anyenum`, which
  a domain does not reach, so every filter, column reference, cursor and `_min`
  / `_max` on one failed with `operator does not exist`. cosmo compares the
  column cast to its enum; the cast is a relabel, so an index on the column
  still serves the filter.
- **Connecting a many-to-many row that was already linked threw** (B249): a
  double click or a retried request failed on the join table's key. The join
  insert takes `ON CONFLICT (<the link's key>) DO NOTHING`, as `set` does, when
  the join model's key is exactly the link.
- **`subscription-setup` broke writes to an inheritance child** (B250): it
  published the parent with its children, and a child without a primary key has
  no replica identity, so Postgres refused every `UPDATE` and `DELETE` on it,
  for every application. Model tables are published `ONLY`, setup names a
  parent's unpublished children, and that `55000` maps to a `DatabaseError`
  naming the table and the fix.
- **A partial unique index cost the column its `Unique`** (B251) — the very
  index `docs/soft-delete.md` recommends. `pull` reads one on
  `<DeletedAt> IS
  NULL` as `Unique`, the artifact records it unique among live
  rows only, and a singular write that reaches deleted rows through it is
  refused up front instead of failing as "a dropped constraint".
- **Three messages named the wrong cause** (B252): a row no partition takes read
  `check constraint "?" violated` (it now carries the server's message); a write
  a `BEFORE` trigger suppressed read "matched no row" (it now names the
  trigger); `orderBy.$sql` without `dir` named `{ dir, nulls }` (it now names
  `{ expr, dir }`).
- **A `createMany` stream ran one statement per row** (B256): 10,000 rows took
  4.4 s. It runs a statement per 1,000 rows (0.5 s), rows in input order, and a
  slice that skips or fails reruns row by row so every index stays exact.
  `docs/querying.md` states the cost of the other streams.
- **A live query on a plain view never refreshed** (B257). See Added.
- **`examples/tasks`' tenant scope could be overwritten** (B258): it spread the
  scope first, so a caller's `workspaceId` won. It spreads it last.

- **Another app's `subscription-setup` silently froze this app's read cache and
  live queries** (B263). Two services on one database with the default
  publication each dropped the other's tables from it ("no model covers it");
  the first service's cached reads went stale and its live queries stopped
  refreshing, with no error. A `project` in `cosmo.json` names each: the
  publication records which project wants which table (in its comment), and the
  reconcile keeps a table another project wants (`--prune` drops it anyway). The
  client also re-reads the publication's coverage of what it watches every
  `subscribe.publicationCheck` ms (30 s): a table gone from it is an outage on
  that table — the read cache stops admitting and live queries on it get an
  `error` — until it is back. `docs/deployment.md` gains "Two apps, one
  database".
- **Two apps on one database refused each other's migration history** (B264).
  The shared `cosmo_migrations` ledger read app A's file as `missing` and app
  B's first file as out-of-order, and the hint offered a squash that would have
  retired A's rows. With `project` set, ledger rows carry it (a nullable
  `project` column) and each project plans against its own; untagged rows whose
  files a project has are claimed. Unnamed, the refusal says another project may
  share the ledger before it offers the squash.
- **JSON key conditions read `isNull` and `length` as the wrong type** (B265).
  `filter: { key: 'votes', condition: { isNull: false } }` kept only rows whose
  `votes` was a string; `isNull` now tests the key — JSON `null` or missing.
  `length` alone on a string key failed with
  `22023 cannot get array length of
  a scalar`; it reads a string's length or
  an array's. `keys` and an array's `length` on a row holding another JSON type
  failed the whole query with `22023`; such a row is now no match. `neq` under
  `as: 'object'` matched arrays and scalars.
- **String operators disagreed about a `character(n)` value's padding** (B266).
  On a `character(4)` holding `'a'`, `eq: 'a'` matched and `endsWith: 'a'`,
  `iEq: 'a'` and `iEndsWith: 'a'` did not: `bpchar`'s `LIKE` keeps the trailing
  blanks its `=` ignores. The pattern operators read such a column as `text`.
- **A graceful `$disconnect` printed "read cache disabled"** (B270) when it came
  soon after a read or a live query.
- **Leaving `custom` out type-checked and threw at run time** (B271).
  `createClient` requires `custom` when a model declares a Custom or CustomSql
  column, and the artifact module `generate` writes types `metadata` with the
  project's `Models` (`CosmoMetadata<Models>`), so the bare call
  `createClient({ connection, metadata })` infers them — no generic needed. An
  artifact module from before this still compiles, and infers nothing. Without
  `strictNullChecks` it stays optional, so the setting's own error remains the
  only one. `docs/observability.md`'s `onNotice` example lacked `custom`.
- **A live query's rows had another key order than the same plain read** (B272).
  A shareable live query selected the union of its group's props sorted, so
  `select: { title, id }` emitted `{ id, title }`. Each member's rows now come
  in its own order, so `JSON.stringify` gives the same bytes on either surface.
- **Two misleading error texts** (B278). `having: { _count: { gt: 9 } }` said
  `unknown column issue.gt` and blamed the artifact; it now names the spelling
  (`_count: { _all: { gt: 9 } }`). A refusal inside a relation filter named the
  related model beside a path from the root; the root model heads it, with the
  related one beside (``user: `where.Posts.some.views…` (on post)``).
- **`$sql` given an array of builders threw a `TypeError` in the statement
  cache** (found by B277's docs run). The cache keyed the array of functions as
  a list of plain values, stored the shape with no key to find it by, and the
  compile failed (`Cannot read properties of undefined (reading 'length')`).
  Such a query bypasses the cache, as a single builder always did.

### Added

- `createMany({ onConflict: { target, update } })`, a bulk upsert on the batch
  path (B255): one statement for a sync by natural key, 165 ms where 5,000
  `upsert`s took 1.5 s. The types `BulkConflict` and `ConflictMode`.
- `offset` beside `pageSize` on `findMany` and in includes (B254), for a start
  that is not a page boundary; on a live query `next()` / `prev()` move it by
  `pageSize`.
- `by` in `groupBy` takes an argless `CustomSql` column (B253): counts per day
  without `$raw`.
- Live queries on plain views (B257): `pull` records a view's base tables
  (`ModelMeta.reads`), a live query on the view watches them whole, and setup
  publishes them.
- Partition retention marks (B247): per schema with a partitioned model, a
  `__cosmo_marks` table, a `TRUNCATE` trigger on each leaf, and the event
  triggers `__cosmo_partitions_end` / `__cosmo_partitions_drop` (a superuser's;
  without one setup says what stays unseen).
- `ModelMeta.liveUniques` (B251).
- `docs/from-drizzle.md` (B259): the reflex table and the migrations-folder
  rename.
- `cosmo --version` / `-v` (B230); a nearest-match hint for an unknown option or
  command.
- `reason` on every error cosmo raises as the base `CosmoError` (B231): one of
  `invalid-query`, `invalid-option`, `invalid-metadata`, `invalid-state`,
  `server-setup`, `unexpected-value`, `limit`, `live-stream`, `internal`. The
  types `CosmoErrorReason`, `CosmoErrorOptions`, `DatabaseErrorOptions`.
- `docs/compatibility.md` (B225): what 1.0 will promise and what it leaves out.
  It lists every export, and `tests/unit/surface_test.ts` holds the code to that
  list. The 153 machinery types carry `@internal`.
- `generatedBy` in the metadata artifact (B226).
- `tests/consumer/` and its CI job (B227–B229, B232).
- `squashes <first> .. <last>`, a migration directive (B216). A ledger holding
  the whole range records the squash file as applied and retires those rows. A
  fresh ledger applies the file. A ledger holding only part of the range is
  refused. `docs/migrations.md` gains "Squashing history".
- `pull.exclude` in the config (B220): table names or `schema.table`, with `*`
  globs.
- `iEq` (B217): case-insensitive equality that escapes `%` and `_`, the port of
  Prisma's `equals` with `mode: 'insensitive'`.
- `isJsonNull` on `Json` columns (B222): the JSON value `null`, where `isNull`
  is SQL NULL. A null test alone needs no `as` any more.
- A `$execute` statement can be a member of a batch `$transaction` (B222).
- `TransactionAbortedError` (B224); `SchemaDifference` kinds `'enum'` and
  `'nullability'` (B215); `SubscriptionSetupOptions.addOnly` (B221).
- `docs/from-prisma.md` gains "Pulling a Prisma database" (B222).
- `subscribe: { count: false }` on an offset `findMany` (B233): a live page with
  no total — `UncountedPaginatedResult`, no `count`, `pages` or `last()`,
  `hasNext` from one peeked row.
- `label` on every verb (B239): the statement carries it as a leading
  `/* label */` comment, and the `onQuery` event as `label`.
  `docs/observability.md` gains "Tracing a statement to its code", with the
  EXPLAIN recipe.
- `migrations.lockTimeout` in the config, `lockTimeout` in `cosmo/migrate`, and
  a `-- cosmo: lock-timeout <ms>` directive (B236).
- `QueryTimeoutError.started` and `.pool` (B238); `docs/transactions.md` gains
  "A transaction that never ends" (`idle_in_transaction_session_timeout`).
- `pull` stubs a new table's vector columns `Hidden<XBase['col']>`, and names a
  vector column a migration adds to a modelled table (B241).
  `docs/extensible-scalars.md` gains filtered KNN under HNSW
  (`hnsw.iterative_scan`) and the distance as a value; `docs/postgres-types.md`
  the distance in metres.
- `tests/unit/doc_refs_test.ts` (B242): every `file.ts#symbol` reference in the
  specs and guides resolves.

- `client.$ready()` (B268): resolves once the replication stream is live, from
  which point the read cache admits. For the first ~0.3–0.8 s after
  `createClient` every read is a miss; a test asserting a hit, or a short-lived
  process, awaits it. It rejects when the stream cannot be opened.
- `createClient({ name, onWarning })` (B269): `name` heads every line the client
  prints (`cosmo [orders]: …`) and rides on `QueryEvent` as `client`;
  `onWarning` routes the client's own warnings, each with a stable `code`
  (`CosmoWarningCode`), where every one was a hard-wired `console.warn`. The
  types `CosmoWarning` and `CosmoWarningCode`.
- `CustomOption` (B271), the `custom` key of the client options.
- `sub.current` and `sub.latest()` on every live query (B273): the last `data`
  payload, and a promise of it (or of the first one).
- A `MutationStream` is also a promise of its rows and an async iterable of them
  (B274): `await client.post.createMany({ data, stream: true, select })` is
  `insert … returning`.
- Value cursors (B275): `cursor: { after: { createdAt, id } }` — a value for
  each key of the walk's order, and the primary key — starts strictly after
  those values, so an API's keyset token survives its row being deleted (a row
  cursor's walk ended there). The type `ValueCursor`.
- `cosmo.json#project`, `subscription-setup --prune`, and `project` / `prune` on
  the `cosmo/migrate` functions (B263, B264); `subscribe.publicationCheck`
  (B263).
- `deno task check:docs --run` (B277): every guide's snippets executed against a
  fresh copy of the seeded `examples/blog` database, a failure reported by guide
  line; in CI beside the e2e suite. `<!-- docs-check: no-run -->` marks a block
  that only type-checks. The blog seed gains the two posts the guides read
  (`hello`, `drafts-are-fine`). The run fixed snippets in `live-queries.md` (its
  helper waited for an emission already made), `raw-sql.md`,
  `timestamps-versions.md` and `from-prisma.md` that threw, and found the `$sql`
  array bug above.
- `docs/from-kysely.md` (B276): the reflex table for a Kysely port, from the
  round's 38 cases.

### Breaking

- `retry: true` is ten attempts with jittered backoff, and the object form's
  defaults are `attempts: 10` and the same jitter (B210). It was three attempts
  with no delay. `delay: () => 0` keeps the old timing.
- A call on the client's own outer scope from inside one of its `$transaction`
  callbacks throws (B213): model verbs, live queries, streams, `$primary`,
  `$execute` and a nested `$transaction`. Use the callback's `tx`.
- An update, upsert or `updateMany` whose payload sets no root column writes
  nothing (B218): no `UpdatedAt`, no version bump, no live refresh. A
  translations-only update still stamps.
- `createClient` refuses a connection URL whose `max` is not a positive integer
  (B209).
- A `-- cosmo: …` line of more than one word in a migration's leading comments
  is now read as a directive, and an unknown one is an error (B216). It used to
  be ignored as a comment.
- `generate` refuses a `Custom` property over a real column (B214).
- A `25P02` inside a transaction is a `TransactionAbortedError`, a
  `DatabaseError`, not the driver's `PostgresError` (B224).
- The metadata artifact is format 2 (`version: 2`, plus `generatedBy`), and a
  format-1 artifact is refused: re-run `cosmo generate` (B226). An artifact in a
  newer format than the runtime reads is refused too.
- CLI exit codes (B230): 1 only when a check found something
  (`migrate
  status`, `generate --check`), 2 a usage or configuration error, 3
  the database unreachable, 4 a command that ran and failed, 130 interrupted.
  Every failure used to be 1. A bare `cosmo` exits 2 and prints the help on
  stderr.
- Every error class's constructor takes one options object, with the message
  derived when omitted (B231); `MigrationError` too. `DatabaseError.cause` is
  `Error | undefined`.
- The query promise's `__queryPromise` key is gone (B225). The brand is
  type-only.
- A cursor walk appends the primary key to its order, in the last key's
  direction (B234): rows that tie on the caller's order come in key order. A
  first page read without a cursor should spell the same order
  (`{ createdAt: 'desc', id: 'desc' }`).
- A typed JSON leaf matches only its own JSON type (B235): `true` no longer
  matches `"true"` or `1`, `5` no longer matches `"5"`, and a row holding
  another type is no match instead of an error.
- `cosmo migrate` runs every statement under `lock_timeout = 5000` and retries a
  transactional file that trips it (B236). `migrations.lockTimeout: 0` waits
  forever, as before.
- A pool cosmo opens from a URL sets `application_name = cosmo` unless the URL
  or `PGAPPNAME` names one (B239); dashboards keyed on `postgres.js` need the
  new name.
- A `$transaction(fn, { signal })` rejects and rolls back when the signal
  aborts, even with `fn` still running; a statement `fn` issues after that is
  refused (B237).
- `QueryEvent` has a `label` member (B239), so an object literal typed
  `QueryEvent` needs it.
- `pull` tags a column of a partial unique index `WHERE <column> IS NULL`
  `Unique` (B251), so a base file regenerated over one changes; `generate`
  records the group only when the column is the model's `DeletedAt`.
- `subscription-setup` publishes model tables `ONLY` (B250), so a table that
  inherits from a model's table is no longer published with it — a re-run drops
  one an earlier run added.
- A singular write that reaches deleted rows through a live-scoped unique
  (`withDeleted`, `onlyDeleted`, `restore`) is refused (B251); address the row
  by its primary key.
- A singular write whose row a `BEFORE` trigger suppressed throws
  `NotFoundError` with a new message (B252), and a check or exclusion violation
  without a constraint name carries the server's message instead of `"?"`.

- `every` holds only when its condition is true for every related row (B267). A
  related row whose condition is `NULL` used to count as satisfying it, so an
  item could match both `every: p` and `none: p`. Prisma keeps the old reading
  (`docs/from-prisma.md`).
- `createClient` requires `custom` when a model has a Custom or CustomSql column
  (B271); leaving it out was accepted by the types and threw at run time. The
  artifact module `generate` writes changes (`CosmoMetadata<Models>`, and it
  re-exports `Models`).
- A refusal inside a relation filter is headed by the root model (B278), and an
  operator directly under a `having` aggregate block has its own message; a test
  matching the old texts changes.
- `subscription-setup` writes the publication's comment (B263): a comment set by
  hand is replaced, and the run says so.

## v0.14.0 — 2026-10-01

The fifth assessment's findings (B152–B168): following the docs from zero,
database text that cosmo turns into code, request-shaped input, and schemas of
hundreds of tables. Then the sixth's (B169–B175): cancellation under load, the
type errors a user reads, and the runtime at 1,000 tables. Then the seventh's
(B176–B184): cosmo's own commands run twice or stopped halfway, and the numbers
`$metrics()` and `onQuery` report. Then the eighth's (B186–B192): the test suite
a user writes, cross-runtime parity, and results leaving the process. Then what
building the eighth found (B193, B194). Last, the ninth's (B195–B204): a network
that stops delivering without closing, long uptime, cold start, and the editor.
These need the driver fork's v3.8.9.

**Upgrading:** re-run `cosmo pull` and `cosmo generate`. Base files quote
differently where a name or label holds a quote, backslash or line break. A few
things that used to fail silently or late now fail early (see Breaking).
`onQuery`'s `durationMs` and `statements.totalMs` no longer include the wait for
a pool connection, which is now `queuedMs`. A slow-query alert on `durationMs`
fires less on a saturated pool; alert on `queuedMs` or `pool.waiting` for that.
Two `cosmo migrate` runs at once no longer fail the second one: it waits for the
first and exits 0. `migrate` now needs a direct or session-mode connection, not
a transaction-mode pooler.

### Fixed

- **A live query on a link that stopped delivering went stale forever,
  silently** (B195, B197). A failover that moves the address, a NAT dropping
  state or a partition left every live result stale with no `error`, until TCP
  gave up (about a quarter of an hour). The replication stream now asks the
  server for a reply every 10 s and is treated as lost after 30 s of silence
  (fork v3.8.9); the relay connection is lost after three of the relay's 5 s
  heartbeats, and the relay drops an app socket that stops answering its pings.
  Either way: one `error`, a reconnect, and the refresh that follows any outage.
- **An aborted query on a connection that stopped answering never rejected**
  (B196). The cancel reached a backend that was running nothing, and cosmo
  waited for the statement: a query under `AbortSignal.timeout(1500)` was still
  pending at 6 s, and every later statement the pool routed to that connection
  hung too. An aborted read now rejects at the abort; an aborted write waits up
  to 2 s for its real outcome (a committed write still resolves), then rejects;
  and the driver destroys a connection whose cancelled statement has not settled
  2 s after the cancel, so the pool replaces it.
- **Paging from a `data` listener waited a whole throttle window per page**
  (B198). `next()`, `reload()` or `patch()` called while a refresh was still
  emitting was deferred to the next window (a second at the default throttle);
  it now runs as soon as that refresh ends.
- **Every keystroke inside a query cost the editor 0.5–2.5 s** (B199). The
  completion after an edit on a three-model schema took ~870 ms and now ~150 ms;
  at 25 tables ~600–860 ms → ~200 ms; at 200 tables 1.7–2.6 s → about a second.
  `where` reads a column's family off its tags instead of unwrapping it fifteen
  ways, the exactness check steps aside when the query is the shape itself, the
  query parameter carries the shape for completion to agree on, `createClient`'s
  registry check names only the slot it reads, and `lang`'s reach is a search
  from the queried model rather than the registry's closure. The batch counts
  fell with it (`createClient` at 200 tables 174K → 86K instantiations).
  `deno task bench:editor` measures it.
- **Go-to-definition, find-references and rename stopped at the query** (B201).
  From a `where`, `select`, `orderBy` or `data` key and from a result row's
  property they now reach the model's declaration, so "find all references" on a
  column lists the queries that use it.
- **An extra round trip on every unprepared statement** (B200). With
  `?prepare=false` (the transaction-pooler setting) every parameterized query
  took two round trips, describing its parameters before binding them. The
  driver now describes a statement text once per pool and then sends it in one
  pipeline (fork v3.8.9).
- **A transaction's timeouts cost a round trip** (B203). `statementTimeout` /
  `lockTimeout` now ride the pipeline with `BEGIN` or with the first statement.
- **Every CLI command loaded the TypeScript compiler** (B202): ~280 ms and ~70
  MB per `migrate status`, and half of an idle `cosmo relay`'s memory. Only
  `generate` (and `migrate`'s check that runs it) loads it now.
- **A relay URL without its path was reported as an unreachable relay** (B204).
  `ws://relay:7433` (or `…/`) now dials the relay's `/v1/stream`, and the error
  for an unreachable relay names the stream path among its hints.
- **A finished transaction's handles reached another request's transaction**
  (B186). After a manual transaction ended, its connection went back to the
  pool, but `$commit`, `$rollback`, `$savepoint`, a savepoint handle and
  `$execute` still sent through it, into whichever transaction held the
  connection next. The documented
  `try { …; await tx.$commit() } catch {
  await tx.$rollback() }` did exactly
  that when COMMIT failed: the `$rollback` silently rolled back a concurrent
  request's transaction. A callback-form client that escaped its callback did
  the same through `$execute`. Now nothing reaches the connection. `$rollback`
  on a transaction that already rolled back (including one whose COMMIT failed)
  resolves as a no-op, and every other call on an ended transaction rejects with
  a `CosmoError` naming how it ended. The fork refuses the same at its layer (a
  released `reserve()` rejects with `RESERVATION_RELEASED`, an ended `begin`
  scope with `TRANSACTION_ENDED`).
- **A write just before a client's first live query came up was never seen**
  (B194). A live query's first read does not wait for the replication stream,
  and a commit between that read and the stream's start was on no stream: the
  live query stayed stale until some later change touched it. Common in tests
  (subscribe, await the first `data`, write) and at an app's boot under load.
  When the stream starts, cosmo takes one snapshot and re-reads the live queries
  whose first read does not already see every commit it sees — on a quiet
  database, none. The relay's first connect does the same.
- **Two listeners on one event broke a live query or stream** (B193). The
  emitter compiled a two-listener dispatch with `eval`, sized by the listeners'
  declared parameters: a `(...args)` listener got no arguments once a second
  listener joined, and under Cloudflare Workers, which refuses `eval`, the emit
  threw `EvalError`. Every listener now gets every argument, on every runtime.
- **A script that never called `$disconnect` never exited** (B189). The pool's
  idle connections held the event loop on Node, Deno and Bun alike. The fork now
  unrefs a connection's socket while it sits idle in the pool, so a finished
  script exits at once; servers and live queries are unaffected. The fork also
  fixes `end()` hanging when a `reserve()`d connection was released after it
  began.
- **`$disconnect` hung silently on a leaked manual transaction** (B188). It
  still waits, as the lifecycle spec says, but after 3 s it prints one stderr
  line naming each manual transaction still open and where it was opened.
- **Server notices on stdout** (B187). A `NOTICE` or `WARNING`
  (`drop … if
  exists`, a trigger's `RAISE NOTICE`) was printed by the driver
  as a nine-line object on stdout. It is now one line on stderr,
  `cosmo: server NOTICE: <message>`, and `createClient({ onNotice })` routes or
  drops them.
- **BC dates and years past 9999** (B191). A BC `Date` failed to write and a
  stored BC value read as an Invalid Date. A five-digit year in a `date` column
  read in the host's time zone (a wrong day east of UTC), as an Invalid Date in
  a `timestamp`, and refused to write to a `timestamptz`. Every year JavaScript
  holds now reads and writes exactly, on every date family, in lists and as
  range bounds.
- **Read timestamps printed cosmo's internals and failed `deepStrictEqual`**
  (B192). The microsecond digits (B146) rode on an enumerable symbol property:
  `console.log(row)` showed `Symbol(cosmo.micros)` after every timestamp, and
  `node:assert`'s `deepStrictEqual` failed a read value against a `Date` the
  test built. They now live in a private field that nothing enumerates, at the
  same cost.
- **A failed concurrent index build recorded as applied** (B176). A
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS` that failed (a duplicate under
  `UNIQUE`) or was killed left an INVALID index behind, and the re-run skipped
  it, recorded the file and exited 0, over an index that enforced nothing.
  `migrate` now names the index a no-transaction file leaves invalid, refuses a
  file that would skip one (unless it drops the index itself), and warns about
  any other at the start of every run.
- **A publication left broken by a failed hand-off** (B177). `migrate`
  reconciled the publication only after a successful pull, so a pull that failed
  (a read-only deploy image), `--no-pull`, or a config with no `models.base`
  left a recreated table out of it, and live queries on the table heard nothing.
  The re-run said "nothing to apply". The reconcile now runs first, on every
  run.
- **Two `migrate` runs at once** (B178). The second failed with a catalog error
  and "the file stays pending" for a file the first had applied, and two runs of
  a no-transaction file both executed it. `migrate`, `--repair` and `baseline`
  now hold an advisory lock; the second run waits, then finds the work done.
- **Ctrl-C left the migration running** (B179). The CLI exited, but the server
  kept rewriting the table, holding its lock, for as long as the statement took.
  `migrate` and `subscription-setup` now cancel the statement on SIGINT or
  SIGTERM, report what was rolled back and exit 130. On Postgres 14+ a killed
  CLI's statement is stopped within a second.
- **Concurrent `subscription-setup` runs failed** (B180) with
  `publication "cosmo" already exists`. They now take turns.
- **Pool waits counted as query time** (B181). On a pool of one, five concurrent
  200 ms reads reported 208 to 1,016 ms. `durationMs` now starts when the
  statement starts on its connection (fork v3.8.7).
- **A failed COMMIT counted as success** (B182). A transaction refused at COMMIT
  (a deferred foreign key, a serialization failure) showed in no counter.
- **A `$raw` source missing a column read as schema drift** (B183), and sent the
  user to regenerate a correct artifact. It is now a `CosmoError` that names the
  column and says to select it.
- **`--tenant-key` blocked writes for its build** (B184). The identity index is
  now built `CONCURRENTLY`. A failed build is dropped and reported, and one a
  killed run left invalid is rebuilt.
- **Deadlines on a busy pool** (B169). With every connection busy, a query given
  `AbortSignal.timeout(300)` was pipelined behind a running statement, and the
  abort could not reach it: a fast read resolved seconds past its deadline, and
  a queued write could commit. A signalled statement now waits in the pool
  queue, where an abort removes it (fork v3.8.6). `$transaction` in all three
  forms also rejects at the deadline while it waits for a connection.
- **One reader's abort rejected another** (B170). With `cache.reads` on, two
  identical reads in flight shared the first one's signal: its abort rejected
  both, and the second one's own abort was ignored. Each reader now answers to
  its own signal, and the shared statement is cancelled only when all have left.
- **A shutdown that never exits** (B171). `$disconnect()` with more reads in
  flight than the pool has connections resolved with one connection still open
  (fork v3.8.6).
- **A long-lived signal kept every subscription** (B172). A subscription
  destroyed by hand left its abort listener on the signal it was given.
- **Subscribing at 1,000 tables** (B173). The publication check each new
  subscription runs scanned the whole publication: 3 ms per subscription at
  1,000 tables. It is keyed by table now, and shared while in flight; 500
  subscriptions reach their first `data` in 185 ms instead of 1,155 ms.
- **Type errors that give no reason** (B174). A non-unique `update` `where`,
  `ifVersion` or `withDeleted` on a model without the column, and a generated or
  Custom column in `data` said "not assignable to type 'undefined'" or "unknown
  query key". Each now says why. A wrong value on a number column no longer
  spells out the column-reference types.
- **Hover shows the columns** (B175). A `findMany`, `findOne`, `create`,
  `include`, `omit` or `groupBy` result hovered as the types that built it
  (`UnwrapModel<Omit<ScalarPart<…>>>`); it now shows the row's own fields.
- **Generated code from hostile names** (B152, B157). Database text inside a
  generated string literal is escaped properly: an enum label with `\`, a
  trailing `\` or a line break, and a quote in a table, schema, constraint or FK
  column name, all emitted TypeScript that read differently or did not parse.
  The same text reaches the `--classes` module the app imports. A `.` in a
  table, column or schema name was quoted as two identifiers, so the model could
  not be read or written and `subscription-setup` failed for every table.
- **A password in an error** (B156). A connection URL with a malformed port or a
  bad `%` escape was printed whole, password included, by the CLI and in
  `createClient`'s `TypeError`. It is now refused by source name, like a wrong
  scheme.
- **Live queries that never streamed** (B153). With no `error` listener, a live
  query whose stream could not start delivered one `data` and then nothing. The
  first such error is now printed, and all are counted in
  `$metrics().live.unheardErrors`. A server with `wal_level` below `logical` and
  a role without `REPLICATION` are reported once, naming the fix
  (`$metrics().live.setupFailures`), instead of a raw message or "reconnecting"
  forever. Once the setting or grant is fixed, the stream comes up and every
  live query refreshes, without a restart. `subscription-setup` refuses a server
  without logical decoding and prints the server's notices.
- **Request-shaped cost** (B158, B159). A shape now runs as a prepared statement
  only from its second use, and at most 512 distinct shapes per client prepare
  (`cache.preparedShapes`). The statement cache is also bounded by estimated
  bytes (`cache.maxBytes`, 64 MiB). Measured on 4,000 one-off shapes: 42
  prepared statements where there were 4,003, 2 MB of backend memory where there
  were 132 MB, and 86 MB of client heap, flat, where there were 493 MB.
  `include`/`select` nest at most 16 relation levels and build at most 1,000
  relation values per statement. A statement past the protocol's 65,534
  parameters is refused while compiling, where a 300,000-entry `OR` took 2 s to
  build first.
- **Type-check time at scale** (B154, B155). A 1,000-table registry type-checks
  in 10 s instead of 34 s: the key selectors test the relation brand before a
  structural check that resolved every member of a hub table. `createClient` no
  longer charges ~210 instantiations per label of every distinct enum (100 enums
  × 24 labels: 599K → 97K). `bench:types` gates both.
- **Stale artifacts and unregistered tables** (B162). `generate` names every
  pulled table the entry does not register, the relations that cost, and the two
  lines that register it. A model the artifact lacks answers with a message
  instead of `undefined`, and an unknown column or relation with no near name
  points at `cosmo generate`.
- **Smaller things** (B165, B168). The type error for an unknown query key names
  the key. `generate` says an `Omit` of a pulled base is unsupported, and
  reports an import that resolves nowhere before anything else. `--tenant-key`
  on a 63-byte table name creates a hashed index name instead of failing. Its
  hints quote their identifiers, and the CLI prints server notices. The entry
  scaffold no longer writes one `Models` key twice, and `--split` file names are
  unique ignoring case. `$verify()` stops sending you to `pull` + `generate`
  when only a server setting differs.

### Added

- `createClient({ queryTimeout })` and `QueryTimeoutError` (B196): a deadline in
  milliseconds for every statement without a signal of its own, live refreshes
  included; off by default.
- `deno task bench:editor` (B199): tsserver's completion latency after an edit,
  at 25 and 200 tables. Read, never gated.
- `subscriptionSetup({ url, metadata })` from `cosmo/migrate` (B190): the
  `subscription-setup` command as a function, so a test suite's scratch database
  can serve live queries. `docs/testing.md` gains a live-query section that
  runs: the publication, a reader with `throttle: 0`, a write from a second
  client, an awaited emission.
- `createClient({ onNotice })` and the `ServerNotice` type (B187).
- `QueryEvent.queuedMs`, `$metrics()` fields `statements.queuedMs`,
  `transactions.failed`, `transactions.commitErrors`, `pool`
  (`{ max, open, busy, idle, waiting }`) and `replicas.nodes[i].pool` (B181,
  B182).
- `iContains`, `iStartsWith`, `iEndsWith` (B166): case-insensitive substring
  matches that escape `%`, `_` and `\`, the equivalent of Prisma's
  `mode: 'insensitive'`.
- `cache.maxBytes`, `cache.preparedShapes`, and `$metrics()` fields
  `cache.bytes`, `cache.prepared`, `live.setupFailures`, `live.unheardErrors`.
- Guides: `docs/getting-started.md` (from an empty directory to a live query);
  `deployment.md` sections on what live queries need from the server and on
  taking request JSON; nested-write shapes per relation kind; join tables and
  the `Via` naming; what errors and hook events contain (B160, B163–B165, B167).
  The CLI is run as `pnpm exec cosmo`: `npx cosmo` and `deno run npm:cosmo`
  fetch an unrelated npm package when the local install is missing.

### Breaking

- A `$sql` / `orderBy.$sql` builder, a `CustomSql` expression and a `$raw`
  source must return a fragment. They were typed `unknown`, and a plain template
  string was bound as one value, which reads as `false` in a `where`, so every
  row matched under `NOT` (B161). Now it is a type error, and a `CosmoError` in
  plain JS.
- `createClient` refuses a `postgres()` instance built from upstream `postgres`
  (B163); build it from the fork. It also refuses one from a fork release before
  v3.8.7 (B169, B181), which cannot keep a query off a busy pipeline or say when
  it started.
- `QueryEvent.durationMs` and `statements.totalMs` measure time on the
  connection; the wait before it is `queuedMs` (B181).
- `subscription-setup --tenant-key` exits 1 when a table's index build fails,
  after trying every table (B184).
- `subscription-setup` exits 1 on a server whose `wal_level` is not `logical`
  (B153).
- The new request caps (B159) refuse queries that were accepted before: an
  include deeper than 16 levels, more than 1,000 relation values, or more than
  65,534 bound values.
- Calls on an ended manual transaction reject (B186): `$commit` after either
  end, `$rollback` after a COMMIT that succeeded, `$savepoint`, a savepoint
  handle, and `$execute` (also on a callback-form client used after its
  callback). Each used to run on a connection the transaction no longer owned.
- Server notices go to stderr, not stdout (B187); pass `onNotice` to keep them
  elsewhere.
- An aborted read rejects at the abort, even if its rows were about to arrive
  (B196); only a write still resolves when it succeeded after the abort (within
  2 s).
- `ModelsCombined` names only `withRelations` (and `i18n`) (B199). A registry is
  still built with `ModelEntry`; code that read `M[K]['base']` or
  `M[K]['unwrapped']` through the constraint needs its own bound.

## v0.13.0 — 2026-09-29

Five rounds of assessment, with a real server as the referee, and what they
found. Writes hold under concurrency and failure: rows are addressed by key, so
an update a concurrent transaction moved is no longer skipped and bulk counts
are true (B120), a failed nested write rolls back the whole call (B121), and a
lost upsert race re-runs (B122). Untrusted input is refused, not widened: an
`undefined` filter value no longer drops its condition (B132), a boolean takes
only `true` or `false` (B139), and every column family checks its carrier
(B144). cosmo now works against a server that is not set up like the test one: a
`TimeZone` other than UTC (B138), non-ISO output formats (B140), a `search_path`
without `public` (B142), a transaction-mode pooler (B143). It also handles
values at their limits: microsecond timestamps (B146), `infinity` (B148),
multi-dimensional arrays (B147) and typmod'd columns (B145). A connection that
dies mid-operation no longer crashes a transaction or truncates a stream (B110;
the driver fork is pinned at v3.8.5). New guides: `docs/deployment.md`,
`docs/querying.md`, `docs/postgres-types.md`, `docs/views-and-partitions.md` and
`docs/schema-workflow.md`.

**Upgrading:** a minor with breaking changes, as 0.x allows; each has its
section under Breaking. Re-run `cosmo pull`: a hasOne relation is now named in
the singular (B117), and `pull` lists every rename. Then run `cosmo generate`,
which also records the schema-qualified names B142 uses. Code that relied on the
old behavior now fails loudly instead:

- an `undefined` filter value (B132), a non-boolean given to a boolean (B139) or
  a value of the wrong carrier (B144) throws;
- an unknown key in `omit` or in an order object throws (B136);
- an over-long string written to a `varchar(n)` raises `22001` instead of being
  cut short (B145);
- two nested ops on one row throw (B123), and so does a to-one nested update
  with nothing to update (B128).

Some results change:

- bulk counts can come back lower under concurrency (B120);
- a lost upsert race inside a transaction is a `ConcurrencyError` (B122);
- a re-delete keeps `deletedAt` (B129);
- `patch()` returns to the first page (B130);
- ordering through a soft-deleted parent sorts as NULL (B113);
- timestamp filters built from a read value now match (B146);
- `infinity` reads as `±8.64e15` (B148);
- a failing live refresh backs off and emits `error` once per streak (B149).

On a server whose `TimeZone` is not UTC, check dates cosmo wrote before this
release against their source (B138).

### Fixed

- **Values at their limits** (B147, B150; driver fork v3.8.5). An array column
  holding a multi-dimensional value (`{{1,2},{3,4}}` in a `bigint[]`) or one
  whose lower bound is not 1 (`[0:1]={7,8}`) failed every read of its model,
  with a raw `SyntaxError` or false "schema changed" advice. Such values now
  read as nested arrays, and a lower bound is dropped as `to_jsonb` drops it; a
  rectangular nested array writes back, and a ragged one is refused by path.
  `where` on a `json` column's whole document, and `in` on an Opaque array
  column (`mood[]`), refuse with a cosmo message instead of a raw `42883`. A
  fraction against an integer column compares as Postgres compares it (`n > 1.5`
  binds the floor, `n >= 1.5` the ceiling, so the index still serves it) where
  it was a `22P02`; equality, `in` and writes refuse a fraction by name. A
  `FATAL` the server sends an idle connection
  (`idle_in_transaction_session_timeout`, `idle_session_timeout`) is now the
  error the transaction fails with, not a bare `CONNECTION_CLOSED`, and an
  invalidated durable slot no longer prints to `console.error`.

- **A server that is not set up like the test one** (B140, B141, B142, B143).
  cosmo decodes the text Postgres prints, and assumed the defaults. Pools cosmo
  opens now send `DateStyle=ISO, MDY` and `IntervalStyle=postgres` as startup
  parameters (a `DateStyle` of `SQL, DMY` read every timestamp as an Invalid
  Date); on an instance you pass in, a server reporting other values refuses
  every statement with the `connection` option that fixes it. `$verify()`
  reports a `bytea_output` other than `hex` (it read `0xdeadbeef` as one byte
  and wrote a read row back empty) or an `extra_float_digits` below 1 as
  `kind: 'setting'` differences. Casts, PostGIS calls and the extension
  operators are schema-qualified from the names `pull` now records, so a role
  whose `search_path` lacks `public`, or reaches a same-named enum first, reads
  and writes like any other; a `citext` comparison uses citext's own `=` there,
  where it had fallen back to a case-sensitive text compare. A `NaN` or an
  infinity in a float column no longer fails every include and live query on its
  model with false "schema changed" advice. A row missing a column (a
  transaction-mode pooler that does not keep prepared statements) now says so
  and names the pooler. New guide: `docs/deployment.md`. **Upgrading:** re-run
  `cosmo pull` and `cosmo generate` to record the qualified names; an older
  artifact keeps working as before.

- **A failed nested write kept the rest of the call** (B121). A nested `connect`
  that matched nothing was checked after the statement had committed, so
  `author.create({ …, Posts: { create: … connect … } })` threw `NotFoundError`
  and left the author and the post, and a `post.update` with an increment and a
  failed connect kept the increment. An update of a missing row still ran its
  nested writes that do not read the row, such as a through relation's `create`.
  A statement with more than one write now checks itself and raises, so it rolls
  back whole; the error is the same class and message.
- **A `connect` under a missing root set the FK to NULL.**
  `author.update({ where: { id: missing }, data: { Profile: { connect: … } } })`
  detached the profile from its real author and committed, then threw not-found.
  The attach now needs the root row.
- **A JSON patch under a missing optional parent did nothing** (B127).
  `patch: [{ path: '.b.c', value: 'x' }]` on `{}` succeeded and left `{}`. The
  missing parents are now created first (an array where the next segment is an
  index), so a typed patch always lands.
- **A query awaited after its `$transaction` ended ran outside it** (B126). A
  query built on the transaction's client and first awaited after the callback
  returned (or after `$commit`/`$rollback`) ran autocommitted on the pool. It
  now rejects with a `CosmoError`.
- **The migration splitter broke `BEGIN ATOMIC` bodies and multi-action rules**
  (B125). It split inside a SQL-standard function body and inside a rule's
  `(…; …)`, and blamed the function's trailing `END` on transaction control. It
  now splits only outside parentheses and outside `BEGIN ATOMIC …
  END`,
  counting nested `CASE … END`.
- **`migrate` could not record a file that set `search_path` or a role** (B124).
  The ledger insert was unqualified and ran in the file's session, so a
  `pg_dump` output (it empties `search_path`) failed every time with "relation
  cosmo_migrations does not exist", and a `SET ROLE` file with "permission
  denied". The ledger is now schema-qualified, resolved at connect; `RESET ROLE`
  runs before the insert, and `RESET ALL` / `RESET ROLE` between files, so a
  no-transaction file's `SET` no longer reaches the next file.
- **Messages** (B131). `connection.replicas` with an unset variable
  (`[process.env.A!]`) names the element: "`connection.replicas[0]` must be a
  connection URL or a postgres() instance, got undefined", not "got an array".
  Runners racing to create the migrations ledger on a fresh database no longer
  fail with a raw `pg_type_typname_nsp_index` violation; the losers carry on.
  `docs/errors.md` spelled "every row" with a unique column, a unique violation
  on any table with two rows.
- **A connection that dies mid-operation** (B110; driver fork v3.8.4). When a
  backend was terminated (a restart, a failover, `pg_terminate_backend`), four
  things went wrong in the driver. A `$transaction` crashed the process with an
  uncaught `TypeError`. A `findMany({ stream })` ended as though it had
  finished, without its remaining rows. The next query on the pool got the dead
  backend's `57P01` instead of its own answer. `$disconnect` could hang. Now the
  stream throws, the transaction rejects, the next query runs, and `$disconnect`
  settles. The fork also stopped printing its own line on every lost replication
  stream, beside cosmo's one error event. A read on a replica whose backend is
  terminated mid-statement now gets the server's `57P01` rather than
  `CONNECTION_CLOSED`, and still fails over to the primary: the router counts
  class `08` and `57P01`–`57P03` as the node going, never as the statement's
  answer.
- **A relation aggregate condition that folds to a constant** (B111).
  `where: { Tags: { _max: { postId: { in: [] } } } }` failed with Postgres
  `21000` ("more than one row returned by a subquery") once a row had two
  related rows, and matched nothing where it should have with none. The same
  happened for `_count: { in: [] }`, `notIn: []`, `OR: []` and `NOT: {}`. Such a
  condition now compiles to its constant, in `findMany`, `count`, `aggregate`
  and `groupBy`. An empty `in` / `notIn` list elsewhere folds with the
  conditions beside it too, so `{ a: { in: [] }, b: 1 }` renders `where false`.
- **A `_count` that counts nothing** (B114). `_count: { select: {} }` inside an
  embed, or `_count: true` on a model with no list relations, threw
  `cosmo: internal: joinFragments over an empty list`. So did either shape at
  the top of a live query. It is now `{}` everywhere, as it already was at the
  top of a plain read.
- **Ordering through a to-one relation skipped soft-delete** (B113).
  `orderBy: { Author: { name: 'asc' } }` sorted a post whose author is
  soft-deleted by that author's name. The same post matched
  `where: { Author: null }` and read back `Author: null`. The order key now sees
  the author as absent too, so it sorts as NULL (last ascending, first
  descending, or where `nulls` puts it). **Upgrading:** results sorted by a
  deleted parent's column change order.
- **A cursor page anchored on an invisible row dropped a row** (B112). With post
  10 soft-deleted, `findMany({ cursor: { id: 10 }, take: 3, skip: 1 })` returned
  `[12, 13, 14]` and lost 11. A row that fails `where` did the same. That is the
  usual stateless-paging shape: the next request hands back `endCursor` with
  `skip: 1`, and the end row was edited out in between. The anchor now counts
  toward `skip` only when the query can see it. An invisible anchor still pages
  from its position (a hard-deleted one still yields no rows).

- **A text discriminator read as `never`** (B134). A polymorphic `BelongsTo` on
  a plain `text` column (Rails' `taggable_type`, as `pull` emits it) typed every
  fetched row's discriminator as `never`, so `row.taggableType === 'Article'`
  narrowed nothing. Each arm now reads its map key; an enum discriminator is
  unchanged.
- **A translated model's shadow-table relation** (B133). `pull` emits the
  relation to a model's own i18n table (`Post.PostsI18ns`), and the client model
  kept it, so `include`, `select`, `where`, `orderBy`, `_count.select` and
  nested writes accepted it and every one failed at runtime; `_count: true` was
  typed with a count that never came back. The client model now drops it (the
  translations stay reachable through `$translations`).
- **Orders, groups and aggregates Postgres cannot compute type-check no more**
  (B135). `orderBy` on an xml (or geometric) column, `groupBy({ by })` over one,
  over a `Custom` column or a `CustomSql` column with arguments, and `_min` /
  `_max` over a Json column all type-checked and then failed: raw `42883`, a raw
  `TypeError` from the expression builder, or a runtime refusal. They are type
  errors now, and a plain `json` column (which the types cannot tell from
  `jsonb`) is refused by the runtime with a `CosmoError` before Postgres. An
  argless `CustomSql` column still groups.
- **Wrong input that compiled to broken SQL or threw a raw error** (B136). Each
  is a `CosmoError` naming the path now: an order shape without `dir` (the text
  `undefined` in the statement), a range given as a string, a `dWithin` without
  `from` or `distance`, a boolean against a non-boolean column (raw `42883`), a
  date string the driver cannot parse (`RangeError`), an array where a condition
  goes (was "unknown operator '0'"), an `OR` binding more than 65,534 values
  (the driver's `MAX_PARAMETERS_EXCEEDED`; the message points at `in`), and a
  filter nested past 256 path segments (a stack overflow at depth). An unknown
  operator names its path and the nearest operator, and an unknown column
  suggests the relation it may be (`user.Profiles` → `Profile`). **Upgrading:**
  an unknown key in `omit` or in an order object (`{ dir, collate }`) was
  ignored and now throws.
- **CLI messages** (B137). `cosmo migrate` in a project with no metadata
  artifact yet printed a failed `subscription-setup` ("cannot load the metadata
  artifact … Module not found") and then called the artifact stale. It now says
  once that there is no artifact yet and to run `cosmo generate`, then
  `cosmo subscription-setup`. `generate --check` calls a file that does not
  exist missing, not stale.

### Added

- **`ReadOnlyError`** (B150). A write against a read-only server (a standby, or
  `default_transaction_read_only`) raised the raw `25006`
  `cannot execute SELECT in a read-only transaction` (a write compiles to a CTE
  chain under a `SELECT`). It is now a `DatabaseError` saying the server refused
  a write because it is read-only.

- **`ViewNotPopulatedError`** (B118). Reading a materialized view created
  `WITH NO DATA` and never refreshed passed the driver's `55000` through. It is
  now a `DatabaseError` naming the model and the fix,
  `await client.<model>.$refresh()`, with the driver's error as `cause`.
- **Text comparisons** (B116). String columns take `lt`, `lte`, `gt` and `gte`,
  with a value or a column reference, compared under the column's collation (the
  order `orderBy` already gives it). They also work in a relation aggregate's
  `_min` / `_max` filter, in `having`, and on a JSON string leaf. Prisma has the
  same four.
- **`pull` lifts foreign keys declared on partitions** (B115). A partitioned
  table whose foreign keys sit on its partitions rather than on itself (the
  pre-Postgres-11 shape, which dump and restore keep, as in Pagila's `payment`)
  had no relations, with no hint why. `pull` now lifts each such key onto the
  parent, with its inverse, and marks it in the base file with how many
  partitions declare it. A key the parent declares itself, or columns the
  partitions point at different targets, are left alone.

### Breaking

- **A typmod no longer rounds a parameter** (B145). Every parameter was cast to
  its column's full type, and an explicit cast to `varchar(3)` truncates:
  `deleteMany({ where: { code: { in: ['abcX'] } } })` deleted the row holding
  `abc`, `in: ['1.009']` on a `numeric(4,2)` matched `1.01`, and a
  `timestamp(0)` filter matched the next whole second. The same held for
  `char(n)`, `timestamptz(p)`, `time(p)`, `interval(p)` and the bit types, and a
  write of `'abcX'` to a `varchar(3)` stored `abc`. Parameters are now cast to
  the type without its typmod, so `in`/`notIn` give Postgres's answers.
  **Upgrading:** an over-long string or bit string in a write now raises a
  `DataError` (`22001`, `22026`), as a plain `INSERT` does, instead of being cut
  short; `numeric` and `timestamp` still round.
- **Timestamps keep their microseconds** (B146). The `Date` carrier keeps
  milliseconds, and every `default now()` column holds microseconds: a filter
  built from a read value (`where: { at: row.at }`) found nothing, the keyset
  idiom `where: { at: { gt: last.at } }` looped forever over rows sharing a
  millisecond, a copy stored the truncated value, and a microsecond-wide range
  written back turned `empty`. Timestamps now read as text, and a value read
  through cosmo carries its sub-millisecond digits out of sight and binds them
  back while it holds the same instant (docs/typing.md "Microseconds").
  **Upgrading:** a timestamp filter built from a read value now matches the row
  it came from; every date-family value binds as text cast to its column's type.
- **`infinity` reads as a date** (B148). `infinity` and `-infinity` read as an
  Invalid Date, indistinguishable from each other, which a filter or a write
  then refused with "expects a Date or a date string, got a Date"; a range with
  an `infinity` bound threw the driver's raw `RangeError`. They now read as
  `new Date(8.64e15)` and `new Date(-8.64e15)` on every date family, in lists
  and range bounds, and bind back as `infinity`; the strings are accepted too.
  Anything else outside JavaScript's range still reads as an Invalid Date, now
  refused by name, on a range bound too. **Upgrading:** code that tested
  `isNaN(d.getTime())` to detect `infinity` compares against `8.64e15` instead.
- **A live refresh that keeps failing backs off** (B149). A subscription whose
  refresh failed (a server `statement_timeout`, say) re-ran every window and
  emitted `error` each time. Consecutive failures now wait
  `min(window × 2^(n−1), 30 s)`, and `error` fires once per streak (again only
  if the error changes); the recovering `data` ends it. **Upgrading:** fewer
  `error` events; `$metrics().live.refreshErrors` still counts every attempt.

- **Dates on a non-UTC server store what was written** (B138). The driver sends
  a `Date` as `timestamptz`, and Postgres converted it to a `date` or naive
  `timestamp` in the server's `TimeZone`: at −03:30 a `Date` for
  `2026-07-01T00:00:00Z` stored `2026-06-30`, and a filter built from a value
  just read found nothing. Such values now bind as zone-free text: a `Date` is
  its UTC day or UTC wall clock, and a string without an offset is the wall
  clock it spells, on any host (it was read in the host's zone). `timestamptz`
  is unchanged. **Upgrading:** on a server whose `TimeZone` is not UTC, rows
  written through cosmo before this may hold shifted dates (a day early west of
  UTC) and wall clocks; so may rows written with offset-less strings from a host
  outside UTC. Check them against their source before trusting old values.
- **A boolean takes `true` or `false` only** (B139). `where: { isTest: 'true' }`
  (a query-string value passed through) matched the rows where it is **false**,
  and `data: { isTest: 1 }` stored `false`: the driver's serializer is
  `x === true`. Anything but a boolean, in a filter, an `in` list, a write or a
  `boolean[]` element, is now a `CosmoError` naming its path. **Upgrading:**
  convert the value before passing it.
- **Every family checks its carrier** (B144). An untyped caller could store
  `true`, `5n` or a function's source in a text column, `[object Object]` in an
  Opaque one, a string's bytes in a `bytea`, and reach Postgres with a bigint
  against a uuid. Now: the numeric families take a number, a bigint or a string;
  text, interval, time, uuid, enum and a codec-less Opaque take a string;
  `bytea` takes a `Uint8Array` only; a date takes a `Date`, a date string or
  epoch milliseconds, in writes as in filters. A bigint or function inside a
  JSON value is refused with its path. **Upgrading:** callers the type layer
  already checks see no change; an untyped caller passing a number to a text
  column, or a string to a `bytea`, now gets a `CosmoError`.

- **An `undefined` filter value is refused** (B132). A filter used to drop a
  member whose value was `undefined`, so the ordinary request-handler shape
  `comment.updateMany({ where: { userId }, data })` with no `userId` rewrote
  every comment, `deleteMany` deleted every row, and
  `apiKey.findOne({ where: { token } })` returned an arbitrary key. An
  `undefined` value anywhere a filter is read (a `where` at any depth, operator
  objects, logical blocks, relation filters, `having`, `cursor`, the `where` of
  nested reads and writes) is now a `CosmoError` naming its path. The query's
  own options stay optional (`findMany({ where: undefined })` reads everything),
  and an `undefined` member of `data` still leaves the column alone.
  **Upgrading:** leave a key out, or write `{}`, where no condition is meant;
  `OR: [{ a: undefined }, x]` (B109's "an empty entry") throws.
- **Writes address rows by key, and bulk counts are true** (B120). Every write
  read its rows, then addressed them by physical position (`ctid`). A row
  another transaction updated while the write waited for its lock has a new
  position, so it was silently skipped: 50 concurrent increments of one row lost
  about 40 of them to a false `NotFoundError`, concurrent `updateMany`
  increments counted every row and wrote a third of them, and a `deleteMany`
  behind a lock deleted nothing and reported 5. Writes now address rows by
  primary key with their filter re-applied, so Postgres re-checks the row's new
  version, exactly as a plain `UPDATE … WHERE`: still matching, it is written;
  no longer matching, it is skipped. **Upgrading:** a bulk count is the rows the
  write changed, so it can now come back lower than the rows the filter matched
  when a concurrent transaction moved some out.
- **A lost upsert race re-runs** (B122). Two upserts on one new key both took
  the create branch, and the loser failed with a `UniqueViolationError` on the
  upsert's own selector (the spec said that could not happen). Outside a
  transaction the statement now re-runs and takes the update branch; so does a
  connect-or-create that loses on its `where`. An upsert's create branch also no
  longer fails on the update branch's `connect` or `set`, which did not run.
  **Upgrading:** inside a transaction a lost race is a retryable
  `ConcurrencyError`, not a `UniqueViolationError`; `$transaction({ retry })`
  re-runs it.
- **Two nested ops on one row throw** (B123).
  `Posts: { delete: { slug: 'q1' },
  update: { where: { slug: 'q1' }, … } }`
  applied one of the two, whichever the plan picked, and reported success. It
  now throws a `CosmoError` naming both ops and the row, and writes nothing.
  **Upgrading:** a payload that silently lost a write now throws; split it, in a
  `$transaction` if both must commit.
- **A to-one nested update with nothing to update throws** (B128).
  `author.update({ data: { Profile: { update: { bio } } } })` for an author with
  no profile, or a `post.update` whose `Author` payload found a null FK or a
  soft-deleted author, succeeded and changed nothing. It now throws
  `NotFoundError`, as `connect` does, and nothing else in the call commits.
  **Upgrading:** a nested to-one update that silently did nothing now throws.
- **A re-delete keeps the first deletion time** (B129).
  `delete({ where, withDeleted: true })` on an already-deleted row stamped
  `now()` again, so a purge by age kept a row it should have removed.
  **Upgrading:** `deletedAt` no longer moves on a re-delete.
- **`patch()` keeps paging** (B130). A patch on a paginated live query dropped
  `pageSize`, and the next `jump()` threw "`page` requires `pageSize`" — the
  live-queries guide's own example. A patch that leaves them out now keeps
  `pageSize` (a cursor surface its `take`, restarting from the cursor it was
  opened on). **Upgrading:** `patch()` returns to the first page.
- **A hasOne relation is named in the singular** (B117). `pull` named the
  inverse of a unique foreign key after the owner's table as it is, so one row
  sat under a plural name: `User.Profiles: HasOne<…>`. It is now `User.Profile`,
  and a `HasOneThrough` likewise (`Article.UserViaAssignments`, was
  `UsersViaAssignments`). **Upgrading:** re-run `cosmo pull`. It names every
  relation it renamed, under the base interface it emits and with its table
  (`relation UsersBase.Profiles is now UsersBase.Profile`); rename those on the
  entry model and at call sites, then `cosmo generate`.

## v0.12.0 — 2026-09-27

Two query features, and a round of agreement with Postgres. A filter can compare
a column with another column (B99: `$ref`, `$outer`, `$root`, in `where`,
`having`, `_count` and `update` data), and a list relation's `_avg` / `_sum` /
`_min` / `_max` can be filtered on, ordered by (B102) and read back in `select`
/ `include` (B103). Then cosmo was checked against Postgres as the referee:
equality keys now agree with Postgres `=` (B106), naive timestamps round-trip on
any host (B107), empty logical blocks follow boolean algebra (B109), the inverse
of a polymorphic `belongsTo` reaches only its own arm (B105), `createMany` takes
any row count in one statement (B108), and destroying a live query mid-refresh
no longer crashes the process (B104). Live queries also stopped re-reading on
unchanged structured columns (B100) and compare timestamps at full precision
(B101).

**Upgrading:** three changes break current behavior; each has its section below.
Outside UTC, every `timestamp without time zone` read moves by the host's offset
to the value that was written (B107). `OR: []` now matches no row and `NOT: {}`
matches no row (B109). A polymorphic inverse `HasMany` no longer returns other
types' rows with the same key, and a nested create through a single-value arm
writes the discriminator itself, so passing it is a type error (B105). Re-run
`cosmo pull` and `cosmo generate` to record nondeterministic collations (B106).

### Added

- **Column references** (B99). A filter can compare a column with another column
  instead of a value, as plain data:
  `{ updatedAt: { gt: { $ref: 'publishedAt' } } }`. The path reaches the row
  itself or goes through up to two to-one relations (`'Post.Author.createdAt'`).
  `{ $outer: … }` names the row around a relation filter or an include's
  `where`, and `{ $root: … }` the row at the top of the `where`. Paths are typed
  and completed, and each is checked against the class of the column it is
  compared with. A reference compiles to the column or to a correlated subquery,
  never to a parameter. It keeps the statement cache, and a live query's
  footprint records only the columns it reads. `nullsEqual: true` switches to
  `is [not] distinct from`. A relation `_count` filter compares against the
  owner row's column (`Members: { _count: { gt: { $ref: 'seatLimit' } } }`), and
  a `groupBy`'s `having` against a `by` column or another aggregate
  (`_sum: { debit: { gt: { $ref: '_sum.credit' } } }`). `update` data takes them
  too — `data: { publishedAt: { $ref: 'createdAt' } }`, a numeric op's operand,
  a list's `push` / `remove` / `set` — reading the row as it was before the
  update; a NOT NULL column takes only paths that cannot be `NULL`, and
  validators refuse references in payloads. Before this, `where.$sql` was the
  only way to spell a column comparison. The structured families take them
  against their own kind of column: a list against a list (cast to the subject's
  array type), a range against a range of its flavor or an element, a geometry
  or geography against one of its SRID with a column `dWithin` distance, a
  vector against a vector, a tsvector's `query` against a text column; and
  `distanceFrom` / `rank` orders take one as their operand. See
  `docs/column-references.md`.
- **Relation aggregates** (B102). A list relation's filter takes `_avg`, `_sum`,
  `_min` and `_max` beside `_count`:
  `where: { Posts: { _max: { publishedAt: { lt: yearAgo } } } }`. Each maps a
  related column to that column's own operators, with a `where` and the
  soft-delete flags inside the same object to pick the aggregated rows, and an
  operand may be a reference to the owner row (`{ lt: { $root: 'price' } }`). An
  empty relation aggregates to `NULL` and matches neither `P` nor `NOT P`;
  `isNull: true` finds it. `orderBy` takes the same blocks, with `nulls`
  placement and cursor paging. A live query's footprint reads only the
  aggregated column. See `docs/from-prisma.md` and
  `specs/relation-aggregates.md`.
- **Relation aggregates in the projection** (B103). `select` / `include` take
  the same four blocks beside `_count`:
  `select: { Posts: { _max: { publishedAt: true } } }`, or a rows clause per
  column in place of `true`. Values are typed as `aggregate()` types them over a
  possibly empty set, so every one is nullable. The `true` picks of a relation
  share one lateral subquery, and a live query's footprint reads only the
  aggregated columns.

### Breaking: naive timestamps read as UTC

A `timestamp without time zone` value is the `Date` whose **UTC** wall clock it
is, both ways, on every host (B107, `specs/scalars.md` "Naive timestamps").
Writes already stored the UTC wall clock; reads went through the driver's
parser, which takes a zoneless value as host-local time. On a host outside UTC a
create read back shifted by the offset, and a `where` built from the value just
read found nothing. Reads now project the column as text and decode it as UTC,
natively, through includes, in `groupBy` keys, `aggregate()` and relation `_min`
/ `_max`, and in `tsrange` bounds. A deployment outside UTC sees every naive
value move by its offset, to the value it wrote. `$execute` still returns the
driver's parse. `timestamptz` is unchanged. See `docs/typing.md` "Naive
timestamps".

### Breaking: empty logical blocks

Logical blocks follow boolean algebra, with an empty condition object (`{}`, or
only `undefined` members) meaning "no constraint" (B109,
`specs/query-compilation.md` "Logical blocks").

- **`OR: []` matches no row**, as in Prisma. It used to match every row, so the
  access-control shape `where: { OR: allowed.map((id) => ({ projectId: id })) }`
  returned the whole table when nothing was allowed.
- **An `OR` with an empty entry matches every row**: `OR: [{}, x]` used to mean
  `x` alone.
- **`NOT: {}` matches no row**; it used to match every row.
- The operator-level forms (`{ col: { OR: [] } }`, `{ col: { NOT: {} } }`) and
  `having` follow the same rules. `{ col: { OR: [] } }` used to throw a raw
  `TypeError` (`Reduce of empty array with no initial value`).
- **`NOT` takes one object**, as its type says. An array there compiled as `{}`,
  so `NOT: [a, b]` read as `NOT {}`; it is now refused, naming
  `NOT: { OR: [a, b] }` and `NOT: { AND: [a, b] }`.

### Breaking: the inverse of a polymorphic belongsTo reaches its arm

`Article.Revisions: HasMany<Revision, 'Record'>`, the inverse of a polymorphic
`Revision.Record`, reaches only the revisions whose discriminator maps to
`Article` (B105, `specs/polymorphic-relations.md` "The inverse side"). It joined
on the foreign key alone, so article 1 also "had" video 1's revisions and every
other type's row with `record_id = 1` — in includes, `_count`, `some` / `none` /
`every`, relation aggregates, ordering, and nested writes. The arm is derived
when the client starts from the owning side's `DiscMap`, which every artifact
already carries: no `generate` is needed, and the metadata shape is unchanged. A
through relation whose join rows point at either end polymorphically filters
those rows the same way.

- **Reads** add `<discriminator> in (<arm values>)` to the join. A query that
  worked around the bug with `where: { entity: 'Article' }` still works.
- **A nested create** through the inverse writes the discriminator when the arm
  has one value, and the key leaves the payload type (passing it is now a type
  error). With several values (`'Comment'` and `'legacy-note'` both mapping to
  `Comment`), the caller chooses, typed to the arm. A value outside the arm is
  refused, typed or not, and the validators agree.
- **`connect`** re-arms the row it attaches when the arm has one value. With
  several, a row outside the arm does not match, and the not-found error says
  why.
- **`set`, `disconnect`, `update`, `delete`** select only the owner's arm, and a
  through relation's only its own join rows: `topic.Articles.set([...])` no
  longer deletes the topic's video taggings.
- **Live queries** pin the arm as an equality conjunct, so a write to another
  arm's rows never marks the subscription.
- `generate` refuses an inverse whose polymorphic map names no value for its
  owner; the client refuses such an artifact at start.

### Fixed

- **Destroying a live query whose refresh was queued crashed the process**
  (B104). A `destroy()` while the refresh waited for a concurrency slot left it
  reading a removed state, an unhandled rejection that Deno and Node exit on: a
  server tearing down a socket's live queries during a write burst hit it. The
  refresh now checks after every wait and hands its slot on, and no refresh
  error can escape as an unhandled rejection or count in `refreshErrors` after
  its own destroy.
- **A `REPLICA IDENTITY FULL` update re-read every live query over a structured
  column** (B100). Level 2 of the matcher counted a range, geometry, vector,
  list, json, bytes, interval or opaque column as changed on every update, so
  `set seat = seat + 1` refreshed a query filtering only `period`. Each family
  now compares its own way. It also closed a stale read: numerics were compared
  through `Number`, merging `'1.00000000000000001'` and `'1'`.
- **Level 2 compared timestamps to the millisecond** (B101). An update that
  moved a timestamp by microseconds across a `gt` boundary was called unchanged.
  Level 2 now compares the changed images' wire text, which an instance cosmo
  builds keeps (the fork's `subscribe_raw`); the relay shares the same parse. A
  caller-supplied `Sql` keeps millisecond `Date`s.
- **An entry-authored through relation could join on its columns swapped**
  (found building B105). `HasManyThrough<…, 'taggableId' | 'topicId'>` names the
  near and far columns as a union, and TypeScript orders a union by when it
  first met each literal, not by how it was written, so `generate` could read
  the far column as the near one. It now takes as near the column whose
  `BelongsTo` on the join model points back at the owner, and the written order
  only when both do.
- **Live queries and cached reads missed equal writes on seven column kinds**
  (B106). A `where` pinned to a value keyed it by its own spelling, so a write
  Postgres calls equal but prints differently never refreshed the subscription
  or evicted the cached read: `'ab'` on a `character(4)` column (stored
  `'ab  '`), `'9:05'` on a `time`, `'09:05Z'` on a `timetz`, an uppercase or
  braced uuid, and a text under a case-insensitive collation. The query value is
  now keyed as the text Postgres prints for the value it equals (domains through
  their base type). A `real`, a naive `timestamp`, a bare `bpchar` or a column
  under a nondeterministic collation is never pinned: any write to the table
  re-checks it. `pull` records a nondeterministic collation, so re-run
  `cosmo pull` and `cosmo generate`; `$verify()` reports a column whose
  collation the artifact misses (`SchemaDifference` kind `'collation'`). The
  relay protocol is unchanged.
- **`createMany` at scale** (B108). It compiled a chain per row summed by an
  N-deep `+`, so 4,000 rows hit Postgres's `stack depth limit exceeded`, 6,000
  the client's `Maximum call stack size exceeded`, and 2,000 took a second. Rows
  with no nested writes now go in one `insert … select … from unnest(…)` per
  column set: one SQL text and one prepared statement for any row count, 50,000
  rows in one statement. Rows with nested writes keep their chains, split into
  statements of 100 inside one transaction (the caller's, or one `createMany`
  opens), so the call stays all-or-nothing. Every joined list is flat, so a long
  `OR` / `AND` list no longer overflows the stack: a 70,000-entry `OR` gets the
  driver's parameter-limit error instead.
- A relation `_count` filter with two operators (`{ gt: 2, lt: 9 }`) ran its
  count subquery once per operator; the condition now sits inside one subquery.
- A live `groupBy` page's `_min` / `_max` of a bigint or decimal column took the
  minimum of the column's text (`max` over 9 and 10 was 9); it now takes the
  aggregate's text.
- `in` / `notIn` against a plain numeric `_avg` or `_sum` in `having` cast the
  list to `int8[]`, so `in: [1.5]` failed in Postgres; it casts to `float8[]`.
- A plain-JS `aggregate()` / `groupBy` `_min` or `_max` of a uuid, JSON, range
  or other unorderable column reached Postgres as a bare 42883; it is refused by
  name before any SQL runs.
- A `groupBy` ordered by `distanceFrom` on a geometry, geography or vector `by`
  column failed in Postgres (42803: the column "must appear in the GROUP BY
  clause"): those columns group by their projected form (GeoJSON, the vector's
  text), which a distance cannot read. They now group by the column as well when
  the order has a distance.

## v0.11.0 — 2026-09-25

Where the specs said "wait for demand", this release builds what was worth
building and settles the rest. The raw-SQL surface reaches the places it could
not: `$sql` in `groupBy`'s `having` and `orderBy` (B94), streaming `$raw`
sources (B95), and a `CustomSql` expression that can name its own row inside a
subquery (B93). A `CustomSql` column can join the statement cache with
`pure: true` (B96), `Decimal` columns take the atomic update ops (B91), and the
read cache takes a byte bound per model (B88). The migrator is importable as
`cosmo/migrate` (B98). Live queries got more precise in both directions: an
include plus its own `_count` no longer refreshes on every child write (B92),
and a fragment that reads another table no longer goes stale on its writes
(B90). No breaking changes.

**Upgrading:** a `CustomSql` expression or a `$sql` fragment that reads another
table (a subquery, an `exists`) needs `reads` to invalidate on that table's
writes. See B90 below. Without it the read is still correct, but a live query or
cached read over it only hears about its own model's table, as before.

### Added

- **`cosmo/migrate`: the migrator as functions** (B98). `migrate({ url })`
  applies pending files and resolves with what ran (each file's name, statement
  count and duration), and `migrationStatus({ url })` returns the ledger against
  the files, with `current` for "nothing pending, modified or out of order". A
  test suite migrating its scratch database used to shell out to
  `npx cosmo migrate`. It is the CLI's own runner, with the same files, ledger,
  transactions and integrity rules, but options instead of `cosmo.json`, silent
  unless given `log`, and no pull hand-off. A failure rejects with
  `MigrationError`; a failed statement's error names the `file`, `statement` and
  `line` and carries the database error as `cause`. `--repair`, `baseline` and
  `new` stay on the command line.
- **A `CustomSql` expression can opt into the statement cache** with
  `pure: true` (B96). A query over a `CustomSql` column used to compile on every
  call; a pure expression receives its args as bound parameters, so the compiled
  statement is kept and re-bound, a hit at a few microseconds instead of a
  compile at tens to hundreds. The promise is that the fragment's text depends
  on which args are present, never on their values, and the types enforce most
  of it: a pure builder's args can be interpolated, not read. A plain-object arg
  such as a GeoJSON point is bound as its JSON text.
- **`groupBy` takes `$sql` in `having` and `orderBy`** (B94), for the aggregates
  the typed blocks cannot spell: two aggregates compared, a `count(distinct …)`,
  an aggregate `filter`. The fragment builder is the one `where` takes, it
  composes with the blocks, and `reads` names other tables as it does there.
  Live `groupBy` queries stay correct.
- **`$raw` sources can stream** (B95): `stream: true` (or `{ chunk }`) on `$raw`
  walks the hand-written `SELECT` through a server-side cursor, like
  `findMany({ stream: true })`, with the same decoding and typed rows.
- **A `CustomSql` expression can name its own row inside a subquery** (B93). The
  expression now receives `col` as a third argument, the helper `$sql` fragments
  already had: `col('id')` is the column qualified to the alias cosmo gives the
  row's table. A subquery correlated to the row used to need a column the inner
  table does not share, since an unqualified `id` resolves to the inner table's
  own. Existing two-argument expressions are unchanged.
- **A live query that includes a relation and its `_count` is no longer
  refreshed by every child write** (B92).
  `include: { Comments: { take: 3 }, _count: { select: { Comments: true } } }`
  used to read the child table as two scopes, which dropped it to table-level
  matching: a comment anywhere refreshed every such subscription. The embed and
  its count read the children of the same parent rows, so they now share the
  parent-key narrowing the embed alone has. A `_count` in `where` or `orderBy`,
  and a through relation's count, keep table-level matching.
- **`Decimal` columns take the atomic update ops** (B91):
  `data: { balance: { increment: '0.10' } }`, with `decrement`, `multiply` and
  `divide` beside it. Operands are decimal strings like the values, and Postgres
  does the arithmetic, so it is exact. The runtime already compiled and
  validated these; only the type refused them.
- **A model can take its own read-cache byte bound** (B88):
  `cache.reads.models: { post: { maxBytes: 16 << 20 } }`. One store-wide
  `maxBytes` let a model with large, rarely re-read answers push out a small hot
  one, since least-recently-used goes by age, not size. The per-model bound is a
  ceiling, not a reservation: a model over it evicts only its own oldest
  entries, room it does not use stays everyone's, and the store-wide bounds
  still apply. A result over its model's ceiling is not held and counts in
  `oversized`.

### Fixed

- **`cosmo generate` no longer rewrites outputs that are already current**
  (B97). Identical bytes were written on every run, so a file watcher over the
  output directory (`node --watch-path=src …`, `deno run --watch=src …`)
  restarted on generate's own writes, forever. The README now shows both watch
  spellings.
- **The README's Deno CLI command runs**: `deno run -A npm:cosmo …`. The old
  `deno run -A node_modules/cosmo/src/cli/main.ts` fails on Deno, which does not
  strip types under `node_modules`.
- **A live query or cached read over a fragment that reads another table no
  longer goes stale on that table's writes** (B90). A `CustomSql` expression or
  `$sql` predicate with a subquery — `(select count(*) from comments)` —
  registered only its own model's table, so a subscription kept the old value
  after a comment was inserted. Name the models such a fragment reads:
  `reads: ['comment']` on the expression in `custom`, `{ expr, reads }` as a
  `where.$sql` entry, or `reads` beside `dir` in `orderBy.$sql`. Their tables
  are then watched in full. Keys are model keys, typed against the registry for
  `CustomSql` and checked when the query compiles for `$sql`.
- **A project's first `cosmo migrate` no longer sends it to the wrong fix when
  `subscription.tenantKey` is set** (B86). The identity indexes
  `subscription-setup` creates are not in `migrations/`, so on a fresh database
  the hand-off's `pull` ran before they existed: it dropped the `(pk…, key)`
  unique from `models.base.ts`, and `generate --check` then called the artifact
  stale and advised `cosmo generate`, baking the gap in. When a table still
  lacks that identity, `migrate` now names it and skips the check: run
  `cosmo subscription-setup`, then `cosmo pull` and `cosmo generate`.
  `examples/tasks`' README runs its steps in that order.
- **A relay HA set no longer warns that a same-role relay "runs as another
  database role"** (B87). Postgres shows a starting session's `application_name`
  before its first `state_change`, so a set member whose poll caught a new relay
  mid-startup took the missing age for a role mismatch and logged the warning
  about it, once and for good (about one start in twenty beside a polling set).
  The poll now applies the server's own `pg_stat_activity` permission rule to
  each session's role, and only a peer it denies is unreadable.

## v0.10.1 — 2026-09-24

The first Postgres version sweep: the suite run on every major the README
claims, 13 through 18, where CI had only ever run one. It found one real hole on
each side of the 18 line (B82), and CI now runs every supported major (B83). Two
fixes found along the way ship with it: a `cosmo migrate` that called a current
artifact stale (B84), and a relay HA set that a partition could leave stuck
(B85). No API changes.

**Upgrading on Postgres 18:** run `cosmo subscription-setup` once more, so the
publication starts publishing stored generated columns and any table it already
made unwritable accepts `UPDATE` and `DELETE` again. A table with a _virtual_
generated column that an earlier run set to `REPLICA IDENTITY FULL` stays
unwritable until you run `ALTER TABLE … REPLICA IDENTITY DEFAULT` yourself;
setup now skips such a table, but it does not undo an identity it already set.

### Fixed

- **A live query reading a generated column missed updates to its inputs**
  (B82). Under `REPLICA IDENTITY FULL`, column-level matching judged what an
  update changed from the columns replication carries — and Postgres 17 and
  older never replicate a generated column. A subscription selecting
  `searchVector` stayed silent when another process edited `title`; an ordering
  or count over such a column could be wrongly proved unmoved. A column the
  change does not carry now counts as changed, in the relay as in-process.
- **On Postgres 18, `subscription-setup` no longer leaves a table unwritable**
  (B82). 18 refuses `UPDATE` and `DELETE` on a table whose replica identity
  holds a generated column its publications do not publish, and a FULL identity
  holds every column. The publication now publishes stored generated columns on
  18 (`publish_generated_columns = stored`, set on create and on an existing
  publication; older servers are left as they are), and
  `--replica-identity-full` skips, with the reason, a table with a virtual
  generated column or one another publication covers without publishing them.

- **`cosmo migrate` no longer calls a current artifact stale** (B84). With a
  `publication` configured, the post-migration `generate --check` derived the
  artifact without it and reported `cosmo.metadata.json is stale` on a file
  `cosmo generate --check` calls current. The check now reads the same
  publication `generate` records.

- **A partition could leave a relay HA set wedged** (B85). When a leader's stall
  timeout fired while its own poll was hanging on the unreachable database, the
  relay started a second poll loop. Once the database came back, the two loops
  raced for the slot and the loser demoted the winner: the process kept the slot
  with a stream it did not serve from, refused every app, and locked the other
  relays out until restarted. The poll loop now runs one poll at a time.

### Changed

- CI runs the e2e suite and the example on **Postgres 18** (was 16). The
  supported range is unchanged — 13 or newer — and the README now states it.
- **Every supported major is proven in CI** (B83): a second workflow runs the
  e2e suite on Postgres 13, 14, 15, 16 and 17 weekly, on every release tag, and
  on pushes that touch the catalog reads, the replication stream or the driver
  pin. Before it, CI proved one major of the six the README claims.

## v0.10.0 — 2026-09-23

What three lenses found, each aimed at an axis every earlier round held
constant. **Schema drift while the app runs**: nothing had ever changed a table
under a live client (B58–B63, and B79 in the driver). **The wrong-input sweep**:
about 330 deliberately wrong inputs through every CLI command and client
surface, judged by the message a user gets (B64–B72). **A large schema**: 200
tables, 2,500 columns and 300 foreign keys, measured at 50, 100 and 200
(B73–B77). Beside them, relay HA's second phase (priority, failback, three or
more relays), a schema check at connect (B78), and two type-layer fixes (B80,
B81).

The thread through most of it is that cosmo stopped guessing. Nearly everything
the sweep found _did something_, usually the wrong thing and silently: a typo'd
key ignored, a missing `where` read as every row, a value of the wrong kind
stored as `[object Object]`. Each of those now throws a `CosmoError` naming the
model, the key and the shape it expected, with a did-you-mean for a near miss.
That is the breaking change — code that ran before may throw now, and every such
throw is a query that was not doing what it said.

### Breaking: input cosmo used to guess at is refused

Every query verb, `createClient`, `$transaction`, `cosmo.json` and every CLI
command now reads its input once, at the edge, before anything compiles or
connects (`specs/query-compilation.md` "Intake").

- **`updateMany`, `deleteMany` and `restoreMany` require `where`** (B64).
  Omitting it compiled exactly like `where: {}` and rewrote the table.
  `where: {}` is still how to say every row.
- **A singular `update`, `delete`, `upsert` or `restore` writes one row or
  none** (B60). `UniqueWhere` is a promise about the database, and a dropped
  constraint breaks it without breaking the query:
  `update({ where: { email } })` over three rows sharing an address renamed all
  three and returned one. The write now goes through an in-statement
  `count(*) = 1` guard over the CTE it already builds — no extra round trip —
  and more than one match raises before anything is written, naming the model,
  the verb, the count and the selector. The same guard catches an untyped
  caller's non-unique `where`.
- **A query's keys are a closed set** (B67). `wher: { … }` was a full-table
  read; it is refused with a did-you-mean. The query must be a plain object
  (`findMany('x')` was a silent full read), the verb's required members present,
  and each member its container — `where` an object, `by` and `distinct` arrays
  — so ~40 shapes that died as raw `TypeError`s now say what is wrong.
- **A selection picks; it does not toggle** (B67). A `select` or `include` value
  is exactly `true` or an argument object: `select: { id: false }` — Prisma's
  spelling for "leave it out" — _selected_ the column, as did `5`, `'yes'` and
  `{}`. `select` beside `include` or `omit` is refused instead of one being
  dropped, and a relation argument is checked against what its kind takes
  (`limit: -1` on an embed was dropped).
- **Pagination is validated** (B65, B66). `page`, `pageSize`, `take`, `skip` and
  an include's `limit` must be integers in range (`page: 1.5` read offset 5;
  `page: 0` reached the driver as `2201X`). `take`/`skip` without a cursor,
  `pageSize` without `page`, and a cursor beside `page` are refused. A cursor's
  keys must be exactly the primary key — `cursor: { name }` anchored on an
  arbitrary row of that name — and `orderBy` must be present and non-empty.
- **Values are checked against the column's family** (B69). `in: 5`,
  `contains: null`, an object written to a text column, a scalar written to a
  list column, `orderBy: { posts: 'asc' }` on a relation, `_sum` of a text
  column, `_avg` of a boolean, and `having` or `orderBy` outside a `groupBy`'s
  `by` are refused by name instead of failing as a `TypeError` or a raw class-42
  error.
- **Update ops and relation ops are checked** (B68). A misspelled op
  (`incremnt`), an empty op object, or a second key beside `increment` compiled
  to `set col = col` and reported success; an op on `create` stored
  `[object Object]`; a `patch` path without its leading dot replaced the whole
  document. On relations, an unknown op (`createMany`, `connectOrCreate`) or an
  empty `{}` was dropped with the write reporting success, and a to-many
  `update` with no `where` rewrote every child. Prisma's spellings
  (`connect: { id }`, `create: [ … ]`, `disconnect: true`) are translated in the
  message (`docs/from-prisma.md`).
- **`createClient` checks its options and the artifact** (B70). Key sets are
  closed at every depth (`cache: true`, `subscribe: { throttle: -1 }` and
  `onQuery: 'x'` were accepted, and the live path ran a negative timer),
  `connection` and `metadata` are required, and the artifact is shape-checked:
  every member the client reads is there, every column a model names is
  declared, every `decode` is a family cosmo knows, and each table belongs to
  one model. It costs 1.57 ms at 200 tables, once per client.
- **`$transaction` checks its options before reserving a connection** (B72).
  `retry: false` retried three times; `readOnly: 'yes'` was not read-only;
  `$transaction(5)` and the options-first `$transaction(options, fn)` opened a
  manual transaction and never ran `fn`.
- **A publication name is lowercase letters, digits and underscores, 1–63
  characters** (B72), checked at `createClient`, in `cosmo.json` and on
  `--publication`. A mixed-case name like `MyPub` passed every check and then
  **streamed nothing**: the stream folds the unquoted name to `mypub`, so the
  driver reconnected in a loop while every subscription sat on its first result
  with no `error` event. `a,b` read as two publications.
- **`cosmo.json` and the CLI flags are closed sets** (B72). A misspelled config
  key is refused with a did-you-mean (`model` for `models` made `pull` print to
  stdout, write nothing and exit 0). Each command refuses the flags it does not
  read, a single-value flag given twice and a stray positional; the URL must be
  `postgres://` or `postgresql://`; `pull --schema` must name a schema the
  database has.
- **`generate` refuses an entry file the compiler rejects** (B71). It read no
  diagnostics, so an entry with a syntax error or an incompatible override
  produced an artifact and exit 0 — and the artifact took the override: dropping
  `PKey` emptied `primaryKey`, which disabled cursor pagination and every unique
  check. The first diagnostic is reported in tsc's own
  `file(line,col): error TSxxxx` form, after cosmo's extraction messages, which
  stay in front wherever they have something to say. `DeletedAt` now needs a
  nullable timestamp column and `Version` a NOT NULL integer one; `--metadata`
  and `--classes` refuse the entry file, the base file, each other and any path
  that is not a `.ts` module.
- **`groupBy`'s `orderBy` is typed to the `by` columns** (B80). The runtime
  refused an ungrouped column since B69; the type layer does now too.

### Fixed: four things far worse than their symptom

- **`$transaction`'s `isolationLevel` was an SQL injection on the manual form**
  (B72). That form sends `BEGIN` through `unsafe()` with no parameters, over the
  simple protocol, so an `isolationLevel` of
  `'serializable; drop table t; commit'` dropped the table (probed). The
  callback and batch forms went through the driver's `begin` and were not
  affected. The value must be `'read committed'`, `'repeatable read'` or
  `'serializable'` now.
- **`cosmo migrate --check` applied every pending file**, and `pull --dry-run`
  wrote, because a command ignored the flags it did not read (B72).
- **A failed `SET LOCAL` on the manual transaction form handed its connection
  back inside an aborted transaction**, so every later query on it answered
  `25P02` (B72). It rolls back first now.
- **`pull` never pulled a user schema named like `pgboss`** (B72): the
  introspection excluded `NOT LIKE 'pg_%'`, whose `_` is a wildcard.

### Schema drift under a running client

Nothing had ever changed a table under a live client. Six things went wrong when
something did:

- **A failing read on a cached model crashed the process** (B58). With
  `cache.reads` on, any statement error on a miss rejected the caller _and_ a
  second promise nobody observed — fatal by default on Node,
  `Uncaught (in
  promise)` on Deno. It was not drift-specific: a plain
  out-of-range value did it.
- **A dropped-and-recreated table left every subscription on it silently stale**
  (B59). Recreating a table removes it from a table-list publication; its
  subscriptions emitted their initial `data` and never refreshed, with nothing
  logged. A subscription on a table the stream has not seen since it started now
  re-checks that table's membership alongside its first read and fails loudly
  with the `cosmo subscription-setup` command to run. And `cosmo migrate`
  reconciles the publication after applying, when the project names one.
- **`int → bigint` silently turned numbers into strings** (B61). The `number`
  family had no decoder, so after the widening every read returned `"0"` while
  `_sum` still returned numbers. A safe-integer string is coerced now; anything
  else raises, naming the column and the `pull` + `generate` fix.
- **A dropped column was reported by its SQL alias** (B62): the first symptom of
  a stale artifact was `column t0.body does not exist`. A `42703` or `42P01`
  raised by a statement cosmo compiled is now a **`SchemaDriftError`** (a
  `DatabaseError`) carrying the model, the property the column resolves to, and
  the `cosmo pull` + `cosmo generate` hint. Raw SQL passes through unwrapped as
  before.
- **`$transaction` surfaced a type change's `0A000` raw** (B63). After
  `ALTER COLUMN … TYPE`, a prepared statement whose result type changed fails
  once per connection; outside a transaction the driver retries it, inside one
  it reached the caller. `$transaction` now retries it like a serialization
  failure.
- **…and the driver reported the wrong error when that retry failed** (B79, fork
  **v3.8.3**). It answered with the error that triggered the retry, so a retry
  that then hit a real `22001` said `0A000`. The retry's own error surfaces now,
  with the trigger as its `cause`.

### Asking first: `$verify()` and `verifySchema` (B78)

B62 makes drift legible when a query hits it. B78 answers the deployment
question before one does — what happens when an app starts against a database
its artifact does not match.

- **`client.$verify()`** runs the check on demand and rejects with a
  **`SchemaMismatchError`** whose `differences` lists every way the two
  disagree: a missing table, a missing column, a column whose type changed. It
  is what a boot sequence awaits and what a readiness probe calls.
- **`createClient({ verifySchema: true })`** runs the same check once, and every
  statement the client runs waits on it. Off by default.

It is one `pg_catalog` statement for the artifact's tables — not
`information_schema`, which omits materialized-view columns and every column the
role has no privilege on. It compares existence and type, not nullability: the
catalog reports a generated column nullable unless it is declared `NOT NULL`,
while the artifact records a generated `TsVector` as non-null, so every schema
with a full-text column would differ. An unreachable database opens the gate
rather than poisoning the client for life. `SchemaMismatchError` is a
`CosmoError`, not a `DatabaseError`: no statement failed. `specs/metadata.md`
"Schema verification", `docs/errors.md`.

### Large schemas

Measured on a generated hub-shaped schema from 50 to 800 tables. Two type-level
costs were quadratic and both are linear now; `deno task bench:types` holds five
instantiation ceilings in CI (`bench/types.ts`).

- **Relation targets resolve by table, not by scanning the registry** (B74).
  `pull` writes each base's table as a call signature —
  `(table: never): 'public.posts'` — which `keyof`, `Pick`, mapped types and
  `generate`'s extractor all ignore, and the type layer reads it through an
  index built once per registry. Including the hub of an 800-table schema went
  from **4.56M instantiations — 9 % under the 5M cap where TS2589 fires — to
  118K**, and the first query at 200 tables from 34K to 10.6K. A base without
  the brand (hand-written, or pulled before this release) still resolves by the
  old scan.
- **The `lang` closure skips an empty start** (B73). Every first query walked
  the whole schema's relations whether anything was translated or not: 346K →
  34K instantiations at 200 tables, free for every schema without a translation
  table.
- **The artifact's data is JSON** (B76). `cosmo.metadata.ts` was a 636 KB
  TypeScript module parsed on every process start — 128–180 ms on Deno cold,
  against 3.6 ms to `JSON.parse` the same value. `generate` now writes
  **`cosmo.metadata.json`** beside a four-statement `cosmo.metadata.ts` that
  imports it `with { type: 'json' }`, and user code imports the same module as
  before. The import is **8–10 ms on Deno**, the artifact's share of Node's
  drops from ~75 to ~5 ms, Bun's from 34 to 4–9 ms, and a consumer type-check
  saves 0.2–0.3 s. The JSON is written in `deno fmt`'s own layout, so formatting
  a project never makes `generate --check` fail, and `--check` names which of
  the module, the data or the classes differs.
- **The introspection cache is 28 % smaller** (B77). `cacheVersion: 2` writes
  `nullable`, `auto` and `generated` only when true, in the same fmt-stable
  layout: 804 → 577 KB at 200 tables. `generate` still reads a version-1 cache;
  an older CLI refuses version 2 with its re-run-`pull` message.

Measured and closed without a change: the `createClient<Models>({…})` call is
linear at ~720 instantiations per table, and `CustomConfig` is never evaluated
(B75).

### Relay HA: priority, failback, three or more relays

v0.5.0's failover pair becomes a set. `--ha-priority` / `relay.priority` (any
integer, default 0, higher wins) says which process should lead. A preferred
standby that has stood healthy for `--failback-after` / `relay.failbackAfterMs`
(default 30 s; `0` switches failback off) takes the slot from a lower-priority
leader through the existing step-down, and a standby defers to a better-placed
peer instead of racing it. Relays find each other through their
`application_name` on the database, matched on a fingerprint of the slot name,
so relays on different slots never read each other as peers. A leader offers the
slot to each peer once — two standbys that were up but could not acquire used to
be handed it in turn forever. `/healthz` and `/metrics` report the instance, its
priority and its peers, and count failbacks and deferrals. `specs/relay-ha.md`;
`docs/relay.md` "Running a set (failover)".

### Types

- **A discriminator can be added to a relation `pull` emitted** (B81).
  Single-table inheritance over a real foreign key — overriding a pulled
  `BelongsTo<UsersBase, …>` as
  `BelongsTo<Admin | Member, …, 'kind', { admin: Admin; member: Member }>` — was
  TS2430. The discriminator pair now rides in one bivariant method slot on the
  tag, so that override and the existing narrowing one both type-check; renaming
  the key is still rejected.
- `groupBy`'s `orderBy` is restricted to the `by` columns (B80, above).

### Read replicas on Deno

A replica lost under a read could fail the read instead of failing over.
Upstream Deno sometimes hands the driver a socket error as a bare
`{ code: 'EPIPE' }`, without the `syscall` Node stamps on it, and the failover
predicate only recognized the stamped form and the driver's `CONNECTION_*`
codes. A socket errno `code` now counts on its own (`specs/read-replicas.md`
"Failover"); no SQLSTATE class begins with `E`, so a server's answer still never
fails over. Found by the release's own CI run, twice.

### Upgrading

1. Check `tsconfig.json` on Node: the artifact module imports JSON with an
   import attribute, which `tsc` accepts under `module` `nodenext`, `node18`,
   `node20`, `esnext` with bundler resolution, or `preserve`; `es2022` and older
   refuse it (TS2823). Deno and Bun need nothing.
2. `cosmo generate` — writes `cosmo.metadata.json` beside `cosmo.metadata.ts`;
   commit both. It now also fails on an entry file that does not type-check,
   with the diagnostic to fix.
3. `cosmo pull` — optional, for the B74 speed-up and the version-2 cache. Each
   base gains a table brand; the models themselves do not change.
4. A publication name with an uppercase letter or anything but letters, digits
   and underscores must be renamed (it was not streaming) — then re-run
   `cosmo subscription-setup`.
5. Run your tests. Every new throw is a query or a config that was not doing
   what it said; the common ones are a bulk verb without `where`, a misspelled
   key, `select: { x: false }`, and a Prisma-shaped relation op. The message
   names the fix.
6. Optionally, `await client.$verify()` at boot, or
   `createClient({ verifySchema: true })`.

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
