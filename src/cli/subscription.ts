// `cosmo subscription-setup` (specs/cli.md): create the publication if
// missing and apply requested replica-identity changes. An explicit operator
// action — the runtime only verifies, lazily, at first `subscribe()`.
import postgres from 'postgres';
import type { Sql } from 'postgres';
import { CliError } from './config.ts';

export interface SubscriptionSetupOptions {
  url: string;
  publication: string;
  /** Drop this durable replication slot and do nothing else
   * (specs/durable-slots.md "Lifecycle"). */
  dropSlot?: string;
  /** Tables to `ALTER TABLE … REPLICA IDENTITY FULL`. */
  replicaIdentityFull: string[];
  /** Tenant column: every table carrying it (with a primary key) gets
   * `REPLICA IDENTITY USING INDEX` over `(pk…, <column>)` — the old-side
   * visibility the trie needs for precise update/delete routing
   * (specs/subscription-index.md "Tenant-key replica identity"). */
  tenantKey?: string;
  log: (line: string) => void;
}

export async function subscriptionSetup(
  options: SubscriptionSetupOptions,
): Promise<void> {
  const sql = postgres(options.url, { prepare: false });
  try {
    if (options.dropSlot !== undefined) {
      await dropSlot(sql, options.dropSlot, options.log);
      return;
    }
    const existing = await sql`
      SELECT 1 FROM pg_publication WHERE pubname = ${options.publication}
    `;
    if (existing.length === 0) {
      // FOR ALL TABLES — covers truncate by default (specs/cli.md).
      await sql`CREATE PUBLICATION ${sql(options.publication)} FOR ALL TABLES`;
      options.log(
        `cosmo subscription-setup: created publication "${options.publication}"`,
      );
    } else {
      options.log(
        `cosmo subscription-setup: publication "${options.publication}" exists`,
      );
    }
    for (const table of options.replicaIdentityFull) {
      await sql`ALTER TABLE ${sql(table)} REPLICA IDENTITY FULL`;
      options.log(
        `cosmo subscription-setup: ${table} → REPLICA IDENTITY FULL`,
      );
    }
    if (options.tenantKey !== undefined) {
      await provisionTenantKey(sql, options.tenantKey, options.log);
    }
  } finally {
    await sql.end();
  }
}

// ---------------------- --drop-slot ----------------------

/** The removal half of a durable slot's lifecycle — the runtime creates and
 * reuses the slot, never drops it. A missing slot is not an error
 * (idempotent, like the publication); an active one is: the consumer
 * holding it would otherwise reconnect into a fresh slot and reset. */
async function dropSlot(
  sql: Sql,
  name: string,
  log: (line: string) => void,
): Promise<void> {
  const rows = await sql<{ active_pid: number | null }[]>`
    SELECT active_pid FROM pg_replication_slots WHERE slot_name = ${name}
  `;
  if (rows.length === 0) {
    log(
      `cosmo subscription-setup: replication slot "${name}" does not exist — nothing to drop`,
    );
    return;
  }
  if (rows[0].active_pid !== null) {
    throw new CliError(
      `cosmo subscription-setup: replication slot "${name}" is active (pid ${
        rows[0].active_pid
      }) — stop that consumer first`,
    );
  }
  await sql`SELECT pg_drop_replication_slot(${name})`;
  log(`cosmo subscription-setup: dropped replication slot "${name}"`);
}

// ---------------------- --tenant-key ----------------------

interface TenantTable {
  schema: string;
  table: string;
  /** pg_class.relreplident: d / f / i / n. */
  ident: string;
  notNull: boolean;
  /** Primary-key columns in key order; empty without a PK. */
  pk: string[];
  /** The current replica-identity index, if `ident` is 'i'. */
  riIndex: string | null;
  /** `<table>_cosmo_ri` already exists on this table. */
  hasIndex: boolean;
}

/** Every user table carrying `column`, with what the provisioning decision
 * needs — one catalog query, deterministic order. */
function tenantTables(sql: Sql, column: string): Promise<TenantTable[]> {
  return sql<TenantTable[]>`
    SELECT n.nspname AS schema,
           c.relname AS table,
           c.relreplident::text AS ident,
           a.attnotnull AS "notNull",
           COALESCE((
             SELECT json_agg(pa.attname ORDER BY k.ord)
             FROM pg_index i
               JOIN LATERAL unnest(i.indkey) WITH ORDINALITY k(attnum, ord)
                 ON true
               JOIN pg_attribute pa
                 ON pa.attrelid = c.oid AND pa.attnum = k.attnum
             WHERE i.indrelid = c.oid AND i.indisprimary
           ), '[]'::json) AS pk,
           (
             SELECT ic.relname
             FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
             WHERE i.indrelid = c.oid AND i.indisreplident
           ) AS "riIndex",
           EXISTS (
             SELECT 1
             FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
             WHERE i.indrelid = c.oid AND ic.relname = c.relname || '_cosmo_ri'
           ) AS "hasIndex"
    FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE a.attname = ${column}
      AND a.attnum > 0
      AND NOT a.attisdropped
      AND c.relkind = 'r'
      AND n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND n.nspname NOT LIKE 'pg_toast%'
    ORDER BY n.nspname, c.relname
  `;
}

/** The USING INDEX rules Postgres enforces (unique, non-partial, plain
 * columns, all NOT NULL) hold by construction for the index we create; the
 * one input to check is the tenant column's nullability. Every table is
 * reported — provisioned, already done, or skipped with the reason — never
 * silently. */
async function provisionTenantKey(
  sql: Sql,
  column: string,
  log: (line: string) => void,
): Promise<void> {
  const tables = await tenantTables(sql, column);
  if (tables.length === 0) {
    log(`cosmo subscription-setup: no table carries a column "${column}"`);
    return;
  }
  for (const t of tables) {
    const name = `${t.schema}.${t.table}`;
    const indexName = `${t.table}_cosmo_ri`;
    if (t.ident === 'f') {
      log(
        `cosmo subscription-setup: ${name}: left alone (REPLICA IDENTITY FULL already exposes ${column})`,
      );
      continue;
    }
    if (t.pk.length === 0) {
      log(
        `cosmo subscription-setup: ${name}: skipped — no primary key (REPLICA IDENTITY USING INDEX needs a unique NOT NULL key)`,
      );
      continue;
    }
    if (!t.notNull) {
      log(
        `cosmo subscription-setup: ${name}: skipped — ${column} is nullable (ALTER TABLE ${name} ALTER COLUMN ${column} SET NOT NULL first)`,
      );
      continue;
    }
    if (t.pk.includes(column)) {
      log(
        t.ident === 'd'
          ? `cosmo subscription-setup: ${name}: primary key already contains ${column} — the default identity exposes it`
          : `cosmo subscription-setup: ${name}: skipped — primary key contains ${column} but the identity is ${
            t.ident === 'n' ? 'NOTHING' : `USING INDEX ${t.riIndex}`
          }; ALTER TABLE ${name} REPLICA IDENTITY DEFAULT restores it`,
      );
      continue;
    }
    if (t.hasIndex && t.riIndex === indexName) {
      log(
        `cosmo subscription-setup: ${name}: already provisioned (REPLICA IDENTITY USING INDEX ${indexName})`,
      );
      continue;
    }
    const columns = [...t.pk, column];
    if (!t.hasIndex) {
      await sql`CREATE UNIQUE INDEX ${sql(indexName)} ON ${sql(t.schema)}.${
        sql(t.table)
      } (${sql(columns)})`;
    }
    await sql`ALTER TABLE ${sql(t.schema)}.${
      sql(t.table)
    } REPLICA IDENTITY USING INDEX ${sql(indexName)}`;
    log(
      `cosmo subscription-setup: ${name} → REPLICA IDENTITY USING INDEX ${indexName} (${
        t.hasIndex ? 'existing index' : `created on (${columns.join(', ')})`
      })`,
    );
  }
}
