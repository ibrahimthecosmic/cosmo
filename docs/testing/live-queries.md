# Testing: Live queries

Part of [Testing](README.md).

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
clock is the server's — `{ now: { plus } }` and `now()` in a `$sql` fragment
read it, not the process's, so faking time never moves them: a row written "due
in an hour" becomes due when the server's hour has passed.

One thing to leave real: `process.nextTick`. Node's sockets run on it, so Jest's
default of faking it too stalls every connection — pass
`doNotFake: ['nextTick']` (Vitest leaves it alone by default).

## Asserting SQL without a database

Every lazy query exposes the statement it would send
([Observability](../observability/warnings.md#tosql)), and the driver connects
on first use, so a client built on an unreachable URL is a compiler you can
unit-test against. Nothing dispatches:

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
