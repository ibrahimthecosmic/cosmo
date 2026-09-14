// The read cache (specs/read-cache.md): a bounded, per-client store of
// non-live read results whose entries are evicted by the same stale marks
// the live trie produces. The cache issues no statement of its own — it
// registers the footprint a read's compile already recorded, waits to be
// told the answer changed, and throws the entry away when it is.
//
// What an entry holds is the raw rows the driver returned: decode and the
// custom resolvers run per hit, which subscription-index.md already
// measured as the cheaper half to keep, gives every caller its own mutable
// result, and leaves resolver semantics exactly as they were.
import type { TableReg } from './matcher.ts';
import { CosmoError } from './errors.ts';

type Rec = Record<string, unknown>;

/** `cache.reads` (specs/read-cache.md "Knobs"). */
export interface ReadCacheClientOptions {
  /** The ceiling on an entry's life, in ms. Required: an entry that no mark
   * ever reaches must still expire. */
  ttl: number;
  /** Which models may cache — a list, or per-model overrides. A model
   * absent from it never caches. */
  models: readonly string[] | Record<string, boolean | { ttl?: number }>;
  /** Entry cap (LRU), default 1000. */
  maxEntries?: number;
}

/** Resolved and validated form. */
export interface ReadCacheOptions {
  ttl: number;
  /** Per-model TTL; a model absent from it does not cache. */
  models: ReadonlyMap<string, number>;
  maxEntries: number;
}

export interface ReadCacheStats {
  /** Entries held right now. */
  entries: number;
  hits: number;
  misses: number;
  /** Reads whose rows were stored. */
  admitted: number;
  /** Reads the admission rule turned away (a mark landed while they ran, or
   * the transport was not live). */
  refused: number;
  /** Entries a mark killed. */
  evicted: number;
  /** Entries that reached their TTL. */
  expired: number;
  /** Entries dropped wholesale — `$cache.clear()`, or doubt about the
   * stream. */
  cleared: number;
  /** Reads that joined an identical read already in flight. */
  inflight: number;
}

/** What the cache needs from the live engine. Kept to three members so the
 * engine's registration machinery is the only thing the cache knows about
 * it (and so the unit suite can drive it with a fake). */
export interface CacheHost {
  /** Index a footprint's registrations under a fresh id; `evict` is called
   * when a mark reaches them. */
  registerCache(
    tables: ReadonlyMap<string, TableReg>,
    evict: () => void,
  ): number;
  deregisterCache(id: number): void;
  /** Whether the stream is live enough to vouch for an entry. */
  admits(): boolean;
}

interface Entry {
  id: number;
  rows: Rec[];
  /** Epoch ms; `performance.now()`-independent so a long-lived client's
   * entries expire against wall time the same way a TTL is written. */
  expires: number;
}

interface Flight {
  id: number;
  rows: Promise<Rec[]>;
  /** A mark reached the registration while the read was running, so its
   * rows cannot be vouched for (specs/read-cache.md "Admission"). */
  dirty: boolean;
}

export const READ_CACHE_DEFAULTS = { maxEntries: 1000 };

/** Validate `cache.reads` and resolve it against the schema's model keys.
 * Throws `CosmoError` on anything malformed — a cache that silently did
 * nothing because a model was misspelled would be the worst of both. */
export function resolveReadCache(
  options: ReadCacheClientOptions,
  modelKeys: readonly string[],
): ReadCacheOptions {
  const ttl = options.ttl;
  if (!Number.isFinite(ttl) || ttl < 0) {
    throw new CosmoError(
      `cosmo: cache.reads.ttl must be a non-negative number of milliseconds, got ${
        String(ttl)
      }`,
    );
  }
  const maxEntries = options.maxEntries ?? READ_CACHE_DEFAULTS.maxEntries;
  if (!Number.isInteger(maxEntries) || maxEntries < 1) {
    throw new CosmoError(
      `cosmo: cache.reads.maxEntries must be a positive integer, got ${
        String(maxEntries)
      }`,
    );
  }
  const known = new Set(modelKeys);
  const models = new Map<string, number>();
  const add = (key: string, entry: boolean | { ttl?: number }): void => {
    if (!known.has(key)) {
      throw new CosmoError(
        `cosmo: cache.reads.models names ${key}, which is not a model`,
      );
    }
    if (entry === false) return;
    const own = entry === true ? ttl : entry.ttl ?? ttl;
    if (!Number.isFinite(own) || own < 0) {
      throw new CosmoError(
        `cosmo: cache.reads.models.${key}.ttl must be a non-negative number of milliseconds, got ${
          String(own)
        }`,
      );
    }
    // `ttl: 0` disables the model, the way `keyedRefreshCap: 0` does.
    if (own > 0) models.set(key, own);
  };
  if (Array.isArray(options.models)) {
    for (const key of options.models) add(key, true);
  } else {
    for (const [key, entry] of Object.entries(options.models as Rec)) {
      add(key, entry as boolean | { ttl?: number });
    }
  }
  return { ttl, models, maxEntries };
}

export class ReadCache {
  private readonly options: ReadCacheOptions;
  private readonly host: CacheHost;
  /** LRU order: least recently used first (Map insertion order). */
  private readonly entries = new Map<string, Entry>();
  private readonly flights = new Map<string, Flight>();
  /** Reverse index for eviction: a mark names a registration id. */
  private readonly byId = new Map<number, string>();
  /** One warning per client, not one per read. */
  private faulted = false;
  readonly stats: ReadCacheStats = {
    entries: 0,
    hits: 0,
    misses: 0,
    admitted: 0,
    refused: 0,
    evicted: 0,
    expired: 0,
    cleared: 0,
    inflight: 0,
  };

  constructor(options: ReadCacheOptions, host: CacheHost) {
    this.options = options;
    this.host = host;
  }

  /** The TTL this model caches under, or undefined when it does not. */
  ttlFor(modelKey: string): number | undefined {
    return this.options.models.get(modelKey);
  }

  /** A hit's rows, or undefined. An entry past its TTL dies here rather
   * than on a timer: nothing else is watching it, and a cache nobody reads
   * should cost nothing. */
  private take(key: string): Rec[] | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    if (entry.expires <= Date.now()) {
      this.drop(key, entry);
      this.stats.expired++;
      return undefined;
    }
    // LRU touch.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.rows;
  }

  /** One cached read. `tables` and `exec` are only called on a miss, so a
   * hit costs the key and nothing else. */
  async read(
    key: string,
    ttl: number,
    tables: () => ReadonlyMap<string, TableReg>,
    exec: () => Promise<Rec[]>,
  ): Promise<Rec[]> {
    const hit = this.take(key);
    if (hit !== undefined) {
      this.stats.hits++;
      return hit;
    }
    this.stats.misses++;
    // Single flight: an expiring hot key must not start N identical
    // statements (specs/read-cache.md "Single flight").
    const joined = this.flights.get(key);
    if (joined !== undefined) {
      this.stats.inflight++;
      return await joined.rows;
    }
    // Registered BEFORE the statement is dispatched, so every commit after
    // this read's snapshot either lands as a mark while it runs (dirty, and
    // refused) or evicts the entry once it is admitted. That ordering is
    // what makes admission sound without a snapshot on the wire.
    const holder: { flight?: Flight } = {};
    const id = this.host.registerCache(tables(), () => {
      const flight = holder.flight;
      if (flight !== undefined) flight.dirty = true;
      this.evict(id);
    });
    this.byId.set(id, key);
    let settle!: (rows: Rec[]) => void;
    let fail!: (error: unknown) => void;
    const rows = new Promise<Rec[]>((resolve, reject) => {
      settle = resolve;
      fail = reject;
    });
    const flight: Flight = { id, rows, dirty: false };
    holder.flight = flight;
    this.flights.set(key, flight);
    let result: Rec[];
    try {
      result = await exec();
    } catch (error) {
      // Nothing is admitted for a statement that failed: an error is not an
      // answer.
      this.flights.delete(key);
      this.release(id);
      fail(error);
      throw error;
    }
    this.flights.delete(key);
    if (flight.dirty || !this.host.admits()) {
      this.stats.refused++;
      this.release(id);
    } else {
      this.store(key, { id, rows: result, expires: Date.now() + ttl });
      this.stats.admitted++;
    }
    settle(result);
    return result;
  }

  private store(key: string, entry: Entry): void {
    const previous = this.entries.get(key);
    // deno-coverage-ignore-start -- a second admission for a live key needs
    // the entry to be admitted while this read's own flight held the key,
    // which the single-flight map prevents.
    if (previous !== undefined) this.drop(key, previous);
    // deno-coverage-ignore-stop
    this.entries.set(key, entry);
    this.stats.entries = this.entries.size;
    while (this.entries.size > this.options.maxEntries) {
      const oldest = this.entries.keys().next().value!;
      const victim = this.entries.get(oldest)!;
      this.drop(oldest, victim);
      this.stats.evicted++;
    }
  }

  /** Forget one entry and its registration. */
  private drop(key: string, entry: Entry): void {
    this.entries.delete(key);
    this.release(entry.id);
    this.stats.entries = this.entries.size;
  }

  private release(id: number): void {
    this.byId.delete(id);
    this.host.deregisterCache(id);
  }

  /** A mark reached this registration. */
  private evict(id: number): void {
    const key = this.byId.get(id);
    // The registration outlives the entry for as long as a flight holds it;
    // the flight's own `dirty` carries the verdict in that window.
    if (key === undefined) return;
    const entry = this.entries.get(key);
    if (entry === undefined) return;
    this.drop(key, entry);
    this.stats.evicted++;
  }

  /** The transport could not be established, or does not cover what the
   * cache registered: the store empties and says so once. Reads go on
   * uncached — the cache is a latency feature and switches itself off
   * rather than lower its promise (specs/read-cache.md). */
  fault(error: Error): void {
    this.clear();
    if (this.faulted) return;
    this.faulted = true;
    console.warn(
      `cosmo: read cache disabled — ${error.message}. Reads run uncached until the replication stream is available.`,
    );
  }

  /** Everything goes: `$cache.clear()`, or doubt about the stream
   * (specs/read-cache.md "Doubt clears the store"). Reads in flight are
   * marked so they cannot admit what they were about to. */
  clear(): void {
    for (const [key, entry] of this.entries) this.drop(key, entry);
    for (const flight of this.flights.values()) flight.dirty = true;
    this.stats.cleared++;
    this.stats.entries = 0;
  }
}
