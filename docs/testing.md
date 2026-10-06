# Testing

A test suite asks three things of an ORM: how to get a database into a known
state, how to keep tests from seeing each other's rows, and how to check a query
without running one. cosmo's answers are a scratch database per suite built by
the same commands that build production (`cosmo migrate`, `cosmo seed`), one
transaction per test that is rolled back at the end, and `toSQL()`.

The snippets use `node:test` and `node:assert/strict`, which Node and Bun run as
they are; on Deno, the same assertions work under `Deno.test`. The code under
test takes a `BaseClient` — the reason is in [Typing](typing.md#clients) and it
is what makes the per-test transaction possible.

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

## A database per suite

`CREATE DATABASE` cannot run inside a transaction and must be issued from a
connection to some _other_ database, so the suite starts with an admin client on
the server's default database, creates its own, and migrates it with
[`cosmo/migrate`](migrations.md#from-code-cosmomigrate), the migrator as a
function. It is the CLI's runner without the pull hand-off, which a test does
not want: the checkout is already current.

```ts
// A URL to a database you are not testing in — the server's `postgres`.
const ADMIN_URL = process.env.TEST_ADMIN_URL!;
const SUITE_DB = 'app_test_posts';

async function scratchDatabase(): Promise<string> {
  const admin = connect(ADMIN_URL);
  try {
    // Identifiers cannot be parameters; the name is the suite's own constant.
    await admin.$execute.unsafe(`drop database if exists ${SUITE_DB}`);
    await admin.$execute.unsafe(`create database ${SUITE_DB}`);
  } finally {
    await admin.$disconnect();
  }
  const url = ADMIN_URL.replace(/\/[^/]*$/, `/${SUITE_DB}`);
  await migrate({ url });
  return url;
}
```

Rows come from the seed module. `defineSeed` returns the object it was given, so
the module `cosmo seed` runs is also a function a test can call in-process — and
a seed that is re-runnable by construction (the blog's clears before it inserts,
see [Seeding](seeding.md)) is a fixture that resets:

```ts
let client: Client<Models, Lang>;

before(async () => {
  client = connect(await scratchDatabase());
  await seed.run(client);
});
after(() => client.$disconnect());
```

Suites that share one server need distinct database names, or a serial runner:
two suites racing to create `app_test_posts` drop each other's tables.

## A transaction per test

The manual form of `$transaction` returns a client whose every statement runs
inside one transaction, and `$rollback` at the end erases the test. The seed
stays pristine, tests can run in any order, and nothing ever commits — so no
live query, trigger consumer or replication slot sees a test's rows.

```ts
// The code under test: a BaseClient, so a transaction client fits.
async function publishPost(db: BaseClient<Models, Lang>, slug: string) {
  const [ada] = await db.author.findMany({
    where: { email: 'ada@example.blog' },
  });
  return await db.post.create({
    data: {
      slug,
      title: slug,
      body: '…',
      authorId: ada.id,
      publishedAt: new Date(),
    },
  });
}

test('publishing a post puts it in the feed', async () => {
  const tx = await client.$transaction();
  try {
    await publishPost(tx, 'from-a-test');
    const feed = await tx.post.findMany({
      where: { publishedAt: { isNull: false } },
      select: { slug: true },
    });
    assert.ok(feed.some((post) => post.slug === 'from-a-test'));
  } finally {
    await tx.$rollback();
  }
});
```

Two rules keep this honest. **Every read in the test goes through `tx`**: a
query on `client` runs on another connection and cannot see uncommitted rows.
**`$rollback` sits in `finally`**: a failed assertion that leaves the
transaction open holds its connection, and `$disconnect()` waits for it. After a
few seconds of that wait, `$disconnect` prints which manual transactions are
still open and where each was opened, but it keeps waiting.

### Expected errors

Postgres aborts a transaction at the first failed statement; every statement
after it fails too, until a rollback. A test that expects an error and then
wants to keep asserting wraps the failure in a savepoint:

```ts
test('a duplicate slug is a UniqueViolationError', async () => {
  const tx = await client.$transaction();
  try {
    await publishPost(tx, 'twice');
    const attempt = await tx.$savepoint();
    await assert.rejects(publishPost(tx, 'twice'), UniqueViolationError);
    await attempt.rollback(); // the transaction is usable again
    assert.equal(await tx.post.count({ where: { slug: 'twice' } }), 1);
  } finally {
    await tx.$rollback();
  }
});
```

Without the savepoint, the `count` would fail with "current transaction is
aborted". When the error is the last thing the test checks, the savepoint is
unnecessary — `$rollback` in `finally` ends the aborted transaction as well.

### What a test transaction cannot hold

- **Code that opens its own transaction.** A `BaseClient` has no `$transaction`
  ([Typing](typing.md#clients) pins it), so the type system already pushes
  transaction boundaries to the edge of the application — the layer a test
  replaces with `tx`. Code that must own a transaction is tested against the
  suite's database directly, and cleans up after itself.
- **Live queries.** `subscribe: true` refreshes on commits, so a test of one
  commits its writes (see [below](#live-queries)).

## Fixtures

Rows a single test needs are created through `tx` and vanish with it. A factory
returning a `CreatePayload` keeps those lines short and typed — the same payload
type a service takes ([Typing](typing.md#payloads)):

```ts
type PostModel = ClientModel<Models, 'post'>;

let fixtureCount = 0;
function draft(
  overrides: Partial<CreatePayload<PostModel>> = {},
): CreatePayload<PostModel> {
  fixtureCount += 1;
  return {
    slug: `draft-${fixtureCount}`,
    title: `Draft ${fixtureCount}`,
    body: '…',
    Author: { connect: { where: { email: 'ada@example.blog' } } },
    ...overrides,
  };
}

test('drafts are not in the feed', async () => {
  const tx = await client.$transaction();
  try {
    await tx.post.create({ data: draft() });
    await tx.post.create({ data: draft({ publishedAt: new Date() }) });
    const drafts = await tx.post.count({
      where: { publishedAt: { isNull: true } },
    });
    assert.equal(drafts, 2); // the seed has one
  } finally {
    await tx.$rollback();
  }
});
```

## Live queries

A live query refreshes on the commits the replication stream delivers, so its
test runs against the suite's database, commits, and awaits the emission. The
database needs the publication `cosmo subscription-setup` creates, because
`migrate()` applies migrations only. `subscriptionSetup` is that command as a
function, and a re-run is a no-op. Two more things make the test sound. The
write comes from a second client: a client's own writes refresh its live queries
without the stream, which would hide a missing publication. And the reader has
`throttle: 0`, so an emission follows its commit in milliseconds, not after the
default one-second window. Nothing waits for the replication stream: a commit
that lands before it is up still reaches the live query, which re-reads once the
stream starts.

```ts
const SUITE_URL = ADMIN_URL.replace(/\/[^/]*$/, `/${SUITE_DB}`);

/** The next `data` a live query emits. */
function nextData<T>(live: Subscription<unknown, T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const onData = (value: T) => {
      live.off('data', onData);
      live.off('error', onError);
      resolve(value);
    };
    const onError = (error: Error) => {
      live.off('data', onData);
      live.off('error', onError);
      reject(error);
    };
    live.on('data', onData);
    live.on('error', onError);
  });
}

test('a published post reaches the live count', async () => {
  await subscriptionSetup({ url: SUITE_URL, metadata });
  const reader = createClient<Models, Lang>({
    connection: SUITE_URL,
    metadata,
    custom,
    defaultLang: 'en',
    subscribe: { throttle: 0 },
  });
  const published = reader.post.count({
    where: { publishedAt: { isNull: false } },
    subscribe: true,
  });
  try {
    const before = await nextData<number>(published);
    const after = nextData<number>(published);
    await client.post.create({
      data: draft({ slug: 'live-count', publishedAt: new Date() }),
    });
    assert.equal(await after, before + 1);
  } finally {
    published.destroy();
    await client.post.deleteMany({ where: { slug: 'live-count' } });
    await reader.$disconnect();
  }
});
```

## Fake timers

A test that fakes the clock — "the job becomes due in an hour" — can keep using
the database. cosmo and its driver take their timers and clocks once, when they
load, so `vi.useFakeTimers()`, Jest's modern timers, `@sinonjs/fake-timers` and
Deno's `FakeTime` installed afterwards reach your code and not theirs:

<!-- docs-check: no-run -->

```ts
declare const vi: {
  useFakeTimers(): void;
  advanceTimersByTime(ms: number): void;
  useRealTimers(): void;
};

test('a retry is due after its backoff', async () => {
  vi.useFakeTimers();
  try {
    const post = await client.post.findOne({ where: { slug: 'hello' } });
    vi.advanceTimersByTime(60 * 60_000); // your code's clock moves an hour
    assert.ok(post);
  } finally {
    vi.useRealTimers();
  }
});
```

What keeps **real** time: every query, connect and transaction, a live query's
refresh window and `every` interval, `statementTimeout` and `$disconnect`'s
timeout, the read cache's TTL. What follows the **fake** clock: your own
`Date.now()` and `new Date()`, and so any `Date` you pass in. The database's
clock is the server's — `{ now: { plusMs } }` and `now()` in a `$sql` fragment
read it, not the process's, so faking time never moves them: a row written "due
in an hour" becomes due when the server's hour has passed.

One thing to leave real: `process.nextTick`. Node's sockets run on it, so Jest's
default of faking it too stalls every connection — pass
`doNotFake: ['nextTick']` (Vitest leaves it alone by default).

## Asserting SQL without a database

Every lazy query exposes the statement it would send
([Observability](observability.md#tosql)), and the driver connects on first use,
so a client built on an unreachable URL is a compiler you can unit-test against.
Nothing dispatches:

```ts
const offline = connect('postgres://nobody@127.0.0.1:1/none');

test('the feed filters soft-deleted rows and pages', () => {
  const { text, params } = offline.post.findMany({
    where: { publishedAt: { isNull: false } },
    orderBy: { publishedAt: 'desc' },
    pageSize: 10,
  }).toSQL();
  assert.match(text, /"deleted_at" is null/);
  assert.match(text, /order by "t0"\."published_at" desc limit \$2$/);
  // $1 is the language of the translated columns, $2 the page size.
  assert.deepEqual(params, ['en', 10]);
});
```

These pins are deliberately narrow — a clause, an alias, a parameter — because
the full text is the compiler's spelling and changes with cosmo. For what
actually ran in an integration test, `createClient({ onQuery })` records every
statement with its verb, duration and error.

## In CI

The suite needs a Postgres the job can create databases on; the image needs
PostGIS or pgvector only if the schema does. `TEST_ADMIN_URL` points at it. Run
`cosmo generate --check` first — it needs no database and fails the job when the
artifact the tests import is stale against the entry file, or when the entry
file does not type-check (an override the compiler rejects would otherwise be
extracted as if it were correct):

```sh
cosmo generate --check
node --test --test-force-exit tests/
```

`--test-force-exit` ends each file's process once its tests are done. A test
that fails before its `$disconnect()` leaves the pool open, and without the flag
`node --test` waits on it until the CI job times out. Its own report, including
the failure, is printed only when the run ends, so the job shows no error at
all. A `try { … } finally { await db.$disconnect() }` per test does the same,
file by file.
