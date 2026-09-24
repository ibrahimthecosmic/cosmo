// `cosmo subscription-setup` (specs/cli.md, specs/relay.md "Step 1"):
// reconcile the publication with the tables the models cover and apply
// requested replica-identity changes. An explicit operator action — the
// runtime only verifies, lazily, at first `subscribe()`.
import postgres from 'postgres';
import type { Sql } from 'postgres';
import { CliError } from './config.ts';
import { loadMetadata } from './metadata.ts';

export interface SubscriptionSetupOptions {
  url: string;
  publication: string;
  /** The metadata artifact (`cosmo.json#metadata`) — the source of the
   * model table set the publication is reconciled with. */
  metadataPath?: string;
  /** Recreate an existing `FOR ALL TABLES` publication as a table list. */
  narrow?: boolean;
  /** Create the pre-relay `FOR ALL TABLES` publication (no metadata needed)
   * and skip reconciliation. */
  allTables?: boolean;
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
    await reconcilePublication(sql, options);
    for (const table of options.replicaIdentityFull) {
      const blocked = await fullBlocker(sql, table);
      if (blocked !== undefined) {
        options.log(`cosmo subscription-setup: ${table}: skipped — ${blocked}`);
        continue;
      }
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

// ---------------------- the publication ----------------------

interface PublicationRow {
  allTables: boolean;
  viaRoot: boolean;
  /** pg_publication.pubgencols — 'n' (none) or 's' (stored) — or null on a
   * server older than Postgres 18, which has neither the column nor the
   * option. */
  generated: string | null;
}

function publicationRow(
  sql: Sql,
  publication: string,
): Promise<PublicationRow[]> {
  // `to_jsonb(p)` rather than naming pubgencols: the column exists from 18
  // on, and reading it through the row keeps one query for every server.
  return sql<PublicationRow[]>`
    SELECT puballtables AS "allTables", pubviaroot AS "viaRoot",
           to_jsonb(p) ->> 'pubgencols' AS generated
    FROM pg_publication p WHERE pubname = ${publication}
  `;
}

/** Publish stored generated columns where the server can (backlog B82).
 * Postgres 18 added `publish_generated_columns`, default none, together with
 * a rule: UPDATE and DELETE are refused on a table whose replica identity
 * holds a generated column a publication covering it does not publish — and
 * REPLICA IDENTITY FULL holds every column. 17 and older never publish
 * generated columns, have no such rule and reject the option; their row
 * reads null here and nothing is done. Returns the number of changes. */
async function publishGenerated(
  sql: Sql,
  publication: string,
  log: (line: string) => void,
): Promise<number> {
  const [row] = await publicationRow(sql, publication);
  if (row.generated !== 'n') return 0;
  await sql`ALTER PUBLICATION ${
    sql(publication)
  } SET (publish_generated_columns = stored)`;
  log(
    `cosmo subscription-setup: publication "${publication}" → publish_generated_columns = stored`,
  );
  return 1;
}

/** Create or reconcile the publication (specs/relay.md "Step 1"): a table
 * list over the models' tables, `publish_via_partition_root` on so leaf
 * changes arrive under the parent's name, stored generated columns
 * published where the server has the option; an existing `FOR ALL TABLES`
 * publication keeps its membership unless `--narrow` recreates it. Every
 * change is logged, nothing is silent. */
async function reconcilePublication(
  sql: Sql,
  options: SubscriptionSetupOptions,
): Promise<void> {
  const { publication, log } = options;
  const existing = await publicationRow(sql, publication);
  if (options.allTables === true) {
    if (existing.length === 0) {
      // Covers truncate by default (specs/cli.md).
      await sql`CREATE PUBLICATION ${sql(publication)} FOR ALL TABLES`;
      log(
        `cosmo subscription-setup: created publication "${publication}" (FOR ALL TABLES)`,
      );
    } else {
      log(
        `cosmo subscription-setup: publication "${publication}" exists — --all-tables applies only when creating`,
      );
    }
    await publishGenerated(sql, publication, log);
    return;
  }
  if (existing.length > 0 && existing[0].allTables) {
    if (options.narrow !== true) {
      log(
        `cosmo subscription-setup: publication "${publication}" exists (FOR ALL TABLES; pass --narrow to publish only the model tables)`,
      );
      await publishGenerated(sql, publication, log);
      return;
    }
    // Postgres cannot alter between the two forms; every consumer of the
    // publication reconnects once (a durable slot resumes).
    await sql`DROP PUBLICATION ${sql(publication)}`;
    log(
      `cosmo subscription-setup: dropped publication "${publication}" (FOR ALL TABLES) to recreate it as a table list`,
    );
  }
  const wanted = await modelTables(sql, options);
  if (existing.length === 0 || existing[0].allTables) {
    await sql`CREATE PUBLICATION ${sql(publication)} FOR TABLE ${
      sql(wanted.map(qualified))
    } WITH (publish_via_partition_root = true)`;
    log(
      `cosmo subscription-setup: created publication "${publication}" for ${wanted.length} model table${
        wanted.length === 1 ? '' : 's'
      }`,
    );
    await publishGenerated(sql, publication, log);
    return;
  }
  // The explicit membership list — what ADD/DROP TABLE manipulates
  // (pg_publication_tables would expand partitions).
  const published = await sql<{ schema: string; table: string }[]>`
    SELECT n.nspname AS schema, c.relname AS table
    FROM pg_publication_rel r
      JOIN pg_publication p ON p.oid = r.prpubid
      JOIN pg_class c ON c.oid = r.prrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE p.pubname = ${publication}
    ORDER BY n.nspname, c.relname
  `;
  const have = new Set(published.map(qualified));
  const want = new Set(wanted.map(qualified));
  let changes = 0;
  for (const table of wanted) {
    if (have.has(qualified(table))) continue;
    await sql`ALTER PUBLICATION ${sql(publication)} ADD TABLE ${
      sql(qualified(table))
    }`;
    log(`cosmo subscription-setup: ${qualified(table)} → added`);
    changes++;
  }
  for (const table of published) {
    if (want.has(qualified(table))) continue;
    await sql`ALTER PUBLICATION ${sql(publication)} DROP TABLE ${
      sql(qualified(table))
    }`;
    log(
      `cosmo subscription-setup: ${
        qualified(table)
      } → dropped (no model covers it)`,
    );
    changes++;
  }
  if (!existing[0].viaRoot) {
    await sql`ALTER PUBLICATION ${
      sql(publication)
    } SET (publish_via_partition_root = true)`;
    log(
      `cosmo subscription-setup: publication "${publication}" → publish_via_partition_root`,
    );
    changes++;
  }
  changes += await publishGenerated(sql, publication, log);
  if (changes === 0) {
    log(
      `cosmo subscription-setup: publication "${publication}" is up to date (${wanted.length} model table${
        wanted.length === 1 ? '' : 's'
      })`,
    );
  }
}

interface TableRef {
  schema: string;
  table: string;
}

function qualified(ref: TableRef): string {
  return `${ref.schema}.${ref.table}`;
}

/** The tables the models cover, from the metadata artifact: models of kind
 * table / partitionedTable plus every i18n shadow table (views cannot be
 * published). A table the database does not have yet (metadata ahead of
 * the schema) is reported and skipped. */
async function modelTables(
  sql: Sql,
  options: SubscriptionSetupOptions,
): Promise<TableRef[]> {
  if (options.metadataPath === undefined) {
    throw new CliError(
      'cosmo subscription-setup: no metadata artifact configured — the publication covers the tables the models declare; run `cosmo generate` (set metadata in cosmo.json or pass --metadata), or pass --all-tables',
    );
  }
  const metadata = await loadMetadata(
    options.metadataPath,
    'subscription-setup',
  );
  const seen = new Set<string>();
  const wanted: TableRef[] = [];
  const add = (ref: TableRef) => {
    if (seen.has(qualified(ref))) return;
    seen.add(qualified(ref));
    wanted.push(ref);
  };
  for (const meta of Object.values(metadata.models)) {
    if (meta.kind !== 'table' && meta.kind !== 'partitionedTable') continue;
    add({ schema: meta.schema, table: meta.table });
    if (meta.i18n !== undefined) {
      add({ schema: meta.i18n.schema, table: meta.i18n.table });
    }
  }
  wanted.sort((a, b) => qualified(a).localeCompare(qualified(b)));
  if (wanted.length === 0) {
    throw new CliError(
      `cosmo subscription-setup: ${options.metadataPath} declares no table-backed model — nothing to publish (pass --all-tables for a FOR ALL TABLES publication)`,
    );
  }
  const present = await sql<{ name: string }[]>`
    SELECT n.nspname || '.' || c.relname AS name
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p')
      AND n.nspname || '.' || c.relname = ANY(${wanted.map(qualified)})
  `;
  const exists = new Set(present.map((row) => row.name));
  return wanted.filter((ref) => {
    if (exists.has(qualified(ref))) return true;
    options.log(
      `cosmo subscription-setup: ${
        qualified(ref)
      }: skipped — not in the database (metadata ahead of the schema?)`,
    );
    return false;
  });
}

// ---------------------- --replica-identity-full ----------------------

/** The table name as the driver quotes it for the ALTER (`sql(table)`: each
 * dot-separated part double-quoted), in the text form `to_regclass` resolves
 * to the same relation. */
function quotedName(table: string): string {
  return `"${table.replace(/"/g, '""').replace(/\./g, '"."')}"`;
}

interface FullCheck {
  /** Virtual generated columns (Postgres 18's new kind), in column order. */
  virtual: string[];
  /** Publications covering the table — directly or through a partition
   * ancestor — that publish updates or deletes but not generated columns;
   * only asked when the table has a stored generated column. */
  unpublished: string[];
}

/** Why REPLICA IDENTITY FULL would make `table` unwritable, or undefined when
 * it would not (backlog B82). Postgres 18 refuses UPDATE and DELETE on a
 * table whose identity holds a generated column a covering publication does
 * not publish, and FULL holds every column: a virtual generated column is
 * never published, a stored one only by a publication with
 * `publish_generated_columns = stored` (the one this command manages already
 * is by now). On 17 and older neither can happen — no column is virtual and
 * pubgencols reads null. A table that does not resolve passes through, so
 * the ALTER reports it as Postgres always has. */
async function fullBlocker(
  sql: Sql,
  table: string,
): Promise<string | undefined> {
  const [check] = await sql<FullCheck[]>`
    SELECT
      ARRAY(
        SELECT a.attname::text FROM pg_attribute a
        WHERE a.attrelid = rel AND a.attgenerated = 'v' AND NOT a.attisdropped
        ORDER BY a.attnum
      ) AS virtual,
      ARRAY(
        SELECT DISTINCT p.pubname::text
        FROM pg_publication p,
          LATERAL pg_get_publication_tables(p.pubname::text) g
        WHERE (p.pubupdate OR p.pubdelete)
          AND to_jsonb(p) ->> 'pubgencols' = 'n'
          AND (g.relid = rel
            OR g.relid IN (SELECT relid FROM pg_partition_ancestors(rel)))
          AND EXISTS (
            SELECT 1 FROM pg_attribute a
            WHERE a.attrelid = rel AND a.attgenerated = 's'
              AND NOT a.attisdropped
          )
        ORDER BY 1
      ) AS unpublished
    FROM to_regclass(${quotedName(table)}) AS rel
  `;
  const refused =
    'REPLICA IDENTITY FULL would make Postgres refuse every UPDATE and DELETE on it';
  if (check.virtual.length > 0) {
    return `${refused}: the identity would hold virtual generated columns (${
      check.virtual.join(', ')
    }), which no publication can carry; the default identity or --tenant-key keeps it writable`;
  }
  if (check.unpublished.length > 0) {
    return `${refused}: its stored generated columns are not published by ${
      check.unpublished.map((name) => `"${name}"`).join(', ')
    } (ALTER PUBLICATION … SET (publish_generated_columns = stored) on each first)`;
  }
  return undefined;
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

/** Why `subscription-setup` leaves `t` as it is — the log line — or
 * undefined when it would provision the identity. The USING INDEX rules
 * Postgres enforces (unique, non-partial, plain columns, all NOT NULL) hold
 * by construction for the index we create; the one input to check is the
 * tenant column's nullability. */
function tenantKeySkip(t: TenantTable, column: string): string | undefined {
  const name = `${t.schema}.${t.table}`;
  const indexName = `${t.table}_cosmo_ri`;
  if (t.ident === 'f') {
    return `cosmo subscription-setup: ${name}: left alone (REPLICA IDENTITY FULL already exposes ${column})`;
  }
  if (t.pk.length === 0) {
    return `cosmo subscription-setup: ${name}: skipped — no primary key (REPLICA IDENTITY USING INDEX needs a unique NOT NULL key)`;
  }
  if (!t.notNull) {
    return `cosmo subscription-setup: ${name}: skipped — ${column} is nullable (ALTER TABLE ${name} ALTER COLUMN ${column} SET NOT NULL first)`;
  }
  if (t.pk.includes(column)) {
    return t.ident === 'd'
      ? `cosmo subscription-setup: ${name}: primary key already contains ${column} — the default identity exposes it`
      : `cosmo subscription-setup: ${name}: skipped — primary key contains ${column} but the identity is ${
        t.ident === 'n' ? 'NOTHING' : `USING INDEX ${t.riIndex}`
      }; ALTER TABLE ${name} REPLICA IDENTITY DEFAULT restores it`;
  }
  if (t.hasIndex && t.riIndex === indexName) {
    return `cosmo subscription-setup: ${name}: already provisioned (REPLICA IDENTITY USING INDEX ${indexName})`;
  }
  return undefined;
}

/** The tables `subscription-setup --tenant-key <column>` would still change,
 * schema-qualified — what `migrate`'s hand-off reads before trusting a pull
 * it just made (backlog B86): until the identity index exists, `pull` cannot
 * see the `(pk…, column)` unique it adds. */
export async function pendingTenantKey(
  url: string,
  column: string,
): Promise<string[]> {
  const sql = postgres(url, { prepare: false });
  try {
    const tables = await tenantTables(sql, column);
    return tables
      .filter((t) => tenantKeySkip(t, column) === undefined)
      .map((t) => `${t.schema}.${t.table}`);
  } finally {
    await sql.end();
  }
}

/** Every table is reported — provisioned, already done, or skipped with the
 * reason — never silently. */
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
    const skip = tenantKeySkip(t, column);
    if (skip !== undefined) {
      log(skip);
      continue;
    }
    const name = `${t.schema}.${t.table}`;
    const indexName = `${t.table}_cosmo_ri`;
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
