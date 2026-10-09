# Coming from Kysely

Kysely builds SQL one clause at a time — `selectFrom().where().orderBy()`, an
expression builder for the rest — and types each step against a hand-written
`DB` interface. cosmo describes a query as one object per verb, typed from a
schema `cosmo pull` reads out of the database. The fourteenth assessment round
ported 38 idiomatic Kysely queries over an issue tracker and diffed the values:
27 came back identical, the rest differ in the ways this page lists. Where the
values differ at all it is the types: `pg` returns `int8` and `count(*)` as
strings, cosmo as `bigint` and `number`.

The snippets run against [`examples/blog/`](../examples/blog): authors, posts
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

## Schema and workflow

| Kysely                                            | cosmo                                                                                                                                               |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| A hand-written `DB` interface (or kysely-codegen) | `cosmo pull` writes the base interfaces from the database; your entry file extends them ([the schema workflow](schema-workflow/README.md)).         |
| `Generated<T>`, `ColumnType<S, I, U>`             | `Auto<T>` for a column the database fills; `Json<T>`, `Hidden<T>`, `DeletedAt`, `Version` and the rest add the semantics a type cannot hold.        |
| `new Kysely<DB>({ dialect })`                     | `createClient<Models>({ connection, metadata })`.                                                                                                   |
| `Migrator` + `FileMigrationProvider`              | `cosmo migrate`: SQL files and a checksummed ledger ([migrations](migrations/README.md)); `cosmo migrate baseline` adopts a database that has them. |
| `db.transaction().execute(async (trx) => …)`      | `client.$transaction(async (tx) => …)`, with isolation, `retry` and savepoints ([transactions](transactions/README.md)).                            |
| ``sql`…`.execute(db)``                            | `` client.$execute`…` `` — the postgres.js tagged template.                                                                                         |

## Queries that port directly

| Kysely                                                          | cosmo                                                                                                     |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `if (q) b = b.where(…)` — a builder grown conditionally         | `where: { ...(q ? { … } : {}) }` — an `undefined` value is refused, naming its path, rather than dropped. |
| `eb.or([…])`, `eb.and([…])`                                     | `OR: […]`, `AND: […]` (or the keys of one object).                                                        |
| `innerJoin` / `leftJoin` for a to-one row                       | `select: { Author: { select: { … } } }` — nested, `null` where a left join would give nulls.              |
| `jsonArrayFrom(…)` / `jsonObjectFrom(…)`                        | `include` / `select` of the relation, with `where`, `orderBy` and `pageSize` per relation.                |
| `exists(selectFrom(…).whereRef(…))`                             | `{ Comments: { some: { … } } }` (`none`, `every`).                                                        |
| `where('id', 'in', selectFrom(…))`                              | A relation filter: `{ Author: { … } }`.                                                                   |
| `groupBy` + `having(eb.fn.countAll(), '>', n)`                  | `groupBy({ by, _count: true, having: { _count: { _all: { gt: n } } } })`.                                 |
| `distinctOn('postId')`                                          | `distinct: ['postId']`.                                                                                   |
| `orderBy('c', (ob) => ob.desc().nullsLast())`                   | `orderBy: { c: { dir: 'desc', nulls: 'last' } }`.                                                         |
| `'tags', '@>', sql\`array[…]\``                                 | `tags: { contains: ['…'] }`.                                                                              |
| ``sql`meta->>'k'`, '=', v``                                     | `meta: { as: 'object', where: { filter: { key: 'k', condition: { eq: v } } } }`.                          |
| A related count in the projection, or `orderBy(eb.fn.count(…))` | `select: { _count: { select: { Comments: true } } }`; `orderBy: { Comments: { _count: 'desc' } }`.        |
| `onConflict((oc) => oc.columns(…).doUpdateSet(…))`              | `upsert` (one row) or `createMany({ data, onConflict: { target, update } })`.                             |
| `set((eb) => ({ n: eb('n', '+', 1) }))`                         | `data: { n: { increment: 1 } }`.                                                                          |
| `updateTable(…).from(…)` / `deleteFrom(…).where('x', 'in', …)`  | `updateMany` / `deleteMany` with a relation filter in `where`.                                            |
| `forUpdate().skipLocked()`                                      | `lock: { mode: 'update', skipLocked: true }`, inside a `$transaction`.                                    |
| `with('x', …).selectFrom('x')`                                  | `client.post.$raw((sql) => sql\`with x as (…) select * from x\`, { … })` ([raw SQL](raw-sql.md)).         |
| ``where(sql`lower(email)`, '=', v.toLowerCase())``              | `email: { iEq: v }`.                                                                                      |

```ts
const search: string | undefined = 'cosmo';
const authored = await client.post.findMany({
  where: {
    ...(search === undefined ? {} : { title: { iContains: search } }),
    OR: [{ publishedAt: { isNull: true } }, { tags: { contains: ['meta'] } }],
    Comments: { some: { body: { contains: 'Nice' } } },
  },
  select: {
    slug: true,
    Author: { select: { name: true } },
    _count: { select: { Comments: true } },
  },
  orderBy: { publishedAt: { dir: 'desc', nulls: 'last' }, slug: 'asc' },
});
authored[0]?.Author.name;

const busy = await client.comment.groupBy({
  by: ['postId'],
  _count: true,
  having: { _count: { _all: { gt: 1 } } },
});
busy[0]?._count;

await client.post.updateMany({
  where: {
    Author: { email: 'ada@example.blog' },
    publishedAt: { isNull: true },
  },
  data: { tags: { push: 'draft' } },
});
```

## Ordering

`orderBy` is one object, and its key order is the sort order — a chain of
`.orderBy()` calls becomes one value; an array is refused. A raw expression goes
under `$sql`, which takes its direction (`dir`) beside the expression:

```ts
await client.post.findMany({
  orderBy: {
    $sql: {
      expr: (col, sql) =>
        sql`case when ${col('publishedAt')} is null then 0 else 1 end`,
      dir: 'asc',
    },
    slug: 'asc',
  },
});
```

## Keyset tokens

A Kysely API hands out `(created_at, id)` and pages with
`eb(eb.refTuple('created_at', 'id'), '<', eb.tuple(a, b))`. The cosmo spelling
is a value cursor: the order's keys and the primary key, as the last row held
them, and the page starts strictly after them — whether or not that row still
exists. `cursorOf` makes it one string that survives JSON with every value
exact, a timestamp's microseconds included
([querying](querying/pagination.md#pagination)):

```ts
const first = await client.post.findMany({
  orderBy: { slug: 'desc', id: 'desc' },
  pageSize: 2,
  select: { id: true, slug: true },
});
const token = client.post.cursorOf({ slug: first[1].slug, id: first[1].id });
const second = await client.post.findMany({
  cursor: { after: token },
  take: 2,
  orderBy: { slug: 'desc' }, // the walk appends `id: 'desc'` itself
  select: { id: true, slug: true },
});
second.length;
```

## `.returning()`

The counting forms — `createMany`, `updateMany`, `deleteMany` — return how many
rows they touched. `stream: true` with a `select` returns the rows instead:
await it for the array (Kysely's `.returning().execute()`), iterate it with
`for await`, or listen to its events.

```ts
const created = await client.comment.createMany({
  data: [{ postId: 1, authorId: 1, body: 'From Kysely' }],
  stream: true,
  select: { id: true, createdAt: true },
});
created[0].createdAt; // a Date; an `int8` column would read as a bigint
```

## What needs a column, or has no verb

- **A computed projection** — `coalesce(display_name, email)`, an aggregate with
  `filter (where …)`, `date_trunc('week', created_at)` as a group key: declare
  it once as a `CustomSql` column in the entry file and select it, filter on it,
  group by it (an argless one) — ([custom columns](custom-columns/README.md)).
  `$sql` adds predicates and order expressions, not output columns.
- **Window functions** — `rank() over (partition by …)` has no form; `$raw`
  replaces the root table's source but returns the model's own columns. Read it
  through `$execute`, or a view the schema pulls.
- **`insert … select`** — no verb copies rows server-side: `$execute` it, or
  read and `createMany` (two round trips, rows through the app).
- **`is distinct from`** — spelled
  `OR: [{ c: { neq: v } }, { c: { isNull: true } }]`; between two columns, a
  column reference with `nullsEqual`
  ([column references](column-references/README.md)).

```ts
const copied = await client.$execute`
  insert into comments (post_id, author_id, body)
  select post_id, author_id, body || ' (copy)' from comments where post_id = ${1}`;
copied.count;
```

## Values

| Column              | Kysely + `pg`                                 | cosmo                       |
| ------------------- | --------------------------------------------- | --------------------------- |
| `int8`, `bigserial` | `string`                                      | `bigint`                    |
| `count(*)`          | `string` (typed `string \| number \| bigint`) | `number` (`_count`)         |
| `numeric`           | `string`                                      | `string` (`Decimal`), exact |
| `timestamptz`       | `Date`                                        | `Date`                      |
| `jsonb`             | parsed                                        | parsed, typed by `Json<T>`  |
| an enum             | `string`                                      | the union of its labels     |
