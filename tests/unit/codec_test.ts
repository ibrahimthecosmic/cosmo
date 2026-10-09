// Per-column codecs (B358, specs/extensible-scalars.md "Codec"): the
// compile-level half — a carrier is serialized on every bind and encoded as
// the stored family encodes a write, decoded through `parse` on both
// transports, filtered by identity only, and refused where its stored form
// would order, sum or group by an encoding. The e2e half (pull → entry →
// generate → a real round trip) is tests/integration/codec_test.ts.
import { test } from '../runtime.ts';
import {
  assert,
  assertEq,
  assertThrowsMessage,
  ctx,
  METADATA,
  render,
  schemaFor,
} from './util.ts';
import { compileFindMany } from '../../src/client/compile.ts';
import { compileAggregate, compileGroupBy } from '../../src/client/agg.ts';
import {
  compileCreate,
  compileCreateMany,
  compileUpdate,
} from '../../src/client/mutate.ts';
import { compileWhere } from '../../src/client/where.ts';
import { newScope } from '../../src/client/context.ts';
import { decodeRow } from '../../src/client/decode.ts';
import { normalizeEq } from '../../src/client/footprint.ts';
import { classOf } from '../../src/client/refs.ts';
import { buildSchema } from '../../src/client/schema.ts';
import { canonical, hashCanonical } from '../../src/client/share.ts';
import { createValidators } from '../../src/client/validate.ts';
import { CosmoError } from '../../src/client/errors.ts';
import type { CosmoMetadata } from '../../src/types/metadata.ts';

type Rec = Record<string, unknown>;

class Money {
  readonly cents: number;
  constructor(cents: number) {
    this.cents = cents;
  }
}

// user.name (text) holds a comma list, user.age (integer) a Money's cents,
// user.profile (jsonb) a boxed document.
const META = structuredClone(METADATA) as CosmoMetadata;
const columns = META.models.user.columns as Record<string, Rec>;
columns.name.codec = 'csv';
columns.age.codec = 'money';
columns.profile.codec = 'box';
columns.email.codec = 'upper';

const CODECS = {
  // A primitive carrier, for the plain-value shorthand.
  upper: {
    parse: (raw: unknown) => (raw as string).toUpperCase(),
    serialize: (value: unknown) => (value as string).toLowerCase(),
  },
  csv: {
    parse: (raw: unknown) => (raw as string).split(','),
    serialize: (value: unknown) => (value as string[]).join(','),
  },
  money: {
    parse: (raw: unknown) => new Money(raw as number),
    serialize: (value: unknown) => (value as Money).cents,
  },
  box: {
    parse: (raw: unknown) => ({ box: raw }),
    serialize: (value: unknown) => (value as { box: unknown }).box,
  },
};
const SCHEMA = schemaFor(META, {}, {}, CODECS);
const c = () => ctx({ schema: SCHEMA });
const user = () => SCHEMA.models.user;

test('codec: a write serializes the carrier, then encodes the stored form', () => {
  const one = render(
    compileCreate(c(), user(), {
      data: {
        email: 'a@x.com',
        name: ['a', 'b'],
        age: new Money(250),
        profile: { box: { k: 1 } },
      },
    }).statement,
  );
  assertEq(
    one.params.slice(0, 4),
    ['a@x.com', 'a,b', 250, { k: 1 }],
    'stored forms bound',
  );
  assert(
    /\$2::text, \$3::integer, \$4::jsonb/.test(one.text),
    `the stored family's casts: ${one.text}`,
  );
  // An object carrier on a numeric column is a value, never an op object.
  const update = render(
    compileUpdate(c(), user(), {
      where: { id: 1 },
      data: { age: new Money(7), name: null },
    }).statement,
  );
  assert(
    update.params.includes(7) && update.params.includes(null),
    `update: ${JSON.stringify(update.params)}`,
  );
  // The batch path serializes per execution, into the stored family's text.
  const many = render(
    compileCreateMany(c(), user(), {
      data: [
        { email: 'a@x.com', name: ['a'], age: new Money(1) },
        { email: 'b@x.com', name: ['b', 'c'], age: new Money(2) },
      ],
    }).statement,
  );
  assertEq(
    many.params.slice(0, 3),
    ['{"1","2"}', '{"a@x.com","b@x.com"}', '{"a","b,c"}'],
    'batch texts',
  );
});

test('codec: what serialize returns is judged as the stored form', () => {
  const bad = schemaFor(META, {}, {}, {
    ...CODECS,
    money: { parse: CODECS.money.parse, serialize: () => ({ n: 1 }) },
  });
  assertThrowsMessage(
    () =>
      compileCreate(ctx({ schema: bad }), bad.models.user, {
        data: { email: 'a@x.com', age: new Money(1) },
      }),
    '`data.age`: a `integer` column takes a single value',
    'an object into an integer column',
  );
  const throws = schemaFor(META, {}, {}, {
    ...CODECS,
    csv: {
      parse: CODECS.csv.parse,
      serialize: () => {
        throw new Error('no list');
      },
    },
  });
  assertThrowsMessage(
    () =>
      compileCreate(ctx({ schema: throws }), throws.models.user, {
        data: { email: 'a@x.com', name: ['a'] },
      }),
    "cosmo: `data.name`: codecs['csv'].serialize threw — no list",
    'a throwing serialize names the path',
  );
});

test('codec: filters are identity over serialized operands', () => {
  const where = (filter: Rec) => {
    const x = c();
    return render(compileWhere(x, newScope(x, user()), filter, ['where'])!);
  };
  const eq = where({
    name: { eq: ['a', 'b'] },
    age: { neq: new Money(3) },
    email: 'A@X.COM',
  });
  assertEq(eq.params, ['a,b', 3, 'a@x.com'], 'eq, neq and the shorthand');
  assertThrowsMessage(
    () => where({ age: new Money(3) }),
    "unknown operator 'cents'",
    'an object carrier has no shorthand: it reads as the operator object',
  );
  const list = where({
    age: { in: [new Money(1), new Money(2)] },
    profile: { notIn: [{ box: 1 }] },
  });
  assert(
    / in \(\$1::integer, \$2::integer\)/.test(list.text) &&
      / not in \(\$3::jsonb\)/.test(list.text),
    `one operand per element: ${list.text}`,
  );
  assertEq(where({ age: { in: [] } }).text, 'false', 'in: [] holds for no row');
  assertThrowsMessage(
    () => where({ name: { contains: 'a' } }),
    'contains',
    'no string operator on the stored text',
  );
});

test('codec: reads parse the stored form, on both transports', () => {
  const plan = compileFindMany(c(), user(), {
    select: { name: true, age: true, profile: true },
  }).plan;
  const raw = { name: 'a,b', age: 250, profile: { k: 1 } };
  const row = decodeRow(plan, raw);
  assertEq(row.name, ['a', 'b'], 'text');
  assert(row.age instanceof Money && row.age.cents === 250, 'number');
  assertEq(row.profile, { box: { k: 1 } }, 'json');
  // parse got a copy: the stored document is not the carrier's.
  assert((row.profile as Rec).box !== raw.profile, 'fresh');
  assertEq(decodeRow(plan, { name: null, age: null, profile: null }), {
    name: null,
    age: null,
    profile: null,
  }, 'SQL NULL never reaches parse');
  const throwing = schemaFor(META, {}, {}, {
    ...CODECS,
    csv: {
      parse: () => {
        throw new Error('bad text');
      },
      serialize: CODECS.csv.serialize,
    },
  });
  const plan2 =
    compileFindMany(ctx({ schema: throwing }), throwing.models.user, {
      select: { name: true },
    }).plan;
  let thrown: unknown;
  try {
    decodeRow(plan2, { name: 'x' });
  } catch (error) {
    thrown = error;
  }
  assert(
    thrown instanceof CosmoError && thrown.reason === 'unexpected-value' &&
      thrown.message.includes("user.name: codecs['csv'].parse threw"),
    String(thrown),
  );
});

test('codec: no sort, aggregate or group (B358)', () => {
  const tail =
    "is a codec column (codecs['money']) — it filters by identity and is never";
  assertThrowsMessage(
    () => compileFindMany(c(), user(), { orderBy: { age: 'asc' } }),
    `cosmo: user: \`orderBy.age\` ${tail} ordered`,
    'orderBy',
  );
  assertThrowsMessage(
    () => compileAggregate(c(), user(), { _sum: { age: true } }),
    `${tail} aggregated`,
    '_sum',
  );
  assertThrowsMessage(
    () => compileAggregate(c(), user(), { _max: { age: true } }),
    `${tail} aggregated`,
    '_max',
  );
  assertThrowsMessage(
    () => compileGroupBy(c(), user(), { by: ['age'] }),
    `${tail} grouped`,
    'groupBy',
  );
});

test('codec: createClient takes exactly the codecs the columns name', () => {
  assertThrowsMessage(
    () => {
      const { box: _, ...rest } = CODECS;
      return buildSchema(META, {}, {}, rest);
    },
    "cosmo: codecs['box'] is missing — user.profile is declared Codec<'box', …>",
    'a missing codec',
  );
  assertThrowsMessage(
    () => buildSchema(META, {}, {}, { ...CODECS, cvs: CODECS.csv }),
    "cosmo: codecs['cvs'] matches no Codec column in the metadata",
    'a typo',
  );
  assertThrowsMessage(
    () =>
      buildSchema(META, {}, {}, {
        ...CODECS,
        csv: { parse: CODECS.csv.parse } as never,
      }),
    "cosmo: codecs['csv'] needs parse and serialize functions",
    'half a codec',
  ); // B413: the entry's key set is closed, as the options around it are.
  assertThrowsMessage(
    () =>
      buildSchema(META, {}, {}, {
        ...CODECS,
        csv: { ...CODECS.csv, parce: CODECS.csv.parse } as never,
      }),
    "cosmo: codecs['csv'] has an unknown key 'parce' (did you mean 'parse'?) — it takes `parse`, `serialize`",
    'a stray key beside the pair',
  );
});

test('codec: no live equality key — a carrier is not the replicated value', () => {
  const column = META.models.user.columns.age;
  assertEq(normalizeEq(column, new Money(1)), undefined, 'carrier');
  assertEq(normalizeEq(column, 1), undefined, 'stored form');
  assertEq(normalizeEq(column, null), '\0null', 'NULL keys as NULL');
  assertEq(
    normalizeEq(METADATA.models.user.columns.age, 1),
    'n:1',
    'the same column without a codec keys',
  );
});

test('codec: what serialize may return, and a throw that is no Error', () => {
  const returning = (value: unknown) =>
    schemaFor(META, {}, {}, {
      ...CODECS,
      money: { parse: CODECS.money.parse, serialize: () => value },
    });
  const nulls = returning(null);
  const stored = render(
    compileCreate(ctx({ schema: nulls }), nulls.models.user, {
      data: { email: 'a@x.com', age: new Money(1) },
    }).statement,
  );
  assert(stored.params.includes(null), 'null is SQL NULL');
  const undef = returning(undefined);
  assertThrowsMessage(
    () =>
      compileCreate(ctx({ schema: undef }), undef.models.user, {
        data: { email: 'a@x.com', age: new Money(1) },
      }),
    "cosmo: `data.age`: codecs['money'].serialize returned undefined — it returns the column's stored value, or null for SQL NULL",
    'undefined is no stored value',
  );
  const thrower = schemaFor(META, {}, {}, {
    ...CODECS,
    money: {
      parse: () => {
        throw 'no parse';
      },
      serialize: () => {
        throw 'no serialize';
      },
    },
  });
  assertThrowsMessage(
    () =>
      compileCreate(ctx({ schema: thrower }), thrower.models.user, {
        data: { email: 'a@x.com', age: new Money(1) },
      }),
    "codecs['money'].serialize threw — no serialize",
    'a thrown string',
  );
  const plan = compileFindMany(ctx({ schema: thrower }), thrower.models.user, {
    select: { age: true },
  }).plan;
  assertThrowsMessage(
    () => decodeRow(plan, { age: 1 }),
    "user.age: codecs['money'].parse threw on the stored value — no parse",
    'parse, a thrown string',
  );
  // A batch row's null is SQL NULL, never serialized.
  const many = render(
    compileCreateMany(c(), user(), {
      data: [
        { email: 'a@x.com', age: null },
        { email: 'b@x.com', age: new Money(2) },
      ],
    }).statement,
  );
  assert(
    many.params.includes('{NULL,"2"}'),
    `batch null: ${JSON.stringify(many.params)}`,
  );
});

test('codec: filter shapes beyond the operands', () => {
  const where = (filter: Rec) => {
    const x = c();
    return render(compileWhere(x, newScope(x, user()), filter, ['where'])!);
  };
  assertEq(where({ age: { eq: null } }).params, [null], 'eq: null binds NULL');
  assertEq(
    where({ age: { notIn: [] }, name: { eq: ['a'] } }).params,
    ['a'],
    'notIn: [] holds for every row',
  );
  assertThrowsMessage(
    () => where({ age: { in: new Money(1) } }),
    'an array',
    'in takes a list',
  );
  assertThrowsMessage(
    () => where({ profile: [1] }),
    '`where.profile` is an array — a condition is a value or an operator object',
    'a list is no operator object, even over json',
  );
});

test('codec: the helpers keep out of a carrier', () => {
  assertEq(classOf(META.models.user.columns.age), undefined, 'no ref class');
  assertEq(canonical({ age: new Money(1) }), undefined, 'no canonical form');
  assertEq(hashCanonical({ age: new Money(1) }), null, 'no digest');
  const bare = Object.assign(Object.create(null), { a: 1 });
  assertEq(canonical(bare), canonical({ a: 1 }), 'a null-prototype object');
  assertThrowsMessage(
    () => buildSchema(META, {}, {}, 'csv' as never),
    'cosmo: `codecs` is an object of { parse, serialize } by name',
    'codecs is an object',
  );
  // Validators hand the carrier through: serialize judges it on write.
  // deno-lint-ignore no-explicit-any
  const v = createValidators<any>(META) as any;
  const parsed = v.user.update.parse({ age: new Money(1) });
  assert(parsed.age instanceof Money, 'the carrier itself');
});
