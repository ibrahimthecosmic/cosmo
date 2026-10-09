# Views and partitions

Two schema shapes `cosmo pull` recognizes beyond plain tables: views (read-only
models) and partitioned tables (one model standing in for a whole partition
hierarchy). Neither exists in the blog example, so this guide declares a small
schema of its own, the way
[column references](column-references/column-classes.md#lists-ranges-postgis-vectors-and-search)
and [opaque columns](extensible-scalars/README.md) do. The contracts are
[`specs/views.md`](../specs/views.md),
[`specs/partitions.md`](../specs/partitions.md) and the `pull` parts of
[`specs/cli.md`](../specs/cli.md).

## Views and materialized views

Given a view and a materialized view:

<!-- docs-check: skip -->

```sql
CREATE VIEW author_stats AS
  SELECT a.id AS author_id, a.name, count(p.id) AS post_count
  FROM authors a LEFT JOIN posts p ON p.author_id = a.id
  GROUP BY a.id, a.name;

CREATE MATERIALIZED VIEW trending_posts AS
  SELECT p.id AS post_id, p.slug, count(c.id) AS score
  FROM posts p LEFT JOIN comments c ON c.post_id = p.id
  GROUP BY p.id, p.slug
WITH NO DATA;
```

`pull` introspects both like an ordinary table — same column mapping, same
`COMMENT ON` → JSDoc handling — with one difference: **a view needs no primary
key** to be modeled (an ordinary table without one is skipped). The base
interface it writes carries no special tag; the entry file's `Models`
registration is where a view is marked, wrapping the entry interface in
`View<…>` or `MaterializedView<…>`:

```ts
import type {
  Client,
  MaterializedView,
  ModelEntry,
  Numeric,
  PKey,
  View,
} from 'cosmo';

interface AuthorStats {
  authorId: PKey<Numeric<number>>; // a PKey isn't required, but unlocks cursor mode
  name: string;
  postCount: Numeric<number>;
}

interface TrendingPost {
  postId: PKey<Numeric<number>>;
  slug: string;
  score: Numeric<number>;
}

type Models = {
  authorStats: ModelEntry<View<AuthorStats>>;
  trendingPost: ModelEntry<MaterializedView<TrendingPost>>;
};

declare const client: Client<Models>;
```

### The read-only surface

A view keeps the **full read API** — `findOne`, `findMany` (both pagination
modes), `count`, `aggregate`, `groupBy`, subscriptions — and loses
`create`/`createMany`/`update`/`upsert`/`delete`/`deleteMany` entirely: they are
not typed as rejected, they are absent from the client, so the error reads
"property does not exist" rather than a compile error deep in a query shape.

<!-- docs-check: no-run -->

```ts
const stats = await client.authorStats.findMany({
  where: { postCount: { gte: 5 } },
  orderBy: { postCount: 'desc' },
  pageSize: 10,
});
stats[0]?.postCount;

// @ts-expect-error views have no mutation surface
client.authorStats.create;
```

Cursor pagination and `upsert`-style unique addressing need a `PKey`-tagged
column, exactly as on a table; a view with no natural primary key still works
for offset pagination, aggregation and grouping — only the cursor/unique-where
surface is unavailable on it (`UniqueWhere` collapses to `never`).

### Materialized views: `$refresh` and `ViewNotPopulatedError`

A materialized view additionally gets `$refresh`, mirroring
`REFRESH MATERIALIZED VIEW [CONCURRENTLY]`:

<!-- docs-check: no-run -->

```ts
await client.trendingPost.$refresh();
await client.trendingPost.$refresh({ concurrently: true });

// @ts-expect-error plain views don't refresh
client.authorStats.$refresh;
```

A materialized view created (or left) `WITH NO DATA` has no rows to read.
Querying it fails with `ViewNotPopulatedError` (SQLSTATE 55000), whose message
names the fix — `$refresh()` when cosmo knows which model owns the view, the raw
SQL command otherwise ([errors](errors/README.md)):

```ts
import { ViewNotPopulatedError } from 'cosmo';

try {
  await client.trendingPost.findMany();
} catch (error) {
  if (error instanceof ViewNotPopulatedError) {
    await client.trendingPost.$refresh();
  }
}
```

### Live queries over views

Subscribing on a **materialized view** type-checks like any subscription, but
only ever refreshes when this client's own `$refresh()` runs: matviews carry no
logical-replication events of their own, so an external
`REFRESH MATERIALIZED VIEW` (psql, a cron job, another process) is invisible to
it — a documented limitation, not a bug to work around.

A **plain view** is not publishable (only tables join a publication), but its
base tables are: `cosmo pull` records the tables a view's definition reads —
through nested views, a partition as its root — and a live query on the view
watches each of them whole. Any write to one refreshes it: coarse (an update to
a column the view never selects refreshes it too) but never stale.
`cosmo subscription-setup` publishes a base table no model covers, unless it has
no replica identity (no primary key) — publishing that would make Postgres
refuse every `UPDATE` and `DELETE` on it, so setup names it instead, and a live
query on the view does not see writes to that table.

## Partitioned tables

Given a range-partitioned table:

<!-- docs-check: skip -->

```sql
CREATE TABLE page_views (
  id bigint GENERATED ALWAYS AS IDENTITY,
  occurred_at timestamptz NOT NULL,
  path text NOT NULL,
  user_id integer,
  PRIMARY KEY (id, occurred_at)
) PARTITION BY RANGE (occurred_at);

CREATE TABLE page_views_2026_01 PARTITION OF page_views
  FOR VALUES FROM ('2026-01-01') TO ('2026-02-01');
```

Partition **children never become models** — introspection excludes them, and
`pull` surfaces them only as the parent's `partitions` list in metadata. The
parent is emitted once, with its partitioning column(s) carrying the
`PartitionKey` tag (composable with `PKey`, since Postgres requires a unique
constraint on a partitioned table to include the partition key):

```ts
import type { Nullable, PartitionKey } from 'cosmo';

interface PageView {
  id: PKey<Numeric<number>>;
  occurredAt: PKey<PartitionKey<Date>>;
  path: string;
  userId: Nullable<Numeric<number>>;
}

declare const analytics: Client<{ pageView: ModelEntry<PageView> }>;
```

A schema migrated from before Postgres 11 may instead declare its foreign keys
**on the partitions**, not the parent (partitioned tables couldn't carry a
foreign key before 11, so old schemas — and any `pg_dump`/`pg_restore` of one —
keep that shape). `pull` reads each partition's own foreign keys and, when every
partition agrees on the same target, lifts one relation onto the parent with a
JSDoc line naming where it actually came from; the relation then works like any
other (`include`, filters, aggregates, live queries) because cosmo joins on the
columns and never needs the constraint itself.

### Cross-partition scans vs. pruning

By default, queries against a partitioned model are **unannotated cross-
partition scans** — legal, and sometimes exactly what you want (an admin report,
a global aggregate):

<!-- docs-check: no-run -->

```ts
await analytics.pageView.findMany({ where: { path: '/home' } });
```

Opt into strict pruning with `pruned: true`, which makes the partition-key
column(s) **required** in `where` at compile time — every column, for a
composite partition key — so a query can't accidentally scan every partition:

<!-- docs-check: no-run -->

```ts
await analytics.pageView.findMany({
  pruned: true,
  where: {
    occurredAt: { gte: new Date('2026-01-01'), lt: new Date('2026-02-01') },
    path: '/home',
  },
});

await analytics.pageView.deleteMany({
  pruned: true,
  where: { occurredAt: { lt: new Date('2025-01-01') } }, // retention job
});

// @ts-expect-error `occurredAt` is missing from `where`
analytics.pageView.findMany({ pruned: true, where: { path: '/home' } });
```

`pruned` lives on every `where`-bearing read (`findOne`, `findMany`, `count`,
`aggregate`, `groupBy`) and on the bulk mutations (`updateMany`, `deleteMany`,
`restoreMany`). Singular mutations (`update`, `delete`, `upsert`, `restore`)
tombstone the flag instead of accepting it: they already address one row by a
unique key, and on a partitioned table that key contains the partition column,
so there is nothing left to prune.

```ts
analytics.pageView.update({
  where: { id: 1, occurredAt: new Date('2026-01-01') },
  data: { path: '/x' },
  // @ts-expect-error singular mutations are unique-keyed — pruning is bulk-only
  pruned: true,
});
```

`pruned` proves the predicate **exists**; it does not prove Postgres can
actually prune with it — a non-sargable expression on the partition key still
scans every partition. It is also `never`-typed on a model with no
`PartitionKey` column, so `pruned: false` on an unpartitioned model is a compile
error, same as `pruned: true`.

### Live queries over partitions

`cosmo subscription-setup` publishes the **parent** with
`publish_via_partition_root = true`: Postgres then covers every partition, one
created later included, and the wire events arrive tagged with the parent's
identity — a live query on the partitioned model refreshes on a write to any
leaf, with no special handling at the call site:

<!-- docs-check: no-run -->

```ts
const count = analytics.pageView.count({ subscribe: true });
count.on('data', (n) => {/* … */}); // moves on an insert into any partition
```

Retention is the other half. Logical replication carries row changes, not DDL,
and under `publish_via_partition_root` it drops a `TRUNCATE` of a single leaf —
so detaching, attaching or dropping a partition, or truncating one, would leave
a live query holding rows the table no longer has. For each schema with a
partitioned model, `subscription-setup` installs what turns those into a row
change the stream does carry:

- a small table, `__cosmo_marks`, published beside the models — each insert
  names a table, and every live query on it refreshes;
- a statement-level `AFTER TRUNCATE` trigger on each leaf, `__cosmo_mark_<oid>`;
- the event triggers `__cosmo_partitions_end` (an `ALTER TABLE` on a partitioned
  table — `DETACH` / `ATTACH` — marks its root, and a new partition gets its
  `TRUNCATE` trigger) and `__cosmo_partitions_drop` (a dropped leaf marks its
  root).

The functions run with the definer's rights and never fail the statement that
fired them (a failure is a `WARNING`); a mark row lives a day. Creating an event
trigger takes a superuser: without one, setup says so and installs the rest,
which leaves `DETACH` / `ATTACH` / `DROP` unseen (`reload()` the query after a
retention job) and a partition created later without its `TRUNCATE` trigger
until setup runs again.
