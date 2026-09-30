// B186: a finished transaction's handles never reach its old connection.
// The manual form's `$commit` / `$rollback` / `$savepoint`, a savepoint
// handle, `$execute`, and a callback-form client that escaped its callback
// each used to run on the pooled connection — inside whichever transaction
// held it by then. One connection (`max: 1`) makes the reuse certain: the
// "victim" transaction is always on the connection the stale handle had.
import { test } from '../runtime.ts';
import { rmSync } from 'node:fs';
import postgres from 'postgres';
import { createClient, ForeignKeyError } from '../../src/mod.ts';
import {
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

test('B186 stale transaction handles', async (t) => {
  await withDatabase(
    'stale_tx',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const { dir, metadata } = await generateFixtureArtifacts(url);
      const notices: string[] = [];
      const sql = postgres(url, {
        max: 1,
        // A statement that reached a session with no transaction warns
        // (25P01) — the trace of a stale ROLLBACK or COMMIT.
        onnotice: (notice) => notices.push(notice.code),
      });
      // A deferred foreign key: the only way a COMMIT fails on demand.
      await sql`create table stale_parent (id int primary key)`;
      await sql`create table stale_child (id int, parent int
        references stale_parent deferrable initially deferred)`;
      const client: Loose = createClient({
        cache: CACHE_OPTIONS,
        connection: sql,
        metadata,
        defaultLang: 'en',
        custom: CUSTOM,
      });
      /** A second request's transaction on the (one) connection: it writes a
       * comment and reports whether that comment was committed. */
      const victim = async (content: string, stale: () => Promise<unknown>) => {
        const tx = await client.$transaction();
        await tx.comment.create({
          data: { content, userId: 1, articleId: 1 },
          select: { id: true },
        });
        const error = await Promise.resolve().then(stale).then(
          () => undefined,
          (e: Error) => e,
        );
        await tx.$commit();
        const kept = await client.comment.count({ where: { content } });
        return { error, kept };
      };

      await t.step(
        'a failed COMMIT, then the documented catch: $rollback is a no-op',
        async () => {
          const a = await client.$transaction();
          await a.$execute`insert into stale_child values (1, 999)`;
          let failure: unknown;
          try {
            await a.$commit();
          } catch (error) {
            failure = error;
          }
          assertSame(
            failure instanceof ForeignKeyError,
            true,
            'COMMIT failed on the deferred key',
          );
          const before = client.$metrics().transactions.failed;
          const { error, kept } = await victim(
            'b186 after failed commit',
            () => a.$rollback(),
          );
          assertSame(
            error,
            undefined,
            '$rollback resolves: already rolled back',
          );
          assertSame(kept, 1, "the other request's transaction committed");
          assertSame(
            client.$metrics().transactions.failed,
            before,
            'the no-op is not a second failed transaction',
          );
          await assertThrows(
            () => a.$commit(),
            '$commit on a $transaction that has already rolled back',
            'a second $commit after the failed one',
          );
          assertSame(notices, [], 'no statement reached the connection');
        },
      );

      await t.step(
        'a query awaited while the COMMIT is in flight',
        async () => {
          const a = await client.$transaction();
          const committing = a.$commit();
          await assertThrows(
            () => a.user.count({}),
            'created inside a $transaction that has already ended',
            'refused, not pipelined behind the COMMIT',
          );
          await committing;
        },
      );

      await t.step(
        'a second $rollback resolves and sends nothing',
        async () => {
          const a = await client.$transaction();
          await a.$rollback();
          const { error, kept } = await victim(
            'b186 double rollback',
            () => a.$rollback(),
          );
          assertSame(error, undefined, 'the second $rollback resolves');
          assertSame(kept, 1, 'the other transaction committed');
          // Called together, the second waits for the first.
          const b = await client.$transaction();
          await Promise.all([b.$rollback(), b.$rollback()]);
          assertSame(notices, [], 'no statement reached the connection');
        },
      );

      await t.step(
        '$rollback after a COMMIT that succeeded rejects',
        async () => {
          const a = await client.$transaction();
          await a.$commit();
          const { error, kept } = await victim(
            'b186 rollback after commit',
            () => a.$rollback(),
          );
          assertSame(
            error?.message.includes(
              '$rollback on a $transaction that has already committed',
            ),
            true,
            `named: ${error?.message}`,
          );
          assertSame(kept, 1, 'the other transaction committed');
        },
      );

      await t.step(
        '$commit after the end rejects, naming the end',
        async () => {
          const a = await client.$transaction();
          await a.$rollback();
          await assertThrows(
            () => a.$commit(),
            '$commit on a $transaction that has already rolled back',
            'after $rollback',
          );
          const b = await client.$transaction();
          await b.$commit();
          const { error, kept } = await victim(
            'b186 commit twice',
            () => b.$commit(),
          );
          assertSame(
            error?.message.includes('already committed'),
            true,
            `after $commit: ${error?.message}`,
          );
          assertSame(kept, 1, 'the other transaction committed');
          assertSame(notices, [], 'no statement reached the connection');
        },
      );

      await t.step(
        '$savepoint and savepoint handles after the end',
        async () => {
          const a = await client.$transaction();
          const sp = await a.$savepoint();
          await a.$commit();
          await assertThrows(
            () => a.$savepoint(),
            '$savepoint on a $transaction that has already committed',
            '$savepoint',
          );
          const { error, kept } = await victim(
            'b186 savepoint handle',
            () => sp.rollback(),
          );
          assertSame(
            error?.message.includes(
              "a savepoint's rollback() on a $transaction",
            ),
            true,
            `the handle is dead: ${error?.message}`,
          );
          assertSame(kept, 1, 'the other transaction committed');
          await assertThrows(
            () => sp.release(),
            "a savepoint's release() on a $transaction that has already committed",
            'release',
          );
        },
      );

      await t.step('$execute on an ended manual transaction', async () => {
        const a = await client.$transaction();
        // While it is open, the driver's helpers pass through untouched.
        const [{ j }] = await a.$execute`select ${
          a.$execute.json({ x: 1 })
        }::jsonb as j`;
        assertSame(j, { x: 1 }, 'a helper inside the transaction');
        // Built before the end, first awaited after: the driver refuses it
        // (fork v3.8.8), never sending it on the pooled connection.
        const built = a.$execute`rollback`;
        await a.$rollback();
        const { error, kept } = await victim('b186 execute', () => built);
        assertSame(
          (error as Loose)?.code,
          'RESERVATION_RELEASED',
          `the driver refused it: ${error?.message}`,
        );
        assertSame(kept, 1, 'the other transaction committed');
        await assertThrows(
          () => a.$execute`commit`,
          '$execute on a $transaction client that has already rolled back',
          'tagged template',
        );
        await assertThrows(
          () => a.$execute.unsafe('commit'),
          '$execute on a $transaction client that has already rolled back',
          'unsafe',
        );
        await assertThrows(
          () => a.$execute.file('/nonexistent.sql'),
          '$execute on a $transaction client that has already rolled back',
          'file',
        );
        assertSame(notices, [], 'no statement reached the connection');
      });

      await t.step(
        'a callback-form client that escaped its callback',
        async () => {
          let escaped: Loose;
          await client.$transaction(async (tx: Loose) => {
            escaped = tx;
            await tx.user.count({});
          });
          const { error, kept } = await victim(
            'b186 escaped',
            () => escaped.$execute`rollback`,
          );
          assertSame(
            error?.message.includes(
              '$execute on a $transaction client that has already committed',
            ),
            true,
            `refused: ${error?.message}`,
          );
          assertSame(kept, 1, 'the other transaction committed');
          // Built inside and first awaited after: past cosmo's check, the
          // driver's transaction scope refuses it (fork v3.8.8).
          let built: Loose;
          await client.$transaction(async (tx: Loose) => {
            built = tx.$execute`rollback`;
            await tx.user.count({});
          });
          const { error: raw, kept: rawKept } = await victim(
            'b186 escaped built',
            () => built,
          );
          assertSame(
            (raw as Loose)?.code,
            'TRANSACTION_ENDED',
            `the driver refused it: ${raw?.message}`,
          );
          assertSame(rawKept, 1, 'the other transaction committed');
          assertSame(notices, [], 'no statement reached the connection');
        },
      );

      await client.$disconnect();
      await sql.end();
      rmSync(dir, { recursive: true });
    },
  );
});
