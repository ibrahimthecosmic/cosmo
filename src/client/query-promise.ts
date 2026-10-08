// The branded lazy promise (src/types/results.ts): construction never
// executes; dispatch happens once, on first .then/await — or when a batch
// $transaction adopts the query, re-routing it onto the transaction's
// connection (specs/transactions.md).
import type { Sql } from 'postgres';
import type { CompiledSql, QueryPromise } from '../types/results.ts';
import { CosmoError } from './errors.ts';
import { anySignal, appendCaller, type SelfWriteContext } from './execute.ts';

const ADOPT = Symbol('cosmo.adopt');

interface Adoptable {
  [ADOPT](
    sql: Sql,
    selfWrite: SelfWriteContext | undefined,
    signal: AbortSignal | undefined,
  ): Promise<unknown>;
}

/** `run` receives the adopting transaction's connection and self-write
 * sink when a batch $transaction dispatches the query
 * (specs/subscription-selfwrite.md: marks buffer until that COMMIT), and
 * the effective cancellation signal in every case — the query's own
 * `signal`, the adopting transaction's, or an `any` of both
 * (specs/cancellation.md "Two signals"). `describe` compiles the statement
 * without dispatching it — `toSQL()` (specs/observability.md). */
export function queryPromise<R>(
  run: (
    sql?: Sql,
    selfWrite?: SelfWriteContext,
    signal?: AbortSignal,
  ) => Promise<R>,
  describe: () => CompiledSql,
  signal?: AbortSignal,
): QueryPromise<R> {
  let started: Promise<R> | undefined;
  const start = () => (started ??= dispatch(run, signal));
  const promise = {
    toSQL: describe,
    then: (
      onFulfilled?: ((value: R) => unknown) | null,
      onRejected?: ((reason: unknown) => unknown) | null,
    ) => start().then(onFulfilled, onRejected),
    catch: (onRejected?: ((reason: unknown) => unknown) | null) =>
      start().catch(onRejected),
    finally: (onFinally?: (() => void) | null) => start().finally(onFinally),
    [Symbol.toStringTag]: 'QueryPromise',
    [ADOPT]: (
      sql: Sql,
      selfWrite: SelfWriteContext | undefined,
      scope: AbortSignal | undefined,
    ) => {
      // Adopting an already-dispatched query is a contract violation
      // (specs/transactions.md edge cases) — the rows already went to the
      // original connection.
      if (started !== undefined) {
        throw new CosmoError({
          reason: 'invalid-state',
          message:
            'cosmo: cannot adopt an already-dispatched query into $transaction',
        });
      }
      return (started = run(sql, selfWrite, anySignal(signal, scope)));
    },
  };
  return promise as unknown as QueryPromise<R>;
}

/** Dispatch `run` on the client's own connection. A read the read cache
 * answers compiles before its first `await`, so its refusal throws here
 * rather than rejecting — it rejects the query's promise all the same. */
function dispatch<R>(
  run: (
    sql?: Sql,
    selfWrite?: SelfWriteContext,
    signal?: AbortSignal,
  ) => Promise<R>,
  signal: AbortSignal | undefined,
): Promise<R> {
  let running: Promise<R>;
  try {
    running = run(undefined, undefined, signal);
  } catch (error) {
    running = Promise.reject(error);
  }
  return running.catch(atCaller);
}

/** A failed dispatch, with the frames of the code that awaited the query
 * appended to a cosmo error's stack (B371): a refusal is raised while the
 * query compiles, synchronously inside the first `then`, whose stack holds
 * only cosmo's frames. Nothing runs on success — a `catch` reaction, not an
 * async wrapper, which cost a hot read-cache hit 11 %.
 *
 * V8 records the async frames of an error built inside an async function by
 * walking the promise it is awaited through. This one's promise gets its
 * reaction — the dispatch's derived promise, then the caller's `await` —
 * only once the job adopting it has run, which is queued behind the first
 * `await`: the frames are taken after the second. */
async function atCaller(error: unknown): Promise<never> {
  await null;
  await null;
  throw error instanceof CosmoError ? appendCaller(error, new Error()) : error;
}

/** Batch-$transaction adoption: dispatch `query` on the transaction's
 * connection, under the transaction's own signal beside the query's.
 * Rejects plain promises and dispatched queries. */
export function adoptQueryPromise(
  query: unknown,
  sql: Sql,
  selfWrite?: SelfWriteContext,
  signal?: AbortSignal,
): Promise<unknown> {
  const adoptable = query as Partial<Adoptable> | null;
  if (typeof adoptable?.[ADOPT] === 'function') {
    return adoptable[ADOPT]!(sql, selfWrite, signal);
  }
  if (isPendingStatement(query)) return adoptStatement(query, sql);
  throw new CosmoError({
    reason: 'invalid-query',
    message:
      'cosmo: $transaction batches take not-yet-dispatched cosmo queries and `$execute` statements only',
  });
}

/** The driver's pending statement, as `$execute` returns it: lazy like a
 * cosmo query — it runs on its first `then` (fork `src/query.js`). */
interface PendingStatement extends Promise<unknown> {
  tagged: boolean;
  strings: readonly string[] & { raw?: readonly string[] };
  args: unknown[];
  options: Record<string, unknown>;
  executed: boolean;
  isRaw?: unknown;
  cursorFn?: unknown;
  onlyDescribe?: boolean;
  streaming?: boolean;
  resolve(value: unknown): void;
  reject(reason: unknown): void;
}

function isPendingStatement(value: unknown): value is PendingStatement {
  const query = value as Partial<PendingStatement> | null;
  return value instanceof Promise && typeof query?.executed === 'boolean' &&
    Array.isArray(query.strings) && Array.isArray(query.args) &&
    typeof query.resolve === 'function';
}

/** A batch's `$execute` member (B222): the statement is re-issued on the
 * transaction's connection, in order, and its own promise settles with that
 * run — marked executed first, so it never reaches the pool it was built
 * on. A dispatched one is refused, as a dispatched cosmo query is; a cursor,
 * a `describe()` and a COPY stream are not one statement's rows. */
function adoptStatement(query: PendingStatement, sql: Sql): Promise<unknown> {
  if (query.executed) {
    throw new CosmoError({
      reason: 'invalid-state',
      message:
        'cosmo: cannot adopt an already-dispatched $execute statement into $transaction',
    });
  }
  if (
    query.cursorFn !== undefined || query.onlyDescribe === true ||
    query.streaming === true || (!query.tagged && query.strings.length !== 1)
  ) {
    throw new CosmoError({
      reason: 'invalid-query',
      message:
        'cosmo: a $transaction batch takes plain `$execute` statements — not a cursor, describe(), a COPY stream or a file()',
    });
  }
  query.executed = true;
  // The batch reports a failure; the statement's own promise carries it too,
  // claimed here so nobody else awaiting it is no unhandled rejection.
  query.catch(() => {});
  const run =
    (query.tagged
      ? sql(query.strings as TemplateStringsArray, ...(query.args as never[]))
      : sql.unsafe(
        query.strings[0],
        query.args as never[],
        query.options,
      )) as unknown as PendingStatement;
  if (query.isRaw !== undefined) run.isRaw = query.isRaw;
  run.then(query.resolve, query.reject);
  return run;
}
