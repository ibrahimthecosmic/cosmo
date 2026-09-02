// createClient (specs/metadata.md "Runtime intake"): validate the generated
// metadata artifact once, build the cached lookup structures, and hand back
// the typed client. M2 shipped the read path, M3 the mutations and
// $transaction, M4 the live queries (`subscribe` on any read).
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
import { LIVE_DEFAULTS, LiveEngine } from './live.ts';
import { ShareRegistry } from './share.ts';
import type { LiveContext } from './subscription.ts';
import type { ClientCore, SelfWriteContext } from './execute.ts';
import { tableKey } from './footprint.ts';

export { CosmoError } from './errors.ts';

export interface ClientOptions<
  M extends ModelsCombined = ModelsCombined,
  L extends LangConfig = LangConfig,
> {
  /** Connection URL, or an existing postgres.js `Sql` instance to reuse.
   * Live queries ride the fork's replication stream on this instance — an
   * instance you construct yourself must carry
   * `publications: '<publication>'` before its first `subscribe`. */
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
  /** Live-query knobs (specs/subscriptions.md): the publication
   * `cosmo subscription-setup` provisioned (default 'cosmo'), the
   * client-default trailing-edge throttle window (default 1000ms), the
   * refresh concurrency cap (default 8), `emitUnchanged` — opt out of
   * emit suppression so every refresh emits `data` even when the payload
   * is unchanged (specs/subscription-index.md "Emit suppression") — and the
   * dynamic-membership knobs (specs/subscription-membership.md):
   * `membership` (default true) registers each include hop's parent keys as
   * equality conjuncts on the child table after every refresh, and
   * `membershipCap` (default 256) is the most keys one such registration
   * may hold before the hop falls back to table level. `selfWrite` (default
   * true) marks this client's own subscriptions at each mutation's commit
   * from the statement's row images, independent of replication
   * (specs/subscription-selfwrite.md); `selfWriteCap` (default 256) is the
   * most images per written table a statement ships before that table is
   * marked wholesale. */
  subscribe?: {
    publication?: string;
    throttle?: number;
    concurrency?: number;
    emitUnchanged?: boolean;
    membership?: boolean;
    membershipCap?: number;
    selfWrite?: boolean;
    selfWriteCap?: number;
  };
}

export function createClient<
  M extends ModelsCombined,
  L extends LangConfig = LangConfig,
>(options: ClientOptions<M, L>): Client<M, L> {
  const publication = options.subscribe?.publication ?? 'cosmo';
  const sql: Sql = typeof options.connection === 'string'
    ? postgres(options.connection, { publications: publication })
    : options.connection;
  const schema = buildSchema(
    options.metadata,
    (options.custom ?? {}) as unknown as RuntimeCustomConfig,
  );
  const defaultLang = options.defaultLang;
  const engine = new LiveEngine(sql, schema, {
    publication,
    concurrency: options.subscribe?.concurrency ?? LIVE_DEFAULTS.concurrency,
  });
  // The client scope's self-write sink: images of a committed statement go
  // straight to the engine (specs/subscription-selfwrite.md).
  const selfWrite: SelfWriteContext | undefined =
    (options.subscribe?.selfWrite ?? true)
      ? {
        watched: (schema, table) => engine.watches(tableKey(schema, table)),
        cap: options.subscribe?.selfWriteCap ?? LIVE_DEFAULTS.selfWriteCap,
        push: (images) => engine.selfWrite(images),
      }
      : undefined;
  const core: ClientCore = { sql, schema, defaultLang, selfWrite };
  const live: LiveContext = {
    engine,
    core,
    throttle: options.subscribe?.throttle ?? LIVE_DEFAULTS.throttle,
    shares: new ShareRegistry(),
    emitUnchanged: options.subscribe?.emitUnchanged ?? false,
    membership: options.subscribe?.membership ?? true,
    membershipCap: options.subscribe?.membershipCap ??
      LIVE_DEFAULTS.membershipCap,
  };
  const base = (connection: Sql, scope: SelfWriteContext | undefined) =>
    buildBaseClient(
      { sql: connection, schema, defaultLang, selfWrite: scope },
      live,
    );
  const client = base(sql, selfWrite);
  client.$transaction = makeTransaction(sql, base, selfWrite);
  return client as unknown as Client<M, L>;
}
