// Column references unit suite (specs/column-refs.md, stages 1–5): the
// class every column compares in, the SQL a reference compiles to per
// operator family (the structured ones included) and per hop, order operands
// (a cursor's anchor, a groupBy's grouped columns), the scope chain
// (`$outer` / `$root`), every refusal, the positions that take none, JSON
// keeping the keys as data, the footprint (read sets, hop scopes, the level-3
// and shadow rules), the statement cache's shape, and references in update
// data — replacements, numeric and list ops, translated props read and
// written, the refusals, the validators'. No Postgres.
import { test } from '../runtime.ts';
import type { Fragment, Sql } from 'postgres';
import {
  assert,
  assertEq,
  assertSql,
  counters,
  ctx,
  render,
  schemaFor,
  sql,
} from './util.ts';
import { compileWhere } from '../../src/client/where.ts';
import { type Ctx, newScope, type Path } from '../../src/client/context.ts';
import { classOf } from '../../src/client/refs.ts';
import { paramCast } from '../../src/client/qualify.ts';
import { refColumnOf, refKeyOf } from '../../src/client/ref-shape.ts';
import {
  type ColumnSet,
  extractEquality,
  type Footprint,
  levelReadsShadow,
} from '../../src/client/footprint.ts';
import { compileFindMany, compileLiveList } from '../../src/client/compile.ts';
import { compileGroupBy } from '../../src/client/agg.ts';
import {
  compileCreate,
  compileUpdate,
  compileUpdateMany,
  compileUpsert,
} from '../../src/client/mutate.ts';
import { createValidators } from '../../src/client/validate.ts';
import { compileThrough, StatementCache } from '../../src/client/cache.ts';
import { CosmoError } from '../../src/client/errors.ts';
import type {
  ColumnMeta,
  CosmoMetadata,
  DecodeFamily,
  RelationMeta,
} from '../../src/types/metadata.ts';

type Rec = Record<string, unknown>;

// ---------------------- the fixture ----------------------

function col(
  column: string,
  pgType: string,
  decode: DecodeFamily,
  extra: Partial<ColumnMeta> = {},
): ColumnMeta {
  return {
    column,
    pgType,
    decode,
    nullable: true,
    auto: false,
    generated: false,
    ...extra,
  };
}

const belongsTo = (target: string, local: string): RelationMeta => ({
  kind: 'belongsTo',
  target,
  pairs: [[local, 'id']],
});

/** Orders reach a soft-deleted account (uuid key, decimals) and its owner, a
 * translated product (which lists its orders), a buyer who has a manager (a self-relation), a detail
 * row (`HasOne`) and an approver through the approvals table
 * (`HasOneThrough`); an order carries one column of every family. */
const REFS: CosmoMetadata = {
  version: 2,
  generatedBy: 'test',
  sourceHash: 'refs-fixture',
  models: {
    account: {
      table: 'accounts',
      schema: 'public',
      kind: 'table',
      columns: {
        id: col('id', 'uuid', 'uuid', { nullable: false }),
        ownerId: col('owner_id', 'integer', 'number'),
        currency: col('currency', 'text', 'string'),
        balance: col('balance', 'numeric(12,2)', 'decimal'),
        creditLimit: col('credit_limit', 'numeric(12,2)', 'decimal'),
        deletedAt: col('deleted_at', 'timestamp with time zone', 'date'),
      },
      primaryKey: ['id'],
      uniques: {},
      deletedAt: 'deletedAt',
      relations: { owner: belongsTo('person', 'ownerId') },
      replicaIdentity: 'default',
    },
    person: {
      table: 'people',
      schema: 'public',
      kind: 'table',
      columns: {
        id: col('id', 'integer', 'number', { nullable: false }),
        name: col('name', 'text', 'string'),
        managerId: col('manager_id', 'integer', 'number'),
        score: col('score', 'bigint', 'bigint'),
        friends: col('', 'integer', 'number', { custom: 'app' }),
        rank: col('', 'integer', 'number', { custom: 'sql' }),
      },
      primaryKey: ['id'],
      uniques: {},
      relations: {
        manager: belongsTo('person', 'managerId'),
        orders: {
          kind: 'hasMany',
          target: 'order',
          pairs: [['id', 'buyerId']],
        },
      },
      replicaIdentity: 'default',
    },
    product: {
      table: 'products',
      schema: 'public',
      kind: 'table',
      columns: {
        id: col('id', 'integer', 'number', { nullable: false }),
        title: col('title', 'text', 'string'),
        sku: col('sku', 'text', 'string'),
        search: col('search', 'tsvector', 'tsvector'),
      },
      primaryKey: ['id'],
      uniques: {},
      relations: {
        orders: {
          kind: 'hasMany',
          target: 'order',
          pairs: [['id', 'productId']],
        },
      },
      i18n: {
        table: 'product_i18n',
        schema: 'public',
        langColumn: 'lang',
        parentColumn: 'product_id',
        columns: ['title'],
      },
      replicaIdentity: 'default',
    },
    order: {
      table: 'orders',
      schema: 'public',
      kind: 'table',
      columns: {
        id: col('id', 'integer', 'number', { nullable: false }),
        accountId: col('account_id', 'uuid', 'uuid'),
        productId: col('product_id', 'integer', 'number'),
        buyerId: col('buyer_id', 'integer', 'number'),
        kind: col('kind', 'text', 'string'),
        subjectId: col('subject_id', 'integer', 'number'),
        qty: col('qty', 'integer', 'number'),
        total: col('total', 'numeric(12,2)', 'decimal'),
        note: col('note', 'text', 'string'),
        code: col('code', 'character varying(20)', 'string'),
        paid: col('paid', 'boolean', 'boolean'),
        gift: col('gift', 'boolean', 'boolean'),
        status: col('status', 'order_status', 'enum:status'),
        target: col('target', 'order_status', 'enum:status'),
        mood: col('mood', 'mood', 'enum:mood'),
        placedAt: col('placed_at', 'timestamp with time zone', 'date'),
        dueOn: col('due_on', 'date', 'date'),
        cutoff: col('cutoff', 'time without time zone', 'time'),
        opensAt: col('opens_at', 'time with time zone', 'time'),
        lead: col('lead', 'interval', 'interval'),
        token: col('token', 'uuid', 'uuid'),
        payload: col('payload', 'bytea', 'bytes'),
        digest: col('digest', 'bytea', 'bytes'),
        labels: col('labels', 'text[]', 'scalarList:string'),
        sizes: col('sizes', 'integer[]', 'scalarList:number'),
        tokens: col('tokens', 'uuid[]', 'scalarList:string'),
        docs: col('docs', 'jsonb[]', 'scalarList:json'),
        spot: col('spot', 'geometry(Point,4326)', 'geometry', { srid: 4326 }),
        zone: col('zone', 'geography(Polygon,4326)', 'geography', {
          srid: 4326,
        }),
        slot: col('slot', 'int4range', 'range:int4'),
        embedding: col('embedding', 'vector(3)', 'vector', { dims: 3 }),
        anyVec: col('any_vec', 'vector', 'vector'),
        flags: col('flags', 'bit(8)', 'opaque'),
        mask: col('mask', 'bit(4)', 'opaque'),
        meta: col('meta', 'jsonb', 'json'),
        search: col('search', 'tsvector', 'tsvector'),
        // The structured families' second columns (stage 5).
        bigSizes: col('big_sizes', 'bigint[]', 'scalarList:bigint'),
        codes: col('codes', 'character varying(20)[]', 'scalarList:string'),
        route: col('route', 'geometry(LineString,4326)', 'geometry', {
          srid: 4326,
        }),
        area: col('area', 'geometry(Polygon,3857)', 'geometry', { srid: 3857 }),
        home: col('home', 'geography(Point,4326)', 'geography', { srid: 4326 }),
        window: col('window', 'int4range', 'range:int4'),
        serials: col('serials', 'int8range', 'range:int8'),
        span: col('span', 'tstzrange', 'range:tstz'),
        centroid: col('centroid', 'vector(3)', 'vector', { dims: 3 }),
        wide: col('wide', 'vector(4)', 'vector', { dims: 4 }),
      },
      primaryKey: ['id'],
      uniques: { token: ['token'] },
      relations: {
        account: belongsTo('account', 'accountId'),
        product: belongsTo('product', 'productId'),
        buyer: belongsTo('person', 'buyerId'),
        detail: {
          kind: 'hasOne',
          target: 'orderDetail',
          pairs: [['id', 'orderId']],
        },
        approver: {
          kind: 'hasOneThrough',
          target: 'person',
          through: 'approval',
          pairs: [['id', 'orderId']],
          targetPairs: [['personId', 'id']],
        },
        approvals: {
          kind: 'hasMany',
          target: 'approval',
          pairs: [['id', 'orderId']],
        },
        approvers: {
          kind: 'hasManyThrough',
          target: 'person',
          through: 'approval',
          pairs: [['id', 'orderId']],
          targetPairs: [['personId', 'id']],
        },
        subject: {
          kind: 'belongsTo',
          target: 'person',
          pairs: [['subjectId', 'id']],
          discriminator: {
            column: 'kind',
            map: { person: 'person', product: 'product' },
          },
        },
      },
      replicaIdentity: 'default',
    },
    orderDetail: {
      table: 'order_details',
      schema: 'public',
      kind: 'table',
      columns: {
        id: col('id', 'integer', 'number', { nullable: false }),
        orderId: col('order_id', 'integer', 'number'),
        weight: col('weight', 'numeric', 'decimal'),
      },
      primaryKey: ['id'],
      uniques: {},
      relations: { order: belongsTo('order', 'orderId') },
      replicaIdentity: 'default',
    },
    approval: {
      table: 'approvals',
      schema: 'public',
      kind: 'table',
      columns: {
        orderId: col('order_id', 'integer', 'number', { nullable: false }),
        personId: col('person_id', 'integer', 'number', { nullable: false }),
      },
      primaryKey: ['orderId', 'personId'],
      uniques: {},
      relations: {},
      replicaIdentity: 'default',
    },
  },
  // Two enum types with the same labels: still two classes.
  enums: {
    status: {
      kind: 'enum',
      pgName: 'order_status',
      schema: 'public',
      members: ['open', 'closed'],
    },
    mood: {
      kind: 'enum',
      pgName: 'mood',
      schema: 'public',
      members: ['open', 'closed'],
    },
  },
};

const SCHEMA = schemaFor(REFS, {
  person: {
    resolvers: { friends: { resolve: (rows) => rows.map(() => 0) } },
    expressions: {
      rank: {
        sql: (sql, _args, col) => (sql as Sql)`${col('score') as Fragment} * 2`,
      },
    },
  },
});

const refCtx = (overrides: Partial<Ctx> = {}): Ctx =>
  ctx({ schema: SCHEMA, ...overrides });

const modelOf = (key: string) => SCHEMA.models[key];

function whereSql(modelKey: string, where: Rec, lang?: string): Fragment {
  const c = refCtx({ lang });
  const compiled = compileWhere(
    c,
    newScope(c, modelOf(modelKey)),
    where,
    ['where'],
  );
  if (compiled === undefined) throw new Error('expected a predicate');
  return compiled;
}

/** The exact refusal `run` throws: a CosmoError, message and all. */
function refusal(run: () => unknown, message: string, label: string): void {
  try {
    run();
  } catch (error) {
    assert(error instanceof CosmoError, `${label}: not a CosmoError: ${error}`);
    assertEq(error.message, message, label);
    return;
  }
  throw new Error(`${label}: expected a refusal, got none`);
}

/** A reference refusal from `order`'s (or another model's) where: the
 * message between the model and the spec pointer. */
function refused(where: Rec, message: string, modelKey = 'order'): void {
  refusal(
    () => whereSql(modelKey, where),
    `cosmo: ${modelKey}: ${message} (docs/column-references/outer-row.md)`,
    message,
  );
}

// ---------------------- classes ----------------------

test('refs: every column compares in its class', () => {
  const classes = Object.fromEntries(
    Object.entries(REFS.models.order.columns).map((
      [prop, column],
    ) => [prop, classOf(column) ?? null]),
  );
  assertEq(classes, {
    id: 'numeric',
    accountId: 'uuid',
    productId: 'numeric',
    buyerId: 'numeric',
    kind: 'string',
    subjectId: 'numeric',
    qty: 'numeric',
    total: 'numeric',
    note: 'string',
    code: 'string',
    paid: 'boolean',
    gift: 'boolean',
    status: 'enum:status',
    target: 'enum:status',
    mood: 'enum:mood',
    placedAt: 'date',
    dueOn: 'date',
    cutoff: 'time',
    opensAt: 'time',
    lead: 'interval',
    token: 'uuid',
    payload: 'bytes',
    digest: 'bytes',
    labels: 'list:string',
    sizes: 'list:numeric',
    // `pull` carries `uuid[]` as a list of strings; the element's type
    // refines it.
    tokens: 'list:uuid',
    docs: null,
    spot: 'geometry:4326',
    zone: 'geography:4326',
    slot: 'range:int4',
    embedding: 'vector:3',
    anyVec: 'vector:*',
    // Typmods ignored: `bit(8)` and `bit(4)` are one class.
    flags: 'opaque:bit',
    mask: 'opaque:bit',
    meta: null,
    search: null,
    bigSizes: 'list:numeric',
    codes: 'list:string',
    route: 'geometry:4326',
    area: 'geometry:3857',
    home: 'geography:4326',
    window: 'range:int4',
    serials: 'range:int8',
    span: 'range:tstz',
    centroid: 'vector:3',
    wide: 'vector:4',
  }, 'order classes');
  assertEq(
    classOf(col('big', 'bigint', 'bigint')),
    'numeric',
    'bigint is numeric too',
  );
});

// ---------------------- recognizing a reference ----------------------

test('refs: a reference is a plain object with an own, set key', () => {
  assertEq(refKeyOf({ $ref: 'a' }), '$ref', '$ref');
  assertEq(refKeyOf({ $ref: undefined, $root: 'a' }), '$root', 'unset skipped');
  assertEq(refKeyOf({ $outer: 'a', $ref: 'b' }), '$ref', 'first in key order');
  assertEq(refKeyOf(Object.create({ $ref: 'a' })), undefined, 'inherited');
  for (const value of ['$ref', null, 5, [{ $ref: 'a' }], new Date(0)]) {
    assertEq(refKeyOf(value), undefined, `not a reference: ${String(value)}`);
  }
  assertEq(refKeyOf(new Uint8Array([1])), undefined, 'bytes');
  assertEq(refColumnOf({ $ref: 'Rel.Other.col' }), 'col', 'last segment');
  assertEq(refColumnOf({ $ref: 5 }), undefined, 'no string path');
  assertEq(refColumnOf({ col: 'x' }), undefined, 'not a reference');
});

// ---------------------- operator families ----------------------

test('refs: numeric, date, time and interval operands compare in place', () => {
  assertSql(
    whereSql('order', {
      qty: { lt: { $ref: 'total' }, gte: { $ref: 'buyerId' } },
    }),
    '"t0"."qty" < "t0"."total" and "t0"."qty" >= "t0"."buyer_id"',
    [],
    'integer against numeric and integer',
  );
  assertSql(
    whereSql('order', { placedAt: { lt: { $ref: 'dueOn' } } }),
    '"t0"."placed_at" < "t0"."due_on"',
    [],
    'timestamptz against date',
  );
  assertSql(
    whereSql('order', { cutoff: { lte: { $ref: 'opensAt' } } }),
    '"t0"."cutoff" <= "t0"."opens_at"',
    [],
    'time against timetz',
  );
  assertSql(
    whereSql('order', { lead: { gt: { $ref: 'lead' } } }),
    '"t0"."lead" > "t0"."lead"',
    [],
    'interval',
  );
});

test('refs: equality — SQL nulls by default, null-safe under nullsEqual', () => {
  assertSql(
    whereSql('order', { token: { $ref: 'accountId' } }),
    '"t0"."token" = "t0"."account_id"',
    [],
    'the shorthand is eq',
  );
  assertSql(
    whereSql('order', { paid: { $ref: 'gift', nullsEqual: true } }),
    '"t0"."paid" is not distinct from "t0"."gift"',
    [],
    'shorthand, null-safe',
  );
  assertSql(
    whereSql('order', {
      paid: { neq: { $ref: 'gift', nullsEqual: false } },
      payload: { neq: { $ref: 'digest' } },
    }),
    '"t0"."paid" <> "t0"."gift" and "t0"."payload" <> "t0"."digest"',
    [],
    'nullsEqual: false is the SQL rule',
  );
  assertSql(
    whereSql('order', {
      flags: { neq: { $ref: 'mask', nullsEqual: true } },
      status: { eq: { $ref: 'target', nullsEqual: undefined } },
    }),
    '"t0"."flags" is distinct from "t0"."mask" and "t0"."status" = "t0"."target"',
    [],
    'Opaque across typmods; an enum against its own type',
  );
  assertSql(
    whereSql('order', {
      flags: { eq: { $ref: 'mask' } },
      qty: { neq: 3 },
      mask: { neq: '0101' },
    }),
    '"t0"."flags" = "t0"."mask" and "t0"."qty" <> $1 and "t0"."mask" <> $2::varbit',
    [3, '0101'],
    'no cast against a column; values keep theirs',
  );
});

test('refs: in / notIn take one list column — no cast', () => {
  assertSql(
    whereSql('order', {
      note: { in: { $ref: 'labels' } },
      token: { notIn: { $ref: 'tokens' } },
      flags: { in: ['00000001'] },
    }),
    '"t0"."note" = any("t0"."labels") and ' +
      'not ("t0"."token" = any("t0"."tokens")) and ' +
      '"t0"."flags" = any($1::varbit[])',
    ['{"00000001"}'],
    'list references beside a value list',
  );
});

test('casts: a parameter meets its column without the typmod (B145)', () => {
  // An explicit cast to a typmod rounds or truncates the value first, so
  // `in: ['abcX']` matched `abc`; the assignment cast raises instead.
  const cases: [string, string][] = [
    ['character varying(3)', 'character varying'],
    ['character varying', 'character varying'],
    ['character(3)', 'bpchar'],
    ['character', 'bpchar'],
    ['numeric(4,2)', 'numeric'],
    ['numeric(4)', 'numeric'],
    ['numeric', 'numeric'],
    ['timestamp(0) without time zone', 'timestamp without time zone'],
    ['timestamp(3) with time zone', 'timestamp with time zone'],
    ['timestamp without time zone', 'timestamp without time zone'],
    ['time(0) without time zone', 'time without time zone'],
    ['time(2) with time zone', 'time with time zone'],
    ['interval second(0)', 'interval'],
    ['interval day to second(3)', 'interval'],
    ['interval year', 'interval'],
    ['interval', 'interval'],
    ['bit(3)', 'varbit'],
    ['bit', 'varbit'],
    ['bit varying(3)', 'varbit'],
    ['character varying(20)[]', 'character varying[]'],
    ['numeric(4,2)[][]', 'numeric[][]'],
    // Typmods that constrain rather than round, and everything else.
    ['vector(3)', 'vector(3)'],
    ['geometry(Point,4326)', 'geometry(Point,4326)'],
    ['"char"', '"char"'],
    ['integer', 'integer'],
  ];
  for (const [pgType, want] of cases) {
    assertEq(paramCast(col('c', pgType, 'string')), want, pgType);
  }
  // The qualified spelling (B142) carries no typmod to drop.
  assertEq(
    paramCast(col('c', 'mood', 'enum:mood', { cast: 'public.mood' })),
    'public.mood',
    'a qualified enum',
  );
  assertSql(
    whereSql('order', {
      code: { in: ['abcX'] },
      total: { notIn: ['1.009'] },
      codes: { contains: ['a'], eq: { $ref: 'codes' } },
    }),
    '"t0"."code" = any($1::character varying[]) and ' +
      'not ("t0"."total" = any($2::numeric[])) and ' +
      '"t0"."codes" @> $3::character varying[] and ' +
      '"t0"."codes" = "t0"."codes"::character varying[]',
    ['{"abcX"}', '{"1.009"}', '{"a"}'],
    'lists and list references',
  );
});

test('refs: string operators take the other column as text, patterns as patterns', () => {
  assertSql(
    whereSql('order', {
      note: {
        contains: { $ref: 'code' },
        startsWith: { $ref: 'kind' },
        endsWith: { $ref: 'code' },
        like: { $ref: 'code' },
        iLike: { $ref: 'code' },
        similarTo: { $ref: 'code' },
      },
    }),
    'strpos("t0"."note", "t0"."code") > 0 and ' +
      'starts_with("t0"."note", "t0"."kind") and ' +
      'right("t0"."note", char_length("t0"."code")) = "t0"."code" and ' +
      '"t0"."note" like "t0"."code" and "t0"."note" ilike "t0"."code" and ' +
      '"t0"."note" similar to "t0"."code"',
    [],
    'string operators',
  );
  assertSql(
    whereSql('order', { note: { contains: 'a%' } }),
    '"t0"."note" like $1',
    ['%a\\%%'],
    'a value still goes through LIKE, escaped',
  );
});

test('refs: length compares against a numeric reference', () => {
  assertSql(
    whereSql('order', {
      note: { length: { gt: { $ref: 'qty' } } },
      labels: { length: { lte: { $ref: 'detail.weight' } } },
    }),
    'char_length("t0"."note") > "t0"."qty" and ' +
      'coalesce(cardinality("t0"."labels"), 0) <= (select "t1"."weight" from "public"."order_details" as "t1" where "t0"."id" = "t1"."order_id" limit 1)',
    [],
    'string and list lengths',
  );
});

test('refs: operator logic nests around references; values keep their slots', () => {
  assertSql(
    whereSql('order', {
      qty: {
        NOT: { gt: { $ref: 'buyerId' } },
        OR: [{ eq: { $ref: 'productId' } }, { lt: 3 }],
        in: [1, 2],
      },
    }),
    'not ("t0"."qty" > "t0"."buyer_id") and ' +
      '("t0"."qty" = "t0"."product_id" or "t0"."qty" < $1) and ' +
      '"t0"."qty" = any($2::integer[])',
    [3, '{"1","2"}'],
    'NOT / OR',
  );
});

test('refs: a CustomSql subject compares its expression', () => {
  assertSql(
    whereSql('person', { rank: { gt: { $ref: 'score' } } }),
    '("t0"."score" * 2) > "t0"."score"',
    [],
    'CustomSql subject',
  );
});

// ---------------------- hops ----------------------

test('refs: a hop is a correlated scalar subquery; soft-deleted rows are missing', () => {
  assertSql(
    whereSql('order', { total: { lte: { $ref: 'account.balance' } } }),
    '"t0"."total" <= (select "t1"."balance" from "public"."accounts" as "t1" ' +
      'where "t0"."account_id" = "t1"."id" and "t1"."deleted_at" is null limit 1)',
    [],
    'belongsTo into a soft-delete model',
  );
  assertSql(
    whereSql('order', { qty: { gt: { $ref: 'account.owner.score' } } }),
    '"t0"."qty" > (select (select "t2"."score" from "public"."people" as "t2" ' +
      'where "t1"."owner_id" = "t2"."id" limit 1) ' +
      'from "public"."accounts" as "t1" ' +
      'where "t0"."account_id" = "t1"."id" and "t1"."deleted_at" is null limit 1)',
    [],
    'two hops nest',
  );
  assertSql(
    whereSql('order', {
      NOT: { token: { eq: { $ref: 'account.id', nullsEqual: true } } },
    }),
    'not ("t0"."token" is not distinct from (select "t1"."id" from "public"."accounts" as "t1" ' +
      'where "t0"."account_id" = "t1"."id" and "t1"."deleted_at" is null limit 1))',
    [],
    'under NOT, null-safe',
  );
});

test('refs: HasOne, HasOneThrough and self-relation hops', () => {
  assertSql(
    whereSql('order', { note: { eq: { $ref: 'detail.order.note' } } }),
    '"t0"."note" = (select (select "t2"."note" from "public"."orders" as "t2" ' +
      'where "t1"."order_id" = "t2"."id" limit 1) ' +
      'from "public"."order_details" as "t1" where "t0"."id" = "t1"."order_id" limit 1)',
    [],
    'hasOne, then belongsTo back',
  );
  assertSql(
    whereSql('order', { qty: { eq: { $ref: 'approver.score' } } }),
    '"t0"."qty" = (select "t1"."score" from "public"."approvals" as "t2" ' +
      'join "public"."people" as "t1" on "t2"."person_id" = "t1"."id" ' +
      'where "t0"."id" = "t2"."order_id" limit 1)',
    [],
    'through the join table',
  );
  assertSql(
    whereSql('person', { score: { gt: { $ref: 'manager.manager.score' } } }),
    '"t0"."score" > (select (select "t2"."score" from "public"."people" as "t2" ' +
      'where "t1"."manager_id" = "t2"."id" limit 1) ' +
      'from "public"."people" as "t1" where "t0"."manager_id" = "t1"."id" limit 1)',
    [],
    'a self-relation, twice',
  );
});

test('refs: a translated target reads through its own lateral in the hop', () => {
  const lateral = (order: string) =>
    '"t0"."note" = (select "t1_i18n"."title" from "public"."products" as "t1" ' +
    'left join lateral (select s.* from "public"."product_i18n" as s ' +
    `where s."product_id" = "t1"."id" order by ${order} limit 1) ` +
    'as "t1_i18n" on true where "t0"."product_id" = "t1"."id" limit 1)';
  assertSql(
    whereSql('order', { note: { eq: { $ref: 'product.title' } } }, 'de'),
    lateral('case when s."lang" = $1 then 0 else 1 end, s."lang"'),
    ['de'],
    'the query lang first',
  );
  assertSql(
    whereSql('order', { note: { eq: { $ref: 'product.title' } } }),
    lateral('s."lang"'),
    [],
    'no lang: the oldest translation',
  );
});

test('refs: $ref inside a relation filter is the related row', () => {
  assertSql(
    whereSql('person', {
      orders: { some: { total: { gt: { $ref: 'account.creditLimit' } } } },
    }),
    'exists (select 1 from "public"."orders" as "t1" where "t0"."id" = "t1"."buyer_id" and ' +
      '"t1"."total" > (select "t2"."credit_limit" from "public"."accounts" as "t2" ' +
      'where "t1"."account_id" = "t2"."id" and "t2"."deleted_at" is null limit 1))',
    [],
    'some',
  );
  assertSql(
    whereSql('person', { orders: { every: { note: { $ref: 'buyer.name' } } } }),
    'not exists (select 1 from "public"."orders" as "t1" where "t0"."id" = "t1"."buyer_id" and ' +
      '("t1"."note" = (select "t2"."name" from "public"."people" as "t2" ' +
      'where "t1"."buyer_id" = "t2"."id" limit 1)) is not true)',
    [],
    'every',
  );
  assertSql(
    whereSql('order', { buyer: { score: { gt: { $ref: 'manager.score' } } } }),
    'exists (select 1 from "public"."people" as "t1" where "t0"."buyer_id" = "t1"."id" and ' +
      '"t1"."score" > (select "t2"."score" from "public"."people" as "t2" ' +
      'where "t1"."manager_id" = "t2"."id" limit 1))',
    [],
    'a to-one filter',
  );
  assertSql(
    whereSql('order', { subject: { id: { gt: { $ref: 'id' } } } }),
    '(("t0"."kind"::text = $1 and exists (select 1 from "public"."people" as "t1" ' +
      'where "t0"."subject_id" = "t1"."id" and "t1"."id" > "t1"."id")) or ' +
      '("t0"."kind"::text = $2 and exists (select 1 from "public"."products" as "t2" ' +
      'where "t0"."subject_id" = "t2"."id" and "t2"."id" > "t2"."id")))',
    ['person', 'product'],
    'each polymorphic arm resolves against its own model',
  );
  refusal(
    () =>
      whereSql('order', { subject: { id: { gt: { $ref: 'manager.score' } } } }),
    "cosmo: product: `where.subject.id.gt` references 'manager.score': product has no column or to-one relation 'manager' (docs/column-references/outer-row.md)",
    'a path every arm must have',
  );
});

// ---------------------- the scope chain (stage 2) ----------------------

/** The rendered text of a findMany over `modelKey`. */
function findText(modelKey: string, query: Rec, lang?: string): string {
  return render(
    compileFindMany(refCtx({ lang }), modelOf(modelKey), query).statement,
  ).text;
}

test('refs: $outer in some / none / every is the row the filter sits on', () => {
  assertSql(
    whereSql('person', {
      orders: { some: { total: { gt: { $outer: 'score' } } } },
    }),
    'exists (select 1 from "public"."orders" as "t1" where "t0"."id" = "t1"."buyer_id" and ' +
      '"t1"."total" > "t0"."score")',
    [],
    'some',
  );
  assertSql(
    whereSql('person', {
      orders: { none: { qty: { eq: { $outer: 'score', nullsEqual: true } } } },
    }),
    'not exists (select 1 from "public"."orders" as "t1" where "t0"."id" = "t1"."buyer_id" and ' +
      '"t1"."qty" is not distinct from "t0"."score")',
    [],
    'none, null-safe',
  );
  assertSql(
    whereSql('person', { orders: { every: { note: { $outer: 'name' } } } }),
    'not exists (select 1 from "public"."orders" as "t1" where "t0"."id" = "t1"."buyer_id" and ' +
      '("t1"."note" = "t0"."name") is not true)',
    [],
    'every, the shorthand',
  );
  assertSql(
    whereSql('person', {
      orders: { some: { qty: { lt: { $outer: 'manager.score' } } } },
    }),
    'exists (select 1 from "public"."orders" as "t1" where "t0"."id" = "t1"."buyer_id" and ' +
      '"t1"."qty" < (select "t2"."score" from "public"."people" as "t2" ' +
      'where "t0"."manager_id" = "t2"."id" limit 1))',
    [],
    'a hop from the outer row',
  );
});

test('refs: $outer in a to-one filter, each polymorphic arm and _count where', () => {
  assertSql(
    whereSql('order', { buyer: { score: { gt: { $outer: 'qty' } } } }),
    'exists (select 1 from "public"."people" as "t1" where "t0"."buyer_id" = "t1"."id" and ' +
      '"t1"."score" > "t0"."qty")',
    [],
    'to-one: the outer row is the child',
  );
  assertSql(
    whereSql('order', { subject: { id: { eq: { $outer: 'qty' } } } }),
    '(("t0"."kind"::text = $1 and exists (select 1 from "public"."people" as "t1" ' +
      'where "t0"."subject_id" = "t1"."id" and "t1"."id" = "t0"."qty")) or ' +
      '("t0"."kind"::text = $2 and exists (select 1 from "public"."products" as "t2" ' +
      'where "t0"."subject_id" = "t2"."id" and "t2"."id" = "t0"."qty")))',
    ['person', 'product'],
    'every arm sees the same outer row',
  );
  assertSql(
    whereSql('person', {
      orders: {
        _count: { where: { qty: { gt: { $outer: 'score' } } }, gt: 1 },
      },
    }),
    '(select count(*) > $1 from "public"."orders" as "t1" where "t0"."id" = "t1"."buyer_id" and ' +
      '"t1"."qty" > "t0"."score")',
    [1],
    "_count's where: the owner row",
  );
});

test('refs: $root is the top of the where tree, however deep', () => {
  assertSql(
    whereSql('person', {
      orders: {
        some: {
          qty: { eq: { $root: 'score' } },
          buyer: {
            score: { gt: { $root: 'score' } },
            id: { neq: { $outer: 'buyerId' } },
          },
        },
      },
    }),
    'exists (select 1 from "public"."orders" as "t1" where "t0"."id" = "t1"."buyer_id" and ' +
      '"t1"."qty" = "t0"."score" and ' +
      'exists (select 1 from "public"."people" as "t2" where "t1"."buyer_id" = "t2"."id" and ' +
      '"t2"."score" > "t0"."score" and "t2"."id" <> "t1"."buyer_id"))',
    [],
    'one level down $root is $outer; two down it is still the person',
  );
  assertSql(
    whereSql('person', {
      OR: [{
        orders: { some: { NOT: { qty: { gt: { $root: 'manager.score' } } } } },
      }],
    }),
    '(exists (select 1 from "public"."orders" as "t1" where "t0"."id" = "t1"."buyer_id" and ' +
      'not ("t1"."qty" > (select "t2"."score" from "public"."people" as "t2" ' +
      'where "t0"."manager_id" = "t2"."id" limit 1))))',
    [],
    'through logic, with a hop',
  );
});

test("refs: a translated $outer reads the enclosing row's lateral", () => {
  const text = findText('product', {
    select: { id: true },
    where: { orders: { some: { note: { eq: { $outer: 'title' } } } } },
  }, 'de');
  assert(
    text.includes(
      'from "public"."products" as "t0" left join lateral (select s.* from "public"."product_i18n" as s',
    ),
    `the root's lateral is joined: ${text}`,
  );
  assert(
    text.includes('and "t1"."note" = "t0_i18n"."title")'),
    `the reference reads it: ${text}`,
  );
  const included = findText('product', {
    select: {
      id: true,
      orders: { select: { id: true }, where: { note: { $outer: 'title' } } },
    },
  }, 'de');
  assert(
    included.includes('"t1"."note" = "t0_i18n"."title"') &&
      included.includes('as "t0_i18n" on true left join lateral'),
    `an include's $outer: the parent lateral precedes the include's: ${included}`,
  );
});

test("refs: an include's and a _count select's where name the parent as $outer", () => {
  const text = findText('person', {
    select: {
      id: true,
      orders: {
        select: { id: true },
        where: {
          qty: { gt: { $outer: 'score' } },
          buyer: {
            score: { gt: { $root: 'qty' } },
            id: { eq: { $outer: 'buyerId' } },
          },
        },
      },
      _count: {
        select: { orders: { where: { total: { lt: { $outer: 'score' } } } } },
      },
    },
  });
  assert(
    text.includes('"t1"."qty" > "t0"."score"'),
    `include where: ${text}`,
  );
  // Inside the include's relation filter, $root and $outer are the
  // included order, never the query's person.
  assert(
    text.includes('"t2"."score" > "t1"."qty" and "t2"."id" = "t1"."buyer_id"'),
    `$root is the included row: ${text}`,
  );
  assert(
    text.includes('"t4"."total" < "t0"."score"'),
    `_count select where: ${text}`,
  );
});

test('refs: $outer and $root where the chain has no such row', () => {
  const person = modelOf('person');
  refusal(
    () =>
      compileFindMany(refCtx(), person, {
        select: {
          id: true,
          orders: { where: { qty: { gt: { $root: 'qty' } } } },
        },
      }),
    'cosmo: order: `select.orders.where.qty.gt` references the top row with `$root`, but this is the top of the `where` — here that row is `$ref`, and the row enclosing it is `$outer` (docs/column-references/outer-row.md)',
    "$root at an include where's top",
  );
  refusal(
    () =>
      compileUpdateMany(refCtx(), modelOf('order'), {
        where: { qty: { gt: { $outer: 'qty' } } },
        data: { qty: 1 },
      }),
    "cosmo: order: `where.qty.gt` references the enclosing row with `$outer`, but no row encloses this `where` — `$outer` exists inside a relation filter (`X: { some: … }`, a to-one `X: { … }`, `_count`'s or an aggregate's `where`) and in an include's or a `_count` select's `where` (docs/column-references/outer-row.md)",
    "a bulk mutation's where top",
  );
  refusal(
    () =>
      compileUpdate(refCtx(), person, {
        where: { id: 1 },
        data: {
          orders: {
            update: {
              where: { qty: { gt: { $outer: 'score' } } },
              data: { qty: 1 },
            },
          },
        },
      }),
    "cosmo: order: `data.orders.update.where.qty.gt` references the enclosing row with `$outer`, but no row encloses this `where` — `$outer` exists inside a relation filter (`X: { some: … }`, a to-one `X: { … }`, `_count`'s or an aggregate's `where`) and in an include's or a `_count` select's `where` (docs/column-references/outer-row.md)",
    "a nested write's where (deferred: `$outer` in writes)",
  );
  // The subject is the condition's model; the step names the outer one.
  const fromOrders = (where: Rec, message: string) =>
    refusal(
      () => whereSql('person', where),
      `cosmo: order: ${message} (docs/column-references/outer-row.md)`,
      message,
    );
  fromOrders(
    { orders: { some: { qty: { gt: { $outer: 'scor' } } } } },
    "`where.orders.some.qty.gt` references 'scor': person has no column or to-one relation 'scor' (did you mean 'score'?)",
  );
  fromOrders(
    { orders: { some: { qty: { gt: { $outer: 'orders.qty' } } } } },
    "`where.orders.some.qty.gt` references 'orders.qty': 'orders' is a to-many relation of person — a list has no single value; filter through `orders: { some: … }` and name this row there with `$outer`",
  );
  fromOrders(
    { orders: { some: { note: { eq: { $outer: 'score' } } } } },
    "`where.orders.some.note.eq` takes string; 'score' is numeric",
  );
});

test('refs: an $outer in a where decides rows; in an include it shapes them', () => {
  const inWhere: Footprint = new Map();
  compileLiveList(refCtx({ footprint: inWhere }), modelOf('person'), {
    select: { id: true },
    where: { orders: { some: { qty: { gt: { $outer: 'score' } } } } },
    pageSize: 10,
  });
  assertEq(
    [...inWhere.get('public.people')!.count].sort(),
    ['id', 'score'],
    'a relation filter: the outer column counts',
  );
  const inInclude: Footprint = new Map();
  compileLiveList(refCtx({ footprint: inInclude }), modelOf('person'), {
    select: {
      id: true,
      orders: {
        select: { id: true },
        where: { qty: { gt: { $outer: 'score' } } },
      },
    },
    pageSize: 10,
  });
  const people = inInclude.get('public.people')!;
  const sorted = (set: ColumnSet) => set === 'all' ? 'all' : [...set].sort();
  assertEq(
    [sorted(people.columns), sorted(people.count), sorted(people.place)],
    [['id', 'score'], [], []],
    'read in the include region only: it shapes rows, never moves one',
  );
  assertEq(
    extractEquality(modelOf('order'), {
      id: 3,
      token: { eq: { $outer: 'accountId' } },
      qty: { $root: 'qty' },
    })?.map((p) => p.column),
    ['id'],
    'never a level-3 pin',
  );
  assertEq(
    levelReadsShadow(modelOf('product'), {
      where: { orders: { some: { note: { $outer: 'title' } } } },
    }),
    true,
    "an $outer to the level's translated prop reads its shadow",
  );
});

// ---------------------- refusals ----------------------

test('refs: a malformed reference is refused by name', () => {
  refused(
    { qty: { eq: { $ref: 'qty', $outer: 'qty' } } },
    "`where.qty.eq` carries both `$ref` and `$outer` — a reference is exactly one of { $ref: 'path' }, { $outer: 'path' } and { $root: 'path' }",
  );
  refused(
    { qty: { eq: { $ref: 'qty', nullsEqual: false, $root: null } } },
    "`where.qty.eq` carries both `$ref` and `$root` — a reference is exactly one of { $ref: 'path' }, { $outer: 'path' } and { $root: 'path' }",
  );
  refused(
    { qty: { eq: { $ref: 'qty', x: 1 } } },
    "`where.qty.eq` has 'x' beside `$ref` — a reference carries its path and `nullsEqual`, and an operator takes it as its value",
  );
  refused(
    { qty: { gt: { $ref: 'qty', x: 1 } } },
    "`where.qty.gt` has 'x' beside `$ref` — a reference carries its path, and an operator takes it as its value",
  );
  refused(
    { qty: { gt: { $ref: 'qty', nullsEqual: true } } },
    '`where.qty.gt.nullsEqual` is null-safe equality, which exists for `eq`, `neq` and the equality shorthand only',
  );
  refused(
    { qty: { in: { $ref: 'sizes', nullsEqual: true } } },
    '`where.qty.in.nullsEqual` is null-safe equality, which exists for `eq`, `neq` and the equality shorthand only',
  );
  refused(
    { qty: { eq: { $ref: 'qty', nullsEqual: 'yes' } } },
    '`where.qty.eq.nullsEqual` expects true or false, got "yes"',
  );
  refused(
    { qty: { eq: { $ref: '' } } },
    "`where.qty.eq.$ref` expects a dotted path — 'column' or 'Relation.column' — got \"\"",
  );
  refused(
    { qty: { $ref: 5 } },
    "`where.qty.$ref` expects a dotted path — 'column' or 'Relation.column' — got 5",
  );
  refused(
    { $ref: 'qty' },
    "`where.$ref`: a column reference goes in an operator's value — { col: { gt: { $ref: 'other' } } }",
  );
  refused(
    { $root: 'qty' },
    "`where.$root`: a column reference goes in an operator's value — { col: { gt: { $ref: 'other' } } }",
  );
  refused(
    { qty: { isNull: { $ref: 'qty' } } },
    '`where.qty.isNull` does not take a column reference — it takes true or false',
  );
  refused(
    { rank: { $ref: 'score', args: {} } },
    "`where.rank` has 'args' beside `$ref` — a reference carries its path and `nullsEqual`, and an operator takes it as its value",
    'person',
  );
});

test('refs: $outer and $root have no row at a where top', () => {
  refused(
    { qty: { eq: { $outer: 'qty' } } },
    "`where.qty.eq` references the enclosing row with `$outer`, but no row encloses this `where` — `$outer` exists inside a relation filter (`X: { some: … }`, a to-one `X: { … }`, `_count`'s or an aggregate's `where`) and in an include's or a `_count` select's `where`",
  );
  refused(
    { qty: { eq: { $root: 'qty' } } },
    '`where.qty.eq` references the top row with `$root`, but this is the top of the `where` — here that row is `$ref`',
  );
});

test('refs: a path walks to-one relations and ends on a column', () => {
  refused(
    { qty: { gt: { $ref: 'buyer.nam' } } },
    "`where.qty.gt` references 'buyer.nam': person has no column or to-one relation 'nam' (did you mean 'name'?)",
  );
  refused(
    { qty: { gt: { $ref: 'approvls.orderId' } } },
    // A to-many relation is no candidate: the nearest is the to-one one.
    "`where.qty.gt` references 'approvls.orderId': order has no column or to-one relation 'approvls' (did you mean 'approver'?)",
  );
  refused(
    { qty: { gt: { $ref: 'zzzzzz' } } },
    "`where.qty.gt` references 'zzzzzz': order has no column or to-one relation 'zzzzzz'",
  );
  refused(
    { qty: { gt: { $ref: 'qty.x' } } },
    "`where.qty.gt` references 'qty.x': 'qty' is a column of order, not a relation — a path steps through to-one relations and ends on a column",
  );
  refused(
    { qty: { gt: { $ref: 'buyer' } } },
    "`where.qty.gt` references 'buyer': 'buyer' is a relation of order — a path ends on a column",
  );
  refused(
    { qty: { gt: { $ref: 'approvals.orderId' } } },
    "`where.qty.gt` references 'approvals.orderId': 'approvals' is a to-many relation of order — a list has no single value; filter through `approvals: { some: … }` and name this row there with `$outer`",
  );
  refused(
    { qty: { gt: { $ref: 'approvers.score' } } },
    "`where.qty.gt` references 'approvers.score': 'approvers' is a to-many relation of order — a list has no single value; filter through `approvers: { some: … }` and name this row there with `$outer`",
  );
  refused(
    { qty: { gt: { $ref: 'subject.id' } } },
    "`where.qty.gt` references 'subject.id': 'subject' is a polymorphic relation of order — its target depends on the row; filter through `subject: { … }` and name this row there with `$outer`",
  );
});

test('refs: Custom, CustomSql, Json, TsVector and class-less lists are no targets', () => {
  refused(
    { qty: { gt: { $ref: 'buyer.friends' } } },
    "`where.qty.gt` references 'buyer.friends', a Custom column, resolved in the application — it has no SQL value",
  );
  refused(
    { rank: { $ref: 'manager.rank' } },
    "`where.rank` references 'manager.rank', a CustomSql column — its expression takes arguments a reference cannot carry",
    'person',
  );
  refused(
    { note: { eq: { $ref: 'meta' } } },
    "`where.note.eq` references 'meta', a Json column — a document has no comparison class",
  );
  refused(
    { note: { eq: { $ref: 'search' } } },
    "`where.note.eq` references 'search', a TsVector column — it has no comparison class",
  );
  refused(
    { note: { eq: { $ref: 'docs' } } },
    "`where.note.eq` references 'docs', a jsonb[] column — its elements have no comparison class",
  );
});

test('refs: a class mismatch names both classes', () => {
  const mismatches: [Rec, string][] = [
    // Identical labels, two types: Postgres has no operator between them.
    [
      { status: { eq: { $ref: 'mood' } } },
      "`where.status.eq` takes enum status; 'mood' is enum mood",
    ],
    [
      { token: { eq: { $ref: 'note' } } },
      "`where.token.eq` takes uuid; 'note' is string",
    ],
    [
      { qty: { gt: { $ref: 'sizes' } } },
      "`where.qty.gt` takes numeric; 'sizes' is a list of numeric",
    ],
    [
      { qty: { in: { $ref: 'labels' } } },
      "`where.qty.in` takes a list of numeric; 'labels' is a list of string",
    ],
    [
      { flags: { in: { $ref: 'labels' } } },
      "`where.flags.in` takes a list of bit; 'labels' is a list of string",
    ],
    [
      { qty: { eq: { $ref: 'spot' } } },
      "`where.qty.eq` takes numeric; 'spot' is geometry (SRID 4326)",
    ],
    [
      { qty: { eq: { $ref: 'zone' } } },
      "`where.qty.eq` takes numeric; 'zone' is geography (SRID 4326)",
    ],
    [
      { qty: { eq: { $ref: 'embedding' } } },
      "`where.qty.eq` takes numeric; 'embedding' is vector(3)",
    ],
    [
      { qty: { eq: { $ref: 'anyVec' } } },
      "`where.qty.eq` takes numeric; 'anyVec' is vector",
    ],
    [
      { qty: { eq: { $ref: 'slot' } } },
      "`where.qty.eq` takes numeric; 'slot' is range int4",
    ],
    [
      { note: { length: { gt: { $ref: 'code' } } } },
      "`where.note.length.gt` takes numeric; 'code' is string",
    ],
  ];
  for (const [where, message] of mismatches) refused(where, message);
});

// ---------------------- structured families (stage 5) ----------------------

test('refs: list operators cast the other list to the subject array type', () => {
  assertSql(
    whereSql('order', {
      sizes: {
        contains: { $ref: 'bigSizes' },
        overlap: { $ref: 'sizes' },
        lt: { $ref: 'bigSizes' },
      },
      codes: { containedBy: { $ref: 'labels' } },
    }),
    '"t0"."sizes" @> "t0"."big_sizes"::integer[] and ' +
      '"t0"."sizes" && "t0"."sizes"::integer[] and ' +
      '"t0"."sizes" < "t0"."big_sizes"::integer[] and ' +
      // The typmod is stripped: a varchar(20) cast would truncate.
      '"t0"."codes" <@ "t0"."labels"::character varying[]',
    [],
    'integer[] against bigint[]; varchar[] against text[]',
  );
  assertSql(
    whereSql('order', {
      labels: {
        eq: { $ref: 'codes', nullsEqual: true },
        neq: { $ref: 'labels' },
      },
      tokens: { eq: { $ref: 'tokens' } },
    }),
    '"t0"."labels" is not distinct from "t0"."codes"::text[] and ' +
      '"t0"."labels" <> "t0"."labels"::text[] and ' +
      '"t0"."tokens" = "t0"."tokens"::uuid[]',
    [],
    'equality, null-safe under nullsEqual',
  );
  assertSql(
    whereSql('order', {
      labels: { contains: ['a'], length: { gt: { $ref: 'qty' } } },
    }),
    '"t0"."labels" @> $1::text[] and coalesce(cardinality("t0"."labels"), 0) > "t0"."qty"',
    ['{"a"}'],
    'values keep their cast',
  );
});

test('refs: range operators take a range of the same flavor, uncast', () => {
  assertSql(
    whereSql('order', {
      slot: {
        overlaps: { $ref: 'window' },
        contains: { $ref: 'window' },
        containedBy: { $ref: 'window' },
        adjacent: { $ref: 'window' },
        strictlyLeft: { $ref: 'window' },
        strictlyRight: { $ref: 'window' },
        notExtendsRight: { $ref: 'window' },
        notExtendsLeft: { $ref: 'window' },
      },
    }),
    [
      '&&',
      '@>',
      '<@',
      '-|-',
      '<<',
      '>>',
      '&<',
      '&>',
    ].map((op) => `"t0"."slot" ${op} "t0"."window"`).join(' and '),
    [],
    'every range operator',
  );
  assertSql(
    whereSql('order', {
      slot: {
        eq: { $ref: 'window' },
        neq: { $ref: 'window', nullsEqual: true },
      },
      window: { eq: { lower: 1, upper: 3 }, in: [{ lower: 1, upper: 2 }] },
    }),
    '"t0"."slot" = "t0"."window" and "t0"."slot" is distinct from "t0"."window" and ' +
      '"t0"."window" = $1::int4range and "t0"."window" = any($2::int4range[])',
    ['["1","3")', '{"[\\"1\\",\\"2\\")"}'],
    'equality against a column; values keep their casts',
  );
  assertSql(
    whereSql('order', {
      slot: { containsElement: { $ref: 'qty' } },
      serials: { containsElement: { $ref: 'total' } },
      span: { containsElement: { $ref: 'dueOn' } },
    }),
    '"t0"."slot" @> "t0"."qty"::int4 and ' +
      '"t0"."serials" @> "t0"."total"::int8 and ' +
      '"t0"."span" @> "t0"."due_on"::timestamptz',
    [],
    'containsElement casts the element to the subtype',
  );
});

test('refs: geo operators take a column of the same family and SRID', () => {
  const fns: [string, string][] = [
    ['intersects', 'ST_Intersects'],
    ['contains', 'ST_Contains'],
    ['within', 'ST_Within'],
    ['covers', 'ST_Covers'],
    ['coveredBy', 'ST_CoveredBy'],
    ['touches', 'ST_Touches'],
    ['crosses', 'ST_Crosses'],
    ['overlaps', 'ST_Overlaps'],
    ['disjoint', 'ST_Disjoint'],
    ['equals', 'ST_Equals'],
  ];
  assertSql(
    whereSql('order', {
      spot: Object.fromEntries(fns.map(([op]) => [op, { $ref: 'route' }])),
    }),
    fns.map(([, fn]) => `${fn}("t0"."spot", "t0"."route")`).join(' and '),
    [],
    'every geometry predicate',
  );
  assertSql(
    whereSql('order', {
      spot: {
        bboxIntersects: { $ref: 'route' },
        dWithin: { from: { $ref: 'route' }, distance: { $ref: 'total' } },
      },
      zone: {
        dWithin: { from: { $ref: 'home' }, distance: 100 },
        covers: { $ref: 'home' },
      },
    }),
    '"t0"."spot" && "t0"."route" and ' +
      'ST_DWithin("t0"."spot", "t0"."route", "t0"."total") and ' +
      'ST_DWithin("t0"."zone", "t0"."home", $1) and ST_Covers("t0"."zone", "t0"."home")',
    [100],
    'bbox, dWithin with either operand a column',
  );
  const point = { type: 'Point', coordinates: [1, 2] };
  assertSql(
    whereSql('order', {
      home: { dWithin: { from: point, distance: { $ref: 'qty' } } },
    }),
    'ST_DWithin("t0"."home", ST_SetSRID(ST_GeomFromGeoJSON($1), $2)::geography, "t0"."qty")',
    [JSON.stringify(point), 4326],
    'a value from, a column distance',
  );
});

test('refs: a vector distance takes a vector column; an undeclared side meets any', () => {
  assertSql(
    whereSql('order', {
      embedding: {
        dWithin: { from: { $ref: 'centroid' }, distance: { $ref: 'total' } },
      },
      centroid: {
        dWithin: { from: { $ref: 'anyVec' }, distance: 1, metric: 'cosine' },
      },
      anyVec: { dWithin: { from: { $ref: 'wide' }, distance: 1 } },
    }),
    '"t0"."embedding" <-> "t0"."centroid" <= "t0"."total" and ' +
      '"t0"."centroid" <=> "t0"."any_vec" <= $1 and ' +
      '"t0"."any_vec" <-> "t0"."wide" <= $2',
    [1, 1],
    'declared, undeclared operand, undeclared subject',
  );
  assertSql(
    whereSql('order', {
      embedding: { dWithin: { from: [1, 2, 3], distance: { $ref: 'qty' } } },
    }),
    '"t0"."embedding" <-> $1::vector(3) <= "t0"."qty"',
    ['[1,2,3]'],
    'a value keeps its cast',
  );
});

test('refs: a tsvector query takes a text column — a saved search', () => {
  assertSql(
    whereSql('order', { search: { query: { $ref: 'note' } } }),
    '"t0"."search" @@ websearch_to_tsquery("t0"."note")',
    [],
    'no regconfig recorded',
  );
  assertSql(
    whereSql('order', { search: { query: { $ref: 'product.title' } } }),
    '"t0"."search" @@ websearch_to_tsquery((select "t1_i18n"."title" from "public"."products" as "t1" ' +
      'left join lateral (select s.* from "public"."product_i18n" as s where s."product_id" = "t1"."id" order by s."lang" limit 1) as "t1_i18n" on true ' +
      'where "t0"."product_id" = "t1"."id" limit 1))',
    [],
    'through a hop, to a translated prop',
  );
});

test('refs: the structured families refuse other classes and the shorthand', () => {
  const none = (at: string, why: string) =>
    `\`${at}\` does not take a column reference — ${why}`;
  const shorthand = (kind: string, eq: boolean) =>
    `a ${kind} column has no equality shorthand — name the operator${
      eq ? ', `{ eq: { $ref: … } }`' : ''
    }`;
  refused(
    { labels: { $ref: 'labels' } },
    none('where.labels', shorthand('list', true)),
  );
  refused(
    { slot: { $ref: 'slot' } },
    none('where.slot', shorthand('range', true)),
  );
  refused(
    { spot: { $ref: 'spot' } },
    none('where.spot', shorthand('geometry', false)),
  );
  refused(
    { embedding: { $ref: 'centroid' } },
    none('where.embedding', shorthand('vector', false)),
  );
  refused(
    { search: { $ref: 'note' } },
    none('where.search', shorthand('tsvector', false)),
  );
  refused(
    { zone: { dWithin: { $ref: 'home' } } },
    none(
      'where.zone.dWithin',
      'it takes { from, distance }, and either may be a reference',
    ),
  );
  refused(
    { embedding: { dWithin: { $ref: 'centroid' } } },
    none(
      'where.embedding.dWithin',
      'it takes { from, distance }, and either may be a reference',
    ),
  );
  refused(
    { sizes: { contains: { $ref: 'labels' } } },
    "`where.sizes.contains` takes a list of numeric; 'labels' is a list of string",
  );
  refused(
    { sizes: { contains: { $ref: 'qty' } } },
    "`where.sizes.contains` takes a list of numeric; 'qty' is numeric",
  );
  refused(
    { slot: { overlaps: { $ref: 'serials' } } },
    "`where.slot.overlaps` takes range int4; 'serials' is range int8",
  );
  refused(
    { slot: { overlaps: { $ref: 'serials', nullsEqual: true } } },
    '`where.slot.overlaps.nullsEqual` is null-safe equality, which exists for `eq`, `neq` and the equality shorthand only',
  );
  refused(
    { span: { containsElement: { $ref: 'qty' } } },
    "`where.span.containsElement` takes date; 'qty' is numeric",
  );
  refused(
    { slot: { in: { $ref: 'labels' } } },
    "`where.slot.in` takes a list of range int4; 'labels' is a list of string",
  );
  refused(
    { spot: { within: { $ref: 'area' } } },
    "`where.spot.within` takes geometry (SRID 4326); 'area' is geometry (SRID 3857)",
  );
  refused(
    { spot: { within: { $ref: 'home' } } },
    "`where.spot.within` takes geometry (SRID 4326); 'home' is geography (SRID 4326)",
  );
  refused(
    {
      zone: { dWithin: { from: { $ref: 'home' }, distance: { $ref: 'note' } } },
    },
    "`where.zone.dWithin.distance` takes numeric; 'note' is string",
  );
  refused(
    { embedding: { dWithin: { from: { $ref: 'wide' }, distance: 1 } } },
    "`where.embedding.dWithin.from` takes vector(3); 'wide' is vector(4)",
  );
  refused(
    { search: { query: { $ref: 'qty' } } },
    "`where.search.query` takes string; 'qty' is numeric",
  );
  refused(
    { search: { query: { $ref: 'search' } } },
    "`where.search.query` references 'search', a TsVector column — it has no comparison class",
  );
});

// ---------------------- order operands (stage 5) ----------------------

/** The ORDER BY of a findMany over `modelKey` — the whole statement's tail
 * from the last ` order by `, laterals and all. */
function orderText(modelKey: string, orderBy: Rec, lang?: string): string {
  const text = findText(modelKey, { select: { id: true }, orderBy }, lang);
  return text.slice(text.lastIndexOf(' order by ') + ' order by '.length);
}

test("refs: distanceFrom and rank take a column of the order key's row", () => {
  assertEq(
    orderText('order', {
      spot: { distanceFrom: { $ref: 'route' }, dir: 'desc' },
    }),
    '"t0"."spot" <-> "t0"."route" desc',
    'geometry',
  );
  assertEq(
    orderText('order', {
      embedding: {
        distanceFrom: { $ref: 'anyVec' },
        metric: 'cosine',
        dir: 'asc',
      },
    }),
    '"t0"."embedding" <=> "t0"."any_vec" asc',
    'vector, an undeclared operand',
  );
  assertEq(
    orderText('order', {
      search: { rank: { $ref: 'buyer.name' }, dir: 'desc' },
    }),
    'ts_rank("t0"."search", websearch_to_tsquery((select "t1"."name" from "public"."people" as "t1" where "t0"."buyer_id" = "t1"."id" limit 1))) desc',
    'rank through a hop',
  );
});

test('refs: an order operand refuses $outer, $root and other classes', () => {
  const person = modelOf('person');
  refusal(
    () =>
      compileFindMany(refCtx(), person, {
        select: {
          id: true,
          orders: {
            orderBy: { spot: { distanceFrom: { $outer: 'id' }, dir: 'asc' } },
          },
        },
      }),
    'cosmo: order: `select.orders.orderBy.spot.distanceFrom` references `$outer` in an order operand — an order key reads its own row, named with `$ref` (an enclosing row is not reachable there yet) (docs/column-references/outer-row.md)',
    '$outer in an include order',
  );
  refusal(
    () =>
      orderText('order', {
        spot: { distanceFrom: { $root: 'spot' }, dir: 'asc' },
      }),
    'cosmo: order: `orderBy.spot.distanceFrom` references `$root` in an order operand — an order key reads its own row, named with `$ref` (an enclosing row is not reachable there yet) (docs/column-references/outer-row.md)',
    '$root',
  );
  refusal(
    () =>
      orderText('order', {
        spot: { distanceFrom: { $ref: 'area' }, dir: 'asc' },
      }),
    "cosmo: order: `orderBy.spot.distanceFrom` takes geometry (SRID 4326); 'area' is geometry (SRID 3857) (docs/column-references/outer-row.md)",
    'another SRID',
  );
  refusal(
    () => orderText('order', { search: { rank: { $ref: 'qty' }, dir: 'asc' } }),
    "cosmo: order: `orderBy.search.rank` takes string; 'qty' is numeric (docs/column-references/outer-row.md)",
    'rank takes text',
  );
  refusal(
    () =>
      orderText('order', {
        spot: { distanceFrom: { $ref: 'route', nullsEqual: true }, dir: 'asc' },
      }),
    'cosmo: order: `orderBy.spot.distanceFrom.nullsEqual` is null-safe equality, which exists for `eq`, `neq` and the equality shorthand only (docs/column-references/outer-row.md)',
    'no nullsEqual',
  );
});

test('refs: a translated rank operand reads the lateral and the level shadow', () => {
  const text = orderText(
    'product',
    { search: { rank: { $ref: 'title' }, dir: 'desc' } },
    'de',
  );
  assert(
    text.endsWith(
      'ts_rank("t0"."search", websearch_to_tsquery("t0_i18n"."title")) desc',
    ),
    `a translated operand reads its lateral: ${text}`,
  );
  const product = modelOf('product');
  assertEq(
    levelReadsShadow(product, {
      orderBy: { search: { rank: { $ref: 'title' }, dir: 'asc' } },
    }),
    true,
    'an order operand naming a translated prop reads the shadow',
  );
  assertEq(
    levelReadsShadow(product, {
      orderBy: { search: { rank: { $ref: 'sku' }, dir: 'asc' } },
    }),
    false,
    'an untranslated one does not',
  );
});

test("refs: a groupBy order operand names a by column; a cursor's anchor its own", () => {
  const { text } = render(
    compileGroupBy(refCtx(), modelOf('order'), {
      by: ['spot', 'route'],
      orderBy: { spot: { distanceFrom: { $ref: 'route' }, dir: 'asc' } },
    }).statement,
  );
  // A geo or vector key groups by its projected form; a distance order
  // needs the columns themselves grouped too.
  assert(
    text.endsWith(
      ' end, "t0"."spot", "t0"."route" order by "t0"."spot" <-> "t0"."route" asc',
    ),
    `grouped: ${text}`,
  );
  const constant = render(
    compileGroupBy(refCtx(), modelOf('order'), {
      by: ['embedding', 'qty'],
      orderBy: { embedding: { distanceFrom: [1, 2, 3], dir: 'asc' } },
    }).statement,
  ).text;
  assert(
    constant.includes(
      'group by "t0"."embedding"::text, "t0"."qty", "t0"."embedding" order by "t0"."embedding" <-> $1::vector(3) asc',
    ),
    `a constant operand too: ${constant}`,
  );
  const plain = render(
    compileGroupBy(refCtx(), modelOf('order'), {
      by: ['embedding'],
      orderBy: { _count: { _all: 'asc' } },
    }).statement,
  ).text;
  assert(
    plain.includes('group by "t0"."embedding"::text order by'),
    `no distance order, no extra keys: ${plain}`,
  );
  refusal(
    () =>
      compileGroupBy(refCtx(), modelOf('order'), {
        by: ['spot'],
        orderBy: { spot: { distanceFrom: { $ref: 'route' }, dir: 'asc' } },
      }),
    "cosmo: order: `orderBy.spot.distanceFrom` references 'route', which is not one of the grouped columns — a group's reference names a grouped column (spot) or an aggregate — '_count._all', '_sum.<column>', '_avg.<column>', '_min.<column>', '_max.<column>', '_count.<column>' (docs/column-references/outer-row.md)",
    'a non-by column',
  );
  const cursor = findText('order', {
    select: { id: true },
    orderBy: { spot: { distanceFrom: { $ref: 'route' }, dir: 'asc' } },
    cursor: { id: 7 },
    take: 2,
  });
  // The anchor recomputes the operand on the anchor row: its own route.
  assert(
    /\(select "t1"\."spot" <-> "t1"\."route" from "public"\."orders" as "t1" where "t1"\."id" = \$1 limit 1\)/
      .test(cursor),
    `the anchor's own operand: ${cursor}`,
  );
});

test('refs: unique selectors and cursors take none', () => {
  const order = modelOf('order');
  refusal(
    () =>
      compileUpdate(refCtx(), order, {
        where: { token: { $ref: 'accountId' } },
        data: { qty: 1 },
      }),
    'cosmo: order: `where.token` does not take a column reference — a unique selector names one row by value (docs/column-references/outer-row.md)',
    'unique shorthand',
  );
  refusal(
    () =>
      compileUpdate(refCtx(), order, {
        where: { id: { eq: { $ref: 'qty' } } },
        data: { qty: 1 },
      }),
    'cosmo: order: `where.id.eq` does not take a column reference — a unique selector names one row by value (docs/column-references/outer-row.md)',
    'unique eq',
  );
  refusal(
    () =>
      compileFindMany(refCtx(), order, {
        cursor: { id: { $ref: 'qty' } },
        orderBy: { id: 'asc' },
        take: 2,
      }),
    'cosmo: order.findMany: `cursor.id` must be a plain primary-key value, got an object (docs/querying/pagination.md)',
    'a cursor is values',
  );
});

// ---------------------- counts and groups (stage 3) ----------------------

test("refs: a _count operand is the owner row's", () => {
  const count = (test: string) =>
    `(select ${test} from "public"."orders" as "t1" where "t0"."id" = "t1"."buyer_id")`;
  assertSql(
    whereSql('person', { orders: { _count: { gt: { $ref: 'score' } } } }),
    count('count(*) > "t0"."score"'),
    [],
    'an operator',
  );
  assertSql(
    whereSql('person', { orders: { _count: { $ref: 'score' } } }),
    count('count(*) = "t0"."score"'),
    [],
    'the shorthand is equality',
  );
  assertSql(
    whereSql('person', {
      orders: { _count: { lte: { $ref: 'manager.score' }, gt: 1 } },
    }),
    count(
      'count(*) <= (select "t2"."score" from "public"."people" as "t2" ' +
        'where "t0"."manager_id" = "t2"."id" limit 1) and count(*) > $1',
    ),
    [1],
    'a hop from the owner; values keep their slots',
  );
  assertSql(
    whereSql('person', {
      orders: {
        _count: {
          where: { qty: { gt: { $outer: 'score' } } },
          lt: { $ref: 'score' },
        },
      },
    }),
    '(select count(*) < "t0"."score" from "public"."orders" as "t1" where "t0"."id" = "t1"."buyer_id" and ' +
      '"t1"."qty" > "t0"."score")',
    [],
    "the inner where's $outer and the operand's $ref: both the person",
  );
  assertSql(
    whereSql('order', {
      buyer: { orders: { _count: { gte: { $outer: 'qty' } } } },
    }),
    'exists (select 1 from "public"."people" as "t1" where "t0"."buyer_id" = "t1"."id" and ' +
      '(select count(*) >= "t0"."qty" from "public"."orders" as "t2" where "t1"."id" = "t2"."buyer_id"))',
    [],
    'nested: the owner is the buyer, its $outer the order',
  );
  const fromPerson = (where: Rec, message: string) =>
    refused(where, message, 'person');
  fromPerson(
    { orders: { _count: { gt: { $ref: 'name' } } } },
    "`where.orders._count.gt` takes numeric; 'name' is string",
  );
  fromPerson(
    { orders: { _count: { gt: { $outer: 'score' } } } },
    "`where.orders._count.gt` references the enclosing row with `$outer`, but no row encloses this `where` — `$outer` exists inside a relation filter (`X: { some: … }`, a to-one `X: { … }`, `_count`'s or an aggregate's `where`) and in an include's or a `_count` select's `where`",
  );
  fromPerson(
    { orders: { _count: { in: { $ref: 'score' } } } },
    "`where.orders._count.in` takes a list of numeric; 'score' is numeric",
  );
});

/** A groupBy's HAVING text over `order`. */
function havingText(by: string[], having: Rec, modelKey = 'order'): string {
  const { text } = render(
    compileGroupBy(refCtx(), modelOf(modelKey), { by, having }).statement,
  );
  return text.slice(text.indexOf(' having ') + ' having '.length);
}

test('refs: having names a grouped column or an aggregate', () => {
  const cases: [string[], Rec, string][] = [
    [
      ['buyerId', 'qty'],
      { qty: { gt: { $ref: 'buyerId' } } },
      '"t0"."qty" > "t0"."buyer_id"',
    ],
    [['qty'], { qty: { $ref: '_max.qty' } }, '"t0"."qty" = max("t0"."qty")'],
    [
      ['buyerId'],
      { _sum: { total: { gt: { $ref: '_sum.qty' } } } },
      'sum("t0"."total") > sum("t0"."qty")::float8',
    ],
    [
      ['buyerId'],
      { _count: { _all: { lt: { $ref: '_count.note' } } } },
      'count(*) < count("t0"."note")',
    ],
    [
      ['buyerId'],
      { _max: { placedAt: { gt: { $ref: '_min.dueOn' } } } },
      'max("t0"."placed_at") > min("t0"."due_on")',
    ],
    [
      ['buyerId'],
      { _avg: { qty: { $ref: '_avg.total', nullsEqual: true } } },
      'avg("t0"."qty")::float8 is not distinct from avg("t0"."total")',
    ],
    [
      ['buyerId'],
      { OR: [{ NOT: { _count: { _all: { gte: { $ref: 'buyerId' } } } } }] },
      '(not (count(*) >= "t0"."buyer_id"))',
    ],
  ];
  for (const [by, having, text] of cases) {
    assertEq(havingText(by, having), text, JSON.stringify(having));
  }
});

test('refs: a having reference outside the group vocabulary is refused', () => {
  const vocabulary =
    "a group's reference names a grouped column (qty) or an aggregate — '_count._all', '_sum.<column>', '_avg.<column>', '_min.<column>', '_max.<column>', '_count.<column>'";
  const groupRefused = (having: Rec, message: string, modelKey = 'order') =>
    refusal(
      () =>
        compileGroupBy(refCtx(), modelOf(modelKey), {
          by: modelKey === 'order' ? ['qty'] : ['name'],
          having,
        }),
      `cosmo: ${modelKey}: ${message} (docs/column-references/outer-row.md)`,
      message,
    );
  groupRefused(
    { qty: { gt: { $ref: 'total' } } },
    `\`having.qty.gt\` references 'total', which is not one of the grouped columns — ${vocabulary}`,
  );
  groupRefused(
    { qty: { gt: { $ref: 'buyer.score' } } },
    `\`having.qty.gt\` references 'buyer.score', but a group has no row to step through relations from — ${vocabulary}`,
  );
  groupRefused(
    { qty: { gt: { $outer: 'qty' } } },
    `\`having.qty.gt\` references \`$outer\`, but a group has no enclosing row — ${vocabulary}`,
  );
  groupRefused(
    { qty: { gt: { $ref: '_sum' } } },
    `\`having.qty.gt\` references '_sum' — ${vocabulary}`,
  );
  groupRefused(
    { qty: { gt: { $ref: '_sum.qty.x' } } },
    `\`having.qty.gt\` references '_sum.qty.x' — ${vocabulary}`,
  );
  groupRefused(
    { qty: { gt: { $ref: '_sum.qtty' } } },
    "`having.qty.gt` references '_sum.qtty': order has no column 'qtty' (did you mean 'qty'?)",
  );
  groupRefused(
    { qty: { gt: { $ref: '_sum.zzzzzz' } } },
    "`having.qty.gt` references '_sum.zzzzzz': order has no column 'zzzzzz'",
  );
  refusal(
    () =>
      compileGroupBy(refCtx(), modelOf('order'), {
        by: ['qty'],
        having: { qty: { gt: { $ref: '_sum.note' } } },
      }),
    // The aggregate compiler's own rule, as for `_sum: { note: … }`.
    'cosmo: order: `_sum.note` needs a numeric column — it is string (docs/querying/aggregates.md)',
    'a sum of text',
  );
  groupRefused(
    { qty: { gt: { $ref: '_min.note' } } },
    "`having.qty.gt` takes numeric; '_min.note' is string",
  );
  refusal(
    () =>
      compileGroupBy(refCtx(), modelOf('order'), {
        by: ['qty', 'meta'],
        having: { qty: { eq: { $ref: 'meta' } } },
      }),
    "cosmo: order: `having.qty.eq` references 'meta', a Json column — a document has no comparison class (docs/column-references/outer-row.md)",
    'a grouped Json column',
  );
  groupRefused(
    { _max: { qty: { gt: { $ref: '_min.meta' } } } },
    "`having._max.qty.gt` references '_min.meta', which has no comparison class",
  );
  groupRefused(
    { name: { eq: { $ref: 'name', nullsEqual: 1 } } },
    '`having.name.eq.nullsEqual` expects true or false, got 1',
    'person',
  );
  groupRefused(
    { _count: { _all: { gt: { $ref: '_count.friends' } } } },
    "`having._count._all.gt` references '_count.friends', a Custom column, resolved in the application — it has no SQL value",
    'person',
  );
});

test("refs: a bulk mutation's where and a _count filter's where take them", () => {
  const { text } = render(
    compileUpdateMany(refCtx(), modelOf('order'), {
      where: { qty: { gt: { $ref: 'buyer.score' } } },
      data: { qty: 1 },
    }).statement,
  );
  assert(
    text.includes(
      'where "t0"."qty" > (select "t1"."score" from "public"."people" as "t1" where "t0"."buyer_id" = "t1"."id" limit 1)',
    ),
    `updateMany: ${text}`,
  );
  const counted = render(
    compileFindMany(refCtx(), modelOf('person'), {
      select: { id: true },
      where: {
        orders: {
          _count: { where: { qty: { gt: { $ref: 'total' } } }, gt: 1 },
        },
      },
    }).statement,
  );
  assert(
    counted.text.includes(
      '(select count(*) > $1 from "public"."orders" as "t1" where "t0"."id" = "t1"."buyer_id" and "t1"."qty" > "t1"."total")',
    ),
    `_count where: ${counted.text}`,
  );
  const correlated = render(
    compileUpdateMany(refCtx({ lang: 'de' }), modelOf('product'), {
      where: { orders: { some: { note: { eq: { $outer: 'title' } } } } },
      data: { sku: 'x' },
    }).statement,
  ).text;
  assert(
    correlated.includes(
      'from "public"."products" as "t0" left join lateral (select s.* from "public"."product_i18n" as s',
    ) &&
      correlated.includes(
        'exists (select 1 from "public"."orders" as "t1" where "t0"."id" = "t1"."product_id" and "t1"."note" = "t0_i18n"."title")',
      ),
    `$outer to the updated row's translated prop: ${correlated}`,
  );
});

test('refs: JSON keeps the keys as data', () => {
  assertSql(
    whereSql('order', { meta: { where: { eq: { $ref: '#/defs/a' } } } }),
    '("t0"."meta")::jsonb = $1::jsonb',
    [{ $ref: '#/defs/a' }],
    'a document with a $ref key',
  );
  assertSql(
    whereSql('order', {
      meta: {
        as: 'object',
        where: { filter: { key: '$ref', condition: { eq: { $ref: 'note' } } } },
      },
    }),
    '("t0"."meta")::jsonb -> $1::text = $2::jsonb',
    ['$ref', { $ref: 'note' }],
    'a nested key and value',
  );
});

// ---------------------- footprint ----------------------

test('refs: a reference is never a level-3 pin (the uuid regression)', () => {
  const order = modelOf('order');
  // `uuid` normalizes `String(value)`: an object pinned "[object object]"
  // and the subscription never matched a real change.
  assertEq(
    extractEquality(order, { token: { eq: { $ref: 'accountId' } } }),
    null,
    'eq',
  );
  assertEq(
    extractEquality(order, { token: { $ref: 'accountId' } }),
    null,
    'shorthand',
  );
  assertEq(
    extractEquality(order, {
      id: 7,
      token: { in: { $ref: 'tokens' } },
      accountId: { eq: { $ref: 'token', nullsEqual: true } },
    })?.map((p) => ({ column: p.column, keys: [...p.keys] })),
    [{ column: 'id', keys: ['n:7'] }],
    'the values still pin',
  );
  assertEq(
    extractEquality(order, {
      token: { eq: '00000000-0000-0000-0000-00000000000A' },
    })?.map((p) => [...p.keys]),
    [['s:00000000-0000-0000-0000-00000000000a']],
    'a uuid value pins',
  );
});

function countSets(footprint: Footprint) {
  return [...footprint].map(([key, entry]) => [key, {
    scopes: entry.scopes,
    counted: entry.counted,
    count: entry.count === 'all' ? 'all' : [...entry.count].sort(),
  }]);
}

test('refs: footprint — a reference reads in its region; a hop is a counted scope', () => {
  const footprint: Footprint = new Map();
  compileLiveList(refCtx({ footprint }), modelOf('order'), {
    select: { id: true },
    where: { qty: { gt: { $ref: 'account.owner.score' } } },
    pageSize: 10,
  });
  assertEq(countSets(footprint), [
    ['public.orders', {
      scopes: 1,
      counted: true,
      count: ['account_id', 'qty'],
    }],
    ['public.accounts', {
      scopes: 1,
      counted: true,
      count: ['deleted_at', 'id', 'owner_id'],
    }],
    ['public.people', { scopes: 1, counted: true, count: ['id', 'score'] }],
  ], 'where references decide rows');
  const self: Footprint = new Map();
  compileLiveList(refCtx({ footprint: self }), modelOf('person'), {
    select: { id: true },
    where: { score: { gt: { $ref: 'manager.score' } } },
    pageSize: 10,
  });
  assertEq(
    self.get('public.people')!.scopes,
    2,
    'a self-hop is a second scope: narrowing off for the table',
  );
});

test('refs: footprint — a translated hop is one more shadow scope', () => {
  const footprint: Footprint = new Map();
  compileLiveList(
    refCtx({ footprint, lang: 'de', membership: true }),
    modelOf('order'),
    {
      select: { id: true, product: { select: { title: true } } },
      where: { note: { eq: { $ref: 'product.title' } } },
      pageSize: 10,
    },
  );
  // The include's lateral and the hop's: the single-scope rule keeps
  // membership conjuncts off the shadow table, so a translation of a
  // product outside the result still reaches the query.
  assertEq(
    footprint.get('public.product_i18n')!.scopes,
    2,
    'two shadow scopes',
  );
  assertEq(footprint.get('public.products')!.scopes, 2, 'two product scopes');
});

test('refs: a reference to a translated prop reads the level shadow', () => {
  const product = modelOf('product');
  const reads = (where: Rec) => levelReadsShadow(product, { where });
  assertEq(reads({ sku: { eq: { $ref: 'title' } } }), true, 'eq');
  assertEq(
    reads({ sku: { $ref: 'title', nullsEqual: true } }),
    true,
    'shorthand',
  );
  assertEq(reads({ sku: { NOT: { in: { $ref: 'title' } } } }), true, 'nested');
  assertEq(reads({ OR: [{ sku: { lt: { $ref: 'title' } } }] }), true, 'OR');
  // Only the last segment is read: over-approximating is the sound side.
  assertEq(reads({ sku: { eq: { $ref: 'x.title' } } }), true, 'through a hop');
  assertEq(reads({ sku: { eq: { $ref: 'sku' } } }), false, 'untranslated');
  assertEq(reads({ sku: { in: ['a', { b: 1 }] } }), false, 'values');
  assertEq(reads({ sku: { eq: { $ref: 5 } } }), false, 'no string path');
  assertEq(
    reads({ sku: new Date(0), id: new Uint8Array([1]), title2: null }),
    false,
    'leaves',
  );
});

// ---------------------- statement cache ----------------------

test('refs: a reference is shape — one path shares an entry, another does not', () => {
  const cache = new StatementCache({ statements: 64, shadow: true });
  const order = modelOf('order');
  const run = (query: Rec) =>
    compileThrough(
      cache,
      'order.findMany',
      query,
      sql,
      () =>
        refCtx({
          lang: query.lang as string | undefined,
          langFromQuery: query.lang !== undefined,
        }),
      (c) => compileFindMany(c, order, query),
    ).statement as unknown as { args: unknown[] };
  const byPath = (path: string, qty: number) => ({
    select: { id: true },
    where: { total: { gt: { $ref: path } }, qty },
  });
  run(byPath('account.balance', 2));
  run(byPath('account.balance', 3));
  assertEq(
    counters(cache.stats),
    { hits: 1, compiles: 1, bypasses: 0, size: 1 },
    'one path, other values: a hit',
  );
  run(byPath('account.creditLimit', 2));
  run({ select: { id: true }, where: { total: { gt: 5 }, qty: 2 } });
  run({
    select: { id: true },
    where: { total: { eq: { $ref: 'account.balance', nullsEqual: true } } },
  });
  run({
    select: { id: true },
    where: { total: { eq: { $ref: 'account.balance' } } },
  });
  assertEq(cache.stats.size, 5, 'another path, a value, nullsEqual: entries');
  // `endsWith` renders its operand twice; a translated hop carries the
  // query lang, so the hit re-binds it in both places (shadow mode checks
  // the hit against a fresh compile).
  const ends = (lang: string) => ({
    lang,
    select: { id: true },
    where: { note: { endsWith: { $ref: 'product.title' } } },
  });
  run(ends('de'));
  const hit = run(ends('fr'));
  assertEq(cache.stats.hits, 2, 'a hit');
  assertEq(
    hit.args.filter((arg) => arg === 'fr').length,
    2,
    'the lang, twice',
  );
});

test('refs: an order operand is shape and reads in the order region', () => {
  const cache = new StatementCache({ statements: 64, shadow: true });
  const order = modelOf('order');
  const run = (query: Rec) =>
    compileThrough(
      cache,
      'order.findMany',
      query,
      sql,
      () => refCtx(),
      (c) => compileFindMany(c, order, query),
    );
  const by = (operand: unknown) => ({
    select: { id: true },
    orderBy: { spot: { distanceFrom: operand, dir: 'asc' } },
  });
  run(by({ $ref: 'route' }));
  run(by({ $ref: 'route' }));
  run(by({ type: 'Point', coordinates: [2, 3] }));
  run(by({ $ref: 'route' }));
  assertEq(
    counters(cache.stats),
    { hits: 2, compiles: 2, bypasses: 0, size: 2 },
    'one path shares an entry; a value is another',
  );
  const footprint: Footprint = new Map();
  compileLiveList(refCtx({ footprint }), order, {
    select: { id: true },
    orderBy: { spot: { distanceFrom: { $ref: 'route' }, dir: 'asc' } },
    pageSize: 10,
  });
  const entry = footprint.get('public.orders')!;
  assertEq(
    [...(entry.place as Set<string>)].sort(),
    ['route', 'spot'],
    'the operand places rows',
  );
  assertEq(
    entry.count === 'all' ? 'all' : [...entry.count].sort(),
    [],
    'and decides none',
  );
});

// ---------------------- writes (stage 4) ----------------------

/** The statement text of an `order.updateMany` with `data`. */
function dataSql(data: Rec, modelKey = 'order', lang?: string): string {
  return render(
    compileUpdateMany(refCtx({ lang }), modelOf(modelKey), {
      where: {},
      data,
    }).statement,
  ).text;
}

/** A data refusal from `order.updateMany`. */
function dataRefused(data: Rec, message: string, modelKey = 'order'): void {
  refusal(
    () => dataSql(data, modelKey),
    `cosmo: ${modelKey}: ${message} (docs/column-references/outer-row.md)`,
    message,
  );
}

function includes(text: string, piece: string, label: string): void {
  assert(text.includes(piece), `${label}: ${text}`);
}

test("refs: a replacement is the column, read off the UPDATE's own row", () => {
  const text = dataSql({
    note: { $ref: 'code' },
    code: { $ref: 'note' },
    token: { $ref: 'accountId' },
    status: { $ref: 'target' },
    spot: { $ref: 'spot' },
    slot: { $ref: 'slot' },
    flags: { $ref: 'mask' },
    total: { $ref: 'account.balance' },
    placedAt: null,
  });
  includes(
    text,
    'set "note" = "u2"."code", "code" = "u2"."note", "token" = "u2"."account_id", "status" = "u2"."target", "spot" = "u2"."spot", "slot" = "u2"."slot", "flags" = "u2"."mask", "total" = (select "t3"."balance" from "public"."accounts" as "t3" where "u2"."account_id" = "t3"."id" and "t3"."deleted_at" is null limit 1), "placed_at" = $1::timestamp with time zone',
    'no cast; a hop reads the pre-update key; values keep theirs',
  );
});

test('refs: numeric ops take a numeric column, uncast', () => {
  includes(
    dataSql({
      qty: { increment: { $ref: 'buyer.score' }, multiply: 2 },
      total: { decrement: { $ref: 'qty' }, divide: { $ref: 'total' } },
    }),
    'set "qty" = (("u2"."qty" + (select "t3"."score" from "public"."people" as "t3" where "u2"."buyer_id" = "t3"."id" limit 1)) * $1::integer), "total" = (("u2"."total" - "u2"."qty") / "u2"."total")',
    'operands beside values',
  );
  dataRefused(
    { qty: { increment: { $ref: 'note' } } },
    "`data.qty.increment` takes numeric; 'note' is string",
  );
});

test('refs: list ops — the whole list, an element, cast for Postgres 13', () => {
  includes(
    dataSql({
      labels: { push: { $ref: 'note' }, remove: { $ref: 'code' } },
      sizes: { push: { $ref: 'sizes' } },
      tokens: { $ref: 'tokens' },
    }),
    'set "labels" = array_cat(coalesce(array_remove("u2"."labels", "u2"."code"::text), \'{}\'), array["u2"."note"]::text[]), "sizes" = array_cat(coalesce("u2"."sizes", \'{}\'), "u2"."sizes"::integer[]), "tokens" = "u2"."tokens"',
    'element and list push, element remove, list replacement',
  );
  includes(
    dataSql({ labels: { set: { $ref: 'labels' }, push: ['x'] } }),
    'set "labels" = array_cat(coalesce("u2"."labels", \'{}\'), $1::text[])',
    '`set` takes a list reference',
  );
  dataRefused(
    { labels: { push: { $ref: 'qty' } } },
    "`data.labels.push` takes string or a list of string; 'qty' is numeric",
  );
  dataRefused(
    { labels: { remove: { $ref: 'labels' } } },
    "`data.labels.remove` takes string; 'labels' is a list of string",
  );
  dataRefused(
    { tokens: { $ref: 'labels' } },
    "`data.tokens` takes a list of uuid; 'labels' is a list of string",
  );
});

test("refs: a list's elements are values, never references", () => {
  const why =
    "does not take a column reference — an array's elements are values; a reference stands for the whole list, or for one element of `push` / `remove`";
  dataRefused({ labels: ['a', { $ref: 'note' }] }, `\`data.labels[1]\` ${why}`);
  dataRefused(
    { labels: { push: [{ $ref: 'note' }] } },
    `\`data.labels.push[0]\` ${why}`,
  );
  dataRefused(
    { labels: { remove: ['a', { $ref: 'note' }] } },
    `\`data.labels.remove[1]\` ${why}`,
  );
  dataRefused(
    { labels: { set: [{ $ref: 'note' }] } },
    `\`data.labels.set[0]\` ${why}`,
  );
});

test('refs: Json and jsonb[] keep the keys as data in writes', () => {
  const docs = render(
    compileUpdateMany(refCtx(), modelOf('order'), {
      where: {},
      data: {
        meta: { $ref: '#/defs/a' },
        docs: [{ $ref: '#/defs/b' }],
      },
    }).statement,
  );
  includes(
    docs.text,
    'set "meta" = $1::jsonb, "docs" = $2::jsonb[]',
    'bound as documents',
  );
  assertEq(docs.params[0], { $ref: '#/defs/a' }, 'the document');
});

test('refs: translated props read and written in an UPDATE', () => {
  const text = dataSql({ sku: { $ref: 'title' } }, 'product', 'de');
  includes(
    text,
    'update "public"."products" as "u2" set "sku" = (select s."title" from "public"."product_i18n" as s where s."product_id" = "u2"."id" order by case when s."lang" = $1 then 0 else 1 end, s."lang" limit 1)',
    "a correlated pick: no FROM item can join the UPDATE's row",
  );
  const written = dataSql(
    { title: { $ref: 'sku' }, sku: 'x' },
    'product',
    'de',
  );
  includes(
    written,
    'insert into "public"."product_i18n" ("product_id", "lang", "title") select s."id", $3::text, "s"."sku" from "w1" as s',
    "the shadow upsert reads sel's copy",
  );
  // A translated target written from a translated prop: sel resolved it.
  const both = render(
    compileUpdate(refCtx({ lang: 'de' }), modelOf('product'), {
      where: { id: 1 },
      data: { title: { $ref: 'title' } },
    }).statement,
  ).text;
  includes(both, 'select s."id", $', 'the upsert');
  includes(both, ', s."__tr_title" from "w1" as s', "sel's translation");
});

test('refs: data reads its own row, in update positions only', () => {
  const order = modelOf('order');
  const noRow =
    'does not take a column reference — a create writes a row that does not exist yet, so there is no column to read; references in data are for `update`';
  refusal(
    () => compileCreate(refCtx(), order, { data: { note: { $ref: 'code' } } }),
    `cosmo: order: \`data.note\` ${noRow} (docs/column-references/outer-row.md)`,
    'create',
  );
  refusal(
    () =>
      compileUpsert(refCtx(), order, {
        where: { id: 1 },
        update: { note: { $ref: 'code' } },
        create: { qty: { $ref: 'qty' } },
      }),
    `cosmo: order: \`create.qty\` ${noRow} (docs/column-references/outer-row.md)`,
    "upsert's create branch",
  );
  refusal(
    () =>
      compileCreate(refCtx({ lang: 'de' }), modelOf('product'), {
        data: { title: { $ref: 'sku' } },
      }),
    `cosmo: product: \`data.title\` ${noRow} (docs/column-references/outer-row.md)`,
    "a create's translation row",
  );
  includes(
    render(
      compileUpsert(refCtx(), order, {
        where: { id: 1 },
        update: { note: { $ref: 'code' } },
        create: { note: 'x' },
      }).statement,
    ).text,
    'set "note" = "u2"."code"',
    "upsert's update branch",
  );
  dataRefused(
    { note: { $outer: 'code' } },
    "`data.note` references `$outer` in data — a write reads its own row, named with `$ref` (a parent row in a nested write's data is not reachable yet)",
  );
  dataRefused(
    { note: { $ref: 'code', nullsEqual: true } },
    '`data.note.nullsEqual` is null-safe equality, which exists for `eq`, `neq` and the equality shorthand only',
  );
  dataRefused(
    { note: { $ref: 'qty' } },
    "`data.note` takes string; 'qty' is numeric",
  );
});

test('refs: nested and bare belongs-to payloads read their own rows', () => {
  const text = render(
    compileUpdate(refCtx(), modelOf('person'), {
      where: { id: 1 },
      data: {
        manager: { name: { $ref: 'manager.name' } },
        orders: {
          update: { where: {}, data: { note: { $ref: 'product.sku' } } },
        },
      },
    }).statement,
  ).text;
  includes(
    text,
    'update "public"."people" as "u5" set "name" = (select "t6"."name" from "public"."people" as "t6" where "u5"."manager_id" = "t6"."id" limit 1)',
    "the manager's row",
  );
  includes(
    text,
    'set "note" = (select "t11"."sku" from "public"."products" as "t11" where "u10"."product_id" = "t11"."id" limit 1)',
    "each order's row",
  );
});

test('refs: a data reference is shape', () => {
  const cache = new StatementCache({ statements: 64, shadow: true });
  const order = modelOf('order');
  const run = (data: Rec) =>
    compileThrough(
      cache,
      'order.updateMany',
      { where: {}, data },
      sql,
      () => refCtx(),
      (c) => compileUpdateMany(c, order, { where: {}, data }),
    );
  run({ note: { $ref: 'code' }, qty: 2 });
  run({ note: { $ref: 'code' }, qty: 3 });
  assertEq(
    counters(cache.stats),
    { hits: 1, compiles: 1, bypasses: 0, size: 1 },
    'one path, other values: a hit',
  );
  run({ note: { $ref: 'kind' }, qty: 2 });
  run({ note: 'x', qty: 2 });
  assertEq(cache.stats.size, 3, 'another path, a value: entries');
});

test('refs: validators refuse references in data', () => {
  // deno-lint-ignore no-explicit-any
  const V = createValidators<any>(REFS);
  const codes = (issues: readonly { code: string; path: Path }[]) =>
    issues.map((issue) => `${issue.code} ${issue.path.join('.')}`);
  const updated = V.order.update.safeParse({
    note: { $ref: 'code' },
    qty: { $ref: 'qty' },
    total: { increment: { $ref: 'qty' } },
    labels: { push: { $ref: 'note' } },
    meta: { $ref: '#/defs/a' },
    docs: [{ $ref: '#/defs/b' }],
  });
  assert(!updated.ok, 'refused');
  assertEq(
    codes(updated.issues),
    ['type note', 'type qty', 'type total.increment', 'type labels.push'],
    'every value and operand position; JSON documents pass',
  );
  assertEq(
    updated.issues[0].message,
    'cosmo: order.note takes a value, not a column reference — a payload that arrived must not choose which column a value is copied from',
    'the message says why',
  );
  const created = V.order.create.safeParse({ id: 1, note: { $ref: 'code' } });
  assert(!created.ok, 'refused');
  assertEq(codes(created.issues), ['type note'], 'create');
});
