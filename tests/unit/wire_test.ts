// Relay wire codec unit suite (src/client/wire.ts, specs/relay.md "The
// wire"): the token subprotocol, LSN spelling, frame parsing, and the
// encode → JSON → decode round trip of a transaction — TOAST `undefined`
// surviving as an index list, delete key images, truncate, abort, the 'm'
// doubt marker, and values parsed through the app's own driver parsers.
import type { RelationInfo, TransactionChange } from 'postgres';
import { test } from '../runtime.ts';
import { assert, assertEq, assertThrowsMessage } from './util.ts';
import {
  decodeTx,
  encodeTx,
  formatLsn,
  frameTables,
  parseChange,
  parseFrame,
  parseLsn,
  type Parser,
  parseValue,
  SUBPROTOCOL,
  tokenFromProtocols,
  tokenProtocol,
  type TxFrame,
} from '../../src/client/wire.ts';

function relation(table: string, keyed = true): RelationInfo {
  const columns = [
    { key: keyed ? 1 : 0, name: 'id', type: 23, atttypmod: -1 },
    { key: 0, name: 'title', type: 25, atttypmod: -1 },
    { key: 0, name: 'tags', type: 1009, atttypmod: -1 },
  ];
  return {
    schema: 'public',
    table,
    columns,
    keys: columns.filter((column) => column.key === 1),
  };
}

const parsers: Record<number, Parser> = {
  23: (text) => Number(text),
  1009: Object.assign((text: string) => text.replace(/}$/, '').split(','), {
    array: true,
  }),
};

test('wire: the token rides a subprotocol entry, any token', () => {
  for (const token of ['plain', 'with spaces & =/+', 'ключ 🔑']) {
    const entry = tokenProtocol(token);
    assert(/^cosmo-relay-token\.[A-Za-z0-9_-]+$/.test(entry), `entry ${entry}`);
    assertEq(tokenFromProtocols([SUBPROTOCOL, entry]), token, token);
  }
  assertEq(tokenFromProtocols([SUBPROTOCOL]), null, 'no token entry');
  assertEq(tokenFromProtocols([]), null, 'no protocols');
  assertEq(
    tokenFromProtocols(['cosmo-relay-token.%%%']),
    null,
    'undecodable entry',
  );
});

test('wire: LSNs round-trip in the server spelling', () => {
  for (const text of ['0/0', '0/1A2B3C4D', 'B/4AD2B688', 'FFFFFFFF/FFFFFFFF']) {
    assertEq(formatLsn(parseLsn(text)), text, text);
  }
  assert(parseLsn('1/0') > parseLsn('0/FFFFFFFF'), 'high word orders first');
});

test('wire: parseFrame rejects anything that is not a tagged object', () => {
  assertEq(parseFrame('not json'), null, 'invalid json');
  assertEq(parseFrame('42'), null, 'a number');
  assertEq(parseFrame('null'), null, 'null');
  assertEq(parseFrame('{"x":1}'), null, 'no tag');
  assertEq(parseFrame('{"t":1}'), null, 'non-string tag');
  assertEq(parseFrame('{"t":"hello"}'), { t: 'hello' }, 'a frame');
});

test('wire: a transaction round-trips through the frame', () => {
  const posts = relation('posts');
  const tags = relation('tags', false);
  const changes: TransactionChange[] = [
    {
      command: 'insert',
      row: { id: '7', title: 'hello', tags: '{a,b}' },
      old: null,
      relation: posts,
      xid: 100,
    },
    {
      command: 'insert',
      row: { id: '9', title: 'toasted', tags: undefined },
      old: null,
      relation: posts,
      xid: 100,
    },
    {
      command: 'update',
      // `tags` is an unchanged TOASTed column: undefined on the wire.
      row: { id: '7', title: 'renamed', tags: undefined },
      old: { id: '7', title: undefined, tags: undefined },
      relation: posts,
      xid: 101,
    },
    {
      command: 'update',
      row: { id: '8', title: null, tags: '{}' },
      old: null,
      relation: posts,
      xid: 100,
    },
    {
      command: 'delete',
      row: { id: '7', title: undefined, tags: undefined },
      old: null,
      relation: posts,
      xid: 100,
    },
    {
      command: 'delete',
      row: null,
      old: null,
      relation: tags,
      xid: 100,
    },
    {
      command: 'truncate',
      relations: [posts, tags],
      cascade: true,
      restartIdentity: false,
      xid: 100,
    },
    { command: 'abort', xid: 101 },
  ];
  const header = { xid: 100, lsn: '0/1A2B3C4E', date: new Date(1757203200000) };
  const frame = encodeTx(header, changes, [{ schema: 'public', table: 'x' }]);
  assertEq(
    Object.keys(frame.relations),
    ['1', '2'],
    'one relation entry per distinct relation, frame-local ids',
  );
  assertEq(frame.relations['1'].keys, ['id'], 'key names');
  assertEq(frame.relations['2'].keys, [], 'no identity');
  assertEq(frame.changes[0], {
    c: 'i',
    r: '1',
    xid: 100,
    row: ['7', 'hello', '{a,b}'],
  }, 'insert');
  assertEq(frame.changes[1], {
    c: 'i',
    r: '1',
    xid: 100,
    row: ['9', 'toasted', null],
    unchanged: [2],
  }, 'insert with an unchanged TOAST column');
  assertEq(frame.changes[2], {
    c: 'u',
    r: '1',
    xid: 101,
    row: ['7', 'renamed', null],
    old: ['7', null, null],
    unchanged: [2],
  }, 'update with an unchanged TOAST column listed by index');
  assertEq(frame.changes[3], {
    c: 'u',
    r: '1',
    xid: 100,
    row: ['8', null, '{}'],
    old: null,
  }, 'update without old image, a SQL null stays null');
  assertEq(frame.changes[4], {
    c: 'd',
    r: '1',
    xid: 100,
    old: ['7', null, null],
  }, 'delete carries the key image as old');
  assertEq(
    frame.changes[5],
    { c: 'd', r: '2', xid: 100, old: null },
    'delete without image',
  );
  assertEq(frame.changes[6], { c: 't', r: ['1', '2'], xid: 100 }, 'truncate');
  assertEq(frame.changes[7], { c: 'a', xid: 101 }, 'abort');
  assertEq(
    frame.changes[8],
    { c: 'm', schema: 'public', table: 'x', xid: 100 },
    'doubt marker',
  );
  assertEq(
    [...frameTables(frame)].sort(),
    ['public.posts', 'public.tags', 'public.x'],
    'frame tables include the doubt marker',
  );

  // The app side: what the engine's consume() sees.
  const wire = JSON.parse(JSON.stringify(frame)) as TxFrame;
  const decoded = decodeTx(wire, parsers);
  assertEq(decoded.length, 9, 'every change back');
  const insert = decoded[0];
  assert(insert.command === 'insert', 'insert');
  assertEq(
    insert.row,
    { id: 7, title: 'hello', tags: ['a', 'b'] },
    'parsed values',
  );
  assertEq(insert.relation.schema, 'public', 'relation schema');
  assertEq(insert.relation.keys.map((c) => c.name), ['id'], 'relation keys');
  assertEq(
    insert.relation.columns.map((c) => c.key),
    [1, 0, 0],
    'key flags from the names',
  );
  const update = decoded[2];
  assert(update.command === 'update', 'update');
  assert(
    'tags' in update.row && update.row.tags === undefined,
    'TOAST → undefined',
  );
  assertEq(update.row.title, 'renamed', 'parsed text');
  assertEq(
    update.old,
    { id: 7, title: null, tags: null },
    'old image nulls stay null',
  );
  assertEq(update.xid, 101, 'subtransaction xid kept');
  const del = decoded[4];
  assert(del.command === 'delete', 'delete');
  assertEq(
    del.row,
    { id: 7, title: null, tags: null },
    'key image back in row',
  );
  assertEq(del.old, null, 'delete old is null');
  const bare = decoded[5];
  assert(
    bare.command === 'delete' && bare.row === null,
    'delete without image',
  );
  const truncate = decoded[6];
  assert(truncate.command === 'truncate', 'truncate');
  assertEq(
    truncate.relations.map((r) => r.table),
    ['posts', 'tags'],
    'truncated',
  );
  assertEq(decoded[7], { command: 'abort', xid: 101 }, 'abort');
  const doubt = decoded[8];
  assert(doubt.command === 'truncate', 'doubt marker becomes a truncate');
  assertEq(doubt.relations, [{
    schema: 'public',
    table: 'x',
    columns: [],
    keys: [],
  }], 'shape');
  assertEq(doubt.xid, 100, 'top-level xid');
  assert(insert.relation === del.relation, 'one RelationInfo per frame id');
});

test('wire: values parse as the driver would', () => {
  assertEq(parseValue(parsers, 23, '42'), 42, 'a parser');
  assertEq(parseValue(parsers, 25, 'text'), 'text', 'no parser: the text');
  assertEq(
    parseValue(parsers, 1009, '{a,b}'),
    ['a', 'b'],
    'an array parser takes the text without its leading brace',
  );
});

test('wire: parseChange parses a raw change as the fork would have (B101)', () => {
  const rel = relation('posts');
  const abort: TransactionChange = { command: 'abort', xid: 2 };
  assert(parseChange(abort, parsers) === abort, 'an abort passes as is');
  const truncate: TransactionChange = {
    command: 'truncate',
    relations: [rel],
    cascade: false,
    restartIdentity: false,
    xid: 1,
  };
  assert(parseChange(truncate, parsers) === truncate, 'a truncate passes');
  assertEq(
    parseChange({
      command: 'insert',
      row: { id: '7', title: 't', tags: '{a,b}' },
      old: null,
      relation: rel,
      xid: 1,
    } as TransactionChange, parsers),
    {
      command: 'insert',
      row: { id: 7, title: 't', tags: ['a', 'b'] },
      old: null,
      relation: rel,
      xid: 1,
    },
    'values parse by column OID',
  );
  assertEq(
    parseChange({
      command: 'update',
      row: { id: '7', title: null, tags: undefined },
      old: { id: '7', title: 'x', tags: '{a}' },
      relation: rel,
      xid: 1,
    } as TransactionChange, parsers),
    {
      command: 'update',
      row: { id: 7, title: null, tags: undefined },
      old: { id: 7, title: 'x', tags: ['a'] },
      relation: rel,
      xid: 1,
    },
    'null and TOAST pass',
  );
  assertEq(
    parseChange({
      command: 'delete',
      row: null,
      old: null,
      relation: rel,
      xid: 1,
    } as TransactionChange, parsers),
    { command: 'delete', row: null, old: null, relation: rel, xid: 1 },
    'a delete with no image (REPLICA IDENTITY NOTHING)',
  );
});

test('wire: a frame naming an unknown relation is rejected', () => {
  const frame: TxFrame = {
    t: 'tx',
    xid: 1,
    lsn: '0/1',
    date: 0,
    relations: {},
    changes: [{ c: 'i', r: '9', xid: 1, row: [] }],
  };
  assertThrowsMessage(
    () => decodeTx(frame, {}),
    'unknown relation 9',
    'unknown relation',
  );
});
