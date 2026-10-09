// Subscription-matcher unit suite (src/client/matcher.ts): for one wire
// change, which registered subscriptions stay candidates. The invariant
// under test is "never under-invalidate" — narrowing (level 2 column
// read-sets, level 3 equality predicates) applies only where the row images
// prove it safe, and every unknowable value degrades to candidacy.
import { test } from '../runtime.ts';
import type { RelationInfo, TransactionChange } from 'postgres';
import { assert, assertEq, SCHEMA } from './util.ts';
import {
  buildTableInfos,
  matchChange,
  rowIdentity,
  rowKey,
  type TableInfo,
  type TableReg,
  type WireRowChange,
} from '../../src/client/matcher.ts';
import type { EqPredicate } from '../../src/client/footprint.ts';
import {
  decodeTx,
  parseChange,
  type Parser,
  type TxFrame,
} from '../../src/client/wire.ts';
import type { ColumnMeta } from '../../src/types/metadata.ts';

type Rec = Record<string, unknown>;

// users: replicaIdentity 'default' in the fixture; posts: 'full'.
const INFOS = () => buildTableInfos(SCHEMA);

const USER_COLUMNS = [
  'id',
  'email',
  'name',
  'age',
  'active',
  'role',
  'tags',
  'profile',
  'created_at',
];
const POST_COLUMNS = [
  'id',
  'author_id',
  'title',
  'views',
  'published',
  'deleted_at',
];

function relation(
  table: string,
  columns: string[],
  keys: string[],
): RelationInfo {
  const wrap = (name: string) => ({ name, type: 0, atttypmod: -1 });
  return {
    schema: 'public',
    table,
    columns: columns.map(wrap),
    keys: keys.map(wrap),
  } as RelationInfo;
}

function change(
  command: WireRowChange['command'],
  rel: RelationInfo,
  row: Rec | null,
  old: Rec | null = null,
): WireRowChange {
  return { command, row, old, relation: rel, xid: 1 };
}

function regs(...entries: [number, TableReg][]): ReadonlyMap<number, TableReg> {
  return new Map(entries);
}

function eq(column: string, ...keys: string[]): EqPredicate[] {
  return [{ column, keys: new Set(keys) }];
}

const LEVEL1: TableReg = {
  count: 'all',
  place: 'all',
  columns: 'all',
  eq: null,
};

function noWarn(message: string): never {
  throw new Error(`unexpected drift warning: ${message}`);
}

test('matcher: a table without metadata stays at level 1 (all candidates)', () => {
  const ids = matchChange(
    regs([1, LEVEL1], [2, {
      count: 'all',
      place: 'all',
      columns: new Set(['x']),
      eq: eq('x', 'n:1'),
    }]),
    undefined,
    change('insert', relation('unknown', ['x'], ['x']), { x: 99 }),
    noWarn,
  );
  assertEq(ids, [1, 2], 'no info, no narrowing');
});

test('matcher: replica-identity drift warns once and degrades to level 1', () => {
  const info = INFOS().get('public.posts')!; // artifact says FULL
  const warnings: string[] = [];
  // The live stream reports only a key subset ⇒ not FULL any more.
  const rel = relation('posts', POST_COLUMNS, ['id']);
  const registered = regs([1, {
    count: 'all',
    place: 'all',
    columns: new Set(['title']),
    eq: eq('id', 'n:1'),
  }]);
  const first = matchChange(
    registered,
    info,
    change('insert', rel, { id: 999, title: 'x' }),
    (message) => warnings.push(message),
  );
  assertEq(first, [1], 'drift keeps every subscription');
  const second = matchChange(
    registered,
    info,
    change('insert', rel, { id: 999 }),
    (message) => warnings.push(message),
  );
  assertEq(second, [1], 'still level 1');
  assertEq(warnings.length, 1, 'warned exactly once');
  assertEq(
    warnings[0].includes('replica identity of public.posts drifted'),
    true,
    'warning names the table',
  );
});

test('matcher: insert narrows by level-3 equality on the new row', () => {
  const info = INFOS().get('public.users')!;
  const rel = relation('users', USER_COLUMNS, ['id']);
  const registered = regs(
    [1, { count: 'all', place: 'all', columns: 'all', eq: eq('age', 'n:30') }],
    [2, { count: 'all', place: 'all', columns: 'all', eq: eq('age', 'n:31') }],
    [3, LEVEL1],
  );
  assertEq(
    matchChange(
      registered,
      info,
      change('insert', rel, { id: 1, age: 30 }),
      noWarn,
    ),
    [1, 3],
    'matching equality + unpredicated survive',
  );
  // The value is normalized before comparison — the wire may carry text.
  assertEq(
    matchChange(
      registered,
      info,
      change('insert', rel, { id: 1, age: '31' }),
      noWarn,
    ),
    [2, 3],
    'wire string matches through normalization',
  );
  // An invisible value is unknowable ⇒ doubt ⇒ candidate.
  assertEq(
    matchChange(registered, info, change('insert', rel, { id: 1 }), noWarn),
    [1, 2, 3],
    'missing column keeps everyone',
  );
});

test('matcher: delete reads the old image, key columns only under default identity', () => {
  const info = INFOS().get('public.users')!;
  const rel = relation('users', USER_COLUMNS, ['id']);
  const registered = regs(
    [1, { count: 'all', place: 'all', columns: 'all', eq: eq('id', 'n:1') }],
    [2, { count: 'all', place: 'all', columns: 'all', eq: eq('id', 'n:2') }],
    [3, { count: 'all', place: 'all', columns: 'all', eq: eq('age', 'n:30') }],
  );
  // The delivered row IS the old image; id is an identity column, age is not
  // visible ⇒ the age predicate cannot be disproved.
  assertEq(
    matchChange(registered, info, change('delete', rel, { id: 1 }), noWarn),
    [1, 3],
    'id narrows, age stays in doubt',
  );
});

test('matcher: update is a candidate if either side matches', () => {
  const info = INFOS().get('public.users')!;
  const rel = relation('users', USER_COLUMNS, ['id']);
  const registered = regs([1, {
    count: 'all',
    place: 'all',
    columns: 'all',
    eq: eq('id', 'n:1'),
  }]);
  // Row moved out of the predicate: old image still matches ⇒ candidate
  // (the subscription must see the row leave).
  assertEq(
    matchChange(
      registered,
      info,
      change('update', rel, { id: 2 }, { id: 1 }),
      noWarn,
    ),
    [1],
    'old side matches',
  );
  // No old image ⇒ no identity column changed ⇒ identity reads from the new
  // row: provably never id=1.
  assertEq(
    matchChange(
      registered,
      info,
      change('update', rel, { id: 2 }, null),
      noWarn,
    ),
    [],
    'provably unrelated update is dropped',
  );
});

test('matcher: level 2 drops subscriptions reading only unchanged columns', () => {
  const infos = INFOS();
  const info = infos.get('public.posts')!; // FULL ⇒ complete old images
  const rel = relation('posts', POST_COLUMNS, POST_COLUMNS);
  const registered = regs(
    [1, { count: 'all', place: 'all', columns: new Set(['title']), eq: null }],
    [2, { count: 'all', place: 'all', columns: new Set(['views']), eq: null }],
    [3, LEVEL1],
  );
  const ids = matchChange(
    registered,
    info,
    change(
      'update',
      rel,
      { id: 1, title: 'new', views: 5 },
      { id: 1, title: 'old', views: 5 },
    ),
    noWarn,
  );
  assertEq(ids, [1, 3], 'only title readers (and level 1) survive');
});

test('matcher: level 2 counts a column the stream does not carry as changed (B82)', () => {
  // A generated column is not streamed before Postgres 18 (nor on 18 by a
  // publication that does not publish it): FULL keys cover every column the
  // relation has, and `views` is not one of them. An update that moves its
  // inputs may have moved it, so a query reading it stays a candidate.
  const info = INFOS().get('public.posts')!;
  const streamed = POST_COLUMNS.filter((name) => name !== 'views');
  const rel = relation('posts', streamed, streamed);
  const image = (title: string) => ({
    id: 1,
    author_id: 2,
    title,
    published: true,
    deleted_at: null,
  });
  const update = change('update', rel, image('new'), image('old'));
  const ids = matchChange(
    regs(
      [1, {
        count: 'all',
        place: 'all',
        columns: new Set(['views']),
        eq: null,
      }],
      [2, {
        count: 'all',
        place: 'all',
        columns: new Set(['published']),
        eq: null,
      }],
    ),
    info,
    update,
    noWarn,
  );
  assertEq(ids, [1], 'the unstreamed reader survives; the unchanged one not');
  // The same holds for the count and the ordering: neither is provably
  // unmoved while it reads a column the row does not carry.
  const counted = (count: string, place: string): TableReg => ({
    count: new Set([count]),
    place: new Set([place]),
    columns: new Set(['title']),
    eq: null,
    rootPk: ['id'],
  });
  const neutral = new Set<number>();
  const keyed = new Map<number, string>();
  matchChange(
    regs(
      [1, counted('views', 'published')],
      [2, counted('published', 'views')],
      [3, counted('published', 'published')],
    ),
    info,
    update,
    noWarn,
    neutral,
    keyed,
  );
  assertEq([...neutral].sort(), [2, 3], 'counting views is not neutral');
  assertEq([...keyed.keys()].sort(), [1, 3], 'ordering by views names no row');
});

test('matcher: keys covering every column are a complete image whatever the artifact recorded (B31)', () => {
  // users is 'default' in the fixture. A self-write relation lists every
  // column as a key (specs/subscription-selfwrite.md "Routing"); so does an
  // all-columns primary key on the wire. Either way the old image is whole,
  // so level 2 and count neutrality apply exactly as under FULL.
  const info = INFOS().get('public.users')!;
  const rel = relation('users', USER_COLUMNS, USER_COLUMNS);
  const registered = regs(
    [1, {
      count: new Set(['email']),
      place: new Set(['email']),
      columns: new Set(['email']),
      eq: null,
    }],
    [2, {
      count: new Set(['email']),
      place: new Set(['email']),
      columns: new Set(['name']),
      eq: null,
    }],
    [3, LEVEL1],
  );
  const neutral = new Set<number>();
  const ids = matchChange(
    registered,
    info,
    change(
      'update',
      rel,
      { id: 1, email: 'a@x', name: 'new' },
      { id: 1, email: 'a@x', name: 'old' },
    ),
    noWarn,
    neutral,
  );
  assertEq(ids, [2, 3], 'the email-only reader is dropped at level 2');
  assertEq([...neutral], [2], 'a name change moves no email-filtered count');
  // The self-write "no pre-image" shape keeps every doubt: an empty old
  // object reads undefined for every column.
  const doubt = new Set<number>();
  const all = matchChange(
    registered,
    info,
    change('update', rel, { id: 1, email: 'a@x', name: 'new' }, {}),
    noWarn,
    doubt,
  );
  assertEq(all, [1, 2, 3], 'no pre-image ⇒ every reader stays');
  assertEq([...doubt], [], 'no pre-image ⇒ nothing is neutral');
  // A key-only relation on the same table is still the live key set.
  const partial = relation('users', USER_COLUMNS, ['id']);
  const partialIds = matchChange(
    registered,
    info,
    change('update', partial, { id: 1, name: 'new' }, null),
    noWarn,
  );
  assertEq(partialIds, [1, 2, 3], 'default identity ⇒ level 2 off');
});

test('matcher: level 2 change detection compares carriers, never coerces', () => {
  const info = INFOS().get('public.posts')!;
  const rel = relation('posts', POST_COLUMNS, POST_COLUMNS);
  const registered = regs([1, {
    count: 'all',
    place: 'all',
    columns: new Set(['views']),
    eq: null,
  }]);
  // '5' vs 5 would share an equality key, but a change test must not merge
  // carriers: both images come out of one parser, so differing kinds are
  // doubt (backlog B100).
  assertEq(
    matchChange(
      registered,
      info,
      change('update', rel, { id: 1, views: 5 }, { id: 1, views: '5' }),
      noWarn,
    ),
    [1],
    'differing carriers keep their readers',
  );
  // A wire column the artifact doesn't know counts as changed (doubt) even
  // when the two images carry the same value.
  const drifted = relation(
    'posts',
    [...POST_COLUMNS, 'mystery'],
    [...POST_COLUMNS, 'mystery'],
  );
  assertEq(
    matchChange(
      regs([1, {
        count: 'all',
        place: 'all',
        columns: new Set(['mystery']),
        eq: null,
      }]),
      info,
      change('update', drifted, { id: 1, mystery: 'a' }, {
        id: 1,
        mystery: 'a',
      }),
      noWarn,
    ),
    [1],
    'unmapped column keeps its readers',
  );
  // An absent old value (TOAST) counts as changed.
  assertEq(
    matchChange(
      registered,
      info,
      change('update', rel, { id: 1, views: 5 }, { id: 1 }),
      noWarn,
    ),
    [1],
    'invisible old value keeps its readers',
  );
});

test('matcher: level 2 proves a column unchanged only when its carrier loses nothing (B100)', () => {
  // One FULL table with a column per carrier kind. `unchanged(name, a, b)`
  // is whether an update from `a` to `b` in that column drops the column's
  // only reader — i.e. level 2 proved the two images the same value.
  const col = (column: string, pgType: string, decode: string) =>
    ({
      column,
      pgType,
      decode,
      nullable: true,
      auto: false,
      generated: false,
    }) as ColumnMeta;
  const metas = [
    col('id', 'integer', 'number'),
    col('amount', 'numeric', 'decimal'),
    col('big', 'bigint', 'bigint'),
    col('count', 'integer', 'number'),
    col('period', 'tstzrange', 'range:tstz'),
    col('place', 'geometry(Point,4326)', 'geometry'),
    col('embedding', 'vector(3)', 'vector'),
    col('span', 'interval', 'interval'),
    col('blob', 'bytea', 'bytes'),
    col('doc', 'jsonb', 'json'),
    col('raw_doc', 'json', 'json'),
    col('labels', 'text[]', 'scalarList:string'),
    col('sizes', 'integer[]', 'scalarList:number'),
    col('docs', 'jsonb[]', 'scalarList:json'),
    col('at', 'timestamp with time zone', 'date'),
    col('other', 'mystery', 'opaque'),
  ];
  const info: TableInfo = {
    byDbColumn: new Map(metas.map((meta) => [meta.column, meta])),
    metaFull: true,
    warned: false,
    publishable: true,
  };
  const names = metas.map((meta) => meta.column);
  const rel = relation('things', names, names);
  const unchanged = (name: string, before: unknown, after: unknown) =>
    matchChange(
      regs([1, {
        count: 'all',
        place: 'all',
        columns: new Set([name]),
        eq: null,
      }]),
      info,
      change('update', rel, { id: 1, [name]: after }, {
        id: 1,
        [name]: before,
      }),
      noWarn,
    ).length === 0;
  const bytes = (...values: number[]) => new Uint8Array(values);

  // Unparsed text is the column's output form: equal text, one value.
  for (
    const [name, text] of [
      ['amount', '1.50'],
      ['big', '9007199254740993'],
      ['period', '["2026-01-01 00:00:00+00","2026-02-01 00:00:00+00")'],
      ['place', '0101000020E6100000000000000000F03F0000000000000040'],
      ['embedding', '[1,2,3]'],
      ['span', '1 day'],
      ['other', 'x'],
      ['raw_doc', '{"a": 1}'],
    ]
  ) {
    assertEq(unchanged(name, text, text), true, `${name}: same text`);
  }
  // A numeric through Number would merge these; its text keeps them apart.
  assertEq(
    unchanged('amount', '1.00000000000000001', '1'),
    false,
    'numeric: distinct text',
  );
  assertEq(unchanged('amount', '1.0', '1'), false, 'numeric: scale differs');
  assertEq(unchanged('big', 2n ** 60n, 2n ** 60n), true, 'bigint carrier');
  assertEq(unchanged('big', 2n ** 60n, 1n), false, 'bigint differs');
  assertEq(unchanged('count', 3, 3), true, 'integer: same number');
  assertEq(unchanged('count', 3, 4), false, 'integer: differs');
  assertEq(unchanged('count', NaN, NaN), false, 'NaN is doubt');
  // A number outside the number families came out of a JSON parse.
  assertEq(unchanged('doc', 1, 1), false, 'jsonb scalar number is doubt');
  assertEq(unchanged('other', 1, 1), false, 'opaque number is doubt');

  assertEq(unchanged('blob', bytes(1, 2), bytes(1, 2)), true, 'same bytes');
  assertEq(unchanged('blob', bytes(1, 2), bytes(1, 3)), false, 'byte differs');
  assertEq(unchanged('blob', bytes(1, 2), bytes(1)), false, 'length differs');
  assertEq(unchanged('blob', bytes(1), 'x'), false, 'bytes vs text');

  const doc = () => ({ a: 'x', b: [true, null, { c: 'y' }] });
  assertEq(unchanged('doc', doc(), doc()), true, 'jsonb: same structure');
  assertEq(
    unchanged('doc', doc(), { b: doc().b, a: 'x' }),
    false,
    'jsonb: key order is part of the image',
  );
  assertEq(unchanged('doc', { a: 'x' }, { a: 'y' }), false, 'jsonb: differs');
  assertEq(unchanged('doc', { a: 1 }, { a: 1 }), false, 'jsonb: numbers doubt');
  assertEq(
    unchanged('doc', { a: 'x' }, { a: 'x', b: 'y' }),
    false,
    'extra key',
  );
  assertEq(unchanged('doc', { a: 'x' }, { b: 'x' }), false, 'renamed key');
  assertEq(unchanged('doc', ['x'], ['x']), true, 'jsonb: same array');
  assertEq(unchanged('doc', ['x'], ['x', 'y']), false, 'jsonb: array length');
  assertEq(unchanged('doc', ['x'], { 0: 'x' }), false, 'array vs object');
  assertEq(unchanged('doc', { 0: 'x' }, ['x']), false, 'object vs array');
  assertEq(unchanged('doc', { a: 'x' }, { a: null }), false, 'null member');
  assertEq(unchanged('doc', { a: {} }, { a: 'x' }), false, 'object vs text');
  assertEq(unchanged('doc', { a: {} }, { a: null }), false, 'object vs null');
  assertEq(unchanged('raw_doc', { a: 'x' }, { a: 'x' }), false, 'parsed json');

  assertEq(unchanged('labels', ['a', null], ['a', null]), true, 'same list');
  assertEq(unchanged('labels', ['a', null], ['a', 'b']), false, 'null slot');
  assertEq(unchanged('labels', ['a'], ['a', 'b']), false, 'list length');
  assertEq(unchanged('labels', ['a'], [null]), false, 'value vs null slot');
  assertEq(unchanged('labels', ['a'], '{a}'), false, 'list vs text');
  assertEq(unchanged('sizes', [1, 2], [1, 2]), true, 'integer list');
  assertEq(unchanged('sizes', [1, 2], [1, 3]), false, 'integer list differs');
  assertEq(unchanged('docs', [{ a: 'x' }], [{ a: 'x' }]), true, 'jsonb list');
  assertEq(unchanged('docs', [{ a: 1 }], [{ a: 1 }]), false, 'jsonb[] number');
  assertEq(unchanged('other', ['a'], ['a']), false, 'opaque array is doubt');
  assertEq(unchanged('other', { a: 'x' }, { a: 'x' }), false, 'opaque object');

  // A parsed Date keeps milliseconds only: without wire text (a caller's
  // instance, self-write images) a microsecond move stays hidden — B101.
  const at = '2026-09-26T10:00:00.123Z';
  assertEq(unchanged('at', new Date(at), new Date(at)), true, 'same instant');
  assertEq(
    unchanged('at', new Date(at), new Date('2026-09-26T10:00:00.124Z')),
    false,
    'instant differs',
  );
  assertEq(unchanged('at', new Date(at), at), false, 'Date vs text');
});

test('matcher: level 2 compares the wire text a transport kept (B101)', () => {
  // The direct stream (`parseChange` over `subscribe_raw` rows) and the
  // relay's `tx` frames (`decodeTx`) both parse wire text themselves and keep
  // an update's two texts beside its images: level 2 compares those, so a
  // timestamp a microsecond apart is changed though its Dates are equal.
  const col = (column: string, pgType: string, decode: string) =>
    ({
      column,
      pgType,
      decode,
      nullable: true,
      auto: false,
      generated: false,
    }) as ColumnMeta;
  const metas = [
    col('id', 'integer', 'number'),
    col('at', 'timestamp with time zone', 'date'),
    col('doc', 'jsonb', 'json'),
    col('note', 'text', 'string'),
  ];
  const info: TableInfo = {
    byDbColumn: new Map(metas.map((meta) => [meta.column, meta])),
    metaFull: true,
    warned: false,
    publishable: true,
  };
  const types: Record<string, number> = { id: 23, at: 1184, doc: 3802 };
  const columns = metas.map((meta) => ({
    key: 1,
    name: meta.column,
    type: types[meta.column] ?? 25,
    atttypmod: -1,
  }));
  const rel = { schema: 'public', table: 'things', columns, keys: columns };
  const parsers: Record<number, Parser> = {
    23: (text) => Number(text),
    1184: (text) => new Date(text),
    3802: (text) => JSON.parse(text),
  };
  const reader = (name: string) =>
    regs([1, {
      count: 'all',
      place: 'all',
      columns: new Set([name]),
      eq: null,
    }]);
  const direct = (name: string, before: unknown, after: unknown) => {
    const parsed = parseChange({
      command: 'update',
      row: { id: '1', [name]: after },
      old: { id: '1', [name]: before },
      relation: rel,
      xid: 1,
    } as TransactionChange, parsers) as WireRowChange;
    return matchChange(reader(name), info, parsed, noWarn).length === 0;
  };
  const relayed = (name: string, before: unknown, after: unknown) => {
    const index = columns.findIndex((column) => column.name === name);
    const image = (value: unknown) =>
      columns.map((_, at) => at === 0 ? '1' : at === index ? value : null);
    const [parsed] = decodeTx({
      t: 'tx',
      xid: 1,
      lsn: '0/1',
      date: 0,
      relations: {
        '1': {
          schema: 'public',
          table: 'things',
          keys: columns.map((column) => column.name),
          columns: columns.map(({ name, type, atttypmod }) => ({
            name,
            type,
            atttypmod,
          })),
        },
      },
      changes: [{
        c: 'u',
        r: '1',
        xid: 1,
        row: image(after) as string[],
        old: image(before) as string[],
        ...(after === undefined ? { unchanged: [index] } : {}),
      }],
    } as TxFrame, parsers) as WireRowChange[];
    return matchChange(reader(name), info, parsed, noWarn).length === 0;
  };

  for (
    const [path, unchanged] of [['direct', direct], ['relay', relayed]] as const
  ) {
    const at = '2026-09-26 10:00:00.123456+00';
    const later = '2026-09-26 10:00:00.123457+00';
    assertEq(unchanged('at', at, at), true, `${path}: same text`);
    assertEq(unchanged('at', at, later), false, `${path}: a microsecond apart`);
    // jsonb keeps a number's scale; the parse would merge 1.0 and 1.
    assertEq(
      unchanged('doc', '{"a": 1.0}', '{"a": 1.0}'),
      true,
      `${path}: jsonb`,
    );
    assertEq(
      unchanged('doc', '{"a": 1.0}', '{"a": 1}'),
      false,
      `${path}: scale`,
    );
    assertEq(unchanged('note', null, null), true, `${path}: null to null`);
    assertEq(unchanged('note', null, 'x'), false, `${path}: null to text`);
    assertEq(unchanged('note', 'x', undefined), false, `${path}: TOASTed`);
  }
  // Nothing kept (a caller's instance parses in the fork; self-write rows):
  // the parsed carriers decide, and a Date still merges the microsecond.
  const both = new Date('2026-09-26T10:00:00.123Z');
  assertEq(
    matchChange(
      reader('at'),
      info,
      change('update', rel, { id: 1, at: both }, { id: 1, at: new Date(both) }),
      noWarn,
    ).length,
    0,
    'parsed carriers: millisecond compare',
  );
});

test('matcher: level 2 never applies without a complete old image', () => {
  const info = INFOS().get('public.users')!; // default identity, not FULL
  const rel = relation('users', USER_COLUMNS, ['id']);
  const registered = regs([1, {
    count: 'all',
    place: 'all',
    columns: new Set(['name']),
    eq: null,
  }]);
  assertEq(
    matchChange(
      registered,
      info,
      change('update', rel, { id: 1, name: 'same' }, null),
      noWarn,
    ),
    [1],
    'non-FULL identity cannot prove the read-set untouched',
  );
});

test('matcher: level 3 with several conjuncts requires all to hold', () => {
  const info = INFOS().get('public.users')!;
  const rel = relation('users', USER_COLUMNS, ['id']);
  const registered = regs([1, {
    count: 'all',
    place: 'all',
    columns: 'all',
    eq: [
      { column: 'age', keys: new Set(['n:30']) },
      { column: 'active', keys: new Set(['b:true']) },
    ],
  }]);
  assertEq(
    matchChange(
      registered,
      info,
      change('insert', rel, { id: 1, age: 30, active: false }),
      noWarn,
    ),
    [],
    'one failing conjunct disproves the row',
  );
  assertEq(
    matchChange(
      registered,
      info,
      change('insert', rel, { id: 1, age: 30, active: true }),
      noWarn,
    ),
    [1],
    'all conjuncts hold',
  );
});

test('matcher: buildTableInfos indexes by DB column name and records FULL', () => {
  const infos = INFOS();
  const users = infos.get('public.users')!;
  const posts = infos.get('public.posts')!;
  assertEq(users.metaFull, false, 'users identity');
  assertEq(posts.metaFull, true, 'posts identity');
  assertEq(
    users.byDbColumn.get('created_at')?.decode,
    'date',
    'indexed by DB spelling, not prop name',
  );
  assertEq(users.byDbColumn.has('createdAt'), false, 'prop name absent');
});

// ---------------------- count neutrality (specs/pagination.md) -------------

/** The ids matchChange reports as count-neutral for one change. */
function neutralIds(
  registered: ReadonlyMap<number, TableReg>,
  wire: WireRowChange,
): number[] {
  const neutral = new Set<number>();
  const ids = matchChange(
    registered,
    INFOS().get(`public.${wire.relation.table}`),
    wire,
    noWarn,
    neutral,
  );
  return ids.filter((id) => neutral.has(id)).sort();
}

test('matcher: an update touching no count column is count-neutral', () => {
  const rel = relation('posts', POST_COLUMNS, POST_COLUMNS); // FULL
  const registered = regs(
    // Filters on `published`, projects `views`: a views bump moves no count.
    [1, {
      count: new Set(['published']),
      place: new Set(['published']),
      columns: 'all',
      eq: null,
    }],
    // Filters on `views` (say `views: { gt: 10 }`): it may.
    [2, {
      count: new Set(['views']),
      place: new Set(['views']),
      columns: 'all',
      eq: null,
    }],
    // Unknowable read set in a where clause (CustomSql): never provable.
    [3, { count: 'all', place: 'all', columns: 'all', eq: null }],
    // Included from another root: no change here moves that root's count.
    [4, { count: null, place: null, columns: 'all', eq: null }],
  );
  const bump = change(
    'update',
    rel,
    { id: 1, views: 6, published: true },
    { id: 1, views: 5, published: true },
  );
  assertEq(neutralIds(registered, bump), [1, 4], 'views bump');
  const flip = change(
    'update',
    rel,
    { id: 1, views: 5, published: false },
    { id: 1, views: 5, published: true },
  );
  assertEq(neutralIds(registered, flip), [2, 4], 'published flip');
});

test('matcher: inserts, deletes and incomplete identities are never neutral on a counted table', () => {
  const full = relation('posts', POST_COLUMNS, POST_COLUMNS);
  const counted = regs([1, {
    count: new Set(['published']),
    place: new Set(['published']),
    columns: 'all',
    eq: null,
  }]);
  const included = regs([2, {
    count: null,
    place: null,
    columns: 'all',
    eq: null,
  }]);
  const insert = change('insert', full, { id: 9, views: 0, published: true });
  assertEq(neutralIds(counted, insert), [], 'insert may move the count');
  assertEq(neutralIds(included, insert), [2], 'an include table never does');
  const remove = change('delete', full, { id: 9, views: 0, published: true });
  assertEq(neutralIds(counted, remove), [], 'delete may move the count');
  // users: replica identity default — the old image is key-only, so which
  // columns changed is unknowable.
  const partial = relation('users', USER_COLUMNS, ['id']);
  const users = regs([1, {
    count: new Set(['email']),
    place: new Set(['email']),
    columns: 'all',
    eq: null,
  }]);
  const update = change('update', partial, { id: 1, name: 'b' }, null);
  assertEq(neutralIds(users, update), [], 'incomplete identity is doubt');
});

test('matcher: level 1 proves nothing about counts', () => {
  const neutral = new Set<number>();
  matchChange(
    regs([1, { count: null, place: null, columns: 'all', eq: null }]),
    undefined,
    change('update', relation('unknown', ['x'], ['x']), { x: 1 }, { x: 2 }),
    noWarn,
    neutral,
  );
  assertEq([...neutral], [], 'no metadata ⇒ not provable');
});

// ---------------------- keyed refresh (specs/subscriptions.md) -------------

/** The rows matchChange reports as re-readable, keyed by registration id. */
function keyedIds(
  registered: ReadonlyMap<number, TableReg>,
  change: WireRowChange,
  info = INFOS().get('public.posts')!,
): [number, string][] {
  const keyed = new Map<number, string>();
  matchChange(registered, info, change, noWarn, undefined, keyed);
  return [...keyed].sort((a, b) => a[0] - b[0]);
}

const POST_REL_FULL = () => relation('posts', POST_COLUMNS, POST_COLUMNS);

/** A registration that can splice: root table, keyed by `id`, placing on
 * `published` alone. */
function keyable(place: string[] | 'all' | null): TableReg {
  return {
    columns: 'all',
    eq: null,
    count: 'all',
    place: place === null || place === 'all' ? place : new Set(place),
    rootPk: ['id'],
  };
}

test('matcher: an update outside the placing columns names its row', () => {
  const rel = POST_REL_FULL();
  const change: WireRowChange = {
    command: 'update',
    row: { id: 7, author_id: 1, title: 'new', views: 2, published: true },
    old: { id: 7, author_id: 1, title: 'old', views: 2, published: true },
    relation: rel,
    xid: 1,
  };
  assertEq(
    keyedIds(regs([1, keyable(['published'])]), change),
    [[1, 'n:7']],
    'title is not a placing column',
  );
  // The same change against a registration that places on `title`.
  assertEq(
    keyedIds(regs([1, keyable(['title'])]), change),
    [],
    'a placing column moves the row',
  );
  // An unknowable placing set is doubt, and so is a table that places nothing
  // (it is not the root, so it carries no key either).
  assertEq(keyedIds(regs([1, keyable('all')]), change), [], 'place: all');
  assertEq(keyedIds(regs([1, keyable(null)]), change), [], 'place: null');
});

test('matcher: only an update with both images names a row', () => {
  const rel = POST_REL_FULL();
  const row = { id: 7, author_id: 1, title: 'x', views: 2, published: true };
  const reg = regs([1, keyable(['published'])]);
  assertEq(
    keyedIds(reg, { command: 'insert', row, old: null, relation: rel, xid: 1 }),
    [],
    'an insert moves the row set',
  );
  assertEq(
    keyedIds(reg, { command: 'delete', row, old: null, relation: rel, xid: 1 }),
    [],
    'a delete moves the row set',
  );
  // A default-identity table (users): no old image, nothing verifiable.
  assertEq(
    keyedIds(
      reg,
      {
        command: 'update',
        row: { id: 7, name: 'x', age: 30 },
        old: null,
        relation: relation('users', USER_COLUMNS, ['id']),
        xid: 1,
      },
      INFOS().get('public.users')!,
    ),
    [],
    'an incomplete old image is doubt',
  );
  // A registration with no rootPk is not the query's root table.
  assertEq(
    keyedIds(
      regs([1, { columns: 'all', eq: null, count: 'all', place: new Set() }]),
      {
        command: 'update',
        row,
        old: { ...row, title: 'y' },
        relation: rel,
        xid: 1,
      },
    ),
    [],
    'an include table names no root row',
  );
});

test('rowKey: one string per identity, undefined when a value has none', () => {
  const info = INFOS().get('public.posts')!;
  const metaOf = (column: string) => info.byDbColumn.get(column);
  assertEq(
    rowKey((column) => ({ id: 7, author_id: 3 })[column], metaOf, [
      'id',
      'author_id',
    ]),
    'n:7\u0000n:3',
    'a compound key joins in order',
  );
  assertEq(
    rowKey(() => ({}), metaOf, ['title']),
    undefined,
    'an object has no canonical string form',
  );
});

test('rowIdentity: exact per family, doubt where a carrier lost bits (B405)', () => {
  const col = (decode: string, pgType: string, extra: Rec = {}) =>
    ({ column: 'k', decode, pgType, nullable: false, ...extra }) as never;
  const numeric = col('decimal', 'numeric');
  const int8 = col('bigint', 'bigint');
  const zoned = col('date', 'timestamp with time zone');
  const naive = col('date', 'timestamp without time zone');
  const day = col('date', 'date');
  const id = (column: ColumnMeta, value: unknown, exact = true) =>
    rowIdentity(column, value, exact);
  // numeric: its text, scale and all; a number came out of a JSON parse.
  assertEq(id(numeric, '9007199254740993'), 'x:9007199254740993', 'text');
  assert(
    id(numeric, '9007199254740993') !== id(numeric, '9007199254740992'),
    'past 2^53, apart',
  );
  assertEq(id(numeric, 9007199254740992), undefined, 'a number doubts');
  // int8: a bigint or a string; a number only while it is exact.
  assertEq(id(int8, 9007199254740993n), 'n:9007199254740993', 'a bigint');
  assertEq(id(int8, '9007199254740993'), 'n:9007199254740993', 'a string');
  assertEq(id(int8, 42), 'n:42', 'a safe integer');
  assertEq(id(int8, 2 ** 60), undefined, 'an unsafe number doubts');
  // Timestamps: the text, through cosmo's parser, keeps microseconds.
  const a = id(zoned, '2024-01-01 00:00:00.000100+00');
  const b = id(zoned, '2024-01-01 00:00:00.000200+00');
  assert(a !== undefined && b !== undefined && a !== b, `µs apart: ${a} ${b}`);
  assertEq(
    id(zoned, '2024-01-01T02:00:00.0001+02:00'),
    a,
    'one instant, two spellings',
  );
  assert(
    id(naive, '2024-01-01 00:00:00.000100') !==
      id(naive, '2024-01-01 00:00:00.000200'),
    'naive, µs apart',
  );
  const decoded = new Date(Date.UTC(2024, 0, 1));
  assertEq(id(zoned, decoded), 'date:1704067200000', 'a Date cosmo decoded');
  assertEq(id(zoned, decoded, false), undefined, 'a wire Date doubts');
  assertEq(id(zoned, 'not a time'), undefined, 'unparseable text doubts');
  assertEq(id(zoned, new Date(NaN)), undefined, 'an Invalid Date doubts');
  // A date: its day, whichever carrier.
  assertEq(id(day, '2024-01-02'), 'd:2024-01-02', 'a day as text');
  assertEq(
    id(day, new Date(Date.UTC(2024, 0, 2)), false),
    undefined,
    'a wire Date doubts on a date too',
  );
  assertEq(id(day, new Date(Date.UTC(2024, 0, 2))), 'd:2024-01-02', 'Date');
  // Everything else is normalizeEq's key, exact there.
  assertEq(id(col('number', 'integer'), 7), 'n:7', 'int4');
  assertEq(id(col('string', 'text'), 'a'), 's:a', 'text');
  assertEq(id(col('boolean', 'boolean'), true), 'b:true', 'bool');
  assertEq(id(numeric, null), '\0null', 'null');
  assertEq(
    id(col('decimal', 'numeric', { codec: 'money' }), '1'),
    undefined,
    'a codec column has none',
  );
});
