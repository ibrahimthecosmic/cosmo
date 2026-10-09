# Guides

Task-oriented guides for using cosmo. Each one walks a feature end to end with
runnable code, explains the decisions a first read is likely to trip over, and
points at the spec that owns the contract. Start with
[Getting started](getting-started.md) if you have not installed cosmo yet, and
the [README](../README.md) for install details and the CLI; read
[`specs/`](../specs/) when you need the exact rule.

| Guide                                               | For                                                                                                                                                                                                                                    |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Getting started](getting-started.md)               | An empty directory to a live query: install, `cosmo.json`, the first migration, `generate`, `subscription-setup`, the first client.                                                                                                    |
| [Coming from Prisma](from-prisma.md)                | Where a Prisma reflex fails to compile, and the shape cosmo wants instead.                                                                                                                                                             |
| [Coming from Drizzle](from-drizzle.md)              | The reflex table for a Drizzle port — `and()`, `.offset()`, `.returning()`, `onConflictDoUpdate`, `groupBy(sql…)` — and renaming a drizzle-kit migrations folder.                                                                      |
| [Coming from Kysely](from-kysely.md)                | The reflex table for a Kysely port — conditional builders, joins as nested relations, `jsonArrayFrom`, keyset tokens as value cursors, `.returning()` as an awaited stream — and what needs a `CustomSql` column instead.              |
| [Coming from TypeORM](from-typeorm.md)              | The decorator map — `UpdateDateColumn`, `VersionColumn`, `DeleteDateColumn`, `@JoinTable` — find options as filters (`ILike`, `Between`, `IsNull`, `skip`/`take`), and `simple-array` / `simple-json` columns read through a `Codec`.  |
| [The schema workflow](schema-workflow.md)           | `cosmo.json` to `createClient`: `pull`, the entry file, declaring relations (through and polymorphic included), `generate` and its artifact, where each client option is documented.                                                   |
| [Querying and writing](querying.md)                 | The verbs, filters, `select`/`include`, ordering, offset and cursor pagination, `aggregate`/`groupBy`, nested writes and atomic updates.                                                                                               |
| [Live queries](live-queries.md)                     | `subscribe: true`: events, throttling, what triggers a refresh, errors and reconnects, shutdown.                                                                                                                                       |
| [Translated columns](i18n.md)                       | Shadow tables, `lang`, the fallback chain, language-scoped writes, translation management.                                                                                                                                             |
| [Soft delete](soft-delete.md)                       | `DeletedAt`: default exclusion, `withDeleted`/`onlyDeleted`, `force`, `restore`, uniqueness among live rows.                                                                                                                           |
| [Tenant scopes](tenancy.md)                         | `cosmo.json#tenantKey` and the `Tenant` tag: `db.$scope({ … })` per request, `$unscoped`, what is stamped and refused, what a client-side scope does not cover.                                                                        |
| [Durable slots](durable-slots.md)                   | Named replication slots for live queries: replay instead of reset, and the operational commitments.                                                                                                                                    |
| [The relay](relay.md)                               | `cosmo relay`: one replication slot per database fanned out to app instances; running it (a pair, for failover), pointing clients at it, resume vs reset.                                                                              |
| [Custom columns](custom-columns.md)                 | Batched app resolvers and SQL expressions: declaring, configuring, selecting, filtering, live-query cost.                                                                                                                              |
| [Migrations](migrations.md)                         | `cosmo migrate`: SQL migration files, per-file transactions, the ledger's checks, adopting an existing DB.                                                                                                                             |
| [Errors](errors.md)                                 | The typed error classes: unique and foreign-key violations, not-found, concurrency failures, schema drift and the `$verify()` check, what passes through.                                                                              |
| [Observability](observability.md)                   | The `onQuery` hook, `toSQL()` on every query, `$metrics()` counters for statements, cache and live queries.                                                                                                                            |
| [Column references](column-references.md)           | `{ $ref: 'Post.publishedAt' }`: compare a column with another, on the row or through to-one relations, or write one from another; classes, nulls, where they go.                                                                       |
| [Raw SQL](raw-sql.md)                               | `$sql` predicates and order expressions inside typed queries; `$raw` typed reads over your own `SELECT`; what stays `$execute`.                                                                                                        |
| [Opaque columns and vectors](extensible-scalars.md) | Types cosmo has no family for: the `Opaque` pass-through, typed codecs, and pgvector `Vector` distance queries.                                                                                                                        |
| [Postgres types](postgres-types.md)                 | PostGIS, full-text search, ranges, enums, typed JSONB and arrays: the tag, what `pull` emits, how it decodes, which operators it gets.                                                                                                 |
| [Views and partitions](views-and-partitions.md)     | Views and materialized views as read-only models (`$refresh`, `ViewNotPopulatedError`); partitioned tables, lifted foreign keys, `pruned`.                                                                                             |
| [Timestamps and versions](timestamps-versions.md)   | `UpdatedAt` and `Version`: columns cosmo writes on every create and update, and `ifVersion` optimistic locking.                                                                                                                        |
| [Generated columns](generated-columns.md)           | `Generated`: a column the database computes — what `pull` emits, what reads carry, why writes do not compile.                                                                                                                          |
| [Hidden columns](hidden-columns.md)                 | `Hidden`: a column no default projection reads — declaring one, reaching it with `select`, what stays unchanged.                                                                                                                       |
| [Streaming reads](streaming-reads.md)               | `findMany({ stream: true })`: walk a large result with `for await`, chunk size, early exit, transactions, what it excludes.                                                                                                            |
| [Transactions](transactions.md)                     | The three forms, isolation levels, `retry`, timeouts, savepoints, row locks (`lock`) and the bulk verbs' claim form.                                                                                                                   |
| [Queues and background work](queues.md)             | A jobs table and its workers: the claim (counted or streamed), short claims under `skipLocked`, retries with backoff, reclaiming on the database clock, deadlocks, advisory locks and the pool trap, LISTEN/NOTIFY wake-ups, draining. |
| [Cancelling queries](cancellation.md)               | `signal` on any query: deadlines with `AbortSignal.timeout`, server-side cancels, streams, subscriptions, transactions.                                                                                                                |
| [Validating payloads](validators.md)                | `createValidators`: Standard Schema validators for `create`/`update` payloads from the artifact — coercion, issues, nesting.                                                                                                           |
| [Seeding a database](seeding.md)                    | `cosmo seed`: a module run against a client cosmo builds — `defineSeed`, `options`, transactions, re-running.                                                                                                                          |
| [Read replicas](read-replicas.md)                   | `connection: { primary, replicas }`: what routes where, `$primary`, the LSN barrier live refreshes wait on, failover.                                                                                                                  |
| [Caching reads](read-cache.md)                      | `cache.reads`: results held per client and evicted by the writes that touch them — what a hit promises, what never caches, what to watch.                                                                                              |
| [Typing application code](typing.md)                | `ClientModel`, `Result`, `CreatePayload`, `Where`, the client types: naming rows, payloads and query pieces outside a query.                                                                                                           |
| [Testing](testing.md)                               | A scratch database per suite, a rolled-back transaction per test, seeds as fixtures, expected errors, `toSQL()` without a DB.                                                                                                          |
| [Deploying against a real server](deployment.md)    | Poolers (PgBouncer's two working configurations), what live queries need from the server, taking request JSON, the settings cosmo pins or checks, search paths, a least-privileged role.                                               |
| [Compatibility](compatibility.md)                   | What 1.0 promises: every export, the options, errors and their `reason`, CLI exit codes, the artifact format, the support windows — and what it leaves out.                                                                            |

## The snippets are checked, and yours to copy

Every code block in these guides, like everything under
[`examples/`](../examples/), is under the Zero-Clause BSD license
([0BSD](../examples/LICENSE)): paste it into your app without keeping a notice.
The guides' prose and cosmo itself are under the
[Apache License 2.0](../LICENSE).

Every `ts` block in these guides is real code against the schema in
[`examples/blog/`](../examples/blog/) (authors, posts, comments; translated and
soft-deletable posts; one custom column of each flavour). `deno task check:docs`
concatenates each guide's blocks into a module and type-checks it, so a guide
cannot drift from the types. Lines a guide shows as rejected carry
`// @ts-expect-error` and fail the check if they ever start compiling. Blocks
that show a fragment of a file rather than runnable code are marked
`<!-- docs-check: skip -->` in the source.
