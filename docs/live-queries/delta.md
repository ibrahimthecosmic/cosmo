# Live queries: What moved: the delta event

Part of [Live queries](README.md).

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
