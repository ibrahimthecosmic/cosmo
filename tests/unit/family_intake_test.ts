// Values by decode family (backlog B138, B139, B141, B142, B144; the third
// 2026-09-28 assessment). The driver serializes a parameter by the type
// Postgres infers and accepts anything — `'true'` bound `false`, `5n` into a
// text column its digits, a `Date` on a `date` column a `timestamptz` the
// server shifted by its `TimeZone`. Every family × every wrong shape here is
// a CosmoError before the statement exists, so no row reaches Postgres; the
// right shapes bind as the compiled text shows.
import { test } from '../runtime.ts';
import { assert, assertEq, schemaFor } from './util.ts';
import { createClient } from '../../src/client/mod.ts';
import { CosmoError } from '../../src/client/errors.ts';
import { decoderFor, numberDecoder } from '../../src/client/decode.ts';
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
  flags: column('flags', 'boolean[]', 'scalarList:boolean'),
  days: column('days', 'date[]', 'scalarList:date'),
  stay: column('stay', 'daterange', 'range:date'),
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
  version: 1,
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
    'cosmo: `data.flag`: a `boolean` column takes true or false, got 1 (specs/mutation-payloads.md)',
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
    'cosmo: `data.flags[1]`: a `boolean[]` column takes true or false, got "x" (specs/mutation-payloads.md)',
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
    'cosmo: `data.blob`: a `bytea` column takes bytes (a Uint8Array), got "zz" (specs/mutation-payloads.md)',
    'bytea takes bytes only',
  );
  assertEq(
    refused(
      () => client.row.create({ data: { day: 'yesterday' } }).toSQL(),
      'day',
    ),
    'cosmo: `data.day`: a `date` column takes a Date or a date string, got "yesterday" (specs/mutation-payloads.md)',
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
      '"t0"."local" >= $1::timestamp(3) without time zone',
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
  // timestamptz: an instant, bound as the driver binds it.
  compiled = sql({ where: { at: jul }, select: { id: true } });
  assert(compiled.text.endsWith('"t0"."at" = $1'), `tstz: ${compiled.text}`);
  assertEq(compiled.params, [jul], 'a Date');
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
      'set "day" = $2::date, "local" = $3::timestamp(3) without time zone, "at" = $4::timestamp with time zone, "days" = array_remove("u2"."days", $5::date)',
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
    'cosmo: label.id (integer in the metadata artifact) decodes as a number, but the database sent no value for this column — a connection shared by a pooler that does not keep prepared statements? (docs/deployment.md)',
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
