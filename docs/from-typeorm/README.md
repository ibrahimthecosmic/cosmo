# Coming from TypeORM

TypeORM declares the schema on entity classes and keeps it there, with
`synchronize` or its own migrations; cosmo reads the schema from the database
and gives each table a typed interface you extend. The rows are the same: the
twenty-first assessment round ran a TypeORM 0.3 app's nineteen typical queries
both ways over one database, and every result matched on values, except for the
differences this page names. This page is the decorator map, the find-option
reflexes, and what to do with the columns TypeORM encodes itself.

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

- [Entities into models](entities.md)
- [Find options](find-options.md) — also: Columns TypeORM encodes
