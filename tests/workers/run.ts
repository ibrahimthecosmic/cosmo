// Drives tests/workers/worker.ts under workerd and checks what it returns
// (plans/history/journal.md, "Seeding, and the Bun / Workers runtimes").
// `deno task test:workers` / `pnpm run test:workers`.
//
// Wrangler's programmatic dev server boots the same workerd the platform
// runs, so this is execution, not just a bundle check: a `node:` import
// anywhere under src/client or src/types fails the bundle, and a client the
// cf driver build cannot support fails the fetch.
import process from 'node:process';
import { unstable_dev } from 'wrangler';

const EXPECTED_SQL = 'select "t0"."id" as "id", "t0"."name" as "name" ' +
  'from "public"."gadgets" as "t0" ' +
  'where "t0"."name" = $1 order by "t0"."id" asc';

const worker = await unstable_dev(
  new URL('./worker.ts', import.meta.url).pathname,
  {
    config: new URL('./wrangler.jsonc', import.meta.url).pathname,
    local: true,
    experimental: { disableExperimentalWarning: true },
  },
);

let failure: string | undefined;
try {
  const response = await worker.fetch('http://smoke/');
  if (!response.ok) {
    throw new Error(`${response.status}: ${await response.text()}`);
  }
  const body = await response.json() as {
    text: string;
    params: unknown[];
    driver: string;
    events: string[];
  };
  const events = body.events.join();
  if (body.driver !== 'function') {
    failure = `the driver did not load as a module: ${body.driver}`;
  } else if (body.text !== EXPECTED_SQL) {
    failure =
      `compiled SQL differs under workerd\n  got:      ${body.text}\n  expected: ${EXPECTED_SQL}`;
  } else if (body.params.length !== 1 || body.params[0] !== 'sprocket') {
    failure = `parameters differ: ${JSON.stringify(body.params)}`;
  } else if (events !== 'error,error/true,finish,finish/true') {
    failure = `a two-listener emit differs under workerd: ${events}`;
  }
} catch (error) {
  failure = `the worker did not answer: ${String(error)}`;
} finally {
  await worker.stop();
}

if (failure !== undefined) {
  console.error(`workers smoke: ${failure}`);
  process.exit(1);
}
console.log(
  'workers smoke: the JSON artifact, createClient, the read compiler and ' +
    'a two-listener emit run under workerd, over the driver fork’s cf build',
);
