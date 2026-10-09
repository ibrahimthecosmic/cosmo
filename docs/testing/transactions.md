# Testing: A transaction per test

Part of [Testing](README.md).

## A database per suite

`CREATE DATABASE` cannot run inside a transaction and must be issued from a
connection to some _other_ database, so the suite starts with an admin client on
the server's default database, creates its own, and migrates it with
[`cosmo/migrate`](../migrations/from-code.md#from-code-cosmomigrate), the
migrator as a function. It is the CLI's runner without the pull hand-off, which
a test does not want: the checkout is already current.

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
see [Seeding](../seeding.md)) is a fixture that resets:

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
  ([Typing](../typing/generic-code.md#clients) pins it), so the type system
  already pushes transaction boundaries to the edge of the application — the
  layer a test replaces with `tx`. Code that must own a transaction is tested
  against the suite's database directly, and cleans up after itself.
- **Live queries.** `subscribe: true` refreshes on commits, so a test of one
  commits its writes (see [below](live-queries.md#live-queries)).

## Fixtures

Rows a single test needs are created through `tx` and vanish with it. A factory
returning a `CreatePayload` keeps those lines short and typed — the same payload
type a service takes ([Typing](../typing/rows.md#payloads)):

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
