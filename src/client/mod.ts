// createClient (specs/metadata.md "Runtime intake"): validate the generated
// metadata artifact once, build the cached lookup structures, and hand back
// the typed client. M2 shipped the read path, M3 the mutations and
// $transaction; live queries (M4) throw a clear not-implemented error.
import postgres from 'postgres';
import type { Sql } from 'postgres';
import type {
  Client,
  CosmoMetadata,
  CustomConfig,
  LangConfig,
  ModelsCombined,
} from '../types/mod.ts';
import { buildSchema, type RuntimeCustomConfig } from './schema.ts';
import { buildBaseClient } from './model-client.ts';
import { makeTransaction } from './transaction.ts';

export { CosmoError } from './errors.ts';

export interface ClientOptions<
  M extends ModelsCombined = ModelsCombined,
  L extends LangConfig = LangConfig,
> {
  /** Connection URL, or an existing postgres.js `Sql` instance to reuse
   * (the fork — transaction events ride it for M4's live queries). */
  connection: string | Sql;
  /** The artifact `cosmo generate` emitted. */
  metadata: CosmoMetadata;
  /** App resolvers and SQL expressions for Custom / CustomSql columns —
   * required exactly when the models declare such columns
   * (specs/custom-columns.md). */
  custom?: CustomConfig<M>;
  /** What an omitted `lang` resolves to on translated models
   * (specs/i18n.md); the fallback chain's second step. */
  defaultLang?: L['defaultLang'];
}

export function createClient<
  M extends ModelsCombined,
  L extends LangConfig = LangConfig,
>(options: ClientOptions<M, L>): Client<M, L> {
  const sql: Sql = typeof options.connection === 'string'
    ? postgres(options.connection)
    : options.connection;
  const schema = buildSchema(
    options.metadata,
    (options.custom ?? {}) as unknown as RuntimeCustomConfig,
  );
  const defaultLang = options.defaultLang;
  const base = (connection: Sql) =>
    buildBaseClient({ sql: connection, schema, defaultLang });
  const client = base(sql);
  client.$transaction = makeTransaction(sql, base);
  return client as unknown as Client<M, L>;
}
