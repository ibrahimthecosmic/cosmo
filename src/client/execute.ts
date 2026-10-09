// Shared statement execution: the one place a cosmo statement is awaited
// (specs/observability.md "Implementation shape") — timed, counted, its
// error mapped (specs/errors.md), the query hook fired — plus mutation
// execution: run a compiled mutation statement, validate its connect
// checks, and decode the read-back row / count. Used by the model-client
// verbs, the MutationStream row loop and the live refreshes.
import type { Warn } from './warnings.ts';
import type { Fragment, Sql } from 'postgres';
import { refuseOuterScope } from './callback-scope.ts';
import type { QueryEvent } from '../types/client.ts';
import type { Ctx, TenantScope } from './context.ts';
import {
  ConcurrencyError,
  ConnectionError,
  CosmoError,
  mapError,
  NotFoundError,
  QueryTimeoutError,
  TransactionAbortedError,
  typeDrift,
  UniqueViolationError,
  VersionConflictError,
} from './errors.ts';
import type { RuntimeModel, RuntimeSchema } from './schema.ts';
import {
  type Check,
  type CompiledMutation,
  compileReread,
  type ImageColumn,
} from './mutate.ts';
import {
  checkCarriers,
  decodeRow,
  decodeRows,
  type RowPlan,
  runCustoms,
} from './decode.ts';
import { type BytesReader, readingWith } from './lazy-bytes.ts';
import { scopeReaches } from './tenancy.ts';
import { describe, type EnvOf, labelOf, type StatementCache } from './cache.ts';
import type { ReadCache } from './read-cache.ts';
import { type Counters, poolMetrics } from './metrics.ts';
import {
  isConnectionError,
  refusedAtConnect,
  type ReplicaRouter,
} from './replicas.ts';
import type { Verification } from './verify.ts';
import { clearTimeout, monotonicNow, setTimeout } from '../runtime/timers.ts';

type Rec = Record<string, unknown>;

/** The row images one committed mutation statement produced for one
 * written table and kind (specs/subscription-selfwrite.md): the decoded
 * jsonb rows, or 'over' when more than the cap came back. */
export interface SelfWriteImages extends Omit<ImageColumn, 'alias'> {
  rows: Rec[] | 'over';
}

/** The self-write fast path as one connection scope sees it: which tables
 * to image (the engine's registration index), the row cap, and where
 * finished statements' images go — straight to the engine outside a
 * transaction, into a buffer flushed at COMMIT inside one. */
export interface SelfWriteContext {
  watched(schema: string, table: string): boolean;
  cap: number;
  push(images: SelfWriteImages[]): void;
}

export interface ClientCore {
  sql: Sql;
  schema: RuntimeSchema;
  defaultLang: string | undefined;
  /** Unset when the fast path is off (`subscribe: { selfWrite: false }`). */
  selfWrite?: SelfWriteContext;
  /** The client's statement cache (specs/statement-cache.md), shared by
   * every connection scope of the client; unset when `cache.statements` is
   * `false`. */
  cache?: StatementCache;
  /** The client's counters (specs/observability.md), shared by every scope. */
  counters: Counters;
  /** The query hook, when the client set one. */
  onQuery?: (event: QueryEvent) => void;
  /** `queryTimeout` (B196): the deadline, in ms, of a statement that has no
   * signal of its own. */
  queryTimeout?: number;
  /** A connection scope's cancellation signal: a $transaction's `signal`
   * option, which every statement of that transaction honors beside the
   * query's own (specs/cancellation.md). Unset on the client's own scope. */
  signal?: AbortSignal;
  /** The read router (specs/read-replicas.md), when the client was given
   * replicas. Unset on `$primary`'s scope and inside a transaction, which
   * are the two scopes that must stay on the primary. */
  readers?: ReplicaRouter;
  /** Set on a $transaction's scope: reads may `lock` their rows
   * (specs/row-locking.md) — outside one the lock would end with the
   * statement, so the model clients refuse it. */
  transaction?: boolean;
  /** The read cache (specs/read-cache.md), when `cache.reads` configured
   * one. Shared by every scope of the client; the model clients skip it
   * inside a transaction, which has its own snapshot. */
  readCache?: ReadCache;
  /** Set on a transaction's scope: `reason` is filled when the transaction
   * commits or rolls back, and a statement dispatched after that rejects —
   * the connection is back in the pool, so it would run outside the
   * transaction, autocommitted (B126). */
  ended?: Ended;
  /** The schema check `verifySchema: true` started at `createClient`
   * (specs/metadata.md "Schema verification"), shared by every scope. Unset
   * — the default — is no check and no gate. */
  verify?: Verification;
  /** The server-settings check (settings.ts#settingsCheck), run before and
   * after every statement. Unset in unit harnesses that build a core by
   * hand. */
  settings?: () => void;
  /** `createClient({ name })` (B269): carried on every `QueryEvent`. */
  name?: string;
  /** The client's own pool on the primary, where a failure reads the
   * catalog (errors.ts#typeDrift, B389): a transaction's connection is
   * aborted by then. Unset in unit harnesses that build a core by hand. */
  catalog?: Sql;
  /** The client's tenancy (specs/tenant-scopes.md): a `$scope` client's
   * tenant, or `'unscoped'`. Unset on the root client. */
  tenant?: TenantScope | 'unscoped';
  /** The client's warnings (warnings.ts), prefixed with its name and routed
   * to `onWarning`. */
  warn: Warn;
}

/** What a statement is, for the hook: the model, the model-client verb,
 * whether it ran on behalf of a live query, and which node served it — a
 * replica's index, or undefined for the primary (specs/read-replicas.md). */
export interface Op {
  model: string;
  verb: string;
  live?: boolean;
  replica?: number;
  /** The statement writes (B196): an abort waits `WRITE_GRACE_MS` for its
   * real outcome before rejecting, so a committed write resolves. */
  write?: boolean;
  /** Outside `queryTimeout` — `$refresh`, which runs as long as the view
   * takes to build and has no signal to opt in with. */
  untimed?: boolean;
  /** A write's query: a rejected value's message names the payload column
   * it went to (errors.ts#rejectedColumn, B372). */
  query?: Record<string, unknown>;
}

/** Await one dispatched statement: time it, count it, map a rejection to
 * its cosmo class, fire the hook, then return the rows or rethrow. Text
 * and parameters are rendered only when a hook is set. A `signal` cancels
 * it (specs/cancellation.md); its `reason` is not a PostgresError, so it
 * passes through `mapError` untouched and reaches the hook and the caller
 * as it is. */
export async function runStatement<T extends unknown[]>(
  core: ClientCore,
  op: Op,
  statement: Fragment,
  signal?: AbortSignal,
  remap?: (raised: unknown) => Error | undefined,
): Promise<T> {
  // Before dispatch, and before the counters: an aborted query never
  // becomes a statement (specs/cancellation.md).
  signal?.throwIfAborted();
  refuseEnded(core);
  // A query built outside a callback and awaited inside one (B213): the
  // model clients refuse the call itself, this the dispatch.
  refuseOuterScope(core, `client.${op.model}.${op.verb}()`);
  // And before that, for a `verifySchema: true` client: the one schema check
  // the client made at `createClient` (specs/metadata.md "Schema
  // verification"). Here rather than around `createClient`, which is
  // synchronous and has nothing to throw from — this is the one place a
  // cosmo statement is awaited, so it is the one place the check can hold
  // one back. Not timed as part of the statement.
  if (core.verify?.open === false) await core.verify.ready;
  core.settings?.();
  const started = monotonicNow();
  let rows: T | undefined;
  let failed = false;
  let error: unknown;
  const timeout = signal === undefined
    ? deadline(core, op, statement)
    : undefined;
  try {
    rows = await awaitStatement<T>(
      statement,
      signal ?? timeout?.signal,
      op.write === true,
    );
    // The first statement on a fresh pool is the first that knows the
    // server's settings: its rows were read under them.
    core.settings?.();
  } catch (raised) {
    failed = true;
    error = connectionLost(
      remap?.(raised) ?? mapError(core.schema, raised, op, statement),
      op,
      core.ended !== undefined,
    );
    // A column whose type changed under the client, confirmed in the
    // catalog (B389).
    if (core.catalog !== undefined) {
      error = await typeDrift(core.schema, core.catalog, error, op.model);
    }
    // Built here, inside the caller's await, so the stack reaches the call
    // site (B371): a deadline's error rather than in the timer that fired
    // it, and a pass-through with the caller's frames and the statement.
    if (error instanceof TimeoutReason) {
      error = error.error();
    } else if (isPostgresError(error)) passThrough(error, op);
    if (core.ended !== undefined) {
      error = aborted(core.ended, error);
      if (!(error instanceof TransactionAbortedError)) {
        core.ended.failure = { error, op };
      }
    }
  } finally {
    timeout?.clear();
  }
  const { durationMs, queuedMs } = timing(statement, started);
  const { statements } = core.counters;
  statements.count++;
  statements.totalMs += durationMs;
  statements.queuedMs += queuedMs;
  if (failed) statements.errors++;
  if (core.onQuery !== undefined) {
    const { text, params } = describe(core.sql, statement);
    core.onQuery({
      model: op.model,
      verb: op.verb,
      label: labelOf(statement),
      live: op.live ?? false,
      sql: text,
      params,
      durationMs,
      queuedMs,
      rows: failed ? undefined : rows!.length,
      error: failed ? error as Error : undefined,
      replica: op.replica ?? null,
      client: core.name,
    });
  }
  if (failed) throw error;
  return rows!;
}

/** How a scope reads a `LazyBytes` handle's chunks (specs/lazy-bytes.md):
 * through `runStatement` on its core — timed, hooked, mapped, and refused
 * once a transaction scope has ended — on `sql`, the node or connection
 * the read ran on. */
export function bytesReader(
  core: ClientCore,
  sql: Sql = core.sql,
): BytesReader {
  return {
    sql,
    run: (op, statement) => runStatement(core, op, statement),
    ended: () => endedAs(core.ended) !== undefined,
  };
}

/** What a `queryTimeout` deadline aborts with: the `QueryTimeoutError`'s
 * facts, taken when the timer fired, for `runStatement` to build the error
 * from inside the caller's await (B371) — its own deadline's, or a span's
 * (`spanDeadline`). */
class TimeoutReason {
  readonly error: () => QueryTimeoutError;
  constructor(error: () => QueryTimeoutError) {
    this.error = error;
  }
}

/** A driver error cosmo does not map (a trigger's `RAISE`, a missing
 * function, a permission): the driver's own object — its class, `name`,
 * `code` and fields are the pass-through contract — named for the
 * statement it failed (`model`, `verb`) and with the caller's frames on its
 * stack, which otherwise ends in the driver's socket handler (B371). Taken
 * after an `await`, so V8's async frames lead to the call site; a cost on
 * the failure path only. */
function passThrough(raised: Error, op: Op): void {
  Object.assign(raised, { model: op.model, verb: op.verb });
  appendCaller(raised, new Error());
}

/** The driver's server error — never a caller's abort reason, which is
 * theirs and stays untouched. */
function isPostgresError(error: unknown): error is Error {
  return error instanceof Error && error.name === 'PostgresError';
}

/** `error`'s stack with the frames of `here` below its first line — taken
 * inside an async function after an `await`, so they lead to the code that
 * awaited — appended once, skipping any it already holds. */
export function appendCaller(error: Error, here: Error): Error {
  return appendFrames(error, String(here.stack).split('\n').slice(2));
}

/** `error`'s stack with `lines` appended, skipping any it already holds —
 * `appendCaller`'s, and `$transaction`'s caller frames (B298). */
export function appendFrames(error: Error, lines: string[]): Error {
  // The driver redefines a server error's `stack` read-only, but leaves it
  // configurable — so it is redefined, never assigned (assigning threw a
  // TypeError for every raw error leaving a transaction, B381). A stack
  // that is neither is left as it is.
  const own = Object.getOwnPropertyDescriptor(error, 'stack');
  if (own?.writable === false && own.configurable === false) return error;
  const stack = String(error.stack);
  const frames = lines.filter((frame) => !stack.includes(frame));
  if (frames.length > 0) {
    Object.defineProperty(error, 'stack', {
      value: `${stack}\n${frames.join('\n')}`,
      writable: true,
      configurable: true,
      enumerable: own?.enumerable ?? false,
    });
  }
  return error;
}

/** A connection failure in cosmo's words (B298, specs/errors.md
 * "Connection failures"): built here, inside the caller's await, so its
 * stack carries the call site, and named for the statement it cost. Inside
 * a transaction (`inTransaction`) the server rolled it back, certainly —
 * nothing reached COMMIT through a statement — so it is retryable (B343). */
function connectionLost(
  error: unknown,
  op: Op,
  inTransaction: boolean,
): unknown {
  if (error instanceof CosmoError || !isConnectionError(error)) return error;
  const raised = error as Error & { code?: unknown };
  // Every shape isConnectionError admits carries a string code: Node stamps
  // the errno beside the `syscall`.
  const code = String(raised.code);
  // A server that refused the connection (B414) ran nothing: there is no
  // transaction for a retry to re-run, and the class alone says so.
  if (refusedAtConnect(raised)) {
    return new ConnectionError({
      code,
      model: op.model,
      verb: op.verb,
      message:
        `cosmo: ${op.model}.${op.verb}: the server refused the connection — ${raised.message} (SQLSTATE ${code})`,
      cause: raised,
      retryable: false,
    });
  }
  return new ConnectionError({
    code,
    model: op.model,
    verb: op.verb,
    message: `cosmo: ${op.model}.${op.verb}: the connection failed — ${
      raised.message || code
    } (${code})${inTransaction ? ' — the transaction rolled back' : ''}`,
    cause: raised,
    retryable: inTransaction,
  });
}

/** One settled statement's time, split where the driver says it started
 * on its connection (fork v3.8.7's `startedAt`, B181): before it, the wait
 * for a pool connection or behind a pipelined statement; after it, the
 * statement's own. A statement that never started — aborted while it
 * waited — spent all of its time waiting. */
function timing(
  statement: Fragment,
  dispatched: number,
): { durationMs: number; queuedMs: number } {
  const settled = monotonicNow();
  const startedAt = (statement as unknown as { startedAt: number }).startedAt ||
    settled;
  return { durationMs: settled - startedAt, queuedMs: startedAt - dispatched };
}

/** A transaction scope's end (B126, B186): `closing` from the moment a
 * manual `$commit` / `$rollback` is called, `reason` once it is known. */
export interface Ended {
  reason?: 'committed' | 'rolled back';
  closing?: boolean;
  /** The scope's last statement failure (B224): the error that aborted
   * the transaction, when a later statement meets 25P02. The last, not the
   * first — after a savepoint rolled back past one failure, the next abort
   * is the next failure's. */
  failure?: { error: unknown; op: Op };
  /** The connection loss that ended the transaction before COMMIT (B343),
   * for the refusal a statement still in its callback meets. */
  lost?: ConnectionError;
}

/** A 25P02 in cosmo's words (B224): which statement aborted the
 * transaction, as its cause. A driver retry that failed this way (a stale
 * cached plan, fork 3.8.3) keeps its own cause, which the retry predicate
 * reads. */
function aborted(ended: Ended, wire: unknown): unknown {
  const raised = wire as Error & { code?: unknown; cause?: unknown };
  if (raised?.code !== '25P02' || raised.name !== 'PostgresError') {
    return wire;
  }
  const failure = ended.failure;
  const by = failure === undefined
    ? ''
    : ` (${failure.op.model}.${failure.op.verb}: ${
      (failure.error as Error).name
    })`;
  return new TransactionAbortedError({
    message:
      `cosmo: this transaction was aborted by an earlier statement${by} — every statement after it fails until the transaction ends; to continue past a failure, catch it inside a \`$savepoint\` (on a manual transaction, \`await client.$transaction()\`)`,
    code: '25P02',
    model: undefined,
    schema: undefined,
    table: undefined,
    constraint: undefined,
    cause: (failure?.error ?? raised.cause ?? raised) as Error,
  });
}

/** Why a transaction scope refuses a statement, or undefined while it is
 * open. */
export function endedAs(ended: Ended | undefined): string | undefined {
  if (ended === undefined) return undefined;
  return ended.reason ?? (ended.closing === true ? 'ended' : undefined);
}

/** A query built on a transaction's client and first awaited after that
 * transaction ended (B126): its connection went back to the pool, and the
 * statement would run outside the transaction. */
function refuseEnded(core: ClientCore): void {
  const reason = endedAs(core.ended);
  if (reason === undefined) return;
  const lost = core.ended!.lost;
  if (lost !== undefined) {
    // The server ended it while the callback still ran (B343): the query
    // was awaited inside, and "await it inside" would be the wrong advice.
    throw new CosmoError({
      reason: 'invalid-state',
      message:
        `cosmo: this query's $transaction lost its connection (${lost.code}) — the transaction rolled back; \`retry: true\` runs the callback again (docs/transactions/manual-form.md)`,
      cause: lost,
    });
  }
  throw new CosmoError({
    reason: 'invalid-state',
    message:
      `cosmo: this query was created inside a $transaction that has already ${reason} — await it inside the transaction, or build it on the client to run it on its own (docs/transactions/manual-form.md)`,
  });
}

/** The driver's pending query, as far as streaming needs it. */
interface Cursorable {
  cursor(rows: number): AsyncIterable<Rec[]>;
}

/** …and as far as cancellation needs it. The driver hands back the promise
 * for the second connection a CancelRequest opens (fork v3.7.4+; earlier
 * versions returned `null`). `cancellable()` (fork v3.8.6+) keeps the
 * statement off a busy connection's pipeline: pipelined, it is on the wire
 * but not running, and a cancel could only mark it — the CancelRequest went
 * out once the statement ahead of it had finished, so a deadline on a
 * saturated pool settled when the pool freed up (B169). Queued in the pool
 * instead, a cancel dequeues it. */
interface Cancelable {
  cancel(): Promise<void> | void;
  cancellable(): unknown;
}

/** Cancel one dispatched statement, swallowing the CancelRequest's own
 * failure: that promise rejects when the second connection it needs cannot be
 * opened, and an unhandled rejection is fatal on Node by default. The caller
 * is already getting the abort as its rejection — a cancel that could not be
 * delivered adds nothing but a crash. */
function cancelStatement(statement: Fragment): void {
  Promise.resolve((statement as unknown as Cancelable).cancel())
    .catch(() => {});
}

/** The effective signal for one statement: the query's own, the scope's (a
 * $transaction's), or an `any` of both — whichever fires first cancels, and
 * the reason is that one's (specs/cancellation.md "Two signals"). */
export function anySignal(
  own: AbortSignal | undefined,
  scope: AbortSignal | undefined,
): AbortSignal | undefined {
  if (own === undefined) return scope;
  if (scope === undefined) return own;
  return AbortSignal.any([own, scope]);
}

/** How long an aborted write waits for its real outcome (B196): a server
 * that is there answers the CancelRequest — or finishes the statement —
 * well within it, and a committed write then resolves rather than being
 * reported as cancelled. The driver loses a connection whose cancelled
 * statement is still unsettled after its own `cancel_timeout` (the same 2
 * s), so a write on a connection that stopped answering settles then. */
export const WRITE_GRACE_MS = 2000;

/** The `queryTimeout` deadline of a statement with no signal of its own
 * (B196): a signal whose reason is the `QueryTimeoutError`, and `clear` for
 * when the statement settled first. Undefined without the option, or for an
 * `untimed` statement. The timer is unref'd: a pending deadline never holds
 * a process open. */
function deadline(
  core: ClientCore,
  op: Op,
  statement?: Fragment,
): { signal: AbortSignal; clear(): void } | undefined {
  const ms = core.queryTimeout;
  if (ms === undefined || op.untimed === true) return undefined;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    // Which wait it was (B238): `startedAt` is set once the statement is
    // the one its connection's backend works on (timing, above). A span
    // of statements (`spanDeadline`) is under way by construction.
    const started = statement === undefined ||
      (statement as unknown as { startedAt?: number }).startedAt! > 0;
    const pool = started || core.transaction === true
      ? undefined
      : poolMetrics(core.sql);
    // The facts now; the error itself in the awaiting function (B371).
    const reason = new TimeoutReason(() =>
      new QueryTimeoutError({
        model: op.model,
        verb: op.verb,
        timeoutMs: ms,
        started,
        pool,
      })
    );
    controller.abort(reason);
  }, ms);
  (timer as { unref?: () => void }).unref?.();
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

/** A `queryTimeout` deadline over a span of work rather than one statement
 * (B407): a streamed `LazyBytes` write, whose COPY waits on the app's source
 * and is no statement `runStatement` could time. Its signal goes to every
 * statement of the span, which `runStatement` turns into the
 * `QueryTimeoutError` as it does its own; `timedOut` does the same for what
 * rejected outside one. Undefined without the option. */
export function spanDeadline(
  core: ClientCore,
  op: Op,
): { signal: AbortSignal; clear(): void } | undefined {
  return deadline(core, op);
}

/** `raised` as the caller sees it: a deadline's reason becomes its
 * `QueryTimeoutError`, built here, in the awaiting function (B371). */
export function timedOut(raised: unknown): unknown {
  return raised instanceof TimeoutReason ? raised.error() : raised;
}

/** Await one dispatched statement under the caller's cancellation contract
 * (specs/cancellation.md): an abort in flight cancels it through the driver
 * — a queued query is dequeued, an active one gets a CancelRequest — and the
 * rejection the caller sees is the signal's own `reason`, never the 57014 our
 * own cancel caused. The driver dispatches on the first `then` (after a
 * microtask), so the caller's pre-dispatch check has already kept an aborted
 * query off the wire.
 *
 * When the rejection comes (B196): a read rejects at the abort — its result
 * is worth nothing to a caller who withdrew, and on a connection that
 * stopped answering the statement may never settle at all. A write waits up
 * to `WRITE_GRACE_MS` for its real outcome: one that committed resolves (a
 * committed mutation is not reported as cancelled), anything else rejects
 * with the reason. Either way the statement is left to settle on its own,
 * with a handler attached. */
function awaitStatement<T>(
  statement: Fragment,
  signal: AbortSignal | undefined,
  write: boolean,
): Promise<T> {
  const pending = statement as unknown as PromiseLike<T>;
  // `then` is what dispatches a driver query, and both paths call it in the
  // same tick: a signalled statement must not overtake an unsignalled one
  // dispatched before it (`Promise.resolve` of a thenable adds a hop).
  if (signal === undefined) {
    return new Promise<T>((resolve, reject) => pending.then(resolve, reject));
  }
  (statement as unknown as Cancelable).cancellable();
  return new Promise<T>((resolve, reject) => {
    let grace: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      cancelStatement(statement);
      if (!write) return reject(signal.reason);
      grace = setTimeout(() => reject(signal.reason), WRITE_GRACE_MS);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    const settle = () => {
      signal.removeEventListener('abort', onAbort);
      clearTimeout(grace);
    };
    pending.then(
      (rows) => {
        settle();
        resolve(rows);
      },
      (raised) => {
        settle();
        reject(signal.aborted ? signal.reason : raised);
      },
    );
  });
}

/** Walk one statement through a server-side cursor
 * (specs/streaming-reads.md): `chunk` raw rows per fetch, each chunk decoded
 * and run through the Custom resolvers, rows yielded one at a time. One
 * `onQuery` event and one `statements` count per walk, emitted when the
 * iteration ends — exhausted, broken out of, or failed; a failure is mapped
 * like any statement's and thrown from the consumer's `next()`. A `signal`
 * ends the walk the same way, with its `reason`
 * (specs/cancellation.md). */
export async function* runCursor(
  core: ClientCore,
  op: Op,
  statement: Fragment,
  plan: RowPlan,
  chunk: number,
  signal?: AbortSignal,
  remap?: (raised: unknown) => Error | undefined,
  /** The node the walk reads (a replica, or the scope's own). */
  on: Sql = core.sql,
): AsyncGenerator<Rec, void, undefined> {
  refuseEnded(core);
  if (core.verify?.open === false) await core.verify.ready;
  core.settings?.();
  const started = monotonicNow();
  let delivered = 0;
  let error: unknown;
  signal?.throwIfAborted();
  if (signal !== undefined) {
    (statement as unknown as Cancelable).cancellable();
  }
  const onAbort = () => cancelStatement(statement);
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    for await (
      const raw of (statement as unknown as Cursorable).cursor(chunk)
    ) {
      // An abort between fetches ends the walk even if the CancelRequest
      // has not landed yet; breaking out closes the cursor.
      signal?.throwIfAborted();
      core.settings?.();
      const rows = decodeRows(plan, raw, false, bytesReader(core, on));
      await runCustoms(plan, rows);
      for (const row of rows) {
        // Counted before the hand-off: a consumer that breaks at this row
        // received it.
        delivered++;
        yield row;
      }
    }
  } catch (raised) {
    // An abort is the real cause of a cancelled fetch's rejection — and the
    // one the hook and the caller both see.
    error = signal?.aborted === true
      ? signal.reason
      : remap?.(raised) ?? mapError(core.schema, raised, op, statement);
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    const { durationMs, queuedMs } = timing(statement, started);
    const { statements } = core.counters;
    statements.count++;
    statements.totalMs += durationMs;
    statements.queuedMs += queuedMs;
    if (error !== undefined) statements.errors++;
    if (core.onQuery !== undefined) {
      const { text, params } = describe(core.sql, statement);
      core.onQuery({
        model: op.model,
        verb: op.verb,
        label: labelOf(statement),
        live: false,
        sql: text,
        params,
        durationMs,
        queuedMs,
        rows: error === undefined ? delivered : undefined,
        error: error === undefined ? undefined : error as Error,
        replica: op.replica ?? null,
        client: core.name,
      });
    }
  }
}

/** A mutation's cache environment (specs/statement-cache.md edge cases):
 * which of the written tables the self-write index watches decides which
 * image columns exist, so it rides beside the shape key. */
export const mutationEnv: EnvOf<CompiledMutation> = (ctx, compiled) => {
  const watch = ctx.selfWrite;
  if (watch === undefined) return 'off';
  return compiled.tables
    .filter((key) => {
      const dot = key.indexOf('.');
      return watch.watched(key.slice(0, dot), key.slice(dot + 1));
    })
    .join(',');
};

/** Each client's models already warned about a missing translation row:
 * keyed by its `warn`, which every scope of one client shares. */
const TRANSLATION_GAPS = new WeakMap<Warn, Set<string>>();

/** The once-per-model warning a required translated column's decoder
 * raises on null (B339). `i18n.md` types the column `string` because
 * `create` always writes a translation row; a row written another way (a
 * SQL seed, a migration, another app) has none, and read `null` under that
 * type with nothing said. Not a throw: one such row would fail a whole
 * list read. */
function missingTranslation(
  warn: Warn,
): (model: string, prop: string) => void {
  return (model, prop) => {
    let seen = TRANSLATION_GAPS.get(warn);
    if (seen === undefined) TRANSLATION_GAPS.set(warn, seen = new Set());
    if (seen.has(model)) return;
    seen.add(model);
    warn(
      'missing-translation',
      `${model}.${prop} read null, but it is a required translated column and its row has no translation row — rows written outside cosmo (SQL seeds, migrations, other apps) must carry one (docs/i18n.md)`,
    );
  };
}

export function ctxFor(
  core: ClientCore,
  query: Rec,
  sql?: Sql,
  selfWrite: SelfWriteContext | undefined = core.selfWrite,
): Ctx {
  const lang = (query.lang as string | undefined) ?? undefined;
  const ctx: Ctx = {
    sql: sql ?? core.sql,
    schema: core.schema,
    defaultLang: core.defaultLang,
    // Omitted lang means defaultLang (specs/i18n.md); untranslated models
    // never consult it.
    lang: lang ?? core.defaultLang,
    langFromQuery: lang !== undefined,
    aliases: { count: 0 },
  };
  // The client's tenancy rides the query (model-client.ts#scoped), so the
  // statement cache keys it: `{ <prop>: value }` for a `$scope` client,
  // `'unscoped'` for `$unscoped`, absent for the root client
  // (specs/tenant-scopes.md).
  const scope = query.$scope;
  if (scope === 'unscoped') ctx.tenant = 'unscoped';
  else if (scope !== undefined) {
    const [prop, value] = Object.entries(scope as Rec)[0];
    ctx.tenant = { prop, value };
  }
  if (selfWrite !== undefined) {
    ctx.selfWrite = { watched: selfWrite.watched, cap: selfWrite.cap };
  }
  ctx.missingTranslation = missingTranslation(core.warn);
  return ctx;
}

/** Read the image columns off a mutation's result row; `cap + 1` rows in a
 * column means the table is over the cap. */
function imagesOf(compiled: CompiledMutation, row: Rec): SelfWriteImages[] {
  return compiled.images.map(({ alias, ...image }) => {
    const rows = row[alias] as Rec[];
    return { ...image, rows: rows.length > compiled.cap ? 'over' : rows };
  });
}

/** The error one failed check stands for — the same class and message
 * whether the runtime found it on the result row or the statement raised it
 * (B121). `detail` is what an overlap's marker carries: the row's key. */
function checkError(check: Check, detail: string): Error {
  const owner = check.label.slice(0, check.label.indexOf('.'));
  if (check.kind === 'overlap') {
    const [a, b] = check.ops!;
    return new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: \`${a}\` and \`${b}\` both reach ${check.model} ${
        check.key!.join(', ')
      } ${detail}; one statement can apply only one of them — split the call, in a \`$transaction\` if they must commit together`,
    });
  }
  // The label is `model.relation` (mutate.ts): the op's owner.
  const verb = check.kind === 'update' ? 'update' : check.op ?? 'connect';
  return new NotFoundError({
    message: `cosmo: \`${verb}\` on ${check.label} matched no row (${
      check.hint === undefined
        ? 'missing, or soft-deleted'
        : `missing, soft-deleted, or ${check.hint}`
    })`,
    model: owner,
    verb,
  });
}

function validateChecks(compiled: CompiledMutation, row: Rec): void {
  // A raising statement checked everything itself: reaching here, it held.
  if (compiled.raising === true) return;
  for (const check of compiled.checks) {
    const value = row[check.alias];
    const failed = check.flag === true
      ? value === true
      : Number(value) !== check.expected;
    if (failed) throw checkError(check, '');
  }
}

/** Why a singular mutation found no row, off the counts the close reports:
 * a stale unique, a version conflict, or null for a plain miss. */
function notFoundReason(
  compiled: CompiledMutation,
  op: Op,
  matched: number,
  present: boolean,
  ifVersion: number | undefined,
): Error | null {
  // The cardinality guard held the write back: the `UniqueWhere` addressed
  // more than one row, so the database no longer holds those columns
  // unique and the artifact says it does (specs/mutations.md "Singular
  // cardinality"). Reported before the version conflict — a selector that
  // no longer identifies a row is the more fundamental failure, and
  // nothing was written either way.
  if (matched > 1) {
    // `__matched` rides the row only for a compiled singular mutation,
    // which is exactly what carries `unique` (mutate.ts) — an absent
    // count reads as NaN here and never enters this branch.
    const named = compiled.unique!.join(', ');
    return new CosmoError({
      reason: 'invalid-metadata',
      message:
        `cosmo: ${op.model}.${op.verb} addressed ${matched} rows through \`${named}\`, which the metadata artifact records as unique — the database does not (a dropped constraint or index); nothing was written. Re-run \`cosmo pull\` + \`cosmo generate\``,
    });
  }
  // `__present` rides along only when `ifVersion` was given: the row is
  // there, its version is not the expected one
  // (specs/timestamps-versions.md).
  if (present) {
    return new VersionConflictError({
      model: op.model,
      verb: op.verb,
      expected: ifVersion!,
    });
  }
  // The selector found its row, or the verb inserts, yet the statement
  // returned none: a BEFORE trigger returned NULL and suppressed the write
  // (B252) — "matched no row" named neither. An update's addressing does
  // not lock, so a row deleted between the statement's snapshot and its
  // write reads the same.
  const inserts = op.verb === 'create' || op.verb === 'upsert';
  if (matched === 1 || inserts) {
    return new NotFoundError({
      message: matched === 1
        ? `cosmo: ${op.model}.${op.verb} matched its row but wrote none — a BEFORE trigger on its table returned NULL (suppressing the write), or a concurrent transaction removed the row first`
        : `cosmo: ${op.model}.${op.verb} inserted no row — a BEFORE INSERT trigger on its table returned NULL, suppressing the write`,
      model: op.model,
      verb: op.verb,
    });
  }
  return null;
}

/** The marker a raising statement's failed check cast to int (B121):
 * `cosmo:check:<index>[:<key>]`, or `cosmo:check:root:<matched>:<present>`
 * for the singular verbs' not-found. */
const MARKER = /invalid input syntax for type integer: "cosmo:check:([^"]*)"/;

/** A tenant guard's marker: `cosmo:tenant:<model>.<prop>`. */
const TENANT_MARKER =
  /invalid input syntax for type integer: "cosmo:tenant:([^"]*)"/;

/** A reference guard's marker (B283):
 * `cosmo:tenant-ref:<model>.<props>:<target model>`. */
const REFERENCE_MARKER =
  /invalid input syntax for type integer: "cosmo:tenant-ref:([^"]*):([^":]*)"/;

/** An agreement guard's marker (B312):
 * `cosmo:agree:<model>.<prop>:<first source>:<second source>`. */
const AGREE_MARKER =
  /invalid input syntax for type integer: "cosmo:agree:([^":]*):([^":]*):([^":]*)"/;

/** A move guard's marker (B312): `cosmo:move:<model>.<relation>`. */
const MOVE_MARKER =
  /invalid input syntax for type integer: "cosmo:move:([^"]*)"/;

/** Map a raised check marker back to its error; undefined for anything
 * else, which takes the ordinary mapping. */
function markerError(
  compiled: CompiledMutation,
  op: Op,
  ifVersion: number | undefined,
  scoped = false,
): (raised: unknown) => Error | undefined {
  return (raised) => {
    const wire = raised as { code?: unknown; message?: unknown };
    if (wire?.code !== '22P02' || typeof wire.message !== 'string') {
      return undefined;
    }
    // A tenant guard (mutate.ts#tenantGuard) raises from any chain.
    const tenant = TENANT_MARKER.exec(wire.message);
    if (tenant !== null) {
      return new CosmoError({
        reason: 'tenant-scope',
        message: `cosmo: ${op.model}.${op.verb}: ${
          tenant[1]
        } is not the scope's tenant — a scoped client writes its own tenant's rows only; nothing was written (docs/tenancy/writes.md)`,
      });
    }
    const reference = REFERENCE_MARKER.exec(wire.message);
    if (reference !== null) {
      return new CosmoError({
        reason: 'tenant-scope',
        message: `cosmo: ${op.model}.${op.verb}: ${
          reference[1]
        } names another tenant's ${
          reference[2]
        } — a scoped client writes references into its own tenant only (connect looks the row up through the scope); nothing was written (docs/tenancy/writes.md)`,
      });
    }
    const agree = AGREE_MARKER.exec(wire.message);
    if (agree !== null) {
      return new CosmoError({
        reason: 'invalid-query',
        message: `cosmo: ${op.model}.${op.verb}: ${agree[2]} and ${
          agree[3]
        } give ${
          agree[1]
        } different values — keys that share a column must name rows that agree on it; nothing was written`,
      });
    }
    const move = MOVE_MARKER.exec(wire.message);
    if (move !== null) {
      return new CosmoError({
        reason: 'tenant-scope',
        message: `cosmo: ${op.model}.${op.verb}: ${
          move[1]
        } links a row of another tenant — the key carries the tenant column, so the link would move a row between tenants, which cosmo never does ($execute does it); nothing was written (docs/tenancy/writes.md)`,
      });
    }
    if (compiled.raising !== true) return undefined;
    const match = MARKER.exec(wire.message);
    if (match === null) return undefined;
    const [head, ...rest] = match[1].split(':');
    if (head === 'root') {
      const reason = notFoundReason(
        compiled,
        op,
        Number(rest[0]),
        rest[1] === 'true',
        ifVersion,
      );
      if (reason !== null) return reason;
      return new NotFoundError({
        message: `cosmo: ${op.model}.${op.verb} matched no row (${
          missReason(scoped)
        })`,
        model: op.model,
        verb: op.verb,
      });
    }
    return checkError(compiled.checks[Number(head)], rest.join(':'));
  };
}

/** Run a singular mutation. Returns the decoded, projected row — or null
 * when the mutation matched/affected nothing (the caller decides between
 * not-found and skip semantics). `ifVersion` is the query's guard, when
 * given: a row that is present but not found then raises the conflict
 * (specs/timestamps-versions.md). */
export async function executeSingular(
  core: ClientCore,
  op: Op,
  compiled: CompiledMutation,
  ifVersion?: number,
  signal?: AbortSignal,
  /** A stream's row (B208): the root gone is a skip, not a NotFoundError. */
  missIsSkip = false,
): Promise<
  { row: Rec | null; images: SelfWriteImages[]; image?: (string | null)[] }
> {
  const rows = await runStatement<Rec[]>(
    core,
    { ...op, write: true },
    compiled.statement,
    signal,
    markerError(
      compiled,
      op,
      ifVersion,
      typeof core.tenant === 'object' &&
        scopeReaches(core.schema, core.schema.models[op.model]),
    ),
  );
  const row = rows[0];
  validateChecks(compiled, row);
  const images = imagesOf(compiled, row);
  if (row.__found !== true) {
    if (missIsSkip) return { row: null, images };
    const reason = notFoundReason(
      compiled,
      op,
      Number(row.__matched),
      row.__present === true,
      ifVersion,
    );
    if (reason !== null) throw reason;
    return { row: null, images };
  }
  const plan = compiled.plan!;
  checkCarriers(plan, rows);
  const decoded = readingWith(bytesReader(core), () => decodeRow(plan, row));
  // A foreign-key action ran after the projection read (B320): the caller
  // re-reads, and the custom columns resolve there.
  if (compiled.reread === true) {
    return { row: decoded, images, image: row.__row as (string | null)[] };
  }
  await runCustoms(plan, [decoded]);
  return { row: decoded, images };
}

/** The returned tree of a write that set off a foreign-key action, read
 * again after it (B320, `mutate.ts#compileReread`) on `on` — the write's
 * transaction. Uncached: it runs only for such writes, and its values are
 * the row's.
 *
 * `deleted` is a delete's own projection of its row, read before the
 * cascade (B425): a translated model's shadow rows go with a hard-deleted
 * row, so the re-read finds none — the translated columns come from the
 * projection instead, and their absence is no missing translation. */
export async function rereadSingular(
  core: ClientCore,
  op: Op,
  model: RuntimeModel,
  query: Rec,
  on: Sql | undefined,
  image: readonly (string | null)[],
  signal?: AbortSignal,
  deleted?: Rec,
): Promise<Rec> {
  const ctx = ctxFor(core, query, on);
  if (deleted !== undefined) delete ctx.missingTranslation;
  const read = compileReread(ctx, model, query, image);
  const rows = await runStatement<Rec[]>(core, op, read.statement, signal);
  // On the scope's own node, not `on`: a batch's connection is back in the
  // pool by the time a caller reads the handle.
  const row = decodeRows(read.plan, rows, false, bytesReader(core))[0];
  if (deleted !== undefined) {
    for (const prop of model.shadowProps) {
      if (Object.hasOwn(row, prop)) row[prop] = deleted[prop];
    }
  }
  await runCustoms(read.plan, [row]);
  return row;
}

/** Run a many-row mutation that reads its rows back (a batched create
 * stream, B256): the rows decoded and resolved in result order, and the
 * self-write images the first row carries. */
export async function executeRows(
  core: ClientCore,
  op: Op,
  compiled: CompiledMutation,
  signal?: AbortSignal,
): Promise<{ rows: Rec[]; images: SelfWriteImages[] }> {
  const raw = await runStatement<Rec[]>(
    core,
    { ...op, write: true },
    compiled.statement,
    signal,
  );
  const plan = compiled.plan!;
  const rows = decodeRows(plan, raw, false, bytesReader(core));
  await runCustoms(plan, rows);
  return { rows, images: raw.length === 0 ? [] : imagesOf(compiled, raw[0]) };
}

/** Run a bulk (count-returning) mutation. */
export async function executeCount(
  core: ClientCore,
  op: Op,
  compiled: CompiledMutation,
  signal?: AbortSignal,
): Promise<{ count: number; images: SelfWriteImages[] }> {
  const rows = await runStatement<Rec[]>(
    core,
    { ...op, write: true },
    compiled.statement,
    signal,
    markerError(compiled, op, undefined),
  );
  const row = rows[0];
  validateChecks(compiled, row);
  return { count: Number(row.n), images: imagesOf(compiled, row) };
}

/** Whether `error` is a race the mutation lost (B122): 'certain' when the
 * statement can only have failed on a concurrent writer, 'maybe' when a row
 * soft-delete hid may be the cause instead, false when it is no race.
 * Races are a unique violation on exactly the upsert's selector or a
 * connect-or-create's `where`, and an upsert whose update branch found its
 * row changed or gone by the time it wrote (the root's not-found). */
export function lostRace(
  compiled: CompiledMutation,
  error: unknown,
): 'certain' | 'maybe' | false {
  if (error instanceof NotFoundError) {
    return error.verb === 'upsert' ? 'certain' : false;
  }
  if (!(error instanceof UniqueViolationError)) return false;
  const race = compiled.races.find((race) =>
    race.model === error.model &&
    race.props.length === error.props.length &&
    race.props.every((prop) => error.props.includes(prop))
  );
  if (race === undefined) return false;
  return race.certain ? 'certain' : 'maybe';
}

/** A lost race inside a transaction (B122): the unique violation aborted
 * it, so the statement cannot re-run there — the whole transaction can. */
export function raceError(op: Op, error: Error): Error {
  const unique = error instanceof UniqueViolationError ? error : undefined;
  return new ConcurrencyError({
    message:
      `cosmo: ${op.model}.${op.verb} lost a race to a concurrent transaction (${
        unique === undefined
          ? 'its row changed while the statement waited for it'
          : `an insert on ${
            unique.props.map((prop) => `${unique.model}.${prop}`).join(', ')
          }`
      }) — retry the transaction`,
    code: unique?.code ?? '40001',
    model: unique?.model ?? op.model,
    schema: unique?.schema,
    table: unique?.table,
    constraint: unique?.constraint,
    cause: error,
  });
}

/** Race retries outside a transaction (B122): the failed attempt rolled
 * back whole, and a fresh READ COMMITTED statement sees the winner's row. */
export const RACE_ATTEMPTS = 3;

export function notFound(
  schema: RuntimeSchema,
  model: RuntimeModel,
  verb: string,
  scoped: boolean,
): never {
  throw new NotFoundError({
    message: `cosmo: ${model.key}.${verb} matched no row (${
      missReason(scoped && scopeReaches(schema, model))
    })`,
    model: model.key,
    verb,
  });
}

/** Why a singular verb's row may be missing: under a tenant scope, another
 * tenant's row is invisible as a soft-deleted one is
 * (specs/tenant-scopes.md). */
function missReason(scoped: boolean): string {
  return scoped
    ? "missing, hidden by soft-delete visibility, or another tenant's"
    : 'missing, or hidden by soft-delete visibility';
}
