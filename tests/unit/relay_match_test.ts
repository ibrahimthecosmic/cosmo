// Relay-side matching (src/relay/match.ts + the marks half of
// src/relay/mod.ts, specs/relay-matching.md) over fake sockets and a fake
// stream: negotiation, the registration protocol and its acknowledgement,
// marks instead of rows, rows mode for the tables an app keeps, the
// deduplication that makes N instances of one query cost one match, the
// floor rules (truncate, the doubt marker, identity drift), and the
// abort-marker discipline.
import type { RelationInfo, TransactionChange } from 'postgres';
import { test } from '../runtime.ts';
import { assert, assertEq } from './util.ts';
import {
  Relay,
  type RelaySocket,
  type SocketHandlers,
} from '../../src/relay/mod.ts';
import {
  type MarksFrame,
  parseFrame,
  type ServerFrame,
} from '../../src/client/wire.ts';
import {
  membershipHash,
  type WireRegistration,
} from '../../src/client/registration.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The driver's own parsers for the two OIDs these fixtures use. */
const parsers = {
  23: (text: string) => Number(text),
  16: (text: string) => text === 't',
} as unknown as Record<number, (text: string) => unknown>;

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
  of<T extends ServerFrame['t']>(t: T): Extract<ServerFrame, { t: T }>[] {
    return this.sent.filter((f) => f.t === t) as Extract<
      ServerFrame,
      { t: T }
    >[];
  }
  marks(): MarksFrame[] {
    return this.of('marks');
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

function relation(
  table: string,
  full = false,
  columns = ['id', 'author_id', 'title'],
): RelationInfo {
  const cols = columns.map((name, index) => ({
    key: full || index === 0 ? 1 : 0,
    name,
    type: name === 'title' ? 25 : 23,
    atttypmod: -1,
  }));
  return {
    schema: 'public',
    table,
    columns: cols,
    keys: cols.filter((c) => c.key === 1),
  };
}

const posts = relation('posts');
const postsFull = relation('posts', true);
const comments = relation('comments');

function row(id: number, author: number, title = 't'): Record<string, string> {
  return { id: String(id), author_id: String(author), title };
}

function insert(
  rel: RelationInfo,
  id: number,
  author: number,
  xid = 1,
): TransactionChange {
  return {
    command: 'insert',
    row: row(id, author),
    old: null,
    relation: rel,
    xid,
  };
}

function update(
  rel: RelationInfo,
  before: Record<string, string>,
  after: Record<string, string>,
  xid = 1,
): TransactionChange {
  return { command: 'update', row: after, old: before, relation: rel, xid };
}

async function* iterate<T>(items: readonly T[]): AsyncIterable<T> {
  for (const item of items) yield item;
}

let nextXid = 500;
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

async function make(
  options: Record<string, unknown> = {},
): Promise<{ relay: Relay; logs: string[] }> {
  const logs: string[] = [];
  const relay = new Relay({
    slot: 'cosmo_relay_test',
    token: null,
    replayBytes: 1 << 20,
    socketBytes: 1 << 20,
    positionDelayMs: 20,
    lingerMs: 40,
    graceMs: 1,
    log: (line: string) => logs.push(line),
    parsers,
    ...options,
  });
  relay.start('0/100');
  relay.streamUp({ slot: 'cosmo_relay_test', resumed: false });
  await sleep(5);
  return { relay, logs };
}

/** `posts` registered with `author_id = <author>`, the shape a
 * `findMany({ where: { authorId } })` produces. */
function postsReg(author: number, pk = true): WireRegistration {
  return {
    'public.posts': {
      mode: 'marks',
      columns: ['author_id', 'id', 'title'],
      count: ['author_id'],
      place: ['author_id'],
      ...(pk ? { pk: ['id'] } : {}),
      eq: [{ column: 'author_id', keys: [`n:${author}`] }],
      metas: [
        { column: 'author_id', pgType: 'int4', decode: 'number' },
        { column: 'id', pgType: 'int4', decode: 'number' },
      ],
    },
  };
}

function hello(
  relay: Relay,
  regs?: Record<string, WireRegistration>,
  watch = ['public.posts', 'public.comments'],
): Peer {
  const peer = connect(relay);
  peer.send({
    t: 'hello',
    since: null,
    watch,
    matching: true,
    membership: true,
    overrides: [],
    ...(regs === undefined ? {} : { regs }),
  });
  return peer;
}

test('relay matching: negotiated in hello, and refused where it cannot be honored', async () => {
  const { relay } = await make();
  const yes = hello(relay);
  assertEq(yes.socket.of('ready')[0].matching, true, 'the relay agreed');

  // A client whose driver parses types its own way would canonicalize
  // values differently — the whole connection steps back to tx mode.
  const overridden = connect(relay);
  overridden.send({
    t: 'hello',
    since: null,
    watch: ['public.posts'],
    matching: true,
    overrides: [20],
  });
  assertEq(
    overridden.socket.of('ready')[0].matching,
    false,
    'custom parsers refuse matching',
  );

  // An older relay — or one with no parser table — says so too.
  const { relay: plain } = await make({ parsers: undefined });
  const asked = hello(plain);
  assertEq(
    asked.socket.of('ready')[0].matching,
    false,
    'a relay that cannot match says so',
  );
  // A client that never asked is never told.
  const quiet = connect(plain);
  quiet.send({ t: 'hello', since: null, watch: ['public.posts'] });
  assertEq(
    quiet.socket.of('ready')[0].matching,
    undefined,
    'tx-mode clients see no negotiation at all',
  );
});

test('relay matching: marks instead of rows, and the acknowledgement that gates the first read', async () => {
  const { relay } = await make();
  const peer = hello(relay);
  peer.send({ t: 'register', sub: 7, epoch: 1, tables: postsReg(5) });
  const ack = peer.socket.of('registered')[0];
  assertEq(ack.sub, 7, 'the acknowledgement names the subscription');
  assertEq(ack.epoch, 1, 'and its epoch');
  assert(ack.position.length > 0, 'and where it took effect');

  await commit(relay, '0/200', [insert(posts, 1, 5)]);
  const first = peer.socket.marks()[0];
  assertEq(first.marks, [{ s: 7, n: false }], 'the matching row marks it');
  assertEq(first.changes, undefined, 'and carries no rows at all');
  assertEq(first.relations, undefined, 'nor any relation metadata');

  // A row for another author is provably not this query's: the frame still
  // goes out (the app's resume point tracks the stream) but marks nobody.
  await commit(relay, '0/300', [insert(posts, 2, 99)]);
  const second = peer.socket.marks()[1];
  assertEq(second.marks, [], 'a non-matching row marks nothing');
  assertEq(second.lsn, '0/300', 'the position still moves');
});

test('relay matching: count neutrality and the keyed row travel with the mark', async () => {
  const { relay } = await make();
  const peer = hello(relay);
  peer.send({ t: 'register', sub: 1, epoch: 1, tables: postsReg(5) });

  // A complete old image whose changed column decides neither the row set
  // nor the page's order: count-neutral, and it names the row it touched.
  await commit(relay, '0/200', [
    update(postsFull, row(3, 5, 'before'), row(3, 5, 'after')),
  ]);
  assertEq(
    peer.socket.marks()[0].marks,
    [{ s: 1, n: true, k: ['n:3'] }],
    'neutral, with the keyed row',
  );

  // The same row moving to another author moves the count: not neutral, and
  // not keyed either.
  await commit(relay, '0/300', [
    update(postsFull, row(3, 5, 'x'), row(3, 6, 'x')),
  ]);
  assertEq(
    peer.socket.marks()[1].marks,
    [{ s: 1, n: false }],
    'a count-moving change is neither neutral nor keyed',
  );

  // Two changes in one transaction merge the way the app would merge them.
  await commit(relay, '0/400', [
    update(postsFull, row(4, 5, 'a'), row(4, 5, 'b')),
    insert(posts, 9, 5),
  ]);
  assertEq(
    peer.socket.marks()[2].marks,
    [{ s: 1, n: false }],
    'one doubtful change makes the whole transaction doubtful',
  );
});

test('relay matching: a relay that can match, with no matching connection, sends rows', async () => {
  const { relay } = await make();
  // Nobody connected yet: the transaction only moves the head.
  await commit(relay, '0/180', [insert(posts, 9, 5)]);
  // A tx-mode client on a relay with a parser table: the match is skipped
  // for the whole transaction, not run for nobody.
  const plain = connect(relay);
  plain.send({ t: 'hello', since: null, watch: ['public.posts'] });
  await commit(relay, '0/200', [insert(posts, 1, 5)]);
  assertEq(plain.socket.of('tx').length, 1, 'the transaction, as rows');
  assertEq(plain.socket.marks(), [], 'and no marks');
});

test('relay matching: rows mode hands the table back to the app', async () => {
  const { relay } = await make();
  const peer = hello(relay);
  peer.send({
    t: 'register',
    sub: 3,
    epoch: 1,
    tables: {
      ...postsReg(5),
      // An include table carrying membership conjuncts: the app matches it.
      'public.comments': { mode: 'rows', columns: 'all' },
    },
  });
  await commit(relay, '0/200', [
    insert(posts, 1, 5),
    insert(comments, 2, 5),
  ]);
  const frame = peer.socket.marks()[0];
  assertEq(frame.marks, [{ s: 3, n: false }], 'the matched table marks');
  assertEq(frame.changes?.length, 1, 'and the rows table travels as a row');
  assertEq(
    Object.values(frame.relations!)[0].table,
    'comments',
    'only the rows-mode table',
  );
});

test('relay matching: N apps running one query cost one registration', async () => {
  const { relay } = await make();
  const a = hello(relay);
  const b = hello(relay);
  a.send({ t: 'register', sub: 1, epoch: 1, tables: postsReg(5) });
  b.send({ t: 'register', sub: 4, epoch: 1, tables: postsReg(5) });
  const metrics = relay.metrics();
  assertEq(metrics.matching.registrations, 1, 'one trie entry');
  assertEq(metrics.matching.subscriptions, 2, 'two subscriptions behind it');
  assertEq(metrics.matching.connections, 2, 'both connections match');
  assertEq(metrics.matching.tables, 1, 'one table');

  await commit(relay, '0/200', [insert(posts, 1, 5)]);
  assertEq(a.socket.marks()[0].marks, [{ s: 1, n: false }], 'a is marked');
  assertEq(b.socket.marks()[0].marks, [{ s: 4, n: false }], 'so is b, by id');
  assertEq(relay.metrics().matching.matched, 1, 'one match for both');

  // A different question is a different registration.
  b.send({ t: 'register', sub: 5, epoch: 1, tables: postsReg(6) });
  assertEq(relay.metrics().matching.registrations, 2, 'two now');

  // One connection, two subscriptions on the table: dropping one keeps the
  // table reachable for the other.
  b.send({ t: 'deregister', sub: 5 });
  await commit(relay, '0/300', [insert(posts, 2, 5)]);
  assertEq(
    b.socket.marks()[1].marks,
    [{ s: 4, n: false }],
    'the surviving subscription still hears about its table',
  );
});

test('relay matching: deregister, epoch swaps and a stale epoch', async () => {
  const { relay } = await make();
  const peer = hello(relay);
  peer.send({ t: 'register', sub: 1, epoch: 1, tables: postsReg(5) });
  await commit(relay, '0/200', [insert(posts, 1, 5)]);
  assertEq(peer.socket.marks()[0].marks.length, 1, 'marked at author 5');

  // A patch()/navigation swap: the same subscription, a new question.
  peer.send({ t: 'register', sub: 1, epoch: 2, tables: postsReg(6) });
  await commit(relay, '0/300', [insert(posts, 2, 5)]);
  assertEq(peer.socket.marks()[1].marks, [], 'the old question is gone');
  await commit(relay, '0/400', [insert(posts, 3, 6)]);
  assertEq(peer.socket.marks()[2].marks.length, 1, 'the new one answers');

  // A register overtaken on the wire changes nothing.
  peer.send({ t: 'register', sub: 1, epoch: 2, tables: postsReg(5) });
  await commit(relay, '0/500', [insert(posts, 4, 5)]);
  assertEq(peer.socket.marks()[3].marks, [], 'a stale epoch is ignored');

  peer.send({ t: 'deregister', sub: 1 });
  assertEq(relay.metrics().matching.registrations, 0, 'the entry is gone');
  await commit(relay, '0/600', [insert(posts, 5, 6)]);
  assertEq(
    peer.socket.marks().length,
    4,
    'a connection registering nothing hears nothing',
  );
  // Deregistering something that is not there is a destroy racing a
  // reconnect, not an error.
  peer.send({ t: 'deregister', sub: 99 });
  assertEq(peer.socket.closed, null, 'still open');
});

test('relay matching: every doubt reaches the floor', async () => {
  const { relay, logs } = await make();
  const peer = hello(relay);
  peer.send({ t: 'register', sub: 1, epoch: 1, tables: postsReg(5) });

  // Truncate: every registration on the table, nothing proven.
  await commit(relay, '0/200', [{
    command: 'truncate',
    relations: [posts],
    cascade: false,
    restartIdentity: false,
    xid: 1,
  }]);
  assertEq(
    peer.socket.marks()[0].marks,
    [{ s: 1, n: false }],
    'truncate floors the table',
  );

  // Identity drift: the app's artifact said FULL, the stream disagrees.
  const drifted = hello(relay);
  drifted.send({
    t: 'register',
    sub: 2,
    epoch: 1,
    tables: {
      'public.posts': { ...postsReg(5)['public.posts'], full: true },
    },
  });
  await commit(relay, '0/300', [insert(posts, 1, 99)]);
  assertEq(
    drifted.socket.marks()[0].marks,
    [{ s: 2, n: false }],
    'a drifted table stops narrowing, however well the conjunct fits',
  );
  assert(
    logs.some((line) => line.includes('drifted')),
    'and says so once',
  );
  assert(relay.metrics().matching.floored > 0, 'floored changes are counted');
});

test('relay matching: an aborted subtransaction marks nothing', async () => {
  const { relay } = await make();
  const peer = hello(relay);
  peer.send({ t: 'register', sub: 1, epoch: 1, tables: postsReg(5) });
  await commit(relay, '0/200', [
    insert(posts, 1, 5, 10),
    { command: 'abort', xid: 10 } as TransactionChange,
    insert(posts, 2, 5, 11),
  ]);
  assertEq(
    peer.socket.marks()[0].marks,
    [{ s: 1, n: false }],
    'the surviving subtransaction marks; the rolled-back one does not',
  );
  await commit(relay, '0/300', [
    insert(posts, 3, 5, 12),
    { command: 'abort', xid: 12 } as TransactionChange,
  ]);
  assertEq(
    peer.socket.marks()[1].marks,
    [],
    'everything rolled back marks nobody',
  );
});

test('relay matching: the protocol errors a client can never send', async () => {
  const { relay } = await make();
  // register before hello
  const early = connect(relay);
  early.send({ t: 'register', sub: 1, epoch: 1, tables: postsReg(5) });
  assertEq(early.socket.closed?.code, 1008, 'register before hello');

  // register on a tx-mode connection
  const tx = connect(relay);
  tx.send({ t: 'hello', since: null, watch: ['public.posts'] });
  tx.send({ t: 'register', sub: 1, epoch: 1, tables: postsReg(5) });
  assertEq(tx.socket.closed?.code, 1008, 'register without matching');

  // a malformed registration
  const bad = hello(relay);
  bad.send({
    t: 'register',
    sub: 1,
    epoch: 1,
    tables: { 'public.posts': { mode: 'nonsense' } },
  });
  assertEq(bad.socket.closed?.code, 1008, 'a malformed table entry');

  const worse = hello(relay);
  worse.send({ t: 'register', sub: 'one', epoch: 1, tables: postsReg(5) });
  assertEq(worse.socket.closed?.code, 1008, 'a subscription id must be one');

  const noEpoch = hello(relay);
  noEpoch.send({ t: 'register', sub: 1, tables: postsReg(5) });
  assertEq(noEpoch.socket.closed?.code, 1008, 'and an epoch');

  const noTables = hello(relay);
  noTables.send({ t: 'register', sub: 1, epoch: 1, tables: null });
  assertEq(noTables.socket.closed?.code, 1008, 'and a table map');

  const fractional = hello(relay);
  fractional.send({ t: 'register', sub: 1.5, epoch: 1, tables: postsReg(5) });
  assertEq(
    fractional.socket.closed?.code,
    1008,
    'a subscription id is an integer',
  );

  // registrations in the hello are validated the same way
  const helloBad = connect(relay);
  helloBad.send({
    t: 'hello',
    since: null,
    watch: ['public.posts'],
    matching: true,
    regs: { '1': { 'public.posts': { mode: 'nope' } } },
  });
  assertEq(
    helloBad.socket.closed?.code,
    1008,
    'a malformed hello registration',
  );
});

test('relay matching: shutdown reaches a connection that never said hello', async () => {
  const { relay } = await make();
  const ready = hello(relay);
  const silent = connect(relay); // upgraded, no `hello` yet
  relay.close('0/900');
  assertEq(
    ready.socket.of('position').length,
    1,
    'a ready connection learns the final position',
  );
  assertEq(
    silent.socket.sent.length,
    0,
    'one that never introduced itself is closed without a frame',
  );
  assertEq(silent.socket.closed?.code, 1001, 'both are closed for shutdown');
  assertEq(ready.socket.closed?.code, 1001, 'shutdown close code');
});

test('relay matching: a reconnect carries its registrations in the hello', async () => {
  const { relay } = await make();
  const peer = hello(relay, { '7': postsReg(5) });
  assertEq(peer.socket.of('ready')[0].matching, true, 'matching');
  assertEq(
    relay.metrics().matching.subscriptions,
    1,
    'the hello registered it — no round trip needed',
  );
  await commit(relay, '0/200', [insert(posts, 1, 5)]);
  assertEq(
    peer.socket.marks()[0].marks,
    [{ s: 7, n: false }],
    'and it matches from the first transaction',
  );

  // Dropping the connection drops everything it held.
  peer.handlers.closed();
  assertEq(relay.metrics().matching.registrations, 0, 'registrations gone');
  assertEq(relay.metrics().matching.connections, 0, 'connection gone');
});

test('relay matching: rows mode carries truncates, aborts and the doubt marker', async () => {
  const { relay } = await make();
  const peer = hello(relay);
  peer.send({
    t: 'register',
    sub: 1,
    epoch: 1,
    tables: {
      ...postsReg(5),
      'public.comments': { mode: 'rows', columns: 'all' },
      'public.tags': { mode: 'rows', columns: 'all' },
    },
  });

  // A truncate of both a matched and a rows-mode table: the matched one is
  // in the marks, the rows-mode one travels as a change, and only that one.
  await commit(relay, '0/200', [{
    command: 'truncate',
    relations: [posts, comments],
    cascade: false,
    restartIdentity: false,
    xid: 1,
  }]);
  const truncated = peer.socket.marks()[0];
  assertEq(truncated.marks, [{ s: 1, n: false }], 'the matched table marks');
  const change = truncated.changes![0] as { c: string; r: string[] };
  assertEq(change.c, 't', 'the rows-mode table travels as a truncate');
  assertEq(change.r.length, 1, 'filtered to the tables it asked for');
  assertEq(
    Object.values(truncated.relations!)[0].table,
    'comments',
    'and names only that table',
  );

  // An abort marker rides along for the rows-mode half: the app's own
  // buffer needs it to discard that subtransaction's changes.
  await commit(relay, '0/300', [
    insert(comments, 1, 5, 20),
    { command: 'abort', xid: 20 } as TransactionChange,
    insert(comments, 2, 5, 21),
  ]);
  const aborted = peer.socket.marks()[1];
  assertEq(
    aborted.changes!.map((c: { c: string }) => c.c),
    ['i', 'a', 'i'],
    'the marker travels with the changes it discards',
  );

  // A table joining the decode union while a streamed transaction is open:
  // its earlier changes were skipped, so a marks-mode registration reaches
  // the floor and a rows-mode one gets the `m` marker to match itself.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => release = resolve);
  async function* streamed(): AsyncIterable<TransactionChange> {
    yield insert(posts, 9, 99); // not this query's row
    await gate;
  }
  const done = commit(relay, '0/400', streamed(), true);
  await sleep(5);
  // Both of its tables are new to the decode union, so both are doubtful
  // for this transaction: the marks-mode one reaches the floor, the
  // rows-mode one gets the marker.
  // `videos` is watched but never registered: doubt on it names no state.
  const late = hello(relay, undefined, [
    'public.tags',
    'public.labels',
    'public.videos',
  ]);
  late.send({
    t: 'register',
    sub: 2,
    epoch: 1,
    tables: {
      'public.tags': {
        mode: 'marks',
        columns: ['id'],
        eq: [{ column: 'id', keys: ['n:1'] }],
        metas: [{ column: 'id', pgType: 'int4', decode: 'number' }],
      },
      'public.labels': { mode: 'rows', columns: 'all' },
    },
  });
  release();
  await done;
  const doubtful = late.socket.marks()[0];
  assert(doubtful !== undefined, 'the doubtful transaction reaches it');
  assertEq(
    doubtful.marks,
    [{ s: 2, n: false }],
    'a marks-mode table it may have missed reaches the floor',
  );
  assertEq(
    doubtful.changes?.some((c: { c: string }) => c.c === 'm'),
    true,
    'and a rows-mode one gets the marker to mark itself',
  );
  relay.close();
});

test('relay matching: two subtransactions of one commit merge into one mark', async () => {
  const { relay } = await make();
  const peer = hello(relay);
  peer.send({ t: 'register', sub: 1, epoch: 1, tables: postsReg(5) });

  // Both keyed, different rows: the keys union.
  await commit(relay, '0/200', [
    update(postsFull, row(1, 5, 'a'), row(1, 5, 'b'), 30),
    update(postsFull, row(2, 5, 'a'), row(2, 5, 'b'), 31),
  ]);
  const merged = peer.socket.marks()[0].marks[0];
  assertEq(merged.s, 1, 'one mark for the subscription');
  assertEq(merged.n, true, 'both were count-neutral');
  assertEq([...merged.k!].sort(), ['n:1', 'n:2'], 'both rows named');

  // Two changes of the SAME subtransaction: merged as they arrive.
  await commit(relay, '0/250', [
    update(postsFull, row(7, 5, 'a'), row(7, 5, 'b'), 35),
    update(postsFull, row(8, 5, 'a'), row(8, 5, 'b'), 35),
  ]);
  const sameXid = peer.socket.marks()[1].marks[0];
  assertEq([...sameXid.k!].sort(), ['n:7', 'n:8'], 'both rows, one mark');

  // One keyed, one not: the mark names no row at all.
  await commit(relay, '0/300', [
    update(postsFull, row(3, 5, 'a'), row(3, 5, 'b'), 40),
    insert(posts, 4, 5, 41),
  ]);
  const mixed = peer.socket.marks()[2].marks[0];
  assertEq(mixed.k, undefined, 'an unkeyed change drops the keys');
  assertEq(mixed.n, false, 'and the neutrality');
  relay.close();
});

test('relay matching: one connection watching two rows-mode tables gets each change once', async () => {
  const { relay } = await make();
  const peer = hello(relay);
  peer.send({
    t: 'register',
    sub: 1,
    epoch: 1,
    tables: {
      'public.comments': { mode: 'rows', columns: 'all' },
      'public.posts': { mode: 'rows', columns: 'all' },
    },
  });
  await commit(relay, '0/200', [{
    command: 'truncate',
    // `videos` is registered by nobody: it names no state and is skipped.
    relations: [posts, comments, relation('videos')],
    cascade: false,
    restartIdentity: false,
    xid: 1,
  }]);
  const frame = peer.socket.marks()[0];
  assertEq(frame.marks, [], 'nothing is matched for it');
  assertEq(frame.changes!.length, 1, 'one truncate, not one per table');
  assertEq(
    (frame.changes![0] as { r: string[] }).r.length,
    2,
    'naming both of its tables, and not the unregistered one',
  );

  // Row changes on both tables reach it once each, not once per table.
  await commit(relay, '0/300', [insert(posts, 1, 5), insert(comments, 2, 5)]);
  const rows = peer.socket.marks()[1];
  assertEq(rows.changes!.length, 2, 'each change once');
  relay.close();
});

// ---------------- membership (specs/relay-membership.md) ----------------

const commentsFull = relation('comments', true);

/** `comments` as a list-with-include registers it after its first refresh:
 * the query's own static conjunct, plus the parent keys of the result. */
function commentsReg(ids: number[], authors: number[]): WireRegistration {
  return {
    'public.comments': {
      mode: 'marks',
      columns: ['author_id', 'id', 'title'],
      count: ['author_id'],
      place: ['author_id'],
      pk: ['id'],
      eq: [{ column: 'id', keys: ids.map((id) => `n:${id}`) }],
      eqDyn: [{ column: 'author_id', keys: authors.map((a) => `n:${a}`) }],
      metas: [
        { column: 'author_id', pgType: 'int4', decode: 'number' },
        { column: 'id', pgType: 'int4', decode: 'number' },
      ],
    },
  };
}

test('relay matching: membership keys narrow, and the floor rides an exposure mark', async () => {
  const { relay } = await make();
  const peer = hello(relay, { 7: commentsReg([1, 2, 3], [5]) });
  assertEq(
    peer.socket.of('ready')[0].membership,
    true,
    'the relay takes key sets',
  );
  const registry = relay.metrics().matching;
  assertEq(
    [registry.registrations, registry.membership, registry.subscriptions],
    [2, 1, 1],
    'one subscription, two registrations: the keys and their floor',
  );

  // Inside the key set: an ordinary mark, and no exposure mark beside it —
  // the two verdicts are the same, so the second would say nothing.
  await commit(relay, '0/200', [insert(comments, 1, 5)]);
  assertEq(
    peer.socket.marks()[0].marks,
    [{ s: 7, n: false }],
    'a parent it holds',
  );

  // Outside it, but inside the query's own static conjunct: the mark the
  // app applies only while its key set is in flight.
  await commit(relay, '0/210', [insert(comments, 2, 9)]);
  assertEq(
    peer.socket.marks()[1].marks,
    [{ s: 7, n: false, x: true }],
    'an exposure mark, and nothing else',
  );

  // Outside both: the static conjunct rejects it, so not even that.
  await commit(relay, '0/220', [insert(comments, 9, 9)]);
  assertEq(
    peer.socket.marks()[2].marks,
    [],
    'an empty frame — the app still learns the stream moved',
  );
  assertEq(
    relay.metrics().matching.exposures,
    1,
    'one exposure mark produced',
  );
  // Rows never crossed: a membership table is matched like any other.
  assert(
    peer.socket.marks().every((frame) => frame.changes === undefined),
    'no row images for a table the relay now matches',
  );
});

test('relay matching: an exposure mark carries only what the ordinary one does not', async () => {
  const { relay } = await make();
  const peer = hello(relay, { 7: commentsReg([1, 2], [5]) });
  const marks = () => peer.socket.marks();

  // One transaction, two changes: one the keys accept and one they reject.
  // The accepted one is answered by the ordinary mark and does not appear
  // again in the exposure mark — which is only ever the rest.
  await commit(relay, '0/300', [
    insert(comments, 1, 5),
    insert(comments, 2, 9),
  ]);
  assertEq(marks()[0].marks, [
    { s: 7, n: false },
    { s: 7, n: false, x: true },
  ], 'the verdict, and what the floor adds to it');

  // The two halves say different things: a placement-neutral update inside
  // the key set names a row and leaves the count alone, while the insert
  // outside it does neither.
  await commit(relay, '0/310', [
    update(
      commentsFull,
      { id: '1', author_id: '5', title: 'a' },
      { id: '1', author_id: '5', title: 'b' },
    ),
    insert(commentsFull, 2, 9),
  ]);
  assertEq(marks()[1].marks, [
    { s: 7, n: true, k: ['n:1'] },
    { s: 7, n: false, x: true },
  ], 'the ordinary verdict, and the floor it would fall back to');

  // A keyed update alone: the ordinary mark answered the only change there
  // was, so the floor has nothing left to say.
  await commit(relay, '0/320', [
    update(
      commentsFull,
      { id: '1', author_id: '5', title: 'b' },
      { id: '1', author_id: '5', title: 'c' },
    ),
  ]);
  assertEq(
    marks()[2].marks,
    [{ s: 7, n: true, k: ['n:1'] }],
    'no exposure mark at all',
  );

  // Two placement-neutral updates, one inside the key set and one outside:
  // each mark names its own row, and the app merges them while exposed.
  await commit(relay, '0/330', [
    update(
      commentsFull,
      { id: '1', author_id: '5', title: 'c' },
      { id: '1', author_id: '5', title: 'd' },
    ),
    update(
      commentsFull,
      { id: '2', author_id: '9', title: 'a' },
      { id: '2', author_id: '9', title: 'b' },
    ),
  ]);
  assertEq(marks()[3].marks, [
    { s: 7, n: true, k: ['n:1'] },
    { s: 7, n: true, k: ['n:2'], x: true },
  ], 'the row it holds, and the row it would have to re-read at the floor');

  // Doubt floors the subscription through its ordinary registration; the
  // exposure entry adds nothing, so a truncate is one mark.
  await commit(relay, '0/340', [{
    command: 'truncate',
    relations: [comments],
    cascade: false,
    restartIdentity: false,
    xid: 1,
  }]);
  assertEq(marks()[4].marks, [{ s: 7, n: false }], 'a truncate is one mark');
});

test('relay matching: a floor dedups with another app that has no membership', async () => {
  const { relay } = await make();
  // App A holds parent keys on `comments`; app B runs the same query
  // without them (its own hop is at the floor). B's registration is
  // byte-identical to A's floor, so the relay holds three, not four.
  const floorOnly: WireRegistration = {
    'public.comments': {
      mode: 'marks',
      columns: ['author_id', 'id', 'title'],
      count: ['author_id'],
      place: ['author_id'],
      pk: ['id'],
      eq: [{ column: 'id', keys: ['n:1', 'n:2'] }],
      // Only `id` is named by a conjunct or the key here, so only `id` has
      // a meta — which is exactly what dropping the membership keys from
      // A's entry leaves behind.
      metas: [{ column: 'id', pgType: 'int4', decode: 'number' }],
    },
  };
  const a = hello(relay, { 7: commentsReg([1, 2], [5]) });
  const b = hello(relay, { 7: floorOnly });
  const registry = relay.metrics().matching;
  assertEq(
    [registry.registrations, registry.membership, registry.subscriptions],
    [2, 1, 2],
    'two entries serve both apps: the keys, and the floor they share',
  );

  // A change outside the key set: an exposure mark for A, an ordinary mark
  // for B — one match, two answers.
  await commit(relay, '0/400', [insert(comments, 2, 9)]);
  assertEq(a.socket.marks()[0].marks, [{ s: 7, n: false, x: true }], 'A');
  assertEq(b.socket.marks()[0].marks, [{ s: 7, n: false }], 'B');

  // B leaves: A's floor entry survives, because A still needs it.
  b.handlers.closed();
  await commit(relay, '0/410', [insert(comments, 1, 9)]);
  assertEq(
    a.socket.marks()[1].marks,
    [{ s: 7, n: false, x: true }],
    'still exposed on the floor B was sharing',
  );
  a.send({ t: 'deregister', sub: 7 });
  assertEq(
    [
      relay.metrics().matching.registrations,
      relay.metrics().matching.membership,
    ],
    [0, 0],
    'and both entries go with the subscription',
  );
});

// ---------------------- membership deltas (B43) ----------------------

/** A `hello` that also asks for `register-delta` frames. */
function helloDeltas(
  relay: Relay,
  regs?: Record<string, WireRegistration>,
): Peer {
  const peer = connect(relay);
  peer.send({
    t: 'hello',
    since: null,
    watch: ['public.posts', 'public.comments'],
    matching: true,
    membership: true,
    deltas: true,
    overrides: [],
    ...(regs === undefined ? {} : { regs }),
  });
  return peer;
}

test('relay deltas: a swap arrives as the keys that moved, and matches by them', async () => {
  const { relay } = await make();
  const peer = helloDeltas(relay, { 7: commentsReg([1, 2, 3], [5]) });
  assertEq(peer.socket.of('ready')[0].deltas, true, 'the relay takes deltas');

  // Author 5 is in the key set, author 9 is not.
  await commit(relay, '0/200', [insert(comments, 1, 9)]);
  assertEq(
    peer.socket.marks()[0].marks,
    [{ s: 7, n: false, x: true }],
    'an exposure mark: outside the key set it holds',
  );

  // The swap: 5 out, 9 in — said as two keys rather than the whole set.
  peer.send({
    t: 'register-delta',
    sub: 7,
    epoch: 2,
    base: membershipHash(commentsReg([1, 2, 3], [5])),
    tables: {
      'public.comments': [{
        column: 'author_id',
        add: ['n:9'],
        remove: ['n:5'],
      }],
    },
  });
  assertEq(
    peer.socket.of('registered')[0],
    { t: 'registered', sub: 7, epoch: 2, position: '0/200' },
    'acknowledged like any other registration',
  );
  assertEq(relay.metrics().matching.deltas, 1, 'counted as a delta');

  await commit(relay, '0/210', [insert(comments, 2, 9)]);
  assertEq(
    peer.socket.marks()[1].marks,
    [{ s: 7, n: false }],
    'an ordinary mark: the relay matches by the swapped-in key',
  );
  await commit(relay, '0/220', [insert(comments, 3, 5)]);
  assertEq(
    peer.socket.marks()[2].marks,
    [{ s: 7, n: false, x: true }],
    'and the swapped-out key is outside it now',
  );
});

test('relay deltas: anything it cannot apply asks for the registration in full', async () => {
  const { relay } = await make();
  const peer = helloDeltas(relay, { 7: commentsReg([1], [5]) });
  const held = membershipHash(commentsReg([1], [5]));
  const ask = (
    sub: number,
    epoch: number,
    base: string,
    tables: unknown,
  ): void => {
    peer.send({ t: 'register-delta', sub, epoch, base, tables });
  };

  ask(9, 2, held, {}); // a subscription the relay holds nothing for
  ask(7, 2, 'deadbeef', {}); // the wrong base
  ask(7, 2, held, { 'public.tags': [] }); // a table it does not hold
  const resends = peer.socket.of('resend');
  assertEq(
    resends.map((frame: { sub: number; reason: string }) => [
      frame.sub,
      frame.reason,
    ]),
    [
      [9, 'no registration held'],
      [7, 'base mismatch'],
      [7, 'delta does not fit'],
    ],
    'each says which of the three it was',
  );
  assertEq(relay.metrics().matching.resends, 3, 'and each is counted');
  assertEq(
    peer.socket.of('registered').length,
    0,
    'nothing was acknowledged, so the app stays in its exposure window',
  );

  // A stale epoch is ignored exactly as a stale `register` is — the newer
  // one already landed, and a resend would undo it.
  ask(7, 1, held, {});
  assertEq(relay.metrics().matching.resends, 3, 'a stale delta asks nothing');
  assertEq(peer.socket.of('registered').length, 0, 'and acknowledges nothing');

  // The registration still works: the resend path never broke what is held.
  await commit(relay, '0/200', [insert(comments, 1, 5)]);
  assertEq(peer.socket.marks()[0].marks, [{ s: 7, n: false }], 'still matched');
});

test('relay deltas: a connection that did not ask for them cannot send one', async () => {
  const { relay } = await make();
  // `hello` without `deltas`: the relay never agreed, so the frame is a
  // client bug rather than a negotiation the app forgot.
  const peer = hello(relay, { 7: commentsReg([1], [5]) });
  assertEq(
    peer.socket.of('ready')[0].deltas,
    undefined,
    'and it was told so in ready',
  );
  peer.send({ t: 'register-delta', sub: 7, epoch: 2, base: 'x', tables: {} });
  await sleep(5);
  assert(peer.socket.closed !== null, 'the connection is dropped');
});

test('relay deltas: a malformed delta frame is a protocol error', async () => {
  for (
    const frame of [
      { t: 'register-delta', sub: 'seven', epoch: 2, base: 'x', tables: {} },
      { t: 'register-delta', sub: 7, epoch: 'two', base: 'x', tables: {} },
      { t: 'register-delta', sub: 7, epoch: 2, base: 7, tables: {} },
    ]
  ) {
    const { relay } = await make();
    const peer = helloDeltas(relay, { 7: commentsReg([1], [5]) });
    peer.send(frame);
    await sleep(5);
    assert(peer.socket.closed !== null, `dropped: ${JSON.stringify(frame)}`);
    relay.close();
  }
});

test('relay deltas: the entry a delta applies to is the deduplicated one', async () => {
  const { relay } = await make();
  // Two apps, one query: they share a trie entry, and the second one's
  // delta must apply to the shared entry rather than to nothing.
  const first = helloDeltas(relay, { 7: commentsReg([1, 2], [5]) });
  const second = helloDeltas(relay, { 3: commentsReg([1, 2], [5]) });
  assertEq(
    relay.metrics().matching.registrations,
    2,
    'one registration and its floor, for both apps',
  );
  second.send({
    t: 'register-delta',
    sub: 3,
    epoch: 2,
    base: membershipHash(commentsReg([1, 2], [5])),
    tables: {
      'public.comments': [{ column: 'author_id', add: ['n:9'] }],
    },
  });
  assertEq(second.socket.of('registered').length, 1, 'the second app swapped');

  await commit(relay, '0/200', [insert(comments, 1, 9)]);
  assertEq(
    second.socket.marks()[0].marks,
    [{ s: 3, n: false }],
    'the app that swapped holds the new parent',
  );
  assertEq(
    first.socket.marks()[0].marks,
    [{ s: 7, n: false, x: true }],
    'and the app that did not is unaffected',
  );
});
