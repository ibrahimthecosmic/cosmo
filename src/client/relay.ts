// The relay transport (specs/relay.md "The client in relay mode"): a
// WebSocket to `cosmo relay` presenting the engine the exact shape the fork's
// stream does — one change iterable per committed transaction with
// driver-parsed values, `subscribed({ resumed })` per (re)connect, one `lost`
// per outage. A relay-mode client holds no slot and needs no `REPLICATION`
// privilege. The global `WebSocket` client keeps this runtime-agnostic.
import type { Sql, TransactionInfo } from 'postgres';
import type { Counters } from './metrics.ts';
import { CosmoError } from './errors.ts';
import type { Transport, TransportSink } from './transport.ts';
import type { WireRegistration } from './registration.ts';
import {
  decodeTx,
  type DeregisterFrame,
  formatLsn,
  type HelloFrame,
  parseFrame,
  parseLsn,
  type Parser,
  type RegisterFrame,
  rowsOf,
  type ServerFrame,
  SUBPROTOCOL,
  tokenProtocol,
  type WatchFrame,
} from './wire.ts';

export interface RelayClientOptions {
  /** `ws://` or `wss://…/v1/stream`. */
  url: string;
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
  framesIn: number;
  positionLsn: string | null;
  /** Relay-side matching (specs/relay-matching.md): `marks` frames in,
   * marks they carried, registrations the relay holds for this client.
   * Zero throughout in `tx` mode. */
  marksIn: number;
  marked: number;
  registrations: number;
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

/** Validated once, synchronously, at `createClient`. */
export function validateRelayOptions(
  options: RelayClientOptions,
  slot: string | undefined,
): void {
  if (slot !== undefined) {
    throw new CosmoError(
      'cosmo: subscribe.relay and subscribe.slot are exclusive — a relay-mode client holds no replication slot (specs/relay.md)',
    );
  }
  let url: URL;
  try {
    url = new URL(options.url);
  } catch {
    throw new CosmoError(
      `cosmo: subscribe.relay.url "${options.url}" is not a URL`,
    );
  }
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    throw new CosmoError(
      `cosmo: subscribe.relay.url must be a ws:// or wss:// URL, got "${options.url}"`,
    );
  }
}

export class RelayTransport implements Transport {
  readonly kind = 'relay connection';
  private readonly options: RelayClientOptions;
  private readonly sql: Sql;
  private readonly counters: Counters['live'];
  private sink!: TransportSink;
  private socket: WebSocketLike | undefined;
  /** `ready` received on the current socket. */
  private ready = false;
  /** Ever connected: a later loss is an outage, not a setup failure. */
  private ever = false;
  private stopped = false;
  private attempt = 0;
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
  /** Epoch per subscription — a swap the relay may receive out of order. */
  private readonly epochs = new Map<number, number>();
  /** The relay agreed to match (answered in `ready`). */
  private matching = false;
  /** The "it declined" line is said once per client, not per reconnect. */
  private declined = false;
  /** Transactions are handed to the engine strictly in stream order. */
  private chain: Promise<void> = Promise.resolve();

  constructor(
    options: RelayClientOptions,
    sql: Sql,
    counters: Counters['live'],
  ) {
    this.options = options;
    this.sql = sql;
    this.counters = counters;
    counters.relay = {
      reconnects: 0,
      resumed: 0,
      resets: 0,
      framesIn: 0,
      positionLsn: null,
      marksIn: 0,
      marked: 0,
      registrations: 0,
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
      this.connect(resolve, reject);
    });
  }

  private connect(
    resolve?: () => void,
    reject?: (error: Error) => void,
  ): void {
    const protocols = [SUBPROTOCOL];
    if (this.options.token !== undefined) {
      protocols.push(tokenProtocol(this.options.token));
    }
    let socket: WebSocketLike;
    try {
      socket = new WebSocket(
        this.options.url,
        protocols,
      ) as unknown as WebSocketLike;
      // deno-coverage-ignore-start -- the URL was validated at createClient;
      // a synchronous constructor failure is a runtime without WebSocket
    } catch (error) {
      this.failed(
        error instanceof Error ? error : new Error(String(error)),
        reject,
      );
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
        hello.overrides = this.overrides();
        if (this.regs.size > 0) {
          const regs: Record<string, WireRegistration> = {};
          for (const [sub, tables] of this.regs) regs[String(sub)] = tables;
          hello.regs = regs;
        }
      }
      socket.send(JSON.stringify(hello));
    };
    socket.onmessage = (event) => {
      if (this.socket !== socket) return;
      this.frame(String(event.data), socket, resolve);
    };
    socket.onerror = () => {}; // the close follows
    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      // stop() detaches the socket before closing it, so this is never a
      // close we asked for.
      this.socket = undefined;
      this.ready = false;
      this.acks.splice(0).forEach((ack) => ack());
      this.failed(
        new Error(
          `relay connection closed (code ${event.code}${
            event.reason ? `, ${event.reason}` : ''
          })`,
        ),
        reject,
      );
    };
  }

  /** A connect attempt or an established connection failed. */
  private failed(error: Error, reject?: (error: Error) => void): void {
    if (!this.ever) {
      reject?.(
        new CosmoError(
          `cosmo: cannot reach the relay at ${this.options.url} (${error.message}) — is \`cosmo relay\` running, and does subscribe.relay.token match its token? (specs/relay.md)`,
          { cause: error },
        ),
      );
      return;
    }
    this.sink.lost(error);
    const delay = Math.min(1000, 50 << this.attempt++);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.connect();
    }, delay);
  }

  private frame(
    text: string,
    socket: WebSocketLike,
    resolve?: () => void,
  ): void {
    const frame = parseFrame<ServerFrame>(text);
    if (frame === null) {
      socket.close(1008, 'protocol');
      return;
    }
    const relay = this.counters.relay!;
    switch (frame.t) {
      case 'ready': {
        this.ready = true;
        this.attempt = 0;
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
        for (const waiting of this.regAcks.values()) {
          waiting.splice(0).forEach((ack) => ack());
        }
        this.regAcks.clear();
        if (
          this.options.matching === true && !this.matching && !this.declined
        ) {
          this.declined = true;
          console.warn(
            "cosmo: the relay did not take this client's registrations — it is an older `cosmo relay`, or this client parses types with its own driver `types`; live queries keep working, matched in-process (specs/relay-matching.md)",
          );
        }
        if (this.ever) {
          relay.reconnects++;
          if (frame.resumed) relay.resumed++;
        }
        this.ever = true;
        this.sink.subscribed({ resumed: frame.resumed });
        resolve?.();
        return;
      }
      case 'watching':
        this.acks.shift()?.();
        return;
      case 'registered': {
        this.regAcks.get(frame.sub)?.splice(0).forEach((ack) => ack());
        this.regAcks.delete(frame.sub);
        relay.registrations = this.regs.size;
        return;
      }
      case 'position':
        this.advance(parseLsn(frame.lsn));
        return;
      case 'reset':
        relay.resets++;
        this.advance(parseLsn(frame.position));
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
    if (!this.ready || this.socket === undefined) return null;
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

  /** Publish one subscription's registration. While connected the first
   * read waits for `registered` — the relay must hold the registration
   * before a transaction it should mark can arrive (specs/relay-matching.md
   * "the registration acknowledgement"). Disconnected, the pending `hello`
   * carries it and `ready` acknowledges it, so nothing hangs on a relay
   * that is down. */
  register(sub: number, tables: WireRegistration): Promise<void> | null {
    if (this.options.matching !== true) return null;
    this.regs.set(sub, tables);
    if (!this.ready || this.socket === undefined || !this.matching) return null;
    const epoch = (this.epochs.get(sub) ?? 0) + 1;
    this.epochs.set(sub, epoch);
    const frame: RegisterFrame = { t: 'register', sub, epoch, tables };
    this.socket.send(JSON.stringify(frame));
    return new Promise<void>((resolve) => {
      const waiting = this.regAcks.get(sub) ?? [];
      waiting.push(resolve);
      this.regAcks.set(sub, waiting);
    });
  }

  deregister(sub: number): void {
    if (this.options.matching !== true) return;
    this.regs.delete(sub);
    this.epochs.delete(sub);
    this.regAcks.get(sub)?.splice(0).forEach((ack) => ack());
    this.regAcks.delete(sub);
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
    const socket = this.socket;
    this.socket = undefined;
    socket?.close(1000, 'disconnect');
  }
}

async function* iterate<T>(items: readonly T[]): AsyncIterable<T> {
  for (const item of items) yield item;
}
