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
//   - **Suppressing exposure marks** (`relay-membership.md` — "worth it only
//     if the marks are ever measured to matter"): the "Exposure marks"
//     section prices the frame an app that is not exposed receives and drops.
//   - **Byte-accounted cache bounds** (`read-cache.md` "Bounds", B44): the
//     "Read-cache entries" sections measure what an entry retains, and hold
//     `estimateBytes` — the estimator `maxBytes` is enforced with — against
//     it, shape by shape and carrier by carrier.
//
// Run it with `deno task bench:sizes`.
import type { RelationInfo, TransactionChange } from 'postgres';
import { rng, type Row, saving, SCHEMA, section, wireBytes } from './util.ts';
import { estimateBytes } from '../src/client/read-cache.ts';
import { diffMembership, membershipHash } from '../src/client/registration.ts';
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

/** The delta, as built (B43): the frame `src/client/relay.ts` actually
 * sends for a key-set swap, envelope included — `diffMembership` decides
 * what moved and `membershipHash` names the sets it was diffed against. */
function deltaFrame(
  before: WireRegistration,
  after: WireRegistration,
): unknown {
  return {
    t: 'register-delta',
    sub: 1,
    epoch: 2,
    base: membershipHash(before),
    tables: diffMembership(before, after),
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

const bigReg: WireRegistration[] = [{ 'public.posts': encoded(1_000) }];
const bigBytes = wireBytes(bigReg);
const bigDict = wireBytes(dictionaryEncoded(bigReg));
const bigGzip = await gzipped(bigReg);
// The same registration with one key swapped out for another — a
// membership resync after a refresh moved one parent.
const swapped: WireRegistration = { 'public.posts': encoded(1_000) };
const keys = swapped['public.posts'].eqDyn![0].keys;
swapped['public.posts'].eqDyn = [{
  column: swapped['public.posts'].eqDyn![0].column,
  keys: [...keys.slice(1), 'n:999999'].sort(),
}];
const deltaBytes = wireBytes(deltaFrame(bigReg[0], swapped));

section(
  'Compression candidates — one registration with 1,000 membership keys',
  'The case `relay-membership.md` says the bytes have moved to, and the one\n' +
    'that decided **B43**. A key set is homogeneous text, which is what makes\n' +
    'the last three rows diverge so far: the dictionary never touches the keys,\n' +
    'a general compressor eats them, and a swap of one key is a delta of one\n' +
    'key. The delta row is the frame as built — `diffMembership` and its\n' +
    'envelope, not an idealized encoding — and it is the one that shipped,\n' +
    'because it needs no transport compression to exist: `ws` has\n' +
    "`perMessageDeflate` and Deno's `upgradeWebSocket` has no equivalent, so\n" +
    'the deflate row is available on one listener and not the other.',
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
      encoding: 'delta, one key moved (built)',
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

/** Every column flagged as identity: the fixture schema records `posts` as
 * REPLICA IDENTITY FULL, and a stream that is not reads to the relay as drift,
 * which degrades every mark to table level. */
function relation(table: string): RelationInfo {
  const columns = [
    { key: 1, name: 'id', type: 23, atttypmod: -1 },
    { key: 1, name: 'author_id', type: 23, atttypmod: -1 },
    { key: 1, name: 'title', type: 25, atttypmod: -1 },
  ];
  return { schema: 'public', table, columns, keys: columns };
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
  reg: WireTableReg = encoded(0),
  author = 7,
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
        tables: { 'public.posts': reg },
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
      iterate(
        Array.from({ length: perTransaction }, (_, i) => insert(i, author)),
      ),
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

// ---------------------- exposure marks ----------------------

// A relation include's registration once its parent set is known: no static
// conjunct, the parents' keys as the membership set. A post by an author in
// the set matches it in full; a post by anyone else matches only the floor,
// which the relay answers with an exposure mark (`relay-membership.md`).
function membershipReg(): WireTableReg {
  return encodeTableReg(
    { ...postsReg(), eq: [] },
    POSTS_INFO,
    'marks',
    keySet(100),
  );
}

const IN_SET = 100000;
const OUTSIDE = 7;
const exposureRows = [];
for (const apps of [1, 10, 100]) {
  const cases = [
    ['rows mode', false, OUTSIDE],
    ['marks, key accepted', true, IN_SET],
    ['marks, key rejected', true, OUTSIDE],
  ] as const;
  for (const [label, matching, author] of cases) {
    const { frames, bytes } = await measure(
      apps,
      matching,
      TXNS,
      ROWS,
      membershipReg(),
      author,
    );
    exposureRows.push({
      apps,
      change: label,
      'frames/txn/app': frames / TXNS / apps,
      'bytes/txn/app': Math.round(bytes / TXNS / apps),
      'total bytes': bytes,
    });
  }
}

section(
  `Exposure marks — ${TXNS} transactions of ${ROWS} rows, 100 membership keys`,
  'What a membership table costs each connected app per transaction. A\n' +
    '"key rejected" row is the exposure mark the relay sends every registered\n' +
    'connection, because it cannot know which are exposed; an app that is not\n' +
    'drops it. Suppressing it for those apps would save that frame and nothing\n' +
    'else — the same K frames of a few dozen bytes relay-side coalescing would\n' +
    'have saved. "rows mode" is what the table sent before membership moved to\n' +
    'the relay.',
  exposureRows,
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

/** Heap *and* external: a `bytea` column's backing store lives outside the
 * JS heap, and a bound that could not see it is exactly what B44 was. */
function retained(): number {
  const usage = Deno.memoryUsage();
  return usage.heapUsed + usage.external;
}

function heapPerEntry(rows: Rec[], copies: number): number | undefined {
  if (gc === undefined) return undefined;
  let best = Infinity;
  for (let round = 0; round < 3; round++) {
    sink.length = 0;
    collect();
    const before = retained();
    for (let i = 0; i < copies; i++) sink.push(structuredClone(rows));
    collect();
    best = Math.min(best, (retained() - before) / copies);
  }
  sink.length = 0;
  return Math.round(best);
}

/** Text-only shapes, by size — the spread that made a count-based bound
 * meaningless. */
const SHAPES: [string, number, number][] = [
  ['10 rows × 5 columns', 10, 5],
  ['100 rows × 5 columns', 100, 5],
  ['100 rows × 20 columns', 100, 20],
  ['1,000 rows × 20 columns', 1000, 20],
];

/** One column of each carrier, so the estimator is calibrated against the
 * kinds a text corpus never shows: a `bytea`'s buffer is not on the JS heap
 * at all, a `Date` costs far more than the string it prints as, and a
 * `bigint` costs more than the integer beside it. */
const CARRIERS: [string, () => Rec[]][] = [
  ['100 rows × 5 int', () => carrierRows(100, 5, (i) => i * 7)],
  ['100 rows × 5 float', () => carrierRows(100, 5, (i) => i / 7)],
  ['100 rows × 5 bigint', () => carrierRows(100, 5, (i) => BigInt(i))],
  ['100 rows × 5 timestamptz', () => carrierRows(100, 5, (i) => new Date(i))],
  ['100 rows × 5 null', () => carrierRows(100, 5, () => null)],
  [
    '100 rows × 1 bytea(4 KiB)',
    () => carrierRows(100, 1, () => new Uint8Array(4096)),
  ],
  [
    '100 rows × 1 jsonb(10 keys)',
    () =>
      carrierRows(100, 1, (i) =>
        Object.fromEntries(
          Array.from({ length: 10 }, (_, k) => [`k${k}`, `value ${i + k}`]),
        )),
  ],
  [
    '100 rows × 1 text[20]',
    () =>
      carrierRows(
        100,
        1,
        (i) => Array.from({ length: 20 }, (_, k) => `element ${i + k}`),
      ),
  ],
];

/** `count` rows of `width` columns, every column carrying `make(i)`. */
function carrierRows(
  count: number,
  width: number,
  make: (i: number) => unknown,
): Rec[] {
  return Array.from({ length: count }, (_, i) => {
    const row: Rec = {};
    for (let c = 0; c < width; c++) row[`column_${c}`] = make(i + c);
    return row;
  });
}

/** One row of the table: what it costs, what the cache thinks it costs. */
function entryRow(name: string, rows: Rec[], withCap: boolean): Row {
  const estimate = estimateBytes(rows);
  // Hold ~32 MB of copies whatever the shape: a small entry measured in
  // tens of copies sits under the collector's own noise floor. The
  // estimate itself picks the count — `wireBytes` would do here for text
  // and throw on the `bigint` row two lines down, which is the short
  // version of why serialized size was never the right basis.
  const copies = Math.max(50, Math.ceil((32 << 20) / Math.max(estimate, 1)));
  const heap = heapPerEntry(rows, copies);
  const row: Row = {
    shape: name,
    'heap bytes': heap ?? 0,
    estimate,
    'est/heap': heap === undefined
      ? 'needs --expose-gc'
      : `${(estimate / heap).toFixed(2)}×`,
  };
  if (withCap) {
    row['at maxEntries: 1000'] = heap === undefined
      ? 'needs --expose-gc'
      : `${(heap / 1024 / 1024 * 1000).toFixed(0)} MB`;
  }
  return row;
}

section(
  'Read-cache entries',
  'An entry is `{ id, rows, bytes, expires }` over the raw driver rows. This\n' +
    'is the table that opened **B44**: `maxEntries` is a count, so what a full\n' +
    'cache holds is the row shape times a thousand — three orders of magnitude\n' +
    'between the smallest shape here and the largest, under one number. Heap is\n' +
    'the retained cost of holding the rows (JS heap **plus** external, so a\n' +
    "`bytea`'s backing store counts), collected either side; `at maxEntries` is\n" +
    'that times the default count bound.\n\n' +
    '`estimate` is what `read-cache.ts#estimateBytes` charges the entry, and\n' +
    "`est/heap` is this section's real job now that `maxBytes` exists: the\n" +
    'estimator samples 16 rows and prices each value by kind, and these are the\n' +
    'numbers that say whether those constants still describe the runtime.',
  SHAPES.map(([name, count, width]) =>
    entryRow(name, rawRows(count, width), true)
  ),
);

section(
  'Read-cache entries, by carrier',
  'The same measurement over one carrier kind at a time. A text-only corpus\n' +
    'is what made the *serialized* size look like a usable proxy — it is not:\n' +
    "JSON is 150× a `bytea`'s real cost and a fifth of a `bigint`'s. Pricing\n" +
    'each kind by what V8 actually allocates for it holds across all of them.',
  CARRIERS.map(([name, make]) => entryRow(name, make(), false)),
);

console.log('');
