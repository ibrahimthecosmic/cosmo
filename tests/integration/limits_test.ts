// Values at their limits and the server pushing back (backlog B145–B150, the
// fourth 2026-09-28 assessment), each against Postgres's own answer:
// parameters meet a typmod column without the typmod, so `in` and writes
// agree with a plain statement (B145); a timestamp read through cosmo keeps
// its microseconds, so a filter, a keyset and a copy built from it are exact
// (B146); a multi-dimensional array or one with a lower bound reads (B147);
// `infinity` reads as a Date that filters and copies back (B148); a refresh
// that keeps failing backs off and says so once (B149); a fraction against
// an integer column compares as Postgres compares it, and a read-only server
// refuses a write by name (B150).
import { test } from '../runtime.ts';
import { rmSync } from 'node:fs';
import postgres from 'postgres';
import { createClient, ReadOnlyError } from '../../src/mod.ts';
import {
  assert,
  CACHE_OPTIONS,
  generateFixtureArtifacts,
  runCli,
  withDatabase,
} from './util.ts';
import { assertSame, assertThrows } from './asserts.ts';

// deno-lint-ignore no-explicit-any
type Loose = any;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const SCHEMA = `
create type mood as enum ('calm', 'loud');
create table owners (
  id serial primary key,
  name text not null
);
create table mods (
  id serial primary key,
  vc varchar(3), ch char(3), n numeric(4,2), ts0 timestamp(0),
  tz0 timestamptz(0), t0 time(0), iv0 interval second(0), bt bit(3),
  vb varbit(3)
);
insert into mods (vc, ch, n, ts0, tz0, t0, iv0, bt, vb) values
  ('abc', 'abc', 1.01, '2026-01-01 10:00:01', '2026-01-01 10:00:01+00',
   '10:00:01', '1 second', B'101', B'101'),
  ('abd', 'abd', 1.00, '2026-01-01 10:00:00', '2026-01-01 10:00:00+00',
   '10:00:00', '0 second', B'100', B'10');
create table events (
  id serial primary key,
  owner_id int references owners(id),
  at timestamptz not null default now(),
  local timestamp,
  span tstzrange
);
create table lists (
  id serial primary key,
  owner_id int references owners(id),
  label text not null,
  ia int[], i8a bigint[], ta text[]
);
create table dates (
  id serial primary key,
  owner_id int references owners(id),
  label text not null,
  d date, ts timestamp, tz timestamptz, tza timestamptz[],
  dr daterange, tsr tstzrange
);
create table nums (
  id serial primary key,
  n int not null
);
create table knobs (slow boolean not null);
insert into knobs values (false);
insert into owners (name) values ('o');
insert into events (owner_id, at, local, span) values
  (1, '2026-01-01 00:00:00.0001+00', '2026-01-01 00:00:00.0001', null),
  (1, '2026-01-01 00:00:00.0002+00', null, null),
  (1, '2026-01-01 00:00:00.0003+00', null, null),
  (1, '2026-01-01 00:00:00.0010+00', null, null),
  (1, '2026-01-01 00:00:00.0015+00', null,
   '["2026-01-01 00:00:00.000001+00","2026-01-01 00:00:00.000002+00")');
insert into lists (owner_id, label, ia, i8a, ta) values
  (1, 'multi', '{{1,2},{3,4}}', '{{1,2},{3,4}}', '{{a,b},{c,d}}'),
  (1, 'lowerbound', '[0:1]={7,8}', '[5:5]={9}', '[-1:0]={x,y}');
insert into dates (owner_id, label, d, ts, tz, tza, dr, tsr) values
  (1, 'far', 'infinity', '-infinity', 'infinity',
   '{infinity,"2026-01-01 00:00:00+00"}', '[2026-01-01,infinity)',
   '["2026-01-01 00:00:00+00",infinity)'),
  (1, 'near', '2026-01-01', '2026-01-01 00:00:00', '2026-01-01 00:00:00+00',
   null, null, null);
insert into nums (n) values (1), (2), (-1), (-2);
alter table events replica identity full;
alter table dates replica identity full;
alter table mods replica identity full;
alter table knobs replica identity full;
`;

const entry = (importSource: string) => `
import type { ModelEntry } from '${importSource}';
import type {
  DatesBase,
  EventsBase,
  KnobsBase,
  ListsBase,
  ModsBase,
  NumsBase,
  OwnersBase,
} from './models.base.ts';
export interface Date_ extends DatesBase {}
export interface Event extends EventsBase {}
export interface Knob extends KnobsBase {}
export interface List extends ListsBase {}
export interface Mod extends ModsBase {}
export interface Num extends NumsBase {}
export interface Owner extends OwnersBase {}
export type Models = {
  date: ModelEntry<Date_>;
  event: ModelEntry<Event>;
  knob: ModelEntry<Knob>;
  list: ModelEntry<List>;
  mod: ModelEntry<Mod>;
  num: ModelEntry<Num>;
  owner: ModelEntry<Owner>;
};
`;

/** Wait until `check` holds, polling. */
async function until(check: () => boolean, what: string, tries = 200) {
  for (let n = 0; !check(); n++) {
    assert(n < tries, `timed out waiting for ${what}`);
    await sleep(25);
  }
}

test('values at their limits (B145–B150)', async (t) => {
  await withDatabase('limits', SCHEMA, async (url) => {
    const { dir, metadata, metadataPath } = await generateFixtureArtifacts(
      url,
      entry,
    );
    const admin = postgres(url, { prepare: false, onnotice: () => {} });
    const client: Loose = createClient({
      cache: { ...CACHE_OPTIONS, reads: { ttl: 60_000, models: ['event'] } },
      connection: url,
      metadata,
      subscribe: { throttle: 30 },
    } as never);
    const ids = (rows: Loose[]) => rows.map((row) => row.id);
    try {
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
      const relations = Object.keys(metadata.models.owner.relations);
      const relation = (table: string) =>
        relations.find((name) => name.toLowerCase() === table)!;

      await t.step('B145: a typmod never rounds a parameter', async () => {
        // [column, cosmo value, Postgres literal]
        const cases: [string, unknown, string][] = [
          ['vc', 'abcX', `'abcX'`],
          ['ch', 'abcX', `'abcX'`],
          ['n', '1.009', '1.009'],
          [
            'ts0',
            new Date('2026-01-01T10:00:00.600Z'),
            `'2026-01-01 10:00:00.600'::timestamp`,
          ],
          [
            'tz0',
            new Date('2026-01-01T10:00:00.600Z'),
            `'2026-01-01 10:00:00.600+00'::timestamptz`,
          ],
          ['t0', '10:00:00.6', `'10:00:00.6'::time`],
          ['iv0', '0.6 seconds', `'0.6 seconds'::interval`],
          ['bt', '1011', `B'1011'`],
          ['vb', '1011', `B'1011'`],
        ];
        const ordered = new Set(['vc', 'ch', 'n', 'ts0', 'tz0', 't0', 'iv0']);
        for (const [column, value, literal] of cases) {
          const ops: [string, unknown, string][] = [
            ['eq', { [column]: value }, `= ${literal}`],
            ['in', { [column]: { in: [value] } }, `in (${literal})`],
            ['notIn', { [column]: { notIn: [value] } }, `not in (${literal})`],
            ['neq', { [column]: { neq: value } }, `<> ${literal}`],
          ];
          if (ordered.has(column)) {
            ops.push(['lt', { [column]: { lt: value } }, `< ${literal}`]);
            ops.push(['gte', { [column]: { gte: value } }, `>= ${literal}`]);
          }
          for (const [op, where, predicate] of ops) {
            const got = ids(
              await client.mod.findMany({
                where,
                select: { id: true },
                orderBy: { id: 'asc' },
              }),
            );
            const want = ids(
              await admin.unsafe(
                `select id from mods where ${column} ${predicate} order by id`,
              ),
            );
            assertSame(got, want, `${column} ${op}`);
          }
        }
        // Writes: an over-long string or bit string raises as a plain INSERT
        // does, where the cast used to cut it; numeric and timestamp round.
        await assertThrows(
          () => client.mod.create({ data: { vc: 'abcX' } }),
          'value too long for type character varying(3)',
          'varchar',
        );
        await assertThrows(
          () => client.mod.create({ data: { ch: 'abcX' } }),
          'value too long for type character(3)',
          'char',
        );
        await assertThrows(
          () => client.mod.create({ data: { bt: '1011' } }),
          'bit string length 4 does not match type bit(3)',
          'bit',
        );
        await assertThrows(
          () => client.mod.create({ data: { vb: '1011' } }),
          'bit string too long for type bit varying(3)',
          'varbit',
        );
        const rounded = await client.mod.create({
          data: { n: '1.009', ts0: new Date('2026-01-01T10:00:00.600Z') },
          select: { n: true, ts0: true },
        });
        assertSame(
          [rounded.n, rounded.ts0.toISOString()],
          ['1.01', '2026-01-01T10:00:01.000Z'],
          "numeric and timestamp round, as Postgres's assignment does",
        );
        await client.mod.deleteMany({ where: { vc: null } });
      });

      await t.step('B145: a live in list agrees with its SQL', async () => {
        const events: Loose[] = [];
        const sub = client.mod.findMany({
          where: { vc: { in: ['abcX', 'abd'] } },
          select: { vc: true },
          orderBy: { id: 'asc' },
          subscribe: true,
        });
        sub.on('data', (rows: Loose) => events.push(rows));
        try {
          await until(() => events.length > 0, 'initial data');
          assertSame(events[0].data, [{ vc: 'abd' }], 'initial');
          for (let n = 0;; n++) {
            const [{ streaming }] = await admin`
              select count(*)::int as streaming from pg_stat_replication
              where state = 'streaming'`;
            if (streaming > 0) break;
            assert(n < 200, 'the stream never went live');
            await sleep(25);
          }
          await admin`insert into mods (vc) values ('abc'), ('abd')`;
          await until(
            () => events.at(-1).data.length === 2,
            'the second abd',
          );
          assertSame(
            events.at(-1).data,
            [{ vc: 'abd' }, { vc: 'abd' }],
            'abc never matched abcX',
          );
        } finally {
          sub.destroy();
          await admin`delete from mods where id > 2`;
        }
      });

      await t.step(
        'B146: a read timestamp keeps its microseconds',
        async () => {
          const rows = await client.event.findMany({ orderBy: { id: 'asc' } });
          // A filter built from a read value finds its row.
          for (const row of rows) {
            assertSame(
              ids(await client.event.findMany({ where: { at: row.at } })),
              [row.id],
              `row ${row.id}`,
            );
          }
          assertSame(
            ids(
              await client.event.findMany({ where: { local: rows[0].local } }),
            ),
            [rows[0].id],
            'a naive column',
          );
          // The keyset idiom terminates and visits each row once.
          const walked: number[] = [];
          let last: Loose;
          for (let page = 0; page < 10; page++) {
            const batch = (await client.event.findMany({
              where: last === undefined ? {} : { at: { gt: last.at } },
              orderBy: { at: 'asc' },
            })).slice(0, 2);
            if (batch.length === 0) break;
            walked.push(...ids(batch));
            last = batch.at(-1);
          }
          assertSame(walked, ids(rows), 'the keyset walk');
          // A copy stores the microseconds, and a µs range stays non-empty.
          const source = rows[4];
          const copy = await client.event.create({
            data: { at: source.at, span: source.span },
            select: { id: true },
          });
          const [same] = await admin`
          select a.at = b.at as at, a.span = b.span as span,
                 isempty(b.span) as empty
          from events a, events b where a.id = ${source.id} and b.id = ${copy.id}`;
          assertSame(same, { at: true, span: true, empty: false }, 'the copy');
          await client.event.delete({ where: { id: copy.id } });
          // A read-cache hit's Date is a copy, and still binds exactly.
          await client.event.findMany({ where: { id: rows[2].id } });
          const [hit] = await client.event.findMany({
            where: { id: rows[2].id },
          });
          assert(client.$metrics().readCache.hits > 0, 'the read cache hit');
          assertSame(
            ids(await client.event.findMany({ where: { at: hit.at } })),
            [rows[2].id],
            'a cache hit binds exactly',
          );
          // A Date moved with setTime binds its own value: .0003 moved to the
          // next millisecond is exactly the .0010 row.
          const moved = rows[2].at;
          moved.setTime(moved.getTime() + 1);
          assertSame(
            ids(await client.event.findMany({ where: { at: moved } })),
            [rows[3].id],
            'setTime',
          );
        },
      );

      await t.step(
        'B147: nested and lower-bound arrays read and copy',
        async () => {
          const read = await client.list.findMany({ orderBy: { id: 'asc' } });
          assertSame(
            read.map((row: Loose) => [row.label, row.ia, row.i8a, row.ta]),
            [
              ['multi', [[1, 2], [3, 4]], [[1n, 2n], [3n, 4n]], [['a', 'b'], [
                'c',
                'd',
              ]]],
              ['lowerbound', [7, 8], [9n], ['x', 'y']],
            ],
            'native',
          );
          const [owner] = await client.owner.findMany({
            include: { [relation('lists')]: { orderBy: { id: 'asc' } } },
          });
          assertSame(
            owner[relation('lists')].map((row: Loose) => [row.ia, row.i8a]),
            [[[[1, 2], [3, 4]], [[1n, 2n], [3n, 4n]]], [[7, 8], [9n]]],
            'through an include (JSON)',
          );
          const copy = await client.list.create({
            data: {
              label: 'copy',
              ia: read[0].ia,
              i8a: read[0].i8a,
              ta: read[0].ta,
            },
            select: { id: true },
          });
          const [same] = await admin`
          select a.ia = b.ia as ia, a.i8a = b.i8a as i8a, a.ta = b.ta as ta
          from lists a, lists b where a.label = 'multi' and b.id = ${copy.id}`;
          assertSame(same, { ia: true, i8a: true, ta: true }, 'a copy');
          await client.list.delete({ where: { id: copy.id } });
        },
      );

      await t.step('B148: infinity reads, filters and copies', async () => {
        const [far] = await client.date.findMany({ where: { label: 'far' } });
        const latest = 8.64e15;
        assertSame(
          [
            far.d.getTime(),
            far.ts.getTime(),
            far.tz.getTime(),
            far.dr.upper.getTime(),
            far.tsr.upper.getTime(),
          ],
          [latest, -latest, latest, latest, latest],
          'native',
        );
        const [owner] = await client.owner.findMany({
          include: { [relation('dates')]: { where: { label: 'far' } } },
        });
        const nested = owner[relation('dates')][0];
        assertSame(
          [nested.d.getTime(), nested.ts.getTime(), nested.tsr.upper.getTime()],
          [latest, -latest, latest],
          'through an include (JSON)',
        );
        for (const column of ['d', 'ts', 'tz']) {
          assertSame(
            (await client.date.findMany({ where: { [column]: far[column] } }))
              .map((row: Loose) => row.label),
            ['far'],
            `a filter on ${column}`,
          );
        }
        assertSame(
          (await client.date.findMany({ where: { tz: { lt: far.tz } } }))
            .map((row: Loose) => row.label),
          ['near'],
          'every other date is earlier',
        );
        const copy = await client.date.create({
          data: {
            label: 'copy',
            d: far.d,
            ts: far.ts,
            tz: far.tz,
            dr: far.dr,
            tsr: far.tsr,
          },
          select: { id: true },
        });
        const [same] = await admin`
          select a.d = b.d and a.ts = b.ts and a.tz = b.tz
            and a.dr = b.dr and a.tsr = b.tsr as same
          from dates a, dates b where a.label = 'far' and b.id = ${copy.id}`;
        assertSame(same.same, true, 'a copy stores infinity');
        await client.date.delete({ where: { id: copy.id } });
        // Before 1 AD is still an Invalid Date, refused by name on a bound.
        await assertThrows(
          () =>
            client.date.create({
              data: {
                label: 'bc',
                tsr: { lower: new Date(NaN), upper: null, bounds: '[)' },
              },
            }),
          '`data.tsr.lower` is an Invalid Date',
          'an Invalid Date bound',
        );
      });

      await t.step(
        'B148: a live filter on infinity sees a change',
        async () => {
          const events: Loose[] = [];
          const sub = client.date.findMany({
            where: { tz: new Date(8.64e15) },
            select: { label: true },
            orderBy: { id: 'asc' },
            subscribe: true,
          });
          sub.on('data', (rows: Loose) => events.push(rows));
          try {
            await until(() => events.length > 0, 'initial data');
            assertSame(events[0].data, [{ label: 'far' }], 'initial');
            for (let n = 0;; n++) {
              const [{ streaming }] = await admin`
              select count(*)::int as streaming from pg_stat_replication
              where state = 'streaming'`;
              if (streaming > 0) break;
              assert(n < 200, 'the stream never went live');
              await sleep(25);
            }
            await admin`update dates set tz = 'infinity' where label = 'near'`;
            await until(
              () => events.at(-1).data.length === 2,
              'the row that moved to infinity',
            );
          } finally {
            sub.destroy();
            await admin`update dates set tz = '2026-01-01 00:00:00+00'
            where label = 'near'`;
          }
        },
      );

      await t.step('B150: a fraction against an integer column', async () => {
        for (const value of [1.5, -1.5, 0.5, 2.5]) {
          for (
            const [op, sql] of [
              ['gt', '>'],
              ['gte', '>='],
              ['lt', '<'],
              ['lte', '<='],
            ]
          ) {
            assertSame(
              ids(
                await client.num.findMany({
                  where: { n: { [op]: value } },
                  orderBy: { id: 'asc' },
                }),
              ),
              ids(
                await admin.unsafe(
                  `select id from nums where n ${sql} ${value} order by id`,
                ),
              ),
              `${op} ${value}`,
            );
          }
        }
        await assertThrows(
          () => client.num.findMany({ where: { n: 1.5 } }),
          '`where.n` expects a whole number, got 1.5',
          'equality refuses',
        );
      });

      await t.step(
        'B150: a read-only server refuses a write by name',
        async () => {
          const readOnly: Loose = createClient({
            connection: `${url}?default_transaction_read_only=on`,
            metadata,
          } as never);
          try {
            assertSame((await readOnly.num.count()) > 0, true, 'reads work');
            let caught: unknown;
            try {
              await readOnly.num.create({ data: { n: 5 } });
            } catch (error) {
              caught = error;
            }
            assert(caught instanceof ReadOnlyError, `got ${String(caught)}`);
            assertSame(
              (caught as ReadOnlyError).code,
              '25006',
              'the SQLSTATE',
            );
          } finally {
            await readOnly.$disconnect();
          }
        },
      );

      await t.step(
        'B149: a failing refresh backs off and says so once',
        async () => {
          // Every statement of this client times out at 150 ms, and the
          // query sleeps 300 ms while the knob says slow.
          const timed: Loose = createClient({
            connection: `${url}?statement_timeout=150`,
            metadata,
            subscribe: { throttle: 30 },
          } as never);
          await admin`update knobs set slow = true`;
          const errors: Error[] = [];
          const data: Loose[] = [];
          try {
            const sub = timed.num.count({
              where: {
                $sql: (_col: Loose, sql: Loose) =>
                  sql`(select pg_sleep(case when slow then 0.3 else 0 end) from knobs) is not null`,
              },
              subscribe: true,
            });
            sub.on('error', (error: Error) => errors.push(error));
            sub.on('data', (value: Loose) => data.push(value));
            await sleep(2000);
            const attempts = timed.$metrics().live.refreshErrors;
            // One window per 30 ms would be ~40 attempts in 2 s; backed off
            // (100, 200, 400, 800 ms…) it is about five.
            assert(
              attempts >= 3 && attempts <= 7,
              `backed off: ${attempts} attempts`,
            );
            assertSame(errors.length, 1, 'one error for the streak');
            assert(
              errors[0].message.includes('statement timeout'),
              errors[0].message,
            );
            await admin`update knobs set slow = false`;
            await until(() => data.length > 0, 'recovery', 400);
            assertSame(data.at(-1), 4, 'the recovering data');
            sub.destroy();
          } finally {
            await admin`update knobs set slow = false`;
            await timed.$disconnect();
          }
        },
      );
    } finally {
      await client.$disconnect();
      await admin.end();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
