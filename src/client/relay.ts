// The relay transport (specs/relay.md "The client in relay mode"): a
// WebSocket to `cosmo relay` presenting the engine the exact shape the fork's
// stream does — one change iterable per committed transaction with
// driver-parsed values, `subscribed({ resumed })` per (re)connect, one `lost`
// per outage. A relay-mode client holds no slot and needs no `REPLICATION`
// privilege. The global `WebSocket` client keeps this runtime-agnostic.
import type { Warn } from './warnings.ts';
import type { Sql, TransactionInfo } from 'postgres';
import type { Counters } from './metrics.ts';
import { CosmoError } from './errors.ts';
import type { Transport, TransportSink } from './transport.ts';
import {
  diffMembership,
  membershipHash,
  type WireRegistration,
} from './registration.ts';
import {
  decodeTx,
  type DeregisterFrame,
  formatLsn,
  type HelloFrame,
  parseFrame,
  parseLsn,
  type Parser,
  type RegisterDeltaFrame,
  type RegisterFrame,
  rowsOf,
  type ServerFrame,
  SUBPROTOCOL,
  tokenProtocol,
  type WatchFrame,
} from './wire.ts';
import {
  clearInterval,
  clearTimeout,
  monotonicNow,
  setInterval,
  setTimeout,
} from '../runtime/timers.ts';

export interface RelayClientOptions {
  /** `ws://…/v1/stream` or `wss://…/v1/stream`; a URL with no path
   * (`ws://relay:7433`) means the relay's own `/v1/stream`. A list is a
   * relay pair or group
   * (specs/relay-ha.md "The client: a list of relay URLs"): one attempt
   * tries each in order — a standby answers `503 not leader` before the
   * handshake — and only a whole round of failures takes the backoff. */
  url: string | string[];
  /** The relay's shared secret; omitted for a relay started with
   * `--insecure-no-auth`. */
  token?: string;
  /** Ask the relay to match this client's registrations and send stale
   * marks instead of row images (specs/relay-matching.md). Negotiated: a
   * relay that cannot answers with transactions, and the client says so
   * once. */
  matching?: boolean;
}

/** The counters a relay-mode client adds to `$metrics().live`. */
export interface RelayCounters {
  reconnects: number;
  resumed: number;
  resets: number;
  /** The relay URL currently connected; null while disconnected. */
  url: string | null;
  /** Connects that landed on a different URL than the one before —
   * failovers, as the client saw them (specs/relay-ha.md). */
  failovers: number;
  /** The relay's own replication stream went down under this connection
   * (`stalled`): live results lag and the read cache stops admitting
   * until it is back. */
  stalls: number;
  framesIn: number;
  positionLsn: string | null;
  /** Relay-side matching (specs/relay-matching.md): `marks` frames in,
   * marks they carried, registrations the relay holds for this client.
   * Zero throughout in `tx` mode. */
  marksIn: number;
  marked: number;
  registrations: number;
  /** Exposure marks applied (specs/relay-membership.md): a change the
   * relay's copy of a key set rejected, counted because that key set was
   * in flight. Zero unless the relay holds membership keys. */
  exposed: number;
  /** Membership swaps sent as a delta rather than a whole key set, the
   * bytes they saved against the frame they replaced, and the times the
   * relay could not apply one and asked for the registration in full
   * (specs/relay-membership.md "The delta"). */
  deltas: number;
  deltaBytes: number;
  resends: number;
}

interface WebSocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  readonly readyState: number;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number; reason: string }) => void) | null;
  onerror: (() => void) | null;
}

/** The path `cosmo relay` serves its stream on. */
export const STREAM_PATH = '/v1/stream';

/** A relay URL as dialled (B204): one with no path (`ws://relay:7433`, or
 * `…:7433/`) means the relay's own stream path — the relay answers any other
 * path with a 404, which a WebSocket client sees only as a failed
 * handshake. Any other path is kept: a reverse proxy in front of the relay
 * may map its own. */
export function streamUrl(entry: string): string {
  const url = new URL(entry);
  if (url.pathname !== '/') return entry;
  url.pathname = STREAM_PATH;
  return url.toString();
}

/** How many of the relay's heartbeat intervals may pass without a frame
 * before the connection is treated as lost (B197). */
export const HEARTBEAT_MISSES = 3;

/** Validated once, synchronously, at `createClient`. */
export function validateRelayOptions(
  options: RelayClientOptions,
  slot: string | undefined,
): void {
  if (slot !== undefined) {
    throw new CosmoError({
      reason: 'invalid-option',
      message:
        'cosmo: subscribe.relay and subscribe.slot are exclusive — a relay-mode client holds no replication slot (docs/relay/running.md)',
    });
  }
  const urls = typeof options.url === 'string' ? [options.url] : options.url;
  if (urls.length === 0) {
    throw new CosmoError({
      reason: 'invalid-option',
      message:
        'cosmo: subscribe.relay.url is an empty list — give the relay\'s URL, or every relay of an --ha pair (docs/relay/running.md "Pointing a client at it")',
    });
  }
  for (const entry of urls) {
    let url: URL;
    try {
      url = new URL(entry);
    } catch {
      throw new CosmoError({
        reason: 'invalid-option',
        message: `cosmo: subscribe.relay.url "${entry}" is not a URL`,
      });
    }
    if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
      throw new CosmoError({
        reason: 'invalid-option',
        message:
          `cosmo: subscribe.relay.url must be a ws:// or wss:// URL, got "${entry}"`,
      });
    }
  }
}

export class RelayTransport implements Transport {
  readonly kind = 'relay connection';
  private readonly options: RelayClientOptions;
  private readonly sql: Sql;
  private readonly counters: Counters['live'];
  private readonly warn: Warn;
  private sink!: TransportSink;
  private socket: WebSocketLike | undefined;
  /** `ready` received on the current socket. */
  private ready = false;
  /** Ever connected: a later loss is an outage, not a setup failure. */
  private ever = false;
  private stopped = false;
  private attempt = 0;
  /** The URLs in preference order, and the one being tried. No favourite:
   * after a failover the old leader is the standby, so the list is walked
   * from wherever it worked last (specs/relay-ha.md). */
  private readonly urls: string[];
  private index = 0;
  /** Failures since the last connect: a full round takes the backoff. */
  private round = 0;
  /** Why each URL refused, for the setup error's one message. */
  private readonly refusals = new Map<string, string>();
  /** A `stalled` frame is latched until the relay's stream is back, so the
   * close that a demotion brings is not a second outage. */
  private stalled = false;
  /** The settlers of `start()`'s promise, until the first `ready` or a
   * whole round of refusals. */
  private pending: {
    resolve: () => void;
    reject: (error: Error) => void;
  } | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Commit LSN of the last frame applied (or position learned). */
  private since: bigint | null = null;
  private readonly tables = new Set<string>();
  /** Watch frames sent on the current socket, awaiting `watching` in order. */
  private readonly acks: (() => void)[] = [];
  /** The registrations this client holds, by subscription id: a reconnect's
   * `hello` carries them all (specs/relay-matching.md). */
  private readonly regs = new Map<number, WireRegistration>();
  /** Registrations sent on the current socket, awaiting `registered`. */
  private readonly regAcks = new Map<number, (() => void)[]>();
  /** What the `hello` on the current socket carried, until its `ready`. A
   * change made between the two went out in neither — the hello was built
   * before it and nothing is sent until `ready` — so `ready` sends the
   * difference (B435). */
  private greeted:
    | { tables: Set<string>; regs: Map<number, WireRegistration> }
    | undefined;
  /** Who waits on a watch or a registration made while the hello was in
   * flight: released by the relay's answer to what `ready` sends. */
  private readonly lateWatches: (() => void)[] = [];
  private readonly lateRegs = new Map<number, (() => void)[]>();
  /** Epoch per subscription — a swap the relay may receive out of order. */
  private readonly epochs = new Map<number, number>();
  /** The registration the relay is known to hold for each subscription, on
   * this socket: what a delta may be expressed against
   * (specs/relay-membership.md "The delta"). Set when the relay
   * acknowledges one, and dropped the moment anything is in flight — a
   * delta against a registration the relay has not confirmed is a guess. */
  private readonly held = new Map<number, WireRegistration>();
  /** The relay agreed to match (answered in `ready`). */
  private matching = false;
  /** The relay takes `register-delta` frames (answered in `ready`). */
  private deltas = false;
  /** The "it declined" line is said once per client, not per reconnect. */
  private declined = false;
  /** Transactions are handed to the engine strictly in stream order. */
  private chain: Promise<void> = Promise.resolve();
  /** When the current socket last delivered a frame, and the check that
   * a relay announcing a heartbeat keeps delivering (B197). */
  private heard = 0;
  private watchdog: ReturnType<typeof setInterval> | undefined;

  constructor(
    options: RelayClientOptions,
    sql: Sql,
    counters: Counters['live'],
    warn: Warn,
  ) {
    this.options = options;
    this.warn = warn;
    this.sql = sql;
    this.counters = counters;
    this.urls = (typeof options.url === 'string' ? [options.url] : [
      ...options.url,
    ]).map(streamUrl);
    counters.relay = {
      reconnects: 0,
      resumed: 0,
      resets: 0,
      url: null,
      failovers: 0,
      stalls: 0,
      framesIn: 0,
      positionLsn: null,
      marksIn: 0,
      marked: 0,
      registrations: 0,
      exposed: 0,
      deltas: 0,
      deltaBytes: 0,
      resends: 0,
    };
  }

  /** The options were validated at createClient (validateRelayOptions). */
  check(): void {}

  /** Resolves at the first `ready`; rejects when the first connect fails
   * (the relay is down, the token wrong) — one error to the registering
   * query, and the next subscribe retries. Once connected, every later loss
   * reconnects on the fork's backoff schedule instead. */
  start(sink: TransportSink): Promise<void> {
    this.sink = sink;
    return new Promise<void>((resolve, reject) => {
      this.pending = { resolve, reject };
      this.connect();
    });
  }

  private connect(): void {
    const url = this.urls[this.index];
    const protocols = [SUBPROTOCOL];
    if (this.options.token !== undefined) {
      protocols.push(tokenProtocol(this.options.token));
    }
    let socket: WebSocketLike;
    try {
      socket = new WebSocket(url, protocols) as unknown as WebSocketLike;
      // deno-coverage-ignore-start -- the URL was validated at createClient;
      // a synchronous constructor failure is a runtime without WebSocket
    } catch (error) {
      this.failed(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    // deno-coverage-ignore-stop
    this.socket = socket;
    this.ready = false;
    socket.onopen = () => {
      const hello: HelloFrame = {
        t: 'hello',
        since: this.since === null ? null : formatLsn(this.since),
        watch: [...this.tables],
      };
      if (this.options.matching === true) {
        hello.matching = true;
        hello.membership = true;
        hello.deltas = true;
        hello.overrides = this.overrides();
        if (this.regs.size > 0) {
          const regs: Record<string, WireRegistration> = {};
          for (const [sub, tables] of this.regs) regs[String(sub)] = tables;
          hello.regs = regs;
        }
      }
      this.greeted = { tables: new Set(this.tables), regs: new Map(this.regs) };
      socket.send(JSON.stringify(hello));
    };
    socket.onmessage = (event) => {
      if (this.socket !== socket) return;
      this.frame(String(event.data), socket, url);
    };
    socket.onerror = () => {}; // the close follows
    socket.onclose = (event) => {
      // stop() detaches the socket before closing it, so this is never a
      // close we asked for.
      this.lose(
        socket,
        new Error(
          `relay connection closed (code ${event.code}${
            event.reason ? `, ${event.reason}` : ''
          })`,
        ),
      );
    };
  }

  /** The current socket is gone — closed, or silent past the heartbeat. */
  private lose(socket: WebSocketLike, error: Error): void {
    if (this.socket !== socket) return;
    this.socket = undefined;
    this.ready = false;
    this.greeted = undefined;
    this.quiet();
    this.acks.splice(0).forEach((ack) => ack());
    // A late change rides the next hello like any other: a watch is
    // released now, as the ones sent are; a registration's waiters are
    // carried to the next `ready`, which acknowledges what its hello held.
    this.lateWatches.splice(0).forEach((ack) => ack());
    for (const [sub, waiting] of this.lateRegs) {
      this.regAcks.set(sub, [...(this.regAcks.get(sub) ?? []), ...waiting]);
    }
    this.lateRegs.clear();
    this.failed(error);
  }

  /** Watch for silence on `socket` (B197): the relay writes at least once
   * per `heartbeat` ms, so `HEARTBEAT_MISSES` of them without a frame is a
   * link that stopped delivering without closing — a partition, a NAT
   * dropping state. The socket is abandoned (its close handshake could
   * never complete) and the outage reported at once; the reconnect
   * follows as for any close. */
  private heartbeat(socket: WebSocketLike, heartbeat: number): void {
    this.quiet();
    this.heard = monotonicNow();
    const limit = heartbeat * HEARTBEAT_MISSES;
    this.watchdog = setInterval(() => {
      if (monotonicNow() - this.heard <= limit) return;
      this.lose(
        socket,
        new Error(`relay connection silent for ${limit} ms (heartbeat)`),
      );
      socket.close(4000, 'heartbeat');
    }, heartbeat);
    (this.watchdog as { unref?: () => void }).unref?.();
  }

  /** Since the relay connection last delivered a frame (its heartbeats
   * included); null before the first one. A stalled connection's grows
   * through the reconnect, until the next frame. */
  quietMs(): number | null {
    return this.heard === 0 ? null : monotonicNow() - this.heard;
  }

  private quiet(): void {
    if (this.watchdog !== undefined) clearInterval(this.watchdog);
    this.watchdog = undefined;
  }

  /** A connect attempt or an established connection failed: try the next
   * URL at once, and take the backoff only when the whole round has
   * refused (specs/relay-ha.md "The client: a list of relay URLs"). */
  private failed(error: Error): void {
    this.refusals.set(this.urls[this.index], error.message);
    this.index = (this.index + 1) % this.urls.length;
    const spent = ++this.round >= this.urls.length;
    if (!this.ever) {
      if (!spent) {
        this.connect();
        return;
      }
      const pending = this.pending;
      this.pending = undefined;
      pending?.reject(
        new CosmoError({
          reason: 'live-stream',
          message: `cosmo: cannot reach the relay at ${
            [...this.refusals].map(([url, why]) => `${url} (${why})`).join(', ')
          } — is \`cosmo relay\` running, does subscribe.relay.url name its stream path (${STREAM_PATH}; any other path is refused), does subscribe.relay.token match its token, and (with \`--ha\`) does subscribe.relay.url list the leader's address? (docs/relay/running.md, docs/relay/failover.md)`,
          cause: error,
        }),
      );
      return;
    }
    if (!this.stalled) this.sink.lost(error);
    this.stalled = false;
    if (!spent) {
      this.connect();
      return;
    }
    // The fork's schedule, with the shift bounded: `50 << 26` overflows
    // int32 to a negative delay, which turns a long outage into a hot
    // reconnect loop.
    const delay = Math.min(1000, 50 << Math.min(this.attempt++, 5));
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.connect();
    }, delay);
  }

  private frame(
    text: string,
    socket: WebSocketLike,
    url: string,
  ): void {
    const frame = parseFrame<ServerFrame>(text);
    if (frame === null) {
      socket.close(1008, 'protocol');
      return;
    }
    const relay = this.counters.relay!;
    this.heard = monotonicNow();
    switch (frame.t) {
      case 'ready': {
        this.ready = true;
        this.attempt = 0;
        if (typeof frame.heartbeat === 'number' && frame.heartbeat > 0) {
          this.heartbeat(socket, frame.heartbeat);
        }
        const position = parseLsn(frame.position);
        // Resumed: the replayed frames after `since` follow and advance it
        // themselves. Not resumed: everything is stale anyway; history
        // restarts here.
        if (!frame.resumed) this.advance(position);
        // The hello carried the whole table set and every registration:
        // this frame acknowledges the lot.
        this.acks.splice(0).forEach((ack) => ack());
        this.matching = frame.matching === true;
        relay.registrations = this.matching ? this.regs.size : 0;
        // On the transaction chain, like `registered` below: a registration
        // acknowledgement closes an exposure window, and closing it while a
        // frame the old registration produced is still queued would drop the
        // marks that window exists for (specs/relay-membership.md).
        const carried = [...this.regAcks.values()].flat();
        this.regAcks.clear();
        this.chain = this.chain.then(() => {
          for (const ack of carried) ack();
        });
        if (
          this.options.matching === true && !this.matching && !this.declined
        ) {
          this.declined = true;
          this.warn(
            'relay-matching-declined',
            "the relay did not take this client's registrations — it is an older `cosmo relay`, or this client parses types with its own driver `types`; live queries keep working, matched in-process (docs/relay/matching.md)",
          );
        }
        if (this.ever) {
          relay.reconnects++;
          if (frame.resumed) relay.resumed++;
        }
        this.ever = true;
        this.round = 0;
        this.stalled = false;
        if (relay.url !== null && relay.url !== url) relay.failovers++;
        relay.url = url;
        // Before the stale marks `subscribed` may place: what the engine
        // encodes from here on depends on this answer.
        this.deltas = this.matching && frame.deltas === true;
        // `hello` carried every registration and `ready` acknowledges the
        // lot, so this is exactly what the relay holds now — less what
        // changed after the hello was built, which goes out next.
        const greeted = this.greeted!;
        this.greeted = undefined;
        this.held.clear();
        if (this.matching) {
          for (const [sub, tables] of this.regs) {
            if (greeted.regs.get(sub) === tables) this.held.set(sub, tables);
          }
        }
        this.catchUp(socket, greeted);
        this.sink.negotiated({
          membership: this.matching && frame.membership === true,
        });
        this.sink.subscribed({ resumed: frame.resumed });
        const pending = this.pending;
        this.pending = undefined;
        pending?.resolve();
        return;
      }
      case 'watching':
        this.acks.shift()?.();
        return;
      case 'resend': {
        // The relay holds no new registration for this subscription, so the
        // app is still inside its exposure window; sending the whole thing
        // closes it (specs/relay-membership.md "The delta").
        const tables = this.regs.get(frame.sub);
        this.held.delete(frame.sub);
        if (tables === undefined) return;
        const frame_: RegisterFrame = {
          t: 'register',
          sub: frame.sub,
          epoch: this.nextEpoch(frame.sub),
          tables,
        };
        this.socket?.send(JSON.stringify(frame_));
        relay.resends++;
        return;
      }
      case 'registered': {
        // Released on the transaction chain, so that every frame the relay
        // produced before it applied this registration has been consumed
        // first — the invariant the exposure window rests on
        // (specs/relay-membership.md "The exposure window").
        const waiting = this.regAcks.get(frame.sub)?.splice(0) ?? [];
        this.regAcks.delete(frame.sub);
        // Nothing else is in flight for this subscription, so what it holds
        // is what this client last sent: the base a delta may name.
        const sent = this.regs.get(frame.sub);
        if (sent !== undefined) this.held.set(frame.sub, sent);
        relay.registrations = this.regs.size;
        // (`forEach`, not a loop: whether anyone still waits — a registration
        // dropped before its answer has nobody — is timing, and a loop's
        // zero-iteration branch made the coverage gate depend on it.)
        this.chain = this.chain.then(() => waiting.forEach((ack) => ack()));
        return;
      }
      case 'position':
        this.advance(parseLsn(frame.lsn));
        return;
      case 'stalled':
        // The socket is fine; the relay's own stream is not, so nothing it
        // watches can be invalidated. One outage — the close a demotion
        // brings is the same event (specs/relay-ha.md "Demotion").
        relay.stalls++;
        this.stalled = true;
        this.advance(parseLsn(frame.position));
        this.sink.lost(
          new Error(frame.reason),
          `cosmo: the relay's replication stream is down (${frame.reason}) — live results lag until it is back, or until the relay hands over (docs/relay/failover.md)`,
        );
        return;
      case 'streaming':
        // The stall ended with history intact: the gap arrives as ordinary
        // transactions, and the app's outage closes.
        this.stalled = false;
        this.advance(parseLsn(frame.position));
        this.sink.subscribed({ resumed: true });
        return;
      case 'reset':
        relay.resets++;
        this.stalled = false;
        this.advance(parseLsn(frame.position));
        // A reset only ever follows a stream that came back, so it ends a
        // stall as well as marking everything stale.
        this.sink.reset();
        return;
      case 'marks':
      case 'tx': {
        const marks = frame.t === 'marks' ? frame.marks : undefined;
        if (marks === undefined) relay.framesIn++;
        else {
          relay.marksIn++;
          relay.marked += marks.length;
        }
        const parsers = (this.sql.options as unknown as {
          parsers: Record<number, Parser>;
        }).parsers;
        let changes;
        try {
          changes = decodeTx(
            frame.t === 'marks' ? rowsOf(frame) : frame,
            parsers,
          );
        } catch {
          socket.close(1008, 'protocol');
          return;
        }
        const lsn = parseLsn(frame.lsn);
        // The frame's lsn is the commit record's end LSN — what the slot
        // confirms and the resume key; it serves the replica barrier too
        // (a standby past it has replayed the whole commit record).
        const info: TransactionInfo = {
          xid: frame.xid,
          streaming: false,
          lsn: frame.lsn,
          end: frame.lsn,
          date: new Date(frame.date),
          ack: () => {},
        };
        this.chain = this.chain.then(async () => {
          await this.sink.consume(iterate(changes), info, marks);
          this.advance(lsn);
        });
        return;
      }
    }
  }

  private advance(lsn: bigint): void {
    if (this.since !== null && lsn <= this.since) return;
    this.since = lsn;
    this.counters.relay!.positionLsn = formatLsn(lsn);
  }

  /** Send the change; while connected, the first read on an added table
   * waits for the relay's acknowledgement — the one race the extra hop adds
   * (specs/relay.md "Watch acknowledgement"). Disconnected, the pending
   * `hello` carries the whole set and `ready` acknowledges it. */
  watch(
    added: readonly string[],
    removed: readonly string[],
  ): Promise<void> | null {
    for (const table of removed) this.tables.delete(table);
    for (const table of added) this.tables.add(table);
    if (!this.ready || this.socket === undefined) {
      // Between the hello and its `ready`: `ready` sends the difference,
      // and a first read on an added table waits for its answer (B435).
      if (this.greeted === undefined || added.length === 0) return null;
      return new Promise<void>((resolve) => this.lateWatches.push(resolve));
    }
    const frame: WatchFrame = {
      t: 'watch',
      add: [...added],
      remove: [...removed],
    };
    this.socket.send(JSON.stringify(frame));
    if (added.length === 0) {
      this.acks.push(() => {});
      return null;
    }
    return new Promise<void>((resolve) => this.acks.push(resolve));
  }

  /** Send what changed between the hello and its `ready` (B435): the
   * table set's difference as one watch, and every registration made,
   * replaced or dropped meanwhile. Whoever waited on those changes waits
   * for the relay's answer to these frames, as if they had been made
   * connected. */
  private catchUp(
    socket: WebSocketLike,
    greeted: { tables: Set<string>; regs: Map<number, WireRegistration> },
  ): void {
    const add = [...this.tables].filter((table) => !greeted.tables.has(table));
    const remove = [...greeted.tables].filter((table) =>
      !this.tables.has(table)
    );
    const watchers = this.lateWatches.splice(0);
    if (add.length > 0 || remove.length > 0) {
      const frame: WatchFrame = { t: 'watch', add, remove };
      socket.send(JSON.stringify(frame));
      this.acks.push(() => watchers.forEach((ack) => ack()));
    } else {
      // Added and removed again before the hello was answered.
      watchers.forEach((ack) => ack());
    }
    const late = new Map(this.lateRegs);
    this.lateRegs.clear();
    if (!this.matching) {
      // The relay declined: nothing is matched there, nothing to wait for.
      for (const waiting of late.values()) waiting.forEach((ack) => ack());
      return;
    }
    for (const sub of greeted.regs.keys()) {
      if (this.regs.has(sub)) continue;
      const frame: DeregisterFrame = { t: 'deregister', sub };
      socket.send(JSON.stringify(frame));
    }
    for (const [sub, tables] of this.regs) {
      if (greeted.regs.get(sub) === tables) continue;
      const frame: RegisterFrame = {
        t: 'register',
        sub,
        epoch: this.nextEpoch(sub),
        tables,
      };
      socket.send(JSON.stringify(frame));
      // Every change since the hello went through register(), which left
      // its waiters here.
      this.regAcks.set(sub, late.get(sub)!);
    }
  }

  /** Publish one subscription's registration. While connected the first
   * read waits for `registered` — the relay must hold the registration
   * before a transaction it should mark can arrive (specs/relay-matching.md
   * "the registration acknowledgement"). Disconnected, the pending `hello`
   * carries it and `ready` acknowledges it, so nothing hangs on a relay
   * that is down. */
  register(sub: number, tables: WireRegistration): Promise<void> | null {
    if (this.options.matching !== true) return null;
    const base = this.held.get(sub);
    this.regs.set(sub, tables);
    // Anything in flight makes the base unknowable until it is acknowledged.
    this.held.delete(sub);
    if (!this.ready || this.socket === undefined) {
      // Between the hello and its `ready`, neither carries it: `ready`
      // sends it, and the first read waits for the answer (B435).
      if (this.greeted === undefined) return null;
      return new Promise<void>((resolve) => {
        const waiting = this.lateRegs.get(sub) ?? [];
        waiting.push(resolve);
        this.lateRegs.set(sub, waiting);
      });
    }
    if (!this.matching) return null;
    const epoch = this.nextEpoch(sub);
    const full = JSON.stringify(
      { t: 'register', sub, epoch, tables } as RegisterFrame,
    );
    this.socket.send(this.swap(sub, epoch, base, tables, full));
    return new Promise<void>((resolve) => {
      const waiting = this.regAcks.get(sub) ?? [];
      waiting.push(resolve);
      this.regAcks.set(sub, waiting);
    });
  }

  /** The next epoch for a subscription. Epochs climb per subscription and
   * never reset: the relay ignores one it has already passed, which is how
   * a swap overtaken on the wire is discarded rather than applied late. */
  private nextEpoch(sub: number): number {
    const epoch = (this.epochs.get(sub) ?? 0) + 1;
    this.epochs.set(sub, epoch);
    return epoch;
  }

  /** The frame to send for a swap: the delta when the relay takes one, it
   * can express the change, and it is actually smaller — a swap that moves
   * more keys than it keeps is better said outright (B43). Falling back is
   * always correct, so every condition here is an optimization and none is
   * a correctness rule. */
  private swap(
    sub: number,
    epoch: number,
    base: WireRegistration | undefined,
    tables: WireRegistration,
    full: string,
  ): string {
    if (!this.deltas || base === undefined) return full;
    const moved = diffMembership(base, tables);
    if (moved === null) return full;
    const frame: RegisterDeltaFrame = {
      t: 'register-delta',
      sub,
      epoch,
      base: membershipHash(base),
      tables: moved,
    };
    const text = JSON.stringify(frame);
    if (text.length >= full.length) return full;
    this.counters.relay!.deltas++;
    this.counters.relay!.deltaBytes += full.length - text.length;
    return text;
  }

  deregister(sub: number): void {
    if (this.options.matching !== true) return;
    this.regs.delete(sub);
    this.epochs.delete(sub);
    this.held.delete(sub);
    this.regAcks.get(sub)?.splice(0).forEach((ack) => ack());
    this.regAcks.delete(sub);
    this.lateRegs.get(sub)?.splice(0).forEach((ack) => ack());
    this.lateRegs.delete(sub);
    if (!this.ready || this.socket === undefined || !this.matching) return;
    const frame: DeregisterFrame = { t: 'deregister', sub };
    this.socket.send(JSON.stringify(frame));
    this.counters.relay!.registrations = this.regs.size;
  }

  /** The type OIDs this client's driver parses with the caller's own
   * `types` — the one way the relay could canonicalize a value differently
   * (specs/relay-matching.md). Any entry refuses matching for the whole
   * connection; a cosmo-built instance declares none. */
  private overrides(): number[] {
    const types = (this.sql.options as unknown as {
      types?: Record<string, { from?: number | number[] }>;
    }).types;
    if (types === undefined) return [];
    const oids: number[] = [];
    for (const type of Object.values(types)) {
      const from = type?.from;
      if (typeof from === 'number') oids.push(from);
      else if (Array.isArray(from)) oids.push(...from);
    }
    return oids;
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.quiet();
    const socket = this.socket;
    this.socket = undefined;
    socket?.close(1000, 'disconnect');
  }
}

async function* iterate<T>(items: readonly T[]): AsyncIterable<T> {
  for (const item of items) yield item;
}
