// `cosmo subscription-setup` e2e: publication creation/idempotence and
// replica-identity changes, verified against pg_catalog.
import postgres from 'postgres';
import { assert, assertContains, runCli, withDatabase } from './util.ts';

const FIXTURE = `
  CREATE TABLE users (id serial PRIMARY KEY, email text NOT NULL);
  CREATE SCHEMA auth;
  CREATE TABLE auth.users (id serial PRIMARY KEY, level integer NOT NULL);
`;

Deno.test('subscription-setup', async (t) => {
  await withDatabase('subscription', FIXTURE, async (url) => {
    const sql = postgres(url, { prepare: false });
    try {
      await t.step('creates the publication (FOR ALL TABLES)', async () => {
        const result = await runCli(['subscription-setup', '--url', url]);
        assert(result.code === 0, `setup failed: ${result.err}`);
        assertContains(result.out, 'created publication "cosmo"');
        const rows = await sql`
          SELECT puballtables, pubtruncate FROM pg_publication
          WHERE pubname = 'cosmo'
        `;
        assert(rows.length === 1, 'publication row exists');
        assert(rows[0].puballtables === true, 'FOR ALL TABLES');
        assert(rows[0].pubtruncate === true, 'truncate covered');
      });

      await t.step('second run reports the existing publication', async () => {
        const result = await runCli(['subscription-setup', '--url', url]);
        assert(result.code === 0, `setup failed: ${result.err}`);
        assertContains(result.out, 'publication "cosmo" exists');
      });

      await t.step('--publication names the publication', async () => {
        const result = await runCli([
          'subscription-setup',
          '--url',
          url,
          '--publication',
          'live_queries',
        ]);
        assert(result.code === 0, `setup failed: ${result.err}`);
        assertContains(result.out, 'created publication "live_queries"');
      });

      await t.step('--replica-identity-full applies (repeatable)', async () => {
        const result = await runCli([
          'subscription-setup',
          '--url',
          url,
          '--replica-identity-full',
          'users',
          '--replica-identity-full',
          'auth.users',
        ]);
        assert(result.code === 0, `setup failed: ${result.err}`);
        assertContains(result.out, 'users → REPLICA IDENTITY FULL');
        const rows = await sql`
          SELECT n.nspname, c.relreplident
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relname = 'users' ORDER BY n.nspname
        `;
        assert(rows.length === 2, 'both users tables found');
        assert(
          rows.every((row) => row.relreplident === 'f'),
          `replica identity not FULL: ${JSON.stringify(rows)}`,
        );
      });
    } finally {
      await sql.end();
    }
  });
});
