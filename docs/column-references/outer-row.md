# Column references: The enclosing row: $outer and $root

Part of [Column references](README.md).

## Reaching through relations

A path steps through **to-one** relations — `BelongsTo`, `HasOne`,
`HasOneThrough` — and ends on a column:

```ts
// Comments written before their post was published.
await client.comment.findMany({
  where: { createdAt: { lt: { $ref: 'Post.publishedAt' } } },
});

// Comments dated before the post's author even signed up: imported data
// worth a look. Two hops, comment → post → author.
await client.comment.findMany({
  where: { createdAt: { lt: { $ref: 'Post.Author.createdAt' } } },
});
```

`$ref` starts from the row the condition is on. Inside a relation filter that is
the related row:

```ts
// Authors who commented on some post before it was published: `$ref` names
// the comment's columns here, not the author's.
await client.author.findMany({
  where: {
    Comments: { some: { createdAt: { lt: { $ref: 'Post.publishedAt' } } } },
  },
});
```

Each hop reads the related row the way a relation filter reads it:

- a **soft-deleted** row is missing, so a comment on a deleted post has no
  `Post.publishedAt`;
- a **translated** column reads in the query's `lang`, through the fallback
  chain, exactly as a filter on it would;
- a **missing** row anywhere on the path makes the value `NULL`, and the
  comparison is unknown (see [Nulls](column-classes.md#nulls)).

It compiles to a correlated subquery per hop, inside the one statement:

<!-- docs-check: skip -->

```sql
-- comment: createdAt < { $ref: 'Post.publishedAt' }
"t0"."created_at" < (select "t1"."published_at" from "public"."posts" as "t1"
  where "t0"."post_id" = "t1"."id" and "t1"."deleted_at" is null limit 1)
```

The types offer paths of up to two hops. A to-many relation is no hop — a list
has no single value; compare inside `Comments: { some: … }` with
[`$outer`](#the-enclosing-row-outer-and-root) instead — and neither is a
polymorphic one, whose target depends on the row.

## The enclosing row: `$outer` and `$root`

Inside a relation filter, `$ref` is the related row. Two more keys name the rows
around it:

- **`$outer`** — the row one level out: the row a relation filter sits on
  (`some`, `none`, `every`, a to-one filter, each polymorphic arm, a `_count`
  filter's `where`), or the parent row of an include's `where`;
- **`$root`** — the row the `where` filters at its top level, however deep the
  reference sits.

```ts
// Posts their own author commented on.
await client.post.findMany({
  where: { Comments: { some: { authorId: { eq: { $outer: 'authorId' } } } } },
});
// exists (select 1 from comments c where c.post_id = p.id
//            and c.author_id = p.author_id)

// Posts with a comment by someone who signed up after the post went out.
// Inside `Author` the outer row is the comment — `$root` is the post.
await client.post.findMany({
  where: {
    Comments: {
      some: { Author: { createdAt: { gt: { $root: 'publishedAt' } } } },
    },
  },
});

// Posts the author replied to at least twice.
await client.post.findMany({
  where: {
    Comments: {
      _count: { where: { authorId: { $outer: 'authorId' } }, gte: 2 },
    },
  },
});
```

An include's `where`, and a `_count` select's, name their parent row as
`$outer`, and are the top of their own tree — inside a relation filter there,
`$root` is the included row, never the query's:

```ts
// Each post, with only its author's own comments.
await client.post.findMany({
  include: {
    Comments: { where: { authorId: { eq: { $outer: 'authorId' } } } },
    _count: {
      select: {
        Comments: { where: { authorId: { neq: { $outer: 'authorId' } } } },
      },
    },
  },
});
```

A path from `$outer` or `$root` reaches through to-one relations like any other
(`{ $outer: 'Author.createdAt' }`), and a translated column of the outer row
reads in the query's `lang`. Where there is no such row, the reference is a
compile error — and a runtime refusal that says which rows exist there:

```ts
await client.post.findMany({
  where: {
    // @ts-expect-error no row encloses a where's top
    authorId: { eq: { $outer: 'authorId' } },
  },
});
await client.post.findMany({
  include: {
    Comments: {
      where: {
        // @ts-expect-error an include's where is the top of its own tree
        authorId: { eq: { $root: 'authorId' } },
      },
    },
  },
});
```

A nested write's `where` has no outer row either: `$outer` in writes is deferred
([the spec](../../specs/column-refs.md#deferred)).

## Counts and groups

A relation `_count` filter takes a reference as its operand, resolved on the row
the relation sits on. The shorthand is equality, as `_count: 3` is:

```ts
// Posts revised more times than they have comments.
await client.post.findMany({
  where: { Comments: { _count: { lt: { $ref: 'version' } } } },
});
// (select count(*) from comments c where c.post_id = p.id) < p.version

// The count's own `where` names the post as `$outer`; the operand is the
// post's column too.
await client.post.findMany({
  where: {
    Comments: {
      _count: {
        where: { authorId: { neq: { $outer: 'authorId' } } },
        gte: { $ref: 'version' },
      },
    },
  },
});
```

The relation aggregates (`_avg`, `_sum`, `_min`, `_max`) take references the
same way: the operand is the owner row's, and the aggregate's own `where` sees
the related rows, the owner as `$outer`
([relation aggregates](../../specs/relation-aggregates.md)).

```ts
// Comments longer than their post's average comment: the owner is the post,
// `$root` the comment the query filters.
await client.comment.findMany({
  where: {
    Post: {
      Comments: { _avg: { bodyLength: { lt: { $root: 'bodyLength' } } } },
    },
  },
});
// (select avg(c2.body_length)::float8 < c.body_length from comments c2
//  where c2.post_id = p.id)
```

In a `groupBy`'s `having`, a group has no row of its own: `$ref` names a `by`
column or an aggregate of the group's rows — `'_count._all'`,
`'_count.<column>'`, `'_sum.<column>'`, `'_avg.<column>'`, `'_min.<column>'`,
`'_max.<column>'`. Counts, sums and averages compare as numbers; `_min` and
`_max` keep their column's class. There are no hops and no `$outer` / `$root`.

```ts
// Posts with a comment whose body length is not known yet: count(*) counts
// every comment, count(body_length) only the known ones.
await client.comment.groupBy({
  by: ['postId'],
  having: { _count: { _all: { gt: { $ref: '_count.bodyLength' } } } },
});
// having count(*) > count(body_length)

await client.comment.groupBy({
  by: ['postId'],
  having: {
    // @ts-expect-error not a grouped column
    postId: { eq: { $ref: 'authorId' } },
  },
});
```

`$sql` stays for what a reference cannot spell in `having`: arithmetic,
`count(distinct …)`, an aggregate `filter`.
