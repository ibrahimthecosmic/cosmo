// Two projects on one database (the fourteenth assessment's third lens):
// each with its own models, the default publication name and the default
// migrations ledger. `subscription-setup` keeps the tables another project
// recorded wanting, and the client notices a table dropped from the
// publication anyway (B263); the ledger keeps each project's history apart
// (B264).
import { test } from '../runtime.ts';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { type CosmoWarning, createClient } from '../../src/mod.ts';
import {
  migrate,
  migrationStatus,
  subscriptionSetup,
} from '../../src/migrate.ts';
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
CREATE TABLE users (id serial PRIMARY KEY, name text NOT NULL);
CREATE TABLE a_things (id serial PRIMARY KEY, v int NOT NULL);
CREATE TABLE b_things (id serial PRIMARY KEY, v int NOT NULL);
INSERT INTO users (name) VALUES ('ann');
INSERT INTO a_things (v) VALUES (1), (2);
`;

/** The artifact with only `keep` of its models: one project's view. */
function only(metadata: Loose, keep: string[]): Loose {
  const copy = structuredClone(metadata);
  for (const key of Object.keys(copy.models)) {
    if (!keep.includes(key)) delete copy.models[key];
  }
  return copy;
}

test('two projects on one database (B263, B264)', async (t) => {
  await withDatabase('shared_db', SCHEMA, async (url) => {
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
    const full = (await import(`file://${metadataPath}`)).metadata;
    const metaA = only(full, ['user', 'aThing']);
    const metaB = only(full, ['user', 'bThing']);
    const admin = postgres(url, { prepare: false });
    const members = async () =>
      (await admin<{ table: string }[]>`
        SELECT c.relname AS table FROM pg_publication_rel r
          JOIN pg_publication p ON p.oid = r.prpubid
          JOIN pg_class c ON c.oid = r.prrelid
        WHERE p.pubname = 'cosmo' ORDER BY 1`).map((row) => row.table);
    const setup = async (
      metadata: Loose,
      options: Record<string, unknown> = {},
    ) => {
      const lines: string[] = [];
      await subscriptionSetup({
        url,
        metadata,
        log: (line) => lines.push(line),
        ...options,
      });
      return lines;
    };

    try {
      await t.step(
        'unnamed projects: the second drops the first one`s table, and says why',
        async () => {
          await setup(metaA);
          assertSame(await members(), ['a_things', 'users'], 'A published');
          const lines = await setup(metaB);
          assert(
            lines.includes(
              'cosmo subscription-setup: public.a_things → dropped (no model covers it) — if another app on this database needs it, give each cosmo app a `project` in cosmo.json, or give the other consumer a publication of its own (`--add-only` keeps tables you added)',
            ),
            lines.join('\n'),
          );
          assertSame(await members(), ['b_things', 'users'], 'B published');
        },
      );

      await t.step(
        'named projects keep each other`s tables; --prune does not',
        async () => {
          await setup(metaA, { project: 'a' });
          const lines = await setup(metaB, { project: 'b' });
          assert(
            lines.includes(
              'cosmo subscription-setup: public.a_things → kept (project "a" wants it; --prune drops it anyway)',
            ),
            lines.join('\n'),
          );
          assertSame(
            await members(),
            ['a_things', 'b_things', 'users'],
            'both covered',
          );
          const [{ comment }] = await admin`
            SELECT obj_description(oid, 'pg_publication') AS comment
            FROM pg_publication WHERE pubname = 'cosmo'`;
          const recorded = JSON.parse(comment)['cosmo.members'];
          assertSame(
            Object.keys(recorded).sort(),
            ['', 'a', 'b'],
            'one record per project (the unnamed one from the step before)',
          );
          assertSame(
            recorded.b,
            [
              JSON.stringify(['public', 'b_things']),
              JSON.stringify(['public', 'users']),
            ],
            "b's tables",
          );
          // Up to date: the record is not rewritten.
          const again = await setup(metaB, { project: 'b' });
          assert(
            again.some((line) => line.includes('is up to date')),
            again.join('\n'),
          );
          const pruned = await setup(metaB, { project: 'b', prune: true });
          assert(
            pruned.includes(
              'cosmo subscription-setup: public.a_things → dropped (no model covers it)',
            ),
            pruned.join('\n'),
          );
          await setup(metaA, { project: 'a' });
          assertSame(
            await members(),
            ['a_things', 'b_things', 'users'],
            'A puts it back',
          );
          // A project's first run records what it wants — a change, and
          // said so: it printed "up to date" over the rewrite (B415).
          const first = await setup(metaA, { project: 'c' });
          assert(
            first.includes(
              'cosmo subscription-setup: publication "cosmo" → recorded the tables project "c" wants',
            ) && !first.some((line) => line.includes('up to date')),
            first.join('\n'),
          );
          const [{ comment: after }] = await admin`
            SELECT obj_description(oid, 'pg_publication') AS comment
            FROM pg_publication WHERE pubname = 'cosmo'`;
          assertSame(
            JSON.parse(after)['cosmo.members'].c,
            [
              JSON.stringify(['public', 'a_things']),
              JSON.stringify(['public', 'users']),
            ],
            "c's first record",
          );
          // No comment at all (a publication from before the record): no
          // complaint, and the record is written.
          await admin`COMMENT ON PUBLICATION cosmo IS NULL`;
          const uncommented = await setup(metaA, { project: 'a' });
          assert(
            !uncommented.some((line) => line.includes('did not write')),
            uncommented.join('\n'),
          );
          // A comment cosmo did not write is replaced, and said so — text,
          // JSON null, and a JSON object with no members in it.
          for (const foreign of ['mine', 'null', '{"x":1}']) {
            await admin.unsafe(
              `COMMENT ON PUBLICATION cosmo IS '${foreign}'`,
            );
            const replaced = await setup(metaA, { project: 'a' });
            assert(
              replaced.some((line) =>
                line.includes('has a comment cosmo did not write')
              ),
              `${foreign}: ${replaced.join('\n')}`,
            );
          }
          // A key a newer cosmo records beside the members survives a
          // reconcile that rewrites them (B415): the unnamed project's
          // record was erased by the replacements above, so this run
          // changes the member list.
          const [{ comment: current }] = await admin`
            SELECT obj_description(oid, 'pg_publication') AS comment
            FROM pg_publication WHERE pubname = 'cosmo'`;
          const future = {
            ...JSON.parse(current),
            'cosmo.future': { x: 1 },
          };
          await admin.unsafe(
            `COMMENT ON PUBLICATION cosmo IS '${JSON.stringify(future)}'`,
          );
          const kept = await setup(metaB, { project: 'b2' });
          assert(
            kept.some((line) => line.includes('recorded the tables')),
            kept.join('\n'),
          );
          const [{ comment: rewritten }] = await admin`
            SELECT obj_description(oid, 'pg_publication') AS comment
            FROM pg_publication WHERE pubname = 'cosmo'`;
          const parsed = JSON.parse(rewritten);
          assertSame(parsed['cosmo.future'], { x: 1 }, 'the foreign key');
          assert(
            parsed['cosmo.members'].b2 !== undefined &&
              parsed['cosmo.members'].a !== undefined,
            rewritten,
          );
        },
      );

      await t.step(
        'a client notices its table leaving the publication (B263)',
        async () => {
          const warnings: CosmoWarning[] = [];
          const client: Loose = createClient({
            cache: {
              ...CACHE_OPTIONS,
              reads: { ttl: 60_000, models: ['aThing'] },
            },
            connection: url,
            metadata: metaA,
            subscribe: { throttle: 40, publicationCheck: 100 },
            onWarning: (warning: CosmoWarning) => warnings.push(warning),
          } as never);
          try {
            await client.$ready();
            const sub = client.aThing.findMany({
              orderBy: { id: 'asc' },
              subscribe: true,
            });
            const errors: Error[] = [];
            sub.on('error', (error: Error) => errors.push(error));
            await sub.latest();
            const read = () => client.aThing.findMany({});
            await read();
            await read();
            assertSame(client.$metrics().readCache.hits, 1, 'cached');
            // The other project prunes: a_things leaves the publication.
            await setup(metaB, { project: 'b', prune: true });
            for (let n = 0; errors.length === 0; n++) {
              assert(n < 100, 'the live query never heard');
              await sleep(25);
            }
            assert(
              errors[0].message.startsWith(
                'cosmo: publication "cosmo" no longer covers "public.a_things"',
              ),
              errors[0].message,
            );
            assertSame(
              warnings.map((warning) => warning.code),
              ['read-cache-disabled'],
              'the cache says so',
            );
            const hits = client.$metrics().readCache.hits;
            await read();
            await read();
            assertSame(
              client.$metrics().readCache.hits,
              hits,
              'nothing admitted meanwhile',
            );
            // Covered again: the live query refreshes — the writes in
            // between were never streamed.
            await admin`INSERT INTO a_things (v) VALUES (3)`;
            await setup(metaA, { project: 'a' });
            for (let n = 0; sub.current.data.length !== 3; n++) {
              assert(n < 200, 'never refreshed after coverage returned');
              await sleep(25);
            }
            sub.destroy();
          } finally {
            await client.$disconnect();
          }
        },
      );

      await t.step(
        'the ledger keeps each project`s history apart (B264)',
        async () => {
          const dirs = {
            a: join(dir, 'migrations-a'),
            b: join(dir, 'migrations-b'),
          };
          mkdirSync(dirs.a, { recursive: true });
          mkdirSync(dirs.b, { recursive: true });
          writeFileSync(
            join(dirs.a, '20261001000000_a.sql'),
            'CREATE TABLE a_led (id int);\n',
          );
          // B's own first file sorts before A's applied one.
          writeFileSync(
            join(dirs.b, '20260901000000_b.sql'),
            'CREATE TABLE b_led (id int);\n',
          );
          const reset = async () => {
            await admin`DROP TABLE IF EXISTS cosmo_migrations, a_led, b_led`;
          };
          // Unnamed: B reads A's row as its own history, and the message
          // says so before it offers a squash.
          await migrate({ url, dir: dirs.a });
          let refused: Error | undefined;
          try {
            await migrate({ url, dir: dirs.b });
          } catch (error) {
            refused = error as Error;
          }
          assert(
            refused?.message.includes(
              'if another project migrates this database with the same ledger, those are its rows',
            ) === true,
            `unnamed: ${refused?.message}`,
          );
          // Named: A's row, untagged from before, is claimed by A, and B
          // plans against its own rows alone.
          await migrate({ url, dir: dirs.a, project: 'a' });
          const [tagged] = await admin`
            SELECT project FROM cosmo_migrations WHERE name = '20261001000000_a.sql'`;
          assertSame(tagged.project, 'a', 'claimed');
          const ran = await migrate({ url, dir: dirs.b, project: 'b' });
          assertSame(
            ran.applied.map((file) => file.name),
            ['20260901000000_b.sql'],
            "B applies its file, not refused by A's",
          );
          assertSame(ran.missing, [], "A's row is not missing to B");
          const statusB = await migrationStatus({
            url,
            dir: dirs.b,
            project: 'b',
          });
          assert(statusB.current, 'B is current');
          assertSame(
            statusB.applied.map((entry) => entry.name),
            ['20260901000000_b.sql'],
            "B's history",
          );
          const statusA = await migrationStatus({
            url,
            dir: dirs.a,
            project: 'a',
          });
          assert(
            statusA.current && statusA.missing.length === 0,
            'A is current',
          );
          // Unnamed, a run sees only the untagged rows: none are left.
          const unnamed = await migrationStatus({ url, dir: dirs.a });
          assertSame(unnamed.applied, [], 'tagged rows are not unnamed');
          // A file name another project recorded is refused, named — by
          // migrate and by baseline.
          writeFileSync(
            join(dirs.b, '20261001000000_a.sql'),
            'SELECT 1;\n',
          );
          refused = undefined;
          try {
            await migrate({ url, dir: dirs.b, project: 'b' });
          } catch (error) {
            refused = error as Error;
          }
          assert(
            refused?.message.includes(
              '20261001000000_a.sql is recorded in this ledger by project "a"',
            ) === true,
            `clash: ${refused?.message}`,
          );
          writeFileSync(
            join(dir, 'cosmo-b.json'),
            JSON.stringify({ project: 'b' }),
          );
          const baseline = await runCli([
            'migrate',
            'baseline',
            '--url',
            url,
            '--dir',
            dirs.b,
            '--config',
            join(dir, 'cosmo-b.json'),
          ]);
          assert(
            baseline.code !== 0 &&
              baseline.err.includes(
                'cosmo migrate baseline: 20261001000000_a.sql is recorded in this ledger by project "a"',
              ),
            `baseline: ${baseline.code} ${baseline.err}`,
          );
          rmSync(join(dirs.b, '20261001000000_a.sql'));
          // Named, a replaced history's refusal offers the squash alone:
          // the project's own rows are its own.
          rmSync(join(dirs.b, '20260901000000_b.sql'));
          writeFileSync(
            join(dirs.b, '20260801000000_b_squash.sql'),
            'CREATE TABLE IF NOT EXISTS b_led (id int);\n',
          );
          refused = undefined;
          try {
            await migrate({ url, dir: dirs.b, project: 'b' });
          } catch (error) {
            refused = error as Error;
          }
          assert(
            refused?.message.includes(
                  'if it replaces them, add `-- cosmo: squashes 20260901000000_b.sql .. 20260901000000_b.sql`',
                ) === true && !refused.message.includes('another project'),
            `named squash hint: ${refused?.message}`,
          );
          // `project` is a non-empty string.
          refused = undefined;
          try {
            await migrate({ url, dir: dirs.b, project: '' });
          } catch (error) {
            refused = error as Error;
          }
          assertSame(
            refused?.message,
            'cosmo migrate: `project` must be a non-empty string',
            'empty project',
          );
          await reset();
        },
      );
    } finally {
      await admin.end();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
