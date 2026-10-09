// Per-column codecs end to end (B358, specs/extensible-scalars.md "Codec"):
// the columns a TypeORM port meets — `simple-array` and `simple-json` text,
// a `ValueTransformer` over an integer, a document boxed over jsonb and over
// plain json — pulled, narrowed with `Codec<…>` in the entry, generated, and
// read and written through `codecs` against a real server. The compile-level
// half is tests/unit/codec_test.ts.
import { test } from '../runtime.ts';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import postgres from 'postgres';
import { createClient, JsonNull } from '../../src/mod.ts';
import {
  assert,
  assertContains,
  clientSourceFor,
  denoTool,
  importSourceFor,
  makeProjectDir,
  runCli,
  withDatabase,
} from './util.ts';
import { assertSame, assertThrows } from './asserts.ts';

// deno-lint-ignore no-explicit-any
type Loose = any;

const SCHEMA = `
  CREATE TABLE authors (id serial PRIMARY KEY, name text NOT NULL);
  CREATE TABLE posts (
    id serial PRIMARY KEY,
    author_id integer REFERENCES authors (id),
    title text NOT NULL,
    tags text NOT NULL,
    meta text,
    cents integer NOT NULL,
    doc jsonb,
    legacy json,
    slug text UNIQUE
  );
`;

class Money {
  readonly cents: number;
  constructor(cents: number) {
    this.cents = cents;
  }
}

const ENTRY = (importSource: string) =>
  `import type { Codec, Json, JsonPure, ModelEntry, Nullable, Numeric, Unique } from '${importSource}';
import type { AuthorsBase, PostsBase } from './models.base.ts';

export class Money {
  readonly cents: number;
  constructor(cents: number) {
    this.cents = cents;
  }
}

export interface Author extends AuthorsBase {}
export interface Post extends PostsBase {
  tags: Codec<'simpleArray', string[]>;
  meta: Nullable<Codec<'simpleJson', { a: number }>>;
  cents: Codec<'money', Money, Numeric<number>>;
  doc: Nullable<Codec<'box', { box: JsonPure }, Json<JsonPure>>>;
  legacy: Nullable<Codec<'box', { box: JsonPure }, Json<JsonPure>>>;
  slug: Nullable<Unique<Codec<'upper', string>>>;
}

export type Models = {
  author: ModelEntry<Author>;
  post: ModelEntry<Post>;
};
`;

const CODECS = {
  simpleArray: {
    parse: (text: string) => text === '' ? [] : text.split(','),
    serialize: (tags: string[]) => tags.join(','),
  },
  simpleJson: {
    parse: (text: string) => JSON.parse(text),
    serialize: (value: unknown) => JSON.stringify(value),
  },
  money: {
    parse: (cents: number) => new Money(cents),
    serialize: (money: Money) => money.cents,
  },
  // A box of `null` is the JSON document null; a bare `null` from
  // serialize would be SQL NULL (B360's split).
  box: {
    parse: (box: unknown) => ({ box }),
    serialize: (value: { box: unknown }) =>
      value.box === null ? JsonNull : value.box,
  },
  upper: {
    parse: (text: string) => text.toUpperCase(),
    serialize: (text: string) => text.toLowerCase(),
  },
};

test('codec columns: pull, narrow, generate, read and write (B358)', async (t) => {
  await withDatabase('codec', SCHEMA, async (url) => {
    const dir = makeProjectDir();
    const importSource = importSourceFor(dir);
    const flags = [
      '--url',
      url,
      '--base',
      join(dir, 'models.base.ts'),
      '--entry',
      join(dir, 'models.ts'),
      '--import',
      importSource,
    ];
    const raw = postgres(url, { max: 1, onnotice: () => {} });
    let client: Loose;
    try {
      const pulled = await runCli(['pull', ...flags, '--no-scaffold']);
      assert(pulled.code === 0, `pull failed: ${pulled.err}`);
      writeFileSync(join(dir, 'models.ts'), ENTRY(importSource));

      await t.step(
        'generate records each codec, --classes as unknown',
        async () => {
          const generated = await runCli([
            'generate',
            ...flags,
            '--metadata',
            join(dir, 'cosmo.metadata.ts'),
            '--classes',
            join(dir, 'classes.ts'),
          ]);
          assert(generated.code === 0, `generate failed: ${generated.err}`);
          const artifact = JSON.parse(
            readFileSync(join(dir, 'cosmo.metadata.json'), 'utf8'),
          );
          const columns = artifact.models.post.columns;
          assertSame(
            ['tags', 'meta', 'cents', 'doc', 'legacy', 'slug', 'title'].map((
              prop,
            ) => [prop, columns[prop].codec ?? null, columns[prop].decode]),
            [
              ['tags', 'simpleArray', 'string'],
              ['meta', 'simpleJson', 'string'],
              ['cents', 'money', 'number'],
              ['doc', 'box', 'json'],
              ['legacy', 'box', 'json'],
              ['slug', 'upper', 'string'],
              ['title', null, 'string'],
            ],
            'the name rides the artifact; decode stays the stored family',
          );
          const classes = readFileSync(join(dir, 'classes.ts'), 'utf8');
          assertContains(classes, '  declare tags: unknown;');
          assertContains(classes, '  declare title: string;');
          // A file using the client checks against the generated types.
          const use = join(dir, 'use.ts');
          writeFileSync(
            use,
            `import { createClient } from '${clientSourceFor(dir)}';
import { metadata, type Models } from './cosmo.metadata.ts';
import { Money } from './models.ts';
const db = createClient<Models>({
  connection: 'postgres://u@h/d',
  metadata,
  codecs: {
    simpleArray: { parse: (t) => t.split(','), serialize: (a) => a.join(',') },
    simpleJson: { parse: (t) => JSON.parse(t), serialize: (v) => JSON.stringify(v) },
    money: { parse: (n) => new Money(n), serialize: (m) => m.cents },
    box: { parse: (box) => ({ box }), serialize: (v) => v.box },
    upper: { parse: (t) => t.toUpperCase(), serialize: (t) => t.toLowerCase() },
  },
});
export const read = async () => {
  const post = await db.post.findOne({ where: { slug: 'A' } });
  const tags: string[] | undefined = post?.tags;
  const cents: Money | undefined = post?.cents;
  return [tags, cents];
};
`,
          );
          const check = await denoTool(['check', use]);
          assert(check.ok, `deno check failed:\n${check.output}`);
        },
      );

      const { metadata } = await import(
        pathToFileURL(join(dir, 'cosmo.metadata.ts')).href
      );
      client = createClient(
        { connection: url, metadata, codecs: CODECS } as Loose,
      );

      await t.step('writes store the serialized form', async () => {
        await client.author.create({
          data: {
            name: 'Ada',
            Posts: {
              create: {
                data: [{
                  title: 'p1',
                  tags: ['orm', 'pg'],
                  meta: { a: 1 },
                  cents: new Money(250),
                  doc: { box: { k: 1 } },
                  legacy: { box: [1, 2] },
                  slug: 'First',
                }],
              },
            },
          },
        });
        await client.post.createMany({
          data: [
            { title: 'p2', tags: [], cents: new Money(5), slug: 'Second' },
            {
              title: 'p3',
              tags: ['pg'],
              cents: new Money(7),
              meta: { a: 3 },
              doc: { box: null },
            },
          ],
        });
        const rows = await raw`select title, tags, meta, cents, doc::text,
          legacy::text, slug from posts order by title`;
        assertSame(
          rows.map((row) => Object.values(row)),
          [
            ['p1', 'orm,pg', '{"a":1}', 250, '{"k": 1}', '[1, 2]', 'first'],
            ['p2', '', null, 5, null, null, 'second'],
            ['p3', 'pg', '{"a":3}', 7, 'null', null, null],
          ],
          'stored as TypeORM would store them',
        );
      });

      await t.step('reads parse, on both transports', async () => {
        const p1 = await client.post.findOne({ where: { title: 'p1' } });
        assertSame(
          [p1.tags, p1.meta, p1.cents instanceof Money, p1.cents.cents],
          [['orm', 'pg'], { a: 1 }, true, 250],
          'native',
        );
        assertSame(
          [p1.doc, p1.legacy, p1.slug],
          [{ box: { k: 1 } }, { box: [1, 2] }, 'FIRST'],
          'json, plain json, text',
        );
        const ada = await client.author.findOne({
          where: { name: 'Ada' },
          include: {
            Posts: { select: { tags: true, cents: true, doc: true } },
          },
        });
        const nested = ada.Posts[0];
        assertSame(
          [nested.tags, nested.cents.cents, nested.doc],
          [['orm', 'pg'], 250, { box: { k: 1 } }],
          'a nested level (the jsonb transport)',
        );
      });

      await t.step('filters compare serialized operands', async () => {
        const titles = async (where: Loose) =>
          (await client.post.findMany({
            where,
            select: { title: true },
            orderBy: { title: 'asc' },
          })).map((row: Loose) => row.title);
        assertSame(await titles({ tags: { eq: ['pg'] } }), ['p3'], 'eq');
        assertSame(
          await titles({ cents: { in: [new Money(5), new Money(250)] } }),
          ['p1', 'p2'],
          'in',
        );
        assertSame(
          await titles({ cents: { notIn: [new Money(5)] } }),
          ['p1', 'p3'],
          'notIn',
        );
        assertSame(await titles({ slug: 'SECOND' }), ['p2'], 'shorthand');
        assertSame(await titles({ meta: { isNull: true } }), ['p2'], 'isNull');
        assertSame(
          await titles({ legacy: { eq: { box: [1, 2] } } }),
          ['p1'],
          'plain json compares as jsonb',
        );
        assertSame(
          await titles({ doc: { neq: { box: { k: 1 } } } }),
          ['p3'],
          'neq on a jsonb document',
        );
        await assertThrows(
          () => client.post.findMany({ orderBy: { cents: 'asc' } }),
          "is a codec column (codecs['money']) — it filters by identity and is never ordered",
          'no sort',
        );
      });

      await t.step(
        'updates and unique selectors go through serialize',
        async () => {
          await client.post.update({
            where: { slug: 'FIRST' },
            data: { tags: ['a', 'b'], cents: new Money(300), meta: null },
          });
          await client.post.upsert({
            where: { slug: 'Third' },
            create: {
              title: 'p4',
              tags: ['x'],
              cents: new Money(1),
              slug: 'Third',
            },
            update: {},
          });
          const rows =
            await raw`select title, tags, meta, cents, slug from posts
          where title in ('p1', 'p4') order by title`;
          assertSame(
            rows.map((row) => Object.values(row)),
            [['p1', 'a,b', null, 300, 'first'], ['p4', 'x', null, 1, 'third']],
            'update and upsert',
          );
        },
      );

      await t.step('a codec that throws names the column', async () => {
        const broken = createClient({
          connection: url,
          metadata,
          codecs: {
            ...CODECS,
            simpleJson: {
              parse: () => {
                throw new Error('not JSON');
              },
              serialize: CODECS.simpleJson.serialize,
            },
          },
        } as Loose) as Loose;
        try {
          await assertThrows(
            () => broken.post.findMany({ where: { title: 'p3' } }),
            "post.meta: codecs['simpleJson'].parse threw on the stored value — not JSON",
            'parse',
          );
        } finally {
          await broken.$disconnect();
        }
      });
    } finally {
      await client?.$disconnect();
      await raw.end();
      rmSync(dir, { recursive: true });
    }
  });
});

test("codec columns: generate refuses a codec where the stored value is cosmo's (B358)", async () => {
  const schema = `${SCHEMA}
    CREATE EXTENSION IF NOT EXISTS postgis;
    ALTER TABLE posts ADD COLUMN spot geometry(Point, 4326);
  `;
  await withDatabase('codec_refused', schema, async (url) => {
    const dir = makeProjectDir();
    const importSource = importSourceFor(dir);
    const flags = [
      '--url',
      url,
      '--base',
      join(dir, 'models.base.ts'),
      '--entry',
      join(dir, 'models.ts'),
      '--import',
      importSource,
    ];
    try {
      const pulled = await runCli(['pull', ...flags, '--no-scaffold']);
      assert(pulled.code === 0, `pull failed: ${pulled.err}`);
      const generate = async (post: string) => {
        writeFileSync(
          join(dir, 'models.ts'),
          `import type { Auto, Codec, Custom, Geometry, ModelEntry, Nullable, Numeric, PKey, Version } from '${importSource}';
import type { PostsBase } from './models.base.ts';
export interface Post extends PostsBase {
${post}
}
export type Models = { post: ModelEntry<Post> };
`,
        );
        return await runCli(['generate', ...flags]);
      };
      const key = await generate(
        "  id: PKey<Auto<Codec<'id', string, Numeric<number>>>>;",
      );
      assert(key.code !== 0, 'a primary key');
      assertContains(
        key.err,
        'cosmo: post.id: cannot be a Codec column — a primary key is row identity, compared as stored (docs/extensible-scalars/encoded-columns.md)',
      );
      for (
        const [post, why] of [
          [
            "  extra: Custom<Codec<'extra', string>>;",
            'post.extra: cannot be a Codec column — a Custom / CustomSql column has no stored value to decode',
          ],
          [
            "  spot: Nullable<Codec<'spot', string, Geometry<'Point'>>>;",
            'post.spot: cannot be a Codec column — a geometry is built from GeoJSON by cosmo itself',
          ],
          [
            "  cents: Version<Codec<'cents', string, Numeric<number>>>;",
            'post.cents: cannot be a Codec column — cosmo maintains this column and reads it as stored',
          ],
        ]
      ) {
        const refused = await generate(post);
        assert(refused.code !== 0, post);
        assertContains(refused.err, `cosmo: ${why}`);
      }
      const name = await generate(
        '  tags: Codec<string, string[]>;',
      );
      assert(name.code !== 0, 'a name that is no literal');
      assertContains(
        name.err,
        "cosmo: post.tags: a Codec is named by a string literal — Codec<'tagList', string[]>",
      );
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});
