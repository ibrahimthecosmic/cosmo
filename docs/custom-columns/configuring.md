# Custom columns: Configuring

Part of [Custom columns](README.md).

## Declaring

Custom columns live in the user-owned entry file (`pull` never sees them;
`generate` records only the kind, `app` or `sql`). The `Args` parameter is the
argument shape every use site must supply; leave it out for an argless column.

<!-- docs-check: skip -->

```ts
import type { Custom, CustomSql } from 'cosmo';
import type { AuthorsBase, PostsBase } from './models.base.ts';

export interface Author extends AuthorsBase {
  avatarUrl: Custom<string>; // argless app resolver
}

export interface Post extends PostsBase {
  ageDays: CustomSql<number, { asOf: Date }>; // parameterised expression
}
```

`CustomSql` carriers are plain value types (`string`, `number`, `bigint`,
`boolean`, `Date`); branded carriers such as `UUID` are not supported there.

## Configuring

`createClient` requires a `custom` configuration exactly when the models declare
custom columns, and it is total: every declared column must have its resolver or
expression. The blog example keeps the configuration next to the models in
[`examples/blog/src/custom.ts`](../../examples/blog/src/custom.ts):

```ts
import { createHash } from 'node:crypto';
import { defineCustom } from 'cosmo';
import type { Models } from './models.ts';

const define = defineCustom<Models>();

export const blogCustom = {
  author: define('author', {
    resolvers: {
      avatarUrl: {
        deps: { email: true },
        resolve: (rows) =>
          rows.map((row) =>
            `https://avatars.example/${
              createHash('sha256').update(row.email.toLowerCase()).digest('hex')
            }`
          ),
      },
    },
  }),
  post: define('post', {
    expressions: {
      ageDays: {
        sql: (sql, { asOf }) =>
          sql`floor(extract(epoch from (${asOf}::timestamptz - created_at)) / 86400)::int`,
      },
    },
  }),
};
```

`defineCustom<Models>()` returns a definer; `define(model, block)` is an
identity function whose job is typing. It checks the block against the model
(unknown column names, a wrong value type, a wrong argument shape all fail
there) and, unlike a bare object literal, **types each resolver's rows from its
own `deps`**: `row.email` above is a `string` with no annotation. A plain object
typed as `CustomConfig<Models>` works too; its resolver rows are then typed as
the primary-key row only.

```ts
import process from 'node:process';
import { createClient } from 'cosmo';
import { metadata } from './cosmo.metadata.ts';

const client = createClient<Models, { langs: 'en' | 'bn'; defaultLang: 'en' }>(
  {
    connection: process.env.DATABASE_URL!,
    metadata,
    custom: blogCustom,
    defaultLang: 'en',
  },
);
```

Leaving a model out is a compile error at the `createClient` call, the same
"property is missing" an incomplete object literal gets — and so is leaving
`custom` out altogether while a model declares a Custom or CustomSql column,
with the `Models` generic or without it: the artifact module `cosmo generate`
writes types `metadata` with your `Models`, and the call infers them from it.

### With generated classes

Projects that emit shape classes (`cosmo generate --classes`) can colocate the
block on a subclass as a static and assemble the configuration from the classes:

<!-- docs-check: skip -->

```ts
import { customFrom, defineCustom } from 'cosmo';
import { Author as AuthorShape, Post as PostShape } from './models.classes.ts';

const define = defineCustom<Models>();

export class Author extends AuthorShape {
  static cosmo = define('author', { resolvers: {/* … */} });
}
export class Post extends PostShape {
  static cosmo = define('post', { expressions: {/* … */} });
}

createClient({ connection, metadata, custom: customFrom(Author, Post) });
```

Every emitted class carries `static readonly cosmoModel`, the model key, so
`customFrom` knows which slice a class provides. Two sources for one model, or a
class with a block but no `cosmoModel`, throw at assembly time.

## App resolvers

```ts
const authors = await client.author.findMany({
  select: { id: true, name: true, avatarUrl: true },
});
authors[0]?.avatarUrl; // string

const plain = await client.author.findMany();
// @ts-expect-error not in a default read — no hidden round-trip
plain[0]?.avatarUrl;
```

The contract behind `resolve(rows, args)`:

- **One call per query**, however many rows. Selecting `avatarUrl` on a 500-row
  page calls the resolver once with 500 rows. Per-row work is `rows.map`.
- **Positional results.** Return an array of the same length; `values[i]`
  belongs to `rows[i]`. A length mismatch or a throw fails the whole query
  rather than silently nulling a column you asked for.
- **`deps` are fetched for you.** Declare what the resolver needs, scalar
  columns and relations alike, in `select` shape. cosmo fetches them even when
  the caller's `select` did not, and strips them from the caller's result. Rows
  always carry the primary key. A resolver cannot depend on another app-resolver
  column of the same model.
- **Nested selects batch per level.** Selecting `Author.avatarUrl` inside a
  `post.findMany` calls the resolver once for all the authors of the page, not
  once per post.

An args-bearing resolver takes its arguments at the select site, and `true`
alone is rejected so a required parameter cannot be skipped:

<!-- docs-check: skip -->

```ts
interface Author {
  mutualFollowers: Custom<number, { withAuthorId: number }>;
}
client.author.findMany({
  select: { mutualFollowers: { args: { withAuthorId: 7 } } },
});
```

Because the value is computed after the statement runs, it cannot appear in
`where`, `orderBy`, `distinct` or the aggregate blocks. These are typed away,
not runtime errors:

```ts
// @ts-expect-error app resolvers never reach SQL
client.author.findMany({ orderBy: { avatarUrl: 'asc' } });
// @ts-expect-error `omit` on a column that is never in a default read is a dead knob
client.author.findMany({ omit: { avatarUrl: true } });
```
