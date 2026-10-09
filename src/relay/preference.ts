// Preference and failback among a set of `--ha` relays (specs/relay-ha.md
// "Preference and failback"): the pure half. Every relay advertises its role,
// priority and instance id in the `application_name` of the sessions it
// already holds — the probe connection and, while leading, the walsender —
// so `pg_stat_activity` is the membership list and the slot's `active_pid`
// says who is streaming. This module encodes and parses that advertisement,
// folds the sessions into peers, and decides what a process should do next
// from plain values, so the unit suite can pin every rule without a clock or
// a database. The supervisor in src/cli/relay.ts owns the query and the
// timers.

export type Role = 'leader' | 'standby';

export interface Advertisement {
  role: Role;
  priority: number;
  /** A fingerprint of the slot this process is for (`slotTag`): a set is
   * the processes on **one** slot, and `pg_stat_activity` is database-wide,
   * so the slot has to be part of what makes a session a peer. */
  slot: string;
  /** The instance id, drawn at start (`newInstance`). */
  id: string;
}

const PREFIX = 'cosmo-relay ';
/** The pattern every `cosmo-relay …` session must match to count. The whole
 * advertisement stays inside `application_name`'s 63 bytes: 55 at the
 * widest priority, which `config.ts#MAX_PRIORITY` bounds to the nine digits
 * parsed here (B417). Trailing ` key=value` fields are a later minor's
 * (B416, docs/compatibility.md "Between processes"): a peer that adds one
 * is still a peer, and this release reads past what it does not know. */
const ADVERTISEMENT =
  /^cosmo-relay (leader|standby) p=(-?\d{1,9}) s=([0-9a-f]{8}) id=([0-9a-f]{8})(?: [a-z][a-z0-9]*=[^ ]*)*$/;

/** The `LIKE` pattern the poll filters `pg_stat_activity` with. */
export const ADVERTISEMENT_LIKE = `${PREFIX}%`;

/** An 8-hex instance id: unique enough across the hosts a set spans, where
 * an OS pid is not — and the e2e runs a whole set in one process. */
export function newInstance(): string {
  return crypto.randomUUID().replaceAll('-', '').slice(0, 8);
}

/** A slot name as 8 hex characters (FNV-1a). The name itself is up to 63
 * characters, which would not fit beside the rest, and a fingerprint is all
 * this needs: it separates two sets sharing a database, which the guide
 * already tells operators not to confuse. */
export function slotTag(slot: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < slot.length; i++) {
    hash ^= slot.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

export function advertise(advertisement: Advertisement): string {
  return `${PREFIX}${advertisement.role} p=${advertisement.priority} s=${advertisement.slot} id=${advertisement.id}`;
}

/** The advertisement a session carries, or null for anything that is not
 * one — an ordinary `psql`, an older relay, garbage. */
export function parseAdvertisement(
  name: string | null | undefined,
): Advertisement | null {
  if (typeof name !== 'string') return null;
  const match = ADVERTISEMENT.exec(name);
  if (match === null) return null;
  return {
    role: match[1] as Role,
    priority: Number(match[2]),
    slot: match[3],
    id: match[4],
  };
}

/** One row of the poll's peer column: a session whose `application_name`
 * begins with the prefix. `ageMs` is `now() - state_change` on the server,
 * null when this process's role may not read it (another role's session)
 * **or** when the session is still starting: Postgres shows a new session's
 * `application_name` before its first `state_change`. `readable` is the
 * server's permission rule applied to the session's role — false for
 * another role, null while the role is not yet known (a session that early
 * shows no `usesysid` either) — so a null age alone never reads as a role
 * mismatch. */
export interface Session {
  pid: number;
  name: string | null;
  ageMs: number | null;
  readable: boolean | null;
}

/** Another relay of the set, as this process sees it. */
export interface Peer {
  id: string;
  priority: number;
  /** The role it advertises — informational; `leading` is the verdict. */
  role: Role;
  /** Every session it holds, walsender included. */
  pids: number[];
  /** The youngest session's age, null when none is readable. */
  ageMs: number | null;
  /** Its probe polled within the staleness bound: it can take the slot. */
  fresh: boolean;
  /** One of its sessions is the slot's walsender. */
  leading: boolean;
  /** Its health is visible to this process (same role, or
   * pg_read_all_stats); false is the inert case the log warns about. A
   * peer still starting is readable, just not yet fresh. */
  readable: boolean;
}

/** Fold the poll's sessions into peers: those on **this** slot, grouped by
 * instance id, this process's own sessions left out, `leading` from the
 * slot's `active_pid` and `fresh` from the youngest readable age.
 *
 * The slot filter is not a detail. `pg_stat_activity` is database-wide, so
 * a second set on a second slot in the same database is visible here — and
 * without the filter a relay would defer to, and hand its slot to, a
 * process that was never racing it for anything. */
export function summarizePeers(
  sessions: readonly Session[],
  self: string,
  activePid: number | null,
  staleAfterMs: number,
  slot: string,
): Peer[] {
  const peers = new Map<string, Peer>();
  for (const session of sessions) {
    const seen = parseAdvertisement(session.name);
    if (seen === null || seen.id === self || seen.slot !== slot) continue;
    const age = session.ageMs === null ? null : Math.max(0, session.ageMs);
    let peer = peers.get(seen.id);
    if (peer === undefined) {
      peer = {
        id: seen.id,
        priority: seen.priority,
        role: seen.role,
        pids: [],
        ageMs: null,
        fresh: false,
        leading: false,
        readable: false,
      };
      peers.set(seen.id, peer);
    }
    peer.pids.push(session.pid);
    if (session.pid === activePid) peer.leading = true;
    // The walsender advertises `leader` from its startup packet; the probe
    // re-labels itself every poll. Either way the leader label wins, and
    // the freshest session's number is the one an operator wants.
    if (seen.role === 'leader') peer.role = 'leader';
    if (age !== null || session.readable !== false) peer.readable = true;
    if (age !== null && (peer.ageMs === null || age < peer.ageMs)) {
      peer.ageMs = age;
    }
  }
  for (const peer of peers.values()) {
    peer.fresh = peer.ageMs !== null && peer.ageMs <= staleAfterMs;
  }
  return [...peers.values()].sort((a, b) => a.id < b.id ? -1 : 1);
}

export interface Self {
  role: Role;
  priority: number;
  /** Every instance this process has handed the slot to and which did not
   * take it (specs/relay-ha.md "Why this cannot ping-pong", 3). A **set**,
   * not the last one: with two stuck peers a single memory would alternate
   * between them, un-excluding the first each time it recorded the second,
   * and hand the slot over for ever at one outage per failback period. The
   * caller carries it from one `decideRole` to the next. */
  yieldedTo: ReadonlySet<string>;
}

/** The hand-overs still in force after a poll. An instance leaves the set
 * when it is gone from the poll (a restart is a new id anyway) or leads —
 * it took the slot after all. Either way that peer is a fresh question next
 * time, and each is decided on its own, so one coming back does not re-arm
 * the others. */
export function stillYielded(
  yieldedTo: ReadonlySet<string>,
  peers: readonly Peer[],
): ReadonlySet<string> {
  const kept = new Set<string>();
  for (const peer of peers) {
    if (yieldedTo.has(peer.id) && !peer.leading) kept.add(peer.id);
  }
  return kept;
}

export interface Timing {
  /** How long a healthier-placed standby must stand before a leader hands
   * over; 0 disables failback. */
  failbackAfterMs: number;
  /** How long a standby defers a free slot to a preferred peer before it
   * attempts anyway. */
  deferMs: number;
}

/** The decision's memory between polls: when a preferred standby was first
 * seen (leader), and when this standby first deferred (standby). */
export interface Clock {
  preferredSince: number | undefined;
  deferringSince: number | undefined;
}

export type Verdict =
  /** Leader: nothing to do. */
  | { verdict: 'lead' }
  /** Leader: hand the slot to `peer` through the step-down path. */
  | { verdict: 'step-down'; peer: Peer }
  /** Standby: the slot is held. */
  | { verdict: 'wait' }
  /** Standby: the slot is free — take it. `exhausted` names the preferred
   * peer that did not take it inside the deferral grace, if any. */
  | { verdict: 'attempt'; exhausted?: Peer }
  /** Standby: the slot is free but `peer` should have it; leave it alone. */
  | { verdict: 'defer'; peer: Peer };

/** The healthy standbys that outrank `self` and have not already been
 * handed the slot in vain, best first. When every one of them is in
 * `yieldedTo` this is empty, and a leader keeps serving rather than
 * cycling through processes that cannot take over. */
export function candidates(self: Self, peers: readonly Peer[]): Peer[] {
  return peers
    .filter((peer) =>
      peer.fresh && !peer.leading && peer.priority > self.priority &&
      !self.yieldedTo.has(peer.id)
    )
    .sort((a, b) => b.priority - a.priority || (a.id < b.id ? -1 : 1));
}

/** What this process should do about the slot, given what it sees, and
 * what to remember until the next poll: the clock, and `yieldedTo` — kept
 * by `stillYielded`, and on a hand-over grown by the peer handed to. The
 * caller carries both and adds nothing, so the whole "once per instance"
 * rule is here, where the unit suite pins it. */
export function decideRole(
  self: Self,
  peers: readonly Peer[],
  slotHeld: boolean,
  now: number,
  timing: Timing,
  clock: Clock,
): { verdict: Verdict; clock: Clock; yieldedTo: ReadonlySet<string> } {
  const decided = decide(self, peers, slotHeld, now, timing, clock);
  const yieldedTo = stillYielded(self.yieldedTo, peers);
  return {
    ...decided,
    yieldedTo: decided.verdict.verdict === 'step-down'
      ? new Set([...yieldedTo, decided.verdict.peer.id])
      : yieldedTo,
  };
}

function decide(
  self: Self,
  peers: readonly Peer[],
  slotHeld: boolean,
  now: number,
  timing: Timing,
  clock: Clock,
): { verdict: Verdict; clock: Clock } {
  const preferred = candidates(self, peers)[0];
  if (self.role === 'leader') {
    if (preferred === undefined || timing.failbackAfterMs === 0) {
      return {
        verdict: { verdict: 'lead' },
        clock: { ...clock, preferredSince: undefined },
      };
    }
    const since = clock.preferredSince ?? now;
    if (now - since >= timing.failbackAfterMs) {
      return {
        verdict: { verdict: 'step-down', peer: preferred },
        clock: { ...clock, preferredSince: undefined },
      };
    }
    return {
      verdict: { verdict: 'lead' },
      clock: { ...clock, preferredSince: since },
    };
  }
  if (slotHeld) {
    return {
      verdict: { verdict: 'wait' },
      clock: { ...clock, deferringSince: undefined },
    };
  }
  if (preferred === undefined) {
    return {
      verdict: { verdict: 'attempt' },
      clock: { ...clock, deferringSince: undefined },
    };
  }
  const since = clock.deferringSince ?? now;
  // The grace runs once per free period: exhausted, the standby keeps
  // attempting while the slot stays free rather than deferring again.
  if (now - since >= timing.deferMs) {
    return {
      verdict: { verdict: 'attempt', exhausted: preferred },
      clock: { ...clock, deferringSince: since },
    };
  }
  return {
    verdict: { verdict: 'defer', peer: preferred },
    clock: { ...clock, deferringSince: since },
  };
}
