// Predicate-trie unit suite (src/client/trie.ts): the trie is a routing
// pre-filter whose one obligation is superset-of-the-matcher — the exact
// recheck stays with matchChange. These tests pin the structure (adaptive
// discriminant order, early membership, wildcard levels, `in` fan-out), the
// per-command routing rules, the bypasses, and — the load-bearing one — a
// randomized parity check that routed-then-matched equals matched-on-all.
import { test } from '../runtime.ts';
import type { RelationInfo } from 'postgres';
import { assert, assertEq, SCHEMA } from './util.ts';
import {
  buildTableInfos,
  matchChange,
  type TableReg,
  type WireRowChange,
} from '../../src/client/matcher.ts';
import { TableTrie } from '../../src/client/trie.ts';

type Rec = Record<string, unknown>;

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

function trieOf(...entries: [number, TableReg][]): TableTrie {
  const trie = new TableTrie();
  for (const [id, reg] of entries) trie.set(id, reg);
  return trie;
}

function reg(eq: [string, string[]][] | null): TableReg {
  return {
    count: 'all',
    place: 'all',
    columns: 'all',
    eq: eq === null
      ? null
      : eq.map(([column, keys]) => ({ column, keys: new Set(keys) })),
  };
}

function routedIds(trie: TableTrie, wire: WireRowChange): number[] {
  return [...trie.route(INFOS().get('public.users'), wire).keys()].sort(
    (a, b) => a - b,
  );
}

function discriminantsOf(trie: TableTrie): string[] {
  return (trie as unknown as { discriminants: string[] }).discriminants;
}

const USERS = relation('users', USER_COLUMNS, ['id']);

test('trie: level-1 registrations always route (root members)', () => {
  const trie = trieOf([1, reg(null)], [2, reg([['age', ['n:30']]])]);
  assertEq(
    routedIds(trie, change('insert', USERS, { id: 1, age: 99 })),
    [1],
    'level-1 survives a non-matching insert; the equality reg is pruned',
  );
});

test('trie: insert routes by the new row; `in` fans out and dedupes', () => {
  const trie = trieOf(
    [1, reg([['age', ['n:30', 'n:31']]])], // in (30, 31)
    [2, reg([['age', ['n:31']]])],
    [3, reg([['age', ['n:40']]])],
  );
  assertEq(
    routedIds(trie, change('insert', USERS, { id: 1, age: 31 })),
    [1, 2],
    'both branches holding 31 route, each id once',
  );
  assertEq(
    routedIds(trie, change('insert', USERS, { id: 1, age: 30 })),
    [1],
    'the other in-branch routes the same registration',
  );
  assertEq(
    routedIds(trie, change('insert', USERS, { id: 1 })),
    [1, 2, 3],
    'an invisible value is doubt: every branch routes',
  );
});

test('trie: adaptive discriminants order by frequency desc, name asc', () => {
  const trie = trieOf(
    [1, reg([['age', ['n:1']]])],
    [2, reg([['age', ['n:2']], ['active', ['b:true']]])],
    [3, reg([['email', ['s:a']]])],
  );
  assertEq(
    discriminantsOf(trie),
    ['age', 'active', 'email'],
    'age twice, then the tie broken by name',
  );
  trie.delete(1);
  trie.delete(2);
  assertEq(
    discriminantsOf(trie),
    ['email'],
    'rebuild drops the departed columns',
  );
  trie.set(4, reg([['active', ['b:false']]]));
  trie.set(5, reg([['active', ['b:true']]]));
  assertEq(
    discriminantsOf(trie),
    ['active', 'email'],
    'new frequency leader reorders on registration change',
  );
});

test('trie: wildcard levels route registrations missing a discriminant', () => {
  // age appears twice (level 0), active once (level 1); reg 3 constrains
  // only active — it descends the level-0 wildcard.
  const trie = trieOf(
    [1, reg([['age', ['n:30']]])],
    [2, reg([['age', ['n:31']]])],
    [3, reg([['active', ['b:true']]])],
  );
  assertEq(
    routedIds(trie, change('insert', USERS, { id: 1, age: 30, active: true })),
    [1, 3],
    'branch age=30 plus the wildcard path',
  );
  assertEq(
    routedIds(trie, change('insert', USERS, { id: 1, age: 99, active: false })),
    [],
    'no branch, and the wildcard path fails its own level',
  );
});

test('trie: early membership — a shallower registration is collected en route', () => {
  const trie = trieOf(
    [1, reg([['age', ['n:30']]])],
    [2, reg([['age', ['n:30']], ['active', ['b:true']]])],
  );
  assertEq(
    routedIds(trie, change('insert', USERS, { id: 1, age: 30, active: false })),
    [1],
    'the deeper registration is pruned at its second level',
  );
  assertEq(
    routedIds(trie, change('insert', USERS, { id: 1, age: 30, active: true })),
    [1, 2],
    'both collected when the full path matches',
  );
});

test('trie: update routes the union of both images', () => {
  const trie = trieOf(
    [1, reg([['id', ['n:1']]])],
    [2, reg([['id', ['n:2']]])],
    [3, reg([['id', ['n:3']]])],
  );
  // id is the replica identity; old present ⇒ an identity column changed.
  assertEq(
    routedIds(trie, change('update', USERS, { id: 2 }, { id: 1 })),
    [1, 2],
    'left branch 1, entered branch 2',
  );
  // old absent ⇒ no identity column changed ⇒ both sides read the new row.
  assertEq(
    routedIds(trie, change('update', USERS, { id: 2 }, null)),
    [2],
    'provably single-branch update',
  );
});

test('trie: update with an invisible old side routes every branch', () => {
  // age is not an identity column: the row may have left any age branch.
  const trie = trieOf(
    [1, reg([['age', ['n:30']]])],
    [2, reg([['age', ['n:31']]])],
  );
  assertEq(
    routedIds(trie, change('update', USERS, { id: 1, age: 30 }, null)),
    [1, 2],
    'doubt on the old side keeps every branch',
  );
});

test('trie: delete routes identity columns precisely, doubts the rest', () => {
  const trie = trieOf(
    [1, reg([['id', ['n:1']]])],
    [2, reg([['id', ['n:2']]])],
    [3, reg([['age', ['n:30']]])],
  );
  assertEq(
    routedIds(trie, change('delete', USERS, { id: 1 })),
    [1, 3],
    'id narrows; the age level is invisible ⇒ doubt',
  );
});

test('trie: bypasses return the full registration map by reference', () => {
  const trie = trieOf([1, reg([['age', ['n:30']]])]);
  const wire = change('insert', USERS, { id: 1, age: 99 });
  assert(
    trie.route(undefined, wire) === trie.regs,
    'no TableInfo bypasses routing',
  );
  const posts = trieOf([1, reg([['id', ['n:1']]])]);
  const driftWire = change(
    'insert',
    relation('posts', POST_COLUMNS, ['id']), // artifact says FULL, stream not
    { id: 999 },
  );
  assert(
    posts.route(INFOS().get('public.posts'), driftWire) === posts.regs,
    'replica-identity drift bypasses routing',
  );
  const full = routedIds(trie, change('insert', USERS, { id: 1, age: 30 }));
  assertEq(full, [1], 'a full-cover route returns every id');
  assert(
    trie.route(
      INFOS().get('public.users'),
      change('insert', USERS, { id: 1, age: 30 }),
    ) ===
      trie.regs,
    'routing everything short-circuits to the map itself',
  );
});

test('trie: duplicate conjuncts intersect; an empty intersection floors to level 1', () => {
  const overlapping = trieOf(
    [1, reg([['age', ['n:30', 'n:31']], ['age', ['n:31', 'n:32']]])],
  );
  assertEq(
    routedIds(overlapping, change('insert', USERS, { id: 1, age: 31 })),
    [1],
    'stored under the intersection key',
  );
  assertEq(
    routedIds(overlapping, change('insert', USERS, { id: 1, age: 30 })),
    [],
    'keys outside the intersection do not route',
  );
  const empty = trieOf(
    [1, reg([['age', ['n:30']], ['age', ['n:31']]])],
  );
  assertEq(
    routedIds(empty, change('insert', USERS, { id: 1, age: 99 })),
    [1],
    'an unsatisfiable conjunction stays at the level-1 floor (doubt-safe)',
  );
});

// ---------------------- randomized parity ----------------------

// Deterministic LCG so failures reproduce.
function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

test('trie: routed-subset-then-matchChange equals matchChange-on-all (randomized)', () => {
  const rand = lcg(20260828);
  const pick = <T>(pool: readonly T[]): T =>
    pool[Math.floor(rand() * pool.length)];
  const COLUMNS = ['id', 'age', 'active', 'email'] as const;
  const VALUES: Record<string, readonly unknown[]> = {
    id: [1, 2, 3, undefined],
    age: [30, 31, null, undefined],
    active: [true, false, undefined],
    email: ['a@x', 'b@x', undefined],
  };
  const KEYS: Record<string, readonly string[]> = {
    id: ['n:1', 'n:2', 'n:3'],
    age: ['n:30', 'n:31', ' null'],
    active: ['b:true', 'b:false'],
    email: ['s:a@x', 's:b@x'],
  };
  const rowOf = (): Rec => {
    const row: Rec = {};
    for (const column of COLUMNS) {
      const value = pick(VALUES[column]);
      if (value !== undefined) row[column] = value;
    }
    return row;
  };
  for (let round = 0; round < 200; round++) {
    const regs = new Map<number, TableReg>();
    const trie = new TableTrie();
    const count = 1 + Math.floor(rand() * 6);
    for (let id = 1; id <= count; id++) {
      let entry: TableReg;
      if (rand() < 0.2) {
        entry = reg(null);
      } else {
        const conjuncts: [string, string[]][] = [];
        const columns = [...COLUMNS].filter(() => rand() < 0.5);
        if (columns.length === 0) columns.push(pick(COLUMNS));
        for (const column of columns) {
          const keys = KEYS[column].filter(() => rand() < 0.5);
          if (keys.length === 0) keys.push(pick(KEYS[column]));
          conjuncts.push([column, keys]);
        }
        entry = reg(conjuncts);
      }
      if (rand() < 0.3) {
        entry = { ...entry, columns: new Set(['name', 'age']) };
      }
      regs.set(id, entry);
      trie.set(id, entry);
    }
    const command = pick(['insert', 'update', 'delete'] as const);
    const keys = pick([['id'], ['id', 'age']]);
    const rel = relation('users', USER_COLUMNS, keys);
    const wire = change(
      command,
      rel,
      rowOf(),
      command === 'update' && rand() < 0.5 ? rowOf() : null,
    );
    const noWarn = (message: string) => {
      throw new Error(`unexpected warning: ${message}`);
    };
    const info = INFOS().get('public.users');
    const routed = matchChange(trie.route(info, wire), info, wire, noWarn)
      .sort((a, b) => a - b);
    const direct = matchChange(regs, info, wire, noWarn)
      .sort((a, b) => a - b);
    assertEq(
      routed,
      direct,
      `round ${round}: ${command} row=${JSON.stringify(wire.row)} old=${
        JSON.stringify(wire.old)
      } keys=${keys}`,
    );
  }
});

// ---------------------- incremental maintenance (M7) ----------------------

test('trie: an empty key set routes nowhere but stays registered', () => {
  const trie = trieOf([1, reg([['age', []]])], [2, reg(null)]);
  assertEq(
    routedIds(trie, change('insert', USERS, { id: 1 })),
    [2],
    'even under doubt the matches-nothing conjunct is not routed',
  );
  assertEq([...trie.regs.keys()], [1, 2], 'regs still carry it (truncate)');
});

test('trie: a same-column resync edits branches without rebuilding', () => {
  const trie = trieOf(
    [1, reg([['age', ['n:1', 'n:2']]])],
    [2, reg([['age', ['n:3']]])],
  );
  const guarded = trie as unknown as { rebuild(): void; root: unknown };
  guarded.rebuild = () => {
    throw new Error('rebuild during a steady-state resync');
  };
  trie.set(1, reg([['age', ['n:2', 'n:9']]]));
  assertEq(
    routedIds(trie, change('insert', USERS, { id: 1, age: 1 })),
    [],
    'the departed key no longer routes (branch pruned)',
  );
  assertEq(
    routedIds(trie, change('insert', USERS, { id: 1, age: 9 })),
    [1],
    'the new key routes',
  );
  trie.delete(2);
  assertEq(
    routedIds(trie, change('insert', USERS, { id: 1, age: 3 })),
    [],
    'delete prunes too',
  );
  // A new column changes the discriminant order ⇒ a rebuild is legitimate.
  guarded.rebuild = Object.getPrototypeOf(trie).rebuild;
  trie.set(3, reg([['active', ['b:true']], ['age', ['n:9']]]));
  assertEq(discriminantsOf(trie), ['age', 'active'], 'reordered on demand');
});

test('trie: incremental set/delete ≡ fresh rebuild (randomized parity)', () => {
  const rand = lcg(20260902);
  const pick = <T>(pool: readonly T[]): T =>
    pool[Math.floor(rand() * pool.length)];
  const COLUMNS = ['id', 'age', 'active', 'email'] as const;
  const KEYS: Record<string, readonly string[]> = {
    id: ['n:1', 'n:2', 'n:3'],
    age: ['n:30', 'n:31', ' null'],
    active: ['b:true', 'b:false'],
    email: ['s:a@x', 's:b@x'],
  };
  const VALUES: Record<string, readonly unknown[]> = {
    id: [1, 2, 3, undefined],
    age: [30, 31, null, undefined],
    active: [true, false, undefined],
    email: ['a@x', 'b@x', undefined],
  };
  const randomReg = (): TableReg => {
    if (rand() < 0.15) return reg(null);
    const conjuncts: [string, string[]][] = [];
    const columns = [...COLUMNS].filter(() => rand() < 0.5);
    if (columns.length === 0) columns.push(pick(COLUMNS));
    for (const column of columns) {
      // Empty key sets included: the matches-nothing conjunct.
      conjuncts.push([column, KEYS[column].filter(() => rand() < 0.5)]);
    }
    return reg(conjuncts);
  };
  const shape = (node: unknown): string =>
    JSON.stringify(
      node,
      (_k, v) =>
        v instanceof Set
          ? [...v].sort()
          : v instanceof Map
          ? [...v.entries()].sort()
          : v,
    );
  for (let round = 0; round < 150; round++) {
    const live = new TableTrie();
    const regs = new Map<number, TableReg>();
    const steps = 1 + Math.floor(rand() * 12);
    for (let step = 0; step < steps; step++) {
      const id = 1 + Math.floor(rand() * 5);
      if (regs.has(id) && rand() < 0.35) {
        regs.delete(id);
        live.delete(id);
      } else {
        const entry = randomReg();
        regs.set(id, entry);
        live.set(id, entry);
      }
    }
    const fresh = new TableTrie();
    for (const [id, entry] of regs) fresh.set(id, entry);
    assertEq(
      discriminantsOf(live),
      discriminantsOf(fresh),
      `round ${round}: discriminant order`,
    );
    assertEq(
      shape((live as unknown as { root: unknown }).root),
      shape((fresh as unknown as { root: unknown }).root),
      `round ${round}: trie structure (pruning parity)`,
    );
    for (let probe = 0; probe < 4; probe++) {
      const row: Rec = {};
      for (const column of COLUMNS) {
        const value = pick(VALUES[column]);
        if (value !== undefined) row[column] = value;
      }
      const wire = change(pick(['insert', 'update'] as const), USERS, row);
      assertEq(
        routedIds(live, wire),
        routedIds(fresh, wire),
        `round ${round}: routing ${JSON.stringify(row)}`,
      );
    }
  }
});
