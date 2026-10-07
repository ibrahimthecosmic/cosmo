// The seed module's contract (specs/seeding.md). `cosmo seed` owns the
// connection URL, the client and its lifecycle; a seed module owns what to
// write. `defineSeed` is the typed constructor for the object form — it
// exists so `run`'s client parameter is inferred instead of annotated.
import type {
  Client,
  CodecsOption,
  CustomOption,
  LangConfig,
  ModelsCombined,
  ScalarsOption,
} from '../types/mod.ts';
import type { ClientOptionsBase } from './mod.ts';

/** What a seed module may add to the client `cosmo seed` builds:
 * `createClient`'s options minus the two the command supplies itself
 * (`connection` from the config, `metadata` from the artifact). Needed
 * exactly when the models do — `custom` resolvers, `scalars` codecs — and
 * available for the rest (`defaultLang`, `cache`, `onQuery`, `subscribe`). */
export type SeedClientOptions<
  M extends ModelsCombined,
  L extends LangConfig = LangConfig,
> =
  & Omit<ClientOptionsBase<M, L>, 'connection' | 'metadata'>
  & ScalarsOption<M>
  & CodecsOption<M>
  & CustomOption<M>;

/** A seed module's default export, object form. */
export interface SeedModule<
  M extends ModelsCombined,
  L extends LangConfig = LangConfig,
> {
  options?: SeedClientOptions<M, L>;
  run: (client: Client<M, L>) => void | Promise<void>;
}

/** Type a seed module's default export against your `Models`. Identity at
 * runtime; the point is inference — `run`'s parameter comes out as
 * `Client<M, L>` and `options` is checked against the same models. */
export function defineSeed<
  M extends ModelsCombined,
  L extends LangConfig = LangConfig,
>(seed: SeedModule<M, L>): SeedModule<M, L> {
  return seed;
}
