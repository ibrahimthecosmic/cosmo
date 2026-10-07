// Relation-derivation unit suite (src/cli/relations.ts): the naming and
// join-table rules, over hand-built introspection records — the shapes a
// database would have to be built to produce. The end-to-end version is
// `tests/integration/shapes_test.ts`.
import { test } from '../runtime.ts';
import { assertEq } from './util.ts';
import { camelCase, modelName } from '../../src/cli/naming.ts';
import {
  type DeriveOptions,
  deriveRelations,
  shapeKey,
} from '../../src/cli/relations.ts';
import {
  type IntrospectedTable,
  mergeDuplicates,
} from '../../src/cli/introspect.ts';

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

function derive(specs: TableSpec[], options: DeriveOptions = {}) {
  return deriveRelations(
    specs.map((spec) => {
      const built = table(spec);
      return {
        table: built,
        modelName: modelName('public', built.name),
        propOf: (column: string) => camelCase(column),
      };
    }),
    options,
  );
}

/** model → its relation props, in emission order. */
function propsOf(
  specs: TableSpec[],
  options: DeriveOptions = {},
): Record<string, string[]> {
  const derived = derive(specs, options);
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

test('relations: a leading `id_` / `fk_` marks a key like a trailing `_id` (B362)', () => {
  const props = propsOf([
    { name: 'categories', columns: ['id', 'name'] },
    {
      name: 'category_closure',
      columns: ['id_ancestor', 'id_descendant'],
      primaryKey: ['id_ancestor', 'id_descendant'],
      foreignKeys: [
        { table: 'categories', columns: { id_ancestor: 'id' } },
        { table: 'categories', columns: { id_descendant: 'id' } },
      ],
    },
    {
      name: 'orders',
      columns: ['id', 'fk_customer', 'fk_seller_id', 'buyer_fk', 'identity_id'],
      foreignKeys: [
        { table: 'categories', columns: { fk_customer: 'id' } },
        { table: 'categories', columns: { fk_seller_id: 'id' } },
        { table: 'categories', columns: { buyer_fk: 'id' } },
        { table: 'categories', columns: { identity_id: 'id' } },
      ],
    },
  ]);
  assertEq(
    props.CategoryClosure,
    ['Ancestor', 'Descendant'],
    'a closure table names its two ends',
  );
  assertEq(
    props.Orders,
    ['Buyer', 'Customer', 'Seller', 'Identity'],
    'either end, or both; `identity` keeps its word',
  );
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

/** What a pull of `specs` names, as the next pull holds it (B318). */
function namesOf(specs: TableSpec[]): DeriveOptions['previous'] {
  return new Map(
    [...derive(specs)].map(([model, rels]) => [
      model,
      new Map(rels.map((rel) => [shapeKey(rel), rel.prop])),
    ]),
  );
}

/** model.prop → the local half of its pairs: which key a name follows. */
function keysOf(specs: TableSpec[], options: DeriveOptions = {}) {
  return Object.fromEntries(
    [...derive(specs, options)].flatMap(([model, rels]) =>
      rels.map((rel) => [
        `${model}.${rel.prop}`,
        rel.pairs.map(([local]) => local).join(','),
      ])
    ),
  );
}

test('relations: a name the last pull gave stays on its key (B318)', () => {
  const v0: TableSpec[] = [
    { name: 'warehouses', columns: ['id', 'code'] },
    {
      name: 'shipments',
      columns: ['id', 'warehouse_id', 'warehouse_code'],
      foreignKeys: [{ table: 'warehouses', columns: { warehouse_id: 'id' } }],
    },
  ];
  const v1: TableSpec[] = [v0[0], {
    ...v0[1],
    foreignKeys: [
      ...v0[1].foreignKeys!,
      { table: 'warehouses', columns: { warehouse_code: 'code' } },
    ],
  }];
  // The schema alone: warehouse_code sorts first and takes the name, and
  // unchanged code would follow it.
  assertEq(keysOf(v1)['Shipments.Warehouse'], 'warehouseCode', 'schema-only');
  const held = keysOf(v1, { previous: namesOf(v0) });
  assertEq(held['Shipments.Warehouse'], 'warehouseId', 'held');
  assertEq(held['Shipments.WarehouseRef'], 'warehouseCode', 'the new key');
  assertEq(held['Warehouses.Shipments'], 'id', 'the inverse held');
  assertEq(
    propsOf(v1, { previous: namesOf(v0) }).Warehouses,
    ['Shipments', 'ShipmentsViaWarehouseRef'],
    'the new inverse takes the Via form',
  );
  // A hasOne held against a new belongsTo of its name.
  const p0: TableSpec[] = [
    { name: 'users', columns: ['id', 'profile_id'] },
    {
      name: 'profiles',
      columns: ['id', 'user_id'],
      uniques: [{ name: 'profiles_user_id_key', columns: ['user_id'] }],
      foreignKeys: [{ table: 'users', columns: { user_id: 'id' } }],
    },
  ];
  const p1: TableSpec[] = [{
    ...p0[0],
    foreignKeys: [{ table: 'profiles', columns: { profile_id: 'id' } }],
  }, p0[1]];
  assertEq(propsOf(p1).Users, ['Profile', 'ProfileViaUser'], 'schema-only');
  const sticky = derive(p1, { previous: namesOf(p0) });
  const users = sticky.get('Users')!;
  assertEq(
    users.map((rel) => `${rel.prop}:${rel.kind}`),
    ['ProfileRef:belongsTo', 'Profile:hasOne'],
    'the hasOne keeps Profile',
  );
  // Each side names the other as it is now called.
  const profiles = sticky.get('Profiles')!;
  assertEq(
    profiles.map((rel) => `${rel.prop}<-${rel.reverseProp}`),
    ['User<-Profile', 'Users<-ProfileRef'],
    'reverse props',
  );
  // Through names hold too, and a fresh one never takes a held name.
  const t0: TableSpec[] = [
    { name: 'posts', columns: ['id'] },
    { name: 'tags', columns: ['id'] },
    {
      name: 'post_tags',
      columns: ['post_id', 'tag_id'],
      primaryKey: ['post_id', 'tag_id'],
      foreignKeys: [
        { table: 'posts', columns: { post_id: 'id' } },
        { table: 'tags', columns: { tag_id: 'id' } },
      ],
    },
  ];
  const renamed = namesOf(t0)!;
  // Stand in for a cosmo whose rule named it otherwise.
  const posts = new Map(renamed.get('Posts'));
  for (const [key, prop] of posts) {
    if (prop === 'TagsViaPostTags') posts.set(key, 'Tags');
  }
  const previous = new Map(renamed);
  previous.set('Posts', posts);
  const through = derive(t0, { previous });
  assertEq(
    through.get('Posts')!.map((rel) => rel.prop),
    ['PostTags', 'Tags'],
    'the through name held',
  );
  assertEq(
    through.get('Tags')!.find((rel) => rel.kind === 'hasManyThrough')!
      .reverseProp,
    'Tags',
    'its reverse names it',
  );
});

test('relations: a tenant join table keeps its through relations (B323)', () => {
  const tenantFk = { table: 'workspaces', columns: { workspace_id: 'id' } };
  const pair: NonNullable<TableSpec['foreignKeys']> = [
    { table: 'tasks', columns: { task_id: 'id' } },
    { table: 'labels', columns: { label_id: 'id' } },
  ];
  const schema = (join: Partial<TableSpec>): TableSpec[] => [
    { name: 'workspaces', columns: ['id'] },
    { name: 'tasks', columns: ['id', 'workspace_id'] },
    { name: 'labels', columns: ['id', 'workspace_id'] },
    {
      name: 'task_labels',
      columns: ['id', 'workspace_id', 'task_id', 'label_id'],
      primaryKey: ['task_id', 'label_id'],
      foreignKeys: [tenantFk, ...pair],
      ...join,
    },
  ];
  const throughs = (specs: TableSpec[], tenantKey?: string) =>
    (derive(specs, tenantKey === undefined ? {} : { tenantKey }).get('Tasks') ??
      [])
      .filter((rel) => rel.kind === 'hasManyThrough').map((rel) => rel.prop);
  assertEq(throughs(schema({})), [], 'three foreign keys: not a join table');
  assertEq(
    throughs(schema({}), 'workspace_id'),
    ['LabelsViaTaskLabels'],
    'the tenant FK does not count',
  );
  assertEq(
    throughs(
      schema({ primaryKey: ['workspace_id', 'task_id', 'label_id'] }),
      'workspace_id',
    ),
    ['LabelsViaTaskLabels'],
    'the tenant column in the key',
  );
  assertEq(
    throughs(
      schema({
        primaryKey: ['id'],
        uniques: [{
          name: 'task_labels_key',
          columns: ['workspace_id', 'task_id', 'label_id'],
        }],
      }),
      'workspace_id',
    ),
    ['LabelsViaTaskLabels'],
    'a surrogate key and a unique with the tenant column',
  );
  assertEq(
    throughs(
      schema({ primaryKey: ['id'], uniques: [] }),
      'workspace_id',
    ),
    [],
    'no key over the pair',
  );
  // An audit FK is a third key whatever the tenancy.
  assertEq(
    throughs(
      schema({
        columns: ['workspace_id', 'task_id', 'label_id', 'added_by'],
        foreignKeys: [tenantFk, ...pair, {
          table: 'tasks',
          columns: { added_by: 'id' },
        }],
      }),
      'workspace_id',
    ),
    [],
    'four foreign keys',
  );
});

test('relations: a compound key is named by the columns that tell it apart (B334)', () => {
  // GitLab's p_ci_builds: three keys into one partitioned table, each
  // carrying the partition column. They were PCiPipeline, PCiPipelineRef
  // and PCiPipelineRefRef, the first being the pipeline that cancelled the
  // build.
  const props = propsOf([
    {
      name: 'pipelines',
      columns: ['id', 'partition_id'],
      primaryKey: ['id', 'partition_id'],
    },
    {
      name: 'builds',
      columns: [
        'id',
        'partition_id',
        'commit_id',
        'auto_canceled_by_partition_id',
        'auto_canceled_by_id',
        'upstream_partition',
        'upstream',
      ],
      foreignKeys: [
        {
          table: 'pipelines',
          columns: {
            auto_canceled_by_partition_id: 'partition_id',
            auto_canceled_by_id: 'id',
          },
        },
        {
          table: 'pipelines',
          columns: { partition_id: 'partition_id', commit_id: 'id' },
        },
        // Nothing to tell this one apart by: the target's name.
        {
          table: 'pipelines',
          columns: { upstream_partition: 'partition_id', upstream: 'id' },
        },
      ],
    },
    // cosmo's own tenancy shape (docs/tenancy.md).
    { name: 'users', columns: ['id', 'tenant_id'] },
    {
      name: 'tasks',
      columns: ['id', 'tenant_id', 'assignee_id', 'reporter_id', 'owner'],
      foreignKeys: [
        {
          table: 'users',
          columns: { tenant_id: 'tenant_id', assignee_id: 'id' },
        },
        {
          table: 'users',
          columns: { tenant_id: 'tenant_id', reporter_id: 'id' },
        },
        // One telling column, no suffix to drop: the target's name.
        { table: 'users', columns: { tenant_id: 'tenant_id', owner: 'id' } },
      ],
    },
    // Every pair the same name on both sides: nothing to drop.
    {
      name: 'sites',
      columns: ['region', 'code'],
      primaryKey: ['region', 'code'],
    },
    {
      name: 'visits',
      columns: ['id', 'region', 'code'],
      foreignKeys: [{
        table: 'sites',
        columns: { region: 'region', code: 'code' },
      }],
    },
  ]);
  assertEq(
    props.Builds,
    ['AutoCanceledBy', 'Commit', 'Pipeline'],
    'the partition column says nothing',
  );
  assertEq(
    [...props.Tasks].sort(),
    ['Assignee', 'Reporter', 'User'],
    'the tenant column',
  );
  assertEq(props.Visits, ['Site'], 'all shared: the target');
});

test('duplicate foreign keys merge to one, keeping the stronger action (B331)', () => {
  const fk = (
    columns: Record<string, string>,
    actions: { onDelete?: 'cascade' | 'setNull'; onUpdate?: 'cascade' } = {},
  ) => ({ schema: 'public', table: 'projects', columns, ...actions });
  assertEq(
    mergeDuplicates([
      fk({ project_id: 'id' }), // none, then cascade: the later wins
      fk({ project_id: 'id' }, { onDelete: 'cascade' }),
      fk({ a: 'x', b: 'y' }, { onDelete: 'setNull', onUpdate: 'cascade' }),
      fk({ b: 'y', a: 'x' }, { onDelete: 'cascade' }), // same pairs, reordered
      fk({ a: 'x', b: 'y' }, { onDelete: 'setNull' }), // weaker: kept cascade
      fk({ a: 'x', b: 'y' }), // none: the actions so far stand
      fk({ project_id: 'id' }, { onDelete: 'setNull' }),
      { ...fk({ project_id: 'id' }), table: 'other' }, // another target
      fk({ c: 'z' }), // neither deletes anything: no onDelete
      fk({ c: 'z' }, { onUpdate: 'cascade' }),
    ]),
    [
      fk({ project_id: 'id' }, { onDelete: 'cascade' }),
      fk({ a: 'x', b: 'y' }, { onDelete: 'cascade', onUpdate: 'cascade' }),
      { ...fk({ project_id: 'id' }), table: 'other' },
      fk({ c: 'z' }, { onUpdate: 'cascade' }),
    ],
    'one key per (table, column pairs), the stronger of each action',
  );
});
