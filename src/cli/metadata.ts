// The metadata artifact as a *value*, for the commands that need one at
// runtime (`subscription-setup`'s table set, `seed`'s client). `generate`
// writes a TS module exporting `metadata`; both runtimes import it directly
// (Deno natively, Node ≥ 22 by type stripping), so there is nothing to
// compile here.
import { pathToFileURL } from 'node:url';
import type { CosmoMetadata } from '../types/metadata.ts';
import { CliError } from './config.ts';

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
  return metadata;
}
