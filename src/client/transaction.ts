// $transaction (specs/transactions.md): the callback form (throw →
// rollback, with opt-in retry), the tuple batch form (adopting lazy
// QueryPromises onto the transaction's connection), and the manual client
// with $commit / $rollback / $savepoint. Each is enumerated exception 4 of
// specs/query-compilation.md — multiple statements by definition; every
// member query individually honors the single-statement contract.
import type { Sql } from 'postgres';
import { insideCallback, refuseOuterScope } from './callback-scope.ts';
import { adoptQueryPromise } from './query-promise.ts';
import {
  appendFrames,
  type Ended,
  type SelfWriteContext,
  type SelfWriteImages,
} from './execute.ts';
import { nearestName, showValue } from './context.ts';
import {
  ConcurrencyError,
  ConnectionError,
  CosmoError,
  mapError,
  QueryCancelledError,
  TransactionAbortedError,
} from './errors.ts';
import { isConnectionError, refusedAtConnect } from './replicas.ts';
import type { RuntimeSchema } from './schema.ts';
import type { Counters } from './metrics.ts';
import {
  clearTimeout,
  MAX_TIMER_MS,
  setTimeout,
  TIMER_BOUND,
} from '../runtime/timers.ts';

type Rec = Record<string, unknown>;

/** A transaction's self-write scope (specs/subscription-selfwrite.md "At
 * commit"): statements inside it buffer their images; `flush()` after a
 * successful COMMIT hands them to the client scope's sink; a rollback simply
 * drops the buffer. Undefined when the fast path is off. */
function transactionScope(
  outer: SelfWriteContext | undefined,
): { context: SelfWriteContext | undefined; flush(): void } {
  if (outer === undefined) return { context: undefined, flush: () => {} };
  const pending: SelfWriteImages[] = [];
  return {
    context: {
      ...outer,
      push: (images) => void pending.push(...images),
    },
    flush: () => outer.push(pending),
  };
}

interface RetryOptions {
  attempts?: number;
  delay?: number | ((attempt: number) => number);
  on?: (error: unknown, attempt: number) => boolean;
}

interface TransactionOptions {
  isolationLevel?: string;
  readOnly?: boolean;
  deferrable?: boolean;
  statementTimeout?: number;
  lockTimeout?: number;
  signal?: AbortSignal;
  retry?: true | RetryOptions;
}

/** Which form is reading its options: `retry` is the callback form's alone. */
type Form = 'callback' | 'batch' | 'manual';

// ---------------------- intake (backlog B72) ----------------------
//
// The options are read once, before a connection is reserved or anything is
// begun, and every member that becomes SQL is judged by the function that
// writes it: the level and the two flags by `beginOptions`, the timeouts by
// `timeoutStatements`, `retry` by `retryPlan`. Nothing is quoted or stripped
// into shape — a value that is not one of the spellings is refused, because
// the manual form sends BEGIN over the simple protocol, where a semicolon
// starts a second statement: `isolationLevel: 'serializable; drop table t;
// commit'` dropped the table (probed). The callback and batch forms went
// through the driver's `begin`, which strips everything but letters, so there
// the same value was a `42601` instead.

/** The levels Postgres honours, in its own spelling (specs/transactions.md
 * "No read uncommitted"). */
const ISOLATION_LEVELS: readonly string[] = [
  'read committed',
  'repeatable read',
  'serializable',
];

const OPTION_KEYS: readonly string[] = [
  'isolationLevel',
  'readOnly',
  'deferrable',
  'statementTimeout',
  'lockTimeout',
  'signal',
  'retry',
];

const RETRY_KEYS: readonly string[] = ['attempts', 'delay', 'on'];

function isRecord(value: unknown): value is Rec {
  return typeof value === 'object' && value !== null && !Array.isArray(value) &&
    !(value instanceof Date) && !(value instanceof Uint8Array);
}

/** The query intake's test for a signal: the two members cosmo calls. */
function isSignal(value: unknown): boolean {
  return typeof value === 'object' && value !== null &&
    typeof (value as AbortSignal).addEventListener === 'function' &&
    typeof (value as AbortSignal).throwIfAborted === 'function';
}

/** A member refused by name, with what arrived. */
function refuse(key: string, rule: string, value: unknown, hint = ''): never {
  throw new CosmoError({
    reason: 'invalid-query',
    message: `cosmo: $transaction ${key} ${rule}, got ${
      showValue(value)
    }${hint}`,
  });
}

/** A key set closed with a did-you-mean — `retry: { attemps: 5 }` used to
 * retry three times, and `{ isolation: 'serializable' }` ran at the session's
 * default level. */
function closeKeys(
  record: Rec,
  known: readonly string[],
  prefix: string,
): void {
  for (const key of Object.keys(record)) {
    if (known.includes(key)) continue;
    const near = nearestName(key, known);
    throw new CosmoError({
      reason: 'invalid-query',
      message: `cosmo: $transaction: unknown option '${prefix}${key}'${
        near === undefined ? '' : ` (did you mean '${prefix}${near}'?)`
      }`,
    });
  }
}

/** The options object as a whole: absent or a plain object, its key set
 * closed, `signal` a signal, and `retry` only on the form that has a
 * callback to re-run — the type layer keeps it off the other two overloads,
 * but an excess-property check does not fire on a pre-built options
 * variable. The members that become SQL are checked where they are
 * written. */
export function checkOptions(
  options: unknown,
  form: Form,
): TransactionOptions | undefined {
  if (options === undefined) return undefined;
  if (!isRecord(options)) refuse('options', 'must be an object', options);
  closeKeys(options, OPTION_KEYS, '');
  if (options.signal !== undefined && !isSignal(options.signal)) {
    refuse('signal', 'must be an AbortSignal', options.signal);
  }
  if (form !== 'callback' && options.retry !== undefined) {
    throw new CosmoError({
      reason: 'invalid-query',
      message:
        `cosmo: $transaction retry is the callback form's alone — the ${form} form has no callback to re-run (docs/transactions/manual-form.md)`,
    });
  }
  return options as TransactionOptions;
}

/** The `BEGIN` suffix for a TransactionOptions object — lowercase SQL
 * spellings, applied at BEGIN, the only window Postgres allows. Every part is
 * interpolated, so every part is checked first: the level is one of the
 * three spellings, the two flags are booleans, and `deferrable` asks for the
 * one transaction Postgres honours it on rather than being dropped in
 * silence. */
export function beginOptions(options: TransactionOptions | undefined): string {
  if (options === undefined) return '';
  const { isolationLevel, readOnly, deferrable } = options;
  const parts: string[] = [];
  if (isolationLevel !== undefined) {
    if (!ISOLATION_LEVELS.includes(isolationLevel)) {
      const near = typeof isolationLevel === 'string'
        ? nearestName(isolationLevel, ISOLATION_LEVELS)
        : undefined;
      refuse(
        'isolationLevel',
        "must be 'read committed', 'repeatable read' or 'serializable'",
        isolationLevel,
        isolationLevel === 'read uncommitted'
          ? " — Postgres runs 'read uncommitted' as 'read committed', so that is the level to ask for"
          : near === undefined
          ? ''
          : ` (did you mean '${near}'?)`,
      );
    }
    parts.push(`isolation level ${isolationLevel}`);
  }
  // `readOnly: 'yes'` was not read only, and the write went through.
  if (readOnly !== undefined && typeof readOnly !== 'boolean') {
    refuse('readOnly', 'must be true or false', readOnly);
  }
  if (deferrable !== undefined && typeof deferrable !== 'boolean') {
    refuse('deferrable', 'must be true or false', deferrable);
  }
  if (readOnly === true) parts.push('read only');
  if (deferrable === true) {
    if (isolationLevel !== 'serializable' || readOnly !== true) {
      throw new CosmoError({
        reason: 'invalid-query',
        message:
          "cosmo: $transaction deferrable needs isolationLevel 'serializable' and readOnly: true — Postgres ignores DEFERRABLE on any other transaction (docs/transactions/retry.md)",
      });
    }
    parts.push('deferrable');
  }
  return parts.join(' ');
}

/** `SET LOCAL statement_timeout` / `lock_timeout` for the options, in the
 * order they are written (specs/transactions.md "Timeouts"): milliseconds,
 * interpolated because `SET` takes no parameters — so validated first, and
 * `0` (Postgres's "no limit") emitted like any other value. */
export function timeoutStatements(
  options: TransactionOptions | undefined,
): string[] {
  if (options === undefined) return [];
  const out: string[] = [];
  for (
    const [key, guc] of [
      ['statementTimeout', 'statement_timeout'],
      ['lockTimeout', 'lock_timeout'],
    ] as const
  ) {
    const value = options[key];
    if (value === undefined) continue;
    if (!Number.isInteger(value) || value < 0) {
      refuse(
        key,
        'must be a non-negative integer number of milliseconds',
        value,
      );
    }
    out.push(`set local ${guc} = ${value}`);
  }
  return out;
}

/** Dispatch `texts` on one connection scope now, in order, without waiting
 * for any: the driver pipelines them, and whatever the caller sends next
 * queues behind them on the wire (B203). Each promise has a handler
 * attached, so one nobody awaits (BEGIN failed first) cannot surface as an
 * unhandled rejection; the caller awaits them for the outcome. */
function pipelined(sql: Sql, texts: readonly string[]): Promise<unknown>[] {
  return texts.map((text) => {
    const query = sql.unsafe(text).execute();
    query.catch(() => {});
    return query;
  });
}

/** The first of `sent` to reject, or undefined when all succeeded. */
async function firstFailure(
  sent: readonly Promise<unknown>[],
): Promise<unknown> {
  for (const query of sent) {
    try {
      await query;
    } catch (error) {
      return error;
    }
  }
  return undefined;
}

/** The retry budget and predicate (specs/transactions.md "Retry"): `true`
 * takes every default; the object form overrides any of the three. Validated
 * before the first BEGIN. */
interface Retry {
  attempts: number;
  delay: (attempt: number) => number;
  on: (error: unknown, attempt: number) => boolean;
}

/** `0A000` from `RevalidateCachedQuery` — what Postgres raises when a column
 * a cached plan projects has been altered under it. */
function revalidated(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const wire = error as { code?: unknown; routine?: unknown };
  return wire.code === '0A000' && wire.routine === 'RevalidateCachedQuery';
}

/** A prepared statement whose result type changed under it
 * (`ALTER COLUMN … TYPE` — an ordinary migration). Outside a transaction the
 * driver re-prepares and retries it invisibly; inside one it cannot, because
 * the server has already aborted the transaction, and the whole body has to
 * run again. Nothing executed and nothing committed, and the driver dropped
 * the stale statement on its own failed retry, so the next attempt
 * re-prepares — retryable in exactly the sense a serialization failure is
 * (specs/transactions.md "Retry").
 *
 * It is read one level down as well as at the top. The driver's own retry is
 * the thing that fails inside a transaction, and from fork 3.8.3 a failed
 * retry reports the error *it* hit — `25P02`, the aborted transaction —
 * keeping the plan-cache error as `cause` (`../postgres/FORK.md`). The
 * statement that was never prepared still raises it directly, so both
 * spellings mean the same thing here. */
export function staleCachedPlan(error: unknown): boolean {
  if (revalidated(error)) return true;
  return revalidated((error as { cause?: unknown } | null)?.cause);
}

/** The default `retry.on`: a concurrency failure, a stale cached plan, or a
 * connection lost before COMMIT (B343) — rolled back for certain, so the
 * one reason connection loss is not retryable, an unknown outcome, does not
 * hold. A failover mid-transaction is the case `retry` exists for. */
const RETRYABLE = (error: unknown) =>
  error instanceof ConcurrencyError || staleCachedPlan(error) ||
  (error instanceof ConnectionError && error.retryable);

/** A transaction's own loss of its connection (B343) — the driver's
 * rejection of BEGIN's body or of COMMIT, which no statement of cosmo's
 * awaited, so it reached the caller raw. `committing`: COMMIT was sent, and
 * whether it landed is unknown — unless the server said it closed an idle
 * transaction (`25P03`), which it does only before a COMMIT arrives.
 * Anything else is mapped as before. */
function transactionLost(
  schema: RuntimeSchema,
  error: unknown,
  committing: boolean,
): unknown {
  if (error instanceof CosmoError || !isConnectionError(error)) {
    const mapped = mapError(schema, error);
    // COMMIT answered with an error committed nothing: cancelled at its
    // start it leaves the transaction aborted — the driver closes such a
    // connection (B380), which rolls it back — and cancelled later it rolled
    // back already. The bare "the server cancelled the statement" left
    // whether it landed to guess.
    if (committing && mapped instanceof QueryCancelledError) {
      return new QueryCancelledError({
        message: `cosmo: $transaction: COMMIT was cancelled — ${
          (error as Error).message
        } (SQLSTATE 57014) — nothing in the transaction was committed`,
        cause: error as Error,
      });
    }
    return mapped;
  }
  const raised = error as Error & { code?: unknown };
  const code = String(raised.code);
  // BEGIN's connection refused by the server (B414): nothing began.
  if (refusedAtConnect(raised)) {
    return new ConnectionError({
      code,
      message:
        `cosmo: $transaction: the server refused the connection — ${raised.message} (SQLSTATE ${code})`,
      cause: raised,
      retryable: false,
    });
  }
  const certain = !committing || code === '25P03';
  return new ConnectionError({
    code,
    message: certain
      ? `cosmo: $transaction: its connection was closed — ${raised.message} (${code}) — the transaction rolled back`
      : `cosmo: $transaction: the connection failed during COMMIT — ${raised.message} (${code}) — whether the transaction committed is unknown`,
    cause: raised,
    retryable: certain,
  });
}

/** A `retry.delay` function's answer, held to what a timer keeps (B385):
 * past it the wait was no wait at all. */
function boundedDelay(
  delay: (attempt: number) => number,
): (attempt: number) => number {
  return (attempt) => {
    const wait = delay(attempt);
    if (wait > MAX_TIMER_MS) {
      refuse(
        'retry.delay',
        `returned a wait for attempt ${attempt} longer than a timer runs (2147483647 ms, about 24.8 days)`,
        wait,
      );
    }
    return wait;
  };
}

/** The default retry budget and backoff (B210): ten attempts, waiting a
 * full-jitter exponential `random() · min(1000, 10 · 2^attempt)` ms after
 * each failed one. "No delay" held for two transactions only: N losers that
 * restart together collide again, and at N=20 three immediate attempts lost
 * 16 of 20 transactions on one hot spot. Ten jittered attempts lost none at
 * N=20 or N=40 (five lost 8 of 20). */
export const DEFAULT_ATTEMPTS = 10;
export const jitteredDelay = (attempt: number): number =>
  Math.random() * Math.min(1000, 10 * 2 ** attempt);

/** `retry: false` read as the object form with every default, so it retried
 * three times; it is refused now, with the spelling that means one attempt
 * (specs/transactions.md: `attempts: 1`). */
export function retryPlan(knob: true | RetryOptions | undefined): Retry {
  // Typed for the callers; read as whatever arrived, because an untyped
  // caller's options reach it unchanged.
  const raw: unknown = knob;
  if (raw === undefined) return { attempts: 1, delay: () => 0, on: RETRYABLE };
  if (raw !== true && !isRecord(raw)) {
    refuse(
      'retry',
      'must be true or { attempts, delay, on }',
      raw,
      raw === false
        ? ' — leave it out, or set attempts: 1, for a single attempt'
        : '',
    );
  }
  const options: RetryOptions = raw === true ? {} : raw;
  closeKeys(options as Rec, RETRY_KEYS, 'retry.');
  const attempts = options.attempts ?? DEFAULT_ATTEMPTS;
  if (!Number.isInteger(attempts) || attempts < 1) {
    refuse('retry.attempts', 'must be an integer of at least 1', attempts);
  }
  const delay = options.delay ?? jitteredDelay;
  if (
    typeof delay !== 'function' &&
    !(Number.isFinite(delay) && delay >= 0 && delay <= MAX_TIMER_MS)
  ) {
    refuse(
      'retry.delay',
      `must be a non-negative number of milliseconds, ${TIMER_BOUND}, or a function of the attempt number`,
      delay,
    );
  }
  if (options.on !== undefined && typeof options.on !== 'function') {
    refuse('retry.on', 'must be a function of (error, attempt)', options.on);
  }
  return {
    attempts,
    delay: typeof delay === 'function' ? boundedDelay(delay) : () => delay,
    on: options.on ?? RETRYABLE,
  };
}

/** Settle with `pending`, or reject with the signal's reason if it aborts
 * before `entered()` holds (B169). That is the wait for a connection: on a
 * saturated pool `sql.begin` and `sql.reserve` queue with no signal of their
 * own, and "control statements are never cancelled" is about BEGIN on the
 * wire, not the wait before it. Once the body runs, its statements' own
 * cancellation takes over, and a late success resolves. What `pending` does
 * after an early rejection is the caller's to clean up. */
function untilEntered<R>(
  pending: Promise<R>,
  signal: AbortSignal | undefined,
  entered: () => boolean,
): Promise<R> {
  if (signal === undefined) return pending;
  return new Promise<R>((resolve, reject) => {
    const onAbort = () => {
      if (!entered()) reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    pending.then((value) => {
      signal.removeEventListener('abort', onAbort);
      resolve(value);
    }, (error) => {
      signal.removeEventListener('abort', onAbort);
      reject(error);
    });
  });
}

/** The callback's promise, or the signal's reason the moment it aborts
 * (B237): the abort used to reach only a statement in flight, so a callback
 * awaiting anything else — an HTTP call, a lock in the app, a promise that
 * never settles — held its transaction open and its connection busy past
 * the deadline `transactions.md` says the signal is. Rejecting here throws
 * out of the driver's `begin` body, which rolls back and releases the
 * connection at once. A statement the abandoned callback issues afterwards
 * is refused before dispatch with the same reason, as every statement of
 * the scope is once its signal fired; the scope is marked ended too, for
 * a query built in it and awaited later (`invalid-state`). */
function deadline<R>(
  body: Promise<R>,
  signal: AbortSignal | undefined,
  ended: Ended,
): Promise<R> {
  if (signal === undefined) return body;
  return new Promise<R>((resolve, reject) => {
    const onAbort = () => {
      ended.reason = 'rolled back';
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    body.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/** Wait `ms`, or reject with the signal's reason if it aborts first
 * (specs/transactions.md edge cases: the timer is cleared). */
function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** A transaction scope's end, shared with the clients built on it (B126). */

/** The manual transactions a client holds open (B188), each as the `Error`
 * whose stack says where it was opened: `$disconnect` waits for every one,
 * and names them when the wait runs long. */
export type OpenTransactions = Set<Error>;

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** Build the $transaction method over a client's connection. `buildBase`
 * assembles a BaseClient over an arbitrary connection and self-write scope
 * — the callback/batch forms get a transaction-scoped one, the manual form
 * a reserved one — under the transaction's own cancellation signal, which
 * every statement of that scope honors (specs/cancellation.md).
 * `selfWrite` is the client scope's sink the transaction flushes into at
 * COMMIT. */
export function makeTransaction(
  sql: Sql,
  schema: RuntimeSchema,
  buildBase: (
    sql: Sql,
    selfWrite: SelfWriteContext | undefined,
    signal: AbortSignal | undefined,
    ended: Ended,
  ) => Rec,
  selfWrite: SelfWriteContext | undefined,
  counters: Counters,
  open: OpenTransactions,
): (first?: unknown, second?: unknown) => Promise<unknown> {
  /** `sql.begin` with its own failures mapped (specs/errors.md "Where
   * mapping happens"): a serialization failure raised at COMMIT reaches the
   * caller as a ConcurrencyError. What the body threw was mapped where it
   * happened (or is the caller's own error) and passes through as is. The
   * timeouts are the transaction's first statements — after BEGIN, the only
   * window `SET LOCAL` has. */
  const begin = async <R>(
    options: TransactionOptions | undefined,
    body: (tx: Sql) => Promise<R>,
  ): Promise<R> => {
    // Both are refusals, and a refused transaction never reached BEGIN, so
    // it is not counted (specs/observability.md).
    const suffix = beginOptions(options);
    const timeouts = timeoutStatements(options);
    // Checked before BEGIN: a doomed transaction stays off the wire, and
    // control statements are never cancelled (specs/cancellation.md).
    const signal = options?.signal;
    signal?.throwIfAborted();
    let fromBody: unknown;
    let threw = false;
    let entered = false;
    // The body returned: a failure from here on is COMMIT's own.
    let committing = false;
    counters.transactions.count++;
    try {
      return await untilEntered(
        sql.begin(suffix, async (tx) => {
          entered = true;
          try {
            // The caller gave up while BEGIN waited for a connection, and has
            // its rejection already: none of the body runs, and the throw
            // rolls the empty transaction back.
            signal?.throwIfAborted();
            // Sent, not awaited (B203): the body's first statement pipelines
            // behind them, so the timeouts cost no round trip of their own.
            const sets = pipelined(tx as unknown as Sql, timeouts);
            let result: R;
            try {
              result = await body(tx as unknown as Sql);
            } catch (error) {
              // A refused SET LOCAL aborted the transaction, and the body
              // failed on that (25P02): the SET's error is the cause.
              throw (await firstFailure(sets)) ?? error;
            }
            const refused = await firstFailure(sets);
            if (refused !== undefined) throw refused;
            committing = true;
            return result;
          } catch (error) {
            fromBody = error;
            threw = true;
            throw error;
          }
        }) as Promise<R>,
        signal,
        () => entered,
      );
    } catch (error) {
      counters.transactions.failed++;
      if (committing) counters.transactions.commitErrors++;
      throw threw && error === fromBody
        ? error
        : transactionLost(schema, error, committing);
    }
  };
  /** One attempt of the callback form: a whole transaction of its own —
   * its own BEGIN, its own timeouts, its own client, and its own self-write
   * buffer, which a failed attempt drops with its rollback. */
  const attempt = async (
    fn: (client: Rec) => Promise<unknown>,
    options: TransactionOptions | undefined,
  ): Promise<unknown> => {
    const scope = transactionScope(selfWrite);
    const ended: Ended = {};
    let result;
    try {
      result = await begin(
        options,
        (tx) =>
          insideCallback(
            counters,
            () =>
              deadline(
                fn(buildBase(tx, scope.context, options?.signal, ended)),
                options?.signal,
                ended,
              ),
          ),
      );
    } catch (error) {
      ended.reason = 'rolled back';
      // Lost before COMMIT: the callback may still be running.
      if (error instanceof ConnectionError && error.retryable) {
        ended.lost = error;
      }
      throw error;
    }
    ended.reason = 'committed';
    scope.flush();
    return result;
  };
  const transaction = async (
    first?: unknown,
    second?: unknown,
  ): Promise<unknown> => {
    // A transaction opened from inside a callback holds a second
    // connection, as any outer-scope statement does (B213).
    refuseOuterScope({ counters }, 'client.$transaction()');
    // The caller's frames, for a failure's stack (B298): the body runs inside
    // the driver's BEGIN, so the async chain an error records inside it
    // leads back to the driver, never to the code that called
    // `$transaction`. Taken before any await; rendered only on a failure.
    const site = new Error('$transaction');
    Error.captureStackTrace(site, transaction);
    if (typeof first === 'function') {
      const options = checkOptions(second, 'callback');
      const fn = first as (client: Rec) => Promise<unknown>;
      const retry = retryPlan(options?.retry);
      /** Attempt `number`, and on a retryable failure the one after it.
       * A recursion rather than a loop: every iteration of the loop form
       * either returns or throws, so its exit edge is unreachable — and it
       * recurses only after an `await`, so the stack unwinds between
       * attempts. */
      const run = async (number: number): Promise<unknown> => {
        try {
          return await attempt(fn, options);
        } catch (error) {
          if (number >= retry.attempts || !retry.on(error, number)) throw error;
          const wait = retry.delay(number);
          if (wait > 0) await sleep(wait, options?.signal);
          counters.transactions.retries++;
          return await run(number + 1);
        }
      };
      return await run(1).catch((error) => {
        throw withCaller(error, site);
      });
    }
    if (Array.isArray(first)) {
      // Sequential, in order, all-or-nothing; each element re-routes onto
      // the transaction's connection.
      const options = checkOptions(second, 'batch');
      const scope = transactionScope(selfWrite);
      const results = await begin(options, async (tx) => {
        const results: unknown[] = [];
        for (const query of first) {
          results.push(
            await adoptQueryPromise(query, tx, scope.context, options?.signal),
          );
        }
        return results;
      }).catch((error) => {
        throw withCaller(error, site);
      });
      scope.flush();
      return results;
    }
    // The manual form is `$transaction()` or `$transaction(options)`, and it
    // used to be whatever else arrived too: `$transaction(5)` opened one,
    // and so did the options-first `$transaction(options, fn)` — which
    // reserved a connection, began, and never ran the callback.
    if (first !== undefined && !isRecord(first)) {
      throw new CosmoError({
        reason: 'invalid-query',
        message:
          `cosmo: $transaction takes a callback, an array of queries, or an options object, got ${
            showValue(first)
          }`,
      });
    }
    if (second !== undefined) {
      throw new CosmoError({
        reason: 'invalid-query',
        message:
          `cosmo: $transaction(options) takes one argument, got a second (${
            showValue(second)
          }) — the callback form is $transaction(fn, options), callback first`,
      });
    }
    // Where the caller opened it, for `$disconnect`'s report of one never
    // committed or rolled back (B188). Taken here, before any await, so the
    // trace starts at the caller; V8 renders it only when it is read.
    const opened = new Error('opened');
    Error.captureStackTrace(opened, transaction);
    return await manualTransaction(
      sql,
      schema,
      buildBase,
      checkOptions(first, 'manual'),
      selfWrite,
      counters,
      open,
      opened,
    );
  };
  return transaction;
}

/** What `$commit` rejects with when COMMIT rolled back (B328): the
 * statement failure that aborted the transaction is its cause. */
function rolledBack(ended: Ended): TransactionAbortedError {
  const failure = ended.failure;
  const by = failure === undefined
    ? ''
    : ` by ${failure.op.model}.${failure.op.verb} (${
      (failure.error as Error).name
    })`;
  return new TransactionAbortedError({
    message:
      `cosmo: $commit: the transaction was aborted${by} and Postgres rolled it back — nothing in it was written; a failure caught inside a manual transaction still aborts it unless it ran inside a \`$savepoint\` (docs/transactions/manual-form.md)`,
    code: '25P02',
    cause: failure?.error as Error | undefined,
  });
}

/** `error` with the frames of the code that called `$transaction`
 * appended to its stack (B298), once: an error object the body throws
 * again keeps the one copy. Anything not an `Error` has no stack to add
 * to. */
function withCaller(error: unknown, site: Error): unknown {
  if (!(error instanceof Error)) return error;
  return appendFrames(error, site.stack!.split('\n').slice(1));
}

async function manualTransaction(
  sql: Sql,
  schema: RuntimeSchema,
  buildBase: (
    sql: Sql,
    selfWrite: SelfWriteContext | undefined,
    signal: AbortSignal | undefined,
    ended: Ended,
  ) => Rec,
  options: TransactionOptions | undefined,
  selfWrite: SelfWriteContext | undefined,
  counters: Counters,
  open: OpenTransactions,
  opened: Error,
): Promise<Rec> {
  const suffix = beginOptions(options);
  const timeouts = timeoutStatements(options);
  const signal = options?.signal;
  signal?.throwIfAborted();
  const reserving = sql.reserve();
  let reserved: Awaited<typeof reserving>;
  try {
    reserved = await untilEntered(reserving, signal, () => false);
  } catch (error) {
    // Aborted while the pool had no connection to spare (B169): the one it
    // hands over later goes straight back.
    reserving.then((late) => late.release(), () => {});
    throw error;
  }
  counters.transactions.count++;
  let begun = false;
  // BEGIN and the timeouts in one pipeline (B203): one round trip.
  const [beginning, ...sets] = pipelined(reserved, [
    `begin ${suffix}`,
    ...timeouts,
  ]);
  try {
    await beginning;
    begun = true;
    for (const set of sets) await set;
  } catch (error) {
    counters.transactions.failed++;
    // A `SET LOCAL` Postgres refuses (a timeout past its range) fails after
    // BEGIN, inside an aborted transaction — and handed back like that, the
    // connection answered every later query on it with `25P02` (backlog
    // B72, probed). It goes back to the pool idle.
    try {
      if (begun) await reserved.unsafe('rollback');
    } finally {
      reserved.release();
    }
    throw mapError(schema, error);
  }
  let savepoints = 0;
  open.add(opened);
  /** `command`'s command tag: COMMIT in a transaction an earlier statement
   * aborted answers `ROLLBACK`, not an error (B328). */
  const finish = async (command: string): Promise<string> => {
    try {
      return (await reserved.unsafe(command) as unknown as { command: string })
        .command;
    } catch (error) {
      throw transactionLost(schema, error, command === 'commit');
    } finally {
      reserved.release();
      open.delete(opened);
    }
  };
  const scope = transactionScope(selfWrite);
  const ended: Ended = {};
  const client = buildBase(reserved, scope.context, options?.signal, ended);
  /** The first `$commit` / `$rollback`, settled or not: whatever arrives
   * after it acts on a transaction that is over (B186). */
  let ending: Promise<void> | undefined;
  /** Refuse `what` on the ended transaction: its connection is back in the
   * pool, and a statement sent through it would run in whichever session
   * holds it now — a second ROLLBACK once rolled back another request's
   * transaction. */
  const dead = async (what: string): Promise<never> => {
    await (ending as Promise<void>).catch(() => {});
    throw new CosmoError({
      reason: 'invalid-state',
      message:
        `cosmo: ${what} on a $transaction that has already ${ended.reason} — the transaction is over and its connection back in the pool; open another $transaction (docs/transactions/manual-form.md)`,
    });
  };
  // Ended whatever the command answers: either way the connection is
  // released. A failed COMMIT rolled back.
  client.$commit = (): Promise<void> => {
    if (ending !== undefined) return dead('$commit');
    ended.closing = true;
    ending = (async () => {
      try {
        if (await finish('commit') === 'ROLLBACK') {
          // A failure the caller caught and swallowed aborted the
          // transaction: Postgres rolled it back instead, and said so only
          // in the tag (B328). The marks go with it.
          throw rolledBack(ended);
        }
      } catch (error) {
        ended.reason = 'rolled back';
        counters.transactions.failed++;
        counters.transactions.commitErrors++;
        throw error;
      }
      ended.reason = 'committed';
      scope.flush();
    })();
    return ending;
  };
  // A transaction already rolled back — a second `$rollback`, or the
  // documented `catch` after a COMMIT that failed — has nothing left to
  // undo: it resolves, sending nothing. After a COMMIT that succeeded it is
  // a caller's mistake, and says so.
  client.$rollback = async (): Promise<void> => {
    if (ending !== undefined) {
      await ending.catch(() => {});
      if (ended.reason === 'rolled back') return;
      return dead('$rollback');
    }
    ended.reason = 'rolled back';
    ended.closing = true;
    counters.transactions.failed++;
    ending = finish('rollback').then(() => {});
    return await ending;
  };
  // A supplied name lands in the SQL verbatim (quoted); omitted names are
  // generated (specs/transactions.md). Quoting keeps any string safe, so the
  // check is for what quoting cannot mend: `5` died in `replaceAll`, and ''
  // is Postgres's zero-length identifier error. Postgres also cuts a name to
  // 63 bytes, so two names sharing those were one savepoint — rolling back
  // to one rolled back to the other, silently — and a NUL broke the
  // protocol message, aborting the transaction (B384).
  client.$savepoint = async (name?: unknown) => {
    if (name !== undefined && (typeof name !== 'string' || name === '')) {
      throw new CosmoError({
        reason: 'invalid-query',
        message: `cosmo: $savepoint name must be a non-empty string, got ${
          showValue(name)
        }`,
      });
    }
    if (typeof name === 'string') {
      const bytes = new TextEncoder().encode(name).length;
      const rule = name.includes('\0')
        ? 'must not contain a NUL character'
        : bytes > 63
        ? `is ${bytes} bytes in UTF-8; Postgres keeps 63 of a name, so two that share those would be one savepoint — use a shorter one`
        : undefined;
      if (rule !== undefined) {
        throw new CosmoError({
          reason: 'invalid-query',
          message: `cosmo: $savepoint name ${rule}, got ${showValue(name)}`,
        });
      }
    }
    if (ending !== undefined) return dead('$savepoint');
    const ident = quoteIdent(
      (name as string | undefined) ?? `cosmo_sp_${savepoints++}`,
    );
    await reserved.unsafe(`savepoint ${ident}`);
    // A handle outlives nothing: after `$commit` / `$rollback` it is dead
    // (specs/transactions.md), and now refuses instead of reaching the
    // pooled connection.
    const on = (command: string, what: string) => async () => {
      if (ending !== undefined) return dead(what);
      await reserved.unsafe(command);
    };
    return {
      release: on(`release savepoint ${ident}`, "a savepoint's release()"),
      rollback: on(
        `rollback to savepoint ${ident}`,
        "a savepoint's rollback()",
      ),
    };
  };
  return client;
}
