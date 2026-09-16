// The size report: what cosmo's wire frames and its in-memory caches
// actually cost, in bytes. `deno bench` measures time; these are the
// numbers the open "measure first" items turn on, so they get their own
// reporter and print as markdown ready to paste into a spec.
//
// Items answered:
//   - **Registration compression** (`relay-matching.md`, `relay-membership.md`
//     — "a shared dictionary for repeated column names… Measure first",
//     "a key set is where the bytes now are"): the "Registrations" section
//     sizes a registration with and without a membership key set, splits it
//     by field, and measures three candidate encodings against it.
//   - **Relay-side coalescing** (`relay-matching.md` — "one mark frame per
//     app per throttle window instead of per transaction… the saving is
//     frames, not matching"): the "Frames" section counts frames and bytes
//     per transaction per app, in both modes.
//   - **Byte-accounted cache bounds** (`read-cache.md` — "`maxEntries` is a
//     count; a row-size estimate would bound memory better and needs
//     measurement first"): the "Read-cache entries" section.
//
// Run it with `deno task bench:sizes`.
import type { RelationInfo, TransactionChange } from 'postgres';
import { rng, saving, SCHEMA, section, wireBytes } from './util.ts';
import { buildTableInfos, type TableReg } from '../src/client/matcher.ts';
import {
  encodeTableReg,
  type WireColumnMeta,
  type WireRegistration,
  type WireTableReg,
} from '../src/client/registration.ts';
import type { EqPredicate } from '../src/client/footprint.ts';
import {
  Relay,
  type RelaySocket,
  type SocketHandlers,
} from '../src/relay/mod.ts';

type Rec = Record<string, unknown>;

const INFOS = buildTableInfos(SCHEMA);
const POSTS_INFO = INFOS.get('public.posts')!;

console.log('# cosmo size report');
console.log(
  `\nGenerated ${
    new Date().toISOString().slice(0, 10)
  } on ${Deno.build.target}, Deno ${Deno.version.deno}. Regenerate with \`deno task bench:sizes\`.`,
);
console.log(
  '\nEvery byte count is the UTF-8 length of the JSON a frame carries — what' +
    '\nthe socket sends, before any transport compression.',
);

// ---------------------- registrations ----------------------

/** `findMany({ where: { authorId } })` over posts. */
function postsReg(): TableReg {
  return {
    columns: new Set(['id', 'author_id', 'title', 'views', 'published']),
    count: new Set(['author_id', 'published', 'deleted_at']),
    place: new Set(['author_id', 'published', 'deleted_at', 'views']),
    eq: [{ column: 'author_id', keys: new Set(['n:7']) }],
    rootPk: ['id'],
  };
}

/** A membership conjunct holding `size` parent keys — the registration a
 * relation include ships once its parent set is known. */
function keySet(size: number): EqPredicate[] {
  const keys = new Set<string>();
  for (let i = 0; i < size; i++) keys.add(`n:${100000 + i}`);
  return [{ column: 'author_id', keys }];
}

function encoded(keys: number): WireTableReg {
  return encodeTableReg(
    postsReg(),
    POSTS_INFO,
    'marks',
    keys === 0 ? undefined : keySet(keys),
  );
}

const KEY_SIZES = [0, 10, 100, 1_000, 10_000];

section(
  'Registrations',
  'One subscription registering one table, as `encodeTableReg` produces it.\n' +
    '`eqDyn` is the membership key set (`relay-membership.md`): the parent keys\n' +
    "of the app's last result, re-sent whenever that result moves.",
  KEY_SIZES.map((keys) => {
    const entry = encoded(keys);
    const dyn = entry.eqDyn === undefined ? 0 : wireBytes(entry.eqDyn);
    const total = wireBytes(entry);
    return {
      'membership keys': keys,
      'total bytes': total,
      'eqDyn bytes': dyn,
      'eqDyn share': total === 0 ? '—' : `${((dyn / total) * 100).toFixed(1)}%`,
      'bytes/key': keys === 0 ? '—' : (dyn / keys).toFixed(1),
    };
  }),
);

// Where the bytes go in a registration with no key set — the case a
// dictionary would target.
const plain = encoded(0);
section(
  'Registration, field by field (no membership keys)',
  'What a bare registration spends its bytes on. Column names repeat across\n' +
    '`columns`, `count`, `place`, `eq` and `metas`, which is what the shared-\n' +
    'dictionary candidate targets.',
  Object.entries(plain).map(([field, value]) => ({
    field,
    bytes: wireBytes(value),
  })).concat([{ field: '(whole entry)', bytes: wireBytes(plain) }]),
);

// ---------------------- compression candidates ----------------------

async function gzipped(value: unknown): Promise<number> {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const stream = new Blob([bytes]).stream().pipeThrough(
    new CompressionStream('deflate-raw'),
  );
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) chunks.push(chunk as Uint8Array);
  return chunks.reduce((sum, chunk) => sum + chunk.length, 0);
}

/** The shared-dictionary candidate: every column name and pgType in the
 * batch becomes an index into one table sent alongside. */
function dictionaryEncoded(regs: WireRegistration[]): unknown {
  const dictionary: string[] = [];
  const index = new Map<string, number>();
  const id = (text: string): number => {
    const found = index.get(text);
    if (found !== undefined) return found;
    index.set(text, dictionary.length);
    dictionary.push(text);
    return dictionary.length - 1;
  };
  const names = (value: string[] | 'all' | null | undefined) =>
    value === undefined || value === null || value === 'all'
      ? value
      : value.map(id);
  const body = regs.map((reg) =>
    Object.fromEntries(
      Object.entries(reg).map(([table, entry]) => [id(table), {
        ...entry,
        columns: names(entry.columns),
        count: names(entry.count),
        place: names(entry.place),
        pk: names(entry.pk),
        eq: entry.eq?.map((e) => ({ c: id(e.column), k: e.keys })),
        eqDyn: entry.eqDyn?.map((e) => ({ c: id(e.column), k: e.keys })),
        metas: entry.metas?.map((m: WireColumnMeta) => [
          id(m.column),
          id(m.pgType),
          id(m.decode),
        ]),
      }]),
    )
  );
  return { dictionary, body };
}

/** The delta candidate: a key-set swap sends what moved, not the set. */
function deltaEncoded(before: string[], after: string[]): unknown {
  const had = new Set(before);
  const has = new Set(after);
  return {
    add: after.filter((key) => !had.has(key)),
    remove: before.filter((key) => !has.has(key)),
  };
}

const BATCH = 50;
const batchPlain: WireRegistration[] = Array.from(
  { length: BATCH },
  () => ({ 'public.posts': encoded(0) }),
);
const batchBytes = wireBytes(batchPlain);
const dictBytes = wireBytes(dictionaryEncoded(batchPlain));
const gzipBatch = await gzipped(batchPlain);

section(
  `Compression candidates — ${BATCH} registrations, no membership keys`,
  'The dictionary is the candidate `relay-matching.md` parked on "measure\n' +
    'first". `deflate-raw` is the same bytes under the compression a WebSocket\n' +
    'already offers (`permessage-deflate`), which costs no protocol change.',
  [
    { encoding: 'as sent (JSON)', bytes: batchBytes, saving: '—' },
    {
      encoding: 'shared dictionary',
      bytes: dictBytes,
      saving: saving(batchBytes, dictBytes),
    },
    {
      encoding: 'deflate-raw',
      bytes: gzipBatch,
      saving: saving(batchBytes, gzipBatch),
    },
  ],
);

const bigKeys = [...keySet(1_000)[0].keys];
const movedOne = [...bigKeys.slice(1), 'n:999999'];
const bigReg: WireRegistration[] = [{ 'public.posts': encoded(1_000) }];
const bigBytes = wireBytes(bigReg);
const bigDict = wireBytes(dictionaryEncoded(bigReg));
const bigGzip = await gzipped(bigReg);
const deltaBytes = wireBytes(deltaEncoded(bigKeys, movedOne));

section(
  'Compression candidates — one registration with 1,000 membership keys',
  'The case `relay-membership.md` says the bytes have moved to. A key set is\n' +
    'homogeneous text, which is what makes the last two rows diverge so far:\n' +
    'the dictionary never touches the keys, and a swap of one key is a delta of\n' +
    'one key.',
  [
    { encoding: 'as sent (JSON)', bytes: bigBytes, saving: '—' },
    {
      encoding: 'shared dictionary',
      bytes: bigDict,
      saving: saving(bigBytes, bigDict),
    },
    {
      encoding: 'deflate-raw',
      bytes: bigGzip,
      saving: saving(bigBytes, bigGzip),
    },
    {
      encoding: 'delta (one key moved)',
      bytes: deltaBytes,
      saving: saving(bigBytes, deltaBytes),
    },
  ],
);

// ---------------------- frames per transaction ----------------------

class SizingSocket implements RelaySocket {
  frames = 0;
  bytes = 0;
  bufferedAmount = 0;
  send(text: string): void {
    this.frames++;
    this.bytes += new TextEncoder().encode(text).length;
  }
  close(): void {}
}

interface Peer {
  socket: SizingSocket;
  handlers: SocketHandlers;
  send(frame: unknown): void;
}

function relation(table: string): RelationInfo {
  const columns = [
    { key: 1, name: 'id', type: 23, atttypmod: -1 },
    { key: 0, name: 'author_id', type: 23, atttypmod: -1 },
    { key: 0, name: 'title', type: 25, atttypmod: -1 },
  ];
  return { schema: 'public', table, columns, keys: [columns[0]] };
}

const POSTS_REL = relation('posts');
const parsers = {
  23: (text: string) => Number(text),
  25: (text: string) => text,
} as unknown as Record<number, (text: string) => unknown>;

function insert(id: number, author: number): TransactionChange {
  return {
    command: 'insert',
    row: {
      id: String(id),
      author_id: String(author),
      title: `a post title of ordinary length, number ${id}`,
    },
    old: null,
    relation: POSTS_REL,
    xid: 1,
  };
}

async function* iterate<T>(items: readonly T[]): AsyncIterable<T> {
  for (const item of items) yield item;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let lsn = 0x1000;
let nextXid = 1000;

async function measure(
  apps: number,
  matching: boolean,
  transactions: number,
  perTransaction: number,
): Promise<{ frames: number; bytes: number }> {
  const relay = new Relay({
    slot: 'cosmo_sizes',
    token: null,
    replayBytes: 1 << 22,
    socketBytes: 1 << 22,
    positionDelayMs: 50_000,
    lingerMs: 50_000,
    graceMs: 1,
    log: () => {},
    parsers,
  });
  relay.start('0/100');
  relay.streamUp({ slot: 'cosmo_sizes', resumed: false });
  await sleep(5);

  const peers: Peer[] = [];
  for (let a = 0; a < apps; a++) {
    const socket = new SizingSocket();
    const handlers = relay.connect(socket);
    const peer: Peer = {
      socket,
      handlers,
      send: (frame) => handlers.message(JSON.stringify(frame)),
    };
    peer.send({
      t: 'hello',
      since: null,
      watch: ['public.posts'],
      ...(matching ? { matching: true, membership: true, overrides: [] } : {}),
    });
    if (matching) {
      peer.send({
        t: 'register',
        sub: 1,
        epoch: 1,
        tables: { 'public.posts': encoded(0) },
      });
    }
    peers.push(peer);
  }
  // Start counting after the handshake: `ready` and `registered` are once
  // per connection, not per transaction.
  for (const peer of peers) {
    peer.socket.frames = 0;
    peer.socket.bytes = 0;
  }

  for (let t = 0; t < transactions; t++) {
    lsn += 0x100;
    const end = `0/${lsn.toString(16).toUpperCase()}`;
    await relay.consume(
      iterate(Array.from({ length: perTransaction }, (_, i) => insert(i, 7))),
      {
        xid: nextXid++,
        streaming: false,
        lsn: end,
        end,
        date: new Date(1757203200000),
        ack: () => {},
      },
    );
  }
  return {
    frames: peers.reduce((sum, peer) => sum + peer.socket.frames, 0),
    bytes: peers.reduce((sum, peer) => sum + peer.socket.bytes, 0),
  };
}

const TXNS = 10;
const ROWS = 10;
const frameRows = [];
for (const apps of [1, 10, 100]) {
  for (const matching of [false, true]) {
    const { frames, bytes } = await measure(apps, matching, TXNS, ROWS);
    frameRows.push({
      apps,
      mode: matching ? 'marks' : 'tx',
      'frames/txn/app': frames / TXNS / apps,
      'bytes/txn/app': Math.round(bytes / TXNS / apps),
      'total bytes': bytes,
    });
  }
}

section(
  `Frames per transaction — ${TXNS} transactions of ${ROWS} rows`,
  'What each connected app receives per transaction. One frame per\n' +
    'transaction per app is the baseline relay-side coalescing would cut: a\n' +
    'throttle window covering K transactions would send one frame instead of K,\n' +
    'so the saving is K−1 frames per app per window and no bytes of payload.\n' +
    '`bytes/txn/app` is the other half — what marks mode already saves by\n' +
    'sending ids and neutrality instead of rows.',
  frameRows,
);

// ---------------------- read-cache entries ----------------------

/** Raw driver rows as a cached read holds them: `read-cache.md` stores what
 * the driver returned, not the decoded result. */
function rawRows(count: number, width: number): Rec[] {
  const next = rng(99);
  return Array.from({ length: count }, (_, i) => {
    const row: Rec = { id: i, author_id: Math.floor(next() * 1000) };
    for (let c = 2; c < width; c++) {
      row[`column_${c}`] = `a text value of ordinary length ${
        Math.floor(next() * 10000)
      }`;
    }
    return row;
  });
}

/** V8's `gc()`, present when the task passes `--v8-flags=--expose-gc`.
 * Without it a heap delta is dominated by whatever the collector happened
 * to be doing, so the column reports itself unavailable rather than
 * printing noise. */
const gc = (globalThis as { gc?: () => void }).gc;

/** Retained heap per cached entry: JS object overhead is most of the gap
 * between an entry's serialized size and what it costs to hold, and that
 * gap is what `maxEntries` is really bounding. Collected either side, and
 * the smallest of three rounds — a round that caught a collection mid-way
 * over-reports, never under-reports. */
/** Module-scope so the engine cannot collect what is being measured: a
 * local array is dead after its last read, and V8 duly frees it. */
const sink: Rec[][] = [];

/** Two passes — V8's first `gc()` is a scavenge; a full collection needs
 * the second. */
function collect(): void {
  gc!();
  gc!();
}

function heapPerEntry(rows: Rec[], copies: number): number | undefined {
  if (gc === undefined) return undefined;
  let best = Infinity;
  for (let round = 0; round < 3; round++) {
    sink.length = 0;
    collect();
    const before = Deno.memoryUsage().heapUsed;
    for (let i = 0; i < copies; i++) sink.push(structuredClone(rows));
    collect();
    best = Math.min(best, (Deno.memoryUsage().heapUsed - before) / copies);
  }
  sink.length = 0;
  return Math.round(best);
}

const SHAPES: [string, number, number][] = [
  ['10 rows × 5 columns', 10, 5],
  ['100 rows × 5 columns', 100, 5],
  ['100 rows × 20 columns', 100, 20],
  ['1,000 rows × 20 columns', 1000, 20],
];

section(
  'Read-cache entries',
  'An entry is `{ id, rows, expires }` over the raw driver rows. The default\n' +
    'bound is `maxEntries: 1000` — a count, so what a full cache holds is the\n' +
    'row shape times a thousand, and that is the spread this table shows: three\n' +
    'orders of magnitude between the smallest shape and the largest, under one\n' +
    'number. Heap is the retained cost of holding the rows, collected either\n' +
    'side; `at maxEntries` is that times the default bound.',
  SHAPES.map(([name, count, width]) => {
    const rows = rawRows(count, width);
    // Hold ~32 MB of copies whatever the shape: a small entry measured in
    // tens of copies sits under the collector's own noise floor.
    const copies = Math.max(
      50,
      Math.ceil((32 << 20) / Math.max(wireBytes(rows), 1)),
    );
    const heap = heapPerEntry(rows, copies);
    return {
      shape: name,
      'JSON bytes': wireBytes(rows),
      'heap bytes': heap ?? 0,
      'at maxEntries: 1000': heap === undefined
        ? 'needs --expose-gc'
        : `${(heap / 1024 / 1024 * 1000).toFixed(0)} MB`,
    };
  }),
);

console.log('');
