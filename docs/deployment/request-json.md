# Deploying against a real server: Taking request JSON

Part of [Deploying against a real server](README.md).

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
  ([Durable slots](../durable-slots.md)).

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
  ([observability](../observability/README.md)).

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
  [Cancelling queries](../cancellation.md); without either, a statement on a
  connection that stopped answering waits until TCP gives up), a `signal` on
  every request-driven `$transaction` (the deadline its callback cannot outlive,
  [Transactions](../transactions/row-locks.md#a-transaction-that-never-ends)),
  and live subscriptions per caller. On the server,
  `idle_in_transaction_session_timeout` for the app's role ends a session a hung
  process left inside a transaction. Never pass request text to `like`, `iLike`,
  `similarTo` or a `$sql` builder's template: those take patterns and SQL.
