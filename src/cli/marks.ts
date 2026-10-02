// Partition retention marks (B247, specs/partitions.md "Live queries"):
// under `publish_via_partition_root` pgoutput drops a leaf's TRUNCATE, and
// DROP / DETACH / ATTACH PARTITION are DDL, which logical replication never
// carries — a live query on the partitioned model kept the rows the
// retention job just removed, indefinitely. `subscription-setup` installs
// what turns each of them into a row change the stream does carry: an insert
// into a small `__cosmo_marks` table, published beside the models, which
// the client reads as the whole-table mark it already has (`wire.ts#markOf`).
// A logical message would say the same with no table, but pgoutput delivers
// one only from Postgres 14 on.
import type { Sql } from 'postgres';
import { quoteIdent } from '../client/names.ts';
import { MARKS_TABLE } from '../client/wire.ts';
import type { CosmoMetadata } from '../types/metadata.ts';
import type { Interrupts } from './session.ts';

interface TableRef {
  schema: string;
  table: string;
}

/** The leaf trigger's name carries its root's oid: a dropped leaf takes the
 * trigger with it, and `sql_drop` reports only the trigger's identity — the
 * catalog row with its arguments is already gone. */
const LEAF_TRIGGER = '__cosmo_mark_';

/** The function both triggers write a mark through, in the root's schema. */
const MARK_FUNCTION = '__cosmo_mark';

/** The event trigger function, in the first schema with a partitioned
 * model, and its two triggers. */
const DDL_FUNCTION = '__cosmo_partitions';
const DDL_TRIGGERS = ['__cosmo_partitions_end', '__cosmo_partitions_drop'];

/** Install the marks for every partitioned model: per schema the table and
 * its function, per leaf the TRUNCATE trigger, and once the event trigger
 * that covers DDL and gives a partition created later its own trigger.
 * Returns the marks tables, for the publication. Every DDL statement is its
 * own, and setup re-runs install only what is missing. */
export async function installPartitionMarks(
  sql: Sql,
  guard: Interrupts,
  metadata: CosmoMetadata,
  log: (line: string) => void,
): Promise<TableRef[]> {
  const declared = Object.values(metadata.models)
    .filter((meta) => meta.kind === 'partitionedTable')
    .map((meta) => `${quoteIdent(meta.schema)}.${quoteIdent(meta.table)}`);
  // A model whose table is not there yet (metadata ahead of the schema) is
  // reported by the publication's reconcile; it has no leaves to mark.
  const roots = declared.length === 0 ? [] : await sql<TableRef[]>`
    SELECT n.nspname AS schema, c.relname AS table
    FROM unnest(${declared}::text[]) AS d(name)
      JOIN pg_class c ON c.oid = to_regclass(d.name) AND c.relkind = 'p'
      JOIN pg_namespace n ON n.oid = c.relnamespace
    ORDER BY 1, 2
  `;
  const schemas = [...new Set(roots.map((root) => root.schema))].sort();
  for (const schema of schemas) {
    const marks = `${quoteIdent(schema)}.${quoteIdent(MARKS_TABLE)}`;
    const [{ exists }] = await sql<{ exists: boolean }[]>`
      SELECT to_regclass(${marks}) IS NOT NULL AS exists
    `;
    if (!exists) {
      await guard.run(sql.unsafe(`
        CREATE TABLE ${marks} (
          id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
          schema_name text NOT NULL,
          table_name text NOT NULL,
          at timestamptz NOT NULL DEFAULT now()
        )
      `));
    }
    // A mark is read off the stream once; a day keeps it for a client that
    // was reconnecting. The definer's rights: the role a retention job runs
    // as need not be able to write the table, and nothing here may fail
    // the TRUNCATE that fired it.
    await guard.run(sql.unsafe(`
      CREATE OR REPLACE FUNCTION ${quoteIdent(schema)}.${MARK_FUNCTION}()
      RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
      SET search_path = pg_catalog, pg_temp AS $cosmo$
      BEGIN
        DELETE FROM ${marks} WHERE at < now() - interval '1 day';
        INSERT INTO ${marks} (schema_name, table_name)
          VALUES (TG_ARGV[0], TG_ARGV[1]);
        RETURN NULL;
      EXCEPTION WHEN OTHERS THEN
        RAISE WARNING 'cosmo partition marks: %', SQLERRM;
        RETURN NULL;
      END
      $cosmo$
    `));
    if (!exists) {
      log(
        `cosmo subscription-setup: ${schema}.${MARKS_TABLE} → created (partition retention marks for live queries)`,
      );
    }
  }
  let added = 0;
  for (const root of roots) added += await leafTriggers(sql, guard, root);
  if (added > 0) {
    log(
      `cosmo subscription-setup: TRUNCATE mark trigger → ${added} partition${
        added === 1 ? '' : 's'
      }`,
    );
  }
  if (schemas.length > 0) await eventTriggers(sql, guard, schemas[0], log);
  return schemas.map((schema) => ({ schema, table: MARKS_TABLE }));
}

/** The TRUNCATE trigger on every leaf of `root` that lacks it. */
async function leafTriggers(
  sql: Sql,
  guard: Interrupts,
  root: TableRef,
): Promise<number> {
  const name = `${quoteIdent(root.schema)}.${quoteIdent(root.table)}`;
  const leaves = await sql<{ leaf: string; trigger: string }[]>`
    SELECT t.relid::regclass::text AS leaf,
           ${LEAF_TRIGGER} || (${name}::regclass::oid)::text AS trigger
    FROM pg_partition_tree(${name}::regclass) t
    WHERE t.isleaf AND NOT EXISTS (
      SELECT 1 FROM pg_trigger g
      WHERE g.tgrelid = t.relid
        AND g.tgname = ${LEAF_TRIGGER} || (${name}::regclass::oid)::text
    )
  `;
  for (const { leaf, trigger } of leaves) {
    await guard.run(sql.unsafe(
      `CREATE TRIGGER ${quoteIdent(trigger)} AFTER TRUNCATE ON ${leaf}
       FOR EACH STATEMENT EXECUTE FUNCTION ${
        quoteIdent(root.schema)
      }.${MARK_FUNCTION}(${literal(root.schema)}, ${literal(root.table)})`,
    ));
  }
  return leaves.length;
}

/** The event trigger function: DETACH / ATTACH (an ALTER TABLE on a
 * partitioned table) marks the tree's root; a new partition gets the
 * TRUNCATE trigger, as does every leaf an ATTACH brought; a dropped leaf
 * marks its root through the trigger it took with it. Only trees in a
 * schema holding a marks table are touched, and a failure is a WARNING:
 * it must never fail the DDL that fired it. */
function ddlFunction(schema: string): string {
  return `
    CREATE OR REPLACE FUNCTION ${quoteIdent(schema)}.${DDL_FUNCTION}()
    RETURNS event_trigger LANGUAGE plpgsql SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp AS $cosmo$
    DECLARE
      obj record;
      tree record;
      root oid;
      rs text;
      rt text;
    BEGIN
      IF TG_EVENT = 'sql_drop' THEN
        FOR obj IN SELECT * FROM pg_event_trigger_dropped_objects()
          WHERE object_type = 'trigger'
            AND object_identity ~ '^${LEAF_TRIGGER}[0-9]+ on '
        LOOP
          SELECT n.nspname, c.relname INTO rs, rt
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.oid = substring(obj.object_identity
            FROM '^${LEAF_TRIGGER}([0-9]+) on ')::oid;
          IF rs IS NOT NULL
            AND to_regclass(format('%I.${MARKS_TABLE}', rs)) IS NOT NULL THEN
            EXECUTE format(
              'INSERT INTO %I.${MARKS_TABLE} (schema_name, table_name) VALUES ($1, $2)',
              rs
            ) USING rs, rt;
          END IF;
        END LOOP;
        RETURN;
      END IF;
      FOR obj IN SELECT * FROM pg_event_trigger_ddl_commands()
        WHERE object_type = 'table'
      LOOP
        SELECT CASE WHEN c.relispartition THEN pg_partition_root(c.oid)
                    WHEN c.relkind = 'p' THEN c.oid END
          INTO root FROM pg_class c WHERE c.oid = obj.objid;
        CONTINUE WHEN root IS NULL;
        SELECT n.nspname, c.relname INTO rs, rt
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.oid = root;
        CONTINUE WHEN to_regclass(format('%I.${MARKS_TABLE}', rs)) IS NULL;
        IF obj.command_tag = 'ALTER TABLE' THEN
          EXECUTE format(
            'INSERT INTO %I.${MARKS_TABLE} (schema_name, table_name) VALUES ($1, $2)',
            rs
          ) USING rs, rt;
        END IF;
        FOR tree IN SELECT t.relid FROM pg_partition_tree(root) t
          WHERE t.isleaf AND NOT EXISTS (
            SELECT 1 FROM pg_trigger g
            WHERE g.tgrelid = t.relid
              AND g.tgname = '${LEAF_TRIGGER}' || root::text
          )
        LOOP
          EXECUTE format(
            'CREATE TRIGGER %I AFTER TRUNCATE ON %s FOR EACH STATEMENT EXECUTE FUNCTION %I.${MARK_FUNCTION}(%L, %L)',
            '${LEAF_TRIGGER}' || root::text, tree.relid::regclass, rs, rs, rt
          );
        END LOOP;
      END LOOP;
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'cosmo partition marks: %', SQLERRM;
    END
    $cosmo$
  `;
}

/** The event triggers, once per database. Creating one takes a superuser
 * (Postgres 13–18); without it the leaf TRUNCATE triggers still stand, and
 * the gap that is left is said. */
async function eventTriggers(
  sql: Sql,
  guard: Interrupts,
  schema: string,
  log: (line: string) => void,
): Promise<void> {
  const present = await sql<{ evtname: string }[]>`
    SELECT evtname FROM pg_event_trigger WHERE evtname = ANY(${DDL_TRIGGERS})
  `;
  const [{ superuser }] = await sql<{ superuser: boolean }[]>`
    SELECT rolsuper AS superuser FROM pg_roles WHERE rolname = current_user
  `;
  if (!superuser) {
    if (present.length < DDL_TRIGGERS.length) {
      log(
        `cosmo subscription-setup: partition DDL marks not installed — creating an event trigger takes a superuser; a live query on a partitioned model does not see DETACH / ATTACH / DROP of a partition (reload() it after a retention job), nor a TRUNCATE of a partition created after this run (re-run subscription-setup)`,
      );
    }
    return;
  }
  await guard.run(sql.unsafe(ddlFunction(schema)));
  const function_ = `${quoteIdent(schema)}.${DDL_FUNCTION}()`;
  const have = new Set(present.map((row) => row.evtname));
  if (!have.has(DDL_TRIGGERS[0])) {
    await guard.run(sql.unsafe(
      `CREATE EVENT TRIGGER ${DDL_TRIGGERS[0]} ON ddl_command_end
       WHEN TAG IN ('ALTER TABLE', 'CREATE TABLE')
       EXECUTE FUNCTION ${function_}`,
    ));
  }
  if (!have.has(DDL_TRIGGERS[1])) {
    await guard.run(sql.unsafe(
      `CREATE EVENT TRIGGER ${DDL_TRIGGERS[1]} ON sql_drop
       WHEN TAG IN ('DROP TABLE') EXECUTE FUNCTION ${function_}`,
    ));
  }
  if (have.size < DDL_TRIGGERS.length) {
    log(
      `cosmo subscription-setup: partition DDL marks → event triggers ${
        DDL_TRIGGERS.join(', ')
      }`,
    );
  }
}

/** A SQL string literal (identifiers from the artifact, generated text). */
function literal(text: string): string {
  return `'${text.replaceAll("'", "''")}'`;
}
