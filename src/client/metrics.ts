// Per-client counters (specs/observability.md "$metrics()"): one mutable
// object shared by the core (statements), $transaction (attempts and
// retries), the live engine (stream consumption, marks, outages) and the
// subscriptions (refreshes, rides, suppressed emits). `$metrics()` copies it
// into the public snapshot.
import type { Sql } from 'postgres';
import type { Metrics, PoolMetrics, ReplicaMetrics } from '../types/client.ts';
import type { CacheStats } from './cache.ts';
import type { ReadCacheStats } from './read-cache.ts';
import type { RelayCounters } from './relay.ts';

export interface Counters {
  statements: {
    count: number;
    errors: number;
    totalMs: number;
    queuedMs: number;
  };
  /** Transactions that reached their BEGIN, the retry attempts among them
   * (specs/transactions.md), those that did not commit, and among those the
   * ones COMMIT itself refused (B182). */
  transactions: {
    count: number;
    retries: number;
    failed: number;
    commitErrors: number;
  };
  live: {
    transactions: number;
    changes: number;
    marks: number;
    refreshes: number;
    refreshErrors: number;
    rides: number;
    suppressed: number;
    deduped: number;
    countsReused: number;
    keyed: number;
    outages: number;
    setupFailures: number;
    unheardErrors: number;
    lagMs: number | null;
    /** Milliseconds since the stream (or the relay connection) last
     * delivered anything, keepalives and heartbeats included; null before
     * one is established (B306). Read at the snapshot, not counted. */
    quietMs: number | null;
    /** Relay-mode counters (specs/relay.md); null on a direct stream. */
    relay: RelayCounters | null;
  };
}

export function newCounters(): Counters {
  return {
    statements: { count: 0, errors: 0, totalMs: 0, queuedMs: 0 },
    transactions: { count: 0, retries: 0, failed: 0, commitErrors: 0 },
    live: {
      transactions: 0,
      changes: 0,
      marks: 0,
      refreshes: 0,
      refreshErrors: 0,
      rides: 0,
      suppressed: 0,
      deduped: 0,
      countsReused: 0,
      keyed: 0,
      outages: 0,
      setupFailures: 0,
      unheardErrors: 0,
      lagMs: null,
      quietMs: null,
      relay: null,
    },
  };
}

/** A pool's gauges, read from the driver's queues (fork v3.8.7's
 * `sql.stats()`) — a caller-supplied instance reports its own pool. */
export function poolMetrics(sql: Sql): PoolMetrics {
  const { max, open, busy, idle, waiting } = sql.stats();
  return { max, open, busy, idle, waiting };
}

/** The public snapshot: a fresh object every call. */
export function snapshot(
  counters: Counters,
  pool: PoolMetrics,
  cache: CacheStats | undefined,
  subscriptions: number,
  replicas: ReplicaMetrics | undefined,
  readCache: ReadCacheStats | undefined,
  quietMs: number | null = null,
): Metrics {
  return {
    statements: { ...counters.statements },
    transactions: { ...counters.transactions },
    pool,
    cache: cache === undefined ? null : { ...cache },
    readCache: readCache === undefined ? null : { ...readCache },
    live: {
      subscriptions,
      ...counters.live,
      quietMs,
      relay: counters.live.relay === null ? null : { ...counters.live.relay },
    },
    replicas: replicas ?? null,
  };
}
