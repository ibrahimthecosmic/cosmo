// The live-query surfaces (specs/subscriptions.md emit contract):
// Subscription for findOne/count/aggregate, PaginatedResult for offset
// findMany and groupBy, CursorPaginatedResult for cursor findMany. Each
// object compiles its query with a footprint, registers with the
// LiveEngine, answers immediately (loading → initial data), and re-runs its
// single compiled statement on every refresh the walker grants — full
// results every time. The row surfaces additionally report how each emission
// differs from the one before it, by primary key, on a `delta` event that
// costs nothing until somebody listens (specs/subscriptions.md "Delta
// emissions"); `data` stays the full result.
// tseep's safe build (B193): every listener is called with every argument.
// The default build compiles a multi-listener dispatch with `eval`, sized by
// the listeners' declared arity — a `(...args)` listener got none once a
// second joined, and workerd refuses `eval` outright.
import { EventEmitter } from 'tseep/lib/ee-safe.js';
import { outsideCallback } from './callback-scope.ts';
import { captureContext } from '../runtime/async-context.ts';
import { CosmoError } from './errors.ts';
import { columnOf, type RuntimeModel } from './schema.ts';
import {
  bytesReader,
  type ClientCore,
  ctxFor,
  type Op,
  runStatement,
} from './execute.ts';
import { readingWith } from './lazy-bytes.ts';
import type { ReplicaNode } from './replicas.ts';
import type { Fragment, Sql } from 'postgres';
import { type Ctx, showValue } from './context.ts';
import { type Compiled, compileThrough } from './cache.ts';
import { compileGroupByLive, compileLiveAggregate } from './agg.ts';
import {
  compileLiveCount,
  compileLiveCursor,
  compileLiveList,
  compileLiveOne,
} from './compile.ts';
import { mergeBarriers, parseSnapshot } from './snapshot.ts';
import { copyShared, decodeRow, hasCustoms, runCustoms } from './decode.ts';
import {
  type EqPredicate,
  extractLiveEquality,
  extractMembership,
  type Footprint,
  membershipSignature,
  tableKey,
} from './footprint.ts';
import { type LiveEngine, nextLiveId, type RegChange } from './live.ts';
import { rowKey, type TableReg } from './matcher.ts';
import type { RowPlan } from './decode.ts';
import { untokenCursor } from './cursor-token.ts';
import {
  canonical,
  type Delivered,
  hashCanonical,
  type InFlight,
  projectRow,
  type ShareGroup,
  type ShareMember,
  type ShareRegistry,
  type ShareScope,
  type SurfaceKind,
} from './share.ts';
import {
  clearInterval,
  MAX_TIMER_MS,
  queueMicrotask,
  setInterval,
  TIMER_BOUND,
} from '../runtime/timers.ts';

/** The model-client read verb a live surface's statement reports under
 * (specs/observability.md "The query hook"). */
const READ_VERB: Record<SurfaceKind, string> = {
  findOne: 'findOne',
  list: 'findMany',
  uncounted: 'findMany',
  cursor: 'findMany',
  count: 'count',
  aggregate: 'aggregate',
  groupBy: 'groupBy',
};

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
  /** Dynamic membership predicates on include tables
   * (specs/subscription-membership.md) and the per-registration key cap. */
  membership: boolean;
  membershipCap: number;
  /** The most rows a subscription holds for a keyed refresh to splice into
   * (specs/subscriptions.md "Keyed refresh"); 0 turns keyed refreshes off. */
  keyedCap: number;
  /** This client's live subscriptions — what `$disconnect` destroys
   * (specs/client-lifecycle.md). */
  subscriptions: Set<{ destroy(): void }>;
}

/** How a live query compiles: `reg` records a footprint (registration,
 * own query); `run` is a refresh of the group's superset query; `slim` is a
 * paginated refresh without the total (specs/subscriptions.md "Count reuse").
 * Three distinct statement-cache operations. */
type CompileMode = 'reg' | 'run' | 'slim';

interface CompiledRefresh {
  statement: unknown;
  /** The footprint a registration compile recorded (register mode only). */
  footprint?: Footprint;
  /** Decode + resolvers + surface state over the raw rows, never mutating
   * them; `copy` says other participants read the same rows, so object
   * carriers are duplicated rather than aliased (decode.ts). */
  finish(rows: Rec[], copy: boolean): Promise<unknown> | unknown;
  /** The finish is a pure function of the raw rows (no app resolvers):
   * identical rows give an identical payload. */
  pure: boolean;
  /** The row level membership keys are extracted from: its plan and its raw
   * rows (pre-decode). Absent on the row-less surfaces (count, aggregate,
   * groupBy), which have no include hops. */
  rows?(raw: Rec[]): { plan: RowPlan; rows: Rec[] };
}

/** Content hash of an emitted payload (specs/subscription-index.md "Emit
 * suppression"): two independent 32-bit FNV-style accumulators folded over
 * the canonical walk, so a subscription remembers 16 hex chars, not its
 * last result. Null when the payload has no canonical form (a resolver
 * produced something unserializable) — such subscriptions emit on every
 * refresh. Exported for `bench/decode_bench.ts` (the "suppress" group);
 * `mod.ts` does not re-export it, so it is not public surface. */
export function payloadHash(payload: unknown): string | null {
  return hashCanonical(payload);
}

/** What a live statement delivered (share.ts `Delivered`): the one wrapper
 * row, its snapshot, and — for pure finishes — the hash of the row without
 * the snapshot column, which differs on every execution. */
function deliver(raw: Rec[], pure: boolean): Delivered {
  return {
    raw,
    snapshot: parseSnapshot(raw[0].__snap as string),
    hash: pure ? payloadHash({ ...raw[0], __snap: undefined }) : null,
  };
}

abstract class BaseLive extends EventEmitter implements ShareMember {
  readonly id = nextLiveId();
  query: Rec;
  tables: ReadonlyMap<string, TableReg> = new Map();
  readonly throttle: number;
  /** `subscribe: { every }` (B303): a re-run on an interval as well as on
   * change, for a query whose answer moves with the clock (`now()` in a
   * `$sql`, a view or a CustomSql), which no write marks. */
  private readonly every: number | undefined;
  private ticker: ReturnType<typeof setInterval> | undefined;
  /** Assigned by ShareRegistry.join before anything can refresh. */
  scope: ShareScope = { mode: 'exact' };
  protected group!: ShareGroup;
  protected abstract readonly kind: SurfaceKind;
  protected readonly live: LiveContext;
  protected readonly model: RuntimeModel;
  protected destroyed = false;
  /** Tables the footprint reads through exactly one scope — the only ones
   * membership (like any equality narrowing) may narrow. */
  private eligible = new Set<string>();
  /** Membership registrations currently indexed, by table: the signature
   * of their key sets. Absent ⇒ the table sits at its `tables` entry. */
  private synced = new Map<string, string>();
  /** Bumped by every (re)registration so a refresh compiled against an
   * older query cannot resync the newer registration. */
  epoch = 0;
  private capWarned = false;
  /** Hash of the last *settled* `data` emit, or null when the next emit is
   * unconditional (initial run, reload/patch/navigation, after an error, or
   * after a non-settled emit — the settled-marker guarantee). */
  private lastHash: string | null = null;
  /** Hash of the raw rows that emit was built from (pure finishes only):
   * the same rows again mean the same payload — no finish needed. Reset
   * with `lastHash`. */
  private lastRaw: string | null = null;
  /** The last refresh error of a failing streak, as class and message
   * (B149); undefined once a refresh succeeds. */
  private streak: string | undefined;
  /** The last refresh failed past the JSON transport's cap (B399): waiting
   * cannot help, so the engine does not retry it on its own. */
  futile = false;
  /** An `error` went out with nobody listening, and was printed. */
  private unheard = false;
  /** The last `data` payload (B273), boxed so a `null` row is one. */
  private emitted: { value: unknown } | undefined;
  /** `latest()` calls waiting for the first `data`. */
  private awaiting: {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
  }[] = [];
  /** The identity and content hash of every row of the last *delta-reported*
   * emission (specs/subscriptions.md "Delta emissions") — keys and hashes,
   * never rows. Null while nobody listens for deltas, so a subscription
   * whose consumer never asked retains nothing. */
  private deltaBase: Map<string, { key: Rec; hash: string | null }> | null =
    null;
  /** The primary keys of the rows the running finish decoded, positionally.
   * Captured before `runCustoms` strips the injected key props, so a
   * projection that left the key out still has one. */
  private keys: Rec[] | null = null;
  /** The rows of the last emission, as the statement returned them, with
   * their keys and where each sits (specs/subscriptions.md "Keyed refresh").
   * The one place the live machinery holds rows: a member's own, for its own
   * next refresh, bounded by `subscribe.keyedRefreshCap`, and read by nothing
   * else. Undefined whenever a keyed refresh could not use it. */
  private retained:
    | { raw: Rec; keys: Rec[]; index: Map<string, number> }
    | undefined;
  /** The lifetime signal and its abort listener, removed by `destroy()`:
   * left on a long-lived signal, it kept every subscription ever made on it
   * alive (B172). */
  private lifetime:
    | { signal: AbortSignal; onAbort: () => void }
    | undefined;
  /** The async context the subscription was created in (B292): its
   * listeners run there, whichever context the refresh behind an event ran
   * in — a request's tracing span, logger or "current tenant" is the
   * subscriber's, never another request's. */
  private readonly subscriber = captureContext();

  /** `emit`, in the subscriber's async context. */
  protected send(event: string, ...args: unknown[]): void {
    this.subscriber(() => this.emit(event, ...args));
  }

  constructor(live: LiveContext, model: RuntimeModel, query: Rec) {
    super();
    this.live = live;
    this.model = model;
    this.query = query;
    const knob = query.subscribe as true | {
      throttle?: number;
      every?: number;
    };
    const throttle = typeof knob === 'object' ? knob.throttle : undefined;
    // Unchecked, `throttle: '100'` reached the timer as a string, and a
    // duration past what a timer keeps fired at once (B385).
    if (
      throttle !== undefined &&
      !(Number.isFinite(throttle) && throttle >= 0 && throttle <= MAX_TIMER_MS)
    ) {
      throw new CosmoError({
        reason: 'invalid-query',
        message:
          `cosmo: ${model.key}: \`subscribe.throttle\` is a non-negative number of milliseconds, ${TIMER_BOUND} — got ${
            showValue(throttle)
          } (docs/live-queries/refreshes.md "Throttling")`,
      });
    }
    this.throttle = throttle ?? live.throttle;
    const every = typeof knob === 'object' ? knob.every : undefined;
    if (
      every !== undefined &&
      (typeof every !== 'number' || !Number.isFinite(every) || every <= 0 ||
        every > MAX_TIMER_MS)
    ) {
      throw new CosmoError({
        reason: 'invalid-query',
        message:
          `cosmo: ${model.key}: \`subscribe.every\` is an interval in milliseconds, a positive number ${TIMER_BOUND} — got ${
            showValue(every)
          } (docs/live-queries/refreshes.md "Throttling")`,
      });
    }
    this.every = every;
  }

  /** Compile `query`: with a footprint at (re)registration (`reg`, own
   * query) and without one per refresh (the group's superset query —
   * specs/subscription-index.md), `slim` for a paginated refresh that reuses
   * its total. All go through the statement cache as distinct operations
   * (specs/statement-cache.md). Kinds without a total treat `slim` as
   * `run`; the leader only asks for it when `reusesCount` says so. */
  protected abstract compile(
    query: Rec,
    mode: CompileMode,
    sql?: Sql,
  ): CompiledRefresh;

  /** The cache dispatch behind `compile`: the registration compile's
   * footprint rides the entry as a byproduct, so a hit hands back the same
   * (read-only) footprint the miss recorded. */
  protected cached<B extends Compiled>(
    query: Rec,
    mode: CompileMode,
    compile: (ctx: Ctx) => B,
    sql?: Sql,
  ): B & { footprint?: Footprint } {
    return compileThrough(
      this.live.core.cache,
      `${this.model.key}.live:${this.kind}:${mode}`,
      query,
      sql ?? this.live.core.sql,
      () => {
        const ctx = this.ctx(query, sql);
        if (mode === 'reg') ctx.footprint = new Map();
        return ctx;
      },
      (ctx) => ({ ...compile(ctx), footprint: ctx.footprint }),
    );
  }

  /** The surface carries a paginated total a count-neutral refresh may
   * reuse (specs/subscriptions.md "Count reuse"): the offset list and groupBy. */
  protected get reusesCount(): boolean {
    return false;
  }

  /** Kind-specific runtime re-validation of a patched query — the typed
   * `Omit` can collapse the mode never-blocks (specs/subscriptions.md). */
  protected abstract validate(query: Rec): void;

  /** Register + the subscribe-time emissions: `loading`, then the
   * unconditional initial `data` (a live query always answers first). */
  start(): this {
    this.live.engine.assertOpen();
    this.group = this.live.shares.join(this.model, this.kind, this);
    this.tables = this.buildTables();
    this.live.engine.register(this);
    this.live.subscriptions.add(this);
    queueMicrotask(() => {
      if (!this.destroyed) this.send('loading');
    });
    this.live.engine.runNow(this);
    if (this.every !== undefined) {
      // A mark like a write's: it opens the throttle window, coalesces with
      // marks already pending, and an unchanged result stays quiet (emit
      // suppression). Unref'd: the interval alone never holds the process.
      this.ticker = setInterval(() => {
        if (!this.destroyed) this.live.engine.markStale(this.id, null, false);
      }, this.every);
      (this.ticker as { unref?: () => void }).unref?.();
    }
    // A `signal` on a subscribing query is the subscription's lifetime
    // (specs/cancellation.md): an abort destroys it — an already-aborted one
    // now, before the initial refresh can emit. The subscribe-time signal is
    // the one that owns the lifetime; `patch` does not re-wire it.
    const signal = this.query.signal as AbortSignal | undefined;
    if (signal !== undefined) {
      if (signal.aborted) this.destroy();
      else {
        const onAbort = () => this.destroy();
        this.lifetime = { signal, onAbort };
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }
    return this;
  }

  /** A compile context for this query: membership key injection follows
   * the client knob (row surfaces only — the row-less kinds have no hops). */
  protected ctx(query: Rec, sql?: Sql): Ctx {
    const ctx = ctxFor(this.live.core, query, sql);
    if (this.live.membership && this.rowSurface) ctx.membership = true;
    return ctx;
  }

  protected get rowSurface(): boolean {
    return false;
  }

  /** Whether this surface can answer a refresh by re-reading the marked rows
   * and splicing them into the last result (specs/subscriptions.md "Keyed
   * refresh"): it holds rows with identity, and `distinct` is not deciding
   * which row represents a group. The cursor surface is excluded — its window
   * edges are decided by rows a splice never sees. */
  protected get keyable(): boolean {
    return false;
  }

  /** The root table's primary-key columns, in metadata order — the spelling
   * both the wire side and the result side key rows by. */
  protected get pkColumns(): string[] {
    return this.model.meta.primaryKey.map((prop) =>
      columnOf(this.model, prop).column
    );
  }

  /** One row's primary key as a unique selector — the identity a delta names
   * a departed row by, and the cursor surface's anchor. */
  protected pkOf(row: Rec): Rec {
    const pk: Rec = {};
    for (const prop of this.model.meta.primaryKey) pk[prop] = row[prop];
    return pk;
  }

  /** Remember the decoded rows' keys for the delta this finish may emit.
   * Called by the row surfaces alone, and before `runCustoms` strips the
   * injected key props — picking scalars out of rows already in hand, so it
   * stays cheap enough not to need the listener gate that guards the
   * retention below. */
  protected captureKeys(rows: Rec[]): void {
    this.keys = rows.map((row) => this.pkOf(row));
  }

  /** The emitted rows a delta diffs, or null on a surface that holds no row
   * membership (one row, a number, a page of groups). */
  protected deltaRows(_payload: unknown): Rec[] | null {
    return null;
  }

  /** Whether this emit should report (and so retain) a delta: keys to name
   * rows by, and somebody listening. */
  private get wantsDelta(): boolean {
    // tseep answers an unlistened event with `undefined`, not `false`.
    return this.keys !== null && this.model.meta.primaryKey.length > 0 &&
      this.hasListeners('delta') === true;
  }

  /** One row's key, in the spelling the wire side uses (matcher.ts#rowKey).
   * Reads by prop — raw rows, decoded rows and key objects are all
   * prop-shaped — while the matcher reads by DB column; `normalizeEq` keys
   * off the column's metadata, so both sides land on the same string. */
  private keyOf(row: Rec): string | undefined {
    return rowKey(
      (prop) => row[prop],
      (prop) => columnOf(this.model, prop),
      this.model.meta.primaryKey,
    );
  }

  /** Hold this emission's rows for a keyed refresh to splice into, or drop
   * what is held when it could not serve one (the surface cannot splice, the
   * result is over the cap, or a key has no canonical form). */
  private retain(raw: Rec): void {
    const keys = this.keys;
    const cap = this.live.keyedCap;
    if (!this.keyable || keys === null || cap === 0 || keys.length > cap) {
      this.retained = undefined;
      return;
    }
    const index = new Map<string, number>();
    for (let i = 0; i < keys.length; i++) {
      const key = this.keyOf(keys[i]);
      // deno-coverage-ignore-start -- a primary key is a scalar column, so it
      // always has a canonical form; holding nothing is the safe answer.
      if (key === undefined) {
        this.retained = undefined;
        return;
      }
      // deno-coverage-ignore-stop
      index.set(key, i);
    }
    this.retained = { raw, keys, index };
  }

  /** The `delta` that follows one `data` emit: rows whose key is new to the
   * result are `added`, rows whose content hash moved are `changed`, and the
   * keys the result lost are `removed`. The baseline is the previous
   * *reported* emission, so the first delta a listener sees lists every row
   * as added; a suppressed `data` reports no delta and moves no baseline. */
  private emitDelta(payload: unknown, settled: boolean): void {
    const rows = this.deltaRows(payload);
    if (rows === null || !this.wantsDelta) {
      this.deltaBase = null; // no membership, or nobody listens — retain nothing
      return;
    }
    const keys = this.keys!;
    const previous = this.deltaBase;
    const current = new Map<string, { key: Rec; hash: string | null }>();
    const added: Rec[] = [];
    const changed: Rec[] = [];
    // An entry always names its row (B370): a projection that leaves the key
    // out gets it back in `added` / `changed` — `data` stays the projection.
    const pk = this.model.meta.primaryKey;
    const keyless = rows.length > 0 && pk.some((prop) => !(prop in rows[0]));
    for (let i = 0; i < rows.length; i++) {
      const key = keys[i];
      const entry = keyless ? { ...key, ...rows[i] } : rows[i];
      const id = canonical(key);
      // deno-coverage-ignore-start -- a primary key is a scalar column, so it
      // always has a canonical form; the guard keeps a row with none out of
      // the baseline (reported added every time) rather than dropping it.
      if (id === undefined) {
        added.push(entry);
        continue;
      }
      // deno-coverage-ignore-stop
      const hash = payloadHash(rows[i]);
      current.set(id, { key, hash });
      const before = previous?.get(id);
      if (before === undefined) added.push(entry);
      else if (hash === null || before.hash !== hash) changed.push(entry);
    }
    const removed: Rec[] = [];
    if (previous !== null) {
      for (const [id, entry] of previous) {
        if (!current.has(id)) removed.push(entry.key);
      }
    }
    this.deltaBase = current;
    this.send('delta', { added, changed, removed }, settled);
  }

  /** Compile `this.query`'s registration. Everything that can refuse the
   * query runs before the first assignment, so a refused patch leaves the
   * subscription on its old registration (B366). */
  protected buildTables(): Map<string, TableReg> {
    const footprint = this.compile(this.query, 'reg').footprint!;
    // Root where, nested include wheres, and first-hop join-key propagation
    // (specs/subscription-index.md "Include precision").
    const equality = extractLiveEquality(
      this.live.core.schema,
      this.model,
      this.query,
    );
    // (Re)registration lands at the floor — there is no result yet
    // (specs/subscription-membership.md "Registration and resync").
    this.epoch++;
    this.synced = new Map();
    this.eligible = new Set();
    // Keyed refresh (specs/subscriptions.md): a change is only ever traced
    // back to one result row on the query's ROOT table, and only while that
    // table plays exactly one role — a second scope on it (a self-relation
    // include, a polymorphic self-arm) means a mark there may name an
    // include row instead.
    const rootKey = tableKey(this.model.meta.schema, this.model.meta.table);
    const tables = new Map<string, TableReg>();
    for (const [key, entry] of footprint) {
      // Equality narrowing is sound only while a table plays exactly one
      // role — a second scope on it (self-relation embed, cursor anchor,
      // polymorphic self-arm, an include plus its `_count`) reads rows the
      // indexed conjuncts never filtered (footprint.ts).
      const single = entry.scopes === 1;
      const reg: TableReg = {
        columns: entry.columns,
        eq: single ? equality.get(key) ?? null : null,
        count: entry.counted ? entry.count : null,
        place: entry.placed ? entry.place : null,
      };
      if (key === rootKey && single && this.keyable) {
        reg.rootPk = this.pkColumns;
      }
      tables.set(key, reg);
      if (single) this.eligible.add(key);
    }
    return tables;
  }

  /** Membership resync (specs/subscription-membership.md "Registration and
   * resync"): extract every hop's parent keys from the raw rows, compare
   * them to what is registered, and swap only the tables whose sets
   * changed. Static M6 conjuncts win on their column (identical keys, no
   * churn); a table outside the single-scope rule, a hop with a
   * non-canonical key, or one over the cap sits at its floor. Always closes
   * the exposure window; does nothing else for a stale compile. */
  private resync(
    epoch: number,
    compiled: CompiledRefresh,
    raw: Rec[],
  ): void {
    const changes = new Map<string, RegChange>();
    if (epoch === this.epoch && compiled.rows !== undefined) {
      const { plan, rows } = compiled.rows(raw);
      for (const [table, conjuncts] of extractMembership(plan, rows)) {
        const base = this.tables.get(table);
        if (base === undefined || !this.eligible.has(table)) continue;
        let predicates: EqPredicate[] | null = [];
        let size = 0;
        for (const conjunct of conjuncts) {
          // deno-coverage-ignore-start -- join-key columns come in
          // canonicalizable families (FK-backed relations pair like-typed
          // keys), so extraction never doubts on the typed surface; kept
          // because the values come from result rows and "never
          // under-invalidate" outranks dead-code hygiene (footprint_test
          // pins the extractor side).
          if (conjunct.keys === null) {
            predicates = null;
            break;
          }
          // deno-coverage-ignore-stop
          if (base.eq?.some((pred) => pred.column === conjunct.column)) {
            continue;
          }
          predicates.push({ column: conjunct.column, keys: conjunct.keys });
          size += conjunct.keys.size;
        }
        if (predicates !== null && size > this.live.membershipCap) {
          if (!this.capWarned) {
            this.capWarned = true;
            this.live.core.warn(
              'membership-cap',
              `live ${this.model.key} query — include path "${
                conjuncts[0].path
              }" spans ${size} parent keys, above subscribe.membershipCap (${this.live.membershipCap}); that hop refreshes on every write to its table (raise the cap via createClient({ subscribe: { membershipCap } }))`,
            );
          }
          predicates = null;
        }
        const signature = predicates === null || predicates.length === 0
          ? null
          : membershipSignature(predicates);
        if (signature === (this.synced.get(table) ?? null)) continue;
        if (signature === null) {
          this.synced.delete(table);
          changes.set(table, { reg: base, floor: null });
        } else {
          this.synced.set(table, signature);
          changes.set(table, {
            reg: { ...base, eq: [...(base.eq ?? []), ...predicates!] },
            floor: base,
            // What a matching relay is told, apart from the static
            // conjuncts it already has (specs/relay-membership.md).
            dyn: predicates!,
          });
        }
      }
    }
    this.live.engine.resync(this, changes);
  }

  // ---------------------- LiveQuery (the engine's view) ----------------

  /** One walker-granted refresh. A statement the share group's leader still
   * has in flight answers it too, when that statement covers this member
   * (specs/subscription-index.md "Late joiners"). Otherwise the refreshing
   * member leads: stale group mates with open windows ride along, the
   * superset statement executes once, and every participant runs its own
   * finish over the shared raw rows. The total of a paginated surface is
   * re-counted unless every participant's marks were count-neutral
   * (specs/subscriptions.md "Count reuse"). */
  async refresh(settled: () => boolean): Promise<boolean> {
    this.futile = false;
    const { engine, core } = this.live;
    const plan = this.keyedPlan();
    if (plan !== undefined) {
      const outcome = await this.runKeyed(plan, settled);
      if (outcome !== 'fallback') return outcome;
      // Destroyed while the keyed statement ran: its group is left and its
      // marks are gone (specs/subscriptions.md "A subscription destroyed
      // while its refresh waits or runs").
      if (this.destroyed) return false;
    }
    const group = this.group;
    const flight = group.inflight;
    if (flight !== undefined && this.covered(flight)) {
      return this.join(flight, settled);
    }
    const riders: ShareMember[] = [];
    const epochs: number[] = [];
    for (const member of group.members.values()) {
      if (member.id === this.id) continue;
      if (engine.beginRide(member.id)) {
        riders.push(member);
        epochs.push(member.epoch);
      }
    }
    const superset = group.supersetQuery();
    const count = !this.reusesCount || !engine.countNeutral(this.id) ||
      riders.some((rider) => !engine.countNeutral(rider.id));
    const epoch = this.epoch;
    // Which node answers this execution (specs/read-replicas.md "Live
    // refreshes"): a standby only once it is proven to have replayed past
    // every participant's cause. The wait is bounded and happens before the
    // statement is issued, so a change consumed during it still commits
    // before the statement's snapshot and `expose` still covers it.
    const node = core.readers === undefined
      ? null
      : await core.readers.pickFor(this.readBarrier(riders));
    if (this.destroyed) {
      // Nothing was issued: each rider refreshes in a window of its own.
      for (const rider of riders) engine.endRide(rider.id, false);
      return false;
    }
    const mode: CompileMode = count ? 'run' : 'slim';
    let compiled: CompiledRefresh;
    let issued: InFlight;
    let delivered: Delivered;
    try {
      compiled = this.compile(superset, mode, node?.sql);
      // From here until the rows resync the membership sets, a change on a
      // membership table routes to every participant at the floor
      // (specs/subscription-membership.md "The race").
      engine.expose(this.id);
      for (const rider of riders) engine.expose(rider.id);
      core.counters.live.refreshes++;
      core.counters.live.rides += riders.length;
      if (!count) core.counters.live.countsReused++;
      const { pure } = compiled;
      issued = {
        leader: this.id,
        superset,
        count,
        union: group.props,
        late: false,
        delivered: this.dispatch(node, compiled, superset, mode)
          .then((raw) => deliver(raw, pure)),
      };
      group.inflight = issued;
      try {
        delivered = await issued.delivered;
      } finally {
        // A late joiner attaches to a statement still in flight only.
        if (group.inflight === issued) group.inflight = undefined;
      }
      // Every live statement is one row carrying its snapshot: marks that
      // landed mid-flight from transactions it saw are redundant
      // (specs/subscriptions.md "Redundant marks").
      // A slim statement's total is the previous one: a count-moving mark it
      // happened to see is not answered by it (specs/subscriptions.md).
      const counted = count || !this.reusesCount;
      engine.observe(this.id, delivered.snapshot, counted);
      for (const rider of riders) {
        engine.observe(rider.id, delivered.snapshot, counted);
      }
      // Resync before any finish — key extraction reads the raw rows.
      this.resync(epoch, compiled, delivered.raw);
    } catch (error) {
      core.counters.live.refreshErrors++;
      this.refreshError(error as Error);
      for (const rider of riders) {
        rider.rideError(error as Error);
        engine.endRide(rider.id, false);
      }
      return false;
    }
    // Shared rows are never mutated; with more than one reader, each
    // participant copies the object carriers it would otherwise alias.
    const copy = riders.length > 0 || issued.late;
    let ok = true;
    try {
      await this.settle(compiled, delivered, copy, settled);
    } catch (error) {
      core.counters.live.refreshErrors++;
      this.refreshError(error as Error);
      ok = false;
    }
    for (let i = 0; i < riders.length; i++) {
      let rideOk = true;
      try {
        await riders[i].rideFinish(issued, epochs[i], true);
      } catch (error) {
        riders[i].rideError(error as Error);
        rideOk = false;
      }
      engine.endRide(riders[i].id, rideOk);
    }
    return ok;
  }

  /** Whether this refresh can be answered by re-reading the marked rows
   * alone (specs/subscriptions.md "Keyed refresh"): rows are held, every mark
   * named a row, and every one of those rows is in them. Returns the keys to
   * re-read with the slots they occupy. */
  private keyedPlan(): { pks: Rec[]; slots: number[] } | undefined {
    const retained = this.retained;
    if (retained === undefined) return undefined;
    const marks = this.live.engine.keyedMarks(this.id);
    if (marks === null) return undefined;
    const pks: Rec[] = [];
    const slots: number[] = [];
    for (const key of marks) {
      const slot = retained.index.get(key);
      if (slot === undefined) return undefined; // not on this page — run in full
      pks.push(retained.keys[slot]);
      slots.push(slot);
    }
    return { pks, slots };
  }

  /** The query behind a keyed statement: this query's own shape with the
   * page bounds and the ordering dropped (a splice keeps the order it had)
   * and the `where` ANDed against the keys. Keeping the original `where` is
   * the safety net — a row that comes back missing means the prediction was
   * wrong, and the refresh falls back to the full statement. */
  private keyedQuery(pks: Rec[]): Rec {
    const props = this.model.meta.primaryKey;
    const keys: Rec = props.length === 1
      ? { [props[0]]: { in: pks.map((pk) => pk[props[0]]) } }
      : { OR: pks };
    const where = this.query.where === undefined
      ? keys
      : { AND: [this.query.where, keys] };
    const query: Rec = { ...this.query, where };
    delete query.page;
    delete query.pageSize;
    delete query.offset;
    delete query.orderBy;
    return query;
  }

  /** Re-read the marked rows, splice them into the rows held, and finish as
   * usual over the result. `'fallback'` means the splice could not be trusted
   * and the caller should run the full statement. */
  private async runKeyed(
    plan: { pks: Rec[]; slots: number[] },
    settled: () => boolean,
  ): Promise<boolean | 'fallback'> {
    const { engine, core } = this.live;
    const retained = this.retained!;
    const epoch = this.epoch;
    const mode: CompileMode = this.reusesCount ? 'slim' : 'run';
    try {
      const statement = this.compile(this.keyedQuery(plan.pks), mode)
        .statement as Fragment;
      // From here until the rows resync the membership sets, a change on a
      // membership table routes at the floor, exactly as a full refresh does.
      engine.expose(this.id);
      core.counters.live.refreshes++;
      const raw = await runStatement<Rec[]>(core, {
        model: this.model.key,
        verb: READ_VERB[this.kind],
        live: true,
      }, statement);
      const fresh = raw[0].data as Rec[];
      if (fresh.length !== plan.pks.length) return 'fallback';
      const data = [...(retained.raw.data as Rec[])];
      for (const row of fresh) {
        // deno-coverage-ignore-start -- the statement filtered on these very
        // keys, so a row it returns is one that was asked for, and a primary
        // key always has a canonical form; falling back is the safe answer
        // to a shape nobody can produce.
        const key = this.keyOf(row);
        const slot = key === undefined ? undefined : retained.index.get(key);
        if (slot === undefined) return 'fallback';
        // deno-coverage-ignore-stop
        data[slot] = row;
      }
      core.counters.live.keyed++;
      // A keyed refresh carries the previous total forward too: placement
      // neutrality implies count neutrality, so it is a count reuse as well
      // (specs/subscriptions.md "Count reuse").
      if (this.reusesCount) core.counters.live.countsReused++;
      const compiled = this.compile(this.query, mode);
      const delivered = deliver(
        [{ ...retained.raw, data, __snap: raw[0].__snap }],
        compiled.pure,
      );
      // Deliberately no `engine.observe`: this statement read some rows, so
      // its snapshot proves nothing about the rest of the result and must not
      // retire another transaction's mark (specs/subscriptions.md).
      this.resync(epoch, compiled, delivered.raw);
      await this.settle(compiled, delivered, false, settled);
    } catch (error) {
      core.counters.live.refreshErrors++;
      this.refreshError(error as Error);
      return false;
    }
    return true;
  }

  /** The read barrier of one shared execution: every participant's, merged
   * (specs/read-replicas.md "Live refreshes"). */
  private readBarrier(riders: readonly ShareMember[]): bigint | null {
    const { engine } = this.live;
    return mergeBarriers(
      [this.id, ...riders.map((rider) => rider.id)].map((id) =>
        engine.barrier(id)
      ),
    );
  }

  /** The refresh statement, on the node the router chose, with one retry on
   * the primary when that node could not be reached (specs/read-replicas.md
   * "Failover"). The retry recompiles because a statement is bound to the
   * connection it was compiled for; everything else about it is identical,
   * so the caller finishes over the original compile either way. */
  private async dispatch(
    node: ReplicaNode | null,
    compiled: CompiledRefresh,
    superset: Rec,
    mode: CompileMode,
  ): Promise<Rec[]> {
    const { core } = this.live;
    const op: Op = {
      model: this.model.key,
      verb: READ_VERB[this.kind],
      live: true,
    };
    if (node === null) {
      return await runStatement<Rec[]>(
        core,
        op,
        compiled.statement as Fragment,
      );
    }
    try {
      return await runStatement<Rec[]>(
        core,
        { ...op, replica: node.index },
        compiled.statement as Fragment,
      );
    } catch (error) {
      if (!core.readers!.failed(node, error)) throw error;
      return await runStatement<Rec[]>(
        core,
        op,
        this.compile(superset, mode).statement as Fragment,
      );
    }
  }

  /** Whether the statement in flight for the group answers this refresh:
   * its leader is still registered (a leader destroyed mid-flight took the
   * marks a joiner would inherit with it), it carries the total a paginated
   * member needs (a count-less statement was chosen for the members the
   * leader proved count-neutral — a joiner's total was not among them), and
   * its projection covers this member's (always, in exact groups). */
  private covered(flight: InFlight): boolean {
    if (!this.live.engine.registered(flight.leader)) return false;
    if (this.reusesCount && !flight.count) return false;
    if (this.scope.mode === 'exact') return true;
    for (const prop of this.scope.props) {
      if (!flight.union!.has(prop)) return false;
    }
    return true;
  }

  /** Ride a statement another member issued before this refresh began
   * (specs/subscription-index.md "Late joiners"): the rows answer this
   * member's marks only as far as their snapshot proves (engine.attach); a
   * failure of that statement is this member's failure too, followed by its
   * own window. */
  private async join(
    flight: InFlight,
    settled: () => boolean,
  ): Promise<boolean> {
    const { engine, core } = this.live;
    flight.late = true;
    engine.attach(this.id, flight.leader);
    engine.expose(this.id);
    core.counters.live.rides++;
    const epoch = this.epoch;
    try {
      const delivered = await flight.delivered;
      if (this.destroyed) return false;
      // A joinable flight always carries the total — covered() refuses a
      // count-less one to a paginated member, and a leader without a total
      // to reuse always counts — so its result reflects everything its
      // snapshot saw and prunes without the count-reuse caveat.
      engine.observe(this.id, delivered.snapshot);
      // The kinds without a total compile `run` and `slim` alike.
      const compiled = this.compile(flight.superset, 'run');
      this.resync(epoch, compiled, delivered.raw);
      await this.settle(compiled, delivered, true, settled);
      return true;
    } catch (error) {
      this.rideError(error as Error);
      return false;
    }
  }

  /** ShareMember: this member's own decode/customs/surface state +
   * projection over the shared raw rows, then its emit. */
  async rideFinish(
    flight: InFlight,
    epoch: number,
    copy: boolean,
  ): Promise<void> {
    const delivered = await flight.delivered;
    const compiled = this.compile(
      flight.superset,
      flight.count ? 'run' : 'slim',
    );
    this.resync(epoch, compiled, delivered.raw);
    await this.settle(
      compiled,
      delivered,
      copy,
      () => this.live.engine.settled(this.id),
    );
  }

  /** This member's share of a delivered execution. Nothing at all when the
   * finish is pure and the rows are the ones its last settled emit was built
   * from — the payload would hash equal (specs/subscription-index.md "Emit
   * suppression"); otherwise its own finish and projection, then the emit. */
  private async settle(
    compiled: CompiledRefresh,
    delivered: Delivered,
    copy: boolean,
    settled: () => boolean,
  ): Promise<void> {
    // Destroyed before or during the finish: no decode, no app resolver and
    // no projection for a subscription nobody reads — its share group, which
    // the projection consults, no longer has it.
    if (this.destroyed) return;
    if (
      !this.live.emitUnchanged && delivered.hash !== null &&
      delivered.hash === this.lastRaw
    ) {
      this.live.core.counters.live.suppressed++;
      return;
    }
    const rows = await compiled.finish(delivered.raw, copy);
    if (this.destroyed) return;
    this.streak = undefined; // the recovering `data` ends a failure streak
    this.emitData(this.projectPayload(rows), settled(), delivered.hash);
    this.retain(delivered.raw[0]);
  }

  rideError(error: Error): void {
    this.refreshError(error);
  }

  /** A failed refresh (B149): the engine retries it, backed off, until one
   * succeeds. `error` fires on the first failure of a streak, and again only
   * when the error changes class or message — a refresh past a server
   * `statement_timeout` emitted the same error every window. The recovering
   * `data` ends the streak. */
  private refreshError(error: Error): void {
    this.forget();
    this.futile = error instanceof CosmoError &&
      error.reason === 'result-too-large';
    const signature = `${error.name}\0${error.message}`;
    if (signature === this.streak) return;
    this.streak = signature;
    this.emitError(error);
  }

  /** An `error` with nobody listening is printed, once per live query, and
   * counted (B153). tseep drops an unlistened event, so a live query whose
   * setup failed — no publication, `wal_level = replica` — delivered one
   * `data` and then nothing, silently: a one-process dev test still saw
   * its own writes refresh, while a deploy got no cross-instance updates. */
  private emitError(error: Error): void {
    if (this.destroyed) return;
    // A `latest()` waiting for the first result hears it: delivered.
    const awaiting = this.awaiting;
    this.awaiting = [];
    for (const each of awaiting) each.reject(error);
    if (this.hasListeners('error') === true) {
      this.send('error', error);
      return;
    }
    if (awaiting.length > 0) return;
    this.live.core.counters.live.unheardErrors++;
    if (this.unheard) return;
    this.unheard = true;
    this.live.core.warn(
      'unheard-live-error',
      `a live query on ${this.model.key} failed with no \`error\` listener — ${error.message} (add .on('error', …) to handle it; later errors on this live query are counted in $metrics().live.unheardErrors, not printed)`,
      error,
    );
  }

  /** The `data` emit behind every refresh: suppressed when the payload is
   * unchanged since the last settled emit (specs/subscription-index.md "Emit
   * suppression") — over-invalidation costs a SELECT, never a render. A
   * non-settled emit leaves the next one unconditional so a UI waiting for
   * `last: true` always receives it; explicit refreshes and errors reset. */
  protected emitData(
    payload: unknown,
    settled: boolean,
    rawHash: string | null,
  ): void {
    if (!this.live.emitUnchanged) {
      const hash = payloadHash(payload);
      if (hash !== null && hash === this.lastHash) {
        this.live.core.counters.live.suppressed++;
        return;
      }
      this.lastHash = settled ? hash : null;
      this.lastRaw = settled ? rawHash : null;
    }
    this.emitted = { value: payload };
    const awaiting = this.awaiting;
    this.awaiting = [];
    for (const each of awaiting) each.resolve(payload);
    this.send('data', payload, settled);
    this.emitDelta(payload, settled);
  }

  /** The last `data` payload, `undefined` before the first (B273): what a
   * late joiner of a fanned-out live query — an SSE endpoint per request —
   * starts from, without caching the emission itself. */
  get current(): unknown {
    return this.emitted?.value;
  }

  /** `current` at once when there is one; else the first `data`. Rejects
   * on an `error` before it, and when the live query is destroyed first. */
  latest(): Promise<unknown> {
    if (this.emitted !== undefined) {
      return Promise.resolve(this.emitted.value);
    }
    if (this.destroyed) {
      return Promise.reject(
        new CosmoError({
          reason: 'invalid-state',
          message:
            `cosmo: latest() on a destroyed live ${this.model.key} query with no result`,
        }),
      );
    }
    return new Promise((resolve, reject) => {
      this.awaiting.push({ resolve, reject });
    });
  }

  /** The next emit is unconditional. */
  private forget(): void {
    this.lastHash = null;
    this.lastRaw = null;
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
    this.forget();
    this.emitError(error);
  }

  // ---------------------- public surface ----------------------

  patch(partial: Rec): void {
    this.assertLive('patch');
    const merged: Rec = { ...partial };
    // The projection and the subscribe knob are un-patchable by contract —
    // whatever a collapsed Omit let through, the originals win.
    // The client's tenancy too (specs/tenant-scopes.md): a patch cannot
    // re-scope a live query, nor lift its scope.
    for (const key of ['select', 'include', 'omit', 'subscribe', '$scope']) {
      if (this.query[key] !== undefined) merged[key] = this.query[key];
      else delete merged[key];
    }
    // A cursor token (B424) decodes before the query is compiled or keyed.
    if (merged.cursor !== undefined) {
      merged.cursor = untokenCursor(this.model, 'patch', merged.cursor);
    }
    this.carryPaging(merged);
    this.validate(merged);
    this.move(merged, merged);
  }

  reload(): void {
    this.assertLive('reload');
    this.forget(); // an explicit ask always answers
    this.live.engine.runNow(this);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    clearInterval(this.ticker);
    // A no-op when the abort itself is what destroys.
    this.lifetime?.signal.removeEventListener('abort', this.lifetime.onAbort);
    this.live.subscriptions.delete(this);
    this.live.engine.unregister(this);
    this.live.shares.leave(this.group, this.id);
    const awaiting = this.awaiting;
    this.awaiting = [];
    for (const each of awaiting) {
      each.reject(
        new CosmoError({
          reason: 'invalid-state',
          message:
            `cosmo: the live ${this.model.key} query was destroyed before its first result`,
        }),
      );
    }
    this.send('destroy');
    this.removeAllListeners();
  }

  /** Fill the paging a patch left out (B130): patch is for filter and
   * order, so the page size carries over — the position does not, since a
   * new filter or order makes it meaningless. */
  protected carryPaging(_merged: Rec): void {}

  /** Kind-specific state that follows an accepted move. */
  protected moved(): void {}

  /** Swap to a new query (patch, page navigation): atomically re-register
   * the recompiled footprint (and re-key the share group — the query is the
   * key), then answer immediately outside the window. */
  protected move(query: Rec, patch?: Rec): void {
    // Compile first: a query the runtime refuses throws here and leaves the
    // subscription on its old query, still refreshing (B366).
    const previous = this.query;
    this.query = query;
    let tables: Map<string, TableReg>;
    try {
      tables = this.buildTables();
    } catch (error) {
      this.query = previous;
      throw error;
    }
    if (patch !== undefined) this.send('patch', patch);
    this.forget(); // patch/navigation always answers
    this.streak = undefined; // and starts a new retry streak (B149)
    this.live.shares.leave(this.group, this.id);
    this.group = this.live.shares.join(this.model, this.kind, this);
    this.tables = tables;
    this.moved();
    this.live.engine.swap(this);
    this.send('loading');
    this.live.engine.runNow(this);
  }

  protected assertLive(what: string): void {
    if (this.destroyed) {
      throw new CosmoError({
        reason: 'invalid-state',
        message: `cosmo: ${what}() on a destroyed subscription`,
      });
    }
  }
}

// ---------------------- plain Subscription surfaces ----------------------

class FindOneLive extends BaseLive {
  protected override readonly kind = 'findOne';

  protected override get rowSurface(): boolean {
    return true;
  }

  protected override get keyable(): boolean {
    return true;
  }

  protected compile(
    query: Rec,
    mode: CompileMode,
    sql?: Sql,
  ): CompiledRefresh {
    const compiled = this.cached(
      query,
      mode,
      (ctx) => compileLiveOne(ctx, this.model, query),
      sql,
    );
    return {
      statement: compiled.statement,
      footprint: compiled.footprint,
      pure: !hasCustoms(compiled.plan),
      finish: async (raw, copy) => {
        const row = readingWith(
          bytesReader(this.live.core),
          () => decodeRow(compiled.plan, raw[0], copy),
        );
        this.captureKeys(row.data as Rec[]);
        await runCustoms(compiled.plan, [row]);
        return (row.data as Rec[])[0] ?? null;
      },
      rows: (raw) => ({ plan: compiled.level, rows: raw[0].data as Rec[] }),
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

  protected compile(
    query: Rec,
    mode: CompileMode,
    sql?: Sql,
  ): CompiledRefresh {
    const compiled = this.cached(query, mode, (ctx) => ({
      statement: compileLiveCount(ctx, this.model, query),
    }), sql);
    return {
      statement: compiled.statement,
      footprint: compiled.footprint,
      pure: true,
      finish: (raw) => Number(raw[0].n),
    };
  }

  protected validate(_query: Rec): void {}
}

class AggregateLive extends BaseLive {
  protected override readonly kind = 'aggregate';

  protected compile(
    query: Rec,
    mode: CompileMode,
    sql?: Sql,
  ): CompiledRefresh {
    const compiled = this.cached(
      query,
      mode,
      (ctx) => compileLiveAggregate(ctx, this.model, query),
      sql,
    );
    return {
      statement: compiled.statement,
      footprint: compiled.footprint,
      pure: true,
      // The one-row aggregate is small: copying it whole is cheaper than
      // knowing which of its values are object carriers. `copyShared` walks
      // it the way it walks a carrier — a `_max` over a timestamp column is
      // a Date, and the rest is jsonb.
      finish: (raw, copy) =>
        compiled.assemble(copy ? copyShared(raw[0]) as Rec : raw[0]),
    };
  }

  protected validate(_query: Rec): void {}
}

// ---------------------- PaginatedResult ----------------------

/** The page a query shows: numbered, or the one an offset (B254) falls in. */
function pageOf(query: Rec): number {
  const offset = query.offset as number | undefined;
  if (offset === undefined) return (query.page as number | undefined) ?? 1;
  const size = (query.pageSize as number | undefined) ?? Infinity;
  return Math.floor(offset / Math.max(1, size)) + 1;
}

abstract class PaginatedLive extends BaseLive {
  page: number;
  count = 0;
  pages = 1;

  constructor(live: LiveContext, model: RuntimeModel, query: Rec) {
    super(live, model, query);
    this.page = pageOf(query);
  }

  get pageSize(): number {
    return (this.query.pageSize as number | undefined) ?? Infinity;
  }

  /** An offset page (B254) starts at its row, not at a page boundary. */
  private get offset(): number | undefined {
    return this.query.offset as number | undefined;
  }

  get hasNext(): boolean {
    const offset = this.offset;
    return offset === undefined
      ? this.page < this.pages
      : offset + this.pageSize < this.count;
  }

  get hasPrev(): boolean {
    const offset = this.offset;
    return offset === undefined ? this.page > 1 : offset > 0;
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
      throw new CosmoError({
        reason: 'invalid-query',
        message: `cosmo: jump(${page}) — pages are 1-based integers`,
      });
    }
    const query: Rec = { ...this.query, page };
    delete query.offset;
    this.move(query);
  }

  /** On an offset page, `next()`/`prev()` move the offset by `pageSize`
   * (to no less than 0); `jump(n)` lands on numbered page `n`. */
  next(): void {
    if (!this.hasNext) return;
    const offset = this.offset;
    if (offset === undefined) this.jump(this.page + 1);
    else this.slide('next', offset + this.pageSize);
  }

  prev(): void {
    if (!this.hasPrev) return;
    const offset = this.offset;
    if (offset === undefined) this.jump(this.page - 1);
    else this.slide('prev', Math.max(0, offset - this.pageSize));
  }

  private slide(method: string, offset: number): void {
    this.assertLive(method);
    this.move({ ...this.query, offset });
  }

  first(): void {
    this.jump(1);
  }

  last(): void {
    this.jump(this.pages);
  }

  protected override moved(): void {
    this.page = pageOf(this.query);
  }

  /** An offset surface keeps its `pageSize` and returns to page 1. */
  protected override carryPaging(merged: Rec): void {
    if (merged.pageSize === undefined && this.query.pageSize !== undefined) {
      merged.pageSize = this.query.pageSize;
    }
    if (
      merged.pageSize !== undefined && merged.page === undefined &&
      merged.offset === undefined
    ) {
      merged.page = 1;
    }
  }
}

class ListLive extends PaginatedLive {
  protected override readonly kind: 'list' | 'uncounted' = 'list';

  protected override get rowSurface(): boolean {
    return true;
  }

  protected override deltaRows(payload: unknown): Rec[] {
    return (payload as { data: Rec[] }).data;
  }

  /** `DISTINCT ON` picks one row per group by the ordering, so which row
   * represents a group is not a property of that row alone — no splice. */
  protected override get keyable(): boolean {
    return this.query.distinct === undefined;
  }

  protected override projectPayload(payload: unknown): unknown {
    const keep = this.keepSet();
    if (keep === null) return payload;
    const result = payload as { data: Rec[]; count: number };
    return {
      data: result.data.map((row) => projectRow(row, keep)),
      count: result.count,
    };
  }

  protected override get reusesCount(): boolean {
    return true;
  }

  protected compile(
    query: Rec,
    mode: CompileMode,
    sql?: Sql,
  ): CompiledRefresh {
    const compiled = this.cached(
      query,
      mode,
      (ctx) => compileLiveList(ctx, this.model, query, mode !== 'slim'),
      sql,
    );
    return {
      statement: compiled.statement,
      footprint: compiled.footprint,
      pure: !hasCustoms(compiled.plan),
      finish: async (raw, copy) => {
        const row = readingWith(
          bytesReader(this.live.core),
          () => decodeRow(compiled.plan, raw[0], copy),
        );
        this.captureKeys(row.data as Rec[]);
        await runCustoms(compiled.plan, [row]);
        // A slim refresh carries no total: the marks behind it proved the
        // previous one still holds (specs/subscriptions.md "Count reuse").
        const count = mode === 'slim' ? this.count : row.count as number;
        this.updatePagination(count);
        return { data: row.data, count };
      },
      rows: (raw) => ({ plan: compiled.level, rows: raw[0].data as Rec[] }),
    };
  }

  protected validate(query: Rec): void {
    if (
      query.cursor !== undefined || query.take !== undefined ||
      query.skip !== undefined
    ) {
      throw new CosmoError({
        reason: 'invalid-query',
        message:
          'cosmo: patch() cannot switch an offset PaginatedResult into cursor mode (docs/querying/pagination.md)',
      });
    }
  }
}

/** The offset surface opened with `subscribe: { count: false }` (B233): page
 * navigation without a total. No refresh counts — on a large table the
 * count was the cost left once the window stopped projecting every row —
 * and `hasNext` reads one row peeked past the page. `last()` has no page to
 * go to; the type layer leaves it, `count` and `pages` out. */
class UncountedListLive extends ListLive {
  protected override readonly kind = 'uncounted';
  /** The last refresh found a row past the page. */
  private more = false;

  override get hasNext(): boolean {
    return this.more;
  }

  override last(): void {
    throw new CosmoError({
      reason: 'invalid-query',
      message:
        'cosmo: last() needs the total, and this PaginatedResult was opened with subscribe: { count: false } — jump(n) to a page, or subscribe with the count',
    });
  }

  protected override get reusesCount(): boolean {
    return false;
  }

  protected override projectPayload(payload: unknown): unknown {
    const keep = this.keepSet();
    if (keep === null) return payload;
    const result = payload as { data: Rec[] };
    return { data: result.data.map((row) => projectRow(row, keep)) };
  }

  protected override compile(
    query: Rec,
    mode: CompileMode,
    sql?: Sql,
  ): CompiledRefresh {
    const compiled = this.cached(
      query,
      mode,
      (ctx) => compileLiveList(ctx, this.model, query, false, true),
      sql,
    );
    // The page's rows: the peek row is beyond it.
    const pageSize = query.pageSize as number | undefined;
    const pageRows = (rows: Rec[]) =>
      pageSize === undefined ? rows : rows.slice(0, pageSize);
    return {
      statement: compiled.statement,
      footprint: compiled.footprint,
      pure: !hasCustoms(compiled.plan),
      finish: async (raw, copy) => {
        const row = readingWith(
          bytesReader(this.live.core),
          () => decodeRow(compiled.plan, raw[0], copy),
        );
        const all = row.data as Rec[];
        const rows = pageRows(all);
        this.more = rows.length < all.length;
        this.captureKeys(rows);
        row.data = rows; // resolvers see (and internals strip from) the page
        await runCustoms(compiled.plan, [row]);
        return { data: rows };
      },
      // The peek row's children never affect the emitted rows
      // (specs/subscription-membership.md), as on the cursor surface.
      rows: (raw) => ({
        plan: compiled.level,
        rows: pageRows(raw[0].data as Rec[]),
      }),
    };
  }
}

/** The offset findMany's `subscribe.count`: absent or `true` counts,
 * `false` opens the uncounted surface. The other live surfaces have no
 * total to opt out of, so the key there is refused rather than ignored. */
function uncounted(query: Rec, surface: string | undefined): boolean {
  const knob = query.subscribe;
  if (typeof knob !== 'object' || knob === null) return false;
  const count = (knob as Rec).count;
  if (count === undefined) return false;
  if (surface !== undefined) {
    throw new CosmoError({
      reason: 'invalid-query',
      message:
        `cosmo: subscribe.count is the offset findMany's — a live ${surface} has no total to leave out`,
    });
  }
  if (typeof count !== 'boolean') {
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: subscribe.count must be true or false, got ${
        showValue(count)
      }`,
    });
  }
  return !count;
}

class GroupByLive extends PaginatedLive {
  protected override readonly kind = 'groupBy';

  protected override get reusesCount(): boolean {
    return true;
  }

  protected compile(
    query: Rec,
    mode: CompileMode,
    sql?: Sql,
  ): CompiledRefresh {
    const compiled = this.cached(
      query,
      mode,
      (ctx) => compileGroupByLive(ctx, this.model, query, mode !== 'slim'),
      sql,
    );
    return {
      statement: compiled.statement,
      footprint: compiled.footprint,
      pure: true,
      finish: (raw, copy) => {
        // A page of groups: copied whole when shared (see AggregateLive).
        const row = copy ? copyShared(raw[0]) as Rec : raw[0];
        const count = mode === 'slim' ? this.count : Number(row.n);
        const data = (row.data as Rec[]).map(compiled.assemble);
        this.updatePagination(count);
        return { data, count };
      },
    };
  }

  protected validate(query: Rec): void {
    if (!Array.isArray(query.by) || query.by.length === 0) {
      throw new CosmoError({
        reason: 'invalid-query',
        message: 'cosmo: a groupBy subscription patch needs a non-empty `by`',
      });
    }
  }
}

// ---------------------- CursorPaginatedResult ----------------------

class CursorLive extends BaseLive {
  hasNext = false;
  hasPrev = false;
  startCursor: Rec | null = null;
  endCursor: Rec | null = null;

  protected override readonly kind = 'cursor';

  /** The window the surface was opened on: a patch that leaves out the
   * cursor restarts there (B130). */
  private readonly opened: { cursor: unknown; take: unknown };

  constructor(live: LiveContext, model: RuntimeModel, query: Rec) {
    super(live, model, query);
    this.opened = { cursor: query.cursor, take: query.take };
  }

  /** A cursor surface keeps its window size (`take`) and restarts from the
   * cursor it was opened on, reading forward as it did then. */
  protected override carryPaging(merged: Rec): void {
    if (merged.cursor === undefined) {
      merged.cursor = this.opened.cursor;
      delete merged.skip;
      if (merged.take === undefined) merged.take = this.opened.take;
    }
    if (merged.take === undefined) merged.take = this.query.take;
  }

  protected override get rowSurface(): boolean {
    return true;
  }

  protected override deltaRows(payload: unknown): Rec[] {
    return (payload as { data: Rec[] }).data;
  }

  protected override projectPayload(payload: unknown): unknown {
    const keep = this.keepSet();
    if (keep === null) return payload;
    const result = payload as { data: Rec[] };
    return { data: result.data.map((row) => projectRow(row, keep)) };
  }

  protected compile(
    query: Rec,
    mode: CompileMode,
    sql?: Sql,
  ): CompiledRefresh {
    const compiled = this.cached(
      query,
      mode,
      (ctx) => compileLiveCursor(ctx, this.model, query),
      sql,
    );
    return {
      statement: compiled.statement,
      footprint: compiled.footprint,
      pure: !hasCustoms(compiled.plan),
      finish: async (raw, copy) => {
        const row = readingWith(
          bytesReader(this.live.core),
          () => decodeRow(compiled.plan, raw[0], copy),
        );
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
        this.captureKeys(rows);
        row.data = rows; // resolvers see (and internals strip from) the window
        await runCustoms(compiled.plan, [row]);
        return { data: rows };
      },
      // The peek row is beyond the window: its children never affect the
      // emitted rows or `hasNext` (specs/subscription-membership.md).
      rows: (raw) => ({
        plan: compiled.level,
        rows: (raw[0].data as Rec[]).slice(0, compiled.fetch),
      }),
    };
  }

  protected validate(query: Rec): void {
    if (
      query.cursor === undefined || typeof query.take !== 'number' ||
      query.page !== undefined || query.pageSize !== undefined
    ) {
      throw new CosmoError({
        reason: 'invalid-query',
        message:
          'cosmo: a CursorPaginatedResult patch needs `cursor` + `take` and no `page`/`pageSize` (docs/querying/pagination.md)',
      });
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
  // A live query rides the client scope, even one a `$transaction`
  // callback's `tx` opens: its refreshes run outside the callback's mark
  // (B213), or each would be refused as the outer client inside it.
  return outsideCallback(() => {
    const offset = kind === 'findMany' && query.cursor === undefined;
    const bare = uncounted(
      query,
      offset ? undefined : kind === 'findMany' ? 'cursor findMany' : kind,
    );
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
        if (!offset) return new CursorLive(live, model, query).start();
        return bare
          ? new UncountedListLive(live, model, query).start()
          : new ListLive(live, model, query).start();
    }
  });
}
