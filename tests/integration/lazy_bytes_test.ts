// LazyBytes (backlog B403, specs/lazy-bytes.md): a `bytea` column read as a
// handle — its size from the read, its bytes streamed in chunks on demand,
// pinned to the row version the read saw — and written from a stream with
// flat client memory. Checked against the bytes Postgres holds.
import { test } from '../runtime.ts';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import {
  BytesChangedError,
  CosmoError,
  createClient,
  NotFoundError,
} from '../../src/mod.ts';
import {
  assert,
  CACHE_OPTIONS,
  importSourceFor,
  makeProjectDir,
  runCli,
  untilStreaming,
  withDatabase,
} from './util.ts';
import { assertSame } from './asserts.ts';

// deno-lint-ignore no-explicit-any
type Loose = any;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const MB = 1024 * 1024;

const SCHEMA = `
create table owners (id serial primary key, name text not null);
create table uploads (
  id serial primary key,
  owner_id int references owners(id),
  name text not null,
  picture bytea not null,
  thumb bytea
);
alter table uploads alter column picture set storage external;
alter table uploads replica identity full;
insert into owners (name) values ('o');
-- Where generate refuses the tag.
create view upload_pictures as select id, picture from uploads;
create table loose_blobs (b bytea);
create table keyed_blobs (k bytea primary key);
create table docs (id serial primary key);
create table docs_i18n (
  doc_id int not null references docs (id) on delete cascade,
  lang text not null,
  body bytea not null,
  primary key (doc_id, lang)
);
`;

/** Entries `generate` refuses, each with the refusal's words. */
const REFUSED: [string, string, string][] = [
  [
    'a column that is not bytea',
    `export interface Upload extends UploadsBase { name: LazyBytes }
export type Models = { upload: ModelEntry<Upload> };`,
    "upload.name: LazyBytes needs a bytea column, got 'text'",
  ],
  [
    'a view',
    `export interface UploadPicture extends UploadPicturesBase {
  picture: Nullable<LazyBytes>;
}
export type Models = { uploadPicture: ModelEntry<UploadPicture> };`,
    'uploadPicture.picture: LazyBytes needs a table',
  ],
  [
    'a table with no primary key',
    `export interface LooseBlob extends LooseBlobsBase { b: Nullable<LazyBytes> }
export type Models = { looseBlob: ModelEntry<LooseBlob> };`,
    'looseBlob.b: LazyBytes needs a primary key on public.loose_blobs',
  ],
  [
    'the primary-key column',
    `export interface KeyedBlob extends KeyedBlobsBase { k: PKey<LazyBytes> }
export type Models = { keyedBlob: ModelEntry<KeyedBlob> };`,
    'keyedBlob.k: LazyBytes cannot mark a primary-key column',
  ],
  [
    'a translated column',
    `export interface Doc extends DocsBase { body: LazyBytes }
export type DocI18n = I18nTable<Doc, 'body', 'docId'>;
export type Models = { doc: ModelEntry<Doc, DocI18n> };`,
    'doc.body: LazyBytes cannot mark a translated column',
  ],
];

const entry = (importSource: string) => `
import type { LazyBytes, ModelEntry, Nullable } from '${importSource}';
import type { OwnersBase, UploadsBase } from './models.base.ts';
export interface Owner extends OwnersBase {}
export interface Upload extends UploadsBase {
  picture: LazyBytes;
  thumb: Nullable<LazyBytes>;
}
export type Models = {
  owner: ModelEntry<Owner>;
  upload: ModelEntry<Upload>;
};
`;

/** `size` bytes, each `(at * 7 + seed) % 256`. */
function pattern(size: number, seed = 0): Uint8Array {
  const bytes = new Uint8Array(size);
  for (let at = 0; at < size; at++) bytes[at] = (at * 7 + seed) % 256;
  return bytes;
}

function same(got: Uint8Array, want: Uint8Array, what: string): void {
  assertSame(got.length, want.length, `${what}: the length`);
  let equal = true;
  for (let at = 0; at < want.length; at++) equal &&= got[at] === want[at];
  assert(equal, `${what}: the bytes`);
}

async function drain(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
  }
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

async function thrown(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
}

/** A ReadableStream of `bytes` in `chunk`-sized pieces. */
function streamOf(
  bytes: Uint8Array,
  chunk: number,
): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream({
    pull(controller) {
      if (at >= bytes.length) return controller.close();
      controller.enqueue(bytes.slice(at, at + chunk));
      at += chunk;
    },
  });
}

test('LazyBytes: a bytea read as a handle, streamed (B403)', async (t) => {
  await withDatabase('lazybytes', SCHEMA, async (url) => {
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
    const pull = await runCli(['pull', ...flags, '--no-scaffold']);
    assert(pull.code === 0, `pull failed: ${pull.err}`);
    writeFileSync(join(dir, 'models.ts'), entry(importSource));
    const metadataPath = join(dir, 'cosmo.metadata.ts');
    const generate = await runCli([
      'generate',
      ...flags,
      '--metadata',
      metadataPath,
    ]);
    assert(generate.code === 0, `generate failed: ${generate.err}`);
    const metadata = (await import(`file://${metadataPath}`)).metadata;
    const admin = postgres(url, { prepare: false, onnotice: () => {} });
    const client: Loose = createClient({
      cache: { ...CACHE_OPTIONS, reads: { ttl: 60_000, models: ['upload'] } },
      connection: url,
      metadata,
      subscribe: { throttle: 20 },
    } as never);
    try {
      await t.step('generate: the storage warning, once', () => {
        const lines = generate.err.split('\n').filter((line) =>
          line.includes('LazyBytes')
        );
        assertSame(lines.length, 1, `one warning: ${generate.err}`);
        assert(
          lines[0].includes('upload.thumb') &&
            lines[0].includes("stored 'EXTENDED'") &&
            lines[0].includes(
              'ALTER TABLE public.uploads ALTER COLUMN thumb SET STORAGE EXTERNAL',
            ),
          lines[0],
        );
        assertSame(metadata.models.upload.columns.picture.lazy, true, 'lazy');
      });

      await t.step(
        'generate refuses it where a handle cannot read',
        async () => {
          for (const [what, body, words] of REFUSED) {
            writeFileSync(
              join(dir, 'models.ts'),
              `import type { I18nTable, LazyBytes, ModelEntry, Nullable, PKey } from '${importSource}';
import type {
  DocsBase,
  KeyedBlobsBase,
  LooseBlobsBase,
  UploadPicturesBase,
  UploadsBase,
} from './models.base.ts';
${body}
`,
            );
            const refused = await runCli(['generate', ...flags]);
            assert(
              refused.code === 4 && refused.err.includes(words),
              `${what}: ${refused.code} ${refused.err}`,
            );
          }
        },
      );

      const picture = pattern(3 * MB + 5);
      let id = 0;
      await t.step(
        'reads carry a handle; chunks are the stored bytes',
        async () => {
          const created = await client.upload.create({
            data: { ownerId: 1, name: 'a', picture, thumb: null },
          });
          id = created.id;
          assertSame(created.picture.size, picture.length, 'the size');
          assertSame(created.thumb, null, 'a NULL value reads null');
          same(await created.picture.bytes(), picture, 'from the write');
          const row = await client.upload.findOne({ where: { id } });
          same(await row.picture.bytes(), picture, 'bytes()');
          // Chunk boundaries: one chunk, a chunk ± 1, an uneven tail.
          for (const chunk of [picture.length, MB - 1, MB, MB + 1, 4093]) {
            same(
              await drain(row.picture.stream({ chunk })),
              picture,
              `${chunk}`,
            );
          }
          same(
            await row.picture.slice(MB - 3, 2 * MB + 9),
            picture.slice(MB - 3, 2 * MB + 9),
            'a slice',
          );
          same(await row.picture.slice(-5, 1e12), picture, 'a slice clamped');
          assertSame(
            (await row.picture.slice(9, 3)).length,
            0,
            'an empty slice',
          );
          // Every read surface: select, include, a stream, $raw, the cache.
          const selected = await client.upload.findMany({
            select: { picture: true },
          });
          same(await selected[0].picture.bytes(), picture, 'select');
          const owner = await client.owner.findOne({
            where: { id: 1 },
            include: {
              [Object.keys(metadata.models.owner.relations)[0]]: true,
            },
          });
          const nested =
            owner[Object.keys(metadata.models.owner.relations)[0]][0];
          same(
            await nested.picture.slice(0, 10),
            picture.slice(0, 10),
            'include',
          );
          for await (
            const streamed of client.upload.findMany({ stream: true })
          ) {
            assertSame(streamed.picture.size, picture.length, 'stream: true');
          }
          const raw = await client.upload.$raw((sql: Loose) =>
            sql`select * from uploads`
          );
          same(await raw[0].picture.bytes(), picture, '$raw');
          const cached = await client.upload.findOne({ where: { id } });
          same(await cached.picture.bytes(), picture, 'a cache hit');
          // An empty value.
          const empty = await client.upload.create({
            data: { ownerId: 1, name: 'e', picture: new Uint8Array() },
          });
          assertSame(empty.picture.size, 0, 'size 0');
          assertSame((await drain(empty.picture.stream())).length, 0, 'empty');
          await client.upload.delete({ where: { id: empty.id } });
        },
      );

      await t.step('a handle is not data', async () => {
        const row = await client.upload.findOne({ where: { id } });
        const error = await thrown(() =>
          Promise.resolve().then(() => JSON.stringify(row))
        );
        assert(
          error instanceof CosmoError && error.reason === 'invalid-query' &&
            error.message.includes('upload.picture is a BytesHandle'),
          `toJSON: ${error}`,
        );
        const bad = await thrown(() =>
          Promise.resolve().then(() => row.picture.stream({ chunk: 0 }))
        );
        assert(bad instanceof CosmoError, `a bad chunk: ${bad}`);
      });

      await t.step(
        'a moved row is BytesChangedError (pinned to xmin)',
        async () => {
          const row = await client.upload.findOne({ where: { id } });
          await admin`update uploads set name = 'b' where id = ${id}`;
          for (
            const read of [
              () => row.picture.bytes(),
              () => drain(row.picture.stream()),
            ]
          ) {
            const error = await thrown(read);
            assert(
              error instanceof BytesChangedError &&
                (error as Loose).model === 'upload' &&
                (error as Loose).prop === 'picture',
              `updated: ${error}`,
            );
          }
          const fresh = await client.upload.findOne({ where: { id } });
          same(await fresh.picture.bytes(), picture, 'read again');
        },
      );

      await t.step(
        'inside a transaction: its snapshot, closed after',
        async () => {
          let kept: Loose;
          await client.$transaction(async (tx: Loose) => {
            const row = await tx.upload.findOne({ where: { id } });
            // Another connection moves the row: repeatable read still sees
            // the version the handle names.
            await admin`update uploads set name = 'c' where id = ${id}`;
            same(await row.picture.bytes(), picture, 'the snapshot');
            kept = row;
          }, { isolationLevel: 'repeatable read' });
          const error = await thrown(() => kept.picture.bytes());
          assert(
            error instanceof CosmoError && error.reason === 'invalid-state',
            `after the transaction: ${error}`,
          );
        },
      );

      await t.step('writes stream in, in one transaction', async () => {
        const big = pattern(5 * MB + 3, 11);
        const created = await client.upload.create({
          data: { ownerId: 1, name: 's', picture: streamOf(big, 65_536) },
          select: { id: true, picture: true },
        });
        same(await created.picture.bytes(), big, 'a ReadableStream');
        async function* parts() {
          for (let at = 0; at < big.length; at += 3 * MB) {
            yield big.subarray(at, at + 3 * MB);
          }
        }
        const updated = await client.upload.update({
          where: { id: created.id },
          data: { thumb: parts(), name: 't' },
        });
        same(await updated.thumb.bytes(), big, 'an AsyncIterable');
        assertSame(updated.name, 't', 'and the rest of the payload');
        // Inside a callback transaction.
        await client.$transaction(async (tx: Loose) => {
          const row = await tx.upload.update({
            where: { id: created.id },
            data: { picture: streamOf(picture, MB) },
          });
          same(await row.picture.bytes(), picture, 'inside a transaction');
        });
        // In a batch: its handle reads on the pool once the batch is done.
        const [batched] = await client.$transaction([
          client.upload.update({
            where: { id: created.id },
            data: { thumb: streamOf(picture, 4096) },
            select: { thumb: true },
          }),
        ]);
        same(await batched.thumb.bytes(), picture, 'in a batch');
        // An update that matches no row is the NotFoundError an update
        // raises, and leaves the source unread.
        let pulled = false;
        const missing = await thrown(() =>
          client.upload.update({
            where: { id: 2_000_000 },
            data: {
              picture: (async function* () {
                pulled = true;
                yield new Uint8Array(1);
              })(),
            },
          })
        );
        assert(
          missing instanceof NotFoundError && !pulled,
          `no row: ${missing}`,
        );
        // A source that fails writes nothing.
        const before =
          (await admin`select count(*)::int from uploads`)[0].count;
        async function* broken() {
          yield new Uint8Array(10);
          throw new Error('the source broke');
        }
        const error = await thrown(() =>
          client.upload.create({
            data: { ownerId: 1, name: 'x', picture: broken() },
          })
        );
        assert(
          (error as Error).message === 'the source broke',
          `the source's error: ${error}`,
        );
        const after = (await admin`select count(*)::int from uploads`)[0].count;
        assertSame(after, before, 'nothing written');
        // A stream anywhere else is refused by name.
        const nested = await thrown(() =>
          client.upload.createMany({
            data: [{ ownerId: 1, name: 'y', picture: streamOf(picture, MB) }],
          })
        );
        assert(
          nested instanceof CosmoError &&
            nested.message.includes(
              'taken by a top-level create or update only',
            ),
          `createMany: ${nested}`,
        );
        await client.upload.delete({ where: { id: created.id } });
      });

      await t.step('filters, and what never reads the value', async () => {
        assertSame(
          await client.upload.count({ where: { thumb: { isNull: true } } }),
          1,
          'isNull',
        );
        for (
          const [what, query] of [
            ['a comparison', { where: { picture: { eq: picture } } }],
            ['an order', { orderBy: { picture: 'asc' } }],
            ['distinct', { distinct: ['picture'] }],
          ] as const
        ) {
          const error = await thrown(() => client.upload.findMany(query));
          assert(
            error instanceof CosmoError &&
              error.message.includes('LazyBytes column'),
            `${what}: ${error}`,
          );
        }
      });

      await t.step('a live query re-emits a fresh handle', async () => {
        const setup = await runCli([
          'subscription-setup',
          '--url',
          url,
          '--publication',
          'cosmo',
          '--metadata',
          metadataPath,
        ]);
        assert(setup.code === 0, `subscription-setup failed: ${setup.err}`);
        const events: Loose[] = [];
        const sub = client.upload.findMany({
          where: { id },
          select: { id: true, picture: true },
          subscribe: true,
        });
        sub.on('data', (payload: Loose) => events.push(payload));
        try {
          for (let n = 0; events.length === 0; n++) {
            assert(n < 200, 'no initial data');
            await sleep(25);
          }
          same(await events[0].data[0].picture.bytes(), picture, 'live');
          await untilStreaming(admin);
          // Another column: the row's xmin moves, so the handle would read
          // as changed — the query re-emits.
          await admin`update uploads set name = 'd' where id = ${id}`;
          for (let n = 0; events.length === 1; n++) {
            assert(n < 200, 'no re-emit');
            await sleep(25);
          }
          same(await events.at(-1).data[0].picture.bytes(), picture, 'again');
        } finally {
          sub.destroy();
        }
      });

      await t.step('300 MB streams in and out with flat memory', async () => {
        const total = 300 * MB;
        const chunk = new Uint8Array(MB);
        for (let at = 0; at < MB; at++) chunk[at] = at % 251;
        async function* source() {
          for (let at = 0; at < total; at += MB) yield chunk;
        }
        const heap = () => {
          (globalThis as { gc?: () => void }).gc?.();
          const usage = process.memoryUsage();
          return usage.heapUsed + usage.arrayBuffers;
        };
        const start = heap();
        let peak = start;
        const sampler = setInterval(() => peak = Math.max(peak, heap()), 50);
        let created: Loose;
        try {
          created = await client.upload.create({
            data: { ownerId: 1, name: 'huge', picture: source() },
            select: { id: true, picture: true },
          });
        } finally {
          clearInterval(sampler);
        }
        assertSame(created.picture.size, total, 'the size');
        assert(
          peak - start < 128 * MB,
          `client memory stayed flat: +${Math.round((peak - start) / MB)} MB`,
        );
        let read = 0;
        let exact = true;
        const reader = created.picture.stream({ chunk: 4 * MB }).getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          for (let at = 0; at < value.length; at += 997) {
            exact &&= value[at] === (read + at) % MB % 251;
          }
          read += value.length;
        }
        assertSame(read, total, 'read back whole');
        assert(exact, 'the bytes');
        await client.upload.delete({ where: { id: created.id } });
      });
    } finally {
      await client.$disconnect();
      await admin.end();
    }
  });
});
