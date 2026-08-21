// $transaction (specs/transactions.md): the callback form (throw →
// rollback), the tuple batch form (adopting lazy QueryPromises onto the
// transaction's connection), and the manual client with $commit / $rollback
// / $savepoint. Each is enumerated exception 4 of specs/query-compilation.md
// — multiple statements by definition; every member query individually
// honors the single-statement contract.
import type { Sql } from 'postgres';
import { adoptQueryPromise } from './query-promise.ts';

type Rec = Record<string, unknown>;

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
 * assembles a BaseClient over an arbitrary connection — the callback/batch
 * forms get a transaction-scoped one, the manual form a reserved one. */
export function makeTransaction(
  sql: Sql,
  buildBase: (sql: Sql) => Rec,
): (first?: unknown, second?: unknown) => Promise<unknown> {
  return (first?: unknown, second?: unknown) => {
    if (typeof first === 'function') {
      return sql.begin(
        beginOptions(second as TransactionOptions | undefined),
        (tx) =>
          (first as (client: Rec) => Promise<unknown>)(
            buildBase(tx as unknown as Sql),
          ),
      );
    }
    if (Array.isArray(first)) {
      // Sequential, in order, all-or-nothing; each element re-routes onto
      // the transaction's connection.
      return sql.begin(
        beginOptions(second as TransactionOptions | undefined),
        async (tx) => {
          const results: unknown[] = [];
          for (const query of first) {
            results.push(
              await adoptQueryPromise(query, tx as unknown as Sql),
            );
          }
          return results;
        },
      );
    }
    return manualTransaction(
      sql,
      buildBase,
      first as TransactionOptions | undefined,
    );
  };
}

async function manualTransaction(
  sql: Sql,
  buildBase: (sql: Sql) => Rec,
  options: TransactionOptions | undefined,
): Promise<Rec> {
  const reserved = await sql.reserve();
  try {
    await reserved.unsafe(`begin ${beginOptions(options)}`);
  } catch (error) {
    reserved.release();
    throw error;
  }
  let savepoints = 0;
  const finish = async (command: string): Promise<void> => {
    try {
      await reserved.unsafe(command);
    } finally {
      reserved.release();
    }
  };
  const client = buildBase(reserved);
  client.$commit = () => finish('commit');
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
