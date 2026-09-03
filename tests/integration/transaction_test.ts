// M3 $transaction (specs/transactions.md): the callback form, the tuple
// batch adopting lazy QueryPromises, the manual client with $commit /
// $rollback / $savepoint, and TransactionOptions — against the fixture DB
// with driver-level statement counting.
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
import { assertSame, assertThrows } from './asserts.ts';

// deno-lint-ignore no-explicit-any
type Loose = any;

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
        custom: {
          user: {
            resolvers: {
              totalFBFriends: {
                resolve: (rows: Loose[]) => rows.map(() => 0),
              },
              mutualFriends: {
                resolve: (rows: Loose[]) => rows.map(() => 0),
              },
            },
          },
          place: {
            expressions: {
              distance: { sql: (s: Loose) => s`0` },
              nameLength: { sql: (s: Loose) => s`length(name)` },
            },
          },
        } as Loose,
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

        // A failed BEGIN releases the reserved connection and rethrows.
        await assertThrows(
          () => client.$transaction({ isolationLevel: 'bogus level' }),
          'syntax error',
          'invalid isolation level',
        );
        assert(
          (await client.user.count({})) === 2,
          'connection still usable after the failed BEGIN',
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

      await sql.end();
      rmSync(dir, { recursive: true });
    },
  );
});
