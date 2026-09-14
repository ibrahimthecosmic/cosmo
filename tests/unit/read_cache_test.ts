// The read cache (src/client/read-cache.ts, specs/read-cache.md): option
// resolution, the key, and the store's own rules — hit, miss, admission,
// eviction, LRU, single flight and clearing. Pure: the live engine is a
// fake host here, and the e2e suite pins the real one against Postgres.
import { test } from '../runtime.ts';
import { assert, assertEq, assertThrowsMessage } from './util.ts';
import { literalKey } from '../../src/client/cache.ts';
import type { TableReg } from '../../src/client/matcher.ts';
import {
  type CacheHost,
  ReadCache,
  type ReadCacheOptions,
  resolveReadCache,
} from '../../src/client/read-cache.ts';

type Rec = Record<string, unknown>;

const TABLES: ReadonlyMap<string, TableReg> = new Map([[
  'public.posts',
  { columns: 'all' as const, eq: null, count: null, place: null },
]]);

/** A stand-in for the live engine: it hands out ids, remembers the evictors
 * so a test can play a mark, and answers `admits` from a flag. */
class FakeHost implements CacheHost {
  next = 1;
  admitting = true;
  readonly evictors = new Map<number, () => void>();
  /** Every evictor ever handed out, deregistered ones included — so a test
   * can play a mark that raced a release. */
  readonly issued = new Map<number, () => void>();
  readonly deregistered: number[] = [];

  registerCache(
    _tables: ReadonlyMap<string, TableReg>,
    evict: () => void,
  ): number {
    const id = this.next++;
    this.evictors.set(id, evict);
    this.issued.set(id, evict);
    return id;
  }

  deregisterCache(id: number): void {
    this.evictors.delete(id);
    this.deregistered.push(id);
  }

  admits(): boolean {
    return this.admitting;
  }

  /** Every live registration hears the mark, as the engine's trie would. */
  mark(): void {
    for (const evict of [...this.evictors.values()]) evict();
  }
}

function store(
  overrides: Partial<ReadCacheOptions> = {},
): { cache: ReadCache; host: FakeHost } {
  const host = new FakeHost();
  const cache = new ReadCache({
    ttl: 1000,
    models: new Map([['post', 1000]]),
    maxEntries: 3,
    ...overrides,
  }, host);
  return { cache, host };
}

/** One read: the rows it returns, and a counter of how often it ran. */
function source(
  rows: Rec[],
): { exec: () => Promise<Rec[]>; runs: () => number } {
  let runs = 0;
  return {
    exec: () => {
      runs++;
      return Promise.resolve(rows);
    },
    runs: () => runs,
  };
}

const tablesOf = () => TABLES;

// ---------------------- options ----------------------

test('read cache: models resolve as a list and as overrides', () => {
  const list = resolveReadCache({ ttl: 500, models: ['post', 'user'] }, [
    'post',
    'user',
  ]);
  assertEq(list.models.get('post'), 500, 'the list takes the shared ttl');
  assertEq(list.models.get('user'), 500, 'both do');
  assertEq(list.maxEntries, 1000, 'maxEntries defaults');

  const overrides = resolveReadCache({
    ttl: 500,
    models: { post: { ttl: 60_000 }, user: true, tag: false, note: {} },
    maxEntries: 4,
  }, ['post', 'user', 'tag', 'note']);
  assertEq(overrides.models.get('post'), 60_000, 'an override wins');
  assertEq(overrides.models.get('user'), 500, '`true` takes the shared ttl');
  assert(!overrides.models.has('tag'), '`false` opts a model out');
  assertEq(overrides.models.get('note'), 500, 'an empty object inherits');
  assertEq(overrides.maxEntries, 4, 'maxEntries is taken');
});

test('read cache: `ttl: 0` disables a model rather than caching forever', () => {
  const resolved = resolveReadCache({
    ttl: 1000,
    models: { post: { ttl: 0 } },
  }, ['post']);
  assert(!resolved.models.has('post'), 'zero means off');
});

test('read cache: malformed options are refused, loudly', () => {
  assertThrowsMessage(
    () => resolveReadCache({ ttl: -1, models: ['post'] }, ['post']),
    'cache.reads.ttl',
    'a negative ttl',
  );
  assertThrowsMessage(
    () => resolveReadCache({ ttl: Number.NaN, models: [] }, []),
    'cache.reads.ttl',
    'a non-finite ttl',
  );
  assertThrowsMessage(
    () =>
      resolveReadCache({ ttl: 1, models: ['post'], maxEntries: 0 }, ['post']),
    'cache.reads.maxEntries',
    'a zero cap',
  );
  assertThrowsMessage(
    () =>
      resolveReadCache({ ttl: 1, models: ['post'], maxEntries: 1.5 }, ['post']),
    'cache.reads.maxEntries',
    'a fractional cap',
  );
  assertThrowsMessage(
    () => resolveReadCache({ ttl: 1, models: ['pots'] }, ['post']),
    'which is not a model',
    'a misspelled model — the worst failure would be silence',
  );
  assertThrowsMessage(
    () => resolveReadCache({ ttl: 1, models: { post: { ttl: -5 } } }, ['post']),
    'cache.reads.models.post.ttl',
    'a negative per-model ttl',
  );
});

// ---------------------- the key ----------------------

test('read cache: the key separates values, and `$sql` has none', () => {
  const a = literalKey('post.findMany@', { where: { id: 1 } });
  const b = literalKey('post.findMany@', { where: { id: 2 } });
  assert(a !== undefined && b !== undefined, 'both canonicalize');
  assert(a !== b, 'two values are two answers, so two keys');
  assertEq(
    literalKey('post.findMany@', { where: { id: 1 } }),
    a,
    'the same query is the same key',
  );
  assert(
    literalKey('post.findMany@en', { where: { id: 1 } }) !== a,
    'the client language is part of it',
  );
  assertEq(
    literalKey('post.findMany@', {
      where: { $sql: () => 'published' },
    }),
    undefined,
    'a fragment builder puts a function in the query: no canonical form',
  );
  assertEq(
    literalKey('post.findMany@', { where: { id: 1 }, signal: null }),
    a,
    'a signal is per-call, never part of the answer',
  );
});

// ---------------------- the store ----------------------

test('read cache: a hit costs no read, a miss costs one', async () => {
  const { cache } = store();
  const rows = [{ id: 1 }];
  const first = source(rows);
  assertEq(await cache.read('k', 1000, tablesOf, first.exec), rows, 'the rows');
  assertEq(first.runs(), 1, 'the miss ran the statement');
  const second = source([{ id: 99 }]);
  assertEq(
    await cache.read('k', 1000, tablesOf, second.exec),
    rows,
    'the hit answers from the store',
  );
  assertEq(second.runs(), 0, 'and never dispatched');
  assertEq(cache.stats.hits, 1, 'counted as a hit');
  assertEq(cache.stats.misses, 1, 'and one miss');
  assertEq(cache.stats.admitted, 1, 'one admission');
  assertEq(cache.stats.entries, 1, 'one entry held');
});

test('read cache: a mark evicts the entry it names', async () => {
  const { cache, host } = store();
  await cache.read('k', 1000, tablesOf, source([{ id: 1 }]).exec);
  host.mark();
  assertEq(cache.stats.evicted, 1, 'the mark killed it');
  assertEq(cache.stats.entries, 0, 'nothing held');
  assertEq(host.deregistered.length, 1, 'and the registration went with it');
  const again = source([{ id: 2 }]);
  assertEq(
    await cache.read('k', 1000, tablesOf, again.exec),
    [{ id: 2 }],
    'the next read goes to the database',
  );
  assertEq(again.runs(), 1, 'which it did');
});

test('read cache: an entry past its ttl is not served', async () => {
  const { cache } = store();
  await cache.read('k', 0, tablesOf, source([{ id: 1 }]).exec);
  const next = source([{ id: 2 }]);
  assertEq(
    await cache.read('k', 0, tablesOf, next.exec),
    [{ id: 2 }],
    'expired, so re-read',
  );
  assertEq(cache.stats.expired, 1, 'counted as an expiry, not an eviction');
  assertEq(next.runs(), 1, 'the statement ran');
});

test('read cache: a mark landing mid-read refuses that read', async () => {
  const { cache, host } = store();
  let release!: (rows: Rec[]) => void;
  const pending = new Promise<Rec[]>((resolve) => {
    release = resolve;
  });
  const read = cache.read('k', 1000, tablesOf, () => pending);
  // The write commits while the statement is in flight: the rows it is
  // about to return cannot be vouched for.
  host.mark();
  release([{ id: 1 }]);
  assertEq(await read, [{ id: 1 }], 'the caller still gets its rows');
  assertEq(cache.stats.refused, 1, 'but nothing was stored');
  assertEq(cache.stats.entries, 0, 'the store is empty');
  assertEq(cache.stats.admitted, 0, 'nothing admitted');
});

test('read cache: nothing is admitted while the stream is not live', async () => {
  const { cache, host } = store();
  host.admitting = false;
  await cache.read('k', 1000, tablesOf, source([{ id: 1 }]).exec);
  assertEq(cache.stats.refused, 1, 'refused');
  assertEq(cache.stats.entries, 0, 'and held');
  assertEq(host.deregistered.length, 1, 'the registration was dropped');
});

test('read cache: identical misses share one statement', async () => {
  const { cache } = store();
  let runs = 0;
  let release!: (rows: Rec[]) => void;
  const pending = new Promise<Rec[]>((resolve) => {
    release = resolve;
  });
  const exec = () => {
    runs++;
    return pending;
  };
  const a = cache.read('k', 1000, tablesOf, exec);
  const b = cache.read('k', 1000, tablesOf, exec);
  release([{ id: 1 }]);
  assertEq(await a, [{ id: 1 }], 'the leader');
  assertEq(await b, [{ id: 1 }], 'and the rider get the same rows');
  assertEq(runs, 1, 'one statement for both');
  assertEq(cache.stats.inflight, 1, 'the rider is counted');
});

test('read cache: a failed statement admits nothing and rejects both', async () => {
  const { cache, host } = store();
  const boom = new Error('nope');
  const a = cache.read('k', 1000, tablesOf, () => Promise.reject(boom));
  const b = cache.read('k', 1000, tablesOf, () => Promise.reject(boom));
  let caught = 0;
  for (const promise of [a, b]) {
    try {
      await promise;
    } catch (error) {
      if (error === boom) caught++;
    }
  }
  assertEq(caught, 2, 'the error reaches the leader and the rider');
  assertEq(cache.stats.entries, 0, 'an error is not an answer');
  assertEq(host.deregistered.length, 1, 'the registration was released');
});

test('read cache: the cap evicts the least recently used', async () => {
  const { cache } = store({ maxEntries: 2 });
  await cache.read('a', 1000, tablesOf, source([{ n: 1 }]).exec);
  await cache.read('b', 1000, tablesOf, source([{ n: 2 }]).exec);
  // Touch `a` so `b` becomes the oldest.
  await cache.read('a', 1000, tablesOf, source([{ n: 0 }]).exec);
  await cache.read('c', 1000, tablesOf, source([{ n: 3 }]).exec);
  assertEq(cache.stats.entries, 2, 'the cap holds');
  // `a` first: re-reading `b` would itself admit an entry and push `a` out.
  const a = source([{ n: 11 }]);
  await cache.read('a', 1000, tablesOf, a.exec);
  assertEq(a.runs(), 0, 'a survived, because it was read most recently');
  const b = source([{ n: 22 }]);
  await cache.read('b', 1000, tablesOf, b.exec);
  assertEq(b.runs(), 1, 'b was the one the cap dropped');
});

test('read cache: clear() empties the store and spoils reads in flight', async () => {
  const { cache, host } = store();
  await cache.read('kept', 1000, tablesOf, source([{ id: 1 }]).exec);
  let release!: (rows: Rec[]) => void;
  const pending = new Promise<Rec[]>((resolve) => {
    release = resolve;
  });
  const inflight = cache.read('flying', 1000, tablesOf, () => pending);
  cache.clear();
  assertEq(cache.stats.entries, 0, 'everything went');
  assertEq(cache.stats.cleared, 1, 'counted once');
  release([{ id: 2 }]);
  await inflight;
  assertEq(
    cache.stats.entries,
    0,
    'and the read that was running could not admit what it had',
  );
  assertEq(host.evictors.size, 0, 'no registration outlives the clear');
});

test('read cache: a transport fault clears the store and says so once', async () => {
  const { cache } = store();
  await cache.read('k', 1000, tablesOf, source([{ id: 1 }]).exec);
  const warnings: string[] = [];
  const realWarn = console.warn;
  console.warn = (message: string) => warnings.push(message);
  try {
    cache.fault(new Error('publication "cosmo" does not cover "public.posts"'));
    cache.fault(new Error('and again'));
  } finally {
    console.warn = realWarn;
  }
  assertEq(cache.stats.entries, 0, 'the store emptied');
  assertEq(warnings.length, 1, 'one warning per client, not one per fault');
  assert(
    warnings[0].includes('read cache disabled'),
    `the warning says what happened: ${warnings[0]}`,
  );
});

test('read cache: a mark for a released registration does nothing', async () => {
  const { cache, host } = store();
  await cache.read('k', 1000, tablesOf, source([{ id: 1 }]).exec);
  const [id] = [...host.issued.keys()];
  cache.clear();
  assertEq(cache.stats.evicted, 0, 'clearing is not an eviction');
  // The engine deregisters before it stops routing, so a mark already on
  // its way can still name an id the store has let go.
  host.issued.get(id)!();
  assertEq(cache.stats.evicted, 0, 'and it names nothing to evict');
  assertEq(cache.stats.entries, 0, 'the store is untouched');
});

test('read cache: ttlFor answers only for the models it was given', () => {
  const { cache } = store();
  assertEq(cache.ttlFor('post'), 1000, 'a named model caches');
  assertEq(cache.ttlFor('user'), undefined, 'an unnamed one never does');
});
