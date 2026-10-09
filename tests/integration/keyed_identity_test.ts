// Keyed refresh's row identity (B405): a refresh that re-reads the rows a
// change named splices each back by its key, so two rows must never share
// one. Keys whose JavaScript carrier is lossy — a `numeric` past 2^53, a
// timestamp microseconds apart from its neighbour — once collapsed to one
// key, and the live result stopped following the row actually updated.
import { test } from '../runtime.ts';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { createClient } from '../../src/mod.ts';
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

const SCHEMA = `
create table ticks (
  device int,
  at timestamptz,
  v int not null,
  primary key (device, at)
);
alter table ticks replica identity full;
create table snowflakes (id numeric(20, 0) primary key, v int not null);
alter table snowflakes replica identity full;
create table stamps (at timestamp primary key, v int not null);
alter table stamps replica identity full;
insert into ticks values
  (1, '2024-01-01 00:00:00.000100+00', 1),
  (1, '2024-01-01 00:00:00.000200+00', 2),
  (1, '2024-01-01 00:00:00.000300+00', 3);
insert into snowflakes values
  (9007199254740992, 1), (9007199254740993, 2), (9007199254740994, 3);
insert into stamps values
  ('2024-01-01 00:00:00.000100', 1),
  ('2024-01-01 00:00:00.000200', 2),
  ('2024-01-01 00:00:00.000300', 3);
`;

const entry = (importSource: string) => `
import type { ModelEntry } from '${importSource}';
import type { SnowflakesBase, StampsBase, TicksBase } from './models.base.ts';
export interface Tick extends TicksBase {}
export interface Snowflake extends SnowflakesBase {}
export interface Stamp extends StampsBase {}
export type Models = {
  tick: ModelEntry<Tick>;
  snowflake: ModelEntry<Snowflake>;
  stamp: ModelEntry<Stamp>;
};
`;

test('keyed refresh: a row identity is exact (B405)', async (t) => {
  await withDatabase('keyedidentity', SCHEMA, async (url) => {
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
    const metadata = (await import(`file://${metadataPath}`)).metadata;
    const admin = postgres(url, { prepare: false, onnotice: () => {} });
    const client: Loose = createClient({
      cache: CACHE_OPTIONS,
      connection: url,
      metadata,
      subscribe: { publication: 'cosmo', throttle: 10 },
    } as never);
    const keyed = () => client.$metrics().live.keyed as number;

    /** Subscribe to `query` on `model`, run each update, and after each
     * wait for the live values to equal a fresh read's. */
    async function follows(
      model: string,
      query: Loose,
      updates: string[],
    ): Promise<void> {
      let last: number[] | undefined;
      let emits = 0;
      const sub = client[model].findMany({ ...query, subscribe: true });
      sub.on('data', (payload: Loose) => {
        last = payload.data.map((row: Loose) => row.v);
        emits++;
      });
      try {
        for (let n = 0; last === undefined; n++) {
          assert(n < 400, 'no initial data');
          await sleep(25);
        }
        await untilStreaming(admin);
        for (const update of updates) {
          const before = emits;
          await admin.unsafe(update);
          const truth = (await client[model].findMany(query)).map((
            row: Loose,
          ) => row.v);
          for (let n = 0; emits === before; n++) {
            assert(n < 400, `${update}: no re-emit`);
            await sleep(25);
          }
          // A re-emit lands once: give a second one (a wrong splice
          // corrected by nothing) no room to hide.
          await sleep(150);
          assertSame(JSON.stringify(last), JSON.stringify(truth), update);
        }
      } finally {
        sub.destroy();
      }
    }

    try {
      await t.step('timestamptz keys microseconds apart', async () => {
        const before = keyed();
        await follows('tick', {
          where: { device: 1 },
          orderBy: { at: 'asc' },
        }, [
          `update ticks set v = 20 where at = '2024-01-01 00:00:00.000200+00'`,
          `update ticks set v = 10 where at = '2024-01-01 00:00:00.000100+00'`,
          `update ticks set v = 30 where at = '2024-01-01 00:00:00.000300+00'`,
        ]);
        assert(keyed() >= before + 3, 'the wire text keeps the keyed path');
      });

      await t.step('naive timestamp keys microseconds apart', async () => {
        const before = keyed();
        await follows('stamp', { orderBy: { at: 'asc' } }, [
          `update stamps set v = 20 where at = '2024-01-01 00:00:00.000200'`,
          `update stamps set v = 10 where at = '2024-01-01 00:00:00.000100'`,
        ]);
        assert(keyed() >= before + 2, 'keyed');
      });

      await t.step('numeric keys past 2^53', async () => {
        const before = keyed();
        await follows('snowflake', { orderBy: { v: 'asc' } }, [
          'update snowflakes set v = 5 where id = 9007199254740993',
          'update snowflakes set v = 4 where id = 9007199254740992',
        ]);
        // Each update moves the ordering column: the full statement runs.
        assertSame(keyed(), before, 'an ordering column is not neutral');
        const ordered = keyed();
        await follows('snowflake', { orderBy: { id: 'asc' } }, [
          'update snowflakes set v = 7 where id = 9007199254740993',
          'update snowflakes set v = 8 where id = 9007199254740992',
          'update snowflakes set v = 9 where id = 9007199254740994',
        ]);
        assert(keyed() >= ordered + 3, 'the numeric text keys exactly');
      });

      await t.step('a self-write keys the same rows', async () => {
        let last: number[] | undefined;
        let emits = 0;
        const query = { where: { device: 1 }, orderBy: { at: 'asc' } };
        const sub = client.tick.findMany({ ...query, subscribe: true });
        sub.on('data', (payload: Loose) => {
          last = payload.data.map((row: Loose) => row.v);
          emits++;
        });
        try {
          for (let n = 0; last === undefined; n++) {
            assert(n < 400, 'no initial data');
            await sleep(25);
          }
          const middle = (await client.tick.findMany(query))[1];
          const before = emits;
          await client.tick.update({
            where: { device: 1, at: middle.at },
            data: { v: 200 },
          });
          for (let n = 0; emits === before; n++) {
            assert(n < 400, 'no re-emit');
            await sleep(25);
          }
          await sleep(300);
          const truth = (await client.tick.findMany(query)).map((row: Loose) =>
            row.v
          );
          assertSame(JSON.stringify(last), JSON.stringify(truth), 'self');
          assertSame(truth[1], 200, 'the middle row');
        } finally {
          sub.destroy();
        }
      });
    } finally {
      await client.$disconnect();
      await admin.end();
    }
  });
});
