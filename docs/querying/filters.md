# Querying and writing: Filters (where)

Part of [Querying and writing](README.md).

## Filters (`where`)

Every scalar column takes an operator object. The families that matter here:

| Family          | Operators                                                                                                                                                                                                   |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| String          | `eq`, `neq`, `in`, `notIn`, `lt`/`lte`/`gt`/`gte` (collation order), `contains`, `startsWith`, `endsWith`, `iEq`, `iContains`, `iStartsWith`, `iEndsWith`, `like`, `iLike`, `similarTo`, `length`, `isNull` |
| Number / Date   | `eq`, `neq`, `in`, `notIn`, `lt`, `lte`, `gt`, `gte`, `isNull`                                                                                                                                              |
| `ScalarList<T>` | `eq`, `neq`, `lt`/`lte`/`gt`/`gte` (array order), `contains`, `containedBy`, `overlap`, `length`, `isNull`                                                                                                  |
| `Json<Shape>`   | `as` (which shape to read the value as) plus a `where` typed from that shape; see below                                                                                                                     |

`contains`, `startsWith` and `endsWith` — and their case-insensitive forms
`iContains`, `iStartsWith` and `iEndsWith` — match the text you give them: a
`%`, `_` or `\` in it is a character, so request text can go straight in. So
does `iEq`, case-insensitive equality: `email: { iEq: input }` is the login
lookup. `like`, `iLike` and `similarTo` take _patterns_, where `%` and `_` are
wildcards; never hand them request text, or a search for `%` matches every row:

```ts
const term = '100%'; // from a search box
await client.post.findMany({ where: { title: { iContains: term } } });
```

On a column under a nondeterministic collation (an ICU one with `ks-level2`,
say), the `i…` operators and `iLike` are refused before anything runs: Postgres
has no `ILIKE` there. `eq` already compares under the column's collation —
case-insensitively, for a case-insensitive one — and any other comparison is
`$sql` with an explicit `COLLATE`. Postgres 13–17 refuse `LIKE` there too
(`contains`, `startsWith`, `endsWith`, `like`); 18 runs it.

A plain value is always equality shorthand: `{ title: 'x' }` is
`{ title: { eq: 'x' } }`. A null test is the `isNull` operator, not
`null`/`{ not: null }` — Postgres's three-valued logic makes a dedicated
operator safer than overloading a value position:

```ts
await client.post.findMany({ where: { publishedAt: { isNull: false } } });
// @ts-expect-error null is not a filter value — use isNull
client.post.findMany({ where: { publishedAt: null } });
```

`AND`/`OR`/`NOT` combine conditions with SQL's own semantics for the empty case:
`{}` is true, so `OR: []` matches nothing and `NOT: {}` matches nothing.
`AND`/`OR` take one object or an array; `NOT` takes one object.

```ts
await client.post.findMany({
  where: {
    AND: [
      { publishedAt: { isNull: false } },
      {
        OR: [{ tags: { contains: ['postgres'] } }, {
          tags: { overlap: ['sql', 'orm'] },
        }],
      },
    ],
    NOT: { slug: { eq: 'draft-only' } },
  },
});
```

### `bigint` ids

A `bigserial` or `bigint` column reads as a JavaScript `bigint` (`pull` emits
`Numeric<bigint>`), because a `number` cannot hold every int8. Two things
follow: `JSON.stringify` throws on a row holding one, so serialize with a
replacer (`(_, v) => typeof v === 'bigint' ? String(v) : v`), and an id parsed
from a URL is a `BigInt(…)`, not a `Number(…)`. Every guide's schema uses
`serial`, which reads as `number`; [Postgres types](../postgres-types/README.md)
has the full mapping.

### `ScalarList` and `Json`

Lists filter as a set: `contains` is "has every one of these", `overlap` is "has
any of these".

```ts
await client.post.findMany({ where: { tags: { contains: ['postgres'] } } });
```

`Json<Shape>` columns are filtered by first declaring **how to read** the value
(`as`), then a `where` typed from the column's own declared shape — `Post.meta`
is `Json<{ readingMinutes?: number; cover?: string }>`:

```ts
await client.post.findMany({
  where: {
    meta: {
      as: 'object',
      where: { filter: { key: 'readingMinutes', condition: { gte: 3 } } },
    },
  },
});
client.post.findMany({
  where: {
    meta: {
      as: 'object',
      // @ts-expect-error `readingCount` is not a key of the declared shape
      where: { filter: { key: 'readingCount', condition: {} } },
    },
  },
});
```

### Relation filters

A **to-one** relation (`BelongsTo`/`HasOne`) filters by nesting the related
model's own `where` directly — no `is`/`isNot` wrapper:

```ts
await client.post.findMany({
  where: { Author: { email: { endsWith: '@example.blog' } } },
});
```

A **list** relation (`HasMany`) takes `some`/`every`/`none`, each a `where` on
the related model:

```ts
await client.post.findMany({
  where: { Comments: { none: { body: { contains: 'spam' } } } },
});
await client.author.findMany({
  where: { Posts: { every: { publishedAt: { isNull: false } } } }, // nothing unpublished
});
```

`every` holds when the condition is **true** for every related row (and for a
row with none). A related row whose condition is SQL `NULL` —
`{ stars: { eq: 0
} }` on a note whose `stars` is `NULL` — counts against
`every`, as it counts against `some`; so no row is both `every: p` and `none: p`
unless it has no related rows. Prisma reads that `NULL` as satisfying `every`.

Beside those, a list relation takes `_count` — a plain number for "exactly this
many", the number operators otherwise, and an inner `where`/soft-delete flags to
count only some of the related rows — and `_avg`/`_sum`/`_min`/`_max`, which
compare what the related rows **add up to** rather than how many there are:

```ts
// Posts with three or more comments.
await client.post.findMany({ where: { Comments: { _count: { gte: 3 } } } });
// Authors with no posts at all.
await client.author.findMany({ where: { Posts: { _count: 0 } } });

// Posts whose approved comments average 200+ characters long.
await client.post.findMany({
  where: {
    Comments: {
      _avg: { bodyLength: { gte: 200, where: { body: { contains: '!' } } } },
    },
  },
});
// Authors who have not published since the start of the year.
await client.author.findMany({
  where: { Posts: { _max: { publishedAt: { lt: new Date('2026-01-01') } } } },
});
```

An aggregate over zero rows is SQL's `NULL`, which a comparison never matches —
`_max: { publishedAt: { isNull: true } }` finds "never published"; a comparison
meant to include empty relations needs an explicit `OR`. This and comparing a
filter against another column of the row it filters (`$ref`, `$outer`, `$root`)
are [column references](../column-references/README.md)'s territory.
