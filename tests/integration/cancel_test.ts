// Cancellation e2e (specs/cancellation.md): `signal` before dispatch and in
// flight — with pg_stat_activity proving the CancelRequest reached the
// backend — the signal's own reason as the rejection, the hook and counters,
// the statement cache's indifference, stream reads, MutationStreams in both
// modes, a subscription's lifetime, and the transaction-wide signal beside a
// query's own.
import { test } from '../runtime.ts';
import { rmSync } from 'node:fs';
import postgres from 'postgres';
import { createClient, QueryTimeoutError } from '../../src/mod.ts';
import { cacheOf } from '../../src/client/cache.ts';
import {
  assert,
  CACHE_OPTIONS,
  generateFixtureArtifacts,
  readFixtureSql,
  readSeedSql,
  runCli,
  withDatabase,
} from './util.ts';
import { assertSame, assertThrows } from './asserts.ts';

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

test('cancellation: signal on every query', async (t) => {
  await withDatabase(
    'cancel',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const { dir, metadataPath, metadata } = await generateFixtureArtifacts(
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
      const events: Loose[] = [];
      const sql = postgres(url, { max: 2, publications: 'cosmo' });
      const client: Loose = createClient({
        cache: CACHE_OPTIONS,
        connection: sql,
        metadata,
        defaultLang: 'en',
        custom: CUSTOM,
        subscribe: { throttle: 40 },
        onQuery: (event: Loose) => events.push(event),
      });
      await client.user.count({}); // warm the connection

      /** A statement that sleeps once — an uncorrelated subquery is an
       * InitPlan, so the sleep is not per row. */
      const slow = (on: Loose, seconds: number, extra: Loose = {}) =>
        on.user.count({
          where: {
            $sql: (_col: Loose, s: Loose) =>
              s`(select pg_sleep(${seconds})) is null`,
          },
          ...extra,
        });

      await t.step(
        'an aborted signal keeps the statement off the wire',
        async () => {
          const controller = new AbortController();
          const reason = new Error('gone before it started');
          controller.abort(reason);
          const before = client.$metrics().statements.count;
          const seen = events.length;
          let raised: Loose;
          try {
            await client.user.findMany({
              where: {},
              signal: controller.signal,
            });
          } catch (error) {
            raised = error;
          }
          assertSame(raised, reason, 'the signal’s reason, verbatim');
          assertSame(
            client.$metrics().statements.count,
            before,
            'no statement was dispatched',
          );
          assertSame(events.length, seen, '…and no hook event fired');
        },
      );

      await t.step('an abort in flight cancels the backend', async () => {
        const probe = postgres(url, { max: 1 });
        const sleeping = async () =>
          Number(
            (await probe`
              select count(*)::int as n from pg_stat_activity
              where query like '%pg_sleep%' and state = 'active'
                and pid <> pg_backend_pid()
            `)[0].n,
          );
        const controller = new AbortController();
        const started = Date.now();
        // `.then` is what dispatches a QueryPromise (specs/transactions.md):
        // the statement has to be in flight before the abort means anything.
        const settled = slow(client, 5, { signal: controller.signal })
          .then(() => undefined, (error: Loose) => error);
        const errorsBefore = client.$metrics().statements.errors;
        for (let i = 0; i < 40 && (await sleeping()) === 0; i++) {
          await sleep(50);
        }
        assertSame(await sleeping(), 1, 'the backend is running the sleep');
        controller.abort();
        const raised: Loose = await settled;
        const elapsed = Date.now() - started;
        assertSame(raised?.name, 'AbortError', `default reason (${raised})`);
        assert(
          elapsed < 4000,
          `rejected before the sleep ended (${elapsed}ms)`,
        );
        let stopped = false;
        for (let i = 0; i < 40 && !stopped; i++) {
          stopped = (await sleeping()) === 0;
          if (!stopped) await sleep(50);
        }
        assert(stopped, 'the CancelRequest reached the server');
        await probe.end();
        const event = events.at(-1);
        assertSame(event.verb, 'count', 'the hook saw the statement');
        assertSame(event.error, raised, '…with the abort reason as its error');
        assertSame(event.rows, undefined, '…and no row count');
        assertSame(
          client.$metrics().statements.errors - errorsBefore,
          1,
          'counted as a failed statement',
        );
      });

      await t.step('the rejection is the signal’s reason', async () => {
        let timeout: Loose;
        try {
          await slow(client, 5, { signal: AbortSignal.timeout(80) });
        } catch (error) {
          timeout = error;
        }
        assertSame(
          timeout?.name,
          'TimeoutError',
          `AbortSignal.timeout surfaces a TimeoutError (${timeout})`,
        );
        class Withdrawn extends Error {}
        const controller = new AbortController();
        const reason = new Withdrawn('the reader navigated away');
        const pending = slow(client, 5, { signal: controller.signal });
        const timer = setTimeout(() => controller.abort(reason), 100);
        let custom: Loose;
        try {
          await pending;
        } catch (error) {
          custom = error;
        }
        clearTimeout(timer);
        assertSame(custom, reason, 'a caller’s own error class survives');
      });

      await t.step(
        'a settled mutation is never reported as cancelled',
        async () => {
          const controller = new AbortController();
          const row = await client.label.create({
            data: { name: 'cancel-late' },
            select: { name: true },
            signal: controller.signal,
          });
          controller.abort(); // after the fact: a no-op on a settled query
          assertSame(row, { name: 'cancel-late' }, 'the mutation resolved');
          assertSame(
            await client.label.count({
              where: { name: { eq: 'cancel-late' } },
            }),
            1,
            '…and stayed committed',
          );
        },
      );

      await t.step(
        'an unrelated failure under a signal is still itself',
        async () => {
          const controller = new AbortController();
          // The signal never fires: the driver's own error must survive the
          // cancellation wrapper untouched, mapped as usual
          // (specs/cancellation.md edge cases).
          let raised: Loose;
          try {
            await client.label.create({
              data: { name: 'news' }, // already seeded: a unique violation
              signal: controller.signal,
            });
          } catch (error) {
            raised = error;
          }
          assertSame(raised?.name, 'UniqueViolationError', `${raised}`);
          assertSame(raised.code, '23505', 'the mapped class, not an abort');
          // …and the same on a cursor walk.
          let fromStream: Loose;
          try {
            for await (
              const row of client.user.findMany({
                where: {
                  $sql: (_col: Loose, s: Loose) => s`no_such_column = 1`,
                },
                stream: true,
                signal: controller.signal,
              })
            ) void row;
          } catch (error) {
            fromStream = error;
          }
          assert(
            /no_such_column/.test(String(fromStream?.message)),
            `the walk's own error surfaced (${fromStream})`,
          );
          assert(!controller.signal.aborted, 'the signal never fired');
        },
      );

      await t.step(
        'a signal does not fragment the statement cache',
        async () => {
          const cache = cacheOf(client)!;
          const where = { name: { like: 'cache%' } };
          await client.label.findMany({ where });
          const before = { ...cache.stats };
          await client.label.findMany({
            where,
            signal: new AbortController().signal,
          });
          assertSame(
            cache.stats.compiles - before.compiles,
            0,
            'no new compile',
          );
          assertSame(
            cache.stats.bypasses - before.bypasses,
            0,
            'and no bypass',
          );
          assertSame(
            cache.stats.hits - before.hits,
            1,
            'the unsignalled entry served the signalled query',
          );
        },
      );

      await t.step('a stream walk ends at the abort', async () => {
        const controller = new AbortController();
        const rows: Loose[] = [];
        let raised: Loose;
        try {
          for await (
            const row of client.label.findMany({
              orderBy: { id: 'asc' },
              stream: { chunk: 1 },
              signal: controller.signal,
            })
          ) {
            rows.push(row);
            controller.abort();
          }
        } catch (error) {
          raised = error;
        }
        assertSame(rows.length, 1, 'the row already fetched was delivered');
        assertSame(
          raised?.name,
          'AbortError',
          'the walk ended with the reason',
        );
        const event = events.at(-1);
        assertSame(event.error, raised, 'the walk reported the reason too');
        assertSame(event.rows, undefined, '…as a failed walk');
      });

      await t.step('a MutationStream stops at the abort', async () => {
        const finish = (stream: Loose) =>
          new Promise<Loose>((resolve) =>
            stream.on(
              'finish',
              (count: number, committed: boolean) =>
                resolve({ count, committed }),
            )
          );
        // Default mode: the abort rolls the whole stream back.
        const controller = new AbortController();
        const errors: Loose[] = [];
        const applied: Loose[] = [];
        const stream = client.label.createMany({
          data: [{ name: 'ms-a' }, { name: 'ms-b' }, { name: 'ms-c' }],
          stream: true,
          signal: controller.signal,
        });
        stream.on('data', (row: Loose) => {
          applied.push(row);
          controller.abort();
        });
        stream.on('error', (error: Loose) => errors.push(error));
        assertSame(
          await finish(stream),
          { count: 0, committed: false },
          'the default mode rolled back',
        );
        assertSame(applied.length, 1, 'one row was applied before the abort');
        assertSame(errors[0]?.name, 'AbortError', 'the reason was emitted');
        assertSame(
          await client.label.count({ where: { name: { like: 'ms-%' } } }),
          0,
          'nothing committed',
        );
        // continueOnError: the loop stops, the survivors commit.
        const second = new AbortController();
        const errors2: Loose[] = [];
        const stream2 = client.label.createMany({
          data: [{ name: 'ms2-a' }, { name: 'ms2-b' }, { name: 'ms2-c' }],
          stream: true,
          continueOnError: true,
          signal: second.signal,
        });
        stream2.on('data', () => second.abort());
        stream2.on('error', (error: Loose) => errors2.push(error));
        assertSame(
          await finish(stream2),
          { count: 1, committed: true },
          'the survivor committed',
        );
        assertSame(errors2.length, 1, 'one error, then the loop stopped');
        assertSame(
          await client.label.count({ where: { name: { like: 'ms2-%' } } }),
          1,
          'exactly the survivor is in the table',
        );
      });

      await t.step('a subscription’s signal is its lifetime', async () => {
        const controller = new AbortController();
        const sub = client.label.count({
          subscribe: true,
          signal: controller.signal,
        });
        const destroyed = new Promise((resolve) => sub.on('destroy', resolve));
        await new Promise((resolve) => sub.on('data', resolve));
        assertSame(client.$metrics().live.subscriptions, 1, 'registered');
        controller.abort();
        await destroyed;
        assertSame(
          client.$metrics().live.subscriptions,
          0,
          'the abort destroyed it',
        );
        // An already-aborted signal: destroyed before the first refresh can
        // emit, and the surface is dead.
        const dead = new AbortController();
        dead.abort();
        const stillborn = client.label.count({
          subscribe: true,
          signal: dead.signal,
        });
        let sawData = false;
        stillborn.on('data', () => {
          sawData = true;
        });
        await sleep(150);
        assert(!sawData, 'no data from a subscription that never lived');
        assertSame(client.$metrics().live.subscriptions, 0, 'not registered');
        assertThrows(
          () => stillborn.reload(),
          'destroyed',
          'the surface is dead',
        );
        // A long-lived signal outlives the subscriptions made on it: each
        // one destroyed by hand takes its listener with it (B172).
        const app = new AbortController();
        let listening = 0;
        const add = app.signal.addEventListener.bind(app.signal);
        const remove = app.signal.removeEventListener.bind(app.signal);
        Object.assign(app.signal, {
          addEventListener: (...args: Parameters<typeof add>) => {
            listening++;
            add(...args);
          },
          removeEventListener: (...args: Parameters<typeof remove>) => {
            listening--;
            remove(...args);
          },
        });
        for (let i = 0; i < 20; i++) {
          const sub = client.label.count({
            subscribe: true,
            signal: app.signal,
          });
          sub.destroy();
        }
        assertSame(listening, 0, 'no listener left on the shared signal');
        const kept = client.label.count({
          subscribe: true,
          signal: app.signal,
        });
        const gone = new Promise((resolve) => kept.on('destroy', resolve));
        assertSame(listening, 1, 'a live one keeps its listener');
        app.abort();
        await gone; // …and the abort still destroys it
      });

      await t.step(
        'a transaction’s signal reaches every statement inside',
        async () => {
          const controller = new AbortController();
          await assertThrows(
            () =>
              client.$transaction(async (tx: Loose) => {
                await tx.label.create({ data: { name: 'tx-cancel' } });
                controller.abort();
                await tx.label.count({});
              }, { signal: controller.signal }),
            'aborted',
            'the callback’s next statement was cancelled',
          );
          assertSame(
            await client.label.count({ where: { name: { eq: 'tx-cancel' } } }),
            0,
            'and the transaction rolled back',
          );
          // The batch form: adoption hands the transaction's signal in beside
          // the connection.
          let raised: Loose;
          try {
            await client.$transaction([slow(client, 5)], {
              signal: AbortSignal.timeout(100),
            });
          } catch (error) {
            raised = error;
          }
          assertSame(
            raised?.name,
            'TimeoutError',
            `the adopted query saw the transaction’s signal (${raised})`,
          );
          // The manual form carries it too: its client's statements are
          // cancellable, its control statements are not.
          const manual = new AbortController();
          const tx = await client.$transaction({ signal: manual.signal });
          await tx.label.count({});
          manual.abort(new Error('manual withdrawal'));
          await assertThrows(
            () => tx.label.count({}),
            'manual withdrawal',
            'the manual client honors the transaction’s signal',
          );
          await tx.$rollback(); // …and ROLLBACK still goes through
          // Checked before BEGIN: a doomed transaction stays off the wire.
          const dead = new AbortController();
          dead.abort(new Error('never mind'));
          await assertThrows(
            () =>
              client.$transaction((tx: Loose) => tx.label.count({}), {
                signal: dead.signal,
              }),
            'never mind',
            'no BEGIN for an aborted signal',
          );
        },
      );

      await t.step(
        'a query’s own signal and the scope’s both apply',
        async () => {
          const own = new AbortController();
          const reason = new Error('this query only');
          let raised: Loose;
          try {
            await client.$transaction(async (tx: Loose) => {
              const pending = slow(tx, 5, { signal: own.signal });
              setTimeout(() => own.abort(reason), 100);
              await pending;
            }, { signal: new AbortController().signal });
          } catch (error) {
            raised = error;
          }
          assertSame(raised, reason, 'the query’s own signal fired first');
        },
      );

      await t.step(
        'a transaction’s signal is a deadline for the whole callback (B237)',
        async () => {
          // One connection, and a callback that waits on something that is
          // not a statement: the abort used to reach nothing, and the
          // transaction held the pool's only connection for good.
          const one = postgres(url, { max: 1 });
          const lone: Loose = createClient({
            cache: CACHE_OPTIONS,
            connection: one,
            metadata,
            defaultLang: 'en',
            custom: CUSTOM,
          });
          let abandoned: Loose;
          let raised: Loose;
          let started = 0;
          // The deadline passes once the callback waits on something that
          // is not a statement. A clock started before the call raced the
          // callback itself: on a loaded runner v0.15.0's CI took longer
          // than 200 ms to BEGIN, the signal fired before the callback ran,
          // and `abandoned` was never set. The reason is the one
          // `AbortSignal.timeout` gives, on every runtime.
          const deadline = new AbortController();
          try {
            await lone.$transaction(async (tx: Loose) => {
              abandoned = tx;
              await tx.label.create({ data: { name: 'b237' } });
              started = performance.now();
              setTimeout(
                () =>
                  deadline.abort(
                    new DOMException(
                      'The operation was aborted due to timeout',
                      'TimeoutError',
                    ),
                  ),
                200,
              );
              await new Promise(() => {}); // an HTTP call that never answers
            }, { signal: deadline.signal });
          } catch (error) {
            raised = error;
          }
          assertSame(raised?.name, 'TimeoutError', 'the signal’s reason');
          assert(
            performance.now() - started < 2000,
            'rejected at the deadline',
          );
          assertSame(
            await lone.label.count({
              where: { name: { eq: 'b237' } },
              signal: AbortSignal.timeout(3000),
            }),
            0,
            'rolled back, and the connection is free for the next read',
          );
          // Refused before dispatch, with the reason every statement of the
          // scope gets once its signal fired.
          await assertThrows(
            () => abandoned.label.count({}),
            'aborted due to timeout',
            'the abandoned callback’s next statement is refused',
          );
          await lone.$disconnect();
          await one.end();
        },
      );

      await t.step(
        'a timeout that never started says what it waited for (B238)',
        async () => {
          // Two transactions hang (B237's shape) on a pool of two: the next
          // read never reaches the server, and its timeout used to blame the
          // query.
          const two = postgres(url, { max: 2 });
          const starved: Loose = createClient({
            cache: CACHE_OPTIONS,
            connection: two,
            metadata,
            defaultLang: 'en',
            custom: CUSTOM,
            queryTimeout: 400,
          });
          await starved.user.count({});
          const release = new AbortController();
          const hung = [1, 2].map(() =>
            starved.$transaction(async (tx: Loose) => {
              await tx.label.count({});
              await new Promise(() => {});
            }, { signal: release.signal }).catch(() => {})
          );
          await sleep(200);
          let raised: Loose;
          try {
            await starved.user.findOne({ where: { id: 2 } });
          } catch (error) {
            raised = error;
          }
          assert(raised instanceof QueryTimeoutError, `the class (${raised})`);
          assertSame(raised.started, false, 'it never started');
          assertSame(
            [raised.pool?.max, raised.pool?.busy, raised.pool?.idle],
            [2, 2, 0],
            'the pool at that moment',
          );
          assert(
            raised.message.includes('never started: it waited queryTimeout') &&
              raised.message.includes('busy 2, idle 0'),
            raised.message,
          );
          release.abort();
          await Promise.all(hung);

          // Inside a transaction there is one connection and no pool: the
          // wait is behind the transaction's own earlier statement. It never
          // reached the server, so the transaction is not aborted: caught,
          // it lets the callback commit (B243; it used to fail the
          // transaction with the driver's raw 57014).
          let behind: Loose;
          const outcome = await starved.$transaction(async (tx: Loose) => {
            // A signal of its own: no queryTimeout on the long one.
            const long = slow(tx, 1, { signal: new AbortController().signal });
            const first = Promise.resolve(long).catch(() => {});
            await sleep(50);
            try {
              await tx.label.count({});
            } catch (error) {
              behind = error;
            }
            await first;
            await tx.label.count({}); // the transaction still takes statements
            return 'committed';
          });
          assertSame(outcome, 'committed', 'the transaction commits');
          assert(behind instanceof QueryTimeoutError, `the class (${behind})`);
          assert(
            behind.started === false && behind.pool === undefined &&
              behind.message.includes(
                'for an earlier statement of its transaction to finish',
              ),
            behind.message,
          );
          await starved.$disconnect();
          await two.end();
        },
      );

      await t.step(
        'on a warm, saturated pool a deadline holds (B169)',
        async () => {
          // One connection, open, and busy for 1.5 s. The driver used to
          // pipeline the next query onto it, where a cancel could only mark
          // it: a fast read resolved after the sleep, and a queued write
          // could commit past its deadline.
          const one = postgres(url, { max: 1 });
          const busy: Loose = createClient({
            cache: CACHE_OPTIONS,
            connection: one,
            metadata,
            defaultLang: 'en',
            custom: CUSTOM,
          });
          await busy.user.count({}); // warm: the connection is open
          // …and knows the holder's statement: a first run describes before
          // it executes, which parks the connection as full, not busy.
          await slow(busy, 0);
          // A query promise is lazy: resolve it to start the holder.
          const hold = () => Promise.resolve(slow(busy, 1.5));
          /** How long `run` took to reject, and with what. */
          const timed = async (run: () => Promise<unknown>) => {
            const started = performance.now();
            let raised: Loose;
            try {
              await run();
            } catch (error) {
              raised = error;
            }
            return { raised, ms: performance.now() - started };
          };
          const deadline = () => AbortSignal.timeout(150);
          const within = (ms: number, what: string) =>
            assert(ms < 1000, `${what} settled at ${Math.round(ms)} ms`);

          let holding = hold();
          await sleep(50);
          const read = await timed(() =>
            busy.user.count({ signal: deadline() })
          );
          assertSame(read.raised?.name, 'TimeoutError', 'a fast read rejects');
          within(read.ms, 'the fast read');
          const write = await timed(() =>
            busy.label.create({
              data: { name: 'saturated' },
              signal: deadline(),
            })
          );
          assertSame(write.raised?.name, 'TimeoutError', 'a write rejects');
          within(write.ms, 'the write');
          await holding;
          assertSame(
            await busy.label.count({ where: { name: { eq: 'saturated' } } }),
            0,
            'and was never sent',
          );

          // The transaction forms waited for a connection with no signal at
          // all: they rejected once the holder freed it.
          let ran = false;
          holding = hold();
          await sleep(50);
          const callback = await timed(() =>
            busy.$transaction(async (tx: Loose) => {
              ran = true;
              await tx.label.create({ data: { name: 'saturated' } });
            }, { signal: deadline() })
          );
          assertSame(callback.raised?.name, 'TimeoutError', 'callback form');
          within(callback.ms, 'the callback form');
          const batch = await timed(() =>
            busy.$transaction(
              [busy.label.create({ data: { name: 'saturated' } })],
              { signal: deadline() },
            )
          );
          assertSame(batch.raised?.name, 'TimeoutError', 'batch form');
          within(batch.ms, 'the batch form');
          const manual = await timed(() =>
            busy.$transaction({ signal: deadline() })
          );
          assertSame(manual.raised?.name, 'TimeoutError', 'manual form');
          within(manual.ms, 'the manual form');
          await holding;
          // The connection each form got late went back: a pool of one
          // still answers, and none of the bodies ran.
          assertSame(
            await busy.label.count({ where: { name: { eq: 'saturated' } } }),
            0,
            'nothing was written',
          );
          assertSame(ran, false, 'the callback never ran');
          await busy.$disconnect();
          await one.end();
        },
      );

      await client.$disconnect();
      await sql.end();
      rmSync(dir, { recursive: true });
    },
  );
});
