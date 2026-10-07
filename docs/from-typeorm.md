# Coming from TypeORM

TypeORM declares the schema on entity classes and keeps it there, with
`synchronize` or its own migrations; cosmo reads the schema from the database
and gives each table a typed interface you extend. The rows are the same: the
twenty-first assessment round ran a TypeORM 0.3 app's nineteen typical queries
both ways over one database, and every result matched on values, except for the
differences this page names. This page is the decorator map, the find-option
reflexes, and what to do with the columns TypeORM encodes itself.

The snippets run against [`examples/blog/`](../examples/blog/): authors, posts
(translated, soft-deletable), comments.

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
```

## Entities into models

Point `cosmo pull` at the database TypeORM built and it writes one base
interface per table ([the schema workflow](schema-workflow.md)); the entry file
extends each with what the database cannot say. Most of an entity arrives on its
own:

| TypeORM                                        | cosmo                                                                                                                                                                                          |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@PrimaryGeneratedColumn()` / `('uuid')`       | `PKey<Auto<Numeric<number>>>` / `PKey<Auto<UUID>>`, pulled.                                                                                                                                    |
| `@Column({ nullable: true })`                  | `Nullable<…>`, pulled.                                                                                                                                                                         |
| `@Column({ unique: true })`                    | `Unique<…>`, pulled. `@Unique(['a', 'b'])` pulls as `Unique<…, 'UQ_4fd0…'>` on both columns: TypeORM's hashed constraint name is the group's label, which never appears in a query.            |
| `@Column({ type: 'enum', enum: [...] })`       | `Enum<…>`, pulled with a union type of the labels.                                                                                                                                             |
| `@Column({ default: … })`                      | `Auto<…>`, pulled: optional in a create.                                                                                                                                                       |
| `@CreateDateColumn()`                          | `Auto<Date>`, pulled — the database default fills it.                                                                                                                                          |
| `@UpdateDateColumn()`                          | `UpdatedAt<Date>` in the entry. TypeORM sets the column in the app, so the pulled type is a plain `Auto<Date>`; the tag makes cosmo stamp it on every update.                                  |
| `@VersionColumn()`                             | `Version<number>` in the entry: `1` on create, `+ 1` on every update, `ifVersion` for an optimistic lock ([timestamps and versions](timestamps-versions.md)). Pulled, it is a required column. |
| `@DeleteDateColumn()`                          | `DeletedAt<Date>` in the entry ([soft delete](soft-delete.md)). `withDeleted: true` keeps its name; `softDelete` is `delete`, `restore` is `restore`.                                          |
| `@ManyToOne` / `@OneToMany`                    | `BelongsTo` / `HasMany`, pulled from the foreign key and named after it: `authorId` gives `Post.Author` and `Author.Posts`.                                                                    |
| `@OneToOne` + `@JoinColumn`                    | `BelongsTo` on the side holding the key, `HasOne` on the other, pulled.                                                                                                                        |
| `@ManyToMany` + `@JoinTable`                   | `HasManyThrough` on both sides, across TypeORM's join table — below.                                                                                                                           |
| `@Tree('closure-table')`                       | The closure table's `id_ancestor` / `id_descendant` keys give `Ancestor` / `Descendant` relations on it.                                                                                       |
| `simple-array`, `simple-json`, a transformer   | A `Codec` in the entry — below.                                                                                                                                                                |
| `cascade: true`                                | Nested writes, asked for per call: `data: { Author: { connect: { where: { id } } } }` — below.                                                                                                 |
| `repository.save(entity)`                      | `create`, `update` or `upsert`, by name: `save` decides by the key, cosmo by the verb.                                                                                                         |
| `dataSource.transaction(async (manager) => …)` | `client.$transaction(async (tx) => …)` ([transactions](transactions.md)).                                                                                                                      |
| `dataSource.query('…', params)`                | `` client.$execute`…` `` — the postgres.js tagged template; or a typed `CustomSql` column ([raw SQL](raw-sql.md)).                                                                             |

Two values read differently, and both are TypeORM's choice: a `date` column is a
`'1815-12-10'` string in TypeORM and a `Date` at UTC midnight in cosmo, and a
`decimal` / `numeric` is a string in both ([Postgres types](postgres-types.md)).

### The join table

TypeORM names a `@JoinTable` after both sides — `post_categories_category`
between `post` and `category` — and `pull` names the relation across it
`<Target>Via<JoinTable>`: `Post.CategoriesViaPostCategoriesCategory`. For the
name the entity used, declare it beside the pulled one in the entry file, with
the pulled relation's parameters
([join tables](schema-workflow.md#join-tables-pull-finds)):

<!-- docs-check: skip -->

```ts
export interface Post extends PostBase {
  Categories: HasManyThrough<
    CategoryBase,
    'id',
    'PostsViaPostCategoriesCategory',
    PostCategoriesCategoryBase,
    'postId' | 'categoryId'
  >;
}
```

### The migrations table

TypeORM's ledger is a table called `migrations` — too common a name for `pull`
to skip unasked, as it skips Prisma's and Knex's. Exclude it in `cosmo.json`:

```json
{ "pull": { "exclude": ["migrations", "typeorm_metadata"] } }
```

TypeORM's migrations are classes, not SQL, so there is nothing to rename: dump
the schema into a first cosmo migration and baseline it
([adopting migrations](migrations.md#adopting-migrations-on-an-existing-database)).
Turn `synchronize` off on the TypeORM side for as long as both run — it would
undo a cosmo migration that TypeORM's entities do not know about.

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
| `Raw((alias) => …)`                               | ``where: { $sql: (col, sql) => sql`…` }`` ([raw SQL](raw-sql.md)).                                                                        |
| `relations: { posts: { comments: true } }`        | `include: { Posts: { include: { Comments: true } } }`, with `where`, `orderBy` and `pageSize` per relation.                               |
| `count({ where })`                                | `count({ where })`.                                                                                                                       |
| `increment({ id }, 'views', 1)`                   | `update({ where: { id }, data: { views: { increment: 1 } } })`.                                                                           |
| QueryBuilder `.groupBy()` with `SUM` / `COUNT`    | `groupBy({ by, _sum, _count, orderBy: { _sum: … } })` ([querying](querying.md)).                                                          |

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
([extensible scalars](extensible-scalars.md#columns-stored-as-an-encoding-codec)):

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
