// Relay transport unit suite (src/client/relay.ts, specs/relay.md "The
// client in relay mode") over a fake global WebSocket and a recording sink:
// the hello/ready handshake, transaction frames handed to the engine in
// order with the end LSN, watch acknowledgements, position and reset
// frames, protocol errors closing the socket, the reconnect with `since`
// and the whole table set, the first-connect failure, and stop().
import type { Sql, TransactionChange, TransactionInfo } from 'postgres';
import { test } from '../runtime.ts';
import { assert, assertEq } from './util.ts';
import { RelayTransport } from '../../src/client/relay.ts';
import type { TransportSink } from '../../src/client/transport.ts';
import { newCounters } from '../../src/client/metrics.ts';
import {
  type ClientFrame,
  encodeTx,
  SUBPROTOCOL,
  tokenProtocol,
} from '../../src/client/wire.ts';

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
  consumed: { changes: TransactionChange[]; info: TransactionInfo }[];
  subscribed: boolean[];
  lost: string[];
  resets: number;
}

function sink(): { sink: TransportSink; seen: Recorded } {
  const seen: Recorded = { consumed: [], subscribed: [], lost: [], resets: 0 };
  return {
    seen,
    sink: {
      async consume(changes, info) {
        const list: TransactionChange[] = [];
        for await (const change of changes) list.push(change);
        info.ack(); // the fork's per-transaction ack: a no-op here
        seen.consumed.push({ changes: list, info });
      },
      subscribed: (info) => seen.subscribed.push(info.resumed),
      lost: (error) => seen.lost.push(error.message),
      reset: () => seen.resets++,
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
  );
  transport.check();
  return { transport, counters, ...sink() };
}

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
      framesIn: 0,
      positionLsn: null,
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
    ws.frame({ t: 'ready', resumed: false, slot: 's', position: '0/100' });
    await started;
    assertEq(seen.subscribed, [false], 'subscribed');
    assertEq(counters.relay!.positionLsn, '0/100', 'position from ready');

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
