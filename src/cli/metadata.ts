// The metadata artifact as a *value*, for the commands that need one at
// runtime (`subscription-setup`'s table set, `seed`'s client). `generate`
// writes a TS module exporting `metadata`, which imports the data from the
// JSON file beside it; every runtime loads both directly (a `.ts` by type
// stripping on Node, a JSON module by its import attribute), so there is
// nothing to compile here — and an artifact from before that split, the
// value inlined in the module, loads the same way.
import { pathToFileURL } from 'node:url';
import type { CosmoMetadata } from '../types/metadata.ts';
import { CliError } from './config.ts';
import { artifactFormatProblem } from '../client/schema.ts';

/** Import `path` and return its `metadata` export. `command` names the
 * caller in both failure messages — a missing file and a module that is not
 * an artifact are user errors, not stack traces. */
export async function loadMetadata(
  path: string,
  command: string,
): Promise<CosmoMetadata> {
  let module: { metadata?: unknown };
  try {
    module = await import(pathToFileURL(path).href);
  } catch (error) {
    throw new CliError(
      `cosmo ${command}: cannot load the metadata artifact ${path}: ${
        (error as Error).message
      }`,
    );
  }
  const metadata = module.metadata as CosmoMetadata | undefined;
  if (metadata === undefined || typeof metadata.models !== 'object') {
    throw new CliError(
      `cosmo ${command}: ${path} does not export a cosmo metadata artifact`,
    );
  }
  // The runtime's own gate (B226): `subscription-setup` reads the table set
  // from it, and an artifact this cosmo does not write would be read for
  // facts it may not record the same way.
  const problem = artifactFormatProblem(metadata);
  if (problem !== undefined) {
    throw new CliError(`cosmo ${command}: ${path}: ${problem}`);
  }
  return metadata;
}
