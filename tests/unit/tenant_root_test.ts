// The tenant root `generate` records (B284, specs/tenant-scopes.md "The
// artifact"): the one untagged table the tenant columns reference by a
// single-column foreign key — none when there is no such key, and none, said,
// when they reference several tables.
import { test } from '../runtime.ts';
import { assertEq } from './util.ts';
import { tenantKeyOf } from '../../src/cli/generate.ts';
import type { ModelMeta, RelationMeta } from '../../src/types/metadata.ts';

const column = (name: string) => ({
  column: name,
  pgType: 'integer',
  decode: 'number' as const,
  nullable: false,
  auto: false,
  generated: false,
});

/** A model; `tenant` tags its `workspaceId`. */
function meta(
  table: string,
  relations: Record<string, RelationMeta>,
  tenant = true,
): ModelMeta {
  return {
    table,
    schema: 'public',
    kind: 'table',
    columns: {
      id: column('id'),
      ...(tenant ? { workspaceId: column('workspace_id') } : {}),
    },
    primaryKey: ['id'],
    uniques: {},
    relations,
    replicaIdentity: 'default',
    ...(tenant ? { tenant: 'workspaceId' } : {}),
  } as ModelMeta;
}
const to = (target: string): RelationMeta => ({
  kind: 'belongsTo',
  target,
  pairs: [['workspaceId', 'id']],
});

test('tenant root: the one table the tenant columns reference (B284)', () => {
  const warned: string[] = [];
  const warn = (line: string) => void warned.push(line);
  const workspace = meta('workspaces', {}, false);
  assertEq(
    tenantKeyOf(
      {
        workspace,
        task: meta('tasks', { Workspace: to('workspace') }),
        // A tenant column that references a tagged table is no root.
        note: meta('notes', { Task: to('task') }),
      },
      'workspace_id',
      warn,
    ),
    {
      column: 'workspace_id',
      prop: 'workspaceId',
      root: { model: 'workspace', prop: 'id' },
    },
    'one root',
  );
  assertEq(
    tenantKeyOf({ task: meta('tasks', {}) }, 'workspace_id', warn),
    { column: 'workspace_id', prop: 'workspaceId' },
    'no foreign key, no root',
  );
  assertEq(warned, [], 'nothing said');
  assertEq(
    tenantKeyOf(
      {
        workspace,
        org: meta('orgs', {}, false),
        task: meta('tasks', { Workspace: to('workspace') }),
        member: meta('members', { Org: to('org') }),
      },
      'workspace_id',
      warn,
    ),
    { column: 'workspace_id', prop: 'workspaceId' },
    'several: no root',
  );
  assertEq(
    warned,
    [
      'cosmo generate: the tenant columns reference org.id, workspace.id — no one table is the tenant root, so a scoped client leaves their writes unaddressed by the scope (docs/tenancy/declaring.md)',
    ],
    'said',
  );
  assertEq(tenantKeyOf({ workspace }, undefined, warn), undefined, 'untagged');
});
