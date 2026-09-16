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
// cannot invalidate anything.
import postgres from 'postgres';
import type {
  SubscribeInfo,
  TransactionChange,
  TransactionInfo,
} from 'postgres';
import { CliError } from './config.ts';
import { Relay } from '../relay/mod.ts';
import type { Parser } from '../client/wire.ts';
import { type Listener, serve } from '../runtime/serve.ts';
import { onTerminate } from '../runtime/env.ts';

export const RELAY_DEFAULTS = {
  listen: '127.0.0.1:7433',
  replayBytes: 64 * 1024 * 1024,
  socketBytes: 8 * 1024 * 1024,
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
  /** Stand by instead of exiting when the slot is held, and take it over
   * when it clears (specs/relay-ha.md). */
  ha?: boolean;
  acquireIntervalMs?: number;
  graceMs?: number;
  takeoverGraceMs?: number;
  stallTimeoutMs?: number;
  stepDownHoldMs?: number;
  log: (line: string) => void;
  /** Test knobs (specs/relay.md "Filtering and the position watermark"). */
  positionDelayMs?: number;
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
    throw new CliError(
      `cosmo relay: --listen must be host:port, got "${listen}"`,
    );
  }
  const hostname = match[1].startsWith('[') ? match[1].slice(1, -1) : match[1];
  const port = Number(match[2]);
  if (port > 65535) {
    throw new CliError(`cosmo relay: port ${match[2]} is out of range`);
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
  private stream:
    | {
      sql: Sql;
      unsubscribe: () => void;
      position: () => string | null;
      watermark: ReturnType<typeof setInterval>;
      slot: string;
    }
    | undefined;
  private acquireTimer: ReturnType<typeof setTimeout> | undefined;
  private stallTimer: ReturnType<typeof setTimeout> | undefined;
  private closing = false;
  /** The first attempt of a process that starts with a free slot is a cold
   * start; every promotion after that is a takeover. */
  private first = true;
  /** The pid last logged as holding the slot — the wait is one line per
   * leader, not one per poll. */
  private announced = 0;
  /** A failing poll is logged once, not every interval. */
  private polling = true;
  /** The pid the last poll saw holding the slot. */
  private held = 0;
  /** An acquisition in flight. Shutdown waits for it: a subscribe that
   * resolved after `close()` would hold the slot for a process that is
   * already gone. */
  private inflight: Promise<unknown> | undefined;
  /** Until when this process leaves the slot alone after stepping down —
   * the window in which the standby takes it. */
  private holdUntil = 0;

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
  }

  get slot(): string {
    return this.stream?.slot ?? this.options.slot;
  }

  /** One acquisition attempt. `held` when someone else has the slot (the
   * standby's normal answer); anything else throws. */
  async attempt(): Promise<'promoted' | 'held'> {
    const grace = this.first ? this.graceMs : this.takeoverGrace;
    this.first = false;
    let position: string;
    if (this.options.temporary) {
      position = await currentPosition(this.probe);
    } else {
      const query = this.probe<
        { activePid: number | null; lsn: string | null }[]
      >`
        select active_pid as "activePid",
               coalesce(confirmed_flush_lsn, restart_lsn)::text as lsn
        from pg_replication_slots where slot_name = ${this.options.slot}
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
      let slots: { activePid: number | null; lsn: string | null }[];
      try {
        slots = await query;
      } finally {
        clearTimeout(hung);
      }
      if (slots.length > 0 && slots[0].activePid !== null) {
        this.held = slots[0].activePid;
        this.relay.observeLeader(this.held);
        return 'held';
      }
      this.relay.observeLeader(null);
      // deno-coverage-ignore-start -- a slot row without a position exists
      // only for the instant between CREATE_REPLICATION_SLOT and its first
      // confirmation, which no sequencing can time
      position = slots.length > 0 && slots[0].lsn !== null
        ? slots[0].lsn
        : await currentPosition(this.probe);
      // deno-coverage-ignore-stop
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

  /** Stand by: poll for the slot, take it when it is free. */
  schedule(): void {
    // deno-coverage-ignore-start -- both guards are shutdown races: a timer
    // whose callback was already queued when `close()` cleared it, and a
    // demotion landing on a tick's own reschedule. No sequencing can time
    // either; without them a closing process could take the slot it is
    // about to abandon.
    if (this.closing || this.acquireTimer !== undefined) return;
    // deno-coverage-ignore-stop
    this.acquireTimer = setTimeout(() => {
      this.acquireTimer = undefined;
      void this.tick();
    }, Math.max(this.acquireInterval, this.holdUntil - Date.now()));
  }

  private async tick(): Promise<void> {
    // deno-coverage-ignore-start -- the same race, seen from the callback.
    if (this.closing || this.stream !== undefined) return;
    // deno-coverage-ignore-stop
    const attempt = this.attempt();
    this.inflight = attempt;
    try {
      const result = await attempt;
      this.polling = true;
      if (result === 'promoted') {
        this.announced = 0;
        return;
      }
      if (this.held !== this.announced) {
        this.announced = this.held;
        this.options.log(this.waiting());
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
    this.schedule();
  }

  /** The standby's one-line status, shared by the start and the poll. */
  waiting(): string {
    return `cosmo relay: standing by — slot ${this.options.slot} is held by pid ${this.held}`;
  }

  private up(info: SubscribeInfo): void {
    this.disarm();
    this.relay.streamUp(info);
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
   * then the endpoint answers 409 and nothing moves. */
  stepDown(reason: string): boolean {
    // deno-coverage-ignore-start -- the relay turns leader when the
    // subscribe's `onsubscribe` fires, a moment before `attempt()` records
    // the stream; a request landing inside that window is a race no
    // sequencing can time. Refusing it is what a standby's answer is.
    if (this.stream === undefined) return false;
    // deno-coverage-ignore-stop
    this.holdUntil = Date.now() + this.stepDownHold;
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
    clearInterval(dying.watermark);
    this.relay.demote(reason);
    dying.unsubscribe();
    void dying.sql.end({ timeout: 1 }).catch(() => {});
    this.schedule();
  }

  private instance(): Sql {
    return postgres(this.options.url, {
      max: 1,
      prepare: false,
      connect_timeout: CONNECT_TIMEOUT,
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
    this.closing = true;
    clearTimeout(this.acquireTimer);
    this.acquireTimer = undefined;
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
      throw new CliError(
        'cosmo relay: no token — set cosmo.json relay.token to an env: reference (or pass --token env:NAME), or pass --insecure-no-auth to run unauthenticated on loopback',
      );
    }
    if (!isLoopback(hostname)) {
      throw new CliError(
        `cosmo relay: --insecure-no-auth is only allowed on a loopback listen address, not "${hostname}"`,
      );
    }
  }
  if (!options.temporary && !SLOT_NAME.test(options.slot)) {
    throw new CliError(
      `cosmo relay: slot "${options.slot}" is not a valid replication slot name — use lowercase letters, digits and underscores, 1–63 characters`,
    );
  }
  if (options.ha === true && options.temporary) {
    throw new CliError(
      'cosmo relay: --ha needs a durable slot — a temporary slot dies with the process that made it, so there is nothing for a standby to take over (specs/relay-ha.md)',
    );
  }
  // The probe instance runs the start-time checks, the acquisition polls
  // and the start position, and lends the relay its parser table: a
  // matching connection's values are canonicalized with the very functions
  // the app uses (specs/relay-matching.md).
  const probe = postgres(options.url, {
    max: 1,
    connect_timeout: CONNECT_TIMEOUT,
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
    positionDelayMs: options.positionDelayMs,
    lingerMs: options.lingerMs,
    graceMs: options.graceMs,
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
      });
    } catch (error) {
      throw new CliError(
        `cosmo relay: cannot listen on ${options.listen}: ${
          (error as Error).message
        }`,
      );
    }
    const state = await supervisor.attempt();
    if (state === 'held') {
      if (options.ha !== true) {
        throw new CliError(
          `cosmo relay: replication slot "${options.slot}" is already streaming to pid ${relay.metrics().leaderPid} — another relay is running on it; stop it, configure a different relay.slot, or pass --ha to stand by and take over when it clears`,
        );
      }
      options.log(supervisor.waiting());
      supervisor.schedule();
    }
    options.log(
      `cosmo relay: started listen=${listener.hostname}:${listener.port} slot=${supervisor.slot} publication=${options.publication} auth=${
        options.token === null ? 'none' : 'token'
      }${options.ha === true ? ' ha=on' : ''}`,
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
