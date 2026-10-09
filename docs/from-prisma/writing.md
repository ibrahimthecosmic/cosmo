# Coming from Prisma: Writing

Part of [Coming from Prisma](README.md).

## Writing

### Bulk mutations spell their `where`

`updateMany` and `deleteMany` require `where`. Touching every row is an explicit
`where: {}`. Bulk methods resolve to a bare `number`, not `{ count }`.

```ts
const touched: number = await client.comment.updateMany({
  where: { body: { contains: 'spam' } },
  data: { body: '[removed]' },
});
const all: number = await client.comment.deleteMany({ where: {} }); // every row, on purpose
touched + all;
// @ts-expect-error `where` is required on bulk mutations
client.comment.deleteMany({});
```

### Singular mutations take a unique selector

`update`, `delete` and `upsert` take exactly one unique selector: the full
primary key, one `Unique` column, or all columns of one compound unique group,
spelled flat. No operators, no extra conditions (those belong in a bulk
`where`), and no Prisma-style `{ authorId_title: { … } }` synthetic key.

```ts
await client.post.update({
  where: { slug: 'hello-cosmo' },
  data: { tags: ['orm'] },
});
// @ts-expect-error `authorId` is not unique
client.post.update({ where: { authorId: 1 }, data: {} });
```

A column can belong to more than one constraint — a business key beside the
replica-identity index `cosmo subscription-setup --tenant-key` creates, say.
`pull` gives it every label as a union, and each group it names addresses a row
on its own. `''` is the label for "its own single-column unique", so a column
can be both:

```ts
import type { Numeric, PKey, Unique, UniqueWhere } from 'cosmo';

interface Ticket {
  id: PKey<Numeric<number>>;
  workspaceId: Unique<Numeric<number>, 'byNumber' | 'bySlug'>;
  number: Unique<Numeric<number>, 'byNumber'>;
  slug: Unique<string, '' | 'bySlug'>;
}

const numbered: UniqueWhere<Ticket> = { workspaceId: 1, number: 7 };
const slugged: UniqueWhere<Ticket> = { workspaceId: 1, slug: 'ship-it' };
const alone: UniqueWhere<Ticket> = { slug: 'ship-it' };
void [numbered, slugged, alone];
// @ts-expect-error the shared column is half of either group
const _half: UniqueWhere<Ticket> = { workspaceId: 1 };
```

### Nested writes

| Prisma                                           | cosmo                                                                                 |
| ------------------------------------------------ | ------------------------------------------------------------------------------------- |
| `Posts: { create: [ … ] }` (has-many)            | `Posts: { create: { data: [ … ] } }`                                                  |
| `Posts: { createMany: { data } }`                | same `create: { data, skipDuplicates? }`                                              |
| `Author: { connect: { id: 1 } }`                 | `Author: { connect: { where: { id: 1 } } }`                                           |
| `Author: { connectOrCreate: { where, create } }` | `Author: { connect: { where, create } }`                                              |
| `Posts: { connect: [{ id: 1 }, { id: 2 }] }`     | `Posts: { connect: { where: [{ id: 1 }, { id: 2 }] } }`                               |
| `Posts: { set: [ … ] }`, `disconnect`, `delete`  | same names; `set` takes unique selectors, `disconnect`/`delete` take a `where` filter |
| `Author: { disconnect: true }`                   | set the FK column: `authorId: null` (on a nullable FK)                                |
| `Author: { update: { … } }`                      | the bare payload: `Author: { name: 'x' }` updates the related row                     |
| `updateMany` inside a relation                   | `Posts: { update: { where, data } }`                                                  |

```ts
const ada = await client.author.create({
  data: {
    email: 'grace@example.blog',
    name: 'Grace',
    Posts: {
      create: {
        data: [{
          slug: 'from-prisma',
          title: 'From Prisma',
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
    body: 'Welcome',
    Post: { connect: { where: { slug: 'from-prisma' } } },
    Author: { connect: { where: { email: 'grace@example.blog' } } },
  },
});
await client.author.update({
  where: { id: ada.id },
  data: {
    Posts: {
      update: { where: { slug: 'from-prisma' }, data: { tags: ['intro'] } },
    },
  },
});
```

Foreign keys are optional in `create`: pass the raw value (`authorId: 1`) or
wire the row through `connect`, whichever you prefer.

### Row-returning bulk forms are streams

`createManyAndReturn` / `updateManyAndReturn` do not exist. `stream: true` on
any bulk method returns an emitter of the affected rows, one by one inside a
single transaction, and unlocks `select`/`include` on it.

```ts
const stream = client.comment.createMany({
  data: [{ body: 'a', postId: 1, authorId: 1 }, {
    body: 'b',
    postId: 1,
    authorId: 1,
  }],
  stream: true,
  select: { id: true },
});
stream.on('data', (row, index) => console.log(index, row.id));
stream.on('finish', (count, committed) => console.log(count, committed));

// @ts-expect-error a projection on a count is a dead knob
client.comment.createMany({ data: [], select: { id: true } });
```

### Update payloads

Numeric atomics have Prisma's names, `Decimal` columns included: there the
operands are decimal strings, like the values (`{ increment: '0.10' }` where
Prisma takes a `Decimal.js` value), and Postgres does the arithmetic exactly.
Lists add `remove` and `set` next to `push`. A JSON column takes either the
**whole declared shape** — a replacement, so keys the object leaves out are gone
— or **typed patches**, which change one path in place (`jsonb_set`). The shape
is a closed contract: an unknown key is rejected either way, and key deletion is
not offered.

```ts
await client.post.update({
  where: { slug: 'hello-cosmo' },
  data: {
    tags: { remove: 'draft', push: ['published', 'orm'] }, // remove first, then push
    meta: { patch: [{ path: '.readingMinutes', value: 4 }] }, // jsonb_set, path typed from the shape
  },
});
// A whole-document replacement: `readingMinutes` is dropped, not kept.
await client.post.update({
  where: { id: 1 },
  data: { meta: { cover: 'x.png' } },
});
client.post.update({
  where: { id: 1 },
  // @ts-expect-error the shape is closed — no such key to patch
  data: { meta: { patch: [{ path: '.subtitle', value: 'x' }] } },
});
```

`upsert` keeps Prisma's shape (`where`, `update`, `create`). Soft-deletable
models change what `delete` means; see [soft delete](../soft-delete.md).
