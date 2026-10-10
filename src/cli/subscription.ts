// `cosmo subscription-setup` (specs/cli.md, specs/relay.md "Step 1"):
// reconcile the publication with the tables the models cover and apply
// requested replica-identity changes. An explicit operator action — the
// runtime only verifies, lazily, at first `subscribe()`.
import { createHash } from 'node:crypto';
import postgres from 'postgres';
import type { Fragment, ReservedSql, Sql } from 'postgres';
import { ident, quoteIdent } from '../client/names.ts';
import { MARKS_TABLE } from '../client/wire.ts';
import type { CosmoMetadata } from '../types/metadata.ts';
import { CliError } from './config.ts';
import { installPartitionMarks } from './marks.ts';
import { loadMetadata } from './metadata.ts';
import {
  CHECK_CONNECTION,
  guardSignals,
  Interrupted,
  interruption,
  type Interrupts,
  sessionLock,
  unguarded,
} from './session.ts';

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
  /** The artifact itself, in place of `metadataPath` — the programmatic
   * API's input (`cosmo/migrate`, B190). */
  metadata?: CosmoMetadata;
  /** SIGINT / SIGTERM cancel the statement in flight (B179): the CLI's
   * behaviour. The programmatic API leaves its host's signals alone. */
  signals?: boolean;
  /** `migrate`'s reconcile (B221): add what the models need, never drop.
   * It runs against the artifact from before the migration, so a table the
   * migration renamed reads as one no model covers — and Postgres had kept
   * it published, the rename following the oid. Dropping is this command's
   * job, run against a current artifact. */
  addOnly?: boolean;
  /** The project this artifact belongs to (`cosmo.json#project`, B263): the
   * publication records which tables each project wants, and a reconcile
   * keeps a table another project wants. Unset is the anonymous project. */
  project?: string;
  /** Drop every table no model of this artifact covers, whichever project
   * wants it — the reconcile before B263. */
  prune?: boolean;
}

/** One reserved connection holds the publication's advisory lock for the
 * whole reconcile (B180): a second run — another replica's boot step,
 * `migrate`'s hand-off — waits, then finds the publication up to date. The
 * tenant-key index builds run on it too, outside any transaction. */
export async function subscriptionSetup(
  options: SubscriptionSetupOptions,
): Promise<void> {
  // The server's own NOTICE / WARNING lines are part of the report — a
  // truncated identifier, a publication that cannot publish yet — and the
  // driver's default dumps them as raw objects (B153, B168).
  const pool = postgres(options.url, {
    prepare: false,
    onnotice: (notice) =>
      options.log(
        `cosmo subscription-setup: server ${notice.severity}: ${notice.message}`,
      ),
  });
  // A CLI command, whether run on its own or as `migrate`'s hand-off:
  // SIGINT / SIGTERM cancel the statement in flight (B179).
  const guard = options.signals === true
    ? guardSignals('subscription-setup', options.log, pool)
    : unguarded;
  let sql: ReservedSql | undefined;
  try {
    if (options.dropSlot !== undefined) {
      await dropSlot(pool, options.dropSlot, options.log);
      return;
    }
    sql = await pool.reserve();
    await guard.run(sql.unsafe(CHECK_CONNECTION));
    const [{ wal_level }] = await sql<{ wal_level: string }[]>`SHOW wal_level`;
    refuseWalLevel(wal_level);
    await sessionLock(
      sql,
      guard,
      `publication:${options.publication}`,
      (pids) =>
        options.log(
          `cosmo subscription-setup: waiting for another run on publication "${options.publication}" (pid ${pids})`,
        ),
    );
    await reconcilePublication(sql, guard, options);
    for (const table of options.replicaIdentityFull) {
      const blocked = await fullBlocker(sql, table);
      if (blocked !== undefined) {
        options.log(`cosmo subscription-setup: ${table}: skipped — ${blocked}`);
        continue;
      }
      await guard.run(sql`ALTER TABLE ${sql(table)} REPLICA IDENTITY FULL`);
      options.log(
        `cosmo subscription-setup: ${table} → REPLICA IDENTITY FULL`,
      );
    }
    if (options.tenantKey !== undefined) {
      await provisionTenantKey(sql, guard, options.tenantKey, options.log);
    }
  } catch (error) {
    throw interruption(
      guard,
      error,
      (signal) =>
        `cosmo subscription-setup: ${signal} — stopped; every change logged above stays applied, and a re-run finishes the rest`,
    );
  } finally {
    // The pool's end waits for a reserved connection until it is released.
    sql?.release();
    try {
      await pool.end();
    } finally {
      guard.dispose();
    }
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
  guard: Interrupts,
  publication: string,
  log: (line: string) => void,
): Promise<number> {
  const [row] = await publicationRow(sql, publication);
  if (row.generated !== 'n') return 0;
  await guard.run(
    sql`ALTER PUBLICATION ${
      ident(sql, publication)
    } SET (publish_generated_columns = stored)`,
  );
  log(
    `cosmo subscription-setup: publication "${publication}" → publish_generated_columns = stored`,
  );
  return 1;
}

/** Live queries decode the write-ahead log, which needs
 * `wal_level = logical`. A publication can be created without it — psql
 * only warns — so `subscription-setup` used to report success on a server
 * no live query could ever stream from (B153). */
export function refuseWalLevel(level: string): void {
  const problem = walLevelProblem(level);
  if (problem === undefined) return;
  throw new CliError(
    `cosmo subscription-setup: ${problem}, then run subscription-setup again`,
  );
}

/** What is wrong with the server's `wal_level` for live queries, if
 * anything: the refusal above and `--check`'s gap say the same thing. */
export function walLevelProblem(level: string): string | undefined {
  if (level === 'logical') return undefined;
  return `the server runs with wal_level = ${level}, and live queries need wal_level = logical — set it (ALTER SYSTEM SET wal_level = logical; on Amazon RDS / Aurora the parameter group's rds.logical_replication = 1; on Cloud SQL the cloudsql.logical_decoding flag) and restart the server`;
}

// ---------------------- --check ----------------------

export interface SubscriptionCheckOptions {
  url: string;
  publication: string;
  metadataPath?: string;
  /** The tenant column and where it came from (`--tenant-key`, or the
   * config key), when one is set: its identity is checked too (B437). */
  tenantKey?: { column: string; key: string };
  log: (line: string) => void;
}

/** `--check` (B434): is this database ready for the models' live queries?
 * Read-only — no lock, nothing created or altered — so a deploy step or an
 * agent can ask before the first subscription instead of writing catalog
 * queries by hand. It asks what a live query needs and
 * `subscription-setup` provides: `wal_level = logical`, the publication,
 * every table the models read in it (a partitioned one through its root),
 * and a replica identity on each, without which Postgres refuses UPDATE
 * and DELETE on a published table; with a tenant key, each table that
 * `subscription-setup` would still give an identity holding it (B437) —
 * the gap `migrate`'s hand-off names. One line per gap; returns how many. */
export async function subscriptionCheck(
  options: SubscriptionCheckOptions,
): Promise<number> {
  const { publication, log } = options;
  if (options.metadataPath === undefined) {
    throw new CliError(
      'cosmo subscription-setup --check: no metadata artifact configured — the check reads which tables the models declare; run `cosmo generate` (set metadata in cosmo.json or pass --metadata)',
    );
  }
  const metadata = await loadMetadata(
    options.metadataPath,
    'subscription-setup',
  );
  const wanted = new Map<string, TableRef & { partitioned: boolean }>();
  const add = (ref: TableRef, partitioned: boolean) =>
    wanted.set(refKey(ref), {
      schema: ref.schema,
      table: ref.table,
      partitioned,
    });
  for (const meta of Object.values(metadata.models)) {
    // A view's live queries ride its base tables (B257).
    if (meta.kind === 'view') {
      for (const ref of meta.reads ?? []) add(ref, false);
      continue;
    }
    if (meta.kind !== 'table' && meta.kind !== 'partitionedTable') continue;
    add(meta, meta.kind === 'partitionedTable');
    if (meta.i18n !== undefined) add(meta.i18n, false);
  }
  let gaps = 0;
  const say = (line: string) =>
    log(`cosmo subscription-setup --check: ${line}`);
  const gap = (line: string) => {
    gaps++;
    say(line);
  };
  const sql = postgres(options.url, { prepare: false, max: 1 });
  try {
    await sql.unsafe(CHECK_CONNECTION);
    const [{ wal_level }] = await sql<{ wal_level: string }[]>`SHOW wal_level`;
    // A list, not a branch: the suite's server always decodes, and the
    // message is walLevelProblem's, pinned on its own.
    [walLevelProblem(wal_level)].filter((line) => line !== undefined)
      .forEach((line) => gap(line!));
    const [pub] = await publicationRow(sql, publication);
    if (pub === undefined) gap(`publication "${publication}" does not exist`);
    const refs = [...wanted.values()];
    const rows = await sql<
      (TableRef & {
        present: boolean;
        published: boolean;
        identified: boolean;
      })[]
    >`
      SELECT k.s AS schema, k.t AS table, c.oid IS NOT NULL AS present,
        -- CASE, not OR: with no publication the name is NULL, which
        -- pg_get_publication_tables refuses (16+), and OR may evaluate both.
        CASE WHEN p.oid IS NULL OR c.oid IS NULL THEN false
             ELSE p.puballtables OR EXISTS (
               SELECT FROM pg_get_publication_tables(p.pubname::text) g
               WHERE g.relid = c.oid
                  OR g.relid IN (
                    SELECT relid FROM pg_partition_ancestors(c.oid))
             ) END AS published,
        coalesce(c.relreplident IN ('f', 'i') OR (c.relreplident = 'd' AND
          EXISTS (SELECT FROM pg_index i
                  WHERE i.indrelid = c.oid AND i.indisprimary)), false)
          AS identified
      FROM unnest(${refs.map((ref) => ref.schema)}::text[],
                  ${refs.map((ref) => ref.table)}::text[]) AS k(s, t)
        LEFT JOIN pg_class c ON c.oid = to_regclass(format('%I.%I', k.s, k.t))
        LEFT JOIN pg_publication p ON p.pubname = ${publication}
      ORDER BY 1, 2
    `;
    for (const row of rows) {
      const name = qualified(row);
      if (!row.present) {
        gap(`${name}: not in the database — run \`cosmo migrate\``);
        continue;
      }
      if (pub !== undefined && !row.published) {
        gap(`${name}: not in publication "${publication}"`);
      }
      if (!row.identified) {
        gap(
          `${name}: no replica identity (no primary key) — Postgres refuses UPDATE and DELETE on a published table without one; give it a primary key, or pass --replica-identity-full ${name}`,
        );
      }
    }
    if (options.tenantKey !== undefined) {
      const { column, key } = options.tenantKey;
      // The flag is not in the config, so the bare command would skip it.
      const run = key === '--tenant-key'
        ? `\`cosmo subscription-setup --tenant-key ${column}\``
        : '`cosmo subscription-setup`';
      (await tenantTables(sql, column))
        .filter((t) => tenantKeySkip(t, column) === undefined)
        .forEach((t) =>
          gap(
            `${
              qualified(t)
            }: its replica identity does not hold ${column} (${key}) — an update's old row would not name its tenant to a tenant-scoped live query; ${run} provisions it`,
          )
        );
    }
    if (
      pub !== undefined && !pub.allTables && !pub.viaRoot &&
      refs.some((ref) => ref.partitioned)
    ) {
      gap(
        `publication "${publication}" does not publish via the partition root — a partitioned model's changes would arrive under its partitions' names`,
      );
    }
  } finally {
    await sql.end();
  }
  say(
    gaps === 0
      ? `ready — publication "${publication}" covers the ${wanted.size} table${
        wanted.size === 1 ? '' : 's'
      } the models read`
      : `${gaps} gap${
        gaps === 1 ? '' : 's'
      } — run \`cosmo subscription-setup\` (docs/live-queries/prerequisites.md)`,
  );
  return gaps;
}

/** Create or reconcile the publication (specs/relay.md "Step 1"): a table
 * list over the models' tables, `publish_via_partition_root` on so leaf
 * changes arrive under the parent's name, stored generated columns
 * published where the server has the option; an existing `FOR ALL TABLES`
 * publication keeps its membership unless `--narrow` recreates it. Every
 * change is logged, nothing is silent. */
async function reconcilePublication(
  sql: Sql,
  guard: Interrupts,
  options: SubscriptionSetupOptions,
): Promise<void> {
  const { publication, log } = options;
  const existing = await publicationRow(sql, publication);
  if (options.allTables === true) {
    if (existing.length === 0) {
      // Covers truncate by default (specs/cli.md).
      await guard.run(
        sql`CREATE PUBLICATION ${ident(sql, publication)} FOR ALL TABLES`,
      );
      log(
        `cosmo subscription-setup: created publication "${publication}" (FOR ALL TABLES)`,
      );
    } else {
      log(
        `cosmo subscription-setup: publication "${publication}" exists — --all-tables applies only when creating`,
      );
    }
    await publishGenerated(sql, guard, publication, log);
    return;
  }
  if (existing.length > 0 && existing[0].allTables) {
    if (options.narrow !== true) {
      log(
        `cosmo subscription-setup: publication "${publication}" exists (FOR ALL TABLES; pass --narrow to publish only the model tables)`,
      );
      await publishGenerated(sql, guard, publication, log);
      return;
    }
    // Postgres cannot alter between the two forms; every consumer of the
    // publication reconnects once (a durable slot resumes).
    await guard.run(sql`DROP PUBLICATION ${ident(sql, publication)}`);
    log(
      `cosmo subscription-setup: dropped publication "${publication}" (FOR ALL TABLES) to recreate it as a table list`,
    );
  }
  const wanted = await modelTables(sql, guard, options);
  // What the line counts: the models' tables, not the marks beside them.
  const counted = wanted.filter((ref) => ref.table !== MARKS_TABLE).length;
  const project = options.project ?? '';
  if (existing.length === 0 || existing[0].allTables) {
    await guard.run(
      sql`CREATE PUBLICATION ${ident(sql, publication)} FOR TABLE ${
        tableList(sql, wanted)
      } WITH (publish_via_partition_root = true)`,
    );
    log(
      `cosmo subscription-setup: created publication "${publication}" for ${counted} model table${
        counted === 1 ? '' : 's'
      }`,
    );
    await publishGenerated(sql, guard, publication, log);
    await writeMembers(sql, guard, publication, {}, {
      [project]: wanted.map(refKey),
    });
    return;
  }
  const { members, record } = await readMembers(sql, publication, log);
  /** Who else wants a table: the first other project that recorded it. */
  const wantedElsewhere = (ref: TableRef): string | undefined =>
    Object.entries(members).find(([other, tables]) =>
      other !== project && tables.includes(refKey(ref))
    )?.[0];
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
  const have = new Set(published.map(refKey));
  const want = new Set(wanted.map(refKey));
  let changes = 0;
  for (const table of wanted) {
    if (have.has(refKey(table))) continue;
    await guard.run(
      sql`ALTER PUBLICATION ${ident(sql, publication)} ADD TABLE ${
        member(sql, table)
      }`,
    );
    log(`cosmo subscription-setup: ${qualified(table)} → added`);
    changes++;
  }
  for (const table of options.addOnly === true ? [] : published) {
    if (want.has(refKey(table))) continue;
    const other = options.prune === true ? undefined : wantedElsewhere(table);
    if (other !== undefined) {
      log(
        `cosmo subscription-setup: ${qualified(table)} → kept (${
          other === '' ? 'a project with no name' : `project "${other}"`
        } wants it; --prune drops it anyway)`,
      );
      continue;
    }
    await guard.run(
      sql`ALTER PUBLICATION ${ident(sql, publication)} DROP TABLE ${
        tableName(sql, table)
      }`,
    );
    log(
      `cosmo subscription-setup: ${
        qualified(table)
      } → dropped (no model covers it)${
        project === ''
          ? ' — if another app on this database needs it, give each cosmo app a `project` in cosmo.json, or give the other consumer a publication of its own (`--add-only` keeps tables you added)'
          : ''
      }`,
    );
    changes++;
  }
  // This project's record: exactly what it wants, or — adding only, against
  // an artifact from before a migration — at least what it wanted before.
  // (One `??`, then a plain ternary: the coverage merge across test isolates
  // drops an arm of a `??` nested in a ternary.)
  const previous = members[project] ?? [];
  const recorded = new Set(options.addOnly === true ? previous : []);
  for (const ref of wanted) recorded.add(refKey(ref));
  const mine = [...recorded].sort();
  if (JSON.stringify(mine) !== JSON.stringify(previous)) {
    await writeMembers(sql, guard, publication, record, {
      ...members,
      [project]: mine,
    });
    // A rewrite is a change: "up to date" printed over one (B415).
    log(
      `cosmo subscription-setup: publication "${publication}" → recorded the tables ${
        project === '' ? 'this project' : `project "${project}"`
      } wants`,
    );
    changes++;
  }
  if (!existing[0].viaRoot) {
    await guard.run(
      sql`ALTER PUBLICATION ${
        ident(sql, publication)
      } SET (publish_via_partition_root = true)`,
    );
    log(
      `cosmo subscription-setup: publication "${publication}" → publish_via_partition_root`,
    );
    changes++;
  }
  changes += await publishGenerated(sql, guard, publication, log);
  if (changes === 0) {
    log(
      `cosmo subscription-setup: publication "${publication}" is up to date (${counted} model table${
        counted === 1 ? '' : 's'
      })`,
    );
  }
}

interface TableRef {
  schema: string;
  table: string;
}

/** Which tables each project wants (B263), as `refKey`s, keyed by
 * `cosmo.json#project` — `''` for a project with no name. */
type Members = Record<string, string[]>;

/** The publication's comment holds the record: no table of cosmo's own in
 * the database, nothing for `pull` to skip, and it goes wherever the
 * publication goes (a dump, a restore). */
const MEMBERS_KEY = 'cosmo.members';

/** The record as read: the members, and the whole object they sit in. A
 * key beside `cosmo.members` is a fact a newer cosmo records there, and a
 * rewrite keeps it — erasing it would undo the newer app's record on every
 * deploy of the older one, which is the mixed-minor case the record exists
 * for (B415, docs/compatibility.md "Between processes"). */
interface MembersRecord {
  members: Members;
  record: Record<string, unknown>;
}

async function readMembers(
  sql: Sql,
  publication: string,
  log: (line: string) => void,
): Promise<MembersRecord> {
  const [{ comment }] = await sql<{ comment: string | null }[]>`
    SELECT obj_description(oid, 'pg_publication') AS comment
    FROM pg_publication WHERE pubname = ${publication}
  `;
  if (comment === null) return { members: {}, record: {} };
  try {
    const record: unknown = JSON.parse(comment);
    const members = (record as Record<string, unknown> | null)?.[MEMBERS_KEY];
    if (typeof members === 'object' && members !== null) {
      return {
        members: members as Members,
        record: record as Record<string, unknown>,
      };
    }
  } catch {
    // Not cosmo's: said below, and replaced by the record.
  }
  log(
    `cosmo subscription-setup: publication "${publication}" has a comment cosmo did not write — it is replaced by the record of which project wants which table`,
  );
  return { members: {}, record: {} };
}

async function writeMembers(
  sql: Sql,
  guard: Interrupts,
  publication: string,
  record: Record<string, unknown>,
  members: Members,
): Promise<void> {
  // A utility statement takes no parameters: the server quotes both.
  const [{ statement }] = await sql<{ statement: string }[]>`
    SELECT format('COMMENT ON PUBLICATION %I IS %L', ${publication}::text,
      ${
    JSON.stringify({ ...record, [MEMBERS_KEY]: members })
  }::text) AS statement
  `;
  await guard.run(sql.unsafe(statement));
}

function qualified(ref: TableRef): string {
  return `${ref.schema}.${ref.table}`;
}

/** A set key for a table: `qualified` is ambiguous once a name holds a dot
 * (`"a.b".c` and `a."b.c"`), and a key must not be. */
function refKey(ref: TableRef): string {
  return JSON.stringify([ref.schema, ref.table]);
}

/** `schema.table`, each part quoted whole (B157): the driver's `sql(name)`
 * splits a name on `.`, so a table called `v1.2` was addressed as the
 * three-part `"public"."v1"."2"` and failed the whole publication. */
function tableName(sql: Sql, ref: TableRef): Fragment {
  return sql`${ident(sql, ref.schema)}.${ident(sql, ref.table)}`;
}

/** A model table as a publication member: `ONLY` (B250), so an
 * inheritance child cosmo does not model is not published with its parent —
 * one without a primary key has no replica identity, and Postgres then
 * refuses every UPDATE and DELETE on it. A partitioned table's partitions
 * are covered either way. */
function member(sql: Sql, ref: TableRef): Fragment {
  return sql`only ${tableName(sql, ref)}`;
}

function tableList(sql: Sql, refs: TableRef[]): Fragment {
  return refs.map((ref) => member(sql, ref))
    .reduce((list, next) => sql`${list}, ${next}`);
}

/** The tables the models cover, from the metadata artifact: models of kind
 * table / partitionedTable plus every i18n shadow table (views cannot be
 * published). A table the database does not have yet (metadata ahead of
 * the schema) is reported and skipped. */
async function modelTables(
  sql: Sql,
  guard: Interrupts,
  options: SubscriptionSetupOptions,
): Promise<TableRef[]> {
  if (options.metadata === undefined && options.metadataPath === undefined) {
    throw new CliError(
      'cosmo subscription-setup: no metadata artifact configured — the publication covers the tables the models declare; run `cosmo generate` (set metadata in cosmo.json or pass --metadata), or pass --all-tables',
    );
  }
  const metadata = options.metadata ??
    await loadMetadata(options.metadataPath!, 'subscription-setup');
  const seen = new Set<string>();
  const wanted: TableRef[] = [];
  const add = (ref: TableRef) => {
    if (seen.has(refKey(ref))) return;
    seen.add(refKey(ref));
    wanted.push(ref);
  };
  const viewReads: TableRef[] = [];
  for (const meta of Object.values(metadata.models)) {
    // A plain view's base tables carry its live queries (B257).
    if (meta.kind === 'view') viewReads.push(...meta.reads ?? []);
    if (meta.kind !== 'table' && meta.kind !== 'partitionedTable') continue;
    add({ schema: meta.schema, table: meta.table });
    if (meta.i18n !== undefined) {
      add({ schema: meta.i18n.schema, table: meta.i18n.table });
    }
  }
  // One no model covers is published only with a replica identity: without
  // one, Postgres would refuse every UPDATE and DELETE on it (B250).
  const extra = viewReads.filter((ref) => !seen.has(refKey(ref)));
  const identified = extra.length === 0 ? [] : await sql<TableRef[]>`
    SELECT n.nspname AS schema, c.relname AS table
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname || '.' || c.relname = ANY(${extra.map(qualified)})
      AND (c.relreplident IN ('f', 'i') OR (c.relreplident = 'd' AND EXISTS (
        SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND i.indisprimary
      )))
  `;
  const publishable = new Set(identified.map(refKey));
  for (const ref of extra) {
    if (publishable.has(refKey(ref))) {
      add(ref);
      continue;
    }
    if (seen.has(refKey(ref))) continue;
    seen.add(refKey(ref));
    options.log(
      `cosmo subscription-setup: ${
        qualified(ref)
      }: a view reads it, but it has no replica identity (no primary key) — not published, so a live query on the view does not see writes to it; give it a primary key or REPLICA IDENTITY FULL`,
    );
  }
  if (wanted.length === 0) {
    throw new CliError(
      `cosmo subscription-setup: ${
        options.metadataPath ?? 'the metadata artifact'
      } declares no table-backed model — nothing to publish (pass --all-tables for a FOR ALL TABLES publication)`,
    );
  }
  // Partition retention reaches live queries as marks-table rows (B247).
  for (
    const ref of await installPartitionMarks(sql, guard, metadata, options.log)
  ) {
    add(ref);
  }
  wanted.sort((a, b) => qualified(a).localeCompare(qualified(b)));
  const present = await sql<TableRef[]>`
    SELECT n.nspname AS schema, c.relname AS table
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p')
      AND n.nspname || '.' || c.relname = ANY(${wanted.map(qualified)})
  `;
  const exists = new Set(present.map(refKey));
  const found = wanted.filter((ref) => {
    if (exists.has(refKey(ref))) return true;
    options.log(
      options.addOnly === true
        ? `cosmo subscription-setup: ${
          qualified(ref)
        }: skipped — not in the database (renamed or dropped?); run \`cosmo subscription-setup\` after \`cosmo generate\``
        : `cosmo subscription-setup: ${
          qualified(ref)
        }: skipped — not in the database (metadata ahead of the schema?)`,
    );
    return false;
  });
  if (found.length === 0) {
    throw new CliError(
      `cosmo subscription-setup: none of the model tables is in the database — run \`cosmo migrate\` first, or check the connection URL`,
    );
  }
  // Table inheritance (not declarative partitions): the children are not
  // models and are not published (`member`), so say what that leaves out.
  const children = await sql<(TableRef & { parent: string })[]>`
    SELECT pn.nspname || '.' || p.relname AS parent,
           n.nspname AS schema, c.relname AS table
    FROM pg_inherits i
      JOIN pg_class c ON c.oid = i.inhrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_class p ON p.oid = i.inhparent
      JOIN pg_namespace pn ON pn.oid = p.relnamespace
    WHERE NOT c.relispartition
      AND pn.nspname || '.' || p.relname = ANY(${found.map(qualified)})
    ORDER BY 1, 2, 3
  `;
  for (const child of children) {
    options.log(
      `cosmo subscription-setup: ${child.parent}: inheritance child ${
        qualified(child)
      } is not published (cosmo models declarative partitions, not table inheritance) — a live query on the parent does not see writes to it`,
    );
  }
  return found;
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
  /** The table's index names. */
  indexes: string[];
  /** The table's INVALID index names (a concurrent build that died). */
  invalid: string[];
  /** Every valid, immediate, non-partial unique index on plain NOT NULL
   * columns other than the primary key, by name, with its key columns
   * (INCLUDE columns are not part of the identity): the ones `USING INDEX`
   * accepts. */
  uniques: { name: string; columns: string[] }[];
  /** Those of `uniques` whose columns are exactly the key plus the tenant
   * column, in any order, by name, not counting `tenantIndexName(table)`:
   * an identity index the schema already has (B316). */
  covering: string[];
  /** `tenantIndexName(table)` already exists on this table, valid. */
  hasIndex: boolean;
  /** `tenantIndexName(table)` exists but is INVALID: an earlier run's build
   * failed or was killed. It is dropped and rebuilt (B184). */
  staleIndex: boolean;
}

/** `<table>_cosmo_ri`, kept within Postgres's 63-byte identifier limit
 * (B168): past it Postgres truncates, and a 63-byte table name truncated
 * back to the table's own name — `relation already exists`. A long name
 * keeps a prefix and gains a short hash of the whole table name, so two
 * long tables sharing a prefix still get distinct indexes. */
export function tenantIndexName(table: string): string {
  const name = `${table}_cosmo_ri`;
  if (utf8Length(name) <= 63) return name;
  const suffix = `_${
    createHash('sha256').update(table).digest('hex').slice(0, 8)
  }_cosmo_ri`;
  let prefix = '';
  for (const char of table) {
    if (utf8Length(prefix + char) + suffix.length > 63) break;
    prefix += char;
  }
  return prefix + suffix;
}

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** An identifier as SQL text, for the hints the log prints. */
function quoted(...parts: string[]): string {
  return parts.map(quoteIdent).join('.');
}

/** Every user table carrying `column`, with what the provisioning decision
 * needs — one catalog query, deterministic order. */
async function tenantTables(
  sql: Sql,
  column: string,
): Promise<TenantTable[]> {
  const tables = await sql<
    Omit<TenantTable, 'hasIndex' | 'staleIndex' | 'covering'>[]
  >`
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
           COALESCE((
             SELECT json_agg(ic.relname)
             FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
             WHERE i.indrelid = c.oid
           ), '[]'::json) AS indexes,
           COALESCE((
             SELECT json_agg(ic.relname)
             FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
             WHERE i.indrelid = c.oid AND NOT i.indisvalid
           ), '[]'::json) AS invalid,
           COALESCE((
             SELECT json_agg(json_build_object(
                      'name', ic.relname,
                      'columns', (
                        SELECT json_agg(ua.attname ORDER BY k.ord)
                        FROM unnest(i.indkey) WITH ORDINALITY k(attnum, ord)
                          JOIN pg_attribute ua
                            ON ua.attrelid = c.oid AND ua.attnum = k.attnum
                        WHERE k.ord <= i.indnkeyatts
                      )
                    ) ORDER BY ic.relname)
             FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
             WHERE i.indrelid = c.oid
               AND i.indisunique AND NOT i.indisprimary
               AND i.indisvalid AND i.indimmediate
               AND i.indpred IS NULL AND i.indexprs IS NULL
               AND NOT EXISTS (
                 SELECT FROM unnest(i.indkey) WITH ORDINALITY k(attnum, ord)
                   JOIN pg_attribute ua
                     ON ua.attrelid = c.oid AND ua.attnum = k.attnum
                 WHERE k.ord <= i.indnkeyatts AND NOT ua.attnotnull
               )
           ), '[]'::json) AS uniques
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
  return tables.map((t) => {
    const name = tenantIndexName(t.table);
    const stale = t.invalid.includes(name);
    const key = [...t.pk, column].sort().join('\0');
    return {
      ...t,
      hasIndex: !stale && t.indexes.includes(name),
      staleIndex: stale,
      covering: t.uniques
        .filter((u) =>
          u.name !== name && [...u.columns].sort().join('\0') === key
        )
        .map((u) => u.name),
    };
  });
}

/** Why `subscription-setup` leaves `t` as it is — the log line — or
 * undefined when it would provision the identity. The USING INDEX rules
 * Postgres enforces (unique, non-partial, immediate, plain columns, all NOT
 * NULL) hold by construction for the index we create and by selection for a
 * covering unique; the one input to check is the tenant column's
 * nullability. */
function tenantKeySkip(t: TenantTable, column: string): string | undefined {
  const name = `${t.schema}.${t.table}`;
  const indexName = tenantIndexName(t.table);
  if (t.ident === 'f') {
    return `cosmo subscription-setup: ${name}: left alone (REPLICA IDENTITY FULL already exposes ${column})`;
  }
  if (t.pk.length === 0) {
    return `cosmo subscription-setup: ${name}: skipped — no primary key (REPLICA IDENTITY USING INDEX needs a unique NOT NULL key)`;
  }
  if (!t.notNull) {
    return `cosmo subscription-setup: ${name}: skipped — ${column} is nullable (ALTER TABLE ${
      quoted(t.schema, t.table)
    } ALTER COLUMN ${quoted(column)} SET NOT NULL first)`;
  }
  if (t.pk.includes(column)) {
    return t.ident === 'd'
      ? `cosmo subscription-setup: ${name}: primary key already contains ${column} — the default identity exposes it`
      : `cosmo subscription-setup: ${name}: skipped — primary key contains ${column} but the identity is ${
        t.ident === 'n' ? 'NOTHING' : `USING INDEX ${t.riIndex}`
      }; ALTER TABLE ${
        quoted(t.schema, t.table)
      } REPLICA IDENTITY DEFAULT restores it`;
  }
  if (t.riIndex !== null && t.covering.includes(t.riIndex)) {
    return `cosmo subscription-setup: ${name}: already provisioned (REPLICA IDENTITY USING INDEX ${t.riIndex})`;
  }
  if (t.hasIndex && t.riIndex === indexName) {
    const line =
      `cosmo subscription-setup: ${name}: already provisioned (REPLICA IDENTITY USING INDEX ${indexName})`;
    // An earlier setup created ours beside a unique on the same columns:
    // a second index on every write. Dropping it is the user's call (B316).
    return t.covering.length === 0
      ? line
      : `${line}; ${
        t.covering[0]
      } covers the same columns, so ${indexName} only costs writes — ALTER TABLE ${
        quoted(t.schema, t.table)
      } REPLICA IDENTITY USING INDEX ${
        quoted(t.covering[0])
      }; DROP INDEX CONCURRENTLY ${quoted(t.schema, indexName)} removes it`;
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

/** Every table is reported — provisioned, already done, skipped with the
 * reason, or failed — never silently. The index is built CONCURRENTLY, so
 * the table's writes go on during the build (B184); a build that fails
 * leaves an INVALID index, which is dropped, and that table is reported
 * failed while the rest continue. Any failure makes the command exit 1 once
 * every table was tried. */
async function provisionTenantKey(
  sql: Sql,
  guard: Interrupts,
  column: string,
  log: (line: string) => void,
): Promise<void> {
  const tables = await tenantTables(sql, column);
  if (tables.length === 0) {
    log(`cosmo subscription-setup: no table carries a column "${column}"`);
    return;
  }
  const failed: string[] = [];
  for (const t of tables) {
    const skip = tenantKeySkip(t, column);
    if (skip !== undefined) {
      log(skip);
      continue;
    }
    const name = `${t.schema}.${t.table}`;
    const ours = tenantIndexName(t.table);
    const index = sql`${ident(sql, t.schema)}.${ident(sql, ours)}`;
    const columns = [...t.pk, column];
    // A unique the schema already has on these columns is the identity, not
    // a second index beside it (B316); one of ours that exists wins, since
    // an earlier run already paid for it.
    const reuse = !t.hasIndex && t.covering.length > 0;
    const indexName = reuse ? t.covering[0] : ours;
    if (t.staleIndex) {
      await guard.run(sql`DROP INDEX CONCURRENTLY ${index}`);
      log(
        `cosmo subscription-setup: ${name}: dropped INVALID index ${ours} (an earlier build failed or was killed)${
          reuse ? '' : ' to rebuild it'
        }`,
      );
    }
    if (!t.hasIndex && !reuse) {
      const error = await guard.run(
        sql`CREATE UNIQUE INDEX CONCURRENTLY ${ident(sql, indexName)} ON ${
          ident(sql, t.schema)
        }.${ident(sql, t.table)} (${
          columns.map((name): Fragment => sql`${ident(sql, name)}`)
            .reduce((list, next) => sql`${list}, ${next}`)
        })`,
      ).then(() => undefined, (error: Error) => error);
      if (guard.signal !== undefined) {
        throw new Interrupted(
          `cosmo subscription-setup: ${guard.signal} — cancelled building ${indexName} on ${name}; the next run drops the INVALID index it left and rebuilds it, and every change logged above stays applied`,
          { cause: error },
        );
      }
      if (error !== undefined) {
        // A concurrent build that fails leaves its index behind, INVALID
        // (unless it failed before creating it); a successful one is valid.
        await guard.run(sql`DROP INDEX CONCURRENTLY IF EXISTS ${index}`);
        log(
          `cosmo subscription-setup: ${name}: failed — building ${indexName}: ${error.message} (any INVALID index it left was dropped)`,
        );
        failed.push(name);
        continue;
      }
    }
    await guard.run(
      sql`ALTER TABLE ${ident(sql, t.schema)}.${
        ident(sql, t.table)
      } REPLICA IDENTITY USING INDEX ${ident(sql, indexName)}`,
    );
    log(
      `cosmo subscription-setup: ${name} → REPLICA IDENTITY USING INDEX ${indexName} (${
        reuse
          ? 'existing unique index'
          : t.hasIndex
          ? 'existing index'
          : `created on (${columns.join(', ')})`
      })`,
    );
  }
  if (failed.length > 0) {
    throw new CliError(
      `cosmo subscription-setup: the tenant-key identity failed on ${
        failed.join(', ')
      } — see above; a re-run retries each`,
    );
  }
}
