// The migrations ledger (specs/migrations.md "Ledger"): one table in the
// connection's default schema, created lazily by `migrate` and `baseline`,
// read-only for `status`. Its name is validated by config.ts
// (`migrations.table`, an identifier) so it can be interpolated quoted, and
// every statement names it schema-qualified: a migration file may change
// the session's `search_path` (B124).
import type { PendingQuery, Row, Sql, TransactionSql } from 'postgres';

/** A plain connection or the transaction handle `sql.begin` passes. */
export type Queryable = Sql | TransactionSql;

export interface LedgerRow {
  name: string;
  checksum: string;
  appliedAt: Date;
  durationMs: number;
}

/** The ledger's schema-qualified name, resolved once at connect — before
 * any file runs, so a file that sets `search_path` (a `pg_dump` output
 * starts `set_config('search_path', '', false)`) cannot move it (B124). A
 * session with no current schema keeps the bare name, and the create
 * reports that. */
export async function resolveLedger(sql: Sql, table: string): Promise<string> {
  const [row] = await sql.unsafe('SELECT current_schema() AS schema');
  const schema = row.schema as string | null;
  return schema === null
    ? `"${table}"`
    : `"${schema.replaceAll('"', '""')}"."${table}"`;
}

/** `CREATE TABLE IF NOT EXISTS` — idempotent, no privileges beyond CREATE
 * on the default schema. Two runners creating it at once race inside
 * Postgres: the loser gets a `23505` on the catalog (or `42P07`), and the
 * table now exists — which is all this asks for (B131). */
export async function ensureLedger(sql: Sql, ledger: string): Promise<void> {
  try {
    await sql.unsafe(`CREATE TABLE IF NOT EXISTS ${ledger} (
  name        text        PRIMARY KEY,
  checksum    text        NOT NULL,
  applied_at  timestamptz NOT NULL DEFAULT now(),
  duration_ms integer     NOT NULL
)`);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code !== '23505' && code !== '42P07') throw error;
  }
}

/** Every row, by name. A missing table (`status` before the first `migrate`)
 * reads as an empty ledger. */
export async function readLedger(
  sql: Sql,
  ledger: string,
): Promise<LedgerRow[]> {
  try {
    const rows = await sql.unsafe(
      `SELECT name, checksum, applied_at, duration_ms FROM ${ledger} ORDER BY name`,
    );
    return rows.map((row) => ({
      name: row.name as string,
      checksum: row.checksum as string,
      appliedAt: new Date(row.applied_at as string),
      durationMs: Number(row.duration_ms),
    }));
  } catch (error) {
    if ((error as { code?: string }).code === '42P01') return [];
    throw error;
  }
}

/** Insert one row. Inside a transactional file this is the last statement of
 * the file's transaction; the PK is the race guard (`23505` = another runner
 * applied the file first), behind the advisory lock. Returned unawaited, so
 * the caller can send it as a cancellable statement. */
export function insertLedgerRow(
  sql: Queryable,
  ledger: string,
  row: { name: string; checksum: string; durationMs: number },
): PendingQuery<Row[]> {
  return sql.unsafe(
    `INSERT INTO ${ledger} (name, checksum, duration_ms) VALUES ($1, $2, $3)`,
    [row.name, row.checksum, row.durationMs],
  );
}

export async function updateChecksum(
  sql: Sql,
  ledger: string,
  name: string,
  checksum: string,
): Promise<void> {
  await sql.unsafe(`UPDATE ${ledger} SET checksum = $1 WHERE name = $2`, [
    checksum,
    name,
  ]);
}
