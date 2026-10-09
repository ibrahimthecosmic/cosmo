// Schema verification (specs/metadata.md "Schema verification"): compare the
// metadata artifact against the database's own catalog, in one statement, and
// report every way they disagree at once — plus the two server settings the
// readers depend on and the server does not report (settings.ts, B140).
//
// This is the boot-time half of schema drift. The statement-level half is
// `errors.ts#schemaDrift`: a 42703 / 42P01 raised by a statement cosmo
// compiled, which is what an app hits today — on whichever query happens to
// touch the moved column, long after the deploy that moved it. Here the
// question is asked up front, by `createClient({ verifySchema: true })` or by
// `client.$verify()`, and answered for the whole artifact.
//
// The catalog, not `information_schema`. Both were probed against the test
// server: `information_schema.columns` does not report materialized-view
// columns at all (cosmo has a `materializedView` model kind, which would read
// as a missing relation), and it hides every column the connecting role has
// no privilege on (a least-privilege app role saw one of two columns, so
// every other column of its own tables would read as dropped). `pg_attribute`
// answers for every relkind and does not depend on privileges — and `pull`
// read the same catalog through the same `format_type()` to write the
// artifact, so both sides of the comparison come from one source.
import type { Sql } from 'postgres';
import type { SchemaDifference } from '../types/client.ts';
import { SchemaMismatchError } from './errors.ts';
import type { RuntimeModel, RuntimeSchema } from './schema.ts';
import { type OutputSettings, settingsDifferences } from './settings.ts';

/** One column the database actually has, as the catalog statement reports
 * it. */
export interface CatalogColumn {
  schema: string;
  table: string;
  column: string;
  /** `format_type(atttypid, atttypmod)` — the spelling `pull` recorded. */
  type: string;
  /** Under a nondeterministic collation (backlog B106). */
  nondeterministic: boolean;
  /** `not attnotnull` (B215); absent reads as NOT NULL. */
  nullable?: boolean;
  /** On a view or materialized view, whose columns the catalog always calls
   * nullable — the entry's word is the only one there is. */
  view?: boolean;
}

/** One enum's labels as the database has them (B215). */
export interface CatalogEnum {
  schema: string;
  name: string;
  members: string[];
}

/** One column the artifact declares on a relation. Two shapes, and the
 * pairing is the point: a property's column carries the type to compare
 * against the catalog, and the two i18n wiring columns (`lang`, the parent
 * key) carry neither a property that names them nor a type the artifact
 * records — so a type difference always has a property to report. */
type ExpectedColumn =
  | {
    column: string;
    /** What names it in a message: `comment.body`. */
    declared: string;
    prop: string;
    /** The artifact's `pgType`. */
    pgType: string;
    /** The artifact's schema-qualified `cast` (backlog B142), when it has
     * one. */
    cast?: string;
    nondeterministic: boolean;
    /** The artifact's `nullable` (B215). */
    nullable: boolean;
  }
  | {
    column: string;
    /** `article's i18n lang column` — the role, since no property spells
     * it. */
    declared: string;
    prop?: undefined;
    pgType?: undefined;
    cast?: undefined;
    nondeterministic?: undefined;
    nullable?: undefined;
  };

/** One relation the artifact declares, with every column it puts on it. */
export interface Expectation {
  /** `schema.table`. */
  key: string;
  schema: string;
  table: string;
  model: string;
  /** The tail of "the artifact declares …" in a missing-relation message. */
  declared: string;
  columns: ExpectedColumn[];
}

/** Every relation the artifact names, with the columns it declares on each,
 * in artifact order: each model's own table, then its i18n shadow table.
 *
 * A translated column is declared on the parent model and stored on the
 * shadow table (specs/i18n.md), so `shadowProps` — which the schema built
 * once, tsvectors over translated sources included — is what routes each
 * column to the relation it actually sits on. A Custom column sits on
 * neither: `app` resolves in the application and `sql` is an expression, and
 * `generate` writes both with an empty `column` and `pgType`. */
export function expectationsOf(schema: RuntimeSchema): Expectation[] {
  const expectations: Expectation[] = [];
  for (const model of Object.values(schema.models)) {
    const { meta } = model;
    const own: Expectation = {
      key: `${meta.schema}.${meta.table}`,
      schema: meta.schema,
      table: meta.table,
      model: model.key,
      declared: `model ${model.key} on it`,
      columns: [],
    };
    expectations.push(own);
    const shadow = shadowExpectation(model);
    if (shadow !== undefined) expectations.push(shadow);
    for (const [prop, column] of Object.entries(meta.columns)) {
      if (column.custom !== undefined) continue;
      const on = model.shadowProps.has(prop) ? shadow! : own;
      on.columns.push({
        column: column.column,
        prop,
        declared: `${model.key}.${prop}`,
        pgType: column.pgType,
        ...(column.cast === undefined ? {} : { cast: column.cast }),
        nondeterministic: column.nondeterministic === true,
        // A TsVector is never projected, and `generate` writes it NOT NULL
        // whatever the generated column allows: no read meets its NULL.
        nullable: column.nullable || column.decode === 'tsvector',
      });
    }
  }
  return expectations;
}

/** The shadow table's own expectation: the two wiring columns every i18n
 * join spells (`lang`, the parent key), which no property names, plus
 * whatever translated columns the walk above routes onto it. */
function shadowExpectation(model: RuntimeModel): Expectation | undefined {
  const { i18n } = model.meta;
  if (i18n === undefined) return undefined;
  const wiring = (column: string, what: string): ExpectedColumn => ({
    column,
    declared: `${model.key}'s i18n ${what} column`,
  });
  return {
    key: `${i18n.schema}.${i18n.table}`,
    schema: i18n.schema,
    table: i18n.table,
    model: model.key,
    declared: `model ${model.key}'s translations on it`,
    columns: [
      wiring(i18n.langColumn, 'lang'),
      wiring(i18n.parentColumn, 'parent'),
    ],
  };
}

/** `format_type()` qualifies a type name only when the type is not visible
 * on the connecting session's `search_path`, so one session spells a column
 * `public.citext` and another spells the same column `citext`. `pull` and
 * the client need not connect alike, so a qualifier on either side is
 * compared away: the cost is that a type moved between schemas under one
 * name reads as unchanged, which is rarer than the false alarm it prevents
 * — and a boot check that cries wolf is one nobody turns on. */
function sameType(expected: string, actual: string): boolean {
  return expected === actual || unqualify(expected) === unqualify(actual);
}

function unqualify(type: string): string {
  return type.replace(/^(?:"[^"]*"|[^". (]+)\./, '');
}

/** A type whose modifier only bounds what it holds, as `format_type`
 * spells it: the family and its bound. `text` is an unbounded `varchar`;
 * an unconstrained `numeric` or a time without a precision is unbounded
 * too. Undefined for any other type — `char(n)` and `bit(n)` among them,
 * whose width changes padding, so any change to them is one. */
interface Bounded {
  family: string;
  /** varchar / bit varying: the length; time: the precision (6 bare). */
  size?: number;
  /** numeric: precision and scale, both undefined when unconstrained. */
  digits?: [number, number];
}

const VARYING = /^(character varying|bit varying)(?:\((\d+)\))?$/;
const NUMERIC = /^numeric(?:\((\d+)(?:,(\d+))?\))?$/;
const TIMES = /^(timestamp|time)(?:\((\d)\))? (with|without) time zone$/;
const INTERVAL =
  /^interval((?: (?:year|month|day|hour|minute|second)(?: to (?:month|hour|minute|second))?)?)(?:\((\d)\))?$/;

function bounded(type: string): Bounded | undefined {
  if (type === 'text') return { family: 'character varying' };
  let match = VARYING.exec(type);
  if (match !== null) {
    return match[2] === undefined
      ? { family: match[1] }
      : { family: match[1], size: Number(match[2]) };
  }
  match = NUMERIC.exec(type);
  if (match !== null) {
    return match[1] === undefined ? { family: 'numeric' } : {
      family: 'numeric',
      digits: [Number(match[1]), Number(match[2] ?? 0)],
    };
  }
  match = TIMES.exec(type) ?? INTERVAL.exec(type);
  if (match === null) return undefined;
  // TIMES has three groups, INTERVAL two; the precision is the second.
  const family = match.length === 4
    ? `${match[1]} ${match[3]} time zone`
    : `interval${match[1]}`;
  return { family, size: match[2] === undefined ? 6 : Number(match[2]) };
}

/** Whether the database's type only widens the artifact's (B400): the same
 * family, and a bound that holds every value the old one did — a longer or
 * unbounded `varchar` (`text` included), more `numeric` digits on both
 * sides of the point or none at all, more time precision. An old build
 * reads and writes exactly as before across one, so it is no mismatch;
 * under `verifySchema` it held every pod of the previous build shut through
 * a rolling deploy of a routine widening migration. A narrowing is one: the
 * old build's writes start failing. Arrays compare element-wise. */
export function widens(expected: string, actual: string): boolean {
  const dims = /(\[\])*$/;
  const suffix = dims.exec(expected)![0];
  if (dims.exec(actual)![0] !== suffix) return false;
  const was = bounded(expected.slice(0, expected.length - suffix.length));
  const now = bounded(actual.slice(0, actual.length - suffix.length));
  if (was === undefined || now === undefined || was.family !== now.family) {
    return false;
  }
  if (was.family === 'numeric') {
    if (now.digits === undefined) return true;
    if (was.digits === undefined) return false;
    const [p0, s0] = was.digits;
    const [p1, s1] = now.digits;
    return p1 >= p0 && s1 >= s0 && p1 - s1 >= p0 - s0;
  }
  if (now.size === undefined) return true;
  return was.size !== undefined && now.size >= was.size;
}

/** Every difference between what the artifact declares and what the catalog
 * rows report, in artifact order. Pure — the statement is the caller's. */
export function diff(
  expectations: readonly Expectation[],
  rows: readonly CatalogColumn[],
): SchemaDifference[] {
  const found = new Map<string, Map<string, CatalogColumn>>();
  for (const row of rows) {
    const key = `${row.schema}.${row.table}`;
    let columns = found.get(key);
    if (columns === undefined) {
      columns = new Map();
      found.set(key, columns);
    }
    columns.set(row.column, row);
  }
  const differences: SchemaDifference[] = [];
  for (const expected of expectations) {
    const columns = found.get(expected.key);
    if (columns === undefined) {
      // Every column of a relation that is gone is the same one fact.
      differences.push({
        kind: 'relation',
        model: expected.model,
        relation: expected.key,
        message:
          `the database has no relation "${expected.key}" (the artifact declares ${expected.declared})`,
      });
      continue;
    }
    for (const column of expected.columns) {
      const row = columns.get(column.column);
      const at = `${expected.key}.${column.column}`;
      if (row === undefined) {
        differences.push({
          kind: 'column',
          model: expected.model,
          relation: expected.key,
          ...(column.prop === undefined ? {} : { prop: column.prop }),
          column: column.column,
          message:
            `the database has no column "${column.column}" on ${expected.key} (the artifact declares ${column.declared})`,
        });
        continue;
      }
      if (column.pgType === undefined) continue;
      const actual = row.type;
      // Only this direction is drift: a column the artifact calls
      // nondeterministic and the database does not merely never pins, which
      // over-invalidates.
      if (row.nondeterministic && !column.nondeterministic) {
        differences.push({
          kind: 'collation',
          model: expected.model,
          relation: expected.key,
          prop: column.prop,
          column: column.column,
          expected: 'deterministic',
          actual: 'nondeterministic',
          message:
            `${at} has a nondeterministic collation in the database, which the artifact does not record (${column.declared}) — re-run \`cosmo pull\` and \`cosmo generate\``,
        });
      }
      // Only this direction is drift too (B215): the database allowing NULL
      // where the artifact says never, so a build from before a
      // `DROP NOT NULL` reads `null` into a field typed without it. The
      // other direction only refuses writes the types still allow, and
      // says so itself (23502).
      if (row.nullable === true && !column.nullable && row.view !== true) {
        differences.push({
          kind: 'nullability',
          model: expected.model,
          relation: expected.key,
          prop: column.prop,
          column: column.column,
          expected: 'not null',
          actual: 'nullable',
          message:
            `${at} allows NULL in the database, but the artifact says it never is (${column.declared}) — re-run \`cosmo pull\` and \`cosmo generate\``,
        });
      }
      if (sameType(column.pgType, actual) || widens(column.pgType, actual)) {
        continue;
      }
      differences.push({
        kind: 'type',
        model: expected.model,
        relation: expected.key,
        prop: column.prop,
        column: column.column,
        expected: column.pgType,
        actual,
        message:
          `${at} is "${actual}" in the database, "${column.pgType}" in the artifact (${column.declared})`,
      });
    }
  }
  return differences;
}

/** The one catalog statement: every column of every relation the artifact
 * names, in one round trip. `pg_attribute` is read directly — see the module
 * header for why not `information_schema`. It is neither reported to
 * `onQuery` nor counted in `$metrics()`: both are about the statements cosmo
 * compiles for a model, and the live engine's publication checks sit outside
 * them for the same reason (specs/observability.md). */
async function readCatalog(
  sql: Sql,
  expectations: readonly Expectation[],
): Promise<CatalogColumn[]> {
  const schemas = expectations.map((expectation) => expectation.schema);
  const tables = expectations.map((expectation) => expectation.table);
  return await sql<CatalogColumn[]>`
    select n.nspname as "schema",
           c.relname as "table",
           a.attname as "column",
           pg_catalog.format_type(a.atttypid, a.atttypmod) as "type",
           coalesce(not coll.collisdeterministic, false) as "nondeterministic",
           not a.attnotnull as "nullable",
           c.relkind in ('v', 'm') as "view"
    from pg_catalog.pg_attribute a
      join pg_catalog.pg_class c on c.oid = a.attrelid
      join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      left join pg_catalog.pg_collation coll on coll.oid = a.attcollation
    where a.attnum > 0
      and not a.attisdropped
      and (n.nspname, c.relname) in (
        select * from unnest(${schemas}::text[], ${tables}::text[])
      )
  `;
}

/** Run the check: read the catalog, compare, and raise
 * `SchemaMismatchError` carrying every difference when there is one. This is
 * `client.$verify()`, and the body of the check `verifySchema: true` runs at
 * `createClient`. */
export async function verifySchema(
  sql: Sql,
  schema: RuntimeSchema,
  publication: string,
): Promise<void> {
  const expectations = expectationsOf(schema);
  const casts = castsOf(expectations);
  const enums = enumsOf(schema);
  const [rows, settings, unresolved, labels, unwritable] = await Promise.all([
    readCatalog(sql, expectations),
    readSettings(sql),
    readUnresolved(sql, [...casts.keys()]),
    readEnums(sql, enums),
    unpublishedGenerated(sql, schema, publication),
  ]);
  const differences = [
    ...diff(expectations, rows),
    ...enumDiff(enums, labels),
    ...unresolved.map((cast) => unresolvedDifference(cast, casts.get(cast)!)),
    ...settingsDifferences(settings),
    ...unwritable,
  ];
  if (differences.length > 0) throw new SchemaMismatchError({ differences });
}

/** The model tables Postgres refuses every UPDATE and DELETE on (B345), as
 * `replication` differences: REPLICA IDENTITY FULL holds every column, and
 * from 18 a table whose identity holds a generated column a publication
 * covering it does not publish is refused (`42P10`) — a stored one under
 * `publish_generated_columns = none`, a virtual one always. A database
 * `subscription-setup` set up on 17 or older and then moved to 18 by dump and
 * restore or `pg_upgrade` lands exactly there: its publication's definition
 * has no `publish_generated_columns`, so it is `none`. Asked of `publication`
 * alone, the one `subscription-setup` manages; on 17 and older the catalog
 * has neither the option nor a virtual column, and nothing is reported. */
export async function unpublishedGenerated(
  sql: Sql,
  schema: RuntimeSchema,
  publication: string,
): Promise<SchemaDifference[]> {
  const models = Object.values(schema.models);
  const rows = await sql<
    { schema: string; table: string; stored: string[]; virtual: string[] }[]
  >`
    select n.nspname as "schema", c.relname as "table",
      array(
        select a.attname::text from pg_catalog.pg_attribute a
        where a.attrelid = c.oid and a.attgenerated = 's'
          and not a.attisdropped
          and to_jsonb(p) ->> 'pubgencols' = 'n'
        order by a.attnum
      ) as "stored",
      array(
        select a.attname::text from pg_catalog.pg_attribute a
        where a.attrelid = c.oid and a.attgenerated = 'v'
          and not a.attisdropped
        order by a.attnum
      ) as "virtual"
    from pg_catalog.pg_publication p
      cross join unnest(
        ${models.map((model) => model.meta.schema)}::text[],
        ${models.map((model) => model.meta.table)}::text[]
      ) as k(s, t)
      join pg_catalog.pg_class c
        on c.oid = to_regclass(format('%I.%I', k.s, k.t))
      join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where p.pubname = ${publication}
      and c.relreplident = 'f'
      and (p.pubupdate or p.pubdelete)
      and (p.puballtables or exists (
        select from pg_catalog.pg_get_publication_tables(p.pubname::text) g
        where g.relid = c.oid
          or g.relid in (select relid from pg_partition_ancestors(c.oid))
      ))
  `;
  const byTable = new Map(
    models.map((model) => [`${model.meta.schema}.${model.meta.table}`, model]),
  );
  return rows.filter((row) => row.stored.length + row.virtual.length > 0)
    .map((row) => {
      const relation = `${row.schema}.${row.table}`;
      const fix = row.virtual.length > 0
        ? `virtual generated columns (${
          row.virtual.join(', ')
        }), which no publication can carry — give it the default replica identity`
        : `generated columns (${
          row.stored.join(', ')
        }) publication "${publication}" does not publish — run \`cosmo subscription-setup\`, which sets publish_generated_columns = stored`;
      return {
        kind: 'replication' as const,
        model: byTable.get(relation)!.key,
        relation,
        message:
          `${relation}: Postgres refuses every UPDATE and DELETE on it — its REPLICA IDENTITY FULL holds ${fix} (docs/deployment/request-json.md "Moving to a new Postgres major")`,
      };
    });
}

/** One enum the artifact decodes a column through, with the first column
 * that does — the difference is reported against it. */
export interface ExpectedEnum {
  key: string;
  schema: string;
  name: string;
  members: readonly string[];
  model: string;
  relation: string;
  prop: string;
  column: string;
}

/** Every enum some column decodes through (B215), in artifact order. */
export function enumsOf(schema: RuntimeSchema): ExpectedEnum[] {
  const found = new Map<string, ExpectedEnum>();
  for (const model of Object.values(schema.models)) {
    for (const [prop, column] of Object.entries(model.meta.columns)) {
      if (!column.decode.startsWith('enum:')) continue;
      const key = column.decode.slice('enum:'.length);
      const meta = schema.metadata.enums[key];
      if (meta?.kind !== 'enum' || found.has(key)) continue;
      found.set(key, {
        key,
        schema: meta.schema,
        name: meta.pgName,
        members: meta.members,
        model: model.key,
        relation: `${model.meta.schema}.${model.meta.table}`,
        prop,
        column: column.column,
      });
    }
  }
  return [...found.values()];
}

/** The labels the artifact and the database disagree on, per enum (B215):
 * a label the artifact names that the database lacks fails every query
 * naming it with `22P02`; one the database has that the artifact lacks
 * reads into a union that does not list it, past an exhaustive `switch`.
 * Order is not compared — it only moves a range filter, which no enum
 * filter has. An enum the database lacks is left to the column's own
 * type difference. Pure — the statement is the caller's. */
export function enumDiff(
  enums: readonly ExpectedEnum[],
  rows: readonly CatalogEnum[],
): SchemaDifference[] {
  const differences: SchemaDifference[] = [];
  for (const expected of enums) {
    const row = rows.find((found) =>
      found.schema === expected.schema && found.name === expected.name
    );
    if (row === undefined) continue;
    const lacking = expected.members.filter((label) =>
      !row.members.includes(label)
    );
    const extra = row.members.filter((label) =>
      !expected.members.includes(label)
    );
    if (lacking.length === 0 && extra.length === 0) continue;
    const quote = (labels: string[]) =>
      labels.map((label) => JSON.stringify(label)).join(', ');
    const parts = [
      ...(extra.length === 0
        ? []
        : [`the database has ${quote(extra)}, which the artifact lacks`]),
      ...(lacking.length === 0
        ? []
        : [`the artifact has ${quote(lacking)}, which the database lacks`]),
    ];
    differences.push({
      kind: 'enum',
      model: expected.model,
      relation: expected.relation,
      prop: expected.prop,
      column: expected.column,
      expected: expected.members.join(', '),
      actual: row.members.join(', '),
      message:
        `enum ${expected.schema}.${expected.name} (${expected.model}.${expected.prop}): ${
          parts.join('; ')
        } — re-run \`cosmo pull\` and \`cosmo generate\``,
    });
  }
  return differences;
}

/** The labels of every enum the artifact decodes through, in sort order. */
async function readEnums(
  sql: Sql,
  enums: readonly ExpectedEnum[],
): Promise<CatalogEnum[]> {
  return await sql<CatalogEnum[]>`
    select n.nspname as "schema", t.typname as "name",
           array_agg(e.enumlabel::text order by e.enumsortorder) as "members"
    from pg_catalog.pg_type t
      join pg_catalog.pg_namespace n on n.oid = t.typnamespace
      join pg_catalog.pg_enum e on e.enumtypid = t.oid
    where (n.nspname, t.typname) in (
      select * from unnest(
        ${enums.map((one) => one.schema)}::text[],
        ${enums.map((one) => one.name)}::text[]
      )
    )
    group by n.nspname, t.typname
  `;
}

/** Where a qualified cast is first used: the column and the relation it
 * sits on (the i18n shadow table for a translated column). */
interface CastUse {
  model: string;
  relation: string;
  prop: string;
  column: string;
}

/** Every schema-qualified type the compiler casts to (backlog B142), with
 * the first column that uses it. */
function castsOf(expectations: readonly Expectation[]): Map<string, CastUse> {
  const casts = new Map<string, CastUse>();
  for (const expected of expectations) {
    for (const column of expected.columns) {
      if (column.cast === undefined || casts.has(column.cast)) continue;
      casts.set(column.cast, {
        model: expected.model,
        relation: expected.key,
        prop: column.prop!,
        column: column.column,
      });
    }
  }
  return casts;
}

/** The casts that name no type in the database. */
async function readUnresolved(sql: Sql, casts: string[]): Promise<string[]> {
  const rows = await sql<{ cast: string }[]>`
    select c as "cast" from unnest(${casts}::text[]) as c
    where pg_catalog.to_regtype(c) is null
  `;
  return rows.map((row) => row.cast);
}

function unresolvedDifference(cast: string, at: CastUse): SchemaDifference {
  return {
    kind: 'type',
    model: at.model,
    relation: at.relation,
    prop: at.prop,
    column: at.column,
    expected: cast,
    actual: 'missing',
    message:
      `the database has no type ${cast}, which the artifact casts ${at.model}.${at.prop} to — re-run \`cosmo pull\` and \`cosmo generate\``,
  };
}

/** The two output settings the server does not report on connect (B140,
 * settings.ts). */
async function readSettings(sql: Sql): Promise<OutputSettings> {
  const [row] = await sql<OutputSettings[]>`
    select current_setting('bytea_output') as "bytea",
           current_setting('extra_float_digits')::int as "digits"
  `;
  return row;
}

/** The `verifySchema: true` check as every statement of the client sees it
 * (specs/metadata.md "Schema verification"). One check per client, started
 * at `createClient` and shared by every scope — `open` is what keeps the
 * gate a field read once it has settled, instead of an await per statement
 * for the life of the client. */
export interface Verification {
  /** Rejects with `SchemaMismatchError`, and only with that: a check that
   * could not be made is not a mismatch (see `startVerification`). */
  ready: Promise<void>;
  /** The check is behind us — it passed, or it could not be made. False
   * for the life of a client whose check found a mismatch, so that client's
   * every statement keeps waiting on a promise that keeps rejecting. */
  open: boolean;
}

/** Start the one check a `verifySchema: true` client makes, at
 * `createClient`, and hand back the gate its statements wait on.
 *
 * A mismatch holds the client shut: every statement rejects with it, and it
 * stays that way — the artifact is fixed at module import, so the answer
 * cannot change under a running client. **Any other failure opens the
 * gate.** The database being unreachable, or the catalog read being refused,
 * is not evidence of drift, and a client that swallowed a boot-time
 * connection blip would answer every later statement with that stale error
 * instead of doing the work; the statement that follows meets the same
 * failure on its own, and reports it as its own.
 *
 * Nothing awaits `ready` until a statement does, which on Node is an
 * unhandled rejection at the next tick — so the rejection is claimed here,
 * at the source, and the gate re-raises it for each statement. */
export function startVerification(
  sql: Sql,
  schema: RuntimeSchema,
  publication: string,
): Verification {
  const verification: Verification = {
    open: false,
    ready: verifySchema(sql, schema, publication).catch((error: unknown) => {
      if (error instanceof SchemaMismatchError) throw error;
    }).then(() => {
      verification.open = true;
    }),
  };
  verification.ready.catch(() => {});
  return verification;
}
