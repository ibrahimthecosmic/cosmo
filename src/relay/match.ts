// Relay-side matching (specs/relay-matching.md): the registrations apps
// send, one trie per table for the whole database, and the marks one
// committed transaction produces for each connection.
//
// Everything that decides *which* subscriptions a change concerns is the
// client's own code — `TableTrie` and `matchChange`, imported unchanged, so
// the two sides can never disagree about a verdict. What lives here is the
// registry around them: deduplication (N apps running one query cost one
// match), the per-table metadata merged out of the registrations, the
// abort-marker discipline, and the per-connection assembly.
import type { RelationInfo, TransactionChange } from 'postgres';
import type { ColumnMeta } from '../types/metadata.ts';
import { tableKey } from '../client/footprint.ts';
import {
  matchChange,
  type TableInfo,
  type TableReg,
  type WireRowChange,
} from '../client/matcher.ts';
import { TableTrie } from '../client/trie.ts';
import type { DecodedTableReg, WireTableReg } from '../client/registration.ts';
import { floorEntry, registrationKey } from '../client/registration.ts';
import type { WireMark } from '../client/wire.ts';
import { type Parser, parseValue } from '../client/wire.ts';

/** One deduplicated registration on one table: the trie holds its `id`, and
 * `members` are the (connection, subscription) pairs behind it. A dynamic
 * entry (specs/relay-membership.md) registers twice — once with its
 * membership keys, whose members get ordinary marks, and once without them,
 * whose `exposers` get *exposure* marks — and the two dedup independently,
 * so one app's floor may be another's whole registration. */
interface Registered {
  id: number;
  reg: TableReg;
  /** The wire entry this was decoded from, kept so a later membership
   * delta can be applied against it (specs/relay-membership.md "The
   * delta"). It hangs off the deduplicated entry, not off each
   * (connection, subscription), so N apps running one query hold one copy
   * — the same scaling the trie entry itself has. */
  entry: WireTableReg;
  members: Map<number, Set<number>>;
  exposers: Map<number, Set<number>>;
  /** The entry carries membership keys: counted for `/metrics`. */
  dynamic: boolean;
  size: number;
}

/** Everything the relay holds for one table. */
interface TableState {
  trie: TableTrie;
  /** Column metas merged out of every marks-mode registration here. */
  metas: Map<string, ColumnMeta>;
  /** How many registrations declared REPLICA IDENTITY FULL. Drift is the
   * safe side, so one app saying so is enough. */
  fulls: number;
  byKey: Map<string, Registered>;
  byId: Map<number, Registered>;
  /** Connections wanting the row images of this table instead. */
  rows: Map<number, Set<number>>;
  /** `TableInfo` per relation shape, kept so the drift warning fires once
   * and not once per transaction. Cleared whenever the metas change. */
  infos: Map<string, TableInfo>;
  nextId: number;
}

/** One subscription's accumulating verdict inside a transaction. */
interface Buffered {
  neutral: boolean;
  keys: Set<string> | null;
}

/** Ordinary marks and exposure marks accumulate apart: the second is the
 * verdict over the changes the first's membership keys rejected
 * (specs/relay-membership.md). */
type Role = 'mark' | 'expose';
const ROLES: readonly Role[] = ['mark', 'expose'];
type SubBuffer = { mark?: Buffered; expose?: Buffered };
type Buffer = Map<number, Map<number, SubBuffer>>;

function wireMark(sub: number, entry: Buffered, exposure: boolean): WireMark {
  const wire: WireMark = { s: sub, n: entry.neutral };
  if (entry.keys !== null) wire.k = [...entry.keys];
  if (exposure) wire.x = true;
  return wire;
}

/** What one transaction produced for one connection. */
export interface ConnectionMarks {
  marks: WireMark[];
  /** Changes on tables this connection registered in rows mode, in stream
   * order, with the abort markers that discard them. */
  rows: TransactionChange[];
  /** Rows-mode tables whose changes may be missing from this transaction
   * (the relay's `m` marker); the marks-mode ones are already floored. */
  doubtful: { schema: string; table: string }[];
}

export interface MatchCounters {
  registrations: number;
  subscriptions: number;
  /** Registrations carrying membership keys (specs/relay-membership.md). */
  membership: number;
  matched: number;
  marks: number;
  /** Marks that count only while the subscription's key set is in flight. */
  exposures: number;
  floored: number;
  /** Membership swaps applied as a delta, and the ones the relay could not
   * apply and asked for in full (specs/relay-membership.md "The delta"). */
  deltas: number;
  resends: number;
}

type ParsedRow = Record<string, unknown>;

export class MatchRegistry {
  private readonly tables = new Map<string, TableState>();
  /** connection → subscription → epoch, the tables it registered, and the
   * wire entry held for each (shared with the deduplicated registration). */
  private readonly conns = new Map<
    number,
    Map<
      number,
      {
        epoch: number;
        tables: Set<string>;
        entries: Map<string, WireTableReg>;
      }
    >
  >();
  private readonly matching = new Set<number>();
  /** connection → subscription → `table\u0001hash` of every dedup entry it
   * joined, so a deregister finds them without scanning. */
  private readonly holds = new Map<number, Map<number, Set<string>>>();
  /** connection → table → how many of its subscriptions registered it, so
   * "does this connection care about this table" is O(1) per transaction. */
  private readonly reach = new Map<number, Map<string, number>>();
  private readonly parsers: Readonly<Record<number, Parser>>;
  private readonly warn: (message: string) => void;
  readonly counters: MatchCounters = {
    registrations: 0,
    subscriptions: 0,
    membership: 0,
    matched: 0,
    marks: 0,
    deltas: 0,
    resends: 0,
    exposures: 0,
    floored: 0,
  };

  constructor(
    parsers: Readonly<Record<number, Parser>>,
    warn: (message: string) => void,
  ) {
    this.parsers = parsers;
    this.warn = warn;
  }

  /** The connection asked for marks and the relay agreed. */
  enable(conn: number): void {
    this.matching.add(conn);
    this.conns.set(conn, new Map());
  }

  /** Tables with at least one marks-mode registration. */
  get tableCount(): number {
    return this.tables.size;
  }

  private state(key: string): TableState {
    const existing = this.tables.get(key);
    if (existing !== undefined) return existing;
    const created: TableState = {
      trie: new TableTrie(),
      metas: new Map(),
      fulls: 0,
      byKey: new Map(),
      byId: new Map(),
      rows: new Map(),
      infos: new Map(),
      nextId: 1,
    };
    this.tables.set(key, created);
    return created;
  }

  /** Register (or swap) one subscription's tables. A stale epoch is
   * ignored — a `register` overtaken by a newer one on the wire. */
  register(
    conn: number,
    sub: number,
    epoch: number,
    tables: ReadonlyMap<string, DecodedTableReg>,
    entries: Record<string, unknown>,
  ): void {
    const subs = this.conns.get(conn);
    // deno-coverage-ignore-start -- `register` is refused before `hello`,
    // which is what creates the map; the guard is defensive.
    if (subs === undefined) return;
    // deno-coverage-ignore-stop
    const held = subs.get(sub);
    if (held !== undefined) {
      if (held.epoch >= epoch) return;
      this.remove(conn, sub, held.tables);
    }
    const keys = new Set<string>();
    const wire = new Map<string, WireTableReg>();
    for (const [key, decoded] of tables) {
      keys.add(key);
      const state = this.state(key);
      if (decoded.mode === 'rows') {
        const set = state.rows.get(conn) ?? new Set<number>();
        set.add(sub);
        state.rows.set(conn, set);
        continue;
      }
      if (decoded.full) state.fulls++;
      let changed = false;
      for (const [column, meta] of decoded.metas) {
        if (state.metas.has(column)) continue;
        state.metas.set(column, meta);
        changed = true;
      }
      if (changed || decoded.full) state.infos.clear();
      const entry = entries[key] as WireTableReg;
      const join = (
        hash: string,
        reg: TableReg,
        wire: WireTableReg,
        role: 'mark' | 'expose',
      ): void => {
        let registered = state.byKey.get(hash);
        if (registered === undefined) {
          registered = {
            id: state.nextId++,
            reg,
            entry: wire,
            members: new Map(),
            exposers: new Map(),
            dynamic: decoded.floor !== null && role === 'mark',
            size: 0,
          };
          state.byKey.set(hash, registered);
          state.byId.set(registered.id, registered);
          state.trie.set(registered.id, registered.reg);
          this.counters.registrations++;
          if (registered.dynamic) this.counters.membership++;
        }
        const behind = role === 'mark'
          ? registered.members
          : registered.exposers;
        const held = behind.get(conn) ?? new Set<number>();
        held.add(sub);
        behind.set(conn, held);
        registered.size++;
        if (role === 'mark') this.counters.subscriptions++;
        // The hash is what a later deregister finds this entry by.
        const byConn = this.holds.get(conn) ?? new Map<number, Set<string>>();
        const mine = byConn.get(sub) ?? new Set<string>();
        mine.add(`${key}\u0001${hash}`);
        byConn.set(sub, mine);
        this.holds.set(conn, byConn);
      };
      const markKey = registrationKey(key, entry);
      join(markKey, decoded.reg, entry, 'mark');
      // The entry the deduplicated registration holds is the one a delta
      // will be applied to — this app's own when it created the entry,
      // an identical one otherwise.
      wire.set(key, state.byKey.get(markKey)!.entry);
      // The floor, for the window where this subscription's key set is in
      // flight (specs/relay-membership.md "The exposure window").
      if (decoded.floor !== null) {
        join(
          registrationKey(key, floorEntry(entry)),
          decoded.floor,
          floorEntry(entry),
          'expose',
        );
      }
    }
    const reach = this.reach.get(conn) ?? new Map<string, number>();
    for (const key of keys) reach.set(key, (reach.get(key) ?? 0) + 1);
    this.reach.set(conn, reach);
    subs.set(sub, { epoch, tables: keys, entries: wire });
  }

  /** The wire entries this connection's subscription is registered with,
   * and the epoch it holds — what a `register-delta` is applied against
   * (specs/relay-membership.md "The delta"). Rows-mode tables have no
   * entry, which is why a delta naming one does not fit. */
  holding(
    conn: number,
    sub: number,
  ): { epoch: number; entries: ReadonlyMap<string, WireTableReg> } | undefined {
    const found = this.conns.get(conn)?.get(sub);
    return found === undefined
      ? undefined
      : { epoch: found.epoch, entries: found.entries };
  }

  deregister(conn: number, sub: number): void {
    // deno-coverage-ignore-start -- only a matching connection can send a
    // `deregister`, and enabling matching is what creates the map.
    const subs = this.conns.get(conn);
    if (subs === undefined) return;
    // deno-coverage-ignore-stop
    const held = subs.get(sub);
    if (held === undefined) return;
    this.remove(conn, sub, held.tables);
    subs.delete(sub);
  }

  dropConnection(conn: number): void {
    const subs = this.conns.get(conn);
    if (subs !== undefined) {
      for (const [sub, held] of subs) this.remove(conn, sub, held.tables);
    }
    this.conns.delete(conn);
    this.matching.delete(conn);
    this.holds.delete(conn);
    this.reach.delete(conn);
  }

  private remove(conn: number, sub: number, tables: ReadonlySet<string>): void {
    const marks = this.holds.get(conn)?.get(sub);
    // Both exist: `register` counted these very tables for this connection.
    const reach = this.reach.get(conn)!;
    for (const key of tables) {
      const left = reach.get(key)! - 1;
      if (left > 0) reach.set(key, left);
      else reach.delete(key);
      const state = this.tables.get(key);
      // deno-coverage-ignore-start -- a table a subscription registered on
      // always has a state until that subscription leaves it.
      if (state === undefined) continue;
      // deno-coverage-ignore-stop
      const rows = state.rows.get(conn);
      if (rows !== undefined) {
        rows.delete(sub);
        if (rows.size === 0) state.rows.delete(conn);
      }
      if (marks !== undefined) {
        for (const entry of marks) {
          const [table, hash] = entry.split('\u0001');
          if (table !== key) continue;
          const registered = state.byKey.get(hash);
          // deno-coverage-ignore-start -- the entry is removed with the
          // membership that created it.
          if (registered === undefined) continue;
          // deno-coverage-ignore-stop
          const members = registered.members.get(conn);
          if (members?.delete(sub) === true) {
            registered.size--;
            this.counters.subscriptions--;
            if (members.size === 0) registered.members.delete(conn);
          }
          const exposers = registered.exposers.get(conn);
          if (exposers?.delete(sub) === true) {
            registered.size--;
            if (exposers.size === 0) registered.exposers.delete(conn);
          }
          if (registered.size === 0) {
            state.byKey.delete(hash);
            state.byId.delete(registered.id);
            state.trie.delete(registered.id);
            this.counters.registrations--;
            if (registered.dynamic) this.counters.membership--;
          }
        }
      }
      if (state.byId.size === 0 && state.rows.size === 0) {
        this.tables.delete(key);
      }
    }
    this.holds.get(conn)?.delete(sub);
  }

  /** Whether this connection registered the table at all — an empty marks
   * frame still goes out for it, so the app's resume point tracks the
   * stream and an exposed rows-mode query learns something happened. */
  registers(conn: number, key: string): boolean {
    return this.reach.get(conn)?.has(key) === true;
  }

  /** The `TableInfo` for one relation shape: the registrations' metas, plus
   * a string-family meta for every other column of the relation. A
   * synthesized meta makes `valueChanged` compare the two images by their
   * canonical text — equal text is provably the same value, and anything
   * else (an object carrier, a differing text) counts as changed, which is
   * the safe side. */
  private infoFor(state: TableState, relation: RelationInfo): TableInfo {
    const signature = relation.columns.map((column) => column.name).join(',');
    const cached = state.infos.get(signature);
    if (cached !== undefined) return cached;
    const byDbColumn = new Map(state.metas);
    for (const column of relation.columns) {
      if (byDbColumn.has(column.name)) continue;
      byDbColumn.set(column.name, {
        column: column.name,
        pgType: 'text',
        decode: 'string',
        nullable: true,
        auto: false,
        generated: false,
      });
    }
    const info: TableInfo = {
      byDbColumn,
      metaFull: state.fulls > 0,
      warned: false,
      publishable: true,
    };
    state.infos.set(signature, info);
    return info;
  }

  /** Wire text → the values `matchChange` compares, through the driver's
   * own parser for the column's OID — the same function the app's transport
   * uses, so both sides canonicalize identically. */
  private parseRow(
    relation: RelationInfo,
    row: Record<string, unknown> | null,
  ): ParsedRow | null {
    if (row === null) return null;
    const out: ParsedRow = {};
    for (const column of relation.columns) {
      const value = row[column.name];
      out[column.name] = typeof value === 'string'
        ? parseValue(this.parsers, column.type, value)
        : value;
    }
    return out;
  }

  /** Match one committed transaction. Returns the marks (and the rows-mode
   * changes) for every connection the transaction concerns; connections it
   * does not concern are absent. */
  match(
    changes: readonly TransactionChange[],
    doubtful: Iterable<string>,
    xid: number,
  ): Map<number, ConnectionMarks> {
    // Per (sub)xid, per connection, per subscription — the abort-marker
    // discipline of specs/subscriptions.md "Commit discipline", applied
    // here because the app never sees these changes.
    const buffers = new Map<number, Buffer>();
    const rows = new Map<number, TransactionChange[]>();
    const bufferFor = (xid: number) => {
      const existing = buffers.get(xid);
      if (existing !== undefined) return existing;
      const created: Buffer = new Map();
      buffers.set(xid, created);
      return created;
    };
    const mark = (
      buffer: Buffer,
      conn: number,
      sub: number,
      role: Role,
      neutral: boolean,
      key: string | undefined,
    ) => {
      const byConn = buffer.get(conn) ?? new Map<number, SubBuffer>();
      buffer.set(conn, byConn);
      const held = byConn.get(sub) ?? {};
      byConn.set(sub, held);
      const entry = held[role];
      if (entry === undefined) {
        held[role] = {
          neutral,
          keys: key === undefined ? null : new Set([key]),
        };
        return;
      }
      entry.neutral = entry.neutral && neutral;
      if (key === undefined) entry.keys = null;
      else entry.keys?.add(key);
    };
    /** Doubt: every subscription registered on the table, at the floor.
     * Exposure entries are skipped — their subscriptions hold an ordinary
     * registration on the same table, which this already marks. */
    const floor = (buffer: Buffer, state: TableState) => {
      this.counters.floored++;
      for (const registered of state.byId.values()) {
        for (const [conn, subs] of registered.members) {
          for (const sub of subs) {
            mark(buffer, conn, sub, 'mark', false, undefined);
          }
        }
      }
    };
    /** A change every connection that asked for this table's rows keeps. */
    const forward = (change: TransactionChange, key: string) => {
      for (const conn of this.tables.get(key)?.rows.keys() ?? []) {
        const list = rows.get(conn) ?? [];
        list.push(change);
        rows.set(conn, list);
      }
    };

    for (const change of changes) {
      if (change.command === 'abort') {
        buffers.delete(change.xid);
        // The app's own buffer needs the marker for its rows-mode changes.
        for (const list of rows.values()) list.push(change);
        continue;
      }
      if (change.command === 'truncate') {
        const buffer = bufferFor(change.xid);
        const byConn = new Map<number, RelationInfo[]>();
        for (const relation of change.relations) {
          const key = tableKey(relation.schema, relation.table);
          const state = this.tables.get(key);
          if (state === undefined) continue;
          floor(buffer, state);
          // A rows-mode watcher sees the truncate of its own tables only —
          // the marks-mode ones are already in its marks.
          for (const conn of state.rows.keys()) {
            const list = byConn.get(conn) ?? [];
            list.push(relation);
            byConn.set(conn, list);
          }
        }
        for (const [conn, relations] of byConn) {
          const list = rows.get(conn) ?? [];
          list.push({ ...change, relations });
          rows.set(conn, list);
        }
        continue;
      }
      const key = tableKey(change.relation.schema, change.relation.table);
      forward(change, key);
      const state = this.tables.get(key);
      if (state === undefined || state.byId.size === 0) continue;
      this.counters.matched++;
      const info = this.infoFor(state, change.relation);
      const parsed: WireRowChange = {
        command: change.command,
        row: this.parseRow(change.relation, change.row),
        old: this.parseRow(change.relation, change.old),
        relation: change.relation,
        xid: change.xid,
      };
      const neutral = new Set<number>();
      const keyed = new Map<number, string>();
      const ids = matchChange(
        state.trie.route(info, parsed),
        info,
        parsed,
        this.warn,
        neutral,
        keyed,
      );
      if (ids.length === 0) continue;
      const buffer = bufferFor(change.xid);
      // Ordinary marks first, then the exposure side — which takes only the
      // subscriptions the ordinary side did not already answer for this
      // change (specs/relay-membership.md). A change the membership keys
      // accept matches the floor too, so without that the relay would say
      // everything twice; with it, an exposure mark is exactly the part the
      // app would add while its key set is in flight.
      const answered = new Set<string>();
      for (const id of ids) {
        const registered = state.byId.get(id)!;
        const isNeutral = neutral.has(id);
        const row = keyed.get(id);
        for (const [conn, subs] of registered.members) {
          for (const sub of subs) {
            mark(buffer, conn, sub, 'mark', isNeutral, row);
            answered.add(`${conn}:${sub}`);
          }
        }
      }
      for (const id of ids) {
        const registered = state.byId.get(id)!;
        if (registered.exposers.size === 0) continue;
        const isNeutral = neutral.has(id);
        const row = keyed.get(id);
        for (const [conn, subs] of registered.exposers) {
          for (const sub of subs) {
            if (answered.has(`${conn}:${sub}`)) continue;
            mark(buffer, conn, sub, 'expose', isNeutral, row);
          }
        }
      }
    }

    const doubtfulRows = new Map<number, { schema: string; table: string }[]>();
    for (const key of doubtful) {
      const state = this.tables.get(key);
      if (state === undefined) continue;
      floor(bufferFor(xid), state);
      const dot = key.indexOf('.');
      const named = { schema: key.slice(0, dot), table: key.slice(dot + 1) };
      for (const conn of state.rows.keys()) {
        const list = doubtfulRows.get(conn) ?? [];
        list.push(named);
        doubtfulRows.set(conn, list);
      }
    }

    const out = new Map<number, ConnectionMarks>();
    const forConn = (conn: number): ConnectionMarks => {
      const existing = out.get(conn);
      if (existing !== undefined) return existing;
      const created: ConnectionMarks = { marks: [], rows: [], doubtful: [] };
      out.set(conn, created);
      return created;
    };
    // Subtransactions of one commit merge exactly as the app would merge
    // them, per role: a subscription's ordinary verdict and its exposure
    // verdict are two separate accumulations over two sets of changes.
    const merged = new Map<number, Map<number, SubBuffer>>();
    for (const buffer of buffers.values()) {
      for (const [conn, subs] of buffer) {
        const byConn = merged.get(conn) ?? new Map<number, SubBuffer>();
        merged.set(conn, byConn);
        for (const [sub, held] of subs) {
          const into = byConn.get(sub) ?? {};
          byConn.set(sub, into);
          for (const role of ROLES) {
            const entry = held[role];
            if (entry === undefined) continue;
            const existing = into[role];
            if (existing === undefined) {
              into[role] = { neutral: entry.neutral, keys: entry.keys };
              continue;
            }
            existing.neutral = existing.neutral && entry.neutral;
            if (entry.keys === null || existing.keys === null) {
              existing.keys = null;
            } else existing.keys = new Set([...existing.keys, ...entry.keys]);
          }
        }
      }
    }
    for (const [conn, subs] of merged) {
      const target = forConn(conn);
      for (const [sub, held] of subs) {
        if (held.mark !== undefined) {
          target.marks.push(wireMark(sub, held.mark, false));
          this.counters.marks++;
        }
        if (held.expose === undefined) continue;
        target.marks.push(wireMark(sub, held.expose, true));
        this.counters.marks++;
        this.counters.exposures++;
      }
    }
    // Every entry in `rows` was created by pushing a change into it.
    for (const [conn, list] of rows) forConn(conn).rows = list;
    for (const [conn, list] of doubtfulRows) forConn(conn).doubtful = list;
    return out;
  }

  /** `/metrics`: connections in matching mode. */
  get matchingConnections(): number {
    return this.matching.size;
  }
}
