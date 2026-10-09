// `cosmo relay` (specs/relay.md "Step 2"): one process per database owns
// one durable replication slot, decodes the stream once with the fork's
// `subscribe_raw` + `subscribe_tables`, and fans each committed transaction
// out over WebSocket to the app instances watching a table it touched. The
// core (src/relay/mod.ts) is runtime-agnostic; this file is the wiring:
// config, the start-time checks, the replication subscription, the
// listener, and an orderly shutdown.
//
// With `--ha` (specs/relay-ha.md) it is also the role machine: a process
// that finds the slot held stands by, polls for it, and takes over when it
// clears — the slot itself is the lock, since Postgres allows exactly one
// walsender on it. A leader that loses the stream tells its apps, and then
// stops serving them rather than leaving them attached to a relay that
// cannot invalidate anything. With priorities ("Preference and failback")
// every process advertises itself in the `application_name` of the sessions
// it already holds, reads the others from `pg_stat_activity` on the same
// poll, and a leader hands the slot to a healthier-placed standby.
import postgres from 'postgres';
import type {
  SubscribeInfo,
  TransactionChange,
  TransactionInfo,
} from 'postgres';
import { CliError, UsageError } from './config.ts';
import { Relay } from '../relay/mod.ts';
import {
  advertise,
  ADVERTISEMENT_LIKE,
  type Clock,
  decideRole,
  newInstance,
  type Peer,
  type Role,
  type Self,
  type Session,
  slotTag,
  summarizePeers,
  type Timing,
} from '../relay/preference.ts';
import type { Parser } from '../client/wire.ts';
import { STARTUP_PARAMETERS } from '../client/settings.ts';
import { type Listener, serve } from '../runtime/serve.ts';
import { onTerminate } from '../runtime/env.ts';
import {
  clearInterval,
  clearTimeout,
  monotonicNow,
  setInterval,
  setTimeout,
} from '../runtime/timers.ts';

export const RELAY_DEFAULTS = {
  listen: '127.0.0.1:7433',
  replayBytes: 64 * 1024 * 1024,
  socketBytes: 8 * 1024 * 1024,
  /** What one transaction may buffer before its tables go whole-table
   * (B330): below `socketBytes`, so one transaction alone never trips the
   * backlog disconnect. */
  txBytes: 4 * 1024 * 1024,
  /** How often a standby asks whether the slot is free (specs/relay-ha.md
   * "Acquisition"). */
  acquireIntervalMs: 1000,
  /** Decode-everything window at start (specs/relay.md "Start-up grace"). */
  graceMs: 2000,
  /** The same window after a takeover, where the apps' reconnect also has
   * to notice a dead socket and walk their URL list. */
  takeoverGraceMs: 10_000,
  /** How long a leader with no stream keeps serving before it demotes,
   * when it cannot reach Postgres to learn that it was replaced. */
  stallTimeoutMs: 30_000,
  /** How long a process that stepped down leaves the slot alone, so the
   * standby is the one that takes it (specs/relay-ha.md "Step-down"). */
  stepDownHoldMs: 10_000,
  /** This process's standing among the set: higher wins, equal is no
   * preference (specs/relay-ha.md "Preference and failback"). */
  priority: 0,
  /** How long a healthier-placed standby must stand before the leader hands
   * the slot to it; 0 disables failback and keeps the acquisition side. */
  failbackAfterMs: 30_000,
};

export interface RelayCommandOptions {
  url: string;
  publication: string;
  /** `host:port`; port 0 binds a free one. */
  listen: string;
  /** The durable slot; `temporary` makes it the fork's temporary slot
   * instead (development). */
  slot: string;
  temporary: boolean;
  /** The shared secret, already resolved from its `env:` reference; null
   * only with `insecureNoAuth`, which then requires a loopback `listen`. */
  token: string | null;
  insecureNoAuth: boolean;
  replayBytes: number;
  socketBytes: number;
  txBytes?: number;
  /** Stand by instead of exiting when the slot is held, and take it over
   * when it clears (specs/relay-ha.md). */
  ha?: boolean;
  acquireIntervalMs?: number;
  graceMs?: number;
  takeoverGraceMs?: number;
  stallTimeoutMs?: number;
  stepDownHoldMs?: number;
  priority?: number;
  failbackAfterMs?: number;
  log: (line: string) => void;
  /** Test knobs (specs/relay.md "Filtering and the position watermark"). */
  positionDelayMs?: number;
  heartbeatMs?: number;
  pingMs?: number;
  lingerMs?: number;
}

export interface RelayHandle {
  hostname: string;
  port: number;
  /** The slot streaming (the fork's temporary name when `temporary`), or
   * the configured name while standing by. */
  readonly slot: string;
  relay: Relay;
  /** Sockets closed, listener down, consumer released, pool ended. */
  close(): Promise<void>;
}

const SLOT_NAME = /^[a-z0-9_]{1,63}$/;

/** `host:port` (IPv6 in brackets) → the parts, or a CliError. */
export function parseListen(
  listen: string,
): { hostname: string; port: number } {
  const match = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(listen);
  if (match === null) {
    throw new UsageError(
      `cosmo relay: --listen must be host:port, got "${listen}"`,
    );
  }
  const hostname = match[1].startsWith('[') ? match[1].slice(1, -1) : match[1];
  const port = Number(match[2]);
  if (port > 65535) {
    throw new UsageError(`cosmo relay: port ${match[2]} is out of range`);
  }
  return { hostname, port };
}

function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '::1' ||
    /^127\.\d+\.\d+\.\d+$/.test(hostname);
}

type Sql = ReturnType<typeof postgres>;

/** Seconds a connection attempt may take before it fails, on the probe and
 * on every acquisition: a standby polls a database that may be gone, and a
 * refused connection should be an answer, not a wait. It does not cover the
 * connection that is accepted and then dropped — see `abandon`. */
const CONNECT_TIMEOUT = 5;

/** One poll's row: the slot (absent: no row), its database and this
 * session's, and the advertising sessions of this database. */
interface Observed {
  activePid: number | null;
  lsn: string | null;
  slotDatabase: string | null;
  database: string;
  peers: Session[];
}

/** The driver's query handle, as far as abandoning one needs it (the same
 * shape `src/client/execute.ts` cancels with). */
interface Cancelable {
  cancel(): Promise<void> | void;
}

/** `55006 object_in_use`: the slot is streaming to another walsender —
 * the whole verdict a standby needs, and the signal that fences a leader
 * whose stream is gone (specs/relay-ha.md "Demotion"). */
function isHeld(error: unknown): boolean {
  return (error as { code?: string })?.code === '55006';
}

async function currentPosition(sql: Sql): Promise<string> {
  const rows = await sql<{ lsn: string }[]>`
    select pg_current_wal_lsn()::text as lsn
  `;
  return rows[0].lsn;
}

/** The acquisition cadence (specs/relay-ha.md "Acquisition"): a pending
 * timer or the poll it started — never both, and never two polls. A poll
 * reschedules itself when it ends, so `schedule()` while one runs does
 * nothing. It once started a second loop instead: a demotion fired
 * mid-poll — the stall timer, while a leader's poll hangs on a partitioned
 * database — and two standby loops then raced each other for the slot
 * when it came back, the loser's 55006 demoting the winner while its
 * stream held the slot (backlog B85). `delay` is read each time the next
 * poll is scheduled, which is how a step-down's hold reaches the poll
 * after a running one. */
export class PollLoop {
  private readonly poll: () => Promise<void>;
  private readonly delay: () => number;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private stopped = false;

  constructor(poll: () => Promise<void>, delay: () => number) {
    this.poll = poll;
    this.delay = delay;
  }

  /** The next poll, unless one is already pending or running. */
  schedule(): void {
    if (this.stopped || this.timer !== undefined || this.running) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.run();
    }, this.delay());
  }

  /** A pending poll replaced by one on the current delay. */
  reset(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.schedule();
  }

  /** No poll after this: a pending one is cancelled, a running one
   * finishes and schedules nothing. */
  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private async run(): Promise<void> {
    // deno-coverage-ignore-start -- a timer whose callback was already
    // queued when `stop()` cleared it: no sequencing can time it, and
    // without the guard a closing process could take the slot it is about
    // to abandon.
    if (this.stopped) return;
    // deno-coverage-ignore-stop
    this.running = true;
    try {
      await this.poll();
    } finally {
      this.running = false;
    }
    this.schedule();
  }
}

/** What one poll sees: the slot's holder and position, and the other
 * relays of the set (specs/relay-ha.md "Preference and failback"). */
interface Observation {
  activePid: number | null;
  lsn: string | null;
  peers: Peer[];
}

/** The role machine: one process, standby until it holds the slot. Without
 * `--ha` it promotes once at start or the command fails, and never
 * demotes — every behaviour of specs/relay.md is unchanged there. */
class Supervisor {
  private readonly options: RelayCommandOptions;
  private readonly probe: Sql;
  private readonly relay: Relay;
  private readonly acquireInterval: number;
  private readonly takeoverGrace: number;
  private readonly stallTimeout: number;
  private readonly stepDownHold: number;
  private readonly graceMs: number;
  private readonly attemptTimeout: number;
  private readonly priority: number;
  /** The slot this process's set is defined by: peers on another slot in
   * the same database are not part of it (specs/relay-ha.md). */
  private readonly tag: string;
  private readonly timing: Timing;
  private stream:
    | {
      sql: Sql;
      unsubscribe: () => void;
      position: () => string | null;
      watermark: ReturnType<typeof setInterval>;
      slot: string;
    }
    | undefined;
  private readonly loop: PollLoop;
  private stallTimer: ReturnType<typeof setTimeout> | undefined;
  /** The first attempt of a process that starts with a free slot is a cold
   * start; every promotion after that is a takeover. */
  private first = true;
  /** The pid last logged as holding the slot — the wait is one line per
   * leader, not one per poll. */
  private announced = 0;
  /** A failing poll is logged once, not every interval. The two roles keep
   * their own latch: a leader's poll can reject **after** the demotion it
   * did not cause, and one shared flag would let that swallow the
   * standby's own report of the same outage. */
  private polling = true;
  private overseeing = true;
  /** The pid the last poll saw holding the slot. */
  private held = 0;
  /** An acquisition in flight. Shutdown waits for it: a subscribe that
   * resolved after `close()` would hold the slot for a process that is
   * already gone. */
  private inflight: Promise<unknown> | undefined;
  /** Until when this process leaves the slot alone after stepping down —
   * the window in which the standby takes it. */
  private holdUntil = 0;
  /** The decision's memory between polls (specs/relay-ha.md "Preference
   * and failback"). */
  private clock: Clock = {
    preferredSince: undefined,
    deferringSince: undefined,
  };
  /** Every instance this leader has handed the slot to and which did not
   * take it: none of them is offered it again while it stays up. A set,
   * because with two stuck peers a single memory would alternate between
   * them — recording the second un-excludes the first — and hand the slot
   * over for ever, one app outage per failback period. `decideRole` keeps
   * it; this only carries it from one poll to the next, like the clock. */
  private yieldedTo: ReadonlySet<string> = new Set();
  /** The preferred peer this standby is deferring to, and the one it was
   * last logged as deferring to — one line per peer, not per poll. */
  private deferringTo: Peer | undefined;
  private deferred: string | undefined;
  /** The peer whose exhausted deferral was logged. */
  private exhausted: string | undefined;
  /** Peers whose health this process cannot read, each warned about once. */
  private readonly unreadable = new Set<string>();

  constructor(options: RelayCommandOptions, probe: Sql, relay: Relay) {
    this.options = options;
    this.probe = probe;
    this.relay = relay;
    this.acquireInterval = options.acquireIntervalMs ??
      RELAY_DEFAULTS.acquireIntervalMs;
    this.graceMs = options.graceMs ?? RELAY_DEFAULTS.graceMs;
    this.takeoverGrace = options.takeoverGraceMs ??
      RELAY_DEFAULTS.takeoverGraceMs;
    this.stallTimeout = options.stallTimeoutMs ?? RELAY_DEFAULTS.stallTimeoutMs;
    this.stepDownHold = options.stepDownHoldMs ??
      RELAY_DEFAULTS.stepDownHoldMs;
    this.attemptTimeout = Math.max(2000, this.acquireInterval * 3);
    this.loop = new PollLoop(
      () => this.poll(),
      () => Math.max(this.acquireInterval, this.holdUntil - monotonicNow()),
    );
    this.priority = relay.priority;
    this.tag = slotTag(options.slot);
    // A peer is healthy while its probe polled within the bound a hung poll
    // is cancelled at, and a standby defers a free slot for the same bound.
    this.timing = {
      failbackAfterMs: options.failbackAfterMs ??
        RELAY_DEFAULTS.failbackAfterMs,
      deferMs: this.attemptTimeout,
    };
  }

  get slot(): string {
    return this.stream?.slot ?? this.options.slot;
  }

  /** What this process advertises: leading, or — under `--ha` — standing
   * by. Without the flag it leads or exits, so its probe says so. */
  private role(): Role {
    return this.stream !== undefined || this.options.ha !== true
      ? 'leader'
      : 'standby';
  }

  private self(): Self {
    return {
      role: this.stream === undefined ? 'standby' : 'leader',
      priority: this.priority,
      yieldedTo: this.yieldedTo,
    };
  }

  /** The poll: one cancellable query on the probe connection that reads the
   * slot and every `cosmo-relay` session, and re-labels this session on the
   * way (specs/relay-ha.md "Preference and failback"). */
  private async observe(): Promise<Observation> {
    const name = advertise({
      role: this.role(),
      priority: this.priority,
      slot: this.tag,
      id: this.relay.instance,
    });
    const query = this.probe<Observed[]>`
      select set_config('application_name', ${name}, false) as name,
             s.active_pid as "activePid",
             coalesce(s.confirmed_flush_lsn, s.restart_lsn)::text as lsn,
             s.database::text as "slotDatabase",
             current_database()::text as database,
             (select coalesce(json_agg(json_build_object(
                       'pid', a.pid,
                       'name', a.application_name,
                       'ageMs', round(extract(epoch from now() - a.state_change) * 1000),
                       'readable', pg_has_role(a.usesysid, 'USAGE')
                                   or pg_has_role('pg_read_all_stats', 'USAGE')
                     )), '[]'::json)
                from pg_stat_activity a
                where a.application_name like ${ADVERTISEMENT_LIKE}
                  -- A set is one database's (B333): slot names are
                  -- cluster-wide, so a relay of another database on the
                  -- same name is no peer.
                  and a.datname = current_database()) as peers
      from (select 1) as one
      left join pg_replication_slots s on s.slot_name = ${this.options.slot}
    `;
    // _Probed:_ a connection that is accepted and then dies — a
    // partition, or a firewall dropping an established connection —
    // leaves the driver queueing the query and retrying the connection
    // forever, so `connect_timeout` never fires and a standby would wait
    // in silence instead of reporting and retrying. Cancelling the query
    // rejects it (57014) at once; the CancelRequest's own promise is
    // swallowed, as everywhere else an unhandled rejection would be fatal
    // on Node (specs/cancellation.md).
    const hung = setTimeout(() => {
      Promise.resolve((query as unknown as Cancelable).cancel()).catch(
        () => {},
      );
    }, this.attemptTimeout);
    let rows: Observed[];
    try {
      rows = await query;
    } finally {
      clearTimeout(hung);
    }
    const [row] = rows;
    // Slot names are cluster-wide and the default is the publication's
    // (B333): two apps on two databases that both keep `cosmo` share
    // `cosmo_relay_cosmo`. The second relay was told the slot was held and
    // to pass --ha, and under --ha the two formed one set — the first
    // stepped down to the second, which could never take a slot of another
    // database, and the first database's apps went dark.
    if (row.slotDatabase !== null && row.slotDatabase !== row.database) {
      throw new CliError(
        `cosmo relay: replication slot "${this.options.slot}" belongs to database "${row.slotDatabase}", not "${row.database}" — slot names are cluster-wide; give this database's relay its own relay.slot (--slot), e.g. cosmo_relay_${this.options.publication}_${row.database}`,
      );
    }
    const peers = summarizePeers(
      row.peers,
      this.relay.instance,
      row.activePid,
      this.attemptTimeout,
      this.tag,
    );
    // While leading, the slot's holder is this process: `leaderPid` stays
    // the standby's number (null when free, unknown, or held here).
    this.relay.observeLeader(this.stream === undefined ? row.activePid : null);
    this.relay.observePeers(peers);
    for (const peer of peers) {
      if (peer.readable || this.unreadable.has(peer.id)) continue;
      this.unreadable.add(peer.id);
      this.options.log(
        `cosmo relay: relay ${peer.id} (priority ${peer.priority}) runs as another database role — its health cannot be read, so it is ignored for preference; run every relay of a set as one role, or grant this one pg_read_all_stats (docs/relay/failover.md)`,
      );
    }
    return { activePid: row.activePid, lsn: row.lsn, peers };
  }

  /** One acquisition attempt. `held` when someone else has the slot (the
   * standby's normal answer), `deferred` when it is free but a
   * healthier-placed standby should take it; anything else throws. */
  async attempt(): Promise<'promoted' | 'held' | 'deferred'> {
    const grace = this.first ? this.graceMs : this.takeoverGrace;
    this.first = false;
    let position: string;
    if (this.options.temporary) {
      position = await currentPosition(this.probe);
    } else {
      const seen = await this.observe();
      if (seen.activePid !== null) this.held = seen.activePid;
      if (this.options.ha === true) {
        const { verdict, clock, yieldedTo } = decideRole(
          this.self(),
          seen.peers,
          seen.activePid !== null,
          monotonicNow(),
          this.timing,
          this.clock,
        );
        this.clock = clock;
        this.yieldedTo = yieldedTo;
        if (verdict.verdict === 'wait') return 'held';
        if (verdict.verdict === 'defer') {
          this.deferringTo = verdict.peer;
          this.relay.noteDeferral();
          return 'deferred';
        }
        if (
          verdict.verdict === 'attempt' && verdict.exhausted !== undefined &&
          this.exhausted !== verdict.exhausted.id
        ) {
          this.exhausted = verdict.exhausted.id;
          this.options.log(
            `cosmo relay: relay ${verdict.exhausted.id} (priority ${verdict.exhausted.priority}) did not take the free slot within ${
              Math.round(this.timing.deferMs / 1000)
            }s — attempting`,
          );
        }
      } else if (seen.activePid !== null) {
        return 'held';
      }
      this.deferringTo = undefined;
      // No slot row yet (a cold start creates it), or — for the instant
      // between CREATE_REPLICATION_SLOT and its first confirmation — a row
      // without a position: start from the current position either way.
      position = seen.lsn ?? await currentPosition(this.probe);
    }
    // A fresh instance per attempt: the fork memoizes its first connect, so
    // a reused one answers every later subscribe with the same rejection
    // and could never promote (specs/relay-ha.md "Acquisition", probed).
    const sql = this.instance();
    this.relay.start(position, grace);
    try {
      const handle = await sql.subscribe(
        'transaction',
        (changes: AsyncIterable<TransactionChange>, info: TransactionInfo) =>
          this.relay.consume(changes, info),
        (info: SubscribeInfo) => this.up(info),
        (error: Error) => this.down(error),
        this.options.temporary ? undefined : { slot: this.options.slot },
      );
      this.relay.streamQuiet = () => handle.quietMs;
      const watermark = setInterval(() => {
        if (handle.position !== null) this.relay.advance(handle.position);
      }, this.options.positionDelayMs ?? 5000);
      this.stream = {
        sql,
        unsubscribe: () => handle.unsubscribe(),
        position: () => handle.position,
        watermark,
        slot: handle.slot,
      };
      return 'promoted';
    } catch (error) {
      // The start is undone: nothing was consumed, and a standby must hold
      // no buffer or head from a stream it never had.
      this.relay.demote('acquisition failed');
      await sql.end({ timeout: 1 }).catch(() => {});
      // deno-coverage-ignore-start -- the slot was free at the pre-check and
      // taken before START_REPLICATION: a race no sequencing can time. The
      // standby's ordinary answer comes from the pre-check above.
      if (isHeld(error)) return 'held';
      // deno-coverage-ignore-stop
      throw error;
    }
  }

  /** Poll on the acquisition cadence, in either role: a standby takes the
   * slot when it is free, a leader watches for a standby it should yield
   * to. Only an `--ha` process is ever scheduled. */
  schedule(): void {
    this.loop.schedule();
  }

  /** One poll, in whichever role this process holds now. */
  private async poll(): Promise<void> {
    if (this.stream !== undefined) {
      await this.oversee();
      return;
    }
    const attempt = this.attempt();
    this.inflight = attempt;
    try {
      const result = await attempt;
      this.polling = true;
      if (result === 'held' && this.held !== this.announced) {
        this.announced = this.held;
        this.deferred = undefined;
        this.options.log(this.waiting());
      } else if (
        result === 'deferred' && this.deferringTo!.id !== this.deferred
      ) {
        this.deferred = this.deferringTo!.id;
        // Whoever takes the slot next is news again.
        this.announced = 0;
        this.options.log(this.waiting());
      } else if (result === 'promoted') {
        this.announced = 0;
        this.deferred = undefined;
      }
    } catch (error) {
      // A standby never exits on a database error: it is the process that
      // exists for when something is wrong (specs/relay-ha.md).
      if (this.polling) {
        this.polling = false;
        this.options.log(
          `cosmo relay: standing by — cannot take the slot (${
            (error as Error).message
          })`,
        );
      }
    } finally {
      this.inflight = undefined;
    }
  }

  /** The leader's poll (specs/relay-ha.md "Failback"): read the set, and
   * hand the slot over when a healthier-placed standby has stood for
   * `failbackAfterMs`. */
  private async oversee(): Promise<void> {
    try {
      const seen = await this.observe();
      const { verdict, clock, yieldedTo } = decideRole(
        this.self(),
        seen.peers,
        true,
        monotonicNow(),
        this.timing,
        this.clock,
      );
      this.clock = clock;
      // A hand-over comes back already remembered: if the peer does not
      // take the slot and this process leads again, it is not offered it a
      // second time while it stays up, and a set of stuck ones is exhausted
      // rather than cycled through (specs/relay-ha.md "Why this cannot
      // ping-pong").
      this.yieldedTo = yieldedTo;
      this.overseeing = true;
      if (verdict.verdict !== 'step-down') return;
      this.relay.noteFailback();
      this.stepDown(
        `relay ${verdict.peer.id} (priority ${verdict.peer.priority}) outranks this process (priority ${this.priority})`,
      );
    } catch (error) {
      // The stream is what matters while leading; a poll that cannot read
      // the set is reported once and tried again next interval. A poll
      // that rejects after this process stopped leading — the fence fired
      // while it was in flight — is the standby's outage to report.
      if (this.stream === undefined) return;
      if (this.overseeing) {
        this.overseeing = false;
        this.options.log(
          `cosmo relay: leading — cannot read the set (${
            (error as Error).message
          })`,
        );
      }
    }
  }

  /** The standby's one-line status, shared by the start and the poll:
   * who holds the slot, or who this process is leaving it to. */
  waiting(): string {
    if (this.deferringTo !== undefined) {
      return `cosmo relay: standing by — slot ${this.options.slot} is free, deferring to relay ${this.deferringTo.id} (priority ${this.deferringTo.priority} > ${this.priority})`;
    }
    return `cosmo relay: standing by — slot ${this.options.slot} is held by pid ${this.held}`;
  }

  private up(info: SubscribeInfo): void {
    this.disarm();
    // A reconnect: the fork has just read the slot's confirmed point, which
    // tells the core whether the history it decoded survived (B340). The
    // first connect has no stream recorded yet, and nothing decoded.
    this.relay.streamUp(info, this.stream?.position() ?? null);
  }

  /** The fork reports the loss, then every failed reconnect. The first
   * tells the apps (the core's `stalled`); under `--ha` each one is also a
   * chance to learn that the slot has moved. */
  private down(error: Error): void {
    this.relay.streamLost(error);
    if (this.options.ha !== true || this.stream === undefined) return;
    if (isHeld(error)) {
      // Which process has it is the next poll's news; this one only needs
      // to stop serving.
      this.demote('the slot is now held by another process');
      return;
    }
    if (this.stallTimer !== undefined) return;
    this.stallTimer = setTimeout(() => {
      this.stallTimer = undefined;
      this.demote(
        `no replication stream for ${Math.round(this.stallTimeout / 1000)}s`,
      );
    }, this.stallTimeout);
  }

  private disarm(): void {
    if (this.stallTimer === undefined) return;
    clearTimeout(this.stallTimer);
    this.stallTimer = undefined;
  }

  /** A planned handover (specs/relay-ha.md "Step-down"): stop serving, and
   * leave the slot alone for `stepDownHoldMs` so the standby's poll is the
   * one that takes it. False when this process is not leading after all —
   * then the endpoint answers 409 and nothing moves. A failback is this
   * same handover with the leader's own poll as the caller. */
  stepDown(reason: string): boolean {
    // deno-coverage-ignore-start -- the relay turns leader when the
    // subscribe's `onsubscribe` fires, a moment before `attempt()` records
    // the stream; a request landing inside that window is a race no
    // sequencing can time. Refusing it is what a standby's answer is.
    if (this.stream === undefined) return false;
    // deno-coverage-ignore-stop
    this.holdUntil = monotonicNow() + this.stepDownHold;
    this.options.log(
      `cosmo relay: ${reason} — handing the slot over, leaving it alone for ${
        Math.round(this.stepDownHold / 1000)
      }s`,
    );
    this.demote(reason);
    return true;
  }

  /** Stop serving and go back to standby. Ending the instance is the fence
   * (probed): it sets the fork's `ended` flag, so its reconnect loop stops
   * instead of re-acquiring the slot behind the new leader's back. */
  private demote(reason: string): void {
    const dying = this.stream!;
    this.stream = undefined;
    this.disarm();
    // The role changed, so the once-per-outage report starts again: a
    // standby that cannot poll must say so even if this process already
    // said it could not read the set while leading.
    this.polling = true;
    this.overseeing = true;
    clearInterval(dying.watermark);
    this.relay.demote(reason);
    dying.unsubscribe();
    void dying.sql.end({ timeout: 1 }).catch(() => {});
    // A leader polls too, so there is normally a poll pending — one
    // scheduled before this demotion, without the step-down's hold-off and
    // under the other role. Replacing it is what makes the hold real: left
    // to fire, it would re-acquire the slot this process just handed over,
    // ahead of the standby it handed it to. A poll already running is left
    // to finish; it schedules the next one, hold and all.
    this.loop.reset();
  }

  /** The replication instance for one attempt. Its startup packet carries
   * the leader advertisement, so the walsender that holds the slot says
   * whose it is (specs/relay-ha.md "Preference and failback", probed). */
  private instance(): Sql {
    return postgres(this.options.url, {
      max: 1,
      prepare: false,
      connect_timeout: CONNECT_TIMEOUT,
      connection: {
        // The walsender prints the stream's values in these formats, and
        // every connection's parsers read them (B140).
        ...STARTUP_PARAMETERS,
        application_name: advertise({
          role: 'leader',
          priority: this.priority,
          slot: this.tag,
          id: this.relay.instance,
        }),
      },
      publications: this.options.publication,
      subscribe_raw: true,
      // The decode union: only what some connection watches is ever
      // decoded; asked per change, so a table joining the union counts
      // from its next change on.
      subscribe_tables: (schema: string, table: string) =>
        this.relay.watches(schema, table),
    });
  }

  /** Shutdown step one: no more acquiring, every connection learns the
   * final position and is closed. Any attempt in flight is waited for
   * first, so the stream it may have just taken is one `release()` tears
   * down rather than one that outlives the process. */
  async shutdown(): Promise<void> {
    this.loop.stop();
    this.disarm();
    // An attempt in flight is bounded by its own cancel timer, so this
    // waits seconds at worst even when the database is gone.
    await this.inflight?.catch(() => {});
    this.inflight = undefined;
    this.relay.close(this.stream?.position() ?? null);
  }

  /** Shutdown step two, after the listener is down: consumer released,
   * pools ended. */
  async release(): Promise<void> {
    const dying = this.stream;
    this.stream = undefined;
    if (dying !== undefined) {
      clearInterval(dying.watermark);
      dying.unsubscribe();
      await dying.sql.end();
    }
    // Destroyed rather than drained: a standby's pool may be retrying
    // against a database that accepts and drops connections, where a
    // graceful `end()` never returns (probed). Nothing is in flight —
    // `shutdown()` settled the acquisition first.
    await this.probe.end({ timeout: 0 });
  }
}

/** Start the relay: every check the spec lists, then the listener, then the
 * slot. Rejects (CliError) on configuration errors, a missing publication,
 * a held slot (without `--ha`), or a bind failure; never exits on stream
 * loss afterwards. */
export async function startRelay(
  options: RelayCommandOptions,
): Promise<RelayHandle> {
  const { hostname, port } = parseListen(options.listen);
  if (options.token === null) {
    if (!options.insecureNoAuth) {
      throw new UsageError(
        'cosmo relay: no token — set cosmo.json relay.token to an env: reference (or pass --token env:NAME), or pass --insecure-no-auth to run unauthenticated on loopback',
      );
    }
    if (!isLoopback(hostname)) {
      throw new UsageError(
        `cosmo relay: --insecure-no-auth is only allowed on a loopback listen address, not "${hostname}"`,
      );
    }
  }
  if (!options.temporary && !SLOT_NAME.test(options.slot)) {
    throw new UsageError(
      `cosmo relay: slot "${options.slot}" is not a valid replication slot name — use lowercase letters, digits and underscores, 1–63 characters`,
    );
  }
  if (options.ha === true && options.temporary) {
    throw new UsageError(
      'cosmo relay: --ha needs a durable slot — a temporary slot dies with the process that made it, so there is nothing for a standby to take over (docs/relay/failover.md)',
    );
  }
  const priority = options.priority ?? RELAY_DEFAULTS.priority;
  // Drawn before either connection: the probe's startup packet advertises
  // this process to the set, and the core reports the same id
  // (specs/relay-ha.md "Preference and failback").
  const instance = newInstance();
  // The probe instance runs the start-time checks, the acquisition polls
  // and the start position, and lends the relay its parser table: a
  // matching connection's values are canonicalized with the very functions
  // the app uses (specs/relay-matching.md). Its startup packet already
  // advertises this process; every poll re-labels it.
  const probe = postgres(options.url, {
    max: 1,
    connect_timeout: CONNECT_TIMEOUT,
    connection: {
      ...STARTUP_PARAMETERS,
      application_name: advertise({
        role: options.ha === true ? 'standby' : 'leader',
        priority,
        slot: slotTag(options.slot),
        id: instance,
      }),
    },
  });
  // The supervisor owns the role machine and is built from the relay, so
  // the step-down endpoint reaches it through this binding — assigned as
  // soon as the relay exists, long before a listener can call it.
  // deno-lint-ignore prefer-const -- the two are mutually referential
  let supervisor: Supervisor;
  const relay = new Relay({
    slot: options.temporary ? '(temporary)' : options.slot,
    token: options.token,
    replayBytes: options.replayBytes,
    socketBytes: options.socketBytes,
    txBytes: options.txBytes ?? RELAY_DEFAULTS.txBytes,
    positionDelayMs: options.positionDelayMs,
    heartbeatMs: options.heartbeatMs,
    lingerMs: options.lingerMs,
    graceMs: options.graceMs,
    instance,
    priority,
    log: options.log,
    parsers: (probe.options as unknown as {
      parsers: Readonly<Record<number, Parser>>;
    }).parsers,
    // Only an `--ha` process has somewhere to step down to; without the
    // acquisition loop the endpoint refuses (specs/relay-ha.md).
    stepDown: options.ha === true
      ? (reason: string) => supervisor.stepDown(reason)
      : undefined,
  });
  let listener: Listener | undefined;
  supervisor = new Supervisor(options, probe, relay);
  try {
    const publications = await probe`
      select 1 from pg_publication where pubname = ${options.publication}
    `;
    if (publications.length === 0) {
      throw new CliError(
        `cosmo relay: publication "${options.publication}" does not exist in this database — run \`cosmo subscription-setup --publication ${options.publication}\` once`,
      );
    }
    // The listener comes up in either role, so a readiness probe works from
    // the first second and a promotion never rebinds the port
    // (specs/relay-ha.md "Roles").
    try {
      listener = await serve({
        hostname,
        port,
        route: (request) => relay.route(request),
        accept: (socket) => relay.connect(socket),
        pingMs: options.pingMs,
      });
    } catch (error) {
      throw new CliError(
        `cosmo relay: cannot listen on ${options.listen}: ${
          (error as Error).message
        }`,
      );
    }
    const state = await supervisor.attempt();
    if (state !== 'promoted') {
      if (options.ha !== true) {
        throw new CliError(
          `cosmo relay: replication slot "${options.slot}" is already streaming to pid ${relay.metrics().leaderPid} — another relay is running on it; stop it, configure a different relay.slot, or pass --ha to stand by and take over when it clears`,
        );
      }
      options.log(supervisor.waiting());
    }
    // Under `--ha` the poll runs in either role: a standby for the slot, a
    // leader for a standby it should yield to.
    if (options.ha === true) supervisor.schedule();
    options.log(
      `cosmo relay: started listen=${listener.hostname}:${listener.port} slot=${supervisor.slot} publication=${options.publication} auth=${
        options.token === null ? 'none' : 'token'
      }${
        options.ha === true
          ? ` ha=on priority=${priority} instance=${relay.instance}`
          : ''
      }`,
    );
    let closing: Promise<void> | undefined;
    const done = listener;
    return {
      hostname: done.hostname,
      port: done.port,
      get slot() {
        return supervisor.slot;
      },
      relay,
      close: () => {
        closing ??= (async () => {
          await supervisor.shutdown();
          await done.close();
          await supervisor.release();
          options.log('cosmo relay: stopped');
        })();
        return closing;
      },
    };
  } catch (error) {
    await listener?.close();
    await probe.end().catch(() => {});
    throw error;
  }
}

/** The command: run until SIGINT/SIGTERM, then shut down in order. */
export async function relay(options: RelayCommandOptions): Promise<number> {
  const handle = await startRelay(options);
  const signal = await onTerminate();
  options.log(`cosmo relay: ${signal} — shutting down`);
  await handle.close();
  return 0;
}
