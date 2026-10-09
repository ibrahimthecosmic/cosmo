# Querying and writing: Nested writes

Part of [Querying and writing](README.md).

## Nested writes

A relation's payload nests inside `data` (`create`) or `update`/`upsert`'s
`update`/`create` halves. The verbs available depend on the relation kind:

| Verb                 | On                                                                                            | Does                                              |
| -------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `create`             | any relation                                                                                  | insert a new related row                          |
| `connect`            | any relation                                                                                  | `{ where: UniqueWhere }` — attach an existing row |
| `connect` + `create` | any relation                                                                                  | connect-or-create: `{ where, create }`            |
| `set`                | `HasMany`                                                                                     | replace the whole membership list                 |
| `disconnect`         | `HasMany` (a `where` filter, not a selector)                                                  | detach matching rows                              |
| `update`             | `HasMany` (`{ where, data }`) / `HasOne` (`{ update }`); a `BelongsTo` takes the bare payload | update matching related row(s)                    |
| `delete`             | `HasMany`                                                                                     | delete matching related rows                      |

```ts
const author = await client.author.create({
  data: {
    email: 'grace@example.blog',
    name: 'Grace',
    Posts: {
      create: {
        data: [{
          slug: 'from-scratch',
          title: 'From Scratch',
          body: '…',
          tags: [],
        }],
      },
    },
  },
  include: { Posts: { select: { id: true } } },
});

await client.comment.create({
  data: {
    body: 'Welcome!',
    Post: { connect: { where: { slug: 'from-scratch' } } },
    // connect-or-create: attach an existing author, or make one on the spot.
    Author: {
      connect: {
        where: { email: 'guest@example.blog' },
        create: { email: 'guest@example.blog', name: 'Guest' },
      },
    },
  },
});

await client.author.update({
  where: { id: author.id },
  data: {
    // A `HasMany` update filters the related rows: `{ where, data }`.
    Posts: {
      update: { where: { slug: 'from-scratch' }, data: { tags: ['intro'] } },
      delete: { slug: { eq: 'orphaned-draft' } },
    },
  },
});

await client.post.update({
  where: { slug: 'from-scratch' },
  // A `BelongsTo`/`HasOne` update takes the bare payload in the relation's
  // place: no `update` key.
  data: { Author: { name: 'Grace H.' } },
});
```

### The payload per relation kind

`create` and `connect` take a different shape on each kind of relation — a
to-one relation takes one row, a to-many a list, and a through relation wraps
each row with the join row beside it:

| Relation         | `create`                                                         | `connect`                                                | updating the related row               |
| ---------------- | ---------------------------------------------------------------- | -------------------------------------------------------- | -------------------------------------- |
| `BelongsTo`      | the row: `{ create: { email, name } }`                           | `{ where, create? }` — one selector, one row             | `Author: { name }`, bare               |
| `HasOne`         | the row, as `BelongsTo`                                          | `{ where, create? }`                                     | `{ update: { … } }`                    |
| `HasMany`        | `{ data: [rows], skipDuplicates? }`                              | `{ where: [selectors], create?: [rows] }`                | `{ where, data }`, a filter            |
| `HasManyThrough` | `{ data: [{ relation: row, join?: joinRow }], skipDuplicates? }` | `{ where: [selectors], create?: [{ relation, join? }] }` | `{ where, data: { relation, join? } }` |
| `HasOneThrough`  | `{ relation: row, join? }`                                       | `{ where, create?: { relation, join? } }`                | `{ update: { … } }`                    |

A to-one `create` wrapped like a to-many one —
`Author: { create: { data: {…} } }` — names the stray key in its error
(`unknown query key: data`). A through relation writes the far row and the join
row in one go; `join` carries the join table's own columns (a role, a position)
and may be left out when it has none:

```ts
await client.comment.create({
  data: {
    body: 'First!',
    Post: { connect: { where: { slug: 'from-scratch' } } },
    // A to-one create is the row itself.
    Author: { create: { email: 'new@example.blog', name: 'New' } },
  },
});
```

<!-- docs-check: skip -->

```ts
// A many-to-many through `task_labels` (not in the example schema).
await client.task.create({
  data: {
    title: 'Ship it',
    Labels: {
      create: {
        data: [{ relation: { name: 'urgent' }, join: { pinned: true } }],
      },
      connect: { where: [{ name: 'backend' }] },
    },
  },
});
```

Foreign keys are optional on `create`: pass the raw column (`authorId: 1`) or
wire the row through `connect` — whichever reads better at the call site. One or
the other, on every verb: `authorId` beside `Author` in one payload is refused,
on `create` and on `update` / `upsert` alike, whether `Author` holds a `connect`
or the parent's own fields (whose row the column would decide).

The whole payload is one statement, so it commits whole or not at all, inside a
`$transaction` or not: a `connect` that matches nothing throws `NotFoundError`
and nothing else in the call is kept. The same holds for a to-one `update` (a
`HasOne`, or a `BelongsTo`'s bare payload) with no related row to update — it
throws rather than doing nothing. A `HasMany` `update: { where, data }` is a
filter, and matching no rows is fine.

Filter ops — `disconnect`, `update`, `delete`, and `set`'s detach — see the rows
as they were before the call, so a row created in the same payload is out of
their reach. And one statement can apply only one change to a row: two ops that
reach the same row (a `delete` and an `update` of one post, an `update` and a
`disconnect`) throw a `CosmoError` naming both, and nothing is written. Split
the call, in a `$transaction` if the two must commit together. On a
many-to-many, linking a row (`set` keeping it, `connect`) beside unlinking or
deleting it is such a pair too, while one list naming a row twice (tags picked
twice, `{ id }` and `{ slug }` of one post) links it once.

Nothing nested under a half of the payload that does not run is written: an
`upsert`'s other branch, a connect-or-create's `create` when the row was found,
a row `skipDuplicates` skipped. A `skipDuplicates` row cannot `create` its
`BelongsTo` parent, which is inserted before the row and would stay when the row
is skipped; `connect: { where, create }` says "find the parent or create it",
either way.

**What a write returns is the database after it, foreign-key actions included.**
A delete that a key cascades from (`on delete cascade`, `set null`,
`set default`), or an update of a key an `on update` action follows, changes
rows the database's own way, at the end of the statement. cosmo then reads the
returned rows again, in a second statement inside the same transaction, so
`author.update({ data: { Posts: { delete: {} } }, include: { Comments: true } })`
no longer lists the comments the cascade removed with the posts. A deleted row
is returned as it was, and its relations as they are now. Writes that set off no
action stay one statement. `pull` reads the actions from the database, so re-run
`cosmo pull` and `cosmo generate` after upgrading from 0.16. A trigger that
writes other rows is not seen: query them after the write.

### Atomic update ops

Numeric columns take a plain replacement or an ops object
(`increment`/`decrement`/`multiply`/`divide`) so the database does the
arithmetic — no read-modify-write race:

<!-- docs-check: no-run -->

```ts
import type { Client, Decimal, ModelEntry, Numeric, PKey } from 'cosmo';

interface Product {
  id: PKey<Numeric<number>>;
  stock: Numeric<number>;
  price: Decimal;
}
declare const shop: Client<{ product: ModelEntry<Product> }>;

await shop.product.update({
  where: { id: 1 },
  data: { stock: { decrement: 1 } },
});
// Decimal columns take decimal-string operands, like their values.
await shop.product.update({
  where: { id: 1 },
  data: { price: { increment: '5.00' } },
});
```

`ScalarList` columns get `push`/`remove`/`set` instead of read-modify-write;
`remove` drops every occurrence and applies before `push` when both are given:

```ts
await client.post.update({
  where: { slug: 'hello-cosmo' },
  data: { tags: { remove: 'draft', push: ['published', 'orm'] } },
});
```

`Json<Shape>` columns get `{ patch: [...] }`: an ordered list of typed
`{ path, value }` pairs, applied as chained `jsonb_set` calls — the path is
computed from the column's own declared shape, so only real paths compile:

```ts
await client.post.update({
  where: { id: 1 },
  data: { meta: { patch: [{ path: '.readingMinutes', value: 4 }] } },
});
client.post.update({
  where: { id: 1 },
  // @ts-expect-error the shape is closed — no such key to patch
  data: { meta: { patch: [{ path: '.subtitle', value: 'x' }] } },
});
// Plain assignment is still whole-shape replacement — patch is the partial spelling.
await client.post.update({
  where: { id: 1 },
  data: { meta: { cover: 'x.png' } },
});
```

### The database clock

A date or timestamp column takes the server's clock instead of a value:
`{ now: true }`, or `{ now: { plus } }` offset by a number of milliseconds
(negative for the past). It works in a create or an update, `createMany` and the
bulk verbs included, and writes the same clock cosmo's own `UpdatedAt` stamps
do: `now()`, or its UTC wall clock or day for a naive `timestamp` or a `date`.
Use it wherever a stamp is later compared with the database's clock, since a
host's `new Date()` and the server's `now()` drift apart:

```ts
await client.post.update({
  where: { id: 1 },
  data: { publishedAt: { now: true } },
});
// Scheduled a minute ahead.
await client.post.update({
  where: { id: 2 },
  data: { publishedAt: { now: { plus: 60_000 } } },
});
client.post.update({
  where: { id: 1 },
  // @ts-expect-error the offset is milliseconds, a number
  data: { publishedAt: { now: { plus: '1 minute' } } },
});
```

A validator refuses it: the clock is the server code's choice, not a request
body's ([Validating payloads](../validators.md)).
