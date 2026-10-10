// The live-query engine (specs/subscriptions.md): owns the registration
// index, consumes the fork's transaction stream, buffers candidates per
// (sub)transaction until commit, and paces refreshes with a trailing-edge
// throttle under a per-client concurrency cap. The consumer path never
// awaits I/O and never runs SQL — pure in-memory marking — so it cannot
// trigger the replication stream's head-of-line blocking.
import type {
  RelationInfo,
  Sql,
  TransactionChange,
  TransactionInfo,
} from 'postgres';
import type { Counters } from './metrics.ts';
import { CosmoError } from './errors.ts';
import type { RuntimeSchema } from './schema.ts';
import type { SelfWriteImages } from './execute.ts';
import type { EqPredicate } from './footprint.ts';
import { tableKey } from './footprint.ts';
import { encodeRegistration } from './registration.ts';
import { markOf, type WireMark } from './wire.ts';
import type { Transport } from './transport.ts';

type Rec = Record<string, unknown>;
import {
  buildTableInfos,
  matchChange,
  type TableInfo,
  type TableReg,
  type WireRowChange,
} from './matcher.ts';
import { TableTrie } from './trie.ts';
import {
  covers,
  Marks,
  parseSnapshot,
  type Snapshot,
  visibleIn,
} from './snapshot.ts';
import { isConnectionError, parseLsn, refusedAtConnect } from './replicas.ts';
import type { Warn } from './warnings.ts';
import { unpublishedGenerated } from './verify.ts';
import { captureContext } from '../runtime/async-context.ts';
import {
  clearInterval,
  clearTimeout,
  setInterval,
  setTimeout,
  wallNow,
} from '../runtime/timers.ts';

/** What the engine needs from a live subscription. The surface object owns
 * compilation and emission; the engine owns pacing and invalidation. */
/** What the engine needs to index something and tell it a change landed:
 * a subscription and a read-cache entry (specs/read-cache.md) are both
 * this, and the trie, the transport's watch set and a matching relay's
 * registration are shared between them. */
export interface Registration {
  readonly id: number;
  /** Registration by table key — swapped wholesale on patch()/page moves. */
  tables: ReadonlyMap<string, TableReg>;
}

export interface LiveQuery extends Registration {
  /** Trailing-edge window in ms (per-subscription override or the client
   * default). */
  readonly throttle: number;
  /** Run the compiled statement once and emit. Resolves false on failure
   * (the engine leaves the query stale and retries after a backed-off
   * window, `retryDelay`). Never throws. */
  refresh(settled: () => boolean): Promise<boolean>;
  /** The last failed refresh cannot succeed by waiting (B399: past the
   * JSON transport's cap). The engine then does not retry on its own: a new
   * stale mark — a write that may have shrunk the result —, a patch, a page
   * move or reload() runs it again. */
  readonly futile?: boolean;
  /** Transport-level failure (replication stream error, publication
   * missing) — emitted as an `error` event; never terminal by itself. */
  transportError(error: Error): void;
}

interface QueryState {
  query: LiveQuery;
  /** Pending trailing-edge window. */
  timer: ReturnType<typeof setTimeout> | undefined;
  /** A refresh is running or queued for a slot. */
  running: boolean;
  /** Stale marks not yet answered by a refresh: what the next window will
   * answer, or — while running — marks that landed during the refresh,
   * pruned against its snapshot when the rows arrive; whatever survives
   * starts a new window (specs/subscriptions.md "Redundant marks"). */
  pending: Marks;
  /** The marks the in-flight refresh answers (moved out of `pending` when
   * the refresh began): their neutrality decides count reuse. */
  causes: Marks;
  /** The snapshot of the last refresh statement that returned rows, or null
   * before the first: a mark from a transaction it saw is redundant. */
  snapshot: Snapshot | null;
  /** A refresh statement is in flight and its result has not yet resynced
   * the membership registrations (specs/subscription-membership.md "The
   * race"): changes on the tables where this query holds membership
   * conjuncts route to it at the floor until the resync lands. */
  exposed: boolean;
  /** Registration swaps a matching relay has not acknowledged yet
   * (specs/relay-membership.md): until it holds the new key set, the old
   * one is what it matches with, so the window stays open. Always 0 on a
   * transport that does not register. */
  unacked: number;
  /** Consecutive failed refreshes (B149): each doubles the wait before the
   * next attempt (`retryDelay`). A success resets it, and so does a new
   * query (swap). */
  failures: number;
  /** An explicit ask (reload, navigation, patch) arrived while a refresh
   * was running (B198): the refresh's end launches the next one at once
   * instead of opening a window — the ask is "now", and a `data` listener
   * that pages on is the common caller. */
  asked: boolean;
}

/** The ceiling of a failing subscription's retry wait (B149). */
export const RETRY_CEILING = 30_000;

/** The wait before a refresh: the query's window, or — after `failures`
 * consecutive failed refreshes — `window × 2^(failures−1)`, the window
 * floored at 100 ms, capped at 30 s (specs/subscriptions.md "Retry
 * backoff"). A refresh that exceeds a server `statement_timeout` failed
 * every window, forever, at the load the timeout was meant to shed. */
export function retryDelay(throttle: number, failures: number): number {
  if (failures === 0) return throttle;
  return Math.min(
    Math.max(throttle, 100) * 2 ** (failures - 1),
    RETRY_CEILING,
  );
}

/** One (sub)transaction's pending verdict for one query: whether every change
 * so far left its count alone, and the rows they named while every one of
 * them named a row (specs/subscriptions.md "Keyed refresh"). */
interface Buffered {
  neutral: boolean;
  keys: Set<string> | null;
}

/** One table's registration change from a membership resync: the merged
 * registration to index, and the registration the query falls back to while
 * exposed (its static conjuncts only) — null when the table carries no
 * membership conjunct any more. */
export interface RegChange {
  reg: TableReg;
  floor: TableReg | null;
  /** The membership conjuncts `reg` adds to `floor` — what a matching relay
   * is told (specs/relay-membership.md); absent exactly when `floor` is
   * null (the table has no membership any more). */
  dyn?: EqPredicate[];
}

export interface LiveOptions {
  /** Max concurrent refreshes per client (the per-query window lives on
   * LiveQuery.throttle). */
  concurrency: number;
  /** Publication name the CLI provisioned (specs/cli.md). */
  publication: string;
  /** Where committed transactions come from: the fork's stream on this
   * client's own slot, or a relay (specs/relay.md). */
  transport: Transport;
  /** The client's counters (specs/observability.md). */
  counters: Counters;
  /** The client's warnings (warnings.ts). */
  warn: Warn;
  /** How often, in ms, the publication's coverage of the watched tables is
   * read again (B263); `0` never. */
  publicationCheck: number;
}

/** Registration ids. Subscriptions and read-cache entries share one space:
 * the engine indexes both in the same tries, and a mark names an id. */
let liveId = 1;

export function nextLiveId(): number {
  return liveId++;
}

export const LIVE_DEFAULTS = {
  throttle: 1000,
  concurrency: 8,
  membershipCap: 256,
  selfWriteCap: 256,
  keyedRefreshCap: 1000,
  publicationCheck: 30_000,
};

/** Turn one committed statement's images for one table into wire-shaped
 * changes (specs/subscription-selfwrite.md "Routing"): inserts and deletes
 * as they are; `new`/`old` paired by the key columns into updates (an
 * unpaired post-image is an insert, an orphaned pre-image a delete — a key
 * changed); post-images without a pre-image as updates whose old side is
 * the empty object, which every consumer reads as doubt. Pure; exported for
 * the unit suite. */
export function imageChanges(
  images: readonly SelfWriteImages[],
  relation: RelationInfo,
): WireRowChange[] {
  const changes: WireRowChange[] = [];
  const push = (
    command: WireRowChange['command'],
    row: Rec,
    old: Rec | null,
  ) => changes.push({ command, row, old, relation, xid: 0 });
  const olds = new Map<string, Rec>();
  for (const image of images) {
    if (image.rows === 'over') continue; // the caller floored the table
    if (image.kind === 'old') {
      for (const row of image.rows) olds.set(keyOf(image.key, row), row);
    }
  }
  for (const image of images) {
    if (image.rows === 'over') continue;
    for (const row of image.rows) {
      switch (image.kind) {
        case 'ins':
          push('insert', row, null);
          break;
        case 'del':
          push('delete', row, null);
          break;
        case 'upd':
          push('update', row, {});
          break;
        case 'new': {
          const key = keyOf(image.key, row);
          const old = olds.get(key);
          if (old === undefined) push('insert', row, null);
          else {
            olds.delete(key);
            push('update', row, old);
          }
          break;
        }
      }
    }
  }
  for (const old of olds.values()) push('delete', old, null);
  return changes;
}

function keyOf(key: readonly string[], row: Rec): string {
  return JSON.stringify(key.map((column) => row[column]));
}

/** The stream failures that are settings or grants, in words that name the
 * fix (B153); undefined for anything retrying may cure. The server said
 * `logical decoding requires "wal_level" >= "logical"` once, raw, and a
 * role without REPLICATION heard "reconnecting" forever. */
export function setupError(error: Error): CosmoError | undefined {
  const { code } = error as { code?: unknown };
  if (code === '55000' && /wal_level/.test(error.message)) {
    return new CosmoError({
      reason: 'server-setup',
      message:
        `cosmo: live queries cannot stream: the server runs without logical decoding (${error.message}) — set wal_level = logical and restart the server (ALTER SYSTEM SET wal_level = logical; on Amazon RDS / Aurora the parameter group's rds.logical_replication = 1; on Cloud SQL the cloudsql.logical_decoding flag), see docs/deployment/poolers.md "Live queries on the server"`,
      cause: error,
    });
  }
  if (code === '42501' && /WAL sender|replication/i.test(error.message)) {
    return new CosmoError({
      reason: 'server-setup',
      message:
        `cosmo: live queries cannot stream: the database role may not open a replication connection (${error.message}) — grant it (ALTER ROLE <role> REPLICATION), or run a relay that streams for the app (docs/relay/running.md)`,
      cause: error,
    });
  }
  return undefined;
}

/** A stream start that failed for a reason that passes on its own, in
 * cosmo's words: every replication slot taken by other consumers, until one
 * frees (B382), or a server or network that is short of a walsender or lost
 * the connection (B394). The engine retries these in the background.
 * Undefined for a failure that repeats until someone acts (a missing
 * publication): the next subscribe asks again. */
export function transientSetup(error: Error): CosmoError | undefined {
  const { code } = error as { code?: unknown };
  if (code === '53400') {
    return new CosmoError({
      reason: 'live-stream',
      message:
        `cosmo: live queries cannot stream: every replication slot is in use (${error.message}) — other consumers hold them all (pg_replication_slots lists them); cosmo retries in the background and takes the next one freed. Raise max_replication_slots, or run a relay (docs/relay/running.md) so many apps share one slot`,
      cause: error,
    });
  }
  // A refused login or a missing database (B414) is a connection error,
  // but not one that passes by itself: the next subscribe asks again.
  if (
    code === '53300' || (isConnectionError(error) && !refusedAtConnect(error))
  ) {
    return new CosmoError({
      reason: 'live-stream',
      message:
        `cosmo: replication stream lost (${error.message}) — reconnecting; live results lag until the stream is back`,
      cause: error,
    });
  }
  return undefined;
}

export class LiveEngine {
  private readonly sql: Sql;
  private readonly options: LiveOptions;
  /** matcher.ts#matchChange's drift warning, once per table. */
  private readonly drift = (text: string) =>
    this.options.warn('replica-identity-drift', text);
  private readonly infos: Map<string, TableInfo>;
  private readonly schema: RuntimeSchema;
  private readonly byId = new Map<number, QueryState>();
  /** Per-table predicate tries (specs/subscription-index.md): routing
   * pre-filters, each holding its table's registrations. */
  private readonly byTable = new Map<string, TableTrie>();
  /** Per table, the queries holding membership conjuncts there with their
   * exposure floor (specs/subscription-membership.md): consumed changes
   * route to the exposed ones regardless of the trie. */
  private readonly floors = new Map<string, Map<number, TableReg>>();
  private transport: Promise<void> | undefined;
  /** Publishable model tables the publication lacked when last checked
   * (empty for `FOR ALL TABLES`) — specs/relay.md "Step 1". */
  private missing = new Set<string>();
  /** The publication is a table list, so membership can be lost: a table
   * dropped and recreated leaves it (specs/subscriptions.md "Schema drift
   * while live"). */
  private tableList = false;
  /** Tables a wire relation has named since transport start. A subscription
   * on a publishable table not in this set re-checks its membership; one the
   * stream has vouched for costs nothing. */
  private readonly streamed = new Set<string>();
  /** The membership check in flight for a table, shared by every
   * registration that asks while it runs (B173). */
  private readonly checking = new Map<string, Promise<Set<string>>>();
  private connected = false;
  /** Watched tables the publication stopped covering (B263): an outage on
   * them until it covers them again. */
  private uncovered = new Set<string>();
  private coverageTimer: ReturnType<typeof setInterval> | undefined;
  /** `$ready()` calls waiting for the stream (B268). */
  private waiting: {
    resolve: () => void;
    reject: (error: Error) => void;
  }[] = [];
  /** Per table the transport is still acknowledging (specs/relay.md "Watch
   * acknowledgement"): a first read on it waits. Empty in direct mode. */
  private readonly acks = new Map<string, Promise<void>>();
  /** Registration acknowledgements, per subscription: a matching relay must
   * hold the registration before a transaction it should mark can arrive,
   * so the first read waits for it (specs/relay-matching.md). */
  private readonly regAcks = new Map<number, Promise<void>>();
  /** Per query, the membership conjuncts it holds per table
   * (specs/relay-membership.md): what a matching relay is sent as `eqDyn`,
   * and — when the relay does not take them — what puts the table in rows
   * mode instead (specs/relay-matching.md "Rows mode"). */
  private readonly dyn = new Map<number, Map<string, EqPredicate[]>>();
  /** The relay holds this client's key sets (answered in `ready`). False on
   * a direct stream and against a relay that does not take them. */
  private relayMembership = false;
  /** Registrations whose key set the matching relay may not have yet: a
   * change their membership conjuncts reject still routes to them, at the
   * floor (`routed`, and the relay's exposure marks). */
  private readonly exposedIds = new Set<number>();
  /** Read-cache registrations (specs/read-cache.md): a footprint indexed
   * for eviction, with none of the refresh machinery — a mark on one of
   * these throws an entry away instead of scheduling a read. */
  private readonly cacheRegs = new Map<number, () => void>();
  /** The store to empty when the stream leaves doubt behind. */
  private readCache: { clear(): void; fault(error: Error): void } | undefined;
  /** Set by stop(): no registrations, no consumer, no marks. */
  private stopped = false;
  /** Between a stream loss and the next successful onsubscribe
   * (specs/client-lifecycle.md "One error per outage"). */
  private outage = false;
  /** The setup failure last reported (B153), until a stream comes up. */
  private refused: CosmoError | undefined;
  /** The next background start after a transient failure (B382), and how
   * many have failed in a row — the stream's own backoff. */
  private restart: ReturnType<typeof setTimeout> | undefined;
  private restarts = 0;
  private active = 0;
  private readonly waiters: (() => void)[] = [];
  /** The async context of the `createClient` call that built the engine
   * (B292): the stream and the refreshes it schedules run there. */
  private readonly owner = captureContext();

  constructor(sql: Sql, schema: RuntimeSchema, options: LiveOptions) {
    this.sql = sql;
    this.options = options;
    this.schema = schema;
    this.infos = buildTableInfos(schema);
  }

  // ---------------------- registration ----------------------

  register(query: LiveQuery): void {
    this.byId.set(query.id, {
      query,
      timer: undefined,
      running: false,
      pending: new Marks(),
      causes: new Marks(),
      snapshot: null,
      exposed: false,
      unacked: 0,
      failures: 0,
      asked: false,
    });
    this.watch(this.index(query), []);
    this.publish(query, true);
    this.ensureTransport(query, (error) => query.transportError(error), true);
  }

  /** Re-index after the query's `tables` were replaced (patch, page move).
   * The transport learns the net change only — a table kept across the swap
   * is neither dropped nor re-acknowledged. */
  swap(query: LiveQuery): void {
    // A new query starts a new retry streak (B149).
    this.byId.get(query.id)!.failures = 0;
    const removed = this.deindex(query.id);
    const added = this.index(query);
    // A new shape: its registration is new too, and its first read waits
    // for the relay to hold it, exactly as a fresh subscription's does.
    this.dyn.delete(query.id);
    this.publish(query, true);
    this.watch(
      added.filter((key) => !removed.includes(key)),
      removed.filter((key) => !added.includes(key)),
    );
    this.ensureTransport(query, (error) => query.transportError(error), true);
  }

  /** Publish the table set change to the transport; an acknowledgement it
   * returns gates first reads on the added tables until it lands. */
  private watch(added: string[], removed: string[]): void {
    if (added.length === 0 && removed.length === 0) return;
    const ack = this.options.transport.watch(added, removed);
    if (ack === null) return;
    const settled = ack.then(() => {
      for (const key of added) {
        if (this.acks.get(key) === settled) this.acks.delete(key);
      }
    });
    for (const key of added) this.acks.set(key, settled);
  }

  unregister(query: LiveQuery): void {
    const state = this.byId.get(query.id)!;
    if (state.timer !== undefined) clearTimeout(state.timer);
    this.byId.delete(query.id);
    this.regAcks.delete(query.id);
    this.dyn.delete(query.id);
    this.exposedIds.delete(query.id);
    this.options.transport.deregister?.(query.id);
    this.watch([], this.deindex(query.id));
  }

  // ---------------------- the read cache ----------------------

  /** The store this engine empties when it cannot vouch for what it has
   * seen (specs/read-cache.md "Doubt clears the store"). */
  attachReadCache(cache: { clear(): void; fault(error: Error): void }): void {
    this.readCache = cache;
  }

  /** Index one read-cache footprint: the trie, the transport's watch set
   * and a matching relay's registration, exactly as a subscription's — and
   * nothing else. Registration happens before the read it vouches for is
   * dispatched, and `acknowledged` is what the read waits for first — the
   * relay watching its tables and holding its registration, the same
   * acknowledgements a live query's first read waits for. Without them a
   * commit the relay decoded before it held the registration is marked
   * for nobody, and the read's rows would be admitted stale (B435). Null
   * when nothing is outstanding, which is always in direct mode. */
  registerCache(
    tables: ReadonlyMap<string, TableReg>,
    evict: () => void,
  ): { id: number; acknowledged: Promise<void> | null } {
    const reg: Registration = { id: nextLiveId(), tables };
    this.cacheRegs.set(reg.id, evict);
    this.watch(this.index(reg), []);
    this.publish(reg, true);
    // A publication that does not cover these tables is doubt like any
    // other: the store empties and reads go on uncached.
    this.ensureTransport(reg, () => this.readCache?.clear());
    return { id: reg.id, acknowledged: this.outstanding(reg) };
  }

  /** Open the stream without a registration (specs/read-cache.md
   * "Transport start"): a client configured for the read cache admits
   * nothing until the stream is live, so it starts with the client rather
   * than on the first miss. */
  warm(onError: (error: Error) => void): void {
    this.ensureTransport({ id: 0, tables: new Map() }, onError);
  }

  deregisterCache(id: number): void {
    this.cacheRegs.delete(id);
    this.regAcks.delete(id);
    this.options.transport.deregister?.(id);
    this.watch([], this.deindex(id));
  }

  /** Whether an entry read now can be vouched for: the stream is
   * established and no outage is open (specs/read-cache.md "Admission"). */
  admits(): boolean {
    return this.connected && !this.outage && !this.stopped &&
      this.uncovered.size === 0;
  }

  /** Publish the query's registration to a matching transport
   * (specs/relay-matching.md). `gate` holds the subscription's first read
   * until the relay acknowledges it; a resync's swap needs no gate — both
   * directions of the swap can only over-invalidate while it is in
   * flight. */
  private publish(query: Registration, gate: boolean): void {
    const { transport } = this.options;
    if (transport.register === undefined) return;
    const dyn = this.dyn.get(query.id);
    const wire = encodeRegistration(
      query.tables,
      this.infos,
      (key) => dyn?.get(key),
      this.relayMembership,
    );
    const ack = transport.register(query.id, wire);
    if (ack === null) return;
    if (gate) {
      const settled = ack.then(() => {
        if (this.regAcks.get(query.id) === settled) {
          this.regAcks.delete(query.id);
        }
      });
      this.regAcks.set(query.id, settled);
      return;
    }
    // A swap of key sets the relay has not acknowledged: until it has, the
    // registration it matches with is the old one, so this query keeps
    // taking the relay's exposure marks (specs/relay-membership.md "The
    // exposure window, and what closes it"). A cache registration has no
    // window — nothing re-reads it — so it tracks nothing.
    const state = this.byId.get(query.id);
    if (state === undefined) return;
    state.unacked++;
    this.touchExposure(state);
    void ack.then(() => {
      state.unacked--;
      this.touchExposure(state);
    });
  }

  /** Index the query's registrations; returns the tables new to the engine. */
  private index(query: Registration): string[] {
    const added: string[] = [];
    for (const [key, reg] of query.tables) {
      let trie = this.byTable.get(key);
      if (trie === undefined) {
        trie = new TableTrie();
        this.byTable.set(key, trie);
        added.push(key);
      }
      trie.set(query.id, reg);
    }
    return added;
  }

  /** Drop the query's registrations; returns the tables nobody reads now. */
  private deindex(id: number): string[] {
    const removed: string[] = [];
    for (const [key, trie] of this.byTable) {
      trie.delete(id);
      if (trie.regs.size === 0) {
        this.byTable.delete(key);
        removed.push(key);
      }
    }
    for (const [key, holders] of this.floors) {
      holders.delete(id);
      if (holders.size === 0) this.floors.delete(key);
    }
    return removed;
  }

  // ---------------------- dynamic membership ----------------------

  /** A refresh statement is about to be issued for this query (leader or
   * rider): until its rows resync the membership sets, route at the floor
   * on every table where it holds one. A change consumed before this point
   * committed before the statement's snapshot and is visible to it. */
  expose(id: number): void {
    // Callers hold a registered leader (run()) or a rider beginRide just
    // accepted, synchronously — the state exists.
    const state = this.byId.get(id)!;
    state.exposed = true;
    this.exposedIds.add(id);
  }

  /** The window is open while a refresh has not resynced **or** a matching
   * relay has not acknowledged the key set the last one produced. */
  private touchExposure(state: QueryState): void {
    if (state.exposed || state.unacked > 0) this.exposedIds.add(state.query.id);
    else this.exposedIds.delete(state.query.id);
  }

  /** Swap the membership registrations a refresh result changed
   * (specs/subscription-membership.md "Registration and resync") and close
   * the exposure window. Incremental on the tries; a query destroyed
   * mid-refresh has no state left and nothing happens. */
  resync(query: LiveQuery, changes: ReadonlyMap<string, RegChange>): void {
    const state = this.byId.get(query.id);
    if (state === undefined) return;
    state.exposed = false;
    this.touchExposure(state);
    for (const [key, change] of changes) {
      this.byTable.get(key)!.set(query.id, change.reg);
      const holders = this.floors.get(key);
      if (change.floor === null) {
        // Back to the floor: the query held membership here (the surface
        // only reports transitions), so the holder map exists.
        holders!.delete(query.id);
        if (holders!.size === 0) this.floors.delete(key);
      } else if (holders === undefined) {
        this.floors.set(key, new Map([[query.id, change.floor]]));
      } else {
        holders.set(query.id, change.floor);
      }
    }
    if (changes.size > 0) this.republish(query, changes);
  }

  /** The key sets a matching relay holds are this query's registration, so
   * a set that moved is a registration that moved (specs/relay-membership.md
   * "Registration and resync"). Where the relay does not take them, the same
   * swap moves the table between rows mode and marks mode
   * (specs/relay-matching.md "Rows mode"); both directions are safe in
   * flight, because the registration the relay still holds can only
   * over-invalidate and the exposure window covers it until it answers. */
  private republish(
    query: LiveQuery,
    changes: ReadonlyMap<string, RegChange>,
  ): void {
    const dyn = this.dyn.get(query.id) ?? new Map<string, EqPredicate[]>();
    for (const [key, change] of changes) {
      // A table only reports losing membership if it had it.
      if (change.dyn === undefined) dyn.delete(key);
      else dyn.set(key, change.dyn);
    }
    if (dyn.size === 0) this.dyn.delete(query.id);
    else this.dyn.set(query.id, dyn);
    this.publish(query, false);
  }

  /** The trie's routed subset, plus every exposed membership holder on the
   * table at its floor registration — a stale set must not reject a change
   * the in-flight snapshot missed. Allocation-free when nobody is exposed. */
  private routed(
    key: string,
    trie: TableTrie,
    info: TableInfo | undefined,
    change: WireRowChange,
  ): ReadonlyMap<number, TableReg> {
    const subset = trie.route(info, change);
    const holders = this.floors.get(key);
    if (holders === undefined) return subset;
    let merged: Map<number, TableReg> | undefined;
    for (const [id, floor] of holders) {
      if (!this.exposedIds.has(id)) continue;
      merged ??= new Map(subset);
      merged.set(id, floor);
    }
    return merged ?? subset;
  }

  // ---------------------- the walker (trailing-edge throttle) --------------

  /** Place one stale mark. `xid` is the committed transaction behind a wire
   * mark (null for self-writes, reconnect resets and matview refreshes);
   * `neutral` says the change provably left the query's root row count
   * alone (matcher.ts). A wire mark whose transaction the last refresh
   * already saw is redundant and dropped; one landing mid-refresh waits for
   * that refresh's snapshot to tell (observe()). `lsn` is the transaction's
   * commit LSN, which decides whether a refresh answering this mark may read
   * a standby (specs/read-replicas.md "Live refreshes"). `keys` names the rows
   * the change touched when the query proved it moved none of them — a
   * refresh may then re-read those rows alone (specs/subscriptions.md "Keyed
   * refresh"); null is a mark that names no row. */
  markStale(
    id: number,
    xid: number | null,
    neutral: boolean,
    lsn: bigint | null = null,
    keys: ReadonlySet<string> | null = null,
  ): void {
    // A read-cache registration (specs/read-cache.md): the entry dies here
    // and now. There is no window to wait out — nothing is going to re-read
    // it — and an eviction deferred to a timer would serve stale rows in
    // the meantime.
    const evict = this.cacheRegs.get(id);
    if (evict !== undefined) {
      this.options.counters.live.marks++;
      evict();
      return;
    }
    const state = this.byId.get(id);
    // deno-coverage-ignore-start -- a subscription destroyed between a change
    // being buffered and its transaction committing; needs a mid-consume
    // destroy, which no e2e sequencing can time deterministically.
    if (state === undefined) return;
    // deno-coverage-ignore-stop
    this.options.counters.live.marks++;
    if (
      !state.running && xid !== null && state.snapshot !== null &&
      visibleIn(state.snapshot, xid)
    ) {
      this.options.counters.live.deduped++;
      return;
    }
    state.pending.add(xid, neutral, lsn, keys);
    this.pend(state);
  }

  /** The first stream start's mark (B194; `Marks#addFloor`): dropped when
   * the query's last snapshot already covers `floor`. */
  private markFloor(state: QueryState, floor: Snapshot, lsn: bigint): void {
    this.options.counters.live.marks++;
    if (
      !state.running && state.snapshot !== null &&
      covers(state.snapshot, floor)
    ) {
      this.options.counters.live.deduped++;
      return;
    }
    state.pending.addFloor(floor, lsn);
    this.pend(state);
  }

  /** A mark was placed: open the query's window unless a refresh or a
   * window already has it. */
  private pend(state: QueryState): void {
    if (state.running) return; // decided when the refresh's snapshot lands
    if (state.timer !== undefined) return; // window already open — coalesce
    this.schedule(state);
  }

  /** Open the query's window — a backed-off one while its refreshes keep
   * failing (B149). New marks coalesce into it rather than bring it
   * forward: `markStale` returns while a timer is set. */
  private schedule(state: QueryState): void {
    // A change-driven refresh is the client's work, not the request's that
    // happened to write or subscribe first (B292).
    state.timer = setTimeout(() =>
      this.owner(() => {
        state.timer = undefined;
        this.launch(state);
      }), retryDelay(state.query.throttle, state.failures));
  }

  /** Start a refresh with nothing awaiting it. `refresh()` never throws by
   * contract; should an engine bug break that, the error reaches the
   * subscription's `error` event (a destroyed one drops it) instead of
   * surfacing as an unhandled rejection that exits the process. */
  private launch(state: QueryState): void {
    this.run(state).catch((error: Error) => state.query.transportError(error));
  }

  /** Refresh outside the throttle window (initial run, reload(), patch(),
   * page navigation). Still rides the concurrency cap. An explicit ask is
   * an unconditional, count-moving mark: nothing about it is provable. A
   * table the transport has not yet acknowledged watching defers the run
   * until it has (specs/relay.md "Watch acknowledgement"); in direct mode
   * nothing is ever pending and the run is synchronous. */
  runNow(query: LiveQuery): void {
    const pending = this.outstanding(query);
    if (pending === null) return this.runNowUnblocked(query);
    void pending.then(() => {
      if (this.byId.has(query.id)) this.runNowUnblocked(query);
    });
  }

  /** The acknowledgements a first read waits for: the transport watching
   * each of its tables, and a matching relay holding its registration.
   * Null when none is outstanding. */
  private outstanding(query: Registration): Promise<void> | null {
    const pending: Promise<void>[] = [];
    for (const key of query.tables.keys()) {
      const ack = this.acks.get(key);
      if (ack !== undefined) pending.push(ack);
    }
    const registered = this.regAcks.get(query.id);
    if (registered !== undefined) pending.push(registered);
    if (pending.length === 0) return null;
    return Promise.all(pending).then(() => {});
  }

  private runNowUnblocked(query: LiveQuery): void {
    const state = this.byId.get(query.id)!;
    if (state.timer !== undefined) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
    state.pending.ask();
    // Mid-refresh (a `data` listener is the usual caller — `data` is
    // emitted while the refresh still runs): answered as soon as it ends.
    if (state.running) {
      state.asked = true;
      return;
    }
    this.launch(state);
  }

  /** The query is still registered (a leader destroyed mid-flight took its
   * marks with it — nothing left to attach to). */
  registered(id: number): boolean {
    return this.byId.has(id);
  }

  /** A refreshing query joins the statement its share group's leader has in
   * flight instead of issuing its own (specs/subscription-index.md "Late
   * joiners"). That statement was not chosen for this query's marks, so they
   * are not answered outright: the changes it was refreshing for and the
   * leader's own mid-flight marks all wait for the statement's snapshot
   * (observe()), like marks landing mid-refresh; its explicit ask is
   * answered by any execution and drops. */
  attach(id: number, leader: number): void {
    const state = this.byId.get(id)!;
    state.pending.absorb(state.causes);
    state.causes = new Marks();
    state.pending.absorb(this.byId.get(leader)!.pending);
  }

  /** A refresh statement returned rows under `snapshot`: remember it for
   * the query, and prune the marks that landed mid-refresh — those whose
   * transaction the snapshot saw are already reflected in the rows about to
   * be emitted (specs/subscriptions.md "Redundant marks"). `counted` is
   * false for a refresh that carried its total forward instead of
   * recomputing it: its rows reflect the snapshot but its total does not, so
   * a count-moving mark it saw stays pending and recounts in the next
   * window. */
  observe(id: number, snapshot: Snapshot, counted = true): void {
    const state = this.byId.get(id);
    if (state === undefined) return; // destroyed mid-refresh
    state.snapshot = snapshot;
    this.options.counters.live.deduped += state.pending.prune(
      snapshot,
      !counted,
    );
  }

  /** The rows every mark the in-flight refresh answers named, or null when
   * one of them named none — then the refresh must run the full statement
   * (specs/subscriptions.md "Keyed refresh"). */
  keyedMarks(id: number): string[] | null {
    return this.byId.get(id)!.causes.keyed;
  }

  /** Whether every mark the in-flight refresh answers is count-neutral —
   * the paginated total cannot have moved since the last refresh
   * (specs/subscriptions.md "Count reuse"). */
  countNeutral(id: number): boolean {
    return this.byId.get(id)!.causes.neutral;
  }

  /** The read barrier of the marks this query's in-flight refresh answers
   * (specs/read-replicas.md "Live refreshes"): the highest commit LSN behind
   * them, or null when any of them is one replication never reported — so
   * the refresh must read the primary. */
  barrier(id: number): bigint | null {
    return this.byId.get(id)!.causes.barrier;
  }

  /** A stale group mate with an open window joins a shared refresh
   * (specs/subscription-index.md "Execution flow"): its window is cleared
   * and it is flagged running — the leader's slot covers the work. False
   * when it has no pending window, is already refreshing, or is gone. */
  beginRide(id: number): boolean {
    const state = this.byId.get(id);
    if (state === undefined || state.running || state.timer === undefined) {
      return false;
    }
    clearTimeout(state.timer);
    state.timer = undefined;
    this.begin(state);
    return true;
  }

  /** Close a ride opened by beginRide, mirroring run()'s bookkeeping: a
   * failed shared execution or a mid-ride invalidation the snapshot did not
   * cover opens a fresh window; a rider destroyed mid-ride has no state
   * left to close. */
  endRide(id: number, ok: boolean): void {
    const state = this.byId.get(id);
    if (state === undefined) return;
    this.end(state, ok);
  }

  /** No further refresh scheduled at this instant — the `last` flag of the
   * emit contract. Read mid-refresh (after the snapshot pruned them), the
   * marks that still need a refresh show as pending. */
  settled(id: number): boolean {
    const state = this.byId.get(id);
    return state === undefined ||
      (state.timer === undefined && state.pending.empty);
  }

  /** A refresh begins: it answers every mark pending so far; marks from
   * here on wait for its snapshot. */
  private begin(state: QueryState): void {
    state.running = true;
    state.causes = state.pending;
    state.pending = new Marks();
  }

  /** A refresh ended: a failure is one more ask (unconditional, answered by
   * whatever runs next); anything still pending — survivors of the snapshot
   * prune, or marks the statement never reported a snapshot for — starts a
   * new window. */
  private end(state: QueryState, ok: boolean): void {
    state.running = false;
    state.exposed = false;
    state.failures = ok ? 0 : state.failures + 1;
    this.touchExposure(state);
    if (!ok && state.query.futile !== true) state.pending.ask();
    if (state.asked) {
      state.asked = false;
      this.launch(state);
    } else if (!state.pending.empty) this.schedule(state);
  }

  private async run(state: QueryState): Promise<void> {
    this.begin(state);
    if (this.active >= this.options.concurrency) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
      // Destroyed while it queued (specs/subscriptions.md "A subscription
      // destroyed while its refresh waits or runs"): the slot it was handed
      // passes to the next in line, and nothing refreshes.
      if (this.byId.get(state.query.id) !== state) {
        this.waiters.shift()?.();
        return;
      }
    }
    this.active++;
    let ok = false;
    try {
      ok = await state.query.refresh(() => this.settled(state.query.id));
    } finally {
      this.active--;
      this.waiters.shift()?.();
      // Gone mid-refresh (destroy() during the await) — nothing to reschedule.
      if (this.byId.get(state.query.id) === state) this.end(state, ok);
    }
  }

  /** Matview `$refresh` rides this client, not replication
   * (specs/subscriptions.md interactions): mark its subscriptions stale. */
  markTableStale(schema: string, table: string): void {
    const trie = this.byTable.get(tableKey(schema, table));
    if (trie === undefined) return;
    for (const id of trie.regs.keys()) this.markStale(id, null, false);
  }

  // ---------------------- self-writes ----------------------

  /** Whether any registration reads this table — the mutation compiler
   * images written tables only when one does. */
  watches(key: string): boolean {
    return this.byTable.has(key);
  }

  /** Mark the subscriptions one committed statement of this client affects,
   * from its row images (specs/subscription-selfwrite.md): each image routes
   * through the trie and matcher like a wire change under a complete
   * identity (the images are whole rows). A table over the cap, or one
   * without metadata, marks every registration on it. */
  selfWrite(images: readonly SelfWriteImages[]): void {
    const byKey = new Map<string, SelfWriteImages[]>();
    for (const image of images) {
      const key = tableKey(image.schema, image.table);
      byKey.set(key, [...(byKey.get(key) ?? []), image]);
    }
    for (const [key, group] of byKey) {
      const trie = this.byTable.get(key);
      if (trie === undefined) continue; // nobody listens any more
      const info = this.infos.get(key);
      if (info === undefined || group.some((image) => image.rows === 'over')) {
        for (const id of trie.regs.keys()) this.markStale(id, null, false);
        continue;
      }
      const wrap = (name: string) => ({ name, type: 0, atttypmod: -1 });
      const columns = [...info.byDbColumn.keys()].map(wrap);
      const relation = {
        schema: group[0].schema,
        table: group[0].table,
        columns,
        keys: columns,
      } as unknown as RelationInfo;
      for (const change of imageChanges(group, relation)) {
        const neutral = new Set<number>();
        const keyed = new Map<number, string>();
        const ids = matchChange(
          this.routed(key, trie, info, change),
          info,
          change,
          this.drift,
          neutral,
          keyed,
        );
        for (const id of ids) {
          const row = keyed.get(id);
          this.markStale(
            id,
            null,
            neutral.has(id),
            null,
            row === undefined ? null : new Set([row]),
          );
        }
      }
    }
  }

  // ---------------------- transport ----------------------

  private ensureTransport(
    query: Registration,
    onError: (error: Error) => void,
    recheck = false,
  ): void {
    const transport = this.startTransport();
    // A stream refused for a setting or a grant (B153) is being retried in
    // the background, and that start waits for the fix: a registration made
    // meanwhile hears the refusal now, once.
    // (A tick later, as a failed start would: the caller attaches its
    // listeners after the call returns.)
    const refused = this.refused;
    if (refused !== undefined) queueMicrotask(() => onError(refused));
    // The check runs alongside the first read, not before it: ordering the
    // read behind a catalog round trip would put every first subscription on
    // a fresh client in its own tick, and identical subscriptions would stop
    // sharing one statement (specs/subscription-index.md "Late joiners").
    // The verdict is a loud error either way, which is all the contract
    // promises.
    const targets = recheck ? this.recheckTargets(query) : [];
    transport
      .then(() => this.verifyPublished(query, targets))
      .catch((error: Error) => {
        if (refused === undefined || error.message !== refused.message) {
          onError(error);
        }
      });
  }

  /** Start the stream unless it is up or coming up. It outlives the
   * subscribe that starts it: everything it fires runs in the client's
   * async context (B292). */
  private startTransport(): Promise<void> {
    return this.transport ??= this.owner(() => this.start()).then(() => {
      this.restarts = 0;
    }, (error: Error) => {
      // Loud, actionable, and retriable: the next subscribe (or reload)
      // attempts the setup again. A failed start leaves nothing behind in
      // the fork (v3.8.17): no consumer, no cached failure.
      this.transport = undefined;
      const setup = setupError(error);
      if (setup !== undefined) {
        // The server refused the stream for a setting or a grant (B153):
        // said and counted once, and retried in the background, so a stream
        // that comes up once it is fixed recovers every live query
        // (onSubscribed). A start made while the fork re-establishes a lost
        // replication connection joins that attempt instead of stacking a
        // second one.
        if (this.refused?.message === setup.message) throw this.refused;
        this.options.counters.live.setupFailures++;
        this.refused = setup;
        this.scheduleRestart();
        throw setup;
      }
      this.options.counters.live.setupFailures++;
      // A failure that passes on its own is attempted again in the
      // background too, so the live queries already registered recover
      // without a subscribe to ask (B382).
      const transient = transientSetup(error);
      if (transient === undefined) throw error;
      this.scheduleRestart();
      throw transient;
    });
  }

  /** The background start after a refused or transient failure, on the stream's
   * backoff (50 ms doubling to 1 s). A subscribe meanwhile starts at once;
   * the timer then finds the stream up or coming up. With no live query
   * left there is nothing to stream for, and the next one starts it. */
  private scheduleRestart(): void {
    if (this.stopped || this.restart !== undefined) return;
    const delay = Math.min(1000, 50 << Math.min(this.restarts++, 5));
    this.restart = setTimeout(() => {
      this.restart = undefined;
      if (this.byId.size === 0 && this.cacheRegs.size === 0) return;
      this.startTransport().catch(() => {});
    }, delay);
    (this.restart as { unref?: () => void }).unref?.();
  }

  /** The tables of one registration whose publication membership could have
   * been lost since transport start: a table-list publication, a publishable
   * model table, and no wire relation for it yet. A table the start-time
   * check already found missing takes the older route below. Before `start()`
   * lands there is nothing to re-check — that check covers every table. */
  private recheckTargets(query: Registration): string[] {
    if (!this.tableList) return [];
    return [...query.tables.keys()].filter((key) =>
      !this.streamed.has(key) && !this.missing.has(key) &&
      this.infos.get(key)?.publishable === true
    );
  }

  /** A model added after the last `subscription-setup` is not in a table-list
   * publication and would never refresh (specs/relay.md "Step 1"). The
   * membership of every publishable model table is read once, at transport
   * start; a query on a table found missing re-checks (the operator may have
   * reconciled since) and fails loudly with the command when it still is.
   *
   * Membership can also be lost after start: a table dropped and recreated
   * leaves a table-list publication, and nothing on the wire says so (its
   * changes simply never arrive). So a subscription on a table the stream has
   * not named since start re-checks it too (`targets`) — one batched catalog
   * statement per registration, none once a change on the table has streamed,
   * none for a read-cache footprint (specs/subscriptions.md "Schema drift
   * while live"). */
  private async verifyPublished(
    query: Registration,
    targets: readonly string[],
  ): Promise<void> {
    const doubtful = [...query.tables.keys()].filter((key) =>
      this.missing.has(key)
    );
    const asked = [...new Set([...doubtful, ...targets])];
    if (asked.length === 0) return;
    // One statement for the whole registration: a table per round trip on
    // the caller's pool is what made this check both slow and impossible to
    // place, and the answer is the same shape either way.
    const gone = await this.unpublishedShared(asked);
    const still = new Set<string>();
    for (const key of doubtful) {
      if (gone.has(key)) still.add(key);
      else this.missing.delete(key);
    }
    for (const key of targets) if (gone.has(key)) still.add(key);
    if (still.size > 0) {
      const { publication } = this.options;
      throw new CosmoError({
        reason: 'server-setup',
        message: `cosmo: publication "${publication}" does not cover ${
          [...still].map((key) => `"${key}"`).join(', ')
        } — run \`cosmo subscription-setup --publication ${publication}\` (docs/live-queries/prerequisites.md) after adding a model`,
      });
    }
  }

  /** `unpublished`, with one check in flight per table (B173): a burst of
   * subscriptions on one rarely written table asked the catalog once each,
   * all of them at once. A registration joins the check already running
   * for a table and asks only for the rest. */
  private async unpublishedShared(
    keys: readonly string[],
  ): Promise<Set<string>> {
    const fresh = keys.filter((key) => !this.checking.has(key));
    if (fresh.length > 0) {
      const batch = this.unpublished(fresh);
      for (const key of fresh) this.checking.set(key, batch);
      const done = () => {
        for (const key of fresh) this.checking.delete(key);
      };
      batch.then(done, done);
    }
    const answers = keys.map((key) => this.checking.get(key)!);
    const gone = new Set<string>();
    for (const [index, answer] of (await Promise.all(answers)).entries()) {
      if (answer.has(keys[index])) gone.add(keys[index]);
    }
    return gone;
  }

  /** Which of `keys` (schema.table) the publication's explicit table list
   * lacks (pg_publication_rel — what ADD/DROP TABLE manipulates). Keyed by
   * the relation's OID, which the catalog indexes (B173): matching on
   * `nspname || '.' || relname` scanned every row of the publication, 3 ms
   * per check at 1,000 tables. A dropped table resolves to no OID, so it
   * reads as missing, and a recreated one to an OID the list lacks. */
  private async unpublished(keys: readonly string[]): Promise<Set<string>> {
    const schemas: string[] = [];
    const tables: string[] = [];
    for (const key of keys) {
      const dot = key.indexOf('.');
      schemas.push(key.slice(0, dot));
      tables.push(key.slice(dot + 1));
    }
    const rows = await this.sql<{ name: string }[]>`
      select k.s || '.' || k.t as name
      from unnest(${schemas}::text[], ${tables}::text[]) as k(s, t)
      where exists (
        select from pg_publication_rel r
          join pg_publication p on p.oid = r.prpubid
        where p.pubname = ${this.options.publication}
          and r.prrelid = to_regclass(format('%I.%I', k.s, k.t))
      )
    `;
    const found = new Set(rows.map((row) => row.name));
    return new Set(keys.filter((key) => !found.has(key)));
  }

  private async start(): Promise<void> {
    const { publication, transport } = this.options;
    transport.check();
    const rows = await this.sql<{ allTables: boolean }[]>`
      select puballtables as "allTables" from pg_publication
      where pubname = ${publication}
    `;
    if (rows.length === 0) {
      throw new CosmoError({
        reason: 'server-setup',
        message:
          `cosmo: publication "${publication}" does not exist in this database — run \`cosmo subscription-setup --publication ${publication}\` (docs/live-queries/prerequisites.md) once, with sufficient privileges`,
      });
    }
    this.tableList = !rows[0].allTables;
    // A table Postgres refuses UPDATE and DELETE on (B345): said once, at
    // start, beside the stream — reads and inserts still work, and the
    // check is a catalog read the stream need not wait for. A failed read
    // is no verdict.
    unpublishedGenerated(this.sql, this.schema, publication).then(
      (found) => {
        for (const difference of found) {
          this.options.warn(
            'unpublished-generated-columns',
            difference.message,
          );
        }
      },
      () => {},
    );
    if (this.tableList) {
      this.missing = await this.unpublished(
        [...this.infos].filter(([, info]) => info.publishable).map(([key]) =>
          key
        ),
      );
    }
    await transport.start({
      consume: (changes, info, marks) => this.consume(changes, info, marks),
      subscribed: (info) => this.onSubscribed(info.resumed),
      lost: (error, message) => this.onStreamError(error, message),
      reset: () => {
        // The relay's stream is back (it recreated the slot): the outage
        // closes with the reset that reports it (specs/relay-ha.md).
        this.outage = false;
        this.markAllStale();
      },
      // Whether the relay takes key sets decides how registrations are
      // encoded from here on (specs/relay-membership.md "Negotiation"). An
      // answer that changes on a reconnect corrects itself at the next
      // swap rather than through a re-publish: an older relay floors the
      // `eqDyn` it does not know, and a newer one forwards the rows a
      // rows-mode entry asks for — both sound, both one resync from right.
      negotiated: (caps) => {
        this.relayMembership = caps.membership;
      },
    });
    // stop() ran while the transport was coming up (an instance client that
    // disconnected at once): the transport releases what it just opened.
    if (this.stopped) transport.stop();
  }

  // ---------------------- lifecycle ----------------------

  /** Read the publication's coverage of the watched tables again, every
   * `publicationCheck` ms (B263): the start-time check alone missed a table
   * dropped from it afterwards — another app's `subscription-setup` on a
   * shared publication, a hand `ALTER PUBLICATION` — and its writes simply
   * stopped arriving: the read cache served stale rows and live queries
   * stopped refreshing, with no error and no warning. Only a table list can
   * lose a table. The timer holds no process open. */
  private watchCoverage(): void {
    const every = this.options.publicationCheck;
    if (this.coverageTimer !== undefined || !this.tableList || every === 0) {
      return;
    }
    this.coverageTimer = setInterval(() => {
      // A failed read is no verdict: the next one answers.
      this.checkCoverage().catch(() => {});
    }, every);
    (this.coverageTimer as { unref?: () => void }).unref?.();
  }

  /** One coverage read: a watched table gone from the publication is an
   * outage on it — the read cache faults and admits nothing, and every live
   * query reading it hears why — until the publication covers it again,
   * when every live query refreshes (its writes in between were never
   * streamed). */
  async checkCoverage(): Promise<void> {
    const watched = [...this.byTable.keys()].filter((key) =>
      this.infos.get(key)?.publishable === true
    );
    const gone = watched.length === 0
      ? new Set<string>()
      : await this.unpublished(watched);
    if (this.stopped) return;
    const lost = [...gone].filter((key) => !this.uncovered.has(key));
    const back = [...this.uncovered].filter((key) => !gone.has(key));
    for (const key of back) this.uncovered.delete(key);
    if (lost.length > 0) {
      for (const key of lost) this.uncovered.add(key);
      const { publication } = this.options;
      const error = new CosmoError({
        reason: 'server-setup',
        message: `cosmo: publication "${publication}" no longer covers ${
          lost.map((key) => `"${key}"`).join(', ')
        } — writes to it stop reaching live queries and the read cache. Another app's \`cosmo subscription-setup\` on this database may have dropped it (give each app a \`project\` in cosmo.json, or its own publication), or an ALTER PUBLICATION did; run \`cosmo subscription-setup --publication ${publication}\``,
      });
      this.readCache?.fault(error);
      for (const state of this.byId.values()) {
        if (lost.some((key) => state.query.tables.has(key))) {
          state.query.transportError(error);
        }
      }
    }
    if (back.length > 0 && this.uncovered.size === 0) this.markAllStale();
  }

  /** `$ready()` (B268): resolves once the stream is live — `admits()` —
   * opening it if nothing has yet; rejects when it cannot be opened, or
   * the engine is stopped. */
  /** `$metrics().live.quietMs` (B306): the transport's silence, null with
   * no stream yet (nothing subscribed, or the engine stopped). */
  quietMs(): number | null {
    return this.stopped ? null : this.options.transport.quietMs();
  }

  ready(): Promise<void> {
    if (this.stopped) {
      return Promise.reject(
        new CosmoError({
          reason: 'invalid-state',
          message: 'cosmo: $ready on a disconnected client',
        }),
      );
    }
    if (this.admits()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      this.waiting.push({ resolve, reject });
      this.ensureTransport(
        { id: 0, tables: new Map() },
        (error) => this.settleReady(error),
      );
    });
  }

  /** Answer every waiting `$ready()`: with `error`, or resolved. */
  private settleReady(error?: Error): void {
    const waiting = this.waiting;
    this.waiting = [];
    for (const each of waiting) {
      if (error === undefined) each.resolve();
      else each.reject(error);
    }
  }

  /** `$disconnect` stopped the engine: what fails from here on is the
   * close, not the stream. */
  get closed(): boolean {
    return this.stopped;
  }

  /** A live query on a disconnected client is a programming error
   * (specs/client-lifecycle.md): loud and synchronous, at registration. */
  assertOpen(): void {
    if (this.stopped) {
      throw new CosmoError({
        reason: 'invalid-state',
        message: 'cosmo: subscribe on a disconnected client',
      });
    }
  }

  /** `$disconnect` step 2: no more registrations, and this engine's consumer
   * leaves the fork's stream. The subscriptions were destroyed first (their
   * timers went with them); the stream and pool are the client's business —
   * ended when cosmo constructed them, left alone when the caller did. */
  stop(): void {
    this.stopped = true;
    clearInterval(this.coverageTimer);
    clearTimeout(this.restart);
    this.settleReady(
      new CosmoError({
        reason: 'invalid-state',
        message: 'cosmo: the client disconnected before its stream was ready',
      }),
    );
    this.options.transport.stop();
  }

  private onSubscribed(resumed: boolean): void {
    this.outage = false;
    if (this.refused !== undefined) {
      // A refused stream came up — the setting or grant was fixed and the
      // fork's retry got through. Nothing streamed meanwhile: every live
      // query is stale.
      this.refused = undefined;
      this.transport = Promise.resolve();
      this.connected = true;
      this.settleReady();
      this.markAllStale();
      return;
    }
    const first = !this.connected;
    this.connected = true;
    this.settleReady();
    this.watchCoverage();
    // A stream that resumed (a durable slot, a relay replaying from our
    // position) delivers the gap as ordinary transactions — nothing to do.
    // Any other starts history now (specs/durable-slots.md "Reconnect
    // semantics").
    if (resumed) return;
    // The first start: the queries registered by now read without waiting
    // for the stream, and a commit between such a read and now is on no
    // stream (B194).
    if (first) return void this.markMissed();
    // A reconnect: a temporary slot (at-most-once), or a durable one the
    // fork had to recreate, lost everything between loss and re-establish.
    this.markAllStale();
  }

  /** The first stream start without a resume (B194). One snapshot taken
   * now bounds what the queries registered so far can have missed: every
   * commit in the gap completed before it, and every such commit precedes
   * the WAL position read beside it. A query whose snapshot covers it
   * missed nothing; any other refreshes — on a standby only once it has
   * replayed past that position. A query registered from here on reads
   * after the snapshot and drops the mark with its first result. */
  private async markMissed(): Promise<void> {
    let floor: Snapshot;
    let lsn: bigint;
    try {
      const [row] = await this.sql<{ snapshot: string; lsn: string }[]>`
        select pg_current_snapshot()::text as snapshot,
               pg_current_wal_lsn()::text as lsn
      `;
      floor = parseSnapshot(row.snapshot);
      lsn = parseLsn(row.lsn);
    } catch {
      // Nothing bounds the gap: every query is stale. (`forEach`, not a
      // loop: whether any query is registered when this read fails is
      // timing, and a loop's zero-iteration branch made the coverage gate
      // depend on it.)
      this.byId.forEach((_, id) => this.markStale(id, null, false));
      return;
    }
    for (const state of this.byId.values()) {
      this.markFloor(state, floor, lsn);
    }
  }

  /** History is gone: every registered query is stale, and the read cache
   * holds rows it can no longer vouch for (specs/read-cache.md). */
  private markAllStale(): void {
    for (const id of this.byId.keys()) this.markStale(id, null, false);
    this.readCache?.clear();
  }

  private onStreamError(error: Error, message?: string): void {
    // A stream the server refuses for a setting or a grant is not an
    // outage: retrying cannot fix it (B153). Say what to change, stop the
    // retries, and let the next subscribe attempt the setup again.
    const setup = this.options.transport.kind === 'replication stream'
      ? setupError(error)
      : undefined;
    if (setup !== undefined) {
      // The fork's retries meet the same refusal: said once.
      if (this.refused?.message === setup.message) return;
      this.refused = setup;
      this.options.counters.live.setupFailures++;
      this.settleReady(setup);
      for (const state of this.byId.values()) state.query.transportError(setup);
      return;
    }
    // The fork reports one loss several times — the stream's own error, then
    // every failed reestablish attempt. A subscription hears the outage once,
    // in cosmo's words, with the driver's error attached; the recovery is the
    // data that follows (specs/client-lifecycle.md).
    if (this.outage) return;
    this.outage = true;
    this.options.counters.live.outages++;
    // Nothing can be vouched for while the stream is down: the store empties
    // and admits nothing until it is back (specs/read-cache.md).
    this.readCache?.clear();
    const wrapped = new CosmoError({
      reason: 'live-stream',
      message: message ??
        `cosmo: ${this.options.transport.kind} lost (${error.message}) — reconnecting; live results lag until the stream is back`,
      cause: error,
    });
    for (const state of this.byId.values()) {
      state.query.transportError(wrapped);
    }
  }

  // ---------------------- the consumer ----------------------

  /** One committed transaction in, stale marks out. Buffers candidate ids
   * per (sub)xid, each with whether every change so far left that query's
   * root count alone; an `abort` marker discards that subtransaction's
   * contribution; iterator end (COMMIT) merges survivors into marks
   * carrying the top-level xid; iterator rejection (whole-transaction abort
   * or connection loss) discards all. Pure in-memory marking — no awaits
   * beyond the iterator itself. */
  private async consume(
    changes: AsyncIterable<TransactionChange>,
    info: TransactionInfo,
    relayed?: readonly WireMark[],
  ): Promise<void> {
    const buffers = new Map<number, Map<number, Buffered>>();
    const bufferFor = (xid: number): Map<number, Buffered> => {
      const existing = buffers.get(xid);
      if (existing !== undefined) return existing;
      const created = new Map<number, Buffered>();
      buffers.set(xid, created);
      return created;
    };
    const mark = (
      buffer: Map<number, Buffered>,
      id: number,
      neutral: boolean,
      key?: string,
    ) => {
      const entry = buffer.get(id);
      if (entry === undefined) {
        buffer.set(id, {
          neutral,
          keys: key === undefined ? null : new Set([key]),
        });
        return;
      }
      entry.neutral = entry.neutral && neutral;
      if (key === undefined) entry.keys = null;
      else entry.keys?.add(key);
    };
    try {
      for await (let change of changes) {
        if (change.command === 'abort') {
          buffers.delete(change.xid);
          continue;
        }
        // A partition's retention DDL, as a marks-table insert (B247): a
        // truncate of the table it names.
        const marked = markOf(change);
        if (marked !== undefined) {
          change = {
            command: 'truncate',
            relations: [{ ...marked, columns: [], keys: [] }],
            cascade: false,
            restartIdentity: false,
            xid: change.xid,
          };
        }
        if (change.command === 'truncate') {
          const buffer = bufferFor(change.xid);
          for (const relation of change.relations) {
            const relationKey = tableKey(relation.schema, relation.table);
            this.streamed.add(relationKey);
            const trie = this.byTable.get(relationKey);
            if (trie === undefined) continue;
            for (const id of trie.regs.keys()) mark(buffer, id, false);
          }
          continue;
        }
        const key = tableKey(change.relation.schema, change.relation.table);
        this.streamed.add(key);
        const trie = this.byTable.get(key);
        if (trie === undefined) continue;
        this.options.counters.live.changes++;
        // Trie-routed superset in, exact fan-out out: matchChange re-checks
        // the routed subset (specs/subscription-index.md).
        const info = this.infos.get(key);
        const neutral = new Set<number>();
        const keyed = new Map<number, string>();
        const ids = matchChange(
          this.routed(key, trie, info, change),
          info,
          change,
          this.drift,
          neutral,
          keyed,
        );
        if (ids.length === 0) continue;
        const buffer = bufferFor(change.xid);
        for (const id of ids) mark(buffer, id, neutral.has(id), keyed.get(id));
      }
      // The relay matched the rest of this transaction for us
      // (specs/relay-matching.md): its verdicts merge into the same per-xid
      // buffer as the changes it left us, so neutrality and keyed rows
      // compose across both halves exactly as they do across changes. The
      // relay already resolved its own abort markers, so these marks belong
      // to the top-level xid.
      if (relayed !== undefined) {
        const buffer = bufferFor(info.xid);
        for (const relay of relayed) {
          // An exposure mark is the relay's floor verdict for a change its
          // copy of a key set rejected: it counts only while that key set is
          // in flight (specs/relay-membership.md). A destroyed subscription
          // is not in the set either, so a mark that arrives after its
          // `deregister` is dropped here.
          if (relay.x === true) {
            if (!this.exposedIds.has(relay.s)) continue;
            this.options.counters.live.relay!.exposed++;
          }
          if (relay.k === undefined) mark(buffer, relay.s, relay.n);
          else for (const key of relay.k) mark(buffer, relay.s, relay.n, key);
        }
      }
      // Iterator end is COMMIT, so the fork has the commit record's end: a
      // refresh answering these marks can prove a standby holds them
      // (specs/read-replicas.md). The end, not the start (`info.lsn`, B299):
      // a standby reports `pg_last_wal_replay_lsn()` as the end of the last
      // record it replayed, so one that replayed everything up to the commit
      // record but not the commit itself reported exactly its start — and
      // read as caught up while the rows were still invisible there. Relay
      // frames carry the end already (relay/mod.ts).
      // deno-coverage-ignore-start -- `end` is null only on the fork's
      // pre-commit paths, which never reach iterator end.
      const lsn = info.end === null ? null : parseLsn(info.end);
      // deno-coverage-ignore-stop
      for (const buffer of buffers.values()) {
        for (const [id, entry] of buffer) {
          this.markStale(id, info.xid, entry.neutral, lsn, entry.keys);
        }
      }
      const { live } = this.options.counters;
      live.transactions++;
      // Iterator end is COMMIT, where the fork has the commit timestamp
      // (specs/observability.md: `lagMs`).
      // deno-coverage-ignore-start -- `date` is null only on the fork's
      // pre-commit paths, which never reach iterator end.
      if (info.date !== null) live.lagMs = wallNow() - info.date.getTime();
      // deno-coverage-ignore-stop
    } catch {
      // Whole-transaction abort or connection loss: nothing committed —
      // discard. Connection loss additionally reaches onSubscribed() when
      // the stream re-establishes, which marks everything stale.
    }
  }
}
