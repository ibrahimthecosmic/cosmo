// Refresh snapshots and mark sets (specs/subscriptions.md "The walker",
// "Redundant marks"): every live statement reports the MVCC snapshot it ran
// under (`pg_current_snapshot()`), and every stale mark that came from the
// replication stream carries its transaction's xid. A mark whose transaction
// was already visible to a refresh is redundant — that refresh's result
// already reflects it — so it is dropped instead of scheduling a rerun. The
// marks a refresh answers also decide whether a paginated refresh must
// re-count (specs/subscriptions.md "Count reuse"): a set of count-neutral
// marks cannot have moved the total.

/** Union two key sets, where null means "a mark that named no row" and wins
 * — one unkeyable mark makes the whole set unkeyable. */
function merge(
  into: Set<string> | null,
  keys: ReadonlySet<string> | null,
): Set<string> | null {
  if (into === null || keys === null) return null;
  for (const key of keys) into.add(key);
  return into;
}

/** A parsed `pg_current_snapshot()`: 64-bit (epoch-qualified) xids. */
export interface Snapshot {
  xmin: bigint;
  xmax: bigint;
  /** Top-level transactions in progress at snapshot time, xmin ≤ x < xmax. */
  xip: ReadonlySet<bigint>;
}

/** Parse the text form `xmin:xmax:xip1,xip2,…` (the xip list may be empty). */
export function parseSnapshot(text: string): Snapshot {
  const [xmin, xmax, xips] = text.split(':');
  const xip = new Set<bigint>();
  if (xips !== undefined && xips.length > 0) {
    for (const part of xips.split(',')) xip.add(BigInt(part));
  }
  return { xmin: BigInt(xmin), xmax: BigInt(xmax), xip };
}

/** Whether a committed transaction (its 32-bit xid, as the replication
 * stream reports it) was visible to the snapshot: completed before the
 * snapshot was taken. The wire xid has no epoch; it is placed relative to
 * the snapshot's xmax by signed 32-bit distance (the same modular ordering
 * Postgres itself uses), so a transaction assigned after the snapshot reads
 * as ahead of xmax — not visible — and one from just before an epoch
 * boundary reads as behind it. */
export function visibleIn(snapshot: Snapshot, xid: number): boolean {
  const xmaxLow = Number(snapshot.xmax & 0xffffffffn);
  // (xid − xmaxLow) wrapped to a signed 32-bit integer: ≥ 0 ⇒ at or ahead
  // of xmax (assigned after the snapshot), < 0 ⇒ behind it.
  const distance = (xid - xmaxLow) | 0;
  if (distance >= 0) return false;
  const full = snapshot.xmax + BigInt(distance);
  if (full < snapshot.xmin) return true;
  return !snapshot.xip.has(full);
}

/** Whether a read under `snapshot` reflects every transaction that had
 * completed when `floor` was taken: none that `floor` saw is in progress
 * or yet to start for `snapshot`. An aborted transaction counts as
 * completed — the answer errs toward "not covered", which costs a refresh,
 * never a missed change. */
export function covers(snapshot: Snapshot, floor: Snapshot): boolean {
  for (const xid of snapshot.xip) {
    if (xid < floor.xmax && !floor.xip.has(xid)) return false;
  }
  // Transactions that started after `snapshot` and before `floor` must all
  // have been in progress at `floor` — at most as many as its xip holds.
  if (floor.xmax - snapshot.xmax > BigInt(floor.xip.size)) return false;
  for (let xid = snapshot.xmax; xid < floor.xmax; xid++) {
    if (!floor.xip.has(xid)) return false;
  }
  return true;
}

/** The strictest read barrier across a shared execution's participants
 * (specs/read-replicas.md "Live refreshes"): the highest commit LSN among
 * them, and null as soon as one of them has a cause replication never
 * reported. The riders finish over the leader's rows, so the one statement
 * must satisfy every requirement present. Empty (no participant at all) is
 * null: nothing to prove means nothing proven. */
export function mergeBarriers(
  barriers: Iterable<bigint | null>,
): bigint | null {
  let merged: bigint | null = null;
  for (const barrier of barriers) {
    if (barrier === null) return null;
    if (merged === null || barrier > merged) merged = barrier;
  }
  return merged;
}

/** The stale marks a live query has accumulated: by transaction for wire
 * marks (one entry per xid — a transaction touching a query through several
 * rows is one mark), an anonymous bucket for marks without a transaction
 * (self-writes, reconnect resets, matview refreshes), and the explicit ask
 * (initial run, `reload()`, `patch()`, navigation, a failed refresh's retry)
 * — the one mark any execution answers. Each mark records whether it was
 * count-neutral; the set is neutral only when every mark in it is. */
/** What one transaction's marks on a query amount to: whether all of them
 * were count-neutral, and — when every one of them named a row the refresh
 * could re-read alone — those rows' keys (specs/subscriptions.md "Keyed
 * refresh"). `keys: null` is a mark that named no row, which is what makes
 * the whole set unkeyable. */
interface MarkSet {
  neutral: boolean;
  keys: Set<string> | null;
}

export class Marks {
  /** xid → that transaction's marks on this query. */
  private readonly xids = new Map<number, MarkSet>();
  private anonymous = false;
  private anonymousNeutral = true;
  private anonymousKeys: Set<string> | null = new Set();
  /** The stream-start mark (B194): stale unless the answering snapshot
   * covers this one. Only the latest is kept — covering it covers every
   * earlier one. */
  private floor: Snapshot | null = null;
  private asked = false;
  /** The highest commit LSN among the wire marks (specs/read-replicas.md
   * "Live refreshes"); null before the first. */
  private lsn: bigint | null = null;
  /** A wire mark arrived without a commit LSN, so the set cannot be proven
   * replayed anywhere. */
  private unproven = false;

  /** `lsn` is the commit LSN of `xid`'s transaction, as the replication
   * stream reported it — omitted by every caller that has no transaction to
   * name, which is also every caller that has no LSN. */
  add(
    xid: number | null,
    neutral: boolean,
    lsn: bigint | null = null,
    keys: ReadonlySet<string> | null = null,
  ): void {
    if (xid === null) {
      this.anonymous = true;
      this.anonymousNeutral = this.anonymousNeutral && neutral;
      this.anonymousKeys = merge(this.anonymousKeys, keys);
      return;
    }
    const existing = this.xids.get(xid);
    if (existing === undefined) {
      this.xids.set(xid, {
        neutral,
        keys: keys === null ? null : new Set(keys),
      });
    } else {
      existing.neutral = existing.neutral && neutral;
      existing.keys = merge(existing.keys, keys);
    }
    if (lsn === null) this.unproven = true;
    else if (this.lsn === null || lsn > this.lsn) this.lsn = lsn;
  }

  /** The mark the first stream start places (B194): the query may have
   * missed a commit that `floor` saw, all of which precede `lsn` — so a
   * standby replayed past it holds them. Count-moving and unkeyable; a
   * refresh whose snapshot covers `floor` answers it (`prune`). */
  addFloor(floor: Snapshot, lsn: bigint): void {
    if (this.floor === null || floor.xmax > this.floor.xmax) {
      this.floor = floor;
    }
    if (this.lsn === null || lsn > this.lsn) this.lsn = lsn;
  }

  /** The read barrier of the marks a refresh answers (specs/read-replicas.md
   * "Live refreshes"): the highest commit LSN behind them, or null when the
   * set holds anything replication did not report — an anonymous mark
   * (self-write, reconnect reset, matview refresh) or an explicit ask. A
   * null barrier is not "no wait": it means no standby can be proven to
   * hold the change, so the refresh reads the primary. */
  get barrier(): bigint | null {
    if (this.asked || this.anonymous || this.unproven) return null;
    return this.lsn;
  }

  /** The rows every mark in this set named, or null when any of them named
   * none — a mark with no row (an insert, a delete, a truncate, a change on
   * an include table, a reconnect reset, an explicit ask) is what forces the
   * full statement (specs/subscriptions.md "Keyed refresh"). Null for an
   * empty set too: there is nothing to re-read. */
  get keyed(): string[] | null {
    if (this.asked || this.floor !== null) return null;
    const keys = new Set<string>();
    if (this.anonymous) {
      if (this.anonymousKeys === null) return null;
      for (const key of this.anonymousKeys) keys.add(key);
    }
    for (const set of this.xids.values()) {
      if (set.keys === null) return null;
      for (const key of set.keys) keys.add(key);
    }
    return keys.size === 0 ? null : [...keys];
  }

  /** An explicit ask: unconditional, count-moving, and answered by whichever
   * execution runs next — including one already in flight for the query's
   * share group (specs/subscription-index.md "Late joiners"). */
  ask(): void {
    this.asked = true;
  }

  get empty(): boolean {
    return !this.asked && !this.anonymous && this.floor === null &&
      this.xids.size === 0;
  }

  /** Every mark in the set is count-neutral (vacuously true when empty —
   * callers ask only about the marks a refresh answers, never an empty
   * set). */
  get neutral(): boolean {
    if (this.asked || this.floor !== null) return false;
    if (this.anonymous && !this.anonymousNeutral) return false;
    for (const set of this.xids.values()) {
      if (!set.neutral) return false;
    }
    return true;
  }

  /** Drop every wire mark whose transaction the snapshot saw, and a floor
   * it covers; returns how many were dropped. Anonymous marks have no
   * transaction to test and stay. `neutralOnly` is the refresh that carried its total forward rather
   * than recounting (specs/subscriptions.md "Count reuse"): its rows reflect
   * everything the snapshot saw, but its total reflects only the marks it
   * answered — so a count-moving mark it happened to see is NOT answered and
   * must survive to force the recount. */
  prune(snapshot: Snapshot, neutralOnly = false): number {
    let dropped = 0;
    for (const [xid, set] of [...this.xids]) {
      if (!visibleIn(snapshot, xid)) continue;
      if (neutralOnly && !set.neutral) continue;
      this.xids.delete(xid);
      dropped++;
    }
    if (this.floor !== null && !neutralOnly && covers(snapshot, this.floor)) {
      this.floor = null;
      dropped++;
    }
    return dropped;
  }

  /** Take on another set's marks that name a change — wire and anonymous;
   * an explicit ask is not a change and does not travel. Used when a query
   * joins an execution it did not choose: the marks it was refreshing for,
   * and the leader's mid-flight marks, all wait for that statement's
   * snapshot (specs/subscription-index.md "Late joiners"). */
  absorb(other: Marks): void {
    for (const [xid, set] of other.xids) {
      this.add(xid, set.neutral, other.lsn, set.keys);
    }
    if (other.floor !== null) this.addFloor(other.floor, other.lsn!);
    if (other.unproven) this.unproven = true;
    if (other.anonymous) {
      this.add(null, other.anonymousNeutral, null, other.anonymousKeys);
    }
  }
}
