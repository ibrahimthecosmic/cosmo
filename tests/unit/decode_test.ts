// Decode-plan unit suite (src/client/decode.ts): the row decode never
// mutates its source and aliases only the object carriers a plan flags as
// `shared`, which `copy` duplicates — what lets a shared live refresh hand
// one statement's rows to every participant without cloning them first
// (specs/subscription-index.md "Execution flow") — and the resolver walk
// that decides whether a finish is a pure function of its rows.
import { test } from '../runtime.ts';
import { assert, assertEq } from './util.ts';
import {
  decodeRow,
  hasCustoms,
  type RowPlan,
} from '../../src/client/decode.ts';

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
