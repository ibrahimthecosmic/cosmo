// The outer client inside a `$transaction` callback (B213). A statement on
// the client's own scope from inside a callback runs outside the
// transaction, cannot see its writes, and holds a second connection: once
// as many requests are inside callbacks as the pool has connections, every
// connection is held by a transaction and each waits for another, forever.
// A callback runs inside an async context marked with its client (the
// counters every scope of one client shares); the outer scope's entry
// points refuse while that mark is on. The mark goes off when the callback
// settles: work it started that outlives it (a timer, a live query's later
// refreshes) inherits the context, but no longer runs beside the
// transaction.
import { type AsyncContext, asyncContext } from '../runtime/async-context.ts';
import { CosmoError } from './errors.ts';
import type { Counters } from './metrics.ts';

export interface Mark {
  counters: Counters;
  /** The callback has not settled. */
  open: boolean;
}

/** The mark and its check over one async context; without one (workerd
 * without `nodejs_compat`) a callback runs unmarked and nothing is
 * refused. */
export function callbackScope(context: AsyncContext<Mark> | undefined) {
  return {
    /** Run a callback body under its client's mark, on until it settles. */
    async inside<R>(counters: Counters, body: () => Promise<R>): Promise<R> {
      if (context === undefined) return await body();
      const mark = { counters, open: true };
      try {
        return await context.run(mark, body);
      } finally {
        mark.open = false;
      }
    },
    /** Run `body` unmarked: what it starts belongs to the client scope,
     * however long it lives — a live query a callback's `tx` opens rides
     * the client, not the transaction (specs/transactions.md). */
    outside<R>(body: () => R): R {
      return context === undefined ? body() : context.exit(body);
    },
    /** Refuse `call` — `client.user.count()` — on the outer scope of the
     * client whose callback is running. A transaction's own scopes pass. */
    refuse(
      scope: { counters: Counters; transaction?: boolean },
      call: string,
    ): void {
      if (scope.transaction === true) return;
      const mark = context?.getStore();
      if (mark?.counters !== scope.counters || !mark.open) return;
      throw new CosmoError({
        reason: 'invalid-state',
        message:
          `cosmo: \`${call}\` inside a \`$transaction\` callback runs outside the transaction and can deadlock the pool — use the callback's \`tx\``,
      });
    },
  };
}

const scope = callbackScope(asyncContext<Mark>());
export const insideCallback = scope.inside;
export const refuseOuterScope = scope.refuse;
export const outsideCallback = scope.outside;
