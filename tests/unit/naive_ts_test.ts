// Naive timestamps (specs/scalars.md "Naive timestamps", B107): a
// `timestamp without time zone` value is the `Date` whose UTC wall clock it
// is, on every host. Natively the column reads as text (the driver's parser
// would take it as host-local time) and cosmo decodes it; on the JSON
// transport jsonb already carries the text.
import { test } from '../runtime.ts';
import { assertEq, assertSql, ctx, schemaFor } from './util.ts';
import { compileFindMany } from '../../src/client/compile.ts';
import { compileAggregate, compileGroupBy } from '../../src/client/agg.ts';
import { decodeRow, parseRange } from '../../src/client/decode.ts';
import type { CosmoMetadata } from '../../src/types/metadata.ts';

const column = (name: string, pgType: string, decode: string) => ({
  column: name,
  pgType,
  decode,
  nullable: true,
  auto: false,
  generated: false,
});

const metadata = {
  version: 2,
  generatedBy: 'test',
  sourceHash: 'naive-ts',
  models: {
    schedule: {
      table: 'schedules',
      schema: 'public',
      kind: 'table',
      columns: { id: { ...column('id', 'integer', 'number'), auto: true } },
      primaryKey: ['id'],
      uniques: {},
      relations: {
        events: {
          kind: 'hasMany',
          target: 'event',
          pairs: [['id', 'scheduleId']],
        },
      },
      replicaIdentity: 'default',
    },
    event: {
      table: 'events',
      schema: 'public',
      kind: 'table',
      columns: {
        id: { ...column('id', 'integer', 'number'), auto: true },
        scheduleId: column('schedule_id', 'integer', 'number'),
        at: column('at', 'timestamp without time zone', 'date'),
        atMs: column('at_ms', 'timestamp(3) without time zone', 'date'),
        atTz: column('at_tz', 'timestamp with time zone', 'date'),
        times: column(
          'times',
          'timestamp without time zone[]',
          'scalarList:date',
        ),
        window: column('window', 'tsrange', 'range:ts'),
      },
      primaryKey: ['id'],
      uniques: {},
      relations: {},
      replicaIdentity: 'default',
    },
  },
  enums: {},
} as unknown as CosmoMetadata;

const schema = schemaFor(metadata);
const utc = (iso: string) => new Date(`${iso}Z`);

test('naive ts: the native projection reads text and decodes it as UTC', () => {
  const compiled = compileFindMany(ctx({ schema }), schema.models.event, {
    select: { at: true, atMs: true, atTz: true, times: true, window: true },
  });
  assertSql(
    compiled.statement,
    'select "t0"."at"::text as "at", "t0"."at_ms"::text as "atMs", ' +
      '"t0"."at_tz"::text as "atTz", "t0"."times"::text[] as "times", ' +
      '"t0"."window" as "window" from "public"."events" as "t0"',
    [],
    'native projection',
  );
  const row = decodeRow(compiled.plan, {
    at: '2026-03-01 10:00:00',
    atMs: '2026-03-01 10:00:00.123',
    atTz: '2026-03-01 12:00:00+02',
    times: ['2026-03-01 10:00:00', null, '2026-03-02 00:00:00.5'],
    window: '["2026-03-01 10:00:00","2026-03-01 12:00:00")',
  });
  assertEq(row.at, utc('2026-03-01T10:00:00'), 'naive');
  assertEq(row.atMs, utc('2026-03-01T10:00:00.123'), 'with a precision');
  // A timestamptz reads as text too, for its microseconds (B146).
  assertEq(row.atTz, new Date('2026-03-01T10:00:00Z'), 'timestamptz');
  assertEq(
    row.times,
    [utc('2026-03-01T10:00:00'), null, utc('2026-03-02T00:00:00.5')],
    'a naive list',
  );
  assertEq(
    row.window,
    {
      lower: utc('2026-03-01T10:00:00'),
      upper: utc('2026-03-01T12:00:00'),
      bounds: '[)',
    },
    'a tsrange bound',
  );
  const edges = decodeRow(compiled.plan, {
    at: 'infinity',
    atMs: '2026-03-01 10:00:00 BC',
    atTz: '-infinity',
    times: ['infinity'],
    window: null,
  });
  // `infinity` is JavaScript's latest Date, `-infinity` its earliest (B148);
  // a BC date is its astronomical year (B191).
  assertEq((edges.at as Date).getTime(), 8.64e15, 'infinity');
  assertEq((edges.atTz as Date).getTime(), -8.64e15, '-infinity');
  assertEq((edges.times as Date[])[0].getTime(), 8.64e15, 'in a list');
  assertEq(
    (edges.atMs as Date).toISOString(),
    '-002025-03-01T10:00:00.000Z',
    'BC: 2026 BC is year -2025',
  );
  const none = decodeRow(compiled.plan, {
    at: null,
    atMs: null,
    atTz: null,
    times: null,
    window: null,
  });
  assertEq(none.times, null, 'null list');
});

test('naive ts: the JSON transport appends the zone jsonb leaves off', () => {
  const compiled = compileFindMany(ctx({ schema }), schema.models.schedule, {
    select: {
      id: true,
      events: { select: { at: true, atTz: true, times: true } },
    },
  });
  const row = decodeRow(compiled.plan, {
    id: 1,
    events: [{
      at: '2026-03-01T10:00:00',
      atTz: '2026-03-01T10:00:00+00:00',
      times: ['2026-03-01T10:00:00.25', null],
    }],
  });
  assertEq(
    row.events,
    [{
      at: utc('2026-03-01T10:00:00'),
      atTz: utc('2026-03-01T10:00:00'),
      times: [utc('2026-03-01T10:00:00.25'), null],
    }],
    'nested naive values',
  );
});

test('naive ts: an aggregate and a group key read as text too', () => {
  const aggregate = compileAggregate(ctx({ schema }), schema.models.event, {
    _min: { at: true },
    _max: { atTz: true },
  });
  assertSql(
    aggregate.statement,
    'select min("t0"."at")::text as "__a0", max("t0"."at_tz")::text as "__a1" ' +
      'from "public"."events" as "t0"',
    [],
    'min of a naive column, as text',
  );
  assertEq(
    aggregate.assemble({ __a0: '2026-03-01 10:00:00', __a1: null }),
    { _min: { at: utc('2026-03-01T10:00:00') }, _max: { atTz: null } },
    'decoded as UTC',
  );
  // Grouped by the column, so an order or a `having` on it reads a grouped
  // column; projected as text.
  const grouped = compileGroupBy(ctx({ schema }), schema.models.event, {
    by: ['at'],
    _count: true,
    having: { at: { gt: new Date('2026-01-01T00:00:00Z') } },
    orderBy: { at: 'desc' },
  });
  assertSql(
    grouped.statement,
    'select "t0"."at"::text as "at", count(*) as "__a0" from "public"."events" as "t0" ' +
      'group by "t0"."at" having "t0"."at" > $1::timestamp without time zone order by "t0"."at" desc',
    // Zone-free text of the Date's UTC wall clock (B138).
    ['2026-01-01 00:00:00.000'],
    'group key',
  );
  assertEq(
    grouped.assemble({ at: '2026-03-01 10:00:00', __a0: '1' }),
    { _count: 1, at: utc('2026-03-01T10:00:00') },
    'group key decoded as UTC',
  );
});

test('naive ts: a ts range bound is UTC, a tstz bound keeps its offset', () => {
  assertEq(
    parseRange('ts', '["2026-03-01 10:00:00",infinity)'),
    // An `infinity` bound is the latest Date (B148).
    {
      lower: utc('2026-03-01T10:00:00'),
      upper: new Date(8.64e15),
      bounds: '[)',
    },
    'ts',
  );
  assertEq(
    parseRange('tstz', '["2026-03-01 10:00:00+02",)'),
    { lower: new Date('2026-03-01T08:00:00Z'), upper: null, bounds: '[)' },
    'tstz',
  );
});
