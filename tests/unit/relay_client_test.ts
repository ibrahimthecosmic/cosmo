// Relay transport unit suite (src/client/relay.ts, specs/relay.md "The
// client in relay mode") over a fake global WebSocket and a recording sink:
// the hello/ready handshake, transaction frames handed to the engine in
// order with the end LSN, watch acknowledgements, position and reset
// frames, protocol errors closing the socket, the reconnect with `since`
// and the whole table set, the first-connect failure, and stop().
import { warner } from '../../src/client/warnings.ts';
import type { Sql, TransactionChange, TransactionInfo } from 'postgres';
import { test } from '../runtime.ts';
import { assert, assertEq } from './util.ts';
import {
  RelayTransport,
  streamUrl,
  validateRelayOptions,
} from '../../src/client/relay.ts';
import type { TransportSink } from '../../src/client/transport.ts';
import { newCounters } from '../../src/client/metrics.ts';
import {
  type ClientFrame,
  encodeTx,
  SUBPROTOCOL,
  tokenProtocol,
  type WireMark,
} from '../../src/client/wire.ts';
import {
  membershipHash,
  type WireRegistration,
} from '../../src/client/registration.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  readonly url: string;
  readonly protocols: string[];
  readyState = 0;
  sent: ClientFrame[] = [];
  closed: { code?: number; reason?: string } | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(url: string, protocols: string[]) {
    this.url = url;
    this.protocols = protocols;
    FakeWebSocket.instances.push(this);
  }
  send(text: string): void {
    this.sent.push(JSON.parse(text));
  }
  close(code?: number, reason?: string): void {
    this.closed = { code, reason };
  }
  /** The relay side. */
  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  frame(frame: unknown): void {
    this.onmessage?.({
      data: typeof frame === 'string' ? frame : JSON.stringify(frame),
    });
  }
  drop(code = 1006, reason = ''): void {
    this.onclose?.({ code, reason });
  }
  static last(): FakeWebSocket {
    return FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
  }
}

const originalWebSocket = globalThis.WebSocket;

interface Recorded {
  consumed: {
    changes: TransactionChange[];
    info: TransactionInfo;
    marks?: readonly WireMark[];
  }[];
  subscribed: boolean[];
  lost: string[];
  resets: number;
  /** What each `ready` negotiated (docs/relay/health.md). */
  membership: boolean[];
}

function sink(): { sink: TransportSink; seen: Recorded } {
  const seen: Recorded = {
    consumed: [],
    subscribed: [],
    lost: [],
    resets: 0,
    membership: [],
  };
  return {
    seen,
    sink: {
      async consume(changes, info, marks) {
        const list: TransactionChange[] = [];
        for await (const change of changes) list.push(change);
        info.ack(); // the fork's per-transaction ack: a no-op here
        seen.consumed.push({ changes: list, info, marks });
      },
      subscribed: (info) => seen.subscribed.push(info.resumed),
      lost: (error, message) => seen.lost.push(message ?? error.message),
      reset: () => seen.resets++,
      negotiated: (caps) => seen.membership.push(caps.membership),
    },
  };
}

const sql = {
  options: { parsers: { 23: (text: string) => Number(text) } },
} as unknown as Sql;

function make(token: string | null = 'secret') {
  FakeWebSocket.instances = [];
  const counters = newCounters().live;
  const transport = new RelayTransport(
    { url: 'ws://relay.test/v1/stream', token: token ?? undefined },
    sql,
    counters,
    warner(undefined),
  );
  transport.check();
  return { transport, counters, ...sink() };
}

/** A transport over an --ha pair (docs/relay/running.md "Pointing a client at it"). */
function makePair(urls: string[]) {
  FakeWebSocket.instances = [];
  const counters = newCounters().live;
  const transport = new RelayTransport(
    { url: urls, token: 'secret' },
    sql,
    counters,
    warner(undefined),
  );
  transport.check();
  return { transport, counters, ...sink() };
}

/** A matching-mode transport, optionally over a driver instance whose
 * caller installed its own `types` (specs/relay-matching.md). */
function makeMatching(types?: Record<string, { from: number | number[] }>) {
  FakeWebSocket.instances = [];
  const counters = newCounters().live;
  const instance = {
    options: { parsers: { 23: (text: string) => Number(text) }, types },
  } as unknown as Sql;
  const transport = new RelayTransport(
    { url: 'ws://relay.test/v1/stream', token: 'secret', matching: true },
    instance,
    counters,
    warner(undefined),
  );
  return { transport, counters, ...sink() };
}

const REG: WireRegistration = {
  'public.posts': { mode: 'marks', columns: ['id'] },
};

const posts = {
  schema: 'public',
  table: 'posts',
  columns: [{ key: 1, name: 'id', type: 23, atttypmod: -1 }],
  keys: [{ key: 1, name: 'id', type: 23, atttypmod: -1 }],
};

function tx(end: string, id: number) {
  return encodeTx({ xid: 77, lsn: end, date: new Date(1757203200000) }, [{
    command: 'insert',
    row: { id: String(id) },
    old: null,
    relation: posts,
    xid: 77,
  }]);
}

test('relay client: handshake, frames, watches, reconnect', async () => {
  (globalThis as { WebSocket: unknown }).WebSocket = FakeWebSocket;
  try {
    const { transport, counters, sink: s, seen } = make();
    assertEq(counters.relay, {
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
    }, 'counters start empty');
    // Tables registered before the connection ride the hello.
    assertEq(
      transport.watch(['public.posts'], []),
      null,
      'nothing to wait for',
    );
    const started = transport.start(s);
    const ws = FakeWebSocket.last();
    assertEq(ws.protocols, [SUBPROTOCOL, tokenProtocol('secret')], 'protocols');
    ws.open();
    assertEq(
      ws.sent,
      [{ t: 'hello', since: null, watch: ['public.posts'] }],
      'hello',
    );
    // A key a later minor adds to `ready` is read past (B416).
    ws.frame({
      t: 'ready',
      resumed: false,
      slot: 's',
      position: '0/100',
      future: { x: 1 },
    });
    await started;
    assertEq(seen.subscribed, [false], 'subscribed');
    assertEq(counters.relay!.positionLsn, '0/100', 'position from ready');
    // …and so is a frame type this release does not know: no protocol
    // error, the connection stays (docs/compatibility.md "Between
    // processes").
    ws.frame({ t: 'future', x: 1 });
    assertEq(ws.closed, null, 'an unknown frame type is ignored');

    // A transaction frame reaches the sink, decoded, keyed by the end LSN.
    ws.frame(tx('0/200', 7));
    ws.frame(tx('0/300', 8));
    await sleep(1);
    assertEq(seen.consumed.length, 2, 'two transactions, in order');
    const first = seen.consumed[0];
    assertEq(first.info.end, '0/200', 'end LSN');
    assertEq(first.info.lsn, '0/200', 'the same value serves the barrier');
    assertEq(first.info.xid, 77, 'xid');
    assertEq(first.info.date?.getTime(), 1757203200000, 'date');
    const change = first.changes[0];
    assert(change.command === 'insert', 'insert');
    assertEq(change.row, { id: 7 }, 'parsed through the driver parsers');
    assertEq(counters.relay!.framesIn, 2, 'framesIn');
    assertEq(counters.relay!.positionLsn, '0/300', 'position advanced');

    // Watch changes while connected wait for the acknowledgement.
    const ack = transport.watch(['public.comments'], ['public.posts']);
    assert(ack !== null, 'a new table waits');
    assertEq(ws.sent.at(-1), {
      t: 'watch',
      add: ['public.comments'],
      remove: ['public.posts'],
    }, 'watch frame');
    assertEq(
      transport.watch([], ['public.nothing']),
      null,
      'removal alone: no wait',
    );
    let acked = false;
    void ack.then(() => acked = true);
    ws.frame({ t: 'watching', position: '0/300' });
    await sleep(1);
    assert(acked, 'acknowledged in order');
    ws.frame({ t: 'watching', position: '0/300' }); // the removal's

    // Position and reset frames.
    ws.frame({ t: 'position', lsn: '0/400' });
    assertEq(counters.relay!.positionLsn, '0/400', 'position frame');
    ws.frame({ t: 'position', lsn: '0/350' });
    assertEq(counters.relay!.positionLsn, '0/400', 'never backwards');
    ws.frame({ t: 'reset', reason: 'slot recreated', position: '0/500' });
    assertEq(seen.resets, 1, 'reset reached the sink');
    assertEq(counters.relay!.resets, 1, 'counted');
    assertEq(counters.relay!.positionLsn, '0/500', 'history restarts there');

    // A frame that is not one closes the socket as a protocol error…
    ws.frame('garbage');
    assertEq(ws.closed, { code: 1008, reason: 'protocol' }, 'closed');
    // …and the close is an outage: one `lost`, a reconnect after the
    // backoff, with `since` and the whole table set.
    ws.drop(1008, 'protocol');
    assertEq(
      seen.lost,
      ['relay connection closed (code 1008, protocol)'],
      'lost',
    );
    const pending = transport.watch(['public.tags'], []);
    assert(pending === null, 'not connected any more: nothing to wait for');
    await sleep(70);
    const next = FakeWebSocket.last();
    assert(next !== ws, 'a new socket');
    next.open();
    assertEq(next.sent, [{
      t: 'hello',
      since: '0/500',
      watch: ['public.comments', 'public.tags'],
    }], 'hello with since and every table');
    next.frame({ t: 'ready', resumed: true, slot: 's', position: '0/600' });
    assertEq(seen.subscribed, [false, true], 'resumed');
    assertEq(counters.relay!.reconnects, 1, 'reconnects');
    assertEq(counters.relay!.resumed, 1, 'resumed');
    assertEq(counters.relay!.positionLsn, '0/500', 'a resume keeps since');

    // A frame naming an unknown relation is a protocol error too.
    next.frame({
      t: 'tx',
      xid: 1,
      lsn: '0/700',
      date: 0,
      relations: {},
      changes: [{ c: 'i', r: '9', xid: 1, row: [] }],
    });
    assertEq(next.closed, { code: 1008, reason: 'protocol' }, 'closed');
    // A watch awaiting its acknowledgement resolves when the socket goes.
    next.closed = null;
    let released = false;
    void transport.watch(['public.more'], [])!.then(() => released = true);
    next.drop();
    await sleep(1);
    assert(released, 'released by the close');
    // A reconnect that did not resume: history restarts at the position.
    await sleep(70);
    const third = FakeWebSocket.last();
    third.open();
    third.frame({ t: 'ready', resumed: false, slot: 's', position: '0/800' });
    assertEq(counters.relay!.positionLsn, '0/800', 'reset to the position');
    assertEq(seen.subscribed, [false, true, false], 'the sink resets');
    assertEq(counters.relay!.reconnects, 2, 'counted');

    // stop(): the socket is closed, nothing after it is heard.
    transport.stop();
    assertEq(
      third.closed,
      { code: 1000, reason: 'disconnect' },
      'closed by us',
    );
    third.frame({ t: 'position', lsn: '0/900' });
    assertEq(counters.relay!.positionLsn, '0/800', 'ignored after stop');
    third.drop(1000, 'disconnect');
    assertEq(seen.lost.length, 2, 'no outage for our own close');
  } finally {
    (globalThis as { WebSocket: unknown }).WebSocket = originalWebSocket;
  }
});

test('relay client: a first connect that fails rejects start()', async () => {
  (globalThis as { WebSocket: unknown }).WebSocket = FakeWebSocket;
  try {
    const { transport, sink: s, seen } = make(null);
    const started = transport.start(s);
    const ws = FakeWebSocket.last();
    assertEq(ws.protocols, [SUBPROTOCOL], 'no token entry without a token');
    ws.drop(1006);
    let message = '';
    await started.catch((error: Error) => message = error.message);
    assert(
      message.includes('cannot reach the relay at ws://relay.test/v1/stream'),
      message,
    );
    assert(message.includes('code 1006'), 'the cause is named');
    assertEq(seen.lost, [], 'not an outage: nothing was ever up');
    assertEq(FakeWebSocket.instances.length, 1, 'no retry on a setup failure');

    // stop() during a reconnect backoff cancels it.
    const again = make();
    const started2 = again.transport.start(again.sink);
    const first = FakeWebSocket.last();
    first.open();
    first.frame({ t: 'ready', resumed: false, slot: 's', position: '0/1' });
    await started2;
    first.drop();
    again.transport.stop();
    await sleep(70);
    assertEq(FakeWebSocket.instances.length, 1, 'no reconnect after stop');
  } finally {
    (globalThis as { WebSocket: unknown }).WebSocket = originalWebSocket;
  }
});

test('relay client: matching mode — negotiation, registrations, marks', async () => {
  (globalThis as { WebSocket: unknown }).WebSocket = FakeWebSocket;
  const warnings: string[] = [];
  const realWarn = console.warn;
  console.warn = (...parts: unknown[]) => warnings.push(parts.join(' '));
  try {
    const { transport, counters, sink: s, seen } = makeMatching();
    // Registrations placed before the socket is up ride the hello and need
    // no acknowledgement of their own.
    assertEq(
      transport.register(7, REG),
      null,
      'disconnected: nothing to wait for',
    );
    const started = transport.start(s);
    const socket = FakeWebSocket.last();
    socket.open();
    const hello = socket.sent[0] as unknown as Record<string, unknown>;
    assertEq(hello.t, 'hello', 'hello first');
    assertEq(hello.matching, true, 'it asks for matching');
    assertEq(hello.overrides, [], 'and declares no parser overrides');
    assertEq(hello.regs, { '7': REG }, 'carrying every registration held');

    socket.frame({
      t: 'ready',
      resumed: false,
      slot: 'cosmo_relay_test',
      position: '0/100',
      matching: true,
    });
    await started;
    assertEq(
      counters.relay!.registrations,
      1,
      'ready acknowledges the registrations the hello carried',
    );

    // Registered while connected: a frame goes out and the first read waits
    // for `registered`.
    const ack = transport.register(9, REG);
    assert(ack !== null, 'connected: the first read waits');
    const sent = socket.sent[1] as unknown as {
      t: string;
      sub: number;
      epoch: number;
    };
    assertEq(sent.t, 'register', 'a register frame');
    assertEq([sent.sub, sent.epoch], [9, 1], 'subscription and epoch');
    let settled = false;
    void ack!.then(() => settled = true);
    await sleep(1);
    assert(!settled, 'not yet');
    socket.frame({ t: 'registered', sub: 9, epoch: 1, position: '0/110' });
    await sleep(1);
    assert(settled, 'the acknowledgement releases the read');

    // A marks frame: the relay's verdicts, plus the rows it left to us.
    const rows = tx('0/120', 3);
    socket.frame({
      t: 'marks',
      xid: rows.xid,
      lsn: rows.lsn,
      date: rows.date,
      marks: [{ s: 7, n: true, k: ['n:3'] }],
      relations: rows.relations,
      changes: rows.changes,
    });
    await sleep(1);
    const consumed = seen.consumed[seen.consumed.length - 1];
    assertEq(consumed.marks, [{ s: 7, n: true, k: ['n:3'] }], 'marks arrive');
    assertEq(consumed.changes.length, 1, 'and the rows-mode change with them');
    assertEq(counters.relay!.marksIn, 1, 'counted as a mark frame');
    assertEq(counters.relay!.marked, 1, 'and its marks');
    assertEq(counters.relay!.framesIn, 0, 'not as a transaction frame');

    // Deregistering while its acknowledgement is still outstanding releases
    // the waiter — a subscription destroyed before the relay answered must
    // not leave a read gated forever.
    const pending = transport.register(11, REG);
    let released = false;
    void pending!.then(() => released = true);
    transport.deregister(11);
    await sleep(1);
    assert(released, 'the pending acknowledgement was released');
    // The relay's answer still arrives: it names nothing this client holds.
    socket.frame({ t: 'registered', sub: 11, epoch: 1, position: '0/115' });
    await sleep(1);
    assertEq(counters.relay!.registrations, 2, 'nothing held for it');

    // Deregistering sends the frame and drops the registration.
    transport.deregister(9);
    const gone = socket.sent[socket.sent.length - 1] as unknown as {
      t: string;
    };
    assertEq(gone.t, 'deregister', 'a deregister frame');
    assertEq(counters.relay!.registrations, 1, 'one registration left');
    transport.stop();
  } finally {
    console.warn = realWarn;
    (globalThis as { WebSocket: unknown }).WebSocket = originalWebSocket;
  }
});

test('relay client: a relay that declines matching is said once', async () => {
  (globalThis as { WebSocket: unknown }).WebSocket = FakeWebSocket;
  const warnings: string[] = [];
  const realWarn = console.warn;
  console.warn = (...parts: unknown[]) => warnings.push(parts.join(' '));
  try {
    const { transport, counters, sink: s } = makeMatching();
    const started = transport.start(s);
    const socket = FakeWebSocket.last();
    socket.open();
    socket.frame({
      t: 'ready',
      resumed: false,
      slot: 'x',
      position: '0/100',
      matching: false,
    });
    await started;
    assertEq(warnings.length, 1, 'warned once');
    assert(
      warnings[0].includes('registrations'),
      `named the reason: ${warnings[0]}`,
    );
    assertEq(counters.relay!.registrations, 0, 'the relay holds none');
    // It keeps the registration for a later relay, but sends nothing and
    // never makes a read wait.
    assertEq(transport.register(1, REG), null, 'no gate while declined');
    assertEq(
      socket.sent.filter((f) => f.t === 'register').length,
      0,
      'and no register frame',
    );
    transport.deregister(1);
    // A reconnect to the same relay does not repeat the warning.
    socket.drop();
    await sleep(80);
    const next = FakeWebSocket.last();
    next.open();
    next.frame({
      t: 'ready',
      resumed: true,
      slot: 'x',
      position: '0/100',
      matching: false,
    });
    await sleep(1);
    assertEq(warnings.length, 1, 'still once');
    transport.stop();
  } finally {
    console.warn = realWarn;
    (globalThis as { WebSocket: unknown }).WebSocket = originalWebSocket;
  }
});

test('relay client: a caller-supplied driver with its own types declares them', () => {
  (globalThis as { WebSocket: unknown }).WebSocket = FakeWebSocket;
  try {
    const { transport, sink: s } = makeMatching({
      big: { from: 20 },
      pair: { from: [1082, 1114] },
    });
    void transport.start(s);
    const socket = FakeWebSocket.last();
    socket.open();
    const hello = socket.sent[0] as unknown as { overrides: number[] };
    assertEq(
      hello.overrides,
      [20, 1082, 1114],
      'every OID the caller claims — the relay answers matching: false',
    );
    transport.stop();
  } finally {
    (globalThis as { WebSocket: unknown }).WebSocket = originalWebSocket;
  }
});

test('relay client: a stalled relay is one outage, ended by streaming', async () => {
  (globalThis as { WebSocket: unknown }).WebSocket = FakeWebSocket;
  try {
    const { transport, counters, sink: s, seen } = make();
    const started = transport.start(s);
    const ws = FakeWebSocket.last();
    ws.open();
    ws.frame({ t: 'ready', resumed: false, slot: 's', position: '0/100' });
    await started;

    // The relay's own stream is down: the socket is fine, but nothing it
    // watches can be invalidated until the stream is back.
    ws.frame({ t: 'stalled', reason: 'walsender gone', position: '0/200' });
    assertEq(seen.lost.length, 1, 'one outage');
    assert(
      seen.lost[0].includes("the relay's replication stream is down") &&
        seen.lost[0].includes('walsender gone'),
      `the relay's own stream, in its own words: ${seen.lost[0]}`,
    );
    assertEq(counters.relay!.stalls, 1, 'counted');
    assertEq(counters.relay!.positionLsn, '0/200', 'the head still advances');

    // The demotion that follows closes the socket — the same outage, not a
    // second error (specs/relay-ha.md "Demotion").
    ws.drop(1012, 'failover');
    assertEq(seen.lost.length, 1, 'still one outage');
    await sleep(70);
    const next = FakeWebSocket.last();
    assert(next !== ws, 'reconnected');
    next.open();
    next.frame({ t: 'ready', resumed: true, slot: 's', position: '0/200' });

    // A stall that heals instead ends with `streaming`: the outage closes
    // without a reconnect, so the read cache admits again.
    next.frame({ t: 'stalled', reason: 'again', position: '0/300' });
    assertEq(counters.relay!.stalls, 2, 'counted again');
    next.frame({ t: 'streaming', position: '0/400' });
    assertEq(seen.subscribed, [false, true, true], 'the stream is back');
    assertEq(counters.relay!.positionLsn, '0/400', 'and the position with it');
    // …and the next loss is heard, because the latch was released: the
    // two stalls and this close are three outages, not one.
    next.drop(1006, '');
    assertEq(seen.lost.length, 3, 'a real close after a healed stall');
    transport.stop();
  } finally {
    (globalThis as { WebSocket: unknown }).WebSocket = originalWebSocket;
  }
});

test('relay client: a URL list is walked once per attempt', async () => {
  (globalThis as { WebSocket: unknown }).WebSocket = FakeWebSocket;
  try {
    const a = 'ws://relay-a.test/v1/stream';
    const b = 'ws://relay-b.test/v1/stream';
    const { transport, counters, sink: s, seen } = makePair([a, b]);
    const started = transport.start(s);
    // The first URL is a standby: it refuses before the handshake, and the
    // next is tried at once — no backoff inside a round.
    assertEq(FakeWebSocket.last().url, a, 'first in the list');
    FakeWebSocket.last().drop(1006, '');
    assertEq(FakeWebSocket.instances.length, 2, 'straight to the next');
    assertEq(FakeWebSocket.last().url, b, 'the second');
    FakeWebSocket.last().open();
    FakeWebSocket.last().frame({
      t: 'ready',
      resumed: false,
      slot: 's',
      position: '0/100',
    });
    await started;
    assertEq(counters.relay!.url, b, 'connected to the leader');
    assertEq(counters.relay!.failovers, 0, 'the first connect is not one');

    // The leader hands over: the round starts where it left off, so the
    // other URL is tried first and the failover is counted.
    FakeWebSocket.last().drop(1012, 'failover');
    assertEq(seen.lost.length, 1, 'one outage');
    assertEq(FakeWebSocket.last().url, a, 'the other one, at once');
    FakeWebSocket.last().open();
    FakeWebSocket.last().frame({
      t: 'ready',
      resumed: true,
      slot: 's',
      position: '0/200',
    });
    assertEq(counters.relay!.url, a, 'the new leader');
    assertEq(counters.relay!.failovers, 1, 'counted');

    // Both refusing spends the round, and only then is there a backoff.
    FakeWebSocket.last().drop(1006, '');
    const spent = FakeWebSocket.instances.length;
    FakeWebSocket.last().drop(1006, '');
    assertEq(FakeWebSocket.instances.length, spent, 'the round is spent');
    await sleep(70);
    assert(FakeWebSocket.instances.length > spent, 'after the backoff');
    transport.stop();
  } finally {
    (globalThis as { WebSocket: unknown }).WebSocket = originalWebSocket;
  }
});

test('relay client: a round of three URLs, and failovers across it', async () => {
  (globalThis as { WebSocket: unknown }).WebSocket = FakeWebSocket;
  try {
    const a = 'ws://relay-a.test/v1/stream';
    const b = 'ws://relay-b.test/v1/stream';
    const c = 'ws://relay-c.test/v1/stream';
    const { transport, counters, sink: s } = makePair([a, b, c]);
    const started = transport.start(s);
    const ready = (position: string, resumed = false) => {
      FakeWebSocket.last().open();
      FakeWebSocket.last().frame({
        t: 'ready',
        resumed,
        slot: 's',
        position,
      });
    };
    // Two standbys refuse in order, at once — the backoff belongs to a
    // whole round, not to a URL.
    assertEq(FakeWebSocket.last().url, a, 'first');
    FakeWebSocket.last().drop(1006, '');
    assertEq(FakeWebSocket.last().url, b, 'second, no wait');
    FakeWebSocket.last().drop(1006, '');
    assertEq(FakeWebSocket.last().url, c, 'third, no wait');
    assertEq(FakeWebSocket.instances.length, 3, 'one attempt per URL');
    ready('0/100');
    await started;
    assertEq(counters.relay!.url, c, 'the leader of the triple');
    assertEq(counters.relay!.failovers, 0, 'the first connect is not one');

    // Leadership moves to a: the socket drops and the walk resumes past c,
    // so a is tried at once and answers. One failover for the move.
    FakeWebSocket.last().drop(1012, 'failover');
    assertEq(FakeWebSocket.last().url, a, 'the round wraps past the end');
    ready('0/200', true);
    assertEq(counters.relay!.url, a, 'the new leader');
    assertEq(counters.relay!.failovers, 1, 'the move is counted once');

    // A whole round spends after N failures — the drop of the live socket
    // is the first of them, so a triple tries the other two and then waits
    // out the backoff rather than coming back to where it started.
    FakeWebSocket.last().drop(1012, 'failover');
    assertEq(FakeWebSocket.last().url, b, 'the next in the list');
    FakeWebSocket.last().drop(1006, '');
    const spent = FakeWebSocket.instances.length;
    assertEq(FakeWebSocket.last().url, c, 'and the third');
    FakeWebSocket.last().drop(1006, '');
    assertEq(FakeWebSocket.instances.length, spent, 'three failures, no more');
    await sleep(70);
    assert(FakeWebSocket.instances.length > spent, 'after the backoff');
    // …and the walk continues where it was, so the next round covers the
    // URL the backoff interrupted.
    assertEq(FakeWebSocket.last().url, a, 'continuing the walk');
    ready('0/300', true);
    assertEq(
      counters.relay!.failovers,
      1,
      'a reconnect to the same URL is no failover, whatever it walked past',
    );
    transport.stop();
  } finally {
    (globalThis as { WebSocket: unknown }).WebSocket = originalWebSocket;
  }
});

test('relay client: a whole round of refusals is one setup error', async () => {
  (globalThis as { WebSocket: unknown }).WebSocket = FakeWebSocket;
  try {
    const a = 'ws://relay-a.test/v1/stream';
    const b = 'ws://relay-b.test/v1/stream';
    const { transport, sink: s } = makePair([a, b]);
    const started = transport.start(s);
    FakeWebSocket.last().drop(1006, 'boom');
    FakeWebSocket.last().drop(1006, 'not leader');
    const error = await started.then(() => null, (e: Error) => e);
    assert(error !== null, 'rejected');
    const message = error!.message;
    assert(
      message.includes(a) && message.includes(b),
      `every URL and its reason: ${message}`,
    );
    assert(
      message.includes('does subscribe.relay.url list'),
      `names the --ha misconfiguration: ${message}`,
    );
    transport.stop();
  } finally {
    (globalThis as { WebSocket: unknown }).WebSocket = originalWebSocket;
  }
});

test('relay client: the URL list is validated like a single URL', () => {
  const cases: [string | string[], string][] = [
    [[], 'empty list'],
    [['ws://ok/v1/stream', 'nope'], 'is not a URL'],
    [['http://relay/v1/stream'], 'ws:// or wss://'],
  ];
  for (const [url, needle] of cases) {
    try {
      validateRelayOptions({ url }, undefined);
      throw new Error(`expected ${JSON.stringify(url)} to be refused`);
    } catch (error) {
      assert(
        (error as Error).message.includes(needle),
        `${JSON.stringify(url)}: ${(error as Error).message}`,
      );
    }
  }
  // …and a good pair passes.
  validateRelayOptions(
    { url: ['ws://a/v1/stream', 'wss://b/v1/stream'] },
    undefined,
  );
});

test('relay client: membership is negotiated per connection', async () => {
  (globalThis as { WebSocket: unknown }).WebSocket = FakeWebSocket;
  try {
    const { transport, sink: s, seen } = makeMatching();
    const started = transport.start(s);
    const first = FakeWebSocket.last();
    first.open();
    const hello = first.sent[0] as unknown as Record<string, unknown>;
    assertEq(hello.membership, true, 'the client asks for key sets');
    first.frame({
      t: 'ready',
      resumed: false,
      slot: 's',
      position: '0/100',
      matching: true,
      membership: true,
    });
    await started;
    assertEq(seen.membership, [true], 'and this relay takes them');

    // A reconnect that lands on a relay which does not (an older process,
    // or the other half of a pair mid-upgrade): the engine hears it and
    // encodes those tables as rows mode from here on.
    first.drop();
    await sleep(80); // the reconnect backoff
    const second = FakeWebSocket.last();
    second.open();
    second.frame({
      t: 'ready',
      resumed: true,
      slot: 's',
      position: '0/110',
      matching: true,
    });
    await sleep(1);
    assertEq(seen.membership, [true, false], 'the answer travels every time');
    transport.stop();
  } finally {
    (globalThis as { WebSocket: unknown }).WebSocket = originalWebSocket;
  }
});

test('relay client: an acknowledgement waits behind the frames before it', async () => {
  (globalThis as { WebSocket: unknown }).WebSocket = FakeWebSocket;
  try {
    const { transport, sink: s, seen } = makeMatching();
    // Hold the engine inside `consume` so a frame is demonstrably still
    // unapplied when the acknowledgement arrives behind it.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const consume = s.consume;
    s.consume = async (changes, info, marks) => {
      await gate;
      await consume(changes, info, marks);
    };
    const started = transport.start(s);
    const socket = FakeWebSocket.last();
    socket.open();
    socket.frame({
      t: 'ready',
      resumed: false,
      slot: 's',
      position: '0/100',
      matching: true,
      membership: true,
    });
    await started;
    const ack = transport.register(7, REG);
    assert(ack !== null, 'connected: an acknowledgement to wait for');
    let settled = false;
    void ack!.then(() => (settled = true));

    // One marks frame, then the acknowledgement of the registration that
    // replaces the key set that frame was matched against. Releasing the
    // window before the frame is applied would drop its exposure marks
    // (specs/relay-membership.md "The exposure window").
    const frame = tx('0/120', 3);
    socket.frame({
      t: 'marks',
      xid: frame.xid,
      lsn: frame.lsn,
      date: frame.date,
      marks: [{ s: 7, n: false, x: true }],
    });
    socket.frame({ t: 'registered', sub: 7, epoch: 1, position: '0/130' });
    await sleep(2);
    assert(!settled, 'the window stays open while the frame is unapplied');
    assertEq(seen.consumed.length, 0, 'because the engine still has it');
    release();
    await sleep(2);
    assert(settled, 'and closes once the engine is through it');
    assertEq(seen.consumed.length, 1, 'in that order');
    assertEq(
      seen.consumed[0].marks,
      [{ s: 7, n: false, x: true }],
      'the exposure mark reached the engine, which decides on it',
    );
    transport.stop();
  } finally {
    (globalThis as { WebSocket: unknown }).WebSocket = originalWebSocket;
  }
});

/** Whether a promise has settled, after the microtasks before it ran. */
async function settled(promise: Promise<void> | null): Promise<boolean> {
  let done = false;
  void promise!.then(() => (done = true));
  await sleep(1);
  return done;
}

test('relay client: what changed between the hello and its ready goes out with the ready (B435)', async () => {
  (globalThis as { WebSocket: unknown }).WebSocket = FakeWebSocket;
  try {
    const { transport, counters, sink: s } = makeMatching();
    const REG2: WireRegistration = {
      'public.posts': { mode: 'marks', columns: ['title'] },
    };
    // Held before the socket is up: the hello carries these.
    assertEq(transport.register(7, REG), null, 'rides the hello');
    assertEq(transport.register(8, REG), null, 'rides the hello');
    assertEq(transport.watch(['public.gone'], []), null, 'rides the hello');
    const started = transport.start(s);
    const socket = FakeWebSocket.last();
    socket.open();
    const hello = socket.sent[0] as unknown as Record<string, unknown>;
    assertEq(hello.regs, { '7': REG, '8': REG }, 'the hello as built');
    assertEq(hello.watch, ['public.gone'], 'and its table set');

    // The hello is out and `ready` is not back: neither carries these, and
    // nothing may be sent before `ready`. The relay used to never hear of
    // them, and `ready` said it held them — a subscription made here was
    // never marked, and a cached read was admitted and never evicted.
    const watched = transport.watch(['public.posts'], []);
    assert(watched !== null, 'a first read on an added table waits');
    assertEq(transport.watch([], ['public.gone']), null, 'a removal: nothing');
    const nine = transport.register(9, REG);
    assert(nine !== null, 'a new registration waits');
    const replaced = transport.register(7, REG2);
    const replacedAgain = transport.register(7, REG2);
    const dropped = transport.register(12, REG);
    transport.deregister(12);
    assert(await settled(dropped), 'deregistered: its waiter is released');
    transport.deregister(8);
    assertEq(socket.sent.length, 1, 'nothing goes out before ready');

    socket.frame({
      t: 'ready',
      resumed: false,
      slot: 's',
      position: '0/100',
      matching: true,
    });
    await started;
    assertEq(
      socket.sent.slice(1),
      [
        { t: 'watch', add: ['public.posts'], remove: ['public.gone'] },
        { t: 'deregister', sub: 8 },
        { t: 'register', sub: 7, epoch: 1, tables: REG2 },
        { t: 'register', sub: 9, epoch: 1, tables: REG },
      ] as unknown as ClientFrame[],
      'ready sends the difference: the table set, a drop, a swap, a new one',
    );
    assertEq(counters.relay!.registrations, 2, 'what the relay will hold');
    assert(!(await settled(watched)), 'the watch waits for its answer');
    assert(!(await settled(nine)), 'the registration waits for its answer');
    socket.frame({ t: 'watching' });
    assert(await settled(watched), 'watching releases the first read');
    socket.frame({ t: 'registered', sub: 9, epoch: 1, position: '0/110' });
    assert(await settled(nine), 'registered releases it');
    assert(!(await settled(replaced)), 'a swap waits for its own answer');
    socket.frame({ t: 'registered', sub: 7, epoch: 1, position: '0/110' });
    assert(await settled(replaced), 'both waiters on the swap are released');
    assert(
      await settled(replacedAgain),
      'both waiters on the swap are released',
    );
    transport.stop();
  } finally {
    (globalThis as { WebSocket: unknown }).WebSocket = originalWebSocket;
  }
});

test('relay client: late changes on a relay that declines, a net-zero watch, a lost hello (B435)', async () => {
  (globalThis as { WebSocket: unknown }).WebSocket = FakeWebSocket;
  const realWarn = console.warn;
  console.warn = () => {};
  try {
    // A table added and removed again before `ready`: nothing to send, and
    // the read that waited goes on. A relay that declines matching holds
    // no registration, so nobody waits for one.
    {
      const { transport, sink: s } = makeMatching();
      const started = transport.start(s);
      const socket = FakeWebSocket.last();
      socket.open();
      const watched = transport.watch(['public.tmp'], []);
      transport.watch([], ['public.tmp']);
      const registered = transport.register(5, REG);
      socket.frame({
        t: 'ready',
        resumed: false,
        slot: 's',
        position: '0/100',
        matching: false,
      });
      await started;
      assertEq(socket.sent.length, 1, 'nothing to catch up on');
      assert(await settled(watched), 'the net-zero watch is released');
      assert(await settled(registered), 'a declined registration too');
      transport.stop();
    }
    // The socket drops with the hello unanswered: a late watch is released
    // as sent ones are; a late registration rides the next hello and the
    // next `ready` acknowledges it, with any waiter carried from before.
    {
      const { transport, sink: s } = makeMatching();
      const started = transport.start(s);
      const first = FakeWebSocket.last();
      first.open();
      first.frame({
        t: 'ready',
        resumed: false,
        slot: 's',
        position: '0/100',
        matching: true,
      });
      await started;
      const carried = transport.register(6, REG);
      first.drop();
      await sleep(60); // the reconnect's backoff
      const second = FakeWebSocket.last();
      assert(second !== first, 'reconnecting');
      second.open();
      const watched = transport.watch(['public.posts'], []);
      const six = transport.register(6, REG);
      const four = transport.register(4, REG);
      second.drop();
      assert(await settled(watched), 'a late watch is released by the loss');
      assert(!(await settled(six)), 'a late registration is not');
      await sleep(120);
      const third = FakeWebSocket.last();
      assert(third !== second, 'reconnecting again');
      third.open();
      const hello = third.sent[0] as unknown as Record<string, unknown>;
      assertEq(
        Object.keys(hello.regs as object),
        ['4', '6'],
        'the hello has them',
      );
      third.frame({
        t: 'ready',
        resumed: false,
        slot: 's',
        position: '0/100',
        matching: true,
      });
      assert(await settled(six), 'ready acknowledges the late one');
      assert(await settled(four), 'and one that was only ever late');
      assert(await settled(carried), 'and the one carried from before');
      assertEq(third.sent.length, 1, 'with nothing left to catch up on');
      transport.stop();
    }
  } finally {
    console.warn = realWarn;
    (globalThis as { WebSocket: unknown }).WebSocket = originalWebSocket;
  }
});

// ---------------------- membership deltas (B43) ----------------------

/** A registration whose membership key set is the only thing that moves —
 * big enough that a delta is the cheaper of the two frames. */
function dynReg(keys: number[]): WireRegistration {
  return {
    'public.posts': {
      mode: 'marks',
      columns: ['author_id', 'id'],
      eq: [{ column: 'id', keys: ['n:1'] }],
      eqDyn: [{ column: 'author_id', keys: keys.map((key) => `n:${key}`) }],
      metas: [
        { column: 'author_id', pgType: 'int4', decode: 'number' },
        { column: 'id', pgType: 'int4', decode: 'number' },
      ],
    },
  };
}

const many = Array.from({ length: 200 }, (_, i) => i);

test('relay client: a membership swap goes out as the keys that moved', async () => {
  (globalThis as { WebSocket: unknown }).WebSocket = FakeWebSocket;
  try {
    const { transport, counters, sink: s } = makeMatching();
    const started = transport.start(s);
    const socket = FakeWebSocket.last();
    socket.open();
    const hello = socket.sent[0] as unknown as Record<string, unknown>;
    assertEq(hello.deltas, true, 'the hello asks for deltas');
    socket.frame({
      t: 'ready',
      resumed: false,
      slot: 'cosmo_relay_test',
      position: '0/100',
      matching: true,
      membership: true,
      deltas: true,
    });
    await started;

    // The first registration has no base to diff against, so it goes whole.
    const base = dynReg(many);
    transport.register(7, base);
    const first = socket.sent[1] as unknown as { t: string };
    assertEq(first.t, 'register', 'the first one is a whole registration');
    assertEq(counters.relay!.deltas, 0, 'and is not a delta');

    // Unacknowledged, there is still no base the relay is known to hold.
    transport.register(7, dynReg([...many, 900]));
    assertEq(
      (socket.sent[2] as unknown as { t: string }).t,
      'register',
      'a swap while one is in flight is a whole registration too',
    );
    socket.frame({ t: 'registered', sub: 7, epoch: 2, position: '0/110' });
    await sleep(1);

    // Acknowledged: now the relay is known to hold it, and one key moving
    // is one key on the wire.
    transport.register(7, dynReg([...many, 901]));
    const delta = socket.sent[3] as unknown as {
      t: string;
      sub: number;
      epoch: number;
      base: string;
      tables: Record<string, unknown>;
    };
    assertEq(delta.t, 'register-delta', 'the swap is a delta');
    assertEq([delta.sub, delta.epoch], [7, 3], 'with the next epoch');
    assertEq(
      delta.base,
      membershipHash(dynReg([...many, 900])),
      'naming the key sets it was diffed against',
    );
    assertEq(
      delta.tables,
      {
        'public.posts': [{
          column: 'author_id',
          add: ['n:901'],
          remove: ['n:900'],
        }],
      },
      'and carrying two keys instead of two hundred',
    );
    assertEq(counters.relay!.deltas, 1, 'counted');
    assert(
      counters.relay!.deltaBytes > 1000,
      `and the saving recorded (${counters.relay!.deltaBytes} bytes)`,
    );
    transport.stop();
  } finally {
    (globalThis as { WebSocket: unknown }).WebSocket = originalWebSocket;
  }
});

test('relay client: a delta that would not be smaller is not sent', async () => {
  (globalThis as { WebSocket: unknown }).WebSocket = FakeWebSocket;
  try {
    const { transport, counters, sink: s } = makeMatching();
    const started = transport.start(s);
    const socket = FakeWebSocket.last();
    socket.open();
    socket.frame({
      t: 'ready',
      resumed: false,
      slot: 'cosmo_relay_test',
      position: '0/100',
      matching: true,
      membership: true,
      deltas: true,
    });
    await started;
    transport.register(7, dynReg(many));
    socket.frame({ t: 'registered', sub: 7, epoch: 1, position: '0/110' });
    await sleep(1);
    // A swap that keeps nothing: the delta would name every key twice —
    // once removed, once added — to replace a set it could just send.
    const replaced = many.map((key) => key + 1000);
    transport.register(7, dynReg(replaced));
    assertEq(
      (socket.sent[2] as unknown as { t: string }).t,
      'register',
      'the whole registration is the shorter frame here',
    );
    assertEq(counters.relay!.deltas, 0, 'so nothing is counted as a delta');

    // Anything but the keys moving is a whole registration by construction.
    socket.frame({ t: 'registered', sub: 7, epoch: 2, position: '0/120' });
    await sleep(1);
    const widened = dynReg(replaced);
    widened['public.posts'].columns = ['author_id', 'id', 'title'];
    transport.register(7, widened);
    assertEq(
      (socket.sent[3] as unknown as { t: string }).t,
      'register',
      'a projection change is not a membership swap',
    );
    transport.stop();
  } finally {
    (globalThis as { WebSocket: unknown }).WebSocket = originalWebSocket;
  }
});

test('relay client: a relay that asks for a resend gets the whole registration', async () => {
  (globalThis as { WebSocket: unknown }).WebSocket = FakeWebSocket;
  try {
    const { transport, counters, sink: s } = makeMatching();
    const started = transport.start(s);
    const socket = FakeWebSocket.last();
    socket.open();
    socket.frame({
      t: 'ready',
      resumed: false,
      slot: 'cosmo_relay_test',
      position: '0/100',
      matching: true,
      membership: true,
      deltas: true,
    });
    await started;
    transport.register(7, dynReg(many));
    socket.frame({ t: 'registered', sub: 7, epoch: 1, position: '0/110' });
    await sleep(1);
    transport.register(7, dynReg([...many, 900]));
    assertEq(
      (socket.sent[2] as unknown as { t: string }).t,
      'register-delta',
      'a delta went out',
    );

    socket.frame({ t: 'resend', sub: 7, reason: 'base mismatch' });
    const resent = socket.sent[3] as unknown as {
      t: string;
      epoch: number;
      tables: WireRegistration;
    };
    assertEq(resent.t, 'register', 'answered in full');
    assertEq(resent.epoch, 3, 'at a new epoch');
    assertEq(
      resent.tables,
      dynReg([...many, 900]),
      'and it is the registration the client actually holds',
    );
    assertEq(counters.relay!.resends, 1, 'counted');

    // A resend for a subscription that has since been dropped says nothing.
    transport.deregister(7);
    const before = socket.sent.length;
    socket.frame({ t: 'resend', sub: 7, reason: 'no registration held' });
    assertEq(
      socket.sent.length,
      before,
      'a resend for a subscription that is gone sends nothing',
    );

    // After a reconnect the hello carries everything, so the next swap has
    // a base again without waiting for a `registered`.
    transport.register(3, dynReg(many));
    socket.frame({ t: 'registered', sub: 3, epoch: 1, position: '0/120' });
    await sleep(1);
    socket.drop();
    await sleep(60);
    const second = FakeWebSocket.last();
    second.open();
    second.frame({
      t: 'ready',
      resumed: true,
      slot: 'cosmo_relay_test',
      position: '0/130',
      matching: true,
      membership: true,
      deltas: true,
    });
    await sleep(1);
    transport.register(3, dynReg([...many, 901]));
    assertEq(
      (second.sent[1] as unknown as { t: string }).t,
      'register-delta',
      'the hello acknowledged by ready is a base like any other',
    );
    transport.stop();
  } finally {
    (globalThis as { WebSocket: unknown }).WebSocket = originalWebSocket;
  }
});

test('relay client: a relay that falls silent past its heartbeat is lost (B197)', async () => {
  (globalThis as { WebSocket: unknown }).WebSocket = FakeWebSocket;
  try {
    const { transport, sink: s, seen } = make();
    const started = transport.start(s);
    const first = FakeWebSocket.last();
    first.open();
    first.frame({
      t: 'ready',
      resumed: false,
      slot: 's',
      position: '0/1',
      // A 300 ms window: frames 30 ms apart stay inside it however loaded
      // the machine (at 20 — a 60 ms window — one stalled timer on a busy CI
      // runner read as silence).
      heartbeat: 100,
    });
    await started;
    // Frames inside the window keep it alive.
    for (let i = 0; i < 4; i++) {
      await sleep(30);
      first.frame({ t: 'position', lsn: `0/${i + 2}` });
    }
    assertEq(seen.lost, [], 'a relay that keeps writing is never lost');
    // Then nothing — no close either: the link stopped delivering. Polled,
    // not slept: the watchdog's own timer may run late.
    for (let i = 0; i < 150 && seen.lost.length === 0; i++) await sleep(20);
    assertEq(seen.lost.length, 1, `one outage (${seen.lost})`);
    assert(seen.lost[0].includes('silent'), seen.lost[0]);
    assertEq(first.closed?.code, 4000, 'the silent socket is abandoned');
    // The reconnect goes ahead without waiting for that close to complete,
    // and a late close of the old socket is not a second outage.
    await sleep(70);
    assertEq(FakeWebSocket.instances.length, 2, 'reconnected');
    first.drop();
    assertEq(seen.lost.length, 1, 'still one');
    // An older relay announces no heartbeat: no check.
    const second = FakeWebSocket.last();
    second.open();
    second.frame({ t: 'ready', resumed: true, slot: 's', position: '0/5' });
    await sleep(100);
    assertEq(seen.lost.length, 1, 'no heartbeat, no watchdog');
    transport.stop();
  } finally {
    (globalThis as { WebSocket: unknown }).WebSocket = originalWebSocket;
  }
});

test('relay client: a URL without a path dials the stream path (B204)', () => {
  assertEq(
    [
      'ws://relay:7433',
      'ws://relay:7433/',
      'wss://relay.example.com/?x=1',
      'ws://relay:7433/v1/stream',
      'wss://edge.example.com/cosmo/stream',
    ].map(streamUrl),
    [
      'ws://relay:7433/v1/stream',
      'ws://relay:7433/v1/stream',
      'wss://relay.example.com/v1/stream?x=1',
      'ws://relay:7433/v1/stream',
      'wss://edge.example.com/cosmo/stream',
    ],
    "a bare origin gets the path; any other path is a proxy's to map",
  );
});
