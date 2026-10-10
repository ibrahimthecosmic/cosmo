// A column retyped under a running build (backlog B396): a read whose
// value would reach the caller in another JavaScript type than the artifact
// promised raises SchemaDriftError — natively by the result's column types,
// once per prepared statement; through an include or a live query (the JSON
// transport) by the value itself. A retype the family still decodes right
// (`integer` → `bigint`, `varchar` → `text`, an enum → `text`) reads on.
import { test } from '../runtime.ts';
import postgres from 'postgres';
import { createClient, SchemaDriftError } from '../../src/mod.ts';
import {
  assert,
  CACHE_OPTIONS,
  generateFixtureArtifacts,
  runCli,
  untilStreaming,
  withDatabase,
} from './util.ts';
import { assertSame } from './asserts.ts';

// deno-lint-ignore no-explicit-any
type Loose = any;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const SCHEMA = `
create type mood as enum ('calm', 'loud');
create table owners (id serial primary key, name text not null);
create table items (
  id serial primary key,
  owner_id int not null references owners(id),
  active boolean, born date, doc jsonb, label text, at timestamptz,
  tags text[], qty int, name varchar(20), m mood, big bigint
);
insert into owners (name) values ('o');
insert into items (owner_id, active, born, doc, label, at, tags, qty, name,
  m, big)
values (1, false, '2026-01-01', '{"a": 1}', 'x', '2026-01-01 00:00:00+00',
  '{a}', 41, 'n', 'calm', 7);
alter table items replica identity full;
`;

const entry = (importSource: string) => `
import type { ModelEntry } from '${importSource}';
import type { ItemsBase, OwnersBase } from './models.base.ts';
export interface Item extends ItemsBase {}
export interface Owner extends OwnersBase {}
export type Models = {
  item: ModelEntry<Item>;
  owner: ModelEntry<Owner>;
};
`;

/** [column, the retype, the reverse, which transports see it]. */
const DRIFTS: [string, string, string, ('native' | 'json')[]][] = [
  [
    'active',
    'type text using active::text',
    'type boolean using active::boolean',
    ['native', 'json'],
  ],
  [
    'born',
    'type timestamptz using born::timestamptz',
    'type date using born::date',
    ['native', 'json'],
  ],
  [
    'doc',
    'type text using doc::text',
    'type jsonb using doc::jsonb',
    // A JSON document may be a string: only the column type tells.
    ['native'],
  ],
  [
    'label',
    `type boolean using label = 'x'`,
    `type text using case when label then 'x' else 'y' end`,
    ['native', 'json'],
  ],
  [
    'at',
    'type timestamp using at::timestamp',
    `type timestamptz using at at time zone 'UTC'`,
    ['native', 'json'],
  ],
  [
    'tags',
    'type text using tags[1]',
    'type text[] using array[tags]',
    ['native', 'json'],
  ],
];

test('a read refuses a column retyped under the build (B396)', async (t) => {
  await withDatabase('readdrift', SCHEMA, async (url) => {
    const { metadata, metadataPath } = await generateFixtureArtifacts(
      url,
      entry,
    );
    const admin = postgres(url, { prepare: false, onnotice: () => {} });
    const client: Loose = createClient({
      cache: CACHE_OPTIONS,
      connection: url,
      metadata,
      subscribe: { throttle: 30 },
    } as never);
    const relation = Object.keys(metadata.models.owner.relations)[0];
    const native = () => client.item.findOne({ where: { id: 1 } });
    const nested = () =>
      client.owner.findOne({ where: { id: 1 }, include: { [relation]: true } });
    const refused = async (read: () => Promise<unknown>, column: string) => {
      try {
        await read();
      } catch (error) {
        assert(
          error instanceof SchemaDriftError,
          `${column}: a SchemaDriftError, got ${error}`,
        );
        assertSame(
          [(error as Loose).model, (error as Loose).prop, error.code],
          ['item', column, '42804'],
          `${column}: names the column`,
        );
        assert(
          error.message.includes('in the metadata artifact') &&
            error.message.includes('cosmo pull'),
          `${column}: says what moved, and the way out: ${error.message}`,
        );
        return error.message;
      }
      throw new Error(`${column}: the read returned`);
    };
    try {
      // Warm: every statement prepared against the old types.
      const before = await native();
      assertSame(before.active, false, 'reads before');
      await nested();

      await t.step('each retype, natively and nested', async () => {
        for (const [column, retype, back, sees] of DRIFTS) {
          await admin.unsafe(
            `alter table items alter column ${column} ${retype}`,
          );
          try {
            const message = await refused(native, column);
            if (column === 'active') {
              assert(
                message.includes('boolean in the metadata artifact') &&
                  message.includes('sent text'),
                `the types on both sides: ${message}`,
              );
            }
            if (sees.includes('json')) await refused(nested, column);
            else await nested();
          } finally {
            await admin.unsafe(
              `alter table items alter column ${column} ${back}`,
            );
          }
          // Back as it was: the statement re-prepares and reads.
          assertSame((await native()).id, 1, `${column}: reads again`);
        }
      });

      await t.step('a retype the family decodes reads on', async () => {
        await admin.unsafe(`
          alter table items alter column qty type bigint;
          alter table items alter column name type text;
          alter table items alter column m type text;
          alter table items alter column big type numeric;
        `);
        const row = await native();
        assertSame(
          [row.qty, row.name, row.m, row.big],
          [41, 'n', 'calm', 7n],
          'natively',
        );
        const owner = await nested();
        const item = owner[relation][0];
        assertSame(
          [item.qty, item.name, item.m, item.big],
          [41, 'n', 'calm', 7n],
          'nested',
        );
        // A bigint column now holding a fraction is a value the family
        // cannot carry.
        await admin`update items set big = 7.5`;
        await refused(native, 'big');
        await refused(nested, 'big');
        await admin`update items set big = 7`;
      });

      await t.step('a live query reports it as its error', async () => {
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
        const errors: unknown[] = [];
        const data: unknown[] = [];
        const sub = client.item.findMany({ subscribe: true });
        sub.on('data', (rows: unknown) => data.push(rows));
        sub.on('error', (error: unknown) => errors.push(error));
        try {
          for (let n = 0; data.length === 0; n++) {
            assert(n < 200, 'no initial data');
            await sleep(25);
          }
          await untilStreaming(admin);
          await admin`alter table items alter column active type text using active::text`;
          await admin`update items set label = 'y'`;
          // 20 s: 5 ran out once on a hosted runner, under the Node suite.
          for (let n = 0; errors.length === 0; n++) {
            assert(n < 800, 'the retype never surfaced');
            await sleep(25);
          }
          assert(
            errors[0] instanceof SchemaDriftError,
            `the error event: ${errors[0]}`,
          );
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
