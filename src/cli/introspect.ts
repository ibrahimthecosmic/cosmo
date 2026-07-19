// Database introspection for `cosmo generate` — reads tables, views,
// partitions, foreign keys, enums, and domains from pg_catalog.
//
// TODO(introspect): known gaps (audit 2026-07) — unique constraints/indexes
// are not extracted (needed to emit `Unique<T>` tags / compound unique
// groups), and generated columns (pg_attribute.attgenerated) are not flagged
// (needed to emit stored TsVector columns correctly).
import type { Sql } from 'postgres';

export interface IntrospectedColumn {
  name: string;
  description?: string;
  type: string;
  default?: string;
  nullable?: boolean;
}

export interface IntrospectedTable {
  name: string;
  type: 'table' | 'view';
  description: string | null;
  schema: string;
  primaryKey: string[];
  columns: IntrospectedColumn[];
  partitions: string[];
  foreignKeys: { table: string; columns: Record<string, string> }[];
}

export interface IntrospectedType {
  name: string;
  schema: string;
  type: 'enum' | 'domain';
  description: string | null;
  values: string[] | null;
  base_type: string | null;
}

/** All user tables/views/matviews (partition children excluded — they surface
 * via the parent's `partitions` list). */
export async function introspectTables(sql: Sql): Promise<IntrospectedTable[]> {
  const rows = await sql`
    SELECT json_build_object(
             'name', c.relname,
             'type',
             CASE c.relkind
               WHEN 'v' THEN 'view'
               WHEN 'm' THEN 'view'
               ELSE 'table'
             END,
             'description', pg_catalog.obj_description(c.oid),
             'schema', n.nspname,
             'primaryKey', COALESCE(pk_info.primary_key, '[]'::json),
             'columns', COALESCE(col_info.columns, '[]'::json),
             'partitions', COALESCE(partition_info.partitions, '[]'::json),
             'foreignKeys', COALESCE(foreign_key_info.foreignKeys, '[]'::json)
           ) AS _
    FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      -- Columns with optional defaults and nullable flag
      LEFT JOIN LATERAL (
        SELECT json_agg(
                 jsonb_strip_nulls(
                   json_build_object(
                     'name', a.attname,
                     'description', pg_catalog.col_description(a.attrelid, a.attnum),
                     'type', pg_catalog.format_type(a.atttypid, a.atttypmod),
                     'default', pg_get_expr(ad.adbin, ad.adrelid),
                     'nullable', NOT a.attnotnull
                   )::jsonb
                 )::json
               ) AS columns
        FROM pg_attribute a
          LEFT JOIN pg_attrdef ad
            ON a.attrelid = ad.adrelid AND a.attnum = ad.adnum
        WHERE a.attrelid = c.oid
          AND a.attnum > 0
          AND NOT a.attisdropped
      ) col_info ON true
      -- Primary key columns
      LEFT JOIN LATERAL (
        SELECT json_agg(a.attname) AS primary_key
        FROM pg_index i
          CROSS JOIN unnest(i.indkey) AS pk_attnum
          JOIN pg_attribute a
            ON a.attrelid = i.indrelid AND a.attnum = pk_attnum
        WHERE i.indrelid = c.oid
          AND i.indisprimary
          AND a.attnum > 0
          AND NOT a.attisdropped
      ) pk_info ON true
      -- Partitions
      LEFT JOIN LATERAL (
        SELECT json_agg(cc.relname) AS partitions
        FROM pg_inherits inh
          JOIN pg_class cc ON inh.inhrelid = cc.oid
        WHERE inh.inhparent = c.oid
      ) partition_info ON true
      -- Foreign keys
      LEFT JOIN LATERAL (
        SELECT json_agg(
                 json_build_object(
                   'table', ft.relname,
                   'columns', (
                     SELECT jsonb_object_agg(local_att.attname, foreign_att.attname)
                     FROM generate_subscripts(fkc.conkey, 1) AS s(i)
                       JOIN pg_attribute local_att
                         ON local_att.attrelid = fkc.conrelid
                           AND local_att.attnum = fkc.conkey[s.i]
                           AND local_att.attnum > 0
                           AND NOT local_att.attisdropped
                       JOIN pg_attribute foreign_att
                         ON foreign_att.attrelid = fkc.confrelid
                           AND foreign_att.attnum = fkc.confkey[s.i]
                           AND foreign_att.attnum > 0
                           AND NOT foreign_att.attisdropped
                   )
                 )
               ) AS foreignKeys
        FROM pg_constraint fkc
          JOIN pg_class ft ON ft.oid = fkc.confrelid
        WHERE fkc.conrelid = c.oid
          AND fkc.contype = 'f'
      ) foreign_key_info ON true
    WHERE n.nspname NOT LIKE 'pg_%'
      AND n.nspname <> 'information_schema'
      AND c.relkind IN ('r', 'p', 'v', 'm')
      AND NOT EXISTS (
        SELECT 1 FROM pg_inherits WHERE inhrelid = c.oid
      )
  `;
  return rows.map((r) => r._ as IntrospectedTable);
}

/** User-defined enums and domains. */
export async function introspectTypes(sql: Sql): Promise<IntrospectedType[]> {
  const rows = await sql`
    SELECT json_build_object(
             'name', t.typname,
             'schema', n.nspname,
             'type', CASE t.typtype
                       WHEN 'e' THEN 'enum'
                       WHEN 'd' THEN 'domain'
                     END,
             'description', pg_catalog.obj_description(t.oid),
             'values', CASE
                         WHEN t.typtype = 'e'
                           THEN (SELECT array_to_json(array_agg(e.enumlabel))
                                 FROM pg_enum e
                                 WHERE e.enumtypid = t.oid)
                         ELSE NULL
                       END,
             'base_type', CASE
                            WHEN t.typtype = 'd'
                              THEN (SELECT bt.typname
                                    FROM pg_type bt
                                    WHERE bt.oid = t.typbasetype)
                            ELSE NULL
                          END
           ) AS _
    FROM pg_type t
      JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE t.typtype IN ('e', 'd')
      AND n.nspname NOT LIKE 'pg_%'
      AND n.nspname <> 'information_schema'
  `;
  return rows.map((r) => r._ as IntrospectedType);
}
