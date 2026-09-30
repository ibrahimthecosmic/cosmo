// Invalid indexes (backlog B176, B184). A concurrent index build that fails
// or is interrupted leaves its index behind, INVALID: never used by a plan,
// and a unique one enforces nothing. `IF NOT EXISTS` then skips it, and so
// would anything that only asks whether the index exists. `migrate` refuses a
// no-transaction file that meets one, and `subscription-setup --tenant-key`
// drops and rebuilds its own.
import type { Sql } from 'postgres';

export interface InvalidIndex {
  /** The index's oid, as text: a name can be dropped and reused. */
  oid: string;
  name: string;
  /** `schema.index`, quoted where Postgres needs it. */
  qualified: string;
  /** `schema.table`, quoted where Postgres needs it. */
  table: string;
}

/** Every invalid plain index in the database. Two kinds are not failures and
 * are left out: an index another session is building concurrently right now
 * (invalid until its build ends), and a partitioned table's index, invalid
 * until each partition has attached one. */
export async function invalidIndexes(sql: Sql): Promise<InvalidIndex[]> {
  const rows = await sql.unsafe(`
    SELECT i.indexrelid::text AS oid, c.relname AS name,
           quote_ident(n.nspname) || '.' || quote_ident(c.relname) AS qualified,
           quote_ident(tn.nspname) || '.' || quote_ident(t.relname) AS table
    FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_class t ON t.oid = i.indrelid
      JOIN pg_namespace tn ON tn.oid = t.relnamespace
    WHERE NOT i.indisvalid AND c.relkind = 'i'
      AND i.indexrelid NOT IN (
        SELECT index_relid FROM pg_stat_progress_create_index
        WHERE pid <> pg_backend_pid()
      )
    ORDER BY 3`);
  return rows as unknown as InvalidIndex[];
}

/** The indexes in `after` that `before` did not have. */
export function newIndexes(
  before: InvalidIndex[],
  after: InvalidIndex[],
): InvalidIndex[] {
  const seen = new Set(before.map((index) => index.oid));
  return after.filter((index) => !seen.has(index.oid));
}

/** The statement that clears one, for the messages that name it. */
export function dropStatement(index: InvalidIndex): string {
  return `DROP INDEX CONCURRENTLY ${index.qualified};`;
}
