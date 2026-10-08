// The twenty-second round's type zoo (backlog B365, B367–B369, B374–B376):
// a model wider than 50 columns reads through every path that builds a JSON
// row — the to-one include, every live surface, a keyed refresh, a delta —
// where `jsonb_build_object` takes at most 100 arguments (B365); arrays of
// every family cosmo decodes are lists, in and out, through the four decode
// paths and against the raw driver (B368), a domain over an array writes
// (B369), `int[][]` is a list of arrays (B376), an `inet` reads as Postgres
// prints it (B375), equality on a type with no `=` is refused by name
// (B374), and a composite `ON DELETE RESTRICT` key maps (B367).
import { test } from '../runtime.ts';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { CosmoError, createClient, ForeignKeyError } from '../../src/mod.ts';
import {
  assert,
  CACHE_OPTIONS,
  generateFixtureArtifacts,
  importSourceFor,
  runCli,
  untilStreaming,
  withDatabase,
} from './util.ts';
import { assertSame } from './asserts.ts';

// deno-lint-ignore no-explicit-any
type Loose = any;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const WIDE = 120;

const SCHEMA = `
create extension if not exists citext;
create type mood as enum ('calm', 'loud');
create domain posint as int check (value > 0);
create domain intlist as int[];
create table wides (id int primary key, COLUMNS);
create table holders (id int primary key, wide_id int references wides(id));
create table lists (
  id int primary key,
  moods mood[], days date[], stamps timestamptz[], naive timestamp[],
  prices numeric[], docs jsonb[], plain json[], files bytea[],
  spans interval[], clocks time[], addrs inet[], handles citext[],
  counts posint[], ints intlist, grid int[][],
  spot point, spots point[], ip inet, net cidr
);
create table parents (a int, b int, primary key (a, b));
create table kids (
  id int primary key, a int, b int,
  foreign key (a, b) references parents (a, b) on delete restrict
);
insert into wides (id, NAMES) select g, VALUES from generate_series(1, 3) g;
insert into holders values (1, 1), (2, 2);
insert into parents values (1, 1);
insert into kids values (1, 1, 1);
alter table wides replica identity full;
alter table lists replica identity full;
`;

const entry = (importSource: string) => `
import type { ModelEntry } from '${importSource}';
import type {
  HoldersBase,
  KidsBase,
  ListsBase,
  ParentsBase,
  WidesBase,
} from './models.base.ts';
export interface Holder extends HoldersBase {}
export interface Kid extends KidsBase {}
export interface ListRow extends ListsBase {}
export interface Parent extends ParentsBase {}
export interface Wide extends WidesBase {}
export type Models = {
  holder: ModelEntry<Holder>;
  kid: ModelEntry<Kid>;
  list: ModelEntry<ListRow>;
  parent: ModelEntry<Parent>;
  wide: ModelEntry<Wide>;
};
`;

/** The next `data` of `sub`, past `seen` emissions. */
async function dataAfter(sub: Loose, seen: number): Promise<Loose> {
  for (let i = 0; i < 400; i++) {
    if (sub.seenData.length > seen) return sub.seenData[seen];
    await sleep(25);
  }
  throw new Error(
    `no data past ${seen}: ${sub.seenErrors.map((e: Error) => e.message)}`,
  );
}

function live(sub: Loose): Loose {
  sub.seenData = [];
  sub.seenErrors = [];
  sub.on('data', (value: unknown) => sub.seenData.push(value));
  sub.on('error', (error: Error) => sub.seenErrors.push(error));
  return sub;
}

/** Comparable JSON: bytes as their numbers — a Node `Buffer` (the native
 * read) and a plain `Uint8Array` (through JSON) alike, before `toJSON`. */
const show = (value: unknown): string => JSON.stringify(plain(value));
const plain = (value: unknown): unknown =>
  value instanceof Uint8Array
    ? `bytes:${Array.from(value).join(',')}`
    : Array.isArray(value)
    ? value.map(plain)
    : value !== null && typeof value === 'object' && !(value instanceof Date)
    ? Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, plain(item)]),
    )
    : value;

test('column types: wide rows, lists of every family, odd types', async (t) => {
  // `c1 … c119`, each row holding its column's number.
  const columns = Array.from({ length: WIDE - 1 }, (_, i) => `c${i + 1}`);
  const schema = SCHEMA
    .replace('COLUMNS', columns.map((column) => `${column} int`).join(', '))
    .replace('NAMES', columns.join(', '))
    .replace('VALUES', columns.map((_, i) => `${i + 1}`).join(', '));
  await withDatabase('column_types', schema, async (url) => {
    const { dir, metadata, metadataPath } = await generateFixtureArtifacts(
      url,
      entry,
    );
    const admin = postgres(url, { prepare: false, onnotice: () => {} });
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
    const sql = postgres(url, { publications: 'cosmo' });
    const client: Loose = createClient({
      cache: CACHE_OPTIONS,
      connection: sql,
      metadata,
      subscribe: { throttle: 20 },
    } as never);
    try {
      await t.step(
        'B365: a 120-column row reads on every JSON path',
        async () => {
          const direct = await client.wide.findOne({ where: { id: 1 } });
          assertSame(Object.keys(direct).length, WIDE, 'every column');
          assertSame(direct.c119, 119, 'the last one');
          const held = await client.holder.findOne({
            where: { id: 1 },
            include: { Wide: true },
          });
          assertSame(held.Wide, direct, 'the to-one include');
          const picked = await client.holder.findOne({
            where: { id: 1 },
            include: {
              Wide: {
                select: Object.fromEntries(columns.map((c) => [c, true])),
              },
            },
          });
          assertSame(Object.keys(picked.Wide).length, WIDE - 1, '119 selected');
          const many = await client.wide.findMany({
            orderBy: { id: 'asc' },
            include: { Holders: true },
          });
          assertSame(many[0].c60, 60, 'the to-many side');

          const one = live(client.wide.findOne({
            where: { id: 1 },
            subscribe: true,
          }));
          const list = live(client.wide.findMany({
            orderBy: { id: 'asc' },
            pageSize: 10,
            subscribe: true,
          }));
          const cursor = live(client.wide.findMany({
            cursor: { id: 1 },
            take: 10,
            orderBy: { id: 'asc' },
            subscribe: true,
          }));
          const deltas: Loose[] = [];
          list.on('delta', (delta: Loose) => deltas.push(delta));
          const included = live(client.holder.findMany({
            orderBy: { id: 'asc' },
            include: { Wide: true },
            pageSize: 10,
            subscribe: true,
          }));
          const subs = [one, list, cursor, included];
          await Promise.all(subs.map((sub) => dataAfter(sub, 0)));
          assertSame(one.seenData[0], direct, 'live findOne');
          assertSame(list.seenData[0].data[0], direct, 'live findMany');
          assertSame(cursor.seenData[0].data[0], direct, 'live cursor page');
          assertSame(
            included.seenData[0].data[0].Wide,
            direct,
            'a live include of it',
          );
          await untilStreaming(admin);
          const keyed = client.$metrics().live.keyed as number;
          await admin`update wides set c119 = 1190 where id = 1`;
          const [after] = await Promise.all([
            dataAfter(one, 1),
            dataAfter(list, 1),
            dataAfter(cursor, 1),
            dataAfter(included, 1),
          ]);
          assertSame(after.c119, 1190, 'the refreshed row');
          assertSame(list.seenData[1].data[0].c119, 1190, 'the refreshed page');
          assert(
            (client.$metrics().live.keyed as number) > keyed,
            'a keyed refresh re-read the wide row',
          );
          const changed = deltas.at(-1).changed;
          assert(
            changed.length === 1 && changed[0].c119 === 1190,
            `the delta's changed row, got ${show(changed)}`,
          );
          for (const sub of subs) {
            assertSame(sub.seenErrors.length, 0, 'no refresh failed');
            sub.destroy();
          }
        },
      );

      await t.step('B368: lists of every family, in and out', async () => {
        const data = {
          id: 1,
          moods: ['calm', null, 'loud'],
          days: [new Date('2026-01-01T00:00:00Z'), null],
          stamps: [new Date('2026-01-01T10:00:00.123Z')],
          naive: [new Date('2026-03-01T10:00:00Z')],
          prices: ['1.10', '123456789012345678901234567890.123', 'NaN', null],
          docs: [{ a: [1, 2] }, [1, 2], 'x', 3.5, null, true],
          plain: [{ b: 1 }],
          files: [new Uint8Array([1, 2, 255]), null, new Uint8Array([])],
          spans: ['1 day', '24:00:00', null],
          clocks: ['10:00:00', '24:00:00'],
          addrs: ['10.0.0.1', '::1', '10.0.0.0/8'],
          handles: ['Alice', 'b"c\\d'],
          counts: [3, 4],
          ints: [1, 2],
          grid: [[1, 2], [3, 4]],
          ip: '10.0.0.1',
          net: '10.0.0.0/8',
        };
        const keys = Object.keys(data).filter((key) => key !== 'id');
        const select = Object.fromEntries(keys.map((key) => [key, true]));
        const created = await client.list.create({ data, select });
        const direct = await client.list.findOne({ where: { id: 1 }, select });
        const sub = live(client.list.findOne({
          where: { id: 1 },
          select,
          subscribe: true,
        }));
        await dataAfter(sub, 0);
        sub.destroy();
        const raw = (await admin`select * from lists where id = 1`)[0];
        for (const key of keys) {
          assertSame(
            show(created[key]),
            show(direct[key]),
            `${key}: the mutation's row`,
          );
          assertSame(
            show(sub.seenData[0][key]),
            show(direct[key]),
            `${key}: live`,
          );
        }
        assertSame(direct.moods, ['calm', null, 'loud'], 'enum labels');
        assertSame(
          direct.days.map((day: Date | null) => day?.toISOString() ?? null),
          ['2026-01-01T00:00:00.000Z', null],
          'dates',
        );
        assertSame(
          direct.naive[0].toISOString(),
          '2026-03-01T10:00:00.000Z',
          'naive',
        );
        assertSame(direct.prices, data.prices, 'decimals as text, exact');
        assertSame(direct.docs, data.docs, 'documents');
        assertSame(direct.plain, data.plain, 'json documents');
        assert(
          direct.files[0] instanceof Uint8Array && direct.files[1] === null,
          'bytes',
        );
        assertSame(direct.spans, ['1 day', '24:00:00', null], 'intervals');
        assertSame(
          direct.addrs,
          ['10.0.0.1', '::1', '10.0.0.0/8'],
          'inet text',
        );
        assertSame(direct.handles, data.handles, 'citext');
        assertSame(direct.counts, [3, 4], 'a domain element is its base');
        assertSame(direct.ints, [1, 2], 'a domain over an array (B369)');
        assertSame(direct.grid, [[1, 2], [3, 4]], 'int[][] (B376)');
        // The raw driver parses the same arrays (by OID).
        assertSame(raw.moods, direct.moods, 'raw enum list');
        assertSame(raw.prices, direct.prices, 'raw decimals');
        assertSame(raw.grid, direct.grid, 'raw grid');

        const filters: [string, Loose][] = [
          ['moods', { contains: ['calm'] }],
          ['days', { contains: [new Date('2026-01-01T00:00:00Z')] }],
          ['prices', { contains: ['1.1'] }],
          ['docs', { contains: [{ a: [1, 2] }] }],
          ['files', { contains: [new Uint8Array([1, 2, 255])] }],
          ['spans', { contains: ['24 hours'] }],
          ['addrs', { contains: ['10.0.0.1'] }],
          ['handles', { contains: ['alice'] }],
          ['counts', { eq: [3, 4] }],
          ['ints', { contains: [2] }],
          ['grid', { contains: [[4]] }],
          ['stamps', { eq: direct.stamps }],
        ];
        for (const [key, condition] of filters) {
          const found = await client.list.findMany({
            where: { [key]: condition },
            select: { id: true },
          });
          assertSame(found.length, 1, `${key} filters`);
        }
        const updated = await client.list.update({
          where: { id: 1 },
          data: {
            moods: { push: 'calm', remove: 'loud' },
            docs: { remove: { a: [1, 2] }, push: [[5]] },
            days: { push: new Date('2027-01-01T00:00:00Z') },
            files: { remove: new Uint8Array([]) },
            ints: { push: [7] },
            counts: { push: 5 },
          },
          select: {
            moods: true,
            docs: true,
            days: true,
            files: true,
            ints: true,
            counts: true,
          },
        });
        assertSame(updated.moods, ['calm', null, 'calm'], 'enum push/remove');
        assertSame(updated.docs.at(-1), [5], 'a pushed array document');
        assertSame(updated.docs.length, 6, 'one removed, one pushed');
        assertSame(updated.days.length, 3, 'a date pushed');
        assertSame(updated.files.length, 2, 'the empty bytes removed');
        assertSame(updated.ints, [1, 2, 7], 'a domain over an array pushes');
        assertSame(updated.counts, [3, 4, 5], 'a domain element pushes');
        const many = await client.list.createMany({
          data: [
            {
              id: 2,
              ...Object.fromEntries(
                keys.map((key) => [key, (data as Loose)[key]]),
              ),
            },
            { id: 3, docs: [{ z: 1 }], ints: [9] },
          ],
        });
        assertSame(many, 2, 'createMany');
        const batch = await client.list.findOne({
          where: { id: 2 },
          select,
        });
        for (const key of keys) {
          assertSame(show(batch[key]), show(direct[key]), `${key}: createMany`);
        }
        let refused: Loose;
        try {
          await client.list.create({ data: { id: 9, days: ['nope'] } });
        } catch (error) {
          refused = error;
        }
        assert(
          refused instanceof CosmoError &&
            refused.message.includes('data.days[0]'),
          `an element is checked by its family: ${refused?.message}`,
        );
      });

      await t.step('B368: lists through the JSON transport', async () => {
        const select = {
          moods: true,
          days: true,
          prices: true,
          files: true,
          docs: true,
          grid: true,
          ip: true,
        };
        const direct = await client.list.findMany({
          where: { id: { in: [1, 2] } },
          orderBy: { id: 'asc' },
          select,
        });
        const sub = live(client.list.findMany({
          where: { id: { in: [1, 2] } },
          orderBy: { id: 'asc' },
          select,
          pageSize: 5,
          subscribe: true,
        }));
        await dataAfter(sub, 0);
        sub.destroy();
        assertSame(show(sub.seenData[0].data), show(direct), 'live page rows');
        const groups = await client.list.groupBy({
          by: ['moods'],
          _count: true,
          orderBy: { moods: 'asc' },
        });
        assert(groups.length >= 2, 'groups by an enum list');
      });

      await t.step('B375: an inet reads as Postgres prints it', async () => {
        const row = await client.list.findOne({
          where: { id: 1 },
          select: { ip: true, net: true },
        });
        assertSame(row, { ip: '10.0.0.1', net: '10.0.0.0/8' }, 'no /32');
        const found = await client.list.findMany({
          where: { ip: row.ip },
          select: { id: true },
        });
        assertSame(found.length, 2, 'the read value finds its rows');
        const agg = await client.list.aggregate({ _max: { ip: true } });
        assertSame(agg._max.ip, '10.0.0.1', 'and aggregates the same way');
        const empty = await client.list.findOne({
          where: { id: 3 },
          select: { ip: true },
        });
        assertSame(empty.ip, null, 'a NULL stays NULL');
      });

      await t.step('B374: equality on a type with no `=`', async () => {
        for (
          const where of [
            { spot: { eq: '(1,2)' } },
            { spot: '(1,2)' },
            { spot: { neq: '(1,2)' } },
            { spot: { in: ['(1,2)'] } },
            { spot: { notIn: ['(1,2)'] } },
            { spots: { eq: '{}' } },
            { plain: { contains: [{ b: 1 }] } },
          ]
        ) {
          let refused: Loose;
          try {
            await client.list.findMany({ where });
          } catch (error) {
            refused = error;
          }
          assert(
            refused instanceof CosmoError &&
              refused.message.includes('Postgres has no equality operator'),
            `${JSON.stringify(where)}: ${refused?.message}`,
          );
        }
        assertSame(
          (await client.list.findMany({ where: { spot: { isNull: true } } }))
            .length,
          3,
          'isNull still filters',
        );
      });

      await t.step('B376: pull types int[][] as a list of arrays', async () => {
        const base = readFileSync(join(dir, 'models.base.ts'), 'utf8');
        assert(
          base.includes('grid: Nullable<ScalarList<number[]>>;'),
          'grid is ScalarList<number[]>',
        );
        assert(
          base.includes('moods: Nullable<ScalarList<Enum<Mood>>>;'),
          'an enum list',
        );
        assert(
          base.includes('plain: Nullable<ScalarList<JsonPure>>;') &&
            base.includes('files: Nullable<ScalarList<Bytes>>;') &&
            base.includes('days: Nullable<ScalarList<Date>>;') &&
            base.includes('prices: Nullable<ScalarList<Decimal>>;') &&
            base.includes("spots: Nullable<Opaque<'point[]'>>;"),
          `the other families:\n${base}`,
        );
        assertSame(metadata.models.list.columns.grid.dims, 2, 'dims recorded');
        const classes = await runCli([
          'generate',
          '--url',
          url,
          '--base',
          join(dir, 'models.base.ts'),
          '--entry',
          join(dir, 'models.ts'),
          '--import',
          importSourceFor(dir),
          '--metadata',
          join(dir, 'cosmo.metadata.ts'),
          '--classes',
          join(dir, 'classes.ts'),
        ]);
        assert(classes.code === 0, `generate --classes: ${classes.err}`);
        const emitted = readFileSync(join(dir, 'classes.ts'), 'utf8');
        for (
          const line of [
            'declare grid: number[][] | null;',
            'declare moods: Mood[] | null;',
            'declare days: Date[] | null;',
            'declare files: Uint8Array[] | null;',
          ]
        ) assert(emitted.includes(line), `classes: ${line}\n${emitted}`);
      });

      await t.step('B367: a composite RESTRICT key is referenced', async () => {
        let error: Loose;
        try {
          await client.parent.delete({ where: { a: 1, b: 1 } });
        } catch (caught) {
          error = caught;
        }
        assert(
          error instanceof ForeignKeyError,
          `a ForeignKeyError, got ${error?.constructor?.name}: ${error?.message}`,
        );
        assertSame(
          [error.code, error.kind, error.model, error.columns],
          ['23001', 'referenced', 'kid', ['a', 'b']],
          'fields',
        );
      });
    } finally {
      await client.$disconnect();
      await sql.end();
      await admin.end();
      rmSync(dir, { recursive: true });
    }
  });
});
