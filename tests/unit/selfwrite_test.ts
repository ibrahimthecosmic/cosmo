// Self-write image routing (specs/subscription-selfwrite.md "Routing"):
// `imageChanges` turns one statement's per-table images into wire-shaped
// changes — inserts and deletes as they are, post/pre-images paired into
// updates by key (a key change splits into insert + delete), post-images
// without a pre-image as updates whose old side is the empty object — and
// the matcher reads that empty old side as doubt.
import { test } from '../runtime.ts';
import type { RelationInfo } from 'postgres';
import { assertEq, SCHEMA } from './util.ts';
import { imageChanges } from '../../src/client/live.ts';
import type { SelfWriteImages } from '../../src/client/execute.ts';
import {
  buildTableInfos,
  matchChange,
  type TableReg,
} from '../../src/client/matcher.ts';

type Rec = Record<string, unknown>;

const COLUMNS = [
  'id',
  'author_id',
  'title',
  'views',
  'published',
  'deleted_at',
];
const wrap = (name: string) => ({ name, type: 0, atttypmod: -1 });
const RELATION = {
  schema: 'public',
  table: 'posts',
  columns: COLUMNS.map(wrap),
  keys: COLUMNS.map(wrap),
} as unknown as RelationInfo;

function image(
  kind: SelfWriteImages['kind'],
  rows: Rec[] | 'over',
): SelfWriteImages {
  return { schema: 'public', table: 'posts', kind, key: ['id'], rows };
}

test('imageChanges: inserts, deletes, doubt updates pass through', () => {
  const changes = imageChanges([
    image('ins', [{ id: 1, author_id: 5 }]),
    image('del', [{ id: 2, author_id: 6 }]),
    image('upd', [{ id: 3, author_id: 7 }]),
    image('ins', 'over'), // the caller floored the table already
  ], RELATION);
  assertEq(
    changes.map((c) => [c.command, c.row?.id, c.old]),
    [['insert', 1, null], ['delete', 2, null], ['update', 3, {}]],
    'one change per image row; `over` contributes nothing',
  );
  assertEq(changes[0].relation, RELATION, 'the synthesized relation rides');
});

test('imageChanges: post/pre-images pair by key; a key change splits', () => {
  const changes = imageChanges([
    image('new', [{ id: 1, author_id: 9 }, { id: 4, author_id: 1 }]),
    image('old', [{ id: 1, author_id: 5 }, { id: 3, author_id: 8 }]),
  ], RELATION);
  assertEq(
    changes.map((c) => [c.command, c.row?.id, c.old?.author_id ?? null]),
    [['update', 1, 5], ['insert', 4, null], ['delete', 3, null]],
    'paired update, unpaired post-image as insert, orphaned pre-image as delete',
  );
});

test('imageChanges + matchChange: an empty old side is doubt everywhere', () => {
  const info = buildTableInfos(SCHEMA).get('public.posts')!;
  const regs = new Map<number, TableReg>([
    [1, { count: 'all', place: 'all', columns: new Set(['title']), eq: null }],
    [2, {
      count: 'all',
      place: 'all',
      columns: 'all',
      eq: [{ column: 'author_id', keys: new Set(['n:5']) }],
    }],
  ]);
  const noWarn = (message: string) => {
    throw new Error(message);
  };
  const [doubt] = imageChanges(
    [image('upd', [{ id: 1, author_id: 7, title: 't' }])],
    RELATION,
  );
  assertEq(
    matchChange(regs, info, doubt, noWarn),
    [1, 2],
    'unknown old image: level 2 cannot exclude, level 3 keeps the eq reg',
  );
  const [precise] = imageChanges([
    image('new', [{ id: 1, author_id: 7, title: 't' }]),
    image('old', [{ id: 1, author_id: 6, title: 't' }]),
  ], RELATION);
  assertEq(
    matchChange(regs, info, precise, noWarn),
    [],
    'complete images: title unchanged excludes 1, author 6→7 excludes 5',
  );
});
