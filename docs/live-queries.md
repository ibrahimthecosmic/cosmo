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

1. The server runs with `wal_level = logical` (a restart setting).
2. A publication covers the model tables. `cosmo subscription-setup` reads the
   metadata artifact (`cosmo.json#metadata`, so run `cosmo generate` first) and
   creates the publication over every table a model declares, or brings an
   existing one into agreement (`ADD TABLE` / `DROP TABLE`). Re-run it after
   adding a model; the name comes from `cosmo.json#publication`, default
   `cosmo`:

   ```sh
   npx cosmo subscription-setup --url "$DATABASE_URL"
   ```

   Tables no model covers are never decoded for cosmo, and partitioned models
   receive their changes under the parent's name. `--all-tables` creates a
   `FOR ALL TABLES` publication instead (no artifact needed); `--narrow`
   converts such a publication to the table list.

3. The connecting role has the `REPLICATION` privilege (or is a superuser),
   because the client creates and streams from a replication slot itself.

The client verifies the publication lazily, on the first live query, and fails
with the exact command to run if it is missing or does not cover the model's
table. It never creates or alters one: that needs privileges a runtime should
not hold.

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
`select`, and a live query never runs inside `$transaction` (a subscription
outlives any transaction).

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

`added` and `changed` carry whole rows, typed exactly like the ones in `data`.
`removed` carries primary keys only, because the row is gone. The key is always
there even when your projection leaves it out:

```ts
const names = client.post.findMany({
  select: { title: true }, // no `id` in the payload
  pageSize: 20,
  subscribe: true,
});
names.on('delta', ({ removed }) => removed.map((key) => key.id)); // still keyed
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
registration atomically, and emits `loading` followed by fresh `data`. Page
navigation re-queries immediately and moves the registration to the new page.

The paginated surface also exposes `page`, `pageSize`, `pages`, `count`,
`hasNext` and `hasPrev` as properties, updated with every emission.

## Naming the payload type

`SubscriptionData<S>` is the type of a subscription's `data` emission and
`SubscriptionQuery<S>` the query it was opened with. They work for every
surface, which an ad-hoc `S extends Subscription<unknown, infer R>` does not.

```ts
import type { Subscription, SubscriptionData } from 'cosmo';

/** Resolve on the next `data` event. */
// deno-lint-ignore no-explicit-any
function nextData<S extends Subscription<any, unknown>>(
  sub: S,
): Promise<SubscriptionData<S>> {
  return new Promise((resolve) =>
    sub.on('data', (data) => resolve(data as SubscriptionData<S>))
  );
}

const first = await nextData(recent); // { data: …[]; count: number }
console.log(first.count);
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
  where the old row is visible.

Updates and deletes only expose the columns Postgres includes in the row's
**replica identity** (the primary key by default), so a predicate on another
column cannot always be checked and the subscription stays a candidate. Two CLI
options widen the identity where precision matters:

```sh
# Expose one column on every table that carries it (multi-tenant filters):
npx cosmo subscription-setup --tenant-key org_id
# Or the whole old row for specific tables:
npx cosmo subscription-setup --replica-identity-full comments posts
```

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

`concurrency` caps how many refreshes run at once per client (default 8), so a
hot table cannot stampede the pool. Custom app resolvers re-run on every refresh
of a query that selects them; the throttle window is the cost lever there.

Two things cosmo does on its own to keep refreshes cheap: a change the last
refresh already read (its transaction was visible to that statement's snapshot)
never schedules another refresh, and a paginated refresh skips `count(*)` when
every change behind it was an update to columns that cannot move the total — an
edit to a row's body, for instance, when the list filters and sorts on other
columns. `$metrics().live.deduped` and `countsReused` show both at work.

## Errors and reconnects

Two kinds of failure reach the `error` event, and neither is terminal:

- **A refresh failed** (a bad expression, a lost connection mid-statement). The
  subscription stays stale and retries in the next window.
- **The replication stream was lost.** Every registered subscription gets
  exactly one `error` per outage, worded
  `cosmo: replication stream lost (…) — reconnecting; live results lag until the stream is back`
  with the driver's error as `cause`. Recovery is signalled by `data`, not by a
  second event.

What happens after a reconnect depends on the replication slot. By default the
slot is temporary, so transactions committed during the outage are gone and
**every** subscription is marked stale and refreshed. A named slot keeps them
and replays only what was missed; see [Durable slots](durable-slots.md).

Setup failures are different: a missing publication, a slot another client
holds, or a subscribe on a disconnected client throw or emit with an actionable
message and are not retried automatically.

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
