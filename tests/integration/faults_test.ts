// Connection faults e2e (backlog B110): a backend terminated mid-operation —
// what Postgres does to every backend on a restart or failover — must reach
// the caller as an error and leave the pool usable. Each step kills the
// client's one connection with `pg_terminate_backend` while a statement is
// in flight: a stream must throw rather than end early, a `$transaction`
// must reject without taking the process down, the next query must not
// inherit the dead backend's error, and `$disconnect` must settle.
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

/** Settles `promise`, or fails naming `label` after `ms`: a hang is the
 * failure these steps look for, and it must not stall the suite. */
function within<T>(ms: number, promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise<T>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`${label} did not settle in ${ms} ms`)),
        ms,
      );
    }),
  ]);
}

test('connection faults: a backend terminated mid-operation', async (t) => {
  await withDatabase(
    'faults',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const { dir, metadata } = await generateFixtureArtifacts(url);
      const admin = postgres(url, { max: 1, prepare: false });
      /** Terminate the backend running the sleep once it runs it — the
       * kill lands mid-statement, never between two. */
      const killSleeper = async () => {
        for (let i = 0; i < 250; i++) {
          const [row] = await admin`
            select count(pg_terminate_backend(pid))::int as n
            from pg_stat_activity
            where datname = current_database() and pid <> pg_backend_pid()
              and query like '%pg_sleep%' and state = 'active'
          `;
          if (row.n > 0) return;
          await sleep(20);
        }
        throw new Error('no backend ran the sleep');
      };
      const open = (sql: postgres.Sql) =>
        createClient({
          cache: CACHE_OPTIONS,
          connection: sql,
          metadata,
          custom: CUSTOM,
          defaultLang: 'en',
        } as never) as Loose;
      /** The one backend a `max: 1` pool holds. */
      const backendOf = async (sql: postgres.Sql) =>
        Number((await sql`select pg_backend_pid() as pid`)[0].pid);

      try {
        await admin.unsafe(`
          insert into users (name, email, tags, settings)
          select 'Fault ' || n, 'fault' || n || '@example.com', '{}', '{}'
          from generate_series(1, 200) as n
        `);

        await t.step(
          'a stream whose backend dies between chunks throws',
          async () => {
            const sql = postgres(url, { max: 1 });
            const client = open(sql);
            try {
              const pid = await backendOf(sql);
              let seen = 0;
              let raised: Loose;
              try {
                for await (
                  const _row of client.user.findMany({
                    orderBy: { id: 'asc' },
                    select: { id: true },
                    stream: { chunk: 5 },
                  })
                ) {
                  if (++seen === 7) {
                    await admin`select pg_terminate_backend(${pid})`;
                    await sleep(100);
                  }
                }
              } catch (error) {
                raised = error;
              }
              assert(
                raised !== undefined,
                `the stream ended normally after ${seen} of 202 rows`,
              );
              assert(seen < 202, `every row arrived (${seen})`);
              assertSame(
                await within(5000, client.user.count(), 'the next read'),
                202,
                'the pool reconnects for the next read',
              );
            } finally {
              await sql.end({ timeout: 1 });
            }
          },
        );

        await t.step(
          'a $transaction killed mid-statement rejects, and the process lives',
          async () => {
            const sql = postgres(url, { max: 1 });
            const client = open(sql);
            try {
              const running = client.$transaction(async (tx: Loose) => {
                await tx.user.update({
                  where: { email: 'fault1@example.com' },
                  data: { name: 'renamed' },
                });
                return await tx.user.count({
                  where: {
                    $sql: (_col: Loose, s: Loose) =>
                      s`(select pg_sleep(5)) is null`,
                  },
                });
              });
              // Handled from the start: the kill can reject it before
              // killSleeper returns, and Deno fails the file on an
              // unhandled rejection. Awaiting it below still throws.
              running.catch(() => {});
              await killSleeper();
              let raised: Loose;
              try {
                await within(5000, running, 'the transaction');
              } catch (error) {
                raised = error;
              }
              assert(raised !== undefined, 'the transaction committed');
              assert(
                !/did not settle/.test(String(raised?.message)),
                String(raised?.message),
              );
              // Let a stray nextWrite on the dead socket fire, if one is
              // scheduled: before fork 3.8.4 it threw outside any promise.
              await sleep(50);
              assertSame(
                await within(5000, client.user.count(), 'the next read'),
                202,
                'the next read runs, without the dead backend’s error',
              );
              const [row] = await admin`
                select name from users where email = 'fault1@example.com'
              `;
              assertSame(row.name, 'Fault 1', 'the update rolled back');
            } finally {
              await sql.end({ timeout: 1 });
            }
          },
        );

        await t.step(
          'the read after a killed read gets its own answer',
          async () => {
            const sql = postgres(url, { max: 1 });
            const client = open(sql);
            try {
              // A query promise is lazy: `then` sends it.
              const slow = Promise.resolve(client.user.count({
                where: {
                  $sql: (_col: Loose, s: Loose) =>
                    s`(select pg_sleep(5)) is null`,
                },
              }));
              slow.catch(() => {}); // handled before the kill (see above)
              await killSleeper();
              let raised: Loose;
              try {
                await within(5000, slow, 'the killed read');
              } catch (error) {
                raised = error;
              }
              assert(raised !== undefined, 'the killed read resolved');
              assertSame(
                await within(5000, client.user.count(), 'the next read'),
                202,
                'the next read is not handed the stale 57P01',
              );
            } finally {
              await sql.end({ timeout: 1 });
            }
          },
        );

        await t.step(
          '$disconnect settles after a killed in-flight read',
          async () => {
            // A URL client: its pool is cosmo's, so $disconnect ends it.
            const client: Loose = createClient({
              cache: CACHE_OPTIONS,
              connection: url,
              metadata,
              custom: CUSTOM,
              defaultLang: 'en',
            } as never);
            await client.user.count();
            const slow = Promise.resolve(client.user.count({
              where: {
                $sql: (_col: Loose, s: Loose) =>
                  s`(select pg_sleep(5)) is null`,
              },
            }));
            const settled = slow.catch(() => {}); // before the kill, as above
            await killSleeper();
            await settled;
            await within(5000, client.$disconnect(), '$disconnect');
          },
        );
      } finally {
        await admin.end();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
