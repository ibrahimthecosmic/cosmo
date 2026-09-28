# Deploying against a real server

Every other guide assumes a database with Postgres's default settings, reached
directly. Production often differs in three ways: a pooler sits in front, the
database or the app's role carries non-default settings, and the app connects as
a least-privileged role. This guide covers what cosmo needs from each, and what
it does for you.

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
// it opens (see "Server settings" below).
const sql = postgres(process.env.POOLER_URL!, {
  prepare: false,
  connection: { DateStyle: 'ISO, MDY', IntervalStyle: 'postgres' },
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
