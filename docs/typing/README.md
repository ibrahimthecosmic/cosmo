# Typing application code

The interfaces in the entry file are declarations. Everything a query touches —
the row `findMany` returns, the object `create` accepts, the filter `where`
allows — is a type derived from them, and every one of those types is exported
from `cosmo` with the model as its first parameter. This guide is about which
model to hand them, the handful of aliases worth naming once, and the shapes a
component prop or a service signature should carry. Prisma's `PostGetPayload`
and Drizzle's `$inferSelect` live here.

```ts
import process from 'node:process';
import {
  type BaseClient,
  type Client,
  type ClientModel,
  createClient,
  type CreatePayload,
  type Exact,
  type FindManyQuery,
  type FindManyRow,
  type OrderBy,
  type QueryPromise,
  type Result,
  type Select,
  type TransactionClient,
  type UpdatePayload,
  type Where,
} from 'cosmo';
import { metadata, type Models } from './cosmo.metadata.ts';
import type { Author, Post } from './models.ts';
import { custom } from './custom.ts';

type Lang = { langs: 'en' | 'bn'; defaultLang: 'en' };
const client = createClient<Models, Lang>({
  connection: process.env.DATABASE_URL!,
  metadata,
  custom,
  defaultLang: 'en',
});
```

## In this guide

- [The model the client sees](models.md)
- [Rows](rows.md) — also: Payloads
- [Generic code](generic-code.md) — also: Filters and query pieces · Clients
- [What a schema costs the type-check](schema-cost.md)
