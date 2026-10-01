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
B-number in the archive, or in this file (B224 at this writing).

Ordering within a section is by judged value, highest first. Assessment rounds
file their findings as one section each, newest first.

The ninth round (B195–B204) landed 2026-10-01, after the eighth (B186–B194), and
B205–B207 (test races found around v0.14.0) after both; all are archived in
`plans/history/backlog-landed.md`. The tenth round (B208–B224) is below, waiting
on the user's decisions.

## A schema over time, porting from Prisma, contention, one option across every verb (assessment 2026-10-01, tenth round)

B205–B207 emptied the list, so this round ran four lenses that no earlier round
had covered. The upgrade and schema-scale rounds had tested one change each;
none had followed one project through a dozen migrations with a build from
before each change still running. `docs/from-prisma.md` lists the compile errors
a Prisma habit meets; nobody had checked the things that compile and then behave
differently. Cancellation and load had been measured, but transactions competing
for the same rows had not. Last, nobody had checked one option against every
verb that takes it. One session, no agents. The probes live in the git-excluded
`probe/round10/` until these items land:

- `evo/` is a project carried through eleven migrations. Its `step.sh <slug>`
  snapshots `src/` to `old/`, then applies the migration, diffs the base and the
  entry, runs tsc and `generate`, and runs both builds against the new database.
  Database: `cosmo_probe_r10_evo`.
- `squash/` holds the pg_dump recipe (`cosmo_probe_r10_sq`).
- `prisma-orm/` is a Prisma 6.19 project: `schema.prisma`, its
  `migrate deploy`-ed SQL, `seed.mjs`, and `q.mjs`, the Prisma side of a
  35-query referee. `empty.mjs` covers empty updates.
- `prisma/` is the cosmo project over the same database
  (`cosmo_probe_r10_prisma`): `q.ts` is the cosmo side of the referee, and the
  contention, matrix and decode probes are beside it.

Each item carries its own repro.

**Decided 2026-10-01.** The user delegated every decision. Each item's `Decided`
line is the contract to build. Build order on one branch:

1. B208, B209 (fork release), B212, B211 — then cut **v0.14.1**: data loss, a
   silent one-connection pool, and two Prisma-schema correctness bugs, none of
   them breaking.
2. The rest in one pass toward **v0.15.0**: B210, B213, B214, B215, B221, B219,
   B216, B220, B218, B217, B222, B223, B224. B210, B213 and B218 change
   behaviour, so the changelog gets upgrading notes.

3. **A schema over time.** The `evo` project went through eleven changes: rename
   a column the entry overrides, add a second FK to the same table, widen
   int→bigint past 2³², rename a table, add an enum value, rename an enum value,
   flip nullability both ways, drop two tables, squash the history, add a column
   a `Custom` already names, and rename a column a `CustomSql` reads. Live
   queries stayed open across `ALTER TABLE`s on their own table. Filed **B211**,
   **B214**, **B215**, **B216**, **B219**, **B221**. What held:
   - An old build fails with `SchemaDriftError`, naming the column or table, on
     the first query that touches it.
   - `$verify` names a column type change.
   - An entry override that no longer fits is caught by tsc and `generate`. So
     is a `Custom` colliding with an `Auto` column.
   - `pull` names the relation it renamed, and keeping the old name with one
     line in the entry file works.
   - Live queries survived add, alter-type and drop column, and recovered after
     a column was renamed and then renamed back.
   - A dump's `set_config('search_path', '', false)` did not leak into the next
     file.
4. **Porting from Prisma.** A Prisma 6.19 schema was `migrate deploy`-ed and
   seeded through Prisma Client, then `cosmo pull`ed. The same 35 reads were run
   through both ORMs, with `TZ=UTC` and `TZ=America/New_York`, and the results
   diffed. Writes went through Prisma's implicit join tables. Filed **B211**,
   **B212**, **B217**, **B218**, **B220**, **B222**, **B223**. What held: every
   read matched Prisma.
   - Strings: `contains` with `%` and `_` in it, `iContains` on Unicode, and
     collation order.
   - Nulls: `not`/`notIn` over NULLs, `in: []` / `notIn: []`, and `every` on an
     empty relation.
   - Values: bigint, decimal, `@db.Date` and naive `timestamp(3)` under both
     zones.
   - Shapes: `_count` selects, `distinct` and `groupBy`.

   Also held:
   - `connect`/`set`/`disconnect` through `_CategoryToPost`.
   - `NotFoundError` where Prisma raises P2025.
   - The live matcher agrees with SQL on JSON `null`.
5. **Contention.** Covered: concurrent upserts on one new key, serializable
   transactions on a hot spot at N=5/20/40 under three retry policies, 20
   workers on the claim form, a caught error inside a callback, and the outer
   client used inside callbacks at pool size. Filed **B208**, **B209**,
   **B210**, **B213**, **B224**. What held:
   - The count-form claim re-checks its predicate and locks its pick (5 of 5
     with 20 claimants).
   - `update` re-checks its predicate under READ COMMITTED.
   - Upsert's insert race is retried outside a transaction (200 of 200) and
     raised as `ConcurrencyError` inside one (B122).
6. **One option across every verb.** `where` (relation, `_count` and `$ref`
   filters), `orderBy`, `select`/`include`/`_count`/`omit` on write returns,
   `signal`, `distinct`, pagination, empty `data`, `undefined` in 24 filter
   positions, `$transaction` batch members, and one row decoded through 11 read
   and write paths plus aggregates under `TZ=America/New_York`. Filed **B218**,
   **B224** and part of **B222**. What held:
   - The filter families are accepted uniformly.
   - Every write verb returns `select`/`include`/`_count`.
   - `undefined` is refused in every filter position, with its path.
   - The row decodes identically everywhere: findOne/findMany, include,
     belongsTo, stream, `$raw`, update/upsert returns, a mutation stream, a
     transaction, live, aggregates and groupBy.

### B208 — a streamed claim ignores `limit`, `orderBy` and `lock`, and writes rows its `where` no longer matches

- **What a user hits:** the documented way to see which rows a claim took
  (`specs/row-locking.md:114`, "streamed, to see which rows were taken"):
  `updateMany({ where, data, limit: 5, orderBy, lock: { skipLocked: true },
  stream: true, select: { id: true } })`.
  - One worker over 12 matching rows emitted and updated **12**.
  - `deleteMany({ where, limit: 5, stream: true })` **deleted all 12**.
  - 20 workers over 400 jobs (`claim.ts`) claimed **8,000** rows: every worker
    got every job.

  The spec says the opposite: "`stream: true` on the bulk verbs is unchanged:
  the same CTE feeds the row stream, so a streamed claim reports exactly the
  rows it took" (`specs/row-locking.md:169`). Without a claim, two concurrent
  streamed `updateMany`s still both write every row: each row's write re-checks
  only its primary key, not the `where` it was picked by. The count form
  re-checks.
- **Where:** `src/client/stream.ts:40` `matchedKeys` rebuilds the pick as a
  plain `findMany` of `where` ordered by the primary key. It drops `limit`,
  `orderBy` and `lock`, and takes no `FOR UPDATE`. `runOne` (`:138`) then
  compiles each row as a singular `update`/`delete` whose `where` is the key
  alone (`rowQuery`).
- **Candidate fix:** the pick is the claim's own `sel` CTE run on the stream's
  transaction connection
  (`… order by … limit $n for update [skip locked |
  nowait]`). It is then
  exactly the rows that are locked and written. Without a claim, the pick still
  takes `FOR UPDATE`, or each row's write carries the original `where` beside
  its key. A row that no longer matches is then skipped and not emitted, which
  is what the count form's predicate re-check gives. Pins:
  - `limit` respected for update and delete.
  - 20 concurrent streamed claimants take disjoint rows.
  - A concurrent writer flips a row out of `where` between pick and write.
- **Repro:** `probe/round10/prisma/src/claim.ts` (20 workers), `claim1.ts`
  (single worker; currently the `deleteMany` form).
- **Decided (2026-10-01):** Build the candidate fix. The stream's pick is the
  claim's own `sel` CTE
  (`order by … limit $n for update [skip locked | nowait]`) on the stream's
  transaction. Without a claim, the pick still takes `FOR UPDATE`, so later rows
  cannot drift out of `where` under it. A row whose write finds it gone is
  skipped and not emitted. Fix `specs/row-locking.md` and `specs/mutations.md`
  to describe what the stream actually does.

### B209 — `?max=20` on the connection URL builds a pool of one connection

- **What a user hits:** cosmo's docs never say how to size the pool, so a user
  reaches for the URL. `createClient({ connection: url + '?max=20' })` runs
  every statement on **one** connection. Ten `$transaction`s that each wait 50
  ms ran strictly one after another (`par.ts`: start 23, 82, 136, 189 ms…).
  Without the parameter they run in parallel. `PGMAX=20` in the environment does
  the same. Nothing is reported, and `$metrics().pool.max` says `"20"`.
  Contention numbers measured through such a pool are meaningless; this round's
  B210 first came out as "no conflicts at all".
- **Where:** the fork's `src/index.js:553`. `parseOptions` coerces the `ints`
  list from strings, and `max` is not on it. Then `:65`,
  `[...Array(options.max)]`, is `Array("20")`, one element. Upstream postgres.js
  has the same list.
- **Candidate fix:** add `max` to the fork's `ints`, with a fork test for the
  URL and env forms. cosmo's `connection` checks the URL's `max` parses as a
  positive integer, and `docs/deployment.md` says how to size the pool: URL
  `?max=`, or an instance. Consider rejecting any URL parameter the driver would
  silently pass to the server as a startup option (`?pool_size=` becomes a GUC
  and fails at connect, which is at least loud).
- **Repro:** `probe/round10/prisma/src/par.ts` (`Q='?max=20'`).
- **Decided (2026-10-01):** Fix it in the fork: add `max` to `ints`, with tests
  for the URL and `PGMAX` forms, and cut a fork release. cosmo refuses a URL
  `max` that is not a positive integer, naming it. `docs/deployment.md` gains
  "Sizing the pool" (URL `?max=`, or an instance). No allow-list of URL
  parameters: an unknown one already fails loudly at connect.

### B210 — `retry: true` loses most transactions under contention; the documented "no delay" is the cause

- **What a user hits:** serializable transactions on one hot spot (`count` the
  author's posts, 20 ms of work, `create` a post). Through a real N-connection
  pool (`contend.ts`), here is what three policies lose:

  | N  | `retry: true` (3, no delay) | `attempts: 10`, no delay | 10, jittered `20·2^a` ms |
  | -- | --------------------------- | ------------------------ | ------------------------ |
  | 5  | 2 of 5 fail                 | 0                        | 0                        |
  | 20 | **16 of 20 fail**           | 10 of 20                 | 0 (84 attempts)          |
  | 40 | **35 of 40 fail**           | 28 of 40                 | 0 (225 attempts, 3.3 s)  |

  `docs/transactions.md` "Retry" justifies the default: "no delay — by the time
  Postgres raises `40001`, the transaction this one lost to has already ended,
  so there is nothing to wait for." That holds for two transactions. With N, the
  losers restart together and collide again, every attempt.
- **Where:** `src/client/transaction.ts:299` onward (the defaults:
  `delay: () => 0`), `docs/transactions.md` "Retry", `specs/transactions.md`.
- **Candidate fix:** **decide** the default. Proposal: `retry: true` means 5
  attempts with full-jitter exponential backoff
  (`random() · min(cap, base ·
  2^attempt)`, base ~10 ms, cap ~1 s), with the
  docs' sentence replaced by the measurement. `delay` stays for explicit
  control. Pin with a contention test at N=20 asserting zero failures under the
  default. It must stay load-tolerant, by forcing the overlap with a barrier
  rather than relying on timing ([[load-sensitive-test-tools]]).
- **Repro:** `probe/round10/prisma/src/contend.ts` (`N=20 node src/contend.ts`).
- **Decided (2026-10-01):** `retry: true` becomes **5 attempts with full-jitter
  exponential backoff**, `delay(attempt) = random() · min(1000, 10 · 2^attempt)`
  ms. The object form's default `delay` is the same jitter, not `0`:
  `attempts: 10` with no delay lost half its transactions. An explicit `delay`
  overrides it, and `delay: () => 0` restores the old behaviour. Replace the
  docs' "nothing to wait for" paragraph with the measurement. This is a
  behaviour change, so give it an upgrading note.

### B211 — `pull` types an enum whose name needs quoting as `Opaque`: every Prisma enum loses its union

- **What a user hits:** Prisma names enum types like its models,
  `CREATE TYPE "Role" AS ENUM ('USER','ADMIN')`. `pull` emits
  `export type Role = 'USER' | 'ADMIN'` and then never uses it:
  - The column comes out as `role: Auto<Opaque<'"Role"'>>`, so it reads as
    `string`, and `where: { role: 'ADMN' }` compiles (`role.ts`).
  - The artifact's `enums` is `{}`, so nothing downstream knows the members.
    That includes B215's `$verify` and the live matcher.

  Any enum named with a capital letter, a space or a reserved word goes the same
  way.
- **Where:** `src/cli/pgtypes.ts:43` keys the registry by the bare `typname`
  (`Role`). `:228` looks it up by `format_type()`'s spelling (`"Role"`, quoted),
  and the lookup misses. Arrays (`"Role"[]`) and a schema-qualified
  `auth."Role"` go through the same path.
- **Candidate fix:** key the registry by the `format_type` spelling (quote with
  `quote_ident` semantics, or have introspection return `format_type(oid, null)`
  per type), and look up the element type for arrays. Pins: a mixed-case enum,
  an array of it, one in a non-public schema, and a reserved-word name
  (`"order"`) in the pull e2e fixture.
- **Repro:** `probe/round10/prisma` (`cosmo pull`, then `src/role.ts`).
- **Decided (2026-10-01):** Build the candidate fix: key the registry by
  `format_type`'s own spelling, qualified and bare, and resolve array element
  types through it. Pin mixed-case, array, non-public schema and reserved-word
  cases in the pull fixture.

### B212 — `UpdatedAt` on a naive `timestamp` column is shifted by the server's `TimeZone`

- **What a user hits:** every Prisma `DateTime @updatedAt` is
  `timestamp(3) without time zone`, holding the UTC wall clock. Under
  `ALTER DATABASE … SET timezone = 'America/New_York'`, cosmo's
  `update`/`updateMany` stamp read back **240 minutes in the past** (`upd.ts`).
  The create branch stamps the same way. B138 made the parameters cosmo sends
  zone-free, but the stamp is cosmo's own `now()`, which Postgres converts to
  `timestamp` in the session's zone. B107's contract (naive = UTC wall clock) is
  broken by cosmo's own write.
- **Where:** `src/client/mutate.ts:355` (insert) and `:371` (update):
  `sql\`now()\``for every`UpdatedAt`. The soft-delete stamp at`:1570`writes`now()`too, for a naive`DeletedAt`.
- **Candidate fix:** when the column's type is `timestamp without time zone`
  (the artifact's `pgType`), write `(now() at time zone 'UTC')`. For a `date`
  column, write `(now() at time zone 'UTC')::date`. Pins: the B138 CI step
  (`ALTER DATABASE … SET TimeZone`) extended to an `UpdatedAt`/`DeletedAt` naive
  column, round-tripped.
- **Repro:** `probe/round10/prisma/src/upd.ts` (sets and resets the database's
  zone around the run).
- **Decided (2026-10-01):** Write `(now() at time zone 'UTC')` for a naive
  `timestamp` column and `(now() at time zone 'UTC')::date` for `date`,
  everywhere cosmo stamps: `UpdatedAt` on insert and update, and the soft-delete
  `DeletedAt`. `timestamptz` keeps `now()`. Pin it in the B138 CI step's
  database with a non-UTC `TimeZone`.

### B213 — the outer client inside a `$transaction` callback deadlocks the pool forever at pool-size concurrency

- **What a user hits:** a request handler calls `client.user.count()` instead of
  `tx.user.count()` inside a callback. At low concurrency it works: it just runs
  outside the transaction. Once as many requests as the pool has connections are
  inside callbacks, every connection is held by a transaction, and each
  transaction waits for a connection. `starve.ts`:
  `{"max":10,"busy":10,"waiting":10}`, still waiting after 10 s, and forever,
  with no error. Prisma raises "Timed out fetching a new connection" after
  `maxWait` (2 s) in the same situation. The docs mention the mistake ("will
  simply wait for the connection the transaction is holding"), not the deadlock.
- **Where:** `src/client/transaction.ts` (the callback scope),
  `src/client/model-client.ts` (dispatch on the outer client).
- **Candidate fix:** **decide.**
  1. Detect it. While a callback runs, an `AsyncLocalStorage` (present on Node,
     Deno, Bun and workerd) marks its async context. A statement dispatched on
     the _outer_ client from inside it throws a `CosmoError` naming the model
     and verb ("use the callback's `tx`"), or warns once, if outer-client reads
     inside a callback must stay legal.
  2. An acquire timeout: a statement waiting for a pool connection longer than
     `connection.acquireTimeout` fails with a named error.

  Option 1 targets the bug, option 2 the symptom; both are possible.
- **Repro:** `probe/round10/prisma/src/starve.ts`.
- **Decided (2026-10-01):** **Detect it and throw.** While a callback runs, an
  `AsyncLocalStorage` (from `node:async_hooks`, which Node, Deno, Bun and
  workerd under `nodejs_compat` all provide) marks the context with the
  transaction. A statement dispatched on the _same client's_ outer scope inside
  that context throws `CosmoError`: "`client.user.count()` inside a
  `$transaction` callback runs outside the transaction and can deadlock the pool
  — use the callback's `tx`". This is always a bug: it cannot see the
  transaction's writes and it holds a second connection. Live queries, streams
  and the `$primary`/replica scopes are covered the same way. Where
  `AsyncLocalStorage` is unavailable, detection is skipped. No acquire timeout
  for now: it treats the symptom, and the detection removes the common cause.

### B214 — a `Custom` column silently shadows a real column a later migration adds

- **What a user hits:** the entry file declares `avatarUrl: Custom<string>`,
  computed by a resolver. Later a migration adds
  `users.avatar_url text NOT NULL`. The base gains `avatarUrl: string`, and
  `string & CustomTag` is assignable to it. So tsc passes, `generate` passes and
  `$verify` passes. Then:
  - Reads return the resolver's value, and the stored column is unreachable.
  - Every `create` fails with
    `NotNullViolationError: user.avatar_url must not
    be null` on a column
    cosmo refuses to let you write ("is a Custom column — it cannot be
    written").

  With a default on the column instead, the `Auto` tag makes tsc catch it.
  Without one, nothing does.
- **Where:** `src/cli/extract.ts` (Custom/CustomSql classification), which has
  the introspection cache open.
- **Candidate fix:** `generate` refuses a `Custom`/`CustomSql` property whose
  database name matches a real column of the model's table: "user.avatarUrl is
  declared Custom, but public.users has a column avatar_url (added since?) —
  drop the Custom declaration and its resolver, or rename the custom column".
  `pull` could warn about the same collision when it sees it.
- **Repro:** `probe/round10/evo` migrations `custom_collide` and
  `custom_shadow`; `src/shadow.ts`.
- **Decided (2026-10-01):** `generate` refuses it, naming the column and both
  ways out (drop the declaration and its resolver, or rename the custom column).
  `pull` prints the same line when it emits the colliding column.

### B215 — `$verify` passes over enum and nullability drift, so an old build's types lie or every query on a renamed label fails as bad data

- **What a user hits:** a build from before a migration, still running during a
  deploy. `$verify` checks relations, columns and types, but not:
  - **Enum members.** `ALTER TYPE … RENAME VALUE 'published' TO 'live'`, and
    every old-build query naming `'published'` fails with `DataError 22P02`
    "invalid data". It is not a `SchemaDriftError`, and `$verify` says all is
    well. `ADD VALUE 'archived'`, and the old build silently returns
    `'archived'` from a column typed `'draft' | 'published'`. Exhaustive
    switches fall through.
  - **Nullability loosened.** `ALTER COLUMN title DROP NOT NULL`, and the old
    build reads `title: null` from a field typed `string`.

  The artifact has both: `enums[...].members`, and `columns[...].nullable`.
- **Where:** `src/client/verify.ts` (the catalog query and the comparisons),
  `src/client/errors.ts` (the `22P02` mapping).
- **Candidate fix:**
  - `$verify` gains `kind: 'enum'`: a member the artifact names that the
    database lacks, and a member the database has that the artifact lacks. Order
    differences only matter for range filters; decide whether to report them.
  - It gains `kind: 'nullability'`, in the dangerous direction only (the
    database allows NULL, the artifact says not).
  - A `22P02` "invalid input value for enum" on a column whose artifact enum
    lacks a label the database has could carry the drift hint.

  B211 must land first for Prisma-shaped schemas.
- **Repro:** `probe/round10/evo` steps `enum_add`, `enum_rename`, `nullability`;
  `old/enum2.ts`, `old/null.ts`.
- **Decided (2026-10-01):** Add `kind: 'enum'` (a member missing on either side;
  order differences are not reported) and `kind: 'nullability'` (only when the
  database allows NULL and the artifact does not). A `22P02` "invalid input
  value for enum" whose label is in the artifact's members but not the
  database's becomes a `SchemaDriftError`. Build after B211.

### B216 — the documented adopt-or-squash recipe produces a file `migrate` refuses, and squashing has no workflow

- **What a user hits:**
  - `docs/migrations.md` "Adopting migrations" says
    `pg_dump --schema-only --no-owner … > migrations/…_initial_schema.sql`.
    Every pg_dump since the August 2025 minors (13.22, 14.19, 15.14, 16.10,
    17.6, and 18) writes `\restrict <key>` / `\unrestrict <key>`. `migrate`
    refuses it: "psql meta-commands are not SQL (line 5)".
  - Squashing an existing project the same way dumps `cosmo_migrations` itself,
    so a fresh database fails with
    `relation "cosmo_migrations"
    already exists`.
  - On a database that ran the old files, the squash file is `out-of-order`, and
    the message suggests `--allow-out-of-order`. That would apply the whole
    schema over itself; in a transaction it fails, but it is the wrong advice.
  - The working remedy, `migrate baseline --force` on every existing
    environment, is documented only for a hand-patched database.
  - Afterwards every run prints one `missing` warning per squashed file,
    forever, with no way to retire them.
- **Where:** `src/cli/migrate/split.ts:157`, `src/cli/migrate/mod.ts:373` (the
  out-of-order hint), `docs/migrations.md` ("Adopting", the `missing` row).
- **Candidate fix:**
  - The splitter drops pg_dump's `\restrict`/`\unrestrict` lines; they are
    psql-only, with no SQL effect. Any other meta-command stays an error.
  - The recipe adds `--exclude-table=cosmo_migrations`.
  - **Decide** a squash workflow. One option is a
    `-- cosmo: squashes <first>..<last>` directive: a database whose ledger
    holds every squashed file records the squash as applied and retires those
    rows, and a fresh database applies it. The other is a documented "Squashing
    history" section built on `baseline --force`, plus `migrate forget <name…>`
    for the warnings.
  - The out-of-order hint mentions `baseline --force` when every ledger row is
    also `missing`.
- **Repro:** `probe/round10/squash/` (`dump18.sql` is the raw pg_dump 18
  output); `probe/round10/evo` (its squashed `migrations/` and the original
  files in `migrations-before-squash/`).
- **Decided (2026-10-01):** Three parts.
  - The splitter drops pg_dump's `\restrict`/`\unrestrict` lines, and any other
    meta-command stays an error.
  - The adoption recipe adds `--exclude-table=cosmo_migrations`.
  - **Squashing is a directive:**
    `-- cosmo: squashes <first-name> .. <last-name>` in the squash file's
    leading comments. A ledger holding every file in the range records the
    squash as applied (no SQL runs) and deletes those rows in the same
    transaction, so the `missing` warnings go. A ledger holding none of them
    applies the file. A ledger holding only some of them is an error naming the
    ones missing (deploy the files up to the squash first).

  A squash file is never `out-of-order`. The out-of-order hint points at the
  directive when every applied row is also `missing`. `docs/migrations.md` gains
  "Squashing history". No `migrate forget`.

### B217 — no safe case-insensitive equality: Prisma's `equals` + `mode: 'insensitive'` has no port

- **What a user hits:** login by email, a unique-ish name lookup:
  `where: { email: { equals: input, mode: 'insensitive' } }`. In cosmo:
  - `iContains` is a substring match.
  - `iLike: input` is a pattern, and `docs/querying.md` says never to give it
    request text: an input of `%` matches every row.

  So the only safe port is a hand-written `$sql`. The string family has
  `iContains`/`iStartsWith`/`iEndsWith` but no `iEq`. `docs/from-prisma.md`'s
  operator table maps `contains + insensitive` and stops there.
- **Where:** `src/types/operators.ts` (StringOperators), `src/client/where.ts`,
  `src/client/matcher.ts` (live), `docs/querying.md`, `docs/from-prisma.md`.
- **Candidate fix:** `iEq` (and `iIn`?), compiled as `col ILIKE $1` with the
  value escaped exactly as `iContains` escapes it, so the same collation and
  case folding apply, Unicode included. The matcher mirrors `iContains`'s
  folding. Decide whether `neq`'s counterpart (`iNeq`) is worth having. Pins:
  SQL, matcher parity, and `'%'` as input.
- **Repro:** `probe/round10/prisma/src/q.ts` (`insensitiveEquals` uses `iLike`,
  which is only safe there because the literal has no wildcard).
- **Decided (2026-10-01):** Add **`iEq`** only, compiled `col ILIKE $1` with the
  value escaped as `iContains` escapes it, and mirror it in the matcher. Skip
  `iNeq` (`NOT: { col: { iEq } }` says it) and `iIn` until someone asks. Add a
  row to the from-prisma table.

### B218 — an empty update writes: `data: {}` and find-or-create `upsert({ update: {} })` bump `updatedAt` and `version`

- **What a user hits:** `upsert({ where, create, update: {} })` is the common
  find-or-create idiom. In Prisma it, and `update({ data: {} })`, are pure
  reads: `empty.mjs` logs only SELECTs, and `updatedAt` is unchanged. In cosmo
  both run an UPDATE setting `updatedAt = now()` and `version + 1`.
  `updateMany({ data: {} })` reports 1 row "updated". A find-or-create on every
  login therefore rewrites the row:
  - It takes a row lock.
  - It refreshes every live query reading it.
  - It makes a concurrent `ifVersion` edit fail with `VersionConflictError`,
    though nothing changed.

  `specs/timestamps-versions.md` decided that "every update-kind mutation bumps
  both", without considering an empty payload.
- **Where:** `src/client/mutate.ts` (`mutateRows`: stamps are added before the
  caller's assignments, so the SET list is never empty),
  `specs/timestamps-versions.md` "Mutations".
- **Candidate fix:** **decide**. Proposal: a payload that sets no column (after
  translations and nested writes are accounted for) stamps nothing and writes
  nothing. The root is read, so the row comes back, `NotFoundError` still fires,
  and an upsert's empty update branch is a lookup. Nested writes under an empty
  root payload still run. Pins: no UPDATE in the statement log,
  `updatedAt`/`version` unchanged, and no live refresh.
- **Repro:** `probe/round10/prisma/src/empty.ts`, the `K_*` cases in
  `matrix.ts`; the Prisma side is `probe/round10/prisma-orm/empty.mjs`.
- **Decided (2026-10-01):** **An empty payload is a read.** `update`/`upsert`
  (update branch) with a payload that sets no column and has no nested write
  stamps nothing, writes nothing and refreshes no live query. It returns the
  row, and `NotFoundError` still fires. `updateMany` with empty `data` returns
  the matched count without writing. A payload with nested writes but no root
  columns also leaves the root unstamped. A translations-only update still
  stamps, per the existing decision: the translated model changed. `ifVersion`
  on an empty payload checks the version without bumping it. Update
  `specs/timestamps-versions.md`. This is a behaviour change, so give it an
  upgrading note.

### B219 — after a migration drops or renames, `generate`'s errors say to re-run the `pull` that just ran

- **What a user hits:** the migrate hand-off has just pulled. Then:
  - A renamed column that the entry overrides (`body` → `content`) still
    compiles: the override becomes a new property. `generate` then says
    `post.body is not in the introspection cache — re-run cosmo pull, or
    declare it Custom/CustomSql`.
  - A dropped table gives
    `Models entry 'postTag' does not extend a pulled
    base interface — re-run cosmo pull or fix the entry file`.
  - A renamed table gives a scaffold for the new name beside the old entry, and
    the same message.

  Re-running pull changes nothing. In each case `pull` knew from the previous
  cache what had gone. Separately, adding a second FK from `posts` to `users`
  renamed `User.Posts` to `User.PostsViaUser`. `pull` said "rename it", but
  keeping the old name takes one line in the entry file
  (`Posts: HasMany<PostsBase, 'User'>`), which works and is not mentioned.
- **Where:** `src/cli/extract.ts:459` and `:954` (the messages),
  `src/cli/pull.ts` (has the previous cache), `src/cli/relations.ts` (the rename
  report).
- **Candidate fix:**
  - `pull` compares against the previous cache and prints what is gone:
    "public.post_tags is gone since the last pull (dropped or renamed); the
    entry's PostTag/postTag now dangle", "posts.body is gone; posts.content is
    new (renamed?)".
  - `generate`'s two messages say what the cache shows. "The database has no
    column for post.body; public.posts has content, which the entry does not
    declare (renamed?) — rename the override or remove it". "The entry's PostTag
    extends PostTagsBase, which pull no longer emits: public.post_tags is not in
    the database".
  - The relation-rename line adds the keep-the-old-name line.
- **Repro:** `probe/round10/evo` steps `rename_body`, `second_fk`,
  `rename_comments`, `drop_tags`.
- **Decided (2026-10-01):** Build the candidate fix. `pull` diffs against the
  previous cache and prints tables and columns gone, naming the entry members
  that dangle and a likely rename (one gone plus one new on the same table, with
  the same type). `generate`'s two messages say what the cache shows instead of
  "re-run pull". The relation-rename line adds the one-line way to keep the old
  name.

### B220 — other tools' migration ledgers become models, and `generate` warns about them on every run

- **What a user hits:** `cosmo pull` on a Prisma-managed database scaffolds
  `PrismaMigration` from `_prisma_migrations` into `Models`. Unregister it, and
  every `generate` prints "public._prisma_migrations is pulled but not
  registered in Models; to use it, add …", forever. `pull` skips cosmo's own
  ledger by name and has no way to skip another tool's (`--schema` is
  schema-level only). Knex (`knex_migrations`, `knex_migrations_lock`), TypeORM
  (`migrations`), Sequelize (`SequelizeMeta`), Rails (`schema_migrations`,
  `ar_internal_metadata`), Django (`django_migrations`) and Flyway
  (`flyway_schema_history`) all sit in `public`, so anyone moving off one of
  them hits this.
- **Where:** `src/cli/introspect.ts` (the ledger skip), `src/cli/config.ts`,
  `src/cli/generate.ts` (the B162 warning).
- **Candidate fix:** **decide**:
  1. A `pull.exclude` config key (table names or `schema.table` globs), whose
     tables are neither pulled nor warned about.
  2. Also skip a short list of well-known ledgers by default, with a one-line
     note on stderr naming what was skipped.

  Option 1 is enough on its own; option 2 saves every Prisma porter a step.
- **Repro:** `probe/round10/prisma` (`cosmo pull`, `cosmo generate`).
- **Decided (2026-10-01):** Both. Add a **`pull.exclude`** config key (table
  names or `schema.table`, `*` globs; neither pulled nor warned about). Also
  skip a built-in list of well-known ledgers by default: `_prisma_migrations`,
  `knex_migrations`, `knex_migrations_lock`, `SequelizeMeta`,
  `schema_migrations`, `ar_internal_metadata`, `django_migrations`,
  `flyway_schema_history`, `goose_db_version`, plus the `drizzle` schema's
  `__drizzle_migrations`. `pull` names on stderr what it skipped. TypeORM's
  generic `migrations` is not on the list (too common a real table name);
  `pull.exclude` covers it.

### B221 — `migrate` drops a renamed table from the publication, then tells nobody to put it back

- **What a user hits:** a migration runs
  `ALTER TABLE comments RENAME TO
  post_comments`. Postgres keeps the table in
  the publication; the rename follows the oid. `migrate` then reconciles the
  publication against the _pre-migration_ artifact:
  - "public.comments: skipped — not in the database".
  - "public.post_comments → dropped (no model covers it)".

  After the user repoints the entry and runs `generate`, which is the loop
  `docs/migrations.md` teaches, the table is out of the publication. A new live
  query fails loudly with the right command, but nothing in the loop says to run
  `subscription-setup` again. Left alone, Postgres would have kept the table
  published. A dropped-and-recreated table is the case the reconcile exists for,
  and it is handled; a renamed one is made worse.
- **Where:** `src/cli/migrate/mod.ts:237` (the reconcile) and
  `src/cli/subscription.ts:281` (the drop).
- **Candidate fix:** `migrate`'s reconcile only adds (repairs). Dropping a table
  no model covers is `subscription-setup`'s job, run against an artifact that is
  current. Alternatively, keep the drop but defer it when `generate --check`
  reports the artifact stale, and print "re-run `cosmo subscription-setup` after
  `cosmo generate`".
- **Repro:** `probe/round10/evo` step `rename_comments`; `src/live.ts`.
- **Decided (2026-10-01):** **`migrate`'s reconcile only adds.** It never drops
  a table from the publication; dropping is `subscription-setup`'s job, against
  a current artifact. When it skips a table missing from the database, it prints
  "run `cosmo subscription-setup` after `cosmo generate`". Update
  `docs/migrations.md` and `specs/migrations.md`.

### B222 — `docs/from-prisma.md` covers Prisma's query reflexes, not a Prisma-made database

- **What a user hits:** everything a team meets when they point `cosmo pull` at
  the database Prisma built, none of it in the guide:
  - `@updatedAt` has no database default: elect `UpdatedAt<Date>`, or every
    create demands the column.
  - `@default(cuid())` / `uuid()` ids are client-side: supply the id, or add
    `DEFAULT gen_random_uuid()` in a migration.
  - Implicit many-to-many tables `_AToB` with columns `A`/`B`: what the pulled
    `CategoriesViaCategoryToPost` / `a` / `b` mean, and for a self-relation
    (`_UserFollows`) which of `UsersViaUserFollowsUser` / `…UserRef` is
    "following" (here, the former).
  - `_prisma_migrations` (B220).
  - Naive `timestamp(3)` columns read as UTC wall clock, which matches Prisma
    (B107), but see B212.
  - JSON `null` vs SQL `NULL`: Prisma filters with `DbNull` / `JsonNull` /
    `AnyNull`. cosmo's `isNull` is `DbNull` only, a JSON `null` row reads back
    as `null` but is not matched, and the type demands a meaningless `as`
    (`{ as: 'object', isNull: true }`).
  - Prisma's interactive transactions time out (5 s `timeout`, 2 s `maxWait`),
    and cosmo's have no limit unless `signal`/`statementTimeout` is given
    (B213).
  - `$executeRaw` inside a batch `$transaction` is not batchable in cosmo
    (`$execute` is refused at compile and runtime).
  - Decimals are strings, so `a.price + b.price` concatenates and compiles.
  - `equals` + `mode: 'insensitive'` (B217).
- **Where:** `docs/from-prisma.md`; `src/types/operators.ts:424`
  (`JsonOperators` requires `as`).
- **Candidate fix:**
  - A "Pulling a Prisma database" section with the list above, checked against
    `probe/round10/prisma-orm`'s schema shape: a Prisma-shaped fixture in
    `docs/check.ts`, or prose with `docs-check: skip`.
  - `as` becomes optional when the only key is `isNull`.
  - **Decide** whether to offer a JSON-null test (`{ isJsonNull: true }`, or
    `isNull: 'json' | 'sql' | 'any'`), and whether `$execute` joins a batch
    (postgres.js's pending query is lazy too, so it could).
- **Repro:** `probe/round10/prisma` (`q.ts`, `jn.ts`, `batch.ts`) against
  `probe/round10/prisma-orm`.
- **Decided (2026-10-01):** Write the "Pulling a Prisma database" section. Make
  `as` optional when `isNull` is the only key. Add **`isJsonNull: boolean`** on
  `Json` columns (`col = 'null'::jsonb`; `isNull` keeps meaning SQL NULL),
  mirrored in the matcher, which already sees the difference. **`$execute` joins
  a batch**: the pending query is lazy, and it runs in order on the
  transaction's connection, with the type layer accepting it.

### B223 — Prisma's `take` without `cursor` is reported against the query's first key, not `take`

- **What a user hits:** `findMany({ where: { published: true }, take: 10 })`
  fails with "Types of property 'where' are incompatible. Type '{ published:
  true; }' is not assignable to type 'undefined'". With `select` first, it
  blames `select`; with `include`, `include`. The user rewrites a correct
  `where` before finding `take`. Inside an include, `{ take: 3 }` gives "number
  is not assignable to undefined" with no hint. `mode: 'insensitive'` in the
  same position gets the good branded message ("unknown query key: mode"), so
  the machinery exists.
- **Where:** `src/types/query.ts` (the `FindManyQuery` arms: cursor mode vs
  offset mode, where offset mode types `take` as `undefined`), `:507` (the
  branding), `src/types/inputs.ts` (the include arm).
- **Candidate fix:** in offset mode, type `take`/`skip` as a branded never
  (`'take needs cursor — offset pages are page/pageSize'`) instead of
  `undefined`, so the arm still matches and the error lands on `take`. Pin the
  error text in `tests/type-tests.ts` the way round 6 pinned others. Measure
  `bench:types`.
- **Repro:** `probe/round10/prisma/src/take.ts`.
- **Decided (2026-10-01):** Build the candidate fix, as branded `never` keys on
  `take`/`skip` in offset mode and in include arms. Gate on `bench:types`; if
  instantiations rise past the ceiling, stop and rethink.

### B224 — after a caught error inside a callback, the next statement throws a raw `PostgresError` `25P02`, and a filter error names the wrong model

- **What a user hits:**
  - `try { await tx.category.create(...) } catch {}`, then
    `await
    tx.category.count()` (`aborted.ts`). `count` rejects with the
    driver's own `PostgresError` `25P02` "current transaction is aborted". It is
    not a cosmo class, and it neither names the statement that aborted the
    transaction nor mentions `$savepoint`. The callback's caller does get the
    first error (good), but code that inspects errors inside the body, which is
    where the catch was, gets an unmapped one.
  - Separately (`undef.ts`), an `undefined` deep in a filter is reported with
    the _nested_ model's name in front of a _root_-relative path:
    `cosmo: user: \`where.Author.email\` is
    undefined`on a **post** query,
    and`post:
    \`include.PostsViaAuthor.where.published\`` on a **user** query. It reads as
    a model that has no such relation.
- **Where:** `src/client/errors.ts` (the SQLSTATE map has no `25P02`),
  `src/client/transaction.ts` (it knows the first failure),
  `src/client/context.ts:914` (the undefined message takes the scope's model).
- **Candidate fix:** map `25P02` to a `CosmoError` subclass, or a
  `TransactionAbortedError` carrying the first failure as `cause`: "this
  transaction was aborted by an earlier statement (category.create:
  UniqueViolationError) — catch inside a `$savepoint` to continue". The
  undefined message uses the root model, or names both ("post:
  `where.Author.email` (on user)").
- **Repro:** `probe/round10/prisma/src/aborted.ts`, `undef.ts`.
- **Decided (2026-10-01):** Map `25P02` to a new **`TransactionAbortedError`**
  (a `CosmoError`) whose `cause` is the statement error that aborted the
  transaction, which the transaction scope records. The message names that
  statement and says to catch inside a `$savepoint` to continue. The
  undefined-filter message names the root model, and adds the nested one when
  they differ ("post: `where.Author.email` (on user) is undefined").
