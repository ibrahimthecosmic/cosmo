// Relation aggregates in where, orderBy and the projection
// (specs/relation-aggregates.md, backlog B102 / B103) against the seeded
// fixture: each block, an empty relation in neither P nor NOT P, the rows
// clause and soft-delete flags, a `$root` comparison through a to-one hop,
// order keys with cursor paging across NULLs and ties, projected values on
// both transports, and live queries that move on an aggregated value and
// never mark on a column they do not read.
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
  runCli,
  withDatabase,
} from './util.ts';
import { assertSame } from './asserts.ts';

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

// The seed: article 1 (user 1) has comments 1 (01-10) and 2 (01-11),
// article 3 (user 1) comment 3 (01-12), article 2 (user 2) is soft-deleted
// with none. Two more articles give the order keys ties: 4 has a comment on
// 01-11 (ties article 1), 5 has none (ties article 2's NULL). Comments get
// FULL identity and an unread column, so level 2 can prove it unchanged.
const EXTRA = `
INSERT INTO articles (user_id, slug, tags, created_at, version) VALUES
  (1, 'fourth', '{}', '2026-01-08T00:00:00Z', 3),
  (1, 'fifth', '{}', '2026-01-09T00:00:00Z', 1);
INSERT INTO comments (user_id, article_id, parent_id, content, created_at)
VALUES (2, 4, NULL, 'on fourth', '2026-01-11T00:00:00Z');
ALTER TABLE comments ADD COLUMN note text;
ALTER TABLE comments REPLICA IDENTITY FULL;
`;

test('relation aggregates in where and orderBy', async (t) => {
  await withDatabase(
    'relation_agg',
    `${readFixtureSql()}\n${readSeedSql()}\n${EXTRA}`,
    async (url) => {
      const admin = postgres(url, { prepare: false });
      const { dir, metadata, metadataPath } = await generateFixtureArtifacts(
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
      const client: Loose = createClient({
        cache: CACHE_OPTIONS,
        connection: url,
        metadata,
        custom: CUSTOM,
        defaultLang: 'en',
        subscribe: { throttle: 40 },
      } as never);
      const ids = (rows: Loose[]) => rows.map((row) => row.id).sort();
      const users = async (where: Loose, extra: Loose = {}) =>
        ids(
          await client.user.findMany({ where, select: { id: true }, ...extra }),
        );
      const articles = async (where: Loose, extra: Loose = {}) =>
        ids(
          await client.article.findMany({
            where,
            select: { id: true },
            ...extra,
          }),
        );

      try {
        await t.step('each block against the seed', async () => {
          // Payments: user 1 pays 12.345 with a fee of 2^53 + 1, user 2
          // pays 5 with a fee of 1.
          assertSame(
            await users({
              Payments: { _sum: { fee: { gt: 9007199254740992 } } },
            }),
            [1],
            'a bigint sum compares at its own width, past 2^53',
          );
          assertSame(
            await users({ Payments: { _avg: { amount: { gt: '12.3' } } } }),
            [1],
            'a decimal average compares exactly',
          );
          assertSame(
            await users({ Articles: { _avg: { version: { gt: 1 } } } }),
            [1],
            "user 1's articles average version 6/4",
          );
          assertSame(
            await users({
              Comments: {
                _max: { createdAt: { gte: new Date('2026-01-12T00:00:00Z') } },
              },
            }),
            [1],
            'a latest date',
          );
          assertSame(
            await users({
              Comments: {
                _min: { createdAt: new Date('2026-01-10T00:00:00Z') },
              },
            }),
            [2],
            'a Date shorthand is equality',
          );
          // Article 1 is 'Hello' (en) / 'Halo' (bn); article 3 has only bn
          // 'Tritiyo'. The lang chain picks each row's value as a read does.
          assertSame(
            await users({ Articles: { _min: { title: 'Hello' } } }),
            [1],
            'a translated min in the default lang',
          );
          assertSame(
            await users({ Articles: { _min: { title: 'Halo' } } }, {
              lang: 'bn',
            }),
            [1],
            'the same min in bn',
          );
          assertSame(
            await users({ Articles: { _min: { title: 'Halo' } } }),
            [],
            'the bn title is not the en min',
          );
        });

        await t.step(
          'a condition that folds to a constant is that constant (B111)',
          async () => {
            // User 1 has four articles: the subquery built around a folded
            // condition returned one row per article (21000).
            const all = await users({});
            for (
              const where of [
                { Articles: { _max: { version: { in: [] } } } },
                { Articles: { _count: { in: [] } } },
                { Articles: { _avg: { version: { OR: [] } } } },
                { Articles: { _sum: { version: { NOT: {} } } } },
              ]
            ) {
              assertSame(await users(where), [], JSON.stringify(where));
              assertSame(
                await client.user.count({ where }),
                0,
                `count ${JSON.stringify(where)}`,
              );
            }
            assertSame(
              await users({ Articles: { _max: { version: { notIn: [] } } } }),
              all,
              'notIn [] holds for every user, one with no articles too',
            );
            assertSame(
              await users({ NOT: { Articles: { _count: { in: [] } } } }),
              all,
              'NOT of a false condition',
            );
            const grouped = await client.article.groupBy({
              by: ['userId'],
              where: {
                User: { Articles: { _max: { version: { in: [] } } } },
              },
              _count: { _all: true },
            });
            assertSame(grouped, [], 'a groupBy where');
            const summed = await client.user.aggregate({
              where: { Articles: { _count: { notIn: [] } } },
              _count: { _all: true },
            });
            assertSame(summed._count._all, all.length, 'an aggregate where');
          },
        );

        await t.step(
          'an empty relation is in neither P nor NOT P',
          async () => {
            // User 2's only article is soft-deleted: its aggregate is NULL.
            assertSame(
              await users({ Articles: { _max: { version: { gte: 1 } } } }),
              [1],
              'P',
            );
            assertSame(
              await users({
                NOT: { Articles: { _max: { version: { gte: 1 } } } },
              }),
              [],
              'NOT P excludes the NULL owner too',
            );
            assertSame(
              await users({
                Articles: { _max: { version: { isNull: true } } },
              }),
              [2],
              'isNull finds it',
            );
            assertSame(
              await users({
                OR: [
                  { Articles: { _sum: { version: { lt: 3 } } } },
                  { Articles: { none: {} } },
                ],
              }),
              [2],
              'the OR … none idiom keeps empty relations in',
            );
            assertSame(
              await users({ Articles: { _sum: { version: 0 } } }),
              [],
              'a sum over no rows is NULL, not 0',
            );
          },
        );

        await t.step('the rows clause and the soft-delete flags', async () => {
          assertSame(
            await users({
              Articles: {
                _max: { version: { gte: 1, withDeleted: true } },
              },
            }),
            [1, 2],
            'withDeleted aggregates the deleted article',
          );
          assertSame(
            await users({
              Articles: { _max: { version: { eq: 1, onlyDeleted: true } } },
            }),
            [2],
            'onlyDeleted aggregates nothing else',
          );
          assertSame(
            await articles({
              Comments: {
                _count: { gte: 1 },
                _max: {
                  createdAt: {
                    lt: new Date('2026-01-11T00:00:00Z'),
                    where: { parentId: { isNull: true } },
                  },
                },
              },
            }),
            [1],
            "article 1's top-level comments end on 01-10; beside _count",
          );
          assertSame(
            await articles({
              Comments: {
                _max: {
                  createdAt: {
                    gte: new Date('2026-01-10T00:00:00Z'),
                    where: { userId: { neq: { $outer: 'userId' } } },
                  },
                },
              },
            }),
            [1, 4],
            // Article 3's only comment is its author's: no rows, NULL.
            "the rows clause's $outer is the article",
          );
        });

        await t.step('a $root comparison through a to-one hop', async () => {
          // Comments that are their article's latest.
          const latest = ids(
            await client.comment.findMany({
              where: {
                Article: {
                  Comments: { _max: { createdAt: { $root: 'createdAt' } } },
                },
              },
              select: { id: true },
            }),
          );
          assertSame(latest, [2, 3, 4], 'the latest comment of each article');
        });

        await t.step(
          'orderBy with nulls last, paged by cursor both ways',
          async () => {
            // Latest comment per article, newest first, empty last, id ties:
            // 3 (01-12), 1 and 4 (01-11), then 2 and 5 (none).
            const orderBy = {
              Comments: {
                _max: { createdAt: { dir: 'desc', nulls: 'last' } },
              },
              id: 'asc',
            };
            const page = (extra: Loose) =>
              client.article.findMany({
                orderBy,
                withDeleted: true,
                select: { id: true },
                ...extra,
              }).then((rows: Loose[]) => rows.map((row) => row.id));
            assertSame(await page({}), [3, 1, 4, 2, 5], 'the full order');
            assertSame(
              await page({ cursor: { id: 1 }, take: 3 }),
              [1, 4, 2],
              'forward across the tie and into the NULLs',
            );
            assertSame(
              await page({ cursor: { id: 2 }, take: 2, skip: 1 }),
              [5],
              'forward within the NULLs',
            );
            assertSame(
              await page({ cursor: { id: 2 }, take: -3 }),
              [1, 4, 2],
              'backward out of the NULLs',
            );
            assertSame(
              await page({ cursor: { id: 4 }, take: -2, skip: 1 }),
              [3, 1],
              'backward across the tie',
            );
            assertSame(
              await client.article.findMany({
                orderBy: {
                  Comments: { _max: { createdAt: 'desc' } },
                  id: 'asc',
                },
                withDeleted: true,
                select: { id: true },
              }).then((rows: Loose[]) => rows.map((row) => row.id)),
              [2, 5, 3, 1, 4],
              "Postgres's default puts empty relations first under desc",
            );
          },
        );

        await t.step(
          'projection: each block, exact carriers on both transports',
          async () => {
            const select = {
              _avg: { select: { Articles: { version: true } } },
              _sum: { select: { Payments: { fee: true, amount: true } } },
              _min: {
                select: {
                  Comments: { createdAt: true },
                  Articles: { title: true },
                },
              },
              _max: {
                select: { Articles: { version: { withDeleted: true } } },
              },
            };
            // User 1: live articles at versions 1, 1, 3, 1 (the translated
            // min is 'Hello' in en); payments 12.345 and a fee of 2^53 + 1.
            // User 2: only a soft-deleted article (version 1), so its live
            // aggregates are NULL.
            const user1 = {
              _avg: { Articles: { version: 1.5 } },
              _sum: { Payments: { fee: 9007199254740993n, amount: '12.345' } },
              _min: {
                Comments: { createdAt: new Date('2026-01-11T00:00:00Z') },
                Articles: { title: 'Hello' },
              },
              _max: { Articles: { version: 3 } },
            };
            const rows = await client.user.findMany({
              orderBy: { id: 'asc' },
              select: { id: true, ...select },
            });
            assertSame(rows, [{ id: 1, ...user1 }, {
              id: 2,
              _avg: { Articles: { version: null } },
              _sum: { Payments: { fee: 1n, amount: '5' } },
              _min: {
                Comments: { createdAt: new Date('2026-01-10T00:00:00Z') },
                Articles: { title: null },
              },
              _max: { Articles: { version: 1 } },
            }], 'native: an empty relation is null; withDeleted reads it');
            assertSame(
              Object.keys(rows[0]._min),
              ['Comments', 'Articles'],
              'relations in the order the query named them',
            );
            assertSame(
              await client.article.findMany({
                where: { id: 1 },
                select: { id: true, User: { select } },
              }),
              [{ id: 1, User: user1 }],
              'json: the same values, the bigint sum exact past 2^53',
            );
            assertSame(
              await client.user.findMany({
                orderBy: { id: 'asc' },
                select: { _min: { select: { Articles: { title: true } } } },
                lang: 'bn',
              }),
              [
                { _min: { Articles: { title: 'Halo' } } },
                { _min: { Articles: { title: null } } },
              ],
              'a translated min reads the lang chain',
            );
          },
        );

        await t.step(
          'projection: rows clauses beside _count and an embed; a mutation returns it',
          async () => {
            assertSame(
              await client.article.findOne({
                where: { id: 1 },
                include: {
                  Comments: { select: { id: true }, orderBy: { id: 'asc' } },
                  _count: { select: { Comments: true } },
                  _max: {
                    select: {
                      Comments: {
                        createdAt: true,
                        id: {
                          where: { userId: { neq: { $outer: 'userId' } } },
                        },
                      },
                    },
                  },
                },
              }).then((row: Loose) => ({
                Comments: row.Comments,
                _count: row._count,
                _max: row._max,
              })),
              {
                Comments: [{ id: 1 }, { id: 2 }],
                _count: { Comments: 2 },
                _max: {
                  Comments: {
                    createdAt: new Date('2026-01-11T00:00:00Z'),
                    id: 1,
                  },
                },
              },
              "the rows clause's $outer is the article",
            );
            assertSame(
              await client.comment.update({
                where: { id: 4 },
                data: { content: 'on fourth' },
                select: {
                  id: true,
                  Article: {
                    select: {
                      _min: { select: { Comments: { createdAt: true } } },
                    },
                  },
                },
              }),
              {
                id: 4,
                Article: {
                  _min: {
                    Comments: { createdAt: new Date('2026-01-11T00:00:00Z') },
                  },
                },
              },
              "an update's returned row",
            );
          },
        );

        await t.step(
          'live: membership moves on an aggregated value; an unread column never marks',
          async () => {
            const events: Loose[] = [];
            const sub = client.user.findMany({
              where: {
                Comments: {
                  _max: {
                    createdAt: { gte: new Date('2026-01-12T00:00:00Z') },
                  },
                },
              },
              select: { id: true },
              subscribe: true,
            });
            sub.on('data', (rows: Loose) => events.push(rows));
            for (let n = 0; events.length === 0; n++) {
              assert(n < 200, 'no initial data');
              await sleep(50);
            }
            assertSame(ids(events[0].data), [1], 'initial membership');
            // A write before the walsender streams is never delivered.
            for (let n = 0;; n++) {
              const [{ n: streaming }] = await admin`
              select count(*)::int as n from pg_stat_replication
              where state = 'streaming'`;
              if (streaming > 0) break;
              assert(n < 200, 'the stream never went live');
              await sleep(50);
            }
            // User 2's latest comment moves past the bar.
            await admin`update comments set created_at = '2026-02-01T00:00:00Z'
            where id = 1`;
            for (let n = 0; events.length === 1; n++) {
              assert(n < 100, 'the aggregate move never refreshed');
              await sleep(50);
            }
            await sleep(300); // drain the throttle window
            assertSame(ids(events.at(-1).data), [1, 2], 'user 2 joined');
            // The footprint reads user_id and created_at of comments, not
            // note or content: level 2 proves those writes unchanged.
            const settled = events.length;
            const { changes, marks } = client.$metrics().live;
            await admin`update comments set note = 'x', content = 'edited'`;
            for (let n = 0; client.$metrics().live.changes === changes; n++) {
              assert(n < 100, 'the update never arrived');
              await sleep(50);
            }
            await sleep(300);
            assertSame(events.length, settled, 'no refresh');
            assertSame(client.$metrics().live.marks - marks, 0, 'never marked');
            sub.destroy();
          },
        );

        await t.step(
          'live: a projected aggregate refreshes on its column, never on an unread one',
          async () => {
            const events: Loose[] = [];
            const sub = client.user.findMany({
              where: { id: 1 },
              select: {
                id: true,
                _max: { select: { Comments: { createdAt: true } } },
              },
              subscribe: true,
            });
            sub.on('data', (rows: Loose) => events.push(rows));
            for (let n = 0; events.length === 0; n++) {
              assert(n < 200, 'no initial data');
              await sleep(50);
            }
            const [{ at }] = await admin`
            select max(created_at) as at from comments where user_id = 1`;
            assertSame(
              events[0].data,
              [{ id: 1, _max: { Comments: { createdAt: at } } }],
              'initial value',
            );
            for (let n = 0;; n++) {
              const [{ n: streaming }] = await admin`
              select count(*)::int as n from pg_stat_replication
              where state = 'streaming'`;
              if (streaming > 0) break;
              assert(n < 200, 'the stream never went live');
              await sleep(50);
            }
            await admin`update comments set created_at = '2026-03-01T00:00:00Z'
            where id = (select min(id) from comments where user_id = 1)`;
            for (let n = 0; events.length === 1; n++) {
              assert(n < 100, 'the aggregated column never refreshed');
              await sleep(50);
            }
            await sleep(300); // drain the throttle window
            assertSame(
              events.at(-1).data,
              [{
                id: 1,
                _max: {
                  Comments: { createdAt: new Date('2026-03-01T00:00:00Z') },
                },
              }],
              'the new latest comment',
            );
            const settled = events.length;
            const { changes, marks } = client.$metrics().live;
            await admin`update comments set note = 'y'`;
            for (let n = 0; client.$metrics().live.changes === changes; n++) {
              assert(n < 100, 'the update never arrived');
              await sleep(50);
            }
            await sleep(300);
            assertSame(events.length, settled, 'no refresh');
            assertSame(client.$metrics().live.marks - marks, 0, 'never marked');
            sub.destroy();
          },
        );

        await t.step(
          'a _count that counts nothing is {} everywhere, live too (B114)',
          async () => {
            await admin`insert into counters default values`;
            const counters = { include: { _count: true } };
            const embed = {
              where: { id: 1 },
              select: {
                id: true,
                Articles: {
                  where: { id: 1 },
                  select: { id: true, _count: { select: {} } },
                },
              },
            };
            const embedRows = [{ id: 1, Articles: [{ id: 1, _count: {} }] }];
            const [counter] = await client.counter.findMany(counters);
            assertSame(counter._count, {}, 'no list relation, top level');
            assertSame(
              await client.user.findMany(embed),
              embedRows,
              'select: {} in an embed',
            );
            const first = async (query: Loose) => {
              const sub = client[query.model].findMany({
                ...query.args,
                subscribe: true,
              });
              const got: Loose[] = [];
              sub.on('data', (event: Loose) => got.push(event.data));
              sub.on('error', (error: Loose) => got.push(error));
              for (let n = 0; got.length === 0; n++) {
                assert(n < 200, 'no initial data');
                await sleep(50);
              }
              sub.destroy();
              if (got[0] instanceof Error) throw got[0];
              return got[0];
            };
            const live = await first({ model: 'counter', args: counters });
            assertSame(live[0]._count, {}, 'live, top level');
            assertSame(
              await first({ model: 'user', args: embed }),
              embedRows,
              'live, in an embed',
            );
          },
        );
      } finally {
        await client.$disconnect();
        await admin.end();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
