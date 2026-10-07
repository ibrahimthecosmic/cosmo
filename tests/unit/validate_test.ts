// Payload-validation unit suite (specs/validators.md): the key rules
// (required / optional / cosmo-owned / unknown), every decode family's value
// check, coercion on and off, the update ops, nested relation writes, and the
// Standard Schema surface. No Postgres — validators read the artifact only.
import { test } from '../runtime.ts';
import { assert, assertEq, assertThrowsMessage, METADATA } from './util.ts';
import type { CosmoMetadata } from '../../src/types/metadata.ts';
import { createValidators } from '../../src/client/validate.ts';
import { ValidationError } from '../../src/client/errors.ts';
import { JsonNull } from '../../src/client/json-null.ts';
import type {
  ParseResult,
  ValidationIssue,
  Validator,
  ValidatorOptions,
} from '../../src/types/validators.ts';

// deno-lint-ignore no-explicit-any
type Loose = any;

/** The shared fixture's validators, and a private set per options. */
const V = createValidators<Loose>(METADATA) as Loose;
const validators = (options: ValidatorOptions) =>
  createValidators<Loose>(METADATA, options) as Loose;

/** The issue codes and paths of a failed parse, as `code path` lines — the
 * shape every assertion here compares. */
function issuesOf(result: ParseResult<unknown>): string[] {
  return (result.issues ?? []).map((issue: ValidationIssue) =>
    `${issue.code} ${issue.path.join('.')}`
  );
}

/** BigInt-safe and cycle-safe: the suite feeds both to the validators. */
function show(value: unknown): string {
  try {
    return JSON.stringify(
      value,
      (_key, entry) => typeof entry === 'bigint' ? `${entry}n` : entry,
    );
  } catch {
    return '<unserializable>';
  }
}

function bad(validator: Validator<unknown>, value: unknown): string[] {
  const result = validator.safeParse(value);
  assert(!result.ok, `expected issues for ${show(value)}`);
  return issuesOf(result);
}

function good(validator: Validator<unknown>, value: unknown): Loose {
  const result = validator.safeParse(value);
  assert(result.ok, `expected no issues, got ${show(issuesOf(result))}`);
  return result.value;
}

// A user create payload that passes, to vary one key at a time.
const USER = {
  email: 'a@b.c',
  active: true,
  role: 'admin',
  tags: ['x'],
  secret: 's',
};

// ---------------------- a second fixture ----------------------

// The families the shared fixture has no column for (numeric, varchar, uuid,
// bytea, ranges, geo, a domain) and the relation kinds it has no example of
// (hasOne, hasOneThrough), plus a view — kept here so the shared fixture's
// SQL pins stay untouched.
function column(
  pgType: string,
  decode: string,
  extra: Record<string, unknown> = {},
): Loose {
  return {
    column: 'c',
    pgType,
    decode,
    nullable: false,
    auto: false,
    generated: false,
    ...extra,
  };
}

const EXTRA: CosmoMetadata = {
  version: 2,
  generatedBy: 'test',
  sourceHash: 'validate-fixture',
  models: {
    thing: {
      table: 'things',
      schema: 'public',
      kind: 'table',
      primaryKey: ['id'],
      uniques: { id: ['id'], pair: ['code', 'small'] },
      replicaIdentity: 'default',
      columns: {
        id: column('uuid', 'uuid'),
        code: column('character varying(4)', 'string'),
        padded: column('character(2)', 'string', { nullable: true }),
        small: column('smallint', 'number'),
        big: column('bigint', 'bigint'),
        price: column('numeric(5,2)', 'decimal'),
        loose: column('numeric', 'decimal', { nullable: true }),
        blob: column('bytea', 'bytes', { nullable: true }),
        span: column('interval', 'interval', { nullable: true }),
        clock: column('time without time zone', 'time', { nullable: true }),
        window_: column('int4range', 'range:int4', { nullable: true }),
        stay: column('tstzrange', 'range:tstz', { nullable: true }),
        place: column('geometry(Point,4326)', 'geometry', {
          nullable: true,
          srid: 4326,
        }),
        area: column('geography', 'geography', { nullable: true }),
        grade: column('grade', 'enum:grade', { nullable: true }),
        weight: column('kilos', 'enum:kilos', { nullable: true }),
        opaqueList: column('point[]', 'opaque', { nullable: true }),
        counts: column('integer[]', 'scalarList:number', { nullable: true }),
        payload: column('jsonb', 'json', { nullable: true }),
        real_: column('real', 'number', { nullable: true }),
        ratio: column('numeric(2,2)', 'decimal', { nullable: true }),
        rounded: column('numeric(3)', 'decimal', { nullable: true }),
        spot: column('coords', 'enum:coords', { nullable: true }),
      },
      relations: {
        detail: {
          kind: 'hasOne',
          target: 'detail',
          pairs: [['id', 'thingId']],
        },
        badge: {
          kind: 'hasOneThrough',
          target: 'badge',
          through: 'thingBadge',
          pairs: [['id', 'thingId']],
          targetPairs: [['badgeId', 'id']],
        },
      },
    },
    detail: {
      table: 'details',
      schema: 'public',
      kind: 'table',
      primaryKey: ['id'],
      uniques: {},
      replicaIdentity: 'default',
      columns: {
        id: column('integer', 'number', { auto: true }),
        thingId: column('uuid', 'uuid'),
        note: column('text', 'string'),
      },
      relations: {},
    },
    badge: {
      table: 'badges',
      schema: 'public',
      kind: 'table',
      primaryKey: ['id'],
      // `slug` is generated and unique: addressable by a connect, writable by
      // nobody.
      uniques: { name: ['name'], slug: ['slug'] },
      replicaIdentity: 'default',
      columns: {
        id: column('integer', 'number', { auto: true }),
        name: column('text', 'string'),
        slug: column('text', 'string', { generated: true }),
      },
      relations: {},
    },
    ledger: {
      table: 'ledgers',
      schema: 'public',
      kind: 'table',
      // No primary key and no unique: nothing a connect can name.
      primaryKey: [],
      uniques: {},
      replicaIdentity: 'nothing',
      columns: { label: column('text', 'string') },
      relations: {
        entries: {
          kind: 'hasMany',
          target: 'detail',
          pairs: [['label', 'note']],
        },
      },
    },
    thingBadge: {
      table: 'thing_badges',
      schema: 'public',
      kind: 'table',
      primaryKey: ['thingId', 'badgeId'],
      uniques: {},
      replicaIdentity: 'default',
      columns: {
        thingId: column('uuid', 'uuid'),
        badgeId: column('integer', 'number'),
        rank: column('integer', 'number', { nullable: true }),
      },
      relations: {},
    },
    thingView: {
      table: 'thing_view',
      schema: 'public',
      kind: 'view',
      primaryKey: [],
      uniques: {},
      replicaIdentity: 'nothing',
      columns: { id: column('uuid', 'uuid') },
      relations: {},
    },
    thingMatview: {
      table: 'thing_matview',
      schema: 'public',
      kind: 'materializedView',
      primaryKey: [],
      uniques: {},
      replicaIdentity: 'nothing',
      columns: { id: column('uuid', 'uuid') },
      relations: {},
    },
  },
  enums: {
    grade: {
      kind: 'enum',
      pgName: 'grade',
      schema: 'public',
      members: ['low', 'high'],
    },
    kilos: {
      kind: 'domain',
      pgName: 'kilos',
      schema: 'public',
      baseType: 'numeric(4,1)',
    },
    // A domain over a type with no family of its own.
    coords: {
      kind: 'domain',
      pgName: 'coords',
      schema: 'public',
      baseType: 'point',
    },
  },
};

const X = createValidators<Loose>(EXTRA) as Loose;
const THING = {
  id: '00000000-0000-4000-8000-000000000000',
  code: 'abcd',
  small: 1,
  big: 2n,
  price: '1.00',
};

test('validators: the surface', async (t) => {
  await t.step('one entry per writable model, none for views', () => {
    assertEq(
      Object.keys(X).sort(),
      ['badge', 'detail', 'ledger', 'thing', 'thingBadge'],
      'writable models',
    );
    assertEq(Object.keys(V.tag).sort(), ['create', 'update'], 'verbs');
  });

  await t.step('a Standard Schema v1 schema', () => {
    const standard = V.tag.create['~standard'];
    assertEq(standard.version, 1, 'version');
    assertEq(standard.vendor, 'cosmo', 'vendor');
    assertEq(
      standard.validate({ label: 'x' }),
      { value: { label: 'x' } },
      'ok',
    );
    const failed = standard.validate({}) as { issues: ValidationIssue[] };
    assertEq(failed.issues.length, 1, 'one issue');
    assertEq(failed.issues[0].path, ['label'], 'issue path');
    assert(
      failed.issues[0].message.includes("'label' is required"),
      `message: ${failed.issues[0].message}`,
    );
  });

  await t.step('parse throws ValidationError carrying every issue', () => {
    try {
      V.user.create.parse({ email: 1 });
      throw new Error('expected a throw');
    } catch (error) {
      assert(error instanceof ValidationError, `wrong error: ${error}`);
      assertEq(error.model, 'user', 'model');
      assertEq(error.verb, 'create', 'verb');
      assert(error.issues.length > 1, 'every issue is carried');
      assert(
        error.message.startsWith('cosmo: user.create: 5 validation issues —'),
        `message: ${error.message}`,
      );
      assertEq(error.name, 'ValidationError', 'name');
    }
  });

  await t.step('one issue reads singular', () => {
    try {
      V.tag.create.parse({});
      throw new Error('expected a throw');
    } catch (error) {
      assert(error instanceof ValidationError, `wrong error: ${error}`);
      assert(
        error.message.includes('1 validation issue —'),
        `message: ${error.message}`,
      );
    }
  });

  await t.step('parse returns the coerced payload', () => {
    assertEq(
      V.post.create.parse({
        title: 't',
        views: '42',
        published: 'true',
        author: { connect: { where: { id: 1 } } },
      }),
      {
        title: 't',
        views: 42n,
        published: true,
        author: { connect: { where: { id: 1 } } },
      },
      'parsed',
    );
  });

  await t.step('a stale artifact is refused', () => {
    assertThrowsMessage(
      () => createValidators<Loose>({ version: 1 } as Loose),
      'unsupported metadata version 1: the artifact was written by a cosmo older than 0.15',
      'older format',
    );
    assertThrowsMessage(
      () => createValidators<Loose>({ version: 99 } as Loose),
      'unsupported metadata version 99',
      'newer format',
    );
    assertThrowsMessage(
      () => createValidators<Loose>(undefined as Loose),
      'unsupported metadata version undefined',
      'missing',
    );
  });
});

test('validators: payload keys', async (t) => {
  await t.step('a required column must be present', () => {
    assertEq(
      bad(V.user.create, {}),
      [
        'required email',
        'required active',
        'required role',
        'required tags',
        'required secret',
      ],
      'all required',
    );
    // Explicit undefined is how an optional key is spelled absent.
    assertEq(good(V.user.create, { ...USER, name: undefined }), USER, 'absent');
  });

  await t.step('auto, nullable and FK columns are optional', () => {
    good(V.user.create, USER); // id and createdAt are auto
    good(V.post.create, {
      title: 't',
      views: 1n,
      published: false,
      // authorId is a belongsTo FK: optional, wired by the relation instead
    });
  });

  await t.step('update requires nothing', () => {
    assertEq(good(V.user.update, {}), {}, 'empty update');
    assertEq(good(V.user.update, { name: null }), { name: null }, 'one key');
  });

  await t.step('a cosmo-owned column says so', () => {
    assertEq(bad(V.memo.create, { body: 'b', version: 3 }), [
      'unknown version',
    ], 'version');
    const issue = V.memo.create.safeParse({ body: 'b', updatedAt: new Date() })
      .issues[0];
    assert(
      issue.message.includes('is written by cosmo, not by a payload'),
      `message: ${issue.message}`,
    );
    assertEq(bad(V.memo.update, { deletedAt: null }), [
      'unknown deletedAt',
    ], 'deletedAt');
  });

  await t.step('an unknown key is an issue, or stripped', () => {
    assertEq(bad(V.tag.create, { label: 'x', nope: 1 }), [
      'unknown nope',
    ], 'unknown');
    assertEq(
      good(validators({ unknownKeys: 'strip' }).tag.create, {
        label: 'x',
        nope: 1,
      }),
      { label: 'x' },
      'stripped',
    );
  });

  await t.step('a hidden column is writable', () => {
    assertEq(
      good(V.user.create, { ...USER, secret: 'shh' }).secret,
      'shh',
      'hidden',
    );
  });

  await t.step('the payload itself must be an object', () => {
    assertEq(bad(V.tag.create, 'nope'), ['type '], 'string');
    assertEq(bad(V.tag.create, null), ['type '], 'null');
    assertEq(bad(V.tag.create, [1]), ['type '], 'array');
    const issue = V.tag.create.safeParse(7).issues[0];
    assert(
      issue.message.includes('expected an object, got a number'),
      `message: ${issue.message}`,
    );
    // A Date and a Uint8Array are not payload objects, and say so by name.
    for (
      const [value, name] of [
        [new Date(), 'a Date'],
        [new Uint8Array([1]), 'a Uint8Array'],
      ] as const
    ) {
      const named = V.tag.create.safeParse(value).issues[0];
      assert(
        named.message.includes(`got ${name}`),
        `message: ${named.message}`,
      );
    }
  });
});

test('validators: scalar families', async (t) => {
  const thing = (extra: Record<string, unknown>) => ({ ...THING, ...extra });

  await t.step('null only where the column is nullable', () => {
    assertEq(bad(X.thing.create, thing({ code: null })), ['null code'], 'not');
    assertEq(good(X.thing.create, thing({ padded: null })).padded, null, 'ok');
  });

  await t.step('number: type, finiteness, integer-ness, range', () => {
    assertEq(
      bad(X.thing.create, thing({ small: 'x' })),
      ['format small'],
      'text',
    );
    assertEq(
      bad(X.thing.create, thing({ small: true })),
      ['type small'],
      'bool',
    );
    assertEq(
      bad(X.thing.create, thing({ small: 1.5 })),
      ['type small'],
      'float',
    );
    assertEq(
      bad(X.thing.create, thing({ small: 40000 })),
      ['range small'],
      'hi',
    );
    assertEq(
      bad(X.thing.create, thing({ small: -40000 })),
      ['range small'],
      'lo',
    );
    assertEq(bad(V.user.create, { ...USER, age: 3e9 }), ['range age'], 'int4');
    assertEq(bad(X.thing.create, thing({ real_: Infinity })), [
      'range real_',
    ], 'infinite');
    // real has no declared range: any finite number passes
    assertEq(good(X.thing.create, thing({ real_: 1.25 })).real_, 1.25, 'real');
  });

  await t.step('bigint: type and int8 range', () => {
    assertEq(good(X.thing.create, thing({ big: 3n })).big, 3n, 'bigint');
    assertEq(bad(X.thing.create, thing({ big: 1.5 })), ['type big'], 'float');
    assertEq(bad(X.thing.create, thing({ big: 'x' })), ['format big'], 'text');
    assertEq(bad(X.thing.create, thing({ big: {} })), ['type big'], 'object');
    assertEq(
      bad(X.thing.create, thing({ big: 2n ** 64n })),
      ['range big'],
      'hi',
    );
    assertEq(
      bad(X.thing.create, thing({ big: -(2n ** 64n) })),
      ['range big'],
      'lo',
    );
  });

  await t.step('decimal: literal, precision, scale', () => {
    assertEq(
      good(X.thing.create, thing({ price: '123.45' })).price,
      '123.45',
      'ok',
    );
    assertEq(
      bad(X.thing.create, thing({ price: 'abc' })),
      ['format price'],
      'text',
    );
    assertEq(
      bad(X.thing.create, thing({ price: true })),
      ['type price'],
      'bool',
    );
    // numeric(5,2): three digits before the point, no more
    assertEq(bad(X.thing.create, thing({ price: '1234.5' })), [
      'range price',
    ], 'precision');
    assertEq(
      good(X.thing.create, thing({ price: '0.5' })).price,
      '0.5',
      'zero',
    );
    assertEq(
      good(X.thing.create, thing({ price: '1e3' })).price,
      '1e3',
      'exponent skips the digit count',
    );
    // numeric(2,2) leaves no room left of the point, and a lone zero there
    // is still legal.
    assertEq(
      good(X.thing.create, thing({ ratio: '0.25' })).ratio,
      '0.25',
      'zero int',
    );
    assertEq(bad(X.thing.create, thing({ ratio: '1.25' })), [
      'range ratio',
    ], 'no room');
    // precision without scale names itself that way
    const issue =
      X.thing.create.safeParse(thing({ rounded: '1234' })).issues[0];
    assert(
      issue.message.includes('is numeric(3):'),
      `message: ${issue.message}`,
    );
    // bare numeric carries no typmod
    assertEq(
      good(X.thing.create, thing({ loose: '123456789.123' })).loose,
      '123456789.123',
      'unbounded',
    );
  });

  await t.step('string: type and declared length', () => {
    assertEq(bad(X.thing.create, thing({ code: 5 })), ['type code'], 'number');
    assertEq(
      bad(X.thing.create, thing({ code: 'abcde' })),
      ['length code'],
      'long',
    );
    assertEq(
      good(X.thing.create, thing({ code: 'abcd' })).code,
      'abcd',
      'exact',
    );
    // characters, not UTF-16 units
    assertEq(
      good(X.thing.create, thing({ padded: '🙂' })).padded,
      '🙂',
      'astral',
    );
    assertEq(bad(X.thing.create, thing({ padded: '🙂🙂🙂' })), [
      'length padded',
    ], 'astral long');
    // text has no limit
    assertEq(
      good(V.user.create, { ...USER, email: 'x'.repeat(500) }).email.length,
      500,
      'text',
    );
  });

  await t.step('boolean', () => {
    assertEq(bad(V.user.create, { ...USER, active: 'yes' }), [
      'format active',
    ], 'word');
    assertEq(
      bad(V.user.create, { ...USER, active: 2 }),
      ['type active'],
      'two',
    );
    assertEq(
      bad(V.user.create, { ...USER, active: {} }),
      ['type active'],
      'object',
    );
  });

  await t.step('date', () => {
    const when = new Date('2026-01-01T00:00:00Z');
    assertEq(good(V.memo.update, { body: 'b' }), { body: 'b' }, 'untouched');
    assertEq(
      good(X.thing.create, { ...THING, stay: { lower: when } }).stay.lower,
      when,
      'Date',
    );
    assertEq(
      bad(X.thing.create, { ...THING, stay: { lower: new Date('x') } }),
      [
        'format stay.lower',
      ],
      'Invalid Date',
    );
    assertEq(bad(X.thing.create, { ...THING, stay: { lower: true } }), [
      'type stay.lower',
    ], 'boolean');
  });

  await t.step('uuid', () => {
    assertEq(bad(X.thing.create, thing({ id: 'nope' })), ['format id'], 'text');
    assertEq(bad(X.thing.create, thing({ id: 7 })), ['type id'], 'number');
  });

  await t.step('bytes', () => {
    const bytes = new Uint8Array([1, 2]);
    assertEq(
      good(X.thing.create, thing({ blob: bytes })).blob,
      bytes,
      'passthrough',
    );
    assertEq(bad(X.thing.create, thing({ blob: 7 })), ['type blob'], 'number');
  });

  await t.step('interval and time', () => {
    assertEq(
      good(X.thing.create, thing({ span: '1 day' })).span,
      '1 day',
      'ok',
    );
    assertEq(
      bad(X.thing.create, thing({ span: '  ' })),
      ['format span'],
      'blank',
    );
    assertEq(bad(X.thing.create, thing({ span: 1 })), ['type span'], 'number');
    assertEq(
      good(X.thing.create, thing({ clock: '10:00' })).clock,
      '10:00',
      'time',
    );
  });

  await t.step('json: any JSON value, nothing JSON cannot carry', () => {
    assertEq(
      good(V.user.create, { ...USER, profile: { a: [1, 'x', true, null] } })
        .profile,
      { a: [1, 'x', true, null] },
      'nested',
    );
    assertEq(good(V.user.create, { ...USER, profile: 3 }).profile, 3, 'scalar');
    // The document null (B360): a json or jsonb column's whole value, not a
    // member of one, and not a domain's.
    assertEq(
      good(V.user.create, { ...USER, profile: JsonNull }).profile,
      JsonNull,
      'JsonNull on jsonb',
    );
    const typed = (pgType: string) => {
      const meta = structuredClone(METADATA) as CosmoMetadata;
      (meta.models.user.columns.profile as { pgType: string }).pgType = pgType;
      return createValidators<Loose>(meta) as Loose;
    };
    assertEq(
      good(typed('json').user.create, { ...USER, profile: JsonNull }).profile,
      JsonNull,
      'JsonNull on json',
    );
    assertEq(
      bad(typed('doc').user.create, { ...USER, profile: JsonNull }),
      ['type profile'],
      'a domain over jsonb takes no JsonNull',
    );
    assertEq(
      bad(V.user.create, { ...USER, profile: { a: JsonNull } }),
      ['type profile.a'],
      'JsonNull inside a document',
    );
    assertEq(bad(V.user.create, { ...USER, profile: { a: () => 1 } }), [
      'type profile.a',
    ], 'function');
    assertEq(bad(V.user.create, { ...USER, profile: { a: 1n } }), [
      'type profile.a',
    ], 'bigint');
    assertEq(bad(V.user.create, { ...USER, profile: { a: undefined } }), [
      'type profile.a',
    ], 'undefined member');
    assertEq(bad(V.user.create, { ...USER, profile: [Infinity] }), [
      'range profile.0',
    ], 'infinite');
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    assertEq(bad(V.user.create, { ...USER, profile: cycle }), [
      'type profile.self',
    ], 'cycle');
    // The same object twice is not a cycle.
    const shared = { x: 1 };
    assertEq(
      good(V.user.create, { ...USER, profile: [shared, shared] }).profile,
      [{ x: 1 }, { x: 1 }],
      'shared',
    );
  });

  await t.step('enum members, and a domain checks its base', () => {
    assertEq(
      bad(V.user.create, { ...USER, role: 'root' }),
      ['enum role'],
      'member',
    );
    assertEq(bad(V.user.create, { ...USER, role: 7 }), ['type role'], 'number');
    assertEq(
      good(X.thing.create, thing({ grade: 'high' })).grade,
      'high',
      'ok',
    );
    // kilos is a domain over numeric(4,1)
    assertEq(
      good(X.thing.create, thing({ weight: '12.5' })).weight,
      '12.5',
      'domain',
    );
    assertEq(bad(X.thing.create, thing({ weight: 'heavy' })), [
      'format weight',
    ], 'domain base');
    assertEq(bad(X.thing.create, thing({ weight: '12345.6' })), [
      'range weight',
    ], 'domain precision');
    // A domain over a type with no family is unjudged, like Opaque.
    assertEq(
      good(X.thing.create, thing({ spot: '(1,2)' })).spot,
      '(1,2)',
      'domain without a family',
    );
  });

  await t.step('an enum the artifact lost is a CosmoError', () => {
    const broken = {
      ...EXTRA,
      enums: {},
    } as CosmoMetadata;
    assertThrowsMessage(
      () =>
        (createValidators<Loose>(broken) as Loose).thing.create.parse({
          ...THING,
          grade: 'low',
        }),
      "references enum 'grade'",
      'lost enum',
    );
  });

  await t.step('ranges', () => {
    assertEq(
      good(X.thing.create, thing({ window_: { empty: true } })).window_,
      {
        empty: true,
      },
      'empty',
    );
    assertEq(
      good(
        X.thing.create,
        thing({ window_: { lower: 1, upper: 5, bounds: '[]' } }),
      )
        .window_,
      { lower: 1, upper: 5, bounds: '[]' },
      'bounded',
    );
    // infinite bounds
    assertEq(
      good(X.thing.create, thing({ window_: { lower: null } })).window_,
      { lower: null },
      'infinite',
    );
    assertEq(
      bad(X.thing.create, thing({ window_: 7 })),
      ['type window_'],
      'scalar',
    );
    assertEq(bad(X.thing.create, thing({ window_: { bounds: '<>' } })), [
      'format window_.bounds',
    ], 'bounds');
    assertEq(bad(X.thing.create, thing({ window_: { lower: 'x' } })), [
      'format window_.lower',
    ], 'element');
    assertEq(bad(X.thing.create, thing({ window_: { nope: 1 } })), [
      'unknown window_.nope',
    ], 'unknown');
    assertEq(
      bad(X.thing.create, thing({ window_: { empty: true, lower: 1 } })),
      [
        'unknown window_.lower',
      ],
      'empty takes nothing else',
    );
    assertEq(bad(X.thing.create, thing({ window_: { empty: 'yes' } })), [
      'type window_.empty',
    ], 'empty is true or absent');
    assertEq(
      good(X.thing.create, thing({ window_: { empty: false, lower: 1 } }))
        .window_,
      { empty: false, lower: 1 },
      'explicit false',
    );
    assertEq(
      good(X.thing.create, thing({ window_: { lower: 1, upper: undefined } }))
        .window_,
      { lower: 1 },
      'undefined bound',
    );
  });

  await t.step('geometry and geography', () => {
    const point = { type: 'Point', coordinates: [1, 2] };
    assertEq(
      good(X.thing.create, thing({ place: point })).place,
      point,
      'point',
    );
    assertEq(
      good(X.thing.create, thing({ place: { ...point, srid: 3857 } })).place
        .srid,
      3857,
      'srid',
    );
    assertEq(
      good(
        X.thing.create,
        thing({
          area: { type: 'GeometryCollection', geometries: [point] },
        }),
      ).area.type,
      'GeometryCollection',
      'collection',
    );
    assertEq(bad(X.thing.create, thing({ place: 'POINT(1 2)' })), [
      'type place',
    ], 'wkt');
    assertEq(bad(X.thing.create, thing({ place: { type: 'Blob' } })), [
      'format place',
    ], 'type');
    assertEq(bad(X.thing.create, thing({ place: { type: 'Point' } })), [
      'format place',
    ], 'coordinates');
    assertEq(
      bad(X.thing.create, thing({ area: { type: 'GeometryCollection' } })),
      ['format area'],
      'geometries',
    );
    assertEq(
      bad(X.thing.create, thing({ place: { ...point, srid: 1.5 } })),
      ['format place'],
      'srid',
    );
  });

  await t.step('vectors: elements and declared dimensions', () => {
    assertEq(
      good(V.document.create, { handle: 'h', path: 'p', anyVec: [1, 2] })
        .anyVec,
      [1, 2],
      'bare vector',
    );
    assertEq(
      bad(V.document.create, {
        handle: 'h',
        path: 'p',
        anyVec: [1],
        embedding: [1, 2],
      }),
      ['range embedding'],
      'dims',
    );
    assertEq(
      good(V.document.create, {
        handle: 'h',
        path: 'p',
        anyVec: [1],
        embedding: [1, 2, 3],
      }).embedding,
      [1, 2, 3],
      'exact dims',
    );
    assertEq(bad(V.document.create, { handle: 'h', path: 'p', anyVec: 7 }), [
      'type anyVec',
    ], 'scalar');
    assertEq(
      bad(V.document.create, {
        handle: 'h',
        path: 'p',
        anyVec: [1, 'x'],
      }),
      ['type anyVec.1'],
      'element',
    );
  });

  await t.step('scalar lists', () => {
    assertEq(good(V.user.create, { ...USER, tags: [] }).tags, [], 'empty');
    assertEq(
      bad(V.user.create, { ...USER, tags: 'x' }),
      ['type tags'],
      'scalar',
    );
    assertEq(
      bad(V.user.create, { ...USER, tags: [1] }),
      ['type tags.0'],
      'element',
    );
    // NULL elements are legal in a Postgres array
    assertEq(
      good(V.user.create, { ...USER, tags: ['a', null] }).tags,
      ['a', null],
      'null element',
    );
    assertEq(
      good(X.thing.create, thing({ counts: [1, 2] })).counts,
      [1, 2],
      'numbers',
    );
  });

  await t.step('an opaque column is the codec’s business', () => {
    assertEq(
      good(V.document.create, { handle: 'h', path: 'p', anyVec: [1] }).handle,
      'h',
      'citext',
    );
    // Anything at all: cosmo does not know the codec's input type.
    assertEq(
      good(X.thing.create, thing({ opaqueList: { anything: true } }))
        .opaqueList,
      { anything: true },
      'unjudged',
    );
  });
});

test('validators: coercion', async (t) => {
  const off = validators({ coerce: false });
  const offX = createValidators<Loose>(EXTRA, { coerce: false }) as Loose;

  await t.step('numbers from strings', () => {
    assertEq(good(V.user.create, { ...USER, age: '42' }).age, 42, 'on');
    assertEq(bad(off.user.create, { ...USER, age: '42' }), ['type age'], 'off');
    assertEq(bad(V.user.create, { ...USER, age: '' }), ['format age'], 'blank');
    assertEq(
      bad(V.user.create, { ...USER, age: 'x1' }),
      ['format age'],
      'junk',
    );
  });

  await t.step('bigints from integers and digit strings', () => {
    assertEq(
      good(V.post.create, {
        title: 't',
        published: false,
        views: 42,
      }).views,
      42n,
      'number',
    );
    assertEq(
      good(V.post.create, {
        title: 't',
        published: false,
        views: ' 42 ',
      }).views,
      42n,
      'string',
    );
    assertEq(
      bad(off.post.create, { title: 't', published: false, views: 42 }),
      ['type views'],
      'off',
    );
  });

  await t.step('booleans from the form spellings', () => {
    assertEq(
      good(V.user.create, { ...USER, active: 'TRUE' }).active,
      true,
      'true',
    );
    assertEq(
      good(V.user.create, { ...USER, active: 'false' }).active,
      false,
      'false',
    );
    assertEq(good(V.user.create, { ...USER, active: '1' }).active, true, 'one');
    assertEq(
      good(V.user.create, { ...USER, active: '0' }).active,
      false,
      'zero',
    );
    assertEq(
      good(V.user.create, { ...USER, active: 1 }).active,
      true,
      'numeric',
    );
    assertEq(
      good(V.user.create, { ...USER, active: 0 }).active,
      false,
      'numeric 0',
    );
    assertEq(
      bad(off.user.create, { ...USER, active: 1 }),
      ['type active'],
      'off',
    );
  });

  await t.step('dates from ISO strings and epoch millis', () => {
    const iso = '2026-03-04T05:06:07.000Z';
    assertEq(
      good(X.thing.create, { ...THING, stay: { lower: iso } }).stay.lower
        .toISOString(),
      iso,
      'iso',
    );
    assertEq(
      good(X.thing.create, { ...THING, stay: { lower: 0 } }).stay.lower
        .getTime(),
      0,
      'epoch',
    );
    assertEq(bad(X.thing.create, { ...THING, stay: { lower: 'yesterday' } }), [
      'format stay.lower',
    ], 'junk');
    assertEq(bad(offX.thing.create, { ...THING, stay: { lower: iso } }), [
      'type stay.lower',
    ], 'off');
  });

  await t.step('decimals from numbers and bigints', () => {
    assertEq(
      good(X.thing.create, { ...THING, price: 1.5 }).price,
      '1.50',
      'scale',
    );
    assertEq(
      good(X.thing.create, { ...THING, loose: 1.5 }).loose,
      '1.5',
      'no typmod',
    );
    assertEq(
      good(X.thing.create, { ...THING, price: 2n }).price,
      '2',
      'bigint',
    );
    assertEq(bad(X.thing.create, { ...THING, price: Infinity }), [
      'range price',
    ], 'infinite');
    assertEq(bad(offX.thing.create, { ...THING, price: 1.5 }), [
      'type price',
    ], 'off');
  });

  await t.step('bytes from base64 and hex', () => {
    assertEq(
      good(X.thing.create, { ...THING, blob: 'AQI=' }).blob,
      new Uint8Array([1, 2]),
      'base64',
    );
    assertEq(
      good(X.thing.create, { ...THING, blob: '\\x0102' }).blob,
      new Uint8Array([1, 2]),
      'hex',
    );
    assertEq(
      good(X.thing.create, { ...THING, blob: '' }).blob,
      new Uint8Array([]),
      'empty base64',
    );
    assertEq(bad(X.thing.create, { ...THING, blob: 'not base64!' }), [
      'format blob',
    ], 'junk');
    assertEq(bad(X.thing.create, { ...THING, blob: '\\x012' }), [
      'format blob',
    ], 'odd hex');
    assertEq(bad(offX.thing.create, { ...THING, blob: 'AQI=' }), [
      'type blob',
    ], 'off');
  });

  await t.step('vector elements from numeric strings', () => {
    assertEq(
      good(V.document.create, { handle: 'h', path: 'p', anyVec: ['1', '2'] })
        .anyVec,
      [1, 2],
      'on',
    );
    assertEq(
      bad(
        (createValidators<Loose>(METADATA, { coerce: false }) as Loose).document
          .create,
        { handle: 'h', path: 'p', anyVec: ['1'] },
      ),
      ['type anyVec.0'],
      'off',
    );
  });
});

test('validators: update ops', async (t) => {
  await t.step('numeric ops', () => {
    assertEq(
      good(V.post.update, { views: { increment: 2n } }),
      { views: { increment: 2n } },
      'increment',
    );
    assertEq(
      good(V.user.update, {
        age: { increment: 1, decrement: 2, multiply: 3, divide: 4 },
      })
        .age,
      { increment: 1, decrement: 2, multiply: 3, divide: 4 },
      'all four',
    );
    assertEq(bad(V.user.update, { age: {} }), ['empty age'], 'empty');
    assertEq(bad(V.user.update, { age: { nope: 1 } }), [
      'unknown age.nope',
      'empty age',
    ], 'unknown op');
    assertEq(bad(V.user.update, { age: { increment: 'x' } }), [
      'format age.increment',
    ], 'operand');
    // An operand is never null, even on a nullable column.
    assertEq(bad(V.user.update, { age: { increment: null } }), [
      'null age.increment',
    ], 'null operand');
    assertEq(
      good(V.user.update, { age: { increment: 1, decrement: undefined } }).age,
      { increment: 1 },
      'undefined op',
    );
    // A plain replacement still works.
    assertEq(good(V.user.update, { age: 5 }).age, 5, 'replacement');
    assertEq(good(V.user.update, { age: null }).age, null, 'null replacement');
  });

  await t.step('list ops', () => {
    assertEq(
      good(V.user.update, { tags: { push: 'a' } }).tags,
      { push: 'a' },
      'push one',
    );
    assertEq(
      good(V.user.update, { tags: { push: ['a', 'b'], remove: 'c' } }).tags,
      { push: ['a', 'b'], remove: 'c' },
      'push many',
    );
    assertEq(
      good(V.user.update, { tags: { set: ['a'] } }).tags,
      { set: ['a'] },
      'set',
    );
    assertEq(bad(V.user.update, { tags: {} }), ['empty tags'], 'empty');
    assertEq(bad(V.user.update, { tags: { nope: 1 } }), [
      'unknown tags.nope',
      'empty tags',
    ], 'unknown op');
    assertEq(
      bad(V.user.update, { tags: { push: 1 } }),
      ['type tags.push'],
      'element',
    );
    assertEq(bad(V.user.update, { tags: { push: [1] } }), [
      'type tags.push.0',
    ], 'element in list');
    assertEq(
      bad(V.user.update, { tags: { set: 'a' } }),
      ['type tags.set'],
      'set',
    );
    assertEq(
      good(V.user.update, { tags: { push: 'a', remove: undefined } }).tags,
      { push: 'a' },
      'undefined op',
    );
    // A plain array replaces the list.
    assertEq(good(V.user.update, { tags: ['a'] }).tags, ['a'], 'replacement');
  });

  await t.step('json patch', () => {
    assertEq(
      good(V.user.update, { profile: { patch: [{ path: '.a.b', value: 1 }] } })
        .profile,
      { patch: [{ path: '.a.b', value: 1 }] },
      'patch',
    );
    // B307: a segment list beside the dotted string.
    assertEq(
      good(V.user.update, {
        profile: { patch: [{ path: ['a.b', 0], value: 1 }] },
      }).profile,
      { patch: [{ path: ['a.b', 0], value: 1 }] },
      'segments',
    );
    for (const path of [[], ['a', 1.5], [{}]]) {
      assertEq(
        bad(V.user.update, { profile: { patch: [{ path, value: 1 }] } }),
        ['format profile.patch.0.path'],
        `segments ${JSON.stringify(path)}`,
      );
    }
    assertEq(bad(V.user.update, { profile: { patch: [] } }), [
      'empty profile.patch',
    ], 'empty');
    assertEq(bad(V.user.update, { profile: { patch: 7 } }), [
      'type profile.patch',
    ], 'not a list');
    assertEq(bad(V.user.update, { profile: { patch: [7] } }), [
      'type profile.patch.0',
    ], 'entry');
    assertEq(
      bad(V.user.update, { profile: { patch: [{ path: 'a', value: 1 }] } }),
      [
        'format profile.patch.0.path',
      ],
      'undotted',
    );
    assertEq(
      bad(V.user.update, { profile: { patch: [{ path: '.', value: 1 }] } }),
      [
        'format profile.patch.0.path',
      ],
      'bare dot',
    );
    assertEq(
      bad(V.user.update, { profile: { patch: [{ path: '.a', value: 1n }] } }),
      ['type profile.patch.0.value'],
      'value',
    );
    assertEq(bad(V.user.update, { profile: { patch: [], nope: 1 } }), [
      'unknown profile.nope',
      'empty profile.patch',
    ], 'unknown key');
    // Without `patch` the object is a replacement JSON value, not an op.
    assertEq(
      good(V.user.update, { profile: { a: 1 } }).profile,
      { a: 1 },
      'plain',
    );
  });

  await t.step('ops are update-only', () => {
    // On create the same object is a value: a JSON column takes it, a numeric
    // column does not.
    assertEq(
      good(V.user.create, { ...USER, profile: { increment: 1 } }).profile,
      { increment: 1 },
      'json',
    );
    assertEq(bad(V.user.create, { ...USER, age: { increment: 1 } }), [
      'type age',
    ], 'numeric');
  });
});

test('validators: nested relation writes', async (t) => {
  const post = { title: 't', views: 1n, published: false };

  await t.step('belongsTo needs exactly one of create / connect', () => {
    assertEq(
      good(V.post.create, {
        ...post,
        author: { connect: { where: { id: 1 } } },
      })
        .author,
      { connect: { where: { id: 1 } } },
      'connect',
    );
    assertEq(
      good(V.post.create, { ...post, author: { create: USER } }).author.create
        .email,
      'a@b.c',
      'create',
    );
    assertEq(
      bad(V.post.create, {
        ...post,
        author: { create: USER, connect: { where: { id: 1 } } },
      }),
      ['unknown author'],
      'both',
    );
    assertEq(bad(V.post.create, { ...post, author: {} }), [
      'required author',
    ], 'neither');
    const issue = V.post.create.safeParse({ ...post, author: {} }).issues[0];
    assert(
      issue.message.includes('needs `create` or `connect`'),
      `message: ${issue.message}`,
    );
  });

  await t.step('a nested payload is checked as strictly as the root', () => {
    assertEq(
      bad(V.post.create, { ...post, author: { create: { email: 1 } } }),
      [
        'type author.create.email',
        'required author.create.active',
        'required author.create.role',
        'required author.create.tags',
        'required author.create.secret',
      ],
      'nested issues carry the path',
    );
  });

  await t.step('connect.where names one whole unique group', () => {
    good(V.tag.update, {});
    assertEq(
      good(V.post.create, {
        ...post,
        author: { connect: { where: { email: 'a@b.c' } } },
      })
        .author.connect.where,
      { email: 'a@b.c' },
      'the unique group',
    );
    assertEq(
      bad(V.post.create, { ...post, author: { connect: { where: {} } } }),
      ['format author.connect.where'],
      'nothing',
    );
    assertEq(
      bad(V.post.create, {
        ...post,
        author: { connect: { where: { id: 1, email: 'a@b.c' } } },
      }),
      ['format author.connect.where'],
      'two groups at once',
    );
    assertEq(
      bad(V.post.create, {
        ...post,
        author: { connect: { where: { name: 'x' } } },
      }),
      ['format author.connect.where'],
      'not unique',
    );
    assertEq(
      bad(V.post.create, { ...post, author: { connect: { where: 7 } } }),
      ['type author.connect.where'],
      'not an object',
    );
    assertEq(
      bad(V.post.create, { ...post, author: { connect: {} } }),
      ['required author.connect.where'],
      'where is required',
    );
    // A compound group must be whole.
    assertEq(
      good(X.thing.update, {
        badge: { connect: { where: { name: 'gold' } } },
      }).badge.connect.where,
      { name: 'gold' },
      'compound sibling',
    );
    assertEq(
      bad(X.detail.update, { thingId: 'nope' }),
      ['format thingId'],
      'plain column still checked',
    );
    // The value inside a unique group is checked like any column.
    assertEq(
      bad(V.post.create, {
        ...post,
        author: { connect: { where: { id: 'x' } } },
      }),
      ['format author.connect.where.id'],
      'group value',
    );
  });

  await t.step('connect-or-create', () => {
    assertEq(
      good(V.post.create, {
        ...post,
        author: { connect: { where: { id: 1 }, create: USER } },
      }).author.connect.create.email,
      'a@b.c',
      'connect.create',
    );
  });

  await t.step('hasMany: create.data, connect.where lists', () => {
    assertEq(
      good(V.user.update, {
        posts: { create: { data: [post], skipDuplicates: true } },
      })
        .posts.create.data.length,
      1,
      'create.data',
    );
    assertEq(bad(V.user.update, { posts: { create: { data: post } } }), [
      'type posts.create.data',
    ], 'data is a list');
    assertEq(bad(V.user.update, { posts: { create: {} } }), [
      'required posts.create.data',
    ], 'data required');
    assertEq(bad(V.user.update, { posts: { create: 7 } }), [
      'type posts.create',
    ], 'create is an object');
    assertEq(
      bad(V.user.update, {
        posts: { create: { data: [post], skipDuplicates: 'yes' } },
      }),
      ['type posts.create.skipDuplicates'],
      'skipDuplicates',
    );
    assertEq(
      good(V.user.update, { posts: { connect: { where: [{ id: 1 }] } } }).posts
        .connect.where.length,
      1,
      'connect list',
    );
    assertEq(bad(V.user.update, { posts: { connect: { where: { id: 1 } } } }), [
      'type posts.connect.where',
    ], 'where is a list');
    // A child's FK back to the parent is supplied by the chain.
    assertEq(
      good(V.user.create, { ...USER, posts: { create: { data: [post] } } })
        .posts
        .create.data[0].title,
      't',
      'no authorId required',
    );
  });

  await t.step('hasMany update ops', () => {
    assertEq(
      good(V.user.update, {
        posts: {
          set: [{ id: 1 }],
          disconnect: { title: 'x' },
          delete: { views: { gt: 1 } },
          update: { where: { id: 1 }, data: { title: 'y' } },
        },
      }).posts.update.data,
      { title: 'y' },
      'every op',
    );
    assertEq(bad(V.user.update, { posts: { update: { where: { id: 1 } } } }), [
      'required posts.update.data',
    ], 'data required');
    assertEq(
      bad(V.user.update, { posts: { update: { data: { title: 'y' } } } }),
      [
        'required posts.update.where',
      ],
      'where required',
    );
    assertEq(bad(V.user.update, { posts: { disconnect: 7 } }), [
      'type posts.disconnect',
    ], 'where shape');
    assertEq(bad(V.user.update, { posts: { nope: 1 } }), [
      'unknown posts.nope',
    ], 'unknown op');
    const issue = V.user.update.safeParse({ posts: { nope: 1 } }).issues[0];
    assert(
      issue.message.includes('expected one of'),
      `message: ${issue.message}`,
    );
    assertEq(
      good(validators({ unknownKeys: 'strip' }).user.update, {
        posts: { nope: 1 },
      }).posts,
      {},
      'stripped',
    );
    // The nested data is a real update payload: ops and all.
    assertEq(
      good(V.user.update, {
        posts: { update: { where: {}, data: { views: { increment: 1n } } } },
      }).posts.update.data.views,
      { increment: 1n },
      'nested op',
    );
  });

  await t.step('belongsTo update: the bare payload or connect', () => {
    assertEq(
      good(V.post.update, { author: { name: 'new' } }).author,
      { name: 'new' },
      'bare payload',
    );
    assertEq(
      good(V.post.update, { author: { connect: { where: { id: 2 } } } }).author,
      { connect: { where: { id: 2 } } },
      'connect',
    );
    // Without `connect` the object is the target's update payload, so its own
    // keys are checked against the target.
    assertEq(bad(V.post.update, { author: { nope: 1 } }), [
      'unknown author.nope',
    ], 'unknown target key');
    assertEq(
      bad(V.post.update, { author: 7 }),
      ['type author'],
      'not an object',
    );
  });

  await t.step('hasOne', () => {
    assertEq(
      good(X.thing.create, { ...THING, detail: { create: { note: 'n' } } })
        .detail
        .create,
      { note: 'n' },
      'create (thingId supplied by the chain)',
    );
    assertEq(
      good(X.thing.update, { detail: { update: { note: 'n' } } }).detail.update,
      { note: 'n' },
      'update',
    );
    assertEq(
      good(X.thing.update, { detail: { connect: { where: { id: 1 } } } }).detail
        .connect.where,
      { id: 1 },
      'connect',
    );
  });

  await t.step('through relations wrap the join row', () => {
    assertEq(
      good(V.post.create, {
        ...post,
        author: { connect: { where: { id: 1 } } },
        tags: { create: { data: [{ relation: { label: 'x' } }] } },
      }).tags.create.data[0].relation,
      { label: 'x' },
      'relation only',
    );
    assertEq(
      bad(V.post.create, {
        ...post,
        author: { connect: { where: { id: 1 } } },
        tags: { create: { data: [{ join: {} }] } },
      }),
      ['required tags.create.data.0.relation'],
      'relation required',
    );
    // The join row's own FKs come from the chain; its other columns do not.
    assertEq(
      good(X.thing.update, {
        badge: {
          create: { relation: { name: 'gold' }, join: { rank: 1 } },
        },
      }).badge.create.join,
      { rank: 1 },
      'join columns',
    );
    assertEq(
      bad(X.thing.update, {
        badge: { create: { relation: { name: 'gold' }, join: { rank: 'x' } } },
      }),
      ['format badge.create.join.rank'],
      'join column checked',
    );
    assertEq(
      good(X.thing.update, {
        badge: {
          connect: {
            where: { name: 'gold' },
            create: { relation: { name: 'g' } },
          },
        },
      }).badge.connect.create.relation,
      { name: 'g' },
      'connect.create wraps too',
    );
    assertEq(
      good(V.post.update, {
        tags: {
          set: [{ id: 1 }],
          disconnect: { label: 'x' },
          delete: { label: 'y' },
          connect: { where: [{ label: 'z' }] },
          update: {
            where: { label: 'z' },
            data: { relation: { label: 'z2' }, join: {} },
            create: [{ label: 'new' }],
          },
        },
      }).tags.update.data.relation,
      { label: 'z2' },
      'hasManyThrough update ops',
    );
    assertEq(
      good(X.thing.update, { badge: { disconnect: { name: 'gold' } } }).badge
        .disconnect,
      { name: 'gold' },
      'hasOneThrough disconnect',
    );
    assertEq(
      good(X.thing.update, { badge: { update: { name: 'silver' } } }).badge
        .update,
      { name: 'silver' },
      'hasOneThrough update',
    );
  });

  await t.step('a connect needs something unique to name', () => {
    assertEq(
      bad(X.ledger.update, {
        entries: { connect: { where: [{ note: 'n' }] } },
      }),
      ['format entries.connect.where.0'],
      'no unique group at all',
    );
    const issue = X.ledger.update.safeParse({
      entries: { connect: { where: [{}] } },
    }).issues[0];
    assert(
      issue.message.includes('got nothing'),
      `message: ${issue.message}`,
    );
  });

  await t.step('a unique group may name a column no payload writes', () => {
    assertEq(
      good(X.thing.update, { badge: { connect: { where: { slug: 'gold' } } } })
        .badge.connect.where,
      { slug: 'gold' },
      'generated + unique',
    );
    assertEq(
      bad(X.thing.update, { badge: { connect: { where: { slug: 7 } } } }),
      ['type badge.connect.where.slug'],
      'still type-checked',
    );
    // Writing it is another matter.
    assertEq(bad(X.badge.create, { name: 'n', slug: 's' }), [
      'unknown slug',
    ], 'not writable');
  });

  await t.step('hasOneThrough on create', () => {
    assertEq(
      good(X.thing.create, {
        ...THING,
        badge: { create: { relation: { name: 'gold' }, join: { rank: 2 } } },
      }).badge.create,
      { relation: { name: 'gold' }, join: { rank: 2 } },
      'create through',
    );
    assertEq(
      good(X.thing.create, {
        ...THING,
        badge: { connect: { where: { name: 'gold' } }, create: undefined },
      }).badge,
      { connect: { where: { name: 'gold' } } },
      'undefined key inside a relation object',
    );
  });

  await t.step('a polymorphic relation is written by hand', () => {
    const issue = V.note.create.safeParse({
      kind: 'k',
      subject: { connect: { where: { id: 1 } } },
    }).issues[0];
    assertEq(issue.code, 'unknown', 'code');
    assert(
      issue.message.includes('is polymorphic'),
      `message: ${issue.message}`,
    );
    // The discriminator and FK columns themselves are ordinary.
    assertEq(
      good(V.note.create, { kind: 'user', subjectId: 1 }),
      { kind: 'user', subjectId: 1 },
      'by hand',
    );
  });

  await t.step('a relation object must hold an operation', () => {
    assertEq(bad(V.user.create, { ...USER, posts: {} }), [
      'empty posts',
    ], 'empty');
    // In an update too, and an op left undefined is no op: the compiler
    // refuses both (relation-ops.ts), so a payload the validator passes
    // must not be one it would.
    assertEq(bad(V.user.update, { posts: {} }), ['empty posts'], 'update');
    assertEq(
      bad(V.user.update, { posts: { create: undefined } }),
      ['empty posts'],
      'only undefined',
    );
    assertEq(
      bad(V.user.create, { ...USER, posts: 7 }),
      ['type posts'],
      'scalar',
    );
  });

  await t.step('an unknown model is a CosmoError', () => {
    const orphan = {
      ...METADATA,
      models: {
        tag: {
          ...METADATA.models.tag,
          relations: {
            ghost: {
              kind: 'hasMany',
              target: 'nope',
              pairs: [['id', 'tagId']],
            },
          },
        },
      },
    } as unknown as CosmoMetadata;
    assertThrowsMessage(
      () =>
        (createValidators<Loose>(orphan) as Loose).tag.create.parse({
          label: 'x',
          ghost: { create: { data: [{}] } },
        }),
      "no model 'nope' in the metadata artifact",
      'orphan target',
    );
  });
});
