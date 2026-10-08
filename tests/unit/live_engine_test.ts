// The refresh scheduler against fake queries (specs/subscriptions.md "A
// subscription destroyed while its refresh waits or runs"): a query destroyed
// while it queues for a concurrency slot never refreshes and hands its slot
// on, and a refresh that breaks the never-throws contract reaches the query's
// `error` path instead of escaping as an unhandled rejection.
import { warner } from '../../src/client/warnings.ts';
import { test } from '../runtime.ts';
import type { Sql, TransactionChange, TransactionInfo } from 'postgres';
import { assert, assertEq, SCHEMA } from './util.ts';
import {
  LiveEngine,
  type LiveQuery,
  retryDelay,
} from '../../src/client/live.ts';
import type { TableReg } from '../../src/client/matcher.ts';
import { parseSnapshot } from '../../src/client/snapshot.ts';
import type { Transport, TransportSink } from '../../src/client/transport.ts';
import { newCounters } from '../../src/client/metrics.ts';

const REG: TableReg = { columns: 'all', eq: null, count: null, place: null };

/** Answers the engine's one start-up statement: an all-tables publication,
 * so no membership check follows. */
const SQL = (() => Promise.resolve([{ allTables: true }])) as unknown as Sql;

const TRANSPORT: Transport = {
  kind: 'replication stream',
  check() {},
  start: () => Promise.resolve(),
  watch: () => null,
  quietMs: () => null,
  stop() {},
};

function engine(concurrency: number): LiveEngine {
  return new LiveEngine(SQL, SCHEMA, {
    concurrency,
    publication: 'cosmo',
    transport: TRANSPORT,
    counters: newCounters(),
    warn: warner(undefined),
    publicationCheck: 0,
  });
}

interface Fake extends LiveQuery {
  refreshes: number;
  errors: Error[];
  /** Settle the refresh in flight. */
  release(): void;
}

let nextId = 1_000_000;

/** A query whose refresh stays in flight until released, or throws when
 * `broken` is set. */
function fake(broken?: Error, throttle = 0): Fake {
  let release = () => {};
  const query: Fake = {
    id: nextId++,
    tables: new Map([['public.labels', REG]]),
    throttle,
    refreshes: 0,
    errors: [],
    release: () => release(),
    refresh() {
      query.refreshes++;
      if (broken !== undefined) return Promise.reject(broken);
      return new Promise<boolean>((resolve) => {
        release = () => resolve(true);
      });
    },
    transportError(error) {
      query.errors.push(error);
    },
  };
  return query;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test('live engine: a query destroyed while it queues never refreshes', async () => {
  const live = engine(1);
  const [a, b, c] = [fake(), fake(), fake()];
  for (const query of [a, b, c]) live.register(query);
  for (const query of [a, b, c]) live.runNow(query);
  await tick();
  assertEq([a.refreshes, b.refreshes, c.refreshes], [1, 0, 0], 'one slot');

  // b is destroyed while it waits behind a: the slot a frees passes over it
  // to c, and b's refresh (which would read marks it no longer has) never
  // starts.
  live.unregister(b);
  a.release();
  await tick();
  assertEq([a.refreshes, b.refreshes, c.refreshes], [1, 0, 1], 'c got it');
  c.release();
  await tick();
  assertEq([...a.errors, ...b.errors, ...c.errors], [], 'nothing raised');
  live.stop();
});

test('live engine: a refresh that throws reaches the query, not the process', async () => {
  const live = engine(8);
  const failure = new Error('an engine bug');
  const query = fake(failure);
  live.register(query);
  live.runNow(query);
  await tick();
  assertEq(query.errors, [failure], 'routed to the query');
  // The failed refresh leaves an ask behind, so its window reopens; the
  // query is torn down before it fires.
  live.unregister(query);
  live.stop();
});

test('live engine: consecutive failed refreshes back off (B149)', async () => {
  assertEq(
    [0, 1, 2, 3, 4, 10].map((failures) => retryDelay(1000, failures)),
    [1000, 1000, 2000, 4000, 8000, 30_000],
    'the window, doubling, capped at 30 s',
  );
  assertEq(
    [0, 1, 2, 3].map((failures) => retryDelay(20, failures)),
    [20, 100, 200, 400],
    'a failing window is floored at 100 ms',
  );
  const live = engine(8);
  let failing = true;
  const at: number[] = [];
  const start = Date.now();
  const query: LiveQuery = {
    id: nextId++,
    tables: new Map([['public.labels', REG]]),
    throttle: 20,
    refresh() {
      at.push(Date.now() - start);
      return Promise.resolve(!failing);
    },
    transportError() {},
  };
  live.register(query);
  live.runNow(query);
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  // Marks every 10 ms coalesce into the wait instead of bringing it forward:
  // each retry waits out its backed-off delay (100, 200, 400 ms), where one
  // window per 20 ms would follow the next mark 20 ms later. The gaps, not a
  // count inside a fixed loop — a loaded machine stretches the loop (B151).
  for (let i = 0; at.length < 4; i++) {
    assert(i < 1000, `four attempts: ${at.join(', ')}`);
    live.markStale(query.id, null, false);
    await sleep(10);
  }
  // A timer never fires early; the 1 ms is Date.now()'s rounding.
  const gaps = at.slice(1).map((t, k) => t - at[k]);
  assert(
    gaps.every((gap, k) => gap >= 100 * 2 ** k - 1),
    `backed off: ${at.join(', ')}`,
  );
  // The next success resets the streak: from there a mark waits one window.
  failing = false;
  const before = at.length;
  while (at.length === before) await sleep(20);
  const settled = at.length;
  live.markStale(query.id, null, false);
  await sleep(80);
  assertEq(at.length, settled + 1, 'one window after a success');
  // A new query (patch) resets it too.
  failing = true;
  live.markStale(query.id, null, false);
  await sleep(60);
  live.markStale(query.id, null, false);
  live.swap(query);
  live.runNow(query);
  const swapped = at.length;
  failing = false;
  live.markStale(query.id, null, false);
  await sleep(150);
  assert(at.length > swapped, 'a swapped query runs at once');
  live.unregister(query);
  live.stop();
});

test('live engine: an explicit ask during a refresh runs when it ends, not a window later (B198)', async () => {
  // `reload()` / `next()` / `patch()` from a `data` listener: `data` is
  // emitted while the refresh still runs, so the ask lands mid-refresh. A
  // one-minute throttle: a window would hold the next refresh past the test.
  const live = engine(8);
  const query = fake(undefined, 60_000);
  live.register(query);
  live.runNow(query);
  await tick();
  assertEq(query.refreshes, 1, 'the first refresh is in flight');
  live.runNow(query); // the listener asks for the next page
  query.release();
  await tick();
  assertEq(query.refreshes, 2, 'answered at once');
  // A mark (not an ask) during that refresh still waits for its window.
  live.markStale(query.id, null, false);
  query.release();
  await tick();
  assertEq(query.refreshes, 2, 'a mark waits for the window');
  live.unregister(query);
  live.stop();
});

test('live engine: a mark during a refresh makes its emit unsettled', async () => {
  // The `last` flag (specs/subscriptions.md "On refresh"): an emit is settled
  // unless another refresh is already pending when it goes out. The e2e
  // burst cannot pin the false side — whether a write reaches the stream
  // before the emit is the runner's timing — so it is pinned here.
  const live = engine(8);
  const seen: boolean[] = [];
  let release = () => {};
  const query: LiveQuery = {
    id: nextId++,
    tables: new Map([['public.labels', REG]]),
    throttle: 0,
    refresh(settled) {
      return new Promise<boolean>((resolve) => {
        release = () => {
          seen.push(settled());
          resolve(true);
        };
      });
    },
    transportError() {},
  };
  live.register(query);
  live.runNow(query);
  await tick();
  release();
  await tick();
  assertEq(seen, [true], 'nothing pending: settled');
  live.markStale(query.id, null, false);
  await tick();
  // The mark's refresh is in flight; a second mark arrives before it emits.
  live.markStale(query.id, null, false);
  release();
  await tick();
  assertEq(seen, [true, false], 'a mark pending at emit time: not settled');
  await tick();
  release();
  await tick();
  assertEq(seen, [true, false, true], 'the refresh answering it: settled');
  live.unregister(query);
  live.stop();
});

test('live engine: the first stream start re-reads only what may have missed a commit (B194)', async () => {
  // The first start takes one snapshot: a query whose last read covers it
  // stays put, one whose read predates a transaction it saw re-reads. When
  // that statement fails, nothing bounds the gap and every query re-reads.
  for (const floor of ['100:110:105', null]) {
    let sink: TransportSink | undefined;
    const sql = ((strings: TemplateStringsArray) => {
      if (!strings.join('').includes('pg_current_snapshot')) {
        return Promise.resolve([{ allTables: true }]);
      }
      return floor === null
        ? Promise.reject(new Error('the primary went away'))
        : Promise.resolve([{ snapshot: floor, lsn: '0/40' }]);
    }) as unknown as Sql;
    const live = new LiveEngine(sql, SCHEMA, {
      concurrency: 8,
      publication: 'cosmo',
      transport: {
        ...TRANSPORT,
        start: (given) => {
          sink = given;
          return Promise.resolve();
        },
      },
      counters: newCounters(),
      warn: warner(undefined),
      publicationCheck: 0,
    });
    const [covered, behind] = [fake(), fake()];
    for (const query of [covered, behind]) {
      live.register(query);
      live.runNow(query);
    }
    await tick();
    covered.release();
    behind.release();
    await tick();
    live.observe(covered.id, parseSnapshot('100:110:105'));
    live.observe(behind.id, parseSnapshot('100:110:102,105'));
    sink!.subscribed({ resumed: false });
    await tick();
    await tick();
    assertEq(
      [covered.refreshes, behind.refreshes],
      floor === null ? [2, 2] : [1, 2],
      floor === null ? 'unbounded: both re-read' : 'only the read behind it',
    );
    covered.release();
    behind.release();
    for (const query of [covered, behind]) live.unregister(query);
    live.stop();
  }
});

test('live engine: a refusal met again is said once, to each query once (B153, B382)', async () => {
  // A stream the server refuses for a grant, every time: the background
  // restart meets the same refusal, and a query registered after it hears
  // it once — from the refusal on record, not again from its own start.
  const refusal = Object.assign(
    new Error('permission denied to start WAL sender'),
    { code: '42501' },
  );
  let starts = 0;
  const counters = newCounters();
  const live = new LiveEngine(SQL, SCHEMA, {
    concurrency: 1,
    publication: 'cosmo',
    transport: {
      ...TRANSPORT,
      start: () => {
        starts++;
        return Promise.reject(refusal);
      },
    },
    counters,
    warn: warner(undefined),
    publicationCheck: 0,
  });
  const first = fake();
  live.register(first);
  for (let i = 0; i < 50 && starts < 2; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assertEq(starts, 2, 'the background restart ran');
  const second = fake();
  live.register(second);
  for (let i = 0; i < 50 && starts < 3; i++) await tick();
  await tick();
  assertEq(starts, 3, "the late query's own start");
  assertEq(counters.live.setupFailures, 1, 'counted once');
  for (const query of [first, second]) {
    assertEq(query.errors.length, 1, 'heard once');
    assert(
      query.errors[0].message.includes('ALTER ROLE <role> REPLICATION'),
      query.errors[0].message,
    );
  }
  for (const query of [first, second]) live.unregister(query);
  live.stop();
});

test('live engine: a coverage read that lands after stop() decides nothing (B263)', async () => {
  // The read finds `public.posts` gone from the publication — but the
  // client disconnected while it was in flight: no outage is raised.
  let answer: (rows: unknown[]) => void = () => {};
  let coverageRead = false;
  const sql = ((strings: TemplateStringsArray) => {
    if (!strings.join('').includes('pg_publication_rel')) {
      return Promise.resolve([{ allTables: true }]);
    }
    coverageRead = true;
    return new Promise((resolve) => (answer = resolve));
  }) as unknown as Sql;
  const live = new LiveEngine(sql, SCHEMA, {
    concurrency: 1,
    publication: 'cosmo',
    transport: TRANSPORT,
    counters: newCounters(),
    warn: warner(undefined),
    publicationCheck: 0,
  });
  const query: Fake = {
    ...fake(),
    tables: new Map([['public.posts', REG]]),
    transportError(error) {
      query.errors.push(error);
    },
  };
  live.register(query);
  await tick();
  const check = live.checkCoverage();
  assert(coverageRead, 'the coverage read is in flight');
  live.stop();
  answer([]);
  await check;
  assertEq(query.errors, [], 'no outage after stop()');
});

test("live engine: a mark carries the commit record's end LSN as its barrier (B299)", async () => {
  // A standby reports the end of the last record it replayed. Keyed on the
  // commit's start, a standby that had replayed everything up to the commit
  // record but not the commit itself read as caught up.
  let sink: TransportSink | undefined;
  const live = new LiveEngine(SQL, SCHEMA, {
    concurrency: 8,
    publication: 'cosmo',
    transport: {
      ...TRANSPORT,
      start: (given) => {
        sink = given;
        return Promise.resolve();
      },
    },
    counters: newCounters(),
    warn: warner(undefined),
    publicationCheck: 0,
  });
  const barriers: (bigint | null)[] = [];
  const query: LiveQuery = {
    id: nextId++,
    tables: new Map([['public.labels', REG]]),
    throttle: 0,
    refresh() {
      barriers.push(live.barrier(query.id));
      return Promise.resolve(true);
    },
    transportError() {},
  };
  live.register(query);
  live.runNow(query);
  await tick();
  async function* changes(): AsyncIterable<TransactionChange> {
    yield {
      command: 'truncate',
      relations: [{ schema: 'public', table: 'labels', columns: [], keys: [] }],
      cascade: false,
      restartIdentity: false,
      xid: 7,
    } as TransactionChange;
  }
  await sink!.consume(changes(), {
    xid: 7,
    streaming: false,
    lsn: '0/9000358',
    end: '0/9000388',
    date: new Date(),
  } as TransactionInfo);
  for (let i = 0; i < 50 && barriers.length < 2; i++) await tick();
  assertEq(barriers.at(-1), 0x9000388n, "the commit record's end");
  live.unregister(query);
  live.stop();
});
