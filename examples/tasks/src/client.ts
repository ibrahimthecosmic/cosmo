// How this app builds its cosmo client. One process = one client; the fleet
// runs several, which is the point — live queries are what scale badly per
// instance, and `COSMO_RELAY_URL` is how this app stops paying that cost.
import process from 'node:process';
import { createClient, createValidators } from 'cosmo';
import { metadata, type Models } from './cosmo.metadata.ts';
import { custom } from './custom.ts';

const url = process.env.DATABASE_URL;
if (url === undefined) throw new Error('DATABASE_URL is not set');

const relayUrl = process.env.COSMO_RELAY_URL;

export const client = createClient<Models>({
  connection: url,
  metadata,
  custom,
  // Reference data every request touches and almost nothing writes: the
  // workspace row behind a slug, the membership that authorizes the request,
  // the label set a board renders. Evicted by the same marks the live trie
  // produces, so a write to `labels` clears them without a TTL wait
  // (specs/read-cache.md).
  cache: {
    reads: {
      ttl: 60_000,
      models: ['workspace', 'membership', 'label'],
      maxBytes: 8 * 1024 * 1024,
    },
  },
  subscribe: {
    // `cosmo.json#publication` is the CLI's; the client has its own option and
    // its own default (`cosmo`), and nothing links the two — so the name is
    // repeated here. Forgetting it disables the read cache with a warning and
    // fails live queries outright.
    publication: 'cosmo_tasks',
    ...(relayUrl === undefined ? {} : {
      relay: {
        url: relayUrl,
        token: process.env.COSMO_RELAY_TOKEN,
        // Let the relay answer "does this change concern this query?" once
        // for the whole fleet instead of once per instance.
        matching: process.env.COSMO_RELAY_MATCHING !== '0',
      },
    }),
  },
});

/** Derived from the metadata artifact — no second schema to keep in sync
 * (specs/validators.md). The write endpoints parse through these before they
 * reach the client, so a bad request is a 422 and never a Postgres error. */
export const validators = createValidators<Models>(metadata);

export const mode = relayUrl === undefined
  ? 'direct slot'
  : `relay ${relayUrl}`;
