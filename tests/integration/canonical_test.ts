// Canonical equality keys (specs/subscription-index.md "Canonical keys",
// backlog B106): a live query or a cached read pinned to a column value
// keys it the way Postgres prints the stored value it equals, so a write of
// an equal value spelled differently still refreshes and evicts. Before
// this the query value's own spelling was the key: `'ab'` on a
// `character(4)` column, `'9:05'` on a `time`, an uppercase uuid, a text
// under a case-insensitive collation — each equal to the row written, each
// keyed apart from it, and the subscription stayed stale. Where no text
// form is sound (float4, bare bpchar, naive timestamps, nondeterministic
// collations) the column is not pinned at all.
import { test } from '../runtime.ts';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { createClient, SchemaMismatchError } from '../../src/mod.ts';
import {
  assert,
  CACHE_OPTIONS,
  importSourceFor,
  makeProjectDir,
  runCli,
  untilStreaming,
  withDatabase,
} from './util.ts';
import { assertSame, assertThrows } from './asserts.ts';

// deno-lint-ignore no-explicit-any
type Loose = any;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const SCHEMA = `
CREATE COLLATION ci (provider = icu, locale = 'und-u-ks-level2', deterministic = false);
CREATE DOMAIN code4 AS character(4);
CREATE TABLE probes (
  id serial PRIMARY KEY,
  code character(4),
  tag code4,
  at time,
  at_tz timetz,
  ref uuid,
  name text COLLATE ci,
  ratio real,
  local_at timestamp,
  plain text
);
ALTER TABLE probes REPLICA IDENTITY FULL;
`;

/** Per column: the query value, the SQL literal of an equal value spelled
 * the way Postgres prints it, and whether the column is pinned. */
const CASES: {
  prop: string;
  column: string;
  query: unknown;
  equal: string;
  pinned: boolean;
}[] = [
  { prop: 'code', column: 'code', query: 'ab', equal: "'ab'", pinned: true },
  // A domain renders through its base type.
  { prop: 'tag', column: 'tag', query: 'xy ', equal: "'xy'", pinned: true },
  {
    prop: 'at',
    column: 'at',
    query: '9:05',
    equal: "'09:05:00'",
    pinned: true,
  },
  {
    prop: 'atTz',
    column: 'at_tz',
    query: '09:05:00.500Z',
    equal: "'09:05:00.5+00'",
    pinned: true,
  },
  {
    prop: 'ref',
    column: 'ref',
    query: 'A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11',
    equal: "'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'",
    pinned: true,
  },
  {
    prop: 'name',
    column: 'name',
    query: 'Alice',
    equal: "'ALICE'",
    pinned: false,
  },
  {
    prop: 'ratio',
    column: 'ratio',
    query: 0.1000000001,
    equal: '0.1',
    pinned: false,
  },
  {
    prop: 'localAt',
    column: 'local_at',
    query: new Date('2026-05-06T07:08:09Z'),
    equal: "'2026-05-06 07:08:09'",
    pinned: false,
  },
];

test('canonical equality keys: equal values keyed alike (B106)', async (t) => {
  await withDatabase('canonical', SCHEMA, async (url) => {
    const dir = makeProjectDir();
    const base = join(dir, 'models.base.ts');
    const flags = [
      '--url',
      url,
      '--base',
      base,
      '--entry',
      join(dir, 'models.ts'),
      '--import',
      importSourceFor(dir),
    ];
    const metadataPath = join(dir, 'cosmo.metadata.ts');
    const pull = await runCli(['pull', ...flags]);
    assert(pull.code === 0, `pull: ${pull.err}`);
    const generated = await runCli([
      'generate',
      ...flags,
      '--metadata',
      metadataPath,
    ]);
    assert(generated.code === 0, `generate: ${generated.err}`);
    const setup = await runCli([
      'subscription-setup',
      '--url',
      url,
      '--publication',
      'cosmo',
      '--metadata',
      metadataPath,
    ]);
    assert(setup.code === 0, `setup: ${setup.err}`);
    const metadata = (await import(`file://${metadataPath}`)).metadata;
    const admin = postgres(url, { prepare: false });
    const client: Loose = createClient({
      cache: {
        ...CACHE_OPTIONS,
        reads: { ttl: 60_000, models: { probe: true } },
      },
      connection: url,
      metadata,
      subscribe: { throttle: 40 },
    } as never);

    try {
      await t.step('pull records the nondeterministic collation', () => {
        const columns = metadata.models.probe.columns;
        assertSame(columns.name.nondeterministic, true, 'name');
        assertSame(columns.plain.nondeterministic, undefined, 'plain');
        assertSame(columns.code.nondeterministic, undefined, 'code');
      });

      await t.step('ILIKE operators are refused by name (B309)', async () => {
        for (
          const op of ['iEq', 'iContains', 'iStartsWith', 'iEndsWith', 'iLike']
        ) {
          await assertThrows(
            () =>
              client.probe.findMany({
                where: { name: { [op]: 'a' } },
                select: { id: true },
              }),
            `the column's collation is nondeterministic — Postgres has no ILIKE under one`,
            op,
          );
        }
        // `eq` is the comparison that works, and the deterministic column
        // keeps its ILIKE.
        await client.probe.findMany({
          where: { name: { eq: 'a' }, plain: { iEq: 'a' } },
          select: { id: true },
        });
      });

      await t.step('an equal write refreshes and evicts', async () => {
        const subs = CASES.map((each) => {
          const events: Loose[] = [];
          const sub = client.probe.findMany({
            where: { [each.prop]: each.query },
            select: { id: true },
            subscribe: true,
          });
          sub.on('data', (event: Loose) => events.push(event.data));
          sub.on('error', (error: Error) => events.push(error));
          return { ...each, sub, events };
        });
        for (const each of subs) {
          for (let n = 0; each.events.length === 0; n++) {
            assert(n < 200, `${each.prop}: no initial data`);
            await sleep(25);
          }
          assertSame(each.events[0], [], `${each.prop}: nothing yet`);
        }
        // A write before the walsender streams is never delivered, and the
        // cache admits nothing until it does.
        await untilStreaming(admin);
        const read = (each: (typeof CASES)[number]) =>
          client.probe.findMany({
            where: { [each.prop]: each.query },
            select: { id: true },
          });
        for (let n = 0;; n++) {
          for (const each of CASES) await read(each);
          if (client.$metrics().readCache.admitted >= CASES.length) break;
          assert(n < 400, 'the read cache never admitted');
          await sleep(25);
        }
        const ids = new Map<string, number>();
        for (const each of subs) {
          const [{ id }] = await admin.unsafe(
            `insert into probes (${each.column}) values (${each.equal})
             returning id`,
          );
          ids.set(each.prop, id);
          for (let n = 0;; n++) {
            const last = each.events.at(-1);
            assert(!(last instanceof Error), `${each.prop}: ${last?.message}`);
            if (last.some((row: Loose) => row.id === id)) break;
            assert(n < 200, `${each.prop}: an equal write never refreshed`);
            await sleep(25);
          }
          // The cached read was evicted: it answers with the new row.
          for (let n = 0;; n++) {
            const rows = await read(each);
            if (rows.some((row: Loose) => row.id === id)) break;
            assert(n < 200, `${each.prop}: an equal write never evicted`);
            await sleep(25);
          }
        }
        // The pinned columns really are pinned: a subscription saw its own
        // write and none of the others.
        await sleep(300);
        for (const each of subs) {
          if (!each.pinned) continue;
          assertSame(each.events.length, 2, `${each.prop}: refreshed once`);
        }
        // An update moving a row out of the value: only the old image (the
        // table is FULL identity) carries the key.
        for (const each of subs) {
          if (!each.pinned) continue;
          const seen = each.events.length;
          await admin.unsafe(
            `update probes set ${each.column} = null
             where id = ${ids.get(each.prop)}`,
          );
          for (let n = 0; each.events.length === seen; n++) {
            assert(n < 200, `${each.prop}: a move out never refreshed`);
            await sleep(25);
          }
          assertSame(each.events.at(-1), [], `${each.prop}: moved out`);
        }
        for (const each of subs) each.sub.destroy();
      });

      await t.step(
        'string operators read a padded value without its blanks (B266)',
        async () => {
          const [{ id }] = await admin`
            insert into probes (code, tag) values ('a', 'a') returning id`;
          for (const prop of ['code', 'tag']) {
            for (
              const condition of [
                { eq: 'a' },
                { length: { eq: 1 } },
                { iEq: 'A' },
                { contains: 'a' },
                { startsWith: 'a' },
                { endsWith: 'a' },
                { iContains: 'A' },
                { iStartsWith: 'A' },
                { iEndsWith: 'A' },
                { like: '%a' },
                { iLike: '%A' },
                { similarTo: '%a' },
              ]
            ) {
              const rows = await client.probe.findMany({
                where: { id, [prop]: condition },
                select: { id: true },
              });
              assertSame(
                rows.length,
                1,
                `${prop} ${JSON.stringify(condition)}`,
              );
            }
          }
          await admin`delete from probes where id = ${id}`;
        },
      );

      await t.step(
        '$verify() flags a collation the artifact misses',
        async () => {
          await client.$verify();
          await admin`alter table probes alter column plain type text collate ci`;
          let error: Loose;
          try {
            await client.$verify();
          } catch (caught) {
            error = caught;
          }
          assert(error instanceof SchemaMismatchError, 'a SchemaMismatchError');
          assertSame(
            error.differences.map((each: Loose) => [each.kind, each.prop]),
            [['collation', 'plain']],
            'one collation difference',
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
