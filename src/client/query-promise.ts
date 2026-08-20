// The branded lazy promise (src/types/results.ts): construction never
// executes; dispatch happens once, on first .then/await. M3's batch
// $transaction adopts not-yet-dispatched instances by re-routing `run`.
import type { QueryPromise } from '../types/results.ts';

export function queryPromise<R>(run: () => Promise<R>): QueryPromise<R> {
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
  };
  return promise as unknown as QueryPromise<R>;
}
