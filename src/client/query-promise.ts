// The branded lazy promise (src/types/results.ts): construction never
// executes; dispatch happens once, on first .then/await — or when a batch
// $transaction adopts the query, re-routing it onto the transaction's
// connection (specs/transactions.md).
import type { Sql } from 'postgres';
import type { QueryPromise } from '../types/results.ts';
import { CosmoError } from './errors.ts';

const ADOPT = Symbol('cosmo.adopt');

interface Adoptable {
  [ADOPT](sql: Sql): Promise<unknown>;
}

export function queryPromise<R>(
  run: (sql?: Sql) => Promise<R>,
): QueryPromise<R> {
  let started: Promise<R> | undefined;
  const start = () => (started ??= run());
  const promise = {
    __queryPromise: true,
    then: (
      onFulfilled?: ((value: R) => unknown) | null,
      onRejected?: ((reason: unknown) => unknown) | null,
    ) => start().then(onFulfilled, onRejected),
    catch: (onRejected?: ((reason: unknown) => unknown) | null) =>
      start().catch(onRejected),
    finally: (onFinally?: (() => void) | null) => start().finally(onFinally),
    [Symbol.toStringTag]: 'QueryPromise',
    [ADOPT]: (sql: Sql) => {
      // Adopting an already-dispatched query is a contract violation
      // (specs/transactions.md edge cases) — the rows already went to the
      // original connection.
      if (started !== undefined) {
        throw new CosmoError(
          'cosmo: cannot adopt an already-dispatched query into $transaction',
        );
      }
      return (started = run(sql));
    },
  };
  return promise as unknown as QueryPromise<R>;
}

/** Batch-$transaction adoption: dispatch `query` on the transaction's
 * connection. Rejects plain promises and dispatched queries. */
export function adoptQueryPromise(
  query: unknown,
  sql: Sql,
): Promise<unknown> {
  const adoptable = query as Partial<Adoptable> | null;
  if (typeof adoptable?.[ADOPT] !== 'function') {
    throw new CosmoError(
      'cosmo: $transaction batches take not-yet-dispatched cosmo queries only',
    );
  }
  return adoptable[ADOPT]!(sql);
}
