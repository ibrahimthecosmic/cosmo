// The live-query hot path: the predicate trie in front of the matcher
// (src/client/trie.ts, matcher.ts).
//
// Claims measured:
//   - `specs/subscription-index.md` — "the trie is a pre-filter that must
//     never under-invalidate". Correctness is pinned by the randomized
//     parity check in `tests/unit/trie_test.ts`; what it buys is the
//     "route" group here: routed-then-matched against matched-on-all, at
//     three population sizes.
//   - `specs/subscription-membership.md` "Trie maintenance" — a membership
//     resync on a hot table is a branch edit, not a rebuild. The "maintain"
//     group is a `set` that keeps the discriminant order beside one that
//     changes it.
//
// Every registration below is `where: { authorId: k }` over `public.posts`:
// the shape a per-tenant or per-author live query produces, and the one the
// trie is built to discriminate.
import type { RelationInfo } from 'postgres';
import { rng, SCHEMA } from './util.ts';
import {
  buildTableInfos,
  matchChange,
  type TableInfo,
  type TableReg,
  type WireRowChange,
} from '../src/client/matcher.ts';
import { TableTrie } from '../src/client/trie.ts';
import type { ColumnMeta } from '../src/types/metadata.ts';

type Rec = Record<string, unknown>;

const INFOS = buildTableInfos(SCHEMA);
const POSTS: TableInfo = INFOS.get('public.posts')!;
const noWarn = () => {};

const POST_COLUMNS = [
  'id',
  'author_id',
  'title',
  'views',
  'published',
  'deleted_at',
];

/** The fixture records REPLICA IDENTITY FULL for posts, so `keys` is every
 * column — the identity level a level-2 match needs. */
function relation(): RelationInfo {
  const wrap = (name: string) => ({ name, type: 0, atttypmod: -1 });
  return {
    schema: 'public',
    table: 'posts',
    columns: POST_COLUMNS.map(wrap),
    keys: POST_COLUMNS.map(wrap),
  } as RelationInfo;
}

const POSTS_REL = relation();

function row(id: number, author: number, views: number): Rec {
  return {
    id: String(id),
    author_id: String(author),
    title: `post ${id}`,
    views: String(views),
    published: 't',
    deleted_at: null,
  };
}

function change(
  command: WireRowChange['command'],
  after: Rec | null,
  before: Rec | null = null,
): WireRowChange {
  return {
    command,
    row: after,
    old: before,
    relation: POSTS_REL,
    xid: 1,
  };
}

/** `findMany({ where: { authorId } })` over posts, as a registration. */
function reg(author: number): TableReg {
  return {
    columns: 'all',
    count: new Set(['author_id', 'published', 'deleted_at']),
    place: new Set(['author_id', 'published', 'deleted_at', 'views']),
    eq: [{ column: 'author_id', keys: new Set([`n:${author}`]) }],
    rootPk: ['id'],
  };
}

/** `authors` distinct author ids over `size` registrations — selectivity is
 * `size / authors`, which is what routing has to beat. */
function population(size: number, authors: number): TableTrie {
  const trie = new TableTrie();
  for (let id = 0; id < size; id++) trie.set(id, reg(id % authors));
  return trie;
}

const SIZES = [100, 1_000, 10_000];
const AUTHORS = 50;

for (const size of SIZES) {
  const trie = population(size, AUTHORS);
  // An update that moves `views` on one author's post: the shape a
  // counter bump produces, and the one where routing pays — it touches
  // `size / AUTHORS` registrations out of `size`.
  const before = row(1, 7, 100);
  const after = row(1, 7, 101);
  const wire = change('update', after, before);

  Deno.bench({
    name: `${size} regs: match all`,
    group: `route ${size}`,
    baseline: true,
  }, () => {
    matchChange(trie.regs, POSTS, wire, noWarn);
  });

  Deno.bench(
    { name: `${size} regs: route + match`, group: `route ${size}` },
    () => {
      matchChange(trie.route(POSTS, wire), POSTS, wire, noWarn);
    },
  );
}

// ---------------------- matchChange, by change kind ----------------------
//
// What the exact recheck costs once routing has narrowed the candidates.
// An insert reads one image; an update under a full old image compares two
// and can prove itself count-neutral; a delete reads the old image alone.

const small = population(200, AUTHORS);
const kinds: [string, WireRowChange][] = [
  ['insert', change('insert', row(1, 7, 100))],
  ['update', change('update', row(1, 7, 101), row(1, 7, 100))],
  ['update (author moves)', change('update', row(1, 8, 100), row(1, 7, 100))],
  ['delete', change('delete', row(1, 7, 100))],
];

for (const [name, wire] of kinds) {
  const routed = small.route(POSTS, wire);
  Deno.bench({
    name,
    group: 'match',
    baseline: name === 'insert',
  }, () => {
    matchChange(routed, POSTS, wire, noWarn, new Set(), new Map());
  });
}

// ---------------------- level 2 over structured columns ----------------------
//
// Backlog B100: level 2 compares every column's two images under a full old
// image, so its per-change cost grows with the columns a table carries and
// with how deep their carriers are. A counter bump on a table that also
// carries a range, a geometry, a text list and a jsonb document, against
// the same bump on posts' six scalar columns. The structured images are
// equal, so every comparison runs to the end — the worst case.

const col = (column: string, pgType: string, decode: string) =>
  ({
    column,
    pgType,
    decode,
    nullable: true,
    auto: false,
    generated: false,
  }) as ColumnMeta;
const BOOKING_METAS = [
  col('id', 'bigint', 'bigint'),
  col('seat', 'integer', 'number'),
  col('period', 'tstzrange', 'range:tstz'),
  col('place', 'geometry(Point,4326)', 'geometry'),
  col('labels', 'text[]', 'scalarList:string'),
  col('doc', 'jsonb', 'json'),
];
const BOOKINGS: TableInfo = {
  byDbColumn: new Map(BOOKING_METAS.map((meta) => [meta.column, meta])),
  metaFull: true,
  warned: false,
  publishable: true,
};
const BOOKING_NAMES = BOOKING_METAS.map((meta) => meta.column);
const bookingRow = (seat: number): Rec => ({
  id: '1',
  seat,
  period: '["2026-01-01 00:00:00+00","2026-02-01 00:00:00+00")',
  place: '0101000020E6100000000000000000F03F0000000000000040',
  labels: ['window', 'aisle', 'front'],
  doc: {
    guest: { name: 'Ada', tier: 'gold' },
    notes: ['late arrival', 'vegetarian'],
    flags: { vip: true, paid: false },
  },
});
const bookingChange: WireRowChange = {
  command: 'update',
  row: bookingRow(2),
  old: bookingRow(1),
  relation: {
    schema: 'public',
    table: 'bookings',
    columns: BOOKING_NAMES.map((name) => ({ name, type: 0, atttypmod: -1 })),
    keys: BOOKING_NAMES.map((name) => ({ name, type: 0, atttypmod: -1 })),
  } as RelationInfo,
  xid: 1,
};
// One reader of the unchanged range column: level 2 drops it.
const periodReader = new Map<number, TableReg>([[1, {
  columns: new Set(['period']),
  count: new Set(['period']),
  place: new Set(['period']),
  eq: null,
}]]);
const postsReader = new Map<number, TableReg>([[1, {
  columns: new Set(['title']),
  count: new Set(['title']),
  place: new Set(['title']),
  eq: null,
}]]);
const postsBump = change('update', row(1, 7, 101), row(1, 7, 100));

Deno.bench({
  name: 'posts: six scalar columns',
  group: 'level 2',
  baseline: true,
}, () => {
  matchChange(postsReader, POSTS, postsBump, noWarn, new Set(), new Map());
});
Deno.bench({ name: 'bookings: structured columns', group: 'level 2' }, () => {
  matchChange(
    periodReader,
    BOOKINGS,
    bookingChange,
    noWarn,
    new Set(),
    new Map(),
  );
});

// ---------------------- trie maintenance ----------------------
//
// A resync replaces one registration's key set. When the discriminant order
// survives it, `set` edits the branch; when the order moves, the trie
// rebuilds — the two costs the spec distinguishes.

const hot = population(1_000, AUTHORS);
const next = rng();

Deno.bench({
  name: 'set: same discriminant',
  group: 'maintain',
  baseline: true,
}, () => {
  hot.set(500, reg(Math.floor(next() * AUTHORS)));
});

Deno.bench({ name: 'set: new column (rebuild)', group: 'maintain' }, () => {
  // A conjunct on a column nothing else constrains: one registration is
  // enough to put `views` in the discriminant order and take it out again.
  hot.set(501, {
    columns: 'all',
    count: 'all',
    place: 'all',
    eq: [{
      column: 'views',
      keys: new Set([`n:${Math.floor(next() * 1000)}`]),
    }],
  });
  hot.set(501, reg(3));
});

Deno.bench({ name: 'delete + set', group: 'maintain' }, () => {
  hot.delete(502);
  hot.set(502, reg(4));
});
