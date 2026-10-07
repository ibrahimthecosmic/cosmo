// Relay core unit suite (src/relay/mod.ts, specs/relay.md "Step 2") over
// fake sockets and a fake stream: the replay buffer's eviction and floor
// arithmetic, routing and the token, the hello/watch protocol and its
// errors, per-connection filtering (truncate, abort, the doubt marker for
// a table joining while a streamed transaction is open), the position
// watermark, resume-versus-reset across reconnects (buffer base, per-table
// decode history, linger, the start-up grace, a `since` ahead of the head),
// stream loss, slot recreation and rewound history, the backlog cap, and
// shutdown.
import type { RelationInfo, TransactionChange } from 'postgres';
import { test } from '../runtime.ts';
import { assert, assertEq } from './util.ts';
import {
  type HttpRequest,
  Relay,
  type RelayMetrics,
  type RelaySocket,
  ReplayBuffer,
  type SocketHandlers,
} from '../../src/relay/mod.ts';
import {
  PROMETHEUS_CONTENT_TYPE,
  renderPrometheus,
  wantsPrometheus,
} from '../../src/relay/prometheus.ts';
import { parseListen, PollLoop } from '../../src/cli/relay.ts';
import {
  parseFrame,
  type ServerFrame,
  SUBPROTOCOL,
  tokenProtocol,
} from '../../src/client/wire.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class FakeSocket implements RelaySocket {
  sent: ServerFrame[] = [];
  closed: { code: number; reason: string } | null = null;
  bufferedAmount = 0;
  send(text: string): void {
    this.sent.push(parseFrame<ServerFrame>(text)!);
  }
  close(code: number, reason: string): void {
    this.closed = { code, reason };
  }
  /** Frames of one kind. */
  of<T extends ServerFrame['t']>(t: T): Extract<ServerFrame, { t: T }>[] {
    return this.sent.filter((f) => f.t === t) as Extract<
      ServerFrame,
      { t: T }
    >[];
  }
  last(): ServerFrame {
    return this.sent[this.sent.length - 1];
  }
}

interface Peer {
  socket: FakeSocket;
  handlers: SocketHandlers;
  send(frame: unknown): void;
}

function connect(relay: Relay): Peer {
  const socket = new FakeSocket();
  const handlers = relay.connect(socket);
  return {
    socket,
    handlers,
    send: (frame) => handlers.message(JSON.stringify(frame)),
  };
}

function hello(
  relay: Relay,
  watch: string[],
  since: string | null = null,
): Peer {
  const peer = connect(relay);
  peer.send({ t: 'hello', since, watch });
  return peer;
}

function relation(table: string): RelationInfo {
  const columns = [
    { key: 1, name: 'id', type: 23, atttypmod: -1 },
    { key: 0, name: 'title', type: 25, atttypmod: -1 },
  ];
  return { schema: 'public', table, columns, keys: [columns[0]] };
}

const posts = relation('posts');
const comments = relation('comments');

function insert(rel: RelationInfo, id: number, xid = 1): TransactionChange {
  return {
    command: 'insert',
    row: { id: String(id), title: `t${id}` },
    old: null,
    relation: rel,
    xid,
  };
}

async function* iterate<T>(items: readonly T[]): AsyncIterable<T> {
  for (const item of items) yield item;
}

async function* failing(): AsyncIterable<TransactionChange> {
  yield insert(posts, 1);
  throw new Error('Transaction 1 aborted');
}

let nextXid = 1000;
/** Feed one committed transaction; `end` is its commit end LSN. */
function commit(
  relay: Relay,
  end: string,
  changes: TransactionChange[] | AsyncIterable<TransactionChange>,
  streaming = false,
): Promise<void> {
  const xid = nextXid++;
  return relay.consume(Array.isArray(changes) ? iterate(changes) : changes, {
    xid,
    streaming,
    lsn: end,
    end,
    date: new Date(1757203200000),
    ack: () => {},
  });
}

interface Made {
  relay: Relay;
  logs: string[];
}

/** A started relay with fast timers and the grace already over. */
async function make(
  options: Partial<ConstructorParameters<typeof Relay>[0]> = {},
  start = '0/100',
): Promise<Made> {
  const logs: string[] = [];
  const relay = new Relay({
    slot: 'cosmo_relay_test',
    token: 'secret',
    replayBytes: 1 << 20,
    socketBytes: 1 << 20,
    positionDelayMs: 20,
    lingerMs: 40,
    graceMs: 1,
    log: (line) => logs.push(line),
    ...options,
  });
  relay.start(start);
  relay.streamUp({ slot: 'cosmo_relay_test', resumed: false });
  await sleep(5); // the grace ends
  return { relay, logs };
}

/** The status of a route that must be a plain response. */
function status(route: ReturnType<Relay['route']>): number {
  assert(route.kind === 'response', `expected a response, got ${route.kind}`);
  return route.status;
}

function request(over: Partial<HttpRequest>): HttpRequest {
  return {
    method: 'GET',
    path: '/healthz',
    authorization: 'Bearer secret',
    accept: null,
    protocols: [],
    upgrade: false,
    ...over,
  };
}

// ---------------------- the replay buffer ----------------------

test('relay: the replay buffer evicts oldest first and moves its base', () => {
  const buffer = new ReplayBuffer(10, 0n);
  const entry = (lsn: number, text: string) => ({
    lsn: BigInt(lsn),
    text,
    tables: new Set(['public.posts']),
  });
  assertEq(buffer.floor, null, 'empty floor');
  assertEq(buffer.head, null, 'empty head');
  buffer.push(entry(1, 'aaaa'));
  buffer.push(entry(2, 'bbbb'));
  assertEq(buffer.bytes, 8, 'bytes');
  assertEq(buffer.base, 0n, 'nothing evicted');
  buffer.push(entry(3, 'cccc')); // 12 > 10: evict the oldest
  assertEq(buffer.frames, 2, 'two kept');
  assertEq(buffer.base, 1n, 'base is the evicted frame');
  assertEq(buffer.floor, 2n, 'floor');
  assertEq(buffer.head, 3n, 'head');
  assertEq(buffer.after(1n).map((e) => e.lsn), [2n, 3n], 'after the base');
  assertEq(buffer.after(2n).map((e) => e.lsn), [3n], 'strictly after');
  assertEq(buffer.after(3n), [], 'nothing after the head');
  buffer.push(entry(4, 'x'.repeat(11))); // larger than the cap alone
  assertEq(buffer.frames, 0, 'an oversize frame cannot be kept');
  assertEq(buffer.base, 4n, 'base past it');
  buffer.clear(9n);
  assertEq([buffer.frames, buffer.bytes, buffer.base], [0, 0, 9n], 'clear');
});

// ---------------------- HTTP routing ----------------------

test('relay: routes need the token and answer health and metrics', async () => {
  const { relay } = await make();
  assertEq(
    relay.route(request({ authorization: null })),
    { kind: 'response', status: 401, body: '{"error":"unauthorized"}' },
    'no token',
  );
  assertEq(
    status(relay.route(request({ authorization: 'Bearer nope' }))),
    401,
    'wrong token',
  );
  assertEq(
    status(relay.route(request({ authorization: 'Bearer secre' }))),
    401,
    'a prefix is not the token',
  );
  const health = relay.route(request({}));
  assert(health.kind === 'response' && health.status === 200, 'healthy');
  assertEq(
    JSON.parse(health.body),
    {
      role: 'leader',
      slot: 'cosmo_relay_test',
      streaming: true,
      connections: 0,
      leaderPid: null,
      priority: 0,
      peers: [],
    },
    'health body',
  );
  const metrics = relay.route(request({ path: '/metrics' }));
  assert(metrics.kind === 'response' && metrics.status === 200, 'metrics');
  const body = JSON.parse(metrics.body);
  assertEq(body.replay, {
    bytes: 0,
    frames: 0,
    baseLsn: '0/100',
    floorLsn: null,
    headLsn: '0/100',
  }, 'replay metrics');
  assertEq(body.lagMs, null, 'no transaction yet');
  assertEq(status(relay.route(request({ path: '/nope' }))), 404, 'unknown');
  assertEq(status(relay.route(request({ method: 'POST' }))), 405, 'POST');
  // Upgrades: path, subprotocol, token by header or by subprotocol entry.
  assertEq(
    status(relay.route(
      request({ upgrade: true, path: '/other', protocols: [SUBPROTOCOL] }),
    )),
    404,
    'upgrade elsewhere',
  );
  assertEq(
    status(relay.route(request({ upgrade: true, path: '/v1/stream' }))),
    400,
    'no subprotocol',
  );
  assertEq(
    relay.route(
      request({ upgrade: true, path: '/v1/stream', protocols: [SUBPROTOCOL] }),
    ),
    { kind: 'upgrade', protocol: SUBPROTOCOL },
    'token by header',
  );
  assertEq(
    relay.route(request({
      upgrade: true,
      path: '/v1/stream',
      authorization: null,
      protocols: [SUBPROTOCOL, tokenProtocol('secret')],
    })),
    { kind: 'upgrade', protocol: SUBPROTOCOL },
    'token by subprotocol',
  );
  assertEq(
    status(relay.route(request({
      upgrade: true,
      path: '/v1/stream',
      authorization: null,
      protocols: [SUBPROTOCOL, tokenProtocol('wrong')],
    }))),
    401,
    'wrong subprotocol token',
  );
  relay.streamLost(new Error('gone'));
  assertEq(status(relay.route(request({}))), 503, 'unhealthy while lost');
  relay.streamLost(new Error('again'));
  assertEq(relay.metrics().outages, 1, 'one outage, reported once');
  relay.close();

  const open = await make({ token: null });
  assertEq(
    status(open.relay.route(request({ authorization: null }))),
    200,
    'no auth configured',
  );
  open.relay.close();
});

// ---------------------- the protocol ----------------------

test('relay: hello, watching, and every protocol error', async () => {
  const { relay } = await make();
  const a = hello(relay, ['public.posts']);
  assertEq(a.socket.sent, [{
    t: 'ready',
    resumed: false,
    slot: 'cosmo_relay_test',
    position: '0/100',
    heartbeat: 5000,
  }], 'a first connect is never a resume');
  assertEq(
    relay.metrics().watched,
    [{ table: 'public.posts', connections: 1 }],
    'union',
  );
  a.send({ t: 'watch', add: ['public.comments'], remove: ['public.posts'] });
  assertEq(
    a.socket.last(),
    { t: 'watching', position: '0/100' },
    'watch acknowledged',
  );
  assertEq(
    relay.metrics().clients[0].watched,
    ['public.comments'],
    'watch set',
  );
  assert(relay.watches('public', 'comments'), 'decoded');
  assert(relay.watches('public', 'posts'), 'still decoded: lingering');
  await sleep(60);
  assert(!relay.watches('public', 'posts'), 'linger over');
  assert(!relay.watches('public', 'nobody'), 'never watched');

  const bad = (frame: unknown, why: string, raw = false) => {
    const peer = connect(relay);
    if (raw) peer.handlers.message(frame as string);
    else peer.send(frame);
    assertEq(peer.socket.closed, { code: 1008, reason: 'protocol' }, why);
    peer.handlers.closed(); // the adapter reports the close it caused
  };
  bad('not json', 'not json', true);
  bad({ t: 'watch', add: [], remove: [] }, 'watch before hello');
  bad({ t: 'hello', since: null, watch: ['nodot'] }, 'unqualified table');
  bad({ t: 'hello', since: 'nonsense', watch: [] }, 'unparseable since');
  bad({ t: 'nope' }, 'unknown frame');
  a.send({ t: 'hello', since: null, watch: [] });
  assertEq(a.socket.closed, { code: 1008, reason: 'protocol' }, 'hello twice');
  const b = hello(relay, []);
  b.send({ t: 'watch', add: ['bad name'], remove: [] });
  assertEq(b.socket.closed?.reason, 'protocol', 'bad table in watch');
  assertEq(
    relay.metrics().disconnects.protocol,
    7,
    'every protocol close counted',
  );
  assertEq(relay.metrics().connections, 0, 'none left');
  relay.close();
});

// ---------------------- fan-out ----------------------

test('relay: frames reach the connections whose tables they touch', async () => {
  const { relay } = await make();
  const a = hello(relay, ['public.posts']);
  const b = hello(relay, ['public.comments']);
  await commit(relay, '0/200', [insert(posts, 1), {
    command: 'abort',
    xid: 5,
  }]);
  assertEq(a.socket.of('tx').length, 1, 'A gets the posts frame');
  assertEq(
    a.socket.of('tx')[0].changes[1],
    { c: 'a', xid: 5 },
    'abort travels',
  );
  assertEq(a.socket.of('tx')[0].lsn, '0/200', 'keyed by the end LSN');
  assertEq(b.socket.of('tx').length, 0, 'B does not');
  await commit(relay, '0/300', [{
    command: 'truncate',
    relations: [comments],
    cascade: false,
    restartIdentity: false,
    xid: 6,
  }]);
  assertEq(b.socket.of('tx').length, 1, 'truncate follows the table');
  // A had a transaction withheld: after the watermark delay it learns the
  // position, once.
  assertEq(a.socket.of('position').length, 0, 'not yet');
  await sleep(40);
  assertEq(
    a.socket.of('position'),
    [{ t: 'position', lsn: '0/300' }],
    'position frame',
  );
  assertEq(b.socket.of('position').length, 0, 'B was current');
  // A filtered-out transaction moves the position only.
  await commit(relay, '0/400', []);
  assertEq(relay.metrics().replay.frames, 2, 'no frame buffered for it');
  assertEq(relay.metrics().transactions, 3, 'counted');
  assertEq(relay.metrics().replay.headLsn, '0/400', 'head moved');
  await sleep(40);
  assertEq(a.socket.last(), { t: 'position', lsn: '0/400' }, 'A learns it');
  assertEq(b.socket.last(), { t: 'position', lsn: '0/400' }, 'B learns it');
  // An aborted transaction (the iterator rejects) leaves no trace.
  await commit(relay, '0/500', failing());
  assertEq(relay.metrics().transactions, 3, 'not counted');
  assertEq(relay.metrics().replay.headLsn, '0/400', 'head unchanged');
  const m = relay.metrics();
  assertEq(
    m.frames,
    a.socket.sent.length + b.socket.sent.length,
    'frames counted',
  );
  assert(m.bytesOut > 0, 'bytes counted');
  assert(m.lagMs !== null && m.lagMs >= 0, 'lag from the commit timestamp');
  assertEq(
    m.clients.map((c) => c.sentLsn),
    ['0/200', '0/300'],
    'last tx per client',
  );
  relay.close();
});

test('relay: a table joining while a streamed transaction is open is doubtful', async () => {
  const { relay } = await make();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => release = resolve);
  async function* streamed(): AsyncIterable<TransactionChange> {
    yield insert(posts, 1);
    await gate;
  }
  const done = commit(relay, '0/200', streamed(), true);
  await sleep(5);
  const t = hello(relay, ['public.tags']);
  release();
  await done;
  const frame = t.socket.of('tx')[0];
  assert(frame !== undefined, 'the doubtful table routes the frame');
  assertEq(
    frame.changes.at(-1),
    { c: 'm', schema: 'public', table: 'tags', xid: frame.xid },
    'the doubt marker',
  );
  relay.close();
});

test('relay: a transaction past txBytes goes whole-table (B330)', async () => {
  // 600k rows of 1 KB used to be one JSON frame past V8's string limit:
  // the encode threw, the slot stayed pinned, and every restart replayed
  // it. Past the budget no row is kept; its tables go out as `m` marks.
  const { relay } = await make({ txBytes: 200 });
  const p = hello(relay, ['public.posts', 'public.comments']);
  const update: TransactionChange = {
    command: 'update',
    row: { id: '1', title: undefined as unknown as string },
    old: { id: '1', title: null as unknown as string },
    relation: posts,
    xid: 1,
  };
  // Under the budget: the rows travel.
  await commit(relay, '0/200', [insert(posts, 1), update]);
  assertEq(p.socket.of('tx')[0].changes.length, 2, 'rows under the budget');
  const many: TransactionChange[] = [
    { command: 'abort', xid: 2 },
    {
      command: 'truncate',
      relations: [comments],
      cascade: false,
      restartIdentity: false,
      xid: 1,
    } as TransactionChange,
  ];
  for (let id = 0; id < 20; id++) many.push(insert(posts, id));
  many.push(insert(comments, 99), { command: 'abort', xid: 3 });
  await commit(relay, '0/300', many);
  const frame = p.socket.of('tx')[1];
  assertEq(
    frame.changes,
    [
      { c: 'm', schema: 'public', table: 'comments', xid: frame.xid },
      { c: 'm', schema: 'public', table: 'posts', xid: frame.xid },
    ].sort((a, b) => a.table < b.table ? -1 : 1),
    'whole-table marks, no rows',
  );
  assertEq(relay.metrics().oversized, 1, 'counted');
  assertEq(relay.metrics().replay.headLsn, '0/300', 'the position moves');
  relay.close();
});

// ---------------------- resume and reset ----------------------

test('relay: reconnects resume from the buffer or reset', async () => {
  const { relay, logs } = await make();
  const a = hello(relay, ['public.posts']);
  await commit(relay, '0/200', [insert(posts, 1)]);
  await commit(relay, '0/300', [insert(comments, 1)]); // withheld from A
  await commit(relay, '0/400', [insert(posts, 2)]);
  a.handlers.closed();
  assertEq(relay.metrics().disconnects.closed, 1, 'closed counted');

  // Straight back with its last frame: the two later frames replay,
  // filtered by its watch set.
  const again = hello(relay, ['public.posts'], '0/200');
  assertEq(again.socket.sent[0], {
    t: 'ready',
    resumed: true,
    slot: 'cosmo_relay_test',
    position: '0/400',
    heartbeat: 5000,
  }, 'resumed');
  assertEq(
    again.socket.of('tx').map((f) => f.lsn),
    ['0/400'],
    'replay after since, filtered',
  );
  again.handlers.closed();

  // Ahead of the head: history this stream has not reached — a database
  // restored under a restarted relay — so a reset (B340).
  const ahead = hello(relay, ['public.posts'], '0/500');
  assert(!ahead.socket.of('ready')[0].resumed, 'ahead resets');
  assert(
    logs.some((l) => l.includes('ahead of the stream') && l.includes('reset')),
    'logged',
  );
  ahead.handlers.closed();

  // A table nobody decoded over the gap: reset. `comments` was never
  // watched, and a transaction on it (0/300) went by.
  const other = hello(relay, ['public.comments'], '0/200');
  assert(!other.socket.of('ready')[0].resumed, 'undecoded table resets');
  other.handlers.closed();

  // Behind the buffer's base: reset.
  const tiny = await make({ replayBytes: 1 });
  const c = hello(tiny.relay, ['public.posts']);
  await commit(tiny.relay, '0/200', [insert(posts, 1)]);
  c.handlers.closed();
  await commit(tiny.relay, '0/300', [insert(posts, 2)]); // evicted at once
  const back = hello(tiny.relay, ['public.posts'], '0/200');
  assert(!back.socket.of('ready')[0].resumed, 'history evicted');
  assertEq(tiny.relay.metrics().replay.baseLsn, '0/300', 'base');
  tiny.relay.close();

  // Linger: the last watcher leaving keeps the table decoded for a moment,
  // so a quick return resumes even across a transaction on it.
  const late = hello(relay, ['public.posts'], '0/400');
  assert(late.socket.of('ready')[0].resumed, 'lingering table resumes');
  late.handlers.closed();
  await sleep(60); // linger over: posts leaves the union
  await commit(relay, '0/500', [insert(posts, 3)]); // decoded? no — skipped
  const stale = hello(relay, ['public.posts'], '0/400');
  assert(!stale.socket.of('ready')[0].resumed, 'a gap after the linger resets');
  stale.handlers.closed();
  relay.close();
});

test('relay: the start-up grace decodes everything for reconnecting apps', async () => {
  const logs: string[] = [];
  const relay = new Relay({
    slot: 's',
    token: null,
    replayBytes: 1 << 20,
    socketBytes: 1 << 20,
    graceMs: 30,
    log: (line) => logs.push(line),
  });
  relay.start('0/100');
  relay.streamUp({ slot: 's', resumed: true });
  assert(relay.watches('public', 'anything'), 'everything during the grace');
  // Retained transactions stream in before any app is back.
  await commit(relay, '0/200', [insert(posts, 1)]);
  const a = hello(relay, ['public.posts'], '0/100');
  assert(a.socket.of('ready')[0].resumed, 'complete since the start');
  assertEq(a.socket.of('tx').map((f) => f.lsn), ['0/200'], 'replayed');
  await sleep(40);
  assert(!relay.watches('public', 'anything'), 'grace over');
  assert(relay.watches('public', 'posts'), 'watched tables stay');
  relay.close();
});

test('relay: a stalled stream tells apps, a recreated slot resets them', async () => {
  const { relay, logs } = await make();
  const a = hello(relay, ['public.posts']);
  await commit(relay, '0/200', [insert(posts, 1)]);
  relay.streamLost(new Error('walsender gone'));
  // The socket is fine; the stream is not, and an app that was not told
  // would keep serving cached reads no mark can evict (specs/relay-ha.md).
  assertEq(a.socket.last(), {
    t: 'stalled',
    reason: 'walsender gone',
    position: '0/200',
  }, 'stalled frame');
  relay.streamLost(new Error('and again'));
  assertEq(a.socket.sent.length, 3, 'one stall per outage, not per error');
  relay.streamUp({ slot: 'cosmo_relay_test', resumed: true });
  assertEq(a.socket.last(), {
    t: 'streaming',
    position: '0/200',
  }, 'the stall ended with history intact');
  assert(logs.some((l) => l.includes('resumed — nothing lost')), 'logged');
  relay.streamLost(new Error('again'));
  relay.streamUp({ slot: 'cosmo_relay_test', resumed: false });
  assertEq(a.socket.last(), {
    t: 'reset',
    reason: 'slot recreated',
    position: '0/200',
  }, 'reset frame');
  assertEq(relay.metrics().replay, {
    bytes: 0,
    frames: 0,
    baseLsn: '0/200',
    floorLsn: null,
    headLsn: '0/200',
  }, 'buffer cleared, history restarts at the head');
  assertEq(relay.metrics().outages, 2, 'two outages');
  assertEq(relay.metrics().stalls, 2, 'each told the apps once');
  relay.close();
});

test('relay: a slot that resumed behind the last decoded transaction resets (B340)', async () => {
  const { relay, logs } = await make();
  const a = hello(relay, ['public.posts']);
  await commit(relay, '0/200', [insert(posts, 1)]);
  await commit(relay, '0/400', [insert(posts, 2)]);
  relay.streamLost(new Error('restored'));
  // A snapshot restore: the slot came back at 0/250, behind 0/400.
  relay.streamUp({ slot: 'cosmo_relay_test', resumed: true }, '0/250');
  assertEq(a.socket.last(), {
    t: 'reset',
    reason: 'history rewound',
    position: '0/250',
  }, 'reset at the slot, not the old head');
  assert(logs.some((l) => l.includes('history rewound')), 'logged');
  assertEq(relay.metrics().replay.headLsn, '0/250', 'the head starts over');
  // The new history's transactions reach the app again.
  await commit(relay, '0/300', [insert(posts, 3)]);
  assertEq(a.socket.last().t, 'tx', 'delivered');
  // A slot at or past the last decoded transaction resumed for real.
  relay.streamLost(new Error('blip'));
  relay.streamUp({ slot: 'cosmo_relay_test', resumed: true }, '0/300');
  assertEq(a.socket.last().t, 'streaming', 'nothing lost');
  relay.close();
});

test('relay: advance moves the head without a transaction', async () => {
  const { relay } = await make();
  const a = hello(relay, ['public.posts']);
  relay.advance('0/900');
  relay.advance('0/800'); // never backwards
  assertEq(relay.metrics().replay.headLsn, '0/900', 'head');
  await sleep(40);
  assertEq(
    a.socket.last(),
    { t: 'position', lsn: '0/900' },
    'connections learn it',
  );
  // The new position bounds resumes; a table's decode history does not move.
  a.handlers.closed();
  const back = hello(relay, ['public.posts'], '0/900');
  assert(back.socket.of('ready')[0].resumed, 'resumes at the advanced head');
  relay.close();
});

test('relay: a quiet connection gets a heartbeat position (B197)', async () => {
  // The heartbeat is long against the 10 ms between the busy connection's
  // frames: at 30 ms, a loaded CI runner (Node, 2026-10-05) once took that
  // long between two of them and a beat fell in the gap.
  const { relay } = await make({ heartbeatMs: 150, positionDelayMs: 10_000 });
  const a = hello(relay, ['public.posts']);
  assertEq(a.socket.of('ready')[0].heartbeat, 150, 'ready announces it');
  await sleep(500);
  const beats = a.socket.of('position').length;
  assert(beats >= 2, `positions while nothing happens (${beats})`);
  // A busy connection carries no extra frames: each frame resets the clock.
  // The frames span more than one heartbeat, or nothing was proven.
  const b = hello(relay, ['public.posts']);
  const busy = performance.now();
  for (let i = 0; i < 30; i++) {
    await commit(relay, `0/${(0x200 + i).toString(16)}`, [insert(posts, i)]);
    await sleep(10);
  }
  assert(performance.now() - busy > 150, 'the frames outlast a heartbeat');
  assertEq(b.socket.of('position'), [], 'none between frames 10 ms apart');
  // Gone: its heartbeat stops with it.
  a.handlers.closed();
  const before = a.socket.sent.length;
  await sleep(200);
  assertEq(a.socket.sent.length, before, 'a closed connection hears nothing');
  relay.close();
});

test('relay: guards — silent sockets, late messages, a drop mid-replay', async () => {
  const { relay } = await make({ socketBytes: 10 });
  const silent = connect(relay); // never says hello
  const a = hello(relay, ['public.posts']);
  await commit(relay, '0/200', [insert(posts, 1)]);
  assertEq(silent.socket.sent.length, 0, 'nothing before hello');
  // Two withheld transactions share one watermark timer.
  await commit(relay, '0/300', [insert(comments, 1)]);
  await commit(relay, '0/400', [insert(comments, 2)]);
  // A frame it needs before the timer fires clears `behind`: no position.
  await commit(relay, '0/500', [insert(posts, 2)]);
  await sleep(40);
  assertEq(a.socket.of('position').length, 0, 'caught up in time');
  // A message after the connection was dropped is ignored.
  const kicked = hello(relay, ['public.posts']);
  relay.disconnect(relay.metrics().clients.at(-1)!.id);
  kicked.send({ t: 'watch', add: [], remove: [] });
  assertEq(kicked.socket.sent.length, 1, 'only the ready it got before');
  // A replay that overflows the backlog stops at the drop.
  a.handlers.closed();
  const back = connect(relay);
  back.socket.bufferedAmount = 11;
  back.send({ t: 'hello', since: '0/200', watch: ['public.posts'] });
  assertEq(back.socket.closed?.reason, 'backlog', 'dropped on the first write');
  assertEq(back.socket.sent.length, 1, 'the ready alone');
  relay.close();
});

test('relay: parseListen accepts host:port and bracketed IPv6', () => {
  assertEq(
    parseListen('127.0.0.1:7433'),
    { hostname: '127.0.0.1', port: 7433 },
    'v4',
  );
  assertEq(parseListen('[::1]:0'), { hostname: '::1', port: 0 }, 'v6');
  assertEq(
    parseListen('localhost:80'),
    { hostname: 'localhost', port: 80 },
    'name',
  );
});

// ---------------------- backpressure and shutdown ----------------------

test('relay: the poll loop never runs two polls, whoever reschedules (B85)', async () => {
  // A demotion fired mid-poll — the stall timer, while a leader's poll
  // hangs on a partitioned database — resets the loop. That once started a
  // second loop beside the running poll, and two standby loops race for
  // the slot when it comes back.
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  let polls = 0;
  let active = 0;
  let most = 0;
  let release = () => {};
  const loop = new PollLoop(async () => {
    polls++;
    most = Math.max(most, ++active);
    if (polls === 1) {
      loop.reset();
      loop.schedule();
      await new Promise<void>((r) => release = r);
    }
    active--;
  }, () => 5);
  loop.schedule();
  loop.schedule();
  while (polls === 0) await sleep(5);
  await sleep(60);
  assertEq(polls, 1, 'nothing started beside the running poll');
  release();
  while (polls < 3) await sleep(5);
  loop.stop();
  assertEq(most, 1, 'never two at once');
});

test('relay: the poll loop reads its delay per schedule, and stops', async () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  let delay = 60_000;
  let polls = 0;
  let release = () => {};
  const loop = new PollLoop(async () => {
    polls++;
    await new Promise<void>((r) => release = r);
  }, () => delay);
  loop.schedule();
  // A pending poll is replaced by one on the current delay (a step-down's
  // hold is read this way).
  delay = 5;
  loop.reset();
  while (polls === 0) await sleep(5);
  // Stopped mid-poll: the running poll finishes and schedules nothing.
  loop.stop();
  release();
  await sleep(60);
  assertEq(polls, 1, 'nothing after stop');
  // And stop() cancels a pending one.
  const idle = new PollLoop(() => Promise.resolve(void polls++), () => 5);
  idle.schedule();
  idle.stop();
  idle.schedule();
  await sleep(60);
  assertEq(polls, 1, 'a pending poll is cancelled, a later schedule ignored');
});

test('relay: a connection over its backlog cap is closed, never waited for', async () => {
  const { relay } = await make({ socketBytes: 10 });
  const a = hello(relay, ['public.posts']);
  a.socket.bufferedAmount = 11;
  await commit(relay, '0/200', [insert(posts, 1)]);
  assertEq(a.socket.closed, { code: 1013, reason: 'backlog' }, 'closed');
  assertEq(relay.metrics().disconnects.backlog, 1, 'counted');
  assertEq(relay.metrics().connections, 0, 'gone');
  relay.close();
});

test('relay: disconnect kicks, close tells everyone where the stream is', async () => {
  const { relay, logs } = await make();
  const a = hello(relay, ['public.posts']);
  const b = connect(relay); // never said hello
  const id = relay.metrics().clients[0].id;
  assert(relay.disconnect(id), 'kicked');
  assertEq(a.socket.closed, { code: 1008, reason: 'kicked' }, 'close code');
  assert(!relay.disconnect(id), 'already gone');
  a.handlers.closed(); // late close report: nothing to forget
  const c = hello(relay, ['public.posts']);
  // A connection whose final position overflows its backlog is dropped by
  // that write; the shutdown drop then finds it gone.
  const full = hello(relay, ['public.posts']);
  full.socket.bufferedAmount = 1 << 21;
  relay.close('0/700');
  assertEq(
    c.socket.sent.at(-1),
    { t: 'position', lsn: '0/700' },
    'final position',
  );
  assertEq(c.socket.closed, { code: 1001, reason: 'shutdown' }, 'shutdown');
  assertEq(full.socket.closed, { code: 1013, reason: 'backlog' }, 'backlog');
  assertEq(relay.metrics().disconnects.backlog, 1, 'counted once');
  assertEq(b.socket.closed?.reason, 'shutdown', 'the silent one too');
  assertEq(b.socket.sent.length, 0, 'but nothing was ever sent to it');
  assertEq(relay.metrics().connections, 0, 'none left');
  relay.close(); // idempotent
  assert(logs.some((l) => l.includes('closed (kicked)')), 'kick logged');
});

// ---------------------- roles (specs/relay-ha.md) ----------------------

test('relay: a standby serves probes and refuses upgrades', () => {
  const logs: string[] = [];
  // Never started: the process is standing by for the slot.
  const relay = new Relay({
    slot: 'cosmo_relay_test',
    token: 'secret',
    replayBytes: 1 << 20,
    socketBytes: 1 << 20,
    log: (line) => logs.push(line),
  });
  assert(relay.standby, 'standing by until it holds the slot');
  relay.observeLeader(4242);

  const health = relay.route(request({}));
  assert(health.kind === 'response' && health.status === 503, 'not ready');
  assertEq(
    JSON.parse(health.body),
    {
      role: 'standby',
      slot: 'cosmo_relay_test',
      streaming: false,
      connections: 0,
      leaderPid: 4242,
      priority: 0,
      peers: [],
    },
    'health names the leader, so a probe routes past this process',
  );
  // Metrics answer in either role — an operator wants the standby's too.
  const metrics = relay.route(request({ path: '/metrics' }));
  assert(metrics.kind === 'response' && metrics.status === 200, 'metrics');
  const body = JSON.parse(metrics.body);
  assertEq(body.role, 'standby', 'role');
  assertEq(body.leaderPid, 4242, 'the pid it is waiting on');
  assertEq(body.replay, {
    bytes: 0,
    frames: 0,
    baseLsn: '0/0',
    floorLsn: null,
    headLsn: '0/0',
  }, 'no buffer while standing by');

  // The upgrade is refused before the handshake, so the app moves on.
  const upgrade = relay.route(
    request({ path: '/v1/stream', upgrade: true, protocols: [SUBPROTOCOL] }),
  );
  assert(upgrade.kind === 'response' && upgrade.status === 503, 'not leader');
  assertEq(
    JSON.parse(upgrade.body),
    { error: 'not leader' },
    'in so many words',
  );
  // …but a bad token is still 401: a rotated secret never reads as a role.
  assertEq(
    status(relay.route(request({
      path: '/v1/stream',
      upgrade: true,
      protocols: [SUBPROTOCOL],
      authorization: 'Bearer wrong',
    }))),
    401,
    'authorization first',
  );
  // A wrong path is still a wrong path.
  assertEq(
    status(relay.route(request({ path: '/nope', upgrade: true }))),
    404,
    'path before role',
  );
});

test('relay: an acquisition that never led demotes silently', () => {
  const logs: string[] = [];
  const relay = new Relay({
    slot: 'cosmo_relay_test',
    token: null,
    replayBytes: 1 << 20,
    socketBytes: 1 << 20,
    log: (line) => logs.push(line),
  });
  // `start` prepares the buffers before `subscribe` is called; losing the
  // race undoes it through the same door, but nothing was ever led.
  relay.start('0/100');
  relay.demote('acquisition failed');
  assert(relay.standby, 'back to standing by');
  assertEq(relay.metrics().demotions, 0, 'it never demoted — it never led');
  assertEq(
    relay.metrics().promotions,
    0,
    'nor promoted: the stream never came up',
  );
  assertEq(logs, [], 'and it says nothing');
});

test('relay: demote closes connections and leaves nothing behind', async () => {
  const { relay, logs } = await make();
  const a = hello(relay, ['public.posts']);
  await commit(relay, '0/200', [insert(posts, 1)]);
  assertEq(relay.metrics().role, 'leader', 'leading');

  relay.demote('the slot is now held by pid 7');
  assertEq(
    a.socket.closed,
    { code: 1012, reason: 'failover' },
    'closed as a service restart: an outage, and the app looks for the leader',
  );
  assert(relay.standby, 'standing by again');
  const after = relay.metrics();
  assertEq(after.role, 'standby', 'role');
  assertEq(after.demotions, 1, 'counted');
  assertEq(after.connections, 0, 'nobody left');
  assertEq(after.watched, [], 'the decode union is gone');
  assertEq(after.streaming, false, 'no stream');
  assertEq(after.replay.headLsn, '0/0', 'no head from a stream it lost');
  assert(!relay.watches('public', 'posts'), 'and it decodes nothing');
  assert(
    logs.some((l) => l.includes('demoted (the slot is now held by pid 7)')),
    'logged with its reason',
  );

  // Promotion rebuilds from the slot — a takeover holds the grace longer,
  // and a connection whose `since` the base covers still resumes.
  relay.start('0/200', 50);
  relay.streamUp({ slot: 'cosmo_relay_test', resumed: true });
  assertEq(relay.metrics().role, 'leader', 'leading again');
  assertEq(relay.metrics().promotions, 2, 'counted');
  const b = hello(relay, ['public.posts'], '0/200');
  assert(b.socket.of('ready')[0].resumed, 'resumed through the handover');
  assert(relay.watches('public.anything' as string, 'x'), 'the grace is open');
  await sleep(60);
  assert(!relay.watches('public', 'other'), 'and it ends on the new clock');
  relay.close();
});

// ------------- admin endpoints and the exposition (specs/relay.md) -------

test('relay: the kick endpoint closes one connection by id', async () => {
  const { relay } = await make();
  const peer = hello(relay, ['public.posts']);
  assertEq(
    status(relay.route(request({ path: '/v1/clients/1/disconnect' }))),
    405,
    'a kick is not a GET',
  );
  assertEq(
    JSON.parse(
      (relay.route(request({ path: '/v1/clients/1/disconnect' })) as {
        body: string;
      }).body,
    ),
    { error: 'POST only' },
    'the 405 names the method it takes',
  );
  const kicked = relay.route(
    request({ method: 'POST', path: '/v1/clients/1/disconnect' }),
  );
  assert(kicked.kind === 'response' && kicked.status === 200, 'kicked');
  assertEq(JSON.parse(kicked.body), { disconnected: 1 }, 'the body names it');
  assertEq(
    peer.socket.closed,
    { code: 1008, reason: 'kicked' },
    'the same close Relay.disconnect has always sent',
  );
  assertEq(
    relay.metrics().disconnects,
    { kicked: 1 },
    'counted by reason, like every other close',
  );
  assertEq(
    status(relay.route(
      request({ method: 'POST', path: '/v1/clients/1/disconnect' }),
    )),
    404,
    'kicking it twice finds nothing',
  );
  assertEq(
    status(relay.route(
      request({ method: 'POST', path: '/v1/clients/none/disconnect' }),
    )),
    404,
    'an id that is not a number is not a route at all',
  );
});

test('relay: step-down needs --ha, a leader, and a stream', async () => {
  const { relay } = await make();
  assertEq(
    status(relay.route(request({ path: '/v1/step-down' }))),
    405,
    'a step-down is not a GET either',
  );
  const noHa = relay.route(request({ method: 'POST', path: '/v1/step-down' }));
  assert(noHa.kind === 'response' && noHa.status === 409, 'no --ha');
  assertEq(
    JSON.parse(noHa.body).error,
    'step-down needs --ha',
    'because stepping down with no acquisition loop leaves no relay at all',
  );

  const asked: string[] = [];
  const { relay: pair } = await make({
    stepDown: (reason: string) => {
      asked.push(reason);
      return true;
    },
  });
  const done = pair.route(request({ method: 'POST', path: '/v1/step-down' }));
  assert(done.kind === 'response' && done.status === 200, 'leader steps down');
  assertEq(
    JSON.parse(done.body),
    { role: 'standby', slot: 'cosmo_relay_test', position: '0/100' },
    'the body carries the position the next leader resumes from',
  );
  assertEq(asked, ['step-down requested'], 'the supervisor was asked once');

  // A supervisor that finds no stream to release (the subscribe resolved
  // but the role machine has not recorded it) reads as "not leader".
  const { relay: racing } = await make({ stepDown: () => false });
  racing.observeLeader(77);
  const refused = racing.route(
    request({ method: 'POST', path: '/v1/step-down' }),
  );
  assert(refused.kind === 'response' && refused.status === 409, 'refused');
  assertEq(
    JSON.parse(refused.body),
    { error: 'not leader', leaderPid: 77 },
    'and names the pid it last saw',
  );

  // A standby never reaches the handler.
  const standby = new Relay({
    slot: 'cosmo_relay_test',
    token: 'secret',
    replayBytes: 1 << 20,
    socketBytes: 1 << 20,
    log: () => {},
    stepDown: () => {
      throw new Error('a standby must not be asked to step down');
    },
  });
  assertEq(
    status(standby.route(request({ method: 'POST', path: '/v1/step-down' }))),
    409,
    'standing by already',
  );
});

test('relay: /metrics answers Prometheus only when asked', async () => {
  const { relay } = await make();
  const json = relay.route(request({ path: '/metrics', accept: '*/*' }));
  assert(json.kind === 'response' && json.contentType === undefined, 'JSON');
  JSON.parse(json.body); // a wildcard accept is still the JSON it always was
  const text = relay.route(request({
    path: '/metrics',
    accept:
      'application/openmetrics-text;version=1.0.0,text/plain;version=0.0.4;q=0.5,*/*;q=0.1',
  }));
  assert(text.kind === 'response' && text.status === 200, 'exposition');
  assertEq(text.contentType, PROMETHEUS_CONTENT_TYPE, 'content type');
  assert(
    text.body.includes('# TYPE cosmo_relay_leader gauge\ncosmo_relay_leader 1'),
    `the leader gauge is in:\n${text.body}`,
  );
  assertEq(
    [
      wantsPrometheus(null),
      wantsPrometheus('*/*'),
      wantsPrometheus('application/json'),
      wantsPrometheus('TEXT/PLAIN'),
      wantsPrometheus('application/openmetrics-text'),
    ],
    [false, false, false, true, true],
    'only a named text format asks for the exposition',
  );
});

test('relay: the exposition renders every family and skips the empty', () => {
  const full: RelayMetrics = {
    role: 'leader',
    roleSince: 1757203200000,
    leaderPid: 4242,
    promotions: 1,
    demotions: 0,
    stalls: 2,
    instance: 'abcd1234',
    priority: 0,
    peers: [],
    failbacks: 0,
    deferrals: 0,
    slot: 'cosmo_relay_cosmo',
    streaming: true,
    transactions: 1204,
    oversized: 2,
    frames: 3880,
    bytesOut: 5120334,
    connections: 2,
    disconnects: { closed: 2, backlog: 1 },
    outages: 3,
    lagMs: 12,
    quietMs: 3,
    replay: {
      bytes: 81920,
      frames: 41,
      baseLsn: '0/100',
      floorLsn: '0/120',
      headLsn: '0/900',
    },
    watched: [{ table: 'public.posts', connections: 2 }, {
      // Nothing in Postgres produces such a name, but the exposition must
      // not be able to emit a label that breaks the parser.
      table: 'weird."sch\\ema".t',
      connections: 1,
    }],
    matching: {
      connections: 1,
      tables: 3,
      registrations: 48,
      subscriptions: 120,
      membership: 12,
      matched: 88102,
      marks: 12043,
      exposures: 308,
      floored: 17,
      deltas: 96,
      resends: 2,
    },
    clients: [
      {
        id: 1,
        watched: ['public.posts'],
        backlogBytes: 16,
        sinceLsn: null,
        sentLsn: null,
        connectedAt: 1757203200000,
      },
      {
        id: 2,
        watched: [],
        backlogBytes: 4096,
        sinceLsn: null,
        sentLsn: null,
        connectedAt: 1757203200000,
      },
    ],
  };
  const doc = renderPrometheus(full);
  const has = (line: string) =>
    assert(doc.includes(`\n${line}\n`), `missing ${line} in:\n${doc}`);
  assert(doc.startsWith('# HELP cosmo_relay_leader '), 'starts with a family');
  assert(doc.endsWith('\n'), 'ends with a newline');
  has('cosmo_relay_role_since_seconds 1757203200');
  has('cosmo_relay_leader_pid 4242');
  has('cosmo_relay_streaming 1');
  has('cosmo_relay_stalls_total 2');
  has('cosmo_relay_outages_total 3');
  has('cosmo_relay_transactions_total 1204');
  has('cosmo_relay_oversized_transactions_total 2');
  has('cosmo_relay_bytes_out_total 5120334');
  has('cosmo_relay_disconnects_total{reason="closed"} 2');
  has('cosmo_relay_disconnects_total{reason="backlog"} 1');
  has('cosmo_relay_lag_ms 12');
  has('cosmo_relay_quiet_ms 3');
  has('cosmo_relay_replay_frames 41');
  // 0x900 − 0x100: the WAL a reconnecting app can still be replayed.
  has('cosmo_relay_replay_span_bytes 2048');
  has('cosmo_relay_watched_tables 2');
  has('cosmo_relay_watchers{table="public.posts"} 2');
  has('cosmo_relay_watchers{table="weird.\\"sch\\\\ema\\".t"} 1');
  has('cosmo_relay_client_backlog_bytes_max 4096');
  has('cosmo_relay_matching_connections 1');
  has('cosmo_relay_matching_tables 3');
  has('cosmo_relay_registrations 48');
  has('cosmo_relay_subscriptions 120');
  has('cosmo_relay_membership_registrations 12');
  has('cosmo_relay_matched_total 88102');
  has('cosmo_relay_exposure_marks_total 308');
  has('cosmo_relay_marks_total 12043');
  has('cosmo_relay_floored_total 17');

  const bare = renderPrometheus({
    ...full,
    role: 'standby',
    streaming: false,
    leaderPid: null,
    lagMs: null,
    quietMs: null,
    disconnects: {},
    watched: [],
    clients: [],
  });
  has0(bare, 'cosmo_relay_leader 0');
  has0(bare, 'cosmo_relay_streaming 0');
  has0(bare, 'cosmo_relay_watched_tables 0');
  has0(bare, 'cosmo_relay_client_backlog_bytes_max 0');
  for (
    const absent of [
      'cosmo_relay_leader_pid',
      'cosmo_relay_lag_ms',
      'cosmo_relay_quiet_ms',
      'cosmo_relay_disconnects_total',
      'cosmo_relay_watchers{',
    ]
  ) {
    assert(!bare.includes(absent), `${absent} must not be declared empty`);
  }
});

function has0(doc: string, line: string): void {
  assert(doc.includes(`\n${line}\n`), `missing ${line} in:\n${doc}`);
}
