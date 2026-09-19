// $transaction (specs/transactions.md): the callback form (throw →
// rollback, with opt-in retry), the tuple batch form (adopting lazy
// QueryPromises onto the transaction's connection), and the manual client
// with $commit / $rollback / $savepoint. Each is enumerated exception 4 of
// specs/query-compilation.md — multiple statements by definition; every
// member query individually honors the single-statement contract.
import type { Sql } from 'postgres';
import { adoptQueryPromise } from './query-promise.ts';
import type { SelfWriteContext, SelfWriteImages } from './execute.ts';
import { ConcurrencyError, CosmoError, mapError } from './errors.ts';
import type { RuntimeSchema } from './schema.ts';
import type { Counters } from './metrics.ts';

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

/** The `BEGIN` suffix for a TransactionOptions object — lowercase SQL
 * spellings, applied at BEGIN, the only window Postgres allows. */
export function beginOptions(options: TransactionOptions | undefined): string {
  if (options === undefined) return '';
  const parts: string[] = [];
  if (options.isolationLevel !== undefined) {
    parts.push(`isolation level ${options.isolationLevel}`);
  }
  if (options.readOnly === true) parts.push('read only');
  if (options.deferrable === true) parts.push('deferrable');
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
      throw new CosmoError(
        `cosmo: $transaction ${key} must be a non-negative integer number of milliseconds, got ${
          String(value)
        }`,
      );
    }
    out.push(`set local ${guc} = ${value}`);
  }
  return out;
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
function staleCachedPlan(error: unknown): boolean {
  if (revalidated(error)) return true;
  return revalidated((error as { cause?: unknown } | null)?.cause);
}

const RETRYABLE = (error: unknown) =>
  error instanceof ConcurrencyError || staleCachedPlan(error);

export function retryPlan(knob: true | RetryOptions | undefined): Retry {
  if (knob === undefined) return { attempts: 1, delay: () => 0, on: RETRYABLE };
  const options = knob === true ? {} : knob;
  const attempts = options.attempts ?? 3;
  if (!Number.isInteger(attempts) || attempts < 1) {
    throw new CosmoError(
      `cosmo: $transaction retry.attempts must be an integer of at least 1, got ${
        String(attempts)
      }`,
    );
  }
  const delay = options.delay ?? 0;
  return {
    attempts,
    delay: typeof delay === 'function' ? delay : () => delay,
    on: options.on ?? RETRYABLE,
  };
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
  ) => Rec,
  selfWrite: SelfWriteContext | undefined,
  counters: Counters,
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
    const timeouts = timeoutStatements(options);
    // Checked before BEGIN: a doomed transaction stays off the wire, and
    // control statements are never cancelled (specs/cancellation.md).
    options?.signal?.throwIfAborted();
    let fromBody: unknown;
    let threw = false;
    counters.transactions.count++;
    try {
      return await sql.begin(beginOptions(options), async (tx) => {
        try {
          for (const statement of timeouts) {
            await (tx as unknown as Sql).unsafe(statement);
          }
          return await body(tx as unknown as Sql);
        } catch (error) {
          fromBody = error;
          threw = true;
          throw error;
        }
      }) as R;
    } catch (error) {
      throw threw && error === fromBody ? error : mapError(schema, error);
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
    const result = await begin(
      options,
      (tx) => fn(buildBase(tx, scope.context, options?.signal)),
    );
    scope.flush();
    return result;
  };
  return async (first?: unknown, second?: unknown) => {
    if (typeof first === 'function') {
      const options = second as TransactionOptions | undefined;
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
      return await run(1);
    }
    if (Array.isArray(first)) {
      // Sequential, in order, all-or-nothing; each element re-routes onto
      // the transaction's connection.
      const options = second as TransactionOptions | undefined;
      noRetry(options, 'batch');
      const scope = transactionScope(selfWrite);
      const results = await begin(options, async (tx) => {
        const results: unknown[] = [];
        for (const query of first) {
          results.push(
            await adoptQueryPromise(query, tx, scope.context, options?.signal),
          );
        }
        return results;
      });
      scope.flush();
      return results;
    }
    return await manualTransaction(
      sql,
      schema,
      buildBase,
      first as TransactionOptions | undefined,
      selfWrite,
      counters,
    );
  };
}

/** `retry` is the callback form's alone (specs/transactions.md): the type
 * layer keeps it off the other two overloads, and this catches the untyped
 * caller — an excess-property check does not fire on a pre-built options
 * variable. */
function noRetry(
  options: TransactionOptions | undefined,
  form: 'batch' | 'manual',
): void {
  if (options?.retry !== undefined) {
    throw new CosmoError(
      `cosmo: $transaction retry is the callback form's alone — the ${form} form has no callback to re-run (specs/transactions.md)`,
    );
  }
}

async function manualTransaction(
  sql: Sql,
  schema: RuntimeSchema,
  buildBase: (
    sql: Sql,
    selfWrite: SelfWriteContext | undefined,
    signal: AbortSignal | undefined,
  ) => Rec,
  options: TransactionOptions | undefined,
  selfWrite: SelfWriteContext | undefined,
  counters: Counters,
): Promise<Rec> {
  noRetry(options, 'manual');
  const timeouts = timeoutStatements(options);
  options?.signal?.throwIfAborted();
  const reserved = await sql.reserve();
  counters.transactions.count++;
  try {
    await reserved.unsafe(`begin ${beginOptions(options)}`);
    for (const statement of timeouts) await reserved.unsafe(statement);
  } catch (error) {
    reserved.release();
    throw mapError(schema, error);
  }
  let savepoints = 0;
  const finish = async (command: string): Promise<void> => {
    try {
      await reserved.unsafe(command);
    } catch (error) {
      throw mapError(schema, error);
    } finally {
      reserved.release();
    }
  };
  const scope = transactionScope(selfWrite);
  const client = buildBase(reserved, scope.context, options?.signal);
  client.$commit = async () => {
    await finish('commit');
    scope.flush();
  };
  client.$rollback = () => finish('rollback');
  // A supplied name lands in the SQL verbatim (quoted); omitted names are
  // generated (specs/transactions.md).
  client.$savepoint = async (name?: string) => {
    const ident = quoteIdent(name ?? `cosmo_sp_${savepoints++}`);
    await reserved.unsafe(`savepoint ${ident}`);
    return {
      release: async () => {
        await reserved.unsafe(`release savepoint ${ident}`);
      },
      rollback: async () => {
        await reserved.unsafe(`rollback to savepoint ${ident}`);
      },
    };
  };
  return client;
}
