// The Cloudflare Workers smoke test (plans/history/journal.md,
// "Seeding, and the Bun / Workers runtimes"). Not a test *runner* — a worker
// that proves the four things only workerd can prove about the client:
//
//   1. `src/mod.ts` and everything it reaches load with no node builtin —
//      workerd has none, so an accidental `node:` import anywhere under
//      src/client or src/types fails this at bundle time,
//   2. `postgres` resolves through its `workerd` export condition to the
//      fork's `cf/` build (the one that dials with `cloudflare:sockets`),
//   3. the metadata artifact loads the way `cosmo generate` emits it — its
//      data a JSON module behind an import attribute (backlog B76) — through
//      wrangler's bundle,
//   4. `createClient` builds and the read compiler runs there — `toSQL()`
//      renders a statement without opening a connection,
//   5. an emitter with two listeners on an event dispatches there — tseep's
//      default build compiled that dispatch with `eval`, which workerd
//      refuses (backlog B193). A stream mutation against the unreachable
//      connection emits `error` and `finish` to two listeners each.
//
// `wrangler dev` serves it; tests/workers/run.ts drives the request and
// compares the payload. Connecting to Postgres is deliberately out of
// scope: workerd reaches TCP only through Hyperdrive or a bound socket,
// which is a deployment story, not a compiler one.
import postgres from 'postgres';
import { createClient } from '../../src/mod.ts';
import type { CosmoMetadata } from '../../src/types/metadata.ts';
// Point 3: the statement the generated module opens with. The fixture is
// small but complete — `createClient`'s intake checks every member a model
// must carry (backlog B70); it once lacked `uniques` and `replicaIdentity`
// and nothing noticed.
import data from './cosmo.metadata.json' with { type: 'json' };

const metadata = data as unknown as CosmoMetadata;

export default {
  async fetch(): Promise<Response> {
    // deno-lint-ignore no-explicit-any
    const client = createClient<any>({
      connection: 'postgres://smoke:smoke@127.0.0.1:1/smoke',
      metadata,
    });
    const { text, params } = client.gadget
      .findMany({ where: { name: 'sprocket' }, orderBy: { id: 'asc' } })
      .toSQL();
    const events: string[] = [];
    await new Promise<void>((resolve) => {
      const stream = client.gadget.createMany({
        data: [{ name: 'sprocket' }],
        stream: true,
      });
      for (const type of ['error', 'finish']) {
        stream.on(type, () => events.push(type));
        stream.on(type, (...args: unknown[]) => {
          events.push(`${type}/${args.length > 0}`);
          if (type === 'finish') resolve();
        });
      }
    });
    await client.$disconnect();
    // That `postgres` is callable here is the resolution half of the proof:
    // the node build imports `node:net` at module scope, which workerd
    // cannot load at all, so reaching this line means the `workerd`
    // condition picked the fork's `cf/` build.
    return Response.json({ text, params, driver: typeof postgres, events });
  },
};
