// The randomized write differential (B290, the sixteenth assessment round):
// seeded random `create` / `update` / `upsert` / `delete` / `createMany` /
// `updateMany` / `deleteMany` calls carrying every nested op over six tables
// that cover every relation kind, each checked against the reference model
// in write_differential_ref.ts — the database state, the returned row and
// its includes, the error class, and that a failed call changed nothing.
// The round's isolated shapes are pinned first, one step each: the writes
// under a half of a payload that does not run (B290), through-relation ops
// on one join row (B291), a foreign key beside its relation (B295) and a
// listed connect naming one row twice (B296).
//
// CI runs seeds 1–8 at 150 calls. `COSMO_DIFF_SEEDS=<from>-<to>` and
// `COSMO_DIFF_OPS=<n>` widen a local run (B327): round 18 ran 200 more seeds
// at 300–400 calls, which first needed the reference's two gaps closed.
// deno-lint-ignore-file no-explicit-any
import { test } from '../runtime.ts';
import { rmSync } from 'node:fs';
import process from 'node:process';
import postgres from 'postgres';
import { createClient } from '../../src/mod.ts';
import * as E from '../../src/client/errors.ts';
import { generateFixtureArtifacts, withDatabase } from './util.ts';
import { assertSame, assertThrows } from './asserts.ts';
import {
  apply,
  evalWhere,
  PK,
  RefError,
  related,
  RELS,
  type Row,
  type State,
  TABLES,
} from './write_differential_ref.ts';

const SCHEMA = `
create table author (
  id serial primary key,
  email text not null unique,
  name text not null,
  score int not null default 0,
  tags text[] not null default '{}'
);
create table profile (
  id serial primary key,
  author_id int unique references author(id) on delete cascade,
  bio text not null default ''
);
create table post (
  id serial primary key,
  slug text not null unique,
  title text not null,
  author_id int references author(id) on delete set null,
  views int not null default 0
);
create table label (
  id serial primary key,
  name text not null unique
);
create table post_label (
  post_id int not null references post(id) on delete cascade,
  label_id int not null references label(id) on delete cascade,
  pinned boolean not null default false,
  primary key (post_id, label_id)
);
create table comment (
  id serial primary key,
  post_id int not null references post(id) on delete cascade,
  author_id int references author(id) on delete set null,
  body text not null
);
`;

const entry = (importSource: string) => `
import type { ModelEntry } from '${importSource}';
import type {
  AuthorBase,
  CommentBase,
  LabelBase,
  PostBase,
  PostLabelBase,
  ProfileBase,
} from './models.base.ts';
export interface Author extends AuthorBase {}
export interface Comment extends CommentBase {}
export interface Label extends LabelBase {}
export interface Post extends PostBase {}
export interface PostLabel extends PostLabelBase {}
export interface Profile extends ProfileBase {}
export type Models = {
  author: ModelEntry<Author>;
  comment: ModelEntry<Comment>;
  label: ModelEntry<Label>;
  post: ModelEntry<Post>;
  postLabel: ModelEntry<PostLabel>;
  profile: ModelEntry<Profile>;
};
`;

const SEED = `
  insert into author (id, email, name, score, tags) values
    (1,'a1@x','Ann',3,'{red}'),(2,'a2@x','Bob',0,'{}'),(3,'a3@x','Cy',7,'{red,blue}'),(4,'a4@x','Di',1,'{blue}');
  insert into profile (id, author_id, bio) values (1,1,'ann bio'),(2,3,'cy bio'),(3,null,'orphan');
  insert into post (id, slug, title, author_id, views) values
    (1,'s1','Hello',1,10),(2,'s2','World',1,0),(3,'s3','Third',2,5),(4,'s4','Fourth',null,2),(5,'s5','Fifth',3,0);
  insert into label (id, name) values (1,'l1'),(2,'l2'),(3,'l3'),(4,'l4');
  insert into post_label (post_id, label_id, pinned) values (1,1,true),(1,2,false),(2,2,false),(3,3,true),(5,1,false);
  insert into comment (id, post_id, author_id, body) values
    (1,1,2,'nice'),(2,1,3,'meh'),(3,2,null,'anon'),(4,3,1,'ok'),(5,5,1,'great'),(6,5,4,'spam');
`;

const COLS: Record<string, [string, string][]> = {
  author: [['id', 'id'], ['email', 'email'], ['name', 'name'], [
    'score',
    'score',
  ], ['tags', 'tags']],
  profile: [['id', 'id'], ['author_id', 'authorId'], ['bio', 'bio']],
  post: [['id', 'id'], ['slug', 'slug'], ['title', 'title'], [
    'author_id',
    'authorId',
  ], ['views', 'views']],
  label: [['id', 'id'], ['name', 'name']],
  postLabel: [['post_id', 'postId'], ['label_id', 'labelId'], [
    'pinned',
    'pinned',
  ]],
  comment: [['id', 'id'], ['post_id', 'postId'], ['author_id', 'authorId'], [
    'body',
    'body',
  ]],
};
const SQL_TABLE: Record<string, string> = { postLabel: 'post_label' };

function cmpKey(table: string, a: Row, b: Row): number {
  for (const k of PK[table]) if (a[k] !== b[k]) return a[k] - b[k];
  return 0;
}
function norm(st: State): Record<string, string[]> {
  return Object.fromEntries(
    TABLES.map((t) => [
      t,
      [...st[t]].sort((a, b) => cmpKey(t, a, b)).map((r) =>
        JSON.stringify(r, Object.keys(r).sort())
      ),
    ]),
  );
}
function diffState(a: State, b: State): string | undefined {
  const na = norm(a), nb = norm(b);
  for (const t of TABLES) {
    const sa = new Set(na[t]), sb = new Set(nb[t]);
    const onlyA = na[t].filter((x) => !sb.has(x));
    const onlyB = nb[t].filter((x) => !sa.has(x));
    if (onlyA.length || onlyB.length) {
      return `${t}: db-only ${onlyA.join(' ')} | ref-only ${onlyB.join(' ')}`;
    }
  }
}

function kindOf(e: any): string {
  if (e instanceof E.NotFoundError) return 'NotFound';
  if (e instanceof E.UniqueViolationError) return 'Unique';
  if (e instanceof E.NotNullViolationError) return 'NotNull';
  if (e instanceof E.ForeignKeyError) return 'FK';
  if (
    e instanceof E.CosmoError &&
    /one way per payload|may skip cannot create/.test(e.message)
  ) return 'Refused';
  if (e instanceof E.CosmoError && /both reach/.test(e.message)) {
    return 'Overlap';
  }
  return `Other(${e?.constructor?.name}: ${String(e?.message).slice(0, 300)})`;
}

/** One seeded run of `ops` random calls; returns its mismatches. */
async function differential(
  client: any,
  sql: postgres.Sql,
  seed: number,
  ops: number,
): Promise<string[]> {
  let rng = seed >>> 0 || 1;
  const rand = () => {
    rng ^= rng << 13;
    rng >>>= 0;
    rng ^= rng >>> 17;
    rng ^= rng << 5;
    rng >>>= 0;
    return rng / 4294967296;
  };
  const int = (n: number) => Math.floor(rand() * n);
  const pickOne = <T>(xs: readonly T[]): T => xs[int(xs.length)];
  const chance = (p: number) => rand() < p;

  const load = async (): Promise<State> => {
    const st: State = {};
    for (const t of TABLES) {
      const order = PK[t].map((k) => COLS[t].find((c) => c[1] === k)![0]);
      const rows = await sql.unsafe(
        `select * from ${SQL_TABLE[t] ?? t} order by ${order.join(',')}`,
      );
      st[t] = rows.map((r: any) =>
        Object.fromEntries(COLS[t].map(([c, p]) => [p, r[c]]))
      );
    }
    return st;
  };

  let nextId = 100;
  const freshId = () => nextId++;
  const NAMES = ['Ann', 'Bob', 'Cy', 'Di', 'Ed', 'Flo'];
  const BODIES = ['nice', 'meh', 'anon', 'ok', 'great', 'spam', 'wow'];
  const TITLES = ['Hello', 'World', 'Third', 'Fourth', 'Fifth', 'New'];
  const TAGS = ['red', 'blue', 'green'];
  const idOf = (st: State, t: string) =>
    st[t].length && chance(0.85) ? pickOne(st[t]).id : int(12) + 1;
  const email = () => `a${int(9) + 1}@x`;
  const slug = () => `s${int(10) + 1}`;
  const lname = () => `l${int(7) + 1}`;

  const uniqueSel = (st: State, t: string): Row => {
    if (t === 'author') {
      return chance(0.5) ? { id: idOf(st, t) } : { email: email() };
    }
    if (t === 'post') {
      return chance(0.5) ? { id: idOf(st, t) } : { slug: slug() };
    }
    if (t === 'label') {
      return chance(0.5) ? { id: idOf(st, t) } : { name: lname() };
    }
    if (t === 'profile') {
      return chance(0.7)
        ? { id: idOf(st, t) }
        : { authorId: idOf(st, 'author') };
    }
    return { id: idOf(st, t) };
  };
  const scalarWhere = (st: State, t: string): Row => {
    const opts: (() => Row)[] = {
      author: [
        () => ({ score: { gt: int(8) } }),
        () => ({ name: pickOne(NAMES) }),
        () => ({ tags: { contains: [pickOne(TAGS)] } }),
        () => ({ email: { in: [email(), email()] } }),
        () => ({ id: { lte: int(6) } }),
      ],
      post: [
        () => ({ views: { gte: int(10) } }),
        () => ({ title: { startsWith: pickOne(TITLES).slice(0, 2) } }),
        () => ({ authorId: { isNull: chance(0.5) } }),
        () => ({ id: { in: [idOf(st, 'post'), idOf(st, 'post')] } }),
      ],
      label: [
        () => ({ name: { in: [lname(), lname()] } }),
        () => ({ id: { gt: int(4) } }),
      ],
      comment: [
        () => ({ body: pickOne(BODIES) }),
        () => ({ authorId: { isNull: chance(0.5) } }),
        () => ({ id: { lt: int(8) } }),
      ],
      profile: [
        () => ({ bio: { endsWith: 'bio' } }),
        () => ({ authorId: { isNull: chance(0.5) } }),
      ],
      postLabel: [() => ({ pinned: chance(0.5) })],
    }[t]!;
    return pickOne(opts)();
  };
  const where = (st: State, t: string, depth = 0): Row => {
    const r = rand();
    if (r < 0.45 || depth > 1) return scalarWhere(st, t);
    if (r < 0.6) return {};
    if (r < 0.7) {
      return { OR: [where(st, t, depth + 1), where(st, t, depth + 1)] };
    }
    if (r < 0.75) return { NOT: where(st, t, depth + 1) };
    const rels = Object.entries(RELS[t]);
    if (!rels.length) return scalarWhere(st, t);
    const [prop, rel] = pickOne(rels);
    if (rel.kind === 'belongsTo' || rel.kind === 'hasOne') {
      return { [prop]: scalarWhere(st, rel.target) };
    }
    return {
      [prop]: {
        [pickOne(['some', 'none', 'every'])]: scalarWhere(st, rel.target),
      },
    };
  };

  const connectArg = (
    st: State,
    t: string,
    list: boolean,
    skipFk?: string,
    through = false,
  ): Row => {
    const n = list ? int(3) + 1 : 1;
    const wheres = Array.from({ length: n }, () => uniqueSel(st, t));
    const out: Row = { where: list ? wheres : wheres[0] };
    if (chance(0.35)) {
      const creates = wheres.map(() =>
        through
          ? { relation: createData(st, t, 1) }
          : createData(st, t, 1, skipFk)
      );
      out.create = list ? creates : creates[0];
    }
    return out;
  };
  const createData = (
    st: State,
    t: string,
    depth = 0,
    skipFk?: string,
  ): Row => {
    const d: Row = {};
    if (t !== 'postLabel') {
      d.id = chance(0.08) && st[t].length ? pickOne(st[t]).id : freshId();
    }
    switch (t) {
      case 'author':
        d.email = chance(0.8) ? `n${freshId()}@x` : email();
        d.name = pickOne(NAMES);
        if (chance(0.4)) d.score = int(9);
        if (chance(0.3)) d.tags = [pickOne(TAGS)];
        break;
      case 'profile':
        d.bio = `bio${int(5)}`;
        break;
      case 'post':
        d.slug = chance(0.8) ? `p${freshId()}` : slug();
        d.title = pickOne(TITLES);
        if (chance(0.3)) d.views = int(20);
        break;
      case 'label':
        d.name = chance(0.7) ? `L${freshId()}` : lname();
        break;
      case 'comment':
        d.body = pickOne(BODIES);
        break;
    }
    // The required belongsTo, unless the parent supplies it.
    if (t === 'comment' && skipFk !== 'postId') {
      d.Post = chance(0.7)
        ? { connect: { where: uniqueSel(st, 'post') } }
        : { create: createData(st, 'post', depth + 1) };
    }
    if (depth >= 1) return d;
    for (const [prop, rel] of Object.entries(RELS[t])) {
      if (!chance(0.3)) continue;
      if (rel.kind === 'belongsTo') {
        if (t === 'comment' && prop === 'Post') continue;
        if (rel.fk === skipFk) continue;
        d[prop] = chance(0.5)
          ? { connect: connectArg(st, rel.target, false) }
          : { create: createData(st, rel.target, depth + 1) };
      } else if (rel.kind === 'hasOne') {
        d[prop] = chance(0.5)
          ? { create: createData(st, rel.target, depth + 1, rel.fk) }
          : { connect: connectArg(st, rel.target, false, rel.fk) };
      } else if (rel.kind === 'hasMany') {
        d[prop] = chance(0.5)
          ? {
            create: {
              data: Array.from(
                { length: int(3) + 1 },
                () => createData(st, rel.target, depth + 1, rel.fk),
              ),
              ...(chance(0.2) ? { skipDuplicates: true } : {}),
            },
          }
          : { connect: connectArg(st, rel.target, true, rel.fk) };
      } else {
        d[prop] = chance(0.5)
          ? {
            create: {
              data: Array.from({ length: int(2) + 1 }, () => ({
                relation: createData(st, rel.target, depth + 1),
                ...(chance(0.4) ? { join: { pinned: chance(0.5) } } : {}),
              })),
            },
          }
          : { connect: connectArg(st, rel.target, true, undefined, true) };
      }
    }
    return d;
  };

  const updateScalars = (st: State, t: string): Row => {
    const d: Row = {};
    switch (t) {
      case 'author':
        if (chance(0.4)) d.name = pickOne(NAMES);
        if (chance(0.3)) {
          d.score = pickOne<any>([
            { increment: int(5) },
            { decrement: int(3) },
            { multiply: 2 },
            int(9),
          ]);
        }
        if (chance(0.3)) {
          d.tags = pickOne<any>([
            { push: pickOne(TAGS) },
            { remove: pickOne(TAGS) },
            { remove: [pickOne(TAGS)], push: [pickOne(TAGS)] },
            { set: [] },
            [pickOne(TAGS)],
          ]);
        }
        if (chance(0.1)) d.email = email();
        break;
      case 'post':
        if (chance(0.4)) d.title = pickOne(TITLES);
        if (chance(0.3)) d.views = pickOne<any>([{ increment: 1 }, int(9)]);
        if (chance(0.1)) d.slug = slug();
        if (chance(0.1)) {
          d.authorId = chance(0.5) ? null : idOf(st, 'author');
        }
        break;
      case 'label':
        if (chance(0.5)) d.name = lname();
        break;
      case 'comment':
        d.body = pickOne(BODIES);
        break;
      case 'profile':
        d.bio = `bio${int(5)}`;
        break;
    }
    return d;
  };
  const updateData = (st: State, t: string): Row => {
    const d = updateScalars(st, t);
    for (const [prop, rel] of Object.entries(RELS[t])) {
      if (!chance(0.35)) continue;
      if (rel.kind === 'belongsTo') {
        d[prop] = rand() < 0.45
          ? { connect: connectArg(st, rel.target, false) }
          : updateScalars(st, rel.target);
        if (Object.keys(d[prop]).length === 0) delete d[prop];
        // Mostly one way per payload; sometimes both, which refuses (B295).
        if (chance(0.7) && d[prop]?.connect !== undefined) delete d[rel.fk];
      } else if (rel.kind === 'hasOne') {
        const r = rand();
        d[prop] = r < 0.3
          ? { create: createData(st, rel.target, 1, rel.fk) }
          : r < 0.6
          ? { connect: connectArg(st, rel.target, false, rel.fk) }
          : { update: updateScalars(st, rel.target) };
      } else {
        const block: Row = {};
        const through = rel.kind === 'through';
        const fk = rel.kind === 'hasMany' ? rel.fk : undefined;
        for (let i = int(2) + 1; i > 0; i--) {
          switch (
            pickOne([
              'set',
              'disconnect',
              'connect',
              'create',
              'update',
              'delete',
            ])
          ) {
            case 'set':
              block.set = Array.from(
                { length: int(3) },
                () => uniqueSel(st, rel.target),
              );
              break;
            case 'disconnect':
              block.disconnect = where(st, rel.target, 1);
              break;
            case 'connect':
              block.connect = connectArg(st, rel.target, true, fk, through);
              break;
            case 'create':
              block.create = through
                ? {
                  data: [{
                    relation: createData(st, rel.target, 1),
                    ...(chance(0.4) ? { join: { pinned: chance(0.5) } } : {}),
                  }],
                }
                : {
                  data: Array.from(
                    { length: int(2) + 1 },
                    () => createData(st, rel.target, 1, fk),
                  ),
                };
              break;
            case 'update': {
              const data = updateScalars(st, rel.target);
              block.update = {
                where: where(st, rel.target, 1),
                data: through
                  ? {
                    relation: data,
                    ...(chance(0.3) ? { join: { pinned: chance(0.5) } } : {}),
                  }
                  : data,
              };
              break;
            }
            case 'delete':
              block.delete = where(st, rel.target, 1);
              break;
          }
        }
        d[prop] = block;
      }
    }
    return d;
  };

  const genOp = (st: State): { table: string; verb: string; args: Row } => {
    const verb = pickOne([
      'create',
      'create',
      'update',
      'update',
      'update',
      'upsert',
      'delete',
      'updateMany',
      'deleteMany',
      'createMany',
    ]);
    const table = pickOne(
      verb === 'delete' || verb === 'deleteMany'
        ? ['author', 'post', 'label', 'comment']
        : ['author', 'post', 'comment', 'label', 'profile'],
    );
    switch (verb) {
      case 'create':
        return { table, verb, args: { data: createData(st, table) } };
      case 'update':
        return {
          table,
          verb,
          args: { where: uniqueSel(st, table), data: updateData(st, table) },
        };
      case 'upsert':
        return {
          table,
          verb,
          args: {
            where: uniqueSel(st, table),
            update: updateData(st, table),
            create: createData(st, table),
          },
        };
      case 'delete':
        return { table, verb, args: { where: uniqueSel(st, table) } };
      case 'updateMany':
        return {
          table,
          verb,
          args: { where: where(st, table), data: updateScalars(st, table) },
        };
      case 'deleteMany':
        return { table, verb, args: { where: where(st, table) } };
      default: {
        const skip = chance(0.3);
        return {
          table,
          verb,
          args: {
            data: Array.from(
              { length: int(3) + 1 },
              () => createData(st, table, 1),
            ),
            ...(skip ? { skipDuplicates: true } : {}),
          },
        };
      }
    }
  };

  await sql.unsafe(
    'truncate author, profile, post, label, post_label, comment restart identity cascade',
  );
  await sql.unsafe(SEED);
  const findings: string[] = [];
  for (let i = 0; i < ops && findings.length < 10; i++) {
    const before = await load();
    const op = genOp(before);
    let expect: ReturnType<typeof apply> | undefined;
    let refErr: RefError | undefined;
    try {
      expect = apply(before, op.table, op.verb, op.args);
    } catch (e) {
      if (!(e instanceof RefError)) throw e;
      refErr = e;
    }
    const args = structuredClone(op.args);
    const singular = ['create', 'update', 'upsert'].includes(op.verb);
    if (singular) {
      args.include = Object.fromEntries(
        Object.keys(RELS[op.table]).map((k) => [k, true]),
      );
    }
    // The update and delete streams write the same rows by key in slices; a
    // createMany stream with nested rows runs row by row (specs/mutations.md),
    // which the one-statement reference does not model.
    const streamed = (op.verb === 'updateMany' || op.verb === 'deleteMany') &&
      chance(0.4);
    if (streamed) {
      args.stream = true;
      args.select = { id: true };
    }
    let got: any, gotErr: any;
    try {
      got = streamed
        ? (await client[op.table][op.verb](args)).map((r: Row) => r.id)
        : await client[op.table][op.verb](args);
    } catch (e) {
      gotErr = e;
    }
    const after = await load();
    const report = (msg: string) =>
      findings.push(
        `seed ${seed} #${i} ${op.table}.${op.verb} ${
          JSON.stringify(op.args)
        }\n   ${msg}`,
      );
    if (refErr && !gotErr) {
      report(`ref expected ${refErr.message}; cosmo succeeded`);
    } else if (!refErr && gotErr) {
      report(`ref expected success; cosmo threw ${kindOf(gotErr)}`);
    } else if (gotErr && kindOf(gotErr).startsWith('Other')) {
      report(`ref ${refErr!.message}; cosmo threw ${kindOf(gotErr)}`);
    }
    if (refErr || gotErr) {
      const d = diffState(before, after);
      if (d) report(`a failed call changed state: ${d}`);
      continue;
    }
    const d = diffState(after, expect!.st);
    if (d) report(`state: ${d}`);
    if (streamed) {
      const want = before[op.table]
        .filter((r) => evalWhere(before, op.table, r, op.args.where) === true)
        .map((r) => r.id).sort((a, b) => a - b);
      const have = [...got].sort((a: number, b: number) => a - b);
      if (JSON.stringify(want) !== JSON.stringify(have)) {
        report(`stream rows: ${have} vs ref ${want}`);
      }
    } else if (expect!.count !== undefined && got !== expect!.count) {
      report(`count: cosmo ${got} ref ${expect!.count}`);
    }
    if (singular) {
      const key = expect!.key!;
      const exp = expect!.st[op.table].find((r) =>
        Object.entries(key).every(([k, v]) => r[k] === v)
      )!;
      for (const [k, v] of Object.entries(exp)) {
        if (JSON.stringify(got[k]) !== JSON.stringify(v)) {
          report(
            `returned ${k}: ${JSON.stringify(got[k])} vs ${JSON.stringify(v)}`,
          );
        }
      }
      for (const prop of Object.keys(RELS[op.table])) {
        const want = related(after, op.table, exp, prop).map((r) => r.id)
          .sort();
        const v = got[prop];
        const have = (v === null ? [] : Array.isArray(v) ? v : [v]).map((
          r: Row,
        ) => r.id).sort();
        if (JSON.stringify(want) !== JSON.stringify(have)) {
          report(`returned ${prop}: ${have} vs db ${want}`);
        }
      }
    }
  }
  return findings;
}

test('write differential (B290, B291, B295, B296)', async (t) => {
  await withDatabase('write_differential', SCHEMA, async (url) => {
    const { dir, metadata } = await generateFixtureArtifacts(url, entry);
    const sql = postgres(url, { max: 4, onnotice: () => {} });
    const client: any = createClient({ connection: sql, metadata });
    const reset = async () => {
      await sql.unsafe(
        'truncate author, profile, post, label, post_label, comment restart identity cascade',
      );
      await sql.unsafe(`
        insert into author (id, email, name) values (1,'a1@x','Ann'),(2,'a2@x','Bob');
        insert into post (id, slug, title, author_id) values (1,'s1','T',1);
        insert into label (id, name) values (1,'l1'),(2,'l2');
        insert into post_label (post_id, label_id, pinned) values (1,1,true),(1,2,true);
        insert into comment (id, post_id, body) values (1,1,'c1'),(2,1,'c2');
      `);
    };
    /** Each table's ids (post_label as `post-label`). */
    const ids = async () => ({
      author: (await sql`select id from author order by id`).map((r) => r.id),
      post: (await sql`select id from post order by id`).map((r) => r.id),
      label: (await sql`select id from label order by id`).map((r) => r.id),
      comment: (await sql`select id from comment order by id`).map((r) => r.id),
      profile: (await sql`select id from profile order by id`).map((r) => r.id),
      link:
        (await sql`select post_id, label_id, pinned from post_label order by 1, 2`)
          .map((r) => `${r.post_id}-${r.label_id}${r.pinned ? 'p' : ''}`),
    });
    const seeded = {
      author: [1, 2],
      post: [1],
      label: [1, 2],
      comment: [1, 2],
      profile: [],
      link: ['1-1p', '1-2p'],
    };
    try {
      await t.step(
        'B290: an upsert that takes its update branch writes nothing of its create branch',
        async () => {
          await reset();
          await client.author.upsert({
            where: { id: 1 },
            update: { name: 'x' },
            create: {
              id: 9,
              email: 'z@x',
              name: 'z',
              Posts: {
                create: {
                  data: [{
                    id: 9,
                    slug: 'n',
                    title: 'n',
                    LabelsViaPostLabel: {
                      create: {
                        data: [{ relation: { id: 70, name: 'leak' } }],
                      },
                    },
                  }],
                },
              },
              Comments: {
                create: {
                  data: [{
                    id: 71,
                    body: 'b',
                    Post: { create: { id: 72, slug: 'leak', title: 'l' } },
                  }],
                },
              },
            },
          });
          assertSame(await ids(), seeded, 'no far row, no parent of a child');
        },
      );

      await t.step(
        'B290: an upsert that takes its create branch writes nothing of its update branch',
        async () => {
          await reset();
          await client.author.upsert({
            where: { id: 7 },
            update: {
              Posts: {
                update: {
                  where: {},
                  data: {
                    Author: {
                      connect: {
                        where: { id: 50 },
                        create: { id: 50, email: 'l@x', name: 'l' },
                      },
                    },
                  },
                },
              },
            },
            create: { id: 7, email: 'n@x', name: 'n' },
          });
          await client.post.upsert({
            where: { id: 7 },
            update: {
              LabelsViaPostLabel: {
                create: { data: [{ relation: { id: 60, name: 'leak' } }] },
                connect: {
                  where: [{ id: 61 }],
                  create: [{ relation: { id: 61, name: 'leak2' } }],
                },
              },
              Author: {
                connect: {
                  where: { id: 62 },
                  create: { id: 62, email: 'm@x', name: 'm' },
                },
              },
            },
            create: { id: 7, slug: 'n', title: 'n' },
          });
          assertSame(
            await ids(),
            { ...seeded, author: [1, 2, 7], post: [1, 7] },
            'only the created rows',
          );
        },
      );

      await t.step(
        'B290: a connect-or-create that finds its row runs nothing of its create',
        async () => {
          await reset();
          await client.author.update({
            where: { id: 2 },
            data: {
              Posts: {
                connect: {
                  where: [{ slug: 's1' }],
                  create: [{
                    id: 9,
                    slug: 'n',
                    title: 'n',
                    LabelsViaPostLabel: {
                      create: {
                        data: [{ relation: { id: 70, name: 'leak' } }],
                      },
                    },
                  }],
                },
              },
            },
          });
          // The skipped create's own connect to a missing post is not checked.
          await client.comment.create({
            data: {
              id: 5,
              body: 'b',
              Author: {
                connect: {
                  where: { id: 2 },
                  create: {
                    id: 9,
                    email: 'n@x',
                    name: 'n',
                    Comments: {
                      create: {
                        data: [{
                          id: 6,
                          body: 'c',
                          Post: { connect: { where: { id: 99 } } },
                        }],
                      },
                    },
                  },
                },
              },
              Post: { connect: { where: { id: 1 } } },
            },
          });
          assertSame(
            await ids(),
            { ...seeded, comment: [1, 2, 5] },
            'connected, nothing created',
          );
        },
      );

      await t.step(
        'B290: a skipped duplicate writes nothing nested under it',
        async () => {
          await reset();
          await client.author.update({
            where: { id: 2 },
            data: {
              Posts: {
                create: {
                  skipDuplicates: true,
                  data: [{
                    id: 1,
                    slug: 'dup',
                    title: 'n',
                    LabelsViaPostLabel: {
                      create: {
                        data: [{ relation: { id: 74, name: 'leak' } }],
                      },
                    },
                  }],
                },
              },
            },
          });
          assertSame(
            await client.post.createMany({
              skipDuplicates: true,
              data: [{
                id: 1,
                slug: 'dup',
                title: 'n',
                LabelsViaPostLabel: {
                  create: { data: [{ relation: { id: 76, name: 'leak' } }] },
                },
              }],
            }),
            0,
            'count',
          );
          assertSame(await ids(), seeded, 'no far rows');
        },
      );

      await t.step(
        'B290: a parent created under a row skipDuplicates may skip refuses',
        async () => {
          await reset();
          await assertThrows(
            () =>
              client.post.createMany({
                skipDuplicates: true,
                data: [{
                  id: 1,
                  slug: 'dup',
                  title: 'n',
                  Author: { create: { id: 78, email: 'l@x', name: 'l' } },
                }],
              }),
            '`data[0].Author.create`: a row `skipDuplicates` may skip cannot create its author',
            'createMany',
          );
          await assertThrows(
            () =>
              client.author.update({
                where: { id: 1 },
                data: {
                  Comments: {
                    create: {
                      skipDuplicates: true,
                      data: [{
                        id: 1,
                        body: 'b',
                        Post: { create: { id: 9, slug: 'n', title: 'n' } },
                      }],
                    },
                  },
                },
              }),
            'Use `connect: { where, create }`',
            'nested',
          );
          // Connect-or-create finds the parent or creates it, either way.
          await client.post.createMany({
            skipDuplicates: true,
            data: [{
              id: 1,
              slug: 'dup',
              title: 'n',
              Author: {
                connect: {
                  where: { id: 78 },
                  create: { id: 78, email: 'l@x', name: 'l' },
                },
              },
            }],
          });
          assertSame((await ids()).author, [1, 2, 78], 'the parent is kept');
        },
      );

      await t.step(
        'B291: through ops reaching one join row refuse',
        async () => {
          for (
            const [name, ops] of [
              ['set + disconnect', {
                set: [{ id: 1 }, { id: 2 }],
                disconnect: { id: 1 },
              }],
              ['set [] + connect', {
                set: [],
                connect: { where: [{ id: 1 }] },
              }],
              ['connect + disconnect', {
                connect: { where: [{ id: 1 }] },
                disconnect: { id: 1 },
              }],
              ['connect + delete', {
                connect: { where: [{ id: 1 }] },
                delete: { id: 1 },
              }],
            ] as const
          ) {
            await reset();
            await assertThrows(
              () =>
                client.post.update({
                  where: { id: 1 },
                  data: { LabelsViaPostLabel: ops },
                }),
              'both reach postLabel postId, labelId 1, 1',
              name,
            );
            assertSame(await ids(), seeded, `${name}: nothing written`);
          }
          // A link beside an update of it changes nothing: no refusal.
          await reset();
          await client.post.update({
            where: { id: 1 },
            data: {
              LabelsViaPostLabel: {
                set: [{ id: 1 }],
                update: {
                  where: { id: 1 },
                  data: { relation: {}, join: { pinned: false } },
                },
              },
            },
          });
          assertSame((await ids()).link, ['1-1'], 'set, then the join update');
          // Linking a row not yet linked beside a disconnect of the others.
          await reset();
          await sql`delete from post_label where label_id = 2`;
          await client.post.update({
            where: { id: 1 },
            data: {
              LabelsViaPostLabel: {
                connect: { where: [{ id: 2 }] },
                disconnect: { id: 1 },
              },
            },
          });
          assertSame((await ids()).link, ['1-2'], 'disjoint ops');
        },
      );

      await t.step(
        'B295: a foreign key beside its relation refuses in an update',
        async () => {
          await reset();
          for (
            const data of [
              { authorId: 2, Author: { connect: { where: { id: 1 } } } },
              { authorId: 2, Author: { name: 'x' } },
              { authorId: null, Author: { name: 'x' } },
            ]
          ) {
            await assertThrows(
              () => client.post.update({ where: { id: 1 }, data }),
              "post update sets column 'author_id' both directly (`data.authorId`) and through a relation (`data.Author`)",
              JSON.stringify(data),
            );
          }
          await assertThrows(
            () =>
              client.post.upsert({
                where: { id: 5 },
                update: {
                  authorId: 2,
                  Author: { connect: { where: { id: 1 } } },
                },
                create: { id: 5, slug: 'n', title: 'n' },
              }),
            'write a foreign key one way per payload',
            'upsert',
          );
          assertSame(await ids(), seeded, 'nothing written');
        },
      );

      await t.step(
        'B296: a listed connect or set naming one row twice applies once',
        async () => {
          await reset();
          await sql`insert into post (id, slug, title) values (2, 's2', 'U')`;
          const author = await client.author.update({
            where: { id: 2 },
            data: {
              Posts: { connect: { where: [{ id: 2 }, { slug: 's2' }] } },
            },
            include: { Posts: true },
          });
          assertSame(
            author.Posts.map((p: Row) => p.id),
            [2],
            'connected once',
          );
          const again = await client.author.update({
            where: { id: 2 },
            data: { Posts: { set: [{ id: 1 }, { id: 1 }] } },
            include: { Posts: true },
          });
          assertSame(again.Posts.map((p: Row) => p.id), [1], 'set once');
          await assertThrows(
            () =>
              client.author.update({
                where: { id: 2 },
                data: {
                  Posts: { connect: { where: [{ id: 1 }, { id: 99 }] } },
                },
              }),
            '`connect` on author.Posts matched no row',
            'a missing entry still fails',
          );
          // Two different ops on one row still refuse.
          await assertThrows(
            () =>
              client.author.update({
                where: { id: 2 },
                data: {
                  Posts: {
                    connect: { where: [{ id: 1 }] },
                    disconnect: { id: 1 },
                  },
                },
              }),
            'both reach post id 1',
            'connect + disconnect',
          );
        },
      );

      const [from, to] = seedRange(process.env.COSMO_DIFF_SEEDS ?? '1-8');
      const ops = Number(process.env.COSMO_DIFF_OPS ?? 150);
      await t.step(
        `randomized: seeds ${from}–${to} × ${ops} calls agree`,
        async () => {
          const findings: string[] = [];
          for (let seed = from; seed <= to; seed++) {
            findings.push(...await differential(client, sql, seed, ops));
          }
          assertSame(findings, [], 'no mismatch');
        },
      );
    } finally {
      await sql.end();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** `COSMO_DIFF_SEEDS`: `<from>-<to>`, or one seed. */
function seedRange(spec: string): [number, number] {
  const match = /^(\d+)(?:-(\d+))?$/.exec(spec.trim());
  if (match === null) {
    throw new Error(`COSMO_DIFF_SEEDS is <from>-<to> or one seed, got ${spec}`);
  }
  return [Number(match[1]), Number(match[2] ?? match[1])];
}
