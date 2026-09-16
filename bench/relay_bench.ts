// The relay's per-transaction cost (src/relay/mod.ts, src/relay/match.ts)
// over fake sockets and a fake stream — the same harness the relay's unit
// suites use, so no Postgres and no network is involved and what is
// measured is decode-side work and frame building.
//
// Claims measured:
//   - `specs/relay.md` — one durable slot per database, the stream decoded
//     once and fanned out. The "fanout" group is what one transaction costs
//     as apps are added.
//   - `specs/relay-matching.md` — "N instances of one query cost one match",
//     and marks instead of rows. The "mode" group is `tx` against `marks` at
//     the same app count; the "dedup" group is N apps asking one question
//     against N apps asking N.
import type { RelationInfo, TransactionChange } from 'postgres';
import {
  Relay,
  type RelaySocket,
  type SocketHandlers,
} from '../src/relay/mod.ts';
import type { WireRegistration } from '../src/client/registration.ts';

/** The driver's parsers for the OIDs these fixtures use — the relay refuses
 * to match without a parser table (parity with the app's canonicalization). */
const parsers = {
  23: (text: string) => Number(text),
  25: (text: string) => text,
} as unknown as Record<number, (text: string) => unknown>;

/** Counts frames and bytes; never parses them — parsing would measure the
 * harness rather than the relay. */
class CountingSocket implements RelaySocket {
  frames = 0;
  bytes = 0;
  bufferedAmount = 0;
  send(text: string): void {
    this.frames++;
    this.bytes += text.length;
  }
  close(): void {}
}

interface Peer {
  socket: CountingSocket;
  handlers: SocketHandlers;
  send(frame: unknown): void;
}

function connect(relay: Relay): Peer {
  const socket = new CountingSocket();
  const handlers = relay.connect(socket);
  return {
    socket,
    handlers,
    send: (frame) => handlers.message(JSON.stringify(frame)),
  };
}

function relation(table: string): RelationInfo {
  const columns = [
    { key: 1, name: 'id', type: 23, atttypmod: -1 },
    { key: 0, name: 'author_id', type: 23, atttypmod: -1 },
    { key: 0, name: 'title', type: 25, atttypmod: -1 },
  ];
  return { schema: 'public', table, columns, keys: [columns[0]] };
}

const POSTS = relation('posts');

function insert(id: number, author: number): TransactionChange {
  return {
    command: 'insert',
    row: { id: String(id), author_id: String(author), title: `post ${id}` },
    old: null,
    relation: POSTS,
    xid: 1,
  };
}

async function* iterate<T>(items: readonly T[]): AsyncIterable<T> {
  for (const item of items) yield item;
}

/** Monotonic commit LSNs — the replay buffer keys on the commit end LSN, so
 * a bench that reused one would measure a degenerate buffer. */
let lsn = 0x1000;
function nextLsn(): string {
  lsn += 0x100;
  return `0/${lsn.toString(16).toUpperCase()}`;
}

let nextXid = 1000;
function commit(relay: Relay, changes: TransactionChange[]): Promise<void> {
  const end = nextLsn();
  return relay.consume(iterate(changes), {
    xid: nextXid++,
    streaming: false,
    lsn: end,
    end,
    date: new Date(1757203200000),
    ack: () => {},
  });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function make(): Promise<Relay> {
  const relay = new Relay({
    slot: 'cosmo_bench',
    token: null,
    replayBytes: 1 << 22,
    socketBytes: 1 << 22,
    positionDelayMs: 50_000, // never fires inside a bench
    lingerMs: 50_000,
    graceMs: 1,
    log: () => {},
    parsers,
  });
  relay.start('0/100');
  relay.streamUp({ slot: 'cosmo_bench', resumed: false });
  await sleep(5);
  return relay;
}

/** `findMany({ where: { authorId: author } })` over posts, as the relay
 * receives it. */
function postsReg(author: number): WireRegistration {
  return {
    'public.posts': {
      mode: 'marks',
      columns: ['author_id', 'id', 'title'],
      count: ['author_id'],
      place: ['author_id'],
      pk: ['id'],
      eq: [{ column: 'author_id', keys: [`n:${author}`] }],
      metas: [
        { column: 'author_id', pgType: 'int4', decode: 'number' },
        { column: 'id', pgType: 'int4', decode: 'number' },
      ],
    },
  };
}

// ---------------------- fan-out, by app count ----------------------
//
// One transaction of 10 inserts, decoded once and delivered to every
// connected app. `tx` mode: the rows themselves.

const TX_APPS = [1, 10, 100];
const TX = Array.from({ length: 10 }, (_, i) => insert(i, i % 5));

for (const apps of TX_APPS) {
  const relay = await make();
  for (let a = 0; a < apps; a++) {
    connect(relay).send({ t: 'hello', since: null, watch: ['public.posts'] });
  }
  Deno.bench({
    name: `${apps} app(s)`,
    group: 'fanout (tx mode)',
    baseline: apps === 1,
  }, async () => {
    await commit(relay, TX);
  });
}

// ---------------------- tx mode against marks mode ----------------------
//
// The same transaction at the same app count, once as rows and once as marks
// the relay matched itself. This is the relay's own CPU and nothing else:
// the marks arm registers 50 distinct questions against a transaction that
// touches five authors, so most apps are sent no frame at all — filtering is
// the feature, and it means the relay comes out more expensive here while
// sending *fewer* frames, not because it fans out more. The byte side, with
// every app matching (the conservative case for marks mode), is the "Frames
// per transaction" table in `sizes.ts`.

const MODE_APPS = 50;

const txRelay = await make();
for (let a = 0; a < MODE_APPS; a++) {
  connect(txRelay).send({ t: 'hello', since: null, watch: ['public.posts'] });
}

const marksRelay = await make();
for (let a = 0; a < MODE_APPS; a++) {
  const peer = connect(marksRelay);
  peer.send({
    t: 'hello',
    since: null,
    watch: ['public.posts'],
    matching: true,
    membership: true,
    overrides: [],
  });
  // Each app asks a different question, so nothing dedups here.
  peer.send({ t: 'register', sub: a, epoch: 1, tables: postsReg(a) });
}

Deno.bench({
  name: `tx (rows), ${MODE_APPS} apps`,
  group: 'mode',
  baseline: true,
}, async () => {
  await commit(txRelay, TX);
});

Deno.bench({ name: `marks, ${MODE_APPS} apps`, group: 'mode' }, async () => {
  await commit(marksRelay, TX);
});

// ---------------------- registration dedup ----------------------
//
// Registrations are content-hashed, so N app instances behind a load
// balancer asking the identical question share one trie entry: "N instances
// of one query cost one match" (`relay-matching.md`). The testable form of
// that is the scaling curve — the shared question's cost should be flat in
// the number of instances, while N distinct questions grow.
//
// Both curves match the same transaction: every registration below
// constrains `author_id` to a value the transaction touches, so no arm wins
// by matching nothing.

// The two arms must match the *same* changes, or the cheaper one is only
// cheaper because it matched less. So the distinct arm varies the one thing
// that changes a registration's content hash without changing what it
// matches: a column the query projects but never filters on — two app
// instances with different `select` clauses over one `where`.

async function registered(
  apps: number,
  vary: boolean,
): Promise<Relay> {
  const relay = await make();
  for (let a = 0; a < apps; a++) {
    const peer = connect(relay);
    peer.send({
      t: 'hello',
      since: null,
      watch: ['public.posts'],
      matching: true,
      membership: true,
      overrides: [],
    });
    const tables = postsReg(3);
    if (vary) {
      const entry = tables['public.posts'];
      entry.columns = [...(entry.columns as string[]), `projected_${a}`];
    }
    peer.send({ t: 'register', sub: a, epoch: 1, tables });
  }
  return relay;
}

// Every registration filters `author_id = 3`, and this transaction touches
// author 3 — both arms do the same matching, and differ only in how many
// trie entries that matching has to visit.
const DEDUP_TX = Array.from({ length: 10 }, (_, i) => insert(i, 3));

for (const apps of [10, 100]) {
  const shared = await registered(apps, false);
  const distinct = await registered(apps, true);

  Deno.bench({
    name: `${apps} instances, one registration`,
    group: `dedup ${apps}`,
    baseline: true,
  }, async () => {
    await commit(shared, DEDUP_TX);
  });

  Deno.bench({
    name: `${apps} instances, ${apps} registrations`,
    group: `dedup ${apps}`,
  }, async () => {
    await commit(distinct, DEDUP_TX);
  });
}
