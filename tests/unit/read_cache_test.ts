// The read cache (src/client/read-cache.ts, specs/read-cache.md): option
// resolution, the key, and the store's own rules — hit, miss, admission,
// eviction, LRU, single flight and clearing. Pure: the live engine is a
// fake host here, and the e2e suite pins the real one against Postgres.
import { warner } from '../../src/client/warnings.ts';
import { test } from '../runtime.ts';
import process from 'node:process';
import { assert, assertEq, assertThrowsMessage } from './util.ts';
import { literalKey } from '../../src/client/cache.ts';
import type { TableReg } from '../../src/client/matcher.ts';
import {
  type CacheHost,
  estimateBytes,
  READ_CACHE_DEFAULTS,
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
  warn = warner(undefined);
  next = 1;
  admitting = true;
  readonly evictors = new Map<number, () => void>();
  /** Every evictor ever handed out, deregistered ones included — so a test
   * can play a mark that raced a release. */
  readonly issued = new Map<number, () => void>();
  readonly deregistered: number[] = [];

  /** What the next registration answers as its acknowledgement — a
   * matching relay that has not answered yet, when a test sets it. */
  acknowledged: Promise<void> | null = null;

  registerCache(
    _tables: ReadonlyMap<string, TableReg>,
    evict: () => void,
  ): { id: number; acknowledged: Promise<void> | null } {
    const id = this.next++;
    this.evictors.set(id, evict);
    this.issued.set(id, evict);
    return { id, acknowledged: this.acknowledged };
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
    modelBytes: new Map(),
    maxEntries: 3,
    maxBytes: 0,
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
    () =>
      resolveReadCache({ ttl: 1, models: ['post'], maxBytes: -1 }, ['post']),
    'cache.reads.maxBytes',
    'a negative byte bound',
  );
  assertThrowsMessage(
    () =>
      resolveReadCache({ ttl: 1, models: ['post'], maxBytes: 1.5 }, ['post']),
    'cache.reads.maxBytes',
    'a fractional byte bound',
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
  assertThrowsMessage(
    () =>
      resolveReadCache({ ttl: 1, models: { post: { maxBytes: -1 } } }, [
        'post',
      ]),
    'cache.reads.models.post.maxBytes',
    'a negative per-model byte ceiling',
  );
  assertThrowsMessage(
    () =>
      resolveReadCache({ ttl: 1, models: { post: { maxBytes: 0.5 } } }, [
        'post',
      ]),
    'cache.reads.models.post.maxBytes',
    'a fractional per-model byte ceiling',
  );
});

test("read cache: a model's own maxBytes resolves as a ceiling, zero as none", () => {
  const resolved = resolveReadCache({
    ttl: 1000,
    models: {
      post: { maxBytes: 4096 },
      user: true,
      tag: { maxBytes: 0 },
      note: { ttl: 0, maxBytes: 4096 },
    },
  }, ['post', 'user', 'tag', 'note']);
  assertEq(resolved.modelBytes.get('post'), 4096, 'the ceiling is taken');
  assertEq(resolved.models.get('post'), 1000, 'beside the shared ttl');
  assert(!resolved.modelBytes.has('user'), '`true` sets no ceiling');
  assert(!resolved.modelBytes.has('tag'), '`0` sets none either');
  assert(!resolved.modelBytes.has('note'), 'a disabled model keeps none');
  assertEq(
    resolveReadCache({ ttl: 1, models: ['post'] }, ['post']).modelBytes.size,
    0,
    'a list sets no ceilings',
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

test('read cache: a stream that came up mid-read does not vouch for it (B435)', async () => {
  const { cache, host } = store();
  host.admitting = false;
  // The statement went out before the stream was live; it is by the time
  // the rows land. A commit between its snapshot and the stream's start is
  // on no stream, so the rows cannot be vouched for.
  await cache.read('k', 1000, tablesOf, () => {
    host.admitting = true;
    return Promise.resolve([{ id: 1 }]);
  });
  assertEq(cache.stats.refused, 1, 'refused');
  assertEq(cache.stats.entries, 0, 'nothing held');
});

test('read cache: the statement waits for its registration to be acknowledged (B435)', async () => {
  const { cache, host } = store();
  let acknowledge!: () => void;
  host.acknowledged = new Promise<void>((resolve) => (acknowledge = resolve));
  const { exec, runs } = source([{ id: 1 }]);
  const read = cache.read('k', 1000, tablesOf, exec);
  await new Promise((resolve) => setTimeout(resolve, 1));
  // A matching relay that has not answered may have decoded a commit after
  // this snapshot against registrations without this one: nobody is marked.
  assertEq(runs(), 0, 'not dispatched before the relay holds it');
  acknowledge();
  assertEq(await read, [{ id: 1 }], 'then it runs');
  assertEq(runs(), 1, 'once');
  assertEq(cache.stats.admitted, 1, 'and is admitted');
});

test('read cache: doubt ends the wait for an acknowledgement, and refuses (B435)', async () => {
  const { cache, host } = store();
  // A relay that never answers: an outage clears the store.
  host.acknowledged = new Promise<void>(() => {});
  const read = cache.read('k', 1000, tablesOf, source([{ id: 1 }]).exec);
  cache.clear();
  assertEq(await read, [{ id: 1 }], 'the caller still gets its rows');
  assertEq(cache.stats.refused, 1, 'but nothing is admitted');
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

test('read cache: each reader of a flight answers to its own signal (B170)', async () => {
  const { cache } = store();
  let release!: (rows: Rec[]) => void;
  let flight: AbortSignal | undefined;
  const exec = (signal: AbortSignal) => {
    flight = signal;
    return new Promise<Rec[]>((resolve) => {
      release = resolve;
    });
  };
  const leader = new AbortController();
  const joiner = new AbortController();
  const a = cache.read('k', 1000, tablesOf, exec, undefined, leader.signal);
  const b = cache.read('k', 1000, tablesOf, exec, undefined, joiner.signal);
  const c = cache.read('k', 1000, tablesOf, exec);
  const left = new Error('left');
  leader.abort(left);
  let caught: unknown;
  try {
    await a;
  } catch (error) {
    caught = error;
  }
  assertEq(caught, left, 'the leader rejects with its own reason');
  assertEq(flight!.aborted, false, 'the statement runs on for the others');
  release([{ id: 1 }]);
  assertEq(await b, [{ id: 1 }], 'a joiner with a signal still gets rows');
  assertEq(await c, [{ id: 1 }], 'and so does one without');
  assertEq(cache.stats.admitted, 1, 'the rows were admitted');
  let pre: unknown;
  try {
    await cache.read('k', 1000, tablesOf, exec, undefined, AbortSignal.abort());
  } catch (error) {
    pre = error;
  }
  assertEq((pre as Error).name, 'AbortError', 'a pre-aborted hit rejects');
});

test('read cache: a flight every reader left is cancelled and frees its key', async () => {
  const { cache } = store();
  const releases: ((rows: Rec[]) => void)[] = [];
  const signals: AbortSignal[] = [];
  const exec = (signal: AbortSignal) => {
    signals.push(signal);
    return new Promise<Rec[]>((resolve) => releases.push(resolve));
  };
  const one = new AbortController();
  const two = new AbortController();
  const a = cache.read('k', 1000, tablesOf, exec, undefined, one.signal);
  const b = cache.read('k', 1000, tablesOf, exec, undefined, two.signal);
  a.catch(() => {});
  b.catch(() => {});
  one.abort(new Error('one'));
  assertEq(signals[0].aborted, false, 'one reader is still waiting');
  two.abort(new Error('two'));
  assertEq(signals[0].aborted, true, 'the last one out cancels');
  assertEq(
    (signals[0].reason as Error).message,
    'two',
    'with the last reason',
  );
  // The key is free at once: the next read flies on its own.
  const next = cache.read('k', 1000, tablesOf, exec);
  assertEq(signals.length, 2, 'a new statement');
  // The abandoned statement landing late leaves the new flight in place,
  // and admits nothing.
  releases[0]([{ id: 0 }]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assertEq(cache.stats.admitted, 0, 'the late rows were refused');
  const rider = cache.read('k', 1000, tablesOf, exec);
  assertEq(signals.length, 2, 'the rider joins the new flight');
  releases[1]([{ id: 1 }]);
  assertEq(await next, [{ id: 1 }], 'the new flight answers');
  assertEq(await rider, [{ id: 1 }], 'its rider too');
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

test('read cache: a failed statement nobody joined is not an unhandled rejection', async () => {
  const { cache } = store();
  const boom = new Error('nope');
  const unhandled: unknown[] = [];
  const listener = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', listener);
  try {
    let caught: unknown;
    try {
      await cache.read('k', 1000, tablesOf, () => Promise.reject(boom));
    } catch (error) {
      caught = error;
    }
    assertEq(caught, boom, 'the caller gets the error');
    // Unhandled rejections are reported after the microtask queue drains.
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assertEq(unhandled.length, 0, 'and nobody else does');
  } finally {
    process.off('unhandledRejection', listener);
  }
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

// ---------------------- byte-accounted bounds ----------------------

test('read cache: the estimate prices each carrier by its own kind', () => {
  const empty = estimateBytes([]);
  const base = (value: unknown) =>
    estimateBytes([{ v: value }]) - estimateBytes([{ v: null }]);
  assert(empty > 0, 'an empty result still costs its spine');
  assertEq(base(null), 0, 'a null is the slot the row already paid for');
  assertEq(base(true), 0, 'so is a boolean');
  assertEq(base(7), 0, 'a small integer is inline');
  assert(base(2 ** 40) > 0, 'an integer past the inline range is not');
  assert(base(1.5) > 0, 'nor is a double');
  assert(base(10n) > 0, 'a bigint costs its own allocation');
  assert(base(new Date()) > 0, 'a date costs its own allocation');
  assert(
    base('x'.repeat(1000)) > base('x'.repeat(100)),
    'a string is priced by its length',
  );
  // The carrier a count-based bound could never see: the backing store
  // lives outside the JS heap.
  const bytes = base(new Uint8Array(64 * 1024));
  assert(bytes > 64 * 1024, 'a byte array carries its buffer');
  assert(
    base([1, 2, 3]) > base([]),
    'a list is priced by its elements',
  );
  assert(
    base({ a: 'one', b: 'two' }) > base({}),
    'json is walked structurally',
  );
  assert(base(Symbol('x')) > 0, 'anything else still costs something');
});

test('read cache: the estimate scales with the rows, sampling as it goes', () => {
  const row = () => ({ id: 1, title: 'a title of ordinary length' });
  const ten = estimateBytes(Array.from({ length: 10 }, row));
  const thousand = estimateBytes(Array.from({ length: 1000 }, row));
  const ratio = thousand / ten;
  assert(
    ratio > 90 && ratio < 110,
    `a hundred times the rows is about a hundred times the bytes (${
      ratio.toFixed(1)
    }×)`,
  );
  // The sample strides across the array rather than taking the head, so a
  // page whose heavy rows are at the end is not priced as if they were not
  // there.
  const tail = Array.from({ length: 200 }, (_, i) => ({
    v: i < 100 ? 'small' : 'x'.repeat(4000),
  }));
  assert(
    estimateBytes(tail) > 200 * 1000,
    'the rows at the end are priced too',
  );
});

test('read cache: the byte bound evicts where the count would not', async () => {
  const big = () => [{ blob: new Uint8Array(32 * 1024) }];
  // Room for ten entries by count, but only about two by bytes.
  const { cache } = store({ maxEntries: 10, maxBytes: 80 * 1024 });
  await cache.read('a', 1000, tablesOf, source(big()).exec);
  await cache.read('b', 1000, tablesOf, source(big()).exec);
  assertEq(cache.stats.entries, 2, 'two fit');
  await cache.read('c', 1000, tablesOf, source(big()).exec);
  assertEq(cache.stats.entries, 2, 'the third pushed the first out');
  assert(
    cache.stats.bytes <= 80 * 1024,
    `the gauge stays under the bound (${cache.stats.bytes})`,
  );
  const a = source(big());
  await cache.read('a', 1000, tablesOf, a.exec);
  assertEq(a.runs(), 1, 'the least recently used was the one that went');
});

test('read cache: an entry bigger than the whole bound is never held', async () => {
  const { cache } = store({ maxEntries: 10, maxBytes: 16 * 1024 });
  await cache.read('small', 1000, tablesOf, source([{ n: 1 }]).exec);
  const huge = source([{ blob: new Uint8Array(64 * 1024) }]);
  const rows = await cache.read('huge', 1000, tablesOf, huge.exec);
  assertEq(rows.length, 1, 'the caller still gets its answer');
  assertEq(cache.stats.oversized, 1, 'and the store says why it kept none');
  assertEq(
    cache.stats.entries,
    1,
    'the entry that fits was not evicted for it',
  );
  const again = source([{ blob: new Uint8Array(64 * 1024) }]);
  await cache.read('huge', 1000, tablesOf, again.exec);
  assertEq(again.runs(), 1, 'so the oversized read runs every time');
});

test('read cache: `maxBytes: 0` leaves the count as the only bound', async () => {
  const { cache } = store({ maxEntries: 2, maxBytes: 0 });
  const huge = () => [{ blob: new Uint8Array(4 * 1024 * 1024) }];
  await cache.read('a', 1000, tablesOf, source(huge()).exec);
  await cache.read('b', 1000, tablesOf, source(huge()).exec);
  assertEq(cache.stats.entries, 2, 'nothing is too big when the bound is off');
  assertEq(cache.stats.oversized, 0, 'and nothing is refused for its size');
  assert(cache.stats.bytes > 8 * 1024 * 1024, 'the gauge still reports');
});

test('read cache: the gauge falls with every way an entry leaves', async () => {
  const { cache, host } = store({ maxEntries: 10, maxBytes: 1 << 20 });
  await cache.read('a', 1000, tablesOf, source([{ n: 1 }]).exec);
  const admitted = cache.stats.bytes;
  assert(admitted > 0, 'an admission raises it');
  await cache.read('b', 0, tablesOf, source([{ n: 2 }]).exec);
  await cache.read('b', 1000, tablesOf, source([{ n: 2 }]).exec);
  host.mark();
  assertEq(cache.stats.entries, 0, 'a mark took the rest');
  assertEq(cache.stats.bytes, 0, 'and the gauge went with them');
  await cache.read('c', 1000, tablesOf, source([{ n: 3 }]).exec);
  cache.clear();
  assertEq(cache.stats.bytes, 0, 'clear() zeroes it too');
});

test('read cache: the byte bound has a default, and it is not the count', () => {
  const resolved = resolveReadCache({ ttl: 1, models: ['post'] }, ['post']);
  assertEq(
    resolved.maxBytes,
    READ_CACHE_DEFAULTS.maxBytes,
    'a client that names neither bound gets both',
  );
  assert(READ_CACHE_DEFAULTS.maxBytes > 0, 'and the byte one is on');
});

test("read cache: a model over its own ceiling evicts its own oldest, no one else's", async () => {
  const big = () => [{ blob: new Uint8Array(32 * 1024) }];
  // Room for two posts by the model's ceiling, far more by the store's.
  const { cache } = store({
    models: new Map([['post', 1000], ['tag', 1000]]),
    modelBytes: new Map([['post', 80 * 1024]]),
    maxEntries: 10,
  });
  // The tag is the oldest entry in the store, so a store-wide bound would
  // take it first.
  await cache.read('tag', 1000, tablesOf, source(big()).exec, 'tag');
  await cache.read('a', 1000, tablesOf, source(big()).exec, 'post');
  await cache.read('b', 1000, tablesOf, source(big()).exec, 'post');
  assertEq(cache.stats.entries, 3, 'two posts fit beside the tag');
  // Touch `a` so `b` is the model's oldest.
  await cache.read('a', 1000, tablesOf, source(big()).exec, 'post');
  await cache.read('c', 1000, tablesOf, source(big()).exec, 'post');
  assertEq(cache.stats.entries, 3, 'the third post pushed one post out');
  assertEq(cache.stats.evicted, 1, 'exactly one');
  const tag = source(big());
  await cache.read('tag', 1000, tablesOf, tag.exec, 'tag');
  assertEq(tag.runs(), 0, 'the tag was never the price of it');
  const a = source(big());
  await cache.read('a', 1000, tablesOf, a.exec, 'post');
  assertEq(a.runs(), 0, 'the post read most recently survived');
  const b = source(big());
  await cache.read('b', 1000, tablesOf, b.exec, 'post');
  assertEq(b.runs(), 1, "the model's least recently used went");
});

test("read cache: an entry bigger than its model's ceiling is never held", async () => {
  const { cache } = store({
    modelBytes: new Map([['post', 16 * 1024]]),
    maxEntries: 10,
    maxBytes: 1 << 20,
  });
  const huge = source([{ blob: new Uint8Array(64 * 1024) }]);
  const rows = await cache.read('huge', 1000, tablesOf, huge.exec, 'post');
  assertEq(rows.length, 1, 'the caller still gets its answer');
  assertEq(cache.stats.oversized, 1, "the model's ceiling refused it");
  assertEq(cache.stats.entries, 0, 'though the store had room');
  await cache.read('huge', 1000, tablesOf, huge.exec);
  assertEq(cache.stats.entries, 1, 'the same rows with no model are held');
});

test("read cache: a model's share falls with every way its entries leave", async () => {
  const big = () => [{ blob: new Uint8Array(32 * 1024) }];
  const { cache, host } = store({
    modelBytes: new Map([['post', 80 * 1024]]),
    maxEntries: 10,
  });
  const fill = async () => {
    await cache.read('a', 1000, tablesOf, source(big()).exec, 'post');
    await cache.read('b', 1000, tablesOf, source(big()).exec, 'post');
  };
  await fill();
  host.mark();
  await fill();
  assertEq(
    cache.stats.evicted,
    2,
    'only the mark evicted: the share was freed',
  );
  cache.clear();
  await fill();
  await cache.read('x', 0, tablesOf, source(big()).exec, 'post');
  await cache.read('x', 0, tablesOf, source(big()).exec, 'post');
  assertEq(cache.stats.expired, 1, 'the first x expired on the second read');
  assertEq(
    cache.stats.evicted,
    3,
    'x pushed a out; its expiry freed the room the second x took',
  );
  assertEq(cache.stats.entries, 2, 'b and the second x');
});
