// The live-query engine (specs/subscriptions.md): owns the registration
// index, consumes the fork's transaction stream, buffers candidates per
// (sub)transaction until commit, and paces refreshes with a trailing-edge
// throttle under a per-client concurrency cap. The consumer path never
// awaits I/O and never runs SQL — pure in-memory marking — so it cannot
// trigger the replication stream's head-of-line blocking.
import type {
  RelationInfo,
  Sql,
  SubscribeInfo,
  SubscriptionHandle,
  TransactionChange,
  TransactionInfo,
} from 'postgres';
import type { Counters } from './metrics.ts';
import { CosmoError } from './errors.ts';
import type { RuntimeSchema } from './schema.ts';
import type { SelfWriteImages } from './execute.ts';
import { tableKey } from './footprint.ts';

type Rec = Record<string, unknown>;
import {
  buildTableInfos,
  matchChange,
  type TableInfo,
  type TableReg,
  type WireRowChange,
} from './matcher.ts';
import { TableTrie } from './trie.ts';

/** What the engine needs from a live subscription. The surface object owns
 * compilation and emission; the engine owns pacing and invalidation. */
export interface LiveQuery {
  readonly id: number;
  /** Registration by table key — swapped wholesale on patch()/page moves. */
  tables: ReadonlyMap<string, TableReg>;
  /** Trailing-edge window in ms (per-subscription override or the client
   * default). */
  readonly throttle: number;
  /** Run the compiled statement once and emit. Resolves false on failure
   * (the engine leaves the query stale and retries next window). Never
   * throws. */
  refresh(settled: () => boolean): Promise<boolean>;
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
  /** Invalidated while running (or the refresh failed) — a new window
   * starts when the current refresh finishes. */
  rerun: boolean;
  /** A refresh statement is in flight and its result has not yet resynced
   * the membership registrations (specs/subscription-membership.md "The
   * race"): changes on the tables where this query holds membership
   * conjuncts route to it at the floor until the resync lands. */
  exposed: boolean;
}

/** One table's registration change from a membership resync: the merged
 * registration to index, and the registration the query falls back to
 * while exposed (its static conjuncts only) — null when the table carries
 * no membership conjunct any more. */
export interface RegChange {
  reg: TableReg;
  floor: TableReg | null;
}

export interface LiveOptions {
  /** Max concurrent refreshes per client (the per-query window lives on
   * LiveQuery.throttle). */
  concurrency: number;
  /** Publication name the CLI provisioned (specs/cli.md). */
  publication: string;
  /** Durable (named) replication slot, or null for the fork's temporary
   * slot (specs/durable-slots.md). */
  slot: string | null;
  /** The client's counters (specs/observability.md). */
  counters: Counters;
}

export const LIVE_DEFAULTS = {
  throttle: 1000,
  concurrency: 8,
  membershipCap: 256,
  selfWriteCap: 256,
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

export class LiveEngine {
  private readonly sql: Sql;
  private readonly options: LiveOptions;
  private readonly infos: Map<string, TableInfo>;
  private readonly byId = new Map<number, QueryState>();
  /** Per-table predicate tries (specs/subscription-index.md): routing
   * pre-filters, each holding its table's registrations. */
  private readonly byTable = new Map<string, TableTrie>();
  /** Per table, the queries holding membership conjuncts there with their
   * exposure floor (specs/subscription-membership.md): consumed changes
   * route to the exposed ones regardless of the trie. */
  private readonly floors = new Map<string, Map<number, TableReg>>();
  private transport: Promise<void> | undefined;
  private connected = false;
  /** The fork's handle for this engine's consumer; released by stop(). */
  private handle: SubscriptionHandle | undefined;
  /** Set by stop(): no registrations, no consumer, no marks. */
  private stopped = false;
  /** Between a stream loss and the next successful onsubscribe
   * (specs/client-lifecycle.md "One error per outage"). */
  private outage = false;
  private active = 0;
  private readonly waiters: (() => void)[] = [];

  constructor(sql: Sql, schema: RuntimeSchema, options: LiveOptions) {
    this.sql = sql;
    this.options = options;
    this.infos = buildTableInfos(schema);
  }

  // ---------------------- registration ----------------------

  register(query: LiveQuery): void {
    this.byId.set(query.id, {
      query,
      timer: undefined,
      running: false,
      rerun: false,
      exposed: false,
    });
    this.index(query);
    this.ensureTransport(query);
  }

  /** Re-index after the query's `tables` were replaced (patch, page move). */
  swap(query: LiveQuery): void {
    this.deindex(query.id);
    this.index(query);
  }

  unregister(query: LiveQuery): void {
    const state = this.byId.get(query.id)!;
    if (state.timer !== undefined) clearTimeout(state.timer);
    state.rerun = false;
    this.byId.delete(query.id);
    this.deindex(query.id);
  }

  private index(query: LiveQuery): void {
    for (const [key, reg] of query.tables) {
      let trie = this.byTable.get(key);
      if (trie === undefined) {
        trie = new TableTrie();
        this.byTable.set(key, trie);
      }
      trie.set(query.id, reg);
    }
  }

  private deindex(id: number): void {
    for (const [key, trie] of this.byTable) {
      trie.delete(id);
      if (trie.regs.size === 0) this.byTable.delete(key);
    }
    for (const [key, holders] of this.floors) {
      holders.delete(id);
      if (holders.size === 0) this.floors.delete(key);
    }
  }

  // ---------------------- dynamic membership ----------------------

  /** A refresh statement is about to be issued for this query (leader or
   * rider): until its rows resync the membership sets, route at the floor
   * on every table where it holds one. A change consumed before this point
   * committed before the statement's snapshot and is visible to it. */
  expose(id: number): void {
    // Callers hold a registered leader (run()) or a rider beginRide just
    // accepted, synchronously — the state exists.
    this.byId.get(id)!.exposed = true;
  }

  /** Swap the membership registrations a refresh result changed
   * (specs/subscription-membership.md "Registration and resync") and close
   * the exposure window. Incremental on the tries; a query destroyed
   * mid-refresh has no state left and nothing happens. */
  resync(query: LiveQuery, changes: ReadonlyMap<string, RegChange>): void {
    const state = this.byId.get(query.id);
    if (state === undefined) return;
    state.exposed = false;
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
      if (!this.byId.get(id)!.exposed) continue;
      merged ??= new Map(subset);
      merged.set(id, floor);
    }
    return merged ?? subset;
  }

  // ---------------------- the walker (trailing-edge throttle) --------------

  markStale(id: number): void {
    const state = this.byId.get(id);
    // deno-coverage-ignore-start -- a subscription destroyed between a change
    // being buffered and its transaction committing; needs a mid-consume
    // destroy, which no e2e sequencing can time deterministically.
    if (state === undefined) return;
    // deno-coverage-ignore-stop
    this.options.counters.live.marks++;
    if (state.running) {
      state.rerun = true;
      return;
    }
    if (state.timer !== undefined) return; // window already open — coalesce
    state.timer = setTimeout(() => {
      state.timer = undefined;
      void this.run(state);
    }, state.query.throttle);
  }

  /** Refresh outside the throttle window (initial run, reload(), patch(),
   * page navigation). Still rides the concurrency cap. */
  runNow(query: LiveQuery): void {
    const state = this.byId.get(query.id)!;
    if (state.timer !== undefined) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
    if (state.running) {
      state.rerun = true;
      return;
    }
    void this.run(state);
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
    state.running = true;
    return true;
  }

  /** Close a ride opened by beginRide, mirroring run()'s bookkeeping: a
   * failed shared execution or a mid-ride invalidation opens a fresh
   * window; a rider destroyed mid-ride has no state left to close. */
  endRide(id: number, ok: boolean): void {
    const state = this.byId.get(id);
    if (state === undefined) return;
    state.running = false;
    state.exposed = false;
    if (!ok || state.rerun) {
      state.rerun = false;
      state.timer = setTimeout(() => {
        state.timer = undefined;
        void this.run(state);
      }, state.query.throttle);
    }
  }

  /** No further refresh scheduled at this instant — the `last` flag of the
   * emit contract. Read mid-refresh, a pending re-invalidation shows as
   * `rerun`. */
  settled(id: number): boolean {
    const state = this.byId.get(id);
    return state === undefined ||
      (state.timer === undefined && !state.rerun);
  }

  private async run(state: QueryState): Promise<void> {
    state.running = true;
    if (this.active >= this.options.concurrency) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.active++;
    let ok = false;
    try {
      ok = await state.query.refresh(() => this.settled(state.query.id));
    } finally {
      this.active--;
      this.waiters.shift()?.();
      state.running = false;
      state.exposed = false;
      // Gone mid-refresh (destroy() during the await) — nothing to reschedule.
      if (this.byId.get(state.query.id) === state) {
        if (!ok || state.rerun) {
          state.rerun = false;
          state.timer = setTimeout(() => {
            state.timer = undefined;
            void this.run(state);
          }, state.query.throttle);
        }
      }
    }
  }

  /** Matview `$refresh` rides this client, not replication
   * (specs/subscriptions.md interactions): mark its subscriptions stale. */
  markTableStale(schema: string, table: string): void {
    const trie = this.byTable.get(tableKey(schema, table));
    if (trie === undefined) return;
    for (const id of trie.regs.keys()) this.markStale(id);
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
        for (const id of trie.regs.keys()) this.markStale(id);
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
        const ids = matchChange(
          this.routed(key, trie, info, change),
          info,
          change,
          console.warn,
        );
        for (const id of ids) this.markStale(id);
      }
    }
  }

  // ---------------------- transport ----------------------

  private ensureTransport(query: LiveQuery): void {
    this.transport ??= this.start().catch((error: Error) => {
      // Loud, actionable, and retriable: the next subscribe (or reload)
      // attempts the setup again.
      this.transport = undefined;
      throw error;
    });
    this.transport.catch((error: Error) => query.transportError(error));
  }

  private async start(): Promise<void> {
    const { publication } = this.options;
    const configured =
      (this.sql.options as unknown as { publications?: unknown }).publications;
    if (configured !== publication) {
      throw new CosmoError(
        `cosmo: live queries need the replication stream to read publication "${publication}", but the postgres() instance was configured with \`publications: ${
          JSON.stringify(configured)
        }\` — construct it with \`publications: '${publication}'\`, or hand createClient the connection URL instead`,
      );
    }
    const rows = await this
      .sql`select 1 from pg_publication where pubname = ${publication}`;
    if (rows.length === 0) {
      throw new CosmoError(
        `cosmo: publication "${publication}" does not exist in this database — run \`cosmo subscription-setup --publication ${publication}\` (specs/cli.md) once, with sufficient privileges`,
      );
    }
    const { slot } = this.options;
    if (slot !== null) {
      // One consumer per slot (specs/durable-slots.md "Lifecycle"): the
      // fork would hit the server's "slot is active" on START_REPLICATION
      // and retry it forever — say it once, here, with the holder.
      const holders = await this.sql`
        select active_pid from pg_replication_slots
        where slot_name = ${slot} and active_pid is not null
      `;
      if (holders.length > 0) {
        throw new CosmoError(
          `cosmo: replication slot "${slot}" is already streaming to pid ${
            String(holders[0].active_pid)
          } — each client instance needs its own slot; stop that consumer or configure a different subscribe.slot (specs/durable-slots.md)`,
        );
      }
    }
    // The consumer's promise is the fork's ack (specs/durable-slots.md "Ack
    // discipline"): consume() places every stale mark before it resolves,
    // so a durable slot never advances past a transaction we have not
    // marked. Nothing else is needed for that guarantee.
    const handle = await this.sql.subscribe(
      'transaction',
      (changes, info) => this.consume(changes, info),
      (info) => this.onSubscribed(info),
      (error) => this.onStreamError(error),
      slot === null ? undefined : { slot },
    );
    // stop() ran while the transport was coming up (an instance client that
    // disconnected at once): release the consumer the fork just registered.
    if (this.stopped) {
      handle.unsubscribe();
      return;
    }
    this.handle = handle;
  }

  // ---------------------- lifecycle ----------------------

  /** A live query on a disconnected client is a programming error
   * (specs/client-lifecycle.md): loud and synchronous, at registration. */
  assertOpen(): void {
    if (this.stopped) {
      throw new CosmoError('cosmo: subscribe on a disconnected client');
    }
  }

  /** `$disconnect` step 2: no more registrations, and this engine's consumer
   * leaves the fork's stream. The subscriptions were destroyed first (their
   * timers went with them); the stream and pool are the client's business —
   * ended when cosmo constructed them, left alone when the caller did. */
  stop(): void {
    this.stopped = true;
    this.handle?.unsubscribe();
    this.handle = undefined;
  }

  private onSubscribed(info: SubscribeInfo): void {
    this.outage = false;
    if (!this.connected) {
      this.connected = true;
      return;
    }
    // Reconnect. A durable slot that resumed replays the gap as ordinary
    // transactions — nothing to do. A temporary slot (at-most-once), or a
    // durable one the fork had to recreate (dropped or invalidated while we
    // were away), lost everything between loss and re-establish: every
    // registered query is stale (specs/durable-slots.md "Reconnect
    // semantics").
    if (info.resumed) return;
    for (const id of this.byId.keys()) this.markStale(id);
  }

  private onStreamError(error: Error): void {
    // The fork reports one loss several times — the stream's own error, then
    // every failed reestablish attempt. A subscription hears the outage once,
    // in cosmo's words, with the driver's error attached; the recovery is the
    // data that follows (specs/client-lifecycle.md).
    if (this.outage) return;
    this.outage = true;
    this.options.counters.live.outages++;
    const wrapped = new CosmoError(
      `cosmo: replication stream lost (${error.message}) — reconnecting; live results lag until the stream is back`,
      { cause: error },
    );
    for (const state of this.byId.values()) {
      state.query.transportError(wrapped);
    }
  }

  // ---------------------- the consumer ----------------------

  /** One committed transaction in, stale marks out. Buffers candidate ids
   * per (sub)xid; an `abort` marker discards that subtransaction's
   * contribution; iterator end (COMMIT) merges survivors; iterator
   * rejection (whole-transaction abort or connection loss) discards all.
   * Pure in-memory marking — no awaits beyond the iterator itself. */
  private async consume(
    changes: AsyncIterable<TransactionChange>,
    info: TransactionInfo,
  ): Promise<void> {
    const buffers = new Map<number, Set<number>>();
    const bufferFor = (xid: number): Set<number> => {
      const existing = buffers.get(xid);
      if (existing !== undefined) return existing;
      const created = new Set<number>();
      buffers.set(xid, created);
      return created;
    };
    try {
      for await (const change of changes) {
        if (change.command === 'abort') {
          buffers.delete(change.xid);
          continue;
        }
        if (change.command === 'truncate') {
          const buffer = bufferFor(change.xid);
          for (const relation of change.relations) {
            const trie = this.byTable.get(
              tableKey(relation.schema, relation.table),
            );
            if (trie === undefined) continue;
            for (const id of trie.regs.keys()) buffer.add(id);
          }
          continue;
        }
        const key = tableKey(change.relation.schema, change.relation.table);
        const trie = this.byTable.get(key);
        if (trie === undefined) continue;
        this.options.counters.live.changes++;
        // Trie-routed superset in, exact fan-out out: matchChange re-checks
        // the routed subset (specs/subscription-index.md).
        const info = this.infos.get(key);
        const ids = matchChange(
          this.routed(key, trie, info, change),
          info,
          change,
          console.warn,
        );
        if (ids.length === 0) continue;
        const buffer = bufferFor(change.xid);
        for (const id of ids) buffer.add(id);
      }
      for (const buffer of buffers.values()) {
        for (const id of buffer) this.markStale(id);
      }
      const { live } = this.options.counters;
      live.transactions++;
      // Iterator end is COMMIT, where the fork has the commit timestamp
      // (specs/observability.md: `lagMs`).
      // deno-coverage-ignore-start -- `date` is null only on the fork's
      // pre-commit paths, which never reach iterator end.
      if (info.date !== null) live.lagMs = Date.now() - info.date.getTime();
      // deno-coverage-ignore-stop
    } catch {
      // Whole-transaction abort or connection loss: nothing committed —
      // discard. Connection loss additionally reaches onSubscribed() when
      // the stream re-establishes, which marks everything stale.
    }
  }
}
