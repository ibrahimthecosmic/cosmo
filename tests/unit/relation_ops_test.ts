// The relation half of a mutation payload, checked before either walker in
// src/client/mutate.ts reads it (src/client/relation-ops.ts, backlog B68):
// every relation kind in both verbs, pinned on the whole message — the path
// as written, what arrived, the documented shape, and Prisma's spelling
// translated where it is the likely cause (docs/from-prisma.md). Plain
// relation metadata, so the kinds the unit fixture does not carry (hasOne,
// hasOneThrough) are pinned too; tests/unit/mutate_test.ts pins the wiring
// through the compilers.
import { test } from '../runtime.ts';
import { assertEq } from './util.ts';
import { checkRelationOp, type Verb } from '../../src/client/relation-ops.ts';
import type { RelationMeta } from '../../src/types/metadata.ts';

const belongsTo: RelationMeta = {
  kind: 'belongsTo',
  target: 'user',
  pairs: [['authorId', 'id']],
};
const hasOne: RelationMeta = {
  kind: 'hasOne',
  target: 'profile',
  pairs: [['id', 'userId']],
};
const hasMany: RelationMeta = {
  kind: 'hasMany',
  target: 'post',
  pairs: [['id', 'authorId']],
};
const hasOneThrough: RelationMeta = {
  kind: 'hasOneThrough',
  target: 'tag',
  through: 'postTag',
  pairs: [['id', 'postId']],
  targetPairs: [['tagId', 'id']],
};
const hasManyThrough: RelationMeta = {
  ...hasOneThrough,
  kind: 'hasManyThrough',
};

/** The target's own keys, for a belongsTo update's bare payload. */
const COLUMNS = new Set(['name']);

/** The message the check refuses with, or 'ok'. */
function outcome(
  relation: RelationMeta,
  prop: string,
  value: unknown,
  verb: Verb,
): string {
  try {
    checkRelationOp(
      'm',
      prop,
      relation,
      value,
      ['data', prop],
      verb,
      (key) => COLUMNS.has(key),
    );
    return 'ok';
  } catch (error) {
    return (error as Error).message;
  }
}

type Row = [
  label: string,
  relation: RelationMeta,
  prop: string,
  value: unknown,
  verb: Verb,
  expected: string,
];

function pin(rows: Row[]): void {
  for (const [label, relation, prop, value, verb, expected] of rows) {
    assertEq(outcome(relation, prop, value, verb), expected, label);
  }
}

test('relation ops: the backlog cases, each named — B68', () => {
  pin([
    [
      "Prisma's to-one connect",
      belongsTo,
      'author',
      { connect: { id: 1 } },
      'create',
      "cosmo: `data.author.connect` needs `where` — it takes { where, create? }; Prisma's `connect: { id: 1 }` is `connect: { where: { id: 1 } }` here",
    ],
    [
      'a set that is not a list',
      hasMany,
      'posts',
      { set: 5 },
      'update',
      'cosmo: `data.posts.set` takes a list of unique filters — `[]` detaches every row — got 5',
    ],
    [
      'a create that is not a row',
      belongsTo,
      'author',
      { create: 'x' },
      'create',
      'cosmo: `data.author.create` takes the fields of a user row, got "x"',
    ],
    [
      'a belongsTo nulled',
      belongsTo,
      'author',
      null,
      'create',
      'cosmo: `data.author`: a relation takes an object of ops — create, connect — got null — a belongsTo is unlinked through its foreign key: `authorId: null`',
    ],
    [
      'a relation written as a selection',
      hasMany,
      'posts',
      true,
      'update',
      'cosmo: `data.posts`: a relation takes an object of ops — disconnect, set, connect, create, update, delete — got true — `true` names a relation in a selection; in `data` it takes ops',
    ],
  ]);
});

test('relation ops: the value itself, and which ops a kind takes', () => {
  pin([
    [
      'a belongsTo update nulled',
      belongsTo,
      'author',
      null,
      'update',
      "cosmo: `data.author`: a relation takes an object of ops — `connect`, or the related row's fields — got null — a belongsTo is unlinked through its foreign key: `authorId: null`",
    ],
    [
      'a has-many nulled: no foreign key to point at',
      hasMany,
      'posts',
      null,
      'create',
      'cosmo: `data.posts`: a relation takes an object of ops — create, connect — got null',
    ],
    [
      'a list where the op object belongs',
      hasOne,
      'profile',
      [],
      'update',
      'cosmo: `data.profile`: a relation takes an object of ops — create, update, connect — got an array',
    ],
    [
      'a typo, with the near miss',
      hasMany,
      'posts',
      { conect: {} },
      'create',
      "cosmo: `data.posts`: unknown relation op 'conect' (did you mean 'connect'?) — in a create, m.posts takes create, connect",
    ],
    [
      "Prisma's connectOrCreate",
      hasMany,
      'posts',
      { connectOrCreate: {} },
      'create',
      "cosmo: `data.posts`: unknown relation op 'connectOrCreate' — in a create, m.posts takes create, connect — connect-or-create is `connect: { where, create }`",
    ],
    [
      "Prisma's createMany",
      hasMany,
      'posts',
      { createMany: {} },
      'update',
      "cosmo: `data.posts`: unknown relation op 'createMany' — in an update, m.posts takes disconnect, set, connect, create, update, delete — several rows are `create: { data: [ … ] }`",
    ],
    [
      "Prisma's updateMany",
      hasMany,
      'posts',
      { updateMany: {} },
      'update',
      "cosmo: `data.posts`: unknown relation op 'updateMany' — in an update, m.posts takes disconnect, set, connect, create, update, delete — `update: { where, data }` updates every row `where` matches",
    ],
    [
      "Prisma's deleteMany",
      hasMany,
      'posts',
      { deleteMany: {} },
      'update',
      "cosmo: `data.posts`: unknown relation op 'deleteMany' — in an update, m.posts takes disconnect, set, connect, create, update, delete — `delete` takes the filter itself",
    ],
    // The pointers apply only where the op they name exists.
    [
      'updateMany where update is a bare row',
      hasOne,
      'profile',
      { updateMany: {} },
      'update',
      "cosmo: `data.profile`: unknown relation op 'updateMany' — in an update, m.profile takes create, update, connect",
    ],
    [
      'updateMany in a create, which has no update',
      hasMany,
      'posts',
      { updateMany: {} },
      'create',
      "cosmo: `data.posts`: unknown relation op 'updateMany' — in a create, m.posts takes create, connect",
    ],
    [
      'createMany where create is one joined row',
      hasOneThrough,
      'tag',
      { createMany: {} },
      'create',
      "cosmo: `data.tag`: unknown relation op 'createMany' — in a create, m.tag takes create, connect",
    ],
    [
      'deleteMany in a create, which has no delete',
      hasMany,
      'posts',
      { deleteMany: {} },
      'create',
      "cosmo: `data.posts`: unknown relation op 'deleteMany' — in a create, m.posts takes create, connect",
    ],
    [
      'an empty op object in an update',
      hasMany,
      'posts',
      {},
      'update',
      'cosmo: `data.posts`: a nested write needs at least one of disconnect, set, connect, create, update, delete — as written it does nothing and reports success',
    ],
    [
      'an op left undefined is no op',
      hasMany,
      'posts',
      { create: undefined },
      'create',
      'cosmo: `data.posts`: a nested write needs at least one of create, connect — as written it does nothing and reports success',
    ],
    [
      'polymorphic',
      { ...belongsTo, discriminator: { column: 'kind', map: {} } },
      'subject',
      {},
      'create',
      'cosmo: m.subject is polymorphic — write the discriminator and FK columns directly',
    ],
  ]);
});

test('relation ops: a belongsTo takes exactly one of create / connect in a create', () => {
  pin([
    [
      'both',
      belongsTo,
      'author',
      { create: {}, connect: { where: {} } },
      'create',
      'cosmo: m.author got both `create` and `connect` — pick one (connect-or-create is `connect.create`)',
    ],
    [
      'neither',
      belongsTo,
      'author',
      {},
      'create',
      'cosmo: m.author needs `create` or `connect`',
    ],
    [
      'neither, spelled undefined',
      belongsTo,
      'author',
      { create: undefined },
      'create',
      'cosmo: m.author needs `create` or `connect`',
    ],
    ['create', belongsTo, 'author', { create: {} }, 'create', 'ok'],
    [
      'connect-or-create',
      belongsTo,
      'author',
      { connect: { where: { id: 1 }, create: {} } },
      'create',
      'ok',
    ],
  ]);
});

test("relation ops: a belongsTo update is a connect or the row's own fields", () => {
  pin([
    ['the related row', belongsTo, 'author', { name: 'x' }, 'update', 'ok'],
    // Not the target's and not an op: the update walker names the column.
    ['a column typo', belongsTo, 'author', { nme: 'x' }, 'update', 'ok'],
    [
      "Prisma's disconnect",
      belongsTo,
      'author',
      { disconnect: true },
      'update',
      'cosmo: `data.author.disconnect`: a belongsTo has no `disconnect` — unlink it through its foreign key: `authorId: null`',
    ],
    [
      "Prisma's nested update",
      belongsTo,
      'author',
      { update: { name: 'x' } },
      'update',
      "cosmo: `data.author.update`: a belongsTo in an update takes the related row's fields directly — `author: { … }`, not `author: { update: { … } }`",
    ],
    [
      "Prisma's create",
      belongsTo,
      'author',
      { create: {} },
      'update',
      "cosmo: `data.author.create`: a belongsTo in an update takes `connect` — connect-or-create is `connect: { where, create }` — or the related row's fields",
    ],
    [
      "Prisma's connectOrCreate",
      belongsTo,
      'author',
      { connectOrCreate: {} },
      'update',
      "cosmo: `data.author.connectOrCreate`: a belongsTo in an update takes `connect` — connect-or-create is `connect: { where, create }` — or the related row's fields",
    ],
    [
      "Prisma's upsert",
      belongsTo,
      'author',
      { upsert: {} },
      'update',
      "cosmo: `data.author.upsert`: a belongsTo in an update takes `connect` — connect-or-create is `connect: { where, create }` — or the related row's fields",
    ],
    [
      'connect',
      belongsTo,
      'author',
      { connect: { where: { id: 1 } } },
      'update',
      'ok',
    ],
    [
      'connect beside a field',
      belongsTo,
      'author',
      { connect: { where: { id: 1 } }, name: 'x' },
      'update',
      "cosmo: `data.author`: `connect` re-points the relation, so it stands alone — 'name' beside it would be dropped",
    ],
    [
      'connect checked like any other',
      belongsTo,
      'author',
      { connect: { id: 1 } },
      'update',
      "cosmo: `data.author.connect` needs `where` — it takes { where, create? }; Prisma's `connect: { id: 1 }` is `connect: { where: { id: 1 } }` here",
    ],
  ]);
});

test('relation ops: connect, by arity', () => {
  pin([
    [
      "Prisma's to-many connect list",
      hasMany,
      'posts',
      { connect: [{ id: 1 }] },
      'create',
      "cosmo: `data.posts.connect` takes { where, create? }, got an array — Prisma's `connect: [{ id: 1 }]` is `connect: { where: [{ id: 1 }] }` here",
    ],
    [
      "Prisma's connect on a to-many",
      hasMany,
      'posts',
      { connect: { id: 1 } },
      'create',
      "cosmo: `data.posts.connect` needs `where` — it takes { where, create? }; Prisma's `connect: { id: 1 }` is `connect: { where: [{ id: 1 }] }` here",
    ],
    [
      'a connect that is not an object',
      hasOne,
      'profile',
      { connect: 5 },
      'create',
      'cosmo: `data.profile.connect` takes { where, create? }, got 5',
    ],
    [
      'a to-many where is a list',
      hasMany,
      'posts',
      { connect: { where: { id: 1 } } },
      'update',
      'cosmo: `data.posts.connect.where` takes a list, got an object',
    ],
    [
      'a to-one where is one filter',
      hasOne,
      'profile',
      { connect: { where: [{ id: 1 }] } },
      'update',
      'cosmo: `data.profile.connect.where` takes a unique filter on profile, got an array',
    ],
    [
      'a typo inside connect',
      hasMany,
      'posts',
      { connect: { where: [], creat: [] } },
      'create',
      "cosmo: `data.posts.connect`: unknown key 'creat' (did you mean 'create'?) — it takes { where, create? }",
    ],
    [
      'a key nothing is near',
      hasMany,
      'posts',
      { connect: { where: [], zzzzzz: 1 } },
      'create',
      "cosmo: `data.posts.connect`: unknown key 'zzzzzz' — it takes { where, create? }",
    ],
    // connect-or-create pairs create[i] with where[i].
    [
      'a create past the last where',
      hasMany,
      'posts',
      { connect: { where: [{ id: 1 }], create: [{}, {}] } },
      'create',
      'cosmo: `data.posts.connect` has 2 `create` entries for 1 `where` — each create is the fallback for the `where` at its index',
    ],
    [
      'a create left out: that where only connects',
      hasMany,
      'posts',
      { connect: { where: [{ id: 1 }, { id: 2 }], create: [undefined, {}] } },
      'create',
      'ok',
    ],
    [
      'fewer creates than wheres',
      hasManyThrough,
      'tags',
      {
        connect: {
          where: [{ id: 1 }, { id: 2 }],
          create: [{ relation: {} }],
        },
      },
      'update',
      'ok',
    ],
    [
      'a to-many connect with no create at all',
      hasMany,
      'posts',
      { connect: { where: [{ id: 1 }], create: undefined } },
      'create',
      'ok',
    ],
    [
      'a to-one connect-or-create',
      hasOneThrough,
      'tag',
      { connect: { where: { id: 1 }, create: { relation: {} } } },
      'create',
      'ok',
    ],
  ]);
});

test('relation ops: create, update, set, disconnect, delete', () => {
  pin([
    [
      "Prisma's to-many create list",
      hasMany,
      'posts',
      { create: [{ title: 'x' }] },
      'create',
      "cosmo: `data.posts.create` takes { data, skipDuplicates? }, got an array — Prisma's `create: [ … ]` is `create: { data: [ … ] }` here",
    ],
    [
      'one row where the wrapper belongs',
      hasMany,
      'posts',
      { create: { title: 'x' } },
      'create',
      'cosmo: `data.posts.create` needs `data` — it takes { data, skipDuplicates? }',
    ],
    [
      'skipDuplicates is a boolean',
      hasMany,
      'posts',
      { create: { data: [], skipDuplicates: 'yes' } },
      'create',
      'cosmo: `data.posts.create.skipDuplicates` takes a boolean, got "yes"',
    ],
    [
      'a row in the list that is not a row',
      hasMany,
      'posts',
      { create: { data: [5] } },
      'update',
      'cosmo: `data.posts.create.data[0]` takes the fields of a post row, got 5',
    ],
    [
      'a through create needs its target row',
      hasOneThrough,
      'tag',
      { create: { join: {} } },
      'create',
      'cosmo: `data.tag.create` needs `relation` — it takes { relation, join? }',
    ],
    [
      'a to-one update is the row',
      hasOne,
      'profile',
      { update: [] },
      'update',
      'cosmo: `data.profile.update` takes the fields of a profile row, got an array',
    ],
    [
      'a to-many update names its rows',
      hasManyThrough,
      'tags',
      { update: { data: { relation: {} } } },
      'update',
      'cosmo: `data.tags.update` needs `where` — it takes { where, data, create? }',
    ],
    [
      'a through update names the target row',
      hasManyThrough,
      'tags',
      { update: { where: {}, data: { join: {} } } },
      'update',
      'cosmo: `data.tags.update.data` needs `relation` — it takes { relation, join? }',
    ],
    [
      'the upsert-flavoured create is not index-aligned',
      hasManyThrough,
      'tags',
      { update: { where: {}, data: { relation: {} }, create: [undefined] } },
      'update',
      'cosmo: `data.tags.update.create[0]` takes the fields of a tag row, got undefined',
    ],
    [
      'a set entry that is not a filter',
      hasMany,
      'posts',
      { set: [5] },
      'update',
      'cosmo: `data.posts.set[0]` takes a unique filter on post, got 5',
    ],
    [
      "Prisma's to-one disconnect",
      hasOneThrough,
      'tag',
      { disconnect: true },
      'update',
      'cosmo: `data.tag.disconnect` takes a filter — `{}` matches every row — got true',
    ],
    [
      'every op of a to-many update',
      hasMany,
      'posts',
      {
        set: [{ id: 1 }],
        disconnect: {},
        connect: { where: [{ id: 2 }] },
        create: { data: [{}], skipDuplicates: true },
        update: { where: {}, data: {} },
        delete: { id: 3 },
      },
      'update',
      'ok',
    ],
  ]);
});
