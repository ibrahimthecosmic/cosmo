# Coming from TypeORM: Entities into models

Part of [Coming from TypeORM](README.md).

## Entities into models

Point `cosmo pull` at the database TypeORM built and it writes one base
interface per table ([the schema workflow](../schema-workflow/README.md)); the
entry file extends each with what the database cannot say. Most of an entity
arrives on its own:

| TypeORM                                        | cosmo                                                                                                                                                                                             |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@PrimaryGeneratedColumn()` / `('uuid')`       | `PKey<Auto<Numeric<number>>>` / `PKey<Auto<UUID>>`, pulled.                                                                                                                                       |
| `@Column({ nullable: true })`                  | `Nullable<…>`, pulled.                                                                                                                                                                            |
| `@Column({ unique: true })`                    | `Unique<…>`, pulled. `@Unique(['a', 'b'])` pulls as `Unique<…, 'UQ_4fd0…'>` on both columns: TypeORM's hashed constraint name is the group's label, which never appears in a query.               |
| `@Column({ type: 'enum', enum: [...] })`       | `Enum<…>`, pulled with a union type of the labels.                                                                                                                                                |
| `@Column({ default: … })`                      | `Auto<…>`, pulled: optional in a create.                                                                                                                                                          |
| `@CreateDateColumn()`                          | `Auto<Date>`, pulled — the database default fills it.                                                                                                                                             |
| `@UpdateDateColumn()`                          | `UpdatedAt<Date>` in the entry. TypeORM sets the column in the app, so the pulled type is a plain `Auto<Date>`; the tag makes cosmo stamp it on every update.                                     |
| `@VersionColumn()`                             | `Version<number>` in the entry: `1` on create, `+ 1` on every update, `ifVersion` for an optimistic lock ([timestamps and versions](../timestamps-versions.md)). Pulled, it is a required column. |
| `@DeleteDateColumn()`                          | `DeletedAt<Date>` in the entry ([soft delete](../soft-delete.md)). `withDeleted: true` keeps its name; `softDelete` is `delete`, `restore` is `restore`.                                          |
| `@ManyToOne` / `@OneToMany`                    | `BelongsTo` / `HasMany`, pulled from the foreign key and named after it: `authorId` gives `Post.Author` and `Author.Posts`.                                                                       |
| `@OneToOne` + `@JoinColumn`                    | `BelongsTo` on the side holding the key, `HasOne` on the other, pulled.                                                                                                                           |
| `@ManyToMany` + `@JoinTable`                   | `HasManyThrough` on both sides, across TypeORM's join table — below.                                                                                                                              |
| `@Tree('closure-table')`                       | The closure table's `id_ancestor` / `id_descendant` keys give `Ancestor` / `Descendant` relations on it.                                                                                          |
| `simple-array`, `simple-json`, a transformer   | A `Codec` in the entry — below.                                                                                                                                                                   |
| `cascade: true`                                | Nested writes, asked for per call: `data: { Author: { connect: { where: { id } } } }` — below.                                                                                                    |
| `repository.save(entity)`                      | `create`, `update` or `upsert`, by name: `save` decides by the key, cosmo by the verb.                                                                                                            |
| `dataSource.transaction(async (manager) => …)` | `client.$transaction(async (tx) => …)` ([transactions](../transactions/README.md)).                                                                                                               |
| `dataSource.query('…', params)`                | `` client.$execute`…` `` — the postgres.js tagged template; or a typed `CustomSql` column ([raw SQL](../raw-sql.md)).                                                                             |

Two values read differently, and both are TypeORM's choice: a `date` column is a
`'1815-12-10'` string in TypeORM and a `Date` at UTC midnight in cosmo, and a
`decimal` / `numeric` is a string in both
([Postgres types](../postgres-types/README.md)).

### The join table

TypeORM names a `@JoinTable` after both sides — `post_categories_category`
between `post` and `category` — and `pull` names the relation across it
`<Target>Via<JoinTable>`: `Post.CategoriesViaPostCategoriesCategory`. For the
name the entity used, declare it beside the pulled one in the entry file, with
the pulled relation's parameters
([join tables](../schema-workflow/relations.md#join-tables-pull-finds)):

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
([adopting migrations](../migrations/ledger.md#adopting-migrations-on-an-existing-database)).
Turn `synchronize` off on the TypeORM side for as long as both run — it would
undo a cosmo migration that TypeORM's entities do not know about.
