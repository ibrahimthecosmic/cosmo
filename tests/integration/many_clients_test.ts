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
CREATE TABLE notes (id serial PRIMARY KEY, body text NOT NULL);
INSERT INTO notes (body) VALUES ('a'), ('b');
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

test('many clients in one process (B268, B269, B270)', async (t) => {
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
