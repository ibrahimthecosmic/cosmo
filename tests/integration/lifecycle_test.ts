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
  slotState,
  untilSlotStreaming,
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
      // FOR ALL TABLES here: the one suite exercising the runtime's
      // no-membership-check path (specs/relay.md "Step 1").
      const setup = await runCli([
        'subscription-setup',
        '--url',
        url,
        '--all-tables',
      ]);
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
      const slot = (name: string) => slotState(admin, name);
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
          // The slot is only the server's to keep once its holder streams —
          // `active_pid` alone would let this disconnect land inside
          // `CREATE_REPLICATION_SLOT` and take the still-ephemeral slot with
          // it (backlog B10, specs/durable-slots.md "Lifecycle").
          await untilSlotStreaming(admin, SLOT);

          const first = client.$disconnect();
          const second = client.$disconnect();
          assert(first === second, 'idempotent: one shared promise');
          await first;
          assert(
            labels.count('destroy') === 1 && counts.count('destroy') === 1,
            'every subscription destroyed once',
          );
          await until(async () => {
            const state = await slot(SLOT);
            assert(state !== undefined, 'durable slot kept');
            return state.activePid == null;
          }, 'slot released');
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
        'URL client: a disconnect under load leaves no connection open (B171)',
        async () => {
          // More reads in flight than the pool has connections: the rest
          // wait in the driver's queue. An ending connection used to
          // reconnect for them and then park open, so the process never
          // exited after a graceful shutdown.
          const name = 'cosmo_e2e_b171';
          const loaded = createClient({
            connection: `${url}?application_name=${name}&max=2`,
            ...options({}),
          }) as Loose;
          const reads = Array.from(
            { length: 5 },
            () => Promise.resolve(loaded.label.count()),
          );
          await sleep(0); // dispatched
          await loaded.$disconnect();
          for (const read of reads) {
            assert(Number(await read) >= 0, 'every read answered');
          }
          await until(async () => {
            const [{ n }] = await admin`
              select count(*)::int as n from pg_stat_activity
              where application_name = ${name}
            `;
            return n === 0;
          }, 'no backend left for the disconnected pool');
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
          await untilSlotStreaming(admin, SLOT);
          await client.$disconnect({ timeout: 100 }); // timeout: not ours
          assert(labels.count('destroy') === 1, 'destroyed');
          // The caller's pool still answers…
          const [{ one }] = await sql`select 1 as one`;
          assert(one === 1, "caller's pool untouched");
          // …and the fork's stream is still theirs: the slot stays active
          // until they end the instance.
          assert(
            (await slot(SLOT))?.streaming === true,
            "stream still active under the caller's instance",
          );
          await sql.end();
          await until(
            async () => (await slot(SLOT))?.activePid == null,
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
