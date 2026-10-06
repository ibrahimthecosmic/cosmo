// Prometheus exposition of the relay's metrics (specs/relay.md
// "Observability"): the same snapshot `GET /metrics` returns as JSON,
// rendered as text when the scraper asks for it with an `Accept` header.
// Pure — one snapshot in, one document out — so the unit suite pins every
// line of it.
import type { RelayMetrics } from './mod.ts';
import { parseLsn } from '../client/wire.ts';

/** What a scraper gets; the JSON stays the default for everyone else. */
export const PROMETHEUS_CONTENT_TYPE =
  'text/plain; version=0.0.4; charset=utf-8';

/** Whether this request's `Accept` asks for the text exposition. A wildcard
 * accept — curl's, a browser's, an operator's fetch — keeps the JSON; only a
 * client that named a text format gets the exposition. */
export function wantsPrometheus(accept: string | null): boolean {
  if (accept === null) return false;
  const lower = accept.toLowerCase();
  return lower.includes('text/plain') || lower.includes('openmetrics');
}

const PREFIX = 'cosmo_relay_';

type Labels = Record<string, string>;

function escapeLabel(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll(
    '\n',
    '\\n',
  );
}

function labels(pairs: Labels | undefined): string {
  if (pairs === undefined) return '';
  const entries = Object.entries(pairs).map(([name, value]) =>
    `${name}="${escapeLabel(value)}"`
  );
  return `{${entries.join(',')}}`;
}

/** One metric family: the two comment lines, then every sample. A family
 * with no samples (no connections, no disconnect reasons yet) is skipped
 * entirely rather than declared empty. */
function family(
  out: string[],
  name: string,
  type: 'gauge' | 'counter',
  help: string,
  samples: { labels?: Labels; value: number }[],
): void {
  if (samples.length === 0) return;
  out.push(`# HELP ${PREFIX}${name} ${help}`);
  out.push(`# TYPE ${PREFIX}${name} ${type}`);
  for (const sample of samples) {
    out.push(`${PREFIX}${name}${labels(sample.labels)} ${sample.value}`);
  }
}

/** The metrics snapshot as a Prometheus text exposition. Per-client series
 * are deliberately absent: connection ids are ephemeral, so one series per
 * client would churn the scraper's cardinality for a number that is only
 * ever read as a maximum. */
export function renderPrometheus(metrics: RelayMetrics): string {
  const out: string[] = [];
  const one = (
    name: string,
    type: 'gauge' | 'counter',
    help: string,
    value: number,
  ) => family(out, name, type, help, [{ value }]);

  one(
    'leader',
    'gauge',
    '1 while this process holds the replication slot, 0 while it stands by.',
    metrics.role === 'leader' ? 1 : 0,
  );
  one(
    'role_since_seconds',
    'gauge',
    'Unix time at which the current role began.',
    metrics.roleSince / 1000,
  );
  if (metrics.leaderPid !== null) {
    one(
      'leader_pid',
      'gauge',
      'The pid the acquisition poll last saw holding the slot.',
      metrics.leaderPid,
    );
  }
  one(
    'promotions_total',
    'counter',
    'Times this process took the slot.',
    metrics.promotions,
  );
  one(
    'demotions_total',
    'counter',
    'Times this process gave the slot up.',
    metrics.demotions,
  );
  one(
    'priority',
    'gauge',
    "This process's priority among the set; higher wins, equal is no preference (specs/relay-ha.md).",
    metrics.priority,
  );
  one(
    'peers',
    'gauge',
    'Other relays of the set the last poll saw in pg_stat_activity.',
    metrics.peers.length,
  );
  one(
    'failbacks_total',
    'counter',
    'Times this process handed the slot to a standby with a higher priority.',
    metrics.failbacks,
  );
  one(
    'deferrals_total',
    'counter',
    'Polls on which this standby left a free slot to a preferred peer.',
    metrics.deferrals,
  );
  one(
    'streaming',
    'gauge',
    '1 while the replication stream is up.',
    metrics.streaming ? 1 : 0,
  );
  one(
    'stalls_total',
    'counter',
    'Times this relay told its connections its stream was down.',
    metrics.stalls,
  );
  one(
    'outages_total',
    'counter',
    'Relay-side replication stream losses.',
    metrics.outages,
  );
  one(
    'transactions_total',
    'counter',
    'Committed transactions consumed, including ones every filter emptied.',
    metrics.transactions,
  );
  one(
    'oversized_transactions_total',
    'counter',
    'Transactions past relay.txBytes, sent as whole-table marks.',
    metrics.oversized,
  );
  one(
    'frames_total',
    'counter',
    'Frames written to sockets, of every kind.',
    metrics.frames,
  );
  one(
    'bytes_out_total',
    'counter',
    'Bytes of frame text written to sockets.',
    metrics.bytesOut,
  );
  one('connections', 'gauge', 'Connected app instances.', metrics.connections);
  family(
    out,
    'disconnects_total',
    'counter',
    'Connections closed, by reason.',
    Object.entries(metrics.disconnects).map(([reason, value]) => ({
      labels: { reason },
      value,
    })),
  );
  if (metrics.lagMs !== null) {
    one(
      'lag_ms',
      'gauge',
      'Milliseconds between the last consumed commit and now.',
      metrics.lagMs,
    );
  }
  if (metrics.quietMs !== null) {
    one(
      'quiet_ms',
      'gauge',
      'Milliseconds since the replication stream last delivered anything, keepalives included.',
      metrics.quietMs,
    );
  }
  one(
    'replay_bytes',
    'gauge',
    'Frame text retained in the replay buffer.',
    metrics.replay.bytes,
  );
  one(
    'replay_frames',
    'gauge',
    'Frames retained in the replay buffer.',
    metrics.replay.frames,
  );
  one(
    'replay_span_bytes',
    'gauge',
    'WAL bytes between the replay buffer base and the stream head — how far back a reconnecting app may resume.',
    Number(parseLsn(metrics.replay.headLsn) - parseLsn(metrics.replay.baseLsn)),
  );
  one(
    'watched_tables',
    'gauge',
    'Tables in the decode union, lingering ones included.',
    metrics.watched.length,
  );
  family(
    out,
    'watchers',
    'gauge',
    'Connections watching each table of the decode union.',
    metrics.watched.map((entry) => ({
      labels: { table: entry.table },
      value: entry.connections,
    })),
  );
  one(
    'client_backlog_bytes_max',
    'gauge',
    'The largest unsent socket backlog across connections — the figure the per-connection cap closes on.',
    metrics.clients.reduce(
      (max, client) => Math.max(max, client.backlogBytes),
      0,
    ),
  );
  one(
    'matching_connections',
    'gauge',
    'Connections whose registrations this relay matches (specs/relay-matching.md).',
    metrics.matching.connections,
  );
  one(
    'matching_tables',
    'gauge',
    'Tables with at least one marks-mode registration.',
    metrics.matching.tables,
  );
  one(
    'registrations',
    'gauge',
    'Distinct (deduplicated) registrations held.',
    metrics.matching.registrations,
  );
  one(
    'subscriptions',
    'gauge',
    'Connection/subscription pairs behind those registrations.',
    metrics.matching.subscriptions,
  );
  one(
    'membership_registrations',
    'gauge',
    'Registrations carrying membership keys (specs/relay-membership.md).',
    metrics.matching.membership,
  );
  one(
    'matched_total',
    'counter',
    'Row changes routed through the relay tries.',
    metrics.matching.matched,
  );
  one(
    'marks_total',
    'counter',
    'Stale marks produced.',
    metrics.matching.marks,
  );
  one(
    'exposure_marks_total',
    'counter',
    "Marks that count only while a subscription's key set is in flight.",
    metrics.matching.exposures,
  );
  one(
    'floored_total',
    'counter',
    'Changes that reached the floor (doubt).',
    metrics.matching.floored,
  );
  one(
    'membership_deltas_total',
    'counter',
    'Membership swaps applied as a delta of the keys that moved.',
    metrics.matching.deltas,
  );
  one(
    'membership_resends_total',
    'counter',
    'Deltas this relay could not apply, each answered by asking for the whole registration.',
    metrics.matching.resends,
  );
  return `${out.join('\n')}\n`;
}
