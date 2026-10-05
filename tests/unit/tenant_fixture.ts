// The tenant-scope fixture (specs/tenant-scopes.md, B260): what `generate`
// wrote for a workspace schema with `cosmo.json#tenantKey: workspace_id` —
// tasks (soft-deleted, unique per workspace by number), members (keyed by
// workspace and user), labels linked to tasks through task_labels, one
// settings row per workspace, a nullable-keyed audit table pull left
// untagged, comments (no workspace_id: unscoped), and a view over tasks.
import type { CosmoMetadata } from '../../src/types/metadata.ts';

export const TENANT_METADATA = {
  'version': 3,
  'generatedBy': 'test',
  'sourceHash': 'tenant-fixture',
  'tenantKey': {
    'column': 'workspace_id',
    'prop': 'workspaceId',
  },
  'models': {
    'audit': {
      'table': 'audit',
      'schema': 'public',
      'kind': 'table',
      'columns': {
        'id': {
          'column': 'id',
          'pgType': 'integer',
          'decode': 'number',
          'nullable': false,
          'auto': true,
          'generated': false,
        },
        'workspaceId': {
          'column': 'workspace_id',
          'pgType': 'integer',
          'decode': 'number',
          'nullable': true,
          'auto': false,
          'generated': false,
        },
        'note': {
          'column': 'note',
          'pgType': 'text',
          'decode': 'string',
          'nullable': true,
          'auto': false,
          'generated': false,
        },
      },
      'primaryKey': [
        'id',
      ],
      'uniques': {},
      'relations': {},
      'replicaIdentity': 'default',
    },
    'comment': {
      'table': 'comments',
      'schema': 'public',
      'kind': 'table',
      'columns': {
        'id': {
          'column': 'id',
          'pgType': 'integer',
          'decode': 'number',
          'nullable': false,
          'auto': true,
          'generated': false,
        },
        'taskId': {
          'column': 'task_id',
          'pgType': 'integer',
          'decode': 'number',
          'nullable': false,
          'auto': false,
          'generated': false,
        },
        'body': {
          'column': 'body',
          'pgType': 'text',
          'decode': 'string',
          'nullable': false,
          'auto': false,
          'generated': false,
        },
      },
      'primaryKey': [
        'id',
      ],
      'uniques': {},
      'relations': {
        'Task': {
          'kind': 'belongsTo',
          'target': 'task',
          'pairs': [
            [
              'taskId',
              'id',
            ],
          ],
        },
      },
      'replicaIdentity': 'default',
    },
    'label': {
      'table': 'labels',
      'schema': 'public',
      'kind': 'table',
      'columns': {
        'id': {
          'column': 'id',
          'pgType': 'integer',
          'decode': 'number',
          'nullable': false,
          'auto': true,
          'generated': false,
        },
        'workspaceId': {
          'column': 'workspace_id',
          'pgType': 'integer',
          'decode': 'number',
          'nullable': false,
          'auto': false,
          'generated': false,
        },
        'name': {
          'column': 'name',
          'pgType': 'text',
          'decode': 'string',
          'nullable': false,
          'auto': false,
          'generated': false,
        },
      },
      'primaryKey': [
        'id',
      ],
      'uniques': {},
      'tenant': 'workspaceId',
      'relations': {
        'Workspace': {
          'kind': 'belongsTo',
          'target': 'workspace',
          'pairs': [
            [
              'workspaceId',
              'id',
            ],
          ],
        },
        'TaskLabels': {
          'kind': 'hasMany',
          'target': 'taskLabel',
          'pairs': [
            [
              'id',
              'labelId',
            ],
          ],
        },
        'TasksViaTaskLabels': {
          'kind': 'hasManyThrough',
          'target': 'task',
          'pairs': [
            [
              'id',
              'labelId',
            ],
          ],
          'through': 'taskLabel',
          'targetPairs': [
            [
              'taskId',
              'id',
            ],
          ],
        },
      },
      'replicaIdentity': 'default',
    },
    'member': {
      'table': 'members',
      'schema': 'public',
      'kind': 'table',
      'columns': {
        'workspaceId': {
          'column': 'workspace_id',
          'pgType': 'integer',
          'decode': 'number',
          'nullable': false,
          'auto': false,
          'generated': false,
        },
        'userId': {
          'column': 'user_id',
          'pgType': 'integer',
          'decode': 'number',
          'nullable': false,
          'auto': false,
          'generated': false,
        },
        'role': {
          'column': 'role',
          'pgType': 'text',
          'decode': 'string',
          'nullable': false,
          'auto': false,
          'generated': false,
        },
      },
      'primaryKey': [
        'workspaceId',
        'userId',
      ],
      'uniques': {},
      'tenant': 'workspaceId',
      'relations': {
        'Workspace': {
          'kind': 'belongsTo',
          'target': 'workspace',
          'pairs': [
            [
              'workspaceId',
              'id',
            ],
          ],
        },
      },
      'replicaIdentity': 'default',
    },
    'setting': {
      'table': 'settings',
      'schema': 'public',
      'kind': 'table',
      'columns': {
        'workspaceId': {
          'column': 'workspace_id',
          'pgType': 'integer',
          'decode': 'number',
          'nullable': false,
          'auto': false,
          'generated': false,
        },
        'theme': {
          'column': 'theme',
          'pgType': 'text',
          'decode': 'string',
          'nullable': false,
          'auto': false,
          'generated': false,
        },
      },
      'primaryKey': [
        'workspaceId',
      ],
      'uniques': {},
      'tenant': 'workspaceId',
      'relations': {
        'Workspace': {
          'kind': 'belongsTo',
          'target': 'workspace',
          'pairs': [
            [
              'workspaceId',
              'id',
            ],
          ],
        },
      },
      'replicaIdentity': 'default',
    },
    'taskLabel': {
      'table': 'task_labels',
      'schema': 'public',
      'kind': 'table',
      'columns': {
        'taskId': {
          'column': 'task_id',
          'pgType': 'integer',
          'decode': 'number',
          'nullable': false,
          'auto': false,
          'generated': false,
        },
        'labelId': {
          'column': 'label_id',
          'pgType': 'integer',
          'decode': 'number',
          'nullable': false,
          'auto': false,
          'generated': false,
        },
        'workspaceId': {
          'column': 'workspace_id',
          'pgType': 'integer',
          'decode': 'number',
          'nullable': false,
          'auto': false,
          'generated': false,
        },
      },
      'primaryKey': [
        'taskId',
        'labelId',
      ],
      'uniques': {},
      'tenant': 'workspaceId',
      'relations': {
        'Label': {
          'kind': 'belongsTo',
          'target': 'label',
          'pairs': [
            [
              'labelId',
              'id',
            ],
          ],
        },
        'Task': {
          'kind': 'belongsTo',
          'target': 'task',
          'pairs': [
            [
              'taskId',
              'id',
            ],
          ],
        },
      },
      'replicaIdentity': 'default',
    },
    'taskTitle': {
      'table': 'task_titles',
      'schema': 'public',
      'kind': 'view',
      'columns': {
        'id': {
          'column': 'id',
          'pgType': 'integer',
          'decode': 'number',
          'nullable': true,
          'auto': false,
          'generated': false,
        },
        'workspaceId': {
          'column': 'workspace_id',
          'pgType': 'integer',
          'decode': 'number',
          'nullable': true,
          'auto': false,
          'generated': false,
        },
        'title': {
          'column': 'title',
          'pgType': 'text',
          'decode': 'string',
          'nullable': true,
          'auto': false,
          'generated': false,
        },
      },
      'primaryKey': [],
      'uniques': {},
      'tenant': 'workspaceId',
      'relations': {},
      'replicaIdentity': 'nothing',
      'reads': [
        {
          'table': 'tasks',
          'schema': 'public',
        },
      ],
    },
    'task': {
      'table': 'tasks',
      'schema': 'public',
      'kind': 'table',
      'columns': {
        'id': {
          'column': 'id',
          'pgType': 'integer',
          'decode': 'number',
          'nullable': false,
          'auto': true,
          'generated': false,
        },
        'workspaceId': {
          'column': 'workspace_id',
          'pgType': 'integer',
          'decode': 'number',
          'nullable': false,
          'auto': false,
          'generated': false,
        },
        'number': {
          'column': 'number',
          'pgType': 'integer',
          'decode': 'number',
          'nullable': false,
          'auto': false,
          'generated': false,
        },
        'title': {
          'column': 'title',
          'pgType': 'text',
          'decode': 'string',
          'nullable': false,
          'auto': false,
          'generated': false,
        },
        'deletedAt': {
          'column': 'deleted_at',
          'pgType': 'timestamp with time zone',
          'decode': 'date',
          'nullable': true,
          'auto': false,
          'generated': false,
        },
      },
      'primaryKey': [
        'id',
      ],
      'uniques': {
        'tasksWorkspaceIdNumberKey': [
          'workspaceId',
          'number',
        ],
      },
      'tenant': 'workspaceId',
      'relations': {
        'Workspace': {
          'kind': 'belongsTo',
          'target': 'workspace',
          'pairs': [
            [
              'workspaceId',
              'id',
            ],
          ],
        },
        'Comments': {
          'kind': 'hasMany',
          'target': 'comment',
          'pairs': [
            [
              'id',
              'taskId',
            ],
          ],
        },
        'TaskLabels': {
          'kind': 'hasMany',
          'target': 'taskLabel',
          'pairs': [
            [
              'id',
              'taskId',
            ],
          ],
        },
        'LabelsViaTaskLabels': {
          'kind': 'hasManyThrough',
          'target': 'label',
          'pairs': [
            [
              'id',
              'taskId',
            ],
          ],
          'through': 'taskLabel',
          'targetPairs': [
            [
              'labelId',
              'id',
            ],
          ],
        },
      },
      'replicaIdentity': 'default',
      'deletedAt': 'deletedAt',
    },
    'workspace': {
      'table': 'workspaces',
      'schema': 'public',
      'kind': 'table',
      'columns': {
        'id': {
          'column': 'id',
          'pgType': 'integer',
          'decode': 'number',
          'nullable': false,
          'auto': true,
          'generated': false,
        },
        'name': {
          'column': 'name',
          'pgType': 'text',
          'decode': 'string',
          'nullable': false,
          'auto': false,
          'generated': false,
        },
      },
      'primaryKey': [
        'id',
      ],
      'uniques': {},
      'relations': {
        'Labels': {
          'kind': 'hasMany',
          'target': 'label',
          'pairs': [
            [
              'id',
              'workspaceId',
            ],
          ],
        },
        'Members': {
          'kind': 'hasMany',
          'target': 'member',
          'pairs': [
            [
              'id',
              'workspaceId',
            ],
          ],
        },
        'Setting': {
          'kind': 'hasOne',
          'target': 'setting',
          'pairs': [
            [
              'id',
              'workspaceId',
            ],
          ],
        },
        'Tasks': {
          'kind': 'hasMany',
          'target': 'task',
          'pairs': [
            [
              'id',
              'workspaceId',
            ],
          ],
        },
      },
      'replicaIdentity': 'default',
    },
  },
  'enums': {},
} as CosmoMetadata;
