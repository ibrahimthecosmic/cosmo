# Durable replication slots

By default a cosmo client streams live-query invalidations from a **temporary**
replication slot. When the stream drops, whatever committed during the gap is
gone, and the only correct response is to mark every subscription stale and
refresh it. That is a refresh storm sized by the number of subscriptions, on
every network blip.

A **durable** (named) slot changes the transport: the server retains WAL while
the client is away, the stream resumes where it left off, and the transactions
committed during the gap arrive and invalidate exactly the subscriptions they
affect. Nothing else about live queries changes. This guide covers when to opt
in and what you take on; the contract is
[`specs/durable-slots.md`](../specs/durable-slots.md). Many instances on one
database want [the relay](relay/README.md) instead: one durable slot for all of
them, and no replication privilege on the apps.

## Opting in

Name the slot in the client's `subscribe` options. The name must match
`[a-z0-9_]{1,63}`; the convention is `cosmo_<consumer>`.

```ts
import process from 'node:process';
import { createClient } from 'cosmo';
import { metadata, type Models } from './cosmo.metadata.ts';
import { custom } from './custom.ts';

const client = createClient<Models, { langs: 'en' | 'bn'; defaultLang: 'en' }>(
  {
    connection: process.env.DATABASE_URL!,
    metadata,
    custom,
    defaultLang: 'en',
    subscribe: { slot: 'cosmo_blog_api' },
  },
);
```

An invalid name throws at `createClient`, before any connection. The slot itself
is created by the runtime on the client's first live query (creating a slot
needs the same `REPLICATION` privilege streaming already needs, so a CLI step
would add nothing) and reused on every later connect and every later process.

## What changes

| Situation                               | Temporary slot (default)        | Durable slot                                                                |
| --------------------------------------- | ------------------------------- | --------------------------------------------------------------------------- |
| Stream lost, then reconnected           | Every subscription refreshes    | Only subscriptions the missed transactions affect refresh                   |
| Process restarts                        | Subscriptions start fresh       | Same, plus a replay of everything committed since the last confirmed commit |
| Slot dropped or invalidated while away  | n/a (recreated silently)        | Recreated; every subscription refreshes once (history is gone)              |
| Slot resumed behind what was applied    | n/a                             | Every subscription refreshes once (history was rewound)                     |
| Client crashes after receiving a commit | Change lost if not yet acted on | Redelivered on the next connect                                             |

A slot can come back **behind** what the client already applied: the database
was restored from a disk snapshot, or a standby that lagged was promoted with
its slot. Its history was rewound, and resuming there would freeze every live
query on rows that no longer exist (the new transactions reuse ids the client
has already seen). The client compares the slot's position with the last commit
it applied at every reconnect and resets instead. A reconnect that lands just
after an acknowledgement the server never received reads the same way and costs
one refresh.

Delivery becomes **at-least-once**. A transaction is acknowledged to the server
only after its stale marks are placed, in commit order, so a crash between
delivery and marking redelivers it. Redelivery only ever causes an extra
refresh, which is the safe direction.

The one-error-per-outage rule of
[live queries](live-queries/errors.md#errors-and-reconnects) holds either way: a
stream loss reaches each subscription as one `error`, and recovery shows up as
`data`, whether that is a full reset or a replayed gap.

## What you take on

A durable slot is an operator commitment, which is why there is no default name.

- **WAL retention.** An abandoned slot pins WAL forever. Set
  `max_slot_wal_keep_size` on the server; when it is exceeded the server
  invalidates the slot, cosmo recreates it and resets every subscription, which
  degrades to the temporary-slot guarantee rather than to silence. cosmo does
  not monitor slot lag; `pg_replication_slots` shows `wal_status` and
  `active_pid`.
- **One client per slot.** A slot is one consumer's position. Before
  subscribing, the client checks `pg_replication_slots`; if another process
  holds the slot, the transport fails with an error naming that pid. Give each
  client instance its own name. Two clients that share one hand-constructed
  driver instance must agree on the slot (or both leave it unset).
- **Slot limit.** Each durable slot counts against `max_replication_slots`.
  Exhausting it surfaces as a transport error on every subscription, message
  verbatim from the server.
- **Removal is yours.** `$disconnect()` ends the stream and keeps the slot;
  nothing in the runtime drops one. (A client that disconnects before its stream
  is up never had a slot to keep — Postgres persists one only as it finishes
  creating it, and the next start creates it fresh.) When a consumer is retired:

  ```sh
  pnpm exec cosmo subscription-setup --url "$DATABASE_URL" --drop-slot cosmo_blog_api
  ```

  A missing slot is reported and is not an error. An active slot is an error
  naming the holder's pid: stop the consumer first.

- **Test databases.** `DROP DATABASE` drops a database's inactive logical slots
  and fails on active ones. End the client (`$disconnect()`) before dropping, or
  drop `WITH (FORCE)`.

## Choosing

Use a durable slot for a long-lived server process whose subscriptions are many
or expensive (custom resolvers, wide includes) and whose network is not perfect.
Keep the default for scripts, tests, ad-hoc clients and anything that comes and
goes, where a leaked slot would cost more than a refresh storm.

```ts
await client.$disconnect(); // the slot stays; drop it with --drop-slot
```
