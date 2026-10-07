// Shared harness for the unit suites: a hand-authored metadata fixture, a
// compile context over a lazy (never-connected) driver instance, and a
// renderer that turns compiled fragments into the exact SQL text +
// parameters the wire would carry — via the driver's own `stringify`, so
// the tests exercise the same serialization production uses.
import postgres from 'postgres';
import type { Fragment } from 'postgres';
// Not part of the package's export map; reached by path. The unit suites
// are Deno-only (tsc never compiles tests/), so the direct file import is
// safe — and it is the one way to build query text without a connection.
import { stringify } from '../../node_modules/postgres/src/types.js';
import type { CosmoMetadata } from '../../src/types/metadata.ts';
import type { Ctx } from '../../src/client/context.ts';
import { render as cacheRender } from '../../src/client/cache.ts';
import {
  buildSchema,
  type RuntimeCodecsConfig,
  type RuntimeCustomConfig,
  type RuntimeModel,
  type RuntimeScalarsConfig,
  type RuntimeSchema,
} from '../../src/client/schema.ts';

// Lazy by design: postgres.js opens no socket until a query is awaited, and
// the unit suites never await one.
export const sql = postgres('postgres://unit:unit@127.0.0.1:1/unit');

export interface Rendered {
  text: string;
  params: unknown[];
  /** The type OID each parameter is bound with — 0 where the server infers
   * it. */
  types: unknown[];
}

/** Build the statement text + parameter list exactly as the driver would on
 * execute (connection.js `build`) — and assert the statement cache's own
 * renderer (src/client/cache.ts#render) agrees, so every SQL pin in the
 * suite doubles as a serializer-equivalence check. */
export function render(fragment: Fragment): Rendered {
  const query = fragment as unknown as { strings: string[]; args: unknown[] };
  const params: unknown[] = [];
  const types: unknown[] = [];
  const text = stringify(
    query,
    query.strings[0],
    query.args[0],
    params,
    types,
    (sql as unknown as { options: unknown }).options,
  ) as string;
  const ours = cacheRender(sql, fragment);
  if (ours.text !== text) {
    throw new Error(
      `cache renderer disagrees with the driver\n  driver: ${text}\n  cache:  ${ours.text}`,
    );
  }
  // The driver unwraps typed parameters (`sql.json`) as it renders; the
  // cache keeps them wrapped so `unsafe` sees the type — compare unwrapped.
  const unwrapped = ours.params.map((entry) =>
    entry !== null && typeof entry === 'object' &&
      Object.getPrototypeOf(entry) === Object.getPrototypeOf(sql.json(null))
      ? (entry as { value: unknown }).value
      : entry
  );
  assertEq(unwrapped, params, 'cache renderer parameters');
  return { text, params, types };
}

// ---------------------- the fixture schema ----------------------

export const METADATA: CosmoMetadata = {
  version: 2,
  generatedBy: 'test',
  sourceHash: 'unit-fixture',
  models: {
    user: {
      table: 'users',
      schema: 'public',
      kind: 'table',
      columns: {
        id: {
          column: 'id',
          pgType: 'integer',
          decode: 'number',
          nullable: false,
          auto: true,
          generated: false,
        },
        email: {
          column: 'email',
          pgType: 'text',
          decode: 'string',
          nullable: false,
          auto: false,
          generated: false,
        },
        name: {
          column: 'name',
          pgType: 'text',
          decode: 'string',
          nullable: true,
          auto: false,
          generated: false,
        },
        age: {
          column: 'age',
          pgType: 'integer',
          decode: 'number',
          nullable: true,
          auto: false,
          generated: false,
        },
        active: {
          column: 'active',
          pgType: 'boolean',
          decode: 'boolean',
          nullable: false,
          auto: false,
          generated: false,
        },
        role: {
          column: 'role',
          pgType: 'role',
          decode: 'enum:role',
          nullable: false,
          auto: false,
          generated: false,
        },
        tags: {
          column: 'tags',
          pgType: 'text[]',
          decode: 'scalarList:string',
          nullable: false,
          auto: false,
          generated: false,
        },
        profile: {
          column: 'profile',
          pgType: 'jsonb',
          decode: 'json',
          nullable: true,
          auto: false,
          generated: false,
        },
        // A hidden column (specs/hidden-columns.md): physically present,
        // never in a default projection.
        secret: {
          column: 'secret',
          pgType: 'text',
          decode: 'string',
          nullable: false,
          auto: false,
          generated: false,
          hidden: true,
        },
        createdAt: {
          column: 'created_at',
          pgType: 'timestamp with time zone',
          decode: 'date',
          nullable: false,
          auto: true,
          generated: false,
        },
      },
      primaryKey: ['id'],
      uniques: { email: ['email'] },
      relations: {
        posts: { kind: 'hasMany', target: 'post', pairs: [['id', 'authorId']] },
      },
      replicaIdentity: 'default',
    },
    post: {
      table: 'posts',
      schema: 'public',
      kind: 'table',
      columns: {
        id: {
          column: 'id',
          pgType: 'integer',
          decode: 'number',
          nullable: false,
          auto: true,
          generated: false,
        },
        authorId: {
          column: 'author_id',
          pgType: 'integer',
          decode: 'number',
          nullable: false,
          auto: false,
          generated: false,
        },
        title: {
          column: 'title',
          pgType: 'text',
          decode: 'string',
          nullable: false,
          auto: false,
          generated: false,
        },
        views: {
          column: 'views',
          pgType: 'bigint',
          decode: 'bigint',
          nullable: false,
          auto: false,
          generated: false,
        },
        published: {
          column: 'published',
          pgType: 'boolean',
          decode: 'boolean',
          nullable: false,
          auto: false,
          generated: false,
        },
        deletedAt: {
          column: 'deleted_at',
          pgType: 'timestamp with time zone',
          decode: 'date',
          nullable: true,
          auto: false,
          generated: false,
        },
      },
      primaryKey: ['id'],
      uniques: {},
      deletedAt: 'deletedAt',
      relations: {
        author: {
          kind: 'belongsTo',
          target: 'user',
          pairs: [['authorId', 'id']],
        },
        tags: {
          kind: 'hasManyThrough',
          target: 'tag',
          through: 'postTag',
          pairs: [['id', 'postId']],
          targetPairs: [['tagId', 'id']],
        },
      },
      replicaIdentity: 'full',
    },
    tag: {
      table: 'tags',
      schema: 'public',
      kind: 'table',
      columns: {
        id: {
          column: 'id',
          pgType: 'integer',
          decode: 'number',
          nullable: false,
          auto: true,
          generated: false,
        },
        label: {
          column: 'label',
          pgType: 'text',
          decode: 'string',
          nullable: false,
          auto: false,
          generated: false,
        },
      },
      primaryKey: ['id'],
      uniques: { label: ['label'] },
      relations: {},
      replicaIdentity: 'default',
    },
    postTag: {
      table: 'post_tags',
      schema: 'public',
      kind: 'table',
      columns: {
        postId: {
          column: 'post_id',
          pgType: 'integer',
          decode: 'number',
          nullable: false,
          auto: false,
          generated: false,
        },
        tagId: {
          column: 'tag_id',
          pgType: 'integer',
          decode: 'number',
          nullable: false,
          auto: false,
          generated: false,
        },
      },
      primaryKey: ['postId', 'tagId'],
      uniques: {},
      relations: {},
      replicaIdentity: 'default',
    },
    article: {
      table: 'articles',
      schema: 'public',
      kind: 'table',
      columns: {
        id: {
          column: 'id',
          pgType: 'integer',
          decode: 'number',
          nullable: false,
          auto: true,
          generated: false,
        },
        slug: {
          column: 'slug',
          pgType: 'text',
          decode: 'string',
          nullable: false,
          auto: false,
          generated: false,
        },
        title: {
          column: 'title',
          pgType: 'text',
          decode: 'string',
          nullable: false,
          auto: false,
          generated: false,
        },
      },
      primaryKey: ['id'],
      uniques: { slug: ['slug'] },
      relations: {},
      i18n: {
        table: 'article_i18n',
        schema: 'public',
        langColumn: 'lang',
        parentColumn: 'article_id',
        columns: ['title'],
      },
      replicaIdentity: 'default',
    },
    note: {
      table: 'notes',
      schema: 'public',
      kind: 'table',
      columns: {
        id: {
          column: 'id',
          pgType: 'integer',
          decode: 'number',
          nullable: false,
          auto: true,
          generated: false,
        },
        kind: {
          column: 'kind',
          pgType: 'text',
          decode: 'string',
          nullable: false,
          auto: false,
          generated: false,
        },
        subjectId: {
          column: 'subject_id',
          pgType: 'integer',
          decode: 'number',
          nullable: true,
          auto: false,
          generated: false,
        },
      },
      primaryKey: ['id'],
      uniques: {},
      relations: {
        // Polymorphic BelongsTo: two discriminator values share one arm.
        subject: {
          kind: 'belongsTo',
          target: 'user',
          pairs: [['subjectId', 'id']],
          discriminator: {
            column: 'kind',
            map: { user: 'user', post: 'post', legacy: 'post' },
          },
        },
      },
      replicaIdentity: 'default',
    },
    // Extensible scalars (specs/extensible-scalars.md): text-carried citext,
    // an ltree the (unit) codec parses to string[], a dimensioned and a bare
    // vector.
    document: {
      table: 'documents',
      schema: 'public',
      kind: 'table',
      columns: {
        id: {
          column: 'id',
          pgType: 'integer',
          decode: 'number',
          nullable: false,
          auto: true,
          generated: false,
        },
        handle: {
          column: 'handle',
          pgType: 'citext',
          decode: 'opaque',
          nullable: false,
          auto: false,
          generated: false,
        },
        path: {
          column: 'path',
          pgType: 'ltree',
          decode: 'opaque',
          nullable: false,
          auto: false,
          generated: false,
        },
        embedding: {
          column: 'embedding',
          pgType: 'vector(3)',
          decode: 'vector',
          nullable: true,
          auto: false,
          generated: false,
          dims: 3,
        },
        anyVec: {
          column: 'any_vec',
          pgType: 'vector',
          decode: 'vector',
          nullable: false,
          auto: false,
          generated: false,
        },
      },
      primaryKey: ['id'],
      uniques: { handle: ['handle'] },
      relations: {},
      replicaIdentity: 'default',
    },
    // cosmo-maintained columns (specs/timestamps-versions.md) beside a
    // soft-delete marker: every update-kind verb bumps both.
    memo: {
      table: 'memos',
      schema: 'public',
      kind: 'table',
      columns: {
        id: {
          column: 'id',
          pgType: 'integer',
          decode: 'number',
          nullable: false,
          auto: true,
          generated: false,
        },
        body: {
          column: 'body',
          pgType: 'text',
          decode: 'string',
          nullable: false,
          auto: false,
          generated: false,
        },
        updatedAt: {
          column: 'updated_at',
          pgType: 'timestamp with time zone',
          decode: 'date',
          nullable: false,
          auto: true,
          generated: false,
        },
        version: {
          column: 'version',
          pgType: 'integer',
          decode: 'number',
          nullable: false,
          auto: true,
          generated: false,
        },
        deletedAt: {
          column: 'deleted_at',
          pgType: 'timestamp with time zone',
          decode: 'date',
          nullable: true,
          auto: false,
          generated: false,
        },
      },
      primaryKey: ['id'],
      uniques: {},
      deletedAt: 'deletedAt',
      updatedAt: 'updatedAt',
      version: 'version',
      relations: {},
      replicaIdentity: 'default',
    },
  },
  enums: {
    role: {
      kind: 'enum',
      pgName: 'role',
      schema: 'public',
      members: ['admin', 'member'],
    },
  },
};

/** The unit codec for `ltree`: dot-separated labels ⇄ string[]. */
export const LTREE_CODEC = {
  parse: (text: string) => text.split('.'),
  serialize: (value: unknown) => (value as string[]).join('.'),
};

export function schemaFor(
  metadata: CosmoMetadata = METADATA,
  custom: RuntimeCustomConfig = {},
  // The fixture registers the ltree codec; a caller's own metadata has no
  // Opaque column for it to apply to.
  scalars: RuntimeScalarsConfig = metadata === METADATA
    ? { ltree: LTREE_CODEC }
    : {},
  codecs: RuntimeCodecsConfig = {},
): RuntimeSchema {
  return buildSchema(metadata, custom, scalars, codecs);
}

export const SCHEMA: RuntimeSchema = schemaFor();

export function ctx(
  overrides: Partial<Ctx> = {},
): Ctx {
  return {
    sql,
    schema: SCHEMA,
    defaultLang: undefined,
    lang: undefined,
    aliases: { count: 0 },
    ...overrides,
  };
}

export function model(key: string): RuntimeModel {
  return SCHEMA.models[key];
}

// ---------------------- assertions ----------------------

export function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(`assertion failed: ${message}`);
}

function show(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, entry) => typeof entry === 'bigint' ? `${entry}n` : entry,
  );
}

export function assertEq(actual: unknown, expected: unknown, label: string) {
  const a = show(actual);
  const b = show(expected);
  if (a !== b) {
    throw new Error(`${label}:\n  actual:   ${a}\n  expected: ${b}`);
  }
}

/** Pin a compiled fragment to exact statement text + parameter list. */
export function assertSql(
  fragment: Fragment,
  text: string,
  params: unknown[],
  label: string,
): void {
  const rendered = render(fragment);
  if (rendered.text !== text) {
    throw new Error(
      `${label}: SQL text mismatch\n  actual:   ${rendered.text}\n  expected: ${text}`,
    );
  }
  assertEq(rendered.params, params, `${label}: parameters`);
}

export function assertThrowsMessage(
  run: () => unknown,
  fragment: string,
  label: string,
): void {
  try {
    run();
  } catch (error) {
    const message = (error as Error).message;
    assert(
      message.includes(fragment),
      `${label}: expected error containing ${
        JSON.stringify(fragment)
      }, got: ${message}`,
    );
    return;
  }
  throw new Error(`${label}: expected an error, got none`);
}

/** The statement cache's counters, without its byte and prepared gauges
 * (B158), which the suites that pin counters do not. */
export function counters(
  stats: { hits: number; compiles: number; bypasses: number; size: number },
): { hits: number; compiles: number; bypasses: number; size: number } {
  const { hits, compiles, bypasses, size } = stats;
  return { hits, compiles, bypasses, size };
}
