# Live queries: Prerequisites

Part of [Live queries](README.md).

## Prerequisites

Live queries ride Postgres logical replication through cosmo's driver fork.
Three things have to be true before the first `subscribe`:

1. The server is Postgres 18 or newer and runs with `wal_level = logical` (a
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

   `--check` asks instead of doing: it changes nothing, prints one line per gap
   (`wal_level`, the publication, a model table it lacks, a table without a
   replica identity, and, with a [tenant key](../tenancy/declaring.md), a table
   whose identity does not hold it yet) and exits 1 when there is one, 0 when
   live queries can stream — the question to ask before the first `subscribe`,
   in a deploy step or by hand:

   ```sh
   pnpm exec cosmo subscription-setup --check
   ```

   Tables no model covers are never decoded for cosmo, and partitioned models
   receive their changes under the parent's name. `--all-tables` creates a
   `FOR ALL TABLES` publication instead (no artifact needed); `--narrow`
   converts such a publication to the table list.

3. The connecting role has the `REPLICATION` privilege (or is a superuser),
   because the client creates and streams from a replication slot itself —
   unless it runs in **relay mode**, where one `cosmo relay` process holds the
   only slot and the apps need no replication privilege at all
   ([The relay](../relay/README.md)).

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
([migrations](../migrations/README.md)) — a re-run repairs what a failed deploy
left — and the open queries resume with the next change.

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
