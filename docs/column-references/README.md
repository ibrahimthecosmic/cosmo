# Column references

Most filters compare a column with a value. Some compare it with another column:
posts edited after they were published, comments written before their post went
out, an order total above the account's credit limit. SQL writes these as
`a > b`; cosmo writes them as a value that names a column:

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

// Posts edited after they were published.
await client.post.findMany({
  where: { updatedAt: { gt: { $ref: 'publishedAt' } } },
});
// updated_at > published_at
```

`{ $ref: 'publishedAt' }` is plain data: it goes wherever the operator takes a
value, the path is checked against the model (the editor completes it), and it
compiles to the column itself, never to a parameter. The contract is
[`specs/column-refs.md`](../../specs/column-refs.md); the snippets run against
[`examples/blog/`](../../examples/blog).

## In this guide

- [The enclosing row: $outer and $root](outer-row.md) — also: Reaching through
  relations · Counts and groups
- [Lists, ranges, PostGIS, vectors and search](column-classes.md) — also: Which
  columns can meet · Order operands · Nulls
- [Writes](writes.md) — also: Where references go · Live queries and the cache ·
  Coming from $sql
