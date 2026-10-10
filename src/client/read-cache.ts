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
import type { Warn } from './warnings.ts';
import { monotonicNow, wallNow } from '../runtime/timers.ts';

type Rec = Record<string, unknown>;

/** `cache.reads` (specs/read-cache.md "Knobs"). */
export interface ReadCacheClientOptions {
  /** The ceiling on an entry's life, in ms. Required: an entry that no mark
   * ever reaches must still expire. */
  ttl: number;
  /** Which models may cache — a list, or per-model overrides. A model
   * absent from it never caches. A model's own `maxBytes` is a ceiling on
   * what its entries may hold, never a reservation: it stops one model
   * crowding out the rest, and the store-wide bound still applies. */
  models:
    | readonly string[]
    | Record<string, boolean | ReadCacheModelOptions>;
  /** Entry cap (LRU), default 1000. */
  maxEntries?: number;
  /** Ceiling on the estimated bytes the store holds, default 64 MiB. The
   * count is the cheap bound; this is the one that means the same thing
   * for every row shape. `0` removes it and leaves `maxEntries` alone. */
  maxBytes?: number;
}

/** One model's overrides in `cache.reads.models`. */
export interface ReadCacheModelOptions {
  ttl?: number;
  /** Ceiling on the estimated bytes this model's entries hold, LRU within
   * the model. `0` (the default) leaves only the store-wide bound. */
  maxBytes?: number;
}

/** Resolved and validated form. */
export interface ReadCacheOptions {
  ttl: number;
  /** Per-model TTL; a model absent from it does not cache. */
  models: ReadonlyMap<string, number>;
  /** Per-model byte ceilings; a model absent from it has none. */
  modelBytes: ReadonlyMap<string, number>;
  maxEntries: number;
  /** `0` when the byte bound is off. */
  maxBytes: number;
}

export interface ReadCacheStats {
  /** Entries held right now. */
  entries: number;
  /** Estimated bytes those entries retain (specs/read-cache.md
   * "Bounds") — the gauge `maxBytes` is compared against. */
  bytes: number;
  hits: number;
  misses: number;
  /** Reads whose rows were stored. */
  admitted: number;
  /** Reads the admission rule turned away (a mark landed while they ran, or
   * the transport was not live). */
  refused: number;
  /** Entries a mark killed, plus entries the bounds pushed out. */
  evicted: number;
  /** Reads whose rows alone exceeded `maxBytes` (the store's or their
   * model's), so holding them would have emptied it to store one answer. */
  oversized: number;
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
   * when a mark reaches them. `acknowledged`, when not null, is what the
   * statement must wait for: a matching relay holding the registration
   * (B435). */
  registerCache(
    tables: ReadonlyMap<string, TableReg>,
    evict: () => void,
  ): { id: number; acknowledged: Promise<void> | null };
  deregisterCache(id: number): void;
  /** Whether the stream is live enough to vouch for an entry. */
  admits(): boolean;
  /** The client's warnings (warnings.ts). */
  warn: Warn;
}

interface Entry {
  id: number;
  /** The model's byte ceiling, when it has one. */
  bucket: Bucket | undefined;
  rows: Rec[];
  /** `estimateBytes(rows)`, taken once at admission: the rows are never
   * mutated afterwards (a hit copies), so the figure cannot go stale. */
  bytes: number;
  /** The TTL's end on both clocks (B305), and the entry expires when
   * either says so: the monotonic one is immune to a step of the host clock
   * (an NTP step back kept an entry alive past its TTL), the wall one keeps
   * ageing an entry while the host is suspended, when Linux's monotonic
   * clock stops. */
  expires: number;
  expiresWall: number;
}

/** One model's share of the store under its own `maxBytes`: the ceiling,
 * what its entries hold, and their LRU order — kept beside the store's so
 * the victim is found without a scan. */
interface Bucket {
  cap: number;
  bytes: number;
  entries: Map<string, Entry>;
}

interface Flight {
  id: number;
  rows: Promise<Rec[]>;
  /** A mark reached the registration while the read was running, so its
   * rows cannot be vouched for (specs/read-cache.md "Admission"). Set by
   * `spoil`, which also ends a wait on `acknowledged`. */
  dirty: boolean;
  spoil: () => void;
  spoiled: Promise<void>;
  /** The registration's acknowledgement the statement waits for. */
  acknowledged: Promise<void> | null;
  /** Readers still waiting on it. One without a signal never leaves. */
  waiters: number;
  /** The statement's own signal: aborted once every waiter has left, and by
   * nothing else — no reader's abort reaches another reader (B170). */
  abandon: AbortController;
}

export const READ_CACHE_DEFAULTS = {
  maxEntries: 1000,
  maxBytes: 64 * 1024 * 1024,
};

/** Validate `cache.reads` and resolve it against the schema's model keys.
 * Throws `CosmoError` on anything malformed — a cache that silently did
 * nothing because a model was misspelled would be the worst of both. */
export function resolveReadCache(
  options: ReadCacheClientOptions,
  modelKeys: readonly string[],
): ReadCacheOptions {
  const ttl = options.ttl;
  if (!Number.isFinite(ttl) || ttl < 0) {
    throw new CosmoError({
      reason: 'invalid-option',
      message:
        `cosmo: cache.reads.ttl must be a non-negative number of milliseconds, got ${
          String(ttl)
        }`,
    });
  }
  const maxEntries = options.maxEntries ?? READ_CACHE_DEFAULTS.maxEntries;
  if (!Number.isInteger(maxEntries) || maxEntries < 1) {
    throw new CosmoError({
      reason: 'invalid-option',
      message: `cosmo: cache.reads.maxEntries must be a positive integer, got ${
        String(maxEntries)
      }`,
    });
  }
  const maxBytes = options.maxBytes ?? READ_CACHE_DEFAULTS.maxBytes;
  if (!Number.isInteger(maxBytes) || maxBytes < 0) {
    throw new CosmoError({
      reason: 'invalid-option',
      message:
        `cosmo: cache.reads.maxBytes must be a non-negative integer, got ${
          String(maxBytes)
        }`,
    });
  }
  const known = new Set(modelKeys);
  const models = new Map<string, number>();
  const modelBytes = new Map<string, number>();
  const add = (key: string, entry: boolean | ReadCacheModelOptions): void => {
    if (!known.has(key)) {
      throw new CosmoError({
        reason: 'invalid-option',
        message: `cosmo: cache.reads.models names ${key}, which is not a model`,
      });
    }
    if (entry === false) return;
    const own = entry === true ? ttl : entry.ttl ?? ttl;
    if (!Number.isFinite(own) || own < 0) {
      throw new CosmoError({
        reason: 'invalid-option',
        message:
          `cosmo: cache.reads.models.${key}.ttl must be a non-negative number of milliseconds, got ${
            String(own)
          }`,
      });
    }
    const bytes = entry === true ? 0 : entry.maxBytes ?? 0;
    if (!Number.isInteger(bytes) || bytes < 0) {
      throw new CosmoError({
        reason: 'invalid-option',
        message:
          `cosmo: cache.reads.models.${key}.maxBytes must be a non-negative integer, got ${
            String(bytes)
          }`,
      });
    }
    // `ttl: 0` disables the model, the way `keyedRefreshCap: 0` does.
    if (own === 0) return;
    models.set(key, own);
    if (bytes > 0) modelBytes.set(key, bytes);
  };
  if (Array.isArray(options.models)) {
    for (const key of options.models) add(key, true);
  } else {
    for (const [key, entry] of Object.entries(options.models as Rec)) {
      add(key, entry as boolean | ReadCacheModelOptions);
    }
  }
  return { ttl, models, modelBytes, maxEntries, maxBytes };
}

/** Rows sampled to size an entry: a result set is homogeneous by
 * construction — one statement, one projection — so a stride across it
 * prices the whole thing without walking it. The stride (rather than the
 * head) is what keeps a page whose last rows carry the big jsonb honest. */
const SAMPLE_ROWS = 16;

/** What holding a value costs, in bytes, by kind. These are V8's own sizes
 * under pointer compression, calibrated against measured retained heap in
 * `bench/sizes.ts` ("Read-cache entries"): every shape there — ints, text,
 * dates, bigints, bytea, json, arrays, nulls — lands within 0.88–1.15× of
 * what holding it actually costs, and the estimate errs high on most of
 * them, which is the safe direction for a bound.
 *
 * Property *keys* are not charged: a result set's rows share one hidden
 * class, so the names are paid for once by the shape, not per row. That is
 * what `PROPERTY` (a slot, not a slot plus a name) is. */
const OBJECT_BASE = 64;
const PROPERTY = 8;
const ARRAY_BASE = 72;
const SLOT = 8;
const STRING_BASE = 16;
const HEAP_NUMBER = 16;
const BIG_INT = 24;
const DATE = 80;
/** A view plus its backing store's own header. The store itself lives
 * outside the JS heap, which is exactly why a count-based bound never saw
 * it: `bytea` is the column that makes `maxEntries` meaningless. */
const TYPED_ARRAY = 224;

/** The largest integer V8 keeps inline as a Smi (31-bit, pointer
 * compression). Above it a number is a heap allocation like any other. */
const SMI_MAX = 2 ** 30;

const align8 = (n: number): number => (n + 7) & ~7;

/** The retained cost of one driver value. Driver rows come off the wire —
 * primitives, `Date`, byte arrays, and json through `JSON.parse` — so the
 * walk is over an acyclic structure by construction and needs no seen-set. */
function sizeOf(value: unknown): number {
  if (value === null || value === undefined) return 0;
  switch (typeof value) {
    // A boolean is a singleton the slot already points at.
    case 'boolean':
      return 0;
    case 'number':
      return Number.isInteger(value) && value >= -SMI_MAX && value < SMI_MAX
        ? 0
        : HEAP_NUMBER;
    case 'bigint':
      return BIG_INT;
    case 'string':
      return align8(STRING_BASE + value.length);
    case 'object':
      break;
    // Nothing the driver parses lands here; a caller's own fake might.
    default:
      return HEAP_NUMBER;
  }
  if (value instanceof Date) return DATE;
  if (ArrayBuffer.isView(value)) return TYPED_ARRAY + value.byteLength;
  if (Array.isArray(value)) {
    let total = ARRAY_BASE + SLOT * value.length;
    for (const element of value) total += sizeOf(element);
    return total;
  }
  let total = OBJECT_BASE;
  for (const key of Object.keys(value)) {
    total += PROPERTY + sizeOf((value as Record<string, unknown>)[key]);
  }
  return total;
}

/** What an entry's rows cost to hold (specs/read-cache.md "Bounds"). */
export function estimateBytes(rows: Record<string, unknown>[]): number {
  const count = rows.length;
  const spine = ARRAY_BASE + SLOT * count;
  if (count === 0) return spine;
  const stride = Math.ceil(count / SAMPLE_ROWS);
  let sampled = 0;
  let total = 0;
  for (let i = 0; i < count; i += stride) {
    total += sizeOf(rows[i]);
    sampled++;
  }
  return spine + Math.round((total / sampled) * count);
}

export class ReadCache {
  private readonly options: ReadCacheOptions;
  private readonly host: CacheHost;
  /** LRU order: least recently used first (Map insertion order). */
  private readonly entries = new Map<string, Entry>();
  private readonly flights = new Map<string, Flight>();
  /** Reverse index for eviction: a mark names a registration id. */
  private readonly byId = new Map<number, string>();
  /** Per-model byte ceilings, by model key. */
  private readonly buckets = new Map<string, Bucket>();
  /** One warning per client, not one per read. */
  private faulted = false;
  /** The sum of the held entries' estimates; mirrored into `stats.bytes`
   * so a metrics read costs nothing. */
  private bytes = 0;
  readonly stats: ReadCacheStats = {
    entries: 0,
    bytes: 0,
    hits: 0,
    misses: 0,
    admitted: 0,
    refused: 0,
    evicted: 0,
    oversized: 0,
    expired: 0,
    cleared: 0,
    inflight: 0,
  };

  constructor(options: ReadCacheOptions, host: CacheHost) {
    this.options = options;
    this.host = host;
    for (const [model, cap] of options.modelBytes) {
      this.buckets.set(model, { cap, bytes: 0, entries: new Map() });
    }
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
    if (entry.expires <= monotonicNow() || entry.expiresWall <= wallNow()) {
      this.drop(key, entry);
      this.stats.expired++;
      return undefined;
    }
    // LRU touch, in the model's order too.
    this.entries.delete(key);
    this.entries.set(key, entry);
    if (entry.bucket !== undefined) {
      entry.bucket.entries.delete(key);
      entry.bucket.entries.set(key, entry);
    }
    return entry.rows;
  }

  /** One cached read. `tables` and `exec` are only called on a miss, so a
   * hit costs the key and nothing else. `model` names the byte ceiling the
   * entry counts against, if its model has one. `signal` is this reader's
   * own: it withdraws this reader, and the shared statement runs under the
   * flight's signal `exec` is handed (specs/read-cache.md "Single
   * flight"). */
  async read(
    key: string,
    ttl: number,
    tables: () => ReadonlyMap<string, TableReg>,
    exec: (signal: AbortSignal) => Promise<Rec[]>,
    model?: string,
    signal?: AbortSignal,
  ): Promise<Rec[]> {
    // An aborted read answers nothing, a hit included.
    signal?.throwIfAborted();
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
      return await this.wait(key, joined, signal);
    }
    // Registered BEFORE the statement is dispatched, so every commit after
    // this read's snapshot either lands as a mark while it runs (dirty, and
    // refused) or evicts the entry once it is admitted. That ordering is
    // what makes admission sound without a snapshot on the wire.
    const holder: { flight?: Flight } = {};
    const { id, acknowledged } = this.host.registerCache(tables(), () => {
      holder.flight?.spoil();
      this.evict(id);
    });
    this.byId.set(id, key);
    let settle!: (rows: Rec[]) => void;
    let fail!: (error: unknown) => void;
    const rows = new Promise<Rec[]>((resolve, reject) => {
      settle = resolve;
      fail = reject;
    });
    // A flight nobody joined still rejects when the statement fails; without
    // a handler of its own that rejection is unhandled (a process crash under
    // Node's default policy). Joiners await `flight.rows` themselves, so they
    // still see the error (specs/read-cache.md "Single flight").
    rows.catch(() => {});
    let spoiled!: () => void;
    const flight: Flight = {
      id,
      rows,
      dirty: false,
      spoil: () => {
        flight.dirty = true;
        spoiled();
      },
      spoiled: new Promise<void>((resolve) => spoiled = resolve),
      acknowledged,
      waiters: 0,
      abandon: new AbortController(),
    };
    holder.flight = flight;
    this.flights.set(key, flight);
    // This reader waits like any joiner; the statement is the flight's.
    const mine = this.wait(key, flight, signal);
    // What throws past the statement (admission) fails the flight too.
    this.fly(key, flight, ttl, model, exec, settle, fail).catch(fail);
    return await mine;
  }

  /** Wait on a flight as one reader: its rows, or this reader's own abort
   * reason. The last reader to leave abandons the flight — the statement
   * is cancelled, and the key is free for the next read at once, which
   * starts a flight of its own rather than joining one that is failing. */
  private wait(
    key: string,
    flight: Flight,
    signal: AbortSignal | undefined,
  ): Promise<Rec[]> {
    flight.waiters++;
    if (signal === undefined) return flight.rows;
    return new Promise<Rec[]>((resolve, reject) => {
      const onAbort = () => {
        reject(signal.reason);
        if (--flight.waiters > 0) return;
        // Nobody is left to answer, and the key may already be a newer
        // flight's: whatever this one returns late is not admitted.
        flight.spoil();
        this.land(key, flight);
        flight.abandon.abort(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      flight.rows.then((rows) => {
        signal.removeEventListener('abort', onAbort);
        resolve(rows);
      }, (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      });
    });
  }

  /** Give a flight's key up. An abandoned flight gave it up already,
   * perhaps to a newer flight, which keeps it. */
  private land(key: string, flight: Flight): void {
    if (this.flights.get(key) === flight) this.flights.delete(key);
  }

  /** Run a flight's statement and settle it: admit the rows or refuse
   * them, then hand them to every reader still waiting. */
  private async fly(
    key: string,
    flight: Flight,
    ttl: number,
    model: string | undefined,
    exec: (signal: AbortSignal) => Promise<Rec[]>,
    settle: (rows: Rec[]) => void,
    fail: (error: unknown) => void,
  ): Promise<void> {
    const { id } = flight;
    // A matching relay holds the registration before the statement takes
    // its snapshot, or a commit it decoded first is marked for nobody
    // (B435). Doubt ends the wait — the rows are refused whatever they are,
    // and the readers still get them.
    if (flight.acknowledged !== null) {
      await Promise.race([flight.acknowledged, flight.spoiled]);
    }
    // The stream was live when the statement went out: a read sent before
    // it was can miss a commit no stream carried (B435).
    const vouched = this.host.admits();
    let result: Rec[];
    try {
      result = await exec(flight.abandon.signal);
    } catch (error) {
      // Nothing is admitted for a statement that failed: an error is not an
      // answer.
      this.land(key, flight);
      this.release(id);
      fail(error);
      return;
    }
    this.land(key, flight);
    const bytes = estimateBytes(result);
    const bucket = model === undefined ? undefined : this.buckets.get(model);
    if (flight.dirty || !vouched || !this.host.admits()) {
      this.stats.refused++;
      this.release(id);
    } else if (this.overBytes(bytes, bucket)) {
      // Holding it would evict every other entry and still not fit, so
      // the store would end up empty and holding one answer. Refuse it and
      // say which bound did it; the read itself is unaffected.
      this.stats.oversized++;
      this.release(id);
    } else {
      this.store(key, {
        id,
        bucket,
        rows: result,
        bytes,
        expires: monotonicNow() + ttl,
        expiresWall: wallNow() + ttl,
      });
      this.stats.admitted++;
    }
    settle(result);
  }

  /** Whether one entry's estimate alone is more than the byte bound
   * allows the whole store — or its model's share — to hold. */
  private overBytes(bytes: number, bucket: Bucket | undefined): boolean {
    if (bucket !== undefined && bytes > bucket.cap) return true;
    return this.options.maxBytes > 0 && bytes > this.options.maxBytes;
  }

  private store(key: string, entry: Entry): void {
    const previous = this.entries.get(key);
    // deno-coverage-ignore-start -- a second admission for a live key needs
    // the entry to be admitted while this read's own flight held the key,
    // which the single-flight map prevents.
    if (previous !== undefined) this.drop(key, previous);
    // deno-coverage-ignore-stop
    this.entries.set(key, entry);
    this.bytes += entry.bytes;
    const bucket = entry.bucket;
    if (bucket !== undefined) {
      bucket.entries.set(key, entry);
      bucket.bytes += entry.bytes;
      // The model's ceiling first, and only among its own entries: another
      // model's entries are never the price of this one's growth.
      while (bucket.bytes > bucket.cap) {
        const oldest = bucket.entries.keys().next().value!;
        this.drop(oldest, bucket.entries.get(oldest)!);
        this.stats.evicted++;
      }
    }
    this.account();
    // Every bound evicts the same way — least recently used first. The
    // entry just stored can never be the victim: `overBytes` refused it if
    // it could not fit, so each loop reaches its bound before it reaches
    // the newest key (specs/read-cache.md "Bounds").
    while (
      this.entries.size > this.options.maxEntries ||
      (this.options.maxBytes > 0 && this.bytes > this.options.maxBytes)
    ) {
      const oldest = this.entries.keys().next().value!;
      const victim = this.entries.get(oldest)!;
      this.drop(oldest, victim);
      this.stats.evicted++;
    }
  }

  /** Mirror the store's size into the stats object. */
  private account(): void {
    this.stats.entries = this.entries.size;
    this.stats.bytes = this.bytes;
  }

  /** Forget one entry and its registration. */
  private drop(key: string, entry: Entry): void {
    this.entries.delete(key);
    this.release(entry.id);
    this.bytes -= entry.bytes;
    if (entry.bucket !== undefined) {
      entry.bucket.entries.delete(key);
      entry.bucket.bytes -= entry.bytes;
    }
    this.account();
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
    this.host.warn(
      'read-cache-disabled',
      `read cache disabled — ${error.message}. Reads run uncached until the replication stream is available.`,
      error,
    );
  }

  /** Everything goes: `$cache.clear()`, or doubt about the stream
   * (specs/read-cache.md "Doubt clears the store"). Reads in flight are
   * marked so they cannot admit what they were about to. */
  clear(): void {
    for (const [key, entry] of this.entries) this.drop(key, entry);
    for (const flight of this.flights.values()) flight.spoil();
    this.stats.cleared++;
    this.bytes = 0;
    this.account();
  }
}
