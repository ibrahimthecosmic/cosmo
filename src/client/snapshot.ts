// Refresh snapshots and mark sets (specs/subscriptions.md "The walker",
// "Redundant marks"): every live statement reports the MVCC snapshot it ran
// under (`pg_current_snapshot()`), and every stale mark that came from the
// replication stream carries its transaction's xid. A mark whose transaction
// was already visible to a refresh is redundant — that refresh's result
// already reflects it — so it is dropped instead of scheduling a rerun. The
// marks a refresh answers also decide whether a paginated refresh must
// re-count (specs/subscriptions.md "Count reuse"): a set of count-neutral
// marks cannot have moved the total.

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
export class Marks {
  /** xid → every mark of that transaction was count-neutral. */
  private readonly xids = new Map<number, boolean>();
  private anonymous = false;
  private anonymousNeutral = true;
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
  add(xid: number | null, neutral: boolean, lsn: bigint | null = null): void {
    if (xid === null) {
      this.anonymous = true;
      this.anonymousNeutral = this.anonymousNeutral && neutral;
      return;
    }
    this.xids.set(xid, (this.xids.get(xid) ?? true) && neutral);
    if (lsn === null) this.unproven = true;
    else if (this.lsn === null || lsn > this.lsn) this.lsn = lsn;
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

  /** An explicit ask: unconditional, count-moving, and answered by whichever
   * execution runs next — including one already in flight for the query's
   * share group (specs/subscription-index.md "Late joiners"). */
  ask(): void {
    this.asked = true;
  }

  get empty(): boolean {
    return !this.asked && !this.anonymous && this.xids.size === 0;
  }

  /** Every mark in the set is count-neutral (vacuously true when empty —
   * callers ask only about the marks a refresh answers, never an empty
   * set). */
  get neutral(): boolean {
    if (this.asked) return false;
    if (this.anonymous && !this.anonymousNeutral) return false;
    for (const neutral of this.xids.values()) {
      if (!neutral) return false;
    }
    return true;
  }

  /** Drop every wire mark whose transaction the snapshot saw; returns how
   * many were dropped. Anonymous marks have no transaction to test and
   * stay. */
  prune(snapshot: Snapshot): number {
    let dropped = 0;
    for (const xid of [...this.xids.keys()]) {
      if (visibleIn(snapshot, xid)) {
        this.xids.delete(xid);
        dropped++;
      }
    }
    return dropped;
  }

  /** Take on another set's marks that name a change — wire and anonymous;
   * an explicit ask is not a change and does not travel. Used when a query
   * joins an execution it did not choose: the marks it was refreshing for,
   * and the leader's mid-flight marks, all wait for that statement's
   * snapshot (specs/subscription-index.md "Late joiners"). */
  absorb(other: Marks): void {
    for (const [xid, neutral] of other.xids) this.add(xid, neutral, other.lsn);
    if (other.unproven) this.unproven = true;
    if (other.anonymous) this.add(null, other.anonymousNeutral);
  }
}
