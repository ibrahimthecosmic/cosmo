// Share-group unit suite (src/client/share.ts): the canonical query
// serialization, scope/key derivation, superset-query construction and
// payload projection behind shared refreshes (specs/subscription-index.md
// "Shared refreshes"). Engine scheduling (beginRide/endRide) and the
// leader/rider flow are e2e territory — live_test.ts.
import { test } from '../runtime.ts';
import { assert, assertEq, model } from './util.ts';
import {
  canonical,
  projectRow,
  scopeOf,
  shareKey,
  type ShareMember,
  ShareRegistry,
  type ShareScope,
} from '../../src/client/share.ts';

type Rec = Record<string, unknown>;

// The projectionless prop set: `secret` is Hidden, so it is absent here as
// it is absent from every default projection (specs/hidden-columns.md).
const USER_DEFAULTS = [
  'id',
  'email',
  'name',
  'age',
  'active',
  'role',
  'tags',
  'profile',
  'createdAt',
];

function member(id: number, query: Rec): ShareMember {
  return {
    id,
    query,
    epoch: 0,
    scope: { mode: 'exact' },
    rideFinish: () => Promise.resolve(),
    rideError: () => {},
  };
}

test('share: canonical is total, sorted, and tag-typed', () => {
  assertEq(
    canonical({ b: 1, a: 'x', skipped: undefined }),
    '{"a":"x","b":n:1}',
    'sorted keys, undefined entries skipped',
  );
  assertEq(
    canonical({ a: { in: [1, 2n, true, null] } }),
    '{"a":{"in":[n:1,big:2,b:true,null]}}',
    'arrays keep order, scalars tag their type',
  );
  assertEq(
    canonical({ at: new Date(1700000000000) }),
    '{"at":date:1700000000000}',
    'dates key on epoch ms',
  );
  assertEq(
    canonical(new Uint8Array([0, 15, 255])),
    'bytes:000fff',
    'bytes hex-encode',
  );
  assertEq(canonical([]), '[]', 'empty array');
  assertEq(
    canonical({ a: 1 }) === canonical({ a: 2 }),
    false,
    'values differentiate',
  );
  assertEq(canonical(() => 1), undefined, 'functions are unshareable');
  assertEq(
    canonical([() => 1]),
    undefined,
    'unshareable propagates from arrays',
  );
  assertEq(
    canonical({ f: () => 1 }),
    undefined,
    'unshareable propagates from objects',
  );
  const cycle: Rec = {};
  cycle.self = cycle;
  assertEq(canonical(cycle), undefined, 'cycles are unshareable');
});

test('share: scopeOf classifies projections', () => {
  const user = model('user');
  const sel = scopeOf(user, 'findOne', {
    where: { id: 1 },
    select: { id: true, name: true },
  });
  assert(sel.mode === 'union', 'simple select unions');
  assertEq(sel.select, true, 'select-mode flagged');
  assertEq([...sel.props].sort(), ['id', 'name'], 'props are the selection');
  assertEq([...sel.keep].sort(), ['id', 'name'], 'keep equals props');

  assertEq(
    scopeOf(user, 'findOne', { select: { id: true, posts: true } }).mode,
    'exact',
    'relation keys fold the projection into the key',
  );
  assertEq(
    scopeOf(user, 'findOne', { select: { _count: true } }).mode,
    'exact',
    '_count folds',
  );
  assertEq(
    scopeOf(user, 'findOne', { select: { id: { args: 1 } } }).mode,
    'exact',
    'args-bearing entries fold',
  );
  assertEq(
    scopeOf(user, 'findOne', { select: { id: true }, omit: { name: true } })
      .mode,
    'exact',
    'select+omit together is exotic — folds',
  );
  assertEq(
    scopeOf(user, 'count', { where: { id: 1 } }).mode,
    'exact',
    'count has no free projection',
  );

  const omitted = scopeOf(user, 'list', {
    omit: { profile: true },
    include: { posts: true },
  });
  assert(omitted.mode === 'union', 'simple omit unions');
  assertEq(omitted.select, false, 'omit-mode flagged');
  assertEq(
    [...omitted.props].sort(),
    USER_DEFAULTS.filter((p) => p !== 'profile').sort(),
    'props are the defaults minus the omit',
  );
  assertEq(omitted.keep.has('posts'), true, 'keep spans include keys');
  assertEq(omitted.keep.has('profile'), false, 'keep drops the omitted prop');
  assertEq(
    omitted.props.has('secret'),
    false,
    'a projectionless member never carries a hidden column',
  );
  // Selecting it is a member fact like any other prop: the superset carries
  // it, and only that member keeps it.
  const selected = scopeOf(user, 'list', {
    select: { id: true, secret: true },
  });
  assert(selected.mode === 'union', 'selecting a hidden column still unions');
  assertEq([...selected.props].sort(), ['id', 'secret'], 'props hold it');

  assertEq(
    scopeOf(user, 'list', { omit: { name: false } }).mode,
    'exact',
    'non-true omit entries fold',
  );
});

test('share: keys coalesce row-shape twins and separate the rest', () => {
  const user = model('user');
  const keyOf = (query: Rec) =>
    shareKey(user, 'findOne', query, scopeOf(user, 'findOne', query));

  const base = keyOf({ where: { id: 1 }, subscribe: true });
  assertEq(
    base,
    keyOf({ subscribe: { throttle: 50 }, where: { id: 1 } }),
    'field order and the subscribe knob never split a group',
  );
  assertEq(
    base,
    keyOf({ where: { id: 1 }, select: { name: true }, subscribe: true }),
    'scalar projections ride outside the key (tier 2)',
  );
  // A signal is the member's own lifetime (specs/cancellation.md), not
  // part of the query a group shares.
  assertEq(
    base,
    keyOf({
      where: { id: 1 },
      subscribe: true,
      signal: new AbortController().signal,
    }),
    'a signal never splits a group',
  );
  assert(
    base !== keyOf({ where: { id: 2 }, subscribe: true }),
    'where values split',
  );
  assert(
    base !== undefined && base.includes('|findOne|'),
    'kind is part of the key',
  );

  const rel = (select: Rec) => keyOf({ where: { id: 1 }, select });
  assert(
    rel({ id: true, posts: true }) !== rel({ name: true, posts: true }),
    'exact scopes fold the projection verbatim',
  );
});

test('share: groups build union supersets and flag projection needs', () => {
  const registry = new ShareRegistry();
  const user = model('user');
  const narrow = member(1, {
    where: { age: 30 },
    select: { id: true, name: true },
    subscribe: true,
  });
  const wide = member(2, {
    where: { age: 30 },
    select: { email: true, id: true },
    subscribe: true,
  });
  const group = registry.join(user, 'findOne', narrow);
  assertEq(
    registry.join(user, 'findOne', wide),
    group,
    'tier-2 twins share a group',
  );
  const superset = group.supersetQuery();
  assertEq(
    superset.select,
    { email: true, id: true, name: true },
    'superset select is the sorted union',
  );
  assertEq(superset.where, { age: 30 }, 'base query carries over');
  assertEq(
    [...group.props!].sort(),
    ['email', 'id', 'name'],
    'the union is what a late joiner must be covered by',
  );
  assertEq(group.needsProjection(narrow), true, 'narrow member strips email');
  assertEq(group.needsProjection(wide), true, 'wide member strips name');

  registry.leave(group, 2);
  assertEq(
    group.needsProjection(narrow),
    false,
    'a lone member is already exact-shape',
  );

  // A projectionless member widens the union to the full default set.
  const bare = member(3, { where: { age: 30 }, subscribe: true });
  registry.join(user, 'findOne', bare);
  const widened = group.supersetQuery();
  assertEq(
    Object.keys(widened.select as Rec).length,
    USER_DEFAULTS.length,
    'select-union spans the defaults when a bare member joins',
  );
  assertEq(group.needsProjection(bare), false, 'bare member keeps everything');
  assertEq(group.needsProjection(narrow), true, 'narrow member still strips');
});

test('share: omit-mode groups intersect omits', () => {
  const registry = new ShareRegistry();
  const user = model('user');
  const a = member(1, { omit: { profile: true, name: true }, subscribe: true });
  const b = member(2, { omit: { profile: true, age: true }, subscribe: true });
  const group = registry.join(user, 'list', a);
  registry.join(user, 'list', b);
  assertEq(
    group.supersetQuery().omit,
    { profile: true },
    'only commonly-omitted props stay omitted',
  );
  assertEq(group.needsProjection(a), true, 'a must strip name back out');

  const c = member(3, { omit: { age: true }, subscribe: true });
  registry.join(user, 'list', c);
  assertEq(
    group.supersetQuery().omit,
    undefined,
    'an empty intersection drops the omit',
  );
});

test('share: exact groups run any member query verbatim', () => {
  const registry = new ShareRegistry();
  const user = model('user');
  const query = { where: { active: true }, subscribe: true };
  const a = member(1, { ...query });
  const group = registry.join(user, 'count', a);
  assertEq(group.supersetQuery(), a.query, 'exact superset is the query');
  assertEq(group.needsProjection(a), false, 'exact members never project');
  registry.leave(group, 1);
  assertEq(
    registry.join(user, 'count', member(4, { ...query })) === group,
    false,
    'empty groups are dropped from the registry',
  );
});

test('share: unshareable queries get a group of one', () => {
  const registry = new ShareRegistry();
  const user = model('user');
  const odd = () => ({
    where: { profile: { eq: { f: () => 1 } } },
    subscribe: true,
  });
  const a = registry.join(user, 'findOne', member(1, odd()));
  const b = registry.join(user, 'findOne', member(2, odd()));
  assert(a !== b, 'identical unserializable queries still never share');
});

test('share: projectRow strips to the keep set', () => {
  const keep = new Set(['id', 'posts']);
  assertEq(
    projectRow({ id: 1, name: 'x', posts: [{ id: 2 }] }, keep),
    { id: 1, posts: [{ id: 2 }] },
    'extras stripped, include props kept',
  );
  assertEq(projectRow(null, keep), null, 'null rows pass through');
});

test('share: scope type narrows', () => {
  // Compile-time sanity that ShareScope discriminates on mode.
  const scope: ShareScope = { mode: 'exact' };
  assertEq(scope.mode, 'exact', 'exact scope');
});
