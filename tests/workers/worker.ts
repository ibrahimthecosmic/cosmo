// The Cloudflare Workers smoke test (plans/implementation-state.md,
// "Seeding, and the Bun / Workers runtimes"). Not a test *runner* — a worker
// that proves the three things only workerd can prove about the client:
//
//   1. `src/mod.ts` and everything it reaches load with no node builtin —
//      workerd has none, so an accidental `node:` import anywhere under
//      src/client or src/types fails this at bundle time,
//   2. `postgres` resolves through its `workerd` export condition to the
//      fork's `cf/` build (the one that dials with `cloudflare:sockets`),
//   3. `createClient` builds and the read compiler runs there — `toSQL()`
//      renders a statement without opening a connection.
//
// `wrangler dev` serves it; tests/workers/run.ts drives the request and
// compares the payload. Connecting to Postgres is deliberately out of
// scope: workerd reaches TCP only through Hyperdrive or a bound socket,
// which is a deployment story, not a compiler one.
import postgres from 'postgres';
import { createClient } from '../../src/mod.ts';
import type { CosmoMetadata } from '../../src/types/metadata.ts';

const metadata: CosmoMetadata = {
  version: 1,
  sourceHash: 'workers-smoke',
  models: {
    gadget: {
      kind: 'table',
      schema: 'public',
      table: 'gadgets',
      primaryKey: ['id'],
      columns: {
        id: {
          column: 'id',
          pgType: 'integer',
          decode: 'number',
          nullable: false,
          auto: true,
          generated: false,
        },
        name: {
          column: 'name',
          pgType: 'text',
          decode: 'string',
          nullable: false,
          auto: false,
          generated: false,
        },
      },
      // `uniques` and `replicaIdentity` are not optional on `ModelMeta`, and
      // this fixture left both out — nothing noticed until `createClient`
      // began checking the artifact's shape (backlog B70). This file is the
      // one the root `deno check` cannot see (its deps live in the workers
      // pnpm workspace), so the type never said so.
      uniques: {},
      relations: {},
      replicaIdentity: 'default',
    },
  },
  enums: {},
};

export default {
  fetch(): Response {
    // deno-lint-ignore no-explicit-any
    const client = createClient<any>({
      connection: 'postgres://smoke:smoke@127.0.0.1:1/smoke',
      metadata,
    });
    const { text, params } = client.gadget
      .findMany({ where: { name: 'sprocket' }, orderBy: { id: 'asc' } })
      .toSQL();
    // That `postgres` is callable here is the resolution half of the proof:
    // the node build imports `node:net` at module scope, which workerd
    // cannot load at all, so reaching this line means the `workerd`
    // condition picked the fork's `cf/` build.
    return Response.json({ text, params, driver: typeof postgres });
  },
};
