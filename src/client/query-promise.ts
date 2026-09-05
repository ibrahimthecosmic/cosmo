// The branded lazy promise (src/types/results.ts): construction never
// executes; dispatch happens once, on first .then/await — or when a batch
// $transaction adopts the query, re-routing it onto the transaction's
// connection (specs/transactions.md).
import type { Sql } from 'postgres';
import type { CompiledSql, QueryPromise } from '../types/results.ts';
import { CosmoError } from './errors.ts';
import type { SelfWriteContext } from './execute.ts';

const ADOPT = Symbol('cosmo.adopt');

interface Adoptable {
  [ADOPT](sql: Sql, selfWrite: SelfWriteContext | undefined): Promise<unknown>;
}

/** `run` receives the adopting transaction's connection and self-write
 * sink when a batch $transaction dispatches the query
 * (specs/subscription-selfwrite.md: marks buffer until that COMMIT).
 * `describe` compiles the statement without dispatching it — `toSQL()`
 * (specs/observability.md). */
export function queryPromise<R>(
  run: (sql?: Sql, selfWrite?: SelfWriteContext) => Promise<R>,
  describe: () => CompiledSql,
): QueryPromise<R> {
  let started: Promise<R> | undefined;
  const start = () => (started ??= run());
  const promise = {
    __queryPromise: true,
    toSQL: describe,
    then: (
      onFulfilled?: ((value: R) => unknown) | null,
      onRejected?: ((reason: unknown) => unknown) | null,
    ) => start().then(onFulfilled, onRejected),
    catch: (onRejected?: ((reason: unknown) => unknown) | null) =>
      start().catch(onRejected),
    finally: (onFinally?: (() => void) | null) => start().finally(onFinally),
    [Symbol.toStringTag]: 'QueryPromise',
    [ADOPT]: (sql: Sql, selfWrite: SelfWriteContext | undefined) => {
      // Adopting an already-dispatched query is a contract violation
      // (specs/transactions.md edge cases) — the rows already went to the
      // original connection.
      if (started !== undefined) {
        throw new CosmoError(
          'cosmo: cannot adopt an already-dispatched query into $transaction',
        );
      }
      return (started = run(sql, selfWrite));
    },
  };
  return promise as unknown as QueryPromise<R>;
}

/** Batch-$transaction adoption: dispatch `query` on the transaction's
 * connection. Rejects plain promises and dispatched queries. */
export function adoptQueryPromise(
  query: unknown,
  sql: Sql,
  selfWrite?: SelfWriteContext,
): Promise<unknown> {
  const adoptable = query as Partial<Adoptable> | null;
  if (typeof adoptable?.[ADOPT] !== 'function') {
    throw new CosmoError(
      'cosmo: $transaction batches take not-yet-dispatched cosmo queries only',
    );
  }
  return adoptable[ADOPT]!(sql, selfWrite);
}
