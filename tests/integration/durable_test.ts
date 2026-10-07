// M11 durable slots (specs/durable-slots.md): a client on a named
// replication slot keeps its subscriptions precise across a replication
// stream loss — the gap replays as ordinary invalidation — and resets only
// when the slot had to be recreated. Also the configuration checks, the
// one-consumer-per-slot rule, the process-restart shape, and the slot's
// lifecycle across `sql.end()` and `subscription-setup --drop-slot`.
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
  untilSlotStreaming,
  withDatabase,
} from './util.ts';

// deno-lint-ignore no-explicit-any
type Loose = any;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Watched {
  type: string;
  args: Loose[];
}

function watch(sub: Loose, label = 'sub') {
  const events: Watched[] = [];
  const waiters: {
    predicate: (event: Watched) => boolean;
    resolve: (event: Watched) => void;
  }[] = [];
  for (const type of ['data', 'error', 'loading', 'patch', 'destroy']) {
    sub.on(type, (...args: Loose[]) => {
      const event = { type, args };
      events.push(event);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].predicate(event)) {
          const [waiter] = waiters.splice(i, 1);
          waiter.resolve(event);
        }
      }
    });
  }
  return {
    events,
    sub,
    next(type: string, timeoutMs = 8000): Promise<Watched> {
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
          predicate: (event) => event.type === type,
          resolve: (event) => {
            clearTimeout(timer);
            resolve(event);
          },
        });
      });
    },
    async quiet(type: string, ms: number, why: string): Promise<void> {
      const before = events.filter((e) => e.type === type).length;
      await sleep(ms);
      const after = events.filter((e) => e.type === type).length;
      assert(
        after === before,
        `[${label}] ${why}: expected no '${type}' events, got ${
          after - before
        }`,
      );
    },
    seen(type: string, timeoutMs = 8000): Promise<Watched> {
      const past = events.find((e) => e.type === type);
      if (past !== undefined) return Promise.resolve(past);
      return this.next(type, timeoutMs);
    },
  };
}

const SLOT = 'cosmo_e2e_durable';

test('M11 durable slots', async (t) => {
  await withDatabase(
    'durable',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const admin = postgres(url, { prepare: false });
      const { metadata, metadataPath } = await generateFixtureArtifacts(url);
      const setup = await runCli([
        'subscription-setup',
        '--url',
        url,
        '--metadata',
        metadataPath,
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

      /** A client over its own postgres() instance; `instance` are extra
       * options for that instance (a `slot` there is the hand-constructed
       * form). */
      function makeClient(
        subscribe: Record<string, unknown>,
        instance: Record<string, unknown> = {},
      ) {
        const sql = postgres(url, {
          max: 1,
          publications: 'cosmo',
          ...instance,
        });
        const make = () =>
          createClient({
            cache: CACHE_OPTIONS,
            connection: sql,
            metadata,
            custom: custom as never,
            defaultLang: 'en',
            subscribe: { throttle: 40, emitUnchanged: true, ...subscribe },
          }) as Loose;
        return {
          sql,
          make,
          end: () => sql.end(),
        };
      }

      const slotRow = async () => {
        const rows = await admin`
          select active_pid from pg_replication_slots where slot_name = ${SLOT}
        `;
        return rows.length === 0
          ? undefined
          : (rows[0] as { active_pid: number | null });
      };
      const until = async (
        predicate: () => Promise<boolean>,
        why: string,
      ) => {
        for (let i = 0; i < 400; i++) {
          if (await predicate()) return;
          await sleep(25);
        }
        throw new Error(`timed out: ${why}`);
      };
      /** Not just present and held but streaming: an `active_pid` gate can
       * pass while `CREATE_REPLICATION_SLOT` is still in flight, and a slot
       * that is still ephemeral dies with its session (backlog B10 —
       * `untilSlotStreaming` carries the detail). */
      const untilActive = () => untilSlotStreaming(admin, SLOT);
      const untilInactive = () =>
        until(
          async () => (await slotRow())?.active_pid == null,
          'slot became inactive',
        );
      /** Kill the durable slot's walsender and wait until it has left the
       * slot — a write after this lands in the gap, or just after the
       * fork's reconnect took the slot again: on a loaded machine that can
       * happen inside one poll, so "inactive" alone may never be seen
       * (B279). The resume replays from the confirmed position either way. */
      const terminate = async () => {
        const killed = (await slotRow())?.active_pid ?? null;
        await admin`select pg_terminate_backend(active_pid)
                    from pg_replication_slots
                    where slot_name = ${SLOT} and active_pid is not null`;
        await until(
          async () => (await slotRow())?.active_pid !== killed,
          'the terminated walsender left the slot',
        );
      };

      await t.step('configuration is checked at createClient', async () => {
        const invalid = makeClient({ slot: 'Not-Valid' });
        let message = '';
        try {
          invalid.make();
        } catch (error) {
          message = (error as Error).message;
        }
        assertContains(message, 'is not a valid replication slot name');
        await invalid.end();

        const mismatch = makeClient({ slot: SLOT }, {
          slot: 'cosmo_e2e_other',
        });
        message = '';
        try {
          mismatch.make();
        } catch (error) {
          message = (error as Error).message;
        }
        assertContains(
          message,
          `disagrees with the postgres() instance's slot`,
        );
        await mismatch.end();

        // Both places, same name: fine.
        const agreed = makeClient({ slot: SLOT }, { slot: SLOT });
        agreed.make();
        await agreed.end();

        // Instance-level slot only: adopted — the slot the stream creates is
        // the instance's.
        const inherited = makeClient({}, { slot: SLOT });
        const client = inherited.make();
        const labels = watch(client.label.findMany({ subscribe: true }), 'inh');
        await labels.next('data');
        await untilActive();
        labels.sub.destroy();
        await inherited.end();
        await untilInactive();
        assert((await slotRow()) !== undefined, 'sql.end() keeps the slot');
      });

      // The client the middle steps share. Its first connect resumes the
      // slot the step above created — a first connect never marks.
      const durable = makeClient({ slot: SLOT });
      const client = durable.make();
      const affected = watch(client.label.findMany({ subscribe: true }), 'A');
      const unaffected = watch(
        client.counter.findMany({ subscribe: true }),
        'B',
      );

      await t.step(
        'a resumed reconnect replays the gap, no reset',
        async () => {
          await Promise.all([affected.next('data'), unaffected.next('data')]);
          await untilActive();
          // The first onsubscribe has landed client-side: the stream is live
          // (B279: this was a 150 ms sleep).
          await client.$ready();
          await terminate();
          await admin`insert into labels (name) values ('m11-gap')`;
          // The gap's transaction arrives through the resumed slot and marks
          // exactly what it touches. A miss says where the stream stood
          // (B279 timed out here once under load, and 1,000 jittered
          // reconnects never reproduced it).
          const data = await affected.next('data', 20_000).catch(
            async (error: Error) => {
              throw new Error(
                `${error.message}; slot ${
                  JSON.stringify(
                    await admin`
                      select s.active_pid, s.confirmed_flush_lsn::text,
                             pg_current_wal_lsn()::text as wal, r.state
                      from pg_replication_slots s
                      left join pg_stat_replication r on r.pid = s.active_pid
                      where s.slot_name = ${SLOT}`,
                  )
                }; live ${JSON.stringify(client.$metrics().live)}`,
              );
            },
          );
          assert(
            data.args[0].data.some((row: Loose) => row.name === 'm11-gap'),
            'the write during the gap is in the refreshed result',
          );
          await unaffected.quiet(
            'data',
            400,
            'an unaffected subscription does not refresh on a resumed reconnect',
          );
          // One error per outage (specs/client-lifecycle.md): the fork reports
          // the loss twice, each subscription heard it once, in cosmo's words,
          // with the driver's error attached.
          for (const w of [affected, unaffected]) {
            assert(
              w.events.filter((e) => e.type === 'error').length === 1,
              `one error per outage, got ${
                w.events.filter((e) => e.type === 'error').length
              }`,
            );
            const error = w.events.find((e) => e.type === 'error')!
              .args[0] as Error;
            assertContains(error.message, 'replication stream lost');
            assert(error.cause instanceof Error, 'driver error rides as cause');
          }
          // The re-established stream keeps delivering.
          await admin`insert into counters default values`;
          await unaffected.next('data');
        },
      );

      await t.step('a recreated slot resets every subscription', async () => {
        // Drop the slot while its consumer is away; the fork's reconnect
        // recreates it (resumed: false). Its retry may win the race, so
        // repeat until a drop lands between termination and re-establish.
        await until(async () => {
          await terminate();
          try {
            await admin`select pg_drop_replication_slot(${SLOT})`;
            return true;
          } catch {
            return false;
          }
        }, 'slot dropped while the consumer was away');
        // No writes at all — the recreation itself refreshes everything.
        await Promise.all([affected.next('data'), unaffected.next('data')]);
        await untilActive();
        await admin`insert into labels (name) values ('m11-after-reset')`;
        await affected.next('data');
      });

      await t.step(
        'a slot that resumed behind what was applied resets (B340)',
        async () => {
          // A snapshot restore, staged: a copy of the slot keeps today's
          // position, the client applies more, and the copy then replaces
          // the slot while its consumer is away — the fork resumes it
          // (`resumed: true`) at a point behind the last commit applied.
          const backup = `${SLOT}_bak`;
          await admin`select pg_copy_logical_replication_slot(${SLOT}, ${backup})`;
          await admin`insert into labels (name) values ('m11-rewound')`;
          const seen = await affected.next('data');
          assert(
            seen.args[0].data.some((row: Loose) => row.name === 'm11-rewound'),
            'applied before the rewind',
          );
          await until(async () => {
            await terminate();
            try {
              await admin`select pg_drop_replication_slot(${SLOT}),
                          pg_copy_logical_replication_slot(${backup}, ${SLOT})`;
              return true;
            } catch {
              return false;
            }
          }, 'slot replaced while the consumer was away');
          await admin`select pg_drop_replication_slot(${backup})`;
          // History rewound: every subscription refreshes, the one no write
          // touches too — a resumed reconnect would leave it quiet (above).
          await Promise.all([affected.next('data'), unaffected.next('data')]);
          await untilActive();
          await admin`insert into labels (name) values ('m11-after-rewind')`;
          await affected.next('data');
        },
      );

      await t.step(
        'one consumer per slot, verified before subscribing',
        async () => {
          const second = makeClient({ slot: SLOT });
          const other = second.make();
          const late = watch(other.label.findMany({ subscribe: true }), 'late');
          await late.next('data'); // the initial answer is unconditional
          const failure = await late.seen('error');
          assertContains(
            (failure.args[0] as Error).message,
            `replication slot "${SLOT}" is already streaming to pid`,
          );
          late.sub.destroy();
          await second.end();
          // The holder is untouched.
          await admin`insert into labels (name) values ('m11-still-live')`;
          await affected.next('data');
        },
      );

      await t.step(
        'process restart: the slot replays what was not confirmed',
        async () => {
          affected.sub.destroy();
          unaffected.sub.destroy();
          await durable.end();
          await untilInactive();
          // Committed while no process is listening.
          await admin`insert into labels (name) values ('m11-restart')`;

          const restarted = makeClient({ slot: SLOT });
          const next = restarted.make();
          const labels = watch(next.label.findMany({ subscribe: true }), 'R');
          const initial = await labels.next('data');
          assert(
            initial.args[0].data.some((row: Loose) =>
              row.name === 'm11-restart'
            ),
            'the initial query reads the committed state',
          );
          // The replayed transaction reaches the new registration, but the
          // initial query already read it: its mark is redundant and dropped
          // rather than refreshing again (specs/subscriptions.md "Redundant
          // marks") — the replay costs nothing when nothing was missed.
          const deadline = Date.now() + 8000;
          while (next.$metrics().live.transactions < 1) {
            assert(Date.now() < deadline, 'the replay was never consumed');
            await sleep(50);
          }
          assert(
            next.$metrics().live.deduped >= 1,
            'the replayed mark was dropped as already visible',
          );
          await labels.quiet(
            'data',
            400,
            'no refresh for a replay already seen',
          );
          labels.sub.destroy();
          await restarted.end();
          await untilInactive();
        },
      );

      await t.step('--drop-slot removes what sql.end() kept', async () => {
        assert((await slotRow()) !== undefined, 'slot survived the process');
        const drop = await runCli([
          'subscription-setup',
          '--url',
          url,
          '--drop-slot',
          SLOT,
        ]);
        assert(drop.code === 0, `drop failed: ${drop.err}`);
        assertContains(drop.out, `dropped replication slot "${SLOT}"`);
        assert((await slotRow()) === undefined, 'slot is gone');
      });

      await admin.end();
    },
  );
});
