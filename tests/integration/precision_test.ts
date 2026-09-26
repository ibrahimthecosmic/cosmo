// Level 2 at the wire's own precision (backlog B101): on a FULL-identity
// table, an update that moves a `timestamptz` by less than a millisecond is
// a change — the driver's `Date` keeps milliseconds only, so a test over
// the parsed images called it unchanged and a subscription filtering on the
// column at sub-millisecond granularity went stale. A client built from a
// URL streams raw text (`subscribe_raw`) and compares that.
import { test } from '../runtime.ts';
import { rmSync } from 'node:fs';
import postgres from 'postgres';
import { createClient } from '../../src/mod.ts';
import {
  assert,
  CACHE_OPTIONS,
  generateFixtureArtifacts,
  readFixtureSql,
  readSeedSql,
  runCli,
  withDatabase,
} from './util.ts';
import { assertSame } from './asserts.ts';

// deno-lint-ignore no-explicit-any
type Loose = any;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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
      nameLength: { sql: (s: Loose) => s`length(name)` },
    },
  },
};

// friend_ships is REPLICA IDENTITY FULL in the fixture. One row sits 100 µs
// past the boundary the subscription filters on — inside the boundary's
// millisecond, so its Date equals the boundary's.
const EXTRA = `
ALTER TABLE friend_ships ADD COLUMN note text;
UPDATE friend_ships SET created_at = '2026-01-01 00:00:00.0001+00'
  WHERE user_id = 1 AND friend_id = 2;
UPDATE friend_ships SET created_at = '2025-01-01 00:00:00+00'
  WHERE NOT (user_id = 1 AND friend_id = 2);
`;

test('level 2 compares timestamps to the microsecond (B101)', async () => {
  await withDatabase(
    'precision',
    `${readFixtureSql()}\n${readSeedSql()}\n${EXTRA}`,
    async (url) => {
      const admin = postgres(url, { prepare: false });
      const { dir, metadata, metadataPath } = await generateFixtureArtifacts(
        url,
      );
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
      const client: Loose = createClient({
        cache: CACHE_OPTIONS,
        connection: url,
        metadata,
        custom: CUSTOM,
        defaultLang: 'en',
        subscribe: { throttle: 40 },
      } as never);
      try {
        const events: Loose[] = [];
        const sub = client.friendShip.findMany({
          where: { createdAt: { gt: new Date('2026-01-01T00:00:00.000Z') } },
          select: { userId: true, friendId: true },
          subscribe: true,
        });
        sub.on('data', (rows: Loose) => events.push(rows));
        for (let n = 0; events.length === 0; n++) {
          assert(n < 200, 'no initial data');
          await sleep(50);
        }
        const pairs = (rows: Loose[]) =>
          rows.map((row) => `${row.userId}-${row.friendId}`).sort();
        assertSame(pairs(events[0].data), ['1-2'], 'initial');
        // A write before the walsender streams is never delivered.
        for (let n = 0;; n++) {
          const [{ n: streaming }] = await admin`
            select count(*)::int as n from pg_stat_replication
            where state = 'streaming'`;
          if (streaming > 0) break;
          assert(n < 200, 'the stream never went live');
          await sleep(50);
        }
        // 100 µs back, onto the boundary: the row leaves the result, though
        // both images parse to the same Date.
        await admin`update friend_ships
          set created_at = '2026-01-01 00:00:00+00'
          where user_id = 1 and friend_id = 2`;
        for (let n = 0; events.length === 1; n++) {
          assert(n < 100, 'a sub-millisecond move never refreshed');
          await sleep(50);
        }
        assertSame(pairs(events.at(-1).data), [], 'moved out');
        // The text compare still proves an untouched column unchanged: a
        // write to another column never marks the subscription.
        const settled = events.length;
        const { changes, marks } = client.$metrics().live;
        await admin`update friend_ships set note = 'x'`;
        for (let n = 0; client.$metrics().live.changes === changes; n++) {
          assert(n < 100, 'the update never arrived');
          await sleep(50);
        }
        await sleep(300);
        assertSame(events.length, settled, 'no refresh');
        assertSame(client.$metrics().live.marks - marks, 0, 'never marked');
        sub.destroy();
      } finally {
        await client.$disconnect();
        await admin.end();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
