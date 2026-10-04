// The databases `check:docs --run` executes the guides against (B277), as a
// subprocess of docs/check.ts so the checker itself stays on node: builtins.
//
//   template  build `cosmo_docs_template`: examples/blog's migrations, its
//             publication, its seed — the schema the guides type-check
//             against, with the rows they name
//   reset     `cosmo_docs_run`, a fresh copy of the template (one per guide)
//   drop      both
//
// The server is `COSMO_TEST_ADMIN_URL`, as for the e2e suite.
import process from 'node:process';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { createClient } from '../src/mod.ts';
import { migrate, subscriptionSetup } from '../src/migrate.ts';

const ADMIN_URL = process.env.COSMO_TEST_ADMIN_URL ??
  'postgres://postgres:postgres@127.0.0.1:5432/postgres';
const TEMPLATE = 'cosmo_docs_template';
const RUN = 'cosmo_docs_run';
const blog = resolve(fileURLToPath(import.meta.url), '../../examples/blog');

function urlOf(database: string): string {
  return ADMIN_URL.replace(/\/[^/]*$/, `/${database}`);
}

/** Drop `database`, waiting out the temporary replication slots a guide's
 * live queries leave behind while their walsenders exit. */
async function drop(admin: postgres.Sql, database: string): Promise<void> {
  for (let attempt = 0;; attempt++) {
    try {
      await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
      return;
    } catch (error) {
      if (attempt >= 50) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

async function template(admin: postgres.Sql): Promise<void> {
  await drop(admin, RUN);
  await drop(admin, TEMPLATE);
  await admin.unsafe(`CREATE DATABASE ${TEMPLATE}`);
  const url = urlOf(TEMPLATE);
  const db = postgres(url, { prepare: false, onnotice: () => {} });
  try {
    // `raw-sql.md` filters with pg_trgm's `%`.
    await db.unsafe('CREATE EXTENSION IF NOT EXISTS pg_trgm');
  } finally {
    await db.end();
  }
  await migrate({ url, dir: join(blog, 'migrations') });
  const { metadata } = await import(join(blog, 'src', 'cosmo.metadata.ts'));
  await subscriptionSetup({ url, metadata });
  const seed = (await import(join(blog, 'src', 'seed.ts'))).default;
  const client = createClient({
    connection: url,
    metadata,
    ...seed.options,
  });
  try {
    await seed.run(client);
  } finally {
    await client.$disconnect();
  }
}

async function main(): Promise<void> {
  const admin = postgres(ADMIN_URL, { prepare: false, onnotice: () => {} });
  try {
    switch (process.argv[2]) {
      case 'template':
        return await template(admin);
      case 'reset':
        await drop(admin, RUN);
        await admin.unsafe(`CREATE DATABASE ${RUN} TEMPLATE ${TEMPLATE}`);
        return;
      case 'drop':
        await drop(admin, RUN);
        await drop(admin, TEMPLATE);
        return;
      default:
        throw new Error(`docs/run-db.ts: unknown step ${process.argv[2]}`);
    }
  } finally {
    await admin.end();
  }
}

try {
  await main();
} catch (error) {
  console.error(`docs/run-db.ts: ${(error as Error).message}`);
  process.exit(1);
}
