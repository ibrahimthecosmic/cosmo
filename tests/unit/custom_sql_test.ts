// CustomSql operands (B341) and aggregates (B349): an expression has no
// column type of its own — the artifact's `pgType` for one is empty — so
// every cast comes from its carrier, a Date operand binds as `unknown` for
// Postgres to read as the expression's own type, and the expression is
// parenthesised before anything follows it. No Postgres: the pins are the
// statement text and the type each parameter is bound with.
import { test } from '../runtime.ts';
import {
  assert,
  assertEq,
  assertSql,
  ctx,
  METADATA,
  render,
  schemaFor,
} from './util.ts';
import { compileFindMany } from '../../src/client/compile.ts';
import { compileAggregate, compileGroupBy } from '../../src/client/agg.ts';
import type { CosmoMetadata } from '../../src/types/metadata.ts';
import type { RuntimeCustomConfig } from '../../src/client/schema.ts';
import type { Sql } from 'postgres';

type Rec = Record<string, unknown>;

const CARRIERS: Record<string, [string, string]> = {
  label: ['string', `name || '!'`],
  score: ['number', `char_length(name) * 2`],
  big: ['bigint', `id::int8 * 10`],
  flag: ['boolean', `id > 1`],
  day: ['date', `created_at + 1 * interval '1 day'`],
};

/** The unit fixture's users with one argless CustomSql column per carrier,
 * spelled as `generate` writes them (`pgType: ''`). */
function schema() {
  const metadata: CosmoMetadata = structuredClone(METADATA);
  const columns = metadata.models.user.columns as Rec;
  const expressions: Rec = {};
  for (const [prop, [decode, text]] of Object.entries(CARRIERS)) {
    columns[prop] = {
      column: prop,
      pgType: '',
      decode,
      nullable: false,
      auto: false,
      generated: false,
      custom: 'sql',
    };
    expressions[prop] = {
      pure: true,
      sql: (sql: Sql) => sql.unsafe(text),
    };
  }
  return schemaFor(metadata, {
    user: { expressions },
  } as unknown as RuntimeCustomConfig);
}

const SCHEMA = schema();

function find(query: Rec) {
  return render(
    compileFindMany(ctx({ schema: SCHEMA }), SCHEMA.models.user, {
      select: { id: true },
      ...query,
    }).statement,
  );
}

/** The WHERE clause of a findMany over `where`. */
function where(where: Rec) {
  const { text, params, types } = find({ where });
  const clause = text.slice(text.indexOf(' where ') + 7);
  return { clause, params, types };
}

const UNKNOWN = 705;

test('CustomSql: every operator compiles with the carrier cast (B341)', () => {
  const pins: [Rec, string][] = [
    [{ label: { in: ['a', 'b'] } }, `(name || '!') = any($1::text[])`],
    [{ label: { notIn: ['a'] } }, `not ((name || '!') = any($1::text[]))`],
    [{ label: 'a' }, `(name || '!') = $1`],
    [{ label: { contains: 'a' } }, `(name || '!') like $1`],
    [
      { score: { in: [1, 2.5] } },
      `(char_length(name) * 2) = any($1::float8[])`,
    ],
    [{ score: { gt: 2.5 } }, `(char_length(name) * 2) > $1::float8`],
    [{ score: 4 }, `(char_length(name) * 2) = $1::float8`],
    [{ big: { in: [1n] } }, `(id::int8 * 10) = any($1::int8[])`],
    [{ big: { gte: 10n } }, `(id::int8 * 10) >= $1`],
    [{ flag: { neq: true } }, `(id > 1) <> $1`],
    [{ flag: true }, `(id > 1) = $1`],
  ];
  for (const [filter, expected] of pins) {
    const { clause } = where(filter);
    assertEq(clause, expected, expected);
  }
});

test('CustomSql: a Date operand binds as unknown, uncast, for every operator (B341)', () => {
  const day = new Date('2012-09-01T00:00:00.000Z');
  const expr = `(created_at + 1 * interval '1 day')`;
  for (const op of ['eq', 'neq', 'gt', 'gte', 'lt', 'lte']) {
    const { clause, params, types } = where({ day: { [op]: day } });
    assert(
      !clause.includes('::'),
      `${op}: no cast on the operand (was \`$1::\`): ${clause}`,
    );
    assert(clause.startsWith(expr), `${op}: the expression, parenthesised`);
    assertEq(params, ['2012-09-01T00:00:00.000Z'], `${op}: the exact instant`);
    assertEq(types, [UNKNOWN], `${op}: typed unknown`);
  }
  const shorthand = where({ day });
  assertEq(shorthand.clause, `${expr} = $1`, 'the plain-value shorthand');
  const text = where({ day: { gte: '2012-09-01 10:00' } });
  assertEq(
    text.params,
    ['2012-09-01 10:00'],
    "a string is the expression's own parse",
  );
  const list = where({ day: { in: [day, '2012-09-02'] } });
  assertEq(list.clause, `${expr} = any($1)`, 'an in list, uncast');
  assertEq(
    list.params,
    ['{"2012-09-01T00:00:00.000Z","2012-09-02"}'],
    'its literal',
  );
  assertEq(list.types, [UNKNOWN], 'the list typed unknown too');
  const none = where({ day: { notIn: [day] } });
  assertEq(none.clause, `not (${expr} = any($1))`, 'notIn');
});

test('CustomSql: the projection and order cast after the parenthesised expression (B341)', () => {
  const { text } = find({
    select: { id: true, day: true },
    orderBy: { day: 'desc' },
  });
  assert(
    text.includes(`(created_at + 1 * interval '1 day')::text as "day"`),
    `the decode's cast binds to the whole expression: ${text}`,
  );
  assert(
    text.includes(`order by (created_at + 1 * interval '1 day') desc`),
    'ordered by it',
  );
});

test('CustomSql: argless expressions aggregate by their carrier (B349)', () => {
  const aggregate = compileAggregate(
    ctx({ schema: SCHEMA }),
    SCHEMA.models.user,
    {
      _sum: { score: true, big: true },
      _avg: { score: true },
      _min: { label: true, day: true },
    },
  );
  assertSql(
    aggregate.statement,
    'select avg((char_length(name) * 2))::float8 as "__a0", sum((char_length(name) * 2))::float8 as "__a1", ' +
      'sum((id::int8 * 10)) as "__a2", min((name || \'!\')) as "__a3", ' +
      'min((created_at + 1 * interval \'1 day\'))::text as "__a4" from "public"."users" as "t0"',
    [],
    'aggregate',
  );
  assertEq(
    aggregate.assemble({
      __a0: 3,
      __a1: 6,
      __a2: '30',
      __a3: 'a!',
      __a4: '2012-09-02 00:00:00',
    }),
    {
      _avg: { score: 3 },
      _sum: { score: 6, big: 30n },
      _min: { label: 'a!', day: new Date('2012-09-02T00:00:00.000Z') },
    },
    'decoded like a real column of the carrier',
  );
  const grouped = render(
    compileGroupBy(ctx({ schema: SCHEMA }), SCHEMA.models.user, {
      by: ['day'],
      _sum: { score: true },
      having: { _sum: { score: { gt: 2 } } },
      orderBy: { _sum: { score: 'desc' } },
    }).statement,
  );
  assert(
    grouped.text.includes(
      `group by (created_at + 1 * interval '1 day')`,
    ),
    `grouped by the expression: ${grouped.text}`,
  );
  assert(
    grouped.text.includes(`having sum((char_length(name) * 2))::float8 > $1`),
    `having over its sum: ${grouped.text}`,
  );
});
