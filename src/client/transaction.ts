// $transaction (specs/transactions.md): the callback form (throw →
// rollback), the tuple batch form (adopting lazy QueryPromises onto the
// transaction's connection), and the manual client with $commit / $rollback
// / $savepoint. Each is enumerated exception 4 of specs/query-compilation.md
// — multiple statements by definition; every member query individually
// honors the single-statement contract.
import type { Sql } from 'postgres';
import { adoptQueryPromise } from './query-promise.ts';
import type { SelfWriteContext, SelfWriteImages } from './execute.ts';
import { mapError } from './errors.ts';
import type { RuntimeSchema } from './schema.ts';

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

interface TransactionOptions {
  isolationLevel?: string;
  readOnly?: boolean;
  deferrable?: boolean;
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

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** Build the $transaction method over a client's connection. `buildBase`
 * assembles a BaseClient over an arbitrary connection and self-write scope
 * — the callback/batch forms get a transaction-scoped one, the manual form
 * a reserved one. `selfWrite` is the client scope's sink the transaction
 * flushes into at COMMIT. */
export function makeTransaction(
  sql: Sql,
  schema: RuntimeSchema,
  buildBase: (sql: Sql, selfWrite: SelfWriteContext | undefined) => Rec,
  selfWrite: SelfWriteContext | undefined,
): (first?: unknown, second?: unknown) => Promise<unknown> {
  /** `sql.begin` with its own failures mapped (specs/errors.md "Where
   * mapping happens"): a serialization failure raised at COMMIT reaches the
   * caller as a ConcurrencyError. What the body threw was mapped where it
   * happened (or is the caller's own error) and passes through as is. */
  const begin = async <R>(
    options: string,
    body: (tx: Sql) => Promise<R>,
  ): Promise<R> => {
    let fromBody: unknown;
    let threw = false;
    try {
      return await sql.begin(options, async (tx) => {
        try {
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
  return async (first?: unknown, second?: unknown) => {
    if (typeof first === 'function') {
      const scope = transactionScope(selfWrite);
      const result = await begin(
        beginOptions(second as TransactionOptions | undefined),
        (tx) =>
          (first as (client: Rec) => Promise<unknown>)(
            buildBase(tx, scope.context),
          ),
      );
      scope.flush();
      return result;
    }
    if (Array.isArray(first)) {
      // Sequential, in order, all-or-nothing; each element re-routes onto
      // the transaction's connection.
      const scope = transactionScope(selfWrite);
      const results = await begin(
        beginOptions(second as TransactionOptions | undefined),
        async (tx) => {
          const results: unknown[] = [];
          for (const query of first) {
            results.push(await adoptQueryPromise(query, tx, scope.context));
          }
          return results;
        },
      );
      scope.flush();
      return results;
    }
    return await manualTransaction(
      sql,
      schema,
      buildBase,
      first as TransactionOptions | undefined,
      selfWrite,
    );
  };
}

async function manualTransaction(
  sql: Sql,
  schema: RuntimeSchema,
  buildBase: (sql: Sql, selfWrite: SelfWriteContext | undefined) => Rec,
  options: TransactionOptions | undefined,
  selfWrite: SelfWriteContext | undefined,
): Promise<Rec> {
  const reserved = await sql.reserve();
  try {
    await reserved.unsafe(`begin ${beginOptions(options)}`);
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
  const client = buildBase(reserved, scope.context);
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
