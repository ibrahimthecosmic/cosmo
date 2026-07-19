#!/usr/bin/env node
// cosmo CLI. Currently one command: `generate` — introspect a Postgres
// database and emit model interfaces (emission is TODO; introspection works).
import { parseArgs } from 'node:util';
import postgres from 'postgres';
import { exit, getArgs, getEnv } from '../runtime/env.ts';
import { introspectTables, introspectTypes } from './introspect.ts';

const USAGE = `cosmo — type-first Postgres ORM for TypeScript

Usage:
  cosmo generate [--url <postgres-url>] [--out <models.ts>]

Commands:
  generate   Introspect the database and generate model interfaces.

Options:
  --url      Connection URL (defaults to $DATABASE_URL).
  --out      Output file for generated models (default: stdout).
  -h, --help Show this help.
`;

async function generate(url: string, _out?: string): Promise<void> {
  const sql = postgres(url);
  try {
    const [tables, types] = await Promise.all([
      introspectTables(sql),
      introspectTypes(sql),
    ]);
    // TODO(codegen): map introspected tables/types onto tagged model
    // interfaces (PKey/Auto/Nullable/Enum/…) and write `--out`.
    console.log(JSON.stringify({ tables, types }, null, 2));
  } finally {
    await sql.end();
  }
}

export async function main(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      url: { type: 'string' },
      out: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });

  const command = positionals[0];
  if (values.help || command === undefined) {
    console.log(USAGE);
    return command === undefined && !values.help ? 1 : 0;
  }

  switch (command) {
    case 'generate': {
      const url = values.url ?? getEnv('DATABASE_URL');
      if (!url) {
        console.error(
          'cosmo: no connection URL (pass --url or set DATABASE_URL)',
        );
        return 1;
      }
      await generate(url, values.out);
      return 0;
    }
    default:
      console.error(`cosmo: unknown command '${command}'\n\n${USAGE}`);
      return 1;
  }
}

const exitCode = await main(getArgs());
if (exitCode !== 0) exit(exitCode);
