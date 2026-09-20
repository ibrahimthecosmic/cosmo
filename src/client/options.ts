// `createClient`'s own intake (specs/metadata.md "Runtime intake"): the
// options object is read once, here, before a pool is opened, the artifact
// is walked or a timer is armed. Everything past this point reads members
// that are known to exist and known to be the kind their key means — the
// shape `query-compilation.md` settled for the query object, applied to the
// client's own configuration (backlog B70).
//
// What a key *means* stays with whoever owns it: the slot name goes on to
// the fork's own rule (`mod.ts#resolveSlot`), the relay's URLs to
// `validateRelayOptions`, `cache.reads`'s values to `resolveReadCache`,
// which resolves them against model keys this pass has not seen yet, and
// the artifact to `buildSchema`. This step closes the key sets and checks
// the containers.
import { nearestName, showValue } from './context.ts';
import { CosmoError } from './errors.ts';

/** One member's container. `free` is a known key whose value belongs to
 * another validator — naming it here keeps it out of the did-you-mean's
 * way without claiming to have checked it. */
type Kind =
  | 'object'
  | 'string'
  | 'tag'
  | 'boolean'
  | 'function'
  | 'ms'
  | 'count'
  | 'positive'
  | 'node'
  | 'nodes'
  | 'connection'
  | 'free';

interface Member {
  kind: Kind;
  /** A nested key set, closed the same way (`subscribe`, `cache`, and the
   * `{ primary, replicas }` connection). */
  group?: Group;
}

interface Group {
  /** A Map, not an object: `constructor` and `__proto__` are then unknown
   * names like any other. */
  keys: ReadonlyMap<string, Member>;
  /** The members that must be there, each with what its absence costs —
   * paired here rather than looked up, so a required key cannot be added
   * without saying why it is one. */
  required: readonly (readonly [key: string, why: string])[];
}

function group(
  keys: Readonly<Record<string, Kind | Member>>,
  required: readonly (readonly [key: string, why: string])[] = [],
): Group {
  return {
    keys: new Map(
      Object.entries(keys).map((
        [key, member],
      ): [string, Member] => [
        key,
        typeof member === 'string' ? { kind: member } : member,
      ]),
    ),
    required,
  };
}

/** `connection: { primary, replicas }` (specs/read-replicas.md). */
const CONNECTION = group({
  primary: 'node',
  replicas: 'nodes',
  cooldown: 'ms',
  lsnTimeout: 'ms',
  lsnInterval: 'positive',
}, [
  [
    'primary',
    ' — the { primary, replicas } form names the writable node; a single node is the URL on its own (specs/read-replicas.md)',
  ],
  [
    'replicas',
    ' — the { primary, replicas } form routes reads to standbys; a single node is the URL on its own (specs/read-replicas.md)',
  ],
]);

/** `subscribe` (specs/subscriptions.md, specs/durable-slots.md,
 * specs/relay.md, specs/subscription-membership.md,
 * specs/subscription-selfwrite.md). The two names carry rules of their own —
 * `slot` the fork's slot-name form, `publication` an identifier the
 * replication command interpolates — so only their container is checked
 * here. */
const SUBSCRIBE = group({
  publication: 'string',
  slot: 'string',
  relay: 'object',
  throttle: 'ms',
  concurrency: 'positive',
  emitUnchanged: 'boolean',
  membership: 'boolean',
  membershipCap: 'count',
  keyedRefreshCap: 'count',
  selfWrite: 'boolean',
  selfWriteCap: 'count',
});

/** `cache.reads` (specs/read-cache.md): the key set is closed here, the
 * values stay `resolveReadCache`'s. */
const READS = group({
  ttl: 'free',
  models: 'free',
  maxEntries: 'free',
  maxBytes: 'free',
}, [
  [
    'ttl',
    ' — an entry no mark ever reaches must still expire (specs/read-cache.md)',
  ],
  [
    'models',
    ' — a model absent from it never caches, so no models is no cache (specs/read-cache.md)',
  ],
]);

/** `cache` (specs/statement-cache.md); `statements` is `buildCache`'s. */
const CACHE = group({
  statements: 'free',
  shadow: 'boolean',
  reads: { kind: 'object', group: READS },
});

const OPTIONS = group({
  connection: { kind: 'connection', group: CONNECTION },
  metadata: 'object',
  custom: 'object',
  scalars: 'object',
  defaultLang: 'tag',
  subscribe: { kind: 'object', group: SUBSCRIBE },
  cache: { kind: 'object', group: CACHE },
  onQuery: 'function',
}, [
  [
    'connection',
    ' — a connection URL, a postgres() instance, or { primary, replicas }',
  ],
  ['metadata', ' — the artifact `cosmo generate` emitted (specs/metadata.md)'],
]);

type Rec = Record<string, unknown>;

function isRecord(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value) &&
    !(value instanceof Date) && !(value instanceof Uint8Array);
}

/** A postgres.js instance: the driver's tagged-template function, which
 * carries the resolved `options` this file's callers read synchronously
 * (`mod.ts#resolveSlot`). */
function isSql(value: unknown): boolean {
  return typeof value === 'function' &&
    typeof (value as { options?: unknown }).options === 'object';
}

function isNode(value: unknown): boolean {
  return (typeof value === 'string' && value.length > 0) || isSql(value);
}

const NODE = 'must be a connection URL or a postgres() instance';

/** Returns the expectation the value failed, or undefined. */
function kindMiss(kind: Kind, value: unknown): string | undefined {
  switch (kind) {
    case 'object':
      return isRecord(value) ? undefined : 'must be an object';
    case 'string':
      return typeof value === 'string' ? undefined : 'must be a string';
    case 'tag':
      return typeof value === 'string' && value.length > 0
        ? undefined
        : 'must be a non-empty string';
    case 'boolean':
      return typeof value === 'boolean' ? undefined : 'must be true or false';
    case 'function':
      return typeof value === 'function' ? undefined : 'must be a function';
    case 'ms':
      // `Number.isFinite` is the strict one: it answers false for '250'.
      return Number.isFinite(value) && (value as number) >= 0
        ? undefined
        : 'must be a non-negative number of milliseconds';
    case 'count':
      return Number.isInteger(value) && (value as number) >= 0
        ? undefined
        : 'must be a non-negative integer';
    case 'positive':
      return Number.isInteger(value) && (value as number) > 0
        ? undefined
        : 'must be a positive integer';
    case 'node':
      return isNode(value) ? undefined : NODE;
    case 'nodes':
      return Array.isArray(value) && value.every(isNode)
        ? undefined
        : 'must be an array of connection URLs or postgres() instances';
    case 'connection':
      return isNode(value) || isRecord(value)
        ? undefined
        : 'must be a connection URL, a postgres() instance, or { primary, replicas }';
    default:
      return undefined;
  }
}

function checkGroup(prefix: string, record: Rec, spec: Group): void {
  for (const key of Object.keys(record)) {
    const member = spec.keys.get(key);
    if (member === undefined) {
      const near = nearestName(key, spec.keys.keys());
      throw new CosmoError(
        `cosmo: createClient: unknown option '${prefix}${key}'${
          near === undefined ? '' : ` (did you mean '${prefix}${near}'?)`
        }`,
      );
    }
    const value = record[key];
    if (value === undefined) continue;
    const miss = kindMiss(member.kind, value);
    if (miss !== undefined) {
      throw new CosmoError(
        `cosmo: createClient: \`${prefix}${key}\` ${miss}, got ${
          showValue(value)
        }`,
      );
    }
    // The connection's two other forms are not key sets; every group that
    // has one is entered as the record it is.
    if (member.group !== undefined && isRecord(value)) {
      checkGroup(`${prefix}${key}.`, value as Rec, member.group);
    }
  }
  for (const [key, why] of spec.required) {
    if (record[key] === undefined) {
      throw new CosmoError(
        `cosmo: createClient: \`${prefix}${key}\` is required${why}`,
      );
    }
  }
}

/** The one intake step, run at the top of `createClient`. */
export function validateClientOptions(options: unknown): void {
  if (!isRecord(options)) {
    throw new CosmoError(
      `cosmo: createClient: the options must be an object, got ${
        showValue(options)
      }`,
    );
  }
  checkGroup('', options as Rec, OPTIONS);
}
