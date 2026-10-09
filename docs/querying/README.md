# Querying and writing

This is the core query surface: the verbs, `where`, projection, ordering,
pagination, aggregates and nested writes. It stands on its own — if you also
know Prisma, [Coming from Prisma](../from-prisma/README.md) is a faster read
that shows only where a Prisma reflex needs to change. This guide follows the
blog example's `Author`, `Post` and `Comment`; the contracts behind it are
[`specs/query-compilation.md`](../../specs/query-compilation.md),
[`specs/mutations.md`](../../specs/mutations.md),
[`specs/mutation-payloads.md`](../../specs/mutation-payloads.md),
[`specs/pagination.md`](../../specs/pagination.md),
[`specs/aggregates.md`](../../specs/aggregates.md) and
[`specs/relation-aggregates.md`](../../specs/relation-aggregates.md).

Topics owned by their own guide are linked, not repeated:
[live queries](../live-queries/README.md),
[transactions](../transactions/README.md), [raw SQL](../raw-sql.md),
[column references](../column-references/README.md),
[streaming reads](../streaming-reads.md), [soft delete](../soft-delete.md) and
[errors](../errors/README.md).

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

- [The client and its verbs](verbs.md)
- [Filters (where)](filters.md)
- [Projection: select, include, omit, _count](projection.md) — also: orderBy
- [Pagination](pagination.md)
- [Aggregates and groupBy](aggregates.md)
- [Nested writes](nested-writes.md)
- [Row-returning bulk writes](bulk-writes.md) — also: Bulk upsert · Batching
  point reads (N+1) · Beyond the typed builder
