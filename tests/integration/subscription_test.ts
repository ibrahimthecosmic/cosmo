// `cosmo subscription-setup` e2e: publication creation/idempotence,
// replica-identity changes, and `--tenant-key` provisioning (specs/cli.md,
// specs/subscription-index.md "Tenant-key replica identity"), verified
// against pg_catalog and through a subsequent `pull`.
import { test } from '../runtime.ts';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import postgres from 'postgres';
import { join } from 'node:path';
import {
  assert,
  assertContains,
  makeProjectDir,
  runCli,
  withDatabase,
} from './util.ts';

const FIXTURE = `
  CREATE TABLE users (id serial PRIMARY KEY, email text NOT NULL);
  CREATE SCHEMA auth;
  CREATE TABLE auth.users (id serial PRIMARY KEY, level integer NOT NULL);

  -- --tenant-key matrix (org_id is the tenant column):
  CREATE TABLE orgs (id serial PRIMARY KEY, name text NOT NULL);
  -- provisioned: PK + NOT NULL tenant column
  CREATE TABLE projects (
    id serial PRIMARY KEY,
    org_id integer NOT NULL REFERENCES orgs (id),
    title text NOT NULL
  );
  -- provisioned from a pre-existing (non-identity) index of our name
  CREATE TABLE invoices (
    id serial PRIMARY KEY,
    org_id integer NOT NULL,
    total numeric NOT NULL
  );
  CREATE UNIQUE INDEX invoices_cosmo_ri ON invoices (id, org_id);
  -- left alone: already FULL
  CREATE TABLE audits (id serial PRIMARY KEY, org_id integer NOT NULL);
  ALTER TABLE audits REPLICA IDENTITY FULL;
  -- skipped: no primary key
  CREATE TABLE tokens (token text NOT NULL, org_id integer NOT NULL);
  -- skipped: nullable tenant column
  CREATE TABLE drafts (id serial PRIMARY KEY, org_id integer);
  -- default identity already exposes it: PK contains the tenant column
  CREATE TABLE settings (
    org_id integer NOT NULL,
    key text NOT NULL,
    value text,
    PRIMARY KEY (org_id, key)
  );
  -- skipped: PK contains it, but the identity was set to NOTHING
  CREATE TABLE quotas (
    org_id integer NOT NULL,
    kind text NOT NULL,
    PRIMARY KEY (org_id, kind)
  );
  ALTER TABLE quotas REPLICA IDENTITY NOTHING;
  -- skipped: PK contains it, identity is another index
  CREATE TABLE seats (
    org_id integer NOT NULL,
    seat integer NOT NULL,
    code text NOT NULL UNIQUE,
    PRIMARY KEY (org_id, seat)
  );
  ALTER TABLE seats REPLICA IDENTITY USING INDEX seats_code_key;
  -- another schema carrying the column (ordering + qualification)
  CREATE TABLE auth.sessions (id serial PRIMARY KEY, org_id integer NOT NULL);
`;

test('subscription-setup', async (t) => {
  await withDatabase('subscription', FIXTURE, async (url) => {
    const sql = postgres(url, { prepare: false });
    /** relreplident + identity index name per table. */
    const identityOf = async (schema: string, table: string) => {
      const rows = await sql`
        SELECT c.relreplident::text AS ident,
               (SELECT ic.relname FROM pg_index i
                  JOIN pg_class ic ON ic.oid = i.indexrelid
                WHERE i.indrelid = c.oid AND i.indisreplident) AS index
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ${schema} AND c.relname = ${table}
      `;
      return rows[0] as { ident: string; index: string | null };
    };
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

      await t.step('--tenant-key: the provisioning matrix', async () => {
        const result = await runCli([
          'subscription-setup',
          '--url',
          url,
          '--tenant-key',
          'org_id',
        ]);
        assert(result.code === 0, `setup failed: ${result.err}`);
        const { out } = result;
        // Provisioned: index created over (pk…, org_id), identity set.
        assertContains(
          out,
          'public.projects → REPLICA IDENTITY USING INDEX projects_cosmo_ri (created on (id, org_id))',
        );
        assertContains(
          out,
          'auth.sessions → REPLICA IDENTITY USING INDEX sessions_cosmo_ri (created on (id, org_id))',
        );
        // Provisioned from a pre-existing index of our name.
        assertContains(
          out,
          'public.invoices → REPLICA IDENTITY USING INDEX invoices_cosmo_ri (existing index)',
        );
        // Reported, not touched.
        assertContains(
          out,
          'public.audits: left alone (REPLICA IDENTITY FULL already exposes org_id)',
        );
        assertContains(out, 'public.tokens: skipped — no primary key');
        assertContains(
          out,
          'public.drafts: skipped — org_id is nullable (ALTER TABLE public.drafts ALTER COLUMN org_id SET NOT NULL first)',
        );
        assertContains(
          out,
          'public.settings: primary key already contains org_id — the default identity exposes it',
        );
        assertContains(
          out,
          'public.quotas: skipped — primary key contains org_id but the identity is NOTHING; ALTER TABLE public.quotas REPLICA IDENTITY DEFAULT restores it',
        );
        assertContains(
          out,
          'public.seats: skipped — primary key contains org_id but the identity is USING INDEX seats_code_key;',
        );
        // Tables without the column are never mentioned.
        assert(!out.includes('public.users'), 'users has no org_id');
        assert(!out.includes('public.orgs'), 'orgs has no org_id');

        // Catalog state matches the report.
        for (
          const [schema, table] of [
            ['public', 'projects'],
            ['public', 'invoices'],
            ['auth', 'sessions'],
          ]
        ) {
          const identity = await identityOf(schema, table);
          assert(
            identity.ident === 'i' && identity.index === `${table}_cosmo_ri`,
            `${schema}.${table} identity: ${JSON.stringify(identity)}`,
          );
        }
        const [def] = await sql`
          SELECT indexdef FROM pg_indexes
          WHERE schemaname = 'public' AND indexname = 'projects_cosmo_ri'
        `;
        assertContains(def.indexdef as string, 'UNIQUE INDEX');
        assertContains(def.indexdef as string, '(id, org_id)');
        assert(
          (await identityOf('public', 'audits')).ident === 'f',
          'FULL kept',
        );
        assert(
          (await identityOf('public', 'drafts')).ident === 'd',
          'nullable untouched',
        );
        assert(
          (await identityOf('public', 'tokens')).ident === 'd',
          'PK-less untouched',
        );
        assert(
          (await identityOf('public', 'settings')).ident === 'd',
          'PK-contains untouched',
        );
        assert(
          (await identityOf('public', 'quotas')).ident === 'n',
          'NOTHING untouched',
        );
        assert(
          (await identityOf('public', 'seats')).index === 'seats_code_key',
          'foreign identity index untouched',
        );
      });

      await t.step('--tenant-key: idempotent re-run', async () => {
        const result = await runCli([
          'subscription-setup',
          '--url',
          url,
          '--tenant-key',
          'org_id',
        ]);
        assert(result.code === 0, `setup failed: ${result.err}`);
        for (
          const table of ['public.projects', 'public.invoices', 'auth.sessions']
        ) {
          assertContains(
            result.out,
            `${table}: already provisioned (REPLICA IDENTITY USING INDEX ${
              table.split('.')[1]
            }_cosmo_ri)`,
          );
        }
        assert(
          !result.out.includes('→ REPLICA IDENTITY USING INDEX'),
          'nothing re-applied',
        );
        const [{ n }] = await sql`
          SELECT count(*)::int AS n FROM pg_indexes WHERE indexname LIKE '%_cosmo_ri'
        `;
        assert(n === 3, `exactly the three indexes exist, got ${n}`);
      });

      await t.step('--tenant-key: a column no table carries', async () => {
        const result = await runCli([
          'subscription-setup',
          '--url',
          url,
          '--tenant-key',
          'tenant_uuid',
        ]);
        assert(result.code === 0, `setup failed: ${result.err}`);
        assertContains(result.out, 'no table carries a column "tenant_uuid"');
      });

      await t.step('cosmo.json subscription.tenantKey, flag wins', async () => {
        const dir = makeProjectDir();
        writeFileSync(
          join(dir, 'cosmo.json'),
          JSON.stringify({ subscription: { tenantKey: 'org_id' } }),
        );
        // Config-driven: the same provisioning report (already done).
        let result = await runCli(['subscription-setup', '--url', url], {
          cwd: dir,
        });
        assert(result.code === 0, `config run failed: ${result.err}`);
        assertContains(result.out, 'public.projects: already provisioned');
        // Flag overrides the config key.
        result = await runCli(
          ['subscription-setup', '--url', url, '--tenant-key', 'nowhere'],
          { cwd: dir },
        );
        assert(result.code === 0, `flag run failed: ${result.err}`);
        assertContains(result.out, 'no table carries a column "nowhere"');
        assert(!result.out.includes('projects'), 'config key not applied');
        rmSync(dir, { recursive: true });
      });

      await t.step(
        '--drop-slot: a missing slot is reported, exit 0',
        async () => {
          const result = await runCli([
            'subscription-setup',
            '--url',
            url,
            '--drop-slot',
            'cosmo_e2e_nowhere',
          ]);
          assert(result.code === 0, `drop failed: ${result.err}`);
          assertContains(
            result.out,
            'replication slot "cosmo_e2e_nowhere" does not exist — nothing to drop',
          );
          // --drop-slot runs alone: no publication work in the same invocation.
          assert(!result.out.includes('publication'), 'nothing else ran');
        },
      );

      await t.step('--drop-slot: an inactive slot is dropped', async () => {
        await sql`select pg_create_logical_replication_slot('cosmo_e2e_idle', 'pgoutput')`;
        const result = await runCli([
          'subscription-setup',
          '--url',
          url,
          '--drop-slot',
          'cosmo_e2e_idle',
        ]);
        assert(result.code === 0, `drop failed: ${result.err}`);
        assertContains(result.out, 'dropped replication slot "cosmo_e2e_idle"');
        const [{ n }] = await sql`
          select count(*)::int as n from pg_replication_slots
          where slot_name = 'cosmo_e2e_idle'
        `;
        assert(n === 0, 'slot gone from the catalog');
      });

      await t.step(
        '--drop-slot: an active slot is an error naming the pid',
        async () => {
          const consumer = postgres(url, {
            publications: 'cosmo',
            slot: 'cosmo_e2e_busy',
            fetch_types: false,
          });
          const handle = await consumer.subscribe('transaction', () => {});
          try {
            const result = await runCli([
              'subscription-setup',
              '--url',
              url,
              '--drop-slot',
              'cosmo_e2e_busy',
            ]);
            assert(result.code === 1, 'active slot is an error');
            assertContains(
              result.err,
              'replication slot "cosmo_e2e_busy" is active (pid ',
            );
            assertContains(result.err, 'stop that consumer first');
          } finally {
            await handle.drop();
            await consumer.end();
          }
        },
      );

      await t.step('pull records the provisioned identity index', async () => {
        const dir = makeProjectDir();
        const base = join(dir, 'models.base.ts');
        const result = await runCli([
          'pull',
          '--url',
          url,
          '--base',
          base,
          '--no-scaffold',
        ]);
        assert(result.code === 0, `pull failed: ${result.err}`);
        const cache = readFileSync(join(dir, 'models.base.meta.json'), 'utf8');
        assertContains(cache, '"index:projects_cosmo_ri"');
        assertContains(cache, '"index:invoices_cosmo_ri"');
        rmSync(dir, { recursive: true });
      });
    } finally {
      await sql.end();
    }
  });
});
