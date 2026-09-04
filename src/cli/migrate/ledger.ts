// The migrations ledger (specs/migrations.md "Ledger"): one unqualified
// table in the connection's default schema, created lazily by `migrate` and
// `baseline`, read-only for `status`. Its name is validated by config.ts
// (`migrations.table`, an identifier) so it can be interpolated quoted.
import type { Sql, TransactionSql } from 'postgres';

/** A plain connection or the transaction handle `sql.begin` passes. */
export type Queryable = Sql | TransactionSql;

export interface LedgerRow {
  name: string;
  checksum: string;
  appliedAt: Date;
  durationMs: number;
}

/** `CREATE TABLE IF NOT EXISTS` — idempotent, no privileges beyond CREATE
 * on the default schema. */
export async function ensureLedger(sql: Sql, table: string): Promise<void> {
  await sql.unsafe(`CREATE TABLE IF NOT EXISTS "${table}" (
  name        text        PRIMARY KEY,
  checksum    text        NOT NULL,
  applied_at  timestamptz NOT NULL DEFAULT now(),
  duration_ms integer     NOT NULL
)`);
}

/** Every row, by name. A missing table (`status` before the first `migrate`)
 * reads as an empty ledger. */
export async function readLedger(
  sql: Sql,
  table: string,
): Promise<LedgerRow[]> {
  try {
    const rows = await sql.unsafe(
      `SELECT name, checksum, applied_at, duration_ms FROM "${table}" ORDER BY name`,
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
 * applied the file first). */
export async function insertLedgerRow(
  sql: Queryable,
  table: string,
  row: { name: string; checksum: string; durationMs: number },
): Promise<void> {
  await sql.unsafe(
    `INSERT INTO "${table}" (name, checksum, duration_ms) VALUES ($1, $2, $3)`,
    [row.name, row.checksum, row.durationMs],
  );
}

export async function updateChecksum(
  sql: Sql,
  table: string,
  name: string,
  checksum: string,
): Promise<void> {
  await sql.unsafe(`UPDATE "${table}" SET checksum = $1 WHERE name = $2`, [
    checksum,
    name,
  ]);
}
