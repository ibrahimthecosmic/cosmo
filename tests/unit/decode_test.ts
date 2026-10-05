// Decode-plan unit suite (src/client/decode.ts): the row decode never
// mutates its source and aliases only the object carriers a plan flags as
// `shared`, which `copy` duplicates — what lets a shared live refresh hand
// one statement's rows to every participant without cloning them first
// (specs/subscription-index.md "Execution flow") — and the resolver walk
// that decides whether a finish is a pure function of its rows.
import { test } from '../runtime.ts';
import { assert, assertEq } from './util.ts';
import {
  decoderFor,
  decodeRow,
  hasCustoms,
  type RowPlan,
  runCustoms,
} from '../../src/client/decode.ts';
import { CosmoError } from '../../src/client/errors.ts';

type Rec = Record<string, unknown>;

const child: RowPlan = {
  props: {
    id: { kind: 'value', alias: 'id', decode: undefined },
    meta: { kind: 'value', alias: 'meta', decode: undefined, shared: true },
    at: {
      kind: 'value',
      alias: 'at',
      decode: (value) => new Date(value as string),
    },
  },
  customs: [],
  internals: [],
};

const plan: RowPlan = {
  props: {
    id: { kind: 'value', alias: 'id', decode: undefined },
    settings: {
      kind: 'value',
      alias: 'settings',
      decode: undefined,
      shared: true,
    },
    tags: { kind: 'value', alias: 'tags', decode: undefined, shared: true },
    empty: { kind: 'value', alias: 'empty', decode: undefined, shared: true },
    children: { kind: 'row', alias: 'children', row: child, many: true },
    parent: { kind: 'row', alias: 'parent', row: child, many: false },
    _count: { kind: 'count', entries: [{ name: 'children', alias: 'n' }] },
  },
  customs: [],
  internals: [],
};

function source(): Rec {
  return {
    id: 1,
    settings: { theme: 'dark' },
    tags: ['a', 'b'],
    empty: null,
    children: [{ id: 2, meta: { k: 1 }, at: '2026-01-01T00:00:00Z' }],
    parent: { id: 3, meta: { k: 2 }, at: '2026-01-02T00:00:00Z' },
    n: '1',
  };
}

test('decode: a plain decode hands object carriers through by reference', () => {
  const raw = source();
  const row = decodeRow(plan, raw);
  assert(row.settings === raw.settings, 'json value is the source object');
  assert(row.tags === raw.tags, 'undecoded list is the source array');
  assertEq(row.empty, null, 'null carriers stay null');
  const children = row.children as Rec[];
  assert(children !== raw.children, 'nested rows are fresh objects');
  assert(
    children[0].meta === (raw.children as Rec[])[0].meta,
    'nested json value is the source object',
  );
  assert(
    (children[0].at as Date).getTime() === Date.parse('2026-01-01T00:00:00Z'),
    'decoded values are built',
  );
  assertEq(row._count, { children: 1 }, 'counts assemble');
});

test('decode: copy duplicates exactly the shared carriers', () => {
  const raw = source();
  const before = JSON.stringify(raw);
  const row = decodeRow(plan, raw, true);
  assert(row.settings !== raw.settings, 'json value copied');
  assertEq(row.settings, raw.settings, 'copy is equal');
  assert(row.tags !== raw.tags, 'list copied');
  assertEq(row.empty, null, 'null needs no copy');
  const children = row.children as Rec[];
  assert(
    children[0].meta !== (raw.children as Rec[])[0].meta,
    'nested json value copied',
  );
  assert(
    (row.parent as Rec).meta !== (raw.parent as Rec).meta,
    'to-one nested json value copied',
  );
  (row.settings as Rec).theme = 'light';
  (children[0].meta as Rec).k = 9;
  assertEq(JSON.stringify(raw), before, 'the source is untouched');
  const twin = decodeRow(plan, raw, true);
  assertEq(
    (twin.settings as Rec).theme,
    'dark',
    'a second reader sees the source',
  );
});

test('decode: every carrier kind copies rather than aliases', () => {
  // The copier dispatches on the value (src/client/decode.ts#copyShared), and
  // the families compile.ts flags as carriers reach it as four shapes: a
  // Date, a byte array, a nested json value, and a list of any of those.
  const carriers: RowPlan = {
    props: {
      when: { kind: 'value', alias: 'when', decode: undefined, shared: true },
      blob: { kind: 'value', alias: 'blob', decode: undefined, shared: true },
      deep: { kind: 'value', alias: 'deep', decode: undefined, shared: true },
      stamps: {
        kind: 'value',
        alias: 'stamps',
        decode: undefined,
        shared: true,
      },
    },
    customs: [],
    internals: [],
  };
  const raw: Rec = {
    when: new Date('2026-01-01T00:00:00Z'),
    // bytea: a Uint8Array natively, and on Node that is a Buffer, whose own
    // `slice` would hand back a view of the same memory.
    blob: new Uint8Array([1, 2, 3]),
    // A json value that is not flat: the copy has to recurse, and the leaves
    // it reaches are primitives and null, which it may share.
    deep: { a: { b: [1, { c: 'x' }] }, n: null, s: 'text', t: true },
    // `scalarList:date` — the list decoder is absent when its element decoder
    // is, so the array arrives holding live Date objects.
    stamps: [new Date('2026-02-01T00:00:00Z')],
  };
  const row = decodeRow(carriers, raw, true);

  const when = row.when as Date;
  assert(when !== raw.when, 'the Date is a different object');
  assertEq(
    when.getTime(),
    (raw.when as Date).getTime(),
    'and the same instant',
  );
  when.setTime(0);
  assertEq(
    (raw.when as Date).toISOString(),
    '2026-01-01T00:00:00.000Z',
    'moving the copy leaves the source alone',
  );

  const blob = row.blob as Uint8Array;
  assert(blob !== raw.blob, 'the byte array is a different object');
  assertEq([...blob], [1, 2, 3], 'with the same bytes');
  blob[0] = 9;
  assertEq([...(raw.blob as Uint8Array)], [1, 2, 3], 'and its own memory');

  const deep = row.deep as Rec;
  assert(deep !== raw.deep, 'the json value is copied');
  assert((deep.a as Rec) !== (raw.deep as Rec).a, 'and so is every level');
  assertEq(deep, raw.deep, 'the copy is equal throughout');
  ((deep.a as Rec).b as unknown[])[0] = 99;
  assertEq(
    JSON.stringify(raw.deep),
    '{"a":{"b":[1,{"c":"x"}]},"n":null,"s":"text","t":true}',
    'writing through the copy leaves the source alone',
  );

  const stamps = row.stamps as Date[];
  assert(stamps !== raw.stamps, 'the list is copied');
  assert(stamps[0] !== (raw.stamps as Date[])[0], 'and so are its Dates');
  assertEq(stamps[0].getTime(), Date.parse('2026-02-01T00:00:00Z'), 'intact');
});

test('decode: hasCustoms finds resolvers at any level', () => {
  assert(!hasCustoms(plan), 'no resolvers anywhere');
  const resolver = {
    prop: 'x',
    args: undefined,
    resolve: () => [],
    fields: [],
  };
  assert(
    hasCustoms({ ...plan, customs: [resolver] }),
    'root level',
  );
  assert(
    hasCustoms({
      ...plan,
      props: {
        ...plan.props,
        children: {
          kind: 'row',
          alias: 'children',
          row: { ...child, customs: [resolver] },
          many: true,
        },
      },
    }),
    'nested level',
  );
  assert(
    hasCustoms({
      props: {},
      customs: [],
      internals: [],
      arms: {
        a: { ...child, customs: [] },
        b: { ...child, customs: [resolver] },
      },
    }),
    'polymorphic arm',
  );
  assert(
    !hasCustoms({
      props: {},
      customs: [],
      internals: [],
      arms: { a: { ...child, customs: [] } },
    }),
    'arms without resolvers',
  );
});

test('decode: the post-pass runs only where a plan needs one (B288)', async () => {
  const leaf: RowPlan = {
    props: { id: { kind: 'value', alias: 'id', decode: undefined } },
    customs: [],
    internals: [],
  };
  const parent = (inner: RowPlan): RowPlan => ({
    props: {
      id: { kind: 'value', alias: 'id', decode: undefined },
      owner: { kind: 'row', alias: 'owner', row: inner, many: false },
    },
    customs: [],
    internals: [],
  });
  // Nothing to resolve or strip anywhere: the rows are not walked at all.
  const untouched = [{ id: 1, owner: { id: 2, extra: true } }];
  await runCustoms(parent(leaf), untouched);
  assertEq(untouched, [{ id: 1, owner: { id: 2, extra: true } }], 'as handed');
  // An internal below: the walk strips it, past a missing to-one.
  const stripped = [
    { id: 1, owner: { id: 2, key: 9 } },
    { id: 3, owner: null },
  ];
  await runCustoms(parent({ ...leaf, internals: ['key'] }), stripped);
  assertEq(
    stripped,
    [{ id: 1, owner: { id: 2 } }, { id: 3, owner: null }],
    'stripped where present',
  );
});

// The `number` family's drift guard (specs/metadata.md "Drift defense"): the
// artifact promises a JS number, so a value that is not one means the
// column's type moved under the running client — `int4 → int8` hands back
// the driver's string form.
test('decode: the number family takes an int8 string and names anything else', () => {
  const label = 'post.views (integer in the metadata artifact)';
  const decode = decoderFor('number', 'native', label)!;
  assert(decode !== undefined, 'the number family carries a decoder now');
  assertEq(decode(41), 41, 'a number passes through');
  assertEq(decode(null), null, 'null stays null');
  // int4 → int8: the driver parses int8 as a string, and every value that
  // fitted an int4 is exactly representable.
  assertEq(decode('41'), 41, 'an int8 string is taken');
  assertEq(decode('-9007199254740991'), -9007199254740991, 'to the safe edge');
  for (
    const [value, what] of [
      ['9007199254740993', 'past 2^53'],
      ['1.5', 'a fractional string'],
      ['nonsense', 'not a number at all'],
      [true, 'a boolean'],
      [{}, 'an object'],
    ] as [unknown, string][]
  ) {
    let caught: unknown;
    try {
      decode(value);
    } catch (error) {
      caught = error;
    }
    assert(caught instanceof CosmoError, `${what}: a CosmoError`);
    const message = (caught as Error).message;
    assert(message.includes(label), `${what}: names the column and its type`);
    assert(message.includes('cosmo pull'), `${what}: carries the hint`);
  }
  assert(
    (() => {
      try {
        decode('9007199254740993');
        return '';
      } catch (error) {
        return (error as Error).message;
      }
    })().includes('the string "9007199254740993"'),
    'a string value is quoted in the message',
  );
  // Element-wise through a scalar list, the same guard.
  const list = decoderFor('scalarList:number', 'json', label)!;
  assertEq(list(['1', 2]), [1, 2], 'int8[] elements are taken too');
});
