# Deploying against a real server

Every other guide assumes a database with Postgres's default settings, reached
directly by one process. Production sizes its pools, and often differs in three
more ways: a pooler sits in front, the database or the app's role carries
non-default settings, and the app connects as a least-privileged role. This
guide covers what cosmo needs from each, and what it does for you.

## Sizing the pool

A client opens a pool of **10** connections to each server it is given (3 under
Cloudflare Workers). A statement waits for a free one, so the pool size caps how
many statements and transactions run at once — size it for the concurrency you
expect, and below the server's `max_connections` divided by the number of
processes. Set it on the URL, or on an instance of your own:

```ts
import process from 'node:process';
import { createClient } from 'cosmo';
import { metadata, type Models } from './cosmo.metadata.ts';
import { custom } from './custom.ts';

const sized = createClient<Models, { langs: 'en' | 'bn'; defaultLang: 'en' }>({
  connection: `${process.env.DATABASE_URL!}?max=20`,
  metadata,
  custom,
  defaultLang: 'en',
});
```

`PGMAX=20` in the environment does the same for a URL without `?max=`.
`createClient` refuses a `?max=` that is not a positive integer, by name.
`$metrics().pool` reports the size and how many connections are busy and how
many statements are waiting for one. Before driver fork v3.8.10, `?max=` and
`PGMAX` built a pool of one connection whatever they said.

## Behind a pooler

A transaction-mode pooler (PgBouncer's `pool_mode = transaction`, and most
managed poolers) hands each transaction to whichever server connection is free.
The driver cosmo uses prepares a named statement per query shape by default, and
a named statement lives on one server connection. Unless the pooler tracks
prepared statements itself, the next query finds a different connection, and
what comes back is another statement's result: "current transaction is aborted",
hangs, and rows missing the columns cosmo asked for. cosmo reports the last as
"the database sent no value for this column", naming the pooler as the likely
cause.

Two configurations work, and both hold up under a concurrent workload of reads,
both `$transaction` forms, `$raw` and streams:

1. **A pooler that keeps prepared statements.** PgBouncer 1.21 and later does
   when `max_prepared_statements` is above zero:

   ```ini
   [pgbouncer]
   pool_mode = transaction
   max_prepared_statements = 200
   ```

   Nothing changes on the cosmo side.

2. **No named statements.** Turn the driver's `prepare` off, either on the URL
   or on an instance you build. Every statement is then parsed each time it
   runs; the statement cache still saves the compile.

An instance of your own has to come from cosmo's driver fork, not from the
`postgres` package on npm, and pnpm does not hoist the fork cosmo depends on, so
`import postgres from 'postgres'` fails until you add it yourself — by its git
spelling. `pnpm add postgres` installs upstream instead, which `createClient`
refuses by name:

```sh
pnpm add 'postgres@github:ibrahimthecosmic/postgres#v3.8.18'
```

<!-- docs-check: no-run -->

```ts
import process from 'node:process';
import postgres from 'postgres';
import { createClient } from 'cosmo';
import { metadata, type Models } from './cosmo.metadata.ts';
import { custom } from './custom.ts';

// On the URL: cosmo opens (and ends) the pool.
const pooled = createClient<Models, { langs: 'en' | 'bn'; defaultLang: 'en' }>(
  {
    connection: `${process.env.POOLER_URL!}?prepare=false`,
    metadata,
    custom,
    defaultLang: 'en',
  },
);

// Or an instance of your own. Pass the two settings cosmo pins on the pools
// it opens (see "Server settings" below), and, for live queries, the
// publication their stream reads.
const sql = postgres(process.env.POOLER_URL!, {
  prepare: false,
  connection: { DateStyle: 'ISO, MDY', IntervalStyle: 'postgres' },
  publications: 'cosmo',
});
const own = createClient<Models, { langs: 'en' | 'bn'; defaultLang: 'en' }>({
  connection: sql,
  metadata,
  custom,
  defaultLang: 'en',
});
```

In the broken configuration, some statements never complete: their responses
went to another client's connection. `$disconnect()` waits for in-flight
statements by default, so it waits for those forever. Pass a timeout and it
settles within it: `await client.$disconnect({ timeout: 5_000 })`.

What else holds in transaction mode:

- `$transaction`'s `statementTimeout` and `lockTimeout` are `SET LOCAL`, scoped
  to the transaction the pooler keeps on one connection, so they are safe.
- **Live queries** need a replication connection, which is not pooled. PgBouncer
  passes a `replication=database` connection straight through to the server, so
  a live query works through it. Other poolers may not. Point the replication
  side at the server itself, or run [the relay](relay.md) and give the app the
  relay's URL.

## Live queries on the server

A live query streams the write-ahead log through a replication connection, so
the server needs three settings the defaults may not give, and the role one
grant:

| Setting / grant         | Live queries need                                                                                                                 |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `wal_level`             | `logical` — a restart setting; `rds.logical_replication = 1` on RDS and Aurora, the `cloudsql.logical_decoding` flag on Cloud SQL |
| `max_replication_slots` | one per client (each holds a slot), or one per [relay](relay.md) instance                                                         |
| `max_wal_senders`       | as many again: every slot streams over its own connection                                                                         |
| the role                | `REPLICATION` (or superuser), unless the app goes through a relay                                                                 |

`cosmo subscription-setup` refuses a server whose `wal_level` is not `logical`
and prints the server's own notices. At runtime, a stream the server refuses for
one of these reasons reaches every live query's `error` event once, naming the
fix, and counts in `$metrics().live.setupFailures`; once the setting or grant is
fixed, the stream comes up and the live queries catch up without a restart. A
live query with no `error` listener prints its first error, so a missing
listener does not hide a broken stream ([Live queries](live-queries.md)).

## Moving to a new Postgres major

A dump and restore, or `pg_upgrade`, carries the database's tables, its
publication and — `pg_upgrade` from 17 on only — its logical replication slots.
Two things then need a hand:

- **Re-run `cosmo subscription-setup` on the new server.** A publication made on
  17 or older has no `publish_generated_columns` in its definition, so on 18 it
  is `none` — and from 18 Postgres refuses every `UPDATE` and `DELETE` on a
  table whose `REPLICA IDENTITY FULL` holds a generated column the publication
  does not publish (`42P10`). `subscription-setup` sets it to `stored`.
  `$verify()` reports such a table as a `replication` difference, and the live
  engine warns about it at start (`unpublished-generated-columns`), each naming
  the command.
- **Expect durable slots to start over** when they did not survive: a dump never
  carries them, `pg_upgrade` only from 17. The client recreates its slot, and
  every live query refreshes once, as after any lost slot
  ([Durable slots](durable-slots.md)).

## Two apps, one database

Two services with their own models on one database share two things by default:
the publication (`cosmo`) and the migrations ledger (`cosmo_migrations`). Give
each a `project` in its `cosmo.json`:

```jsonc
{ "project": "orders", "metadata": "src/cosmo.metadata.ts" /* … */ }
```

- **The publication.** `cosmo subscription-setup` (and `migrate`'s reconcile)
  records which tables each project wants and keeps a table another project
  recorded, saying so; `--prune` drops it anyway. Without names, one service's
  setup drops the other's tables — its line says `dropped (no model covers it)`
  and suggests the name. Each service can also take a publication of its own
  (`publication` in `cosmo.json`; each client then holds its own slot).
- **The ledger.** `cosmo migrate` tags its rows with the project and plans
  against its own: the other service's files are neither `missing` nor
  out-of-order. A ledger shared from before is claimed file by file. Two
  projects cannot both have a file of one name — or give each its own
  `migrations.table`.
- **The client notices regardless.** A table the client watches that leaves the
  publication — a service without a name, a hand `ALTER PUBLICATION` — is an
  outage on that table within `subscribe.publicationCheck` (30 s): the read
  cache stops admitting and says so, every live query on it gets an `error`
  naming the fix, and they refresh once the table is back. Give each client a
  `name` so its warnings say which service spoke
  ([observability](observability.md)).

## Taking request JSON

A query built from a request — a filter UI, a GraphQL layer, a search API —
hands its shape to whoever sends the request. cosmo refuses what would break it,
and leaves the rest to you:

- **Refused by cosmo:** filters nested past 256 levels, `include`/`select`
  nested past 16 relation levels or building more than 1,000 relation values in
  one statement, and a statement binding more than 65,533 values — each a
  `CosmoError` at compile time, before any SQL runs. `contains`, `startsWith`,
  `endsWith` and their `i` forms escape `%` and `_`.
- **Bounded by cosmo:** the statement cache holds at most 512 shapes and 64 MiB
  by estimate (`cache: { statements, maxBytes }`), and a shape runs as a
  prepared statement only from its second use and only for the first 512
  distinct shapes (`cache.preparedShapes`) — the driver and the server keep a
  prepared statement for the connection's life, so a workload of one-off shapes
  used to grow both without bound. `$metrics().cache.bytes` and `.prepared` are
  the gauges. Queries through a `$sql` builder or a non-`pure` `CustomSql`
  column bypass the cache and prepare as the driver does; with the cache off
  (`statements: false`) every shape prepares, so take `?prepare=false` there.
  Behind `?prepare=false` the driver describes each statement text once per pool
  and then runs it in one round trip (fork v3.8.9; before, every parameterized
  query took two).
- **Yours to cap:** include depth and width below cosmo's limits, `pageSize`, a
  deadline on every request-driven read (`signal: AbortSignal.timeout(…)`, or
  `queryTimeout` on the client for every statement without one — see
  [Cancelling queries](cancellation.md); without either, a statement on a
  connection that stopped answering waits until TCP gives up), a `signal` on
  every request-driven `$transaction` (the deadline its callback cannot outlive,
  [Transactions](transactions.md#a-transaction-that-never-ends)), and live
  subscriptions per caller. On the server, `idle_in_transaction_session_timeout`
  for the app's role ends a session a hung process left inside a transaction.
  Never pass request text to `like`, `iLike`, `similarTo` or a `$sql` builder's
  template: those take patterns and SQL.

## Server settings

cosmo decodes the text Postgres prints, and four settings decide that text. Each
can come from `ALTER DATABASE … SET` or `ALTER ROLE … SET`, which is how a
legacy database ends up with a non-default one.

| Setting              | cosmo needs | Otherwise                                                                                   |
| -------------------- | ----------- | ------------------------------------------------------------------------------------------- |
| `DateStyle`          | `ISO, …`    | every `timestamptz`, naive `timestamp` and range bound reads as an Invalid Date             |
| `IntervalStyle`      | `postgres`  | interval strings change shape (`@ 1 hour`, `PT1H`)                                          |
| `bytea_output`       | `hex`       | `0xdeadbeef` reads as one byte, and a read row written back stores an empty value           |
| `extra_float_digits` | `1` or more | floats that reach cosmo as text lose digits (an average over a large `bigint`, for example) |

What cosmo does about each:

- **Pools cosmo opens from a URL** send `DateStyle=ISO, MDY` and
  `IntervalStyle=postgres` as startup parameters, and so does their replication
  connection. PgBouncer tracks both, so this works through a pooler too.
- **An instance you pass in** is yours: cosmo cannot change how it connects. The
  server reports both settings on connect, and a client whose server reports a
  non-ISO `DateStyle` or another `IntervalStyle` refuses every statement from
  the first one on, naming the setting and the `connection` option that fixes
  it.
- **`bytea_output` and `extra_float_digits`** are never pinned: a pooler rejects
  a startup parameter it does not track, so pinning them would break every
  pooled deployment. `$verify()` (and `verifySchema: true`) reads both and
  reports a wrong value as a `SchemaMismatchError` line with `kind: 'setting'`
  ([Errors](errors.md)). Fix them where they were set:

  ```sql
  ALTER DATABASE app SET bytea_output = 'hex';
  ALTER DATABASE app SET extra_float_digits = 3;
  ```

### Time zones

The server's `TimeZone` does not change what cosmo stores or matches. A `Date`
written to a `date` or naive `timestamp` column stores its UTC wall clock (the
day of `toISOString()`, and its time without the `Z`), and a filter built from a
value just read finds its row, whatever the server's zone. A date string without
an offset is taken as the wall clock it spells, as Postgres takes it, on any
host. `timestamptz` holds an instant, so a `Date` there means the instant.

The zone still shapes the text of anything cosmo hands through untouched: an
Opaque column's text, a `$raw` read of a `timestamptz` cast to text, and what
your own SQL does with `now()::date`.

## Search paths

cosmo qualifies every type it casts to and every extension function and operator
it calls (`public.payment_status`, `"public".ST_AsGeoJSON`), so a role whose
`search_path` lacks `public`, or reaches a same-named type in another schema
first, reads and writes the same rows as any other. `pull` records the qualified
names, and an artifact generated before it keeps the unqualified ones until the
next `cosmo generate`. `$verify()` reports a qualified type the database does
not have.

One thing is still resolved through the path: `_min` / `_max` over an extension
type (a `citext` or `ltree` column) call the aggregate by its bare name.

## A least-privileged role

An app role with only `SELECT`/`INSERT`/`UPDATE`/`DELETE` grants runs every read
and write. A column it has no grant on fails with Postgres's permission error
(`42501`), passed through as it is. What needs more:

- `cosmo pull`, `cosmo migrate` and `cosmo subscription-setup` are deploy steps:
  run them as the schema's owner.
- Live queries need the `REPLICATION` attribute on the app role, or
  [the relay](relay.md), which holds the only replication connection so the apps
  need none ([Live queries](live-queries.md)).
- `$verify()` reads `pg_catalog` only, which every role can.
