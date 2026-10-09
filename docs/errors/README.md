# Errors

Every failure cosmo raises on purpose is a `CosmoError`. The database failures
an application is expected to handle — a duplicate value, a foreign key to a
missing row, a serialization failure under `serializable` — arrive as typed
subclasses that name the model and properties involved, with the driver's error
kept as `cause`. A lost connection is a `ConnectionError` that names the query.
Everything else the driver raises (a syntax error in `$execute`, a privilege
problem) passes through untouched. The contract is
[`specs/errors.md`](../../specs/errors.md); the snippets run against
[`examples/blog/`](../../examples/blog).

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

- [The classes](classes.md) — also: Reacting to a duplicate · Foreign keys, in
  both directions · Not found · Retrying a concurrency failure
- [Asking first, instead of finding out](asking-first.md) — also: When the
  database moved on · What errors contain
- [Queries cosmo refuses itself](refusals.md) — also: When the connection fails
  · What passes through
- [The client's own options](client-options.md) — also: Telling refusals apart ·
  Constructing errors in tests · Columns and properties
