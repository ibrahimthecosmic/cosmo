# Deploying against a real server: Behind a pooler

Part of [Deploying against a real server](README.md).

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
  side at the server itself, or run [the relay](../relay/README.md) and give the
  app the relay's URL.

## Live queries on the server

A live query streams the write-ahead log through a replication connection, so
the server needs three settings the defaults may not give, and the role one
grant:

| Setting / grant         | Live queries need                                                                                                                 |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `wal_level`             | `logical` — a restart setting; `rds.logical_replication = 1` on RDS and Aurora, the `cloudsql.logical_decoding` flag on Cloud SQL |
| `max_replication_slots` | one per client (each holds a slot), or one per [relay](../relay/README.md) instance                                               |
| `max_wal_senders`       | as many again: every slot streams over its own connection                                                                         |
| the role                | `REPLICATION` (or superuser), unless the app goes through a relay                                                                 |

`cosmo subscription-setup` refuses a server whose `wal_level` is not `logical`
and prints the server's own notices. At runtime, a stream the server refuses for
one of these reasons reaches every live query's `error` event once, naming the
fix, and counts in `$metrics().live.setupFailures`; once the setting or grant is
fixed, the stream comes up and the live queries catch up without a restart. A
live query with no `error` listener prints its first error, so a missing
listener does not hide a broken stream
([Live queries](../live-queries/README.md)).
