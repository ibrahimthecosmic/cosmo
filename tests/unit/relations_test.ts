// Relation-derivation unit suite (src/cli/relations.ts): the naming and
// join-table rules, over hand-built introspection records — the shapes a
// database would have to be built to produce. The end-to-end version is
// `tests/integration/shapes_test.ts`.
import { test } from '../runtime.ts';
import { assertEq } from './util.ts';
import { camelCase, modelName } from '../../src/cli/naming.ts';
import { deriveRelations } from '../../src/cli/relations.ts';
import type { IntrospectedTable } from '../../src/cli/introspect.ts';

interface TableSpec {
  name: string;
  columns: string[];
  primaryKey?: string[];
  uniques?: { name: string; columns: string[] }[];
  foreignKeys?: { table: string; columns: Record<string, string> }[];
}

function table(spec: TableSpec): IntrospectedTable {
  return {
    name: spec.name,
    type: 'table',
    description: null,
    schema: 'public',
    primaryKey: spec.primaryKey ?? ['id'],
    columns: spec.columns.map((name) => ({ name, type: 'integer' })),
    partitions: [],
    partitionKey: [],
    uniques: spec.uniques ?? [],
    replicaIdentity: 'default',
    foreignKeys: (spec.foreignKeys ?? []).map((fk) => ({
      table: fk.table,
      schema: 'public',
      columns: fk.columns,
    })),
  };
}

/** model → its relation props, in emission order. */
function propsOf(specs: TableSpec[]): Record<string, string[]> {
  const derived = deriveRelations(
    specs.map((spec) => {
      const built = table(spec);
      return {
        table: built,
        modelName: modelName('public', built.name),
        propOf: (column: string) => camelCase(column),
      };
    }),
  );
  return Object.fromEntries(
    [...derived].map(([model, rels]) => [model, rels.map((rel) => rel.prop)]),
  );
}

test('relations: a belongsTo drops the referenced column, not just `_id`', () => {
  const props = propsOf([
    { name: 'warehouses', columns: ['id', 'code'] },
    {
      name: 'shipments',
      columns: ['id', 'warehouse_code', 'carrier_id'],
      foreignKeys: [
        { table: 'warehouses', columns: { warehouse_code: 'code' } },
      ],
    },
  ]);
  assertEq(props.Shipments, ['Warehouse'], 'natural-key FK');
});

test('relations: the fallback name is singular, whatever the column', () => {
  // A compound FK has no column to strip; `__id` strips to nothing. Both
  // fall back to the target model's name, which is a to-one and so reads
  // singular.
  const props = propsOf([
    { name: 'warehouses', columns: ['id', 'region', 'code'] },
    {
      name: 'shipments',
      columns: ['id', 'region', 'code'],
      foreignKeys: [
        { table: 'warehouses', columns: { region: 'region', code: 'code' } },
      ],
    },
    {
      name: 'labels',
      columns: ['id', '__id'],
      foreignKeys: [{ table: 'warehouses', columns: { __id: 'id' } }],
    },
  ]);
  assertEq(props.Shipments, ['Warehouse'], 'compound FK');
  assertEq(props.Labels, ['Warehouse'], 'a column that strips to nothing');
});

test('relations: a self FK never names its inverse after the model', () => {
  const props = propsOf([
    {
      name: 'categories',
      columns: ['id', 'parent_id'],
      foreignKeys: [{ table: 'categories', columns: { parent_id: 'id' } }],
    },
  ]);
  assertEq(props.Categories, ['Parent', 'CategoriesViaParent'], 'self FK');
});

test('relations: a belongsTo and an inverse never take one name', () => {
  // Mutual foreign keys: `users.profiles_id` gives `Profiles`, and the
  // inverse of `profiles.user_id` would have too (backlog B54).
  const props = propsOf([
    {
      name: 'profiles',
      columns: ['id', 'user_id'],
      foreignKeys: [{ table: 'users', columns: { user_id: 'id' } }],
    },
    {
      name: 'users',
      columns: ['id', 'profiles_id'],
      foreignKeys: [{ table: 'profiles', columns: { profiles_id: 'id' } }],
    },
  ]);
  assertEq(props.Users, ['Profiles', 'ProfilesViaUser'], 'users');
  assertEq(props.Profiles, ['User', 'Users'], 'profiles');
});

test('relations: a join table is keyed by its FKs, or unique over them', () => {
  const posts = { name: 'posts', columns: ['id'] };
  const tags = { name: 'tags', columns: ['id'] };
  const joinFks: TableSpec['foreignKeys'] = [
    { table: 'posts', columns: { post_id: 'id' } },
    { table: 'tags', columns: { tag_id: 'id' } },
  ];
  // The compound-PK shape: through relations, as before.
  const compound = propsOf([posts, tags, {
    name: 'post_tags',
    columns: ['post_id', 'tag_id'],
    primaryKey: ['post_id', 'tag_id'],
    foreignKeys: joinFks,
  }]);
  assertEq(
    compound.Posts,
    ['PostTags', 'TagsViaPostTags'],
    'compound-key join table',
  );

  // The surrogate-key shape, with the pair unique (backlog B53).
  const surrogate = propsOf([posts, tags, {
    name: 'post_tags',
    columns: ['id', 'post_id', 'tag_id'],
    uniques: [{ name: 'post_tags_pair', columns: ['post_id', 'tag_id'] }],
    foreignKeys: joinFks,
  }]);
  assertEq(
    surrogate.Posts,
    ['PostTags', 'TagsViaPostTags'],
    'surrogate-key join table',
  );

  // A surrogate key and no unique over the pair is not a join table: the
  // rows are not a set, so a through relation would double-count.
  const loose = propsOf([posts, tags, {
    name: 'post_tags',
    columns: ['id', 'post_id', 'tag_id'],
    foreignKeys: joinFks,
  }]);
  assertEq(loose.Posts, ['PostTags'], 'no key over the FK pair');
});

test('relations: a hasOne is named in the singular, through or not (B117)', () => {
  const props = propsOf([
    { name: 'users', columns: ['id'] },
    { name: 'badges', columns: ['id'] },
    {
      name: 'profiles',
      columns: ['id', 'user_id'],
      uniques: [{ name: 'profiles_user_id_key', columns: ['user_id'] }],
      foreignKeys: [{ table: 'users', columns: { user_id: 'id' } }],
    },
    // One badge per user: the user side of the join is unique.
    {
      name: 'user_badges',
      columns: ['user_id', 'badge_id'],
      primaryKey: ['user_id', 'badge_id'],
      uniques: [{ name: 'user_badges_user_id_key', columns: ['user_id'] }],
      foreignKeys: [
        { table: 'users', columns: { user_id: 'id' } },
        { table: 'badges', columns: { badge_id: 'id' } },
      ],
    },
  ]);
  assertEq(
    props.Users,
    ['Profile', 'UserBadge', 'BadgeViaUserBadges'],
    'hasOne and hasOneThrough',
  );
  assertEq(
    props.Badges,
    ['UserBadges', 'UsersViaUserBadges'],
    'the many side stays plural',
  );
});
