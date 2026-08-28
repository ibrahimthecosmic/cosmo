// The per-table predicate trie (specs/subscription-index.md): a
// discrimination trie over registered equality conjuncts that routes one
// wire change to the registrations it might affect in O(paths touched)
// instead of O(registrations). The trie is a pure pre-filter with one proof
// obligation — its routed subset is a superset of the v1 matcher's
// candidates — and the unchanged `matchChange` then re-checks that subset,
// so the final fan-out is byte-identical to the flat index. Routing is pure
// map walks: no awaits, no SQL (the consumer-path constraint of
// specs/subscriptions.md).
import { normalizeEq } from './footprint.ts';
import {
  identityOf,
  oldValue,
  type TableInfo,
  type TableReg,
  type WireRowChange,
} from './matcher.ts';

interface TrieNode {
  /** Registrations that discriminate no further below this node. */
  members: Set<number>;
  /** Children keyed by `normalizeEq` canonical keys for this level's
   * discriminant column. */
  branches: Map<string, TrieNode>;
  /** Registrations with no equality conjunct on this level's column. */
  wildcard: TrieNode | undefined;
}

function newNode(): TrieNode {
  return { members: new Set(), branches: new Map(), wildcard: undefined };
}

/** The branch keys one change might live under at one column, or 'all'
 * (doubt — every branch). Per command (specs/subscription-index.md
 * "Routing a change"): insert reads the new row; delete reads the old image
 * where the identity makes it visible; update unions both sides. Any
 * unknowable side is 'all' — the trie may only ever over-route. */
function candidateKeys(
  info: TableInfo,
  identity: 'full' | ReadonlySet<string>,
  change: WireRowChange,
  column: string,
): ReadonlySet<string> | 'all' {
  const meta = info.byDbColumn.get(column);
  // deno-coverage-ignore-start -- discriminants come from registered
  // predicates whose columns extractEquality resolved against the same
  // artifact byDbColumn is built from, so this lookup cannot miss; kept
  // because "never under-invalidate" outranks dead-code hygiene (the
  // matcher.ts wire-doubt precedent).
  if (meta === undefined) return 'all'; // drifted column ⇒ doubt
  // deno-coverage-ignore-stop
  if (change.command === 'delete') {
    // The delivered row IS the old image (key columns only unless FULL).
    const visible = identity === 'full' || identity.has(column);
    const key = visible ? normalizeEq(meta, change.row?.[column]) : undefined;
    return key === undefined ? 'all' : new Set([key]);
  }
  const newKey = normalizeEq(meta, change.row?.[column]);
  if (newKey === undefined) return 'all'; // invisible / TOAST ⇒ doubt
  if (change.command === 'insert') return new Set([newKey]);
  // update: the row may have entered (new side) or left (old side) a
  // predicate's match set — both images' keys are candidates.
  const oldKey = normalizeEq(meta, oldValue(change, identity, column));
  return oldKey === undefined ? 'all' : new Set([newKey, oldKey]);
}

/** One table's registrations, indexed for routing. Rebuilt outright on any
 * registration change — registrations are few and rebuilds are
 * O(regs × discriminants × values). */
export class TableTrie {
  /** Source of truth; feeds rebuilds, truncate, and the bypass paths. */
  readonly regs = new Map<number, TableReg>();
  /** Equality-conjunct columns ordered by registration count descending,
   * name ascending — adaptive, affects cost only, never correctness. */
  private discriminants: string[] = [];
  private root = newNode();

  set(id: number, reg: TableReg): void {
    this.regs.set(id, reg);
    this.rebuild();
  }

  delete(id: number): void {
    if (this.regs.delete(id)) this.rebuild();
  }

  private rebuild(): void {
    const counts = new Map<string, number>();
    for (const reg of this.regs.values()) {
      if (reg.eq === null) continue;
      for (const pred of reg.eq) {
        counts.set(pred.column, (counts.get(pred.column) ?? 0) + 1);
      }
    }
    this.discriminants = [...counts.keys()].sort((a, b) =>
      counts.get(b)! - counts.get(a)! || (a < b ? -1 : 1)
    );
    this.root = newNode();
    for (const [id, reg] of this.regs) this.insert(id, reg);
  }

  private insert(id: number, reg: TableReg): void {
    if (reg.eq === null) {
      this.root.members.add(id);
      return;
    }
    const byColumn = new Map<string, ReadonlySet<string>>();
    for (const pred of reg.eq) {
      const existing = byColumn.get(pred.column);
      // deno-coverage-ignore-start -- duplicate conjuncts on one column are
      // unreachable from the typed surface (one `where` entry per prop);
      // handled because the trie must stay superset-safe for any TableReg:
      // conjuncts intersect (conjunction), and an empty intersection —
      // unsatisfiable when visible, a candidate only under doubt — keeps
      // the id at the level-1 floor where every change reaches it.
      if (existing !== undefined) {
        const merged = new Set<string>();
        for (const key of existing) if (pred.keys.has(key)) merged.add(key);
        if (merged.size === 0) {
          this.root.members.add(id);
          return;
        }
        byColumn.set(pred.column, merged);
        continue;
      }
      // deno-coverage-ignore-stop
      byColumn.set(pred.column, pred.keys);
    }
    let deepest = -1; // -1 (⇒ root membership) only for an unindexable reg
    for (let index = 0; index < this.discriminants.length; index++) {
      if (byColumn.has(this.discriminants[index])) deepest = index;
    }
    // Descend one level per discriminant through `deepest`, fanning out over
    // each constrained column's keys (an `in` duplicates membership), taking
    // the wildcard where unconstrained; store at the frontier — never
    // chaining trailing wildcards.
    let frontier: TrieNode[] = [this.root];
    for (let depth = 0; depth <= deepest; depth++) {
      const keys = byColumn.get(this.discriminants[depth]);
      const next: TrieNode[] = [];
      for (const node of frontier) {
        if (keys === undefined) {
          node.wildcard ??= newNode();
          next.push(node.wildcard);
          continue;
        }
        for (const key of keys) {
          let child = node.branches.get(key);
          if (child === undefined) {
            child = newNode();
            node.branches.set(key, child);
          }
          next.push(child);
        }
      }
      frontier = next;
    }
    for (const node of frontier) node.members.add(id);
  }

  /** The registrations one change might affect — a superset of what
   * `matchChange` will keep (the caller feeds the result to it for the
   * exact recheck). Bypasses to the full set on no-metadata tables and on
   * replica-identity drift, exactly where the matcher degrades to level 1
   * (it also owns the drift warning). */
  route(
    info: TableInfo | undefined,
    change: WireRowChange,
  ): ReadonlyMap<number, TableReg> {
    if (info === undefined) return this.regs;
    const identity = identityOf(info, change.relation);
    if (identity === 'drift') return this.regs;
    const keys = this.discriminants.map((column) =>
      candidateKeys(info, identity, change, column)
    );
    const routed = new Set<number>();
    this.collect(this.root, 0, keys, routed);
    if (routed.size === this.regs.size) return this.regs;
    const subset = new Map<number, TableReg>();
    for (const id of routed) subset.set(id, this.regs.get(id)!);
    return subset;
  }

  private collect(
    node: TrieNode,
    depth: number,
    keys: (ReadonlySet<string> | 'all')[],
    out: Set<number>,
  ): void {
    for (const id of node.members) out.add(id);
    if (node.branches.size > 0) {
      const candidates = keys[depth];
      if (candidates === 'all') {
        for (const child of node.branches.values()) {
          this.collect(child, depth + 1, keys, out);
        }
      } else {
        for (const key of candidates) {
          const child = node.branches.get(key);
          if (child !== undefined) this.collect(child, depth + 1, keys, out);
        }
      }
    }
    if (node.wildcard !== undefined) {
      this.collect(node.wildcard, depth + 1, keys, out);
    }
  }
}
