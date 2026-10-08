// M3 $transaction (specs/transactions.md): the callback form, the tuple
// batch adopting lazy QueryPromises, the manual client with $commit /
// $rollback / $savepoint, and TransactionOptions — against the fixture DB
// with driver-level statement counting. The B19 steps add the SET LOCAL
// timeouts and their two error classes, callback-form retry (synthetic and
// a real serialization failure), and the transaction counters.
import { test } from '../runtime.ts';
import { rmSync } from 'node:fs';
import postgres from 'postgres';
import {
  createClient,
  DatabaseError,
  LockTimeoutError,
  QueryCancelledError,
  TransactionAbortedError,
  UniqueViolationError,
} from '../../src/mod.ts';
import {
  assert,
  CACHE_OPTIONS,
  generateFixtureArtifacts,
  readFixtureSql,
  readSeedSql,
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
      nameLength: { sql: (s: Loose) => s`length(name)` },
    },
  },
};

test('M3 transactions', async (t) => {
  await withDatabase(
    'transaction',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const { dir, metadata } = await generateFixtureArtifacts(url);
      let statements = 0;
      const queries: string[] = [];
      const sql = postgres(url, {
        max: 1,
        debug: (_connection: number, query: string) => {
          statements++;
          queries.push(query);
        },
      });
      const client: Loose = createClient({
        cache: CACHE_OPTIONS,
        connection: sql,
        metadata,
        defaultLang: 'en',
        custom: CUSTOM,
      });
      await client.user.findOne({ where: { id: 1 } }); // warm the connection

      await t.step('callback form: commit and rollback', async () => {
        const result = await client.$transaction(async (tx: Loose) => {
          const created = await tx.comment.create({
            data: { content: 'tx 1', userId: 1, articleId: 1 },
            select: { id: true },
          });
          await tx.comment.update({
            where: { id: created.id },
            data: { content: 'tx 1b' },
          });
          return created.id;
        });
        assertSame(
          await client.comment.findOne({
            where: { id: result },
            select: { content: true },
          }),
          { content: 'tx 1b' },
          'callback work committed',
        );
        await assertThrows(
          () =>
            client.$transaction(async (tx: Loose) => {
              await tx.comment.create({
                data: { content: 'doomed', userId: 1, articleId: 1 },
              });
              throw new Error('abort the callback');
            }),
          'abort the callback',
          'callback throw propagates',
        );
        assert(
          (await client.comment.count({
            where: { content: { eq: 'doomed' } },
          })) === 0,
          'callback throw rolled back',
        );
      });

      await t.step(
        'a failure keeps the frame that called $transaction (B298)',
        async () => {
          const caught = async (run: () => Promise<unknown>) => {
            try {
              await run();
            } catch (error) {
              return error;
            }
            throw new Error('expected a rejection');
          };
          // A statement's error inside the body: its async chain leads back
          // to the driver's BEGIN, and the caller's frames are appended.
          async function signUpHandler() {
            return await client.$transaction(async (tx: Loose) => {
              await tx.label.create({ data: { name: 'b298' } });
              await tx.label.create({ data: { name: 'b298' } });
            });
          }
          const unique = await caught(signUpHandler) as Error;
          assert(
            unique.stack!.includes('signUpHandler'),
            `the callback form: ${unique.stack}`,
          );
          async function batchHandler() {
            return await client.$transaction([
              client.label.create({ data: { name: 'b298' } }),
              client.label.create({ data: { name: 'b298' } }),
            ]);
          }
          const batch = await caught(batchHandler) as Error;
          assert(
            batch.stack!.includes('batchHandler'),
            `the batch form: ${batch.stack}`,
          );
          // An error object the body throws twice carries the frames once;
          // a thrown non-Error is left as it is.
          const shared = new Error('shared');
          async function twiceHandler() {
            return await client.$transaction(() => Promise.reject(shared));
          }
          for (let i = 0; i < 2; i++) await caught(twiceHandler);
          assertSame(
            shared.stack!.split('twiceHandler').length,
            2,
            'one copy',
          );
          assertSame(
            await caught(() =>
              client.$transaction(() => Promise.reject('a string'))
            ),
            'a string',
            'not an Error',
          );
        },
      );

      await t.step(
        'a raw error leaving $transaction keeps its class and code (B381)',
        async () => {
          // The driver defines a server error's `stack` read-only; assigning
          // it made every raw error leaving a transaction a TypeError.
          async function rawHandler(form: string) {
            if (form === 'batch') {
              return await client.$transaction([client.$execute`select 1/0`]);
            }
            return await client.$transaction(async (tx: Loose) => {
              await tx.$execute`select 1/0`;
            }, form === 'retry' ? { retry: true } : undefined);
          }
          for (const form of ['callback', 'retry', 'batch']) {
            let caught: Loose;
            try {
              await rawHandler(form);
            } catch (error) {
              caught = error;
            }
            assertSame(caught?.name, 'PostgresError', `${form}: the class`);
            assertSame(caught.code, '22012', `${form}: the code`);
            assert(
              String(caught.stack).includes('rawHandler'),
              `${form}: the caller frame: ${caught.stack}`,
            );
          }
        },
      );

      await t.step('options land in BEGIN', async () => {
        await assertThrows(
          () =>
            client.$transaction(
              (tx: Loose) =>
                tx.comment.create({
                  data: { content: 'ro', userId: 1, articleId: 1 },
                }),
              {
                isolationLevel: 'serializable',
                readOnly: true,
                deferrable: true,
              },
            ),
          'read-only',
          'writes fail in a read-only transaction',
        );
        await client.$transaction(
          (tx: Loose) => tx.user.count({}),
          { isolationLevel: 'repeatable read' },
        );
        assert(
          queries.some((query) =>
            query === 'begin isolation level repeatable read'
          ),
          'isolation level rode the BEGIN',
        );
      });

      await t.step('batch form: tuple, sequential, atomic', async () => {
        const before = statements;
        const [count, alice, created] = await client.$transaction([
          client.user.count({}),
          client.user.findOne({ where: { id: 1 }, select: { name: true } }),
          client.comment.create({
            data: { content: 'batched', userId: 1, articleId: 1 },
            select: { content: true },
          }),
        ]);
        assert(count === 2, 'count rode the transaction');
        assertSame(alice, { name: 'Alice' }, 'tuple order preserved');
        assertSame(created, { content: 'batched' }, 'mutation adopted');
        assert(
          statements - before === 5,
          `begin + 3 + commit, saw ${statements - before}`,
        );

        assertSame(await client.$transaction([]), [], 'empty batch');

        // All-or-nothing: a failing member rolls back the ones before it.
        await assertThrows(
          () =>
            client.$transaction([
              client.comment.create({
                data: { content: 'batch doomed', userId: 1, articleId: 1 },
              }),
              client.user.update({ where: { id: 999 }, data: { name: 'x' } }),
            ]),
          'matched no row',
          'failing batch member',
        );
        assert(
          (await client.comment.count({
            where: { content: { eq: 'batch doomed' } },
          })) === 0,
          'batch rolled back as one',
        );

        // Only not-yet-dispatched cosmo queries are batchable.
        await assertThrows(
          () => client.$transaction([Promise.resolve(1)]),
          'not-yet-dispatched cosmo queries',
          'plain promise rejected',
        );
        const dispatched = client.user.count({});
        await dispatched;
        await assertThrows(
          () => client.$transaction([dispatched]),
          'already-dispatched',
          'dispatched query rejected',
        );
      });

      await t.step('manual client: commit, rollback, savepoints', async () => {
        const tx = await client.$transaction({
          isolationLevel: 'repeatable read',
        });
        await tx.comment.create({
          data: { content: 'manual 1', userId: 1, articleId: 1 },
        });
        const sp = await tx.$savepoint('before "import"');
        await tx.comment.create({
          data: { content: 'manual 2', userId: 1, articleId: 1 },
        });
        await sp.rollback(); // keep manual 1, drop manual 2
        const auto = await tx.$savepoint();
        await tx.comment.create({
          data: { content: 'manual 3', userId: 1, articleId: 1 },
        });
        await auto.release(); // fold manual 3 into the transaction
        assert(
          typeof tx.$execute === 'function',
          '$execute rides the manual client',
        );
        await tx.$commit();
        const kept = await client.comment.findMany({
          where: { content: { startsWith: 'manual' } },
          select: { content: true },
          orderBy: { content: 'asc' },
        });
        assertSame(
          kept,
          [{ content: 'manual 1' }, { content: 'manual 3' }],
          'savepoint rollback/release semantics',
        );

        const tx2 = await client.$transaction();
        await tx2.comment.create({
          data: { content: 'manual doomed', userId: 1, articleId: 1 },
        });
        await tx2.$rollback();
        assert(
          (await client.comment.count({
            where: { content: { eq: 'manual doomed' } },
          })) === 0,
          '$rollback discarded the work',
        );

        // A level that is not one of the three is refused before anything
        // is reserved. The manual form sends BEGIN over the simple protocol,
        // where this was a second statement that dropped the table and
        // committed it (backlog B72).
        const sent = statements;
        await assertThrows(
          () =>
            client.$transaction({
              isolationLevel: 'serializable; drop table comments; commit',
            }),
          "isolationLevel must be 'read committed', 'repeatable read' or 'serializable'",
          'a second statement in the level',
        );
        assert(statements === sent, 'nothing reached the server');
        // A SET LOCAL Postgres refuses fails after BEGIN, inside an aborted
        // transaction. Released like that, the connection answered every
        // later query with 25P02 — and this pool has one connection.
        await assertThrows(
          () => client.$transaction({ statementTimeout: 2 ** 31 }),
          'statement_timeout',
          'a timeout past the server range',
        );
        // The callback form pipelines the SET LOCAL ahead of the body (B203):
        // the body's statement then fails with 25P02, and the SET's own
        // error is what the caller sees.
        await assertThrows(
          () =>
            client.$transaction((tx: Loose) => tx.user.count({}), {
              statementTimeout: 2 ** 31,
            }),
          'statement_timeout',
          'the cause, not the aborted transaction it left',
        );
        // A body that sent nothing succeeded on its own; the refused SET
        // still fails the transaction.
        await assertThrows(
          () =>
            client.$transaction(() => Promise.resolve(1), {
              statementTimeout: 2 ** 31,
            }),
          'statement_timeout',
          'a body that never queried',
        );
        assert(
          (await client.user.count({})) === 2,
          'connection still usable after the failed SET LOCAL',
        );
      });

      await t.step('laziness: batch members dispatch only once', async () => {
        const before = statements;
        const pending = client.user.count({});
        assert(statements === before, 'construction does not dispatch');
        const [n] = await client.$transaction([pending]);
        assert(n === 2, 'adopted result');
        await assertThrows(
          () => client.$transaction([pending]),
          'already-dispatched',
          're-adoption rejected',
        );
      });

      // ---- B19: timeouts, cancellation-free retry, the counters ----

      /** A statement that sleeps once (an uncorrelated subquery is an
       * InitPlan), through the typed surface. `on` matters: the pool is
       * max: 1, so a transaction's own client is the only one that can run
       * while that transaction is open. */
      const slow = (on: Loose, seconds: number) =>
        on.user.count({
          where: {
            $sql: (_col: Loose, s: Loose) =>
              s`(select pg_sleep(${seconds})) is null`,
          },
        });

      await t.step('timeouts ride SET LOCAL after BEGIN', async () => {
        await client.$transaction((tx: Loose) => tx.user.count({}), {
          statementTimeout: 5000,
          lockTimeout: 1000,
        });
        const at = queries.indexOf('set local statement_timeout = 5000');
        assert(at > 0, `the statement timeout was emitted (${queries.at(-1)})`);
        assert(
          queries[at - 1].startsWith('begin'),
          `immediately after BEGIN (${queries[at - 1]})`,
        );
        assertSame(
          queries[at + 1],
          'set local lock_timeout = 1000',
          'then the lock timeout',
        );
        // An expiring statement_timeout is a QueryCancelledError.
        let raised: Loose;
        try {
          await client.$transaction((tx: Loose) => slow(tx, 2), {
            statementTimeout: 60,
          });
        } catch (error) {
          raised = error;
        }
        assert(
          raised instanceof QueryCancelledError,
          `statement timeout class (got ${String(raised)})`,
        );
        assertSame(raised.code, '57014', 'SQLSTATE');
        assert(
          raised.message.includes('statement timeout'),
          'the server’s own wording rides along',
        );
        // SET LOCAL reverts at COMMIT: the same pooled connection (max: 1)
        // runs a slower statement afterwards without a murmur.
        assertSame(await slow(client, 0.2), 0, 'the knob did not leak out');
        await assertThrows(
          () =>
            client.$transaction((tx: Loose) => tx.user.count({}), {
              statementTimeout: 1.5,
            }),
          'statementTimeout must be a non-negative integer',
          'interpolated, so validated first',
        );
      });

      await t.step('lock timeout is a LockTimeoutError', async () => {
        // The holder needs its own pool: this client's is max: 1.
        const other = postgres(url, { max: 1 });
        const holder: Loose = createClient({
          cache: CACHE_OPTIONS,
          connection: other,
          metadata,
          defaultLang: 'en',
          custom: CUSTOM,
        });
        const held = await holder.$transaction();
        await held.label.update({ where: { id: 3 }, data: { name: 'held' } });
        let raised: Loose;
        try {
          await client.$transaction(
            (tx: Loose) =>
              tx.label.update({ where: { id: 3 }, data: { name: 'waiting' } }),
            { lockTimeout: 100 },
          );
        } catch (error) {
          raised = error;
        }
        assert(
          raised instanceof LockTimeoutError,
          `lock timeout class (got ${String(raised)})`,
        );
        assertSame(raised.code, '55P03', 'SQLSTATE');
        await held.$rollback();
        await holder.$disconnect();
        await other.end();
      });

      await t.step('retry: budget, delay and predicate', async () => {
        class Flaky extends Error {}
        let calls = 0;
        const started = Date.now();
        const value = await client.$transaction(async (tx: Loose) => {
          calls++;
          await tx.user.count({});
          if (calls < 3) throw new Flaky('again');
          return 'committed';
        }, {
          // A signal that never fires: the delay is waited out with the
          // listener attached, then removed.
          signal: new AbortController().signal,
          retry: {
            attempts: 3,
            delay: 10,
            on: (error: Loose) => error instanceof Flaky,
          },
        });
        assertSame(value, 'committed', 'the succeeding attempt resolves');
        assertSame(calls, 3, 'attempts include the first');
        assert(Date.now() - started >= 20, 'both delays were waited out');
        // The budget is exhausted, and the last attempt’s error is thrown
        // exactly as it was raised.
        let calls2 = 0;
        let raised: Loose;
        try {
          await client.$transaction(() => {
            calls2++;
            throw new Flaky('always');
          }, { retry: { attempts: 2, on: (e: Loose) => e instanceof Flaky } });
        } catch (error) {
          raised = error;
        }
        assert(raised instanceof Flaky, 'the callback’s own error, unwrapped');
        assertSame(raised.message, 'always', 'unchanged');
        assertSame(calls2, 2, 'the budget bounds the loop');
        // The default predicate is ConcurrencyError alone.
        let calls3 = 0;
        await assertThrows(
          () =>
            client.$transaction(() => {
              calls3++;
              throw new Flaky('not concurrent');
            }, { retry: true }),
          'not concurrent',
          'a non-concurrency failure is not retried',
        );
        assertSame(calls3, 1, '…and ran once');
        // attempts: 1 spells "no retry".
        let calls4 = 0;
        await assertThrows(
          () =>
            client.$transaction(() => {
              calls4++;
              throw new Flaky('once');
            }, { retry: { attempts: 1, on: () => true } }),
          'once',
          'attempts: 1',
        );
        assertSame(calls4, 1, 'one attempt');
      });

      await t.step('retry: an abort during the delay', async () => {
        // specs/transactions.md: the wait is interrupted, its timer cleared.
        class Flaky extends Error {}
        const controller = new AbortController();
        let calls = 0;
        const started = Date.now();
        const timer = setTimeout(() => controller.abort(), 60);
        await assertThrows(
          () =>
            client.$transaction(() => {
              calls++;
              throw new Flaky('retry me');
            }, {
              signal: controller.signal,
              retry: {
                attempts: 4,
                delay: 30_000,
                on: (e: Loose) => e instanceof Flaky,
              },
            }),
          'aborted',
          'the abort reason, not the callback error',
        );
        clearTimeout(timer);
        assertSame(calls, 1, 'the second attempt never started');
        assert(Date.now() - started < 5000, 'and the 30s timer was cleared');
      });

      await t.step('retry: a real serialization failure', async () => {
        // Under repeatable read, a concurrent update committed after this
        // transaction's snapshot raises 40001 at the update — the default
        // predicate's case. The holder commits while attempt 1 is blocked on
        // its row lock; attempt 2 sees the new row version and succeeds.
        const other = postgres(url, { max: 1 });
        const holder: Loose = createClient({
          cache: CACHE_OPTIONS,
          connection: other,
          metadata,
          defaultLang: 'en',
          custom: CUSTOM,
        });
        const held = await holder.$transaction();
        await held.label.update({ where: { id: 3 }, data: { name: 'first' } });
        const before = client.$metrics().transactions;
        let attempts = 0;
        const commit = setTimeout(() => void held.$commit(), 100);
        const name = await client.$transaction(async (tx: Loose) => {
          attempts++;
          const row = await tx.label.update({
            where: { id: 3 },
            data: { name: `second-${attempts}` },
            select: { name: true },
          });
          return row.name;
        }, { isolationLevel: 'repeatable read', retry: true });
        clearTimeout(commit);
        assertSame(attempts, 2, 'the serialization failure was retried');
        assertSame(name, 'second-2', 'the second attempt’s row');
        const after = client.$metrics().transactions;
        assertSame(after.retries - before.retries, 1, 'one retry counted');
        assertSame(after.count - before.count, 2, 'both attempts counted');
        await holder.$disconnect();
        await other.end();
      });

      await t.step(
        'retry: the default carries 20 transactions over one hot spot (B210)',
        async () => {
          // Serializable count-then-insert on the same rows: every pair
          // conflicts. The first attempts are held at a barrier after their
          // read, so all twenty overlap however loaded the machine is; the
          // retries then run free. Three immediate attempts lost 16 of 20.
          const N = 20;
          const pool: Loose = createClient({
            cache: CACHE_OPTIONS,
            connection: `${url}?max=${N}`,
            metadata,
            defaultLang: 'en',
            custom: CUSTOM,
          });
          let arrived = 0;
          let open!: () => void;
          const barrier = new Promise<void>((resolve) => (open = resolve));
          const deadline = setTimeout(() => open(), 10_000);
          const before = pool.$metrics().transactions;
          const results = await Promise.allSettled(
            Array.from({ length: N }, (_, worker) => {
              let attempt = 0;
              return pool.$transaction(async (tx: Loose) => {
                attempt++;
                const n = await tx.label.count({
                  where: { name: { startsWith: 'hot-' } },
                });
                if (attempt === 1 && ++arrived === N) open();
                if (attempt === 1) await barrier;
                await tx.label.create({
                  data: { name: `hot-${worker}-${n}-${attempt}` },
                });
              }, { isolationLevel: 'serializable', retry: true });
            }),
          );
          clearTimeout(deadline);
          const after = pool.$metrics().transactions;
          await pool.$disconnect();
          const failed = results.filter((r) => r.status === 'rejected');
          assertSame(
            failed.map((r) => String((r as PromiseRejectedResult).reason)),
            [],
            'no transaction lost',
          );
          assert(after.retries - before.retries > 0, 'they did conflict');
        },
      );

      await t.step('retry: a cached plan a migration invalidated', async () => {
        // `ALTER COLUMN … TYPE` under a running client invalidates every
        // prepared statement that projects the column. Outside a transaction
        // the driver re-prepares and retries invisibly; inside one the
        // server has already aborted the transaction, so the body must run
        // again — which is what the default predicate now allows
        // (specs/transactions.md "Retry").
        const admin = postgres(url, { prepare: false });
        try {
          // Warm the statement inside a transaction, so the plan cached on
          // this connection is the one the ALTER invalidates. Twice: a shape
          // prepares from its second use (B158).
          const read = (tx: Loose) =>
            tx.label.findMany({ where: { id: 3 }, select: { id: true } });
          await client.$transaction((tx: Loose) => read(tx));
          await client.$transaction((tx: Loose) => read(tx));
          await admin`alter table labels alter column id type bigint`;

          let attempts = 0;
          const rows = await client.$transaction(async (tx: Loose) => {
            attempts++;
            return await read(tx);
          }, { retry: true });
          assertSame(attempts, 2, 'the stale plan was retried');
          assertSame(rows.length, 1, 'and the second attempt read the row');

          // Without `retry` a transaction is one attempt: the driver's own
          // error surfaces, which is why a type-changing migration is the
          // case for turning retries on. (The successful attempt above left
          // a fresh plan on this connection; putting the column back
          // invalidates it again.)
          await admin`alter table labels alter column id type integer`;
          const raw = await client
            .$transaction((tx: Loose) => read(tx))
            .catch((error: Loose) => error);
          // The driver retried on its own and that retry could not succeed
          // — the server had already aborted the transaction. Fork 3.8.3
          // reports what the retry hit and keeps the trigger as `cause`,
          // so the plan-cache error reads one level down (FORK.md; before
          // 3.8.3 the trigger was reported in its place, which hid any
          // error the retry ran into).
          assertSame(raw.code, '25P02', 'the retry hit the aborted block');
          assertSame(
            raw.cause.code,
            '0A000',
            'and the stale plan is the cause it kept',
          );
          assertSame(
            raw.cause.routine,
            'RevalidateCachedQuery',
            'from plan revalidation',
          );
          // The connection dropped the stale statement on its way out, so
          // the next transaction is clean again.
          const after = await client.$transaction((tx: Loose) => read(tx));
          assertSame(after.length, 1, 'the next transaction succeeds');
        } finally {
          await admin.end();
        }
      });

      await t.step(
        'the outer client inside a callback is refused (B213)',
        async () => {
          const refused = (call: string) =>
            `cosmo: \`${call}\` inside a \`$transaction\` callback runs outside the transaction and can deadlock the pool — use the callback's \`tx\``;
          const inside = async (body: (tx: Loose) => unknown) => {
            try {
              await client.$transaction(async (tx: Loose) => {
                await body(tx);
              });
            } catch (error) {
              return (error as Error).message;
            }
            return 'committed';
          };
          assertSame(
            await inside(() => client.user.count()),
            refused('client.user.count()'),
            'a read',
          );
          assertSame(
            await inside(() =>
              client.comment.create({
                data: { content: 'outer', userId: 1, articleId: 1 },
              })
            ),
            refused('client.comment.create()'),
            'a write',
          );
          assertSame(
            await inside(() => client.user.findMany({ subscribe: true })),
            refused('client.user.findMany()'),
            'a live query, before it is built',
          );
          assertSame(
            await inside(() => client.$primary.user.findMany({})),
            refused('client.user.findMany()'),
            'the $primary scope',
          );
          assertSame(
            await inside(() => client.$execute`select 1`),
            refused('client.$execute'),
            '$execute',
          );
          assertSame(
            await inside(() => client.$transaction(async () => {})),
            refused('client.$transaction()'),
            'a second transaction',
          );
          // Built outside, awaited inside: refused at dispatch.
          const early = client.user.count();
          assertSame(
            await inside(() => early),
            refused('client.user.count()'),
            'a lazy query dispatched inside',
          );
          // The callback's own client after a timer, and the outer client
          // once the callback is over, both work.
          assertSame(
            await inside(async (tx) => {
              await new Promise((resolve) => setTimeout(resolve, 1));
              await tx.user.count();
            }),
            'committed',
            'tx inside',
          );
          assert(
            typeof (await client.user.count()) === 'number',
            'the mark does not outlive the callback',
          );
          // Work the callback started that runs after it settled inherits
          // the context, not the refusal: the transaction is over.
          let later: Promise<unknown> | undefined;
          await client.$transaction((tx: Loose) => {
            later = new Promise((resolve) => setTimeout(resolve, 20)).then(
              () => client.user.count(),
            );
            return tx.user.count();
          });
          assert(typeof (await later) === 'number', 'a timer it started');
          // Another client is another pool: it is not this callback's to
          // refuse.
          const other: Loose = createClient({
            cache: CACHE_OPTIONS,
            connection: url,
            metadata,
            defaultLang: 'en',
            custom: CUSTOM,
          });
          assertSame(
            await inside(() => other.user.count()),
            'committed',
            'a different client',
          );
          await other.$disconnect();
        },
      );

      await t.step('a $execute statement joins a batch (B222)', async () => {
        const raw = client.$execute`select 7 as n`;
        const [count, updated, unsafe] = await client.$transaction([
          client.label.count(),
          client
            .$execute`update labels set name = name where id = ${3} returning id`,
          client.$execute.unsafe('select $1::int as m', [5]),
        ]);
        assert(typeof count === 'number', 'the cosmo member');
        assertSame([...updated].map((row: Loose) => row.id), [3], 'tagged');
        assertSame(unsafe[0].m, 5, 'unsafe');
        // In order, on one connection, all-or-nothing.
        await assertThrows(
          () =>
            client.$transaction([
              client.$execute`insert into labels (name) values ('b222')`,
              client.$execute`select 1 / 0`,
            ]),
          'division by zero',
          'the failing member',
        );
        assertSame(
          await client.label.count({ where: { name: 'b222' } }),
          0,
          'rolled back',
        );
        // `.values()` rides along; a describe() is no statement's rows.
        const [values] = await client.$transaction([
          client.$execute`select 1 as a, 2 as b`.values(),
        ]);
        assertSame([...values[0]], [1, 2], 'values()');
        await assertThrows(
          () => client.$transaction([client.$execute`select 1`.describe()]),
          'a $transaction batch takes plain `$execute` statements',
          'describe()',
        );
        // The statement's own promise settles with the batch's run.
        await client.$transaction([raw]);
        assertSame((await raw)[0].n, 7, 'the original resolves');
        const ran = client.$execute`select 1`;
        await ran;
        await assertThrows(
          () => client.$transaction([ran]),
          'cannot adopt an already-dispatched $execute statement',
          'dispatched',
        );
      });

      await t.step('a statement after a caught failure (B224)', async () => {
        // A caught failure leaves the transaction aborted: the next
        // statement is a TransactionAbortedError naming the statement that
        // aborted it, with that statement's error as its cause.
        let after: Loose;
        await assertThrows(
          () =>
            client.$transaction(async (tx: Loose) => {
              await tx.label.create({ data: { name: 'news' } }).catch(
                () => undefined,
              );
              try {
                await tx.label.count();
              } catch (error) {
                after = error;
                throw error;
              }
            }),
          'this transaction was aborted by an earlier statement (label.create: UniqueViolationError)',
          'the next statement',
        );
        assert(after instanceof TransactionAbortedError, 'the class');
        assert(after instanceof DatabaseError, 'a DatabaseError');
        assertSame(after.code, '25P02', 'its SQLSTATE');
        assert(after.cause instanceof UniqueViolationError, 'the cause');
        assert(after.message.includes('`$savepoint`'), 'the way out');
        // A manual transaction says the same, and its way out — a savepoint
        // rolled back past the failure — keeps the transaction usable; the
        // next abort names the next failure.
        const tx = await client.$transaction();
        const sp = await tx.$savepoint();
        await tx.label.create({ data: { name: 'news' } }).catch(() => {});
        await assertThrows(
          () => tx.label.findMany(),
          '(label.create: UniqueViolationError)',
          'manual form',
        );
        await sp.rollback();
        assert(typeof await tx.label.count() === 'number', 'usable again');
        await tx.label.update({ where: { id: 1 }, data: { name: 'tech' } })
          .catch(() => {});
        await assertThrows(
          () => tx.label.count(),
          '(label.update: UniqueViolationError)',
          'the last failure',
        );
        await tx.$rollback();
      });

      await t.step(
        '$commit after a swallowed failure rejects (B328)',
        async () => {
          // Postgres answers COMMIT in an aborted transaction with a ROLLBACK
          // tag, not an error: $commit used to resolve, and nothing was
          // written.
          const before = await client.label.count();
          const errorsBefore = client.$metrics().transactions.commitErrors;
          const tx = await client.$transaction();
          await tx.label.create({ data: { name: 'b328-written' } });
          await tx.label.create({ data: { name: 'news' } }).catch(() => {});
          let rejected: Loose;
          try {
            await tx.$commit();
          } catch (error) {
            rejected = error;
          }
          assert(rejected instanceof TransactionAbortedError, 'rejects');
          assert(rejected.cause instanceof UniqueViolationError, 'the cause');
          assert(
            rejected.message.includes(
              'aborted by label.create (UniqueViolationError) and Postgres rolled it back',
            ),
            rejected.message,
          );
          assertSame(await client.label.count(), before, 'nothing written');
          assertSame(
            client.$metrics().transactions.commitErrors,
            errorsBefore + 1,
            'a commit error',
          );
          await tx.$rollback(); // the documented catch: a no-op
          // A failure cosmo never saw (raw SQL) still rejects; no cause.
          const raw = await client.$transaction();
          await raw.$execute`select 1/0`.catch(() => {});
          await assertThrows(
            () => raw.$commit(),
            'cosmo: $commit: the transaction was aborted and Postgres rolled it back',
            'raw failure',
          );
        },
      );

      await t.step('retry is the callback form’s alone', async () => {
        // The type layer keeps `retry` off both option types; this is the
        // untyped caller (a pre-built options object dodges the excess
        // property check).
        const options: Loose = { retry: true };
        await assertThrows(
          () => client.$transaction([client.user.count({})], options),
          'the batch form has no callback to re-run',
          'batch form',
        );
        await assertThrows(
          () => client.$transaction(options),
          'the manual form has no callback to re-run',
          'manual form',
        );
      });

      await t.step('$metrics().transactions counts every form', async () => {
        const before = client.$metrics().transactions;
        await client.$transaction((tx: Loose) => tx.user.count({}));
        await client.$transaction([client.user.count({})]);
        const manual = await client.$transaction({ statementTimeout: 1000 });
        await manual.$commit();
        const after = client.$metrics().transactions;
        assertSame(after.count - before.count, 3, 'all three forms');
        assertSame(after.retries - before.retries, 0, 'no retries here');
      });

      await sql.end();
      rmSync(dir, { recursive: true });
    },
  );
});
