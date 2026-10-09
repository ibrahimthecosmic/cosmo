// Read-replica routing (specs/read-replicas.md): which node a read
// dispatches on. Ordinary reads round-robin across the replicas that are not
// parked; a live refresh additionally has to be proven caught up — the fork
// reports each transaction's commit LSN, and `pg_last_wal_replay_lsn()` on
// the standby says what it has replayed. Nothing here decodes or compiles;
// it hands back a connection (or null, meaning the primary) and records what
// happened.
import type { Sql } from 'postgres';
import type { ReplicaMetrics } from '../types/client.ts';
import { ConnectionError } from './errors.ts';
import { poolMetrics } from './metrics.ts';
import { monotonicNow, setTimeout } from '../runtime/timers.ts';
import type { Warn } from './warnings.ts';

/** Defaults for the three knobs on `connection` (specs/read-replicas.md
 * "Type surface"). */
export const REPLICA_DEFAULTS = {
  /** ms a node is skipped after a connection-level failure. */
  cooldown: 10_000,
  /** ms a refresh waits for a node to replay past its barrier. */
  lsnTimeout: 250,
  /** ms between replay-LSN polls while waiting. */
  lsnInterval: 20,
} as const;

export interface ReplicaOptions {
  cooldown?: number;
  lsnTimeout?: number;
  lsnInterval?: number;
}

/** One configured replica. `owned` is cosmo's pool (built from a URL) — the
 * only kind `$disconnect` ends (specs/client-lifecycle.md). */
export interface ReplicaNode {
  readonly index: number;
  readonly sql: Sql;
  readonly owned: boolean;
  reads: number;
  failovers: number;
  /** Reads a recovery conflict cancelled here, each retried on the primary
   * (B304). */
  conflicts: number;
  /** Monotonic ms until which selection skips this node; 0 when healthy. */
  parkedUntil: number;
  /** Not in recovery, and not the primary either (B301): a standby promoted
   * beside the live primary, with a history of its own. Skipped until an
   * identity check finds it a standby again. */
  diverged: boolean;
  /** Monotonic ms of the last identity check (at most one per cooldown). */
  checkedAt: number;
  /** The identity check in flight. */
  checking: Promise<void> | undefined;
  /** Last `pg_last_wal_replay_lsn()` seen here, or null before the first
   * poll. Moves forward only. */
  replayed: bigint | null;
  /** Monotonic ms until which this node is known not to be replaying WAL — a
   * primary listed by mistake, or a standby that was promoted. Re-probed
   * after one cooldown so a rebuilt standby recovers on its own. */
  notStandbyUntil: number;
  /** The poll in flight, shared by every waiter on this node. */
  polling: Promise<void> | undefined;
}

/** Counters the router owns; `snapshot()` copies them into `Metrics`. */
export interface ReplicaCounters {
  reads: number;
  failovers: number;
  conflicts: number;
  lsnWaits: number;
  lsnWaitMs: number;
  lsnFallbacks: number;
}

export function newReplicaCounters(): ReplicaCounters {
  return {
    reads: 0,
    failovers: 0,
    conflicts: 0,
    lsnWaits: 0,
    lsnWaitMs: 0,
    lsnFallbacks: 0,
  };
}

/** A `pg_lsn` in its text form `X/XXXXXXXX` — two unpadded hex halves — as
 * one integer. Postgres prints it with `%X/%X`, so neither half can be
 * compared as a string. */
export function parseLsn(text: string): bigint {
  const slash = text.indexOf('/');
  return (BigInt(`0x${text.slice(0, slash)}`) << 32n) |
    BigInt(`0x${text.slice(slash + 1)}`);
}

/** The socket errno codes a lost node raises, for the errors that arrive
 * without the `syscall` Node stamps beside them: upstream Deno can hand the
 * driver a bare `{ code: 'EPIPE' }` when a backend dies under a cursor (seen
 * twice on CI, 2026-09-23). No SQLSTATE class begins with `E`, so none of
 * these can be a server's answer. */
const SOCKET_CODES: ReadonlySet<string> = new Set([
  'EAI_AGAIN',
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTDOWN',
  'EHOSTUNREACH',
  'ENETDOWN',
  'ENETUNREACH',
  'ENOTCONN',
  'ENOTFOUND',
  'EPIPE',
  'ETIMEDOUT',
]);

/** SQLSTATEs about the node or the session rather than the statement:
 * connection exceptions (class 08), operator intervention's shutdown /
 * crash / not accepting connections, and the server closing an idle
 * session (`57P05`, `idle_session_timeout`) or an idle transaction's
 * (`25P03`, `idle_in_transaction_session_timeout`) — B344: after a freeze
 * longer than either, the first statement on a reaped pooled connection
 * met one and failed raw. */
const NODE_GONE = /^(08[0-9A-Z]{3}|57P0[1235]|25P03)$/;

/** Whether a rejection is the server refusing the connection itself (B414):
 * a `FATAL` the server sends before or instead of serving a session — too
 * many connections (`53300`), no such database (`3D000`), a refused login
 * (class `28`), no `CONNECT` privilege (`42501`), a database that takes no
 * connections (`55000`). A `FATAL` ends the backend, so no statement ran:
 * the node, not the statement, answered. The shapes `NODE_GONE` already
 * names (an administrator's terminate, an idle timeout) are losses of a
 * session that was serving, and stay those. */
export function refusedAtConnect(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { name, code, severity } = error as {
    name?: unknown;
    code?: unknown;
    severity?: unknown;
  };
  return name === 'PostgresError' && typeof code === 'string' &&
    (severity === 'FATAL' || severity === 'PANIC') && !NODE_GONE.test(code);
}

/** Whether a rejection means the node could not be reached, rather than the
 * statement being wrong (specs/read-replicas.md "Failover"). Three shapes,
 * and only three:
 *
 * - the socket or DNS never got there — Node stamps the failed `syscall` on
 *   `ECONNREFUSED`, `ENOTFOUND`, `ECONNRESET` and the rest, and the driver
 *   passes those through as they are (verified against the fork);
 * - the same failure without the `syscall`: one of `SOCKET_CODES` as the
 *   `code`, which is how upstream Deno reports some of them;
 * - the driver's own losses, from `Errors.connection`: `CONNECT_TIMEOUT` and
 *   the `CONNECTION_*` family;
 * - the server saying the node is going or gone: SQLSTATE class 08
 *   (connection exception) and `57P01`–`57P03` (shutdown, crash, not
 *   accepting connections), or that it closed the session: `57P05` and
 *   `25P03` (B344). From fork 3.8.4 a backend terminated under a
 *   statement hands that statement the server's `57P01`, where it used to
 *   get `CONNECTION_CLOSED` (backlog B110).
 *
 * And the server refusing the connection itself (`refusedAtConnect`,
 * B414), and any of those as `runStatement` hands it on: a
 * `ConnectionError` (B298), whatever its code.
 *
 * Every other server answer is excluded: a `PostgresError` — and the cosmo
 * class `mapError` turns it into — carries a five-character SQLSTATE and no
 * `syscall`, and the same statement gets the same answer on every node. */
export function isConnectionError(error: unknown): boolean {
  if (error instanceof ConnectionError) return true;
  if (typeof error !== 'object' || error === null) return false;
  if (typeof (error as { syscall?: unknown }).syscall === 'string') return true;
  if (refusedAtConnect(error)) return true;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' &&
    (code === 'CONNECT_TIMEOUT' || code.startsWith('CONNECTION_') ||
      SOCKET_CODES.has(code) || NODE_GONE.test(code));
}

/** Whether a rejection is a standby cancelling the statement because replay
 * needed what it held (B304): 40001 / 40P01 "canceling statement due to
 * conflict with recovery" — rows a VACUUM removed under its snapshot, a lock
 * an ALTER needed — or 57P04, its database dropped. The answer belongs to the
 * node, not the statement: the primary would have answered it, so it is the
 * one server error that fails over. The node stays in service — the conflict
 * was this statement's, not the node's health. Checked on the message as
 * `mapError` hands it on, the server's text kept in `cause`. */
export function isRecoveryConflict(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code = (error as { code?: unknown }).code;
  if (code === '57P04') return true;
  if (code !== '40001' && code !== '40P01') return false;
  const cause = (error as { cause?: { message?: unknown } }).cause;
  const text = `${(error as { message?: unknown }).message} ${cause?.message}`;
  return text.includes('conflict with recovery');
}

/** What a node says about itself (B301): in recovery or not, which cluster
 * (`system_identifier`), and — off recovery — its current timeline, read off
 * its WAL file name (`pg_control_checkpoint()` lags a fast promotion until its
 * first checkpoint). Every function here is executable by any role. */
interface Identity {
  recovery: boolean;
  system: string;
  timeline: string | null;
}

const identityOf = async (sql: Sql): Promise<Identity> =>
  (await sql<Identity[]>`
    select pg_is_in_recovery() as recovery,
           (select system_identifier::text from pg_control_system()) as system,
           case when pg_is_in_recovery() then null
                else substr(pg_walfile_name(pg_current_wal_lsn()), 1, 8)
           end as timeline
  `)[0];

const delay = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

export class ReplicaRouter {
  readonly nodes: readonly ReplicaNode[];
  readonly counters: ReplicaCounters = newReplicaCounters();
  private readonly cooldown: number;
  private readonly lsnTimeout: number;
  private readonly lsnInterval: number;
  /** Round-robin position, shared by every read of the client. */
  private cursor = 0;
  /** The primary, for the identity check (B301); without one (the unit
   * suite's routers) no node is ever checked. */
  private readonly primary: Sql | undefined;
  private readonly warn: Warn | undefined;

  constructor(
    nodes: readonly { sql: Sql; owned: boolean }[],
    options: ReplicaOptions = {},
    watch: { primary?: Sql; warn?: Warn } = {},
  ) {
    this.nodes = nodes.map(({ sql, owned }, index) => ({
      index,
      sql,
      owned,
      reads: 0,
      failovers: 0,
      conflicts: 0,
      parkedUntil: 0,
      diverged: false,
      checkedAt: -Infinity,
      checking: undefined,
      replayed: null,
      notStandbyUntil: 0,
      polling: undefined,
    }));
    this.primary = watch.primary;
    this.warn = watch.warn;
    this.cooldown = options.cooldown ?? REPLICA_DEFAULTS.cooldown;
    this.lsnTimeout = options.lsnTimeout ?? REPLICA_DEFAULTS.lsnTimeout;
    this.lsnInterval = options.lsnInterval ?? REPLICA_DEFAULTS.lsnInterval;
  }

  /** The node an ordinary read should use, or null for the primary: the next
   * node in round-robin order that is not parked. */
  pick(): ReplicaNode | null {
    const node = this.select();
    if (node !== null) this.serve(node);
    return node;
  }

  /** The node a live refresh should use (specs/read-replicas.md "Live
   * refreshes"): null — the primary — when the refresh has no barrier, when
   * every replica is parked, or when the picked node cannot be proven to
   * have replayed past `barrier` inside `lsnTimeout`. */
  async pickFor(barrier: bigint | null): Promise<ReplicaNode | null> {
    if (barrier === null) return null;
    const node = this.select();
    if (node === null) return null;
    const started = monotonicNow();
    this.counters.lsnWaits++;
    const caught = await this.caughtUp(node, barrier);
    this.counters.lsnWaitMs += monotonicNow() - started;
    if (!caught) {
      // The wait was spent and the node is still behind (or is not a
      // standby at all): read the primary rather than emit rows older than
      // the change that asked for them.
      this.counters.lsnFallbacks++;
      return null;
    }
    this.serve(node);
    return node;
  }

  /** The next unparked, undiverged node in round-robin order, without
   * claiming it. Selection also starts each node's identity check once a
   * cooldown has passed since its last (B301) — parked and diverged nodes
   * included, so a rebuilt standby comes back. The read in hand does not
   * wait for it. */
  private select(): ReplicaNode | null {
    const now = monotonicNow();
    if (this.primary !== undefined) {
      for (const node of this.nodes) this.watch(node, now);
    }
    for (let step = 0; step < this.nodes.length; step++) {
      const node = this.nodes[this.cursor++ % this.nodes.length];
      if (node.parkedUntil <= now && !node.diverged) return node;
    }
    return null;
  }

  /** Start `node`'s identity check if one is due (or `now`, forced). */
  private watch(node: ReplicaNode, now: number, force = false): void {
    if (node.checking !== undefined) return;
    if (!force && node.checkedAt + this.cooldown > now) return;
    node.checkedAt = now;
    node.checking = this.identify(node).finally(() => {
      node.checking = undefined;
    });
  }

  /** A node not in recovery is the primary under another name (a primary
   * listed as a replica, a DNS switch) when it is the same cluster on the
   * same timeline — still a fine read target. Otherwise it was promoted
   * beside the primary, or is another cluster: every read there would see
   * a history the primary never had, so it is parked until it is a standby
   * again (specs/read-replicas.md "A promoted standby"). A check that
   * cannot be made (a node or the primary unreachable, a function refused)
   * changes nothing. */
  private async identify(node: ReplicaNode): Promise<void> {
    try {
      const self = await identityOf(node.sql);
      if (self.recovery) {
        node.diverged = false;
        return;
      }
      const primary = await identityOf(this.primary!);
      const same = self.system === primary.system &&
        self.timeline === primary.timeline;
      if (same) {
        node.diverged = false;
        return;
      }
      if (!node.diverged) {
        this.warn?.(
          'replica-diverged',
          `replica ${node.index} is not in recovery and is not the primary (system ${self.system}, timeline ${self.timeline}; the primary: ${primary.system}, ${primary.timeline}) — a standby promoted beside the live primary has a history of its own, so no read goes there until it is a standby again (specs/read-replicas.md)`,
        );
      }
      node.diverged = true;
    } catch {
      // Unknown: the node keeps whatever standing it had. An unreachable
      // node is found by its own reads, and parked there.
    }
  }

  /** A node is about to run a statement. */
  private serve(node: ReplicaNode): void {
    node.reads++;
    this.counters.reads++;
  }

  /** Record a rejection from `node`. True when the caller should retry the
   * read on the primary: the node could not be reached, so it is parked for
   * a cooldown and this read fails over (specs/read-replicas.md
   * "Failover"). */
  failed(node: ReplicaNode, error: unknown): boolean {
    if (isRecoveryConflict(error)) {
      // The statement's, not the node's: retried on the primary, the node
      // kept in service (B304).
      node.conflicts++;
      this.counters.conflicts++;
      return true;
    }
    if (!isConnectionError(error)) return false;
    node.parkedUntil = monotonicNow() + this.cooldown;
    node.failovers++;
    this.counters.failovers++;
    return true;
  }

  /** The public snapshot (`$metrics().replicas`). */
  metrics(): ReplicaMetrics {
    const now = monotonicNow();
    return {
      ...this.counters,
      nodes: this.nodes.map((node) => ({
        reads: node.reads,
        failovers: node.failovers,
        conflicts: node.conflicts,
        parked: node.parkedUntil > now,
        diverged: node.diverged,
        pool: poolMetrics(node.sql),
      })),
    };
  }

  /** Poll `node` until it has replayed past `barrier`, the deadline passes,
   * or it turns out not to be replaying WAL at all. */
  private async caughtUp(
    node: ReplicaNode,
    barrier: bigint,
  ): Promise<boolean> {
    const deadline = monotonicNow() + this.lsnTimeout;
    for (;;) {
      if (node.replayed !== null && node.replayed >= barrier) return true;
      // Not replaying WAL at all — no barrier is ever satisfiable here.
      if (node.notStandbyUntil > monotonicNow()) return false;
      if (monotonicNow() >= deadline) return false;
      await this.poll(node);
      if (node.replayed === null || node.replayed < barrier) {
        await delay(this.lsnInterval);
      }
    }
  }

  /** One `pg_last_wal_replay_lsn()`, shared by every waiter on the node: a
   * client whose 200 live queries all woke on the same commit issues one
   * poll per interval, not 200. A null answer means the node is not
   * replaying WAL; an unreachable node is parked like any failed read. */
  private poll(node: ReplicaNode): Promise<void> {
    node.polling ??= (async () => {
      try {
        const rows = await node.sql<{ lsn: string | null }[]>`
          select pg_last_wal_replay_lsn()::text as lsn
        `;
        const lsn = rows[0].lsn;
        if (lsn === null) {
          node.notStandbyUntil = monotonicNow() + this.cooldown;
          // Not a standby (any more): is it the primary, or promoted beside
          // it? Asked now, not a cooldown later (B301).
          if (this.primary !== undefined) {
            this.watch(node, monotonicNow(), true);
          }
          return;
        }
        node.notStandbyUntil = 0;
        const replayed = parseLsn(lsn);
        if (node.replayed === null || replayed > node.replayed) {
          node.replayed = replayed;
        }
      } catch (error) {
        // Unreachable is unreachable, whichever statement found out; a
        // server-side failure here just ends this wait.
        this.failed(node, error);
        node.notStandbyUntil = monotonicNow() + this.cooldown;
      } finally {
        node.polling = undefined;
      }
    })();
    return node.polling;
  }
}
