// Column references in the structured families on Postgres
// (specs/column-refs.md, stage 5): lists against lists (the cast an
// `integer[]` against a `bigint[]` and a `text[]` against a `varchar[]`
// need), ranges against ranges and elements, geometry and geography against
// columns of their SRID with a column distance, vectors against vectors (an
// undeclared side meets any), a saved search in a text column; and order
// operands — `distanceFrom` / `rank` against a column, under a cursor and in
// a groupBy — every result equal to the hand-written SQL it compiles for.
// Live: a write to a range operand's column moves a row in; a write to
// another column delivers nothing.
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

// Each family's second column, and rows on either side of each comparison.
const EXTRA = `
ALTER TABLE users ADD COLUMN muted varchar(12)[];
UPDATE users SET scores = '{1,2,3}', big_scores = '{2,3}', muted = '{a}'
  WHERE id = 1;
UPDATE users SET scores = '{5}', big_scores = '{5,6}', muted = '{x}'
  WHERE id = 2;

ALTER TABLE bookings ADD COLUMN spare int4range, ADD COLUMN seat integer,
  ADD COLUMN open_at timestamptz, ADD COLUMN blackout tstzrange;
UPDATE bookings SET spare = '[3,8)', seat = 2,
  open_at = '2026-01-15T00:00:00Z',
  blackout = '["2026-01-20T00:00:00Z","2026-03-01T00:00:00Z")' WHERE id = 1;
UPDATE bookings SET spare = '[1,2)', seat = 9,
  open_at = '2025-01-01T00:00:00Z',
  blackout = '["2025-01-01T00:00:00Z","2025-02-01T00:00:00Z")' WHERE id = 2;
ALTER TABLE bookings REPLICA IDENTITY FULL;

ALTER TABLE places ADD COLUMN origin geography(Point, 4326),
  ADD COLUMN reach double precision, ADD COLUMN lot geometry(Polygon, 3857),
  ADD COLUMN pin geometry(Point, 3857), ADD COLUMN saved text;
UPDATE places SET origin = ST_GeographyFromText('SRID=4326;POINT(13.5 52.5)'),
  reach = 10000, saved = 'hello',
  lot = ST_GeomFromText('POLYGON((5 5,5 20,20 20,20 5,5 5))', 3857),
  pin = ST_GeomFromText('POINT(1 1)', 3857)
  WHERE name = 'Berlin';
UPDATE places SET origin = ST_GeographyFromText('SRID=4326;POINT(13.4 52.5)'),
  reach = 1000, saved = 'nothing'
  WHERE name = 'Paris';

ALTER TABLE documents ADD COLUMN centroid vector(3),
  ADD COLUMN radius double precision;
UPDATE documents SET any_vec = '[1,0,0]', centroid = '[1,0,0.5]', radius = 1
  WHERE handle = 'Readme';
UPDATE documents SET any_vec = '[0,0,1]', centroid = '[5,5,5]', radius = 1
  WHERE handle = 'Api';
UPDATE documents SET any_vec = '[0,0,0]' WHERE handle = 'Orphan';
`;

test('column references in the structured families', async (t) => {
  await withDatabase(
    'refs_structured',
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
      const inOrder = (rows: Loose[]) => rows.map((row) => String(row.id));
      /** The query's ids, checked against the SQL written by hand and the
       * expected ids — `ordered` compares them in order. */
      const same = async (
        label: string,
        rows: Promise<Loose[]>,
        query: string,
        expected: (string | number)[],
        ordered = false,
      ) => {
        const shape = ordered ? inOrder : ids;
        const got = shape(await rows);
        const want = shape(await admin.unsafe(query));
        assertSame(got, want, `${label}: equals the hand-written SQL`);
        const listed = expected.map(String);
        assertSame(got, ordered ? listed : listed.sort(), label);
      };
      const [readme, api, orphan] = (await admin`
        select id from documents order by handle = 'Readme' desc,
          handle = 'Api' desc`).map((row) => String(row.id));
      const [berlin, paris] = (await admin`
        select id from places order by name`).map((row) => String(row.id));

      try {
        await t.step('lists against lists', async () => {
          await same(
            'integer[] contains bigint[]',
            client.user.findMany({
              where: { scores: { contains: { $ref: 'bigScores' } } },
              select: { id: true },
            }),
            `select id from users where deleted_at is null
               and scores @> big_scores::integer[]`,
            [1],
          );
          await same(
            'overlap',
            client.user.findMany({
              where: { scores: { overlap: { $ref: 'bigScores' } } },
              select: { id: true },
            }),
            `select id from users where deleted_at is null
               and scores && big_scores::integer[]`,
            [1, 2],
          );
          await same(
            'text[] contains varchar[], and back',
            client.user.findMany({
              where: {
                tags: { contains: { $ref: 'muted' } },
                muted: { containedBy: { $ref: 'tags' } },
              },
              select: { id: true },
            }),
            `select id from users where deleted_at is null
               and tags @> muted::text[] and muted <@ tags::varchar[]`,
            [1],
          );
          await same(
            'eq, null-safe',
            client.user.findMany({
              where: {
                bigScores: { neq: { $ref: 'scores', nullsEqual: true } },
              },
              select: { id: true },
            }),
            `select id from users where deleted_at is null
               and big_scores is distinct from scores::bigint[]`,
            [1, 2],
          );
        });

        await t.step('ranges against ranges and elements', async () => {
          await same(
            'overlaps',
            client.booking.findMany({
              where: { seats: { overlaps: { $ref: 'spare' } } },
              select: { id: true },
            }),
            'select id from bookings where seats && spare',
            [1],
          );
          await same(
            'containsElement: an integer, a timestamptz',
            client.booking.findMany({
              where: {
                seats: { containsElement: { $ref: 'seat' } },
                period: { containsElement: { $ref: 'openAt' } },
              },
              select: { id: true },
            }),
            `select id from bookings where seats @> seat::int4
               and period @> open_at::timestamptz`,
            [1],
          );
          await same(
            'containsElement: a bigint element',
            client.booking.findMany({
              where: { ticketBlock: { containsElement: { $ref: 'id' } } },
              select: { id: true },
            }),
            'select id from bookings where ticket_block @> id::int8',
            [],
          );
          await same(
            'not overlapping, equality',
            client.booking.findMany({
              where: {
                period: { NOT: { overlaps: { $ref: 'blackout' } } },
                spare: { neq: { $ref: 'seats' } },
              },
              select: { id: true },
            }),
            `select id from bookings where not (period && blackout)
               and spare <> seats`,
            [2],
          );
        });

        await t.step('geometry and geography against columns', async () => {
          await same(
            'dWithin: a column from, a column distance',
            client.place.findMany({
              where: {
                location: {
                  dWithin: {
                    from: { $ref: 'origin' },
                    distance: { $ref: 'reach' },
                  },
                },
              },
              select: { id: true },
            }),
            'select id from places where ST_DWithin(location, origin, reach)',
            [berlin],
          );
          await same(
            'intersects, covers',
            client.place.findMany({
              where: {
                footprint: {
                  intersects: { $ref: 'lot' },
                  covers: { $ref: 'pin' },
                },
              },
              select: { id: true },
            }),
            `select id from places where ST_Intersects(footprint, lot)
               and ST_Covers(footprint, pin)`,
            [berlin],
          );
          await same(
            'distanceFrom a column',
            client.place.findMany({
              orderBy: {
                location: { distanceFrom: { $ref: 'origin' }, dir: 'desc' },
              },
              select: { id: true },
            }),
            'select id from places order by location <-> origin desc',
            [paris, berlin],
            true,
          );
        });

        await t.step('vectors against vectors', async () => {
          await same(
            'dWithin: a declared column, a column distance',
            client.document.findMany({
              where: {
                embedding: {
                  dWithin: {
                    from: { $ref: 'centroid' },
                    distance: { $ref: 'radius' },
                  },
                },
              },
              select: { id: true },
            }),
            'select id from documents where embedding <-> centroid <= radius',
            [readme],
          );
          await same(
            'an undeclared operand, cosine',
            client.document.findMany({
              where: {
                embedding: {
                  dWithin: {
                    from: { $ref: 'anyVec' },
                    distance: 0.5,
                    metric: 'cosine',
                  },
                },
              },
              select: { id: true },
            }),
            'select id from documents where embedding <=> any_vec <= 0.5',
            [readme],
          );
          await same(
            'distanceFrom a column',
            client.document.findMany({
              orderBy: {
                embedding: { distanceFrom: { $ref: 'centroid' }, dir: 'asc' },
              },
              select: { id: true },
            }),
            'select id from documents order by embedding <-> centroid asc',
            [readme, api, orphan],
            true,
          );
        });

        await t.step('a saved search in a text column', async () => {
          await same(
            'query',
            client.place.findMany({
              where: { plainSearch: { query: { $ref: 'saved' } } },
              select: { id: true },
            }),
            `select id from places
               where plain_search @@ websearch_to_tsquery(saved)`,
            [berlin],
          );
          await same(
            'rank',
            client.place.findMany({
              orderBy: {
                plainSearch: { rank: { $ref: 'saved' }, dir: 'desc' },
              },
              select: { id: true },
            }),
            `select id from places order by
               ts_rank(plain_search, websearch_to_tsquery(saved)) desc`,
            // Paris has no search: its NULL rank sorts first descending.
            [paris, berlin],
            true,
          );
        });

        await t.step(
          'order operands under a cursor and in a groupBy',
          async () => {
            // The anchor recomputes the operand on its own row.
            const page = await client.document.findMany({
              orderBy: {
                embedding: { distanceFrom: { $ref: 'centroid' }, dir: 'asc' },
              },
              cursor: { id: Number(api) },
              take: 2,
              select: { id: true },
            });
            assertSame(inOrder(page), [api, orphan], 'from the cursor on');
            const groups = await client.document.groupBy({
              by: ['embedding', 'centroid'],
              orderBy: {
                embedding: { distanceFrom: { $ref: 'centroid' }, dir: 'desc' },
              },
            });
            const want = await admin.unsafe(
              `select embedding::text as e from documents
               group by embedding, centroid
               order by embedding <-> centroid desc`,
            );
            assertSame(
              groups.map((row: Loose) => row.embedding && `[${row.embedding}]`),
              want.map((row) => row.e && row.e.replaceAll(' ', '')),
              'grouped, in the operand order',
            );
          },
        );

        await t.step(
          'live: a range operand column moves a row in; another column does not',
          async () => {
            const events: Loose[] = [];
            const sub = client.booking.findMany({
              where: { period: { overlaps: { $ref: 'blackout' } } },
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
            // A write before the walsender streams is never delivered.
            for (let n = 0;; n++) {
              const [{ n: streaming }] = await admin`
                select count(*)::int as n from pg_stat_replication
                where state = 'streaming'`;
              if (streaming > 0) break;
              assert(n < 200, 'the stream never went live');
              await sleep(50);
            }
            // Booking 2's blackout moves into its period.
            await admin`update bookings set blackout =
                '["2026-04-01T00:00:00Z","2026-05-01T00:00:00Z")'
              where id = 2`;
            for (let n = 0; events.length === 1; n++) {
              assert(n < 100, 'the operand column never refreshed');
              await sleep(50);
            }
            await sleep(300);
            assertSame(ids(events.at(-1).data), ['1', '2'], 'moved in');
            // A column neither the predicate nor the projection reads: level
            // 2 proves the range columns unchanged on the FULL update (equal
            // text is one value — backlog B100), so the subscription is never
            // even marked. The change counter proves the update arrived.
            const settled = events.length;
            const { changes, marks } = client.$metrics().live;
            await admin`update bookings set seat = seat + 1`;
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
      } finally {
        await client.$disconnect();
        await sql.end();
        await admin.end();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
