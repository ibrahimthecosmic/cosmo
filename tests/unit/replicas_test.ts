// Read-replica routing unit suite (src/client/replicas.ts,
// specs/read-replicas.md): LSN parsing, the round-robin with parked nodes,
// failover classification, and the barrier wait — the poll loop, its shared
// in-flight promise, the timeout fallback and a node that is not replaying
// WAL at all. No Postgres: the node's `Sql` is a tagged-template stub that
// answers `pg_last_wal_replay_lsn()` from a script.
import type { Sql } from 'postgres';
import { test } from '../runtime.ts';
import { assert, assertEq } from './util.ts';
import { ConnectionError } from '../../src/client/errors.ts';
import {
  isConnectionError,
  isRecoveryConflict,
  parseLsn,
  refusedAtConnect,
  REPLICA_DEFAULTS,
  ReplicaRouter,
} from '../../src/client/replicas.ts';

/** A node stand-in: every tagged-template call is the replay-LSN poll, and
 * answers come from `script` in order (the last one repeats). A `null` entry
 * is a node not replaying WAL; an `Error` entry rejects. */
function node(...script: (string | null | Error)[]): Sql & { polls: number } {
  if (script.length === 0) script = ['0/0'];
  let at = 0;
  const stub = (() => {
    stub.polls++;
    const answer = script[Math.min(at++, script.length - 1)];
    return answer instanceof Error
      ? Promise.reject(answer)
      : Promise.resolve([{ lsn: answer }]);
  }) as unknown as Sql & { polls: number };
  stub.polls = 0;
  // The pool gauges `metrics()` reports per node.
  (stub as unknown as { stats(): unknown }).stats = () => ({
    max: 4,
    open: 1,
    busy: 0,
    idle: 1,
    waiting: 0,
    extra: true,
  });
  return stub;
}

const connectionError = (code = 'CONNECTION_CLOSED') =>
  Object.assign(new Error(`write ${code} 127.0.0.1:5432`), { code });

/** What Node raises when the socket or DNS never got there — the shape a
 * replica whose host is down actually produces (probed against the fork). */
const socketError = (code = 'ECONNREFUSED', syscall = 'connect') =>
  Object.assign(new Error(`connect ${code} 127.0.0.1:5432`), {
    code,
    syscall,
    errno: -111,
  });

const serverError = (code = '42601') =>
  Object.assign(new Error('a server answer'), {
    name: 'PostgresError',
    code,
  });

/** A server error as `mapError` hands it on: a cosmo class, so the name is
 * no longer 'PostgresError' — but the SQLSTATE is still the server's answer
 * and must never fail over. */
const mappedError = () =>
  Object.assign(new Error('invalid input syntax'), {
    name: 'DataError',
    code: '22P02',
  });

/** A router over `n` stub nodes, with the wait knobs turned down so the
 * suite never sleeps meaningfully. */
function router(
  nodes: (Sql & { polls: number })[],
  options: { cooldown?: number; lsnTimeout?: number; lsnInterval?: number } = {
    cooldown: 50,
    lsnTimeout: 60,
    lsnInterval: 5,
  },
) {
  return new ReplicaRouter(
    nodes.map((sql) => ({ sql, owned: true })),
    options,
  );
}

test('replicas: pg_lsn text parses as one integer, both halves unpadded', () => {
  assertEq(parseLsn('0/0'), 0n, 'zero');
  assertEq(parseLsn('0/16B3748'), 0x16b3748n, 'unpadded low half');
  assertEq(parseLsn('1/0'), 1n << 32n, 'the high half is the top 32 bits');
  assertEq(parseLsn('A/FFFFFFFF'), (10n << 32n) | 0xffffffffn, 'both halves');
  // The reason this is not a string compare: '2/0' sorts below '10/0' as
  // text but is the smaller LSN by value only in one of those readings.
  assert(parseLsn('2/0') < parseLsn('10/0'), 'ordering is numeric, not text');
  assert(parseLsn('1/FFFFFFFF') < parseLsn('2/0'), 'across the half boundary');
});

test('replicas: a FATAL at connection start is a refusal (B414)', () => {
  const server = (code: string, severity: string) =>
    Object.assign(new Error('refused'), {
      name: 'PostgresError',
      code,
      severity,
    });
  for (const code of ['53300', '3D000', '28P01', '28000', '42501', '55000']) {
    assert(refusedAtConnect(server(code, 'FATAL')), `${code} FATAL`);
    assert(isConnectionError(server(code, 'FATAL')), `${code} connects`);
  }
  assert(refusedAtConnect(server('XX000', 'PANIC')), 'a PANIC');
  // A session that was serving and was ended stays a loss, not a refusal.
  assert(!refusedAtConnect(server('57P01', 'FATAL')), '57P01');
  // The same SQLSTATE as a statement's ERROR is the statement's.
  assert(!refusedAtConnect(server('3D000', 'ERROR')), '3D000 ERROR');
  assert(!isConnectionError(server('42501', 'ERROR')), '42501 ERROR');
  assert(
    !refusedAtConnect(
      Object.assign(new Error('x'), { code: '53300', severity: 'FATAL' }),
    ),
    "not the driver's server error",
  );
  assert(
    !refusedAtConnect(
      Object.assign(new Error('x'), {
        name: 'PostgresError',
        severity: 'FATAL',
      }),
    ),
    'no code',
  );
  assert(!refusedAtConnect(null) && !refusedAtConnect('x'), 'not an object');
});

test('replicas: only a node that never answered fails over', () => {
  // The driver's own losses.
  for (
    const code of [
      'CONNECT_TIMEOUT',
      'CONNECTION_CLOSED',
      'CONNECTION_DESTROYED',
      'CONNECTION_ENDED',
    ]
  ) {
    assert(isConnectionError(connectionError(code)), code);
  }
  // …and the socket / DNS failures the driver passes through, which is what
  // a host that is actually down raises.
  assert(
    isConnectionError(
      new ConnectionError({ code: 'EADDRNOTAVAIL', cause: new Error('x') }),
    ),
    'a wrapped one, whatever its code (B298)',
  );
  assert(isConnectionError(socketError()), 'ECONNREFUSED');
  assert(
    isConnectionError(socketError('ENOTFOUND', 'getaddrinfo')),
    'ENOTFOUND',
  );
  assert(isConnectionError(socketError('ECONNRESET', 'read')), 'ECONNRESET');
  // …and the same failures with no `syscall`, as upstream Deno reports some
  // of them (a bare EPIPE from a backend killed under a cursor, seen on CI).
  for (const code of ['EPIPE', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH']) {
    assert(
      isConnectionError(Object.assign(new Error('broken pipe'), { code })),
      `${code} without a syscall`,
    );
  }

  // …and the server saying the node itself is going: a backend terminated
  // under the statement reaches it as 57P01 from fork 3.8.4 (B110).
  // So is the server closing an idle session (57P05) or an idle
  // transaction's (25P03): after a freeze past either timeout the first
  // statement on the reaped connection met one (B344).
  for (
    const code of [
      '57P01',
      '57P02',
      '57P03',
      '57P05',
      '25P03',
      '08006',
      '08P01',
    ]
  ) {
    assert(isConnectionError(serverError(code)), `SQLSTATE ${code}`);
  }
  assert(!isConnectionError(serverError('57P04')), 'another 57P is not');
  assert(!isConnectionError(serverError('25P02')), 'nor another 25P');

  // Anything the server answered stays with the caller — including after
  // `mapError` has turned it into a cosmo class, where the name no longer
  // says 'PostgresError'.
  assert(!isConnectionError(serverError()), 'a server answer is not a loss');
  assert(!isConnectionError(mappedError()), 'nor a mapped one');
  assert(!isConnectionError(new Error('plain')), 'no code at all');
  assert(!isConnectionError({ code: 57014 }), 'a non-string code');
  assert(!isConnectionError({ code: 'EACCES' }), 'an errno that is no loss');
  assert(!isConnectionError(null), 'null');
  assert(!isConnectionError('CONNECTION_REFUSED'), 'a bare string');
});

test('replicas: ordinary reads round-robin and skip parked nodes', () => {
  const nodes = [node(), node(), node()];
  const r = router(nodes);
  assertEq([r.pick()!.index, r.pick()!.index, r.pick()!.index], [0, 1, 2], 'a');
  assertEq([r.pick()!.index, r.pick()!.index], [0, 1], 'wraps around');
  assertEq(r.counters.reads, 5, 'every pick is a read');

  // Park node 2 — selection walks past it without counting a read there.
  const parked = r.nodes[2];
  assert(r.failed(parked, connectionError()), 'a connection loss fails over');
  assertEq([r.pick()!.index, r.pick()!.index], [0, 1], 'node 2 is skipped');
  assertEq(parked.reads, 1, 'the read it took before parking');
  assertEq(r.counters.failovers, 1, 'counted');
  assert(r.metrics().nodes[2].parked, 'reported as parked');
  assertEq(
    r.metrics().nodes[2].pool,
    { max: 4, open: 1, busy: 0, idle: 1, waiting: 0 },
    'each node reports its own pool, the five gauges only',
  );
});

test('replicas: a server error is not a failover', () => {
  const r = router([node()]);
  const picked = r.pick()!;
  assert(!r.failed(picked, serverError()), 'the caller keeps the error');
  assert(!r.failed(picked, mappedError()), 'and keeps the mapped one');
  assertEq(r.counters.failovers, 0, 'not counted');
  assertEq(picked.parkedUntil, 0, 'not parked');
});

test('replicas: a host that is down parks the node', () => {
  const r = router([node(), node()]);
  const picked = r.pick()!;
  assert(r.failed(picked, socketError()), 'ECONNREFUSED fails over');
  assert(r.metrics().nodes[0].parked, 'parked');
  assertEq(r.pick()?.index, 1, 'the next read goes elsewhere');
});

test('replicas: every node parked falls back to the primary', () => {
  const r = router([node(), node()]);
  for (const n of r.nodes) r.failed(n, connectionError());
  assertEq(r.pick(), null, 'no healthy node');
  assertEq(new ReplicaRouter([]).pick(), null, 'an empty list, too');
  assertEq(r.metrics().nodes.map((n) => n.parked), [true, true], 'both');
});

test('replicas: a parked node is re-admitted when its cooldown elapses', async () => {
  const r = router([node()], { cooldown: 10, lsnTimeout: 10, lsnInterval: 2 });
  r.failed(r.nodes[0], connectionError());
  assertEq(r.pick(), null, 'parked');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assertEq(r.pick()?.index, 0, 'the next read is the probe');
  assert(!r.metrics().nodes[0].parked, 'and it reads as healthy again');
});

test('replicas: defaults apply when the knobs are omitted', () => {
  const r = new ReplicaRouter([{ sql: node(), owned: false }]);
  // Reached through behaviour: the default timeout is far above the
  // interval, so the private fields are the documented ones.
  assert(REPLICA_DEFAULTS.lsnTimeout > REPLICA_DEFAULTS.lsnInterval, 'shape');
  assertEq(REPLICA_DEFAULTS.cooldown, 10_000, 'cooldown default');
  assertEq(r.nodes[0].owned, false, 'a caller instance is not cosmo’s');
});

test('replicas: a refresh with no barrier reads the primary', async () => {
  const stub = node('0/100');
  const r = router([stub]);
  assertEq(await r.pickFor(null), null, 'no barrier, no standby');
  assertEq(stub.polls, 0, 'and no poll');
  assertEq(r.counters.lsnWaits, 0, 'not a wait');
});

test('replicas: a barrier waits for the node to replay past it', async () => {
  // Behind, behind, then past the barrier. The timeout is a ceiling, not
  // the wait: three polls fit in the default 60 ms only while timers run on
  // time, and a loaded runner's ran late (Bun, khidmat; B206).
  const stub = node('0/50', '0/90', '0/120');
  const r = router([stub], { cooldown: 50, lsnTimeout: 5_000, lsnInterval: 5 });
  const picked = await r.pickFor(parseLsn('0/100'));
  assertEq(picked?.index, 0, 'served once it caught up');
  assertEq(stub.polls, 3, 'polled until it did');
  assertEq(r.counters.lsnWaits, 1, 'one wait');
  assert(r.counters.lsnWaitMs > 0, 'and it took time');
  assertEq(r.counters.lsnFallbacks, 0, 'no fallback');
  assertEq(r.counters.reads, 1, 'the read is counted on arrival, not before');

  // The replay position is remembered: a barrier at or below it needs no
  // round trip at all.
  const again = await r.pickFor(parseLsn('0/110'));
  assertEq(again?.index, 0, 'served from the cached position');
  assertEq(stub.polls, 3, 'no further poll');
});

test('replicas: the cached replay position only moves forward', async () => {
  // A later poll answering with an older position (a reconnect to another
  // node behind a proxy) must not walk the barrier backwards.
  const stub = node('0/200', '0/100');
  const r = router([stub], { cooldown: 50, lsnTimeout: 30, lsnInterval: 5 });
  assertEq((await r.pickFor(parseLsn('0/150')))?.index, 0, 'caught up');
  // 0/300 is past the cached position, so it polls again — and the older
  // answer must not walk the high-water mark backwards.
  assertEq(await r.pickFor(parseLsn('0/300')), null, 'still behind 0/300');
  assertEq(r.nodes[0].replayed, parseLsn('0/200'), 'kept the high-water mark');
});

test('replicas: a node that never catches up falls back to the primary', async () => {
  const stub = node('0/10');
  // 300 ms of 5 ms polls: a loaded runner's late timers once fit only one
  // poll into 30 ms (Bun, khidmat).
  const r = router([stub], { cooldown: 50, lsnTimeout: 300, lsnInterval: 5 });
  assertEq(await r.pickFor(parseLsn('9/0')), null, 'the primary answers');
  assert(stub.polls > 1, `it polled while it waited (${stub.polls})`);
  assertEq(r.counters.lsnFallbacks, 1, 'counted');
  assertEq(r.counters.reads, 0, 'no replica read happened');
  assert(!r.metrics().nodes[0].parked, 'lagging is not unhealthy');
});

test('replicas: a node not replaying WAL can never satisfy a barrier', async () => {
  const stub = node(null);
  const r = router([stub], { cooldown: 500, lsnTimeout: 60, lsnInterval: 5 });
  assertEq(await r.pickFor(parseLsn('0/10')), null, 'falls back');
  assertEq(stub.polls, 1, 'one poll told us');
  // Remembered for a cooldown: no further poll, and no wait spent.
  assertEq(await r.pickFor(parseLsn('0/20')), null, 'still falls back');
  assertEq(stub.polls, 1, 'and did not ask again');
  assertEq(r.counters.lsnFallbacks, 2, 'both counted');
  assert(!r.metrics().nodes[0].parked, 'still a fine target for plain reads');
  assertEq(r.pick()?.index, 0, 'ordinary reads keep using it');
});

test('replicas: a poll that cannot reach the node parks it', async () => {
  const stub = node(socketError());
  const r = router([stub], { cooldown: 500, lsnTimeout: 30, lsnInterval: 5 });
  assertEq(await r.pickFor(parseLsn('0/10')), null, 'falls back');
  assert(r.metrics().nodes[0].parked, 'and the node is parked');
  assertEq(r.counters.failovers, 1, 'the loss is a failover');
  assertEq(r.pick(), null, 'so plain reads skip it too');
});

test('replicas: a poll that fails server-side ends the wait without parking', async () => {
  const stub = node(serverError());
  const r = router([stub], { cooldown: 500, lsnTimeout: 30, lsnInterval: 5 });
  assertEq(await r.pickFor(parseLsn('0/10')), null, 'falls back');
  assert(!r.metrics().nodes[0].parked, 'a server answer is not a loss');
  assertEq(r.counters.failovers, 0, 'not a failover');
});

test('replicas: concurrent waiters on one node share a single poll', async () => {
  const stub = node('0/500');
  const r = router([stub]);
  const waiters = Array.from(
    { length: 8 },
    () => r.pickFor(parseLsn('0/100')),
  );
  const picked = await Promise.all(waiters);
  assert(picked.every((node) => node?.index === 0), 'all served');
  assertEq(stub.polls, 1, 'one poll answered every waiter');
  assertEq(r.counters.reads, 8, 'each is its own read');
});

test('replicas: a barrier with every node parked skips the wait entirely', async () => {
  const stub = node('0/500');
  const r = router([stub]);
  r.failed(r.nodes[0], connectionError());
  assertEq(await r.pickFor(parseLsn('0/1')), null, 'the primary answers');
  assertEq(stub.polls, 0, 'nothing to wait on');
  assertEq(r.counters.lsnWaits, 0, 'not a wait');
});

test('replicas: metrics report per-node reads and failovers', async () => {
  const r = router([node('0/900'), node('0/900')]);
  r.pick(); // round-robin: node 0
  await r.pickFor(parseLsn('0/100')); // node 1, which is caught up
  r.failed(r.nodes[1], connectionError());
  const metrics = r.metrics();
  assertEq(metrics.reads, 2, 'client total');
  assertEq(metrics.failovers, 1, 'client total');
  assertEq(metrics.lsnWaits, 1, 'one barrier wait');
  assertEq(
    metrics.nodes.map((n) => [n.reads, n.failovers, n.parked]),
    [[1, 0, false], [1, 1, true]],
    'per node, in configuration order',
  );
});

// ---------------- B304: recovery conflicts ----------------

const conflict = (code = '40001') =>
  Object.assign(
    new Error(
      'cosmo: a standby cancelled the read on a conflict with recovery',
    ),
    {
      name: 'ConcurrencyError',
      code,
      cause: new Error('canceling statement due to conflict with recovery'),
    },
  );

test('replicas: a recovery conflict retries on the primary and keeps the node (B304)', () => {
  const r = router([node()]);
  const [n] = r.nodes;
  assert(isRecoveryConflict(conflict()), '40001 with the recovery text');
  assert(isRecoveryConflict(conflict('40P01')), 'the deadlock form');
  assert(
    isRecoveryConflict(
      Object.assign(new Error('db dropped'), { code: '57P04' }),
    ),
    "57P04: the standby's database dropped",
  );
  assert(!isRecoveryConflict(mappedError()), 'another server answer');
  assert(
    !isRecoveryConflict(
      Object.assign(new Error('could not serialize access'), { code: '40001' }),
    ),
    'a plain serialization failure is the statement’s own',
  );
  assert(!isRecoveryConflict(null), 'not an error');
  assert(r.failed(n, conflict()), 'retried on the primary');
  assertEq(r.counters.conflicts, 1, 'counted');
  assertEq(r.counters.failovers, 0, 'not a failover');
  assert(!r.metrics().nodes[0].parked, 'the node stays in service');
  assertEq(r.metrics().nodes[0].conflicts, 1, 'per node too');
  assertEq(r.pick()?.index, 0, 'and serves the next read');
});

// ---------------- B301: a standby promoted beside the primary ----------------

type Ident = { recovery: boolean; system: string; timeline: string | null };

/** A node stand-in that answers the identity check from `ident()` and the
 * replay-LSN poll from `lsn()`. */
function identified(
  ident: () => Ident | Error,
  lsn: () => string | null = () => '0/0',
): Sql & { checks: number } {
  const stub = ((strings: TemplateStringsArray) => {
    if (strings.join('').includes('pg_is_in_recovery')) {
      stub.checks++;
      const answer = ident();
      return answer instanceof Error
        ? Promise.reject(answer)
        : Promise.resolve([answer]);
    }
    return Promise.resolve([{ lsn: lsn() }]);
  }) as unknown as Sql & { checks: number };
  stub.checks = 0;
  (stub as unknown as { stats(): unknown }).stats = () => ({
    max: 1,
    open: 0,
    busy: 0,
    idle: 0,
    waiting: 0,
  });
  return stub;
}

const PRIMARY: Ident = { recovery: false, system: '7', timeline: '00000001' };
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

test('replicas: a node promoted beside the primary is parked, warned once, and rejoins as a standby (B301)', async () => {
  let self: Ident = { ...PRIMARY, timeline: '00000002' };
  const stub = identified(() => self);
  const warnings: string[] = [];
  const r = new ReplicaRouter(
    [{ sql: stub, owned: true }],
    { cooldown: 200 },
    {
      primary: identified(() => PRIMARY),
      warn: (code, text) => warnings.push(`${code}: ${text}`),
    },
  );
  assertEq(r.pick()?.index, 0, 'the read in hand does not wait for the check');
  await settle();
  assertEq(r.pick(), null, 'diverged: the primary answers');
  assertEq(r.metrics().nodes[0].diverged, true, 'reported');
  assertEq(warnings.length, 1, 'warned');
  assert(
    warnings[0].startsWith(
      'replica-diverged: replica 0 is not in recovery and is not the primary (system 7, timeline 00000002; the primary: 7, 00000001)',
    ),
    warnings[0],
  );
  // Checked again only after a cooldown, and still diverged: no new warning.
  // The cooldown is wide enough that a loaded runner's `settle` stays inside
  // it (20 ms failed once on CI, B315).
  assertEq(stub.checks, 1, 'one check per cooldown');
  await new Promise((resolve) => setTimeout(resolve, 250));
  r.pick();
  await settle();
  assertEq(stub.checks, 2, 'rechecked');
  assertEq(warnings.length, 1, 'warned once');
  // Rebuilt as a standby: back in rotation.
  self = { recovery: true, system: '7', timeline: null };
  await new Promise((resolve) => setTimeout(resolve, 250));
  r.pick();
  await settle();
  assertEq(r.pick()?.index, 0, 'a standby again');
  assertEq(r.metrics().nodes[0].diverged, false, 'cleared');
});

test('replicas: the primary listed as a replica keeps serving (B301)', async () => {
  const r = new ReplicaRouter(
    [{ sql: identified(() => PRIMARY), owned: true }],
    { cooldown: 20 },
    { primary: identified(() => PRIMARY) },
  );
  r.pick();
  await settle();
  assertEq(r.pick()?.index, 0, 'same cluster, same timeline');
  assertEq(r.metrics().nodes[0].diverged, false, 'not diverged');
});

test('replicas: a check that cannot be made changes nothing (B301)', async () => {
  const r = new ReplicaRouter(
    [{ sql: identified(() => new Error('permission denied')), owned: true }],
    { cooldown: 20 },
    { primary: identified(() => PRIMARY) },
  );
  r.pick();
  await settle();
  assertEq(r.pick()?.index, 0, 'still in rotation');
});

test('replicas: a null replay LSN asks for the identity at once (B301)', async () => {
  let self: Ident = { recovery: true, system: '7', timeline: null };
  let lsn: string | null = '0/0';
  const stub = identified(() => self, () => lsn);
  const r = new ReplicaRouter(
    [{ sql: stub, owned: true }],
    { cooldown: 60_000, lsnTimeout: 50, lsnInterval: 5 },
    { primary: identified(() => PRIMARY) },
  );
  r.pick(); // the first check, at selection: a standby
  await settle();
  assertEq(stub.checks, 1, 'checked once');
  // Promoted: the next barrier's poll sees no replay LSN, and the identity
  // is asked then — not a cooldown (a minute here) later.
  self = { ...PRIMARY, timeline: '00000002' };
  lsn = null;
  assertEq(await r.pickFor(parseLsn('0/10')), null, 'the primary answers');
  await settle();
  assertEq(stub.checks, 2, 'asked at once');
  assertEq(r.metrics().nodes[0].diverged, true, 'and found diverged');
  assertEq(r.pick(), null, 'ordinary reads leave it too');
});
