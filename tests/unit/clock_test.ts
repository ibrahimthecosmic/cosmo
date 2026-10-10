// cosmo's durations against a stepped host clock (backlog B305) and its
// timers against globals swapped after import (B300). An NTP step or a VM
// resume moves `Date.now()`; a test runner's fake timers replace
// `setTimeout`, `setInterval`, `queueMicrotask` and `Date` once cosmo is
// loaded. Durations read the monotonic clock and timers the copies taken at
// module load (src/runtime/timers.ts), so neither reaches them. The
// database half — a query, a transaction and a live refresh under inert
// fakes — is tests/integration/fake_timers_test.ts.
import { test } from '../runtime.ts';
import { assert, assertEq } from './util.ts';
import { warner } from '../../src/client/warnings.ts';
import type { TableReg } from '../../src/client/matcher.ts';
import { type CacheHost, ReadCache } from '../../src/client/read-cache.ts';
import { parseLsn, ReplicaRouter } from '../../src/client/replicas.ts';
import type { Sql } from 'postgres';
import {
  clearInterval,
  clearTimeout,
  monotonicNow,
  queueMicrotask,
  setInterval,
  setTimeout,
  wallNow,
} from '../../src/runtime/timers.ts';

type Rec = Record<string, unknown>;
type Host = Record<string, unknown>;

const realSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

const HOUR = 3_600_000;

/** Run `fn` with the host clock an hour behind and every timer global
 * replaced by one that never fires — what a stepped clock and a test
 * runner's fake timers look like from inside cosmo. */
async function withFakes(fn: () => Promise<void>): Promise<void> {
  const host = globalThis as unknown as Host;
  const names = [
    'setTimeout',
    'clearTimeout',
    'setInterval',
    'clearInterval',
    'queueMicrotask',
    'setImmediate',
  ];
  const saved = new Map(names.map((name) => [name, host[name]]));
  const savedNow = Date.now;
  const savedPerf = performance.now;
  const fake = Date.now() - HOUR;
  try {
    Date.now = () => fake;
    performance.now = () => 0;
    for (const name of names) {
      if (saved.get(name) !== undefined) host[name] = () => 0;
    }
    await fn();
  } finally {
    for (const [name, value] of saved) {
      if (value !== undefined) host[name] = value;
    }
    Date.now = savedNow;
    performance.now = savedPerf;
  }
}

test('clock: the timer copies keep real time once the globals are faked (B300)', async () => {
  await withFakes(async () => {
    let fired = 0;
    await new Promise<void>((resolve) =>
      setTimeout(() => {
        fired++;
        resolve();
      }, 5)
    );
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    const ticks = await new Promise<number>((resolve) => {
      let n = 0;
      const handle = setInterval(() => {
        if (++n === 2) {
          clearInterval(handle);
          resolve(n);
        }
      }, 2);
    });
    const never = setTimeout(() => fired++, 1);
    clearTimeout(never);
    await realSleep(10);
    assertEq([fired, ticks], [1, 2], 'every copy ran on the real clock');
    // The clocks: real wall time, a monotonic clock that advances.
    assert(Math.abs(wallNow() - (Date.now() + HOUR)) < 60_000, 'wall is real');
    const before = monotonicNow();
    await realSleep(5);
    assert(monotonicNow() > before, 'the monotonic clock moves');
  });
});

const TABLES: ReadonlyMap<string, TableReg> = new Map([[
  'public.posts',
  { columns: 'all' as const, eq: null, count: null, place: null },
]]);

class Host1 implements CacheHost {
  warn = warner(undefined);
  next = 1;
  registerCache(): { id: number; acknowledged: null } {
    return { id: this.next++, acknowledged: null };
  }
  deregisterCache(): void {}
  admits(): boolean {
    return true;
  }
}

test('clock: a read-cache entry expires on time with the host clock stepped back (B305)', async () => {
  const cache = new ReadCache({
    ttl: 30,
    models: new Map([['post', 30]]),
    modelBytes: new Map(),
    maxEntries: 3,
    maxBytes: 0,
  }, new Host1());
  let runs = 0;
  const exec = () => {
    runs++;
    return Promise.resolve([{ id: runs }] as Rec[]);
  };
  await withFakes(async () => {
    await cache.read('k', 30, () => TABLES, exec);
    await cache.read('k', 30, () => TABLES, exec);
    assertEq(runs, 1, 'a hit inside the ttl');
    await realSleep(60);
    await cache.read('k', 30, () => TABLES, exec);
    assertEq(runs, 2, 'expired after the ttl, an hour of backward step or not');
    assertEq(cache.stats.expired, 1, 'counted as an expiry');
  });
});

test('clock: the replay-LSN wait ends at lsnTimeout with the host clock stepped back (B305)', async () => {
  let polls = 0;
  const stub = (() => {
    polls++;
    return Promise.resolve([{ lsn: '0/10' }]);
  }) as unknown as Sql;
  const router = new ReplicaRouter([{ sql: stub, owned: true }], {
    cooldown: 50,
    lsnTimeout: 80,
    lsnInterval: 5,
  });
  await withFakes(async () => {
    const started = monotonicNow();
    assertEq(
      await router.pickFor(parseLsn('9/0')),
      null,
      'the primary answers',
    );
    const waited = monotonicNow() - started;
    assert(waited >= 70 && waited < 2_000, `waited ${waited} ms`);
    assert(polls > 1, `polled while it waited (${polls})`);
  });
});
