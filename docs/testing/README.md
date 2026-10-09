# Testing

A test suite asks three things of an ORM: how to get a database into a known
state, how to keep tests from seeing each other's rows, and how to check a query
without running one. cosmo's answers are a scratch database per suite built by
the same commands that build production (`cosmo migrate`, `cosmo seed`), one
transaction per test that is rolled back at the end, and `toSQL()`.

The snippets use `node:test` and `node:assert/strict`, which Node and Bun run as
they are; on Deno, the same assertions work under `Deno.test`. The code under
test takes a `BaseClient` — the reason is in
[Typing](../typing/generic-code.md#clients) and it is what makes the per-test
transaction possible.

```ts
import assert from 'node:assert/strict';
import process from 'node:process';
import { after, before, test } from 'node:test';
import {
  type BaseClient,
  type Client,
  type ClientModel,
  createClient,
  type CreatePayload,
  type Subscription,
  UniqueViolationError,
} from 'cosmo';
import { migrate, subscriptionSetup } from 'cosmo/migrate';
import { metadata, type Models } from './cosmo.metadata.ts';
import { custom } from './custom.ts';
import seed from './seed.ts';

type Lang = { langs: 'en' | 'bn'; defaultLang: 'en' };
function connect(url: string): Client<Models, Lang> {
  return createClient<Models, Lang>({
    connection: url,
    metadata,
    custom,
    defaultLang: 'en',
  });
}
```

## In this guide

- [A transaction per test](transactions.md) — also: A database per suite ·
  Fixtures
- [Live queries](live-queries.md) — also: Fake timers · Asserting SQL without a
  database · In CI
