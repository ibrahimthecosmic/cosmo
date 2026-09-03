// M12 client lifecycle (specs/client-lifecycle.md): `$disconnect` ends what
// cosmo created — every live subscription, the engine's consumer, and the
// pool when createClient built it from a URL — keeps a durable slot, and
// never ends a caller-supplied instance. One error per outage is pinned in
// the live and durable suites' walsender-kill steps.
import { test } from '../runtime.ts';
import postgres from 'postgres';
import { createClient } from '../../src/mod.ts';
import {
  assert,
  assertContains,
  CACHE_OPTIONS,
  generateFixtureArtifacts,
  readFixtureSql,
  readSeedSql,
  runCli,
  withDatabase,
} from './util.ts';

// deno-lint-ignore no-explicit-any
type Loose = any;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function watch(sub: Loose, label = 'sub') {
  const events: { type: string; args: Loose[] }[] = [];
  const waiters: { type: string; resolve: () => void }[] = [];
  for (const type of ['data', 'error', 'loading', 'patch', 'destroy']) {
    sub.on(type, (...args: Loose[]) => {
      events.push({ type, args });
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].type === type) waiters.splice(i, 1)[0].resolve();
      }
    });
  }
  return {
    sub,
    next(type: string, timeoutMs = 8000): Promise<void> {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () =>
            reject(
              new Error(
                `[${label}] timed out waiting for '${type}' (saw: ${
                  events.map((e) => e.type).join(',')
                })`,
              ),
            ),
          timeoutMs,
        );
        waiters.push({
          type,
          resolve: () => {
            clearTimeout(timer);
            resolve();
          },
        });
      });
    },
    count(type: string): number {
      return events.filter((e) => e.type === type).length;
    },
  };
}

/** The driver's own error for a query on an ended pool — passed through,
 * never wrapped. */
const failureCode = (promise: Promise<unknown>): Promise<string | undefined> =>
  promise.then(() => undefined, (error: Loose) => error.code as string);

test('M12 client lifecycle', async (t) => {
  await withDatabase(
    'lifecycle',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const admin = postgres(url, { prepare: false });
      const { metadata } = await generateFixtureArtifacts(url);
      const setup = await runCli(['subscription-setup', '--url', url]);
      assert(setup.code === 0, `setup failed: ${setup.err}`);
      const custom = {
        user: {
          resolvers: {
            totalFBFriends: {
              resolve: (rows: { id: number }[]) => rows.map((row) => row.id),
            },
            mutualFriends: {
              resolve: (rows: { id: number }[], args: { withUserId: number }) =>
                rows.map((row) => row.id + args.withUserId),
            },
          },
        },
        place: {
          expressions: {
            distance: { sql: (sql_: Loose) => sql_`0` },
            nameLength: { sql: (sql_: Loose) => sql_`char_length(name)` },
          },
        },
      };
      const options = (subscribe: Record<string, unknown>) => ({
        cache: CACHE_OPTIONS,
        metadata,
        custom: custom as never,
        defaultLang: 'en' as const,
        subscribe: { throttle: 40, emitUnchanged: true, ...subscribe },
      });
      const slotState = async (name: string) => {
        const rows = await admin`
          select active_pid from pg_replication_slots where slot_name = ${name}
        `;
        return rows.length === 0
          ? undefined
          : (rows[0] as { active_pid: number | null });
      };
      const until = async (predicate: () => Promise<boolean>, why: string) => {
        for (let i = 0; i < 400; i++) {
          if (await predicate()) return;
          await sleep(25);
        }
        throw new Error(`timed out: ${why}`);
      };
      const dropSlot = async (name: string) => {
        const drop = await runCli([
          'subscription-setup',
          '--url',
          url,
          '--drop-slot',
          name,
        ]);
        assert(drop.code === 0, `drop failed: ${drop.err}`);
      };

      await t.step(
        'URL client: destroys, unsubscribes, ends the pool, keeps the slot',
        async () => {
          const SLOT = 'cosmo_e2e_lifecycle';
          const client = createClient({
            connection: url,
            ...options({ slot: SLOT }),
          }) as Loose;
          const labels = watch(client.label.findMany({ subscribe: true }), 'L');
          const counts = watch(client.counter.count({ subscribe: true }), 'C');
          await Promise.all([labels.next('data'), counts.next('data')]);
          await until(
            async () => (await slotState(SLOT))?.active_pid != null,
            'slot active',
          );

          const first = client.$disconnect();
          const second = client.$disconnect();
          assert(first === second, 'idempotent: one shared promise');
          await first;
          assert(
            labels.count('destroy') === 1 && counts.count('destroy') === 1,
            'every subscription destroyed once',
          );
          await until(
            async () => (await slotState(SLOT))?.active_pid == null,
            'slot released',
          );
          assert((await slotState(SLOT)) !== undefined, 'durable slot kept');
          assert(
            (await failureCode(client.label.count())) === 'CONNECTION_ENDED',
            "plain queries fail with the driver's own error",
          );
          let message = '';
          try {
            client.label.findMany({ subscribe: true });
          } catch (error) {
            message = (error as Error).message;
          }
          assertContains(message, 'subscribe on a disconnected client');
          await client.$disconnect(); // still a no-op
          await dropSlot(SLOT);
        },
      );

      await t.step(
        'URL client: timeout forwarded; disconnect before any live query',
        async () => {
          const timed = createClient({ connection: url, ...options({}) });
          const count = watch(timed.label.count({ subscribe: true }), 'T');
          await count.next('data');
          await timed.$disconnect({ timeout: 100 });
          assert(count.count('destroy') === 1, 'destroyed');
          assert(
            (await failureCode(timed.label.count())) === 'CONNECTION_ENDED',
            'pool ended with a timeout',
          );

          const idle = createClient({ connection: url, ...options({}) });
          assert(Number(await idle.label.count()) >= 0, 'plain query works');
          await idle.$disconnect();
          assert(
            (await failureCode(idle.label.count())) === 'CONNECTION_ENDED',
            'pool ended without any transport ever started',
          );
        },
      );

      await t.step(
        'instance client: the caller keeps the pool and the stream',
        async () => {
          const SLOT = 'cosmo_e2e_lifecycle_inst';
          const sql = postgres(url, { max: 1, publications: 'cosmo' });
          const client = createClient({
            connection: sql,
            ...options({ slot: SLOT }),
          });
          const labels = watch(client.label.findMany({ subscribe: true }), 'I');
          await labels.next('data');
          await until(
            async () => (await slotState(SLOT))?.active_pid != null,
            'slot active',
          );
          await client.$disconnect({ timeout: 100 }); // timeout: not ours
          assert(labels.count('destroy') === 1, 'destroyed');
          // The caller's pool still answers…
          const [{ one }] = await sql`select 1 as one`;
          assert(one === 1, "caller's pool untouched");
          // …and the fork's stream is still theirs: the slot stays active
          // until they end the instance.
          assert(
            (await slotState(SLOT))?.active_pid != null,
            "stream still active under the caller's instance",
          );
          await sql.end();
          await until(
            async () => (await slotState(SLOT))?.active_pid == null,
            "slot released by the caller's end()",
          );

          // Registered and disconnected before the transport came up: the
          // consumer the fork registers afterwards is released at once.
          const sql2 = postgres(url, { max: 1, publications: 'cosmo' });
          const quick = createClient({ connection: sql2, ...options({}) });
          const count = watch(quick.label.count({ subscribe: true }), 'Q');
          await quick.$disconnect();
          assert(count.count('destroy') === 1, 'destroyed before data');
          await sleep(400); // the in-flight transport start settles
          await sql2.end();
          await dropSlot(SLOT);
        },
      );

      await admin.end();
    },
  );
});
