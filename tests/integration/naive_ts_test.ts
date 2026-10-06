// Naive timestamps (specs/scalars.md "Naive timestamps", backlog B107): a
// `timestamp without time zone` value is the `Date` whose UTC wall clock it
// is, both ways, on every host. The driver's own parser reads it as
// host-local time, so before this a create on a host outside UTC read back
// shifted by the offset and a filter built from the value just read found
// nothing. CI runs this file a second time under TZ=America/New_York, on
// Node and on Deno; every assertion here holds under either zone.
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

test('naive timestamps read back as the instant written (B107)', async (t) => {
  await withDatabase(
    'naive_ts',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const admin = postgres(url, { prepare: false });
      const { dir, metadata } = await generateFixtureArtifacts(url);
      // The caller's own instance keeps the driver's local parser; a
      // cosmo-built one is configured by cosmo. Both read the same.
      const own = postgres(url, { max: 2 });
      const clients: [string, Loose][] = [
        [
          'own Sql',
          createClient({
            cache: CACHE_OPTIONS,
            connection: own,
            metadata,
            custom: CUSTOM,
            defaultLang: 'en',
          }),
        ],
        [
          'built from a URL',
          createClient({
            cache: CACHE_OPTIONS,
            connection: url,
            metadata,
            custom: CUSTOM,
            defaultLang: 'en',
          }),
        ],
      ];
      const [, client] = clients[0];
      const instant = new Date('2026-05-06T07:08:09.123Z');
      const later = new Date('2026-05-06T23:30:00.000Z');
      const id = '00000000-0000-0000-0000-00000000b107';
      const payment = (paymentId: string, localTs: Date) => ({
        id: paymentId,
        amount: '1',
        fee: 1n,
        processingTime: '00:00:01',
        settlesAt: '00:00',
        paidOn: new Date('2026-05-06T00:00:00Z'),
        localTs,
        status: 'settled',
        User: { connect: { where: { id: 1 } } },
      });

      await t.step('a create reads back as the instant written', async () => {
        const created = await client.payment.create({
          data: payment(id, instant),
          select: { localTs: true },
        });
        assertSame(
          created,
          { localTs: instant },
          'mutation result',
        );
        const [stored] = await admin`
          select local_ts::text as ts from payments where id = ${id}`;
        assertSame(
          stored,
          { ts: '2026-05-06 07:08:09.123' },
          'the stored wall clock is the UTC one',
        );
        for (const [label, each] of clients) {
          assertSame(
            await each.payment.findOne({
              where: { id },
              select: { localTs: true },
            }),
            { localTs: instant },
            `native read, ${label}`,
          );
        }
        // Seeded by SQL as '2026-03-01 10:00:00'.
        assertSame(
          (await client.payment.findOne({
            where: { id: '00000000-0000-0000-0000-000000000001' },
            select: { localTs: true },
          })).localTs,
          new Date('2026-03-01T10:00:00Z'),
          'a value SQL wrote',
        );
      });

      await t.step('an include reads it over the JSON transport', async () => {
        const user = await client.user.findOne({
          where: { id: 1 },
          select: {
            Payments: {
              where: { id },
              select: { localTs: true },
            },
          },
        });
        assertSame(
          user.Payments,
          [{ localTs: instant }],
          'nested read',
        );
      });

      await t.step('a filter built from the read value finds it', async () => {
        const read = await client.payment.findOne({
          where: { id },
          select: { localTs: true },
        });
        const ids = async (where: Loose) =>
          (await client.payment.findMany({ where, select: { id: true } }))
            .map((row: Loose) => row.id);
        assertSame(await ids({ localTs: read.localTs }), [id], 'equality');
        assertSame(
          await ids({ localTs: { gte: instant, lt: later } }),
          [id],
          'a range around it',
        );
      });

      await t.step('a cursor pages over it in order', async () => {
        await client.payment.create({
          data: payment('00000000-0000-0000-0000-00000000b108', later),
        });
        const orderBy = { localTs: 'asc', id: 'asc' };
        const all = await client.payment.findMany({
          orderBy,
          select: { id: true, localTs: true },
        });
        const paged: Loose[] = [];
        let cursor: Loose = { id: all[0].id };
        let skip = 0;
        for (;;) {
          const page = await client.payment.findMany({
            orderBy,
            select: { id: true, localTs: true },
            cursor,
            take: 2,
            skip,
          });
          paged.push(...page);
          if (page.length < 2) break;
          cursor = { id: page[page.length - 1].id };
          skip = 1;
        }
        assertSame(paged, all, 'the pages add up to the ordered read');
        assert(
          all.findIndex((row: Loose) => row.id === id) <
            all.findIndex((row: Loose) =>
              row.id === '00000000-0000-0000-0000-00000000b108'
            ),
          'UTC order',
        );
      });

      await t.step('aggregates and group keys read it as UTC', async () => {
        const where = {
          id: { in: [id, '00000000-0000-0000-0000-00000000b108'] },
        };
        assertSame(
          await client.payment.aggregate({
            where,
            _min: { localTs: true },
            _max: { localTs: true },
          }),
          { _min: { localTs: instant }, _max: { localTs: later } },
          'aggregate()',
        );
        assertSame(
          await client.payment.groupBy({
            where,
            by: ['localTs'],
            _count: true,
            having: { localTs: { gt: new Date('2026-01-01T00:00:00Z') } },
            orderBy: { localTs: 'desc' },
          }),
          [
            { localTs: later, _count: 1 },
            { localTs: instant, _count: 1 },
          ],
          'groupBy keys, a having and an order on the column',
        );
        const user = await client.user.findOne({
          where: { id: 1 },
          select: {
            _min: {
              select: {
                Payments: { localTs: { where: { id: { in: where.id.in } } } },
              },
            },
          },
        });
        assertSame(user._min.Payments.localTs, instant, 'relation aggregate');
      });

      await t.step('a tsrange bound is the UTC wall clock too', async () => {
        const booking = await client.booking.create({
          data: {
            userId: 1,
            period: { empty: true },
            seats: { empty: true },
            stay: { empty: true },
            ticketBlock: { empty: true },
            localWindow: { lower: instant, upper: later, bounds: '[)' },
          },
          select: { id: true, localWindow: true },
        });
        assertSame(
          booking.localWindow,
          { lower: instant, upper: later, bounds: '[)' },
          'range bounds',
        );
        const [stored] = await admin`
          select local_window::text as w from bookings where id = ${booking.id}`;
        assertSame(
          stored.w,
          '["2026-05-06 07:08:09.123","2026-05-06 23:30:00")',
          'stored bounds',
        );
        assertSame(
          (await client.booking.findMany({
            where: {
              id: booking.id,
              localWindow: { containsElement: instant },
            },
            select: { id: true },
          })).length,
          1,
          'a range filter with the value',
        );
      });

      await t.step('infinity reads as the latest Date (B148)', async () => {
        await admin`update payments set local_ts = 'infinity' where id = ${id}`;
        const read = await client.payment.findOne({
          where: { id },
          select: { localTs: true },
        });
        assert(read.localTs.getTime() === 8.64e15, 'the latest Date');
      });

      await t.step('BC and five-digit years round-trip (B191)', async () => {
        const cases: [string, Date, string, string][] = [
          [
            '00000000-0000-0000-0000-00000000b191',
            new Date('-000043-03-15T12:00:00.123Z'),
            '0044-03-15 12:00:00.123 BC',
            '0044-03-15 BC',
          ],
          [
            '00000000-0000-0000-0000-00000000b192',
            new Date('+012345-06-01T01:02:03.456Z'),
            '12345-06-01 01:02:03.456',
            '12345-06-01',
          ],
        ];
        for (const [paymentId, at, wall, dayText] of cases) {
          const day = new Date(at);
          day.setUTCHours(0, 0, 0, 0);
          const label = at.toISOString();
          const created = await client.payment.create({
            data: { ...payment(paymentId, at), paidOn: day },
            select: { localTs: true, paidOn: true },
          });
          assertSame(created, { localTs: at, paidOn: day }, `${label} create`);
          const [stored] = await admin`
            select local_ts::text as ts, paid_on::text as day
            from payments where id = ${paymentId}`;
          assertSame(stored, { ts: wall, day: dayText }, `${label} stored`);
          for (const [name, each] of clients) {
            assertSame(
              await each.payment.findOne({
                where: { id: paymentId },
                select: { localTs: true, paidOn: true },
              }),
              { localTs: at, paidOn: day },
              `${label} native read, ${name}`,
            );
          }
          const user = await client.user.findOne({
            where: { id: 1 },
            select: {
              Payments: {
                where: { id: paymentId },
                select: { localTs: true, paidOn: true },
              },
            },
          });
          assertSame(
            user.Payments,
            [{ localTs: at, paidOn: day }],
            `${label} JSON read`,
          );
          assertSame(
            (await client.payment.findMany({
              where: { localTs: at, paidOn: day },
              select: { id: true },
            })).map((row: Loose) => row.id),
            [paymentId],
            `${label} filter`,
          );
        }
        // A timestamptz, both transports, and a filter with the value read.
        for (const [, at] of cases) {
          await admin`update comments set created_at = ${
            at.toISOString().startsWith('-')
              ? '0044-03-15 12:00:00.123456+00 BC'
              : '12345-06-01 01:02:03.456789+00'
          }::text::timestamptz where id = 1`;
          const label = at.toISOString();
          const read = await client.comment.findOne({
            where: { id: 1 },
            select: { createdAt: true, userId: true },
          });
          assertSame(read.createdAt, at, `${label} timestamptz, native`);
          const nested = await client.user.findOne({
            where: { id: read.userId },
            select: {
              Comments: { where: { id: 1 }, select: { createdAt: true } },
            },
          });
          assertSame(
            nested.Comments,
            [{ createdAt: at }],
            `${label} timestamptz, JSON`,
          );
          assertSame(
            (await client.comment.findMany({
              where: { createdAt: read.createdAt },
              select: { id: true },
            })).map((row: Loose) => row.id),
            [1],
            `${label} its microseconds bind back`,
          );
        }
      });

      await t.step(
        'B286: { now } writes the database clock, in the column type',
        async () => {
          const near = (got: Date, want: number, label: string) =>
            assert(
              Math.abs(got.getTime() - want) < 60_000,
              `${label}: ${got.toISOString()} is not ${
                new Date(want).toISOString()
              }`,
            );
          const clock = async () =>
            (await admin`select now() as now`)[0].now.getTime() as number;
          const key = '00000000-0000-0000-0000-0000000b2860';
          const created = await client.payment.create({
            data: {
              ...payment(key, instant),
              localTs: { now: true },
              paidOn: { now: true },
            },
            select: { localTs: true, paidOn: true },
          });
          const now = await clock();
          near(created.localTs, now, 'a naive timestamp is the UTC clock');
          assertSame(
            created.paidOn.toISOString().slice(0, 10),
            new Date(now).toISOString().slice(0, 10),
            'a date is the UTC day',
          );
          // An offset, and a second value through the cached statement.
          for (const hours of [1, -2]) {
            const updated = await client.payment.update({
              where: { id: key },
              data: { localTs: { now: { plus: hours * 3_600_000 } } },
              select: { localTs: true },
            });
            near(
              updated.localTs,
              (await clock()) + hours * 3_600_000,
              `plus ${hours}h`,
            );
          }
          // timestamptz, through updateMany, and createMany's per-row path
          // beside a batched row.
          await client.comment.updateMany({
            where: { id: 1 },
            data: { createdAt: { now: { plus: -30_000 } } },
          });
          near(
            (await client.comment.findOne({ where: { id: 1 } })).createdAt,
            (await clock()) - 30_000,
            'timestamptz',
          );
          const keys = [
            '00000000-0000-0000-0000-0000000b2861',
            '00000000-0000-0000-0000-0000000b2862',
          ];
          await client.payment.createMany({
            data: [
              { ...payment(keys[0], instant), localTs: { now: true } },
              payment(keys[1], instant),
            ],
          });
          const rows = await client.payment.findMany({
            where: { id: { in: keys } },
            orderBy: { id: 'asc' },
            select: { localTs: true },
          });
          near(rows[0].localTs, await clock(), 'createMany { now }');
          assertSame(rows[1].localTs, instant, 'createMany value');
          for (
            const [value, message] of [
              [{ now: false }, 'the database clock is { now: true }'],
              [{ now: true, at: 1 }, 'the database clock is { now: true }'],
              [{ now: { minus: 1 } }, 'the database clock is { now: true }'],
              // The spelling before 1.0, refused by name (B326).
              [
                { now: { plusMs: 1 } },
                '`data.localTs.now.plusMs` is now `plus` — { now: { plus: <ms> } }',
              ],
              [
                { now: { plus: 'soon' } },
                '`data.localTs.now.plus` is a finite number of milliseconds, got "soon"',
              ],
            ] as const
          ) {
            let refused = '';
            try {
              await client.payment.update({
                where: { id: key },
                data: { localTs: value },
              });
            } catch (error) {
              refused = (error as Error).message;
            }
            assert(
              refused.includes(message),
              `${JSON.stringify(value)}: ${refused}`,
            );
          }
          // A cache hit binds a value no compile saw: re-checked.
          let hit = '';
          try {
            await client.payment.update({
              where: { id: key },
              data: { localTs: { now: { plus: Infinity } } },
            });
          } catch (error) {
            hit = (error as Error).message;
          }
          assert(hit.includes('finite number'), `cache hit: ${hit}`);
          // A non-date column keeps its shape refusal.
          let other = '';
          try {
            await client.payment.update({
              where: { id: key },
              data: { amount: { now: true } },
            });
          } catch (error) {
            other = (error as Error).message;
          }
          assert(other.includes('unknown update op'), `numeric: ${other}`);
        },
      );

      for (const [, each] of clients) await each.$disconnect();
      await own.end();
      await admin.end();
      rmSync(dir, { recursive: true, force: true });
    },
  );
});
