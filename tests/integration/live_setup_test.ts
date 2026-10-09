// A live query whose stream cannot start (backlog B153): with nobody
// listening for `error` the failure is printed once and counted, and a
// setup the server refuses for a grant names the fix instead of
// "reconnecting" forever.
import { test } from '../runtime.ts';
import { join } from 'node:path';
import postgres from 'postgres';
import { createClient } from '../../src/mod.ts';
import { setupError, transientSetup } from '../../src/client/live.ts';
import {
  ADMIN_URL,
  assert,
  assertContains,
  CACHE_OPTIONS,
  importSourceFor,
  makeProjectDir,
  runCli,
  untilStreaming,
  withDatabase,
} from './util.ts';

// deno-lint-ignore no-explicit-any
type Loose = any;

const SCHEMA = `
  CREATE TABLE notes (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    body text NOT NULL
  );
`;

const ROLE = 'cosmo_e2e_norepl';

async function artifact(url: string): Promise<Loose> {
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
  const pull = await runCli(['pull', ...flags]);
  assert(pull.code === 0, `pull: ${pull.err}`);
  const metadataPath = join(dir, 'cosmo.metadata.ts');
  const generate = await runCli([
    'generate',
    ...flags,
    '--metadata',
    metadataPath,
  ]);
  assert(generate.code === 0, `generate: ${generate.err}`);
  return (await import(`file://${metadataPath}`)).metadata;
}

/** Everything `console.error` printed while `body` ran. */
async function printed(body: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  };
  try {
    await body();
  } finally {
    console.error = original;
  }
  return lines;
}

const until = async (condition: () => boolean, what: string) => {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
};

test('live setup: failures that retrying cannot fix (B153)', async (t) => {
  await withDatabase('live_setup', SCHEMA, async (url) => {
    const metadata = await artifact(url);

    await t.step('an unheard error is printed once and counted', async () => {
      const client: Loose = createClient({
        cache: CACHE_OPTIONS,
        connection: url,
        metadata,
        subscribe: { publication: 'nowhere' },
      } as never);
      try {
        const lines = await printed(async () => {
          const first = client.note.findMany({ subscribe: true });
          const second = client.note.findMany({ subscribe: true });
          let rows: unknown;
          first.on('data', (data: unknown) => {
            rows = data;
          });
          await until(
            () =>
              client.$metrics().live.unheardErrors >= 2 &&
              rows !== undefined,
            'both live queries to fail, after the first read',
          );
          assert(
            Array.isArray((rows as { data?: unknown }).data),
            `the first read still delivers: ${JSON.stringify(rows)}`,
          );
          // Asked again (a patch re-checks the stream), the same live query
          // fails again: counted, not printed a second time.
          first.patch({ where: { body: 'x' } });
          await until(
            () => client.$metrics().live.unheardErrors >= 3,
            'the patched live query to fail again',
          );
          first.destroy();
          second.destroy();
        });
        const said = lines.filter((line) =>
          line.includes('failed with no `error` listener')
        );
        assert(said.length === 2, `once per live query: ${lines.join('\n')}`);
        assertContains(said[0], 'cosmo: a live query on note failed');
        assertContains(said[0], 'publication "nowhere" does not exist');
        assert(
          client.$metrics().live.setupFailures >= 1,
          `setup failures: ${JSON.stringify(client.$metrics().live)}`,
        );
      } finally {
        await client.$disconnect();
      }
    });

    await t.step(
      'a role without REPLICATION is told once, and recovers when granted',
      async () => {
        const admin = postgres(ADMIN_URL, {
          prepare: false,
          onnotice: () => {},
        });
        const db = postgres(url, { prepare: false, onnotice: () => {} });
        await admin.unsafe(`DROP ROLE IF EXISTS ${ROLE}`);
        await admin.unsafe(`CREATE ROLE ${ROLE} LOGIN PASSWORD 'norepl'`);
        await db.unsafe(`
        GRANT SELECT, INSERT, UPDATE, DELETE ON notes TO ${ROLE};
        CREATE PUBLICATION cosmo FOR TABLE notes;
      `);
        const roleUrl = url.replace(/\/\/[^@]*@/, `//${ROLE}:norepl@`);
        const client: Loose = createClient({
          cache: CACHE_OPTIONS,
          connection: roleUrl,
          metadata,
        } as never);
        try {
          const errors: Error[] = [];
          const lines = await printed(async () => {
            const live = client.note.findMany({ subscribe: true });
            live.on('error', (error: Error) => errors.push(error));
            await until(() => errors.length > 0, 'the setup error');
            // Long enough for a retry loop to have spoken again.
            await new Promise((resolve) => setTimeout(resolve, 1500));
            live.destroy();
          });
          assert(errors.length === 1, `one error: ${errors.join('\n')}`);
          assertContains(
            errors[0].message,
            'may not open a replication connection',
          );
          assertContains(errors[0].message, 'ALTER ROLE <role> REPLICATION');
          assert(
            !lines.some((line) => line.includes('reconnecting')),
            `no reconnect loop: ${lines.join('\n')}`,
          );
          assert(
            client.$metrics().live.setupFailures === 1 &&
              client.$metrics().live.outages === 0,
            `counted as setup: ${JSON.stringify(client.$metrics().live)}`,
          );
          // Writes still work for the role; only the stream was refused.
          await client.note.create({ data: { body: 'written' } });
          // Granted, the fork's background retry gets through, and the live
          // queries catch up without being asked.
          const later = client.note.findMany({ subscribe: true });
          const seen: { data: unknown[] }[] = [];
          later.on('data', (rows: { data: unknown[] }) => seen.push(rows));
          later.on('error', (error: Error) => errors.push(error));
          await until(
            () => seen.length > 0,
            'the late subscriber’s first read',
          );
          assert(
            (errors.length as number) === 2,
            `told at once: ${errors.join('\n')}`,
          );
          await admin.unsafe(`ALTER ROLE ${ROLE} REPLICATION`);
          await untilStreaming(db);
          await db`INSERT INTO notes (body) VALUES ('from elsewhere')`;
          await until(
            () => seen.some((rows) => rows.data.length === 2),
            'the live query to see a write from another connection',
          );
          // Revoked while streaming: the loss is an outage, and the retries
          // that meet the refusal say so once, by name.
          await admin.unsafe(`ALTER ROLE ${ROLE} NOREPLICATION`);
          const before = errors.length;
          await db`
            SELECT pg_terminate_backend(r.pid) FROM pg_stat_replication r
            JOIN pg_replication_slots s ON s.active_pid = r.pid
            WHERE s.database = current_database()
          `;
          await until(
            () =>
              errors.slice(before).some((error) =>
                error.message.includes('may not open a replication connection')
              ),
            'the refusal after a revoke',
          );
          await new Promise((resolve) => setTimeout(resolve, 1500));
          assert(
            errors.slice(before).filter((error) =>
              error.message.includes('may not open')
            ).length === 1,
            `said once: ${errors.slice(before).join('\n')}`,
          );
          assert(
            client.$metrics().live.setupFailures === 2,
            `counted: ${JSON.stringify(client.$metrics().live)}`,
          );
          later.destroy();
        } finally {
          await client.$disconnect();
          await db.unsafe(`DROP OWNED BY ${ROLE}`);
          await db.end();
          await admin.unsafe(`DROP ROLE ${ROLE}`);
          await admin.end();
        }
      },
    );

    await t.step(
      'a commit before the first stream start still arrives (B194)',
      async () => {
        const db = postgres(url, { prepare: false, onnotice: () => {} });
        const holder = postgres(url, { prepare: false, onnotice: () => {} });
        const client: Loose = createClient({
          cache: CACHE_OPTIONS,
          connection: url,
          metadata,
          subscribe: { throttle: 0 },
        } as never);
        try {
          const [{ n }] = await db<{ n: number }[]>`
            select count(*)::int as n from pg_publication where pubname = 'cosmo'
          `;
          if (n === 0) {
            await db.unsafe('CREATE PUBLICATION cosmo FOR TABLE notes');
          }
          // A logical slot is created only once every transaction holding
          // an xid has ended: one held open keeps the stream from starting
          // while the first read runs and a write commits — the window,
          // forced rather than raced.
          const held = await holder.reserve();
          await held`begin`;
          await held`select pg_current_xact_id()`;
          const live = client.note.findMany({ subscribe: true });
          const seen: { data: { body: string }[] }[] = [];
          live.on(
            'data',
            (rows: { data: { body: string }[] }) => seen.push(rows),
          );
          await until(() => seen.length > 0, 'the first read');
          await db`INSERT INTO notes (body) VALUES ('before the stream')`;
          const [{ streaming }] = await db<{ streaming: number }[]>`
            select count(*)::int as streaming
            from pg_replication_slots s
            join pg_stat_replication r on r.pid = s.active_pid
            where s.database = current_database() and r.state = 'streaming'
          `;
          assert(streaming === 0, 'the write committed before the stream');
          await held`rollback`;
          held.release();
          await until(
            () =>
              seen.some((rows) =>
                rows.data.some((row) => row.body === 'before the stream')
              ),
            'the write the stream never carried',
          );
          live.destroy();
        } finally {
          await client.$disconnect();
          await holder.end();
          await db.end();
        }
      },
    );

    await t.step(
      'every replication slot in use: said by name, retried until one frees (B382)',
      async () => {
        const db = postgres(url, { prepare: false, onnotice: () => {} });
        const client: Loose = createClient({
          cache: CACHE_OPTIONS,
          connection: url,
          metadata,
          subscribe: { throttle: 0 },
        } as never);
        const other: Loose = createClient({
          cache: CACHE_OPTIONS,
          connection: url,
          metadata,
        } as never);
        // Other consumers' idle slots take every free one (slots are the
        // cluster's, so the count is the server's).
        const [{ free }] = await db<{ free: number }[]>`
          select current_setting('max_replication_slots')::int
            - (select count(*) from pg_replication_slots)::int as free
        `;
        const taken = Array.from(
          { length: free },
          (_, i) => `cosmo_e2e_taken_${i}`,
        );
        try {
          for (const name of taken) {
            await db`select pg_create_logical_replication_slot(${name}, 'pgoutput')`;
          }
          const errors: Error[] = [];
          const seen: { data: { body: string }[] }[] = [];
          const live = client.note.findMany({ subscribe: true });
          live.on('error', (error: Error) => errors.push(error));
          live.on(
            'data',
            (rows: { data: { body: string }[] }) => seen.push(rows),
          );
          await until(() => errors.length > 0, 'the slot error');
          assertContains(errors[0].message, 'every replication slot is in use');
          assertContains(errors[0].message, 'max_replication_slots');
          assertContains(errors[0].message, 'pg_replication_slots');
          assert(
            !('code' in errors[0]),
            `cosmo's words, not the raw 53400: ${errors[0]}`,
          );
          // A live query gone before the background start fires leaves it
          // nothing to stream for: the other client stops asking.
          const gone = other.note.findMany({ subscribe: true });
          await new Promise<void>((resolve) =>
            gone.on('error', () => {
              gone.destroy();
              resolve();
            })
          );
          await new Promise((resolve) => setTimeout(resolve, 300));
          assert(
            other.$metrics().live.setupFailures === 1,
            `no background start without a live query: ${
              JSON.stringify(other.$metrics().live)
            }`,
          );
          // Still full: the background starts keep failing, counted.
          await until(
            () => client.$metrics().live.setupFailures >= 3,
            'background starts',
          );
          // A slot frees: the next background start takes it, and the live
          // query sees a write without anyone asking again.
          await db`select pg_drop_replication_slot(${taken.pop()!})`;
          await untilStreaming(db);
          await db`INSERT INTO notes (body) VALUES ('after a slot freed')`;
          await until(
            () =>
              seen.some((rows) =>
                rows.data.some((row) => row.body === 'after a slot freed')
              ),
            'the live query to stream once a slot freed',
          );
          live.destroy();
        } finally {
          await client.$disconnect();
          await other.$disconnect();
          await db`
            select pg_drop_replication_slot(slot_name) from pg_replication_slots
            where slot_name = any(${taken})
          `;
          await db.end();
        }
      },
    );
  });
});

test('live setup: the server errors that are settings or grants', () => {
  const coded = (code: string, message: string) =>
    Object.assign(new Error(message), { code });
  assertContains(
    setupError(
      coded('55000', 'logical decoding requires "wal_level" >= "logical"'),
    )!.message,
    'set wal_level = logical and restart the server',
  );
  assertContains(
    setupError(coded('42501', 'permission denied to start WAL sender'))!
      .message,
    'ALTER ROLE <role> REPLICATION',
  );
  for (
    const error of [
      coded('55000', 'materialized view "x" has not been populated'),
      coded('42501', 'permission denied for table notes'),
      coded('57P01', 'terminating connection due to administrator command'),
      new Error('socket closed'),
    ]
  ) {
    assert(setupError(error) === undefined, `retryable: ${error.message}`);
  }
});

test('live setup: the start failures that pass on their own (B382, B394)', () => {
  const coded = (code: string, message: string) =>
    Object.assign(new Error(message), { code });
  assertContains(
    transientSetup(coded('53400', 'all replication slots are in use'))!
      .message,
    'every replication slot is in use',
  );
  for (
    const error of [
      coded('53300', 'number of requested standby connections exceeds'),
      coded('57P01', 'terminating connection due to administrator command'),
      coded('CONNECTION_CLOSED', 'write CONNECTION_CLOSED'),
    ]
  ) {
    assertContains(
      transientSetup(error)!.message,
      'cosmo: replication stream lost',
    );
  }
  assert(
    transientSetup(coded('42704', 'publication "x" does not exist')) ===
      undefined,
    'a failure that repeats is not retried in the background',
  ); // A refused login is a connection error (B414), and one that repeats.
  assert(
    transientSetup(
      Object.assign(coded('28P01', 'password authentication failed'), {
        name: 'PostgresError',
        severity: 'FATAL',
      }),
    ) === undefined,
    'a refused login is not retried in the background',
  );
});
