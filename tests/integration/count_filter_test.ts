// Filtering by a relation's count (specs/aggregates.md, backlog B38):
// `where: { Comments: { _count: … } }` against the seeded fixture — the
// plain-number and operator forms, the inner where, the soft-delete flags
// of the counted relation — and a live query whose membership moves when the
// counted table changes.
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

test('relation _count in where', async (t) => {
  await withDatabase(
    'count_filter',
    `${readFixtureSql()}\n${readSeedSql()}`,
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
      const sql = postgres(url, { max: 2, publications: 'cosmo' });
      const client: Loose = createClient({
        cache: CACHE_OPTIONS,
        connection: sql,
        metadata,
        custom: CUSTOM,
        defaultLang: 'en',
        subscribe: { throttle: 40 },
      } as never);
      const ids = (rows: Loose[]) => rows.map((row) => row.id).sort();

      try {
        // Seed: article 1 has comments 1 and 2 (2 is a reply), article 3 has
        // comment 3, article 2 is soft-deleted and belongs to user 2.
        await t.step('the operator and plain-number forms', async () => {
          assertSame(
            ids(
              await client.article.findMany({
                where: { Comments: { _count: { gte: 2 } } },
                select: { id: true },
              }),
            ),
            [1],
            'gte 2',
          );
          assertSame(
            ids(
              await client.article.findMany({
                where: { Comments: { _count: 1 } },
                select: { id: true },
              }),
            ),
            [3],
            'exactly one',
          );
          assertSame(
            ids(
              await client.article.findMany({
                where: { Comments: { _count: { lt: 1 } } },
                select: { id: true },
              }),
            ),
            [],
            'no live article without comments',
          );
          assertSame(
            ids(
              await client.article.findMany({
                where: { Comments: { _count: 0 } },
                withDeleted: true,
                select: { id: true },
              }),
            ),
            [2],
            'the soft-deleted one has none',
          );
        });

        await t.step('the inner where counts matching rows only', async () => {
          assertSame(
            ids(
              await client.article.findMany({
                where: {
                  Comments: {
                    _count: { gte: 1, where: { parentId: { isNull: false } } },
                  },
                },
                select: { id: true },
              }),
            ),
            [1],
            'articles with at least one reply',
          );
          assertSame(
            ids(
              await client.user.findMany({
                where: {
                  Articles: { _count: { gte: 1 } },
                  Comments: { _count: { lte: 5 } },
                },
                select: { id: true },
              }),
            ),
            [1],
            'two relation counts in one where',
          );
        });

        await t.step(
          'the counted relation keeps its soft-delete visibility',
          async () => {
            assertSame(
              ids(
                await client.user.findMany({
                  where: { Articles: { _count: { gte: 1 } } },
                  select: { id: true },
                }),
              ),
              [1],
              'user 2 owns only a deleted article',
            );
            assertSame(
              ids(
                await client.user.findMany({
                  where: {
                    Articles: { _count: { gte: 1, withDeleted: true } },
                  },
                  select: { id: true },
                }),
              ),
              [1, 2],
              'withDeleted counts it',
            );
            assertSame(
              ids(
                await client.user.findMany({
                  where: { Articles: { _count: { eq: 1, onlyDeleted: true } } },
                  select: { id: true },
                }),
              ),
              [2],
              'onlyDeleted counts nothing else',
            );
          },
        );

        await t.step('it composes with some / none and counts', async () => {
          assertSame(
            ids(
              await client.article.findMany({
                where: {
                  Comments: {
                    _count: { gte: 1 },
                    none: { content: { contains: 'reply' } },
                  },
                },
                select: { id: true },
              }),
            ),
            [3],
            'has comments, none a reply',
          );
          assertSame(
            await client.article.count({
              where: { Comments: { _count: { gte: 1 } } },
            }),
            2,
            'count over a count filter',
          );
        });

        await t.step(
          'the inner where reaches translated columns in the query lang',
          async () => {
            // Article 1 is 'Hello' in en and 'Halo' in bn; the count
            // subquery joins the shadow table the way a read does, in the
            // query's language.
            assertSame(
              ids(
                await client.user.findMany({
                  where: {
                    Articles: {
                      _count: {
                        gte: 1,
                        where: { title: { contains: 'Hello' } },
                      },
                    },
                  },
                  select: { id: true },
                }),
              ),
              [1],
              'default language',
            );
            assertSame(
              ids(
                await client.user.findMany({
                  where: {
                    Articles: {
                      _count: {
                        gte: 1,
                        where: { title: { contains: 'Halo' } },
                      },
                    },
                  },
                  select: { id: true },
                  lang: 'bn',
                }),
              ),
              [1],
              'bn',
            );
            assertSame(
              ids(
                await client.user.findMany({
                  where: {
                    Articles: {
                      _count: {
                        gte: 1,
                        where: { title: { contains: 'Halo' } },
                      },
                    },
                  },
                  select: { id: true },
                }),
              ),
              [],
              'the bn title is not visible in en',
            );
          },
        );

        await t.step(
          'live: a change on the counted table moves membership',
          async () => {
            const events: Loose[] = [];
            const sub = client.article.findMany({
              where: { Comments: { _count: { gte: 2 } } },
              orderBy: { id: 'asc' },
              select: { id: true },
              subscribe: true,
            });
            sub.on('data', (rows: Loose) => events.push(rows));
            for (let n = 0; events.length === 0; n++) {
              assert(n < 200, 'no initial data');
              await sleep(50);
            }
            assertSame(ids(events[0].data), [1], 'initial membership');
            // Comments on article 3 push it past the bar; the write repeats
            // until the replication stream is consuming (the transport comes
            // up after the first answer).
            for (let n = 0; events.length === 1; n++) {
              await admin`insert into comments (user_id, article_id, content)
                        values (1, 3, 'live ' || ${n})`;
              await sleep(250);
              assert(n < 40, 'the stream never went live');
            }
            await sleep(300); // drain the throttle window
            assertSame(
              ids(events.at(-1).data),
              [1, 3],
              'article 3 joined once it had two comments',
            );
            const settled = events.length;
            await admin`delete from comments where article_id = 3`;
            for (let n = 0; events.length === settled; n++) {
              await sleep(100);
              assert(n < 80, 'no refresh after the delete');
            }
            await sleep(300);
            assertSame(
              ids(events.at(-1).data),
              [1],
              'and left once its comments were gone',
            );
            sub.destroy();
          },
        );
      } finally {
        await client.$disconnect();
        await sql.end();
        await admin.end();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
