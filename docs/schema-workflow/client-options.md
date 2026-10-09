# The schema workflow: createClient options overview

Part of [The schema workflow](README.md).

## `createClient` options overview

Once `metadata` exists, `createClient` builds the client. Its options split
across concerns each guide below owns; this is the map:

| Option         | For                                                                                                             | Owning guide                                                               |
| -------------- | --------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `connection`   | A URL, an existing driver instance, or `{ primary, replicas }`.                                                 | [Read replicas](../read-replicas.md)                                       |
| `metadata`     | The artifact `cosmo generate` emitted.                                                                          | this guide, above                                                          |
| `custom`       | App resolvers / SQL expressions for `Custom`/`CustomSql` columns, required exactly when the models declare one. | [Custom columns](../custom-columns/README.md)                              |
| `defaultLang`  | What an omitted `lang` resolves to on translated models.                                                        | [Translated columns](../i18n.md)                                           |
| `subscribe`    | Live-query knobs: publication/slot override, throttle, concurrency, membership, keyed-refresh cap, `relay`.     | [Live queries](../live-queries/README.md), [The relay](../relay/README.md) |
| `cache`        | The statement cache (`statements`, `shadow`) and `cache.reads`.                                                 | [Caching reads](../read-cache.md)                                          |
| `verifySchema` | Check the artifact against the live database at connect.                                                        | [`specs/metadata.md`](../../specs/metadata.md) "Schema verification"       |
| `onQuery`      | A read-only hook called once per dispatched statement.                                                          | [Observability](../observability/README.md)                                |
| `scalars`      | Codecs for an `Opaque` column narrowed past `string`.                                                           | [Opaque columns and vectors](../extensible-scalars/README.md)              |

```ts
import process from 'node:process';
import { createClient } from 'cosmo';
import { metadata, type Models } from './cosmo.metadata.ts';
import { custom } from './custom.ts';

const client = createClient<Models, { langs: 'en' | 'bn'; defaultLang: 'en' }>(
  {
    connection: process.env.DATABASE_URL!,
    metadata,
    custom, // only a schema with custom columns needs it
    defaultLang: 'en',
    cache: { statements: 512 },
    subscribe: { throttle: 500 },
    onQuery: (event) => {
      if (event.durationMs > 100) console.warn(event.model, event.verb);
    },
  },
);

await client.$disconnect();
```

`$disconnect()` is the client's one lifecycle method — it destroys every live
subscription, stops the engine, and (for a URL connection) ends the pool; a
durable replication slot survives it, and a hand-constructed driver instance is
never ended on the caller's behalf. See
[`specs/client-lifecycle.md`](../../specs/client-lifecycle.md).
