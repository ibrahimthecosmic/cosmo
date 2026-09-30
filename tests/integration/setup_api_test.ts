// `subscriptionSetup` from `cosmo/migrate` (B190): `cosmo subscription-setup`
// as a function, so a test suite's scratch database can serve live queries
// without shelling out to the CLI — and the testing guide's live-query
// recipe run end to end: the publication, a client with `throttle: 0`, a
// write from a second client, an awaited emission.
import { test } from '../runtime.ts';
import { rmSync } from 'node:fs';
import postgres from 'postgres';
import { createClient } from '../../src/mod.ts';
import { MigrationError, subscriptionSetup } from '../../src/migrate.ts';
import {
  assert,
  CACHE_OPTIONS,
  generateFixtureArtifacts,
  readFixtureSql,
  readSeedSql,
  untilStreaming,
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
      nameLength: { sql: (s: Loose) => s`length(name)` },
    },
  },
};

async function rejection(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection, got none');
}

/** The next event of `type` on a live query. */
function next(sub: Loose, type: string, timeoutMs = 8000): Promise<Loose[]> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`timed out waiting for '${type}'`)),
      timeoutMs,
    );
    let done = false;
    // Named parameters: the emitter calls a listener with as many arguments
    // as it declares, so `(...args)` would get none.
    sub.on(type, (first: Loose, second: Loose) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve([first, second]);
    });
  });
}

test('cosmo/migrate: subscriptionSetup options are checked before anything connects', async () => {
  const metadata = { models: {} };
  const cases: [unknown, string][] = [
    [null, 'options must be an object'],
    [{ metadata }, '`url` is required'],
    [{ url: 'postgres://x/y' }, '`metadata` must be the artifact'],
    [{ url: 'postgres://x/y', metadata: 5 }, '`metadata` must be the artifact'],
    [{ url: 'postgres://x/y', metadata, publication: '' }, '`publication`'],
    [{ url: 'postgres://x/y', metadata, tenantKey: 3 }, '`tenantKey`'],
    [
      { url: 'postgres://x/y', metadata, replicaIdentityFull: 'users' },
      '`replicaIdentityFull` must be an array',
    ],
    [
      { url: 'postgres://x/y', metadata, replicaIdentityFull: [5] },
      '`replicaIdentityFull` must be an array',
    ],
  ];
  for (const [options, fragment] of cases) {
    // deno-lint-ignore no-explicit-any
    const error = await rejection(() => subscriptionSetup(options as any));
    assert(error instanceof MigrationError, `${fragment}: a MigrationError`);
    assert(
      (error as Error).message.includes(fragment),
      `expected ${fragment}, got ${(error as Error).message}`,
    );
  }
});

test('cosmo/migrate: subscriptionSetup prepares a scratch database for live queries', async (t) => {
  await withDatabase(
    'setup_api',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const { dir, metadata } = await generateFixtureArtifacts(url);
      const admin = postgres(url, { max: 1 });
      const options = {
        cache: CACHE_OPTIONS,
        metadata,
        custom: CUSTOM,
        defaultLang: 'en' as const,
      };

      await t.step('without it, a live query has no publication', async () => {
        const client: Loose = createClient({ connection: url, ...options });
        const sub = client.label.count({ subscribe: true });
        const [error] = await next(sub, 'error');
        assert(
          String(error?.message).includes('publication'),
          `names the publication: ${error?.message}`,
        );
        sub.destroy();
        await client.$disconnect();
      });

      await t.step(
        'it creates the publication, logging each change',
        async () => {
          const lines: string[] = [];
          await subscriptionSetup({ url, metadata, log: (l) => lines.push(l) });
          assert(
            lines.some((l) => l.includes('created publication "cosmo"')),
            lines.join('\n'),
          );
          const [{ n }] = await admin<{ n: number }[]>`
          select count(*)::int as n from pg_publication_tables
          where pubname = 'cosmo' and tablename = 'labels'`;
          assertSame(n, 1, 'the model tables are published');
          // A second run finds it current, and is silent by default.
          await subscriptionSetup({ url, metadata });
          // The name: the option, else the artifact's, else `cosmo`.
          await subscriptionSetup({
            url,
            metadata,
            publication: 'b190_option',
          });
          await subscriptionSetup({
            url,
            metadata: { ...metadata, publication: 'b190_artifact' },
          });
          const names = await admin<{ pubname: string }[]>`
          select pubname from pg_publication order by 1`;
          assertSame(
            names.map((row) => row.pubname),
            ['b190_artifact', 'b190_option', 'cosmo'],
            'each run reconciled the publication it named',
          );
        },
      );

      await t.step(
        'the guide recipe: throttle 0, a write from a second client',
        async () => {
          const reader: Loose = createClient({
            connection: url,
            ...options,
            subscribe: { throttle: 0 },
          });
          const writer: Loose = createClient({ connection: url, ...options });
          const sub = reader.label.count({ subscribe: true });
          try {
            const [initial] = await next(sub, 'data');
            await untilStreaming(admin);
            const emitted = next(sub, 'data');
            const started = Date.now();
            await writer.label.create({ data: { name: 'b190' } });
            const [after] = await emitted;
            assertSame(after, initial + 1, "the other client's write arrived");
            assert(
              Date.now() - started < 1000,
              `no throttle window (${Date.now() - started} ms)`,
            );
          } finally {
            sub.destroy();
            await reader.$disconnect();
            await writer.$disconnect();
          }
        },
      );

      await t.step('a refusal is a MigrationError', async () => {
        const error = await rejection(() =>
          subscriptionSetup({
            url,
            metadata: { ...metadata, models: {} },
          })
        );
        assert(error instanceof MigrationError, 'a MigrationError');
        assert(
          (error as Error).message.includes('declares no table-backed model'),
          (error as Error).message,
        );
        const lost = await rejection(() =>
          subscriptionSetup({
            url: url.replace(/\/[^/]+$/, '/cosmo_e2e_no_such_database'),
            metadata,
          })
        );
        assert(lost instanceof MigrationError, 'a MigrationError');
        assertSame(
          ((lost as Error).cause as Loose)?.code,
          '3D000',
          'the driver error is the cause',
        );
      });

      await admin.end();
      rmSync(dir, { recursive: true });
    },
  );
});
