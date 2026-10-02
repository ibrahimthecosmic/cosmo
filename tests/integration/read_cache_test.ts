// The read cache (specs/read-cache.md) end to end: a hit costs no
// statement, a write evicts what it touched, and everything the contract
// refuses to cache stays uncached. Driven through the full pipeline
// (pull → generate → createClient) against the fork's transaction stream,
// so the marks doing the evicting are the ones a live query would get.
import { test } from '../runtime.ts';
import postgres from 'postgres';
import process from 'node:process';
import { createClient } from '../../src/mod.ts';
import {
  assert,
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

const CUSTOM = {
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

test('read cache', async (t) => {
  await withDatabase(
    'read_cache',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const admin = postgres(url, { prepare: false });
      const { metadata, metadataPath } = await generateFixtureArtifacts(url);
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

      const sql = postgres(url, { max: 2, publications: 'cosmo' });
      const client = createClient({
        cache: {
          ...CACHE_OPTIONS,
          reads: {
            ttl: 60_000,
            // A user row (jsonb, arrays, dates) costs far more than 256
            // bytes, so the ceiling refuses every user entry that has one.
            models: { article: true, user: { maxBytes: 256 } },
            maxEntries: 8,
          },
        },
        connection: sql,
        metadata,
        custom: CUSTOM as Loose,
        defaultLang: 'en',
        subscribe: { throttle: 40 },
      }) as Loose;

      const stats = () => client.$metrics().readCache;
      const statements = () => client.$metrics().statements.count as number;

      /** The cache admits nothing until the stream is live, and the stream
       * opens with the client rather than on the first miss — so the gate
       * is an admission, not a `data` event (the relay suite learned the
       * same lesson the other way round). */
      async function untilAdmitting(): Promise<void> {
        for (let attempt = 0; attempt < 400; attempt++) {
          await client.article.findMany({ where: { id: -1 } });
          if (stats().admitted > 0) return;
          await sleep(25);
        }
        throw new Error('the read cache never admitted an entry');
      }

      /** Wait for a mark to arrive over replication (a write nobody on this
       * client made). */
      async function untilEvicted(from: number): Promise<void> {
        for (let attempt = 0; attempt < 400; attempt++) {
          if (stats().evicted > from) return;
          await sleep(25);
        }
        throw new Error('no mark ever evicted the entry');
      }

      /** Read until the entry is held: the second read runs no statement.
       * A read is refused when any mark reaches its footprint while it
       * runs, and the replicated copy of an earlier step's write (which the
       * self-write path already marked at commit) can land in that window
       * on a slow runner — so a step that goes on to evict an entry first
       * makes sure there is one. */
      async function cached(read: () => Promise<unknown>): Promise<void> {
        for (let attempt = 0; attempt < 400; attempt++) {
          await read();
          const spent = statements();
          await read();
          if (statements() === spent) return;
          await sleep(25);
        }
        throw new Error('the read was never admitted');
      }

      try {
        await untilAdmitting();

        await t.step('a hit answers without a statement', async () => {
          const query = { where: { userId: 1 }, orderBy: { id: 'asc' } };
          const before = statements();
          const first = await client.article.findMany(query);
          const spent = statements() - before;
          assert(spent === 1, `a miss runs one statement, ran ${spent}`);
          const hits = stats().hits;
          const second = await client.article.findMany(query);
          assert(
            statements() === before + 1,
            'the second read ran no statement at all',
          );
          assert(stats().hits === hits + 1, 'and counted as a hit');
          assert(
            JSON.stringify(first) === JSON.stringify(second),
            'the hit is the same answer',
          );
          assert(
            first !== second,
            'and its own object: a caller may mutate what it was given',
          );
        });

        await t.step('every read surface caches', async (t2) => {
          for (
            const [name, run] of [
              ['count', () => client.article.count({ where: { id: 1 } })],
              [
                'aggregate',
                () => client.article.aggregate({ _count: { id: true } }),
              ],
              [
                'groupBy',
                () =>
                  client.article.groupBy({
                    by: ['userId'],
                    _count: { id: true },
                  }),
              ],
              ['findOne', () => client.article.findOne({ where: { id: 1 } })],
            ] as [string, () => Promise<unknown>][]
          ) {
            await t2.step(name, async () => {
              const first = await run();
              const before = statements();
              const second = await run();
              assert(
                statements() === before,
                `${name} hit ran a statement`,
              );
              assert(
                JSON.stringify(first) === JSON.stringify(second),
                `${name} answered differently from the cache`,
              );
            });
          }
        });

        await t.step("this client's own write evicts at commit", async () => {
          const query = { where: { id: 1 }, select: { slug: true } };
          const before = await client.article.findOne(query);
          assert(before !== null, 'the fixture row is there');
          const evicted = stats().evicted;
          await client.article.update({
            where: { id: 1 },
            data: { slug: 'cached-and-then-not' },
          });
          assert(
            stats().evicted > evicted,
            'the self-write path marked it at commit',
          );
          const spent = statements();
          const after = await client.article.findOne(query);
          assert(statements() > spent, 'so the next read went to the database');
          assert(
            (after as Loose).slug === 'cached-and-then-not',
            `the new slug, got ${JSON.stringify(after)}`,
          );
        });

        await t.step(
          "somebody else's write evicts over the stream",
          async () => {
            const query = { where: { userId: 1 }, pageSize: 5 };
            await cached(() => client.article.findMany(query));
            const evicted = stats().evicted;
            await admin`update articles set slug = slug || '-x' where id = 3`;
            await untilEvicted(evicted);
            const spent = statements();
            await client.article.findMany(query);
            assert(statements() > spent, 'the entry was gone, so the read ran');
          },
        );

        await t.step(
          'a change the read never touches leaves it alone',
          async () => {
            const query = { where: { id: 1 }, select: { slug: true } };
            await cached(() => client.article.findOne(query));
            // `users` is not in this read's footprint at all. (The count of
            // evictions is the whole store's, and this client caches `user`
            // too, so the claim is about this entry: it is still served.)
            await admin`update users set name = name || '.' where id = 1`;
            await sleep(400);
            const spent = statements();
            await client.article.findOne(query);
            assert(
              statements() === spent,
              'an unrelated table must not evict this entry',
            );
          },
        );

        await t.step(
          'an include brings its table into the footprint',
          async () => {
            const query = {
              where: { id: 1 },
              include: { Comments: true },
            };
            await cached(() => client.article.findOne(query));
            const evicted = stats().evicted;
            await admin`update comments set content = content || '?' where article_id = 1`;
            await untilEvicted(evicted);
            const spent = statements();
            await client.article.findOne(query);
            assert(
              statements() > spent,
              'a change to an included table evicts the entry',
            );
          },
        );

        await t.step('a cursor page caches, backwards included', async () => {
          // A cursor anchor is a second scope on the root table, so the
          // registration drops its equality narrowing and sits at the
          // table's column set — and `take: -n` returns the rows reversed,
          // which the cached path has to do for itself.
          const query = {
            cursor: { id: 3 },
            take: -2,
            orderBy: { id: 'asc' },
            select: { id: true, slug: true },
          };
          const first = await client.article.findMany(query);
          assert(
            first.length > 1 && first[0].id < first[first.length - 1].id,
            `a backward page comes back ascending: ${
              JSON.stringify(first.map((r: Loose) => r.id))
            }`,
          );
          const spent = statements();
          const second = await client.article.findMany(query);
          assert(statements() === spent, 'the page was served from the store');
          assert(
            JSON.stringify(first) === JSON.stringify(second),
            'and in the same order as the read that filled it',
          );
        });

        await t.step(
          'a model the client never named does not cache',
          async () => {
            const query = { where: { id: 1 } };
            await client.comment.findMany(query);
            const spent = statements();
            await client.comment.findMany(query);
            assert(
              statements() > spent,
              'comment was not in `models`, so every read is a read',
            );
          },
        );

        await t.step(
          "reads inside a transaction are nobody's to cache",
          async () => {
            const query = { where: { userId: 1 }, pageSize: 3 };
            await client.article.findMany(query); // warm
            const hits = stats().hits;
            await client.$transaction(async (tx: Loose) => {
              const spent = statements();
              await tx.article.findMany(query);
              assert(
                statements() > spent,
                'a transaction reads in its own snapshot',
              );
            });
            assert(stats().hits === hits, 'and takes nothing from the store');
          },
        );

        await t.step('a $sql fragment has no key, so no entry', async () => {
          const query = {
            where: {
              $sql: (col: Loose, s: Loose) => s`${col('slug')} is not null`,
            },
          };
          await client.article.findMany(query);
          const spent = statements();
          await client.article.findMany(query);
          assert(
            statements() > spent,
            'an uncanonical query is never served from the store',
          );
        });

        await t.step('$cache.clear() empties it', async () => {
          const query = { where: { id: 1 } };
          await client.article.findOne(query);
          assert(stats().entries > 0, 'something is held');
          client.$cache.clear();
          assert(stats().entries === 0, 'and then nothing is');
          const spent = statements();
          await client.article.findOne(query);
          assert(statements() > spent, 'so the next read runs');
        });

        await t.step('the cap bounds what is held', async () => {
          client.$cache.clear();
          for (let id = 1; id <= 12; id++) {
            await client.article.findOne({ where: { id } });
          }
          assert(
            stats().entries <= 8,
            `maxEntries bounds the store, held ${stats().entries}`,
          );
        });

        await t.step('doubt about the stream empties the store', async () => {
          const query = { where: { id: 1 }, select: { slug: true } };
          await client.article.findOne(query);
          assert(stats().entries > 0, 'something is held');
          const cleared = stats().cleared;
          // Killing the walsender is both an outage and, on a temporary
          // slot, a reconnect that lost history: everything the store holds
          // becomes unvouchable (specs/read-cache.md "Doubt clears the
          // store").
          await admin`select pg_terminate_backend(pid)
                      from pg_stat_activity where backend_type = 'walsender'`;
          for (let attempt = 0; attempt < 400; attempt++) {
            if (stats().cleared > cleared) break;
            await sleep(25);
          }
          assert(stats().cleared > cleared, 'the store was emptied');
          const spent = statements();
          await client.article.findOne(query);
          assert(statements() > spent, 'and the read went to the database');
          // And it comes back: once the stream is live again, entries are
          // admitted as before.
          const admitted = stats().admitted;
          for (let attempt = 0; attempt < 400; attempt++) {
            await client.article.findOne({ where: { id: attempt % 3 + 1 } });
            if (stats().admitted > admitted) break;
            await sleep(25);
          }
          assert(
            stats().admitted > admitted,
            'the cache resumes once the stream is back',
          );
        });

        // A statement that fails on a cached model: the caller's error and
        // nobody else's (specs/read-cache.md "Single flight").
        await t.step("a failing read is only the caller's error", async () => {
          const unhandled: unknown[] = [];
          const listener = (reason: unknown) => unhandled.push(reason);
          process.on('unhandledRejection', listener);
          try {
            let caught: Loose;
            try {
              await client.article.findMany({ where: { id: 3_000_000_000 } });
            } catch (error) {
              caught = error;
            }
            assert(caught?.code === '22003', `out of range, got ${caught}`);
            await sleep(50);
            assert(
              unhandled.length === 0,
              `no unhandled rejection, saw ${unhandled.length}`,
            );
          } finally {
            process.off('unhandledRejection', listener);
          }
        });

        // Readers of one flight each answer to their own signal (B170): the
        // statement used to run under the first reader's, so its abort
        // rejected everyone, and a joiner's own abort was never heard.
        await t.step(
          'each reader of a shared flight answers to its own signal',
          async () => {
            /** Hold every read of `articles` behind a lock for `ms`; the
             * promise it hands back settles at the release. (Wrapped: an
             * async function returning a promise would wait for it.) */
            const locked = async (ms: number) => {
              const holder = await admin.reserve();
              await holder`begin`;
              await holder`lock table articles in access exclusive mode`;
              return [(async () => {
                await sleep(ms);
                await holder`commit`;
                holder.release();
              })()];
            };
            /** When a read settled, and how. */
            const timed = (read: Promise<unknown>) => {
              const started = performance.now();
              return read.then(
                (rows) => ({ rows, ms: performance.now() - started }),
                (error) => ({ error, ms: performance.now() - started }),
              ) as Promise<Loose>;
            };
            const read = (signal?: AbortSignal) =>
              Promise.resolve(
                client.article.findMany({ where: { id: 1 }, signal }),
              );

            client.$cache.clear();
            let [released] = await locked(600);
            const left = new Error('the leader left');
            const leader = new AbortController();
            const a = timed(read(leader.signal));
            await sleep(20);
            const b = timed(read());
            setTimeout(() => leader.abort(left), 100);
            const [gone, stayed] = await Promise.all([a, b]);
            await released;
            assert(
              gone.error === left,
              `the leader: its reason (${gone.error})`,
            );
            assert(
              stayed.rows?.length === 1,
              `the joiner still gets its rows (${stayed.error})`,
            );

            client.$cache.clear();
            [released] = await locked(600);
            const joiner = new AbortController();
            const c = timed(read());
            await sleep(20);
            const d = timed(read(joiner.signal));
            const e = timed(read(AbortSignal.abort(new Error('pre'))));
            setTimeout(() => joiner.abort(new Error('the joiner left')), 100);
            const [kept, withdrew, never] = await Promise.all([c, d, e]);
            await released;
            assert(kept.rows?.length === 1, 'the leader gets its rows');
            assert(
              withdrew.error?.message === 'the joiner left' &&
                withdrew.ms < 500,
              `the joiner left at its own abort (${
                Math.round(withdrew.ms)
              } ms)`,
            );
            assert(
              never.error?.message === 'pre' && never.ms < 100,
              'a pre-aborted joiner rejects at once',
            );

            // Every reader gone: the statement is cancelled, and the key is
            // free for the next read, which gets a flight of its own.
            client.$cache.clear();
            [released] = await locked(600);
            const first = new AbortController();
            const second = new AbortController();
            const f = timed(read(first.signal));
            await sleep(20);
            const g = timed(read(second.signal));
            setTimeout(() => {
              first.abort(new Error('first'));
              second.abort(new Error('second'));
            }, 100);
            await Promise.all([f, g]);
            const waiting = async () =>
              Number(
                (await admin`
                  select count(*)::int as n from pg_stat_activity
                  where wait_event_type = 'Lock' and query like '%articles%'
                `)[0].n,
              );
            // The cancel reaches the server's activity view in its own
            // time; 400 ms missed it once under a loaded full Node run.
            let n = await waiting();
            for (let i = 0; i < 200 && n > 0; i++) {
              await sleep(10);
              n = await waiting();
            }
            assert(n === 0, 'the abandoned statement was cancelled');
            const next = await timed(read());
            await released;
            assert(next.rows?.length === 1, `a fresh flight (${next.error})`);
          },
        );

        await t.step(
          "a model's own maxBytes refuses its entries, and only its",
          async () => {
            client.$cache.clear();
            const oversized = stats().oversized;
            await client.article.findOne({ where: { id: 1 } });
            const spent = statements();
            await client.user.findOne({ where: { id: 1 } });
            await client.user.findOne({ where: { id: 1 } });
            assert(
              statements() === spent + 2,
              "a user row is over its model's ceiling, so both reads ran",
            );
            assert(
              stats().oversized === oversized + 2,
              `and each said why (${stats().oversized - oversized})`,
            );
            await client.article.findOne({ where: { id: 1 } });
            assert(
              statements() === spent + 2,
              'the article, under no ceiling of its own, is still a hit',
            );
          },
        );

        await t.step('a hit runs no statement, and says so in metrics', () => {
          const metrics = client.$metrics();
          assert(metrics.readCache !== null, 'the block is reported');
          assert(metrics.readCache.hits > 0, 'hits accrued');
          assert(metrics.readCache.admitted > 0, 'and admissions');
        });

        // The byte gauge over rows the driver really produced — the unit
        // suite prices fakes, this prices whatever came off the wire.
        await t.step('the byte gauge tracks what is actually held', () => {
          const held = stats()!;
          assert(held.entries > 0, 'entries are held at this point');
          assert(
            held.bytes > held.entries * 64,
            `and the gauge prices them (${held.bytes} bytes over ${held.entries})`,
          );
          client.$cache.clear();
          assert(stats()!.bytes === 0, 'clearing the store zeroes it');
        });
      } finally {
        // The read cache opens the stream with the client, so the slot is
        // this suite's to close before the database can be dropped.
        await client.$disconnect();
        await sleep(100);
        await sql.end();
        await admin.end();
      }
    },
  );
});
