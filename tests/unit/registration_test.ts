// Wire registrations (src/client/registration.ts, specs/relay-matching.md
// "Registrations are self-describing"): what an app sends the relay about
// its footprints, and what the relay makes of it. Pure — no Postgres, no
// sockets.
import { test } from '../runtime.ts';
import { assert, assertEq } from './util.ts';
import type { ColumnMeta } from '../../src/types/metadata.ts';
import type { TableInfo, TableReg } from '../../src/client/matcher.ts';
import {
  decodeRegistration,
  decodeTableReg,
  encodeRegistration,
  encodeTableReg,
  registrationKey,
  type WireTableReg,
} from '../../src/client/registration.ts';

function meta(column: string, decode: string, pgType: string): ColumnMeta {
  return {
    column,
    pgType,
    decode: decode as ColumnMeta['decode'],
    nullable: false,
    auto: false,
    generated: false,
  };
}

function info(full = false): TableInfo {
  return {
    byDbColumn: new Map([
      ['id', meta('id', 'number', 'int4')],
      ['author_id', meta('author_id', 'number', 'int4')],
      ['title', meta('title', 'string', 'text')],
      ['published_at', meta('published_at', 'date', 'timestamptz')],
    ]),
    metaFull: full,
    warned: false,
    publishable: true,
  };
}

test('registration: a marks-mode entry carries everything the relay matches with', () => {
  const reg: TableReg = {
    columns: new Set(['title', 'author_id', 'id']),
    eq: [{ column: 'author_id', keys: new Set(['n:5', 'n:3']) }],
    count: new Set(['author_id']),
    place: new Set(['author_id', 'published_at']),
    rootPk: ['id'],
  };
  const wire = encodeTableReg(reg, info(true), 'marks');
  assertEq(wire.mode, 'marks', 'mode');
  assertEq(wire.full, true, 'the artifact identity travels');
  // Every array is sorted, so two apps computing the same registration
  // produce the same bytes — which is what the relay dedupes on.
  assertEq(wire.columns, ['author_id', 'id', 'title'], 'read set sorted');
  assertEq(wire.count, ['author_id'], 'count region');
  assertEq(wire.place, ['author_id', 'published_at'], 'placement region');
  assertEq(wire.pk, ['id'], 'root pk');
  assertEq(wire.eq, [{ column: 'author_id', keys: ['n:3', 'n:5'] }], 'keys');
  assertEq(
    wire.metas?.map((m) => m.column),
    ['author_id', 'id'],
    'metas for the conjunct and pk columns only — nothing else needs one',
  );

  const decoded = decodeTableReg(wire)!;
  assert(decoded !== null, 'decodes');
  assertEq(decoded.mode, 'marks', 'mode survives');
  assertEq(decoded.full, true, 'full survives');
  assertEq([...decoded.reg.columns as Set<string>].sort(), [
    'author_id',
    'id',
    'title',
  ], 'read set survives');
  assertEq(decoded.reg.rootPk, ['id'], 'pk survives');
  assertEq(decoded.reg.eq?.length, 1, 'one conjunct');
  assertEq([...decoded.reg.eq![0].keys].sort(), ['n:3', 'n:5'], 'keys survive');
  assertEq(
    decoded.metas.get('author_id')?.decode,
    'number',
    'the family the relay canonicalizes wire values with',
  );
});

test('registration: the floor, "all" read sets and a count-neutral table', () => {
  const reg: TableReg = {
    columns: 'all',
    eq: null,
    count: null,
    place: null,
  };
  const wire = encodeTableReg(reg, info(), 'marks');
  assertEq(wire.columns, 'all', 'an unknowable read set stays unknowable');
  assertEq(wire.count, undefined, 'a count-neutral table sends no region');
  assertEq(wire.eq, undefined, 'no conjuncts');
  const decoded = decodeTableReg(wire)!;
  assertEq(decoded.reg.columns, 'all', 'all survives');
  assertEq(decoded.reg.count, null, 'null count survives');
  assertEq(decoded.reg.eq, null, 'no narrowing');
});

test('registration: rows mode says nothing about the table', () => {
  const reg: TableReg = {
    columns: new Set(['id']),
    eq: [{ column: 'author_id', keys: new Set(['n:5']) }],
    count: new Set(['id']),
    place: null,
  };
  const wire = encodeTableReg(reg, info(), 'rows');
  assertEq(wire, { mode: 'rows', columns: 'all' }, 'a rows entry is a request');
  // A table the app has no metadata for is a rows table whatever it asks.
  assertEq(
    encodeTableReg(reg, undefined, 'marks'),
    { mode: 'rows', columns: 'all' },
    'no TableInfo ⇒ the app matches it itself',
  );
});

test('registration: encodeRegistration picks the mode per table', () => {
  const tables = new Map<string, TableReg>([
    ['public.posts', {
      columns: new Set(['id']),
      eq: null,
      count: null,
      place: null,
    }],
    ['public.comments', {
      columns: new Set(['id']),
      eq: null,
      count: null,
      place: null,
    }],
  ]);
  const infos = new Map([['public.posts', info()], [
    'public.comments',
    info(),
  ]]);
  const wire = encodeRegistration(
    tables,
    infos,
    (key) => key === 'public.comments',
  );
  assertEq(wire['public.posts'].mode, 'marks', 'matched table');
  assertEq(wire['public.comments'].mode, 'rows', 'membership table');
  assertEq(
    Object.keys(wire),
    ['public.comments', 'public.posts'],
    'tables in sorted order, so the bytes are canonical',
  );
});

test('registration: malformed entries are rejected, not guessed at', () => {
  const cases: [string, unknown][] = [
    ['not an object', 'nope'],
    ['no mode', { columns: 'all' }],
    ['unknown mode', { mode: 'guess', columns: 'all' }],
    ['no read set', { mode: 'marks' }],
    ['read set not strings', { mode: 'marks', columns: [1, 2] }],
    ['count not a set', { mode: 'marks', columns: 'all', count: 7 }],
    ['place not a set', { mode: 'marks', columns: 'all', place: 7 }],
    ['metas not an array', { mode: 'marks', columns: 'all', metas: 1 }],
    ['meta not an object', { mode: 'marks', columns: 'all', metas: [1] }],
    [
      'meta without a family',
      { mode: 'marks', columns: 'all', metas: [{ column: 'a', pgType: 'x' }] },
    ],
    ['eq not an array', { mode: 'marks', columns: 'all', eq: 3 }],
    ['eq entry not an object', { mode: 'marks', columns: 'all', eq: [1] }],
    [
      'eq keys not strings',
      { mode: 'marks', columns: 'all', eq: [{ column: 'a', keys: [1] }] },
    ],
    [
      'a conjunct with no meta — the relay could not canonicalize it',
      { mode: 'marks', columns: 'all', eq: [{ column: 'a', keys: ['n:1'] }] },
    ],
    ['pk not strings', { mode: 'marks', columns: 'all', pk: [1] }],
    ['pk empty', { mode: 'marks', columns: 'all', pk: [] }],
    [
      'a pk column with no meta',
      { mode: 'marks', columns: 'all', pk: ['id'] },
    ],
  ];
  for (const [why, entry] of cases) {
    assertEq(decodeTableReg(entry), null, why);
  }
  assertEq(
    decodeRegistration('nope'),
    null,
    'a registration must be an object',
  );
  assertEq(
    decodeRegistration({ posts: { mode: 'rows', columns: 'all' } }),
    null,
    'a table name is always schema.table',
  );
  assertEq(
    decodeRegistration({ 'public.posts': { mode: 'bad' } }),
    null,
    'one bad entry rejects the whole registration',
  );
  const ok = decodeRegistration({
    'public.posts': { mode: 'rows', columns: 'all' },
  });
  assertEq(ok?.size, 1, 'a well-formed registration decodes');
});

test('registration: the dedup key is the table plus the canonical entry', () => {
  const a: WireTableReg = { mode: 'marks', columns: ['id'] };
  const b: WireTableReg = { mode: 'marks', columns: ['id'] };
  assertEq(
    registrationKey('public.posts', a),
    registrationKey('public.posts', b),
    'identical registrations hash alike — one trie entry for N apps',
  );
  assert(
    registrationKey('public.posts', a) !==
      registrationKey('public.comments', a),
    'the table is part of the key',
  );
  assert(
    registrationKey('public.posts', a) !==
      registrationKey('public.posts', { mode: 'marks', columns: ['id', 'x'] }),
    'a different read set is a different registration',
  );
});
