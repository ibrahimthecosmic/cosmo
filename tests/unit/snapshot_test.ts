// Snapshot + mark-set unit suite (src/client/snapshot.ts): the visibility
// test a redundant wire mark is dropped by (specs/subscriptions.md
// "Redundant marks"), including the 32-bit xid placed against a 64-bit
// snapshot across an epoch boundary, and the Marks bookkeeping that decides
// reruns and count reuse, and the stream-start floor (B194).
import { test } from '../runtime.ts';
import { assert, assertEq } from './util.ts';
import {
  covers,
  Marks,
  mergeBarriers,
  parseSnapshot,
  visibleIn,
} from '../../src/client/snapshot.ts';

test('snapshot: parse reads xmin, xmax and the in-progress list', () => {
  const snapshot = parseSnapshot('100:110:102,105');
  assertEq(snapshot.xmin, 100n, 'xmin');
  assertEq(snapshot.xmax, 110n, 'xmax');
  assertEq([...snapshot.xip].sort(), [102n, 105n], 'xip');
  assertEq(parseSnapshot('7:7:').xip.size, 0, 'empty xip list');
});

test('snapshot: visibility follows the MVCC rules', () => {
  const snapshot = parseSnapshot('100:110:102,105');
  assert(visibleIn(snapshot, 99), 'below xmin: completed');
  assert(visibleIn(snapshot, 100), 'xmin itself is not in progress here');
  assert(visibleIn(snapshot, 104), 'between, not in progress');
  assert(!visibleIn(snapshot, 102), 'in progress at snapshot time');
  assert(!visibleIn(snapshot, 105), 'in progress at snapshot time');
  assert(!visibleIn(snapshot, 110), 'xmax: not yet assigned');
  assert(!visibleIn(snapshot, 5000), 'assigned after the snapshot');
});

test('snapshot: wire xids are placed against the epoch by signed distance', () => {
  // Epoch 1: xmax is 2^32 + 10; a wire xid of 4294967290 (2^32 − 6) is from
  // the previous epoch, just before the boundary — behind xmax, visible.
  const boundary = parseSnapshot(`${(1n << 32n) + 5n}:${(1n << 32n) + 10n}:`);
  assert(visibleIn(boundary, 4294967290), 'previous-epoch xid is behind');
  // xmax's own low bits and anything ahead of them are not visible.
  assert(!visibleIn(boundary, 10), 'xmax itself');
  assert(!visibleIn(boundary, 11), 'ahead of xmax');
  // An in-progress xid straddling the boundary is still found in xip.
  const straddle = parseSnapshot(
    `${(1n << 32n) - 3n}:${(1n << 32n) + 4n}:${(1n << 32n) - 1n}`,
  );
  assert(!visibleIn(straddle, 4294967295), 'in progress across the boundary');
  assert(visibleIn(straddle, 4294967294), 'completed across the boundary');
});

test('marks: empty, neutral and anonymous bookkeeping', () => {
  const marks = new Marks();
  assert(marks.empty, 'fresh set is empty');
  marks.add(7, true);
  assert(!marks.empty, 'one wire mark');
  assert(marks.neutral, 'a neutral mark alone');
  marks.add(7, false);
  assert(!marks.neutral, 'the same transaction, one non-neutral change');
  const anonymous = new Marks();
  anonymous.add(null, true);
  assert(anonymous.neutral && !anonymous.empty, 'neutral self-write mark');
  anonymous.add(null, false);
  assert(!anonymous.neutral, 'an unconditional mark spoils the set');
});

test('marks: the read barrier is the highest commit LSN, and only that', () => {
  // A wire mark carries its transaction's commit LSN; the barrier is the
  // highest, and it is what a refresh must see replayed on a standby
  // (specs/read-replicas.md "Live refreshes").
  const marks = new Marks();
  assertEq(marks.barrier, null, 'no marks, nothing to prove');
  marks.add(101, true, 0x100n);
  assertEq(marks.barrier, 0x100n, 'one wire mark');
  marks.add(102, true, 0x80n);
  assertEq(marks.barrier, 0x100n, 'an older commit does not lower it');
  marks.add(103, true, 0x300n);
  assertEq(marks.barrier, 0x300n, 'a newer one raises it');

  // Anything replication did not report poisons the set: there is no LSN
  // that proves a standby holds it.
  const selfWrite = new Marks();
  selfWrite.add(101, true, 0x100n);
  selfWrite.add(null, true);
  assertEq(selfWrite.barrier, null, 'an anonymous mark ⇒ the primary');

  const asked = new Marks();
  asked.add(101, true, 0x100n);
  asked.ask();
  assertEq(asked.barrier, null, 'an explicit ask ⇒ the primary');

  const partial = new Marks();
  partial.add(101, true, 0x100n);
  partial.add(102, true); // a wire mark with no LSN
  assertEq(partial.barrier, null, 'one unproven wire mark ⇒ the primary');
});

test('marks: the barrier travels with absorb', () => {
  const causes = new Marks();
  causes.add(101, true, 0x500n);
  const joiner = new Marks();
  joiner.add(102, true, 0x200n);
  joiner.absorb(causes);
  assertEq(joiner.barrier, 0x500n, 'the joiner waits for the stricter one');

  const poisoned = new Marks();
  poisoned.add(101, true); // no LSN
  const target = new Marks();
  target.add(102, true, 0x900n);
  target.absorb(poisoned);
  assertEq(target.barrier, null, 'an unproven set poisons the one it joins');

  const anonymous = new Marks();
  anonymous.add(null, true);
  const heir = new Marks();
  heir.add(103, true, 0x10n);
  heir.absorb(anonymous);
  assertEq(heir.barrier, null, 'and so does an absorbed anonymous mark');
});

test('marks: a shared execution merges its participants’ barriers', () => {
  // One statement answers the leader and every rider, so it must satisfy the
  // strictest requirement present (specs/read-replicas.md).
  assertEq(mergeBarriers([]), null, 'no participants, nothing proven');
  assertEq(mergeBarriers([0x10n]), 0x10n, 'a lone leader');
  assertEq(mergeBarriers([0x10n, 0x90n, 0x40n]), 0x90n, 'the highest wins');
  assertEq(mergeBarriers([null]), null, 'an unprovable leader ⇒ the primary');
  assertEq(
    mergeBarriers([0x90n, null, 0x10n]),
    null,
    'and one unprovable rider takes the whole execution with it',
  );
});

test('marks: prune drops the wire marks the snapshot saw, keeps the rest', () => {
  const marks = new Marks();
  marks.add(101, false); // visible: completed before the snapshot
  marks.add(102, false); // in progress at snapshot time
  marks.add(120, true); // assigned after the snapshot
  marks.add(null, true); // no transaction to test
  const dropped = marks.prune(parseSnapshot('100:110:102'));
  assertEq(dropped, 1, 'one visible transaction dropped');
  assert(!marks.empty, 'survivors remain');
  assert(!marks.neutral, '102 was not neutral');
  const neutral = new Marks();
  neutral.add(101, false);
  neutral.add(120, true);
  neutral.prune(parseSnapshot('100:110:'));
  assert(neutral.neutral, 'pruning the non-neutral mark leaves a neutral set');
  const all = new Marks();
  all.add(101, false);
  all.prune(parseSnapshot('100:110:'));
  assert(all.empty, 'everything seen ⇒ nothing pending');
});

test('marks: an explicit ask is unconditional and answered by any execution', () => {
  const marks = new Marks();
  marks.ask();
  assert(!marks.empty, 'an ask is a pending mark');
  assert(!marks.neutral, 'an ask moves the count');
  assertEq(marks.prune(parseSnapshot('100:110:')), 0, 'nothing to prune');
  assert(!marks.empty, 'an ask survives every snapshot');
  const heir = new Marks();
  heir.absorb(marks);
  assert(heir.empty, 'an ask does not travel to a joiner');
});

test('marks: absorb takes over the marks that name a change', () => {
  const causes = new Marks();
  causes.add(101, true);
  causes.add(102, false);
  causes.add(null, true);
  causes.ask();
  const pending = new Marks();
  pending.add(101, false);
  pending.absorb(causes);
  assert(!pending.neutral, 'the anonymous mark and 102 are not neutral');
  assertEq(
    pending.prune(parseSnapshot('100:110:')),
    2,
    'wire marks arrived as themselves: both visible ones drop',
  );
  assert(!pending.empty, 'the anonymous mark has no transaction to test');
  const neutral = new Marks();
  neutral.add(105, true);
  const merged = new Marks();
  merged.add(105, false);
  merged.absorb(neutral);
  assert(!merged.neutral, 'absorbing keeps the stricter neutrality');
  const anonymousNeutral = new Marks();
  anonymousNeutral.add(null, true);
  const target = new Marks();
  target.absorb(anonymousNeutral);
  assert(
    target.neutral && !target.empty,
    'a neutral anonymous mark travels as neutral',
  );
});

// ---------------------- keyed marks (specs/subscriptions.md) ---------------

test('marks: a set is keyed only while every mark names a row', () => {
  const both = new Marks();
  both.add(1, true, 10n, new Set(['a']));
  both.add(2, true, 11n, new Set(['b', 'c']));
  assertEq(both.keyed?.sort(), ['a', 'b', 'c'], 'the union of both rows');

  // One mark that names no row makes the whole set unkeyable.
  const mixed = new Marks();
  mixed.add(1, true, 10n, new Set(['a']));
  mixed.add(2, true, 11n);
  assertEq(mixed.keyed, null, 'an insert or a delete forces the full run');

  // Two changes of one transaction on one query: the rows accumulate, and
  // one of them without a row still poisons the transaction.
  const same = new Marks();
  same.add(1, true, 10n, new Set(['a']));
  same.add(1, true, 10n, new Set(['b']));
  assertEq(same.keyed?.sort(), ['a', 'b'], 'both rows of the transaction');
  same.add(1, false, 10n);
  assertEq(same.keyed, null, 'and one unkeyed change ends it');

  // Anonymous marks (self-writes) key the same way.
  const own = new Marks();
  own.add(null, true, null, new Set(['a']));
  assertEq(own.keyed, ['a'], 'a self-write names its row');
  own.add(null, true);
  assertEq(own.keyed, null, 'a reconnect reset does not');

  // An explicit ask asks for the current state, and an empty set has
  // nothing to re-read.
  const asked = new Marks();
  asked.add(1, true, 10n, new Set(['a']));
  asked.ask();
  assertEq(asked.keyed, null, 'an ask always runs in full');
  assertEq(new Marks().keyed, null, 'an empty set names nothing');
});

test('marks: a count-reusing refresh retires only the neutral marks it saw', () => {
  // Its rows reflect the snapshot; its total reflects only the marks it
  // answered, so a count-moving mark it happened to see must survive
  // (specs/subscriptions.md "Count reuse").
  const marks = new Marks();
  marks.add(102, true, 10n); // count-neutral, visible
  marks.add(104, false, 11n); // count-moving, visible
  const snapshot = parseSnapshot('100:110:105');
  assertEq(marks.prune(snapshot, true), 1, 'only the neutral one goes');
  assertEq(marks.empty, false, 'the count-moving mark still needs a refresh');
  assertEq(marks.prune(snapshot), 1, 'a counting refresh retires it');
  assertEq(marks.empty, true, 'and the set is answered');
});

test('marks: rows travel with absorb, and the snapshot prunes them', () => {
  const leader = new Marks();
  leader.add(1, true, 10n, new Set(['a']));
  leader.add(null, true, null, new Set(['b']));
  const joiner = new Marks();
  joiner.add(2, true, 11n, new Set(['c']));
  joiner.absorb(leader);
  assertEq(joiner.keyed?.sort(), ['a', 'b', 'c'], 'every row inherited');

  // An unkeyable leader makes the joiner unkeyable too.
  const poisoned = new Marks();
  poisoned.add(3, true, 12n, new Set(['d']));
  const unkeyed = new Marks();
  unkeyed.add(4, true, 13n);
  poisoned.absorb(unkeyed);
  assertEq(poisoned.keyed, null, 'doubt travels');

  // Pruning a transaction the refresh saw drops its rows with it.
  const pruned = new Marks();
  pruned.add(102, true, 10n, new Set(['a']));
  pruned.add(104, true, 11n, new Set(['b']));
  assertEq(pruned.prune(parseSnapshot('100:110:102,105')), 1, 'one dropped');
  assertEq(pruned.keyed, ['a'], 'the visible transaction took its row');
});

test('snapshot: covers — a read reflects everything the floor saw complete', () => {
  const read = parseSnapshot('100:110:102,105');
  assert(covers(read, read), 'itself');
  assert(covers(read, parseSnapshot('100:110:102,105,107')), 'floor saw less');
  assert(
    !covers(read, parseSnapshot('100:110:105')),
    '102 completed by the floor, in progress for the read',
  );
  assert(
    covers(read, parseSnapshot('102:112:102,105,110,111')),
    'started after the read, still running at the floor',
  );
  assert(
    !covers(read, parseSnapshot('102:112:102,105,111')),
    '110 started after the read and completed before the floor',
  );
  assert(
    !covers(read, parseSnapshot('120:130:')),
    'more new transactions than the floor has in progress',
  );
  assert(
    !covers(read, parseSnapshot('90:108:')),
    'an earlier floor that saw an in-progress transaction complete',
  );
  assert(
    covers(parseSnapshot('110:120:'), parseSnapshot('100:110:102,105')),
    'a later read sees everything an earlier floor saw',
  );
});

test('marks: the stream-start floor (B194)', () => {
  const floor = parseSnapshot('100:110:105');
  const marks = new Marks();
  marks.addFloor(floor, 40n);
  assertEq(marks.empty, false, 'a floor needs a refresh');
  assertEq(marks.neutral, false, 'count-moving');
  assertEq(marks.keyed, null, 'unkeyable');
  assertEq(marks.barrier, 40n, 'the position read beside it is the barrier');
  marks.addFloor(parseSnapshot('90:100:'), 30n);
  assertEq(marks.barrier, 40n, 'an earlier floor moves nothing');
  assertEq(
    marks.prune(parseSnapshot('100:110:102,105')),
    0,
    'a snapshot that missed 102 does not answer it',
  );
  assertEq(
    marks.prune(parseSnapshot('100:110:105'), true),
    0,
    'nor a count reuse',
  );
  assertEq(marks.prune(parseSnapshot('100:110:105')), 1, 'a covering one does');
  assertEq(marks.empty, true, 'answered');

  // A later floor replaces the earlier one; the floor travels with absorb.
  const leader = new Marks();
  leader.addFloor(floor, 40n);
  leader.addFloor(parseSnapshot('110:120:'), 50n);
  const joiner = new Marks();
  joiner.absorb(leader);
  assertEq(joiner.barrier, 50n, 'the barrier travelled');
  assertEq(joiner.prune(parseSnapshot('100:110:105')), 0, 'the later floor');
  assertEq(joiner.prune(parseSnapshot('110:120:')), 1, 'answered');
});
