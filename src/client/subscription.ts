// The live-query surfaces (specs/subscriptions.md emit contract):
// Subscription for findOne/count/aggregate, PaginatedResult for offset
// findMany and groupBy, CursorPaginatedResult for cursor findMany. Each
// object compiles its query with a footprint, registers with the
// LiveEngine, answers immediately (loading → initial data), and re-runs its
// single compiled statement on every refresh the walker grants — full
// results every time, never deltas.
import { EventEmitter } from 'tseep';
import { CosmoError } from './errors.ts';
import type { RuntimeModel } from './schema.ts';
import { type ClientCore, ctxFor } from './execute.ts';
import type { Ctx } from './context.ts';
import { compileAggregate, compileGroupByLive } from './agg.ts';
import {
  compileCount,
  compileFindOne,
  compileLiveCursor,
  compileLiveList,
} from './compile.ts';
import { decodeRow, runCustoms } from './decode.ts';
import { extractLiveEquality, type Footprint } from './footprint.ts';
import type { LiveEngine } from './live.ts';
import type { TableReg } from './matcher.ts';
import {
  canonical,
  projectRow,
  type ShareGroup,
  type ShareMember,
  type ShareRegistry,
  type ShareScope,
  type SurfaceKind,
} from './share.ts';

type Rec = Record<string, unknown>;

/** Client-scope live machinery, shared by every model client — including
 * the ones inside $transaction: a subscription never adopts a transaction
 * connection (specs/transactions.md), so refreshes always ride the
 * top-level core. */
export interface LiveContext {
  engine: LiveEngine;
  core: ClientCore;
  /** Client-default trailing-edge window, ms. */
  throttle: number;
  /** Share groups: same-shape subscriptions coalesce refresh executions
   * (specs/subscription-index.md). */
  shares: ShareRegistry;
  /** Per-client opt-out of emit suppression: every refresh emits `data`. */
  emitUnchanged: boolean;
}

interface CompiledRefresh {
  statement: unknown;
  finish(rows: Rec[]): Promise<unknown> | unknown;
}

let liveId = 1;

/** Content hash of an emitted payload (specs/subscription-index.md "Emit
 * suppression"): two independent 32-bit FNV-style passes over the canonical
 * serialization, so a subscription remembers 16 hex chars, not its last
 * result. Null when the payload has no canonical form (a resolver produced
 * something unserializable) — such subscriptions emit on every refresh. */
function payloadHash(payload: unknown): string | null {
  const text = canonical(payload);
  if (text === undefined) return null;
  let a = 0x811c9dc5;
  let b = 0x050c5d1f;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    a = Math.imul(a ^ code, 0x01000193) >>> 0;
    b = Math.imul(b ^ code, 0x5bd1e995) >>> 0;
  }
  return `${a.toString(16)}:${b.toString(16)}`;
}

abstract class BaseLive extends EventEmitter implements ShareMember {
  readonly id = liveId++;
  query: Rec;
  tables: ReadonlyMap<string, TableReg> = new Map();
  readonly throttle: number;
  /** Assigned by ShareRegistry.join before anything can refresh. */
  scope: ShareScope = { mode: 'exact' };
  protected group!: ShareGroup;
  protected abstract readonly kind: SurfaceKind;
  protected readonly live: LiveContext;
  protected readonly model: RuntimeModel;
  protected destroyed = false;
  /** Hash of the last *settled* `data` emit, or null when the next emit is
   * unconditional (initial run, reload/patch/navigation, after an error, or
   * after a non-settled emit — the settled-marker guarantee). */
  private lastHash: string | null = null;

  constructor(live: LiveContext, model: RuntimeModel, query: Rec) {
    super();
    this.live = live;
    this.model = model;
    this.query = query;
    const knob = query.subscribe as true | { throttle?: number };
    this.throttle = typeof knob === 'object' && knob.throttle !== undefined
      ? knob.throttle
      : live.throttle;
  }

  /** Compile `query` on `ctx`. Called with a footprint-bearing context at
   * (re)registration (own query) and with a plain one per refresh (the
   * group's superset query — specs/subscription-index.md). */
  protected abstract compile(ctx: Ctx, query: Rec): CompiledRefresh;

  /** Kind-specific runtime re-validation of a patched query — the typed
   * `Omit` can collapse the mode never-blocks (specs/subscriptions.md). */
  protected abstract validate(query: Rec): void;

  /** Register + the subscribe-time emissions: `loading`, then the
   * unconditional initial `data` (a live query always answers first). */
  start(): this {
    this.group = this.live.shares.join(this.model, this.kind, this);
    this.tables = this.buildTables();
    this.live.engine.register(this);
    queueMicrotask(() => {
      if (!this.destroyed) this.emit('loading');
    });
    this.live.engine.runNow(this);
    return this;
  }

  protected buildTables(): Map<string, TableReg> {
    const footprint: Footprint = new Map();
    const ctx = ctxFor(this.live.core, this.query);
    ctx.footprint = footprint;
    this.compile(ctx, this.query);
    // Root where, nested include wheres, and first-hop join-key propagation
    // (specs/subscription-index.md "Include precision").
    const equality = extractLiveEquality(
      this.live.core.schema,
      this.model,
      this.query,
    );
    const tables = new Map<string, TableReg>();
    for (const [key, entry] of footprint) {
      // Equality narrowing is sound only while a table plays exactly one
      // role — a second scope on it (self-relation embed, cursor anchor,
      // polymorphic self-arm, an include plus its `_count`) reads rows the
      // indexed conjuncts never filtered (footprint.ts).
      tables.set(key, {
        columns: entry.columns,
        eq: entry.scopes === 1 ? equality.get(key) ?? null : null,
      });
    }
    return tables;
  }

  // ---------------------- LiveQuery (the engine's view) ----------------

  /** One walker-granted refresh. The refreshing member leads its share
   * group: stale group mates with open windows ride along, the superset
   * statement executes once, and every participant runs its own finish over
   * its own copy of the raw rows (specs/subscription-index.md). */
  async refresh(settled: () => boolean): Promise<boolean> {
    const riders: ShareMember[] = [];
    for (const member of this.group.members.values()) {
      if (member.id === this.id) continue;
      if (this.live.engine.beginRide(member.id)) riders.push(member);
    }
    const superset = this.group.supersetQuery();
    const copies: Rec[][] = [];
    let raw: Rec[];
    let compiled: CompiledRefresh;
    try {
      compiled = this.compile(ctxFor(this.live.core, superset), superset);
      raw = await (compiled.statement as PromiseLike<Rec[]>);
      // Cloned before ANY finish runs — finishes may mutate their rows.
      for (let i = 0; i < riders.length; i++) copies.push(structuredClone(raw));
    } catch (error) {
      this.lastHash = null;
      if (!this.destroyed) this.emit('error', error as Error);
      for (const rider of riders) {
        rider.rideError(error as Error);
        this.live.engine.endRide(rider.id, false);
      }
      return false;
    }
    let ok = true;
    try {
      const payload = this.projectPayload(await compiled.finish(raw));
      if (!this.destroyed) this.emitData(payload, settled());
    } catch (error) {
      this.lastHash = null;
      if (!this.destroyed) this.emit('error', error as Error);
      ok = false;
    }
    for (let i = 0; i < riders.length; i++) {
      let rideOk = true;
      try {
        await riders[i].rideFinish(superset, copies[i]);
      } catch (error) {
        riders[i].rideError(error as Error);
        rideOk = false;
      }
      this.live.engine.endRide(riders[i].id, rideOk);
    }
    return ok;
  }

  /** ShareMember: this member's own decode/customs/surface state +
   * projection over its own copy of the shared raw rows, then its emit. */
  async rideFinish(superset: Rec, rows: Rec[]): Promise<void> {
    const compiled = this.compile(ctxFor(this.live.core, superset), superset);
    const payload = this.projectPayload(await compiled.finish(rows));
    if (!this.destroyed) {
      this.emitData(payload, this.live.engine.settled(this.id));
    }
  }

  rideError(error: Error): void {
    this.lastHash = null;
    if (!this.destroyed) this.emit('error', error);
  }

  /** The `data` emit behind every refresh: suppressed when the payload is
   * unchanged since the last settled emit (specs/subscription-index.md "Emit
   * suppression") — over-invalidation costs a SELECT, never a render. A
   * non-settled emit leaves the next one unconditional so a UI waiting for
   * `last: true` always receives it; explicit refreshes and errors reset. */
  protected emitData(payload: unknown, settled: boolean): void {
    if (!this.live.emitUnchanged) {
      const hash = payloadHash(payload);
      if (hash !== null && hash === this.lastHash) return;
      this.lastHash = settled ? hash : null;
    }
    this.emit('data', payload, settled);
  }

  /** Narrow a superset payload to this member's own projection — overridden
   * by the surfaces that project; identity for the exact kinds
   * (count/aggregate/groupBy — whole-query share keys). */
  protected projectPayload(payload: unknown): unknown {
    return payload;
  }

  /** The emit filter when the superset carries props this member didn't ask
   * for, or null when the payload is already exactly its own shape. */
  protected keepSet(): ReadonlySet<string> | null {
    return this.scope.mode === 'union' && this.group.needsProjection(this)
      ? this.scope.keep
      : null;
  }

  transportError(error: Error): void {
    this.lastHash = null;
    if (!this.destroyed) this.emit('error', error);
  }

  // ---------------------- public surface ----------------------

  patch(partial: Rec): void {
    this.assertLive('patch');
    const merged: Rec = { ...partial };
    // The projection and the subscribe knob are un-patchable by contract —
    // whatever a collapsed Omit let through, the originals win.
    for (const key of ['select', 'include', 'omit', 'subscribe']) {
      if (this.query[key] !== undefined) merged[key] = this.query[key];
      else delete merged[key];
    }
    this.validate(merged);
    this.emit('patch', merged);
    this.move(merged);
  }

  reload(): void {
    this.assertLive('reload');
    this.lastHash = null; // an explicit ask always answers
    this.live.engine.runNow(this);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.live.engine.unregister(this);
    this.live.shares.leave(this.group, this.id);
    this.emit('destroy');
    this.removeAllListeners();
  }

  /** Swap to a new query (patch, page navigation): atomically re-register
   * the recompiled footprint (and re-key the share group — the query is the
   * key), then answer immediately outside the window. */
  protected move(query: Rec): void {
    this.lastHash = null; // patch/navigation always answers
    this.live.shares.leave(this.group, this.id);
    this.query = query;
    this.group = this.live.shares.join(this.model, this.kind, this);
    this.tables = this.buildTables();
    this.live.engine.swap(this);
    this.emit('loading');
    this.live.engine.runNow(this);
  }

  protected assertLive(what: string): void {
    if (this.destroyed) {
      throw new CosmoError(`cosmo: ${what}() on a destroyed subscription`);
    }
  }
}

// ---------------------- plain Subscription surfaces ----------------------

class FindOneLive extends BaseLive {
  protected override readonly kind = 'findOne';

  protected compile(ctx: Ctx, query: Rec): CompiledRefresh {
    const compiled = compileFindOne(ctx, this.model, query);
    return {
      statement: compiled.statement,
      finish: async (raw) => {
        const rows = raw.map((row) => decodeRow(compiled.plan, row));
        await runCustoms(compiled.plan, rows);
        return rows[0] ?? null;
      },
    };
  }

  protected override projectPayload(payload: unknown): unknown {
    const keep = this.keepSet();
    return keep === null ? payload : projectRow(payload as Rec | null, keep);
  }

  protected validate(_query: Rec): void {}
}

class CountLive extends BaseLive {
  protected override readonly kind = 'count';

  protected compile(ctx: Ctx, query: Rec): CompiledRefresh {
    return {
      statement: compileCount(ctx, this.model, query),
      finish: (raw) => Number(raw[0].n),
    };
  }

  protected validate(_query: Rec): void {}
}

class AggregateLive extends BaseLive {
  protected override readonly kind = 'aggregate';

  protected compile(ctx: Ctx, query: Rec): CompiledRefresh {
    const compiled = compileAggregate(ctx, this.model, query);
    return {
      statement: compiled.statement,
      finish: (raw) => compiled.assemble(raw[0]),
    };
  }

  protected validate(_query: Rec): void {}
}

// ---------------------- PaginatedResult ----------------------

abstract class PaginatedLive extends BaseLive {
  page: number;
  count = 0;
  pages = 1;

  constructor(live: LiveContext, model: RuntimeModel, query: Rec) {
    super(live, model, query);
    this.page = (query.page as number | undefined) ?? 1;
  }

  get pageSize(): number {
    return (this.query.pageSize as number | undefined) ?? Infinity;
  }

  get hasNext(): boolean {
    return this.page < this.pages;
  }

  get hasPrev(): boolean {
    return this.page > 1;
  }

  protected updatePagination(count: number): void {
    this.count = count;
    const pageSize = this.query.pageSize as number | undefined;
    this.pages = pageSize === undefined
      ? 1
      : Math.max(1, Math.ceil(count / pageSize));
  }

  /** Page navigation is an immediate query outside the throttle window;
   * re-registration follows the page (specs/subscriptions.md). */
  jump(page: number): void {
    this.assertLive('jump');
    if (!Number.isInteger(page) || page < 1) {
      throw new CosmoError(`cosmo: jump(${page}) — pages are 1-based integers`);
    }
    this.page = page;
    this.move({ ...this.query, page });
  }

  next(): void {
    if (this.hasNext) this.jump(this.page + 1);
  }

  prev(): void {
    if (this.hasPrev) this.jump(this.page - 1);
  }

  first(): void {
    this.jump(1);
  }

  last(): void {
    this.jump(this.pages);
  }

  protected override move(query: Rec): void {
    this.page = (query.page as number | undefined) ?? 1;
    super.move(query);
  }
}

class ListLive extends PaginatedLive {
  protected override readonly kind = 'list';

  protected override projectPayload(payload: unknown): unknown {
    const keep = this.keepSet();
    if (keep === null) return payload;
    const result = payload as { data: Rec[]; count: number };
    return {
      data: result.data.map((row) => projectRow(row, keep)),
      count: result.count,
    };
  }

  protected compile(ctx: Ctx, query: Rec): CompiledRefresh {
    const compiled = compileLiveList(ctx, this.model, query);
    return {
      statement: compiled.statement,
      finish: async (raw) => {
        const row = decodeRow(compiled.plan, raw[0]);
        await runCustoms(compiled.plan, [row]);
        const count = row.count as number;
        this.updatePagination(count);
        return { data: row.data, count };
      },
    };
  }

  protected validate(query: Rec): void {
    if (
      query.cursor !== undefined || query.take !== undefined ||
      query.skip !== undefined
    ) {
      throw new CosmoError(
        'cosmo: patch() cannot switch an offset PaginatedResult into cursor mode (specs/pagination.md)',
      );
    }
  }
}

class GroupByLive extends PaginatedLive {
  protected override readonly kind = 'groupBy';

  protected compile(ctx: Ctx, query: Rec): CompiledRefresh {
    const compiled = compileGroupByLive(ctx, this.model, query);
    return {
      statement: compiled.statement,
      finish: (raw) => {
        const row = raw[0];
        const count = Number(row.n);
        const data = (row.data as Rec[]).map(compiled.assemble);
        this.updatePagination(count);
        return { data, count };
      },
    };
  }

  protected validate(query: Rec): void {
    if (!Array.isArray(query.by) || query.by.length === 0) {
      throw new CosmoError(
        'cosmo: a groupBy subscription patch needs a non-empty `by`',
      );
    }
  }
}

// ---------------------- CursorPaginatedResult ----------------------

class CursorLive extends BaseLive {
  hasNext = false;
  hasPrev = false;
  startCursor: Rec | null = null;
  endCursor: Rec | null = null;

  private pkOf(row: Rec): Rec {
    const pk: Rec = {};
    for (const prop of this.model.meta.primaryKey) pk[prop] = row[prop];
    return pk;
  }

  protected override readonly kind = 'cursor';

  protected override projectPayload(payload: unknown): unknown {
    const keep = this.keepSet();
    if (keep === null) return payload;
    const result = payload as { data: Rec[] };
    return { data: result.data.map((row) => projectRow(row, keep)) };
  }

  protected compile(ctx: Ctx, query: Rec): CompiledRefresh {
    const compiled = compileLiveCursor(ctx, this.model, query);
    return {
      statement: compiled.statement,
      finish: async (raw) => {
        const row = decodeRow(compiled.plan, raw[0]);
        let rows = row.data as Rec[];
        const peek = rows.length > compiled.fetch;
        if (peek) rows = rows.slice(0, compiled.fetch);
        if (compiled.reversed) rows.reverse();
        // Beyond the anchor side: rows the (inclusive) keyset excludes, or
        // skipped window lead-in rows (`skip` > 0 with a non-empty set).
        const beyond = row.outside === true ||
          (((this.query.skip as number | undefined) ?? 0) > 0 &&
            row.qne === true);
        this.hasNext = compiled.reversed ? beyond : peek;
        this.hasPrev = compiled.reversed ? peek : beyond;
        this.startCursor = rows.length > 0 ? this.pkOf(rows[0]) : null;
        this.endCursor = rows.length > 0
          ? this.pkOf(rows[rows.length - 1])
          : null;
        row.data = rows; // resolvers see (and internals strip from) the window
        await runCustoms(compiled.plan, [row]);
        return { data: rows };
      },
    };
  }

  protected validate(query: Rec): void {
    if (
      query.cursor === undefined || typeof query.take !== 'number' ||
      query.page !== undefined || query.pageSize !== undefined
    ) {
      throw new CosmoError(
        'cosmo: a CursorPaginatedResult patch needs `cursor` + `take` and no `page`/`pageSize` (specs/pagination.md)',
      );
    }
  }

  /** Sugar over patching the cursor (specs/pagination.md): re-anchor at the
   * window edge. No-ops on an empty window (null-cursor state). */
  next(): void {
    this.assertLive('next');
    if (this.endCursor === null) return;
    this.move({
      ...this.query,
      cursor: this.endCursor,
      take: Math.abs(this.query.take as number),
    });
  }

  prev(): void {
    this.assertLive('prev');
    if (this.startCursor === null) return;
    this.move({
      ...this.query,
      cursor: this.startCursor,
      take: -Math.abs(this.query.take as number),
    });
  }
}

// ---------------------- factory ----------------------

export function isSubscribeQuery(query: Rec): boolean {
  return query.subscribe === true ||
    (typeof query.subscribe === 'object' && query.subscribe !== null);
}

export function createSubscription(
  live: LiveContext,
  model: RuntimeModel,
  query: Rec,
  kind: 'findOne' | 'findMany' | 'count' | 'aggregate' | 'groupBy',
): unknown {
  switch (kind) {
    case 'findOne':
      return new FindOneLive(live, model, query).start();
    case 'count':
      return new CountLive(live, model, query).start();
    case 'aggregate':
      return new AggregateLive(live, model, query).start();
    case 'groupBy':
      return new GroupByLive(live, model, query).start();
    default:
      return query.cursor !== undefined
        ? new CursorLive(live, model, query).start()
        : new ListLive(live, model, query).start();
  }
}
