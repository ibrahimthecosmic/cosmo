// Preference and failback among a set of `--ha` relays (src/relay/
// preference.ts, specs/relay-ha.md "Preference and failback"): the pure
// decision logic, pinned without a clock or a database. The
// `application_name` round trip and what it rejects, the fold from sessions
// to peers (grouping, freshness, the walsender making `leading`, a peer
// whose health another role cannot read), and `decideRole` over every
// branch — a leader's failback and the three reasons it does not fire, a
// standby's wait, attempt, deferral and the deferral's bound.
import { test } from '../runtime.ts';
import { assert, assertEq } from './util.ts';
import {
  advertise,
  ADVERTISEMENT_LIKE,
  candidates,
  type Clock,
  decideRole,
  newInstance,
  parseAdvertisement,
  type Peer,
  type Self,
  type Session,
  slotTag,
  stillYielded,
  summarizePeers,
  type Timing,
} from '../../src/relay/preference.ts';
import { Relay, type RelayMetrics } from '../../src/relay/mod.ts';
import { renderPrometheus } from '../../src/relay/prometheus.ts';

const TIMING: Timing = { failbackAfterMs: 30_000, deferMs: 3000 };
const FRESH: Clock = { preferredSince: undefined, deferringSince: undefined };

/** A peer as a poll would have folded it. */
function peer(over: Partial<Peer> & { id: string }): Peer {
  return {
    priority: 0,
    role: 'standby',
    pids: [1],
    ageMs: 10,
    fresh: true,
    leading: false,
    readable: true,
    ...over,
  };
}

function self(over: Partial<Self> = {}): Self {
  return {
    role: 'standby',
    priority: 0,
    yieldedTo: new Set<string>(),
    ...over,
  };
}

test('relay preference: the advertisement round trip, and what it is not', () => {
  const id = newInstance();
  assert(/^[0-9a-f]{8}$/.test(id), `an 8-hex instance id: ${id}`);
  assert(newInstance() !== id, 'and a fresh one each time');

  // The slot is part of the advertisement: a set is the processes on one
  // slot, and pg_stat_activity is database-wide.
  const slot = slotTag('cosmo_relay_cosmo');
  assert(/^[0-9a-f]{8}$/.test(slot), `an 8-hex slot tag: ${slot}`);
  assertEq(
    slotTag('cosmo_relay_cosmo'),
    slot,
    'and it is a function of the name',
  );
  assert(
    slotTag('cosmo_relay_other') !== slot,
    'a different slot, a different tag',
  );

  for (
    const advertisement of [
      { role: 'leader' as const, priority: 5, slot, id: 'abcd1234' },
      { role: 'standby' as const, priority: 0, slot, id: '00000000' },
      { role: 'standby' as const, priority: -3, slot, id: 'ffffffff' },
    ]
  ) {
    const text = advertise(advertisement);
    assert(
      text.startsWith(ADVERTISEMENT_LIKE.slice(0, -1)),
      `the poll's LIKE pattern matches it: ${text}`,
    );
    // application_name is truncated at 63 bytes by the server, so the
    // widest advertisement has to fit inside it.
    assert(text.length <= 63, `${text.length} bytes: ${text}`);
    assertEq(parseAdvertisement(text), advertisement, `round trip: ${text}`);
  }
  assert(
    advertise({ role: 'standby', priority: -999999999, slot, id: 'abcd1234' })
      .length <= 63,
    'the widest priority still fits',
  );
  assertEq(
    advertise({
      role: 'standby',
      priority: 5,
      slot: '1a2b3c4d',
      id: 'abcd1234',
    }),
    'cosmo-relay standby p=5 s=1a2b3c4d id=abcd1234',
    'the wording an operator reads in pg_stat_activity',
  );

  // Anything else is not one of ours: an ordinary session, an older relay,
  // a truncated name, a hostile one.
  for (
    const garbage of [
      null,
      undefined,
      '',
      'psql',
      'postgres.js',
      'cosmo-relay',
      'cosmo-relay standby',
      'cosmo-relay standby p=5',
      'cosmo-relay standby p=5 id=abcd1234',
      'cosmo-relay standby p=5 s=1a2b3c4d id=xyz',
      'cosmo-relay standby p=5 s=zzzzzzzz id=abcd1234',
      'cosmo-relay standby p=5 s=1a2b3c4d id=abcd1234 extra',
      'cosmo-relay boss p=5 s=1a2b3c4d id=abcd1234',
      'cosmo-relay standby p=five s=1a2b3c4d id=abcd1234',
      'cosmo-relay standby p=1e3 s=1a2b3c4d id=abcd1234',
      'cosmo-relay standby p=1234567890 s=1a2b3c4d id=abcd1234',
      ' cosmo-relay standby p=5 s=1a2b3c4d id=abcd1234',
      'cosmo-relay standby p=5 s=1a2b3c4d id=ABCD1234',
    ]
  ) {
    assertEq(
      parseAdvertisement(garbage as string | null),
      null,
      `not an advertisement: ${JSON.stringify(garbage)}`,
    );
  }
  // A number is not a string, whatever a driver hands over.
  assertEq(parseAdvertisement(5 as unknown as string), null, 'not a string');
  // A later minor's trailing `key=value` fields are read past (B416): a
  // peer that adds one is still a peer across a rolling upgrade.
  for (
    const newer of [
      'cosmo-relay standby p=5 s=1a2b3c4d id=abcd1234 v=2',
      'cosmo-relay standby p=5 s=1a2b3c4d id=abcd1234 v=2 zone=eu1',
      'cosmo-relay standby p=5 s=1a2b3c4d id=abcd1234 x=',
    ]
  ) {
    assertEq(
      parseAdvertisement(newer),
      { role: 'standby', priority: 5, slot: '1a2b3c4d', id: 'abcd1234' },
      `a newer peer: ${newer}`,
    );
  }
  for (
    const malformed of [
      'cosmo-relay standby p=5 s=1a2b3c4d id=abcd1234 V=2',
      'cosmo-relay standby p=5 s=1a2b3c4d id=abcd1234  v=2',
      'cosmo-relay standby p=5 s=1a2b3c4d id=abcd1234 =2',
    ]
  ) {
    assertEq(parseAdvertisement(malformed), null, malformed);
  }
});

test('relay preference: sessions fold into peers', () => {
  const SLOT = slotTag('cosmo_relay_cosmo');
  const sessions: Session[] = [
    // This process's own two sessions — never a peer of itself.
    {
      pid: 10,
      name: advertise({
        role: 'leader',
        priority: 1,
        slot: SLOT,
        id: 'aaaaaaaa',
      }),
      ageMs: 5,
      readable: true,
    },
    {
      pid: 11,
      name: advertise({
        role: 'standby',
        priority: 1,
        slot: SLOT,
        id: 'aaaaaaaa',
      }),
      ageMs: 5,
      readable: true,
    },
    // One peer with two sessions: its walsender (the slot's active_pid)
    // and its probe. The leader label and the youngest age win.
    {
      pid: 20,
      name: advertise({
        role: 'leader',
        priority: 5,
        slot: SLOT,
        id: 'bbbbbbbb',
      }),
      ageMs: 9000,
      readable: true,
    },
    {
      pid: 21,
      name: advertise({
        role: 'standby',
        priority: 5,
        slot: SLOT,
        id: 'bbbbbbbb',
      }),
      ageMs: 40,
      readable: true,
    },
    // A standby polling normally.
    {
      pid: 30,
      name: advertise({
        role: 'standby',
        priority: 2,
        slot: SLOT,
        id: 'cccccccc',
      }),
      ageMs: 900,
      readable: true,
    },
    // A standby whose probe has not polled inside the bound.
    {
      pid: 40,
      name: advertise({
        role: 'standby',
        priority: 7,
        slot: SLOT,
        id: 'dddddddd',
      }),
      ageMs: 9001,
      readable: true,
    },
    // Another role's session: the name is public, the health is not.
    {
      pid: 50,
      name: advertise({
        role: 'standby',
        priority: 9,
        slot: SLOT,
        id: 'eeeeeeee',
      }),
      ageMs: null,
      readable: false,
    },
    // A same-role relay whose only session is still starting: Postgres
    // shows its name before its first state_change, and early enough not
    // even its role (B87). Readable, not yet fresh — never "another role".
    {
      pid: 52,
      name: advertise({
        role: 'standby',
        priority: 3,
        slot: SLOT,
        id: 'eeeeeef1',
      }),
      ageMs: null,
      readable: true,
    },
    {
      pid: 53,
      name: advertise({
        role: 'standby',
        priority: 3,
        slot: SLOT,
        id: 'eeeeeef2',
      }),
      ageMs: null,
      readable: null,
    },
    // A relay of another set, on another slot in the same database: seen
    // by the query (pg_stat_activity is database-wide) and no peer of
    // ours. Without this it would be deferred to, and handed a slot it was
    // never racing for.
    {
      pid: 55,
      name: advertise({
        role: 'leader',
        priority: 99,
        slot: slotTag('cosmo_relay_other'),
        id: '99999999',
      }),
      ageMs: 5,
      readable: true,
    },
    // Not a relay at all.
    { pid: 60, name: 'psql', ageMs: 3, readable: true },
  ];
  const peers = summarizePeers(sessions, 'aaaaaaaa', 20, 3000, SLOT);
  assertEq(
    peers.map((p) => p.id),
    ['bbbbbbbb', 'cccccccc', 'dddddddd', 'eeeeeeee', 'eeeeeef1', 'eeeeeef2'],
    'self, strangers and another slot left out, the rest by id',
  );
  const [b, c, d, e, starting, early] = peers;
  assertEq(b.pids, [20, 21], 'both its sessions');
  assertEq(b.leading, true, 'the slot names its walsender');
  assertEq(b.role, 'leader', 'the leader label wins over the probe label');
  assertEq(b.ageMs, 40, 'the youngest session is the freshness');
  assertEq(b.fresh, true, 'so it is fresh, though its walsender is old');
  assertEq(
    [c.fresh, c.leading, c.priority],
    [true, false, 2],
    'an ordinary standby',
  );
  assertEq(d.fresh, false, 'past the bound is not fresh');
  assertEq(
    [e.readable, e.fresh, e.priority],
    [false, false, 9],
    'unreadable health, priority still read',
  );
  assertEq(
    [starting.readable, starting.fresh, starting.ageMs],
    [true, false, null],
    'a starting session is readable, not yet fresh',
  );
  assertEq(
    [early.readable, early.fresh],
    [true, false],
    'a role not yet known is not taken for another role',
  );

  // The bound itself is inclusive: exactly at it is still fresh.
  const edge = summarizePeers(
    [{
      pid: 70,
      name: advertise({
        role: 'standby',
        priority: 1,
        slot: SLOT,
        id: 'ffffffff',
      }),
      ageMs: 3000,
      readable: true,
    }],
    'aaaaaaaa',
    null,
    3000,
    SLOT,
  );
  assertEq([edge[0].fresh, edge[0].ageMs], [true, 3000], 'at the bound');
  // A clock skew that makes now() precede state_change floors at zero.
  const skewed = summarizePeers(
    [{
      pid: 71,
      name: advertise({
        role: 'standby',
        priority: 1,
        slot: SLOT,
        id: 'ffffffff',
      }),
      ageMs: -5,
      readable: true,
    }],
    'aaaaaaaa',
    null,
    3000,
    SLOT,
  );
  assertEq(skewed[0].ageMs, 0, 'never negative');
  assertEq(summarizePeers([], 'aaaaaaaa', null, 3000, SLOT), [], 'nobody else');
});

test('relay preference: the candidates are healthy standbys that outrank', () => {
  const peers = [
    peer({ id: 'aaaaaaaa', priority: 9, leading: true }), // leads: not a candidate
    peer({ id: 'bbbbbbbb', priority: 5 }),
    peer({ id: 'cccccccc', priority: 7, fresh: false }), // stale
    peer({ id: 'dddddddd', priority: 1 }), // outranked by self
    peer({ id: 'eeeeeeee', priority: 3 }),
    peer({ id: 'ffffffff', priority: 3 }), // a tie, broken by id
  ];
  assertEq(
    candidates(self({ priority: 2 }), peers).map((p) => p.id),
    ['bbbbbbbb', 'eeeeeeee', 'ffffffff'],
    'best first, ties by id, the leader and the stale one out',
  );
  assertEq(
    candidates(self({ priority: 2, yieldedTo: new Set(['bbbbbbbb']) }), peers)
      .map((p) => p.id),
    ['eeeeeeee', 'ffffffff'],
    'the instance already yielded to is not offered the slot again',
  );
  // The tie-break is by id, whichever order the list arrives in — a set's
  // members see each other in whatever order pg_stat_activity returns.
  assertEq(
    candidates(self({ priority: 2 }), [...peers].reverse()).map((p) => p.id),
    ['bbbbbbbb', 'eeeeeeee', 'ffffffff'],
    'the same answer from the reversed list',
  );
  assertEq(
    candidates(self({ priority: 9 }), peers),
    [],
    'nobody outranks the top priority',
  );
  assertEq(
    candidates(self({ priority: 3 }), peers).map((p) => p.id),
    ['bbbbbbbb'],
    'strictly higher: an equal priority is no preference',
  );
});

test('relay preference: a leader hands over once a preferred standby stands', () => {
  const leader = self({ role: 'leader', priority: 1 });
  const preferred = [peer({ id: 'bbbbbbbb', priority: 5 })];

  // First sight starts the clock; the verdict is still to lead.
  let step = decideRole(leader, preferred, true, 1000, TIMING, FRESH);
  assertEq(step.verdict, { verdict: 'lead' }, 'not yet');
  assertEq(step.clock.preferredSince, 1000, 'the clock started');

  // Still inside the window.
  step = decideRole(leader, preferred, true, 30_999, TIMING, step.clock);
  assertEq(step.verdict, { verdict: 'lead' }, 'one millisecond short');
  assertEq(step.clock.preferredSince, 1000, 'the clock is not restarted');

  // At the window, it hands over.
  step = decideRole(leader, preferred, true, 31_000, TIMING, step.clock);
  assert(step.verdict.verdict === 'step-down', 'hands the slot over');
  assertEq(step.verdict.peer.id, 'bbbbbbbb', 'to the process that outranks it');
  assertEq(step.clock.preferredSince, undefined, 'and forgets the clock');
  assertEq(
    [...step.yieldedTo],
    ['bbbbbbbb'],
    'and remembers whom it handed to',
  );

  // A standby that goes away mid-wait clears the clock, so a later one
  // starts its own window rather than inheriting the first's.
  let gone = decideRole(leader, preferred, true, 1000, TIMING, FRESH);
  gone = decideRole(leader, [], true, 20_000, TIMING, gone.clock);
  assertEq(gone.verdict, { verdict: 'lead' }, 'nobody to yield to');
  assertEq(gone.clock.preferredSince, undefined, 'the wait is forgotten');
  gone = decideRole(leader, preferred, true, 21_000, TIMING, gone.clock);
  assertEq(gone.clock.preferredSince, 21_000, 'the next one waits its own');

  // The three reasons a leader does not hand over, at a time long past the
  // window: nobody above it, the peer is stale, the peer already leads
  // (it cannot: this process does), and failback disabled.
  for (
    const [what, peers, timing] of [
      ['nobody above it', [peer({ id: 'dddddddd', priority: 1 })], TIMING],
      ['an equal priority', [peer({ id: 'dddddddd', priority: 1 })], TIMING],
      [
        'a stale peer',
        [peer({ id: 'bbbbbbbb', priority: 5, fresh: false })],
        TIMING,
      ],
      [
        'failback disabled',
        [peer({ id: 'bbbbbbbb', priority: 5 })],
        { ...TIMING, failbackAfterMs: 0 },
      ],
    ] as const
  ) {
    const kept = decideRole(leader, peers, true, 1000, timing, FRESH);
    const later = decideRole(leader, peers, true, 999_000, timing, kept.clock);
    assertEq(later.verdict, { verdict: 'lead' }, `keeps the slot: ${what}`);
    assertEq(later.clock.preferredSince, undefined, `no clock: ${what}`);
  }

  // The instance it already yielded to is not offered the slot again,
  // however long it stands there (specs/relay-ha.md "Why this cannot
  // ping-pong", 3).
  const again = decideRole(
    self({ role: 'leader', priority: 1, yieldedTo: new Set(['bbbbbbbb']) }),
    preferred,
    true,
    999_000,
    TIMING,
    FRESH,
  );
  assertEq(again.verdict, { verdict: 'lead' }, 'one hand-over per instance');
});

test('relay preference: two stuck peers cost two hand-overs, then nothing', () => {
  // The memory has to be a **set**, not "the last one handed to". Two
  // higher-priority peers are up and neither can acquire — they lack
  // REPLICATION, say — and a leader polls once a second for ten minutes,
  // carrying `clock` and `yieldedTo` from one verdict to the next exactly
  // as the supervisor does. With one id, recording B un-excludes A: the
  // same loop hands the slot over 19 times, one every 31 s, and every
  // hand-over closes the connected apps. The set is exhausted after two.
  const a = peer({ id: 'aaaaaaaa', priority: 7 });
  const b = peer({ id: 'bbbbbbbb', priority: 5 });
  let clock: Clock = FRESH;
  let yieldedTo: ReadonlySet<string> = new Set();
  const handOvers: string[] = [];
  /** A leader's polls from `from` to `to`, a second apart, seeing `peers`.
   * It is modelled as leading throughout — re-acquiring the instant its
   * peer fails to — which is the fastest a real one could cycle. */
  const lead = (from: number, to: number, peers: readonly Peer[]) => {
    for (let now = from; now < to; now += 1000) {
      const out = decideRole(
        self({ role: 'leader', priority: 1, yieldedTo }),
        peers,
        true,
        now,
        TIMING,
        clock,
      );
      clock = out.clock;
      yieldedTo = out.yieldedTo;
      if (out.verdict.verdict === 'step-down') {
        handOvers.push(out.verdict.peer.id);
      }
    }
  };

  lead(0, 600_000, [a, b]);
  assertEq(
    handOvers,
    ['aaaaaaaa', 'bbbbbbbb'],
    'the best one, then the next-best, then nobody',
  );
  assertEq(
    candidates(self({ role: 'leader', priority: 1, yieldedTo }), [a, b]),
    [],
    'neither is a candidate any more',
  );

  // A peer that leaves and comes back is a fresh question: A's probe drops
  // out of one poll and reconnects under the same id. It is tried once
  // more; B, which never left, stays spent.
  lead(600_000, 601_000, [b]);
  assertEq([...yieldedTo], ['bbbbbbbb'], 'the one that left is forgotten');
  lead(601_000, 1_200_000, [a, b]);
  assertEq(
    handOvers,
    ['aaaaaaaa', 'bbbbbbbb', 'aaaaaaaa'],
    'one more hand-over, to the peer that came back, and only one',
  );
});

test('relay preference: a hand-over is forgotten when its peer leaves or leads', () => {
  const a = peer({ id: 'aaaaaaaa', priority: 7 });
  const b = peer({ id: 'bbbbbbbb', priority: 5 });
  const both = new Set(['aaaaaaaa', 'bbbbbbbb']);

  assertEq(
    [...stillYielded(both, [a, b])],
    ['aaaaaaaa', 'bbbbbbbb'],
    'both still standing by: both stay spent',
  );
  assertEq(
    [...stillYielded(both, [b])],
    ['bbbbbbbb'],
    'gone from the poll: forgotten, and the other is not re-armed',
  );
  assertEq(
    [...stillYielded(both, [{ ...a, leading: true }, b])],
    ['bbbbbbbb'],
    'took the slot after all: forgotten the same way',
  );
  assertEq(
    [...stillYielded(both, [{ ...a, fresh: false }, b])],
    ['aaaaaaaa', 'bbbbbbbb'],
    'stale but still there: still spent — it has not left',
  );
  assertEq(
    [...stillYielded(new Set(), [a, b])],
    [],
    'a peer is only ever spent by a hand-over',
  );
  assertEq(both.size, 2, "the caller's set is not touched");

  // A peer that took the slot is no candidate while it holds it, and once
  // this process leads again it is an ordinary one — it did take the slot
  // the last time it was offered it.
  assertEq(
    candidates(self({ role: 'leader', priority: 1 }), [
      { ...a, leading: true },
      b,
    ]).map((p) => p.id),
    ['bbbbbbbb'],
    'leading: not a candidate',
  );
  const after = stillYielded(both, [{ ...a, leading: true }, b]);
  assertEq(
    candidates(self({ role: 'leader', priority: 1, yieldedTo: after }), [a, b])
      .map((p) => p.id),
    ['aaaaaaaa'],
    'standing by again: a candidate like any other',
  );
});

test('relay preference: a standby waits, defers, and is not blocked forever', () => {
  const standby = self({ priority: 1 });
  const preferred = [peer({ id: 'bbbbbbbb', priority: 5 })];

  // The slot is held: nothing to decide, and no deferral is running.
  const held = decideRole(standby, preferred, true, 1000, TIMING, {
    preferredSince: undefined,
    deferringSince: 500,
  });
  assertEq(held.verdict, { verdict: 'wait' }, 'someone is streaming');
  assertEq(held.clock.deferringSince, undefined, 'the deferral is reset');

  // Free with nobody above it: take it.
  const free = decideRole(
    standby,
    [peer({ id: 'dddddddd', priority: 1 })],
    false,
    1000,
    TIMING,
    FRESH,
  );
  assertEq(
    free.verdict,
    { verdict: 'attempt' },
    'an equal priority does not defer',
  );

  // Free with a preferred standby present: leave it to them, bounded.
  let defer = decideRole(standby, preferred, false, 1000, TIMING, FRESH);
  assert(defer.verdict.verdict === 'defer', 'defers');
  assertEq(defer.verdict.peer.id, 'bbbbbbbb', 'to the preferred one');
  assertEq(defer.clock.deferringSince, 1000, 'the grace started');
  defer = decideRole(standby, preferred, false, 3999, TIMING, defer.clock);
  assertEq(defer.verdict.verdict, 'defer', 'still inside the grace');

  // The grace runs out: it attempts anyway, naming who did not take it.
  const spent = decideRole(
    standby,
    preferred,
    false,
    4000,
    TIMING,
    defer.clock,
  );
  assert(spent.verdict.verdict === 'attempt', 'attempts after the bound');
  assertEq(spent.verdict.exhausted?.id, 'bbbbbbbb', 'and says who did not');
  // …and keeps attempting while the slot stays free, rather than deferring
  // again — a preferred process that cannot take it must not block the set.
  const after = decideRole(
    standby,
    preferred,
    false,
    5000,
    TIMING,
    spent.clock,
  );
  assertEq(after.verdict.verdict, 'attempt', 'no second grace');

  // A preferred standby that dies during the grace costs nothing more: its
  // sessions leave pg_stat_activity, or go stale, and it stops counting.
  const dead = decideRole(standby, [], false, 2000, TIMING, defer.clock);
  assertEq(dead.verdict, { verdict: 'attempt' }, 'gone: take the slot');
  assertEq(dead.clock.deferringSince, undefined, 'and the grace is forgotten');
  const stale = decideRole(
    standby,
    [peer({ id: 'bbbbbbbb', priority: 5, fresh: false })],
    false,
    2000,
    TIMING,
    defer.clock,
  );
  assertEq(stale.verdict, { verdict: 'attempt' }, 'stale: take the slot');

  // A leader among the peers is not deferred to — it is not a candidate,
  // and the slot being free is that leader's business to lose.
  const leaving = decideRole(
    standby,
    [peer({ id: 'bbbbbbbb', priority: 5, leading: true })],
    false,
    2000,
    TIMING,
    FRESH,
  );
  assertEq(
    leaving.verdict,
    { verdict: 'attempt' },
    'a leader is not a candidate',
  );
});

test('relay preference: health, metrics and the exposition carry it', () => {
  const logs: string[] = [];
  const relay = new Relay({
    slot: 'cosmo_relay_test',
    token: null,
    replayBytes: 1 << 20,
    socketBytes: 1 << 20,
    instance: 'abcd1234',
    priority: 5,
    log: (line) => logs.push(line),
  });
  assertEq([relay.instance, relay.priority], ['abcd1234', 5], 'as configured');
  const peers = [peer({ id: 'bbbbbbbb', priority: 1, pids: [20] })];
  relay.observePeers(peers);
  relay.noteDeferral();
  relay.noteFailback();
  relay.noteFailback();

  const health = relay.route({
    method: 'GET',
    path: '/healthz',
    authorization: null,
    accept: null,
    protocols: [],
    upgrade: false,
  });
  assert(health.kind === 'response', 'a response');
  const body = JSON.parse(health.body);
  assertEq(body.priority, 5, 'the priority is on /healthz');
  assertEq(body.peers, peers, 'and so is the set it can see');

  const metrics = relay.metrics();
  assertEq(
    [metrics.instance, metrics.priority, metrics.failbacks, metrics.deferrals],
    ['abcd1234', 5, 2, 1],
    'the counters an operator watches',
  );
  assertEq(metrics.peers, peers, 'the peers, in full');

  // A relay given neither draws an id and stands at 0 — the default set,
  // which cannot tell that preference exists.
  const plain = new Relay({
    slot: 'cosmo_relay_test',
    token: null,
    replayBytes: 1 << 20,
    socketBytes: 1 << 20,
    log: () => {},
  });
  assert(/^[0-9a-f]{8}$/.test(plain.instance), 'an id was drawn');
  assertEq([plain.priority, plain.metrics().peers], [0, []], 'no preference');

  const doc = renderPrometheus(metrics as RelayMetrics);
  for (
    const line of [
      'cosmo_relay_priority 5',
      'cosmo_relay_peers 1',
      'cosmo_relay_failbacks_total 2',
      'cosmo_relay_deferrals_total 1',
    ]
  ) {
    assert(doc.includes(`\n${line}\n`), `missing ${line} in:\n${doc}`);
  }
  // A negative priority is a legitimate "never lead if anyone else can",
  // and the exposition must render it as a number, not drop the family.
  const spare = renderPrometheus({ ...metrics, priority: -3 } as RelayMetrics);
  assert(spare.includes('\ncosmo_relay_priority -3\n'), 'a negative priority');
});
