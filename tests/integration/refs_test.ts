// Column references on Postgres (specs/column-refs.md, stages 1–3): each
// family's operators against a column, hops (soft-deleted, translated,
// through, self), references inside a relation filter, the scope chain
// (`$outer` / `$root` in relation filters, `_count` filters, includes),
// relation `_count` operands and `having` references —
// every result equal to the hand-written SQL it compiles for — and live
// queries: a write to a referenced column or a hop table refreshes, a write
// to another column does not, a translation outside the result moves a row
// in, a write to an `$outer` column moves rows and re-shapes includes, and
// one to a `_count` operand's column moves a row in.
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

// On top of the seed: a user whose nickname is a LIKE metacharacter, a
// comment on the soft-deleted article, one older than its article, one whose
// content is its article's English title, an article its own author edits,
// and a third payment.
const EXTRA = `
UPDATE users SET nickname = 'bob', tags = '{Bob,c}' WHERE id = 2;
INSERT INTO users (name, email, tags, settings, nickname)
  VALUES ('Dave', 'd%ve@example.com', '{}', '{}', '%');
INSERT INTO comments (user_id, article_id, content, created_at) VALUES
  (4, 2, 'on a deleted article', '2026-02-10T00:00:00Z'),
  (2, 3, 'early', '2026-01-01T00:00:00Z'),
  (1, 1, 'Hello', '2026-01-20T00:00:00Z');
INSERT INTO assignments (article_id, editor_id) VALUES (3, 1);
INSERT INTO payments
  (user_id, amount, fee, processing_time, settles_at, settles_at_tz, paid_on,
   local_ts, status)
VALUES
  (1, 100, 50, '1 hour', '23:00', '01:00+00', '2026-05-02',
   '2026-05-01 00:00', 'failed');
-- Column-level narrowing reads the old image.
ALTER TABLE comments REPLICA IDENTITY FULL;
ALTER TABLE articles REPLICA IDENTITY FULL;
`;

test('column references', async (t) => {
  await withDatabase(
    'refs',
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
      const sql = postgres(url, { max: 2, publications: 'cosmo' });
      const client: Loose = createClient({
        cache: CACHE_OPTIONS,
        connection: sql,
        metadata,
        custom: CUSTOM,
        defaultLang: 'en',
        subscribe: { throttle: 40 },
      } as never);
      const ids = (rows: Loose[]) => rows.map((row) => String(row.id)).sort();
      /** The query's ids, checked against the SQL written by hand — and
       * against the expected ids when the answer does not hang on the
       * session time zone. */
      const same = async (
        label: string,
        rows: Promise<Loose[]>,
        query: string,
        expected?: (string | number)[],
      ) => {
        const got = ids(await rows);
        const want = ids(await admin.unsafe(query));
        assertSame(got, want, `${label}: equals the hand-written SQL`);
        if (expected !== undefined) {
          assertSame(got, expected.map(String).sort(), label);
        }
      };
      const p1 = '00000000-0000-0000-0000-000000000001';

      try {
        await t.step('numeric, date, time, interval, enum, bytes', async () => {
          await same(
            'numeric against bigint',
            client.payment.findMany({
              where: { amount: { lt: { $ref: 'fee' } } },
              select: { id: true },
            }),
            'select id from payments where amount < fee',
            [p1],
          );
          const [{ id: p3 }] = await admin`
            select id from payments where status = 'failed'`;
          await same(
            'date against timestamp',
            client.payment.findMany({
              where: { paidOn: { gt: { $ref: 'localTs' } } },
              select: { id: true },
            }),
            'select id from payments where paid_on > local_ts',
            [p3],
          );
          await same(
            'time against timetz',
            client.payment.findMany({
              where: { settlesAt: { gt: { $ref: 'settlesAtTz' } } },
              select: { id: true },
            }),
            'select id from payments where settles_at > settles_at_tz',
          );
          await same(
            'interval',
            client.payment.findMany({
              where: { processingTime: { lte: { $ref: 'processingTime' } } },
              select: { id: true },
            }),
            'select id from payments where processing_time <= processing_time',
          );
          await same(
            'enum, the shorthand',
            client.payment.findMany({
              where: { status: { $ref: 'status' } },
              select: { id: true },
            }),
            'select id from payments where status = status',
          );
          await same(
            'bytes: NULL is unknown',
            client.payment.findMany({
              where: { receipt: { eq: { $ref: 'receipt' } } },
              select: { id: true },
            }),
            'select id from payments where receipt = receipt',
            [p1],
          );
          await same(
            'bytes: nullsEqual',
            client.payment.findMany({
              where: { receipt: { eq: { $ref: 'receipt', nullsEqual: true } } },
              select: { id: true },
            }),
            'select id from payments where receipt is not distinct from receipt',
          );
        });

        await t.step('in a list column; strings; length', async () => {
          const live = 'from users where deleted_at is null';
          await same(
            'in',
            client.user.findMany({
              where: { name: { in: { $ref: 'tags' } } },
              select: { id: true },
            }),
            `select id ${live} and name = any(tags)`,
            [2],
          );
          await same(
            'notIn',
            client.user.findMany({
              where: { name: { notIn: { $ref: 'tags' } } },
              select: { id: true },
            }),
            `select id ${live} and not (name = any(tags))`,
            [1, 4],
          );
          await same(
            'contains takes the column as text',
            client.user.findMany({
              where: { email: { contains: { $ref: 'nickname' } } },
              select: { id: true },
            }),
            `select id ${live} and strpos(email, nickname) > 0`,
            [2, 4],
          );
          await same(
            'like takes it as a pattern',
            client.user.findMany({
              where: { email: { like: { $ref: 'nickname' } } },
              select: { id: true },
            }),
            `select id ${live} and email like nickname`,
            [4],
          );
          await same(
            'startsWith',
            client.user.findMany({
              where: { email: { startsWith: { $ref: 'nickname' } } },
              select: { id: true },
            }),
            `select id ${live} and starts_with(email, nickname)`,
            [2],
          );
          await same(
            'endsWith',
            client.user.findMany({
              where: { email: { endsWith: { $ref: 'nickname' } } },
              select: { id: true },
            }),
            `select id ${live} and right(email, char_length(nickname)) = nickname`,
            [],
          );
          await same(
            'length against a HasOne hop',
            client.user.findMany({
              where: { name: { length: { lt: { $ref: 'Profiles.age' } } } },
              select: { id: true },
            }),
            `select u.id from users u where u.deleted_at is null and
               char_length(u.name) < (select p.age from profiles p where p.id = u.id)`,
            [1],
          );
        });

        await t.step('hops', async () => {
          const article = `(select a.created_at from articles a
            where a.id = c.article_id and a.deleted_at is null)`;
          await same(
            'a soft-deleted target is missing',
            client.comment.findMany({
              where: { createdAt: { gt: { $ref: 'Article.createdAt' } } },
              select: { id: true },
            }),
            `select c.id from comments c where c.created_at > ${article}`,
            [1, 2, 3, 6],
          );
          await same(
            'a missing row is in neither P nor NOT P',
            client.comment.findMany({
              where: {
                NOT: { createdAt: { gt: { $ref: 'Article.createdAt' } } },
              },
              select: { id: true },
            }),
            `select c.id from comments c where not (c.created_at > ${article})`,
            [5],
          );
          await same(
            'two hops',
            client.comment.findMany({
              where: { createdAt: { gt: { $ref: 'Article.User.createdAt' } } },
              select: { id: true },
            }),
            `select c.id from comments c where c.created_at >
               (select u.created_at from articles a join users u on u.id = a.user_id
                 where a.id = c.article_id and a.deleted_at is null
                   and u.deleted_at is null)`,
            [1, 2, 3, 6],
          );
          await same(
            'a self-relation',
            client.comment.findMany({
              where: { userId: { neq: { $ref: 'Parent.userId' } } },
              select: { id: true },
            }),
            `select c.id from comments c where c.user_id <>
               (select p.user_id from comments p where p.id = c.parent_id)`,
            [2],
          );
          await same(
            'HasOneThrough',
            client.article.findMany({
              where: { userId: { eq: { $ref: 'UsersViaAssignments.id' } } },
              select: { id: true },
            }),
            `select a.id from articles a where a.deleted_at is null and a.user_id =
               (select u.id from assignments s join users u on u.id = s.editor_id
                 where s.article_id = a.id and u.deleted_at is null)`,
            [3],
          );
          await same(
            'inside some, $ref is the related row',
            client.user.findMany({
              where: {
                Comments: {
                  some: { createdAt: { lt: { $ref: 'Article.createdAt' } } },
                },
              },
              select: { id: true },
            }),
            `select u.id from users u where u.deleted_at is null and exists
               (select 1 from comments c where c.user_id = u.id
                  and c.created_at < ${article})`,
            [2],
          );
        });

        await t.step('the scope chain: $outer and $root', async () => {
          await same(
            "some: a comment by the article's own author",
            client.article.findMany({
              where: {
                Comments: { some: { userId: { eq: { $outer: 'userId' } } } },
              },
              select: { id: true },
            }),
            `select a.id from articles a where a.deleted_at is null and exists
               (select 1 from comments c where c.article_id = a.id
                  and c.user_id = a.user_id)`,
            [1, 3],
          );
          await same(
            'none: no comment older than its article',
            client.article.findMany({
              where: {
                Comments: {
                  none: { createdAt: { lt: { $outer: 'createdAt' } } },
                },
              },
              select: { id: true },
            }),
            `select a.id from articles a where a.deleted_at is null and not exists
               (select 1 from comments c where c.article_id = a.id
                  and c.created_at < a.created_at)`,
            [1],
          );
          await same(
            'a to-one filter: the outer row is the comment',
            client.comment.findMany({
              where: { Article: { userId: { eq: { $outer: 'userId' } } } },
              select: { id: true },
            }),
            `select c.id from comments c where exists
               (select 1 from articles a where a.id = c.article_id
                  and a.deleted_at is null and a.user_id = c.user_id)`,
            [2, 3, 6],
          );
          await same(
            '$root two levels down is still the user',
            client.user.findMany({
              where: {
                Comments: {
                  some: { Article: { userId: { eq: { $root: 'id' } } } },
                },
              },
              select: { id: true },
            }),
            `select u.id from users u where u.deleted_at is null and exists
               (select 1 from comments c where c.user_id = u.id and exists
                 (select 1 from articles a where a.id = c.article_id
                    and a.deleted_at is null and a.user_id = u.id))`,
            [1],
          );
          await same(
            "_count's where: the owner row",
            client.article.findMany({
              where: {
                Comments: {
                  _count: {
                    where: { userId: { eq: { $outer: 'userId' } } },
                    gte: 2,
                  },
                },
              },
              select: { id: true },
            }),
            `select a.id from articles a where a.deleted_at is null and
               (select count(*) from comments c where c.article_id = a.id
                  and c.user_id = a.user_id) >= 2`,
            [1],
          );
          await same(
            "a translated $outer reads the article's lateral",
            client.article.findMany({
              where: {
                Comments: { some: { content: { eq: { $outer: 'title' } } } },
              },
              select: { id: true },
            }),
            `select a.id from articles a where a.deleted_at is null and exists
               (select 1 from comments c where c.article_id = a.id
                  and c.content = coalesce(
                    (select i.title from articles_i18n i
                      where i.article_id = a.id and i.lang = 'en'),
                    (select i.title from articles_i18n i
                      where i.article_id = a.id order by i.lang limit 1)))`,
            [1],
          );
          // An include's and a _count select's where: the parent is $outer.
          const rows = await client.article.findMany({
            select: {
              id: true,
              Comments: {
                select: { id: true },
                where: { userId: { eq: { $outer: 'userId' } } },
                orderBy: { id: 'asc' },
              },
              _count: {
                select: {
                  Comments: { where: { userId: { eq: { $outer: 'userId' } } } },
                },
              },
            },
            orderBy: { id: 'asc' },
          });
          const want = await admin`
            select a.id,
              coalesce(array_agg(c.id order by c.id)
                filter (where c.id is not null), '{}') as comments
            from articles a left join comments c
              on c.article_id = a.id and c.user_id = a.user_id
            where a.deleted_at is null group by a.id order by a.id`;
          assertSame(
            rows.map((row: Loose) => ({
              id: String(row.id),
              comments: row.Comments.map((c: Loose) => String(c.id)),
              count: row._count.Comments,
            })),
            want.map((row: Loose) => ({
              id: String(row.id),
              comments: row.comments.map(String),
              count: row.comments.length,
            })),
            'include and _count select',
          );
          assertSame(
            rows.map((row: Loose) => row._count.Comments),
            [2, 1],
            'the counts',
          );
          // A bulk mutation's relation filter correlates to the written row,
          // its translated title included (tags are rewritten as they are).
          const updated = await client.article.updateMany({
            where: {
              Comments: { some: { content: { eq: { $outer: 'title' } } } },
            },
            data: { tags: ['t1'] },
          });
          assertSame(updated, 1, 'updateMany through $outer');
        });

        await t.step('counts and groups', async () => {
          await same(
            "a _count against the owner's own column",
            client.article.findMany({
              where: { Comments: { _count: { lt: { $ref: 'id' } } } },
              select: { id: true },
            }),
            `select a.id from articles a where a.deleted_at is null and
               (select count(*) from comments c where c.article_id = a.id) < a.id`,
            [3],
          );
          await same(
            'the shorthand, against a nullable column',
            client.user.findMany({
              where: { Comments: { _count: { $ref: 'tiny' } } },
              select: { id: true },
            }),
            `select u.id from users u where u.deleted_at is null and
               (select count(*) from comments c where c.user_id = u.id) = u.tiny`,
            [1],
          );
          await same(
            "an inner where's $outer beside the operand",
            client.article.findMany({
              where: {
                Comments: {
                  _count: {
                    where: { userId: { neq: { $outer: 'userId' } } },
                    lt: { $ref: 'id' },
                  },
                },
              },
              select: { id: true },
            }),
            `select a.id from articles a where a.deleted_at is null and
               (select count(*) from comments c where c.article_id = a.id
                  and c.user_id <> a.user_id) < a.id`,
            [3],
          );
          const keys = (rows: Loose[], key: string) =>
            rows.map((row) => String(row[key])).sort();
          const grouped = async (
            label: string,
            rows: Promise<Loose[]>,
            key: string,
            query: string,
            expected?: (string | number)[],
          ) => {
            const got = keys(await rows, key);
            assertSame(
              got,
              keys(await admin.unsafe(query), 'k'),
              `${label}: equals the hand-written SQL`,
            );
            if (expected !== undefined) {
              assertSame(got, expected.map(String).sort(), label);
            }
          };
          await grouped(
            'two aggregates',
            client.comment.groupBy({
              by: ['articleId'],
              having: {
                _max: { createdAt: { gt: { $ref: '_min.createdAt' } } },
              },
            }),
            'articleId',
            `select article_id as k from comments group by article_id
               having max(created_at) > min(created_at)`,
            [1, 3],
          );
          await grouped(
            'a grouped column against a count',
            client.comment.groupBy({
              by: ['userId'],
              having: { userId: { lt: { $ref: '_count._all' } } },
            }),
            'userId',
            `select user_id as k from comments group by user_id
               having user_id < count(*)`,
            [1],
          );
          await grouped(
            'a decimal sum against a bigint sum',
            client.payment.groupBy({
              by: ['status'],
              having: { _sum: { amount: { gt: { $ref: '_sum.fee' } } } },
            }),
            'status',
            `select status as k from payments group by status
               having sum(amount) > sum(fee)`,
          );
        });

        await t.step(
          'a translated target reads in the query lang',
          async () => {
            const title = (lang: string) =>
              `(select coalesce(
              (select i.title from articles_i18n i
                where i.article_id = a.id and i.lang = '${lang}'),
              (select i.title from articles_i18n i
                where i.article_id = a.id and i.lang = 'en'),
              (select i.title from articles_i18n i
                where i.article_id = a.id order by i.lang limit 1))
            from articles a where a.id = c.article_id and a.deleted_at is null)`;
            await same(
              'en',
              client.comment.findMany({
                where: { content: { eq: { $ref: 'Article.title' } } },
                select: { id: true },
              }),
              `select c.id from comments c where c.content = ${title('en')}`,
              [6],
            );
            await same(
              'bn',
              client.comment.findMany({
                where: { content: { eq: { $ref: 'Article.title' } } },
                select: { id: true },
                lang: 'bn',
              }),
              `select c.id from comments c where c.content = ${title('bn')}`,
              [],
            );
          },
        );

        await t.step(
          'live: referenced columns and hop tables refresh, others do not',
          async () => {
            const events: Loose[] = [];
            const sub = client.comment.findMany({
              where: { createdAt: { gt: { $ref: 'Article.createdAt' } } },
              orderBy: { id: 'asc' },
              select: { id: true },
              subscribe: true,
            });
            sub.on('data', (rows: Loose) => events.push(rows));
            for (let n = 0; events.length === 0; n++) {
              assert(n < 200, 'no initial data');
              await sleep(50);
            }
            assertSame(ids(events[0].data), ['1', '2', '3', '6'], 'initial');
            // The hop table: article 3 moves past its comment, which leaves.
            // The write repeats, a second later each time, until the
            // replication stream is consuming.
            for (let n = 0; events.length === 1; n++) {
              await admin`update articles
                set created_at = '2026-01-13T00:00:00Z'::timestamptz
                  + ${n} * interval '1 second'
                where id = 3`;
              await sleep(250);
              assert(n < 40, 'the stream never went live');
            }
            await sleep(300);
            assertSame(ids(events.at(-1).data), ['1', '2', '6'], 'hop write');
            // The referenced column on the queried table brings it back.
            const before = events.length;
            await admin`update comments set created_at = '2026-02-01T00:00:00Z'
              where id = 3`;
            for (let n = 0; events.length === before; n++) {
              assert(n < 100, 'no refresh on the referenced column');
              await sleep(50);
            }
            await sleep(300);
            assertSame(
              ids(events.at(-1).data),
              ['1', '2', '3', '6'],
              'root write',
            );
            // Columns neither the predicate nor the projection reads.
            const settled = events.length;
            const marks = client.$metrics().live.marks;
            await admin`update comments set content = content || '!'
              where id = 1`;
            await admin`update articles set tags = '{moved}' where id = 1`;
            await sleep(1500);
            assertSame(events.length, settled, 'no refresh');
            assertSame(
              client.$metrics().live.marks - marks,
              0,
              'the subscription is never even marked',
            );
            sub.destroy();
          },
        );

        await t.step(
          'live: a translation outside the result moves a row in',
          async () => {
            // A level whose where references a translated prop reads its
            // shadow table beyond the result's keys: narrowing the shadow to
            // them would drop exactly this write.
            await admin`update articles_i18n set title = 'hello'
              where article_id = 1 and lang = 'en'`;
            const events: Loose[] = [];
            const sub = client.article.findMany({
              where: { slug: { eq: { $ref: 'title' } } },
              orderBy: { id: 'asc' },
              select: { id: true, title: true },
              subscribe: true,
            });
            sub.on('data', (rows: Loose) => events.push(rows));
            for (let n = 0; events.length === 0; n++) {
              assert(n < 200, 'no initial data');
              await sleep(50);
            }
            assertSame(ids(events[0].data), ['1'], 'initial');
            // The stream is live (the step before went through it).
            await admin`insert into articles_i18n
              (article_id, lang, title, meta, content)
              values (3, 'en', 'third', '{"description":"","keywords":[]}', '')`;
            for (let n = 0; events.length === 1; n++) {
              assert(n < 100, 'the translation never moved the row in');
              await sleep(50);
            }
            assertSame(ids(events.at(-1).data), ['1', '3'], 'moved in');
            sub.destroy();
          },
        );
        await t.step(
          'live: a write to an $outer column moves rows and re-shapes includes',
          async () => {
            const filtered: Loose[] = [];
            const included: Loose[] = [];
            const byAuthor = { userId: { eq: { $outer: 'userId' } } };
            const where = client.article.findMany({
              where: { Comments: { some: byAuthor } },
              orderBy: { id: 'asc' },
              select: { id: true },
              subscribe: true,
            });
            const embed = client.article.findMany({
              orderBy: { id: 'asc' },
              select: {
                id: true,
                Comments: {
                  select: { id: true },
                  where: byAuthor,
                  orderBy: { id: 'asc' },
                },
              },
              subscribe: true,
            });
            where.on('data', (rows: Loose) => filtered.push(rows));
            embed.on('data', (rows: Loose) => included.push(rows));
            for (
              let n = 0;
              filtered.length === 0 || included.length === 0;
              n++
            ) {
              assert(n < 200, 'no initial data');
              await sleep(50);
            }
            const shape = (rows: Loose[]) =>
              rows.map((row) =>
                `${row.id}:${row.Comments.map((c: Loose) => c.id).join(',')}`
              );
            assertSame(ids(filtered[0].data), ['1', '3'], 'initial filter');
            assertSame(shape(included[0].data), ['1:2,6', '3:3'], 'initial');
            // Article 1 changes hands: no comment is its new author's.
            await admin`update articles set user_id = 3 where id = 1`;
            for (
              let n = 0;
              filtered.length === 1 || included.length === 1;
              n++
            ) {
              assert(n < 100, 'the outer column never refreshed');
              await sleep(50);
            }
            await sleep(300);
            assertSame(ids(filtered.at(-1).data), ['3'], 'moved out');
            assertSame(shape(included.at(-1).data), ['1:', '3:3'], 'reshaped');
            where.destroy();
            embed.destroy();
          },
        );
        await t.step(
          "live: a write to a _count operand's column moves a row in",
          async () => {
            const events: Loose[] = [];
            const sub = client.user.findMany({
              where: { Comments: { _count: { $ref: 'tiny' } } },
              orderBy: { id: 'asc' },
              select: { id: true },
              subscribe: true,
            });
            sub.on('data', (rows: Loose) => events.push(rows));
            for (let n = 0; events.length === 0; n++) {
              assert(n < 200, 'no initial data');
              await sleep(50);
            }
            assertSame(ids(events[0].data), ['1'], 'initial');
            // Bob has two comments.
            await admin`update users set tiny = 2 where id = 2`;
            for (let n = 0; events.length === 1; n++) {
              assert(n < 100, 'the operand column never refreshed');
              await sleep(50);
            }
            assertSame(ids(events.at(-1).data), ['1', '2'], 'moved in');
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
