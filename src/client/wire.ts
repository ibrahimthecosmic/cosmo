// The relay wire (specs/relay.md "The wire"): JSON text frames over a
// WebSocket, shared by `cosmo relay` (src/relay/) and the client's relay
// transport (src/client/relay.ts). Values travel as pgoutput text plus the
// column's type OID; the app decodes them through its own driver instance's
// parsers, so replication-decoded values and query parameters come from the
// same type configuration by construction ("Parser parity"). Runtime-agnostic
// and pure — the unit suite pins the round trip.
import type { ColumnInfo, RelationInfo, TransactionChange } from 'postgres';
import type { WireMembershipDelta, WireRegistration } from './registration.ts';
import { parseLsn } from './replicas.ts';
import { keepText } from './matcher.ts';

export { parseLsn };

/** The WebSocket subprotocol every frame below belongs to. */
export const SUBPROTOCOL = 'cosmo-relay.1';

/** The bearer token rides the upgrade request as a second subprotocol entry
 * (`cosmo-relay-token.<base64url>`): the one header every WebSocket client
 * — Node's, Deno's, a worker's — lets a caller set. HTTP endpoints take the
 * same token as `Authorization: Bearer`. */
export const TOKEN_PROTOCOL_PREFIX = 'cosmo-relay-token.';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** The table `subscription-setup` installs beside a schema's partitioned
 * models (B247, `src/cli/marks.ts`): each insert is a whole-table mark on
 * the table its row names — a partition truncated, detached, attached or
 * dropped, which the stream never carries itself. */
export const MARKS_TABLE = '__cosmo_marks';

/** The table one change marks whole, when it is an insert into a marks
 * table; undefined for every other change. Text or parsed, the two name
 * columns are strings. */
export function markOf(
  change: TransactionChange,
): { schema: string; table: string } | undefined {
  if (change.command !== 'insert' || change.relation.table !== MARKS_TABLE) {
    return undefined;
  }
  const row = change.row as Record<string, unknown>;
  return {
    schema: row.schema_name as string,
    table: row.table_name as string,
  };
}

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(
    /=+$/,
    '',
  );
}

function fromBase64url(text: string): string | null {
  const padded = text.replaceAll('-', '+').replaceAll('_', '/') +
    '='.repeat((4 - text.length % 4) % 4);
  try {
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return decoder.decode(bytes);
  } catch {
    return null;
  }
}

/** The subprotocol entry carrying `token`. */
export function tokenProtocol(token: string): string {
  return TOKEN_PROTOCOL_PREFIX + base64url(encoder.encode(token));
}

/** The token a `Sec-WebSocket-Protocol` list carries, or null. */
export function tokenFromProtocols(
  protocols: readonly string[],
): string | null {
  for (const entry of protocols) {
    if (entry.startsWith(TOKEN_PROTOCOL_PREFIX)) {
      return fromBase64url(entry.slice(TOKEN_PROTOCOL_PREFIX.length));
    }
  }
  return null;
}

/** `X/XXXXXXXX`, the server's spelling. */
export function formatLsn(lsn: bigint): string {
  const high = (lsn >> 32n).toString(16).toUpperCase();
  const low = (lsn & 0xffffffffn).toString(16).toUpperCase();
  return `${high}/${low}`;
}

// ---------------------- frames ----------------------

export interface HelloFrame {
  t: 'hello';
  /** Commit LSN of the last frame applied, null for a first connect. */
  since: string | null;
  /** `schema.table` names the app watches now. */
  watch: string[];
  /** Asks the relay to match this connection's registrations and send marks
   * instead of rows (specs/relay-matching.md); absent is `tx` mode. */
  matching?: boolean;
  /** Type OIDs the app's driver parses with the caller's own `types`. Any
   * entry refuses matching for this connection — the two sides would
   * canonicalize values differently ("The one way parity could break"). */
  overrides?: number[];
  /** Asks the relay to take membership keys (`eqDyn`) and answer exposure
   * marks for them (specs/relay-membership.md). Unanswered means the app
   * keeps those tables in rows mode, which is what relay-matching.md
   * shipped. */
  membership?: boolean;
  /** Asks the relay to take `register-delta` frames — a membership swap
   * expressed as the keys that moved (specs/relay-membership.md "The
   * delta", B43). Unanswered means every swap re-sends the key set.
   *
   * The wire is uncompressed and cannot uniformly be otherwise: `ws` has
   * `perMessageDeflate` (off by default since ws 7) and Deno's
   * `upgradeWebSocket` has no equivalent, so a saving available on one
   * listener and not the other is not a saving cosmo can rely on. */
  deltas?: boolean;
  /** Every registration the app holds, by subscription id: a reconnecting
   * relay holds nothing for it, and `ready` acknowledges the lot. */
  regs?: Record<string, WireRegistration>;
}
export interface WatchFrame {
  t: 'watch';
  add: string[];
  remove: string[];
}
/** A subscription's registration, new or swapped. `epoch` increases per
 * subscription; the relay ignores a stale one. */
export interface RegisterFrame {
  t: 'register';
  sub: number;
  epoch: number;
  tables: WireRegistration;
}
/** The same swap, said as what moved (specs/relay-membership.md "The
 * delta"). `base` is the hash of the key sets it was diffed against; the
 * relay applies it only against exactly those, and asks for the whole
 * registration otherwise. Everything but the keys is unchanged by
 * construction — the app sends a full `register` when anything else moves. */
export interface RegisterDeltaFrame {
  t: 'register-delta';
  sub: number;
  epoch: number;
  base: string;
  tables: WireMembershipDelta;
}
export interface DeregisterFrame {
  t: 'deregister';
  sub: number;
}
export type ClientFrame =
  | HelloFrame
  | WatchFrame
  | RegisterFrame
  | RegisterDeltaFrame
  | DeregisterFrame;

export interface ReadyFrame {
  t: 'ready';
  /** Every frame after `since` is about to be replayed; false when the app
   * has to treat everything it holds as stale. */
  resumed: boolean;
  slot: string;
  position: string;
  /** The relay matches this connection's registrations (it asked, and the
   * relay can). False or absent means `tx` mode: the app matches. */
  matching?: boolean;
  /** The relay takes membership keys for this connection
   * (specs/relay-membership.md). Absent — an older relay, or one not
   * matching at all — keeps those tables in rows mode. */
  membership?: boolean;
  /** The relay takes `register-delta` frames. Absent — an older relay —
   * means every membership swap carries its whole key set. */
  deltas?: boolean;
  /** The relay's heartbeat in ms (B197): it writes a frame at least this
   * often, so three intervals of silence mean the link stopped delivering.
   * Absent — an older relay — leaves the client without that check. */
  heartbeat?: number;
}
/** A registration took effect at `position`; the subscription's first read
 * waits for it (specs/relay-matching.md "the registration
 * acknowledgement"). */
export interface RegisteredFrame {
  t: 'registered';
  sub: number;
  epoch: number;
  position: string;
}
/** A delta did not fit what the relay holds, so it holds nothing new for
 * this subscription and the app must send the registration in full. The
 * app is still inside its exposure window when this arrives — the window
 * closes on `registered`, which this frame is not — so the interval is
 * over-invalidated, never under. */
export interface ResendFrame {
  t: 'resend';
  sub: number;
  reason: string;
}
export interface WatchingFrame {
  t: 'watching';
  /** The position at which the new watch set took effect. */
  position: string;
}
export interface PositionFrame {
  t: 'position';
  lsn: string;
}
export interface ResetFrame {
  t: 'reset';
  reason: string;
  /** Where history restarts — the app's next `since`. */
  position: string;
}
/** The relay's own replication stream is down (specs/relay-ha.md
 * "Demotion"): nothing it watches can be invalidated until the stream is
 * back, so the app reports one outage and its read cache stops admitting.
 * `position` is the head at the stall — everything up to it was decoded and
 * fanned out, so it advances the resume point like a `position` frame. */
export interface StalledFrame {
  t: 'stalled';
  reason: string;
  position: string;
}
/** The stall ended with history intact: an ordinary reconnect's `resumed:
 * true`, without a reconnect. A stall that ended with history *lost* sends
 * `reset` instead. */
export interface StreamingFrame {
  t: 'streaming';
  position: string;
}

/** pgoutput text, SQL null; an unchanged TOASTed column is null here and
 * listed by index in `unchanged`. */
export type WireValue = string | null;

export interface WireRelation {
  schema: string;
  table: string;
  columns: { name: string; type: number; atttypmod: number }[];
  /** Replica-identity column names. */
  keys: string[];
}

export type WireChange =
  | { c: 'i'; r: string; xid: number; row: WireValue[]; unchanged?: number[] }
  | {
    c: 'u';
    r: string;
    xid: number;
    row: WireValue[];
    old: WireValue[] | null;
    unchanged?: number[];
  }
  | { c: 'd'; r: string; xid: number; old: WireValue[] | null }
  | { c: 't'; r: string[]; xid: number }
  | { c: 'a'; xid: number }
  /** "Changes to this table may be missing from this frame": the relay's
   * watch set widened onto the table while this (streamed) transaction was
   * already in flight, so its earlier changes were never decoded. The app
   * marks every query on the table stale, as it would for a truncate. */
  | { c: 'm'; schema: string; table: string; xid: number };

export interface TxFrame {
  t: 'tx';
  /** The top-level xid — what the snapshot test compares. */
  xid: number;
  /** Commit end LSN, the resume key. */
  lsn: string;
  /** Commit timestamp, ms since the epoch. */
  date: number;
  /** Per frame, keyed by an id local to the frame. */
  relations: Record<string, WireRelation>;
  changes: WireChange[];
}

/** One subscription's verdict on one transaction: it may need a refresh,
 * whether the change provably left its root count alone, and — when every
 * change behind the mark named a row its page holds — the keys of those
 * rows (specs/subscriptions.md "Keyed refresh"). */
export interface WireMark {
  s: number;
  n: boolean;
  k?: string[];
  /** An *exposure* mark (specs/relay-membership.md): the change matched the
   * subscription's static conjuncts but not its membership keys, so it
   * counts only while that subscription's key set is in flight. The app
   * drops it otherwise. */
  x?: true;
}

/** One committed transaction as a matching-mode connection sees it: the
 * marks the relay computed, plus the row images of any table this
 * connection registered in rows mode, so the app's own matcher can finish
 * the job in the same per-xid buffer. */
export interface MarksFrame {
  t: 'marks';
  xid: number;
  lsn: string;
  date: number;
  marks: WireMark[];
  relations?: Record<string, WireRelation>;
  changes?: WireChange[];
}

export type ServerFrame =
  | ReadyFrame
  | RegisteredFrame
  | ResendFrame
  | WatchingFrame
  | PositionFrame
  | ResetFrame
  | StalledFrame
  | StreamingFrame
  | TxFrame
  | MarksFrame;

/** The `tx`-shaped half of a marks frame — what `decodeTx` takes. */
export function rowsOf(frame: MarksFrame): TxFrame {
  return {
    t: 'tx',
    xid: frame.xid,
    lsn: frame.lsn,
    date: frame.date,
    relations: frame.relations ?? {},
    changes: frame.changes ?? [],
  };
}

/** A frame off the wire, or null when the text is not one. */
export function parseFrame<F extends { t: string }>(text: string): F | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (
    parsed === null || typeof parsed !== 'object' ||
    typeof (parsed as { t?: unknown }).t !== 'string'
  ) {
    return null;
  }
  return parsed as F;
}

// ---------------------- encoding (relay side) ----------------------

/** What a committed transaction needs to become a frame. */
export interface TxHeader {
  xid: number;
  lsn: string;
  date: Date;
}

type RawRow = Record<string, unknown>;

function values(
  relation: RelationInfo,
  row: RawRow,
): { row: WireValue[]; unchanged: number[] } {
  const out: WireValue[] = [];
  const unchanged: number[] = [];
  relation.columns.forEach((column, index) => {
    const value = row[column.name];
    if (value === undefined) {
      unchanged.push(index);
      out.push(null);
    } else {
      out.push(value === null ? null : String(value));
    }
  });
  return { row: out, unchanged };
}

/** Build the frame for one committed transaction from the fork's raw
 * (`subscribe_raw`) changes. `doubtful` names tables whose changes may be
 * missing (see `WireChange` 'm'). */
export function encodeTx(
  header: TxHeader,
  changes: readonly TransactionChange[],
  doubtful: Iterable<{ schema: string; table: string }> = [],
): TxFrame {
  const ids = new Map<RelationInfo, string>();
  const relations: Record<string, WireRelation> = {};
  const idOf = (relation: RelationInfo): string => {
    let id = ids.get(relation);
    if (id === undefined) {
      id = String(ids.size + 1);
      ids.set(relation, id);
      relations[id] = {
        schema: relation.schema,
        table: relation.table,
        columns: relation.columns.map(({ name, type, atttypmod }) => ({
          name,
          type,
          atttypmod,
        })),
        keys: relation.keys.map((column) => column.name),
      };
    }
    return id;
  };
  const out: WireChange[] = [];
  for (const change of changes) {
    switch (change.command) {
      case 'abort':
        out.push({ c: 'a', xid: change.xid });
        break;
      case 'truncate':
        out.push({
          c: 't',
          r: change.relations.map(idOf),
          xid: change.xid,
        });
        break;
      case 'insert': {
        const r = idOf(change.relation);
        const { row, unchanged } = values(change.relation, change.row);
        out.push(
          unchanged.length === 0
            ? { c: 'i', r, xid: change.xid, row }
            : { c: 'i', r, xid: change.xid, row, unchanged },
        );
        break;
      }
      case 'update': {
        const r = idOf(change.relation);
        const { row, unchanged } = values(change.relation, change.row);
        const old = change.old === null
          ? null
          : values(change.relation, change.old).row;
        out.push(
          unchanged.length === 0
            ? { c: 'u', r, xid: change.xid, row, old }
            : { c: 'u', r, xid: change.xid, row, old, unchanged },
        );
        break;
      }
      case 'delete': {
        const r = idOf(change.relation);
        out.push({
          c: 'd',
          r,
          xid: change.xid,
          old: change.row === null
            ? null
            : values(change.relation, change.row).row,
        });
        break;
      }
    }
  }
  for (const { schema, table } of doubtful) {
    out.push({ c: 'm', schema, table, xid: header.xid });
  }
  return {
    t: 'tx',
    xid: header.xid,
    lsn: header.lsn,
    date: header.date.getTime(),
    relations,
    changes: out,
  };
}

/** The `schema.table` names a frame touches — what per-connection filtering
 * intersects with a watch set. */
export function frameTables(frame: TxFrame): Set<string> {
  const tables = new Set<string>();
  for (const relation of Object.values(frame.relations)) {
    tables.add(`${relation.schema}.${relation.table}`);
  }
  for (const change of frame.changes) {
    if (change.c === 'm') tables.add(`${change.schema}.${change.table}`);
  }
  return tables;
}

// ---------------------- decoding (app side) ----------------------

/** A driver parser as `sql.options.parsers` holds it: array parsers are
 * flagged and take the text without its leading brace, exactly as the
 * driver's own row decoding hands it to them. */
export type Parser = ((text: string) => unknown) & { array?: boolean };

export function parseValue(
  parsers: Readonly<Record<number, Parser>>,
  oid: number,
  text: string,
): unknown {
  const parser = parsers[oid];
  if (parser === undefined) return text;
  return parser.array === true ? parser(text.slice(1)) : parser(text);
}

/** One raw (`subscribe_raw`) row, keyed by column name, parsed through
 * `parsers`: null and undefined (an unchanged TOASTed column) pass. */
function parseRow(
  parsers: Readonly<Record<number, Parser>>,
  relation: RelationInfo,
  row: Readonly<Record<string, unknown>>,
): RawRow {
  const out: RawRow = {};
  for (const column of relation.columns) {
    const value = row[column.name];
    out[column.name] = typeof value === 'string'
      ? parseValue(parsers, column.type, value)
      : value;
  }
  return out;
}

/** A raw change as the fork delivers it without `subscribe_raw`, values
 * parsed through `parsers` — the one decode both the direct stream and the
 * relay's own matching run. An update's two images keep their wire text
 * beside (`matcher.ts#keepText`, backlog B101). */
export function parseChange(
  change: TransactionChange,
  parsers: Readonly<Record<number, Parser>>,
): TransactionChange {
  if (change.command === 'abort' || change.command === 'truncate') {
    return change;
  }
  const { relation } = change;
  const row = change.row === null
    ? null
    : parseRow(parsers, relation, change.row);
  const old = change.old === null
    ? null
    : parseRow(parsers, relation, change.old);
  if (old !== null && row !== null) keepText(old, change.old!, change.row!);
  return { ...change, row, old } as TransactionChange;
}

/** `parseChange` over a transaction's change iterable, lazily — the fork's
 * backpressure and the consumer's ack still ride the one iteration. */
export async function* parseChanges(
  changes: AsyncIterable<TransactionChange>,
  parsers: Readonly<Record<number, Parser>>,
): AsyncIterable<TransactionChange> {
  for await (const change of changes) yield parseChange(change, parsers);
}

function decodeRow(
  parsers: Readonly<Record<number, Parser>>,
  relation: RelationInfo,
  row: readonly WireValue[],
  unchanged: readonly number[] | undefined,
): { parsed: RawRow; text: Record<string, WireValue | undefined> } {
  const parsed: RawRow = {};
  const text: Record<string, WireValue | undefined> = {};
  const toasted = unchanged === undefined ? undefined : new Set(unchanged);
  relation.columns.forEach((column, index) => {
    if (toasted?.has(index)) {
      parsed[column.name] = undefined;
      text[column.name] = undefined;
      return;
    }
    const value = row[index];
    text[column.name] = value;
    parsed[column.name] = value === null
      ? null
      : parseValue(parsers, column.type, value);
  });
  return { parsed, text };
}

/** The fork's `TransactionChange` shapes back out of a frame, values parsed
 * through `parsers` — what `LiveEngine.consume` takes. */
export function decodeTx(
  frame: TxFrame,
  parsers: Readonly<Record<number, Parser>>,
): TransactionChange[] {
  const relations = new Map<string, RelationInfo>();
  for (const [id, wire] of Object.entries(frame.relations)) {
    const keys = new Set(wire.keys);
    const columns: ColumnInfo[] = wire.columns.map((column) => ({
      key: keys.has(column.name) ? 1 : 0,
      name: column.name,
      type: column.type,
      atttypmod: column.atttypmod,
    }));
    relations.set(id, {
      schema: wire.schema,
      table: wire.table,
      columns,
      keys: columns.filter((column) => column.key === 1),
    });
  }
  const relation = (id: string): RelationInfo => {
    const found = relations.get(id);
    if (found === undefined) {
      throw new Error(`cosmo relay: frame references unknown relation ${id}`);
    }
    return found;
  };
  const out: TransactionChange[] = [];
  for (const change of frame.changes) {
    switch (change.c) {
      case 'a':
        out.push({ command: 'abort', xid: change.xid });
        break;
      case 't':
        out.push({
          command: 'truncate',
          relations: change.r.map(relation),
          cascade: false,
          restartIdentity: false,
          xid: change.xid,
        });
        break;
      case 'm':
        // Doubt on a whole table travels as a truncate of a relation with no
        // columns: the engine's truncate path marks every query on the table
        // and reads nothing else.
        out.push({
          command: 'truncate',
          relations: [{
            schema: change.schema,
            table: change.table,
            columns: [],
            keys: [],
          }],
          cascade: false,
          restartIdentity: false,
          xid: change.xid,
        });
        break;
      case 'i': {
        const rel = relation(change.r);
        out.push({
          command: 'insert',
          row: decodeRow(parsers, rel, change.row, change.unchanged).parsed,
          old: null,
          relation: rel,
          xid: change.xid,
        });
        break;
      }
      case 'u': {
        const rel = relation(change.r);
        const row = decodeRow(parsers, rel, change.row, change.unchanged);
        const old = change.old === null
          ? null
          : decodeRow(parsers, rel, change.old, undefined);
        // Level 2 compares the images' wire text (backlog B101).
        if (old !== null) keepText(old.parsed, old.text, row.text);
        out.push({
          command: 'update',
          row: row.parsed,
          old: old === null ? null : old.parsed,
          relation: rel,
          xid: change.xid,
        });
        break;
      }
      case 'd': {
        const rel = relation(change.r);
        out.push({
          command: 'delete',
          row: change.old === null
            ? null
            : decodeRow(parsers, rel, change.old, undefined).parsed,
          old: null,
          relation: rel,
          xid: change.xid,
        });
        break;
      }
    }
  }
  return out;
}
