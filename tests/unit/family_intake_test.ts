// Values by decode family (backlog B138, B139, B141, B142, B144; the third
// 2026-09-28 assessment). The driver serializes a parameter by the type
// Postgres infers and accepts anything — `'true'` bound `false`, `5n` into a
// text column its digits, a `Date` on a `date` column a `timestamptz` the
// server shifted by its `TimeZone`. Every family × every wrong shape here is
// a CosmoError before the statement exists, so no row reaches Postgres; the
// right shapes bind as the compiled text shows.
import { test } from '../runtime.ts';
import { deepStrictEqual } from 'node:assert/strict';
import { inspect, isDeepStrictEqual } from 'node:util';
import { assert, assertEq, schemaFor } from './util.ts';
import { createClient } from '../../src/client/mod.ts';
import { CosmoError } from '../../src/client/errors.ts';
import {
  copyShared,
  dayText,
  decoderFor,
  microsOf,
  naiveTimestamp,
  numberDecoder,
  parseRange,
  timestampText,
} from '../../src/client/decode.ts';
import { normalizeEq, queryEqKey } from '../../src/client/footprint.ts';
import {
  settingsCheck,
  settingsDifferences,
} from '../../src/client/settings.ts';
import type {
  ColumnMeta,
  CosmoMetadata,
  DecodeFamily,
} from '../../src/types/metadata.ts';
import type { Sql } from 'postgres';

type Rec = Record<string, unknown>;

const column = (
  name: string,
  pgType: string,
  decode: DecodeFamily,
  extra: Partial<ColumnMeta> = {},
): ColumnMeta => ({
  column: name,
  pgType,
  decode,
  nullable: true,
  auto: false,
  generated: false,
  ...extra,
});

const COLUMNS: Record<string, ColumnMeta> = {
  id: column('id', 'integer', 'number', { nullable: false, auto: true }),
  num: column('num', 'integer', 'number'),
  ratio: column('ratio', 'double precision', 'number'),
  big: column('big', 'bigint', 'bigint'),
  dec: column('dec', 'numeric', 'decimal'),
  text: column('text', 'text', 'string'),
  flag: column('flag', 'boolean', 'boolean'),
  day: column('day', 'date', 'date'),
  local: column('local', 'timestamp(3) without time zone', 'date'),
  at: column('at', 'timestamp with time zone', 'date'),
  blob: column('blob', 'bytea', 'bytes'),
  span: column('span', 'interval', 'interval'),
  clock: column('clock', 'time without time zone', 'time'),
  uid: column('uid', 'uuid', 'uuid'),
  mood: column('mood', 'mood', 'enum:mood', { cast: 'public.mood' }),
  handle: column('handle', 'citext', 'opaque', {
    cast: 'public.citext',
    eqSchema: 'public',
  }),
  alias: column('alias', 'citext', 'opaque', {
    cast: 'public.citext',
    eqSchema: 'public',
  }),
  doc: column('doc', 'jsonb', 'json'),
  plain: column('plain', 'json', 'json'),
  moods: column('moods', 'mood[]', 'opaque'),
  nums: column('nums', 'integer[]', 'scalarList:number'),
  flags: column('flags', 'boolean[]', 'scalarList:boolean'),
  days: column('days', 'date[]', 'scalarList:date'),
  stay: column('stay', 'daterange', 'range:date'),
  period: column('period', 'tstzrange', 'range:tstz'),
  spot: column('spot', 'geography(Point,4326)', 'geography', {
    cast: 'public.geography(Point,4326)',
    srid: 4326,
  }),
  near: column('near', 'vector(3)', 'vector', {
    cast: 'public.vector(3)',
    dims: 3,
  }),
};

const METADATA: CosmoMetadata = {
  version: 2,
  generatedBy: 'test',
  sourceHash: '',
  models: {
    row: {
      table: 'rows',
      schema: 'public',
      kind: 'table',
      columns: COLUMNS,
      primaryKey: ['id'],
      uniques: {},
      relations: {},
      replicaIdentity: 'default',
    },
  },
  enums: {
    mood: {
      kind: 'enum',
      pgName: 'mood',
      schema: 'public',
      members: ['calm', 'loud'],
    },
  },
  extensions: { postgis: 'gis', vector: 'public' },
};

type Compiled = { toSQL(): { text: string; params: unknown[] } };
type Untyped = Record<string, Record<string, (query: Rec) => Compiled>>;

const build = (statements: false | number) =>
  createClient({
    connection: 'postgres://unit:unit@127.0.0.1:1/unit',
    metadata: METADATA,
    cache: { statements },
  } as never) as unknown as Untyped;

const client = build(false);

function refused(run: () => unknown, label: string): string {
  try {
    run();
  } catch (error) {
    assert(
      error instanceof CosmoError,
      `${label}: expected a CosmoError, got ${String(error)}`,
    );
    return (error as Error).message;
  }
  throw new Error(`${label}: compiled`);
}

const WRONG: [string, () => unknown][] = [
  ['an object', () => ({ a: 1 })],
  ['an array', () => [1]],
  ['true', () => true],
  ['5n', () => 5n],
  ['NaN', () => NaN],
  ['a function', () => () => 1],
  ['"zz"', () => 'zz'],
  ['a Date', () => new Date('2026-01-01T00:00:00Z')],
  ['bytes', () => new Uint8Array([1])],
];

/** The wrong shapes each family takes after all. */
const TAKES: Record<string, string[]> = {
  num: ['5n', 'NaN', '"zz"'],
  big: ['5n', 'NaN', '"zz"'],
  dec: ['5n', 'NaN', '"zz"'],
  text: ['"zz"'],
  flag: ['true'],
  day: ['a Date'],
  local: ['a Date'],
  at: ['a Date'],
  blob: ['bytes'],
  span: ['"zz"'],
  clock: ['"zz"'],
  uid: ['"zz"'],
  mood: ['"zz"'],
  handle: ['"zz"'],
};

test('family intake: every family refuses every other carrier (B139, B144)', () => {
  let checked = 0;
  for (const [prop, takes] of Object.entries(TAKES)) {
    for (const [label, make] of WRONG) {
      if (takes.includes(label)) continue;
      for (
        const [site, run] of [
          ['filter', () => client.row.findMany({ where: { [prop]: make() } })],
          [
            'operator',
            () => client.row.findMany({ where: { [prop]: { eq: make() } } }),
          ],
          [
            'write',
            () =>
              client.row.updateMany({
                where: { id: 1 },
                data: { [prop]: make() },
              }),
          ],
          ['create', () => client.row.create({ data: { [prop]: make() } })],
        ] as const
      ) {
        refused(() => run().toSQL(), `${prop} ${site} ${label}`);
        checked++;
      }
    }
  }
  assert(checked > 300, `the table ran (${checked})`);
});

test('family intake: the messages name the path and the carrier', () => {
  assertEq(
    refused(
      () => client.row.findMany({ where: { flag: 'true' } }).toSQL(),
      'flag',
    ),
    'cosmo: row: `where.flag` expects true or false, got "true"',
    'a boolean filter (B139)',
  );
  assertEq(
    refused(
      () => client.row.updateMany({ where: {}, data: { flag: 1 } }).toSQL(),
      'flag write',
    ),
    'cosmo: `data.flag`: a `boolean` column takes true or false, got 1 (docs/postgres-types/README.md)',
    'a boolean write',
  );
  assertEq(
    refused(
      () =>
        client.row.findMany({ where: { flags: { contains: ['true'] } } })
          .toSQL(),
      'flags',
    ),
    'cosmo: row: `where.flags.contains[0]` expects true or false, got "true"',
    'a boolean list element',
  );
  assertEq(
    refused(
      () => client.row.create({ data: { flags: [true, 'x'] } }).toSQL(),
      'flags write',
    ),
    'cosmo: `data.flags[1]`: a `boolean[]` column takes true or false, got "x" (docs/postgres-types/README.md)',
    'a boolean list write',
  );
  assertEq(
    refused(
      () => client.row.findMany({ where: { num: { in: [1, true] } } }).toSQL(),
      'in',
    ),
    'cosmo: row: `where.num.in[1]` expects a number value, got true',
    'an in-list element',
  );
  assertEq(
    refused(
      () => client.row.create({ data: { blob: 'zz' } }).toSQL(),
      'blob',
    ),
    'cosmo: `data.blob`: a `bytea` column takes bytes (a Uint8Array), got "zz" (docs/postgres-types/README.md)',
    'bytea takes bytes only',
  );
  assertEq(
    refused(
      () => client.row.create({ data: { day: 'yesterday' } }).toSQL(),
      'day',
    ),
    'cosmo: `data.day`: a `date` column takes a Date or a date string, got "yesterday" (docs/postgres-types/README.md)',
    'an unparseable date write',
  );
  assertEq(
    refused(
      () => client.row.create({ data: { doc: { a: [1, { b: 2n }] } } }).toSQL(),
      'doc',
    ),
    'cosmo: `data.doc.a[1].b`: a JSON value cannot hold 2n — JSON has no bigint or function (convert it first, e.g. a bigint to a string)',
    'a bigint inside JSON',
  );
  assertEq(
    refused(
      () =>
        client.row.updateMany({
          where: {},
          data: { doc: { patch: [{ path: '.a', value: () => 1 }] } },
        }).toSQL(),
      'patch',
    ),
    'cosmo: `data.doc.patch[0].value`: a JSON value cannot hold a function — JSON has no bigint or function (convert it first, e.g. a bigint to a string)',
    'a function in a patch',
  );
  refused(
    () =>
      client.row.findMany({ where: { doc: { where: { eq: { a: 1n } } } } })
        .toSQL(),
    'a bigint in a JSON filter',
  );
  refused(
    () =>
      client.row.findMany({ where: { stay: { containsElement: true } } })
        .toSQL(),
    'a range element',
  );
  refused(
    () =>
      client.row.updateMany({ where: {}, data: { days: { push: 5n } } })
        .toSQL(),
    'a pushed element',
  );
  refused(
    () =>
      client.row.updateMany({ where: {}, data: { days: { remove: [true] } } })
        .toSQL(),
    'a removed element',
  );
  refused(
    () => client.row.findMany({ where: { near: true } }).toSQL(),
    'a vector shorthand',
  );
});

test('family intake: what each family does take', () => {
  const params = (query: Rec) =>
    client.row.findMany({ ...query, select: { id: true } }).toSQL().params;
  assertEq(
    params({ where: { num: { in: [null, 1] } } }),
    ['{NULL,"1"}'],
    'null in a list',
  );
  assertEq(
    params({ where: { num: { eq: null } } }),
    [null],
    'eq null binds null',
  );
  assertEq(
    params({ where: { day: { in: [Date.UTC(2026, 6, 1)] } } }),
    ['{"2026-07-01T00:00:00.000Z"}'],
    'epoch milliseconds in a date list',
  );
  // A Date inside a JSON value is JSON's to render (its toJSON).
  client.row.create({
    data: { doc: { at: new Date('2026-07-01T00:00:00Z'), n: [1, null] } },
  }).toSQL();
});

test('family intake: a statement-cache hit re-checks what the key masks', () => {
  const cached = build(64);
  // One shape each; the second call's values never meet a compile.
  cached.row.findMany({ where: { flag: { eq: true }, num: { in: [1] } } })
    .toSQL();
  refused(
    () =>
      cached.row.findMany({ where: { flag: { eq: false }, num: { in: [{}] } } })
        .toSQL(),
    'an in-list element on a hit',
  );
  cached.row.create({ data: { flags: [true], day: '2026-01-01' } }).toSQL();
  refused(
    () =>
      cached.row.create({ data: { flags: ['x'], day: '2026-01-01' } }).toSQL(),
    'a list element on a hit',
  );
  refused(
    () => cached.row.create({ data: { flags: [true], day: 'junk' } }).toSQL(),
    'a date string on a hit',
  );
  cached.row.create({ data: { doc: { a: 1 } } }).toSQL();
  refused(
    () => cached.row.create({ data: { doc: { a: 1n } } }).toSQL(),
    'a JSON bigint on a hit',
  );
});

// ---------------------- B150: refusals at the edges ----------------------

test('edges: equality on a json document refuses, as groupBy does (B150)', () => {
  const message = refused(
    () => client.row.findMany({ where: { plain: 'str' } }).toSQL(),
    'json shorthand',
  );
  assertEq(
    message,
    'cosmo: row: `where.plain`: Postgres has no equality operator for json (make the column jsonb, or compare inside it with `{ where: { eq } }`)',
    'the shorthand',
  );
  for (const op of ['in', 'notIn']) {
    assert(
      refused(
        () =>
          client.row.findMany({ where: { plain: { [op]: ['a'] } } }).toSQL(),
        op,
      ).includes('Postgres has no equality operator for json'),
      op,
    );
  }
  // Inside the document compares through jsonb, and jsonb has `=`.
  client.row.findMany({ where: { plain: { where: { eq: 'str' } } } }).toSQL();
  client.row.findMany({ where: { doc: 5 } }).toSQL();
  assert(
    refused(
      () => client.row.findMany({ where: { doc: { in: [1] } } }).toSQL(),
      'jsonb in',
    ).includes("unknown JSON operator 'in'"),
    'jsonb in stays an unknown operator',
  );
});

test('edges: an Opaque array column takes no in list (B150)', () => {
  for (const op of ['in', 'notIn']) {
    assertEq(
      refused(
        () =>
          client.row.findMany({ where: { moods: { [op]: ['{calm}'] } } })
            .toSQL(),
        op,
      ),
      `cosmo: row: \`where.moods.${op}\`: an array column (mood[]) takes no \`in\` / \`notIn\` list — write an \`OR\` of equalities, one per array`,
      op,
    );
  }
  const { text } = client.row.findMany({
    where: { moods: '{calm}', mood: { in: ['calm'] } },
    select: { id: true },
  }).toSQL();
  assert(
    text.includes('"t0"."moods" = $1::mood[]') &&
      text.includes('"t0"."mood" = any($2::public.mood[])'),
    `equality and a scalar Opaque list still compile: ${text}`,
  );
});

test('edges: a fraction against an integer column (B150)', () => {
  const params = (where: Rec, on = client) =>
    on.row.findMany({ where, select: { id: true } }).toSQL().params;
  // `int > 1.5` is `int > 1`; `int >= 1.5` is `int >= 2` — Postgres's own
  // numeric answer, on the column's own type (its index serves it).
  assertEq(
    params({ num: { gt: 1.5, gte: 1.5, lt: 1.5, lte: 1.5 } }),
    [1, 2, 2, 1],
    'positive',
  );
  assertEq(
    params({ num: { gt: -1.5, gte: -1.5, lt: -1.5, lte: -1.5 } }),
    [-2, -1, -1, -2],
    'negative',
  );
  assertEq(params({ big: { gt: 2.5 } }), [2], 'a bigint column');
  assertEq(params({ ratio: { gt: 1.5 } }), [1.5], 'a float is untouched');
  assertEq(params({ dec: { gt: 1.5 } }), [1.5], 'numeric is untouched');
  assertEq(params({ num: { gt: 2 } }), [2], 'a whole number as is');
  assertEq(params({ num: { gt: '1.5' } }), ['1.5'], "a string is Postgres's");
  assertEq(
    params({ nums: { length: { gt: 1.5 } } }),
    [1],
    'a derived count rounds too',
  );
  const refusals: [string, () => { toSQL(): unknown }][] = [
    ['eq', () => client.row.findMany({ where: { num: 1.5 } })],
    ['neq', () => client.row.findMany({ where: { num: { neq: 1.5 } } })],
    ['in', () => client.row.findMany({ where: { num: { in: [1, 1.5] } } })],
    ['notIn', () => client.row.findMany({ where: { num: { notIn: [1.5] } } })],
    [
      'list',
      () => client.row.findMany({ where: { nums: { contains: [1.5] } } }),
    ],
    [
      'list eq',
      () => client.row.findMany({ where: { nums: { eq: [1, 1.5] } } }),
    ],
    ['create', () => client.row.create({ data: { num: 1.5 } })],
    ['createMany', () => client.row.createMany({ data: [{ num: 1.5 }] })],
    [
      'update',
      () => client.row.updateMany({ where: { id: 1 }, data: { big: 2.5 } }),
    ],
    [
      'increment',
      () =>
        client.row.updateMany({
          where: { id: 1 },
          data: { num: { increment: 0.5 } },
        }),
    ],
    ['list write', () => client.row.create({ data: { nums: [1.5] } })],
  ];
  for (const [label, run] of refusals) {
    assert(
      refused(() => run().toSQL(), label).includes('a whole number'),
      label,
    );
  }
  assertEq(
    refused(
      () => client.row.create({ data: { num: 1.5 } }).toSQL(),
      'message',
    ),
    'cosmo: `data.num`: a `integer` column takes a whole number, got 1.5 (docs/postgres-types/README.md)',
    'the write message',
  );
  // NaN and the infinities stay Postgres's to refuse, as before.
  assertEq(params({ num: { gt: Infinity } }), [Infinity], 'Infinity');
  client.row.updateMany({ where: { id: 1 }, data: { num: { increment: 1 } } })
    .toSQL();
  client.row.updateMany({ where: { id: 1 }, data: { dec: { increment: 0.5 } } })
    .toSQL();
});

test('edges: a statement-cache hit rounds and refuses fractions (B150)', () => {
  const cached = build(64);
  const params = (where: Rec) =>
    cached.row.findMany({ where, select: { id: true } }).toSQL().params;
  assertEq(params({ num: { gt: 1, lt: 5 } }), [1, 5], 'miss');
  assertEq(params({ num: { gt: 1.5, lt: 4.5 } }), [1, 5], 'hit');
  params({ num: 1 });
  refused(() => params({ num: 1.5 }), 'eq on a hit');
  cached.row.create({ data: { num: 1 } }).toSQL();
  refused(() => cached.row.create({ data: { num: 1.5 } }).toSQL(), 'write');
  cached.row.createMany({ data: [{ num: 1 }] }).toSQL();
  refused(
    () => cached.row.createMany({ data: [{ num: 1.5 }] }).toSQL(),
    'createMany on a hit',
  );
  cached.row.updateMany({ where: { id: 1 }, data: { num: { increment: 1 } } })
    .toSQL();
  refused(
    () =>
      cached.row.updateMany({
        where: { id: 1 },
        data: { num: { increment: 0.5 } },
      }).toSQL(),
    'increment on a hit',
  );
});

// ---------------------- B147: multi-dimensional lists ----------------------

test('lists: a multi-dimensional value decodes at its leaves (B147)', () => {
  const big = decoderFor('scalarList:bigint', 'native', 'row.bigs')!;
  assertEq(big([['1', '2'], ['3', null]]), [[1n, 2n], [3n, null]], 'bigint');
  assertEq(big(['9']), [9n], 'flat as before');
  const num = decoderFor('scalarList:number', 'json', 'row.nums')!;
  assertEq(num([[1, 2], [3, 4]]), [[1, 2], [3, 4]], 'number');
  const days = decoderFor('scalarList:date', 'json', 'row.days')!;
  // A naive leaf is its UTC wall clock, as a naive column reads (B244: the
  // bare family read it as host-local time).
  assertEq(
    days([['2026-01-01T00:00:00']]),
    [[new Date('2026-01-01T00:00:00Z')]],
    'a date leaf on JSON',
  );
  // A leaf that is not the carrier is still the element decoder's refusal.
  let message = '';
  try {
    num([[{}]]);
  } catch (error) {
    message = (error as Error).message;
  }
  assert(message.includes('decodes as a number'), message);
});

test('lists: a multi-dimensional write or filter is rectangular (B147)', () => {
  const { text, params } = client.row.create({
    data: { nums: [[1, 2], [3, null]] },
  }).toSQL();
  assert(text.includes('::integer[]'), text);
  assertEq(params.includes('{{"1","2"},{"3",NULL}}'), true, 'the literal');
  assertEq(
    client.row.findMany({
      where: { nums: { eq: [[1], [2]] } },
      select: { id: true },
    }).toSQL().params,
    ['{{"1"},{"2"}}'],
    'a list operator',
  );
  assertEq(
    refused(
      () => client.row.create({ data: { nums: [[1, 2], [3]] } }).toSQL(),
      'ragged write',
    ),
    'cosmo: `data.nums[1]`: a multi-dimensional `integer[]` value is rectangular — every element at one depth is an array of the same length, or none is (docs/postgres-types/arrays.md)',
    'a ragged write',
  );
  refused(
    () => client.row.create({ data: { nums: [[1], 2] } }).toSQL(),
    'an array beside a scalar',
  );
  refused(
    () => client.row.create({ data: { nums: [[[1]], [2]] } }).toSQL(),
    'different depths',
  );
  assert(
    refused(
      () => client.row.create({ data: { nums: [[[1], [2, 3]]] } }).toSQL(),
      'ragged below the top',
    ).includes('`data.nums[0][1]`'),
    'the path reaches the element',
  );
  assertEq(
    refused(
      () => client.row.create({ data: { nums: [[1, true]] } }).toSQL(),
      'a leaf',
    ),
    'cosmo: `data.nums[0][1]`: a `integer[]` column takes a number value, got true (docs/postgres-types/README.md)',
    'a leaf is checked',
  );
  assert(
    refused(
      () =>
        client.row.findMany({ where: { nums: { eq: [[1, 2], [3]] } } })
          .toSQL(),
      'ragged filter',
    ).includes(
      '`where.nums.eq[1]` expects an element shaped like its siblings',
    ),
    'a ragged filter',
  );
  // An `in` list takes the column's scalars, never a nested list.
  refused(
    () => client.row.findMany({ where: { num: { in: [[1]] } } }).toSQL(),
    'a nested in list',
  );
});

// ---------------------- B146: microseconds ----------------------

test('microseconds: a read value keeps them, and binds them back (B146)', () => {
  const read = timestampText('2026-01-01 00:00:00.000123+00');
  assertEq(read.getTime(), Date.UTC(2026, 0, 1), 'the Date is milliseconds');
  assertEq(microsOf(read), '123', 'the digits past them ride along');
  assertEq(Object.keys(read), [], 'not among its keys');
  assertEq(JSON.stringify(read), '"2026-01-01T00:00:00.000Z"', 'JSON as ever');
  assertEq(
    microsOf(timestampText('2026-01-01 00:00:00.5+00')),
    undefined,
    'three digits or fewer carry nothing',
  );
  assertEq(
    microsOf(timestampText('2026-01-01T00:00:00.000100+02:00')),
    '100',
    "jsonb's ISO form",
  );
  const naive = naiveTimestamp('2026-01-01 00:00:00.0015');
  assertEq(microsOf(naive), '500', 'a naive value, padded');
  const params = (query: Rec) =>
    client.row.findMany({ ...query, select: { id: true } }).toSQL().params;
  assertEq(
    params({ where: { at: read } }),
    ['2026-01-01T00:00:00.000123Z'],
    'equality on a timestamptz',
  );
  assertEq(
    params({ where: { local: naive } }),
    ['2026-01-01 00:00:00.001500'],
    'equality on a naive column',
  );
  assertEq(
    params({ where: { local: read } }),
    ['2026-01-01 00:00:00.000123'],
    'a timestamptz value on a naive column: the UTC wall clock, exactly',
  );
  assertEq(
    params({ where: { at: { gt: read, in: [read, null] } } }),
    ['2026-01-01T00:00:00.000123Z', '{"2026-01-01T00:00:00.000123Z",NULL}'],
    'a keyset bound and an in list',
  );
  const range = parseRange(
    'tstz',
    '["2026-01-01 00:00:00.000001+00","2026-01-01 00:00:00.000002+00")',
  ) as { lower: Date; upper: Date };
  assertEq(range.lower.getTime(), range.upper.getTime(), 'one millisecond');
  assertEq(
    client.row.create({ data: { period: range } }).toSQL().params,
    [
      '["2026-01-01T00:00:00.000001Z","2026-01-01T00:00:00.000002Z")',
    ],
    'a µs range stays non-empty',
  );
  assertEq(
    client.row.create({ data: { at: read, local: naive } }).toSQL().params,
    ['2026-01-01T00:00:00.000123Z', '2026-01-01 00:00:00.001500'],
    'a copy',
  );
  assertEq(
    client.row.createMany({ data: [{ at: read }] }).toSQL().params,
    ['{"2026-01-01T00:00:00.000123Z"}'],
    'a createMany batch',
  );
  // A Date the app moved, or built, binds its own milliseconds.
  const moved = timestampText('2026-01-01 00:00:00.000123+00');
  moved.setTime(moved.getTime() + 1);
  assertEq(
    params({ where: { at: moved } }),
    ['2026-01-01T00:00:00.001Z'],
    'setTime drops them',
  );
  assertEq(
    params({ where: { at: new Date(read) } }),
    ['2026-01-01T00:00:00.000Z'],
    'new Date(d) drops them',
  );
  const copy = copyShared(read) as Date;
  assertEq(microsOf(copy), '123', 'the read cache copy keeps them');
});

test('microseconds: the hand parser reads what the string parse read (B146)', () => {
  const iso = (date: Date) =>
    Number.isNaN(date.getTime()) ? 'invalid' : date.toISOString();
  const zoned: [string, string][] = [
    ['2026-01-01 00:00:00+00', '2026-01-01T00:00:00.000Z'],
    ['2026-01-01T12:00:00.5+02:00', '2026-01-01T10:00:00.500Z'],
    ['2026-01-01 00:00:00.123456-05:30', '2026-01-01T05:30:00.123Z'],
    // A local-mean-time offset, which the string parse could not read.
    ['1800-01-01 00:00:00-04:56:02', '1800-01-01T04:56:02.000Z'],
    // The slow path: no offset, a year before 100, BC, five-digit years,
    // a malformed separator or offset.
    ['2026-01-01 00:00:00', iso(new Date('2026-01-01T00:00:00'))],
    ['0050-01-01 00:00:00+00', '0050-01-01T00:00:00.000Z'],
    ['0044-03-15 00:00:00+00 BC', '-000043-03-15T00:00:00.000Z'],
    ['12026-01-01 00:00:00+00', '+012026-01-01T00:00:00.000Z'],
    ['2026-01-01X00:00:00+00', 'invalid'],
    ['2026-01-01 00:00:00+1', 'invalid'],
    ['2026-xx-01 00:00:00+00', 'invalid'],
    ['2026/01/01 00:00:00+00', iso(new Date('2026/01/01T00:00:00+00:00'))],
  ];
  for (const [raw, want] of zoned) {
    assertEq(iso(timestampText(raw)), want, raw);
  }
  assertEq(
    iso(naiveTimestamp('2026-01-01 00:00:00+00')),
    'invalid',
    'a naive text never has an offset',
  );
  const early = naiveTimestamp('0050-06-01 00:00:00.000123');
  assertEq(
    [iso(early), microsOf(early)],
    ['0050-06-01T00:00:00.000Z', '123'],
    'a year before 100 is not 1950',
  );
  assertEq(iso(dayText('0050-06-01')), '0050-06-01T00:00:00.000Z', 'a day');
  assertEq(iso(dayText('2026-xx-01')), 'invalid', 'a malformed day');
  assertEq(iso(dayText('-infinity')), '-271821-04-20T00:00:00.000Z', '-inf');
  assertEq(
    microsOf(naiveTimestamp('2026-01-01T00:00:00.000')),
    undefined,
    'zeros carry nothing',
  );
  assertEq(
    microsOf(timestampText('2026-01-01 00:00:00.0001234+00')),
    '123',
    'past six digits, only three are kept',
  );
});

test('microseconds: a statement-cache hit binds them exactly (B146)', () => {
  const cached = build(64);
  const params = (at: Date) =>
    cached.row.findMany({ where: { at }, select: { id: true } }).toSQL()
      .params;
  assertEq(params(new Date(0)), ['1970-01-01T00:00:00.000Z'], 'miss');
  assertEq(
    params(timestampText('1970-01-01 00:00:00.000999+00')),
    ['1970-01-01T00:00:00.000999Z'],
    'hit',
  );
});

// ---------------------- B191: every year JavaScript holds ----------------------

test('years: BC and five digits read on every date family (B191)', () => {
  const iso = (date: Date) =>
    Number.isNaN(date.getTime()) ? 'invalid' : date.toISOString();
  const ides = timestampText('0044-03-15 18:01:40.123456+06:01:40 BC');
  assertEq(
    [iso(ides), microsOf(ides)],
    ['-000043-03-15T12:00:00.123Z', '456'],
    'a BC instant in a local-mean-time offset, microseconds kept',
  );
  const cases: [string, (raw: string) => Date, string][] = [
    // jsonb's forms: a T, the era after the offset.
    [
      '0044-03-15T18:01:40.123+06:01:40 BC',
      timestampText,
      '-000043-03-15T12:00:00.123Z',
    ],
    ['0044-03-15T12:00:00.5 BC', naiveTimestamp, '-000043-03-15T12:00:00.500Z'],
    ['0044-03-15 12:00:00.5 BC', naiveTimestamp, '-000043-03-15T12:00:00.500Z'],
    ['0044-03-15 BC', dayText, '-000043-03-15T00:00:00.000Z'],
    // 1 BC is year 0.
    ['0001-01-01 BC', dayText, '0000-01-01T00:00:00.000Z'],
    ['0001-01-01 00:00:00+00 BC', timestampText, '0000-01-01T00:00:00.000Z'],
    ['4713-01-01 BC', dayText, '-004712-01-01T00:00:00.000Z'],
    // Past 9999: never the host's zone.
    ['12345-06-01', dayText, '+012345-06-01T00:00:00.000Z'],
    ['12345-06-01 01:00:00', naiveTimestamp, '+012345-06-01T01:00:00.000Z'],
    [
      '12345-06-01T06:00:00+06:00',
      timestampText,
      '+012345-06-01T00:00:00.000Z',
    ],
    [
      '12345-06-01T00:00:00-05:30',
      timestampText,
      '+012345-06-01T05:30:00.000Z',
    ],
    [
      '0044-03-15T12:00:00.123Z BC',
      timestampText,
      '-000043-03-15T12:00:00.123Z',
    ],
    ['294276-12-31 00:00:00.000001', naiveTimestamp, 'invalid'],
    // Past JavaScript's range: Invalid, as before.
    ['294276-12-31 00:00:00', naiveTimestamp, 'invalid'],
    ['5874897-12-31', dayText, 'invalid'],
    // The wrong kind of text for the family.
    ['12345-06-01 00:00:00', timestampText, 'invalid'],
    ['12345-06-01 00:00:00+00', naiveTimestamp, 'invalid'],
    ['12345-06-01 00:00:00', dayText, 'invalid'],
    ['12345-06-01 BC AD', dayText, 'invalid'],
  ];
  for (const [raw, parse, want] of cases) {
    assertEq(iso(parse(raw)), want, `${parse.name}(${raw})`);
  }
  const bare = decoderFor('date', 'native', 'row.x')!;
  assertEq(
    [bare('0044-03-15 BC'), bare('12345-06-01')].map((d) => iso(d as Date)),
    ['-000043-03-15T00:00:00.000Z', '+012345-06-01T00:00:00.000Z'],
    'the bare family tells a day by its missing colon',
  );
  const range = parseRange(
    'tstz',
    '["0044-03-15 18:01:40+06:01:40 BC","12345-06-01 06:00:00+06")',
  ) as { lower: Date; upper: Date };
  assertEq(
    [iso(range.lower), iso(range.upper)],
    ['-000043-03-15T12:00:00.000Z', '+012345-06-01T00:00:00.000Z'],
    'range bounds',
  );
});

test('years: BC and five digits bind as Postgres spells them (B191)', () => {
  const params = (query: Rec) =>
    client.row.findMany({ ...query, select: { id: true } }).toSQL().params;
  const ides = new Date('-000043-03-15T12:00:00.123Z');
  assertEq(
    params({ where: { at: ides, local: ides, day: ides } }),
    [
      '0044-03-15T12:00:00.123Z BC',
      '0044-03-15 12:00:00.123 BC',
      '0044-03-15 BC',
    ],
    'BC on every family',
  );
  const zero = new Date('0000-01-01T00:00:00Z');
  assertEq(
    params({ where: { at: zero, day: zero } }),
    ['0001-01-01T00:00:00.000Z BC', '0001-01-01 BC'],
    'year 0 is 1 BC',
  );
  const far = new Date('+012345-06-01T00:00:00Z');
  assertEq(
    params({ where: { at: far, local: far, day: far } }),
    ['12345-06-01T00:00:00.000Z', '12345-06-01 00:00:00.000', '12345-06-01'],
    'past 9999: unpadded, no +',
  );
  assertEq(
    params({ where: { at: { in: [ides, far] } } }),
    ['{"0044-03-15T12:00:00.123Z BC","12345-06-01T00:00:00.000Z"}'],
    'in a list',
  );
  const read = timestampText('0044-03-15 12:00:00.123456+00 BC');
  assertEq(
    params({ where: { at: read, local: read } }),
    ['0044-03-15T12:00:00.123456Z BC', '0044-03-15 12:00:00.123456 BC'],
    'a BC value read with microseconds binds them back',
  );
  assertEq(
    client.row.create({ data: { period: { lower: ides, upper: far } } })
      .toSQL().params,
    ['["0044-03-15T12:00:00.123Z BC","12345-06-01T00:00:00.000Z")'],
    'a range',
  );
  assertEq(
    params({ where: { at: new Date('9999-12-31T23:59:59Z') } }),
    ['9999-12-31T23:59:59.000Z'],
    'four-digit years are ISO, as ever',
  );
});

// ---------------------- B192: the carrier is no property ----------------------

test('microseconds: the carrier is invisible to inspect and deep equality (B192)', () => {
  const read = timestampText('2026-01-02 01:04:05.123456+00');
  assertEq(microsOf(read), '456', 'carried');
  assertEq(Object.getOwnPropertySymbols(read).length, 0, 'no symbol key');
  assertEq(Object.getOwnPropertyNames(read).length, 0, 'no own property');
  const shown = inspect(read);
  assert(!/cosmo|Symbol|digits/.test(shown), `inspect: ${shown}`);
  assert(
    isDeepStrictEqual(read, new Date(read.getTime())),
    "deepStrictEqual against the app's own Date",
  );
  deepStrictEqual({ at: read }, { at: new Date('2026-01-02T01:04:05.123Z') });
  assertEq(
    microsOf(structuredClone(read)),
    undefined,
    'structuredClone drops them, as it always did',
  );
  assertEq(microsOf(copyShared(read) as Date), '456', 'copyShared keeps them');
});

// ---------------------- B148: infinity ----------------------

test('infinity: reads as the extreme Dates and binds back (B148)', () => {
  const later = decoderFor('date', 'json', 'row.at')!('infinity') as Date;
  assertEq(later.getTime(), 8.64e15, 'JSON infinity');
  assertEq(
    decoderFor('date', 'native', 'row.day')!('2026-01-01'),
    new Date('2026-01-01T00:00:00Z'),
    'a bare day',
  );
  const params = (query: Rec) =>
    client.row.findMany({ ...query, select: { id: true } }).toSQL().params;
  assertEq(
    params({ where: { at: later, local: { lt: later }, day: later } }),
    ['infinity', 'infinity', 'infinity'],
    'every date family',
  );
  assertEq(
    params({ where: { at: new Date(-8.64e15), day: '-infinity' } }),
    ['-infinity', '-infinity'],
    'a Date and a string',
  );
  assertEq(
    params({ where: { at: { in: [later] } } }),
    ['{"infinity"}'],
    'an in list',
  );
  const range = parseRange('tstz', '["2026-01-01 00:00:00+00",infinity)');
  assertEq(
    client.row.create({ data: { period: range } }).toSQL().params,
    ['["2026-01-01T00:00:00.000Z","infinity")'],
    'a range bound',
  );
  // `bounds` other than the four pairs was spliced into the literal: a
  // DataError naming `undefined`, from Postgres (B392). Refused by path, in
  // a write and in a filter.
  assertEq(
    refused(
      () =>
        client.row.create({
          data: { period: { lower: new Date(0), upper: null, bounds: "'" } },
        }).toSQL(),
      'bounds in a write',
    ),
    'cosmo: `data.period.bounds` is one of [) [] (] (), got "\'"',
    'the write',
  );
  assertEq(
    refused(
      () =>
        client.row.findMany({
          where: {
            period: {
              overlaps: { lower: new Date(0), upper: null, bounds: '[[' },
            },
          },
        }).toSQL(),
      'bounds in a filter',
    ),
    'cosmo: `where.period.overlaps.bounds` is one of [) [] (] (), got "[["',
    'the filter',
  );
  // Anything else past JavaScript's range is still an Invalid Date, refused
  // by name — a range bound too, where it was a raw RangeError.
  assertEq(
    refused(
      () =>
        client.row.create({
          data: {
            period: { lower: new Date(0), upper: new Date(NaN), bounds: '[)' },
          },
        }).toSQL(),
      'a range bound',
    ),
    "cosmo: `data.period.upper` is an Invalid Date — what cosmo reads for a date past JavaScript's range; a range bound takes a valid Date, or null for an unbounded side",
    'the write',
  );
  assert(
    refused(
      () =>
        client.row.findMany({
          where: {
            period: {
              overlaps: { lower: new Date(NaN), upper: null, bounds: '[)' },
            },
          },
        }).toSQL(),
      'a filter bound',
    ).includes('`where.period.overlaps.lower` is an Invalid Date'),
    'the filter',
  );
  assert(
    refused(
      () =>
        client.row.findMany({
          where: {
            period: {
              in: [{ lower: new Date(NaN), upper: null, bounds: '[)' }],
            },
          },
        }).toSQL(),
      'an in list bound',
    ).includes('`where.period.in[0].lower` is an Invalid Date'),
    'an in list',
  );
  assert(
    refused(
      () =>
        client.row.createMany({
          data: [{
            period: { lower: new Date(NaN), upper: null, bounds: '[)' },
          }],
        }).toSQL(),
      'a batch bound',
    ).includes('`data[0].period.lower` is an Invalid Date'),
    'a batch',
  );
});

// ---------------------- B138: zone-free dates ----------------------

test('dates: a date or naive column binds zone-free text (B138)', () => {
  const sql = (query: Rec) => client.row.findMany(query).toSQL();
  const jul = new Date('2026-07-01T12:34:56.789Z');
  let compiled = sql({ where: { day: jul }, select: { id: true } });
  assert(
    compiled.text.includes('"t0"."day" = $1::date'),
    `date eq: ${compiled.text}`,
  );
  assertEq(compiled.params, ['2026-07-01'], 'the UTC day');
  compiled = sql({ where: { local: { gte: jul } }, select: { id: true } });
  assert(
    compiled.text.includes(
      '"t0"."local" >= $1::timestamp without time zone',
    ),
    `naive gte: ${compiled.text}`,
  );
  assertEq(compiled.params, ['2026-07-01 12:34:56.789'], 'the UTC wall clock');
  compiled = sql({
    where: { local: '2026-07-01T08:00:00' },
    select: { id: true },
  });
  assertEq(compiled.params, ['2026-07-01T08:00:00'], 'a string verbatim');
  compiled = sql({
    where: { day: Date.UTC(2026, 6, 1) },
    select: { id: true },
  });
  assertEq(compiled.params, ['2026-07-01'], 'epoch milliseconds');
  // timestamptz: an instant, bound as its exact ISO text (B146).
  compiled = sql({ where: { at: jul }, select: { id: true } });
  assert(
    compiled.text.endsWith('"t0"."at" = $1::timestamp with time zone'),
    `tstz: ${compiled.text}`,
  );
  assertEq(compiled.params, ['2026-07-01T12:34:56.789Z'], 'a Date');
  compiled = sql({
    where: { stay: { containsElement: jul } },
    select: { id: true },
  });
  assertEq(compiled.params, ['2026-07-01'], 'a daterange element');
  compiled = sql({
    where: { days: { contains: [jul] } },
    select: { id: true },
  });
  assertEq(
    compiled.params,
    ['{"2026-07-01T12:34:56.789Z"}'],
    'a list literal (the server reads its day)',
  );
  const write = client.row.updateMany({
    where: { id: 1 },
    data: { day: jul, local: jul, at: jul, days: { remove: jul } },
  }).toSQL();
  assert(
    write.text.includes(
      'set "day" = $2::date, "local" = $3::timestamp without time zone, "at" = $4::timestamp with time zone, "days" = array_remove("u2"."days", $5::date)',
    ),
    `write: ${write.text}`,
  );
  assertEq(
    write.params,
    [1, '2026-07-01', '2026-07-01 12:34:56.789', jul, '2026-07-01', 1],
    'write parameters',
  );
  const batch = client.row.createMany({
    data: [{ day: jul, local: '2026-07-01 08:00' }, {
      day: '2026-07-02',
      local: jul,
    }],
  }).toSQL();
  assertEq(
    batch.params,
    [
      '{"2026-07-01","2026-07-02"}',
      '{"2026-07-01 08:00","2026-07-01 12:34:56.789"}',
    ],
    'createMany batch arrays',
  );
});

test('dates: a date-string key is its leading day, on any host (B138)', () => {
  const day = COLUMNS.day;
  assertEq(
    normalizeEq(day, '2026-07-01T23:30:00'),
    'd:2026-07-01',
    'offset-less',
  );
  assertEq(
    normalizeEq(day, '2026-07-01T23:30:00-05:00'),
    'd:2026-07-01',
    'offset',
  );
  assertEq(normalizeEq(day, '2026-07-01'), 'd:2026-07-01', 'the wire text');
  assertEq(normalizeEq(day, 'July 1'), undefined, 'anything else is unpinned');
  assertEq(
    normalizeEq(day, new Date('2026-07-01T23:30:00Z')),
    'd:2026-07-01',
    'a Date: its UTC day',
  );
});

// ---------------------- B141 / B143: decoders ----------------------

test('decode: a float column takes the non-finite strings, an integer does not (B141)', () => {
  const float = numberDecoder('user.ratio (double precision)', true)!;
  assert(Number.isNaN(float('NaN') as number), 'NaN');
  assertEq(float('Infinity'), Infinity, 'Infinity');
  assertEq(float('-Infinity'), -Infinity, '-Infinity');
  assertEq(float('41'), 41, 'the int8 drift guard still takes an integer');
  const integer = decoderFor('number', 'json', 'user.age (integer)')!;
  let message = '';
  try {
    integer('NaN');
  } catch (error) {
    message = (error as Error).message;
  }
  assert(message.includes("the column's type changed"), message);
  assertEq(
    ((decoderFor('scalarList:number', 'json', 'x', true)!)([
      'NaN',
      1,
    ]) as unknown[]).map(String),
    ['NaN', '1'],
    'a float list',
  );
  // The matcher keys a wire infinity as the filter keys it; NaN never pins.
  const ratio = COLUMNS.ratio;
  assertEq(
    normalizeEq(ratio, 'Infinity'),
    queryEqKey(ratio, Infinity),
    'Infinity',
  );
  assertEq(
    normalizeEq(ratio, '-Infinity'),
    queryEqKey(ratio, -Infinity),
    '-Infinity',
  );
  assertEq(normalizeEq(ratio, 'NaN'), undefined, 'NaN is unpinned');
});

test('decode: no value at all names the pooler, not a type change (B143)', () => {
  const decode = numberDecoder('label.id (integer in the metadata artifact)')!;
  let message = '';
  try {
    decode(undefined);
  } catch (error) {
    message = (error as Error).message;
  }
  assertEq(
    message,
    'cosmo: label.id (integer in the metadata artifact) decodes as a number, but the database sent no value for this column — a connection shared by a pooler that does not keep prepared statements? (docs/deployment/poolers.md)',
    'message',
  );
});

// ---------------------- B140: server settings ----------------------

test('settings: a non-ISO DateStyle or another IntervalStyle refuses (B140)', () => {
  const instance = (parameters?: Rec) => ({ parameters }) as unknown as Sql;
  settingsCheck([
    instance({ DateStyle: 'ISO, DMY', IntervalStyle: 'postgres' }),
    instance(),
    instance({}),
  ])();
  for (
    const [parameters, name] of [
      [{ DateStyle: 'SQL, DMY' }, 'DateStyle is "SQL, DMY"'],
      [
        { DateStyle: 'ISO', IntervalStyle: 'iso_8601' },
        'IntervalStyle is "iso_8601"',
      ],
    ] as const
  ) {
    const message = refused(
      () => settingsCheck([instance(), instance(parameters)])(),
      name,
    );
    assert(
      message.includes(name) &&
        message.includes(
          `connection: { DateStyle: 'ISO, MDY', IntervalStyle: 'postgres' }`,
        ),
      message,
    );
  }
  assertEq(settingsDifferences({ bytea: 'hex', digits: 1 }), [], 'defaults');
  assertEq(
    settingsDifferences({ bytea: 'escape', digits: -3 }).map((d) => [
      d.kind,
      d.column,
      d.expected,
      d.actual,
    ]),
    [
      ['setting', 'bytea_output', 'hex', 'escape'],
      ['setting', 'extra_float_digits', 'at least 1', '-3'],
    ],
    'both',
  );
});

// ---------------------- B142: qualified spellings ----------------------

test('qualify: casts, extension calls and operators never ride the path (B142)', () => {
  const text = (query: Rec, verb = 'findMany') =>
    client.row[verb](query).toSQL().text;
  assert(
    text({ where: { mood: { in: ['calm'] } }, select: { id: true } })
      .includes('= any($1::public.mood[])'),
    'an enum list cast',
  );
  assert(
    text({ where: { handle: 'x' }, select: { id: true } })
      .includes('"t0"."handle" operator("public".=) $1::public.citext'),
    "citext's own equality",
  );
  assert(
    text({ where: { handle: { notIn: ['x'] } }, select: { id: true } })
      .includes(
        'not ("t0"."handle" operator("public".=) any($1::public.citext[]))',
      ),
    'citext in a list',
  );
  assert(
    text({
      where: { handle: { neq: { $ref: 'alias' } } },
      select: { id: true },
    })
      .includes('"t0"."handle" operator("public".<>) "t0"."alias"'),
    'against a column',
  );
  const nullSafe = text({
    where: { handle: { $ref: 'alias', nullsEqual: true } },
    select: { id: true },
  });
  assert(
    text({
      where: { handle: { neq: { $ref: 'alias', nullsEqual: true } } },
      select: { id: true },
    }).includes('not (("t0"."handle" is null and "t0"."alias" is null) or'),
    'null-safe distinct against a column',
  );
  assert(
    nullSafe.includes(
      '(("t0"."handle" is null and "t0"."alias" is null) or coalesce("t0"."handle" operator("public".=) "t0"."alias", false))',
    ),
    `null-safe against a column: ${nullSafe}`,
  );
  const spot = text({ select: { spot: true } });
  assert(
    spot.includes('"gis".ST_AsGeoJSON("t0"."spot")') &&
      spot.includes('"gis".ST_SRID("t0"."spot"::"gis".geometry)'),
    `the GeoJSON projection: ${spot}`,
  );
  const within = text({
    where: {
      spot: {
        dWithin: { from: { type: 'Point', coordinates: [0, 0] }, distance: 1 },
      },
    },
    select: { id: true },
  });
  assert(
    within.includes(
      '"gis".ST_DWithin("t0"."spot", "gis".ST_SetSRID("gis".ST_GeomFromGeoJSON($1), $2)::"gis".geography, $3)',
    ),
    `dWithin: ${within}`,
  );
  assert(
    text({
      where: {
        spot: { bboxIntersects: { type: 'Point', coordinates: [0, 0] } },
      },
      select: { id: true },
    }).includes('operator("gis".&&)'),
    'the bbox operator',
  );
  assert(
    text({
      orderBy: {
        spot: {
          distanceFrom: { type: 'Point', coordinates: [0, 0] },
          dir: 'asc',
        },
      },
      select: { id: true },
    }).includes('"t0"."spot" operator("gis".<->) '),
    'geo distance ordering',
  );
  assert(
    text({
      orderBy: { near: { distanceFrom: [1, 0, 0], dir: 'asc' } },
      select: { id: true },
    }).includes('"t0"."near" operator("public".<->) $1::public.vector(3)'),
    'vector distance',
  );
  const write = text(
    { where: { id: 1 }, data: { mood: 'calm', handle: 'x' } },
    'updateMany',
  );
  assert(
    write.includes('"mood" = $2::public.mood') &&
      write.includes('"handle" = $3::public.citext'),
    `writes cast through the qualified name: ${write}`,
  );
  // An artifact from before B142: the spellings it always had.
  const old = createClient({
    connection: 'postgres://unit:unit@127.0.0.1:1/unit',
    metadata: {
      ...METADATA,
      extensions: undefined,
      models: {
        row: {
          ...METADATA.models.row,
          columns: Object.fromEntries(
            Object.entries(COLUMNS).map(([prop, meta]) => {
              const { cast: _cast, eqSchema: _eq, ...rest } = meta;
              return [prop, rest];
            }),
          ),
        },
      },
    },
    cache: { statements: false },
  } as never) as unknown as Untyped;
  const plain = old.row.findMany({
    where: { handle: 'x', mood: { in: ['calm'] } },
    select: { spot: true },
  }).toSQL().text;
  assert(
    plain.includes('"t0"."handle" = $1::citext') &&
      plain.includes('= any($2::mood[])') &&
      plain.includes('ST_AsGeoJSON("t0"."spot")') &&
      !plain.includes('"gis"'),
    `unqualified: ${plain}`,
  );
  // The artifact's new members are checked like the rest.
  let message = '';
  try {
    schemaFor({
      ...METADATA,
      models: {
        row: {
          ...METADATA.models.row,
          columns: { ...COLUMNS, num: { ...COLUMNS.num, cast: '' } },
        },
      },
    });
  } catch (error) {
    message = (error as Error).message;
  }
  assert(message.includes('row.num.cast must be a non-empty string'), message);
});
