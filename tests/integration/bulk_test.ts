// Bulk data movement (the thirteenth assessment round, 2026-10-02): a
// createMany past the engine's argument limit (B245) that leaves nothing
// pinned once it settles (B246), a bulk upsert by natural key (B255), and a
// row-returning create stream that batches (B256).
import { test } from '../runtime.ts';
import { rmSync } from 'node:fs';
import v8 from 'node:v8';
import vm from 'node:vm';
import postgres from 'postgres';
import { createClient } from '../../src/mod.ts';
import {
  assert,
  CACHE_OPTIONS,
  generateFixtureArtifacts,
  runCli,
  withDatabase,
} from './util.ts';
import { assertSame, assertThrows } from './asserts.ts';

// deno-lint-ignore no-explicit-any
type Loose = any;

const SCHEMA = `
create table orgs (id serial primary key, name text not null);
create table items (
  id bigserial primary key,
  org_id int not null references orgs (id),
  sku text not null unique,
  qty int not null,
  price numeric(10, 2) not null,
  meta jsonb not null default '{}',
  tags text[],
  updated_at timestamptz not null default now(),
  version int not null default 1,
  deleted_at timestamptz
);
create table notes (id serial primary key, body text not null);
create function quiet() returns trigger language plpgsql as $$
begin
  if new.body = 'quiet' then return null; end if;
  return new;
end $$;
create trigger notes_quiet before insert on notes
  for each row execute function quiet();
insert into orgs (name) values ('acme'), ('globex');
`;

const entry = (importSource: string) => `
import type {
  DeletedAt,
  ModelEntry,
  UpdatedAt,
  Version,
} from '${importSource}';
import type { ItemsBase, NotesBase, OrgsBase } from './models.base.ts';
export interface Org extends OrgsBase {}
export interface Item extends ItemsBase {
  updatedAt: UpdatedAt<Date>;
  version: Version<number>;
  deletedAt: DeletedAt<Date>;
}
export interface Note extends NotesBase {}
export type Models = {
  org: ModelEntry<Org>;
  item: ModelEntry<Item>;
  note: ModelEntry<Note>;
};
`;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A stream's events, settled. */
function drain(stream: Loose): Promise<{
  rows: [number, Loose][];
  errors: [number | undefined, Error][];
  count: number;
  committed: boolean;
}> {
  const rows: [number, Loose][] = [];
  const errors: [number | undefined, Error][] = [];
  return new Promise((resolve) => {
    stream.on('data', (row: Loose, index: number) => rows.push([index, row]));
    stream.on(
      'error',
      (error: Error, index?: number) => errors.push([index, error]),
    );
    stream.on(
      'finish',
      (count: number, committed: boolean) =>
        resolve({ rows, errors, count, committed }),
    );
  });
}

test('bulk: createMany at scale, bulk upsert, batched create streams', async (t) => {
  await withDatabase('bulk', SCHEMA, async (url) => {
    const { dir, metadata, metadataPath } = await generateFixtureArtifacts(
      url,
      entry,
    );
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
    const admin = postgres(url, { prepare: false, onnotice: () => {} });
    const client: Loose = createClient({
      cache: CACHE_OPTIONS,
      connection: url,
      metadata,
      subscribe: { throttle: 20 },
    } as never);
    const row = (n: number, prefix = 's') => ({
      orgId: 1 + (n % 2),
      sku: `${prefix}-${n}`,
      qty: n % 100,
      price: '9.99',
      meta: { n },
      tags: ['a', 'b'],
    });
    try {
      await t.step(
        'B245, B246: 250,000 rows in one call, nothing pinned after',
        async () => {
          v8.setFlagsFromString('--expose-gc');
          const gc = vm.runInNewContext('gc') as () => void;
          /** Insert `length` rows; whether the call's data is collected
           * once it settled. */
          const collected = async (length: number, prefix: string) => {
            let held: WeakRef<object> | undefined;
            const count = await (async () => {
              const data = Array.from({ length }, (_, n) => row(n, prefix));
              held = new WeakRef(data);
              return await client.item.createMany({ data });
            })();
            assertSame(count, length, `${length} rows inserted`);
            for (
              let tries = 0;
              tries < 20 && held!.deref() !== undefined;
              tries++
            ) {
              await sleep(20);
              gc();
            }
            return held!.deref() === undefined;
          };
          assert(
            await collected(250_000, 'big'),
            'a batch past the argument limit, collected (the driver kept the first call of a statement alive)',
          );
          const [{ n }] = await admin`
            select count(*)::int as n from items where sku like 'big-%'`;
          assertSame(n, 250_000, 'and in the table');
          assert(
            await collected(200, 'small'),
            'a batch the statement cache keeps the shape of, collected',
          );
          await admin`delete from items`;
        },
      );

      await t.step('B255: a bulk upsert by natural key', async () => {
        await client.item.createMany({ data: [1, 2, 3].map((n) => row(n)) });
        await admin`update items set deleted_at = now() where sku = 's-3'`;
        const before = await client.item.findMany({
          where: { sku: 's-1' },
          withDeleted: true,
        });
        const upserted = await client.item.createMany({
          data: [1, 2, 3, 4, 5].map((n) => ({ ...row(n), qty: 50 + n })),
          onConflict: { target: 'sku', update: 'all' },
        });
        assertSame(
          upserted,
          4,
          'two updated and two inserted; the soft-deleted s-3 left alone',
        );
        const rows = await client.item.findMany({
          orderBy: { sku: 'asc' },
          withDeleted: true,
          select: { sku: true, qty: true, version: true, updatedAt: true },
        });
        assertSame(
          rows.map((item: Loose) => [item.sku, item.qty, item.version]),
          [['s-1', 51, 2], ['s-2', 52, 2], ['s-3', 3, 1], ['s-4', 54, 1], [
            's-5',
            55,
            1,
          ]],
          'the updated rows advanced their version',
        );
        assert(
          rows[0].updatedAt > before[0].updatedAt,
          'and stamped UpdatedAt',
        );
        const named = await client.item.createMany({
          data: [{ ...row(1), qty: 7, price: '1.00' }],
          onConflict: { target: ['sku'], update: ['qty'] },
        });
        assertSame(named, 1, 'named columns only');
        const [one] = await client.item.findMany({
          where: { sku: 's-1' },
          select: { qty: true, price: true },
        });
        assertSame(one, { qty: 7, price: '9.99' }, 'price kept');
        const [{ id }] = await client.item.findMany({
          where: { sku: 's-1' },
          select: { id: true },
        });
        const byKey = await client.item.createMany({
          data: [{ ...row(9), id }],
          onConflict: { target: 'id', update: ['sku'] },
        });
        assertSame(byKey, 1, 'on the primary key');
        const [renamed] = await client.item.findMany({
          where: { id },
          select: { sku: true },
        });
        assertSame(renamed.sku, 's-9', 'the key row took the new sku');

        // A live count sees the upsert's rows through its self-write.
        const values: number[] = [];
        const sub = client.item.count({ subscribe: true });
        sub.on('data', (value: number) => values.push(value));
        for (let tries = 0; tries < 200 && values.length === 0; tries++) {
          await sleep(20);
        }
        await client.item.createMany({
          data: [row(6)],
          onConflict: { target: 'sku', update: 'all' },
        });
        for (let tries = 0; tries < 200 && values.at(-1) !== 5; tries++) {
          await sleep(20);
        }
        assertSame(values.at(-1), 5, 'the live count follows');
        sub.destroy();

        const refusals: [Loose, string, string][] = [
          [
            { target: 'qty', update: 'all' },
            '`onConflict`.target must name the primary key or a unique group, exactly (["id"], ["sku"]), got "qty"',
            'a column that is not a key',
          ],
          [
            { target: [], update: 'all' },
            '.target must name the primary key',
            'an empty target',
          ],
          [
            { target: 'sku', update: [] },
            ".update takes 'all' or a non-empty list of columns",
            'an empty update',
          ],
          [
            { target: 'sku', update: ['nope'] },
            ".update takes 'all' or a non-empty list of columns",
            'an unknown column',
          ],
          [
            { target: 'sku', update: ['tags'] },
            "names 'tags', which a row of `data` does not set",
            'a column the rows do not set',
          ],
          ['sku', '`onConflict` must be an object', 'not an object'],
        ];
        for (const [onConflict, message, label] of refusals) {
          await assertThrows(
            () =>
              client.item.createMany({
                data: [{ orgId: 1, sku: 's-1', qty: 1, price: '1' }],
                onConflict,
              }),
            message,
            label,
          );
        }
        assertSame(
          await client.org.createMany({
            data: [{ id: 1, name: 'acme' }],
            onConflict: { target: 'id', update: 'all' },
          }),
          1,
          'a model without soft delete updates any row holding the key',
        );
        await assertThrows(
          () =>
            client.org.createMany({
              data: [{ id: 1 }],
              onConflict: { target: 'id', update: 'all' },
            }),
          '`onConflict` has nothing to update',
          'nothing beyond the target',
        );
        await assertThrows(
          () =>
            client.item.createMany({
              data: [row(1)],
              onConflict: { target: 'sku', update: 'all' },
              skipDuplicates: true,
            }),
          '`onConflict` cannot be combined with `skipDuplicates`',
          'beside skipDuplicates',
        );
        await assertThrows(
          () =>
            client.item.createMany({
              data: [row(1)],
              onConflict: { target: 'sku', update: 'all' },
              stream: true,
            }),
          '`onConflict` cannot be combined with `stream`',
          'beside a stream',
        );
        await assertThrows(
          () =>
            client.item.createMany({
              data: [{
                ...row(1),
                orgId: undefined,
                Org: { connect: { where: { id: 1 } } },
              }],
              onConflict: { target: 'sku', update: 'all' },
            }),
          'takes rows of plain columns — `data[0]` holds a nested write',
          'a nested write',
        );
        await assertThrows(
          () =>
            client.item.createMany({
              data: [row(1), row(1)],
              onConflict: { target: 'sku', update: 'all' },
            }),
          "share the conflict target's key",
          'a key twice in one call',
        );
        await admin`delete from items`;
      });

      await t.step(
        'B256: a create stream batches, in input order',
        async () => {
          // 2,500 rows: three slices, two column sets (every fifth row has
          // no tags).
          const data = Array.from({ length: 2_500 }, (_, n) => {
            const { tags, ...rest } = row(n, 'st');
            return n % 5 === 0 ? rest : { ...rest, tags };
          });
          let statements = 0;
          const counted: Loose = createClient({
            cache: CACHE_OPTIONS,
            connection: url,
            metadata,
            onQuery: () => statements++,
          } as never);
          const streamed = await drain(
            counted.item.createMany({
              data,
              stream: true,
              select: {
                sku: true,
                tags: true,
                Org: { select: { name: true } },
              },
            }),
          );
          await counted.$disconnect();
          assertSame(
            [streamed.count, streamed.committed, streamed.errors.length],
            [2_500, true, 0],
            'every row, committed',
          );
          assert(
            streamed.rows.every(([index, item], position) =>
              index === position && item.sku === data[index].sku &&
              (item.tags === null) === (index % 5 === 0) &&
              item.Org.name === (index % 2 === 0 ? 'acme' : 'globex')
            ),
            'each row emitted with its own index, in order, projected',
          );
          assert(statements < 20, `a statement per slice, ran ${statements}`);

          // A failure in a later slice: undone, rerun row by row, the index
          // exact, and the whole stream rolled back.
          const failing = await drain(
            client.item.createMany({
              data: [
                ...Array.from({ length: 1_200 }, (_, n) => row(n, 'f')),
                row(7, 'st'),
              ],
              stream: true,
              select: { sku: true },
            }),
          );
          assertSame(
            [failing.count, failing.committed, failing.errors[0]?.[0]],
            [0, false, 1_200],
            'the duplicate at its index, nothing kept',
          );
          assertSame(
            failing.errors[0][1].constructor.name,
            'UniqueViolationError',
            'its own error',
          );

          // A skipped duplicate cannot be paired: that slice runs row by row.
          const skipping = await drain(
            client.item.createMany({
              data: [row(1, 'st'), row(1, 'new'), row(2, 'st'), row(2, 'new')],
              skipDuplicates: true,
              stream: true,
              select: { sku: true },
            }),
          );
          assertSame(
            skipping.rows.map(([index, item]) => [index, item.sku]),
            [[1, 'new-1'], [3, 'new-2']],
            'the inserted rows at their indexes',
          );

          const none = await drain(
            client.item.createMany({
              data: [row(1, 'st')],
              skipDuplicates: true,
              stream: true,
            }),
          );
          assertSame(
            [none.rows.length, none.committed],
            [0, true],
            'a slice that inserts nothing',
          );

          // A trigger that suppresses a row, the same.
          const quiet = await drain(
            client.note.createMany({
              data: [{ body: 'a' }, { body: 'quiet' }, { body: 'b' }],
              stream: true,
              select: { body: true },
            }),
          );
          assertSame(
            quiet.rows.map(([index, note]) => [index, note.body]),
            [[0, 'a'], [2, 'b']],
            'the written rows, the suppressed one skipped',
          );

          // A row the batch cannot take (a nested write) runs row by row.
          const nested = await drain(
            client.item.createMany({
              data: [{
                sku: 'nested',
                qty: 1,
                price: '1',
                Org: { connect: { where: { id: 2 } } },
              }],
              stream: true,
              select: { sku: true },
            }),
          );
          assertSame(nested.rows, [[0, { sku: 'nested' }]], 'the nested row');

          // An abort is the caller's: the stream stops, nothing kept.
          const controller = new AbortController();
          controller.abort();
          const aborted = await drain(
            client.item.createMany({
              data: [row(1, 'ab')],
              stream: true,
              signal: controller.signal,
            }),
          );
          assertSame(
            [aborted.committed, aborted.errors[0]?.[0]],
            [false, undefined],
            'an abort before the first slice fails the stream whole',
          );
        },
      );

      await t.step(
        'B285: update, delete and restore streams batch, in pick order',
        async () => {
          let statements = 0;
          const counted: Loose = createClient({
            cache: CACHE_OPTIONS,
            connection: url,
            metadata,
            onQuery: () => statements++,
          } as never);
          // The B256 step left 2,500 'st' items: three slices of a claim.
          const order = (await admin`
            select sku from items where sku like 'st-%' order by sku desc`)
            .map((item) => item.sku);
          const updated = await drain(
            counted.item.updateMany({
              where: { sku: { startsWith: 'st-' } },
              data: { qty: { increment: 1 } },
              orderBy: { sku: 'desc' },
              limit: 10_000,
              stream: true,
              // The key is left out: the slice pairs rows by it all the same.
              select: { sku: true, qty: true, Org: { select: { name: true } } },
            }),
          );
          await counted.$disconnect();
          assertSame(
            [updated.count, updated.committed, updated.errors.length],
            [2_500, true, 0],
            'every row, committed',
          );
          assert(
            updated.rows.every(([index, item], position) =>
              index === position && item.sku === order[index] &&
              !('id' in item) &&
              item.Org.name ===
                (Number(item.sku.slice(3)) % 2 === 0 ? 'acme' : 'globex')
            ),
            'each row emitted with its pick index, projected, key stripped',
          );
          assert(
            statements <= 5,
            `a pick and a statement a slice, ran ${statements}`,
          );
          assertSame(
            (await admin`select count(*)::int as n from items
              where sku like 'st-%' and version = 2`)[0].n,
            2_500,
            'each row written once',
          );

          // A failing row inside a slice: undone, rerun row by row, the
          // index exact, nothing kept.
          const failing = await drain(
            client.item.updateMany({
              where: { sku: { startsWith: 'st-' } },
              data: { sku: 'same' },
              orderBy: { sku: 'asc' },
              limit: 5,
              stream: true,
            }),
          );
          assertSame(
            [failing.count, failing.committed, failing.errors[0]?.[0]],
            [0, false, 1],
            'the second row fails at its index',
          );
          assertSame(
            failing.errors[0][1].constructor.name,
            'UniqueViolationError',
            'its own error',
          );

          // Soft delete, restore and a forced delete stream as slices too.
          const claim = {
            where: { sku: { startsWith: 'st-' } },
            orderBy: { sku: 'asc' },
            limit: 3,
            stream: true,
            select: { sku: true, deletedAt: true },
          } as const;
          const deleted = await drain(client.item.deleteMany(claim));
          assertSame(
            deleted.rows.map(([index, item]) => [index, item.sku]),
            [[0, 'st-0'], [1, 'st-1'], [2, 'st-10']],
            'soft-deleted, in order',
          );
          assert(
            deleted.rows.every(([, item]) => item.deletedAt instanceof Date),
            'each stamped',
          );
          const restored = await drain(
            client.item.restoreMany({ ...claim, where: {} }),
          );
          assertSame(
            restored.rows.map(([, item]) => [item.sku, item.deletedAt]),
            [['st-0', null], ['st-1', null], ['st-10', null]],
            'restored',
          );
          const forced = await drain(
            client.item.deleteMany({ ...claim, force: true, limit: 2 }),
          );
          assertSame(
            forced.rows.map(([, item]) => item.sku),
            ['st-0', 'st-1'],
            'hard-deleted',
          );
          assertSame(
            (await admin`select count(*)::int as n from items
              where sku in ('st-0', 'st-1')`)[0].n,
            0,
            'gone',
          );

          // A write the slice cannot report per row (a nested connect) runs
          // row by row.
          const nested = await drain(
            client.item.updateMany({
              ...claim,
              data: { Org: { connect: { where: { id: 2 } } } },
              select: { sku: true, orgId: true },
            }),
          );
          assertSame(
            nested.rows.map(([, item]) => item.orgId),
            [2, 2, 2],
            'connected, row by row',
          );

          // The key the projection names is kept; one `omit` drops is
          // injected for the pairing and stripped after.
          const keyed = await drain(
            client.item.updateMany({
              ...claim,
              data: { qty: 0 },
              select: { id: true, sku: true },
            }),
          );
          assert(
            keyed.rows.length === 3 &&
              keyed.rows.every(([, item]) => item.id !== undefined),
            'the selected key stays',
          );
          const omitted = await drain(
            client.item.deleteMany({
              ...claim,
              select: undefined,
              omit: { id: true },
            }),
          );
          assert(
            omitted.rows.length === 3 &&
              omitted.rows.every(([, item]) =>
                !('id' in item) && item.deletedAt instanceof Date
              ),
            `omitted: ${JSON.stringify(omitted.rows)}`,
          );
          // continueOnError runs row by row, each in a savepoint.
          const one = await drain(
            client.item.restoreMany({
              ...claim,
              where: {},
              continueOnError: true,
            }),
          );
          assertSame(
            [one.count, one.committed],
            [3, true],
            'restored row by row',
          );
          const gone = await drain(
            client.item.deleteMany({ ...claim, continueOnError: true }),
          );
          assertSame(
            [gone.count, gone.committed],
            [3, true],
            'deleted row by row',
          );

          // A row the slice's statement did not return (a trigger kept it
          // as it was) cannot be paired: the slice runs row by row, and the
          // kept row is skipped.
          await admin.unsafe(`
            create function keep() returns trigger language plpgsql as $$
            begin
              if old.body = 'keep' then return null; end if;
              return new;
            end $$;
            create trigger notes_keep before update on notes
              for each row execute function keep();
            insert into notes (body) values ('keep');`);
          const notes = await drain(
            client.note.updateMany({
              where: {},
              data: { body: 'touched' },
              stream: true,
              select: { body: true },
            }),
          );
          await admin.unsafe('drop trigger notes_keep on notes');
          const all = await admin`select body from notes order by id`;
          assertSame(
            [notes.count, notes.rows.length + 1],
            [all.length - 1, all.length],
            'every row but the kept one',
          );
          assert(
            all.filter((note) => note.body === 'keep').length === 1,
            'the kept row unchanged',
          );
        },
      );
    } finally {
      await client.$disconnect();
      await admin.end();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
