// `cosmo seed` e2e (specs/seeding.md): both default-export forms, the
// client the command builds from the config, `options` reaching
// `createClient`, and every way the command refuses.
import { test } from '../runtime.ts';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import {
  assert,
  assertContains,
  clientSourceFor,
  generateFixtureArtifacts,
  readFixtureSql,
  runCli,
  withDatabase,
} from './util.ts';

const SMALL_SQL = `
  CREATE TABLE gadgets (id serial PRIMARY KEY, name text NOT NULL);
`;

/** A model set with nothing the client needs configuring for — the bare
 * function form's case. */
function smallEntry(importSource: string): string {
  return `import type { ModelEntry } from '${importSource}';
import type { GadgetsBase } from './models.base.ts';

export interface Gadget extends GadgetsBase {}

export type Models = { gadget: ModelEntry<Gadget> };
`;
}

function writeConfig(dir: string, config: unknown): void {
  writeFileSync(join(dir, 'cosmo.json'), JSON.stringify(config, null, 2));
}

test('seed: runs the configured module against a built client', async (t) => {
  await withDatabase('seed', readFixtureSql(), async (url) => {
    const { dir } = await generateFixtureArtifacts(url);
    const cosmo = clientSourceFor(dir);

    await t.step('the defineSeed object form, options and all', async () => {
      // The fixture's models declare Custom columns, so this client does not
      // build without `options.custom` — the reason the object form exists.
      writeFileSync(
        join(dir, 'seed.ts'),
        `import { defineSeed } from '${cosmo}';

export default defineSeed({
  options: {
    defaultLang: 'en',
    custom: {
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
    },
  },
  run: async (client) => {
    await client.user.create({
      data: {
        name: 'Seeded',
        email: 'seeded@example.com',
        tags: ['seed'],
        settings: {},
      },
    });
  },
});
`,
      );
      writeConfig(dir, {
        url,
        metadata: 'cosmo.metadata.ts',
        seed: 'seed.ts',
      });
      const result = await runCli(['seed'], { cwd: dir });
      assert(result.code === 0, `seed failed: ${result.err}\n${result.out}`);
      assertContains(result.out, 'cosmo seed: running ');
      assertContains(result.out, 'cosmo seed: done in ');

      const sql = postgres(url, { prepare: false });
      try {
        const rows = await sql`SELECT email FROM users`;
        assert(
          rows.length === 1 && rows[0].email === 'seeded@example.com',
          `the seed's row is in the database, got ${JSON.stringify(rows)}`,
        );
      } finally {
        await sql.end();
      }
    });
  });
});

test('seed: the bare function form, positional path and flags', async (t) => {
  await withDatabase('seed_fn', SMALL_SQL, async (url) => {
    const { dir, metadataPath } = await generateFixtureArtifacts(
      url,
      smallEntry,
    );
    // No config at all: the file as a positional, everything else on flags.
    writeFileSync(
      join(dir, 'gadgets.seed.ts'),
      `export default (client) => client.gadget.createMany({
  data: [{ name: 'sprocket' }, { name: 'widget' }],
});
`,
    );
    const result = await runCli([
      'seed',
      'gadgets.seed.ts',
      '--url',
      url,
      '--metadata',
      metadataPath,
    ], { cwd: dir });
    assert(result.code === 0, `seed failed: ${result.err}\n${result.out}`);

    const sql = postgres(url, { prepare: false });
    try {
      const rows = await sql`SELECT name FROM gadgets ORDER BY name`;
      assert(rows.length === 2, `both rows landed, got ${rows.length}`);
    } finally {
      await sql.end();
    }

    // A seed that throws: the failure is the command's exit code, and the
    // pool still closes — Deno's resource sanitizer fails this step if it
    // does not.
    await t.step('a seed that throws: exit 4, the error reported', async () => {
      writeFileSync(
        join(dir, 'boom.ts'),
        `export default async () => {
  throw new Error('seed exploded');
};
`,
      );
      const result = await runCli([
        'seed',
        'boom.ts',
        '--url',
        url,
        '--metadata',
        metadataPath,
      ], { cwd: dir });
      assert(result.code === 4, 'a throwing seed exits 4');
      assertContains(result.err, 'seed exploded');
    });
  });
});

test('seed: what it refuses', async (t) => {
  await withDatabase('seed_errors', SMALL_SQL, async (url) => {
    const { dir, metadataPath } = await generateFixtureArtifacts(
      url,
      smallEntry,
    );
    writeFileSync(
      join(dir, 'gadgets.seed.ts'),
      'export default () => {};\n',
    );

    await t.step('no seed module configured', async () => {
      writeConfig(dir, { url, metadata: 'cosmo.metadata.ts' });
      const result = await runCli(['seed'], { cwd: dir });
      assert(result.code === 2, 'exit 2');
      assertContains(result.err, 'no seed module');
    });

    await t.step('no metadata artifact configured', async () => {
      writeConfig(dir, { url, seed: 'gadgets.seed.ts' });
      const result = await runCli(['seed'], { cwd: dir });
      assert(result.code === 2, 'exit 2');
      assertContains(result.err, 'no metadata artifact');
    });

    await t.step('the module does not exist', async () => {
      const result = await runCli([
        'seed',
        'nope.ts',
        '--url',
        url,
        '--metadata',
        metadataPath,
      ], { cwd: dir });
      assert(result.code === 4, 'exit 4');
      assertContains(result.err, 'cosmo seed: cannot load ');
    });

    for (
      const [name, source] of [
        ['a number', 'export default 42;\n'],
        ['null', 'export default null;\n'],
        ['an object without run', 'export default { options: {} };\n'],
      ] as const
    ) {
      await t.step(`the default export is ${name}`, async () => {
        const path = join(dir, `bad_${name.replaceAll(' ', '_')}.ts`);
        writeFileSync(path, source);
        const result = await runCli([
          'seed',
          path,
          '--url',
          url,
          '--metadata',
          metadataPath,
        ], { cwd: dir });
        assert(result.code === 4, 'exit 4');
        assertContains(result.err, 'must default-export a function');
      });
    }

    await t.step('the metadata artifact is not one', async () => {
      const path = join(dir, 'not-metadata.ts');
      writeFileSync(path, 'export const metadata = undefined;\n');
      const result = await runCli([
        'seed',
        'gadgets.seed.ts',
        '--url',
        url,
        '--metadata',
        path,
      ], { cwd: dir });
      assert(result.code === 4, 'exit 4');
      assertContains(result.err, 'does not export a cosmo metadata artifact');
    });
  });
});
