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
  /** Epoch ms until which selection skips this node; 0 when healthy. */
  parkedUntil: number;
  /** Last `pg_last_wal_replay_lsn()` seen here, or null before the first
   * poll. Moves forward only. */
  replayed: bigint | null;
  /** Epoch ms until which this node is known not to be replaying WAL — a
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
  lsnWaits: number;
  lsnWaitMs: number;
  lsnFallbacks: number;
}

export function newReplicaCounters(): ReplicaCounters {
  return { reads: 0, failovers: 0, lsnWaits: 0, lsnWaitMs: 0, lsnFallbacks: 0 };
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

/** SQLSTATEs about the node rather than the statement: connection
 * exceptions (class 08) and operator intervention's shutdown / crash / not
 * accepting connections. */
const NODE_GONE = /^(08[0-9A-Z]{3}|57P0[123])$/;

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
 *   accepting connections). From fork 3.8.4 a backend terminated under a
 *   statement hands that statement the server's `57P01`, where it used to
 *   get `CONNECTION_CLOSED` (backlog B110).
 *
 * And any of those as `runStatement` hands it on: a `ConnectionError`
 * (B298), whatever its code.
 *
 * Every other server answer is excluded: a `PostgresError` — and the cosmo
 * class `mapError` turns it into — carries a five-character SQLSTATE and no
 * `syscall`, and the same statement gets the same answer on every node. */
export function isConnectionError(error: unknown): boolean {
  if (error instanceof ConnectionError) return true;
  if (typeof error !== 'object' || error === null) return false;
  if (typeof (error as { syscall?: unknown }).syscall === 'string') return true;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' &&
    (code === 'CONNECT_TIMEOUT' || code.startsWith('CONNECTION_') ||
      SOCKET_CODES.has(code) || NODE_GONE.test(code));
}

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

  constructor(
    nodes: readonly { sql: Sql; owned: boolean }[],
    options: ReplicaOptions = {},
  ) {
    this.nodes = nodes.map(({ sql, owned }, index) => ({
      index,
      sql,
      owned,
      reads: 0,
      failovers: 0,
      parkedUntil: 0,
      replayed: null,
      notStandbyUntil: 0,
      polling: undefined,
    }));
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
    const started = performance.now();
    this.counters.lsnWaits++;
    const caught = await this.caughtUp(node, barrier);
    this.counters.lsnWaitMs += performance.now() - started;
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

  /** The next unparked node in round-robin order, without claiming it. */
  private select(): ReplicaNode | null {
    const now = Date.now();
    for (let step = 0; step < this.nodes.length; step++) {
      const node = this.nodes[this.cursor++ % this.nodes.length];
      if (node.parkedUntil <= now) return node;
    }
    return null;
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
    if (!isConnectionError(error)) return false;
    node.parkedUntil = Date.now() + this.cooldown;
    node.failovers++;
    this.counters.failovers++;
    return true;
  }

  /** The public snapshot (`$metrics().replicas`). */
  metrics(): ReplicaMetrics {
    const now = Date.now();
    return {
      ...this.counters,
      nodes: this.nodes.map((node) => ({
        reads: node.reads,
        failovers: node.failovers,
        parked: node.parkedUntil > now,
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
    const deadline = Date.now() + this.lsnTimeout;
    for (;;) {
      if (node.replayed !== null && node.replayed >= barrier) return true;
      // Not replaying WAL at all — no barrier is ever satisfiable here.
      if (node.notStandbyUntil > Date.now()) return false;
      if (Date.now() >= deadline) return false;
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
          node.notStandbyUntil = Date.now() + this.cooldown;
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
        node.notStandbyUntil = Date.now() + this.cooldown;
      } finally {
        node.polling = undefined;
      }
    })();
    return node.polling;
  }
}
