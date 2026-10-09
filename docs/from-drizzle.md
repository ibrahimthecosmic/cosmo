# Coming from Drizzle

Drizzle describes a query in SQL's own words — `select().from().where()`,
`and(eq(…))`, `.offset().limit()` — where cosmo describes it as one object per
verb, Prisma-style. The database is the same and so are the rows: the thirteenth
assessment round ran a Drizzle app's queries both ways over 29 column types, and
every value difference was a Drizzle default (a `date` read as a string, a
`text[]` NULL element read as `"NULL"`). This page is the reflex table for the
port, and the recipe for the migrations folder.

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

| Drizzle                            | cosmo                                                                                                                                                                      |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pgTable(…)` schema in TypeScript  | The database is the source: `cosmo pull` writes the base interfaces, your entry file extends them ([the schema workflow](schema-workflow/README.md)).                      |
| `drizzle-kit pull`                 | `cosmo pull` — it reads `bytea`, enums, domains, partitions and views as well.                                                                                             |
| `drizzle-kit generate` / `migrate` | `cosmo migrate`: hand-written SQL files and a checksummed ledger ([migrations](migrations/README.md)); no diffing from the models. The folder needs renaming once — below. |
| `relations(…)` for the query API   | Pulled from foreign keys (`HasMany`, `BelongsTo`, through relations), or declared in the entry file.                                                                       |
| `drizzle(pool)`                    | `createClient<Models>({ connection, metadata })`.                                                                                                                          |
| ``db.execute(sql`…`)``             | `` client.$execute`…` `` — the postgres.js tagged template itself.                                                                                                         |
| `db.transaction(async (tx) => …)`  | `client.$transaction(async (tx) => …)`, with isolation, `retry` and savepoints ([transactions](transactions/README.md)).                                                   |
| `.$type<T>()` on a `jsonb` column  | `Json<T>` in the entry file narrows the column; filters follow the shape.                                                                                                  |
| `mode: 'string'` / `mode: 'date'`  | Every date-family column reads as a `Date` — a naive `timestamp` as its UTC wall clock, `infinity` as JavaScript's extreme ([Postgres types](postgres-types/README.md)).   |
| `bigint({ mode: 'bigint' })`       | `int8` is a `bigint` always; `numeric` a string, as in Drizzle.                                                                                                            |

### The migrations folder

drizzle-kit names its files `0000_naive_doomsday.sql`; cosmo wants
`<YYYYMMDDHHMMSS>_<slug>.sql`, and validates every file before it connects, so
one misnamed file refuses the whole folder. Rename them once, keeping the order,
then tell the ledger the database already has them:

```sh
i=0
for f in drizzle/0*.sql; do
  name=$(basename "$f" .sql)
  printf -v stamp '20260101%06d' "$i"   # any increasing timestamps will do
  cp "$f" "migrations/${stamp}_${name#*_}.sql"
  i=$((i + 1))
done
cosmo migrate baseline   # records every present file; runs no SQL
cosmo migrate status     # exit 0: nothing pending
```

drizzle-kit's `--> statement-breakpoint` lines are SQL comments, and its `meta/`
folder is not `.sql`, so both are ignored. Its own ledger,
`drizzle.__drizzle_migrations`, is one `pull` skips by name and says so.

## Queries

| Drizzle                                                 | cosmo                                                                                                                                                       |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `where(and(eq(t.a, x), cond ? eq(t.b, y) : undefined))` | `where: { a: x, ...(cond ? { b: y } : {}) }` — an `undefined` value in a filter is refused, naming its path, rather than dropped.                           |
| `.orderBy(desc(t.createdAt)).offset(37).limit(5)`       | `{ orderBy: { createdAt: 'desc' }, offset: 37, pageSize: 5 }`; numbered pages are `page` / `pageSize`, keyset ones `cursor` / `take`.                       |
| `inArray(t.id, [])` / `notInArray(t.id, [])`            | `{ in: [] }` matches nothing, `{ notIn: [] }` everything — the same.                                                                                        |
| ``where(sql`…`)``                                       | ``where: { $sql: (col, sql) => sql`…` }`` ([raw SQL](raw-sql.md)).                                                                                          |
| ``groupBy(sql`date_trunc('day', ${t.createdAt})`)``     | An argless `CustomSql<Date>` column in `by` ([custom columns](custom-columns/sql-expressions.md#sql-expressions)).                                          |
| `db.query.posts.findMany({ with: { comments: true } })` | `findMany({ include: { Comments: true } })` — with `where`, `orderBy`, `pageSize` and `offset` per relation.                                                |
| `.insert(t).values(rows)`                               | `createMany({ data: rows })`, a count — one statement for any number of plain rows.                                                                         |
| `.returning()`                                          | `stream: true` with `select` on the bulk verb: a `createMany` stream writes 1,000 rows a statement; the others write one per row.                           |
| `.onConflictDoNothing()`                                | `skipDuplicates: true`.                                                                                                                                     |
| `.onConflictDoUpdate({ target, set })`                  | `createMany({ data, onConflict: { target, update } })` — `update: 'all'` takes every column the rows set ([querying](querying/bulk-writes.md#bulk-upsert)). |

```ts
declare const authorId: number | undefined; // from a query string
const page = await client.post.findMany({
  where: authorId === undefined ? {} : { authorId },
  orderBy: { publishedAt: 'desc' },
  offset: 37,
  pageSize: 5,
});
page.length;

const synced = await client.author.createMany({
  data: [{ email: 'ada@example.com', name: 'Ada Lovelace' }],
  onConflict: { target: 'email', update: 'all' },
});
synced; // rows inserted plus rows updated
```
