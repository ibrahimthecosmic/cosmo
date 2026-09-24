// Raw SQL e2e (specs/raw-sql.md): `$sql` predicates and order expressions
// inside typed queries (with translated columns, relation filters, bulk
// mutations, live queries and the cache bypass), and `$raw` typed reads over
// a hand-written SELECT (includes, ordering, pagination, views, transactions,
// toSQL, no soft-delete filter).
import { test } from '../runtime.ts';
import { rmSync } from 'node:fs';
import postgres from 'postgres';
import { createClient } from '../../src/mod.ts';
import { cacheOf } from '../../src/client/cache.ts';
import {
  assert,
  CACHE_OPTIONS,
  generateFixtureArtifacts,
  readFixtureSql,
  readSeedSql,
  withDatabase,
} from './util.ts';

// deno-lint-ignore no-explicit-any
type Loose = any;

const show = (value: unknown) =>
  JSON.stringify(
    value,
    (_key, entry) => typeof entry === 'bigint' ? `${entry}n` : entry,
  );

function same(actual: unknown, expected: unknown, label: string): void {
  const a = show(actual);
  const b = show(expected);
  assert(a === b, `${label}:\n  actual:   ${a}\n  expected: ${b}`);
}

const point = (lon: number, lat: number) => ({
  type: 'Point',
  coordinates: [lon, lat],
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('raw SQL: $sql fragments and $raw sources', async (t) => {
  await withDatabase(
    'raw',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const { dir, metadata } = await generateFixtureArtifacts(url);
      const custom = {
        user: {
          resolvers: {
            totalFBFriends: { resolve: (rows: Loose[]) => rows.map(() => 0) },
            mutualFriends: { resolve: (rows: Loose[]) => rows.map(() => 0) },
          },
        },
        place: {
          expressions: {
            // A subquery correlated to its own row through `col` (B93):
            // bookings share `user_id` with places, so the unqualified
            // spelling would compare bookings.user_id with itself.
            distance: {
              sql: (sql_: Loose, _args: unknown, col: Loose) =>
                sql_`(select count(*)::int from bookings
                      where user_id = ${col('userId')})`,
              reads: ['booking'],
            },
            // Reads another table, and says so (B90): the live step below
            // pins that a comment write refreshes a query selecting it.
            nameLength: {
              sql: (sql_: Loose) => sql_`(select count(*)::int from comments)`,
              reads: ['comment'],
            },
          },
        },
      };
      const sql = postgres(url, { max: 2, publications: 'nowhere' });
      const client = createClient({
        cache: CACHE_OPTIONS,
        connection: sql,
        metadata,
        custom: custom as never,
        scalars: {
          ltree: {
            parse: (t: string) => t.split('.'),
            serialize: (v: string[]) => v.join('.'),
          },
        },
        defaultLang: 'en',
        subscribe: { throttle: 30, emitUnchanged: true },
      } as never) as Loose;

      try {
        await t.step('$sql predicates compose with typed ones', async () => {
          const typed = await client.user.findMany({
            where: {
              email: { endsWith: '@example.com' },
              name: { startsWith: 'A' },
            },
            select: { id: true },
            orderBy: { id: 'asc' },
          });
          const raw = await client.user.findMany({
            where: {
              name: { startsWith: 'A' },
              $sql: (col: Loose, s: Loose) =>
                s`${col('email')} like ${'%@example.com'}`,
            },
            select: { id: true },
            orderBy: { id: 'asc' },
          });
          same(raw, typed, 'same rows as the typed spelling');
          assert(raw.length > 0, 'the predicate matched something');
          // Several builders AND; inside OR blocks too.
          const both = await client.user.findMany({
            where: {
              OR: [
                {
                  $sql: (col: Loose, s: Loose) =>
                    s`${col('name')} = ${'Alice'}`,
                },
                {
                  $sql: [
                    (col: Loose, s: Loose) => s`${col('name')} = ${'Bob'}`,
                  ],
                },
              ],
            },
            select: { name: true },
            orderBy: { name: 'asc' },
          });
          same(both.map((u: Loose) => u.name), ['Alice', 'Bob'], 'OR of raws');
        });

        await t.step(
          'col() routes translated columns; relation filters scope',
          async () => {
            const typed = await client.article.findMany({
              lang: 'en',
              where: { title: { contains: 'Hello' } },
              select: { id: true, title: true },
              orderBy: { id: 'asc' },
            });
            const raw = await client.article.findMany({
              lang: 'en',
              where: {
                $sql: (col: Loose, s: Loose) =>
                  s`${col('title')} like ${'%Hello%'}`,
              },
              select: { id: true, title: true },
              orderBy: { id: 'asc' },
            });
            same(raw, typed, 'translated column through the lateral');
            assert(raw.length > 0, 'a Hello article exists');
            // Inside a relation filter the refs are the target's.
            const authors = await client.user.findMany({
              where: {
                Articles: {
                  some: {
                    $sql: (col: Loose, s: Loose) =>
                      s`${col('id')} = ${raw[0].id}`,
                  },
                },
              },
              select: { id: true },
            });
            const owner = await client.article.findOne({
              where: { id: raw[0].id },
              select: { userId: true },
            });
            same(
              authors.map((u: Loose) => u.id),
              [owner.userId],
              'scoped to articles',
            );
          },
        );

        await t.step(
          '$sql order expressions, with a typed tie-breaker',
          async () => {
            const rows = await client.user.findMany({
              select: { id: true, name: true },
              orderBy: {
                $sql: {
                  expr: (col: Loose, s: Loose) =>
                    s`char_length(${col('name')})`,
                  dir: 'desc',
                },
                id: 'asc',
              },
            });
            const expected = [...rows].sort((a: Loose, b: Loose) =>
              b.name.length - a.name.length || a.id - b.id
            );
            same(rows, expected, 'ordered by expression then id');
          },
        );

        await t.step(
          'bulk mutations take $sql; the cache is bypassed',
          async () => {
            const before = client.$metrics().cache?.bypasses ?? 0;
            const [{ id }] =
              await sql`insert into users (name, email, tags, settings)
            values ('Raw', 'raw@raw.test', '{}', '{}') returning id`;
            const count = await client.user.updateMany({
              where: {
                $sql: (col: Loose, s: Loose) => s`${col('id')} = ${id}`,
              },
              data: { name: 'Raw2' },
            });
            same(count, 1, 'one row updated');
            const [{ name }] =
              await sql`select name from users where id = ${id}`;
            same(name, 'Raw2', 'update applied');
            const removed = await client.user.deleteMany({
              where: {
                $sql: (col: Loose, s: Loose) =>
                  s`${col('email')} = ${'raw@raw.test'}`,
              },
              force: true,
            });
            same(removed, 1, 'one row deleted');
            const after = client.$metrics().cache?.bypasses ?? 0;
            assert(
              after >= before + 2,
              `bypasses counted (${before} → ${after})`,
            );
          },
        );

        await t.step(
          '$raw: typed rows over a hand-written SELECT',
          async () => {
            const typed = await client.user.findMany({
              include: { Articles: { orderBy: { id: 'asc' } } },
              orderBy: { id: 'asc' },
            });
            const raw = await client.user.$raw(
              (s: Loose) => s`select * from users where deleted_at is null`,
              {
                include: { Articles: { orderBy: { id: 'asc' } } },
                orderBy: { id: 'asc' },
              },
            );
            same(raw, typed, 'same decoded rows, includes read their tables');
            // The source is the row set: no soft-delete filter on it.
            const all = await client.user.$raw((s: Loose) =>
              s`select * from users`
            );
            const withDeleted = await client.user.count({ withDeleted: true });
            same(all.length, withDeleted, 'soft-deleted rows come through');
            assert(
              all.length > typed.length,
              'the fixture has a soft-deleted user',
            );
            // where / $sql / select / pagination compose on top.
            const page = await client.user.$raw(
              (s: Loose) => s`select * from users`,
              {
                select: { id: true, email: true },
                where: {
                  $sql: (col: Loose, s: Loose) =>
                    s`${col('email')} like ${'%@example.com'}`,
                },
                orderBy: {
                  $sql: {
                    expr: (col: Loose, s: Loose) => s`${col('id')}`,
                    dir: 'desc',
                  },
                },
                pageSize: 2,
                page: 1,
              },
            );
            same(page.length, 2, 'page size honoured');
            assert(page[0].id > page[1].id, 'raw order applied');
            assert(
              Object.keys(page[0]).sort().join() === 'email,id',
              'select narrows the projection',
            );
            // Translated models: lang applies to the projection.
            const articles = await client.article.$raw(
              (s: Loose) => s`select * from articles where deleted_at is null`,
              {
                lang: 'en',
                select: { id: true, title: true },
                orderBy: { id: 'asc' },
              },
            );
            const typedArticles = await client.article.findMany({
              lang: 'en',
              select: { id: true, title: true },
              orderBy: { id: 'asc' },
            });
            same(articles, typedArticles, 'i18n lateral joins on the source');
            // Views carry $raw too.
            const stats = await client.articleStats.$raw(
              (s: Loose) => s`select * from article_stats`,
            );
            const typedStats = await client.articleStats.findMany();
            same(stats.length, typedStats.length, 'view source');
          },
        );

        await t.step(
          '$raw is lazy, describable and transaction-adoptable',
          async () => {
            const query = client.user.$raw(
              (s: Loose) => s`select * from users where id = ${1}`,
              { select: { id: true } },
            );
            const described = query.toSQL();
            assert(
              described.text.includes(
                'from (select * from users where id = $1) as "t0"',
              ),
              `toSQL: ${described.text}`,
            );
            same(described.params, [1], 'toSQL params');
            const [rows, total] = await client.$transaction([
              client.user.$raw(
                (s: Loose) => s`select * from users where id = ${1}`,
                {
                  select: { id: true },
                },
              ),
              client.user.count(),
            ]);
            same(rows, [{ id: 1 }], 'adopted by the batch transaction');
            assert(typeof total === 'number', 'batch tuple intact');
          },
        );

        await t.step(
          'live: a $sql subscription refreshes on a write',
          async () => {
            const sub = client.user.findMany({
              where: {
                $sql: (col: Loose, s: Loose) =>
                  s`${col('email')} like ${'%@live.raw'}`,
              },
              select: { email: true },
              orderBy: { id: 'asc' },
              subscribe: true,
            });
            const waiters: ((data: Loose) => void)[] = [];
            sub.on('data', (data: Loose) => {
              for (const waiter of waiters.splice(0)) waiter(data);
            });
            sub.on('error', () => {}); // the publication does not exist: marks only
            const next = () =>
              new Promise<Loose>((resolve, reject) => {
                const timer = setTimeout(
                  () => reject(new Error('no data')),
                  6000,
                );
                waiters.push((data) => {
                  clearTimeout(timer);
                  resolve(data);
                });
              });
            const initial = await next();
            same(initial.data, [], 'nobody yet');
            const pending = next();
            await client.user.create({
              data: {
                name: 'Live',
                email: 'live@live.raw',
                tags: [],
                settings: {},
              },
            });
            const refreshed = await pending;
            same(
              refreshed.data,
              [{ email: 'live@live.raw' }],
              'self-write refresh',
            );
            sub.destroy();
            await sleep(50);
          },
        );

        /** A subscription's `data` events as awaitable promises. */
        const watch = (sub: Loose) => {
          const waiters: ((data: Loose) => void)[] = [];
          sub.on('data', (data: Loose) => {
            for (const waiter of waiters.splice(0)) waiter(data);
          });
          sub.on('error', () => {}); // no publication here: self-write marks only
          return () =>
            new Promise<Loose>((resolve, reject) => {
              const timer = setTimeout(
                () => reject(new Error('no data')),
                6000,
              );
              waiters.push((data) => {
                clearTimeout(timer);
                resolve(data);
              });
            });
        };

        await t.step(
          'a CustomSql expression names its own row through col()',
          async () => {
            const from = { type: 'Point', coordinates: [0, 0] };
            const rows = await client.place.findMany({
              select: { name: true, distance: { args: { from } } },
              where: { distance: { args: { from }, lt: 5 } },
              orderBy: { distance: { args: { from }, dir: 'desc' } },
            });
            // Berlin's owner has both bookings; Paris has no owner. Read
            // unqualified, both rows would count every owned booking.
            same(
              rows,
              [{ name: 'Berlin', distance: 2 }, { name: 'Paris', distance: 0 }],
              'projection, predicate and order each correlate to the row',
            );
          },
        );

        // B90: a fragment that reads another table names it, and a write
        // there reaches the subscription — here as this client's own
        // self-write mark, which routes through the same registrations the
        // replication stream's marks do.
        await t.step(
          'live: a $sql predicate that names its reads refreshes on their writes',
          async () => {
            const sub = client.user.findMany({
              where: {
                $sql: {
                  expr: (col: Loose, s: Loose) =>
                    s`exists (select 1 from comments c
                              where c.user_id = ${col('id')}
                                and c.content = ${'b90 marker'})`,
                  reads: ['comment'],
                },
              },
              select: { id: true },
              orderBy: { id: 'asc' },
              subscribe: true,
            });
            const next = watch(sub);
            const initial = await next();
            same(initial.data, [], 'nobody has commented the marker yet');
            const pending = next();
            await client.comment.create({
              data: { userId: 2, articleId: 1, content: 'b90 marker' },
            });
            same(
              (await pending).data,
              [{ id: 2 }],
              'the comment write marked it',
            );
            sub.destroy();
            await sleep(50);
          },
        );

        await t.step(
          'live: a CustomSql column that names its reads refreshes on their writes',
          async () => {
            const sub = client.place.findMany({
              where: { id: 1 },
              select: { id: true, nameLength: true },
              subscribe: true,
            });
            const next = watch(sub);
            const before = (await next()).data[0].nameLength as number;
            const pending = next();
            await client.comment.create({
              data: { userId: 1, articleId: 1, content: 'b90 count' },
            });
            same(
              (await pending).data,
              [{ id: 1, nameLength: before + 1 }],
              'the expression re-ran over the new comment',
            );
            sub.destroy();
            await sleep(50);
          },
        );

        // B96: a pure expression's args are bound parameters, so a query over
        // it is kept by the statement cache and re-bound per call — here a
        // real distance, with the GeoJSON arg bound as its JSON text.
        await t.step(
          'a pure CustomSql expression is cached, its args re-bound',
          async () => {
            const pure = createClient({
              cache: CACHE_OPTIONS,
              connection: sql,
              metadata,
              custom: {
                ...custom,
                place: {
                  expressions: {
                    ...custom.place.expressions,
                    distance: {
                      pure: true,
                      sql: (s: Loose, args: Loose, col: Loose) =>
                        s`(ST_Distance(${col('location')},
                           ST_GeomFromGeoJSON(${args.from})::geography)
                           / 1000)::float8`,
                    },
                  },
                },
              } as never,
              scalars: {
                ltree: {
                  parse: (t: string) => t.split('.'),
                  serialize: (v: string[]) => v.join('.'),
                },
              },
              defaultLang: 'en',
            } as never) as Loose;
            try {
              const near = (lon: number, lat: number) =>
                pure.place.findMany({
                  select: {
                    name: true,
                    distance: { args: { from: point(lon, lat) } },
                  },
                  where: {
                    distance: { args: { from: point(lon, lat) }, lt: 5000 },
                  },
                  orderBy: {
                    distance: { args: { from: point(lon, lat) }, dir: 'asc' },
                  },
                });
              const expected = async (lon: number, lat: number) =>
                (await sql`
                  select name, (ST_Distance(location,
                    ST_SetSRID(ST_MakePoint(${lon}, ${lat}), 4326)::geography)
                    / 1000)::float8 as distance
                  from places
                  where ST_Distance(location,
                    ST_SetSRID(ST_MakePoint(${lon}, ${lat}), 4326)::geography)
                    / 1000 < 5000
                  order by distance`).map((row) => ({ ...row }));
              const cache = cacheOf(pure)!;
              const fromBerlin = await near(13.4, 52.5);
              const before = { ...cache.stats };
              const fromParis = await near(2.35, 48.85);
              same(fromBerlin, await expected(13.4, 52.5), 'from Berlin');
              same(fromParis, await expected(2.35, 48.85), 'from Paris');
              assert(fromParis[0].name === 'Paris', 'the order moved');
              assert(
                cache.stats.hits === before.hits + 1 &&
                  cache.stats.bypasses === before.bypasses,
                `the second call hit (${JSON.stringify(before)} → ${
                  JSON.stringify(cache.stats)
                })`,
              );
            } finally {
              await pure.$disconnect();
            }
          },
        );

        // B94: the aggregates the blocks cannot spell, in having and orderBy.
        await t.step(
          'groupBy: $sql in having and orderBy, against the hand-written SQL',
          async () => {
            const expected = await sql`
              select user_id as "userId", count(*)::int as n
              from comments
              group by user_id
              having count(distinct article_id) >= 1
                 and count(*) > (select count(*) from users) / 100
              order by count(distinct article_id) desc, user_id asc`;
            const groups = await client.comment.groupBy({
              by: ['userId'],
              _count: true,
              having: {
                $sql: [
                  (col: Loose, s: Loose) =>
                    s`count(distinct ${col('articleId')}) >= 1`,
                  {
                    expr: (_col: Loose, s: Loose) =>
                      s`count(*) > (select count(*) from users) / 100`,
                    reads: ['user'],
                  },
                ],
              },
              orderBy: {
                $sql: {
                  expr: (col: Loose, s: Loose) =>
                    s`count(distinct ${col('articleId')})`,
                  dir: 'desc',
                },
                userId: 'asc',
              },
            });
            assert(expected.length > 1, 'the fixture has several groups');
            same(
              groups,
              expected.map((row) => ({ _count: row.n, userId: row.userId })),
              'same groups, same order',
            );
          },
        );

        await t.step(
          'live groupBy: a $sql having moves groups in and out',
          async () => {
            const [{ n: before }] = await sql`
              select count(*)::int as n from comments where user_id = 3`;
            const sub = client.comment.groupBy({
              by: ['userId'],
              where: { userId: 3 },
              having: {
                $sql: (_col: Loose, s: Loose) => s`count(*) > ${before}`,
              },
              subscribe: true,
            });
            const next = watch(sub);
            same((await next()).data, [], 'no group passes yet');
            const pending = next();
            await client.comment.create({
              data: { userId: 3, articleId: 1, content: 'b94 group' },
            });
            same(
              (await pending).data,
              [{ userId: 3 }],
              'the new comment lifted the group over the raw threshold',
            );
            sub.destroy();
            await sleep(50);
          },
        );
      } finally {
        await client.$disconnect();
        await sql.end();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
