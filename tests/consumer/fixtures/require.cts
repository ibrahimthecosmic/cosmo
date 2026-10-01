// The same consumer as `require.cjs`, through the compiler: a `.cts` file
// under `nodenext` imports cosmo as CommonJS (B232).
import { type Client, createClient } from 'cosmo';
import { migrate } from 'cosmo/migrate';

export const factory: typeof createClient = createClient;
export type AnyClient = Client<never>;
export const run: typeof migrate = migrate;
