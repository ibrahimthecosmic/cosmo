# Coming from TypeORM: Find options

Part of [Coming from TypeORM](README.md).

## Find options

| TypeORM                                           | cosmo                                                                                                                                     |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `find({ where, relations, order, skip, take })`   | `findMany({ where, include, orderBy, offset, pageSize })`.                                                                                |
| `findOneBy({ id })` / `findOne({ where, order })` | `findOne({ where, orderBy })` — any `where`, the first row or `null`.                                                                     |
| `ILike('%in%')` / `Like('%a%')`                   | `{ iContains: 'in' }` / `{ contains: 'a' }` — the text is matched literally, `%` and `_` included; `{ iLike: '%in%' }` keeps the pattern. |
| `Between(5, 100)`                                 | `{ gte: 5, lte: 100 }`.                                                                                                                   |
| `MoreThan(d)` / `LessThanOrEqual(d)`              | `{ gt: d }` / `{ lte: d }`.                                                                                                               |
| `In([1, 3])` / `Not(In([1, 3]))`                  | `{ in: [1, 3] }` / `{ notIn: [1, 3] }`; `in: []` matches nothing.                                                                         |
| `Not('viewer')`                                   | `{ neq: 'viewer' }`.                                                                                                                      |
| `IsNull()` / `Not(IsNull())`                      | `{ isNull: true }` / `{ isNull: false }`. On a relation, filter its key: `{ authorId: { isNull: true } }`.                                |
| `where: [a, b]`                                   | `where: { OR: [a, b] }`.                                                                                                                  |
| `where: { categories: { name: 'Tech' } }`         | `where: { Categories: { some: { name: 'Tech' } } }` — a to-many relation says which rows must match: `some`, `every` or `none`.           |
| `Raw((alias) => …)`                               | ``where: { $sql: (col, sql) => sql`…` }`` ([raw SQL](../raw-sql.md)).                                                                     |
| `relations: { posts: { comments: true } }`        | `include: { Posts: { include: { Comments: true } } }`, with `where`, `orderBy` and `pageSize` per relation.                               |
| `count({ where })`                                | `count({ where })`.                                                                                                                       |
| `increment({ id }, 'views', 1)`                   | `update({ where: { id }, data: { views: { increment: 1 } } })`.                                                                           |
| QueryBuilder `.groupBy()` with `SUM` / `COUNT`    | `groupBy({ by, _sum, _count, orderBy: { _sum: … } })` ([querying](../querying/README.md)).                                                |

```ts
const page = await client.post.findMany({
  where: { slug: { iContains: 'in' }, id: { gte: 1, lte: 100 } },
  include: { Author: true, Comments: { orderBy: { id: 'asc' } } },
  orderBy: { id: 'asc' },
  offset: 1,
  pageSize: 2,
});
page[0]?.Author.name satisfies string | undefined;

const unpublished = await client.post.count({
  where: { OR: [{ publishedAt: { isNull: true } }, { id: { in: [] } }] },
});
unpublished satisfies number;

const everything = await client.post.findMany({ withDeleted: true });
everything.length;

const byAuthor = await client.comment.groupBy({
  by: ['authorId'],
  _count: true,
  orderBy: { authorId: 'asc' },
});
byAuthor[0]?._count satisfies number | undefined;

// `save` with a relation set: the verb is explicit, the relation a nested
// write by unique key.
const reply = await client.comment.create({
  data: {
    body: 'nice',
    Post: { connect: { where: { slug: 'hello-cosmo' } } },
    Author: { connect: { where: { email: 'ada@example.blog' } } },
  },
});
reply.id satisfies number;
```

## Columns TypeORM encodes

`simple-array` stores `['math', 'poetry']` as the text `'math,poetry'`,
`simple-json` stores JSON in `text`, and a `ValueTransformer` stores whatever
its `to()` returns. The database sees text (or an integer, or a document), so
`pull` types the column as that. Give it the carrier back with a `Codec` in the
entry, and the same encoding in `codecs`
([extensible scalars](../extensible-scalars/encoded-columns.md#columns-stored-as-an-encoding-codec)):

<!-- docs-check: no-run -->

```ts
import type {
  Auto,
  Codec,
  CosmoMetadata,
  ModelEntry,
  Nullable,
  PKey,
  UUID,
} from 'cosmo';

interface UserBase {
  id: PKey<Auto<UUID>>;
  tags: Nullable<string>; // simple-array
  prefs: Nullable<string>; // simple-json
}

interface User extends UserBase {
  tags: Nullable<Codec<'simpleArray', string[]>>;
  prefs: Nullable<Codec<'simpleJson', { theme?: string }>>;
}

declare const typeormMetadata: CosmoMetadata;

const ported = createClient<{ user: ModelEntry<User> }>({
  connection: process.env.DATABASE_URL!,
  metadata: typeormMetadata,
  codecs: {
    // TypeORM's own encoding: '' is [], and an element holding a comma
    // reads back as two — the same text either ORM writes.
    simpleArray: {
      parse: (text) => (text === '' ? [] : text.split(',')),
      serialize: (tags) => tags.join(','),
    },
    simpleJson: {
      parse: (text) => JSON.parse(text),
      serialize: (prefs) => JSON.stringify(prefs),
    },
  },
});

const tagged = await ported.user.findMany({
  where: { tags: { eq: ['math', 'poetry'] } },
});
tagged[0]?.tags satisfies string[] | null | undefined;
```

Both ORMs read and write the same text, so a port can move one query at a time.
A codec column filters by identity only — no `contains` on the text, no sort —
because the stored form orders and matches by its encoding. A column that wants
real operators is a migration to `text[]` or `jsonb`, once nothing writes the
old encoding.
