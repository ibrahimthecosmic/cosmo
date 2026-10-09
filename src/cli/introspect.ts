// Database introspection for `cosmo pull` — reads tables, views, matviews,
// partitions, keys, foreign keys, enums, and domains from pg_catalog.
import type { Sql } from 'postgres';
import { lookup } from '../client/lookup.ts';

export interface IntrospectedColumn {
  name: string;
  description?: string;
  type: string;
  default?: string;
  nullable?: boolean;
  /** GENERATED ALWAYS AS IDENTITY / BY DEFAULT (pg_attribute.attidentity). */
  identity?: boolean;
  /** Stored generated column (pg_attribute.attgenerated). */
  generated?: boolean;
  /** Under a nondeterministic collation (pg_collation.collisdeterministic,
   * through attcollation — a domain's collation surfaces there too): `=`
   * is not an equality of any text form (specs/subscription-index.md
   * "Canonical keys", backlog B106). */
  nondeterministic?: boolean;
  /** The type spelled schema-qualified, when it lives outside `pg_catalog`
   * and `type` is not (`introspectCasts`, backlog B142). */
  cast?: string;
  /** An array column's dimensions as its DDL declared them, when more than
   * one (`pg_attribute.attndims`, B376). Postgres does not enforce them. */
  dims?: number;
  /** The schema of the type's own `=` operator, when that is not
   * `pg_catalog` (an extension type's: citext, ltree). */
  eqSchema?: string;
  /** A `bytea` column's `attstorage` (`p`, `e`, `m`, `x`): `generate` warns
   * for a `LazyBytes` one not stored `e`xternal, where every chunk read
   * decompresses the value's prefix (specs/lazy-bytes.md). */
  storage?: string;
}

export interface IntrospectedUnique {
  /** Constraint or index name — pull uses it as the compound-group label. */
  name: string;
  columns: string[];
  /** A partial unique index `WHERE <column> IS NULL` (B251): the column
   * whose null rows it holds unique — soft delete's live rows when it is
   * the `DeletedAt` column. */
  whereNull?: string;
}

export type IntrospectedReplicaIdentity =
  | 'default'
  | 'full'
  | 'nothing'
  | `index:${string}`;

export interface IntrospectedTable {
  name: string;
  type: 'table' | 'partitionedTable' | 'view' | 'materializedView';
  description: string | null;
  schema: string;
  primaryKey: string[];
  columns: IntrospectedColumn[];
  partitions: string[];
  /** Partition key column names, for partitioned tables. */
  partitionKey: string[];
  /** Unique constraints and plain-column unique indexes (PK excluded). */
  uniques: IntrospectedUnique[];
  /** relreplident, with the identity index named when one is set. */
  replicaIdentity: IntrospectedReplicaIdentity;
  foreignKeys: IntrospectedForeignKey[];
  /** A plain view's base tables (B257): every table its definition reads,
   * through nested views, a partition as its root. Absent otherwise. */
  reads?: { schema: string; table: string }[];
  /** A BEFORE INSERT row trigger exists on it (null when none). */
  insertTrigger?: true | null;
}

export interface IntrospectedForeignKey {
  table: string;
  schema: string;
  columns: Record<string, string>;
  /** Declared on partitions of this (partitioned) table and not on the
   * table itself, and lifted onto it by pull (backlog B115): how many of
   * its partitions declare it. */
  lifted?: { declaring: number; partitions: number };
  /** What the database does to this table's rows when the referenced row
   * is deleted / its key updated (B320) — only the actions that change
   * rows; `NO ACTION` and `RESTRICT` refuse instead, and are absent. */
  onDelete?: FkAction;
  onUpdate?: FkAction;
}

/** A foreign-key action that changes the referencing rows (B320). */
export type FkAction = 'cascade' | 'setNull' | 'setDefault';

/** `pg_constraint.confdeltype` / `confupdtype` → the action, when it
 * changes rows. */
const FK_ACTIONS: Readonly<Record<string, FkAction>> = lookup({
  c: 'cascade',
  n: 'setNull',
  d: 'setDefault',
});

/** The two action codes as the introspection query returns them, made
 * `FkAction`s (or dropped). */
function fkActions(
  fk: IntrospectedForeignKey & { onDelete?: string; onUpdate?: string },
): IntrospectedForeignKey {
  const { onDelete, onUpdate, ...rest } = fk;
  const del = FK_ACTIONS[onDelete as string];
  const upd = FK_ACTIONS[onUpdate as string];
  return {
    ...rest,
    ...(del === undefined ? {} : { onDelete: del }),
    ...(upd === undefined ? {} : { onUpdate: upd }),
  };
}

/** How much an action changes the referencing rows, for merging two (B331):
 * a delete outranks an assignment, and any action outranks none. */
const ACTION_RANK: Readonly<Record<FkAction, number>> = {
  cascade: 3,
  setNull: 2,
  setDefault: 1,
};

function stronger(
  a: FkAction | undefined,
  b: FkAction | undefined,
): FkAction | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return ACTION_RANK[b] > ACTION_RANK[a] ? b : a;
}

/** One foreign key per `(columns → target columns)` (B331). A second
 * constraint over the same columns — the state a Rails FK swap leaves, a
 * `NOT VALID` copy beside the original — describes the same relationship:
 * one related row. Kept twice, the pull named them `Proj` and `ProjRef`,
 * both claimed one cache entry, and every pull after the first emitted
 * `ProjRef` twice. The merged key keeps the stronger of each action, so a
 * cascade either declares still marks the rows it changes (B320). */
export function mergeDuplicates<T extends IntrospectedForeignKey>(
  fks: readonly T[],
): T[] {
  const byShape = new Map<string, T>();
  for (const fk of fks) {
    const shape = JSON.stringify([
      fk.schema,
      fk.table,
      Object.entries(fk.columns).sort(([a], [b]) => a < b ? -1 : 1),
    ]);
    const seen = byShape.get(shape);
    if (seen === undefined) {
      byShape.set(shape, fk);
      continue;
    }
    const onDelete = stronger(seen.onDelete, fk.onDelete);
    const onUpdate = stronger(seen.onUpdate, fk.onUpdate);
    const { onDelete: _d, onUpdate: _u, ...rest } = seen;
    byShape.set(shape, {
      ...rest,
      ...(onDelete === undefined ? {} : { onDelete }),
      ...(onUpdate === undefined ? {} : { onUpdate }),
    } as T);
  }
  return [...byShape.values()];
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
               WHEN 'm' THEN 'materializedView'
               WHEN 'p' THEN 'partitionedTable'
               ELSE 'table'
             END,
             'description', pg_catalog.obj_description(c.oid, 'pg_class'),
             'schema', n.nspname,
             'primaryKey', COALESCE(pk_info.primary_key, '[]'::json),
             'columns', COALESCE(col_info.columns, '[]'::json),
             'partitions', COALESCE(partition_info.partitions, '[]'::json),
             'partitionKey', COALESCE(partition_key_info.partition_key, '[]'::json),
             'uniques', COALESCE(unique_info.uniques, '[]'::json),
             'replicaIdentity',
             CASE c.relreplident
               WHEN 'f' THEN 'full'
               WHEN 'n' THEN 'nothing'
               WHEN 'i' THEN 'index:' || COALESCE(ri_index.relname, '')
               ELSE 'default'
             END,
             'foreignKeys', COALESCE(foreign_key_info.foreignKeys, '[]'::json),
             'partitionForeignKeys',
             COALESCE(partition_fk_info.foreignKeys, '[]'::json),
             'reads', view_reads.reads,
             -- A BEFORE INSERT row trigger, which may fill a column no
             -- create names (B359: a NOT NULL tsvector it maintains).
             'insertTrigger', CASE WHEN EXISTS (
               SELECT 1 FROM pg_trigger tg
               WHERE tg.tgrelid = c.oid AND NOT tg.tgisinternal
                 AND tg.tgtype & 7 = 7 -- ROW (1) | BEFORE (2) | INSERT (4)
             ) THEN true END
           ) AS _
    FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      -- A view's base tables (B257): the relations its rewrite rule depends
      -- on, through nested views; a partition as its root, the name its
      -- changes are published under.
      LEFT JOIN LATERAL (
        WITH RECURSIVE dep(oid) AS (
          SELECT c.oid WHERE c.relkind = 'v'
          UNION
          SELECT d.refobjid FROM dep
            -- through plain views only: a materialized view's rows change
            -- on REFRESH, not on its tables' writes
            JOIN pg_class v ON v.oid = dep.oid AND v.relkind = 'v'
            JOIN pg_rewrite r ON r.ev_class = dep.oid
            JOIN pg_depend d ON d.classid = 'pg_rewrite'::regclass
              AND d.objid = r.oid AND d.refclassid = 'pg_class'::regclass
              AND d.refobjid <> dep.oid
        )
        SELECT json_agg(DISTINCT jsonb_build_object(
                 'schema', rn.nspname, 'table', rc.relname
               )) AS reads
        FROM dep
          JOIN pg_class base ON base.oid = dep.oid
            AND base.relkind IN ('r', 'p')
          JOIN pg_class rc ON rc.oid = CASE
            WHEN base.relispartition THEN pg_partition_root(base.oid)
            ELSE base.oid
          END
          JOIN pg_namespace rn ON rn.oid = rc.relnamespace
      ) view_reads ON true
      -- Columns with optional defaults, nullability, identity and generated
      -- flags (pg_attribute.attgenerated -- audit 2026-07 gap)
      LEFT JOIN LATERAL (
        SELECT json_agg(
                 jsonb_strip_nulls(
                   json_build_object(
                     'name', a.attname,
                     'description', pg_catalog.col_description(a.attrelid, a.attnum),
                     'type', pg_catalog.format_type(a.atttypid, a.atttypmod),
                     'default', pg_get_expr(ad.adbin, ad.adrelid),
                     -- A validated CHECK (col IS NOT NULL) is NOT NULL too
                     -- (B336): the online way to add one to a big table,
                     -- which many stop at. A NOT VALID one may still have
                     -- NULL rows.
                     'nullable', NOT a.attnotnull AND NOT EXISTS (
                       SELECT 1 FROM pg_constraint ck
                       WHERE ck.conrelid = a.attrelid
                         AND ck.contype = 'c'
                         AND ck.convalidated
                         AND ck.conkey = ARRAY[a.attnum]::int2[]
                         AND pg_get_expr(ck.conbin, ck.conrelid) =
                           '(' || quote_ident(a.attname) || ' IS NOT NULL)'
                     ),
                     'identity', CASE WHEN a.attidentity <> '' THEN true END,
                     'generated', CASE WHEN a.attgenerated <> '' THEN true END,
                     'nondeterministic',
                       CASE WHEN coll.collisdeterministic = false THEN true END,
                     -- int[][] as written in the DDL (B376): format_type
                     -- spells every dimensionality as one [].
                     'dims', CASE WHEN a.attndims > 1 THEN a.attndims END,
                     -- A bytea column's storage, for LazyBytes (B403).
                     'storage', CASE WHEN a.atttypid = 'bytea'::regtype
                       THEN a.attstorage::text END
                   )::jsonb
                 )::json
                 ORDER BY a.attnum
               ) AS columns
        FROM pg_attribute a
          LEFT JOIN pg_attrdef ad
            ON a.attrelid = ad.adrelid AND a.attnum = ad.adnum
          LEFT JOIN pg_collation coll ON coll.oid = a.attcollation
        WHERE a.attrelid = c.oid
          AND a.attnum > 0
          AND NOT a.attisdropped
      ) col_info ON true
      -- Primary key columns, in index-column order
      LEFT JOIN LATERAL (
        SELECT json_agg(a.attname ORDER BY pk_attnum.ord) AS primary_key
        FROM pg_index i
          CROSS JOIN unnest(i.indkey) WITH ORDINALITY AS pk_attnum(attnum, ord)
          JOIN pg_attribute a
            ON a.attrelid = i.indrelid AND a.attnum = pk_attnum.attnum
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
          AND cc.relispartition
      ) partition_info ON true
      -- Partition key columns (specs/partitions.md -- PartitionKey tags)
      LEFT JOIN LATERAL (
        SELECT json_agg(a.attname ORDER BY pk_col.ord) AS partition_key
        FROM pg_partitioned_table pt
          CROSS JOIN unnest(pt.partattrs) WITH ORDINALITY AS pk_col(attnum, ord)
          JOIN pg_attribute a
            ON a.attrelid = pt.partrelid AND a.attnum = pk_col.attnum
        WHERE pt.partrelid = c.oid
          AND pk_col.attnum > 0
      ) partition_key_info ON true
      -- Unique constraints and plain unique indexes (audit 2026-07 gap;
      -- specs/unique.md). PK and expression indexes excluded, and partial
      -- ones but for WHERE <column> IS NULL -- soft delete's uniqueness
      -- among live rows (B251), recorded with its column.
      LEFT JOIN LATERAL (
        SELECT json_agg(
                 json_strip_nulls(json_build_object(
                   'name', u.name, 'columns', u.columns,
                   'whereNull', u.where_null
                 ))
                 ORDER BY u.name
               ) AS uniques
        FROM (
          SELECT ic.relname AS name,
                 (SELECT json_agg(a.attname ORDER BY key_col.ord)
                  FROM unnest(i.indkey) WITH ORDINALITY AS key_col(attnum, ord)
                    JOIN pg_attribute a
                      ON a.attrelid = i.indrelid AND a.attnum = key_col.attnum
                 ) AS columns,
                 pred.attname AS where_null
          FROM pg_index i
            JOIN pg_class ic ON ic.oid = i.indexrelid
            LEFT JOIN LATERAL (
              SELECT a.attname
              FROM pg_attribute a
              WHERE a.attrelid = i.indrelid AND a.attnum > 0
                AND NOT a.attisdropped
                AND pg_catalog.pg_get_expr(i.indpred, i.indrelid) =
                    '(' || quote_ident(a.attname) || ' IS NULL)'
            ) pred ON true
          WHERE i.indrelid = c.oid
            AND i.indisunique
            AND NOT i.indisprimary
            AND (i.indpred IS NULL OR pred.attname IS NOT NULL)
            AND i.indexprs IS NULL
            AND 0 <> ALL (i.indkey::int2[])
        ) u
      ) unique_info ON true
      -- Replica identity index (relreplident = 'i' -- audit 2026-07 gap;
      -- specs/subscriptions.md precision selection)
      LEFT JOIN LATERAL (
        SELECT ic.relname
        FROM pg_index i
          JOIN pg_class ic ON ic.oid = i.indexrelid
        WHERE i.indrelid = c.oid
          AND i.indisreplident
      ) ri_index ON true
      -- Foreign keys
      LEFT JOIN LATERAL (
        SELECT json_agg(
                 json_build_object(
                   'table', ft.relname,
                   'schema', fn.nspname,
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
                   ),
                   'onDelete', fkc.confdeltype,
                   'onUpdate', fkc.confupdtype
                 )
               ) AS foreignKeys
        FROM pg_constraint fkc
          JOIN pg_class ft ON ft.oid = fkc.confrelid
          JOIN pg_namespace fn ON fn.oid = ft.relnamespace
        WHERE fkc.conrelid = c.oid
          AND fkc.contype = 'f'
      ) foreign_key_info ON true
      -- Foreign keys the direct partitions declare themselves (conparentid =
      -- 0: not a copy of the parent's), with how many declare each -- the
      -- only way to have them before Postgres 11, and dump and restore carry
      -- the shape forward (backlog B115; liftPartitionKeys decides).
      LEFT JOIN LATERAL (
        SELECT json_agg(
                 json_build_object(
                   'table', lifted.target,
                   'schema', lifted.target_schema,
                   'columns', lifted.columns,
                   'declaring', lifted.declaring,
                   'onDelete', lifted.on_delete,
                   'onUpdate', lifted.on_update
                 )
               ) AS foreignKeys
        FROM (
          SELECT ft.relname AS target,
                 fn.nspname AS target_schema,
                 (
                   SELECT jsonb_object_agg(local_att.attname, foreign_att.attname)
                   FROM generate_subscripts(fkc.conkey, 1) AS s(i)
                     JOIN pg_attribute local_att
                       ON local_att.attrelid = fkc.conrelid
                         AND local_att.attnum = fkc.conkey[s.i]
                     JOIN pg_attribute foreign_att
                       ON foreign_att.attrelid = fkc.confrelid
                         AND foreign_att.attnum = fkc.confkey[s.i]
                 ) AS columns,
                 fkc.confdeltype AS on_delete,
                 fkc.confupdtype AS on_update,
                 count(DISTINCT fkc.conrelid) AS declaring
          FROM pg_inherits inh
            JOIN pg_constraint fkc
              ON fkc.conrelid = inh.inhrelid
                AND fkc.contype = 'f'
                AND fkc.conparentid = 0
            JOIN pg_class ft ON ft.oid = fkc.confrelid
            JOIN pg_namespace fn ON fn.oid = ft.relnamespace
          WHERE c.relkind = 'p' AND inh.inhparent = c.oid
          GROUP BY 1, 2, 3, 4, 5
        ) lifted
      ) partition_fk_info ON true
    -- Postgres reserves the pg_ prefix. This read NOT LIKE 'pg_%', whose _ is
    -- a wildcard, so a user schema named pgboss was skipped in silence.
    WHERE left(n.nspname, 3) <> 'pg_'
      AND n.nspname <> 'information_schema'
      AND c.relkind IN ('r', 'p', 'v', 'm')
      AND NOT EXISTS (
        SELECT 1 FROM pg_inherits WHERE inhrelid = c.oid
      )
      -- Extension-owned relations (e.g. PostGIS's spatial_ref_sys) are not
      -- user schema.
      AND NOT EXISTS (
        SELECT 1 FROM pg_depend dep
        WHERE dep.classid = 'pg_class'::regclass
          AND dep.objid = c.oid
          AND dep.deptype = 'e'
      )
  `;
  return rows.map((r) => liftPartitionKeys(r._));
}

/** Lift the foreign keys a partitioned table's partitions declare onto it,
 * marked with how many partitions carry each (backlog B115). A reference is
 * one fact about a column, whichever partition enforces it: Pagila's
 * `payment` declares its three on 6 of its 55 partitions (the ones loaded
 * when the dump was made). Not lifted: columns the parent's own foreign key
 * covers, and columns the partitions point at more than one target. */
function liftPartitionKeys(
  row: Omit<IntrospectedTable, 'reads'> & {
    partitionForeignKeys: (IntrospectedForeignKey & { declaring: number })[];
    reads: IntrospectedTable['reads'] | null;
  },
): IntrospectedTable {
  const { partitionForeignKeys, reads, ...raw } = row;
  const rest = {
    ...raw,
    foreignKeys: mergeDuplicates(raw.foreignKeys.map(fkActions)),
  };
  // Null on everything but a plain view.
  const table: IntrospectedTable = reads === null ? rest : { ...rest, reads };
  const local = (fk: IntrospectedForeignKey) =>
    JSON.stringify(Object.keys(fk.columns));
  const own = new Set(table.foreignKeys.map(local));
  // Grouped by action too, so two constraints over the same columns that
  // differ only in action merge here, as the table's own do.
  const declared = mergeDuplicates(partitionForeignKeys.map((fk) => ({
    ...fkActions(fk),
    declaring: fk.declaring,
  })));
  const targets = new Map<string, number>();
  for (const fk of declared) {
    targets.set(local(fk), (targets.get(local(fk)) ?? 0) + 1);
  }
  for (const { declaring, ...fk } of declared) {
    if (own.has(local(fk)) || targets.get(local(fk))! > 1) continue;
    table.foreignKeys.push({
      ...fk,
      lifted: { declaring, partitions: table.partitions.length },
    });
  }
  return table;
}

/** Every schema, and whether it is one of Postgres's own — the prefix and
 * the name the three queries here skip. `pull --schema` is checked against
 * it: a schema the database does not have is a typo, not an empty result
 * (backlog B72). */
export async function introspectSchemas(
  sql: Sql,
): Promise<{ name: string; system: boolean }[]> {
  const rows = await sql<{ name: string; system: boolean }[]>`
    SELECT n.nspname AS name,
           left(n.nspname, 3) = 'pg_' OR n.nspname = 'information_schema'
             AS system
    FROM pg_namespace n
    ORDER BY n.nspname
  `;
  return rows.map((row) => ({ ...row }));
}

/** Legacy inheritance children (`CREATE TABLE … INHERITS (…)`), which
 * `introspectTables` skips along with partition children — the same
 * `pg_inherits` filter covers both. A partition surfaces through its
 * parent's `partitions` list and its parent's model; an inheritance child
 * has neither, so `pull` says so rather than dropping it in silence
 * (backlog B55). */
export async function introspectInherited(
  sql: Sql,
): Promise<{ schema: string; name: string; parent: string }[]> {
  const rows = await sql<{ schema: string; name: string; parent: string }[]>`
    SELECT n.nspname AS schema, c.relname AS name, p.relname AS parent
    FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_inherits inh ON inh.inhrelid = c.oid
      JOIN pg_class p ON p.oid = inh.inhparent
    WHERE NOT c.relispartition
      AND c.relkind IN ('r', 'p')
      AND left(n.nspname, 3) <> 'pg_'
      AND n.nspname <> 'information_schema'
      AND NOT EXISTS (
        SELECT 1 FROM pg_depend dep
        WHERE dep.classid = 'pg_class'::regclass
          AND dep.objid = c.oid
          AND dep.deptype = 'e'
      )
    ORDER BY n.nspname, c.relname
  `;
  return rows.map((row) => ({ ...row }));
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
             'description', pg_catalog.obj_description(t.oid, 'pg_type'),
             'values', CASE
                         WHEN t.typtype = 'e'
                           THEN (SELECT array_to_json(
                                          array_agg(e.enumlabel ORDER BY e.enumsortorder)
                                        )
                                 FROM pg_enum e
                                 WHERE e.enumtypid = t.oid)
                         ELSE NULL
                       END,
             'base_type', CASE
                            WHEN t.typtype = 'd'
                              THEN pg_catalog.format_type(t.typbasetype, t.typtypmod)
                            ELSE NULL
                          END
           ) AS _
    FROM pg_type t
      JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE t.typtype IN ('e', 'd')
      AND left(n.nspname, 3) <> 'pg_'
      AND n.nspname <> 'information_schema'
      AND NOT EXISTS (
        SELECT 1 FROM pg_depend dep
        WHERE dep.classid = 'pg_type'::regclass
          AND dep.objid = t.oid
          AND dep.deptype = 'e'
      )
  `;
  return rows.map((r) => r._ as IntrospectedType);
}

/** One column's search-path-independent spellings (`introspectCasts`). */
export interface ColumnCast {
  cast: string;
  eqSchema?: string;
}

/** Every user column's type as `format_type()` spells it with only
 * `pg_catalog` on the path — schema-qualified whenever the type lives
 * anywhere else — keyed `schema.table.column` (backlog B142). `type` above
 * is spelled under the session's path, where a `public` type is bare: the
 * compiler cast through that spelling, so a runtime role whose path lacked
 * `public`, or reached a same-named type first, resolved another type or
 * none. The bare spelling stays the column's `pgType` (it keys `scalars`
 * codecs and `Opaque<'…'>` tags); this one is what the compiler casts to.
 * Read in its own transaction, the path set locally. */
export async function introspectCasts(
  sql: Sql,
): Promise<Map<string, ColumnCast>> {
  const rows = await sql.begin(async (tx) => {
    await tx`SELECT pg_catalog.set_config('search_path', 'pg_catalog', true)`;
    return await tx<
      {
        schema: string;
        table: string;
        column: string;
        cast: string;
        eq: string | null;
      }[]
    >`
      SELECT n.nspname AS "schema",
             c.relname AS "table",
             a.attname AS "column",
             pg_catalog.format_type(a.atttypid, a.atttypmod) AS "cast",
             (SELECT opn.nspname
                FROM pg_catalog.pg_operator o
                  JOIN pg_catalog.pg_namespace opn ON opn.oid = o.oprnamespace
               WHERE o.oprname = '='
                 AND o.oprleft = a.atttypid
                 AND o.oprright = a.atttypid
                 AND opn.nspname <> 'pg_catalog'
               LIMIT 1) AS "eq"
      FROM pg_catalog.pg_attribute a
        JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
        LEFT JOIN pg_catalog.pg_type e
          ON e.oid = t.typelem AND t.typcategory = 'A'
      WHERE a.attnum > 0
        AND NOT a.attisdropped
        AND c.relkind IN ('r', 'p', 'v', 'm')
        AND left(n.nspname, 3) <> 'pg_'
        AND n.nspname <> 'information_schema'
        AND COALESCE(e.typnamespace, t.typnamespace) <> 'pg_catalog'::regnamespace
    `;
  });
  const casts = new Map<string, ColumnCast>();
  for (const row of rows) {
    casts.set(`${row.schema}.${row.table}.${row.column}`, {
      cast: row.cast,
      ...(row.eq === null ? {} : { eqSchema: row.eq }),
    });
  }
  return casts;
}

/** The schema each extension cosmo emits calls for is installed in —
 * PostGIS (`ST_*`, `geography`) and pgvector (the distance operators) —
 * so the compiler can qualify them (backlog B142). */
export async function introspectExtensions(
  sql: Sql,
): Promise<Record<string, string>> {
  const rows = await sql<{ name: string; schema: string }[]>`
    SELECT e.extname AS "name", n.nspname AS "schema"
    FROM pg_catalog.pg_extension e
      JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
    WHERE e.extname IN ('postgis', 'vector')
    ORDER BY e.extname
  `;
  return Object.fromEntries(rows.map((row) => [row.name, row.schema]));
}
