// Cursor tokens (src/client/cursor-token.ts, B424): every value kind
// round-trips exactly, and every way a string can fail to be a token cosmo
// made is refused as one. The e2e (tests/integration/cursor_token_test.ts)
// walks real tables through JSON; these pin the branches no walk reaches.
import { test } from '../runtime.ts';
import { assert, assertEq, assertThrowsMessage } from './util.ts';
import { cursorToken, untokenCursor } from '../../src/client/cursor-token.ts';
import { dateWithMicros, microsOf } from '../../src/client/decode.ts';
import type { RuntimeModel } from '../../src/client/schema.ts';

const model = (key: string) =>
  ({
    key,
    meta: {
      columns: { id: {}, name: {}, active: {}, at: {}, score: {}, n: {} },
    },
  }) as unknown as RuntimeModel;
const post = model('post');

const back = (after: Record<string, unknown>) =>
  (untokenCursor(post, 'findMany', {
    after: JSON.parse(JSON.stringify(cursorToken(post, after))),
  }) as { after: Record<string, unknown> }).after;

/** A token over `payload` as cosmo would spell it, for shapes it never
 * writes. */
const forged = (payload: unknown) =>
  `c1.${
    btoa(JSON.stringify(payload)).replace(/\+/g, '-').replace(/\//g, '_')
      .replace(/=+$/, '')
  }`;

const refusedAs = (after: string, fragment: string) =>
  assertThrowsMessage(
    () => untokenCursor(post, 'findMany', { after }),
    fragment,
    after,
  );

test('cursor tokens: every value kind round-trips exactly', () => {
  const at = dateWithMicros(Date.UTC(2026, 2, 1, 0, 0, 0, 7), '250');
  const after = back({
    id: 9007199254740993n,
    name: 'ünïcødé — 名前',
    active: false,
    at,
    score: Number.NaN,
    n: null,
  });
  assertEq(after.id, 9007199254740993n, 'bigint');
  assertEq(after.name, 'ünïcødé — 名前', 'text');
  assertEq(after.active, false, 'boolean');
  assert(after.at instanceof Date, 'a Date');
  assertEq((after.at as Date).getTime(), at.getTime(), 'the instant');
  assertEq(microsOf(after.at as Date), '250', 'its microseconds');
  assert(Number.isNaN(after.score), 'NaN');
  assertEq(after.n, null, 'null');
  assertEq(back({ score: -Infinity }).score, -Infinity, '-Infinity');
  assertEq(back({ score: 1.5 }).score, 1.5, 'a finite number');
  const plain = back({ at: new Date(5) }).at as Date;
  assertEq(plain.getTime(), 5, 'a Date read with no microseconds');
  assertEq(microsOf(plain), undefined, 'gains none');
});

test('cursor tokens: anything else in `cursor` passes through', () => {
  const rowCursor = { id: 4 };
  assert(untokenCursor(post, 'findMany', rowCursor) === rowCursor, 'row');
  const values = { after: { id: 4 } };
  assert(untokenCursor(post, 'findMany', values) === values, 'values');
  assert(untokenCursor(post, 'findMany', undefined) === undefined, 'absent');
});

test('cursor tokens: a string cosmo did not make is refused', () => {
  const ours = 'is not a cursor token cosmo made';
  refusedAs('', ours);
  refusedAs('c2.e30', ours);
  refusedAs('c1.A', ours); // base64 with a length no encoder writes
  refusedAs('c1._w', ours); // one byte, 0xff: not UTF-8
  refusedAs('c1.e30', ours); // `{}`
  refusedAs('c1.ew', ours); // `{`: not JSON
  refusedAs('c1.e30%%', ours); // past base64url's alphabet
  refusedAs(forged('["post"]'), ours);
  refusedAs(forged(['post', {}]), ours);
  refusedAs(forged([1, []]), ours);
  refusedAs(forged(['post', ['id']]), ours);
  refusedAs(forged(['post', [[1, 2]]]), ours);
  refusedAs(forged(['post', [['id', 1], ['id', 2]]]), ours);
  refusedAs(forged(['post', [['id', [1]]]]), ours);
  refusedAs(forged(['post', [['id', { f: 'Inf' }]]]), ours);
  refusedAs(forged(['post', [['id', { b: '1.5' }]]]), ours);
  refusedAs(forged(['post', [['id', { b: 1 }]]]), ours);
  refusedAs(forged(['post', [['at', { d: 1, u: '1234' }]]]), ours);
  refusedAs(forged(['post', [['at', { d: 1, u: 5 }]]]), ours);
  refusedAs(forged(['post', [['at', { d: 1, x: '1' }]]]), ours);
  refusedAs(forged(['post', [['at', { d: null }]]]), ours);
  refusedAs(
    cursorToken(model('comment'), { id: 1 }),
    'is a cursor token for comment, not post',
  );
  // A token's values are refused by the walk like spelled-out ones; the
  // decoded record keeps the cursor's other keys for that check.
  const decoded = untokenCursor(post, 'findMany', {
    after: cursorToken(post, { id: 1 }),
    extra: true,
  }) as Record<string, unknown>;
  assertEq(decoded.extra, true, 'other keys kept');
});

test('cursorOf: values no cursor anchors on are refused', () => {
  for (const values of [null, [1], new Date(), 'id', 3]) {
    assertThrowsMessage(
      () => cursorToken(post, values),
      'takes the values a page ends on',
      String(values),
    );
  }
  assertThrowsMessage(
    () => cursorToken(post, { nope: 1 }),
    '`nope` is not a column of post',
    'unknown column',
  );
  for (const value of [{}, [1], new Uint8Array(1), new Date('x'), () => 1]) {
    assertThrowsMessage(
      () => cursorToken(post, { at: value }),
      '`at` holds a value a cursor cannot anchor on',
      String(value),
    );
  }
});
