// The relay core (specs/relay.md "Step 2"): one durable slot's transaction
// stream, decoded once, fanned out to the app instances whose watch sets a
// transaction touches. Knows tables, never queries — the trie, share groups
// and refresh logic stay in each app. Runtime-agnostic: the listener that
// feeds it sockets and HTTP requests lives in src/runtime/serve.ts, the
// replication stream in src/cli/relay.ts, and the unit suite drives it with
// fakes of both.
import type {
  SubscribeInfo,
  TransactionChange,
  TransactionInfo,
} from 'postgres';
import {
  type DeregisterFrame,
  encodeTx,
  formatLsn,
  frameTables,
  type HelloFrame,
  markOf,
  MARKS_TABLE,
  type MarksFrame,
  parseFrame,
  parseLsn,
  type Parser,
  type PositionFrame,
  type ReadyFrame,
  type RegisterDeltaFrame,
  type RegisteredFrame,
  type RegisterFrame,
  type ResendFrame,
  type ResetFrame,
  type StalledFrame,
  type StreamingFrame,
  SUBPROTOCOL,
  tokenFromProtocols,
  type WatchFrame,
  type WatchingFrame,
} from '../client/wire.ts';
import {
  applyMembership,
  decodeRegistration,
  membershipHash,
  type WireRegistration,
} from '../client/registration.ts';
import { type MatchCounters, MatchRegistry } from './match.ts';
import { newInstance, type Peer } from './preference.ts';
import {
  PROMETHEUS_CONTENT_TYPE,
  renderPrometheus,
  wantsPrometheus,
} from './prometheus.ts';
import {
  clearTimeout,
  monotonicNow,
  setTimeout,
  wallNow,
} from '../runtime/timers.ts';

/** What the core needs from a WebSocket, on either runtime. */
export interface RelaySocket {
  send(text: string): void;
  close(code: number, reason: string): void;
  /** Bytes queued for the wire and not yet written — the backlog. */
  readonly bufferedAmount: number;
}

/** The core's half of one accepted socket: the adapter forwards text frames
 * and the close. */
export interface SocketHandlers {
  message(text: string): void;
  closed(): void;
}

export interface RelayOptions {
  /** The slot's name, reported in `ready` and `/healthz`. */
  slot: string;
  /** The shared secret; null runs without authentication (loopback only —
   * the CLI enforces that). */
  token: string | null;
  /** Replay buffer cap in bytes of frame text. */
  replayBytes: number;
  /** Per-connection unsent backlog cap in bytes. */
  socketBytes: number;
  /** What one transaction may buffer, in bytes of change (B330): past it
   * the relay keeps none of its rows and sends its tables as whole-table
   * marks — a transaction past V8's string limit used to throw at encode,
   * pin the slot and replay forever. Default 4 MiB. */
  txBytes?: number;
  /** Quiet time after a withheld transaction before a `position` frame
   * tells a connection where the stream is (default 5000). */
  positionDelayMs?: number;
  /** The heartbeat (B197): a connection that has been sent nothing for this
   * long gets a `position` frame, so the app can tell a quiet relay from a
   * link that stopped delivering — `ready` announces it, and an app that
   * hears nothing for three of them drops the connection and reconnects
   * (default 5000). */
  heartbeatMs?: number;
  /** How long a table nobody watches any more keeps being decoded, so a
   * connection that comes straight back resumes instead of resetting
   * (default 30000). */
  lingerMs?: number;
  /** How long after start every table is decoded and buffered, whoever is
   * connected: the slot's retained transactions stream in at once, while
   * the apps take their reconnect backoff to come back and say what they
   * watch (default 2000 — twice the client's backoff cap). */
  graceMs?: number;
  /** One line per lifecycle event, never per transaction. */
  log: (line: string) => void;
  /** The driver's parser table, for relay-side matching: a wire value is
   * canonicalized through the same `parseValue` + `normalizeEq` the app
   * uses (specs/relay-matching.md). Absent refuses matching, which is what
   * the unit fakes want. */
  parsers?: Readonly<Record<number, Parser>>;
  /** Hand the slot back and stand by (specs/relay-ha.md "Step-down"): what
   * `POST /v1/step-down` calls. Absent — no `--ha` — makes the endpoint a
   * 409, because a process with no acquisition loop that stepped down
   * would leave the database with no relay at all. False answers the same
   * 409: the caller found no stream to give up after all. */
  stepDown?: (reason: string) => boolean;
  /** This process's instance id in the set (specs/relay-ha.md "Preference
   * and failback"): what its sessions advertise and what peers name it by.
   * Drawn here when absent, so the unit fakes need none. */
  instance?: string;
  /** Its priority among the set: higher wins, equal is no preference
   * (default 0). Reported; the supervisor acts on it. */
  priority?: number;
}

export interface HttpRequest {
  method: string;
  path: string;
  /** The `Authorization` header, if any. */
  authorization: string | null;
  /** The `Accept` header, if any: a scraper asking for `text/plain` gets
   * `/metrics` as a Prometheus exposition instead of JSON. */
  accept?: string | null;
  /** `Sec-WebSocket-Protocol` entries of an upgrade request. */
  protocols: readonly string[];
  upgrade: boolean;
}

export type Route =
  | {
    kind: 'response';
    status: number;
    body: string;
    /** `application/json` when absent. */
    contentType?: string;
  }
  /** Accept the upgrade, selecting `protocol`. */
  | { kind: 'upgrade'; protocol: string };

/** `POST /v1/clients/<id>/disconnect` — the kick endpoint over
 * `Relay.disconnect`. */
const KICK = /^\/v1\/clients\/(\d+)\/disconnect$/;

interface Connection {
  id: number;
  socket: RelaySocket;
  watch: Set<string>;
  /** `hello` received. */
  ready: boolean;
  /** The relay matches this connection's registrations and sends marks
   * (specs/relay-matching.md); false is the `tx` mode of relay.md. */
  matching: boolean;
  /** The connection asked for `register-delta` frames and the relay agreed
   * (specs/relay-membership.md "The delta"). */
  deltas: boolean;
  since: bigint | null;
  /** Commit LSN of the last `tx` frame written. */
  sent: bigint | null;
  /** When the last frame of any kind was written (ms). */
  lastSent: number;
  /** A transaction was withheld since the last frame. */
  behind: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** The heartbeat's timer, from `ready` until the connection goes. */
  beat: ReturnType<typeof setTimeout> | undefined;
  connectedAt: number;
}

/** One table's place in the decode union: how many connections watch it,
 * and the position from which every committed transaction has carried its
 * changes (a frame after `since` is complete for the table). */
interface Watched {
  count: number;
  since: bigint;
  /** Nobody watches it any more; decoding stops when this fires. */
  linger: ReturnType<typeof setTimeout> | undefined;
}

interface Entry {
  lsn: bigint;
  text: string;
  tables: Set<string>;
}

/** The most recent committed frames, oldest evicted first, bounded by
 * bytes. `base` is the position history starts after: the last evicted
 * frame's LSN, else the stream's start position. */
export class ReplayBuffer {
  private readonly entries: Entry[] = [];
  private readonly cap: number;
  bytes = 0;
  base: bigint;

  constructor(cap: number, base: bigint) {
    this.cap = cap;
    this.base = base;
  }

  get floor(): bigint | null {
    return this.entries.length === 0 ? null : this.entries[0].lsn;
  }

  get head(): bigint | null {
    return this.entries.length === 0
      ? null
      : this.entries[this.entries.length - 1].lsn;
  }

  get frames(): number {
    return this.entries.length;
  }

  push(entry: Entry): void {
    this.entries.push(entry);
    this.bytes += entry.text.length;
    while (this.bytes > this.cap && this.entries.length > 0) {
      const evicted = this.entries.shift()!;
      this.bytes -= evicted.text.length;
      this.base = evicted.lsn;
    }
  }

  /** Every retained frame committed after `since`, in commit order. */
  after(since: bigint): Entry[] {
    let start = this.entries.length;
    while (start > 0 && this.entries[start - 1].lsn > since) start--;
    return this.entries.slice(start);
  }

  /** History restarts at `base` (the slot was recreated). */
  clear(base: bigint): void {
    this.entries.length = 0;
    this.bytes = 0;
    this.base = base;
  }
}

export interface RelayMetrics {
  /** `standby` until this process takes the slot, and again after it loses
   * it (specs/relay-ha.md). Without `--ha` it is `leader` from start. */
  role: 'leader' | 'standby';
  /** When the current role began (ms). */
  roleSince: number;
  /** The pid the acquisition poll last saw holding the slot; null when the
   * slot is free, unknown, or this process holds it. */
  leaderPid: number | null;
  promotions: number;
  demotions: number;
  /** Times this relay's own stream dropped under connections that were
   * told (`stalled`). */
  stalls: number;
  /** The instance id this process advertises (specs/relay-ha.md
   * "Preference and failback"). */
  instance: string;
  /** Its priority among the set; 0 is the default and no preference. */
  priority: number;
  /** The other relays the last poll saw in `pg_stat_activity`. */
  peers: Peer[];
  /** Times this process handed the slot to a higher-priority standby. */
  failbacks: number;
  /** Polls on which this standby left a free slot to a preferred peer. */
  deferrals: number;
  slot: string;
  streaming: boolean;
  transactions: number;
  /** Transactions past `txBytes`, sent as whole-table marks (B330). */
  oversized: number;
  frames: number;
  bytesOut: number;
  connections: number;
  disconnects: Record<string, number>;
  outages: number;
  /** now − commit time of the last consumed transaction; null before the
   * first. Holds between transactions, and includes host/server clock
   * skew. */
  lagMs: number | null;
  /** Milliseconds since this relay's own replication stream last delivered
   * anything, keepalives included; null while standing by (B306). */
  quietMs: number | null;
  replay: {
    bytes: number;
    frames: number;
    baseLsn: string;
    floorLsn: string | null;
    headLsn: string;
  };
  /** The decode union: every table some connection watches (or watched a
   * moment ago), with its watcher count. */
  watched: { table: string; connections: number }[];
  /** Relay-side matching (specs/relay-matching.md), zeroed when nobody
   * uses it. */
  matching: MatchCounters & { connections: number; tables: number };
  clients: {
    id: number;
    watched: string[];
    backlogBytes: number;
    sinceLsn: string | null;
    sentLsn: string | null;
    connectedAt: number;
  }[];
}

const TABLE_NAME = /^[^.\s]+\.[^.\s]+$/;

/** The one method a path takes; the body names it so a script that used the
 * wrong verb reads the answer rather than guessing. */
function methodNotAllowed(allowed: string): Route {
  return {
    kind: 'response',
    status: 405,
    body: `{"error":"${allowed} only"}`,
  };
}

/** The tables one change touches, as `schema.table`. */
function changedTables(change: TransactionChange): string[] {
  if (change.command === 'abort') return [];
  const relations = change.command === 'truncate'
    ? change.relations
    : [change.relation];
  return relations.map((relation) => `${relation.schema}.${relation.table}`);
}

/** About what a change costs in a frame (B330): its values' text, and a few
 * bytes of punctuation per column. */
function changeBytes(change: TransactionChange): number {
  if (change.command === 'abort' || change.command === 'truncate') return 16;
  let bytes = 16;
  for (const row of [change.row, change.old]) {
    if (row === null) continue;
    for (const value of Object.values(row)) {
      bytes += 4 + (value == null ? 0 : String(value).length);
    }
  }
  return bytes;
}

function intersects(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  for (const item of a) if (b.has(item)) return true;
  return false;
}

/** Constant-time-ish equality for the shared secret. */
function sameToken(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export class Relay {
  private readonly options: RelayOptions;
  private readonly positionDelay: number;
  private readonly heartbeat: number;
  private readonly lingerMs: number;
  private readonly graceMs: number;
  /** The start-up grace: decode everything (see `graceMs`). */
  private everything = false;
  private grace: ReturnType<typeof setTimeout> | undefined;
  /** Where this relay's stream began — what a table joining during the
   * grace is complete from. */
  private startPosition = 0n;
  private buffer: ReplayBuffer | undefined;
  /** The stream position: the last consumed transaction or the slot's
   * confirmed point (`advance`), whichever is later — what `ready`,
   * `watching` and `position` frames carry. */
  private head = 0n;
  /** The last consumed transaction's end LSN: a table joining the decode
   * union is complete for every transaction after it. Never ahead of a
   * keepalive-only `head`, which no transaction moved. */
  private decoded = 0n;
  private headDate: number | null = null;
  private readonly union = new Map<string, Watched>();
  private readonly connections = new Map<number, Connection>();
  /** Relay-side matching, when the process was given a parser table
   * (specs/relay-matching.md); connections opt in through `hello`. */
  private readonly match: MatchRegistry | undefined;
  /** Streamed (in-progress) transactions being buffered: a table joining
   * the union while one is open may have had changes skipped in it. */
  private readonly open = new Set<Set<string>>();
  private nextId = 1;
  private streaming = false;
  private connected = false;
  private closed = false;
  /** Leader once the stream is up (`streamUp`) until `demote()`; a process
   * that has not taken the slot serves nothing (specs/relay-ha.md "Roles").
   * Without `--ha` the CLI takes the slot at start and never demotes, so
   * the standby answers below are unreachable there. */
  private role: 'leader' | 'standby' = 'standby';
  private roleSince = wallNow();
  /** The pid the acquisition poll last saw on the slot, for `/healthz` and
   * `/metrics`; null when the slot is free or unknown. */
  private leaderPid: number | null = null;
  /** The instance id and priority this process advertises, and the peers
   * its last poll saw (specs/relay-ha.md "Preference and failback"). */
  readonly instance: string;
  readonly priority: number;
  private peers: Peer[] = [];
  private readonly counters = {
    transactions: 0,
    oversized: 0,
    frames: 0,
    bytesOut: 0,
    outages: 0,
    stalls: 0,
    promotions: 0,
    demotions: 0,
    failbacks: 0,
    deferrals: 0,
    disconnects: {} as Record<string, number>,
  };

  constructor(options: RelayOptions) {
    this.options = options;
    this.instance = options.instance ?? newInstance();
    this.priority = options.priority ?? 0;
    this.positionDelay = options.positionDelayMs ?? 5000;
    this.heartbeat = options.heartbeatMs ?? 5000;
    this.lingerMs = options.lingerMs ?? 30_000;
    this.graceMs = options.graceMs ?? 2000;
    this.match = options.parsers === undefined
      ? undefined
      : new MatchRegistry(options.parsers, (message) => options.log(message));
  }

  /** The stream is subscribed at `position` (the slot's confirmed point):
   * history the relay can replay begins after it. Called before the first
   * transaction, and — without `--ha` — before any socket is accepted. A
   * promoted standby calls it again with `graceMs` overridden
   * (`takeoverGraceMs`, specs/relay-ha.md "Promotion"): a failover's
   * reconnect is slower than a restart's, and every table is complete from
   * the base only while the grace lasts. */
  start(position: string, graceMs = this.graceMs): void {
    this.head = parseLsn(position);
    this.decoded = this.head;
    this.startPosition = this.head;
    this.buffer = new ReplayBuffer(this.options.replayBytes, this.head);
    this.everything = true;
    this.grace = setTimeout(() => {
      this.grace = undefined;
      this.everything = false;
    }, graceMs);
  }

  /** This process no longer holds the slot (specs/relay-ha.md "Demotion"):
   * every connection is closed so its app looks for the new leader, and
   * every structure the stream filled is dropped. Promotion rebuilds all of
   * it from the slot, which is why the two roles share nothing — a buffer
   * or a head from before the gap would replay a hole. */
  demote(reason: string): void {
    // An acquisition that lost the race never led: it undoes its `start`
    // through here, but it did not demote and says nothing.
    const led = this.role === 'leader';
    this.role = 'standby';
    this.roleSince = wallNow();
    this.streaming = false;
    this.connected = false;
    for (const conn of [...this.connections.values()]) {
      this.drop(conn, 'failover');
    }
    for (const entry of this.union.values()) {
      if (entry.linger !== undefined) clearTimeout(entry.linger);
    }
    this.union.clear();
    this.open.clear();
    if (this.grace !== undefined) clearTimeout(this.grace);
    this.grace = undefined;
    this.everything = false;
    this.buffer = undefined;
    this.head = 0n;
    this.decoded = 0n;
    this.startPosition = 0n;
    this.headDate = null;
    if (!led) return;
    this.counters.demotions++;
    this.options.log(`cosmo relay: demoted (${reason}) — standing by`);
  }

  /** What the acquisition poll saw on the slot (specs/relay-ha.md
   * "Acquisition"): reported by `/healthz` and `/metrics` so an operator
   * can see which process leads without reading two logs. */
  observeLeader(pid: number | null): void {
    this.leaderPid = pid;
  }

  /** The other relays the poll saw (specs/relay-ha.md "Preference and
   * failback"), for `/healthz` and `/metrics`: which are up, what each
   * prefers, which is streaming. */
  observePeers(peers: Peer[]): void {
    this.peers = peers;
  }

  /** This standby left a free slot to a preferred peer on this poll. */
  noteDeferral(): void {
    this.counters.deferrals++;
  }

  /** This leader is handing the slot to a higher-priority standby. */
  noteFailback(): void {
    this.counters.failbacks++;
  }

  get standby(): boolean {
    return this.role === 'standby';
  }

  /** The position a table absent from the decode union is complete from:
   * everything since the start during the grace, nothing before the last
   * consumed transaction after it. */
  private completeFrom(): bigint {
    return this.everything ? this.startPosition : this.decoded;
  }

  // ---------------------- the fork's side ----------------------

  /** The `subscribe_tables` predicate: decode a table while any connection
   * watches it, or watched it a moment ago. */
  watches(schema: string, table: string): boolean {
    return this.everything || table === MARKS_TABLE ||
      this.union.has(`${schema}.${table}`);
  }

  /** The consume handler: one transaction read to COMMIT, one frame,
   * written to every connection it concerns; resolution is the slot ack
   * (specs/durable-slots.md "Ack discipline" — written to the socket is
   * delivery, a connection that cannot take it is closed, never waited
   * for). A transaction the fork filtered wholesale still lands here empty
   * and only moves the position. */
  async consume(
    changes: AsyncIterable<TransactionChange>,
    info: TransactionInfo,
  ): Promise<void> {
    const buffered: TransactionChange[] = [];
    const doubtful = new Set<string>();
    if (info.streaming) this.open.add(doubtful);
    const budget = this.options.txBytes ?? 4 * 1024 * 1024;
    let bytes = 0;
    try {
      for await (const change of changes) {
        // A marks-table insert (B247) travels as the `m` change on the
        // table it names, which every app already reads as a whole-table
        // mark.
        const marked = markOf(change);
        if (marked !== undefined) {
          doubtful.add(`${marked.schema}.${marked.table}`);
          continue;
        }
        // Past the budget (B330) no row is kept: the transaction's tables
        // go whole-table, the shape a lost decode already takes, so its
        // memory is the budget and its frame stays small.
        if (bytes > budget) {
          for (const table of changedTables(change)) doubtful.add(table);
          continue;
        }
        bytes += changeBytes(change);
        buffered.push(change);
        if (bytes > budget) {
          this.counters.oversized++;
          for (const kept of buffered) {
            for (const table of changedTables(kept)) doubtful.add(table);
          }
          buffered.length = 0;
        }
      }
    } catch {
      // Whole-transaction abort or stream loss: nothing committed.
      this.open.delete(doubtful);
      return;
    }
    this.open.delete(doubtful);
    // deno-coverage-ignore-start -- `end`/`date` are null only on the fork's
    // pre-commit paths, which never reach iterator end.
    if (info.end === null || info.date === null) return;
    // deno-coverage-ignore-stop
    // The frame is keyed by the commit record's end LSN: the position the
    // slot confirms for this transaction, so a client's `since` is exactly a
    // point the slot itself can resume from after a relay restart.
    const lsn = parseLsn(info.end);
    this.decoded = lsn;
    if (lsn > this.head) this.head = lsn;
    this.headDate = info.date.getTime();
    this.counters.transactions++;
    if (buffered.length === 0 && doubtful.size === 0) {
      for (const conn of this.connections.values()) this.withheld(conn);
      return;
    }
    const frame = encodeTx(
      { xid: info.xid, lsn: info.end, date: info.date },
      buffered,
      [...doubtful].map((name) => {
        const dot = name.indexOf('.');
        return { schema: name.slice(0, dot), table: name.slice(dot + 1) };
      }),
    );
    const text = JSON.stringify(frame);
    const tables = frameTables(frame);
    // The buffer holds transactions, not per-connection verdicts: a replay
    // is delivered as `tx` frames and matched by the app, in both modes
    // (specs/relay-matching.md "Reconnect, replay and resets").
    this.buffer!.push({ lsn, text, tables });
    // One match for the whole database, however many apps are connected.
    const marks = this.matchers()
      ? this.match!.match(buffered, doubtful, info.xid)
      : undefined;
    for (const conn of [...this.connections.values()]) {
      if (!conn.ready) continue;
      if (conn.matching) {
        const produced = marks?.get(conn.id);
        const touched = [...tables].some((table) =>
          this.match!.registers(conn.id, table)
        );
        if (produced === undefined && !touched) {
          this.withheld(conn);
          continue;
        }
        const out: MarksFrame = {
          t: 'marks',
          xid: info.xid,
          lsn: info.end,
          date: info.date.getTime(),
          marks: produced?.marks ?? [],
        };
        const rows = produced?.rows ?? [];
        const uncertain = produced?.doubtful ?? [];
        if (rows.length > 0 || uncertain.length > 0) {
          const encoded = encodeTx(
            { xid: info.xid, lsn: info.end, date: info.date },
            rows,
            uncertain,
          );
          out.relations = encoded.relations;
          out.changes = encoded.changes;
        }
        this.write(conn, JSON.stringify(out), lsn);
        continue;
      }
      if (intersects(tables, conn.watch)) this.write(conn, text, lsn);
      else this.withheld(conn);
    }
  }

  /** Whether any connection is in matching mode (the registry exists and
   * someone opted in) — the match runs once for all of them or not at
   * all. */
  private matchers(): boolean {
    if (this.match === undefined) return false;
    // `some`, not a `for…of` with a `return` inside: the merged coverage of
    // the full run loses that loop's fall-through arm, though
    // relay_match_test takes it.
    return Array.from(this.connections.values())
      .some((conn) => conn.matching && conn.ready);
  }

  /** The position the stream confirms (the fork's `handle.position`), read
   * on the CLI's watermark cadence: keepalives move it past the last
   * transaction on a quiet stream, and a connection whose `since` stayed
   * behind it would reset after a relay restart. Every ready connection
   * behind the new head learns it (through the watermark). */
  /** The replication stream's silence (the fork's `quietMs`), handed over
   * by whoever subscribed (src/cli/relay.ts). */
  streamQuiet: (() => number | null) | undefined;

  advance(position: string): void {
    const lsn = parseLsn(position);
    if (lsn <= this.head) return;
    this.head = lsn;
    for (const conn of this.connections.values()) this.withheld(conn);
  }

  /** `onsubscribe`: the first time, nothing; a reconnect that resumed the
   * slot needs nothing either (the gap arrives as ordinary transactions); a
   * recreated slot lost history — every connection resets once and the
   * replay buffer restarts. So did a slot that resumed **behind** the last
   * transaction this relay decoded (B340): the database was restored from
   * a snapshot, or a lagging standby promoted, and the stream's xids start
   * over below what every app's snapshots count as visible. `position` is
   * the slot's confirmed point the fork read for this connect. */
  streamUp(info: SubscribeInfo, position: string | null = null): void {
    this.streaming = true;
    if (this.role === 'standby') {
      // The subscribe resolved: this process holds the slot now, and only
      // now does it serve apps (specs/relay-ha.md "Roles").
      this.role = 'leader';
      this.roleSince = wallNow();
      this.counters.promotions++;
    }
    if (!this.connected) {
      this.connected = true;
      this.options.log(
        `cosmo relay: slot ${info.slot} ${
          info.resumed ? 'resumed' : 'created'
        } at ${formatLsn(this.head)}`,
      );
      return;
    }
    const at = position === null ? null : parseLsn(position);
    const rewound = info.resumed && at !== null && at < this.decoded;
    this.options.log(
      `cosmo relay: stream restored, slot ${info.slot} ${
        rewound
          ? `resumed behind the last transaction (at ${position}, decoded ${
            formatLsn(this.decoded)
          }) — history rewound`
          : info.resumed
          ? 'resumed — nothing lost'
          : 'recreated — history lost'
      }`,
    );
    // The stall is over. Resumed: the gap arrives as ordinary transactions,
    // and the app only needs to know it can trust the stream again (its
    // outage closes, its read cache admits again — specs/relay-ha.md
    // "Demotion"). Not resumed: `reset` says both at once.
    if (info.resumed && !rewound) {
      const frame: StreamingFrame = {
        t: 'streaming',
        position: formatLsn(this.head),
      };
      const text = JSON.stringify(frame);
      for (const conn of [...this.connections.values()]) {
        if (conn.ready) this.write(conn, text, null);
      }
      return;
    }
    // The new history starts at the slot: a head from the old one would
    // make every app's position look reached.
    if (rewound) this.head = at!;
    this.buffer!.clear(this.head);
    this.decoded = this.head;
    for (const entry of this.union.values()) entry.since = this.head;
    const frame: ResetFrame = {
      t: 'reset',
      reason: rewound ? 'history rewound' : 'slot recreated',
      position: formatLsn(this.head),
    };
    const text = JSON.stringify(frame);
    for (const conn of [...this.connections.values()]) {
      if (conn.ready) this.write(conn, text, null);
    }
  }

  /** `onerror`: the fork reports one loss several times; log the outage
   * once, keep every socket open, and let `/healthz` say 503 until the
   * stream is back. Every connection is told once (`stalled`): until the
   * stream is back nothing it watches can be invalidated, and an app that
   * is not told would keep serving cached reads no mark can evict
   * (specs/relay-ha.md "Demotion: the stall frame, then the fence"). */
  streamLost(error: Error): void {
    if (!this.streaming) return;
    this.streaming = false;
    this.counters.outages++;
    this.counters.stalls++;
    this.options.log(
      `cosmo relay: replication stream lost (${error.message}) — reconnecting`,
    );
    const frame: StalledFrame = {
      t: 'stalled',
      reason: error.message,
      position: formatLsn(this.head),
    };
    const text = JSON.stringify(frame);
    for (const conn of [...this.connections.values()]) {
      if (conn.ready) this.write(conn, text, null);
    }
  }

  // ---------------------- HTTP ----------------------

  private authorized(request: HttpRequest): boolean {
    const { token } = this.options;
    if (token === null) return true;
    const header = request.authorization;
    if (header !== null && header.startsWith('Bearer ')) {
      return sameToken(header.slice(7), token);
    }
    const offered = tokenFromProtocols(request.protocols);
    return offered !== null && sameToken(offered, token);
  }

  route(request: HttpRequest): Route {
    if (!this.authorized(request)) {
      return {
        kind: 'response',
        status: 401,
        body: '{"error":"unauthorized"}',
      };
    }
    if (request.upgrade) {
      if (request.path !== '/v1/stream') {
        return { kind: 'response', status: 404, body: '{"error":"not found"}' };
      }
      // A standby holds no slot and no stream, so it has nothing to fan
      // out: refuse before the handshake and let the app try the next URL
      // it was given (specs/relay-ha.md "Roles").
      if (this.role === 'standby') {
        return {
          kind: 'response',
          status: 503,
          body: '{"error":"not leader"}',
        };
      }
      if (!request.protocols.includes(SUBPROTOCOL)) {
        return {
          kind: 'response',
          status: 400,
          body: `{"error":"subprotocol ${SUBPROTOCOL} required"}`,
        };
      }
      return { kind: 'upgrade', protocol: SUBPROTOCOL };
    }
    if (request.path === '/healthz') {
      if (request.method !== 'GET') return methodNotAllowed('GET');
      const body = JSON.stringify({
        role: this.role,
        slot: this.options.slot,
        streaming: this.streaming,
        connections: this.connections.size,
        leaderPid: this.leaderPid,
        priority: this.priority,
        peers: this.peers,
      });
      return { kind: 'response', status: this.streaming ? 200 : 503, body };
    }
    if (request.path === '/metrics') {
      if (request.method !== 'GET') return methodNotAllowed('GET');
      const metrics = this.metrics();
      // A scraper that asked for text gets the exposition; everyone else —
      // curl, an operator's fetch, `$metrics()`-shaped tooling — keeps the
      // JSON this endpoint has always answered with.
      if (wantsPrometheus(request.accept ?? null)) {
        return {
          kind: 'response',
          status: 200,
          body: renderPrometheus(metrics),
          contentType: PROMETHEUS_CONTENT_TYPE,
        };
      }
      return { kind: 'response', status: 200, body: JSON.stringify(metrics) };
    }
    if (request.path === '/v1/step-down') {
      if (request.method !== 'POST') return methodNotAllowed('POST');
      return this.stepDown();
    }
    const kick = KICK.exec(request.path);
    if (kick !== null) {
      if (request.method !== 'POST') return methodNotAllowed('POST');
      const id = Number(kick[1]);
      if (!this.disconnect(id)) {
        return {
          kind: 'response',
          status: 404,
          body: '{"error":"no such connection"}',
        };
      }
      return {
        kind: 'response',
        status: 200,
        body: JSON.stringify({ disconnected: id }),
      };
    }
    return { kind: 'response', status: 404, body: '{"error":"not found"}' };
  }

  /** Planned handover (specs/relay-ha.md "Step-down"): give the slot up so
   * the standby takes it, rather than SIGTERMing the leader. Refused where
   * it would leave nobody serving — a process with no acquisition loop, or
   * one that is already standing by. */
  private stepDown(): Route {
    if (this.options.stepDown === undefined) {
      return {
        kind: 'response',
        status: 409,
        body:
          '{"error":"step-down needs --ha","detail":"without it this process has no acquisition loop, so stepping down would leave the database with no relay"}',
      };
    }
    // The position before the demotion clears it: what the next leader
    // resumes from, and what an operator watches move on the other process.
    const body = JSON.stringify({
      role: 'standby',
      slot: this.options.slot,
      position: formatLsn(this.head),
    });
    if (
      this.role === 'standby' || !this.options.stepDown('step-down requested')
    ) {
      return {
        kind: 'response',
        status: 409,
        body: `{"error":"not leader","leaderPid":${this.leaderPid}}`,
      };
    }
    return { kind: 'response', status: 200, body };
  }

  metrics(): RelayMetrics {
    const buffer = this.buffer;
    return {
      role: this.role,
      roleSince: this.roleSince,
      leaderPid: this.leaderPid,
      promotions: this.counters.promotions,
      demotions: this.counters.demotions,
      stalls: this.counters.stalls,
      instance: this.instance,
      priority: this.priority,
      peers: this.peers,
      failbacks: this.counters.failbacks,
      deferrals: this.counters.deferrals,
      slot: this.options.slot,
      streaming: this.streaming,
      transactions: this.counters.transactions,
      oversized: this.counters.oversized,
      frames: this.counters.frames,
      bytesOut: this.counters.bytesOut,
      connections: this.connections.size,
      disconnects: { ...this.counters.disconnects },
      outages: this.counters.outages,
      lagMs: this.headDate === null ? null : wallNow() - this.headDate,
      quietMs: this.role === 'leader' ? this.streamQuiet?.() ?? null : null,
      replay: {
        bytes: buffer?.bytes ?? 0,
        frames: buffer?.frames ?? 0,
        baseLsn: formatLsn(buffer?.base ?? 0n),
        floorLsn: buffer === undefined || buffer.floor === null
          ? null
          : formatLsn(buffer.floor),
        headLsn: formatLsn(this.head),
      },
      watched: [...this.union].map(([table, entry]) => ({
        table,
        connections: entry.count,
      })),
      matching: {
        connections: this.match?.matchingConnections ?? 0,
        tables: this.match?.tableCount ?? 0,
        registrations: this.match?.counters.registrations ?? 0,
        subscriptions: this.match?.counters.subscriptions ?? 0,
        membership: this.match?.counters.membership ?? 0,
        matched: this.match?.counters.matched ?? 0,
        marks: this.match?.counters.marks ?? 0,
        exposures: this.match?.counters.exposures ?? 0,
        floored: this.match?.counters.floored ?? 0,
        deltas: this.match?.counters.deltas ?? 0,
        resends: this.match?.counters.resends ?? 0,
      },
      clients: [...this.connections.values()].map((conn) => ({
        id: conn.id,
        watched: [...conn.watch],
        backlogBytes: conn.socket.bufferedAmount,
        sinceLsn: conn.since === null ? null : formatLsn(conn.since),
        sentLsn: conn.sent === null ? null : formatLsn(conn.sent),
        connectedAt: conn.connectedAt,
      })),
    };
  }

  // ---------------------- connections ----------------------

  /** An upgraded socket: the returned handlers take its text frames and its
   * close. Nothing is sent before the connection's `hello`. */
  connect(socket: RelaySocket): SocketHandlers {
    const conn: Connection = {
      id: this.nextId++,
      socket,
      watch: new Set(),
      ready: false,
      matching: false,
      deltas: false,
      since: null,
      sent: null,
      lastSent: monotonicNow(),
      behind: false,
      timer: undefined,
      beat: undefined,
      connectedAt: wallNow(),
    };
    this.connections.set(conn.id, conn);
    this.options.log(`cosmo relay: connection ${conn.id} opened`);
    return {
      message: (text) => this.message(conn, text),
      closed: () => this.forget(conn, 'closed'),
    };
  }

  private message(conn: Connection, text: string): void {
    if (!this.connections.has(conn.id)) return;
    const frame = parseFrame<
      | HelloFrame
      | WatchFrame
      | RegisterFrame
      | RegisterDeltaFrame
      | DeregisterFrame
    >(text);
    if (frame === null) return this.drop(conn, 'protocol');
    if (frame.t === 'register-delta') {
      if (
        !conn.ready || !conn.matching || !conn.deltas ||
        typeof frame.sub !== 'number' || typeof frame.epoch !== 'number' ||
        typeof frame.base !== 'string'
      ) {
        return this.drop(conn, 'protocol');
      }
      return this.delta(conn, frame);
    }
    if (frame.t === 'register' || frame.t === 'deregister') {
      // Registrations belong to a matching connection and only after
      // `hello` said so; anything else is a client bug, loudly.
      if (!conn.ready || !conn.matching || typeof frame.sub !== 'number') {
        return this.drop(conn, 'protocol');
      }
      if (frame.t === 'deregister') {
        this.match!.deregister(conn.id, frame.sub);
        return;
      }
      if (typeof frame.epoch !== 'number') return this.drop(conn, 'protocol');
      if (!this.registerOne(conn, frame)) return this.drop(conn, 'protocol');
      const ack: RegisteredFrame = {
        t: 'registered',
        sub: frame.sub,
        epoch: frame.epoch,
        position: formatLsn(this.head),
      };
      return this.write(conn, JSON.stringify(ack), null);
    }
    if (frame.t === 'hello') {
      if (conn.ready || !validTables(frame.watch)) {
        return this.drop(conn, 'protocol');
      }
      return this.hello(conn, frame);
    }
    if (frame.t === 'watch') {
      if (
        !conn.ready || !validTables(frame.add) || !validTables(frame.remove)
      ) {
        return this.drop(conn, 'protocol');
      }
      for (const table of frame.remove) {
        if (conn.watch.delete(table)) this.unwatch(table);
      }
      for (const table of frame.add) {
        if (!conn.watch.has(table)) {
          conn.watch.add(table);
          this.watch(table);
        }
      }
      const ack: WatchingFrame = {
        t: 'watching',
        position: formatLsn(this.head),
      };
      return this.write(conn, JSON.stringify(ack), null);
    }
    this.drop(conn, 'protocol');
  }

  /** A membership swap said as the keys that moved
   * (specs/relay-membership.md "The delta"). It is applied only against the
   * exact key sets this connection is registered with — `base` is their
   * hash — and anything else asks for the registration in full. A wrong
   * guess here would leave the relay matching a key set the app no longer
   * holds, which under-invalidates; a resend only costs a round trip, and
   * the app is still inside its exposure window while it happens. */
  private delta(conn: Connection, frame: RegisterDeltaFrame): void {
    const resend = (reason: string): void => {
      this.match!.counters.resends++;
      const ask: ResendFrame = { t: 'resend', sub: frame.sub, reason };
      this.write(conn, JSON.stringify(ask), null);
    };
    const held = this.match!.holding(conn.id, frame.sub);
    if (held === undefined) return resend('no registration held');
    // The same rule an out-of-order `register` meets.
    if (held.epoch >= frame.epoch) return;
    const base: WireRegistration = {};
    for (const [key, entry] of held.entries) base[key] = entry;
    if (membershipHash(base) !== frame.base) return resend('base mismatch');
    const tables = applyMembership(held.entries, frame.tables);
    if (tables === null) return resend('delta does not fit');
    // deno-coverage-ignore-start -- the reconstruction cannot be malformed:
    // every entry came from a registration this relay already decoded, and
    // `applyMembership` changes only `eqDyn` keys, having checked they are
    // strings on a conjunct the base declares. The guard is doubt, and doubt
    // drops the connection rather than register something half-understood.
    if (
      !this.registerOne(conn, {
        t: 'register',
        sub: frame.sub,
        epoch: frame.epoch,
        tables,
      })
    ) {
      return this.drop(conn, 'protocol');
    }
    // deno-coverage-ignore-stop
    this.match!.counters.deltas++;
    const ack: RegisteredFrame = {
      t: 'registered',
      sub: frame.sub,
      epoch: frame.epoch,
      position: formatLsn(this.head),
    };
    this.write(conn, JSON.stringify(ack), null);
  }

  private hello(conn: Connection, frame: HelloFrame): void {
    const buffer = this.buffer!;
    let since: bigint | null = null;
    if (frame.since !== null) {
      try {
        since = parseLsn(frame.since);
      } catch {
        return this.drop(conn, 'protocol');
      }
    }
    // Resumable when every frame after `since` is retained and, for every
    // table the app watches, was complete for it — the table has been in the
    // decode union (kept there by another connection, or lingering) since a
    // position at or before `since`. Decided before this connection's own
    // tables join, which they do at the head. A `since` ahead of the head
    // is a reset (B340): the app saw history this stream has not reached —
    // a database restored under a restarted relay, whose transactions would
    // reuse xids the app's snapshots already count as visible. A relay that
    // died between fan-out and ack reads the same, and costs the app one
    // refresh per subscription where the slot would have re-delivered the
    // difference: the check leans toward resetting.
    let resumed = since !== null && since >= buffer.base;
    if (since !== null && since > this.head) {
      resumed = false;
      this.options.log(
        `cosmo relay: connection ${conn.id} is ahead of the stream (since ${frame.since}, head ${
          formatLsn(this.head)
        }) — history may have been rewound, resetting it`,
      );
    }
    if (resumed) {
      for (const table of frame.watch) {
        // A table not in the union joins at the head: complete from here on,
        // and complete over (since, head] only when nothing was decoded in
        // between — a relay freshly resumed at the app's position qualifies.
        const from = this.union.get(table)?.since ?? this.completeFrom();
        if (from > since!) {
          resumed = false;
          break;
        }
      }
    }
    for (const table of frame.watch) {
      if (!conn.watch.has(table)) {
        conn.watch.add(table);
        this.watch(table);
      }
    }
    conn.ready = true;
    conn.since = since;
    // Matching is negotiated: the app asks, and the relay agrees only when
    // it can match — it has a parser table, and the app's own driver parses
    // nothing the relay would parse differently (specs/relay-matching.md
    // "The one way parity could break").
    const overrides = frame.overrides ?? [];
    if (frame.matching === true && this.match !== undefined) {
      if (overrides.length > 0) {
        this.options.log(
          `cosmo relay: connection ${conn.id} asked for matching but parses ${overrides.length} type(s) with its own parsers — sending transactions instead`,
        );
      } else {
        conn.matching = true;
        this.match.enable(conn.id);
      }
    }
    const ready: ReadyFrame = {
      t: 'ready',
      resumed,
      slot: this.options.slot,
      position: formatLsn(this.head),
      heartbeat: this.heartbeat,
    };
    if (frame.matching === true) ready.matching = conn.matching;
    // Membership rides matching: a relay that matches can hold key sets
    // and answer exposure marks for them (specs/relay-membership.md). The
    // app keeps those tables in rows mode until this says otherwise.
    if (conn.matching && frame.membership === true) ready.membership = true;
    // Deltas ride matching too: they are a cheaper way to say a swap the
    // relay would otherwise receive in full (specs/relay-membership.md
    // "The delta").
    if (conn.matching && frame.deltas === true) {
      conn.deltas = true;
      ready.deltas = true;
    }
    if (conn.matching && frame.regs !== undefined) {
      for (const [sub, tables] of Object.entries(frame.regs)) {
        const ok = this.registerOne(conn, {
          t: 'register',
          sub: Number(sub),
          epoch: 1,
          tables,
        });
        if (!ok) return this.drop(conn, 'protocol');
      }
    }
    this.write(conn, JSON.stringify(ready), null);
    this.beat(conn);
    if (resumed) {
      for (const entry of buffer.after(since!)) {
        if (!this.connections.has(conn.id)) return; // closed mid-replay
        if (intersects(entry.tables, conn.watch)) {
          this.write(conn, entry.text, entry.lsn);
        }
      }
      // Frames it did not need still moved the stream past its `since`.
      if ((conn.sent ?? since!) < this.head) this.withheld(conn);
    }
    this.options.log(
      `cosmo relay: connection ${conn.id} ready (${
        resumed ? 'resumed' : 'reset'
      }, since ${frame.since ?? 'none'}, watching ${frame.watch.length})`,
    );
  }

  /** Take one subscription's registration; false when the frame is
   * malformed (the caller drops the connection). */
  private registerOne(conn: Connection, frame: RegisterFrame): boolean {
    if (frame.tables === null || typeof frame.tables !== 'object') return false;
    const decoded = decodeRegistration(frame.tables);
    if (decoded === null || !Number.isInteger(frame.sub)) return false;
    this.match!.register(
      conn.id,
      frame.sub,
      frame.epoch,
      decoded,
      frame.tables as Record<string, unknown>,
    );
    return true;
  }

  /** A table gains a watcher. New to the union: decoding starts at the
   * head, and any streamed transaction already in flight is marked doubtful
   * for it (its earlier changes were skipped). */
  private watch(table: string): void {
    const entry = this.union.get(table);
    if (entry === undefined) {
      this.union.set(table, {
        count: 1,
        since: this.completeFrom(),
        linger: undefined,
      });
      // During the grace every open transaction is being decoded whole.
      if (!this.everything) {
        for (const doubtful of this.open) doubtful.add(table);
      }
      return;
    }
    entry.count++;
    if (entry.linger !== undefined) {
      clearTimeout(entry.linger);
      entry.linger = undefined;
    }
  }

  /** A table loses a watcher; the last one leaving starts the linger. */
  private unwatch(table: string): void {
    const entry = this.union.get(table)!;
    entry.count--;
    if (entry.count > 0) return;
    entry.linger = setTimeout(() => {
      if (this.union.get(table) === entry && entry.count === 0) {
        this.union.delete(table);
      }
    }, this.lingerMs);
  }

  private write(conn: Connection, text: string, lsn: bigint | null): void {
    conn.socket.send(text);
    this.counters.frames++;
    this.counters.bytesOut += text.length;
    conn.lastSent = monotonicNow();
    conn.behind = false;
    if (lsn !== null) conn.sent = lsn;
    if (conn.socket.bufferedAmount > this.options.socketBytes) {
      this.drop(conn, 'backlog');
    }
  }

  /** A transaction this connection did not need still moved the stream:
   * after `positionDelay` of silence it learns the position, so a reconnect
   * after a quiet stretch resumes instead of resetting. */
  private withheld(conn: Connection): void {
    if (!conn.ready) return;
    conn.behind = true;
    if (conn.timer !== undefined) return;
    const wait = Math.max(
      0,
      this.positionDelay - (monotonicNow() - conn.lastSent),
    );
    conn.timer = setTimeout(() => {
      conn.timer = undefined;
      if (!conn.behind || !this.connections.has(conn.id)) return;
      const frame: PositionFrame = { t: 'position', lsn: formatLsn(this.head) };
      this.write(conn, JSON.stringify(frame), null);
    }, wait);
  }

  /** The heartbeat (B197): after `heartbeat` ms in which nothing was
   * written to the connection, a `position` frame. Rearmed for whatever is
   * left of the interval when something else went out meanwhile, so a busy
   * connection carries no extra frames. A dropped connection's timer is
   * cleared by `forget`. */
  private beat(conn: Connection, wait = this.heartbeat): void {
    conn.beat = setTimeout(() => {
      const idle = monotonicNow() - conn.lastSent;
      if (idle < this.heartbeat) return this.beat(conn, this.heartbeat - idle);
      // Rearmed before the write, so a write that drops the connection
      // (backlog) clears the new timer with the rest of it.
      this.beat(conn);
      const frame: PositionFrame = { t: 'position', lsn: formatLsn(this.head) };
      this.write(conn, JSON.stringify(frame), null);
    }, wait);
    // The socket is what keeps a relay running; a heartbeat outliving a
    // connection nobody closed (a test's) must not hold the process.
    (conn.beat as { unref?: () => void }).unref?.();
  }

  private drop(conn: Connection, reason: string): void {
    if (!this.connections.has(conn.id)) return;
    this.forget(conn, reason);
    conn.socket.close(
      reason === 'backlog' ? 1013 : reason === 'shutdown'
        ? 1001
        // 1012 Service Restart: the app treats it as an outage and looks
        // for the leader (specs/relay-ha.md "Demotion").
        : reason === 'failover'
        ? 1012
        : 1008,
      reason,
    );
  }

  private forget(conn: Connection, reason: string): void {
    if (!this.connections.delete(conn.id)) return;
    if (conn.matching) this.match?.dropConnection(conn.id);
    if (conn.timer !== undefined) clearTimeout(conn.timer);
    if (conn.beat !== undefined) clearTimeout(conn.beat);
    for (const table of conn.watch) this.unwatch(table);
    this.counters.disconnects[reason] =
      (this.counters.disconnects[reason] ?? 0) + 1;
    this.options.log(`cosmo relay: connection ${conn.id} closed (${reason})`);
  }

  /** Close one connection (a supervisor's kick; the e2e suite's way to
   * provoke a reconnect). False when no such connection. */
  disconnect(id: number, reason = 'kicked'): boolean {
    const conn = this.connections.get(id);
    if (conn === undefined) return false;
    this.drop(conn, reason);
    return true;
  }

  /** Shutdown: every connection learns the final position first (`position`
   * is what the stream confirms as it ends, so an orderly restart resumes
   * every app), then every socket is closed and every timer cleared. */
  close(position: string | null = null): void {
    if (this.closed) return;
    this.closed = true;
    if (position !== null) this.advance(position);
    const frame: PositionFrame = {
      t: 'position',
      lsn: formatLsn(this.head),
    };
    const text = JSON.stringify(frame);
    for (const conn of [...this.connections.values()]) {
      if (conn.ready && this.connections.has(conn.id)) {
        this.write(conn, text, null);
      }
      this.drop(conn, 'shutdown');
    }
    for (const entry of this.union.values()) {
      if (entry.linger !== undefined) clearTimeout(entry.linger);
    }
    this.union.clear();
    if (this.grace !== undefined) clearTimeout(this.grace);
    this.grace = undefined;
    this.everything = false;
  }
}

function validTables(names: unknown): names is string[] {
  return Array.isArray(names) &&
    names.every((name) => typeof name === 'string' && TABLE_NAME.test(name));
}
