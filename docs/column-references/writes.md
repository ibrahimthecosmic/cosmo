# Column references: Writes

Part of [Column references](README.md).

## Where references go

References go in a `where`: the query's own, a relation filter's, an include's,
a `_count` select's, and the `where` of `updateMany`, `deleteMany` and the other
bulk verbs. They do not go where a position names one row or one value:

```ts
await client.comment.updateMany({
  where: { createdAt: { lt: { $ref: 'Post.publishedAt' } } },
  data: { body: '[removed: posted before the article]' },
});

await client.post.update({
  // @ts-expect-error a unique selector names one row by value
  where: { id: { $ref: 'authorId' } },
  data: { slug: 'x' },
});
```

Nor in a `cursor`, a JSON filter (a document's `$ref` keys are its own — a JSON
Schema stored in a `Json` column stays data), or a `pruned` query's `where`. In
a unique selector or a cursor, a reference-shaped value that got past the types
is refused at runtime by name, never bound as a parameter. A relation `_count`'s
operand and `having` take them
([Counts and groups](outer-row.md#counts-and-groups)), and so does update data
([Writes](#writes)).

## Writes

An `update` value may name a column of the row it writes — `update`,
`updateMany`, `upsert`'s `update` branch, and nested and belongs-to payloads:

```ts
// Backfill: publish the drafts at the time they were written.
await client.post.updateMany({
  where: { publishedAt: { isNull: true } },
  data: { publishedAt: { $ref: 'createdAt' } },
});
// set published_at = created_at

// Denormalize through a to-one relation: sign each comment with its author.
await client.comment.updateMany({
  where: {},
  data: { body: { $ref: 'Author.name' } },
});
// set body = (select a.name from authors a where a.id = c.author_id limit 1)

// Lists: `push` takes an element or a list, `remove` an element, `set` (or
// the bare value) a whole list.
await client.post.update({
  where: { slug: 'hello' },
  data: { tags: { push: { $ref: 'slug' } } },
});
```

Numeric ops take a numeric column as their operand:
`balance: { increment: { $ref: 'pending' } }` is `balance = balance + pending`.

Every reference reads the row **as it was before the update** — Postgres's own
`SET` rule. `{ a: { $ref: 'b' }, b: { $ref: 'a' } }` swaps two columns;
`updatedAt` and `version` read their old values although cosmo writes them in
the same statement; a hop follows the old foreign key even when the payload
re-points it with `connect`. A translated column reads in the write's `lang`
through the fallback chain, the value a read would return:

```ts
// A slug from each post's Bengali title (its English one where it has none).
await client.post.updateMany({
  where: {},
  data: { slug: { $ref: 'title' } },
  lang: 'bn',
});
```

A NOT NULL column takes only paths that cannot be `NULL`: a non-nullable column,
through required belongs-to relations into models without soft delete — a
soft-deleted parent reads as missing, and a `HasOne` may have no row. The rest
is a compile error; what the types cannot see (a translated column with no
translation, a caller without types) reaches Postgres's `23502` as a
`NotNullViolationError`.

```ts
await client.comment.updateMany({
  where: {},
  // @ts-expect-error a soft-deleted post reads as missing: NULL
  data: { body: { $ref: 'Post.slug' } },
});
```

Data reads its own row only — no `$outer` / `$root` — and a create has no row to
read yet:

```ts
await client.author.create({
  // @ts-expect-error a create is written from values
  data: { email: 'a@example.com', name: { $ref: 'email' } },
});
```

A reference is assigned, not cast: an over-long value for a `varchar(n)` column
raises Postgres's `22001` instead of being truncated the way a cast constant is.
[Validators](../validators.md) refuse references in payloads — a request body
must not choose which column a value is copied from.

## Live queries and the cache

A reference is a read like any other: both columns join the subscription's
footprint, and each hop's table joins it as one more table the predicate reads.
An update to either column, or to a hop target's key or column, refreshes the
query; an update to a column nothing reads does not. An `$outer` in an include's
`where` reads the parent's column for the included rows' shape: an update to it
re-shapes the include without being counted as moving a parent row. A reference
to a translated column counts as reading the shadow table, so a translation
written for a row outside the result can still move that row in
([live queries](../live-queries/refreshes.md#what-triggers-a-refresh)).

In the [statement cache](../../specs/statement-cache.md) a reference is part of
the query's shape: `gt: 5` and `gt: { $ref: 'x' }` are two statements, two paths
are two statements, and one path with different constants elsewhere is one.

## Coming from `$sql`

Before references, comparing two columns meant a [raw predicate](../raw-sql.md):

```ts
await client.post.findMany({
  where: {
    $sql: (col, sql) => sql`${col('updatedAt')} > ${col('publishedAt')}`,
  },
});
```

The reference is checked, completed, reaches through relations, keeps the
statement cache and keeps a live query's footprint precise — a `$sql` predicate
counts every column of its table as read. `$sql` stays for what the blocks
cannot spell: expressions, functions, aggregates.

```ts
await client.$disconnect();
```
