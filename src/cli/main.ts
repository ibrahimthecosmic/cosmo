#!/usr/bin/env node
// cosmo CLI (specs/cli.md): `pull` (DB → base interfaces), `generate`
// (models → metadata artifact), `subscription-setup` (publication + replica
// identity). One config (`cosmo.json`), flags override.
import { parseArgs } from 'node:util';
import { exit, getArgs, getCwd, isMain } from '../runtime/env.ts';
import { CliError, loadConfig, resolvePath, resolveUrl } from './config.ts';
import { pull } from './pull.ts';
import { generate } from './generate.ts';
import { subscriptionSetup } from './subscription.ts';

const USAGE = `cosmo — type-first Postgres ORM for TypeScript

Usage:
  cosmo pull [options]                Introspect the DB and (re)generate the
                                      base interfaces + introspection cache.
  cosmo generate [options]            Extract the metadata artifact from the
                                      final model interfaces.
  cosmo subscription-setup [options]  Create the publication / set replica
                                      identities for live queries.

Options:
  --url <postgres-url>   Connection URL (default: config url, $DATABASE_URL).
  --config <path>        Config file (default: cosmo.json, searched upward).
  --base <path>          Generated base file (config: models.base).
  --entry <path>         User-owned entry file (config: models.entry).
  --metadata <path>      Metadata artifact output (config: metadata).
  --classes <path>       generate: also emit framework-neutral shape classes
                         (config: classes).
  --import <specifier>   Import specifier for cosmo types (default: cosmo).
  --schema <name>        pull: restrict to schema (repeatable; default: all).
  --split                pull: one file per model + barrel.
  --no-scaffold          pull: skip entry-file scaffolding.
  --check                generate: verify the artifact is current; exit 1 on
                         drift instead of writing.
  --publication <name>   subscription-setup: publication name (default: cosmo).
  --replica-identity-full <table>
                         subscription-setup: set REPLICA IDENTITY FULL
                         (repeatable).
  --tenant-key <column>  subscription-setup: on every table carrying the
                         column, REPLICA IDENTITY USING INDEX over
                         (pk…, column) (config: subscription.tenantKey).
  --drop-slot <name>     subscription-setup: drop a durable replication
                         slot (and do nothing else); errors while active.
  -h, --help             Show this help.
`;

export async function main(args: string[]): Promise<number> {
  let parsed: ReturnType<typeof parseCliArgs>;
  try {
    parsed = parseCliArgs(args);
  } catch (error) {
    console.error(`cosmo: ${(error as Error).message}\n\n${USAGE}`);
    return 1;
  }
  const { values, positionals } = parsed;

  const command = positionals[0];
  if (values.help === true || command === undefined) {
    console.log(USAGE);
    return command === undefined && values.help !== true ? 1 : 0;
  }

  try {
    switch (command) {
      case 'pull': {
        const { config, dir } = loadConfig(getCwd(), values.config);
        const url = requireUrl(resolveUrl(config, values.url));
        const basePath = values.base ??
          (config.models?.base !== undefined
            ? resolvePath(dir, config.models.base)
            : undefined);
        const entryPath = values.entry ??
          (config.models?.entry !== undefined
            ? resolvePath(dir, config.models.entry)
            : undefined);
        await pull({
          url,
          basePath,
          entryPath,
          split: values.split === true,
          scaffold: values['no-scaffold'] !== true,
          schemas: values.schema ?? [],
          importSource: values.import ?? config.import ?? 'cosmo',
          log: console.log,
        });
        return 0;
      }
      case 'generate': {
        const { config, dir } = loadConfig(getCwd(), values.config);
        const entryPath = values.entry ??
          (config.models?.entry !== undefined
            ? resolvePath(dir, config.models.entry)
            : undefined);
        if (entryPath === undefined) {
          throw new CliError(
            'cosmo: no entry file (pass --entry or set models.entry in cosmo.json)',
          );
        }
        const basePath = values.base ??
          (config.models?.base !== undefined
            ? resolvePath(dir, config.models.base)
            : undefined);
        const metadataPath = values.metadata ??
          (config.metadata !== undefined
            ? resolvePath(dir, config.metadata)
            : undefined);
        const classesPath = values.classes ??
          (config.classes !== undefined
            ? resolvePath(dir, config.classes)
            : undefined);
        return generate({
          entryPath,
          basePath,
          metadataPath,
          classesPath,
          check: values.check === true,
          importSource: values.import ?? config.import ?? 'cosmo',
          log: console.log,
        });
      }
      case 'subscription-setup': {
        const { config } = loadConfig(getCwd(), values.config);
        const url = requireUrl(resolveUrl(config, values.url));
        await subscriptionSetup({
          url,
          publication: values.publication ?? config.publication ?? 'cosmo',
          replicaIdentityFull: values['replica-identity-full'] ?? [],
          tenantKey: values['tenant-key'] ?? config.subscription?.tenantKey,
          dropSlot: values['drop-slot'],
          log: console.log,
        });
        return 0;
      }
      default:
        console.error(`cosmo: unknown command '${command}'\n\n${USAGE}`);
        return 1;
    }
  } catch (error) {
    console.error(
      error instanceof CliError ? error.message : `cosmo: ${String(error)}`,
    );
    return 1;
  }
}

function parseCliArgs(args: string[]) {
  return parseArgs({
    args,
    allowPositionals: true,
    options: {
      url: { type: 'string' },
      config: { type: 'string' },
      base: { type: 'string' },
      entry: { type: 'string' },
      metadata: { type: 'string' },
      classes: { type: 'string' },
      import: { type: 'string' },
      schema: { type: 'string', multiple: true },
      split: { type: 'boolean' },
      'no-scaffold': { type: 'boolean' },
      check: { type: 'boolean' },
      publication: { type: 'string' },
      'replica-identity-full': { type: 'string', multiple: true },
      'tenant-key': { type: 'string' },
      'drop-slot': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
}

function requireUrl(url: string | undefined): string {
  if (url === undefined) {
    throw new CliError(
      'cosmo: no connection URL (pass --url, set cosmo.json url, or set DATABASE_URL)',
    );
  }
  return url;
}

if (isMain(import.meta)) {
  const exitCode = await main(getArgs());
  if (exitCode !== 0) exit(exitCode);
}
