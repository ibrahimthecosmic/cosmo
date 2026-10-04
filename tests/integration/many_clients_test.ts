// Several clients in one process (the fourteenth assessment's third lens):
// a client says which one it is in every line it prints and every query
// event (B269), a graceful `$disconnect` prints nothing (B270), and the
// read cache's start-up window can be awaited (B268).
import { test } from '../runtime.ts';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { type CosmoWarning, createClient } from '../../src/mod.ts';
import {
  assert,
  CACHE_OPTIONS,
  importSourceFor,
  makeProjectDir,
  runCli,
  withDatabase,
} from './util.ts';
import { assertSame } from './asserts.ts';

// deno-lint-ignore no-explicit-any
type Loose = any;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const SCHEMA = `
CREATE TABLE notes (id serial PRIMARY KEY, body text NOT NULL, title text);
INSERT INTO notes (body, title) VALUES ('a', 'A'), ('b', 'B');
`;

/** Every line the block prints on stderr through `console`. */
async function stderrOf(block: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const { warn, error } = console;
  console.warn = (...parts: unknown[]) => lines.push(parts.join(' '));
  console.error = (...parts: unknown[]) => lines.push(parts.join(' '));
  try {
    await block();
  } finally {
    console.warn = warn;
    console.error = error;
  }
  return lines;
}

test('many clients in one process (B268–B270, B272, B273)', async (t) => {
  await withDatabase('many_clients', SCHEMA, async (url) => {
    const dir = makeProjectDir();
    const flags = [
      '--url',
      url,
      '--base',
      join(dir, 'models.base.ts'),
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
    const cached = (extra: Record<string, unknown> = {}): Loose =>
      createClient({
        cache: { ...CACHE_OPTIONS, reads: { ttl: 60_000, models: ['note'] } },
        connection: url,
        metadata,
        subscribe: { throttle: 40 },
        ...extra,
      } as never);
    const admin = postgres(url, { prepare: false });

    try {
      await t.step(
        '$ready() opens the cache: the second read hits',
        async () => {
          const client = cached();
          try {
            await client.$ready();
            const read = () => client.note.findMany({ orderBy: { id: 'asc' } });
            await read();
            await read();
            const { readCache } = client.$metrics();
            assertSame(readCache.hits, 1, 'a hit right after $ready()');
            // Ready already: at once.
            await client.$ready();
          } finally {
            await client.$disconnect();
          }
          let refused: Error | undefined;
          try {
            await client.$ready();
          } catch (error) {
            refused = error as Error;
          }
          assert(
            refused?.message === 'cosmo: $ready on a disconnected client',
            `after $disconnect: ${refused?.message}`,
          );
        },
      );

      await t.step(
        '$ready() without a read cache opens the stream',
        async () => {
          const client: Loose = createClient({
            cache: CACHE_OPTIONS,
            connection: url,
            metadata,
          } as never);
          try {
            await client.$ready();
          } finally {
            await client.$disconnect();
          }
        },
      );

      await t.step(
        'a stream that cannot open rejects $ready(), named (B269)',
        async () => {
          const warnings: CosmoWarning[] = [];
          const events: Loose[] = [];
          const client = cached({
            name: 'orders',
            subscribe: { publication: 'nope' },
            onWarning: (warning: CosmoWarning) => warnings.push(warning),
            onQuery: (event: Loose) => events.push(event),
          });
          try {
            let refused: Error | undefined;
            const lines = await stderrOf(async () => {
              try {
                await client.$ready();
              } catch (error) {
                refused = error as Error;
              }
              await client.note.findMany({});
              for (let n = 0; warnings.length === 0; n++) {
                assert(n < 200, 'no warning');
                await sleep(25);
              }
            });
            assert(
              refused?.message.includes('publication "nope" does not exist') ===
                true,
              `refused: ${refused?.message}`,
            );
            // Routed, not printed.
            assertSame(lines, [], 'nothing on stderr');
            assertSame(warnings.length, 1, 'one warning');
            const [warning] = warnings;
            assertSame(warning.code, 'read-cache-disabled', 'code');
            assertSame(warning.client, 'orders', 'client');
            assert(
              warning.message.startsWith(
                'cosmo [orders]: read cache disabled — cosmo: publication "nope"',
              ),
              warning.message,
            );
            assert(warning.error instanceof Error, 'the error rides along');
            assert(
              events.length > 0 &&
                events.every((event) => event.client === 'orders'),
              'every query event names the client',
            );
          } finally {
            await client.$disconnect();
          }
          // Unrouted, the default prints the same line.
          const plain = cached({
            name: 'billing',
            subscribe: { publication: 'nope' },
          });
          const lines = await stderrOf(async () => {
            await plain.$ready().catch(() => {});
            await sleep(50);
            await plain.$disconnect();
          });
          assertSame(lines.length, 1, `one line: ${lines.join('\n')}`);
          assert(
            lines[0].startsWith('cosmo [billing]: read cache disabled'),
            lines[0],
          );
        },
      );

      await t.step(
        'a live result serializes as the plain read does (B272)',
        async () => {
          const client = cached();
          try {
            const select = { title: true, id: true, body: true };
            const shapes: [string, Loose][] = [
              ['findMany', { select, orderBy: { id: 'asc' } }],
              ['findOne', { select, where: { id: 1 } }],
              ['findMany', { select, orderBy: { id: 'asc' }, pageSize: 1 }],
              ['findMany', { omit: { body: true }, orderBy: { id: 'asc' } }],
            ];
            for (const [verb, query] of shapes) {
              const plain = await client.note[verb](query);
              const sub = client.note[verb]({ ...query, subscribe: true });
              const live = await new Promise<Loose>((resolve, reject) => {
                // A live findOne emits the row; the lists, `{ data }`.
                sub.on(
                  'data',
                  (event: Loose) =>
                    resolve(verb === 'findOne' ? event : event.data),
                );
                sub.on('error', reject);
              });
              sub.destroy();
              assertSame(
                JSON.stringify(live),
                JSON.stringify(plain),
                `${verb} ${JSON.stringify(query)}`,
              );
            }
          } finally {
            await client.$disconnect();
          }
        },
      );

      await t.step('a live query keeps its last emission (B273)', async () => {
        const client = cached();
        try {
          const sub = client.note.findMany({
            select: { id: true, body: true },
            orderBy: { id: 'asc' },
            subscribe: true,
          });
          assertSame(sub.current, undefined, 'nothing before the first');
          const first = await sub.latest();
          assertSame(first.data.length, 2, 'the first emission');
          assert(sub.current === first, 'current is that payload');
          // Already emitted: at once, the same payload — where the guide's
          // "next data" helper waited for a write that never came.
          assert((await sub.latest()) === first, 'latest() at once');
          await client.$ready();
          await admin`insert into notes (body) values ('c')`;
          for (let n = 0; sub.current.data.length === 2; n++) {
            assert(n < 200, 'no refresh');
            await sleep(25);
          }
          assertSame(
            sub.current.data.length,
            3,
            'current follows the refreshes',
          );
          sub.destroy();
          assertSame((await sub.latest()).data.length, 3, 'kept past destroy');
          await admin`delete from notes where body = 'c'`;
          // Destroyed before any result: refused, named.
          const early = client.note.findMany({ subscribe: true });
          const pending = early.latest();
          early.destroy();
          let refused: Error | undefined;
          try {
            await pending;
          } catch (error) {
            refused = error as Error;
          }
          assertSame(
            refused?.message,
            'cosmo: the live note query was destroyed before its first result',
            'destroyed first',
          );
          // Asked after the destroy: refused at once.
          refused = undefined;
          try {
            await early.latest();
          } catch (error) {
            refused = error as Error;
          }
          assertSame(
            refused?.message,
            'cosmo: latest() on a destroyed live note query with no result',
            'asked after destroy',
          );
        } finally {
          await client.$disconnect();
        }
        // An error before the first result rejects it — delivered, so not
        // also printed as unheard. The first read itself fails: a setup
        // error (a missing publication) races the unconditional first
        // read, which may emit before it.
        const broken = cached();
        try {
          let refused: Error | undefined;
          const lines = await stderrOf(async () => {
            try {
              await broken.note.findMany({
                where: { $sql: (_col: unknown, sql: Loose) => sql`1 / 0 = 1` },
                subscribe: true,
              }).latest();
            } catch (error) {
              refused = error as Error;
            }
          });
          assert(
            refused?.message.includes('division by zero') === true,
            `rejected: ${refused?.message}`,
          );
          assertSame(lines, [], 'not printed as unheard');
        } finally {
          await broken.$disconnect();
        }
      });

      await t.step(
        'a graceful $disconnect prints nothing (B270)',
        async () => {
          const timings: [string, (client: Loose) => Promise<void>][] = [
            ['right after the first read', async (client) => {
              await client.note.findMany({});
            }],
            ['after a live query came and went', async (client) => {
              await client.note.findMany({});
              const sub = client.note.findMany({ subscribe: true });
              await new Promise<void>((resolve, reject) => {
                sub.on('data', () => resolve());
                sub.on('error', reject);
              });
              sub.destroy();
            }],
            ['after sitting idle', async (client) => {
              await client.note.findMany({});
              await sleep(1500);
            }],
            ['before anything ran', async () => {}],
          ];
          for (const [when, run] of timings) {
            const lines = await stderrOf(async () => {
              const client = cached();
              try {
                await run(client);
              } finally {
                await client.$disconnect();
              }
              // A late fault would land after the pool's end.
              await sleep(200);
            });
            assertSame(lines, [], when);
          }
          const [{ count }] = await admin`
            select count(*)::int as count from pg_stat_activity
            where datname = current_database() and pid <> pg_backend_pid()`;
          assertSame(count, 0, 'every connection closed');
        },
      );
    } finally {
      await admin.end();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
