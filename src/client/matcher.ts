// The subscription matcher (specs/subscriptions.md "Matching a change to
// subscriptions"): for one replication change, decide which registered
// queries might be affected. The floor is level 1 (every subscription on
// the table); narrowing by column read-sets (level 2) and equality
// predicates (level 3) applies only where the row images prove it safe —
// any doubt keeps the subscription in the candidate set.
import type { RelationInfo } from 'postgres';
import type { ColumnMeta } from '../types/metadata.ts';
import type { RuntimeSchema } from './schema.ts';
import { dateKey, dateParser } from './decode.ts';
import {
  type ColumnSet,
  type EqPredicate,
  normalizeEq,
  tableKey,
} from './footprint.ts';

type Rec = Record<string, unknown>;

/** One subscription's registration on one table. */
export interface TableReg {
  columns: ColumnSet;
  /** Extracted equality conjuncts, or null — no level-3 narrowing. */
  eq: EqPredicate[] | null;
  /** The columns whose change can move the query's root row count
   * (specs/subscriptions.md "Count reuse"): the footprint's `count` set, or
   * null when the table takes no part in deciding the root rows (read only
   * through the projection, the ordering or an include) — then no change
   * on it, inserts and deletes included, can move the count. */
  count: ColumnSet | null;
  /** The columns whose change can move which rows the query's page holds, or
   * where they sit (specs/subscriptions.md "Keyed refresh"): `count`'s
   * columns plus the ordering's, or null when the table decides neither. */
  place: ColumnSet | null;
  /** Set only on the query's root-table registration, and only when the
   * surface can splice rows by key: the root table's primary-key columns in
   * metadata order. A change this reg proves placement-neutral then names the
   * row it touched, and the refresh can re-read that row alone. */
  rootPk?: readonly string[];
}

/** Per-table metadata the matcher narrows with; tables without one (tables
 * outside the artifact) stay at level 1. i18n shadow tables get a
 * synthesized entry (see buildTableInfos). */
export interface TableInfo {
  byDbColumn: Map<string, ColumnMeta>;
  /** `pull` recorded REPLICA IDENTITY FULL (specs/metadata.md). */
  metaFull: boolean;
  /** Drift warning already emitted for this table. */
  warned: boolean;
  /** A table (or partitioned parent) a publication can carry — what the
   * engine verifies against the publication; views cannot be published. */
  publishable: boolean;
}

export function buildTableInfos(schema: RuntimeSchema): Map<string, TableInfo> {
  const infos = new Map<string, TableInfo>();
  for (const model of Object.values(schema.models)) {
    const byDbColumn = new Map<string, ColumnMeta>();
    for (const column of Object.values(model.meta.columns)) {
      if (column.custom !== undefined) continue;
      byDbColumn.set(column.column, column);
    }
    infos.set(tableKey(model.meta.schema, model.meta.table), {
      byDbColumn,
      metaFull: model.meta.replicaIdentity === 'full',
      warned: false,
      publishable: model.meta.kind === 'table' ||
        model.meta.kind === 'partitionedTable',
    });
    const i18n = model.meta.i18n;
    if (i18n === undefined) continue;
    // The shadow table has no model of its own; synthesize its metadata
    // from the artifact (specs/subscription-membership.md "i18n shadow
    // tables") so membership conjuncts on the parent FK can route. `pull`
    // records no replica identity for it — the identity comes from the wire
    // keys (its PK is (parent FK, lang), so the parent FK is always
    // identity-visible).
    const shadow = new Map<string, ColumnMeta>();
    for (const prop of model.shadowProps) {
      const column = model.meta.columns[prop];
      shadow.set(column.column, column);
    }
    const parentPk = model.meta.columns[model.meta.primaryKey[0]];
    shadow.set(i18n.parentColumn, { ...parentPk, column: i18n.parentColumn });
    shadow.set(i18n.langColumn, {
      column: i18n.langColumn,
      pgType: 'text',
      decode: 'string',
      nullable: false,
      auto: false,
      generated: false,
    });
    infos.set(tableKey(i18n.schema, i18n.table), {
      byDbColumn: shadow,
      metaFull: false,
      warned: false,
      publishable: true,
    });
  }
  return infos;
}

/** The row-bearing slice of the fork's TransactionChange (the relation's
 * `keys` are the replica-identity columns; under FULL every column is one).
 * A delete's `row` IS the old image — key columns only unless FULL — and
 * can be null entirely under REPLICA IDENTITY NOTHING. */
export interface WireRowChange {
  command: 'insert' | 'update' | 'delete';
  row: Rec | null;
  old: Rec | null;
  relation: RelationInfo;
  xid: number;
}

/** The effective replica identity of one change: 'full' (complete old
 * images), the live key-column set, or 'drift' when the artifact recorded
 * FULL but the stream disagrees. The live stream decides 'full': a relation
 * whose keys cover every column carries complete old images whatever the
 * artifact recorded — a wire relation does that only under REPLICA IDENTITY
 * FULL (or an all-columns primary key, which is wire-indistinguishable and
 * equally complete), and a self-write relation always does
 * (specs/subscription-selfwrite.md "Routing"). Drift is detectable only in
 * the downgrade direction (artifact FULL, stream not). Shared by the matcher
 * and the trie router (specs/subscription-index.md) so the two can never
 * disagree. */
export function identityOf(
  info: TableInfo,
  relation: RelationInfo,
): 'full' | 'drift' | ReadonlySet<string> {
  const liveFull = relation.keys.length > 0 &&
    relation.keys.length === relation.columns.length;
  if (liveFull) return 'full';
  if (info.metaFull) return 'drift';
  return new Set(relation.keys.map((key) => key.name));
}

/** The old-side value of one column under the wire's identity rules, or
 * undefined (unknown ⇒ doubt). With `old` absent no replica-identity column
 * changed, so identity columns read from the new row; a key-only `old`
 * carries identity columns; only FULL exposes the rest. */
export function oldValue(
  change: WireRowChange,
  identity: 'full' | ReadonlySet<string>,
  column: string,
): unknown {
  const visible = identity === 'full' || identity.has(column);
  if (!visible) return undefined;
  return change.old !== null ? change.old[column] : change.row?.[column];
}

/** True unless the predicates provably reject the values `read` yields
 * (undefined reads are unknowable ⇒ doubt ⇒ true). */
function sideMatches(
  preds: EqPredicate[],
  info: TableInfo,
  read: (column: string) => unknown,
): boolean {
  for (const pred of preds) {
    const value = read(pred.column);
    if (value === undefined) continue; // invisible / TOAST ⇒ doubt
    // deno-coverage-ignore-start -- doubt guards for states the registration
    // side already excludes (predicates are built from the same metadata, on
    // canonicalizable families only); kept because the values here come from
    // the wire and "never under-invalidate" outranks dead-code hygiene.
    const column = info.byDbColumn.get(pred.column);
    if (column === undefined) continue; // drifted column ⇒ doubt
    const key = normalizeEq(column, value);
    if (key === undefined) continue; // no canonical form ⇒ doubt
    // deno-coverage-ignore-stop
    if (!pred.keys.has(key)) return false;
  }
  return true;
}

/** One image's wire text, keyed by column name: pgoutput's text form, null
 * for SQL NULL, undefined for an unchanged TOASTed column. */
export type TextRow = Readonly<Record<string, unknown>>;

/** The wire text of an update's two images, keyed by its old-image object
 * (backlog B101). The transports that parse wire text themselves — the
 * direct stream under `subscribe_raw`, the relay's `tx` frames and its own
 * matching — record it here; level 2 then compares text, which is exact in
 * every family: a parsed `Date` keeps milliseconds only, and a JSON parse
 * merges numbers `jsonb` keeps apart. Images without it (self-write rows, a
 * caller's postgres() instance that parses in the fork) fall back to
 * `sameImage`. Weak, so it lives exactly as long as the change does. */
const imageTexts = new WeakMap<object, { before: TextRow; after: TextRow }>();

/** Keep `before` / `after` as the wire text of the update whose parsed old
 * image is `old`. */
export function keepText(old: object, before: TextRow, after: TextRow): void {
  imageTexts.set(old, { before, after });
}

/** Whether a column's value verifiably changed between the two images;
 * unknown (TOAST, unmapped column, a carrier that may hide a difference)
 * counts as changed. */
function valueChanged(
  info: TableInfo,
  name: string,
  before: unknown,
  after: unknown,
): boolean {
  if (before === undefined || after === undefined) return true;
  if (before === null || after === null) return before !== after;
  const column = info.byDbColumn.get(name);
  if (column === undefined) return true;
  return !sameImage(column.decode, column.pgType, before, after);
}

/** Whether two non-null images of one column are provably the same value
 * (backlog B100). This is a change test, not `normalizeEq`'s equality key:
 * that key may merge distinct values (a numeric through `Number`), which
 * over-invalidates as an index but would under-invalidate here. So two
 * images are the same only when the carriers the driver parsed them into
 * are equal and the parse lost nothing a query can see:
 *
 * - text is the column's output form, so equal text is one value — every
 *   family the driver leaves unparsed (numeric, int8, ranges, geometry,
 *   vectors, intervals, opaque) compares exactly, whatever its semantics;
 * - numbers only for the number families (int2/int4/oid/float, whose text
 *   round-trips); a number anywhere else came out of a JSON parse, and
 *   `1.0` and `1` parse alike though `#>>` tells them apart;
 * - bytes byte by byte, lists element by element under the element family;
 * - `jsonb` structurally, key order included, with numbers doubtful as
 *   above (`json` keeps its text — whitespace, duplicate keys — which the
 *   parsed object does not, so a parsed `json` is always doubt);
 * - anything else — an unknown carrier, differing carrier kinds — changed. */
function sameImage(
  family: string,
  pgType: string,
  a: unknown,
  b: unknown,
): boolean {
  if (typeof a === 'string' || typeof a === 'boolean') return a === b;
  if (typeof a === 'bigint') return a === b;
  if (typeof a === 'number') return NUMBER_FAMILIES.has(family) && a === b;
  if (a instanceof Date) {
    return b instanceof Date && a.getTime() === b.getTime();
  }
  if (a instanceof Uint8Array) {
    return b instanceof Uint8Array && a.length === b.length &&
      a.every((byte, index) => byte === b[index]);
  }
  if (family === 'json') {
    return pgType === 'jsonb' && sameJson(a, b);
  }
  if (!family.startsWith('scalarList:') || !Array.isArray(a)) return false;
  if (!Array.isArray(b) || a.length !== b.length) return false;
  const element = family.slice('scalarList:'.length);
  const elementType = pgType.replace(/\[\]$/, '');
  return a.every((value, index) =>
    value === null || b[index] === null
      ? value === b[index]
      : sameImage(element, elementType, value, b[index])
  );
}

const NUMBER_FAMILIES = new Set(['number', 'decimal', 'bigint']);

/** Structural equality over parsed `jsonb`, key order included (`jsonb`
 * prints its keys in one canonical order); numbers are doubt. */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === null || typeof a === 'string' || typeof a === 'boolean') {
    return a === b;
  }
  if (typeof a !== 'object' || typeof b !== 'object' || b === null) {
    return false;
  }
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length &&
      a.every((value, index) => sameJson(value, b[index]));
  }
  if (Array.isArray(b)) return false;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  return aKeys.length === bKeys.length &&
    aKeys.every((key, index) =>
      key === bKeys[index] &&
      sameJson((a as Rec)[key], (b as Rec)[key])
    );
}

/** The key of the row a change touched, as the matcher and the result side
 * both spell it: each primary-key column's `rowIdentity`, in metadata order,
 * joined by NUL. Undefined when any of them has no exact form — doubt, so
 * the change names no row. `exactDates` says a `Date` among the values was
 * decoded by cosmo, microseconds and all; the wire side's were not. */
export function rowKey(
  read: (column: string) => unknown,
  metaOf: (column: string) => ColumnMeta | undefined,
  columns: readonly string[],
  exactDates = true,
): string | undefined {
  const parts: string[] = [];
  for (const column of columns) {
    const meta = metaOf(column);
    // deno-coverage-ignore-start -- the primary key is in the metadata by
    // construction on both sides; the guard is doubt, not a reachable state.
    if (meta === undefined) return undefined;
    // deno-coverage-ignore-stop
    const key = rowIdentity(meta, read(column), exactDates);
    if (key === undefined) return undefined;
    parts.push(key);
  }
  return parts.join('\u0000');
}

/** One key column's value as a row identity (B405): a spelling two rows
 * share only when they are one row. Not `normalizeEq`, which is an index
 * key built to over-match — `Number` for a `numeric`, milliseconds for a
 * timestamp — where two rows sharing a key are spliced as one. Undefined
 * where the carrier may have lost what tells two keys apart, which turns
 * the refresh full:
 *
 * - `numeric` only as text (the type's own output, scale included); a
 *   number came out of a JSON parse;
 * - `int8` as a bigint, a string, or a safe integer;
 * - a timestamp parsed from its text by cosmo's own parser, or a `Date`
 *   cosmo decoded (`exactDates`), keyed with its microseconds; a `date` by
 *   its day;
 * - every other family as `normalizeEq` keys it, which is exact there. */
export function rowIdentity(
  column: ColumnMeta,
  value: unknown,
  exactDates: boolean,
): string | undefined {
  if (value === null || value === undefined || column.codec !== undefined) {
    return normalizeEq(column, value);
  }
  switch (column.decode) {
    case 'decimal':
      return typeof value === 'string' ? `x:${value}` : undefined;
    case 'bigint':
      return typeof value === 'number' && !Number.isSafeInteger(value)
        ? undefined
        : normalizeEq(column, value);
    case 'date': {
      let date: Date | undefined;
      if (typeof value === 'string') date = dateParser(column.pgType)(value);
      else if (value instanceof Date && exactDates) date = value;
      if (date === undefined || Number.isNaN(date.getTime())) return undefined;
      return column.pgType === 'date'
        ? `d:${date.toISOString().split('T')[0]}`
        : dateKey(date);
    }
    default:
      return normalizeEq(column, value);
  }
}

/** Whether a change leaves every row of the query's page where it is, and so
 * names the one row a refresh would have to re-read (specs/subscriptions.md
 * "Keyed refresh"). Only an update qualifies — an insert or a delete moves the
 * row set by construction — and `changed`, the verifiably-changed column set,
 * exists only under a complete old image: without one, nothing is provable. */
function keyedRow(
  reg: TableReg,
  info: TableInfo,
  change: WireRowChange,
  changed: ReadonlySet<string> | undefined,
): string | undefined {
  if (reg.rootPk === undefined || change.command !== 'update') return undefined;
  if (changed === undefined || reg.place === null || reg.place === 'all') {
    return undefined;
  }
  if (touches(reg.place, changed, change.row!)) return undefined;
  // The new image's wire text where the transport kept it: a parsed `Date`
  // holds milliseconds, and the text tells rows µs apart (B405).
  const text = imageTexts.get(change.old!)?.after;
  return rowKey(
    (column) =>
      typeof text?.[column] === 'string' ? text[column] : change.row?.[column],
    (column) => info.byDbColumn.get(column),
    reg.rootPk,
    false,
  );
}

/** Whether a change provably left a query's root row count where it was
 * (specs/subscriptions.md "Count reuse"): the table plays no part in the root
 * row set, or the change is an update whose verifiably-changed columns
 * (complete old image) miss every count column. Doubt — an insert, a
 * delete, a truncate, an incomplete identity, an unknowable read set — is
 * "may have moved". */
function countNeutral(
  reg: TableReg,
  change: WireRowChange,
  changed: ReadonlySet<string> | undefined,
): boolean {
  if (reg.count === null) return true;
  if (changed === undefined || reg.count === 'all') return false;
  return !touches(reg.count, changed, change.row!);
}

/** Whether an update under a complete old image may have moved any of
 * `columns`: one of them verifiably changed, or the row does not carry it.
 * A complete image covers the columns the stream carries, not every column
 * the table has — a generated column is never streamed before Postgres 18,
 * and on 18 only a stored one, only by a publication that publishes it
 * (backlog B82) — and a column the row lacks is unknowable. (A self-write's
 * row is the whole table row, so it lacks none.) */
function touches(
  columns: ReadonlySet<string>,
  changed: ReadonlySet<string>,
  row: Rec,
): boolean {
  for (const column of changed) {
    if (columns.has(column)) return true;
  }
  for (const column of columns) {
    if (!Object.hasOwn(row, column)) return true;
  }
  return false;
}

/** Match one row change against a table's registrations, returning the
 * surviving candidate ids. `warn` fires once per table on replica-identity
 * drift between the artifact and the live stream (the matcher then degrades
 * the table to level 1 — `pull` + `generate` is the fix). When `neutral` is
 * given, every returned id whose count this change provably left unchanged
 * is added to it (see countNeutral); at level 1 nothing is provable. When
 * `keyed` is given, every returned id whose registration proves the change
 * moved no row of its page is mapped to the key of the row it touched (see
 * keyedRow). */
export function matchChange(
  regs: ReadonlyMap<number, TableReg>,
  info: TableInfo | undefined,
  change: WireRowChange,
  warn: (message: string) => void,
  neutral?: Set<number>,
  keyed?: Map<number, string>,
): number[] {
  if (info === undefined) return [...regs.keys()];

  const { relation } = change;
  const identity = identityOf(info, relation);
  if (identity === 'drift') {
    if (!info.warned) {
      info.warned = true;
      warn(
        `replica identity of ${relation.schema}.${relation.table} drifted from the metadata artifact (recorded full, the stream is not) — invalidation degrades to table level; re-run \`cosmo pull\` + \`cosmo generate\``,
      );
    }
    return [...regs.keys()];
  }

  // Level 2 (updates under a complete old image): the columns that
  // verifiably changed. A subscription reading none of them is unaffected —
  // its predicates, ordering and projection all read only unchanged values.
  let changed: Set<string> | undefined;
  if (
    change.command === 'update' && identity === 'full' &&
    change.old !== null && change.row !== null
  ) {
    changed = new Set();
    // Equal wire text is one value; anything else — a differing text, an
    // unchanged TOASTed column (undefined) — counts as changed.
    const texts = imageTexts.get(change.old);
    for (const { name } of relation.columns) {
      if (
        texts !== undefined
          ? texts.before[name] === undefined ||
            texts.before[name] !== texts.after[name]
          : valueChanged(info, name, change.old[name], change.row[name])
      ) {
        changed.add(name);
      }
    }
  }

  const candidates: number[] = [];
  const accept = (id: number, reg: TableReg) => {
    candidates.push(id);
    if (neutral !== undefined && countNeutral(reg, change, changed)) {
      neutral.add(id);
    }
    if (keyed === undefined) return;
    const key = keyedRow(reg, info, change, changed);
    if (key !== undefined) keyed.set(id, key);
  };
  for (const [id, reg] of regs) {
    if (
      changed !== undefined && reg.columns !== 'all' &&
      !touches(reg.columns, changed, change.row!)
    ) {
      continue;
    }
    if (reg.eq === null) {
      accept(id, reg);
      continue;
    }
    let candidate: boolean;
    if (change.command === 'insert') {
      candidate = sideMatches(reg.eq, info, (column) => change.row?.[column]);
    } else if (change.command === 'delete') {
      // The delivered row IS the old image (key columns only unless FULL).
      candidate = sideMatches(
        reg.eq,
        info,
        (column) =>
          identity === 'full' || identity.has(column)
            ? change.row?.[column]
            : undefined,
      );
    } else {
      candidate = sideMatches(reg.eq, info, (column) => change.row?.[column]) ||
        sideMatches(
          reg.eq,
          info,
          (column) => oldValue(change, identity, column),
        );
    }
    if (candidate) accept(id, reg);
  }
  return candidates;
}
