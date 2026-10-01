// The outer client inside a `$transaction` callback (B213). A statement on
// the client's own scope from inside a callback runs outside the
// transaction, cannot see its writes, and holds a second connection: once
// as many requests are inside callbacks as the pool has connections, every
// connection is held by a transaction and each waits for another, forever.
// A callback runs inside an async context marked with its client (the
// counters every scope of one client shares); the outer scope's entry
// points refuse while that mark is on.
import { type AsyncContext, asyncContext } from '../runtime/async-context.ts';
import { CosmoError } from './errors.ts';
import type { Counters } from './metrics.ts';

export interface Mark {
  counters: Counters;
}

/** The mark and its check over one async context; without one (workerd
 * without `nodejs_compat`) a callback runs unmarked and nothing is
 * refused. */
export function callbackScope(context: AsyncContext<Mark> | undefined) {
  return {
    /** Run a callback body under its client's mark. */
    inside<R>(counters: Counters, body: () => R): R {
      return context === undefined ? body() : context.run({ counters }, body);
    },
    /** Refuse `call` — `client.user.count()` — on the outer scope of the
     * client whose callback is running. A transaction's own scopes pass. */
    refuse(
      scope: { counters: Counters; transaction?: boolean },
      call: string,
    ): void {
      if (scope.transaction === true) return;
      if (context?.getStore()?.counters !== scope.counters) return;
      throw new CosmoError(
        `cosmo: \`${call}\` inside a \`$transaction\` callback runs outside the transaction and can deadlock the pool — use the callback's \`tx\``,
      );
    },
  };
}

const scope = callbackScope(asyncContext<Mark>());
export const insideCallback = scope.inside;
export const refuseOuterScope = scope.refuse;
