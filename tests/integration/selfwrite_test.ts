// M8 self-write fast path (specs/subscription-selfwrite.md): a mutation
// through this client marks this client's affected subscriptions at commit
// from the statement's own row images — no replication needed. The suite
// runs on a client whose publication does not exist, so replication can
// never deliver anything and every refresh observed is the fast path's. A
// second, replication-live client pins the coalescing claim.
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
  withDatabase,
} from './util.ts';
import { PER_ROW_CHUNK } from '../../src/client/mutate.ts';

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
    next(type: string, timeoutMs = 4000): Promise<Watched> {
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
    count(type: string): number {
      return events.filter((e) => e.type === type).length;
    },
  };
}

test('M8 self-write fast path', async (t) => {
  await withDatabase(
    'selfwrite',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const admin = postgres(url, { prepare: false });
      const { metadata, metadataPath } = await generateFixtureArtifacts(url);
      // A live user nobody's subscription selects: the outside parent
      // (Carol is soft-deleted, so `connect` cannot reach her).
      const [{ id: outsider }] =
        await admin`insert into users (name, email, tags, settings)
        values ('Outsider', 'outsider@m8.out', '{}', '{}') returning id`;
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

      function makeClient(subscribe: Record<string, unknown>) {
        const counter = { statements: 0 };
        const sql = postgres(url, {
          max: 1,
          debug: () => counter.statements++,
          publications: (subscribe.publication as string) ?? 'cosmo',
        });
        const client = createClient({
          cache: CACHE_OPTIONS,
          connection: sql,
          metadata,
          custom: custom as never,
          defaultLang: 'en',
          subscribe: { throttle: 40, emitUnchanged: true, ...subscribe },
        }) as Loose;
        return {
          client,
          counter,
          async end() {
            await sleep(60);
            await sql.end();
          },
        };
      }

      // The publication does not exist: every subscription reports the
      // transport error and then lives on marks alone.
      const offline = makeClient({ publication: 'nowhere' });
      const { client, counter } = offline;
      await client.user.count();

      /** Subscribe and swallow the transport error the missing publication
       * raises; resolves after the initial data. */
      async function live(sub: Loose, label: string) {
        const w = watch(sub, label);
        await w.next('data');
        return w;
      }

      /** Assert `write` refreshes `w` and used exactly `n` statements
       * (the mutation itself plus the refresh) before settling. */
      async function refreshes(
        w: ReturnType<typeof watch>,
        write: () => Promise<unknown>,
        n = 2,
      ): Promise<Loose> {
        const mark = counter.statements;
        const pending = w.next('data');
        await write();
        const data = (await pending).args[0];
        await sleep(120);
        assert(
          counter.statements - mark === n,
          `expected ${n} statements (write + refresh), saw ${
            counter.statements - mark
          }`,
        );
        return data;
      }

      /** Assert `write` leaves `w` unrefreshed — with no replication, a
       * quiet subscription is provably unmarked. */
      async function quiet(
        w: ReturnType<typeof watch>,
        write: () => Promise<unknown>,
        why: string,
      ): Promise<void> {
        const before = w.count('data');
        await write();
        await sleep(200);
        assert(
          w.count('data') === before,
          `${why}: expected no refresh, got ${w.count('data') - before}`,
        );
      }

      const newUser = (name: string) =>
        client.user.create({
          data: { name, email: `${name}@m8.test`, tags: [], settings: {} },
        });

      // ---------------- the verbs ----------------

      await t.step(
        'singular verbs mark at resolution, replication or not',
        async () => {
          const users = await live(
            client.user.findMany({
              where: { email: { endsWith: '@m8.test' } },
              orderBy: { id: 'asc' },
              subscribe: true,
            }),
            'users',
          );
          assert(users.sub && users.count('data') === 1, 'initial answer');
          const created = await refreshes(users, () => newUser('ann'));
          assert(created.data[0].name === 'ann', 'create shows');
          const id = created.data[0].id as number;
          const updated = await refreshes(
            users,
            () => client.user.update({ where: { id }, data: { name: 'ann2' } }),
          );
          assert(updated.data[0].name === 'ann2', 'update shows');
          const upserted = await refreshes(
            users,
            () =>
              client.user.upsert({
                where: { id },
                update: { name: 'ann3' },
                create: {
                  name: 'x',
                  email: 'x@m8.test',
                  tags: [],
                  settings: {},
                },
              }),
          );
          assert(upserted.data[0].name === 'ann3', 'upsert shows');
          const removed = await refreshes(
            users,
            () => client.user.delete({ where: { id } }),
          );
          assert(removed.data.length === 0, 'soft delete leaves the list');
          const restored = await refreshes(
            users,
            () => client.user.restore({ where: { id } }),
          );
          assert(restored.data.length === 1, 'restore returns it');
          await refreshes(
            users,
            () => client.user.delete({ where: { id }, force: true }),
          );
          users.sub.destroy();
        },
      );

      // ---------------- B31: images are complete on any identity ----------------

      await t.step(
        'self-write images carry level 2 and count reuse on a default-identity table',
        async () => {
          // users is REPLICA IDENTITY USING INDEX in the fixture; the
          // self-write image is still a whole row, so a projection-only
          // update must leave a subscription reading other columns alone
          // and must not re-count a paginated one
          // (specs/subscription-selfwrite.md "Routing").
          const ann = await newUser('b31');
          const emails = await live(
            client.user.findMany({
              where: { email: { endsWith: '@m8.test' } },
              select: { id: true, email: true },
              orderBy: { id: 'asc' },
              subscribe: true,
            }),
            'b31-emails',
          );
          const paged = await live(
            client.user.findMany({
              where: { email: { endsWith: '@m8.test' } },
              select: { id: true, name: true },
              orderBy: { id: 'asc' },
              pageSize: 50,
              subscribe: true,
            }),
            'b31-paged',
          );
          const total = paged.events.findLast((e) => e.type === 'data')!
            .args[0].count as number;
          const reusedBefore = client.$metrics().live.countsReused;
          // The name is projection-only for `paged` and unread by `emails`.
          const pending = paged.next('data');
          await quiet(
            emails,
            () =>
              client.user.update({
                where: { id: ann.id },
                data: { name: 'b31-renamed' },
              }),
            'level 2: an unread column changed',
          );
          const slim = (await pending).args[0];
          assert(slim.count === total, 'count carried over');
          assert(
            slim.data.some((row: Loose) => row.name === 'b31-renamed'),
            'the page is fresh',
          );
          assert(
            client.$metrics().live.countsReused === reusedBefore + 1,
            'the slim refresh reused the count',
          );
          // A filtered column moves both: the email reader refreshes and the
          // count is recomputed.
          const [, recount] = await Promise.all([
            emails.next('data'),
            paged.next('data'),
            client.user.update({
              where: { id: ann.id },
              data: { email: 'b31@elsewhere.test' },
            }),
          ]);
          assert(recount.args[0].count === total - 1, 'count recomputed');
          assert(
            client.$metrics().live.countsReused === reusedBefore + 1,
            'no reuse when a count column changed',
          );
          emails.sub.destroy();
          paged.sub.destroy();
          await client.user.delete({ where: { id: ann.id }, force: true });
        },
      );

      // ---------------- precision: routed like wire changes ----------------

      await t.step(
        'images route through the trie: equality, membership, both update sides',
        async () => {
          const alice = await live(
            client.article.findMany({
              where: { userId: 1 },
              orderBy: { id: 'asc' },
              subscribe: true,
            }),
            'alice-articles',
          );
          const bob = await live(
            client.article.findMany({
              where: { userId: 2 },
              orderBy: { id: 'asc' },
              subscribe: true,
            }),
            'bob-articles',
          );
          // A list with membership on articles: Alice and Bob are its parents.
          const lists = await live(
            client.user.findMany({
              where: { name: { in: ['Alice', 'Bob'] } },
              include: { Articles: true },
              orderBy: { id: 'asc' },
              subscribe: true,
            }),
            'users+articles',
          );
          // Insert for the outsider: nobody's parent, nobody's equality.
          await quiet(
            lists,
            () =>
              client.article.create({
                data: {
                  slug: 'm8-carol',
                  tags: [],
                  title: 'M8',
                  meta: { description: 'd', keywords: [] },
                  content: 'c',
                  User: { connect: { where: { id: outsider } } },
                },
              }),
            'membership: outside parent',
          );
          assert(
            alice.count('data') === 1 && bob.count('data') === 1,
            'eq subs quiet',
          );
          // Insert for Alice: her list and the membership list.
          const [a] = await Promise.all([
            alice.next('data'),
            lists.next('data'),
            client.article.create({
              data: {
                slug: 'm8-alice',
                tags: [],
                title: 'M8',
                meta: { description: 'd', keywords: [] },
                content: 'c',
                User: { connect: { where: { id: 1 } } },
              },
            }),
          ]);
          const moved = a.args[0].data.find((x: Loose) =>
            x.slug === 'm8-alice'
          );
          assert(moved !== undefined && bob.count('data') === 1, 'Bob quiet');
          // Move it to Bob: the pre-image marks Alice's list, the post-image
          // Bob's — one statement, both sides.
          await Promise.all([
            alice.next('data'),
            bob.next('data'),
            client.article.update({
              where: { id: moved.id },
              data: { User: { connect: { where: { id: 2 } } } },
            }),
          ]);
          // Bulk forms image per row: a comments update on article 3 only.
          const c1 = await live(
            client.comment.findMany({
              where: { articleId: 1 },
              subscribe: true,
            }),
            'comments-1',
          );
          const c3 = await live(
            client.comment.findMany({
              where: { articleId: 3 },
              subscribe: true,
            }),
            'comments-3',
          );
          await Promise.all([
            c3.next('data'),
            quiet(
              c1,
              () =>
                client.comment.updateMany({
                  where: { articleId: 3 },
                  data: { content: 'm8' },
                }),
              'updateMany on another article',
            ),
          ]);
          await Promise.all([
            c3.next('data'),
            quiet(
              c1,
              () => client.comment.deleteMany({ where: { articleId: 3 } }),
              'deleteMany on another article',
            ),
          ]);
          await Promise.all([
            c3.next('data'),
            quiet(
              c1,
              () =>
                client.comment.createMany({
                  data: [
                    {
                      content: 'm8-a',
                      User: { connect: { where: { id: 1 } } },
                      Article: { connect: { where: { id: 3 } } },
                    },
                    {
                      content: 'm8-b',
                      User: { connect: { where: { id: 2 } } },
                      Article: { connect: { where: { id: 3 } } },
                    },
                  ],
                }),
              'createMany on another article',
            ),
          ]);
          for (const w of [alice, bob, lists, c1, c3]) w.sub.destroy();
          await admin`delete from comments where content like 'm8%'`;
          await admin`delete from articles where slug like 'm8-%'`;
        },
      );

      // ---------------- the cap ----------------

      await t.step('over the cap the table marks wholesale', async () => {
        const capped = makeClient({ publication: 'nowhere', selfWriteCap: 1 });
        try {
          await capped.client.user.count();
          const alice = await live(
            capped.client.article.findMany({
              where: { userId: 1 },
              subscribe: true,
            }),
            'capped',
          );
          // Two rows for the outsider: over the cap of 1 ⇒ every articles
          // subscription refreshes, Alice's included.
          await Promise.all([
            alice.next('data'),
            capped.client.article.createMany({
              data: [
                {
                  slug: 'm8-cap1',
                  tags: [],
                  title: 'M8',
                  meta: { description: 'd', keywords: [] },
                  content: 'c',
                  User: { connect: { where: { id: outsider } } },
                },
                {
                  slug: 'm8-cap2',
                  tags: [],
                  title: 'M8',
                  meta: { description: 'd', keywords: [] },
                  content: 'c',
                  User: { connect: { where: { id: outsider } } },
                },
              ],
            }),
          ]);
          alice.sub.destroy();
        } finally {
          await admin`delete from articles where slug like 'm8-cap%'`;
          await capped.end();
        }
      });

      // ---------------- transactions ----------------

      await t.step(
        '$transaction: marks at commit, none on rollback',
        async () => {
          const users = await live(
            client.user.findMany({
              where: { email: { endsWith: '@m8.test' } },
              subscribe: true,
            }),
            'tx-users',
          );
          // Callback form: quiet inside, refresh after commit.
          const pending = users.next('data');
          await client.$transaction(async (tx: Loose) => {
            await tx.user.create({
              data: { name: 'tx', email: 'tx@m8.test', tags: [], settings: {} },
            });
            await sleep(150);
            assert(users.count('data') === 1, 'nothing marks before COMMIT');
          });
          assert((await pending).args[0].data.length === 1, 'marked at commit');
          // A throwing callback rolls back: nothing to mark.
          await quiet(users, async () => {
            try {
              await client.$transaction(async (tx: Loose) => {
                await tx.user.create({
                  data: {
                    name: 'rb',
                    email: 'rb@m8.test',
                    tags: [],
                    settings: {},
                  },
                });
                throw new Error('abort');
              });
            } catch {
              // expected
            }
          }, 'rolled-back callback');
          // Batch form: adopted queries (singular and bulk) buffer into the
          // transaction.
          const batch = users.next('data');
          await client.$transaction([
            client.user.create({
              data: { name: 'b1', email: 'b1@m8.test', tags: [], settings: {} },
            }),
            client.user.create({
              data: { name: 'b2', email: 'b2@m8.test', tags: [], settings: {} },
            }),
            client.user.updateMany({
              where: { email: 'b2@m8.test' },
              data: { name: 'b2!' },
            }),
          ]);
          const batched = (await batch).args[0];
          assert(batched.data.length === 3, 'batch marked once');
          assert(
            batched.data.some((u: Loose) => u.name === 'b2!'),
            'the adopted bulk update rode the same commit',
          );
          // A subscription destroyed before its transaction commits: the
          // images find no registration on the table and mark nothing.
          const doomed = await live(
            client.user.findMany({
              where: { email: 'doomed@m8.test' },
              subscribe: true,
            }),
            'doomed',
          );
          users.sub.destroy();
          await client.$transaction(async (tx: Loose) => {
            await tx.user.create({
              data: {
                name: 'doomed',
                email: 'doomed@m8.test',
                tags: [],
                settings: {},
              },
            });
            doomed.sub.destroy();
          });
          await sleep(150);
          assert(doomed.count('data') === 1, 'destroyed mid-transaction');
          const users2 = await live(
            client.user.findMany({
              where: { email: { endsWith: '@m8.test' } },
              subscribe: true,
            }),
            'tx-users-2',
          );
          // Manual form: $commit flushes, $rollback drops.
          const manual = await client.$transaction();
          await manual.user.create({
            data: { name: 'm1', email: 'm1@m8.test', tags: [], settings: {} },
          });
          await sleep(150);
          assert(users2.count('data') === 1, 'manual: quiet before $commit');
          const committed = users2.next('data');
          await manual.$commit();
          assert((await committed).args[0].data.length === 5, 'manual commit');
          await quiet(users2, async () => {
            const aborted = await client.$transaction();
            await aborted.user.create({
              data: { name: 'm2', email: 'm2@m8.test', tags: [], settings: {} },
            });
            await aborted.$rollback();
          }, 'manual rollback');
          users2.sub.destroy();
        },
      );

      await t.step(
        'MutationStream marks at finish; an aborted stream marks nothing',
        async () => {
          const users = await live(
            client.user.findMany({
              where: { email: { endsWith: '@m8.test' } },
              subscribe: true,
            }),
            'stream-users',
          );
          const pending = users.next('data');
          const stream = client.user.createMany({
            data: [
              { name: 's1', email: 's1@m8.test', tags: [], settings: {} },
              { name: 's2', email: 's2@m8.test', tags: [], settings: {} },
            ],
            stream: true,
          });
          await new Promise<void>((resolve) =>
            stream.on('finish', () => resolve())
          );
          assert((await pending).args[0].data.length === 7, 'stream committed');
          await quiet(users, async () => {
            const failing = client.user.createMany({
              data: [
                { name: 's3', email: 's3@m8.test', tags: [], settings: {} },
                { name: 's3', email: 's3@m8.test', tags: [], settings: {} }, // dup email
              ],
              stream: true,
            });
            failing.on('error', () => {});
            await new Promise<void>((resolve) =>
              failing.on('finish', () => resolve())
            );
          }, 'aborted stream');
          users.sub.destroy();
        },
      );

      // ---------------- the opt-out ----------------

      await t.step(
        'selfWrite: false leaves the author to replication',
        async () => {
          const off = makeClient({ publication: 'nowhere', selfWrite: false });
          try {
            await off.client.user.count();
            const users = await live(
              off.client.user.findMany({
                where: { email: { endsWith: '@m8.test' } },
                subscribe: true,
              }),
              'off',
            );
            await quiet(
              users,
              () =>
                off.client.user.create({
                  data: {
                    name: 'off',
                    email: 'off@m8.test',
                    tags: [],
                    settings: {},
                  },
                }),
              'fast path off, no replication',
            );
            // Transactions and streams on an opt-out client carry no scope.
            await quiet(
              users,
              () =>
                off.client.$transaction(async (tx: Loose) => {
                  await tx.user.create({
                    data: {
                      name: 'off-tx',
                      email: 'off-tx@m8.test',
                      tags: [],
                      settings: {},
                    },
                  });
                }),
              'fast path off: transaction',
            );
            await quiet(users, async () => {
              const stream = off.client.user.createMany({
                data: [{
                  name: 'off-s',
                  email: 'off-s@m8.test',
                  tags: [],
                  settings: {},
                }],
                stream: true,
              });
              await new Promise<void>((resolve) =>
                stream.on('finish', () => resolve())
              );
            }, 'fast path off: stream');
            users.sub.destroy();
          } finally {
            await off.end();
          }
        },
      );

      // ---------------- with replication live ----------------

      // specs/mutations.md "`createMany` at scale" (B108): the batch
      // insert registers in the chain like any other write, and a chunked
      // call hands its images over once the whole call has committed.
      await t.step('createMany at scale marks from its images', async () => {
        const labels = await live(
          client.label.count({
            where: { name: { startsWith: 'b108-' } },
            subscribe: true,
          }),
          'b108 labels',
        );
        const small = await refreshes(
          labels,
          () =>
            client.label.createMany({
              data: [{ name: 'b108-a' }, { name: 'b108-b' }],
            }),
        );
        assert(small === 2, `batch under the cap refreshed to ${small}`);
        const big = labels.next('data', 30_000);
        const inserted = await client.label.createMany({
          data: Array.from(
            { length: 50_000 },
            (_, index) => ({ name: `b108-big-${index}` }),
          ),
        });
        assert(inserted === 50_000, `50,000 rows counted ${inserted}`);
        const seen = (await big).args[0];
        assert(seen === 50_002, `the live count saw ${seen}`);
        labels.sub.destroy();

        const comments = await live(
          client.comment.count({
            where: { content: { startsWith: 'b108-' } },
            subscribe: true,
          }),
          'b108 comments',
        );
        const chunked = comments.next('data');
        const rows = await client.comment.createMany({
          data: Array.from({ length: PER_ROW_CHUNK + 1 }, (_, index) => ({
            content: `b108-${index}`,
            User: { connect: { where: { id: 1 } } },
            Article: { connect: { where: { id: 1 } } },
          })),
        });
        assert(rows === PER_ROW_CHUNK + 1, `chunked count ${rows}`);
        const after = (await chunked).args[0];
        assert(
          after === PER_ROW_CHUNK + 1,
          `chunked call refreshed to ${after}`,
        );
        await quiet(
          comments,
          () =>
            client.comment.createMany({
              data: Array.from({ length: PER_ROW_CHUNK + 1 }, (_, index) => ({
                content: `b108-rb-${index}`,
                User: {
                  connect: {
                    where: { id: index === PER_ROW_CHUNK ? 999_999 : 1 },
                  },
                },
                Article: { connect: { where: { id: 1 } } },
              })),
            }).catch(() => undefined),
          'a rolled-back chunked call hands over no images',
        );
        comments.sub.destroy();
        await admin`delete from comments where content like 'b108-%'`;
        await admin`delete from labels where name like 'b108-%'`;
      });

      await t.step(
        'with replication live the two marks coalesce into one refresh',
        async () => {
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
          const online = makeClient({ throttle: 300 });
          try {
            await online.client.user.count();
            const users = await live(
              online.client.user.findMany({
                where: { email: { endsWith: '@m8.test' } },
                subscribe: true,
              }),
              'online',
            );
            // Let the slot go live: repeat a write until a refresh lands via
            // replication (the fast path is off for admin writes).
            for (let attempt = 0; attempt < 30; attempt++) {
              const before = users.count('data');
              await admin`update users set name = name where email = 'tx@m8.test'`;
              await sleep(400);
              if (users.count('data') > before) break;
            }
            await sleep(400);
            const mark = online.counter.statements;
            const before = users.count('data');
            await online.client.user.create({
              data: { name: 'on', email: 'on@m8.test', tags: [], settings: {} },
            });
            await sleep(1200);
            assert(
              users.count('data') === before + 1,
              `one refresh for the self-write (${
                users.count('data') - before
              })`,
            );
            assert(
              online.counter.statements === mark + 2,
              `mutation + one refresh statement (${
                online.counter.statements - mark
              })`,
            );
            users.sub.destroy();
          } finally {
            await online.end();
          }
        },
      );

      await offline.end();
      await admin.end();
    },
  );
});
