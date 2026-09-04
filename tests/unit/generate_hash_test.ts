// `sourceHash` is a fingerprint of the extracted metadata (backlog B4): the
// same model set hashes the same regardless of object insertion order or
// `undefined` members, and any value change moves it.
import { test } from '../runtime.ts';
import { hashMetadata } from '../../src/cli/generate.ts';
import type { CosmoMetadata } from '../../src/types/mod.ts';
import { assert } from '../integration/util.ts';

type Models = CosmoMetadata['models'];
type Enums = CosmoMetadata['enums'];

const enums: Enums = {
  mood: {
    kind: 'enum',
    pgName: 'mood',
    schema: 'public',
    members: ['happy', 'sad'],
  },
};

const user = {
  table: 'users',
  schema: 'public',
  kind: 'table',
  primaryKey: ['id'],
  columns: {
    id: { column: 'id', pgType: 'integer', nullable: false },
    name: { column: 'name', pgType: 'text', nullable: false },
  },
  relations: {},
  deletedAt: undefined,
} as unknown as Models[string];

test('sourceHash: canonical over key order and undefined members', () => {
  const a = hashMetadata({ user }, enums);
  // Same content, every level in a different insertion order, the optional
  // member absent instead of undefined, a null kept as null.
  const reordered = {
    relations: {},
    columns: {
      name: { nullable: false, pgType: 'text', column: 'name' },
      id: { nullable: false, column: 'id', pgType: 'integer' },
    },
    primaryKey: ['id'],
    kind: 'table',
    schema: 'public',
    table: 'users',
  } as unknown as Models[string];
  const b = hashMetadata({ user: reordered }, {
    mood: {
      members: ['happy', 'sad'],
      schema: 'public',
      pgName: 'mood',
      kind: 'enum',
    },
  });
  assert(a === b, 'insertion order and undefined do not change the hash');
  assert(a.length === 64, 'sha256 hex');

  const withNull = {
    ...reordered,
    partitionKey: null,
  } as unknown as Models[string];
  assert(hashMetadata({ user: withNull }, enums) !== a, 'null is a value');

  const renamedColumn = {
    ...user,
    columns: { ...user.columns, name: { ...user.columns.name, column: 'nm' } },
  } as Models[string];
  assert(hashMetadata({ user: renamedColumn }, enums) !== a, 'value change');
  assert(
    hashMetadata({ user }, { ...enums, other: enums.mood }) !== a,
    'enum change',
  );
  assert(
    hashMetadata({ user }, {
      mood: {
        kind: 'enum',
        pgName: 'mood',
        schema: 'public',
        members: ['sad', 'happy'],
      },
    }) !== a,
    'array order is a value',
  );
});
