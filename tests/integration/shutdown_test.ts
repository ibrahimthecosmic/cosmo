// The process around a client (the eighth assessment): the server's notices
// reach stderr as one line, or `onNotice` (B187); `$disconnect` names the
// manual transactions it waits for (B188); and a script that never calls
// `$disconnect` still exits, its idle pool holding nothing open (B189, fork
// v3.8.8).
import { isDeno, test } from '../runtime.ts';
import { spawn } from 'node:child_process';
import process from 'node:process';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createClient } from '../../src/mod.ts';
import { DISCONNECT_REPORT_MS } from '../../src/client/mod.ts';
import {
  assert,
  CACHE_OPTIONS,
  generateFixtureArtifacts,
  readFixtureSql,
  readSeedSql,
  withDatabase,
} from './util.ts';
import { assertSame, assertThrows } from './asserts.ts';

// deno-lint-ignore no-explicit-any
type Loose = any;

const CUSTOM_SOURCE = `{
  user: {
    resolvers: {
      totalFBFriends: { resolve: (rows) => rows.map(() => 0) },
      mutualFriends: { resolve: (rows) => rows.map(() => 0) },
    },
  },
  place: {
    expressions: {
      distance: { sql: (s) => s\`0\` },
      nameLength: { sql: (s) => s\`length(name)\` },
    },
  },
}`;
const CUSTOM: Loose = {
  user: {
    resolvers: {
      totalFBFriends: { resolve: (rows: Loose[]) => rows.map(() => 0) },
      mutualFriends: { resolve: (rows: Loose[]) => rows.map(() => 0) },
    },
  },
  place: {
    expressions: {
      distance: { sql: (s: Loose) => s`0` },
      nameLength: { sql: (s: Loose) => s`length(name)` },
    },
  },
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Run `fn` with `console.error` and `console.log` captured. */
async function captured<T>(
  fn: () => Promise<T>,
): Promise<{ value: T; err: unknown[][]; out: unknown[][] }> {
  const err: unknown[][] = [];
  const out: unknown[][] = [];
  const prevError = console.error;
  const prevLog = console.log;
  console.error = (...args: unknown[]) => err.push(args);
  console.log = (...args: unknown[]) => out.push(args);
  try {
    return { value: await fn(), err, out };
  } finally {
    console.error = prevError;
    console.log = prevLog;
  }
}

test('the process around a client', async (t) => {
  await withDatabase(
    'shutdown',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const { dir, metadata, metadataPath } = await generateFixtureArtifacts(
        url,
      );
      const options = {
        cache: CACHE_OPTIONS,
        metadata,
        custom: CUSTOM,
        defaultLang: 'en' as const,
      };

      await t.step(
        'B187: a server NOTICE is one stderr line by default',
        async () => {
          const client: Loose = createClient({ connection: url, ...options });
          const { err, out } = await captured(async () => {
            await client.$execute`drop table if exists b187_nothing_here`;
          });
          await client.$disconnect();
          assertSame(out.length, 0, 'nothing on stdout');
          assertSame(
            err.map((args) => args.join(' ')),
            [
              'cosmo: server NOTICE: table "b187_nothing_here" does not exist, skipping',
            ],
            'one line on stderr',
          );
        },
      );

      await t.step('B187: onNotice routes them', async () => {
        const notices: Loose[] = [];
        const client: Loose = createClient({
          connection: url,
          ...options,
          onNotice: (notice: Loose) => notices.push(notice),
        });
        const { err, out } = await captured(async () => {
          await client.$execute`drop table if exists b187_nothing_here`;
          // A WARNING too: a ROLLBACK with no transaction open.
          await client.$execute`rollback`;
        });
        await client.$disconnect();
        assertSame(err.length + out.length, 0, 'nothing printed');
        assertSame(
          notices.map((n) => `${n.severity} ${n.code}`),
          ['NOTICE 00000', 'WARNING 25P01'],
          'both reached the hook, fields by name',
        );
        assert(
          notices[1].message === 'there is no transaction in progress',
          notices[1].message,
        );
        const silent: Loose = createClient({
          connection: url,
          ...options,
          onNotice: () => {},
        });
        const quiet = await captured(async () => {
          await silent.$execute`drop table if exists b187_nothing_here`;
        });
        await silent.$disconnect();
        assertSame(quiet.err.length + quiet.out.length, 0, '() => {} drops');
        await assertThrows(
          () =>
            createClient({ connection: url, ...options, onNotice: 5 as never }),
          'onNotice',
          'a non-function is refused by name',
        );
      });

      await t.step(
        'B188: $disconnect names the manual transaction it waits for',
        async () => {
          const client: Loose = createClient({ connection: url, ...options });
          const leaked = await client.$transaction();
          await leaked.user.count({});
          const { err } = await captured(async () => {
            const ending = client.$disconnect();
            await sleep(DISCONNECT_REPORT_MS + 500);
            // Still waiting: the pool's end is unchanged, and the caller's
            // late rollback lets it finish.
            await leaked.$rollback();
            await ending;
          });
          assertSame(err.length, 1, 'one report');
          const report = String(err[0][0]);
          assert(
            report.startsWith(
              'cosmo: $disconnect is waiting for 1 manual $transaction(s) not committed or rolled back',
            ),
            report,
          );
          assert(
            report.includes('shutdown_test'),
            `names where it was opened: ${report}`,
          );

          // Nothing open, or everything settled in time: no report — not
          // even while a running statement holds the end past the delay.
          const prompt: Loose = createClient({ connection: url, ...options });
          const tx = await prompt.$transaction();
          await tx.$commit();
          // `.then` dispatches it; the driver's queries are lazy.
          const sleeping = prompt.$execute`select pg_sleep(${
            (DISCONNECT_REPORT_MS + 1000) / 1000
          })`.then(() => {});
          const none = await captured(async () => {
            await sleep(100); // the statement is on the wire
            await prompt.$disconnect();
            await sleeping;
          });
          assertSame(none.err.length, 0, 'no report after a clean end');
        },
      );

      await t.step(
        'B189: a script that never calls $disconnect exits',
        async () => {
          const script = join(dir, 'no_disconnect.ts');
          const cosmo = pathToFileURL(
            join(import.meta.dirname!, '../../src/mod.ts'),
          ).href;
          writeFileSync(
            script,
            `import { createClient } from ${JSON.stringify(cosmo)};
import { metadata } from ${JSON.stringify(pathToFileURL(metadataPath).href)};
const client = createClient({
  connection: ${JSON.stringify(url)},
  metadata,
  custom: ${CUSTOM_SOURCE},
});
console.log(await client.user.count({}));
const tx = await client.$transaction();
await tx.$commit();
await client.$transaction((tx) => tx.user.count({}));
console.log('end of module');
`,
          );
          const started = Date.now();
          const child = spawn(
            process.execPath,
            isDeno
              ? [
                'run',
                '-A',
                '--config',
                join(import.meta.dirname!, '../../deno.json'),
                script,
              ]
              : [script],
            { stdio: ['ignore', 'pipe', 'pipe'] },
          );
          let stdout = '';
          let stderr = '';
          child.stdout.setEncoding('utf8').on('data', (c) => stdout += c);
          child.stderr.setEncoding('utf8').on('data', (c) => stderr += c);
          const killer = setTimeout(() => child.kill('SIGKILL'), 15000);
          const code = await new Promise<number | null>((resolve) =>
            child.on('close', resolve)
          );
          clearTimeout(killer);
          const outcome = { code, stdout };
          assertSame(outcome.code, 0, `exit code (${stderr})`);
          assertSame(
            outcome.stdout.trim().split('\n').slice(-1)[0],
            'end of module',
            'ran to the end',
          );
          assert(
            Date.now() - started < 10000,
            `exited promptly (${Date.now() - started} ms)`,
          );
        },
      );

      rmSync(dir, { recursive: true });
    },
  );
});
