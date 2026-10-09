# Live queries: What triggers a refresh

Part of [Live queries](README.md).

## What triggers a refresh

A subscription registers a **footprint**: every table its statement reads, which
columns of each, and the equality predicates it filters on. That covers the
model's own table, every included relation's table, join tables of
through-relations, and the shadow tables of translated columns.

When a transaction commits, cosmo matches each of its changes against the
footprints:

- **Table level** is the floor: any change to a footprint table makes the
  subscription a candidate.
- **Equality predicates** narrow it. `where: { postId: 1 }` is not refreshed by
  an insert into `comments` with `post_id = 2`. `in` lists join the index with
  one branch per value; `null` is an indexable value.
- **Column level** drops updates that touch none of the columns the query reads,
  where the old row is visible. A
  [column reference](../column-references/writes.md#live-queries-and-the-cache)
  reads both of its columns, and each hop's table joins the footprint.
- **Included relations** narrow to the result's own rows. A list of posts with
  their comments is refreshed by a comment on a listed post, not by one on a
  post outside the list — and the same holds with the relation's `_count` or a
  projected aggregate (`_max`, …) beside it
  (`include: { Comments: { take: 3 }, _count: { select: { Comments: true } } }`).
  A table reached two ways falls back to table level: two paths to it, a
  self-relation, a `_count` or an aggregate (`_avg`, `_max`, …) used in `where`
  or `orderBy` (it reads the children of every candidate row, not just the
  result's), or a through relation's count beside its embed.

Updates and deletes only expose the columns Postgres includes in the row's
**replica identity** (the primary key by default), so a predicate on another
column cannot always be checked and the subscription stays a candidate. Two CLI
options widen the identity where precision matters:

```sh
# Expose one column on every table that carries it (multi-tenant filters):
pnpm exec cosmo subscription-setup --tenant-key org_id
# Or the whole old row for specific tables:
pnpm exec cosmo subscription-setup --replica-identity-full comments \
  --replica-identity-full posts
```

`--tenant-key` builds its index with `CREATE UNIQUE INDEX CONCURRENTLY`, so the
table keeps taking writes while it builds. A table that already has a unique on
`(pk…, org_id)` — a composite foreign-key target, say — gets that unique as its
identity instead of a second index on the same columns. A build that fails is
dropped and reported, the other tables go on, and the command exits 4; a re-run
retries it. Two `subscription-setup` runs at once (one per replica at boot, say)
take turns instead of failing: the second waits for the first, then finds
nothing to do.

On Postgres 18 a full identity has one condition: every generated column in it
must be published, or Postgres refuses the table's `UPDATE`s and `DELETE`s.
`subscription-setup` publishes stored generated columns, and skips — saying why
— a table with a _virtual_ generated column (18's default kind, which no
publication can carry) or one another publication covers without publishing
generated columns. See
[generated columns](../generated-columns.md#live-queries-see-it-change).

The rule that makes all of this safe: any doubt keeps the subscription in the
candidate set. Over-refreshing costs one query; under-refreshing would show
stale data indefinitely.

Writes through the same client are additionally marked at commit time from the
statement's own row images, so a self-write reaches its subscriptions without
waiting for replication. Writes from anywhere else arrive through the stream.

The publication covers every model table, but a client decodes only the tables
its live queries are actually watching right now: cosmo narrows its own
replication connection to the footprint tables, so a change to anything else is
dropped before its row is parsed, and a table starts being decoded the moment a
subscription registers it. Nothing about refreshes changes — it is the same
test, applied earlier and more cheaply. This applies to the connection cosmo
opens for you (`connection: '<url>'`); hand `createClient` a driver instance you
built yourself and the whole publication is decoded, because that stream may
carry subscribers of your own.

## Throttling

A stale subscription refreshes at most once per **throttle window** and at least
once per window while stale (a trailing-edge throttle, not a debounce, so
sustained writes delay freshness by one window but never starve it). The default
window is 1000 ms.

```ts
const calm = createClient<Models, { langs: 'en' | 'bn'; defaultLang: 'en' }>({
  connection: process.env.DATABASE_URL!,
  metadata,
  custom,
  defaultLang: 'en',
  subscribe: { throttle: 2000, concurrency: 4 },
});

// Per subscription: the object form of `subscribe`.
const hot = calm.comment.count({
  where: { postId: 1 },
  subscribe: { throttle: 250 },
});
```

### Queries over the clock

A live query refreshes when a write could change its answer. A query that reads
the database's clock — `now()` in a `$sql` fragment, a view defined over
`now()`, a `CustomSql` expression such as `run_at <= now()` — changes its answer
as time passes, with no write, so nothing marks it: it would sit on its first
answer. `subscribe: { every }` re-runs it on an interval (ms) as well as on
change. Each tick is a mark like a write's: it opens the throttle window,
coalesces with marks already pending, and a re-run whose result did not change
emits nothing.

<!-- docs-check: no-run -->

```ts
const due = calm.comment.count({
  where: { $sql: (col, sql) => sql`${col('createdAt')} <= now()` },
  subscribe: { every: 5_000 },
});
```

The read cache has the same blind spot: an entry over such a query is served
until its TTL ends ([Read cache](../read-cache.md)).

`concurrency` caps how many refreshes run at once per client (default 8), so a
hot table cannot stampede the pool. Custom app resolvers re-run on every refresh
of a query that selects them; the throttle window is the cost lever there.

Three things cosmo does on its own to keep refreshes cheap: a change the last
refresh already read (its transaction was visible to that statement's snapshot)
never schedules another refresh; a paginated refresh skips `count(*)` when every
change behind it was an update to columns that cannot move the total — an edit
to a row's body, for instance, when the list filters and sorts on other columns;
and when those columns cannot move the row's _position_ either, the refresh
re-reads just that row instead of the whole page (see
[keyed refreshes](errors.md#keyed-refreshes) below). `$metrics().live.deduped`,
`countsReused` and `keyed` show all three at work.
