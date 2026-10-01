// The inverse side of a polymorphic belongsTo (B105): its own fixture. Three
// record models own revisions through one polymorphic `record`; Comment's
// arm has two values. Labels tag articles and videos through `tagging`,
// whose `taggable` end is polymorphic too (the far arm of `label.articles`,
// the near arm of `article.labels`).
import type {
  ColumnMeta,
  CosmoMetadata,
  DecodeFamily,
  ModelMeta,
  RelationMeta,
} from '../../src/types/metadata.ts';

function col(
  column: string,
  pgType: string,
  decode: DecodeFamily,
  extra: Partial<ColumnMeta> = {},
): ColumnMeta {
  return {
    column,
    pgType,
    decode,
    nullable: false,
    auto: false,
    generated: false,
    ...extra,
  };
}

const revisions: RelationMeta = {
  kind: 'hasMany',
  target: 'revision',
  pairs: [['id', 'recordId']],
};

function owner(table: string, relations: ModelMeta['relations']): ModelMeta {
  return {
    table,
    schema: 'public',
    kind: 'table',
    columns: {
      id: col('id', 'integer', 'number', { auto: true }),
      title: col('title', 'text', 'string'),
    },
    primaryKey: ['id'],
    uniques: {},
    relations,
    replicaIdentity: 'default',
  };
}

export const POLY: CosmoMetadata = {
  version: 2,
  generatedBy: 'test',
  sourceHash: 'polymorphic-inverse-fixture',
  models: {
    article: owner('articles', {
      revisions,
      labels: {
        kind: 'hasManyThrough',
        target: 'label',
        through: 'tagging',
        pairs: [['id', 'taggableId']],
        targetPairs: [['labelId', 'id']],
      },
    }),
    video: owner('videos', {
      revisions,
      latest: {
        kind: 'hasOne',
        target: 'revision',
        pairs: [['id', 'recordId']],
      },
    }),
    comment: owner('comments', { revisions }),
    revision: {
      table: 'revisions',
      schema: 'public',
      kind: 'table',
      columns: {
        id: col('id', 'integer', 'number', { auto: true }),
        entity: col('entity', 'revision_table', 'enum:revisionTable'),
        recordId: col('record_id', 'integer', 'number'),
        body: col('body', 'text', 'string'),
      },
      primaryKey: ['id'],
      uniques: {},
      relations: {
        record: {
          kind: 'belongsTo',
          target: 'article',
          pairs: [['recordId', 'id']],
          discriminator: {
            column: 'entity',
            map: {
              Article: 'article',
              Video: 'video',
              Comment: 'comment',
              'legacy-note': 'comment',
            },
          },
        },
      },
      replicaIdentity: 'default',
    },
    label: owner('labels', {
      articles: {
        kind: 'hasManyThrough',
        target: 'article',
        through: 'tagging',
        pairs: [['id', 'labelId']],
        targetPairs: [['taggableId', 'id']],
      },
    }),
    tagging: {
      table: 'taggings',
      schema: 'public',
      kind: 'table',
      columns: {
        id: col('id', 'integer', 'number', { auto: true }),
        labelId: col('label_id', 'integer', 'number'),
        taggableType: col('taggable_type', 'text', 'string'),
        taggableId: col('taggable_id', 'integer', 'number'),
      },
      primaryKey: ['id'],
      uniques: {},
      relations: {
        label: {
          kind: 'belongsTo',
          target: 'label',
          pairs: [['labelId', 'id']],
        },
        taggable: {
          kind: 'belongsTo',
          target: 'article',
          pairs: [['taggableId', 'id']],
          discriminator: {
            column: 'taggableType',
            map: { Article: 'article', Video: 'video' },
          },
        },
      },
      replicaIdentity: 'default',
    },
  },
  enums: {
    revisionTable: {
      kind: 'enum',
      pgName: 'revision_table',
      schema: 'public',
      members: ['Article', 'Video', 'Comment', 'legacy-note'],
    },
  },
};
