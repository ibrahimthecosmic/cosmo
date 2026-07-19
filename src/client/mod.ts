import postgres from 'postgres';
import type { Sql } from 'postgres';
import type { Client, ModelsCombined } from '../types/mod.ts';

export interface ClientOptions {
  /** Connection URL, or an existing postgres.js `Sql` instance to reuse. */
  connection: string | Sql;
}

/**
 * Create a typed ORM client for a schema registered via `Models`.
 *
 * Runtime status: query building/execution is not implemented yet — the
 * client surface is defined by the type layer (`src/types/`) and the specs
 * (`specs/`). This factory currently only establishes the connection shape.
 */
export function createClient<M extends ModelsCombined>(
  options: ClientOptions,
): Client<M> {
  const _sql: Sql = typeof options.connection === 'string'
    ? postgres(options.connection)
    : options.connection;
  throw new Error(
    'cosmo: runtime not implemented yet (specs/README.md tracks the roadmap)',
  );
}
