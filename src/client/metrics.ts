// Per-client counters (specs/observability.md "$metrics()"): one mutable
// object shared by the core (statements), $transaction (attempts and
// retries), the live engine (stream consumption, marks, outages) and the
// subscriptions (refreshes, rides, suppressed emits). `$metrics()` copies it
// into the public snapshot.
import type { Metrics, ReplicaMetrics } from '../types/client.ts';
import type { CacheStats } from './cache.ts';
import type { ReadCacheStats } from './read-cache.ts';
import type { RelayCounters } from './relay.ts';

export interface Counters {
  statements: { count: number; errors: number; totalMs: number };
  /** Transactions that reached their BEGIN, and the retry attempts among
   * them (specs/transactions.md). */
  transactions: { count: number; retries: number };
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
    /** Relay-mode counters (specs/relay.md); null on a direct stream. */
    relay: RelayCounters | null;
  };
}

export function newCounters(): Counters {
  return {
    statements: { count: 0, errors: 0, totalMs: 0 },
    transactions: { count: 0, retries: 0 },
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
      relay: null,
    },
  };
}

/** The public snapshot: a fresh object every call. */
export function snapshot(
  counters: Counters,
  cache: CacheStats | undefined,
  subscriptions: number,
  replicas: ReplicaMetrics | undefined,
  readCache: ReadCacheStats | undefined,
): Metrics {
  return {
    statements: { ...counters.statements },
    transactions: { ...counters.transactions },
    cache: cache === undefined ? null : { ...cache },
    readCache: readCache === undefined ? null : { ...readCache },
    live: {
      subscriptions,
      ...counters.live,
      relay: counters.live.relay === null ? null : { ...counters.live.relay },
    },
    replicas: replicas ?? null,
  };
}
