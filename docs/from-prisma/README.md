# Coming from Prisma

cosmo's query surface is deliberately close to Prisma's: `findMany`, `where`,
`select`/`include`, `create` with nested writes, `$transaction`. Most Prisma
code reads as cosmo code. This page collects the places where a Prisma reflex
produces a compile error, and the shape cosmo wants instead. Each is a decision
recorded in a spec, not a gap.

The snippets run against [`examples/blog/`](../../examples/blog): authors, posts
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

## In this guide

- [Schema and workflow](schema-workflow.md)
- [Pulling a Prisma database](pulling.md)
- [Reading](reading.md)
- [Writing](writing.md)
- [Not in Prisma](not-in-prisma.md) — also: Transactions · Not in cosmo
