// `cosmo seed` (specs/seeding.md): run a module against a client built from
// `cosmo.json`. The command owns the URL, the metadata artifact, the client
// and its lifecycle — including the disconnect a hand-rolled seed script
// forgets and then hangs on; the module owns what to write.
import { pathToFileURL } from 'node:url';
import { CliError } from './config.ts';
import { loadMetadata } from './metadata.ts';
import { createClient } from '../client/mod.ts';
import type { ClientOptions } from '../client/mod.ts';
import type { Client, ModelsCombined } from '../types/mod.ts';
import { monotonicNow } from '../runtime/timers.ts';

export interface SeedOptions {
  url: string;
  /** The module to run (`cosmo.json#seed`, or the positional). */
  seedPath: string;
  /** The artifact `generate` emitted (`cosmo.json#metadata`). */
  metadataPath: string;
  log: (line: string) => void;
}

/** The default export, after validation: the object form's two members,
 * with the function form widened into it. */
interface Seed {
  options?: Record<string, unknown>;
  run: (client: Client<ModelsCombined>) => void | Promise<void>;
}

export async function seed(options: SeedOptions): Promise<number> {
  const { run, options: clientOptions } = await loadSeed(options.seedPath);
  const metadata = await loadMetadata(options.metadataPath, 'seed');
  // Announced before the client is built, not after: `createClient` rejects
  // an artifact whose Custom columns or narrowed Opaque carriers have no
  // configuration, and that error reads very differently once the line
  // above it names the module that was supposed to carry `options`.
  options.log(`cosmo seed: running ${options.seedPath}`);
  const client = createClient(
    {
      ...clientOptions,
      connection: options.url,
      metadata,
    } as unknown as ClientOptions<ModelsCombined>,
  );
  const started = monotonicNow();
  try {
    await run(client);
  } finally {
    // The pool the command opened is the command's to close — a seed script
    // that forgets this is the one that "hangs at the end".
    await client.$disconnect();
  }
  options.log(`cosmo seed: done in ${Math.round(monotonicNow() - started)}ms`);
  return 0;
}

/** Import the module and validate its default export. Both forms are
 * accepted: a bare function (nothing extra to configure) and the
 * `defineSeed` object (`run` plus client `options`). */
async function loadSeed(path: string): Promise<Seed> {
  let module: { default?: unknown };
  try {
    module = await import(pathToFileURL(path).href);
  } catch (error) {
    throw new CliError(
      `cosmo seed: cannot load ${path}: ${(error as Error).message}`,
    );
  }
  const exported = module.default;
  if (typeof exported === 'function') {
    return { run: exported as Seed['run'] };
  }
  if (
    exported !== null && typeof exported === 'object' &&
    typeof (exported as Seed).run === 'function'
  ) {
    return exported as Seed;
  }
  throw new CliError(
    `cosmo seed: ${path} must default-export a function taking the client, or a defineSeed({ run }) object`,
  );
}
