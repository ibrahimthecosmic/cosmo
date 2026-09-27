// The refresh scheduler against fake queries (specs/subscriptions.md "A
// subscription destroyed while its refresh waits or runs"): a query destroyed
// while it queues for a concurrency slot never refreshes and hands its slot
// on, and a refresh that breaks the never-throws contract reaches the query's
// `error` path instead of escaping as an unhandled rejection.
import { test } from '../runtime.ts';
import type { Sql } from 'postgres';
import { assertEq, SCHEMA } from './util.ts';
import { LiveEngine, type LiveQuery } from '../../src/client/live.ts';
import type { TableReg } from '../../src/client/matcher.ts';
import type { Transport } from '../../src/client/transport.ts';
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
  stop() {},
};

function engine(concurrency: number): LiveEngine {
  return new LiveEngine(SQL, SCHEMA, {
    concurrency,
    publication: 'cosmo',
    transport: TRANSPORT,
    counters: newCounters(),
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
function fake(broken?: Error): Fake {
  let release = () => {};
  const query: Fake = {
    id: nextId++,
    tables: new Map([['public.labels', REG]]),
    throttle: 0,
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
