# Errors — typed failures from the database

## Overview

Every failure cosmo raises on purpose is a `CosmoError`; everything the driver
raises has passed through untouched (`unique.md`, `client-lifecycle.md`). That
left the most common runtime failures of an application — a duplicate email, a
foreign key to a row that is gone, a serialization failure under `serializable`
— as bare `PostgresError`s whose only handle is the SQLSTATE string and whose
`detail` names database columns, not model properties. Code that wants to turn
"duplicate email" into a form error has to know the constraint's name.

This spec adds a small hierarchy of error classes for the failures an
application is expected to handle, each carrying the model-level facts cosmo can
recover from the driver's error and the metadata artifact, with the driver's
error kept as `cause`. Everything else keeps passing through: syntax errors,
privilege errors, and anything raised through `$execute` are not cosmo's to
reword. Connection loss passed through too until B298 (2026-10-06): it is a
`ConnectionError` now, for the call site its stack carries.

## Goals

- `catch (e) { if (e instanceof UniqueViolationError) … e.props }` works for
  every cosmo query and mutation, inside and outside transactions.
- The mapped classes carry **model vocabulary**: model key and property names
  next to the raw table, columns and constraint name.
- Every mapped error keeps the driver's `PostgresError` as `cause` and exposes
  the SQLSTATE as `code`, so nothing that worked on the raw error stops working.
- One base per layer: `CosmoError` (all of cosmo), `DatabaseError` (anything
  mapped from a SQLSTATE), then the specific classes — an application can catch
  at the granularity it wants.
- `NotFoundError` replaces the anonymous `CosmoError` a singular mutation throws
  when it matches no row, and the one a `connect` throws for a missing target.

## Non-goals

- **No wrapping of unknown SQLSTATEs.** A `PostgresError` whose class is not
  listed below passes through exactly as before. Wrapping everything would turn
  the driver's own error surface (which has documentation and codes) into
  cosmo's, for no gain. **Two exceptions, added for schema drift**: `42703`
  (undefined column) and `42P01` (undefined table). Every identifier in a
  statement cosmo compiled comes from the metadata artifact, so those two codes
  do not mean "the caller wrote a bad query" — they mean the artifact and the
  database disagree, which is a cosmo-level fact cosmo can name (and, alone
  among the pass-through codes, one whose fix is a cosmo command). A message in
  a shape the mapping does not recognize still passes through. **A third, added
  for materialized views** (B118): `55000` whose message is
  `materialized view "…" has not been populated`. The fix is the model's own
  `$refresh()`, which the message names. **And a fourth** (B250): `55000` whose
  message is
  `cannot update table "…" because it does not have a replica
  identity and publishes updates`
  (or `delete from` / `deletes`) becomes a plain `DatabaseError` naming the
  table, the fix (a primary key or `REPLICA IDENTITY FULL`) and the usual cause,
  an inheritance child published with its parent. Every other `55000` passes
  through.
- **No mapping of `$execute` errors.** Raw SQL is the driver's tagged template
  itself (`transactions.md`); cosmo never sees its statements or its errors.
- **No retry here.** `ConcurrencyError.retryable` says a retry is sound;
  performing it is `transactions.md`'s `retry` knob, which catches exactly this
  class by default.
- **No parsing of values.** The driver's `detail` carries the offending values
  (`Key (email)=(a@b) …`); cosmo does not extract them — they are user data,
  already in the `cause`.
- **No error codes of cosmo's own** (Prisma's `P2002` style). The classes are
  the codes; `code` stays the SQLSTATE.

## Approach

### The classes

All in `src/client/errors.ts`, exported from `cosmo`:

```
CosmoError                       every deliberate cosmo failure (unchanged)
├── NotFoundError                a singular mutation or `connect` matched no row
│     model, verb
├── VersionConflictError         `ifVersion` given, the row exists, its version differs
│     model, verb, expected      (timestamps-versions.md; not retryable blindly)
├── SchemaMismatchError          `$verify()` / `verifySchema` read the catalog and it
│     differences                disagrees with the artifact (metadata.md)
├── QueryTimeoutError            a statement outlived the client's `queryTimeout`
│     timeoutMs                  and was cancelled (cancellation.md, B196)
├── BytesChangedError            a `LazyBytes` handle's chunk found its row changed
│     model, prop                since the read (lazy-bytes.md, B403)
└── DatabaseError                a PostgresError cosmo mapped
      code, model?, verb?, schema?, table?, constraint?, cause
      ├── UniqueViolationError   23505   columns, props, group?, primaryKey
      ├── ForeignKeyError        23503 | 23001   columns, props, relation?, kind
      ├── NotNullViolationError  23502   column?, prop?
      ├── CheckViolationError    23514
      ├── ExclusionViolationError 23P01
      ├── ConcurrencyError       40001 | 40P01   retryable: true
      ├── QueryCancelledError    57014   the server stopped the statement
      ├── LockTimeoutError       55P03   a lock wait gave up
      ├── ReadOnlyError          25006   the server refused a write (B150)
      ├── TransactionAbortedError 25P02  an earlier statement aborted the transaction (B224)
      ├── ConnectionError        errno | driver code | 08xxx | 57P01–3 | a FATAL refusal   the connection failed (B298, B414)
      ├── SchemaDriftError       42703 | 42P01 | 22P02 (enum) | 42883 / 42804 (a changed type; a read's own, B396)  prop?, column?, relation?
      ├── ViewNotPopulatedError  55000   a materialized view never refreshed (B118)
      └── DataError              22xxx (data exception class) | 42601 / 42622 with no position
```

Field rules:

- `code` is the SQLSTATE verbatim. `schema`/`table`/`constraint` are the
  driver's `schema_name`/`table_name`/`constraint_name`, `undefined` when the
  server did not send them.
- `model` is the model key whose table (or i18n shadow table) the error names;
  `undefined` when the table is not in the metadata (a table outside the
  models). When the server names no table at all — a domain's `CHECK`, a
  trigger's `RAISE … USING ERRCODE`, a value it rejected (`DataError`) — it is
  the model of the statement that failed, and the message names that statement
  (`check constraint "posint_check" violated on account.update`; B372).
- `verb` is the model-client verb of the statement that failed (`create`,
  `findMany`, …), on every mapped error a statement raised (B372).
- A `DataError` for a value too long, out of range or of the wrong bit length
  (`22001`, `22003`, `22026`) names the column when exactly one column of the
  write's payload has the type the server's message names:
  `cosmo: account.update: invalid data for account.name (character varying(5)) — value too long for type character varying(5) (SQLSTATE 22001)`.
- `columns` are database column names, `props` the model property names they
  resolve to on `model` (in the same order; a column with no property — a shadow
  table's `lang`, say — is dropped from `props`, never from `columns`).
- `UniqueViolationError.group` is the key of the model's `uniques` group whose
  property set equals `props`; `primaryKey` is true when `props` is the model's
  primary key. Both may be absent (a unique index the models never declared).
  Group, primary-key and relation matching require **every** column to have
  resolved to a property — a constraint spanning an undeclared column names
  nothing narrower than its columns.
- `ForeignKeyError.kind` is `'missing'` when a write referenced a parent row
  that does not exist, `'referenced'` when a delete or key update left child
  rows behind. `23001` (an `ON DELETE` / `ON UPDATE RESTRICT` key, what Prisma
  emits for every required relation) is always `'referenced'` (B367). In both
  cases the server names the **child** table (the one carrying the constraint),
  so `model` is the child's. For `'missing'` the detail's columns are the
  child's FK columns: `props` resolves them and `relation` is the child's
  `belongsTo` over exactly those properties. For `'referenced'` the detail's
  columns are the **parent's** key columns: `columns` carries them, `props` is
  empty (they are not the child's properties), and `relation` is the child's one
  `belongsTo` whose target owns exactly those columns — undefined when none or
  several do.
- `NotNullViolationError.column`/`prop` come from `column_name` — the one
  constraint error where the server names the column directly.
- `ConcurrencyError.code` is `'40001'` (serialization failure) or `'40P01'`
  (deadlock detected); `retryable` is always `true`.
- `QueryCancelledError` (`57014`) is the server having stopped a statement:
  `statementTimeout` expiring (`transactions.md`), a session or role
  `statement_timeout`, another session's `pg_cancel_backend`, or a standby's
  recovery conflict. The server's own message says which, and rides in the cosmo
  message as well as in `cause`. A cancel **cosmo itself** performed for an
  `AbortSignal` never surfaces as this class — the caller gets the signal's
  reason instead (`cancellation.md`).
- `LockTimeoutError` (`55P03`) is a lock wait that gave up: `lockTimeout`
  expiring, or a session `lock_timeout`. Not marked `retryable` — the lock may
  or may not still be held — but it is the obvious second member of a retry
  predicate, and `transactions.md` shows that.
- `ReadOnlyError` (`25006`) is the server refusing a write because it is
  read-only: a standby (a demoted primary, or a replica a write reached), or
  `default_transaction_read_only`. The server's own message said
  `cannot execute SELECT in a read-only transaction` for a `create`, because
  writes compile to a CTE chain under a `SELECT`; the cosmo message says what
  was refused, and the server's rides in `cause` (B150).
- `TransactionAbortedError` (`25P02`) is a statement inside a transaction that
  an earlier, failed statement already aborted — typically one whose error the
  body caught and went on. Its `cause` is the error that aborted the
  transaction: the scope keeps its last statement failure, so after a savepoint
  rolled back past one failure the next abort names the next one. The message
  names that statement (`model.verb: ErrorClass`). With no failure recorded —
  the driver's own retry of a stale cached plan failing this way — `cause` is
  the driver's, which the stale-plan retry predicate reads (`transactions.md`,
  B224).
- `ConnectionError` (B298) is a statement that got no answer because its
  connection did not: the socket or DNS failed (`ECONNREFUSED`, `ENOTFOUND`,
  `ECONNRESET`, `EPIPE`, …), the driver lost or ended its connection
  (`CONNECTION_CLOSED`, `CONNECTION_ENDED`, `CONNECT_TIMEOUT`), or the server
  said the node is going (SQLSTATE class `08`, `57P01`–`57P03`) or that it
  closed the session (`57P05` idle-session timeout, `25P03` idle-in-transaction
  timeout — B344), or the server refused the connection itself: any `FATAL`
  outside those, which a server sends only at connection start or to end a
  backend — `53300` too many connections, `3D000` no such database, class `28` a
  refused login, `42501` no `CONNECT` privilege, `55000` a database that takes
  no connections (B414, `replicas.ts#refusedAtConnect`; always
  `retryable: false`, with `the server refused the connection` in the message,
  and the CLI's exit 3 covers the same set) — the shapes `read-replicas.md`
  fails over on. `code` is what the driver's error carried (the errno, the
  driver's code or the SQLSTATE), `cause` is that error, and the message names
  the model and verb:
  `cosmo: post.findMany: the connection failed — connect ECONNREFUSED 127.0.0.1:5432 (ECONNREFUSED)`.
  It is built in `runStatement`, inside the caller's await, so its stack carries
  the call site; the driver's error has only `node:net` frames, and an error
  tracker grouped every outage as one issue with no call site. `retryable`
  (B343) is `false` outside a transaction — whether a write that lost its
  connection committed is unknown — and `true` inside one whose `COMMIT` was
  never sent, which the server rolled back for certain: a statement's loss in a
  transaction, and the transaction's own (`sql.begin` rejecting when its
  connection closed between statements, mapped in `transaction.ts` rather than
  passed through raw; a manual transaction's `$rollback`). A loss during
  `COMMIT` is `retryable: false`, except `25P03`, which the server sends only
  before a `COMMIT` arrived. A statement the callback still runs after the loss
  is refused naming it
  (`lost its connection (57P01) — the transaction
  rolled back`), not told to
  "await it inside". A statement answered `57P05` never ran (the server sends it
  only to an idle session): the driver fork (v3.8.15) sends it again once on a
  fresh connection, outside a reserved scope, so a process thawed past
  `idle_session_timeout` does not fail its first read. `25P03` is never re-sent:
  the transaction it ended is gone.
- A `DataError` is also a `42601` / `42622` that carries no `position` (B388):
  an error in a statement's own text names where it sits, one a value's input
  function raised — a bad `ltree`, `lquery`, `hstore` or `tsquery` from a
  request — does not (verified on Postgres 13 and 18). Every statement cosmo
  compiles parses, so the positionless one is the value's fault; a positioned
  one is cosmo's own bug and passes through. Sequence exhaustion (`2200H`) stays
  a `DataError` but says what it is (B394): the id space is gone, widen the key
  and its sequence to `bigint`.
- `SchemaDriftError` (`42703`, `42P01`) is the artifact naming something the
  database does not have. A `42883` (no such operator or function) or `42804` (a
  type mismatch) on a compiled statement is drift when the catalog confirms it
  (B389): every operator cosmo emits is valid for the artifact's types, so
  `runStatement` reads the column types of the op's model and the models its
  relations reach (`errors.ts#typeDrift`), and a column whose `format_type` is
  neither the artifact's `pgType` nor its `cast` makes the error a
  `SchemaDriftError` naming the column and both types. It reads through a pool
  connection idle at that moment — waiting for one could wait on the very
  connection the failed transaction holds — and when none is idle, nothing
  differs, or the read fails, the error passes through unchanged (B374 was
  cosmo's own `42883`). So is a `22P02` "invalid input value for enum" whose
  label the artifact's enum lists (B215): renamed or dropped since `generate`,
  so an old build's every query naming it fails; the message names the enum and
  the label. A label the artifact does not list either is the caller's own bad
  value and stays a `DataError`. A **read** of a retyped column fails nowhere on
  the server — the value simply arrives in the new type — so cosmo raises the
  `SchemaDriftError` itself (B396, `metadata.md` "Drift defense on reads"), with
  code `42804`, the model, property and column, and the artifact's type beside
  what arrived; no driver error is under it. The server names an alias
  (`column t0.body does not
  exist`), which tells a user nothing, so the
  mapping resolves it through the artifact instead: `column` / `relation` carry
  what the server named, and `model` / `prop` what declares it. The failing op's
  own model is consulted first and the rest of the artifact is the fallback — an
  `include` puts another model's column in the same statement — so a name
  several models share is reported as all of them with `prop` left undefined.
  Both messages end in the `cosmo pull` + `cosmo generate` hint, because that is
  the whole fix.
- `SchemaMismatchError` is the same fact found the other way round: nothing was
  dispatched and nothing failed, cosmo read `pg_catalog` and did the comparing
  (`metadata.md` "Schema verification"). So it is a `CosmoError` and not a
  `DatabaseError` — the rule `NotFoundError` and `VersionConflictError` already
  follow — and it carries no SQLSTATE and no `cause`, because there is no server
  error to carry. `differences` holds every way the two disagree, in artifact
  order, each with the model, the relation, the property and (for a type) both
  spellings; the message lists the first ten and counts the rest.

### Recovering columns

The server sends `constraint_name` but not the constraint's columns. cosmo
recovers them from the driver's `detail` line, whose shape is fixed in the
server sources:

```
Key (email)=(a@b) already exists.
Key (author_id, title)=(1, x) already exists.
Key (user_id)=(9) is not present in table "users".
Key (id)=(1) is still referenced from table "articles".
Key (id)=(1) is referenced from table "articles".      -- 23001, RESTRICT
```

`columns` is the parenthesised list before `=`; quoted identifiers are unquoted.
The parse is on `detail` only, which the server emits in its message language:
under a non-English `lc_messages` the `Key (…)` prefix is translated and the
parse yields no columns — `columns` and `props` are then empty and
`constraint`/`table` still identify the failure. `kind` for a foreign key falls
back to the constraint's own table: `'missing'` when the error's table is the
constraint's table and the detail says nothing, since a `'referenced'` error
always carries the `still referenced` detail (`23001` is `'referenced'` by its
code alone).

### Messages

Cosmo-worded, model vocabulary first, the raw handle in parentheses:

| Class                        | Message                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `UniqueViolationError`       | `cosmo: user.email must be unique (constraint users_email_key)`; several props: `video.authorId, video.title must be unique together (…)`                                                                                                                                                                                                       |
| `ForeignKeyError` missing    | `cosmo: article.userId references a user row that does not exist (constraint articles_user_id_fkey)`                                                                                                                                                                                                                                            |
| `ForeignKeyError` referenced | `cosmo: the row is still referenced by article.Author (constraint articles_user_id_fkey)`; no relation resolved: `… referenced by article (…)`                                                                                                                                                                                                  |
| `NotNullViolationError`      | `cosmo: user.name must not be null`                                                                                                                                                                                                                                                                                                             |
| `CheckViolationError`        | `cosmo: check constraint "users_age_check" violated on user`                                                                                                                                                                                                                                                                                    |
| `ExclusionViolationError`    | `cosmo: exclusion constraint "rooms_no_overlap" violated on booking`                                                                                                                                                                                                                                                                            |
| `ConcurrencyError`           | `cosmo: transaction failed on a concurrent write (serialization failure) — retry the transaction`; deadlock likewise; a standby's recovery conflict (B304) `cosmo: a standby cancelled the read on a conflict with recovery — <detail> — read it again, or on the primary`                                                                      |
| `DataError`                  | `cosmo: invalid data for Postgres — smallint out of range (SQLSTATE 22003)`                                                                                                                                                                                                                                                                     |
| `QueryCancelledError`        | `cosmo: the server cancelled the statement — canceling statement due to statement timeout (SQLSTATE 57014)`                                                                                                                                                                                                                                     |
| `LockTimeoutError`           | `cosmo: could not acquire a lock — canceling statement due to lock timeout (SQLSTATE 55P03)`                                                                                                                                                                                                                                                    |
| `ReadOnlyError`              | `cosmo: the server refused a write — it is read-only (a standby, or \`default_transaction_read_only\`) (SQLSTATE 25006)`                                                                                                                                                                                                                        |
| `TransactionAbortedError`    | `cosmo: this transaction was aborted by an earlier statement (label.create: UniqueViolationError) — every statement after it fails until the transaction ends; to continue past a failure, catch it inside a \` $savepoint\` (on a manual transaction, \`await client.$transaction()\`)`                                                        |
| `NotFoundError`              | unchanged text: `cosmo: user.update matched no row (missing, or hidden by soft-delete visibility)`                                                                                                                                                                                                                                              |
| `SchemaDriftError` 42703     | `cosmo: the database has no column "body" (the metadata artifact declares comment.body) — the schema changed under this client; re-run \`cosmo pull\` + \`cosmo generate\``                                                                                                                                                                     |
| `SchemaDriftError` 42P01     | `cosmo: the database has no relation "public.page_views" (the metadata artifact declares model pageView on it) — …` (same hint)                                                                                                                                                                                                                 |
| `ViewNotPopulatedError`      | `cosmo: materialized view "rental_by_category" (model rentalByCategory) has never been refreshed, so it has no rows to read — \`await client.rentalByCategory.$refresh()\` first (SQLSTATE 55000)`; no model resolved:`… — \`REFRESH MATERIALIZED VIEW\` it first …`                                                                            |
| `QueryTimeoutError`          | `cosmo: user.count did not settle within queryTimeout (5000 ms) and was cancelled — raise the option, or give this query a signal of its own (specs/cancellation.md)`                                                                                                                                                                           |
| `QueryTimeoutError` (queued) | `cosmo: post.findOne never started: it waited queryTimeout (2000 ms) for a connection (pool: max 2, busy 2, idle 0, waiting 1) — something is holding the connections: a transaction or a reservation left open, or long statements; raising the timeout only lengthens the wait (docs/transactions.md "A transaction that never ends")` (B238) |
| `SchemaMismatchError`        | `cosmo: the database does not match the metadata artifact (3 differences) — re-run \`cosmo pull\` + \`cosmo generate\`, or start this build against the schema it was generated from:` + one line per difference                                                                                                                                |

When `model` could not be resolved the message falls back to the table name;
when neither is known, to the driver's message.

### Constructors and reasons (B231)

Every class is exported, so its constructor is API, and each takes **one options
object**: the fields the class carries, plus `message`, derived when omitted. A
`DatabaseError` subclass with a SQLSTATE of its own (`23505`, `23503`, …;
`40001` for `ConcurrencyError`, `22000` for `DataError`) defaults `code`, so
`new UniqueViolationError({ model, props })` is a whole test double. `cause` is
the driver's error on everything cosmo maps, and undefined on an error an
application constructed: its type is `Error | undefined`. The positional
constructors before this (`NotFoundError(message, model, verb)`,
`VersionConflictError(model, verb, expected)`, `DatabaseError(message, info)`)
were internal, inconsistent, and threw a `TypeError` when a test called one with
the wrong arity; `MigrationError` (`cosmo/migrate`) takes the same shape.

An error cosmo raises as the base `CosmoError` carries **`reason`**, a closed
set: `invalid-query`, `tenant-scope`, `invalid-option`, `invalid-metadata`,
`invalid-state`, `server-setup`, `unexpected-value`, `limit`, `live-stream`,
`result-too-large`, `internal` (`CosmoErrorReason`; `docs/errors.md` says what
each covers). A subclass is its own answer and leaves it undefined. The message
text is not part of the contract (`docs/compatibility.md`) — `reason`, the class
and its fields are. Adding a reason is a minor change; renaming one is breaking.

### Where mapping happens

Every statement cosmo dispatches — reads, mutations, streams' per-row
statements, live refreshes, `$translations`/`$deleteTranslation`, `$refresh` —
goes through one runner (`execute.ts#runStatement`) that awaits the driver and
maps a rejection through `mapError(schema, error, op.model)` — the op's model is
what lets a drift error resolve the alias the server names. Transactions map the
rejection of `BEGIN`/`COMMIT` too (a serialization failure is raised at `COMMIT`
under `serializable`), so a `ConcurrencyError` reaches the caller of
`$transaction` whichever statement raised it. `mapError` returns anything that
is not a `PostgresError` of a listed class unchanged. One driver error maps too:
`MAX_PARAMETERS_EXCEEDED`, raised binding a statement of more than 65,533 values
(the protocol's limit), becomes a `CosmoError` pointing a long `OR` of
equalities at `in`, which binds any number of values as one array (B136).

### Input the database never sees

A `CosmoError` with no `code` and no `cause` is the other half of this spec:
cosmo refused a query before compiling it. The line between what cosmo judges
and what Postgres judges is drawn at the **shape** of the query object, not at
its values.

Cosmo refuses, at the edge, before any SQL exists:

| What                        | Rule                                                                                                                                                         | Spec                                                  |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------- |
| the client's own options    | a plain object; every key set closed at every depth; `connection` one of its three forms                                                                     | `metadata.md`                                         |
| a connection URL            | `postgres://` or `postgresql://` — described in the refusal, never repeated                                                                                  | `metadata.md`                                         |
| the publication name        | lowercase letters, digits and underscores, 1–63 characters, from the option or artifact                                                                      | `subscriptions.md`                                    |
| the metadata artifact       | the members the client reads are there, are their kind, and name declared columns                                                                            | `metadata.md`                                         |
| `$transaction`'s arguments  | a callback, an array or an options object; the options closed; the level one of three                                                                        | `transactions.md`                                     |
| the query object itself     | a plain object; its top-level keys are the verb's own, closed, with a did-you-mean                                                                           | `query-compilation.md`                                |
| each member's container     | `where` an object, `by`/`distinct` arrays, `withDeleted` a boolean, `lang` a non-empty tag                                                                   | `query-compilation.md`                                |
| a verb's required members   | `data`, `where`, `create`/`update`, `by`, `lang` — and `where` on the bulk verbs                                                                             | `mutations.md`                                        |
| the pagination window       | `page`/`pageSize`/`skip` whole numbers in range; the two modes stay alternatives                                                                             | `pagination.md`                                       |
| the cursor                  | exactly the primary key, plain values, with an `orderBy`                                                                                                     | `pagination.md`                                       |
| a selection                 | `true` or an argument object; `select` alone; an embed's keys its kind's own; `omit` keys columns                                                            | `query-compilation.md`                                |
| an operator's value shape   | `in` an array, the LIKE family strings, `isNull` a boolean, `$sql` a builder, a range `{ lower, upper }`, a GeoJSON geometry, `dWithin` `{ from, distance }` | `scalars.md`, `raw-sql.md`, `ranges.md`, `postgis.md` |
| a logical block             | `NOT` one condition object, never an array (B109); at most 256 path segments deep (B136)                                                                     | `query-compilation.md`                                |
| an undefined filter value   | refused at any depth of a filter, never read as "no condition" (B132)                                                                                        | `query-compilation.md`                                |
| a filter value's JS type    | a boolean only against a boolean column, a Date only against a date one, a date string the driver can parse, never an array in place of a condition (B136)   | `scalars.md`                                          |
| an order key                | `dir` on every shape; an order object's keys closed; no order or group by a type Postgres cannot compare (json, xml, geometric; B135)                        | `query-compilation.md`                                |
| an update op object         | known keys for the family, at least one, `patch` a list of `{ path: '.…' or [segments], value }` (B307)                                                      | `mutation-payloads.md`                                |
| a relation op               | an object of the ops its kind takes in the verb, at least one, each in its container                                                                         | `query-compilation.md`                                |
| a written value's container | a list column takes a list; a scalar column does not take an object                                                                                          | `mutation-payloads.md`                                |
| an aggregate's column       | `_sum`/`_avg` numeric; `having`/`orderBy` inside `by`                                                                                                        | `aggregates.md`                                       |
| a string's encoding         | well-formed UTF-16 — no lone surrogate — in every bound value, filter operand, list element and JSON key or value, named by path and offset (B308)           | `query-compilation.md`                                |
| a case-insensitive pattern  | `iEq` / `iContains` / `iStartsWith` / `iEndsWith` / `iLike` never on a column under a nondeterministic collation, which has no `ILIKE` (B309)                | `query-compilation.md`                                |

Cosmo does not judge, and passes to Postgres:

- **the values themselves** — a string too long for the column, a number out of
  range, a malformed UUID, a foreign key that does not exist. These are class 22
  and 23 and they are what the classes above are for.
- **anything requiring the catalog** — a partial index's predicate, a check
  constraint, a collation.

Two rules decide which side a case lands on. A value cosmo would have to
**interpret** to judge belongs to Postgres; a value whose **shape cosmo's own
compilation depends on** belongs to cosmo, because compiling it is what breaks:
`in: 5` never became SQL, it died in `values.map`. And a shape cosmo _can_
compile into legal SQL that answers a different question than the one asked —
`select: { id: false }` selecting the column (it leaves it out now, B342),
`updateMany` with no `where` rewriting the table, a cursor on a non-key column
paging from an arbitrary row — is cosmo's to refuse however legal the SQL is,
because the database has no way to know it was not what the caller meant.

Every such message names the model, the path in the query object as the caller
wrote it (`include.posts.where.title.contains`), and what arrived
(`showPath`/`showValue`/`nearestName` in `context.ts`) — a string up to 64
characters, then `…` and its length, so a request body is never echoed whole
(B377). None of them is a `DatabaseError`: nothing failed in the database, so
there is no SQLSTATE to carry and `code` stays undefined.

**Where an error's stack ends** (B371). Every error a query raises carries the
frames of the code that awaited it, on the failure path only — nothing is
captured per call. A refusal is raised while the query compiles, inside the
first `then`; `query-promise.ts#atCaller` rejects it from an async function
after the caller's `await` has subscribed, so V8's async frames lead to the call
site. A pass-through (`runStatement`) keeps the driver's object — class, `name`,
`code` and fields — and gains `model`, `verb` and the caller's frames. A
`QueryTimeoutError` is built in `runStatement` from the facts the timer took,
not in the timer.

## Decisions

| Decision          | Choice                                                  | Why                                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------- | ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scope of wrapping | Listed SQLSTATE classes only                            | The application-handled failures; everything else has a better owner in the driver.                                                                                                                                                                                                                                                                                                                |
| Hierarchy         | `CosmoError` → `DatabaseError` → specific               | Catch at any granularity; `instanceof CosmoError` keeps meaning "cosmo raised it".                                                                                                                                                                                                                                                                                                                 |
| Column recovery   | Parse `detail`, then metadata                           | The server does not send constraint columns; the detail format is fixed in its sources.                                                                                                                                                                                                                                                                                                            |
| Constraint names  | Passed through, never interpreted                       | Naming conventions are per-DBA; the columns are the stable fact.                                                                                                                                                                                                                                                                                                                                   |
| `code`            | SQLSTATE, not a cosmo code                              | One vocabulary with the Postgres manual; the classes are the typed layer.                                                                                                                                                                                                                                                                                                                          |
| `NotFoundError`   | A `CosmoError`, not a `DatabaseError`                   | No statement failed; cosmo decided the zero-row result is an error (`mutations.md`).                                                                                                                                                                                                                                                                                                               |
| Check-found drift | `SchemaMismatchError`, its own class                    | Same rule: `$verify()` compares the catalog to the artifact, so there is no SQLSTATE to put in `code` and no driver error to keep as `cause`. Reusing `SchemaDriftError` would have meant inventing both, or widening `DatabaseError.cause` to optional for every mapped error (B78).                                                                                                              |
| Concurrency       | One class, `code` discriminates                         | `transactions.md`'s `retry` wants one thing to catch; the two codes have the same remedy.                                                                                                                                                                                                                                                                                                          |
| Cancel vs timeout | `QueryCancelledError` names the SQLSTATE, not one cause | `57014` is raised by a timeout, a `pg_cancel_backend` and a recovery conflict alike; `code` is the vocabulary, the server's message the detail.                                                                                                                                                                                                                                                    |
| `$execute`        | Untouched                                               | The tagged template is the driver's; wrapping it means proxying every helper.                                                                                                                                                                                                                                                                                                                      |
| Input checks      | Shape at the edge, values to Postgres                   | A shape cosmo's compilation depends on breaks cosmo; a value breaks the database, which already reports it with a code and a detail.                                                                                                                                                                                                                                                               |
| Unknown model     | The engine's `TypeError`; no throwing proxy             | Code that is handed the client probes it: a thenable check reads `.then`, CJS interop `__esModule`, Fastify's `decorate` `.getter`/`.setter` off the value it is given. A trap that throws on an unknown name crashes those; one that throws only on a near miss crashes them depending on the schema's model names. The typed client already rejects `client.nope` at compile time (backlog B72). |

## Edge cases

- **i18n shadow tables**: a violation on `articles_i18n` resolves to the
  `article` model; `columns` keep the shadow's database names, `props` carry the
  translated properties they map to (the `lang` and parent-FK columns have no
  property and are dropped from `props`).
- **Constraint on a table outside the models**: `model` undefined, `props`
  empty, `table`/`constraint`/`columns` still filled; the message uses the table
  name.
- **`skipDuplicates`**: no error is raised in the first place
  (`ON CONFLICT DO
  NOTHING`); this spec changes nothing there.
- **Upsert racing an insert** (B122): `upsert` compiles to a guarded update plus
  an `insert … where not exists`, not `INSERT … ON CONFLICT` — the selector may
  be a partial or compound unique (`unique.md`), soft-delete visibility decides
  the branch, and both branches carry nested writes, which a conflict target
  would have to re-derive. So two upserts on one new key can both take the
  create branch, and the loser's insert hits the selector's own unique. That
  `23505` (on exactly the selector's props, as the artifact names them) is read
  as a lost race. Outside a transaction the statement re-runs, up to 3 attempts:
  the failed attempt rolled back whole (`query-compilation.md`, B121), and a new
  READ COMMITTED statement sees the winner's row, so the update branch runs.
  Inside a transaction it cannot re-run (the error aborted the transaction), so
  it rejects with `ConcurrencyError` — retryable, which
  `$transaction({ retry })` handles. An upsert whose update branch found its row
  changed or gone by the time it wrote is the same race and gets the same
  treatment, and so does a connect-or-create that loses on its `where`'s unique.
  When soft-delete can hide a row from the lookup (a soft-deletable model
  without `withDeleted`), the `23505` may be that hidden row rather than a race:
  outside a transaction it still re-runs and then surfaces as the
  `UniqueViolationError`; inside one it surfaces as is. A duplicate on a
  _different_ unique constraint raises `UniqueViolationError` naming that one.
- **Errors inside `$transaction`**: mapped where they occur; the callback form
  rolls back and rethrows the mapped error; the batch form likewise. A
  `COMMIT`-time failure is mapped on its way out of `sql.begin`.
- **`MutationStream`**: per-row errors emitted on `error` are mapped the same
  way (the row loop uses the runner); the `finish` contract is unchanged.
- **Live refresh failures**: the `error` event carries the mapped error when it
  has a mapping (a refresh rarely hits a constraint; the class is the same).
- **`PostgresError` without `code`** (should not happen): passes through.

## Interactions

- **`unique.md`**: its "pass through as the driver's raw error" bullet is
  superseded — a 23505 is a `UniqueViolationError` with the driver's error as
  `cause`.
- **`client-lifecycle.md`**: `CONNECTION_ENDED` and every other non-listed error
  still pass through; the reference there now points here.
- **`mutations.md`**: the "matches nothing → runtime throws" rule now names
  `NotFoundError`.
- **`transactions.md`**: `retry` catches `ConcurrencyError` by default, and its
  `statementTimeout` / `lockTimeout` are what raise the two classes added in the
  B19 revision.
- **`cancellation.md`**: a statement cosmo cancelled for an `AbortSignal`
  rejects with the signal's `reason`, not with a mapped `57014` — the one place
  a cosmo-raised failure is deliberately not a `CosmoError`.
- **`observability.md`**: the query hook's `error` field carries the mapped
  error, so a log line sees the same class the caller catches.
- **`metadata.md`**: `SchemaDriftError` is the artifact's drift defense at the
  statement, beside the `version` gate at `createClient` and decode's own guard
  on the `number` family; `SchemaMismatchError` is the defense that asks first,
  and that spec owns when it runs and what it compares ("Schema verification":
  `client.$verify()` and `createClient({ verifySchema: true })`, backlog B78).
  That is the startup drift check this spec once listed as future work, built as
  a second class rather than as the `SchemaDriftError` sketched here, for the
  reason the Decisions table gives.

## Runtime notes

- Exports: the classes from `src/mod.ts` (runtime values), `SchemaDriftError`
  and `SchemaMismatchError` included. No type-layer change;
  `tests/type-tests.ts` pins that narrowing by `instanceof` exposes the class
  fields.
- `RuntimeSchema` gains `tables`: `schema.table` → model, shadow tables
  included, built once in `buildSchema`.
- Acceptance: unit — every class and every field-resolution branch over the unit
  fixture with hand-built `PostgresError`-shaped objects; e2e — a real violation
  of each kind against the fixture database (unique, compound unique, primary
  key, missing parent, referenced parent, not-null, check, exclusion,
  serialization failure across two clients, a data exception, not-found), inside
  and outside `$transaction`, and through a `MutationStream`; a
  `statementTimeout` and a `lockTimeout` expiring for the two classes the B19
  revision added.
