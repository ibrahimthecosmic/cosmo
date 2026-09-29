// Keyed refresh (specs/subscriptions.md "Keyed refresh"): when every mark
// behind a refresh is an update to a root row the last result held, and none
// of the columns that changed decide which rows the page holds or where they
// sit, the refresh re-reads those rows alone and splices them into the rows
// it kept. Everything else — a placing column, an insert, a delete, an
// include table, an explicit ask, an incomplete old image, a row off the page
// — runs the whole statement, as before. Driven through the full pipeline
// (pull → generate → createClient) against the fork's transaction stream.
import { test } from '../runtime.ts';
import postgres from 'postgres';
import { createClient } from '../../src/mod.ts';
import {
  assert,
  CACHE_OPTIONS,
  generateFixtureArtifacts,
  readFixtureSql,
  readSeedSql,
  runCli,
  statementGate,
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
        `[${label}] ${why}: expected no '${type}', got ${after - before}`,
      );
    },
  };
}

test('keyed refresh', async (t) => {
  await withDatabase(
    'keyed',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const admin = postgres(url, { prepare: false });
      // A projection-only column on the FULL-identity table: changing it is
      // exactly the placement-neutral update this path exists for.
      await admin.unsafe('ALTER TABLE friend_ships ADD COLUMN note text');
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

      const custom = {
        user: {
          resolvers: {
            totalFBFriends: {
              resolve: (rows: { id: number }[]) => rows.map((r) => r.id * 10),
            },
            mutualFriends: {
              resolve: (rows: { id: number }[], args: { withUserId: number }) =>
                rows.map((r) => r.id + args.withUserId),
            },
          },
        },
        place: {
          expressions: {
            distance: {
              sql: (sql_: Loose, args: { from: unknown }) =>
                sql_`ST_Distance(location, ST_SetSRID(ST_GeomFromGeoJSON(${
                  JSON.stringify(args.from)
                }), 4326)::geography)`,
            },
            nameLength: { sql: (sql_: Loose) => sql_`char_length(name)` },
          },
        },
      };

      // Every statement, so an assertion can pick the most recent one that
      // touched a given table: the stream barrier's own counter statements
      // interleave with the subscriptions' refreshes.
      const statements: string[] = [];
      const lastOn = (table: string): string =>
        [...statements].reverse().find((text) => text.includes(table)) ?? '';
      const sql = postgres(url, {
        max: 1,
        debug: (_c: unknown, query: string) => void statements.push(query),
        publications: 'cosmo',
      });
      const client = createClient({
        cache: CACHE_OPTIONS,
        connection: sql,
        metadata,
        custom: custom as never,
        defaultLang: 'en',
        subscribe: { throttle: 40, emitUnchanged: true },
      }) as Loose;
      await client.user.count();

      let sentinel: Loose;
      let seen = -1;
      let rows = -1;
      const waiters: (() => void)[] = [];
      async function sync(): Promise<void> {
        for (;;) {
          await admin`insert into counters default values`;
          rows++;
          const woke = await Promise.race([
            new Promise<boolean>((wake) => waiters.push(() => wake(true))),
            sleep(600).then(() => false),
          ]);
          if (seen >= rows) return;
          if (woke) continue;
        }
      }
      const keyed = () => client.$metrics().live.keyed as number;
      const reused = () => client.$metrics().live.countsReused as number;

      try {
        rows = Number(await client.counter.count());
        sentinel = client.counter.count({ subscribe: true });
        const first = new Promise<void>((resolve) =>
          sentinel.once('data', () => resolve())
        );
        sentinel.on('data', (n: number) => {
          seen = n;
          waiters.splice(0).forEach((wake) => wake());
        });
        await first;
        await sync();

        // ---------------- the path itself ----------------

        await t.step(
          'a display-column edit re-reads that row alone',
          async () => {
            const w = watch(
              client.friendShip.findMany({
                where: { userId: 1 },
                orderBy: { friendId: 'asc' },
                select: { friendId: true, note: true },
                pageSize: 10,
                subscribe: true,
              }),
              'notes',
            );
            const initial = await w.next('data');
            const total = initial.args[0].count as number;
            assert(total >= 2, `seeded friendships of user 1, got ${total}`);
            assert(
              lastOn('friend_ships').includes('count(*)'),
              'the initial run counts',
            );

            const before = keyed();
            const reusedBefore = reused();
            const pending = w.next('data');
            await admin`update friend_ships set note = 'keyed-1'
                      where user_id = 1 and friend_id = 2`;
            const spliced = (await pending).args[0];
            assert(keyed() === before + 1, 'the refresh took the keyed path');
            assert(
              reused() === reusedBefore + 1,
              'and carried the previous total',
            );
            assert(spliced.count === total, 'the total is unchanged');
            assert(
              spliced.data.length === initial.args[0].data.length,
              'the page keeps every row',
            );
            assert(
              spliced.data.find((r: Loose) => r.friendId === 2).note ===
                'keyed-1',
              `the edited row is fresh: ${JSON.stringify(spliced.data)}`,
            );
            assert(
              spliced.data.map((r: Loose) => r.friendId).join() ===
                initial.args[0].data.map((r: Loose) => r.friendId).join(),
              'the order is the order it had',
            );
            // The keyed statement addresses the rows by key: no total, and
            // no ordering — a splice keeps the order the page had.
            const keyedSql = lastOn('friend_ships');
            assert(
              !keyedSql.includes('count(*)') &&
                !keyedSql.includes('order by') &&
                keyedSql.includes('"friend_id" = '),
              `a key-addressed statement, got: ${keyedSql}`,
            );
            w.sub.destroy();
          },
        );

        // ---------------- what forces the full statement ----------------

        await t.step('a placing column runs the whole statement', async () => {
          const w = watch(
            client.friendShip.findMany({
              where: { userId: 1 },
              orderBy: { createdAt: 'asc' },
              select: { friendId: true, note: true },
              pageSize: 10,
              subscribe: true,
            }),
            'ordered',
          );
          await w.next('data');

          // The ordering reads created_at: moving it moves the page.
          let before = keyed();
          let pending = w.next('data');
          await admin`update friend_ships set created_at = now()
                      where user_id = 1 and friend_id = 2`;
          await pending;
          assert(keyed() === before, 'an order column is not neutral');
          // Count-neutral but not placement-neutral: the slim full statement
          // runs (no total), and it still orders and pages.
          assert(
            lastOn('friend_ships').includes('order by'),
            `the full statement ran, got: ${lastOn('friend_ships')}`,
          );

          // The `where` reads user_id: the row can leave the result.
          before = keyed();
          pending = w.next('data');
          await admin`update friend_ships set user_id = 3
                      where user_id = 1 and friend_id = 2`;
          await pending;
          assert(keyed() === before, 'a filter column is not neutral');
          await admin`update friend_ships set user_id = 1
                      where user_id = 3 and friend_id = 2`;
          await w.next('data');

          // Inserts and deletes name no row at all.
          before = keyed();
          pending = w.next('data');
          await admin`insert into friend_ships (user_id, friend_id, note)
                      values (1, 1, 'fresh')`;
          await pending;
          assert(keyed() === before, 'an insert names no row');
          before = keyed();
          pending = w.next('data');
          await admin`delete from friend_ships where user_id = 1 and friend_id = 1`;
          await pending;
          assert(keyed() === before, 'a delete names no row');
          w.sub.destroy();
        });

        await t.step('one transaction, several rows of one query', async () => {
          const w = watch(
            client.friendShip.findMany({
              where: { userId: 1 },
              orderBy: { friendId: 'asc' },
              select: { friendId: true, note: true },
              pageSize: 10,
              subscribe: true,
            }),
            'multi',
          );
          const initial = await w.next('data');
          const held = initial.args[0].data.length;
          assert(held >= 2, `two friendships to move at once, got ${held}`);

          // One statement, every row: the transaction's marks accumulate
          // into one set of keys, and the refresh re-reads them together.
          const before = keyed();
          let pending = w.next('data');
          await admin`update friend_ships set note = 'batch'
                      where user_id = 1`;
          const batched = (await pending).args[0];
          assert(keyed() === before + 1, 'one keyed refresh for the batch');
          assert(
            batched.data.every((r: Loose) => r.note === 'batch'),
            `every row is fresh: ${JSON.stringify(batched.data)}`,
          );

          // A transaction that both deletes and edits names no row overall:
          // one unkeyable change poisons the set, however many keys the
          // others carried.
          const mixed = keyed();
          pending = w.next('data');
          await admin.begin(async (tx: Loose) => {
            await tx`delete from friend_ships
                     where user_id = 1 and friend_id = 3`;
            await tx`update friend_ships set note = 'mixed'
                     where user_id = 1 and friend_id = 2`;
          });
          const after = (await pending).args[0];
          assert(keyed() === mixed, 'the delete forces the whole statement');
          assert(
            after.count === batched.count - 1 &&
              !after.data.some((r: Loose) => r.friendId === 3),
            `the row is gone and recounted: ${JSON.stringify(after)}`,
          );
          await admin`insert into friend_ships (user_id, friend_id, note)
                      values (1, 3, 'restored')`;
          await w.next('data');
          w.sub.destroy();
        });

        await t.step('an explicit ask always runs in full', async () => {
          const w = watch(
            client.friendShip.findMany({
              where: { userId: 1 },
              orderBy: { friendId: 'asc' },
              select: { friendId: true, note: true },
              pageSize: 10,
              subscribe: true,
            }),
            'asked',
          );
          await w.next('data');
          const before = keyed();
          const pending = w.next('data');
          w.sub.reload();
          await pending;
          assert(keyed() === before, 'reload() asks for the current state');
          assert(
            lastOn('friend_ships').includes('count(*)'),
            'the full statement ran',
          );
          w.sub.destroy();
        });

        await t.step('a row off the page falls back', async () => {
          const w = watch(
            client.friendShip.findMany({
              where: { userId: 1 },
              orderBy: { friendId: 'asc' },
              select: { friendId: true, note: true },
              pageSize: 1, // only the first friendship is held
              subscribe: true,
            }),
            'paged',
          );
          const initial = await w.next('data');
          const held = initial.args[0].data[0].friendId as number;
          const [other] = await admin<{ friendId: number }[]>`
            select friend_id as "friendId" from friend_ships
            where user_id = 1 and friend_id <> ${held}
            order by friend_id limit 1
          `;
          assert(other !== undefined, 'a second friendship exists');
          const before = keyed();
          await admin`update friend_ships set note = 'off-page'
                      where user_id = 1 and friend_id = ${other.friendId}`;
          await sync();
          await sleep(120);
          assert(keyed() === before, 'a row the page does not hold falls back');
          w.sub.destroy();
        });

        // ---------------- identity, self-writes, and the cap -------------

        await t.step('an incomplete old image is doubt', async () => {
          // users is REPLICA IDENTITY USING INDEX (email): a wire update
          // carries no old `name`, so nothing about the change is provable.
          const w = watch(
            client.user.findMany({
              orderBy: { id: 'asc' },
              select: { id: true, name: true },
              pageSize: 20,
              subscribe: true,
            }),
            'users',
          );
          await w.next('data');
          const before = keyed();
          const pending = w.next('data');
          await admin`update users set name = 'wire-rename' where id = 1`;
          await pending;
          assert(keyed() === before, 'no old image, no keyed refresh');
          w.sub.destroy();
        });

        await t.step('a self-write and its wire copy both key', async () => {
          // A mutation through this client marks at commit from whole row
          // images, and replication delivers the same transaction moments
          // later. A refresh answers whatever is pending, so the path holds
          // only when BOTH marks name the row — which on a FULL-identity
          // table they do.
          const w = watch(
            client.friendShip.findMany({
              where: { userId: 1 },
              orderBy: { friendId: 'asc' },
              select: { friendId: true, note: true },
              pageSize: 10,
              subscribe: true,
            }),
            'self',
          );
          await w.next('data');
          const before = keyed();
          const pending = w.next('data');
          await client.friendShip.update({
            where: { userId: 1, friendId: 2 },
            data: { note: 'self-keyed' },
          });
          const after = (await pending).args[0];
          assert(keyed() > before, 'the self-write took the keyed path');
          assert(
            after.data.find((r: Loose) => r.friendId === 2).note ===
              'self-keyed',
            'the spliced row is fresh',
          );
          // Let the replicated copy land before the next step measures.
          await sync();
          await sleep(120);
          w.sub.destroy();
        });

        await t.step('findOne splices its one row', async () => {
          const w = watch(
            client.friendShip.findOne({
              where: { userId: 1, friendId: 2 },
              select: { note: true },
              subscribe: true,
            }),
            'one',
          );
          await w.next('data');
          const before = keyed();
          const pending = w.next('data');
          await admin`update friend_ships set note = 'one-keyed'
                      where user_id = 1 and friend_id = 2`;
          const row = (await pending).args[0];
          assert(keyed() === before + 1, 'findOne took the keyed path');
          assert(row.note === 'one-keyed', 'and the row is fresh');
          assert(
            Object.keys(row).join() === 'note',
            `the key stays internal: ${JSON.stringify(row)}`,
          );
          w.sub.destroy();
        });

        await t.step('a cursor window never keys', async () => {
          const w = watch(
            client.friendShip.findMany({
              cursor: { userId: 1, friendId: 2 },
              take: 2,
              orderBy: { userId: 'asc', friendId: 'asc' },
              select: { friendId: true, note: true },
              subscribe: true,
            }),
            'cursor',
          );
          await w.next('data');
          const before = keyed();
          const pending = w.next('data');
          await admin`update friend_ships set note = 'cursor-edit'
                      where user_id = 1 and friend_id = 2`;
          await pending;
          assert(
            keyed() === before,
            'the window edges need the full statement',
          );
          w.sub.destroy();
        });
      } finally {
        sentinel?.destroy();
        await client.$disconnect();
        await sleep(100);
        await sql.end();
        await admin.end();
      }
    },
  );
});

test('keyed refresh: the cap turns it off', async (t) => {
  await withDatabase(
    'keyed_cap',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const admin = postgres(url, { prepare: false });
      await admin.unsafe('ALTER TABLE friend_ships ADD COLUMN note text');
      const { metadata, metadataPath } = await generateFixtureArtifacts(url);
      await runCli([
        'subscription-setup',
        '--url',
        url,
        '--publication',
        'cosmo',
        '--metadata',
        metadataPath,
      ]);
      const custom = {
        user: {
          resolvers: {
            totalFBFriends: {
              resolve: (rows: { id: number }[]) => rows.map((r) => r.id * 10),
            },
            mutualFriends: {
              resolve: (rows: { id: number }[], args: { withUserId: number }) =>
                rows.map((r) => r.id + args.withUserId),
            },
          },
        },
        place: {
          expressions: {
            distance: {
              sql: (sql_: Loose, args: { from: unknown }) =>
                sql_`ST_Distance(location, ST_SetSRID(ST_GeomFromGeoJSON(${
                  JSON.stringify(args.from)
                }), 4326)::geography)`,
            },
            nameLength: { sql: (sql_: Loose) => sql_`char_length(name)` },
          },
        },
      };

      /** One client at a given cap, with a stream barrier of its own. */
      async function clientAt(cap: number) {
        const sql = postgres(url, { max: 1, publications: 'cosmo' });
        const client = createClient({
          cache: CACHE_OPTIONS,
          connection: sql,
          metadata,
          custom: custom as never,
          defaultLang: 'en',
          subscribe: {
            throttle: 40,
            emitUnchanged: true,
            keyedRefreshCap: cap,
          },
        }) as Loose;
        await client.user.count();
        let seen = -1;
        let rows = Number(await client.counter.count());
        const waiters: (() => void)[] = [];
        const sentinel = client.counter.count({ subscribe: true });
        const first = new Promise<void>((resolve) =>
          sentinel.once('data', () => resolve())
        );
        sentinel.on('data', (n: number) => {
          seen = n;
          waiters.splice(0).forEach((wake) => wake());
        });
        await first;
        const sync = async (): Promise<void> => {
          for (;;) {
            await admin`insert into counters default values`;
            rows++;
            const woke = await Promise.race([
              new Promise<boolean>((wake) => waiters.push(() => wake(true))),
              sleep(600).then(() => false),
            ]);
            if (seen >= rows) return;
            if (woke) continue;
          }
        };
        await sync();
        const end = async () => {
          sentinel.destroy();
          await client.$disconnect();
          await sleep(100);
          await sql.end();
        };
        return { client, sync, end };
      }

      try {
        await t.step('cap 0 always runs the full statement', async () => {
          const { client, end } = await clientAt(0);
          try {
            const w = watch(
              client.friendShip.findMany({
                where: { userId: 1 },
                orderBy: { friendId: 'asc' },
                select: { friendId: true, note: true },
                pageSize: 10,
                subscribe: true,
              }),
              'capped-off',
            );
            await w.next('data');
            const pending = w.next('data');
            await admin`update friend_ships set note = 'cap-0'
                        where user_id = 1 and friend_id = 2`;
            await pending;
            assert(
              client.$metrics().live.keyed === 0,
              'keyedRefreshCap: 0 turns the path off',
            );
          } finally {
            await end();
          }
        });

        await t.step('a result over the cap is not held', async () => {
          const { client, sync, end } = await clientAt(1);
          try {
            const w = watch(
              client.friendShip.findMany({
                where: { userId: 1 },
                orderBy: { friendId: 'asc' },
                select: { friendId: true, note: true },
                pageSize: 10, // more than one row: over the cap
                subscribe: true,
              }),
              'over-cap',
            );
            const initial = await w.next('data');
            assert(
              initial.args[0].data.length > 1,
              'the page holds more rows than the cap',
            );
            const pending = w.next('data');
            await admin`update friend_ships set note = 'over-cap'
                        where user_id = 1 and friend_id = 2`;
            await pending;
            assert(
              client.$metrics().live.keyed === 0,
              'a result over the cap refreshes in full',
            );

            // One row fits: the same edit keys.
            const small = watch(
              client.friendShip.findMany({
                where: { userId: 1 },
                orderBy: { friendId: 'asc' },
                select: { friendId: true, note: true },
                pageSize: 1,
                subscribe: true,
              }),
              'under-cap',
            );
            const held = (await small.next('data')).args[0].data[0].friendId;
            const next = small.next('data');
            await admin`update friend_ships set note = 'under-cap'
                        where user_id = 1 and friend_id = ${held}`;
            await next;
            assert(
              client.$metrics().live.keyed === 1,
              'a result within the cap keys',
            );
            await sync();
          } finally {
            await end();
          }
        });
      } finally {
        await admin.end();
      }
    },
  );
});

test('keyed refresh: fallback and failure', async (t) => {
  await withDatabase(
    'keyed_fallback',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const admin = postgres(url, { prepare: false });
      await admin.unsafe('ALTER TABLE friend_ships ADD COLUMN note text');
      // A complete old image on users too: the resolver-failure step needs a
      // keyable query over a model that carries an app resolver.
      await admin.unsafe('ALTER TABLE users REPLICA IDENTITY FULL');
      const { metadata, metadataPath } = await generateFixtureArtifacts(url);
      await runCli([
        'subscription-setup',
        '--url',
        url,
        '--publication',
        'cosmo',
        '--metadata',
        metadataPath,
      ]);

      let failResolver = false;
      const custom = {
        user: {
          resolvers: {
            totalFBFriends: {
              resolve: (rows: { id: number }[]) => {
                if (failResolver) throw new Error('keyed resolver failure');
                return rows.map((r) => r.id * 10);
              },
            },
            mutualFriends: {
              resolve: (rows: { id: number }[], args: { withUserId: number }) =>
                rows.map((r) => r.id + args.withUserId),
            },
          },
        },
        place: {
          expressions: {
            distance: {
              sql: (sql_: Loose, args: { from: unknown }) =>
                sql_`ST_Distance(location, ST_SetSRID(ST_GeomFromGeoJSON(${
                  JSON.stringify(args.from)
                }), 4326)::geography)`,
            },
            // Waits at the gate while a step holds it shut: the hog then
            // keeps the single refresh slot while the test changes the
            // world underneath a queued keyed refresh.
            nameLength: {
              sql: (sql_: Loose) =>
                sql_`case when pg_advisory_xact_lock_shared(151) is null then char_length(name) end`,
            },
          },
        },
      };

      const gate = statementGate(url, 151);
      const sql = postgres(url, { max: 2, publications: 'cosmo' });
      // Fired when a live statement returns, before its rows are used.
      let onLive: ((model: string) => void) | undefined;
      const client = createClient({
        cache: CACHE_OPTIONS,
        connection: sql,
        metadata,
        custom: custom as never,
        defaultLang: 'en',
        // One refresh at a time: a slow hog then holds the slot, and a
        // refresh granted afterwards carries marks frozen before the wait.
        subscribe: { throttle: 40, emitUnchanged: true, concurrency: 1 },
        onQuery: (event) => {
          if (event.live) onLive?.(event.model);
        },
      }) as Loose;
      await client.user.count();

      let sentinel: Loose;
      let seen = -1;
      let rows = -1;
      const waiters: (() => void)[] = [];
      async function sync(): Promise<void> {
        for (;;) {
          await admin`insert into counters default values`;
          rows++;
          const woke = await Promise.race([
            new Promise<boolean>((wake) => waiters.push(() => wake(true))),
            sleep(900).then(() => false),
          ]);
          if (seen >= rows) return;
          if (woke) continue;
        }
      }

      try {
        rows = Number(await client.counter.count());
        sentinel = client.counter.count({ subscribe: true });
        const first = new Promise<void>((resolve) =>
          sentinel.once('data', () => resolve())
        );
        sentinel.on('data', (n: number) => {
          seen = n;
          waiters.splice(0).forEach((wake) => wake());
        });
        await first;
        await sync();

        /** Run a write and wait until its mark reached the client. */
        const marked = async (write: () => Promise<unknown>) => {
          const before = client.$metrics().live.marks;
          await write();
          for (let i = 0; client.$metrics().live.marks === before; i++) {
            assert(i < 400, 'the write never marked a subscription');
            await sleep(25);
          }
        };
        /** …and then until its window (40 ms) has fired: the refresh is
         * queued behind the hog with the mark frozen as its cause. Only the
         * client's own timers are in play here, not the database's. */
        const markedBehindHog = async (write: () => Promise<unknown>) => {
          await marked(write);
          await sleep(300);
        };

        await t.step('a row that left runs the whole statement', async () => {
          // The hog: a live query whose refresh waits at the gate, holding
          // the client's only refresh slot.
          const hog = watch(
            client.place.findMany({
              select: { id: true, nameLength: true },
              orderBy: { id: 'asc' },
              subscribe: true,
            }),
            'hog',
          );
          await hog.next('data');

          const w = watch(
            client.friendShip.findMany({
              where: { userId: 1 },
              orderBy: { friendId: 'asc' },
              select: { friendId: true, note: true },
              pageSize: 10,
              subscribe: true,
            }),
            'falls-back',
          );
          const initial = await w.next('data');
          const before = client.$metrics().live.keyed as number;

          // Start the hog's refresh: it takes the slot until the gate opens.
          await gate.shut();
          await admin`update places set name = name || '' where id = 1`;
          await gate.untilHeld();

          // A keyable mark: this refresh queues behind the hog with its
          // cause — the row's key — already frozen.
          await markedBehindHog(() =>
            admin`update friend_ships set note = 'about-to-go'
                  where user_id = 1 and friend_id = 2`
          );
          // …and now the row leaves. The queued keyed statement will find
          // nothing to splice.
          await marked(() =>
            admin`delete from friend_ships where user_id = 1 and friend_id = 2`
          );
          await gate.open();

          const settled = await w.next('data', 12000);
          assert(
            client.$metrics().live.keyed === before,
            'the splice was abandoned for the whole statement',
          );
          assert(
            !settled.args[0].data.some((r: Loose) => r.friendId === 2),
            `the departed row is gone: ${JSON.stringify(settled.args[0].data)}`,
          );
          // The abandoned refresh still answers only the marks it froze — a
          // note edit, which moves no total — so it carries the previous one
          // and the delete's own mark recounts in the next window.
          const recounted = await w.next('data', 12000);
          assert(
            recounted.args[0].count === initial.args[0].count - 1,
            `the delete's own window recounts, got ${recounted.args[0].count}`,
          );
          await admin`insert into friend_ships (user_id, friend_id, note)
                      values (1, 2, 'back')`;
          await sync();
          hog.sub.destroy();
          w.sub.destroy();
        });

        await t.step(
          'a fallback after its destroy goes no further',
          async () => {
            // The same abandoned splice, with the subscription destroyed while
            // the keyed statement runs (specs/subscriptions.md "A subscription
            // destroyed while its refresh waits or runs"): the whole statement
            // it would fall back to is never issued.
            const hog = watch(
              client.place.findMany({
                select: { id: true, nameLength: true },
                orderBy: { id: 'asc' },
                subscribe: true,
              }),
              'hog',
            );
            await hog.next('data');
            const w = watch(
              client.friendShip.findMany({
                where: { userId: 1 },
                orderBy: { friendId: 'asc' },
                select: { friendId: true, note: true },
                pageSize: 10,
                subscribe: true,
              }),
              'destroyed-keyed',
            );
            await w.next('data');
            const before = { ...client.$metrics().live };

            await gate.shut();
            await admin`update places set name = name || '' where id = 1`;
            await gate.untilHeld(); // the hog holds the only slot
            await markedBehindHog(() =>
              admin`update friend_ships set note = 'about-to-go'
                    where user_id = 1 and friend_id = 2`
            );
            let statements = 0;
            onLive = (model) => {
              if (model !== 'friendShip') return;
              statements++;
              w.sub.destroy();
            };
            await marked(() =>
              admin`delete from friend_ships where user_id = 1 and friend_id = 2`
            );
            await gate.open();
            for (let i = 0; i < 480 && statements === 0; i++) await sleep(25);
            assert(statements > 0, 'the keyed statement ran');
            await sleep(200);
            onLive = undefined;
            const after = client.$metrics().live;
            assert(
              statements === 1,
              `no full statement followed: ${statements}`,
            );
            assert(after.keyed === before.keyed, 'the splice was abandoned');
            assert(
              after.refreshErrors === before.refreshErrors,
              'and nothing counted as an error',
            );
            assert(
              w.events.filter((e) => e.type === 'data').length === 1 &&
                !w.events.some((e) => e.type === 'error'),
              `nothing reached the subscriber: ${
                w.events.map((e) => e.type).join(',')
              }`,
            );
            await admin`insert into friend_ships (user_id, friend_id, note)
                      values (1, 2, 'back')`;
            await sync();
            hog.sub.destroy();
          },
        );

        await t.step('a failing finish is the refresh failing', async () => {
          const w = watch(
            client.user.findMany({
              orderBy: { id: 'asc' },
              select: { id: true, name: true, totalFBFriends: true },
              pageSize: 20,
              subscribe: true,
            }),
            'resolver',
          );
          await w.next('data');
          failResolver = true;
          const failed = w.next('error', 12000);
          await admin`update users set name = 'resolver-boom' where id = 1`;
          const error = (await failed).args[0] as Error;
          assert(
            error.message.includes('keyed resolver failure'),
            `the resolver's error reaches the subscription: ${error.message}`,
          );
          // Retry by construction: the next window succeeds once it can. The
          // failed refresh's own retry may land first, still reading the
          // 'resolver-boom' row; recovery is the emit that reflects the next
          // write (a timeout here is the subscription not recovering).
          failResolver = false;
          let recovered = w.next('data', 12000);
          await admin`update users set name = 'resolver-ok' where id = 1`;
          const deadline = Date.now() + 12000;
          while (
            (await recovered).args[0].data.find((r: Loose) => r.id === 1)
              .name !== 'resolver-ok'
          ) {
            recovered = w.next('data', Math.max(deadline - Date.now(), 0));
          }
          w.sub.destroy();
        });
      } finally {
        sentinel?.destroy();
        await gate.end(); // a failed step may have left it shut
        await client.$disconnect();
        await sleep(100);
        await sql.end();
        await admin.end();
      }
    },
  );
});
