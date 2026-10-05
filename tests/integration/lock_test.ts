// Row locking (specs/row-locking.md): `lock` on reads inside a transaction
// — FOR UPDATE / FOR SHARE with skip-locked and nowait — and the claim form
// of the bulk verbs (`limit` / `orderBy` / `lock`), against the fixture DB
// with two concurrent transactions holding real row locks.
import { test } from '../runtime.ts';
import { rmSync } from 'node:fs';
import postgres from 'postgres';
import { createClient, LockTimeoutError } from '../../src/mod.ts';
import {
  assert,
  CACHE_OPTIONS,
  generateFixtureArtifacts,
  readFixtureSql,
  readSeedSql,
  withDatabase,
} from './util.ts';
import { assertSame, assertThrows } from './asserts.ts';

/** The rejection is an instance of `cls` (the 55P03 mapping, for nowait). */
async function assertRejectsWith(
  run: () => Promise<unknown>,
  cls: new (...args: never[]) => Error,
  label: string,
): Promise<void> {
  try {
    await run();
  } catch (error) {
    assert(
      error instanceof cls,
      `${label}: expected ${cls.name}, got ${
        (error as Error).constructor.name
      }: ${(error as Error).message}`,
    );
    return;
  }
  throw new Error(`${label}: expected a rejection, got none`);
}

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

test('row locking', async (t) => {
  await withDatabase(
    'lock',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const { dir, metadata } = await generateFixtureArtifacts(url);
      const statements: string[] = [];
      const sql = postgres(url, {
        max: 4,
        debug: (_connection: number, query: string) => {
          statements.push(query);
        },
      });
      const client: Loose = createClient({
        cache: CACHE_OPTIONS,
        connection: sql,
        metadata,
        defaultLang: 'en',
        custom: CUSTOM,
      });
      const ids = (rows: Loose[]) => rows.map((row) => row.id).sort();

      await t.step(
        'a lock outside a transaction is refused at call time',
        async () => {
          await assertThrows(
            () => Promise.resolve(client.comment.findMany({ lock: 'update' })),
            'needs a transaction',
            'findMany outside a transaction',
          );
          await assertThrows(
            () =>
              Promise.resolve(
                client.comment.findOne({ where: { id: 1 }, lock: 'update' }),
              ),
            'needs a transaction',
            'findOne outside a transaction',
          );
          // Adoption by a batch does not rescue a lock the plain client was
          // handed: the guard runs at construction.
          assert(
            statements.every((s) => !s.includes('for update')),
            'nothing locked reached the wire',
          );
        },
      );

      // Article 1 has two seeded comments (ids 1 and 2); article 3 has one
      // (id 3). One manual transaction holds article 1's rows for the steps
      // below.
      const holder: Loose = await client.$transaction();
      let released = false;
      const release = async () => {
        if (released) return;
        released = true;
        await holder.$rollback();
      };
      try {
        await t.step(
          'FOR UPDATE inside a transaction: rows, statement text, includes',
          async () => {
            const held = await holder.comment.findMany({
              where: { articleId: 1 },
              orderBy: { id: 'asc' },
              lock: 'update',
            });
            assertSame(ids(held), [1, 2], 'the locked rows are the read rows');
            assert(
              statements.at(-1)!.endsWith('for update of "t0"'),
              `the statement ends in the locking clause: ${statements.at(-1)}`,
            );
            // Includes ride along: the lateral is the nullable side of an outer
            // join, so only the root is named.
            const withInclude = await holder.article.findOne({
              where: { id: 1 },
              include: { Comments: { select: { id: true } } },
              lock: 'share',
            });
            assertSame(
              ids(withInclude.Comments),
              [1, 2],
              'include under a share lock',
            );
            assert(
              statements.at(-1)!.includes('left join lateral') &&
                statements.at(-1)!.endsWith('for share of "t0"'),
              `root-only clause: ${statements.at(-1)}`,
            );
            // The cursor form (the cursor row included, as in Prisma) and a
            // stream lock too — still only article 1's rows, so comment 3
            // stays free for the steps below.
            const page = await holder.comment.findMany({
              where: { articleId: 1 },
              cursor: { id: 1 },
              take: 5,
              orderBy: { id: 'asc' },
              lock: { mode: 'no key update' },
            });
            assertSame(ids(page), [1, 2], 'cursor form');
            const streamed: number[] = [];
            for await (
              const row of holder.comment.findMany({
                where: { articleId: 1 },
                orderBy: { id: 'asc' },
                lock: 'key share',
                stream: true,
              })
            ) {
              streamed.push(row.id);
            }
            assertSame(streamed, [1, 2], 'stream form');
            assertSame(
              holder.comment.findMany({ lock: 'update' }).toSQL().text.endsWith(
                'for update of "t0"',
              ),
              true,
              'toSQL shows the clause',
            );
          },
        );

        await t.step(
          'a second transaction: skip locked sees the rest, nowait gives up',
          async () => {
            const other: Loose = await client.$transaction();
            const free = await other.comment.findMany({
              orderBy: { id: 'asc' },
              lock: { mode: 'update', skipLocked: true },
            });
            assertSame(ids(free), [3], 'skip locked skips the held rows');
            await assertRejectsWith(
              () =>
                other.comment.findMany({
                  where: { articleId: 1 },
                  lock: { mode: 'update', nowait: true },
                }),
              LockTimeoutError,
              'nowait on held rows',
            );
            await other.$rollback();
          },
        );

        await t.step(
          'the claim form: limit + skip locked claims only unheld rows',
          async () => {
            // Three comments, two held: a bounded claim of five gets the one
            // free row, in order, and never blocks.
            const claimed = await client.comment.updateMany({
              where: {},
              data: { content: 'claimed' },
              limit: 5,
              orderBy: { id: 'asc' },
              lock: { skipLocked: true },
            });
            assertSame(claimed, 1, 'one free row claimed');
            assert(
              statements.at(-1)!.includes(
                'order by "t0"."id" asc limit $1 for update of "t0" skip locked)',
              ),
              `claim statement: ${statements.at(-1)}`,
            );
            const rows = await client.comment.findMany({
              where: { content: 'claimed' },
              select: { id: true },
            });
            assertSame(ids(rows), [3], 'the claimed row');
            // nowait on a held row is the same 55P03 as a lock timeout.
            await assertRejectsWith(
              () =>
                client.comment.deleteMany({
                  where: { articleId: 1 },
                  lock: { nowait: true },
                }),
              LockTimeoutError,
              'nowait claim on held rows',
            );
            // Streaming claim: the bound rides the sel CTE the stream reads too.
            const streamed: number[] = [];
            const stream = client.comment.updateMany({
              where: { content: 'claimed' },
              data: { content: 'claimed twice' },
              limit: 1,
              lock: { skipLocked: true },
              stream: true,
              select: { id: true },
            });
            await new Promise<void>((resolve, reject) => {
              stream.on('data', (row: Loose) => streamed.push(row.id));
              stream.on('finish', () => resolve());
              stream.on('error', reject);
            });
            assertSame(streamed, [3], 'streamed claim');
          },
        );

        await t.step(
          'after the holder releases, a bound claim takes the first rows in order',
          async () => {
            await release();
            // Two different bounds share one compiled shape: `limit` is a value.
            assertSame(
              await client.comment.updateMany({
                where: {},
                data: { content: 'batch' },
                limit: 2,
                orderBy: { id: 'asc' },
              }),
              2,
              'two rows',
            );
            assertSame(
              await client.comment.updateMany({
                where: { content: { neq: 'batch' } },
                data: { content: 'batch' },
                limit: 1,
                orderBy: { id: 'asc' },
              }),
              1,
              'one row',
            );
            assertSame(
              ids(
                await client.comment.findMany({
                  where: { content: 'batch' },
                  select: { id: true },
                }),
              ),
              [1, 2, 3],
              'every row was claimed once the locks were gone',
            );
            assertSame(
              await client.comment.deleteMany({
                where: {},
                limit: 1,
                orderBy: { id: 'desc' },
              }),
              1,
              'a bounded delete',
            );
            assertSame(await client.comment.count(), 2, 'one row gone');
          },
        );

        await t.step(
          'a streamed claim takes exactly the rows it locks (B208)',
          async () => {
            const drain = (stream: Loose) =>
              new Promise<{ got: number[]; count: number }>(
                (resolve, reject) => {
                  const got: number[] = [];
                  stream.on('data', (row: Loose) => got.push(row.id));
                  stream.on('error', reject);
                  stream.on(
                    'finish',
                    (count: number) => resolve({ got, count }),
                  );
                },
              );
            const queue = async (n: number): Promise<number[]> => {
              await sql`insert into comments (user_id, article_id, content)
                select 1, 3, 'queued' from generate_series(1, ${n})`;
              return (await client.comment.findMany({
                where: { content: 'queued' },
                select: { id: true },
                orderBy: { id: 'asc' },
              })).map((row: Loose) => row.id as number);
            };
            const queued = await queue(12);
            // The bound and the order: three rows, newest first.
            const top = await drain(client.comment.updateMany({
              where: { content: 'queued' },
              data: { content: 'taken' },
              limit: 3,
              orderBy: { id: 'desc' },
              stream: true,
              select: { id: true },
            }));
            assertSame(top.got, queued.slice(-3).reverse(), 'limit + orderBy');
            assertSame(top.count, 3, 'three counted');
            assertSame(
              await client.comment.count({ where: { content: 'taken' } }),
              3,
              'three updated',
            );
            const removed = await drain(client.comment.deleteMany({
              where: { content: 'queued' },
              limit: 2,
              orderBy: { id: 'asc' },
              stream: true,
              select: { id: true },
            }));
            assertSame(removed.got, queued.slice(0, 2), 'a bounded delete');
            assertSame(
              await client.comment.count({ where: { content: 'queued' } }),
              7,
              'only two deleted',
            );
            // Four claimants over seven rows: every row is taken once.
            const runs = await Promise.all(
              [1, 2, 3, 4].map(() =>
                drain(client.comment.updateMany({
                  where: { content: 'queued' },
                  data: { content: 'running' },
                  limit: 3,
                  orderBy: { id: 'asc' },
                  lock: { skipLocked: true },
                  stream: true,
                  select: { id: true },
                }))
              ),
            );
            const taken = runs.flatMap((run) => run.got).sort((a, b) => a - b);
            assertSame(taken, queued.slice(2, 9), 'disjoint, and all taken');
            // A writer moves a row out of `where` while the stream's pick
            // waits on its lock: the pick re-checks it and leaves it out.
            const fresh = (await queue(3)).filter((id) => !queued.includes(id));
            const writer: Loose = await client.$transaction();
            await writer.comment.updateMany({
              where: { id: fresh[1] },
              data: { content: 'elsewhere' },
            });
            const waiting = drain(client.comment.updateMany({
              where: { content: 'queued' },
              data: { content: 'running' },
              stream: true,
              select: { id: true },
            }));
            const deadline = Date.now() + 10_000;
            while (
              (await sql`select count(*)::int as n from pg_stat_activity
                where datname = current_database()
                  and wait_event_type = 'Lock'`)[0].n === 0
            ) {
              if (Date.now() > deadline) {
                await writer.$rollback();
                throw new Error('the stream never waited on the lock');
              }
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
            await writer.$commit();
            assertSame(
              (await waiting).got,
              [fresh[0], fresh[2]],
              'the moved row is not written',
            );
            assertSame(
              (await client.comment.findOne({ where: { id: fresh[1] } }))
                .content,
              'elsewhere',
              'the writer kept its change',
            );
            // A row the stream's own earlier write removed (here a trigger;
            // a self-referencing cascade alike) is skipped, not a
            // NotFoundError — row by row, as `continueOnError` runs. A slice
            // is one statement (B285): it writes its rows together, as a
            // plain `updateMany` does, and the trigger's deletes land after.
            await sql.unsafe(`
              create function b208_sweep() returns trigger language plpgsql
                as $$ begin
                  delete from comments where id = new.id + 1;
                  return null;
                end $$;
              create trigger b208_sweep after update on comments for each row
                when (new.content = 'sweeping') execute function b208_sweep();
            `);
            const sweepOf = async (continueOnError: boolean) => {
              await sql`insert into comments (user_id, article_id, content)
                select 1, 3, 'swept' from generate_series(1, 3)`;
              const swept = (await client.comment.findMany({
                where: { content: 'swept' },
                select: { id: true },
                orderBy: { id: 'asc' },
              })).map((row: Loose) => row.id as number);
              const sweep = await drain(client.comment.updateMany({
                where: { content: 'swept' },
                data: { content: 'sweeping' },
                orderBy: { id: 'asc' },
                limit: 10,
                stream: true,
                continueOnError,
                select: { id: true },
              }));
              const left = (await client.comment.findMany({
                where: { id: { in: swept } },
                select: { id: true },
                orderBy: { id: 'asc' },
              })).map((row: Loose) => row.id as number);
              await sql`delete from comments where id = any(${swept})`;
              return { swept, got: sweep.got, left };
            };
            const one = await sweepOf(true);
            assertSame(
              one.got,
              [one.swept[0], one.swept[2]],
              'the removed row skipped',
            );
            assertSame(one.left, [one.swept[0], one.swept[2]], 'row by row');
            const slice = await sweepOf(false);
            await sql.unsafe('drop trigger b208_sweep on comments');
            assertSame(slice.got, slice.swept, 'a slice writes them together');
            assertSame(slice.left, [slice.swept[0]], 'as updateMany would');
          },
        );

        await t.step(
          'lock with subscribe is refused inside a transaction too',
          async () => {
            await client.$transaction(async (tx: Loose) => {
              await assertThrows(
                () =>
                  Promise.resolve(
                    tx.comment.findMany({ lock: 'update', subscribe: true }),
                  ),
                'cannot be combined with `subscribe`',
                'lock + subscribe',
              );
            });
          },
        );
      } finally {
        // Unconditional: a failed assertion must not leave the holder's
        // transaction or the pool open, or the run never exits.
        await release();
        await client.$disconnect();
        await sql.end();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
