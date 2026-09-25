// Column references in writes on Postgres (specs/column-refs.md "Writes",
// stage 4): replacements (a swap reads the pre-update row), numeric ops,
// list ops (the element casts Postgres 13's array functions need), hops
// (denormalizing, a soft-deleted parent reading as NULL, the pre-update
// foreign key under a `connect`), `updatedAt` / `version` read before cosmo
// writes them, translated props read and written in the write's lang,
// `upsert`, nested and bare belongs-to payloads, and the values left to
// Postgres (22001 without a truncating cast, 23502) — every result equal to
// the hand-written SQL.
import { test } from '../runtime.ts';
import { rmSync } from 'node:fs';
import postgres from 'postgres';
import {
  createClient,
  DataError,
  NotNullViolationError,
} from '../../src/mod.ts';
import {
  assert,
  CACHE_OPTIONS,
  generateFixtureArtifacts,
  readFixtureSql,
  readSeedSql,
  withDatabase,
} from './util.ts';
import { assertSame } from './asserts.ts';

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

/** The error `run` rejects with, or a failure when it resolves. */
async function rejection(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
}

test('column references in writes', async (t) => {
  await withDatabase(
    'refs_write',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const admin = postgres(url, { prepare: false });
      const { dir, metadata } = await generateFixtureArtifacts(url);
      const sql = postgres(url, { max: 2 });
      const client: Loose = createClient({
        cache: CACHE_OPTIONS,
        connection: sql,
        metadata,
        custom: CUSTOM,
        defaultLang: 'en',
      } as never);
      /** Rows as plain text-keyed records, for comparing with `admin`'s. */
      const plain = (rows: Loose[]) =>
        rows.map((row) => JSON.parse(JSON.stringify(row)));

      try {
        await t.step('a swap reads the row as it was', async () => {
          const before = plain(
            await admin`select id, name, nickname from users
              where nickname is not null order by id`,
          );
          assert(before.length === 1, 'the seed has one nickname');
          await client.user.updateMany({
            where: { nickname: { isNull: false } },
            data: { name: { $ref: 'nickname' }, nickname: { $ref: 'name' } },
          });
          const after = plain(
            await admin`select id, name, nickname from users
              where id = ${before[0].id}`,
          );
          assertSame(
            after,
            [{
              id: before[0].id,
              name: before[0].nickname,
              nickname: before[0].name,
            }],
            'swapped',
          );
        });

        await t.step('numeric ops take a column operand', async () => {
          const want = plain(
            await admin`select id, (amount + fee) * fee as amount,
                fee - fee as fee
              from payments order by id`,
          );
          await client.payment.updateMany({
            where: {},
            data: {
              amount: {
                increment: { $ref: 'fee' },
                multiply: { $ref: 'fee' },
              },
              fee: { decrement: { $ref: 'fee' } },
            },
          });
          const got = plain(
            await admin`select id, amount, fee from payments order by id`,
          );
          assertSame(got, want, 'folded in order, the pre-update operands');
        });

        await t.step('list ops: elements, lists, and their casts', async () => {
          // Alice: tags {a,b}, scores {1,2}, big_scores {9007199254740993},
          // tiny 3. `scores` is integer[] and `tiny` smallint, `big_scores`
          // bigint[]: Postgres 13's array functions take no mixed element
          // types, which the casts cover.
          await client.user.update({
            where: { id: 1 },
            data: {
              tags: { push: { $ref: 'name' }, remove: { $ref: 'nickname' } },
              scores: { push: { $ref: 'tiny' } },
              bigScores: { push: { $ref: 'scores' } },
            },
          });
          const [row] = plain(
            await admin`select tags, scores, big_scores from users where id = 1`,
          );
          assertSame(
            row,
            {
              tags: ['a', 'b', 'ally'],
              scores: [1, 2, 3],
              big_scores: ['9007199254740993', '1', '2'],
            },
            'pushed',
          );
          await client.user.update({
            where: { id: 1 },
            data: {
              scores: { remove: { $ref: 'tiny' } },
              tags: { set: { $ref: 'Profiles.User.tags' } },
            },
          });
          const [again] = plain(
            await admin`select tags, scores from users where id = 1`,
          );
          assertSame(
            again,
            { tags: ['a', 'b', 'ally'], scores: [1, 2] },
            'removed; set from a two-hop list',
          );
        });

        await t.step(
          'hops denormalize; a deleted parent reads as NULL',
          async () => {
            await client.comment.updateMany({
              where: {},
              data: { content: { $ref: 'User.name' } },
            });
            const got = plain(
              await admin`select c.id, c.content from comments c
              join articles a on a.id = c.article_id
              where a.deleted_at is null order by c.id`,
            );
            const want = plain(
              await admin`select c.id, u.name as content from comments c
              join articles a on a.id = c.article_id
              join users u on u.id = c.user_id
              where a.deleted_at is null order by c.id`,
            );
            assertSame(got, want, 'denormalized');
            // A comment on the soft-deleted article: the hop is missing, the
            // value NULL, and the NOT NULL column says so.
            const [{ id }] = await admin`
            insert into comments (user_id, article_id, content)
            values (1, 2, 'orphan') returning id`;
            const error = await rejection(() =>
              client.comment.update({
                where: { id },
                data: { content: { $ref: 'Article.slug' } },
              })
            );
            assert(
              error instanceof NotNullViolationError,
              `a NULL hop into NOT NULL: ${error}`,
            );
          },
        );

        await t.step(
          'a hop follows the foreign key before a connect',
          async () => {
            const [{ id }] = await admin`
            insert into comments (user_id, article_id, content)
            values (1, 1, 'moving') returning id`;
            await client.comment.update({
              where: { id },
              data: {
                Article: { connect: { where: { id: 3 } } },
                content: { $ref: 'Article.slug' },
              },
            });
            const [row] = plain(
              await admin`select article_id, content from comments
              where id = ${id}`,
            );
            assertSame(
              row,
              { article_id: 3, content: 'hello' },
              're-pointed; the content read the old parent',
            );
          },
        );

        await t.step(
          'updatedAt and version read before cosmo writes them',
          async () => {
            const [before] = await admin`
            select updated_at, version from articles where id = 1`;
            await client.article.update({
              where: { id: 1 },
              data: { createdAt: { $ref: 'updatedAt' } },
            });
            const [after] = await admin`
            select created_at, updated_at, version from articles where id = 1`;
            assertSame(
              (after.created_at as Date).toISOString(),
              (before.updated_at as Date).toISOString(),
              'createdAt took the old stamp',
            );
            assert(
              (after.updated_at as Date).getTime() >
                (before.updated_at as Date).getTime(),
              'updatedAt still advanced',
            );
            assertSame(after.version, before.version + 1, 'version counted');
          },
        );

        await t.step(
          'translated props: read and written in the lang',
          async () => {
            // Article 3 has only a bn translation; article 1 has en and bn.
            await client.article.updateMany({
              where: { id: { in: [1, 3] } },
              data: { slug: { $ref: 'title' } },
              lang: 'bn',
            });
            const slugs = plain(
              await admin`select id, slug from articles
              where id in (1, 3) order by id`,
            );
            assertSame(
              slugs,
              [{ id: 1, slug: 'Halo' }, { id: 3, slug: 'Tritiyo' }],
              "read in the write's lang",
            );
            await client.article.updateMany({
              where: { id: { in: [1, 3] } },
              data: { slug: { $ref: 'title' } },
            });
            assertSame(
              plain(
                await admin`select id, slug from articles
                where id in (1, 3) order by id`,
              ),
              [{ id: 1, slug: 'Hello' }, { id: 3, slug: 'Tritiyo' }],
              'the fallback chain: en, then the oldest',
            );
            // Written from a reference: the shadow upsert reads sel's copy of
            // the row, and a fresh en row copies the unspecified props from
            // the fallback-resolved ones.
            await client.article.update({
              where: { id: 3 },
              data: { content: { $ref: 'slug' }, title: { $ref: 'content' } },
              lang: 'en',
            });
            assertSame(
              plain(
                await admin`select lang, title, content from articles_i18n
                where article_id = 3 order by lang`,
              ),
              [
                { lang: 'bn', title: 'Tritiyo', content: 'tritiyo content' },
                { lang: 'en', title: 'tritiyo content', content: 'Tritiyo' },
              ],
              'an en row from the bn values the write resolved',
            );
          },
        );

        await t.step(
          'upsert, nested and bare belongs-to payloads',
          async () => {
            await client.comment.upsert({
              where: { id: 1 },
              update: { content: { $ref: 'User.email' } },
              create: { userId: 1, articleId: 1, content: 'never' },
            });
            await client.user.update({
              where: { id: 1 },
              data: {
                Comments: {
                  update: {
                    where: { parentId: { isNull: false } },
                    data: { content: { $ref: 'Parent.content' } },
                  },
                },
              },
            });
            await client.comment.update({
              where: { id: 3 },
              data: { User: { nickname: { $ref: 'email' } } },
            });
            const got = plain(
              await admin`select id, content from comments
              where id in (1, 2) order by id`,
            );
            assertSame(
              got,
              [
                { id: 1, content: 'bob@example.com' },
                { id: 2, content: 'bob@example.com' },
              ],
              "upsert's update branch; the nested reply copied its parent",
            );
            const [user] = await admin`select nickname from users where id = 1`;
            assertSame(user.nickname, 'alice@example.com', 'bare belongs-to');
          },
        );

        await t.step('left to Postgres: no truncating cast', async () => {
          // `country_code` is character(2): a constant is cast and would
          // truncate; a reference is assigned, and the assignment raises.
          const error = await rejection(() =>
            client.user.update({
              where: { id: 2 },
              data: { countryCode: { $ref: 'name' } },
            })
          );
          assert(
            error instanceof DataError &&
              error.code === '22001',
            `an over-long value raises 22001: ${error}`,
          );
        });
      } finally {
        await client.$disconnect();
        await sql.end();
        await admin.end();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
