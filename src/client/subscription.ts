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
import { extractEquality, type Footprint, tableKey } from './footprint.ts';
import type { LiveEngine } from './live.ts';
import type { TableReg } from './matcher.ts';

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
}

interface CompiledRefresh {
  statement: unknown;
  finish(rows: Rec[]): Promise<unknown> | unknown;
}

let liveId = 1;

abstract class BaseLive extends EventEmitter {
  readonly id = liveId++;
  query: Rec;
  tables: ReadonlyMap<string, TableReg> = new Map();
  readonly throttle: number;
  protected readonly live: LiveContext;
  protected readonly model: RuntimeModel;
  protected destroyed = false;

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

  /** Compile the current query on `ctx`. Called with a footprint-bearing
   * context at (re)registration and with a plain one per refresh. */
  protected abstract compile(ctx: Ctx): CompiledRefresh;

  /** Kind-specific runtime re-validation of a patched query — the typed
   * `Omit` can collapse the mode never-blocks (specs/subscriptions.md). */
  protected abstract validate(query: Rec): void;

  /** Register + the subscribe-time emissions: `loading`, then the
   * unconditional initial `data` (a live query always answers first). */
  start(): this {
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
    this.compile(ctx);
    const rootKey = tableKey(this.model.meta.schema, this.model.meta.table);
    const eq = extractEquality(this.model, this.query.where as Rec | undefined);
    const tables = new Map<string, TableReg>();
    for (const [key, entry] of footprint) {
      // Equality narrowing is sound only while the root table plays exactly
      // one role — a second scope on it (self-relation embed, cursor
      // anchor, polymorphic self-arm) reads rows the root `where` never
      // filtered (footprint.ts).
      tables.set(key, {
        columns: entry.columns,
        eq: key === rootKey && entry.scopes === 1 ? eq : null,
      });
    }
    return tables;
  }

  // ---------------------- LiveQuery (the engine's view) ----------------

  async refresh(settled: () => boolean): Promise<boolean> {
    let payload: unknown;
    try {
      const { statement, finish } = this.compile(
        ctxFor(this.live.core, this.query),
      );
      const rows = await (statement as PromiseLike<Rec[]>);
      payload = await finish(rows);
    } catch (error) {
      if (!this.destroyed) this.emit('error', error as Error);
      return false;
    }
    if (this.destroyed) return true;
    this.emit('data', payload, settled());
    return true;
  }

  transportError(error: Error): void {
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
    this.live.engine.runNow(this);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.live.engine.unregister(this);
    this.emit('destroy');
    this.removeAllListeners();
  }

  /** Swap to a new query (patch, page navigation): atomically re-register
   * the recompiled footprint, then answer immediately outside the window. */
  protected move(query: Rec): void {
    this.query = query;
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
  protected compile(ctx: Ctx): CompiledRefresh {
    const compiled = compileFindOne(ctx, this.model, this.query);
    return {
      statement: compiled.statement,
      finish: async (raw) => {
        const rows = raw.map((row) => decodeRow(compiled.plan, row));
        await runCustoms(compiled.plan, rows);
        return rows[0] ?? null;
      },
    };
  }

  protected validate(_query: Rec): void {}
}

class CountLive extends BaseLive {
  protected compile(ctx: Ctx): CompiledRefresh {
    return {
      statement: compileCount(ctx, this.model, this.query),
      finish: (raw) => Number(raw[0].n),
    };
  }

  protected validate(_query: Rec): void {}
}

class AggregateLive extends BaseLive {
  protected compile(ctx: Ctx): CompiledRefresh {
    const compiled = compileAggregate(ctx, this.model, this.query);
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
  protected compile(ctx: Ctx): CompiledRefresh {
    const compiled = compileLiveList(ctx, this.model, this.query);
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
  protected compile(ctx: Ctx): CompiledRefresh {
    const compiled = compileGroupByLive(ctx, this.model, this.query);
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

  protected compile(ctx: Ctx): CompiledRefresh {
    const compiled = compileLiveCursor(ctx, this.model, this.query);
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
