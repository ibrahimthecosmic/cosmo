// A test runner's fake timers installed after cosmo loaded (backlog B300):
// `@sinonjs/fake-timers`, the clock Vitest's `vi.useFakeTimers()` and Jest's
// modern timers are built on, with the timers and `Date` faked. Every cosmo
// call hung before — the driver batches writes with `setImmediate` and opens
// connections with `setTimeout` — and cosmo's own refresh window, `loading`
// microtask and timeouts would have stalled next. Both now schedule through
// copies taken at module load (src/runtime/timers.ts, the fork's
// src/timers.js), so database work keeps real time while the test's code
// sees the fake clock. The unit half is tests/unit/clock_test.ts.
import { test } from '../runtime.ts';
import FakeTimers from '@sinonjs/fake-timers';
import postgres from 'postgres';
import { createClient } from '../../src/mod.ts';
import {
  assert,
  generateFixtureArtifacts,
  readFixtureSql,
  readSeedSql,
  runCli,
  withDatabase,
} from './util.ts';
import { assertSame } from './asserts.ts';

// deno-lint-ignore no-explicit-any
type Loose = any;

const CUSTOM: Loose = {
  user: {
    resolvers: {
      totalFBFriends: { resolve: (rows: Loose[]) => rows.map(() => 0) },
      mutualFriends: { resolve: (rows: Loose[]) => rows.map(() => 0) },
    },
  },
  place: {
    expressions: {
      distance: { sql: (s: Loose) => s`0` },
      nameLength: { sql: (s: Loose) => s`0` },
    },
  },
};

// The test's own waits keep real time too: taken before anything is faked.
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const realSleep = (ms: number) =>
  new Promise<void>((resolve) => realSetTimeout(resolve, ms));

/** The next `data` event of `sub` that satisfies `ok`, on the real clock. */
function nextData(
  sub: Loose,
  ok: (data: Loose) => boolean,
  label: string,
): Promise<Loose> {
  return new Promise((resolve, reject) => {
    const timer = realSetTimeout(
      () => reject(new Error(`timed out waiting for ${label}`)),
      15_000,
    );
    const listener = (data: Loose) => {
      if (!ok(data)) return;
      realClearTimeout(timer);
      sub.off('data', listener);
      resolve(data);
    };
    sub.on('data', listener);
  });
}

test('fake timers: database work keeps real time (B300)', async (t) => {
  await withDatabase(
    'fake_timers',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const { metadata, metadataPath } = await generateFixtureArtifacts(url);
      const setup = await runCli([
        'subscription-setup',
        '--url',
        url,
        '--publication',
        'cosmo',
        '--metadata',
        metadataPath,
      ]);
      assert(setup.code === 0, `subscription-setup failed: ${setup.err}`);
      const admin = postgres(url, { prepare: false });
      // Built before the clock is faked, as a test file's module-level
      // client is — but no connection is open yet: the first query below
      // connects under the fakes.
      const client: Loose = createClient({
        connection: url,
        metadata,
        custom: CUSTOM,
        subscribe: { throttle: 20 },
      } as never);
      const clock = FakeTimers.install({
        toFake: [
          'setTimeout',
          'clearTimeout',
          'setImmediate',
          'clearImmediate',
          'setInterval',
          'clearInterval',
          'queueMicrotask',
          'Date',
        ],
        now: new Date('2030-01-01T00:00:00Z'),
      });
      try {
        await t.step('reads, writes and a transaction run', async () => {
          const before = await client.topic.count();
          await client.topic.create({ data: { name: 'faked' } });
          const inside = await client.$transaction(async (tx: Loose) => {
            await tx.topic.create({ data: { name: 'faked-tx' } });
            return tx.topic.count();
          });
          assertSame(inside, before + 2, 'the transaction saw both');
          // The test's own clock is still the fake one.
          assertSame(
            new Date().toISOString(),
            '2030-01-01T00:00:00.000Z',
            'the fake clock did not move',
          );
        });

        await t.step('a live query refreshes on a write', async () => {
          const sub = client.topic.count({ subscribe: true });
          const first = await nextData(sub, () => true, 'the first count');
          // The stream is up before the write, or the write is history
          // (util.ts#untilStreaming sleeps on the faked global).
          for (let i = 0; i < 200; i++) {
            const [{ n }] = await admin`
              select count(*)::int as n from pg_stat_replication
              where state = 'streaming'`;
            if (n > 0) break;
            await realSleep(25);
          }
          const changed = nextData(
            sub,
            (count) => count === first + 1,
            'the refreshed count',
          );
          await admin`insert into topics (name) values ('from-admin')`;
          assertSame(await changed, first + 1, 'refreshed on the real clock');
          sub.destroy();
        });
      } finally {
        clock.uninstall();
        await client.$disconnect();
        await admin.end();
      }
    },
  );
});
