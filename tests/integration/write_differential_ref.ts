// The reference model of the randomized write differential
// (write_differential_test.ts, B290): an in-memory interpreter of the
// documented nested-write semantics (specs/mutations.md) over the test's
// six-table schema. Filters see the pre-call snapshot; two ops reaching one
// row refuse (B123) unless one only links an existing join row beside an
// update (B291) or both are entries of one listed op (B296); FK actions
// apply at statement end; a failed call changes nothing.
// deno-lint-ignore-file no-explicit-any
export type Row = Record<string, any>;
export type State = Record<string, Row[]>;

export const TABLES = [
  'author',
  'profile',
  'post',
  'label',
  'postLabel',
  'comment',
] as const;
export const PK: Record<string, string[]> = {
  author: ['id'],
  profile: ['id'],
  post: ['id'],
  label: ['id'],
  postLabel: ['postId', 'labelId'],
  comment: ['id'],
};
export const UNIQUES: Record<string, string[][]> = {
  author: [['id'], ['email']],
  profile: [['id'], ['authorId']],
  post: [['id'], ['slug']],
  label: [['id'], ['name']],
  postLabel: [['postId', 'labelId']],
  comment: [['id']],
};
export const DEFAULTS: Record<string, Row> = {
  author: { score: 0, tags: [] },
  profile: { bio: '', authorId: null },
  post: { views: 0, authorId: null },
  label: {},
  postLabel: { pinned: false },
  comment: { authorId: null },
};
export const NOTNULL: Record<string, string[]> = {
  author: ['email', 'name'],
  profile: [],
  post: ['slug', 'title'],
  label: ['name'],
  postLabel: ['postId', 'labelId'],
  comment: ['postId', 'body'],
};

// Relations: hasMany / hasOne / belongsTo by `fk`, or through a join table
// (`through`, its `mine` and `theirs` columns).
export const RELS: Record<string, Record<string, any>> = {
  author: {
    Posts: { kind: 'hasMany', target: 'post', fk: 'authorId', nullable: true },
    Comments: {
      kind: 'hasMany',
      target: 'comment',
      fk: 'authorId',
      nullable: true,
    },
    Profile: {
      kind: 'hasOne',
      target: 'profile',
      fk: 'authorId',
      nullable: true,
    },
  },
  profile: {
    Author: {
      kind: 'belongsTo',
      target: 'author',
      fk: 'authorId',
      nullable: true,
    },
  },
  post: {
    Author: {
      kind: 'belongsTo',
      target: 'author',
      fk: 'authorId',
      nullable: true,
    },
    Comments: {
      kind: 'hasMany',
      target: 'comment',
      fk: 'postId',
      nullable: false,
    },
    LabelsViaPostLabel: {
      kind: 'through',
      target: 'label',
      through: 'postLabel',
      mine: 'postId',
      theirs: 'labelId',
    },
  },
  label: {
    PostsViaPostLabel: {
      kind: 'through',
      target: 'post',
      through: 'postLabel',
      mine: 'labelId',
      theirs: 'postId',
    },
  },
  comment: {
    Post: { kind: 'belongsTo', target: 'post', fk: 'postId', nullable: false },
    Author: {
      kind: 'belongsTo',
      target: 'author',
      fk: 'authorId',
      nullable: true,
    },
  },
  postLabel: {},
};
// FK actions when a parent row is deleted: [childTable, fk, action]
const ON_DELETE: Record<string, [string, string, 'cascade' | 'setNull'][]> = {
  author: [
    ['profile', 'authorId', 'cascade'],
    ['post', 'authorId', 'setNull'],
    ['comment', 'authorId', 'setNull'],
  ],
  post: [['postLabel', 'postId', 'cascade'], ['comment', 'postId', 'cascade']],
  label: [['postLabel', 'labelId', 'cascade']],
  profile: [],
  postLabel: [],
  comment: [],
};

type RefKind =
  | 'NotFound'
  | 'Unique'
  | 'NotNull'
  | 'Overlap'
  | 'FK'
  | 'Refused';
export class RefError extends Error {
  // Erasable syntax only (CLAUDE.md): Node strips types, and a parameter
  // property is not a type.
  kind: RefKind;
  constructor(kind: RefKind, msg: string) {
    super(`${kind}: ${msg}`);
    this.kind = kind;
  }
}

export const clone = (s: State): State => structuredClone(s);
export const keyOf = (table: string, row: Row) =>
  PK[table].map((k) => row[k]).join('|');

// ---------------------------------------------------------------- where
function cmp(a: any, b: any): number {
  if (typeof a === 'string') return a < b ? -1 : a > b ? 1 : 0; // C collation in the probe DB
  return a - b;
}
function scalarOp(v: any, cond: any): boolean | null {
  if (cond === null || typeof cond !== 'object' || Array.isArray(cond)) {
    return v === null ? null : eqv(v, cond);
  }
  let out: boolean | null = true;
  const and = (b: boolean | null) => {
    if (out === false || b === false) out = false;
    else if (out === null || b === null) out = null;
  };
  for (const [op, arg] of Object.entries(cond)) {
    if (op === 'isNull') {
      and((v === null) === arg);
      continue;
    }
    if (v === null) {
      and(null);
      continue;
    }
    switch (op) {
      case 'eq':
        and(eqv(v, arg));
        break;
      case 'neq':
        and(!eqv(v, arg));
        break;
      case 'in':
        and((arg as any[]).some((x) => eqv(v, x)));
        break;
      case 'notIn':
        and(!(arg as any[]).some((x) => eqv(v, x)));
        break;
      case 'lt':
        and(cmp(v, arg) < 0);
        break;
      case 'lte':
        and(cmp(v, arg) <= 0);
        break;
      case 'gt':
        and(cmp(v, arg) > 0);
        break;
      case 'gte':
        and(cmp(v, arg) >= 0);
        break;
      case 'contains':
        and(
          Array.isArray(v)
            ? (arg as any[]).every((x) => v.includes(x))
            : v.includes(arg),
        );
        break;
      case 'overlap':
        and((arg as any[]).some((x) => v.includes(x)));
        break;
      case 'startsWith':
        and(v.startsWith(arg));
        break;
      case 'endsWith':
        and(v.endsWith(arg));
        break;
      default:
        throw new Error(`ref: op ${op}`);
    }
  }
  return out;
}
function eqv(a: any, b: any) {
  return JSON.stringify(a) === JSON.stringify(b);
}
/** Three-valued where. */
export function evalWhere(
  st: State,
  table: string,
  row: Row,
  where: any,
): boolean | null {
  if (where === undefined) return true;
  let out: boolean | null = true;
  const and = (b: boolean | null) => {
    if (out === false || b === false) out = false;
    else if (out === null || b === null) out = null;
  };
  for (const [k, cond] of Object.entries(where)) {
    if (k === 'AND') {
      for (const w of [cond].flat()) and(evalWhere(st, table, row, w));
    } else if (k === 'OR') {
      let o: boolean | null = false;
      for (const w of [cond].flat() as any[]) {
        const r = evalWhere(st, table, row, w);
        if (r === true) o = true;
        else if (r === null && o === false) o = null;
      }
      and(o);
    } else if (k === 'NOT') {
      const r = evalWhere(st, table, row, cond);
      and(r === null ? null : !r);
    } else if (RELS[table][k]) {
      const rel = RELS[table][k];
      const c = cond as any;
      if (rel.kind === 'belongsTo') {
        const parent = st[rel.target].find((p) => p.id === row[rel.fk]);
        and(
          parent === undefined ? false : evalWhere(st, rel.target, parent, c),
        );
      } else if (rel.kind === 'hasOne') {
        const child = st[rel.target].find((p) => p[rel.fk] === row.id);
        and(child === undefined ? false : evalWhere(st, rel.target, child, c));
      } else {
        const kids = related(st, table, row, k);
        if (c.some !== undefined) {
          and(kids.some((r) => evalWhere(st, rel.target, r, c.some) === true));
        }
        if (c.none !== undefined) {
          and(!kids.some((r) => evalWhere(st, rel.target, r, c.none) === true));
        }
        if (c.every !== undefined) {
          and(
            kids.every((r) => evalWhere(st, rel.target, r, c.every) === true),
          );
        }
      }
    } else {
      and(scalarOp(row[k], cond));
    }
  }
  return out;
}
export function related(
  st: State,
  table: string,
  row: Row,
  prop: string,
): Row[] {
  const rel = RELS[table][prop];
  if (rel.kind === 'hasMany' || rel.kind === 'hasOne') {
    return st[rel.target].filter((r) => r[rel.fk] === row.id);
  }
  if (rel.kind === 'belongsTo') {
    return st[rel.target].filter((r) => r.id === row[rel.fk]);
  }
  const ids = new Set(
    st[rel.through].filter((j) => j[rel.mine] === row.id).map((j) =>
      j[rel.theirs]
    ),
  );
  return st[rel.target].filter((r) => ids.has(r.id));
}
export function findUnique(
  st: State,
  table: string,
  where: Row,
): Row | undefined {
  const hits = st[table].filter((r) =>
    Object.entries(where).every(([k, v]) => eqv(r[k], v))
  );
  if (hits.length > 1) throw new Error('ref: unique matched many');
  return hits[0];
}

// ---------------------------------------------------------------- writes
/** The write log of one statement: existing rows each op touches. */
type Kind = 'write' | 'delete' | 'link';
let groups = 0;
export const group = () => ++groups;
class Tx {
  touched = new Map<string, { label: string; kind: Kind; group?: number }[]>();
  st: State;
  snap: State;
  constructor(st: State, snap: State) {
    this.st = st;
    this.snap = snap;
  }
  touch(
    table: string,
    row: Row,
    label: string,
    kind: Kind = 'write',
    group?: number,
  ) {
    const k = `${table}|${keyOf(table, row)}`;
    const prev = this.touched.get(k) ?? [];
    for (const p of prev) {
      if (group !== undefined && p.group === group) continue;
      if (
        (p.kind === 'link' || kind === 'link') &&
        !(p.kind === 'delete' || kind === 'delete')
      ) continue;
      throw new RefError('Overlap', `${p.label} and ${label} on ${k}`);
    }
    prev.push({ label, kind, group });
    this.touched.set(k, prev);
  }
  /** The live row matching a snapshot row (by key). */
  live(table: string, snapRow: Row): Row | undefined {
    const k = keyOf(table, snapRow);
    return this.st[table].find((r) => keyOf(table, r) === k);
  }
}

function checkUniques(st: State, table: string, row: Row) {
  for (const cols of UNIQUES[table]) {
    if (cols.some((c) => row[c] === null || row[c] === undefined)) continue;
    const clash = st[table].some((r) =>
      r !== row && cols.every((c) => eqv(r[c], row[c]))
    );
    if (clash) throw new RefError('Unique', `${table}(${cols})`);
  }
}
function checkNotNull(table: string, row: Row) {
  for (const c of NOTNULL[table]) {
    if (row[c] === null || row[c] === undefined) {
      throw new RefError('NotNull', `${table}.${c}`);
    }
  }
}

function applyScalars(table: string, row: Row, data: Row) {
  for (const [k, v] of Object.entries(data)) {
    if (RELS[table][k]) continue;
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      if ('increment' in v) row[k] += v.increment;
      else if ('decrement' in v) row[k] -= v.decrement;
      else if ('multiply' in v) row[k] *= v.multiply;
      else if ('push' in v || 'remove' in v || 'set' in v) {
        let list: any[] = 'set' in v ? [...v.set] : [...row[k]];
        if ('remove' in v) {
          list = list.filter((x) => ![v.remove].flat().includes(x));
        }
        if ('push' in v) list.push(...[v.push].flat());
        row[k] = list;
      } else throw new Error(`ref: update op ${JSON.stringify(v)}`);
    } else row[k] = v;
  }
}

/** Insert a row (with nested relation ops of a create payload). Returns the
 * inserted row, or undefined when skipDuplicates swallowed it. */
export function create(
  tx: Tx,
  table: string,
  data: Row,
  fixed: Row = {},
  skipDup = false,
): Row | undefined {
  const row: Row = { ...DEFAULTS[table] };
  if (skipDup) {
    for (const [k, v] of Object.entries(data)) {
      if (RELS[table][k]?.kind === 'belongsTo' && (v as any).create) {
        throw new RefError(
          'Refused',
          `${table}.${k} create under skipDuplicates`,
        );
      }
    }
  }
  // belongsTo ops resolve first (the parent must exist before the child).
  for (const [k, v] of Object.entries(data)) {
    const rel = RELS[table][k];
    if (rel?.kind !== 'belongsTo') continue;
    const op = v as any;
    let parent: Row | undefined;
    if (op.connect) {
      parent = findUnique(tx.snap, rel.target, op.connect.where);
      if (parent === undefined) {
        if (!op.connect.create) {
          throw new RefError('NotFound', `${table}.${k} connect`);
        }
        parent = create(tx, rel.target, op.connect.create);
      }
    } else if (op.create) {
      parent = create(tx, rel.target, op.create);
    }
    row[rel.fk] = parent!.id;
  }
  for (const [k, v] of Object.entries(data)) {
    if (!RELS[table][k]) row[k] = structuredClone(v);
  }
  Object.assign(row, fixed);
  checkNotNull(table, row);
  try {
    checkUniques(tx.st, table, row);
  } catch (e) {
    if (skipDup && e instanceof RefError) return undefined;
    throw e;
  }
  tx.st[table].push(row);
  for (const [k, v] of Object.entries(data)) {
    const rel = RELS[table][k];
    if (!rel || rel.kind === 'belongsTo') continue;
    nested(tx, table, row, k, v as any);
  }
  return row;
}

function setFk(
  tx: Tx,
  table: string,
  snapRow: Row,
  fk: string,
  value: any,
  label: string,
  nullable: boolean,
  group?: number,
) {
  tx.touch(table, snapRow, label, 'write', group);
  const row = tx.live(table, snapRow);
  if (row === undefined) return;
  if (value === null && !nullable) {
    throw new RefError('NotNull', `${table}.${fk}`);
  }
  row[fk] = value;
  checkUniques(tx.st, table, row);
}

function deleteRow(tx: Tx, table: string, snapRow: Row, label: string) {
  tx.touch(table, snapRow, label, 'delete');
  const row = tx.live(table, snapRow);
  if (row === undefined) return;
  tx.st[table] = tx.st[table].filter((r) => r !== row);
  for (const [child, fk, action] of ON_DELETE[table]) {
    for (const c of tx.st[child].filter((r) => r[fk] === row.id)) {
      if (action === 'cascade') {
        // FK actions run at statement end; they don't count as payload ops.
        tx.st[child] = tx.st[child].filter((r) => r !== c);
        for (const [gc, gfk, ga] of ON_DELETE[child]) {
          for (const g of tx.st[gc].filter((r) => r[gfk] === c.id)) {
            if (ga === 'cascade') tx.st[gc] = tx.st[gc].filter((r) => r !== g);
            else g[gfk] = null;
          }
        }
      } else c[fk] = null;
    }
  }
}

/** One relation op block under `row` (live row of `table`). */
function nested(
  tx: Tx,
  table: string,
  row: Row,
  prop: string,
  op: any,
) {
  const rel = RELS[table][prop];
  const label = (verb: string) => `${table}.${prop}.${verb}`;
  const snapRow = tx.snap[table].find((r) =>
    keyOf(table, r) === keyOf(table, row)
  );
  const snapKids = snapRow ? related(tx.snap, table, snapRow, prop) : [];
  if (rel.kind === 'hasMany' || rel.kind === 'hasOne') {
    const list = rel.kind === 'hasMany';
    if (op.set !== undefined) {
      const targets = (op.set as Row[]).map((w) => {
        const t = findUnique(tx.snap, rel.target, w);
        if (!t) throw new RefError('NotFound', label('set'));
        return t;
      });
      const keep = new Set(targets.map((t) => keyOf(rel.target, t)));
      for (const k of snapKids) {
        if (!keep.has(keyOf(rel.target, k))) {
          setFk(tx, rel.target, k, rel.fk, null, label('set'), rel.nullable);
        }
      }
      const g = group();
      for (const t of targets) {
        setFk(tx, rel.target, t, rel.fk, row.id, label('set'), rel.nullable, g);
      }
    }
    if (op.disconnect !== undefined) {
      for (
        const k of snapKids.filter((k) =>
          evalWhere(tx.snap, rel.target, k, op.disconnect) === true
        )
      ) {
        setFk(
          tx,
          rel.target,
          k,
          rel.fk,
          null,
          label('disconnect'),
          rel.nullable,
        );
      }
    }
    if (op.connect !== undefined) {
      const wheres = [op.connect.where].flat();
      const creates = op.connect.create === undefined
        ? []
        : [op.connect.create].flat();
      const g = group();
      wheres.forEach((w: Row, i: number) => {
        const t = findUnique(tx.snap, rel.target, w);
        if (t) {
          setFk(
            tx,
            rel.target,
            t,
            rel.fk,
            row.id,
            label('connect'),
            rel.nullable,
            creates[i] ? undefined : g,
          );
        } else if (creates[i]) {
          create(tx, rel.target, creates[i], { [rel.fk]: row.id });
        } else throw new RefError('NotFound', label('connect'));
      });
    }
    if (op.create !== undefined) {
      if (list) {
        for (const d of op.create.data) {
          create(
            tx,
            rel.target,
            d,
            { [rel.fk]: row.id },
            !!op.create.skipDuplicates,
          );
        }
      } else create(tx, rel.target, op.create, { [rel.fk]: row.id });
    }
    if (op.update !== undefined) {
      const where = list ? op.update.where : undefined;
      const data = list ? op.update.data : op.update;
      const hits = snapKids.filter((k) =>
        evalWhere(tx.snap, rel.target, k, where) === true
      );
      if (!list && hits.length === 0) {
        throw new RefError('NotFound', label('update'));
      }
      for (const h of hits) {
        tx.touch(rel.target, h, label('update'));
        const live = tx.live(rel.target, h);
        if (!live) continue;
        applyScalars(rel.target, live, data);
        checkNotNull(rel.target, live);
        checkUniques(tx.st, rel.target, live);
      }
    }
    if (op.delete !== undefined) {
      for (
        const k of snapKids.filter((k) =>
          evalWhere(tx.snap, rel.target, k, op.delete) === true
        )
      ) {
        deleteRow(tx, rel.target, k, label('delete'));
      }
    }
    return;
  }
  if (rel.kind === 'belongsTo') {
    // update payload: connect / create / bare update.
    if (op.connect) {
      let parent = findUnique(tx.snap, rel.target, op.connect.where);
      if (!parent) {
        if (!op.connect.create) {
          throw new RefError('NotFound', label('connect'));
        }
        parent = create(tx, rel.target, op.connect.create);
      }
      row[rel.fk] = parent!.id;
    } else if (op.create) {
      row[rel.fk] = create(tx, rel.target, op.create)!.id;
    } else {
      const parent = snapRow &&
        tx.snap[rel.target].find((p) => p.id === snapRow[rel.fk]);
      if (!parent) throw new RefError('NotFound', label('update'));
      tx.touch(rel.target, parent, label('update'));
      const live = tx.live(rel.target, parent)!;
      applyScalars(rel.target, live, op);
      checkUniques(tx.st, rel.target, live);
    }
    return;
  }
  // through
  const myJoins = snapRow
    ? tx.snap[rel.through].filter((j) => j[rel.mine] === snapRow.id)
    : [];
  const insertJoin = (
    targetId: number,
    join: Row | undefined,
    onConflictNothing: boolean,
    link?: { label: string; group?: number },
  ) => {
    const j: Row = {
      ...DEFAULTS[rel.through],
      ...(join ?? {}),
      [rel.mine]: row.id,
      [rel.theirs]: targetId,
    };
    if (link) {
      const old = tx.snap[rel.through].find((x) =>
        keyOf(rel.through, x) === keyOf(rel.through, j)
      );
      if (old) tx.touch(rel.through, old, link.label, 'link', link.group);
    }
    const exists = tx.st[rel.through].some((x) =>
      keyOf(rel.through, x) === keyOf(rel.through, j)
    );
    if (exists) {
      if (onConflictNothing) return;
      throw new RefError('Unique', `${rel.through} join`);
    }
    tx.st[rel.through].push(j);
  };
  if (op.set !== undefined) {
    const targets = (op.set as Row[]).map((w) => {
      const t = findUnique(tx.snap, rel.target, w);
      if (!t) throw new RefError('NotFound', label('set'));
      return t;
    });
    const keep = new Set(targets.map((t) => t.id));
    const g = group();
    for (const j of myJoins.filter((j) => !keep.has(j[rel.theirs]))) {
      tx.touch(rel.through, j, label('set'), 'delete', g);
      tx.st[rel.through] = tx.st[rel.through].filter((x) =>
        keyOf(rel.through, x) !== keyOf(rel.through, j)
      );
    }
    for (const t of targets) {
      insertJoin(t.id, undefined, true, { label: label('set'), group: g });
    }
  }
  if (op.disconnect !== undefined) {
    for (const j of myJoins) {
      const t = tx.snap[rel.target].find((r) => r.id === j[rel.theirs])!;
      if (evalWhere(tx.snap, rel.target, t, op.disconnect) !== true) continue;
      tx.touch(rel.through, j, label('disconnect'), 'delete');
      tx.st[rel.through] = tx.st[rel.through].filter((x) =>
        keyOf(rel.through, x) !== keyOf(rel.through, j)
      );
    }
  }
  if (op.connect !== undefined) {
    const wheres = [op.connect.where].flat();
    const creates = op.connect.create === undefined
      ? []
      : [op.connect.create].flat();
    const g = group();
    wheres.forEach((w: Row, i: number) => {
      const t = findUnique(tx.snap, rel.target, w);
      if (t) {
        insertJoin(t.id, undefined, true, {
          label: label('connect'),
          group: g,
        });
      } else if (creates[i]) {
        const made = create(tx, rel.target, creates[i].relation)!;
        insertJoin(made.id, creates[i].join, false);
      } else throw new RefError('NotFound', label('connect'));
    });
  }
  if (op.create !== undefined) {
    const elements = op.create.data ?? [op.create];
    for (const e of elements) {
      const made = create(
        tx,
        rel.target,
        e.relation,
        {},
        !!op.create.skipDuplicates,
      );
      if (made) insertJoin(made.id, e.join, !!op.create.skipDuplicates);
    }
  }
  if (op.update !== undefined) {
    const reach = snapKids.filter((k) =>
      evalWhere(tx.snap, rel.target, k, op.update.where) === true
    );
    // An empty `relation` writes nothing, so it overlaps nothing: cosmo
    // sees no write there and a `delete` beside it is no conflict (B327).
    const writes = Object.values(op.update.data.relation ?? {}).some((v) =>
      v !== undefined
    );
    for (const h of reach) {
      if (writes) tx.touch(rel.target, h, label('update'));
      applyScalars(
        rel.target,
        tx.live(rel.target, h)!,
        op.update.data.relation,
      );
      checkUniques(tx.st, rel.target, tx.live(rel.target, h)!);
      if (op.update.data.join) {
        const j = myJoins.find((j) => j[rel.theirs] === h.id)!;
        tx.touch(rel.through, j, label('update'));
        applyScalars(
          rel.through,
          tx.live(rel.through, j)!,
          op.update.data.join,
        );
      }
    }
  }
  if (op.delete !== undefined) {
    for (
      const k of snapKids.filter((k) =>
        evalWhere(tx.snap, rel.target, k, op.delete) === true
      )
    ) {
      const j = myJoins.find((j) => j[rel.theirs] === k.id)!;
      tx.touch(rel.through, j, label('delete'), 'delete');
      deleteRow(tx, rel.target, k, label('delete'));
    }
  }
}

function fkMix(table: string, data: Row) {
  for (const [k, v] of Object.entries(data)) {
    const rel = RELS[table][k];
    if (rel?.kind === 'belongsTo' && data[rel.fk] !== undefined) {
      throw new RefError('Refused', `${table} ${rel.fk} beside ${k}`);
    }
    if (
      rel?.kind === 'belongsTo' && !(v as any).connect && !(v as any).create
    ) fkMix(rel.target, v as Row);
  }
}
function updateRoot(tx: Tx, table: string, snapRow: Row, data: Row) {
  fkMix(table, data);
  tx.touch(table, snapRow, `${table}.update`);
  const row = tx.live(table, snapRow)!;
  applyScalars(table, row, data);
  checkNotNull(table, row);
  checkUniques(tx.st, table, row);
  for (const [k, v] of Object.entries(data)) {
    if (RELS[table][k]) nested(tx, table, row, k, v);
  }
  return row;
}

/** B290's refusal over a whole create payload, as cosmo makes it while
 * compiling: a row of a `skipDuplicates` create may be skipped, so a
 * belongsTo create inside it is refused. `create` checks the rows it
 * inserts; this walks the rows a branch that never runs would have. */
function skipDuplicatesScan(table: string, data: Row, skipDup = false) {
  for (const [k, v] of Object.entries(data ?? {})) {
    const rel = RELS[table][k];
    if (rel === undefined || v === undefined) continue;
    const op = v as any;
    if (rel.kind === 'belongsTo') {
      if (op.create) {
        if (skipDup) {
          throw new RefError(
            'Refused',
            `${table}.${k} create under skipDuplicates`,
          );
        }
        skipDuplicatesScan(rel.target, op.create);
      }
      if (op.connect?.create) skipDuplicatesScan(rel.target, op.connect.create);
      continue;
    }
    const through = rel.kind === 'through';
    const rows = (elements: any[]) =>
      elements.map((e) => through ? e.relation : e);
    if (op.create !== undefined) {
      const list = rel.kind !== 'hasOne';
      const elements = list ? (op.create.data ?? [op.create]) : [op.create];
      for (const d of rows(elements)) {
        skipDuplicatesScan(rel.target, d, list && !!op.create.skipDuplicates);
      }
    }
    if (op.connect?.create !== undefined) {
      for (const d of rows([op.connect.create].flat())) {
        skipDuplicatesScan(rel.target, d);
      }
    }
  }
}

/** Apply one top-level call. Returns the new state and the expected count
 * (bulk) / key (singular). Throws RefError for an expected failure. */
function apply0(
  st0: State,
  table: string,
  verb: string,
  args: any,
): { st: State; count?: number; key?: Row } {
  const tx = new Tx(clone(st0), st0);
  switch (verb) {
    case 'create': {
      const row = create(tx, table, args.data)!;
      return { st: tx.st, key: pick(table, row) };
    }
    case 'update': {
      const hit = findUnique(st0, table, args.where);
      if (!hit) throw new RefError('NotFound', `${table}.update`);
      const row = updateRoot(tx, table, hit, args.data);
      return { st: tx.st, key: pick(table, row) };
    }
    case 'upsert': {
      fkMix(table, args.update);
      // B290's refusal is static: cosmo refuses the create branch's payload
      // whichever branch runs (B327).
      skipDuplicatesScan(table, args.create);
      const hit = findUnique(st0, table, args.where);
      const row = hit
        ? updateRoot(tx, table, hit, args.update)
        : create(tx, table, args.create)!;
      return { st: tx.st, key: pick(table, row) };
    }
    case 'delete': {
      const hit = findUnique(st0, table, args.where);
      if (!hit) throw new RefError('NotFound', `${table}.delete`);
      deleteRow(tx, table, hit, `${table}.delete`);
      return { st: tx.st, key: pick(table, hit) };
    }
    case 'updateMany': {
      const hits = st0[table].filter((r) =>
        evalWhere(st0, table, r, args.where) === true
      );
      for (const h of hits) {
        const row = tx.live(table, h)!;
        applyScalars(table, row, args.data);
        checkNotNull(table, row);
      }
      for (const h of hits) checkUniques(tx.st, table, tx.live(table, h)!);
      return { st: tx.st, count: hits.length };
    }
    case 'deleteMany': {
      const hits = st0[table].filter((r) =>
        evalWhere(st0, table, r, args.where) === true
      );
      for (const h of hits) deleteRow(tx, table, h, `${table}.deleteMany`);
      return { st: tx.st, count: hits.length };
    }
    case 'createMany': {
      let n = 0;
      for (const d of args.data) {
        if (create(tx, table, d, {}, !!args.skipDuplicates)) n++;
      }
      return { st: tx.st, count: n };
    }
  }
  throw new Error(`ref: verb ${verb}`);
}
const FKS: [string, string, string][] = [
  ['profile', 'authorId', 'author'],
  ['post', 'authorId', 'author'],
  ['postLabel', 'postId', 'post'],
  ['postLabel', 'labelId', 'label'],
  ['comment', 'postId', 'post'],
  ['comment', 'authorId', 'author'],
];
function invariants(st: State) {
  for (const t of TABLES) {
    for (const r of st[t]) {
      checkNotNull(t, r);
      checkUniques(st, t, r);
    }
  }
  for (const [t, fk, parent] of FKS) {
    for (const r of st[t]) {
      if (r[fk] !== null && !st[parent].some((p) => p.id === r[fk])) {
        throw new RefError('FK', `${t}.${fk}`);
      }
    }
  }
}
const pick = (table: string, row: Row) =>
  Object.fromEntries(PK[table].map((k) => [k, row[k]]));

export function apply(st0: State, table: string, verb: string, args: any) {
  const out = apply0(st0, table, verb, args);
  invariants(out.st);
  return out;
}
