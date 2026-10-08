// A live query whose answer moves with the clock (backlog B303): `now()` in
// a `$sql` fragment changes the result with no write, so no mark ever
// reaches it. `subscribe: { every }` re-runs it on an interval as well;
// emit suppression keeps an unchanged result quiet.
import { test } from '../runtime.ts';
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
import { assertSame, assertThrows } from './asserts.ts';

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

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

test('live queries over the clock: subscribe.every (B303)', async (t) => {
  await withDatabase(
    'clock_live',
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
      const client: Loose = createClient({
        connection: url,
        metadata,
        custom: CUSTOM,
        subscribe: { throttle: 20 },
      } as never);
      // "Due" comments: created at or before the database's clock.
      const due = {
        $sql: (col: Loose, s: Loose) => s`${col('createdAt')} <= now()`,
      };
      try {
        await t.step('a row coming due is seen without a write', async () => {
          const [{ id: userId }] = await admin`select id from users limit 1`;
          const [{ id: articleId }] =
            await admin`select id from articles limit 1`;
          await client.comment.create({
            data: {
              userId,
              articleId,
              content: 'later',
              createdAt: { now: { plus: 1500 } },
            },
          });
          const values: number[] = [];
          const plain = client.comment.count({ where: due, subscribe: true });
          const ticking = client.comment.count({
            where: due,
            subscribe: { every: 200 },
          });
          const heard: number[] = [];
          plain.on('data', (n: number) => heard.push(n));
          ticking.on('data', (n: number) => values.push(n));
          for (let i = 0; i < 150 && values.length === 0; i++) await sleep(20);
          const first = values[0];
          for (let i = 0; i < 200 && values.at(-1) === first; i++) {
            await sleep(20);
          }
          assertSame(values.at(-1), first + 1, 'the row came due');
          assertSame(values.length, 2, 'unchanged re-runs stayed quiet');
          // The plain subscription never heard: nothing was written.
          assertSame(heard, [first], 'no write, no refresh');
          plain.destroy();
          ticking.destroy();
        });

        await t.step('a malformed interval is refused', async () => {
          await assertThrows(
            () => client.comment.count({ subscribe: { every: 0 } }),
            '`subscribe.every` is an interval in milliseconds, a positive number at most 2147483647 (about 24.8 days, the longest a timer runs) — got 0',
            'zero',
          );
          await assertThrows(
            () => client.comment.count({ subscribe: { every: 2 ** 31 } }),
            '— got 2147483648',
            'past what a timer keeps (B385)',
          );
          await assertThrows(
            () => client.comment.count({ subscribe: { throttle: '100' } }),
            '`subscribe.throttle` is a non-negative number of milliseconds, at most 2147483647 (about 24.8 days, the longest a timer runs) — got "100"',
            'a per-query throttle (B385)',
          );
        });
      } finally {
        await client.$disconnect();
        await admin.end();
      }
    },
  );
});
