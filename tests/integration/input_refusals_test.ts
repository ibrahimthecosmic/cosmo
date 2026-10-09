// Wrong input refused by name (backlog B132, B135, B136): the 2026-09-28
// assessment's repros against the seeded fixture. An `undefined` filter value
// no longer widens a bulk write or a point read to every row, and nothing is
// written when it is refused (B132); orders and groups Postgres cannot
// compute are refused before it (B135); the shapes that compiled to broken
// SQL or threw a raw error name their path (B136). The compile-level half is
// tests/unit/input_refusals_test.ts.
import { test } from '../runtime.ts';
import { rmSync } from 'node:fs';
import postgres from 'postgres';
import { CosmoError, createClient } from '../../src/mod.ts';
import {
  assert,
  CACHE_OPTIONS,
  generateFixtureArtifacts,
  readFixtureSql,
  readSeedSql,
  withDatabase,
} from './util.ts';
import { assertSame, assertThrows } from './asserts.ts';

// deno-lint-ignore no-explicit-any
type Loose = any;

// `distance` reads its args, as a real one does: without them the builder
// dereferences `undefined` (B135).
const CUSTOM: Loose = {
  user: {
    resolvers: {
      totalFBFriends: { resolve: (rows: Loose[]) => rows.map(() => 0) },
      mutualFriends: { resolve: (rows: Loose[]) => rows.map(() => 0) },
    },
  },
  place: {
    expressions: {
      distance: {
        sql: (s: Loose, args: Loose) =>
          s`ST_Distance(location, ST_GeomFromGeoJSON(${
            JSON.stringify(args.from)
          })::geography)`,
      },
      nameLength: { sql: (s: Loose) => s`length(name)` },
    },
  },
};

const UNDEFINED =
  'is undefined — a filter refuses an undefined value instead of dropping the condition, which would match every row';
const POINT = { type: 'Point', coordinates: [90.4, 23.8] };

test('wrong input is refused by name', async (t) => {
  await withDatabase(
    'input_refusals',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const { dir, metadata } = await generateFixtureArtifacts(url);
      const sql = postgres(url, { max: 2 });
      const client: Loose = createClient({
        cache: CACHE_OPTIONS,
        connection: sql,
        metadata,
        custom: CUSTOM,
        defaultLang: 'en',
      } as never);
      try {
        await t.step(
          'an undefined filter value writes nothing (B132)',
          async () => {
            const userId: number | undefined = undefined;
            await assertThrows(
              () =>
                client.comment.updateMany({
                  where: { userId },
                  data: { content: 'rewritten' },
                }),
              `cosmo: comment: \`where.userId\` ${UNDEFINED}`,
              'updateMany',
            );
            assertSame(
              await client.comment.count({ where: { content: 'rewritten' } }),
              0,
              'no comment rewritten',
            );
            await assertThrows(
              () => client.friendShip.deleteMany({ where: { userId } }),
              `\`where.userId\` ${UNDEFINED}`,
              'deleteMany',
            );
            assertSame(
              await client.friendShip.count(),
              3,
              'no friendship gone',
            );
            await assertThrows(
              () => client.apiKey.findOne({ where: { token: undefined } }),
              `cosmo: apiKey: \`where.token\` ${UNDEFINED}`,
              'a lookup by secret returns no arbitrary row',
            );
            await assertThrows(
              () =>
                client.user.count({
                  where: { Articles: { some: { slug: undefined } } },
                }),
              `cosmo: user: \`where.Articles.some.slug\` (on article) ${UNDEFINED}`,
              'a relation filter',
            );
            await assertThrows(
              () =>
                client.user.update({
                  where: { id: 1 },
                  data: {
                    Comments: {
                      update: {
                        where: { content: undefined },
                        data: { content: 'nested' },
                      },
                    },
                  },
                }),
              UNDEFINED,
              'a nested write',
            );
            assertSame(
              await client.comment.count({ where: { content: 'nested' } }),
              0,
              'nothing written by the nested write',
            );
            await assertThrows(
              () =>
                client.user.findMany({
                  include: { Comments: { where: { content: undefined } } },
                }),
              `cosmo: user: \`include.Comments.where.content\` (on comment) ${UNDEFINED}`,
              'a nested read',
            );
          },
        );

        await t.step(
          'null in a unique selector writes nothing (B353)',
          async () => {
            const NULLS =
              'is null — a unique selector names one row by value, and a unique column holds any number of NULLs';
            const users = await client.user.count();
            await assertThrows(
              () =>
                client.user.upsert({
                  where: { email: null },
                  create: { name: 'n', email: 'null@x.com' },
                  update: { name: 'upserted' },
                }),
              `cosmo: user: \`where.email\` ${NULLS}`,
              'upsert',
            );
            await assertThrows(
              () =>
                client.user.update({
                  where: { email: null },
                  data: { name: 'upserted' },
                }),
              `cosmo: user: \`where.email\` ${NULLS}`,
              'update',
            );
            await assertThrows(
              () =>
                client.user.update({
                  where: { id: 1 },
                  data: { Articles: { connect: { where: [{ slug: null }] } } },
                }),
              `\`data.Articles.connect.where[0].slug\` (on article) ${NULLS}`,
              'connect',
            );
            assertSame(await client.user.count(), users, 'no user created');
            assertSame(
              await client.user.count({ where: { name: 'upserted' } }),
              0,
              'no user updated',
            );
          },
        );

        await t.step(
          'a warm `{}` entry does not answer it (B132)',
          async () => {
            await client.comment.count({ where: {} });
            const all = await client.comment.count({ where: {} });
            assertSame(all, 3, 'the empty filter reads every comment');
            await assertThrows(
              () => client.comment.count({ where: { userId: undefined } }),
              UNDEFINED,
              'refused, not served from the cache',
            );
          },
        );

        await t.step('options and data stay optional (B132)', async () => {
          const users = await client.user.findMany({
            where: undefined,
            select: { id: true },
          });
          assertSame(
            users,
            await client.user.findMany({ select: { id: true } }),
            'no where: every user',
          );
          const [before] = await client.user.findMany({
            where: { id: 1 },
            select: { nickname: true, name: true },
          });
          const after = await client.user.update({
            where: { id: 1 },
            data: { nickname: undefined, name: before.name },
            select: { nickname: true, name: true },
          });
          assertSame(after, before, 'an undefined data member is left alone');
        });

        await t.step(
          'orders and groups Postgres cannot compute (B135)',
          async () => {
            await assertThrows(
              () => client.user.findMany({ orderBy: { legacyBlob: 'asc' } }),
              'cosmo: `orderBy.legacyBlob`: cannot order by user.legacyBlob — Postgres has no ordering operator for xml',
              'xml order',
            );
            await assertThrows(
              () => client.user.groupBy({ by: ['plainJson'] }),
              'cosmo: `by[0]`: cannot group by user.plainJson — Postgres has no equality operator for json (make the column jsonb)',
              'json group',
            );
            const groups = await client.user.groupBy({ by: ['settings'] });
            assert(groups.length >= 1, 'jsonb groups');
            await assertThrows(
              () => client.place.groupBy({ by: ['distance'] }),
              'cosmo: CustomSql column place.distance failed to build without arguments',
              'a CustomSql column with arguments',
            );
            const lengths = await client.place.groupBy({ by: ['nameLength'] });
            assert(lengths.length >= 1, 'an argless CustomSql column groups');
            await assertThrows(
              () => client.user.aggregate({ _min: { legacyBlob: true } }),
              'needs a column Postgres can order — it is xml',
              'min over xml',
            );
          },
        );

        await t.step('shapes that reached SQL broken (B136)', async () => {
          for (
            const [run, fragment] of [
              [
                () =>
                  client.article.findMany({
                    orderBy: { search: { rank: 'x' } },
                  }),
                "cosmo: `orderBy.search.dir` must be 'asc' or 'desc', got undefined",
              ],
              [
                () =>
                  client.place.findMany({
                    orderBy: { location: { distanceFrom: POINT } },
                  }),
                "cosmo: `orderBy.location.dir` must be 'asc' or 'desc', got undefined",
              ],
              [
                () =>
                  client.place.findMany({
                    orderBy: { distance: { args: { from: POINT } } },
                  }),
                "cosmo: `orderBy.distance.dir` must be 'asc' or 'desc'",
              ],
              [
                () =>
                  client.place.findMany({
                    orderBy: { location: { distanceFrom: 'here', dir: 'asc' } },
                  }),
                'cosmo: place: `orderBy.location.distanceFrom` expects a GeoJSON geometry, { type, coordinates }, got "here"',
              ],
              [
                () =>
                  client.user.findMany({
                    orderBy: { id: { dir: 'asc', collate: 'C' } },
                  }),
                "cosmo: `orderBy.id`: unknown order key 'collate'",
              ],
              [
                () =>
                  client.booking.findMany({
                    where: { seats: { contains: '[1,2)' } },
                  }),
                'cosmo: booking: `where.seats.contains` expects a range, { lower, upper, bounds? } (null for an unbounded side) or { empty: true }, got "[1,2)"',
              ],
              [
                () =>
                  client.booking.findMany({
                    where: { seats: { overlaps: { lower: 1 } } },
                  }),
                '`where.seats.overlaps` expects a range',
              ],
              [
                () =>
                  client.booking.findMany({ where: { seats: { eq: [1, 2] } } }),
                '`where.seats.eq` expects a range',
              ],
              [
                () =>
                  client.place.findMany({
                    where: {
                      location: { dWithin: { geometry: POINT, distance: 5 } },
                    },
                  }),
                'cosmo: place: `where.location.dWithin` expects { from, distance }',
              ],
              [
                () =>
                  client.place.findMany({
                    where: { location: { dWithin: 'near' } },
                  }),
                '`where.location.dWithin` expects { from, distance }, got "near"',
              ],
              [
                () =>
                  client.place.findMany({
                    where: { location: { intersects: 'here' } },
                  }),
                '`where.location.intersects` expects a GeoJSON geometry',
              ],
              [
                () => client.user.findMany({ where: { id: true } }),
                'cosmo: user: `where.id` expects a number value, got true',
              ],
              [
                () =>
                  client.user.findMany({
                    where: { createdAt: { gt: 'yesterday' } },
                  }),
                'cosmo: user: `where.createdAt.gt` expects a Date or a date string, got "yesterday"',
              ],
              [
                () => client.user.findMany({ where: { id: [1, 2] } }),
                'cosmo: user: `where.id` is an array',
              ],
              [
                () => client.user.findMany({ omit: { nope: true } }),
                'cosmo: unknown column user.nope',
              ],
              [
                () =>
                  client.user.create({
                    data: {
                      name: 'x',
                      email: 'renamed@example.com',
                      Profiles: { create: {} },
                    },
                  }),
                "cosmo: unknown column user.Profiles (did you mean 'Profile'?)",
              ],
            ] as [() => Promise<unknown>, string][]
          ) await assertThrows(run, fragment, fragment);
          // Each is a CosmoError, not a driver or engine error.
          try {
            await client.user.findMany({ where: { id: true } });
          } catch (error) {
            assert(error instanceof CosmoError, 'a CosmoError');
          }
          // The shapes still work when they are right.
          await client.booking.findMany({
            where: { seats: { overlaps: { lower: 1, upper: null } } },
          });
          await client.booking.findMany({
            where: { seats: { overlaps: { empty: true } } },
          });
        });

        await t.step('a search column is never projected (B335)', async () => {
          // The types refuse both; the runtime returned the lexeme text.
          for (
            const [run, fragment] of [
              [
                () => client.video.findMany({ select: { search: true } }),
                'cosmo: video: `select.search` is a search column — it filters (`where`) and orders (`orderBy: { rank }`) and is never selected or omitted (docs/postgres-types/postgis.md "Full-text search")',
              ],
              [
                () =>
                  client.user.findMany({
                    select: { Videos: { select: { search: true } } },
                  }),
                '`select.Videos.select.search` is a search column',
              ],
              [
                () =>
                  client.video.update({
                    where: { id: 1 },
                    data: {},
                    select: { search: true },
                  }),
                '`select.search` is a search column',
              ],
              [
                () => client.video.findMany({ omit: { search: true } }),
                '`omit.search` is a search column',
              ],
              // Nor written (B359): a plain one an app fills by trigger
              // took a JS caller's text as lexemes.
              [
                () =>
                  client.place.updateMany({
                    where: {},
                    data: { plainSearch: 'a b' },
                  }),
                'cosmo: place: `data.plainSearch` is a search column — it filters (`where`) and orders (`orderBy: { rank }`), and is filled by the database: a generated column or a trigger (docs/postgres-types/postgis.md "Full-text search")',
              ],
              [
                () =>
                  client.place.create({
                    data: {
                      name: 'p',
                      location: POINT,
                      plainSearch: 'a b',
                    },
                  }),
                '`data.plainSearch` is a search column',
              ],
            ] as [() => Promise<unknown>, string][]
          ) await assertThrows(run, fragment, fragment);
          assertSame(
            await client.place.count({ where: { name: 'p' } }),
            0,
            'nothing written',
          );
        });

        await t.step(
          'the protocol parameter limit names `in` (B136)',
          async () => {
            const ids = Array.from({ length: 70_000 }, (_, i) => i);
            let caught: unknown;
            try {
              await client.user.findMany({
                where: { OR: ids.map((id) => ({ id })) },
                select: { id: true },
              });
            } catch (error) {
              caught = error;
            }
            assert(caught instanceof CosmoError, `a CosmoError: ${caught}`);
            assert(
              (caught as Error).message.startsWith(
                'cosmo: the statement binds more than 65,533 values',
              ) && (caught as Error).message.includes('`{ in: [...] }`'),
              (caught as Error).message,
            );
            // Refused while compiling (B159), before the driver built it.
            assert(
              (caught as Error).message.includes('(refused while compiling)'),
              (caught as Error).message,
            );
            // Values the compiler never counts — a `$raw` source's own —
            // still meet the driver's limit, mapped the same way.
            let raw: unknown;
            try {
              await client.user.$raw(
                (sql: Loose) =>
                  sql`select * from users where id in ${sql(ids)}`,
              );
            } catch (error) {
              raw = error;
            }
            assert(raw instanceof CosmoError, `a CosmoError: ${raw}`);
            assert(
              (raw as Error).message.startsWith(
                'cosmo: the statement binds more than 65,533 values',
              ),
              (raw as Error).message,
            );
            assertSame(
              ((raw as Error).cause as { code?: string }).code,
              'MAX_PARAMETERS_EXCEEDED',
              'the driver error is the cause',
            );
            const found = await client.user.findMany({
              where: { id: { in: ids } },
              select: { id: true },
              orderBy: { id: 'asc' },
            });
            assertSame(
              found,
              await client.user.findMany({
                where: { id: { lt: 70_000 } },
                select: { id: true },
                orderBy: { id: 'asc' },
              }),
              '`in` binds all 70,000 as one array',
            );
          },
        );

        await t.step(
          'a lone surrogate is refused by its path (B308)',
          async () => {
            const lone = 'x\uD800y';
            const before = await sql`select count(*)::int as n from users`;
            // A warm shape first: the hit path checks too, not just a compile.
            await client.user.findMany({
              where: { name: 'ok' },
              select: { id: true },
            });
            await assertThrows(
              () =>
                client.user.findMany({
                  where: { name: lone },
                  select: { id: true },
                }),
              'cosmo: `where.name`: a string with a lone surrogate at offset 1',
              'a filter value',
            );
            await assertThrows(
              () =>
                client.user.findMany({
                  where: { tags: { contains: ['ok', 'a\uDC00'] } },
                  select: { id: true },
                }),
              '`where.tags.contains[1]`: a string with a lone surrogate at offset 1',
              'a list operand',
            );
            const data = {
              name: 'n',
              email: 'surrogate@example.com',
              tags: ['ok', lone],
              settings: { theme: 't', notifications: true },
            };
            await assertThrows(
              () => client.user.create({ data, select: { id: true } }),
              '`data.tags[1]`: a string with a lone surrogate at offset 1',
              'a list element',
            );
            await assertThrows(
              () =>
                client.user.create({
                  data: {
                    ...data,
                    tags: [],
                    settings: {
                      theme: 't',
                      notifications: true,
                      ['k\uDBFF']: 1,
                    },
                  },
                  select: { id: true },
                }),
              '`data.settings.k\uDBFF`: a string with a lone surrogate at offset 1',
              'a JSON key',
            );
            // A pair is well-formed: an emoji is no surrogate.
            const ok = await client.user.findMany({
              where: { name: '\u{1F600}' },
              select: { id: true },
            });
            assertSame(ok, [], 'a surrogate pair binds');
            const after = await sql`select count(*)::int as n from users`;
            assertSame(after, before, 'nothing written');
          },
        );

        await t.step('a filter nested 10,000 deep (B136)', async () => {
          let where: Loose = { id: 1 };
          for (let level = 0; level < 10_000; level++) where = { AND: [where] };
          await assertThrows(
            () => client.user.findMany({ where, select: { id: true } }),
            'cosmo: user: `where.AND[0].AND[0].AND…` nests deeper than 256 keys',
            'refused by name, not a stack overflow',
          );
        });
      } finally {
        await client.$disconnect();
        await sql.end();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
