# Transactions

cosmo has three transaction forms, and they exist because they answer three
different questions. A **callback** is for work whose steps depend on each other
— read, decide, write — and it is all-or-nothing: resolve and cosmo commits,
throw and cosmo rolls back. A **batch** is for a list of independent queries you
want committed together. The **manual** client is for a workflow whose shape the
code decides as it goes, with savepoints for partial retreat.

On top of the form, `TransactionOptions` carries the four things production asks
for: the isolation level, a `retry` budget for serialization failures,
`statementTimeout` / `lockTimeout` so one statement cannot hold a connection
forever, and a `signal` to abandon the whole thing. The contract is
[`specs/transactions.md`](../../specs/transactions.md).

```ts
import process from 'node:process';
import {
  ConcurrencyError,
  createClient,
  LockTimeoutError,
  QueryCancelledError,
} from 'cosmo';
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

- [Retry](retry.md) — also: The callback form · Isolation, read-only, deferrable
- [The manual form](manual-form.md) — also: Timeouts · The batch form
- [Locking rows](row-locks.md) — also: Cancelling one · A transaction that never
  ends · What a transaction does not change
