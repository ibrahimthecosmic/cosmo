# Live queries

`subscribe: true` turns any read into a **live query**: the query runs once,
answers, and then re-runs whenever a committed transaction could have changed
its result, emitting the full result each time. Nothing is patched or diffed
client-side; the database re-answers the question, and cosmo only decides
_which_ queries to re-ask and _when_.

This guide is the practical side. The contract is
[`specs/subscriptions.md`](../specs/subscriptions.md); the snippets run against
the schema in [`examples/blog/`](../examples/blog/) and are type-checked by
`deno task check:docs`.

## Prerequisites

Live queries ride Postgres logical replication through cosmo's driver fork.
Three things have to be true before the first `subscribe`:

1. The server is Postgres 13 or newer and runs with `wal_level = logical` (a
   restart setting).
2. A publication covers the model tables. `cosmo subscription-setup` reads the
   metadata artifact (`cosmo.json#metadata`, so run `cosmo generate` first) and
   creates the publication over every table a model declares, or brings an
   existing one into agreement (`ADD TABLE` / `DROP TABLE`). Re-run it after
   adding a model; the name comes from `cosmo.json#publication`, default `cosmo`
   — and `cosmo generate` records it in the artifact, so the client reads the
   same name without being told twice:

   ```sh
   pnpm exec cosmo subscription-setup --url "$DATABASE_URL"
   ```

   Tables no model covers are never decoded for cosmo, and partitioned models
   receive their changes under the parent's name. `--all-tables` creates a
   `FOR ALL TABLES` publication instead (no artifact needed); `--narrow`
   converts such a publication to the table list.

3. The connecting role has the `REPLICATION` privilege (or is a superuser),
   because the client creates and streams from a replication slot itself —
   unless it runs in **relay mode**, where one `cosmo relay` process holds the
   only slot and the apps need no replication privilege at all
   ([The relay](relay.md)).

The client verifies the publication lazily, on the first live query, and fails
with the exact command to run if it is missing or does not cover the model's
table. That failure is an `error` event, so attach a listener
(`sub.on('error', …)`); a live query nobody listens to prints its first error
and counts the rest in `$metrics().live.unheardErrors`. It never creates or
alters one: that needs privileges a runtime should not hold. Membership follows
the table, not its name: a migration that drops and recreates a table takes it
out of the publication, and live queries already open on it receive nothing
until it is back (reads keep working). A new `subscribe` on such a table fails
with the same command; `cosmo migrate` runs the reconcile for you on every run
([migrations](migrations.md)) — a re-run repairs what a failed deploy left — and
the open queries resume with the next change.

You do not normally pass the publication name to `createClient`: it comes from
the artifact `cosmo generate` emitted, which took it from `cosmo.json`. Set
`subscribe: { publication }` only to override that for one deployment.

## Opening a live query

Every read method accepts `subscribe`. The return type changes from a promise to
an event-emitting **subscription**; there is nothing to await.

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
  },
);

const recent = client.comment.findMany({
  where: { postId: 1 },
  include: { Author: { select: { name: true } } },
  orderBy: { createdAt: 'desc' },
  pageSize: 20,
  subscribe: true,
});

recent.on('loading', () => console.log('fetching…'));
recent.on('data', ({ data, count }, last) => {
  // `data` is the current page, typed from the query; `count` the total.
  console.log(`${data.length} of ${count} comments`, last ? '' : '(more soon)');
  for (const comment of data) console.log(comment.Author.name, comment.body);
});
recent.on('error', (error) => console.error(error));
```

`findOne`, `count` and `aggregate` subscriptions emit their result directly.
`findMany` and `groupBy` emit `{ data, count }` and add page navigation; a
cursor-mode `findMany` emits `{ data }` and adds `next()`/`prev()` over
`endCursor`/`startCursor`.

```ts
const total = client.comment.count({ where: { postId: 1 }, subscribe: true });
total.on('data', (n) => console.log(`${n} comments`));

const latest = client.post.findOne({
  where: { slug: 'hello-cosmo' },
  select: { title: true, tags: true },
  subscribe: true,
});
latest.on('data', (post) => console.log(post?.title, post?.tags));

const byAuthor = client.comment.groupBy({
  by: ['authorId'],
  _count: true,
  orderBy: { authorId: 'asc' },
  subscribe: true,
});
byAuthor.on('data', ({ data }) => {
  for (const group of data) console.log(group.authorId, group._count);
});
```

`subscribe` is top level only. It is rejected inside `include` / nested
`select`, and a live query never runs inside `$transaction`: a subscription
outlives any transaction, so `subscribe` on a transaction's client throws
(`invalid-state`) — open it on the root client.

## The events

| Event     | Payload                               | When                                                                                                        |
| --------- | ------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `loading` | –                                     | Before the initial run, and after `patch()`.                                                                |
| `data`    | the full result, `last: boolean`      | After the initial run, after every refresh whose result changed, after `reload()`/`patch()`/page navigation |
| `error`   | `Error`                               | A refresh failed, or the replication stream was lost (once per outage; see below).                          |
| `patch`   | the new query                         | After `patch()` swapped the query.                                                                          |
| `destroy` | –                                     | After `destroy()`; no further events.                                                                       |
| `delta`   | `{ added, changed, removed }`, `last` | Right after every `data`, on the two row surfaces, while a `delta` listener is attached.                    |

Two details of `data` matter for a UI:

- **`last` is the settled marker.** `true` means no further refresh is scheduled
  at emit time. `false` means another throttle window is already pending, so a
  renderer may skip this emission and wait for the settled one.
- **Unchanged results are suppressed.** A refresh whose payload is identical to
  the last emitted one emits nothing, unless that last emission was non-settled
  (so a UI waiting for `last: true` always gets it). The initial run,
  `reload()`, `patch()` and page navigation always emit.
  `createClient({ subscribe: { emitUnchanged: true } })` turns suppression off
  for a client, which is useful when counting refreshes in tests.

## What moved: the `delta` event

`data` always carries the whole result. When you are forwarding that result to
your own clients, what you usually want next is the difference. The two row
surfaces — offset and cursor `findMany` — emit a `delta` right after every
`data`:

```ts
const feed = client.comment.findMany({
  where: { postId: 1 },
  orderBy: { createdAt: 'desc' },
  pageSize: 20,
  subscribe: true,
});

feed.on('delta', ({ added, changed, removed }, last) => {
  for (const comment of added) console.log('new', comment.body);
  for (const comment of changed) console.log('edited', comment.body);
  for (const key of removed) console.log('gone', key.id);
  if (last) console.log('settled');
});
```

`added` and `changed` carry whole rows, typed like the ones in `data`. `removed`
carries primary keys only, because the row is gone. The key is always there even
when your projection leaves it out — in `removed`, and in every `added` and
`changed` row, so a copy keyed by it applies a delta exactly (`data` stays your
projection):

```ts
const names = client.post.findMany({
  select: { title: true }, // no `id` in `data`
  pageSize: 20,
  subscribe: true,
});
const byId = new Map<number, string>();
names.on('delta', ({ added, changed, removed }) => {
  for (const row of [...added, ...changed]) byId.set(row.id, row.title);
  for (const key of removed) byId.delete(key.id);
});
```

Four things are worth knowing:

- **It costs nothing until you listen.** cosmo tracks the previous result only
  while a `delta` listener is attached, and it keeps primary keys and content
  hashes, never rows. The first delta a listener sees lists every current row as
  `added`, since there is no earlier baseline.
- **A suppressed emission reports nothing.** A refresh whose payload is
  unchanged emits neither `data` nor `delta`.
- **Navigation reads as a swap.** `jump()`, `next()`, `patch()` and `reload()`
  always emit, so moving to page 2 reports page 1's keys as `removed` and page
  2's rows as `added` — apply it and your copy is correct.
- **Only row lists have it.** `findOne`, `count`, `aggregate` and `groupBy`
  carry no `delta`; a single row, a number and a page of groups have no row
  identity to diff. The event is absent from those types, so reaching for it is
  a compile error rather than a silent no-op.

## Controlling a subscription

```ts
recent.reload(); // refresh now, outside the throttle window
recent.patch({ where: { postId: 2 }, orderBy: { createdAt: 'asc' } }); // new filter/order
recent.jump(3); // paginated surfaces: jump / next / prev / first / last
recent.destroy(); // deregister; emits `destroy`
```

`patch()` takes the query minus its projection (`select`/`include`/`omit`) and
minus `subscribe`. It re-validates the query at runtime, recompiles, swaps the
registration atomically, and emits `loading` followed by fresh `data`. A patch
is for filter and order: a paginated surface keeps its `pageSize` (a cursor
surface its `take`) and goes back to the first page, since the old position
means nothing under a new filter. Pass `page`/`pageSize` to set them. Page
navigation re-queries immediately and moves the registration to the new page.

The paginated surface also exposes `page`, `pageSize`, `pages`, `count`,
`hasNext` and `hasPrev` as properties, updated with every emission.

Every surface keeps its last emission: `current` is the last `data` payload
(`undefined` before the first), and `latest()` resolves with it at once — or,
before the first, with the first one; it rejects on an `error` before that, and
when the subscription is destroyed first. A backend fanning one live query out
to late joiners (an SSE endpoint per request) starts each from `current`, and
does not have to cache the emission itself.

```ts
const thread = client.comment.findMany({
  where: { postId: 1 },
  orderBy: { createdAt: 'desc' },
  pageSize: 20,
  subscribe: true,
});
const snapshot = await thread.latest(); // { data: …[]; count: number }
const same = thread.current; // the same payload, or undefined before the first
```

## Naming the payload type

`SubscriptionData<S>` is the type of a subscription's `data` emission and
`SubscriptionQuery<S>` the query it was opened with. They work for every
surface, which an ad-hoc `S extends Subscription<unknown, infer R>` does not.

```ts
import type { Subscription, SubscriptionData } from 'cosmo';

/** Resolve on the next `data` event — after a write, say. (The current one
 * is `sub.current`, or `await sub.latest()`.) */
// deno-lint-ignore no-explicit-any
function nextData<S extends Subscription<any, unknown>>(
  sub: S,
): Promise<SubscriptionData<S>> {
  return new Promise((resolve) =>
    sub.once('data', (data) => resolve(data as SubscriptionData<S>))
  );
}

const first: SubscriptionData<typeof thread> = await thread.latest();
console.log(first.count);
const following = nextData(thread); // resolves on the next refresh
```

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
  [column reference](column-references.md#live-queries-and-the-cache) reads both
  of its columns, and each hop's table joins the footprint.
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
[generated columns](generated-columns.md#live-queries-see-it-change).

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
until its TTL ends ([Read cache](read-cache.md)).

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
[keyed refreshes](#keyed-refreshes) below). `$metrics().live.deduped`,
`countsReused` and `keyed` show all three at work.

## Keyed refreshes

When a live query is invalidated, cosmo normally re-runs its whole statement.
For the most common write in a live application — editing a row the result
already shows — it does something cheaper instead. If every change behind the
refresh was an update to a row the last emission held, and none of the columns
that changed decide **which** rows the query returns or **in what order**, then
the row set cannot have moved. cosmo re-reads just those rows by primary key and
splices them into the result it already had.

You do not ask for this; it happens when it is provably safe. What you see is a
much smaller statement:

```sql
-- instead of the whole page, its includes and its count(*):
select … from "posts" as "t0" … where ("t0"."author_id" = $1) and "t0"."id" = any($2)
```

`$metrics().live.keyed` counts the refreshes that took this path.

### When it applies

- **The surface is `findOne` or an offset `findMany`.** Cursor windows are
  excluded, because `hasNext` and the window edges depend on rows just outside
  the window that a splice never sees. `count`, `aggregate` and `groupBy` have
  no rows to splice.
- **The changed columns are display columns.** A column your query filters on,
  sorts by, or counts through is a _placing_ column; changing one may move the
  row, so the full statement runs. Editing a title while the list filters on
  `authorId` and sorts by `createdAt` is the case this was built for.
- **cosmo can see what changed.** That needs both row images, which replication
  carries only under `REPLICA IDENTITY FULL`:

  ```sh
  pnpm exec cosmo subscription-setup --replica-identity-full posts \
    --replica-identity-full comments
  ```

  Writes through this client ship whole images of their own, but replication
  delivers the same transaction moments later and a refresh answers every change
  pending when it starts — so on a table without a full identity that second
  copy still forces the whole statement. In practice this is a full-identity
  feature.

- **The row is on the current page.** A marked row the result did not hold falls
  back to the full statement rather than guessing whether it could enter.
- **The query has no `distinct`**, where which row represents a group is not a
  property of that row alone.

Anything else — an insert, a delete, a truncate, a change on an included table,
a `reload()`, a reconnect — runs the full statement, as before.

### What it costs

cosmo holds the rows of the last emission for a query that could use this path.
That is the one place the live machinery keeps rows, and it is bounded:

```ts
const bounded = createClient<Models, { langs: 'en' | 'bn'; defaultLang: 'en' }>(
  {
    connection: process.env.DATABASE_URL!,
    metadata,
    custom,
    defaultLang: 'en',
    subscribe: { keyedRefreshCap: 200 }, // rows; 0 turns keyed refreshes off
  },
);
bounded.$metrics().live.keyed;
```

The default is 1000 rows per subscription. A result larger than the cap is not
retained and always refreshes in full, so an unbounded `findMany` over a big
table costs nothing extra.

## Errors and reconnects

Two kinds of failure reach the `error` event, and neither is terminal:

- **A refresh failed** (a bad expression, a lost connection mid-statement, a
  server `statement_timeout`). The subscription stays stale and retries: after
  one window at first, then waiting twice as long after each consecutive
  failure, up to 30 seconds. `error` fires once for the streak (again only if
  the error changes), and the `data` that follows a successful retry ends it.
  `patch()` starts over; `$metrics().live.refreshErrors` counts every attempt.
  One failure is not retried on a timer, because waiting cannot fix it: a result
  past the 256 MB cap below (`CosmoError`, reason `result-too-large`). The query
  runs again on the next write to its tables (which may have shrunk it),
  `patch()`, a page move or `reload()`.
- **The replication stream was lost.** Every registered subscription gets
  exactly one `error` per outage, worded
  `cosmo: replication stream lost (…) — reconnecting; live results lag until the stream is back`
  with the driver's error as `cause`. Recovery is signalled by `data`, not by a
  second event.

What happens after a reconnect depends on the replication slot. By default the
slot is temporary, so transactions committed during the outage are gone and
**every** subscription is marked stale and refreshed. A named slot keeps them
and replays only what was missed; see [Durable slots](durable-slots.md). A
client in relay mode gets the same two outcomes from the relay — replay from its
buffer, or a reset when history is gone — with the error worded
`cosmo: relay connection lost (…)`; see [The relay](relay.md).

Setup failures are different: a missing publication, a slot another client
holds, or a subscribe on a disconnected client throw or emit with an actionable
message and are not retried automatically. The two a server refuses for a
setting or a grant are said once too, and counted in
`$metrics().live.setupFailures`:

- `wal_level` below `logical` — the message names the setting and its managed
  spellings (`rds.logical_replication` on RDS and Aurora,
  `cloudsql.logical_decoding` on Cloud SQL); it takes a server restart.
- a role without `REPLICATION` — the message names `ALTER ROLE … REPLICATION`,
  or a [relay](relay.md), which streams for apps that hold no such grant.

cosmo keeps trying the stream quietly in the background; once the setting or
grant is fixed, the next attempt gets through and every live query refreshes,
with no restart of the app. `cosmo subscription-setup` refuses a server whose
`wal_level` is not `logical`, so the first of these shows up at setup time.

Two more pass on their own, and cosmo retries them in the background on the
stream's backoff (50 ms doubling to 1 s) while any live query is open, counting
each failed start in `setupFailures`:

- every replication slot in use (`max_replication_slots`) — other consumers
  (Debezium, another app's stream, an idle slot nobody dropped) hold them all;
  `pg_replication_slots` lists them. The stream starts on the next one freed. A
  [relay](relay.md) lets many apps share one slot.
- no walsender free (`max_wal_senders`), or a lost connection — worded as
  `replication stream lost`.

A new `subscribe` meanwhile tries the start again at once; it never replays the
earlier failure.

If nothing listens for `error`, the first one per live query is printed with
`console.error`, and every one is counted in `$metrics().live.unheardErrors`. A
one-process test sees its own writes refresh even when the stream never started,
so listen for `error` in anything you deploy.

## Shutting down

```ts
await client.$disconnect();
```

`$disconnect()` destroys every live subscription of the client (each emits
`destroy`), stops the replication consumer, and ends the connection pool when
the client was created from a URL. A process with nothing else open then exits
on its own. A named replication slot is kept; a caller-supplied driver instance
is never ended.

## Limitations worth knowing

- **A live result rides one `jsonb` value**, which Postgres caps at 256 MB
  (268,435,455 bytes) — the whole result of a live query, paged or not, as JSON.
  Thirty rows of 10 MB each read fine through an awaited `findMany` (top-level
  columns ride the native transport) and fail as a live query, with a
  `CosmoError` of reason `result-too-large`. `select` the large columns out of
  the live query, take a smaller page, or read the large values on their own.
  The same cap holds for an include, awaited or live: a value over 256 MB, or a
  to-many include whose rows together pass it.
- **Materialized views** are outside logical replication. A subscription on one
  refreshes when `$refresh()` is called through this client and is blind to
  refreshes from elsewhere.
- **Deltas describe, they do not replace.** Every `data` still carries the whole
  result; the `delta` beside it says what moved. For a large feed, use cursor
  pagination and keep the window small.
- **One stream per client.** A consumer that stalls in a `data` handler delays
  invalidation for every subscription on the client; keep handlers quick and
  push work onto your own queue.
- **Two identical subscriptions** share one statement execution per refresh but
  remain independent emitters; destroying one leaves the other live. A
  subscription created while its twin's statement is still running joins that
  statement instead of issuing its own, so a page mounting many identical live
  queries costs one query.
