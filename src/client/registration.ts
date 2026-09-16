// Wire registrations (specs/relay-matching.md "Registrations are
// self-describing"): a subscription's footprint in the shape the relay can
// match with. The relay loads no metadata artifact — everything
// `matchChange` reads about a table comes from the registrations the apps
// send, so two apps on different artifacts each describe their own view and
// a disagreement is data rather than a silent resolution.
//
// Shared by both sides and pure: the client encodes (registration.ts is
// imported by src/client/relay.ts), the relay decodes (src/relay/match.ts).
import type { ColumnMeta, DecodeFamily } from '../types/metadata.ts';
import type { ColumnSet, EqPredicate } from './footprint.ts';
import type { TableInfo, TableReg } from './matcher.ts';

/** What the relay needs to canonicalize one column's values: the family and
 * the Postgres type name `normalizeEq` switches on. Everything else a
 * `ColumnMeta` carries is about writing, which the relay never does. */
export interface WireColumnMeta {
  column: string;
  pgType: string;
  decode: string;
}

export interface WireEq {
  column: string;
  /** `normalizeEq` output, as the app computed it from the query value. */
  keys: string[];
}

/** One subscription's registration on one table. `marks` asks the relay to
 * match the table; `rows` asks for the row images and nothing else — the
 * app matches those itself (membership tables, tables outside its
 * artifact). */
export interface WireTableReg {
  mode: 'marks' | 'rows';
  /** The app's artifact recorded REPLICA IDENTITY FULL for this table. */
  full?: boolean;
  columns: string[] | 'all';
  count?: string[] | 'all' | null;
  place?: string[] | 'all' | null;
  /** Root primary key, in metadata order — the keyed-refresh row key. */
  pk?: string[];
  eq?: WireEq[];
  /** Membership conjuncts — the parent keys of the app's last result
   * (specs/relay-membership.md). The same shape as `eq`, kept in their own
   * field so that a relay which does not know them matches on `eq` alone,
   * which is the floor: sound, and the only degradation a mixed deployment
   * can produce. The relay that does know them registers both. */
  eqDyn?: WireEq[];
  /** Metas for every column `eq`, `eqDyn` and `pk` name; nothing else needs
   * one. */
  metas?: WireColumnMeta[];
}

/** `schema.table` → the registration on it. */
export type WireRegistration = Record<string, WireTableReg>;

function columnsOut(set: ColumnSet): string[] | 'all' {
  return set === 'all' ? 'all' : [...set].sort();
}

/** Encode one table's registration. `mode` is the caller's decision; a
 * marks-mode entry with no `TableInfo` falls back to rows mode, since
 * nothing could canonicalize its values. `dyn` are the membership
 * conjuncts to ship beside the static ones (specs/relay-membership.md);
 * absent means the table has none, or the relay does not take them. */
export function encodeTableReg(
  reg: TableReg,
  info: TableInfo | undefined,
  mode: 'marks' | 'rows',
  dyn?: readonly EqPredicate[],
): WireTableReg {
  if (mode === 'rows' || info === undefined) {
    return { mode: 'rows', columns: 'all' };
  }
  const metas = new Map<string, WireColumnMeta>();
  const meta = (column: string): boolean => {
    const found = info.byDbColumn.get(column);
    // deno-coverage-ignore-start -- a conjunct or primary-key column always
    // has a meta: both are built from `byDbColumn` in the first place. The
    // guard is doubt, and doubt drops the narrowing rather than shipping a
    // column the relay cannot canonicalize.
    if (found === undefined) return false;
    // deno-coverage-ignore-stop
    metas.set(column, {
      column: found.column,
      pgType: found.pgType,
      decode: found.decode,
    });
    return true;
  };
  const out: WireTableReg = { mode, columns: columnsOut(reg.columns) };
  if (info.metaFull) out.full = true;
  if (reg.count !== null) out.count = columnsOut(reg.count);
  if (reg.place !== null) out.place = columnsOut(reg.place);
  if (reg.rootPk !== undefined && reg.rootPk.every(meta)) {
    out.pk = [...reg.rootPk];
  }
  if (reg.eq !== null) {
    const eq: WireEq[] = [];
    for (const pred of reg.eq) {
      // deno-coverage-ignore-start -- `meta` is false only for a column the
      // registration was not built from, which cannot happen; dropping the
      // conjunct is what doubt would do if it ever did.
      if (!meta(pred.column)) continue;
      // deno-coverage-ignore-stop
      eq.push({ column: pred.column, keys: [...pred.keys].sort() });
    }
    if (eq.length > 0) out.eq = eq.sort((a, b) => a.column < b.column ? -1 : 1);
  }
  if (dyn !== undefined && dyn.length > 0) {
    const preds: WireEq[] = [];
    for (const pred of dyn) {
      // deno-coverage-ignore-start -- membership conjuncts are built from
      // the same `byDbColumn` the metas come from; dropping one is what
      // doubt would do if that ever stopped holding.
      if (!meta(pred.column)) continue;
      // deno-coverage-ignore-stop
      preds.push({ column: pred.column, keys: [...pred.keys].sort() });
    }
    if (preds.length > 0) {
      out.eqDyn = preds.sort((a, b) => a.column < b.column ? -1 : 1);
    }
  }
  if (metas.size > 0) {
    out.metas = [...metas.values()].sort((a, b) =>
      a.column < b.column ? -1 : 1
    );
  }
  return out;
}

/** The whole registration for one subscription. `dyn` answers with the
 * membership conjuncts a table carries, if any; `membership` says whether
 * the relay takes them — when it does not, a table that has them rides
 * rows mode and the app matches it, exactly as relay-matching.md shipped
 * it (specs/relay-membership.md "Negotiation"). */
export function encodeRegistration(
  tables: ReadonlyMap<string, TableReg>,
  infos: ReadonlyMap<string, TableInfo>,
  dyn: (key: string) => readonly EqPredicate[] | undefined,
  membership: boolean,
): WireRegistration {
  const out: WireRegistration = {};
  for (const key of [...tables.keys()].sort()) {
    const preds = dyn(key);
    const rows = preds !== undefined && !membership;
    out[key] = encodeTableReg(
      tables.get(key)!,
      infos.get(key),
      rows ? 'rows' : 'marks',
      preds,
    );
  }
  return out;
}

// ---------------------- the relay side ----------------------

/** A registration as the relay holds it: what `matchChange` takes, plus the
 * column metas the entry described. */
export interface DecodedTableReg {
  mode: 'marks' | 'rows';
  full: boolean;
  /** Static conjuncts and membership keys together — the registration that
   * produces an ordinary mark. */
  reg: TableReg;
  /** The same registration with the membership keys dropped, when the entry
   * carried any (specs/relay-membership.md): what the relay matches to
   * produce an *exposure* mark, which the app applies only while the
   * subscription's key set is in flight. */
  floor: TableReg | null;
  metas: Map<string, ColumnMeta>;
}

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

function columnSet(value: unknown, orNull: boolean): ColumnSet | null | false {
  if (value === undefined || value === null) return orNull ? null : false;
  if (value === 'all') return 'all';
  return isStrings(value) ? new Set(value) : false;
}

/** Decode one table entry, or null when the frame is malformed (the relay
 * closes such a connection — a client never sends one). */
export function decodeTableReg(value: unknown): DecodedTableReg | null {
  if (value === null || typeof value !== 'object') return null;
  const entry = value as Record<string, unknown>;
  if (entry.mode !== 'marks' && entry.mode !== 'rows') return null;
  if (entry.mode === 'rows') {
    return {
      mode: 'rows',
      full: false,
      reg: { columns: 'all', eq: null, count: 'all', place: null },
      floor: null,
      metas: new Map(),
    };
  }
  const columns = columnSet(entry.columns, false);
  if (columns === false || columns === null) return null;
  const count = columnSet(entry.count, true);
  if (count === false) return null;
  const place = columnSet(entry.place, true);
  if (place === false) return null;

  const metas = new Map<string, ColumnMeta>();
  if (entry.metas !== undefined) {
    if (!Array.isArray(entry.metas)) return null;
    for (const raw of entry.metas) {
      if (raw === null || typeof raw !== 'object') return null;
      const meta = raw as Record<string, unknown>;
      if (
        typeof meta.column !== 'string' || typeof meta.pgType !== 'string' ||
        typeof meta.decode !== 'string'
      ) {
        return null;
      }
      metas.set(meta.column, {
        column: meta.column,
        pgType: meta.pgType,
        decode: meta.decode as DecodeFamily,
        nullable: true,
        auto: false,
        generated: false,
      });
    }
  }

  /** `eq` and `eqDyn` decode identically; null is a malformed entry. */
  const conjuncts = (value: unknown): EqPredicate[] | null | false => {
    if (value === undefined || value === null) return null;
    if (!Array.isArray(value)) return false;
    const preds: EqPredicate[] = [];
    for (const raw of value) {
      if (raw === null || typeof raw !== 'object') return false;
      const pred = raw as Record<string, unknown>;
      if (typeof pred.column !== 'string' || !isStrings(pred.keys)) {
        return false;
      }
      // A conjunct the relay cannot canonicalize is a conjunct it must not
      // narrow on: the sender described no meta for the column.
      if (!metas.has(pred.column)) return false;
      preds.push({ column: pred.column, keys: new Set(pred.keys) });
    }
    return preds.length > 0 ? preds : null;
  };
  const statics = conjuncts(entry.eq);
  if (statics === false) return null;
  const dynamic = conjuncts(entry.eqDyn);
  if (dynamic === false) return null;
  const eq: TableReg['eq'] = dynamic === null
    ? statics
    : [...statics ?? [], ...dynamic];

  let pk: readonly string[] | undefined;
  if (entry.pk !== undefined) {
    if (!isStrings(entry.pk) || entry.pk.length === 0) return null;
    if (!entry.pk.every((column) => metas.has(column))) return null;
    pk = entry.pk;
  }

  const reg: TableReg = { columns, eq, count, place };
  if (pk !== undefined) reg.rootPk = pk;
  // The floor exists only where membership keys narrowed something: it is
  // this registration minus them, which is the registration the app itself
  // falls back to while its key set is in flight.
  const floor = dynamic === null ? null : { ...reg, eq: statics };
  return { mode: 'marks', full: entry.full === true, reg, floor, metas };
}

/** Decode a whole registration, or null when any entry is malformed. */
export function decodeRegistration(
  value: unknown,
): Map<string, DecodedTableReg> | null {
  if (value === null || typeof value !== 'object') return null;
  const out = new Map<string, DecodedTableReg>();
  for (const [key, entry] of Object.entries(value)) {
    // `schema.table`, the one shape every table name on this wire has.
    if (!/^[^.]+\.[^.]+$/.test(key)) return null;
    const decoded = decodeTableReg(entry);
    if (decoded === null) return null;
    out.set(key, decoded);
  }
  return out;
}

/** A content hash for dedup (specs/relay-matching.md "Cost: one
 * registration for N apps"): identical registrations from different apps
 * share one trie entry and one match. The encoder sorts every array, so
 * JSON in key order is already canonical. */
export function registrationKey(table: string, entry: WireTableReg): string {
  return `${table}\u0000${JSON.stringify(entry)}`;
}

/** The same entry without its membership keys — the wire form of the floor
 * registration (specs/relay-membership.md). Rest-spread keeps the encoder's
 * key order and the metas are pruned to the columns that are left, so this
 * is byte-identical to the entry an app with no membership on that table
 * would have sent: the two dedup against each other. */
export function floorEntry(entry: WireTableReg): WireTableReg {
  const { eqDyn: _dropped, ...rest } = entry;
  if (rest.metas === undefined) return rest;
  const named = new Set<string>(rest.pk ?? []);
  for (const pred of rest.eq ?? []) named.add(pred.column);
  const metas = rest.metas.filter((meta) => named.has(meta.column));
  if (metas.length === 0) delete rest.metas;
  else rest.metas = metas;
  return rest;
}

// ---------------------- membership deltas ----------------------
//
// A membership resync re-sends a registration whose only difference is the
// parent keys (specs/relay-membership.md). `bench/sizes.ts` measured where
// those bytes go: one registration carrying 1,000 keys is 11,428 bytes, of
// which 96.7% is the key set, so a swap that moves one key re-sends 11 KB
// to say 11 bytes. The delta says the 11 bytes (B43).
//
// It is expressible only when nothing *but* the keys moved, and only
// against the exact key sets the relay holds — which the relay checks by
// hashing them, not by trusting an epoch. Anything else falls back to the
// whole registration, which is always correct and never much slower.

/** Keys added to and removed from one membership conjunct. */
export interface WireEqDelta {
  column: string;
  add?: string[];
  remove?: string[];
}

/** `schema.table` → the conjuncts that moved. A table with no movement is
 * absent; an empty map is a registration whose keys did not change at all. */
export type WireMembershipDelta = Record<string, WireEqDelta[]>;

/** Separators for the membership hash text: control characters no key
 * value can contain, so the canonical string is unambiguous. */
const SEP_TABLE = '\u0000';
const SEP_FIELD = '\u0001';
const SEP_KEY = '\u0002';

/** FNV-1a over the membership key sets, as eight hex digits. Both sides
 * compute it over the same canonical text — the encoder sorts the keys and
 * the conjuncts, so the string is determined by the content. */
export function membershipHash(tables: WireRegistration): string {
  let text = '';
  for (const key of Object.keys(tables).sort()) {
    const dyn = tables[key].eqDyn;
    if (dyn === undefined) continue;
    text += key + SEP_TABLE;
    for (const pred of dyn) {
      text += pred.column + SEP_FIELD + pred.keys.join(SEP_KEY) + SEP_FIELD;
    }
  }
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/** The movement from `base` to `next`, or null when a delta cannot say it:
 * a different table set, a table whose static half moved, or a conjunct
 * appearing or disappearing. The caller sends the whole registration then. */
export function diffMembership(
  base: WireRegistration,
  next: WireRegistration,
): WireMembershipDelta | null {
  const keys = Object.keys(next);
  if (keys.length !== Object.keys(base).length) return null;
  const delta: WireMembershipDelta = {};
  for (const key of keys) {
    const before = base[key];
    const after = next[key];
    if (before === undefined) return null;
    // Everything but the membership keys, compared as the wire would carry
    // it. `floorEntry` is exactly that projection, and it is already what
    // the relay dedups the floor registration by.
    if (
      JSON.stringify(floorEntry(before)) !== JSON.stringify(floorEntry(after))
    ) {
      return null;
    }
    const from = before.eqDyn ?? [];
    const to = after.eqDyn ?? [];
    if (from.length !== to.length) return null;
    const moved: WireEqDelta[] = [];
    for (let i = 0; i < from.length; i++) {
      // Both are sorted by column, so a positional walk pairs them.
      if (from[i].column !== to[i].column) return null;
      const held = new Set(from[i].keys);
      const wanted = new Set(to[i].keys);
      const add = to[i].keys.filter((key) => !held.has(key));
      const remove = from[i].keys.filter((key) => !wanted.has(key));
      if (add.length === 0 && remove.length === 0) continue;
      const one: WireEqDelta = { column: from[i].column };
      if (add.length > 0) one.add = add;
      if (remove.length > 0) one.remove = remove;
      moved.push(one);
    }
    if (moved.length > 0) delta[key] = moved;
  }
  return delta;
}

/** Apply a delta to the registration the relay holds, or null when it does
 * not fit — a table or a conjunct the base does not have. Null is a resend,
 * never a guess: a membership key set the relay gets wrong under-
 * invalidates, which is the one failure the design does not allow. */
export function applyMembership(
  base: ReadonlyMap<string, WireTableReg>,
  delta: unknown,
): WireRegistration | null {
  if (delta === null || typeof delta !== 'object') return null;
  const out: WireRegistration = {};
  for (const [key, entry] of base) out[key] = entry;
  for (const [key, moved] of Object.entries(delta as Record<string, unknown>)) {
    const entry = out[key];
    if (entry === undefined || !Array.isArray(moved)) return null;
    const dyn = entry.eqDyn;
    if (dyn === undefined) return null;
    const next = new Map(dyn.map((pred) => [pred.column, [...pred.keys]]));
    for (const one of moved as WireEqDelta[]) {
      if (one === null || typeof one !== 'object') return null;
      const held = next.get(one.column);
      if (held === undefined) return null;
      const add = one.add ?? [];
      const remove = one.remove ?? [];
      if (!isStrings(add) || !isStrings(remove)) return null;
      const dropped = new Set(remove);
      const kept = held.filter((value) => !dropped.has(value));
      next.set(one.column, [...new Set([...kept, ...add])].sort());
    }
    out[key] = {
      ...entry,
      eqDyn: [...next].map(([column, keys]) => ({ column, keys })),
    };
  }
  return out;
}
