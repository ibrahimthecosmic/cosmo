// `createClient`'s own intake (specs/metadata.md "Runtime intake"): the
// options object is read once, here, before a pool is opened, the artifact
// is walked or a timer is armed. Everything past this point reads members
// that are known to exist and known to be the kind their key means — the
// shape `query-compilation.md` settled for the query object, applied to the
// client's own configuration (backlog B70).
//
// What a key *means* stays with whoever owns it: the slot name goes on to
// the fork's own rule (`mod.ts#resolveSlot`), the publication to the
// stream's (`mod.ts#resolvePublication`), the relay's URLs to
// `validateRelayOptions`, `cache.reads`'s values to `resolveReadCache`,
// which resolves them against model keys this pass has not seen yet, and
// the artifact to `buildSchema`. This step closes the key sets and checks
// the containers.
import { nearestName, showValue } from './context.ts';
import { CosmoError } from './errors.ts';
import { MAX_TIMER_MS, TIMER_BOUND } from '../runtime/timers.ts';

/** One member's container. `free` is a known key whose value belongs to
 * another validator — naming it here keeps it out of the did-you-mean's
 * way without claiming to have checked it. */
type Kind =
  | 'object'
  | 'named'
  | 'artifact'
  | 'string'
  | 'tag'
  | 'boolean'
  | 'function'
  | 'ms'
  | 'deadline'
  | 'count'
  | 'positive'
  | 'node'
  | 'nodes'
  | 'connection'
  | 'urls'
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
    ' — the { primary, replicas } form names the writable node; a single node is the URL on its own (docs/read-replicas.md)',
  ],
  [
    'replicas',
    ' — the { primary, replicas } form routes reads to standbys; a single node is the URL on its own (docs/read-replicas.md)',
  ],
]);

/** `subscribe.relay` (specs/relay.md, specs/relay-ha.md,
 * specs/relay-matching.md): what each URL must be stays
 * `validateRelayOptions`'s, the key set and the kinds are closed here — a
 * `tokn` typo connected with no token and was answered 401 forever (B413). */
const RELAY = group({
  url: 'urls',
  token: 'string',
  matching: 'boolean',
}, [
  [
    'url',
    ' — the relay\'s ws:// or wss:// URL, or every relay of an --ha pair (docs/relay/running.md "Pointing a client at it")',
  ],
]);

/** `subscribe` (specs/subscriptions.md, specs/durable-slots.md,
 * specs/relay.md, specs/subscription-membership.md,
 * specs/subscription-selfwrite.md). The two names carry rules of their own —
 * `slot` the fork's slot-name form (`mod.ts#resolveSlot`), `publication` a
 * name the replication command reads unquoted (`mod.ts#resolvePublication`)
 * — so only their container is checked here. */
const SUBSCRIBE = group({
  publication: 'string',
  slot: 'string',
  relay: { kind: 'object', group: RELAY },
  throttle: 'ms',
  concurrency: 'positive',
  emitUnchanged: 'boolean',
  membership: 'boolean',
  membershipCap: 'count',
  keyedRefreshCap: 'count',
  selfWrite: 'boolean',
  selfWriteCap: 'count',
  publicationCheck: 'ms',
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
    ' — an entry no mark ever reaches must still expire (docs/read-cache.md)',
  ],
  [
    'models',
    ' — a model absent from it never caches, so no models is no cache (docs/read-cache.md)',
  ],
]);

/** `cache` (specs/statement-cache.md); `statements` is `buildCache`'s. */
const CACHE = group({
  statements: 'free',
  maxBytes: 'free',
  preparedShapes: 'free',
  shadow: 'boolean',
  reads: { kind: 'object', group: READS },
});

/** The top level. `metadata` is the artifact, closed by `buildSchema`'s
 * own member check; `custom`, `scalars` and `codecs` are keyed by names the
 * artifact defines (a model, a Postgres type, a codec name), so their keys
 * and entries are closed there too, once the artifact is read (B413). Every
 * other object-valued member carries its group: `tests/unit/client_options_test.ts`
 * fails on an `'object'` member without one. */
const OPTIONS = group({
  connection: { kind: 'connection', group: CONNECTION },
  metadata: 'artifact',
  custom: 'named',
  scalars: 'named',
  codecs: 'named',
  defaultLang: 'tag',
  subscribe: { kind: 'object', group: SUBSCRIBE },
  cache: { kind: 'object', group: CACHE },
  verifySchema: 'boolean',
  queryTimeout: 'deadline',
  onQuery: 'function',
  onNotice: 'function',
  onWarning: 'function',
  name: 'string',
}, [
  [
    'connection',
    ' — a connection URL, a postgres() instance, or { primary, replicas }',
  ],
  [
    'metadata',
    ' — the artifact `cosmo generate` emitted (docs/schema-workflow/cosmo-generate.md)',
  ],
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

/** Whether postgres.js reads `url` as a Postgres URL. It takes the host,
 * port, credentials and database from the string and never looks at the
 * scheme, so `mysql://…` was dialled as Postgres and failed as a DNS lookup
 * or a refused login (backlog B72). Only the scheme is judged: a multi-host
 * URL (`h1:5432,h2:5433`) is not a WHATWG URL, and everything past the
 * scheme is the server's to refuse. The answer never repeats the URL — a
 * connection string carries credentials. */
export function connectionUrlMiss(url: string): string | undefined {
  if (/^postgres(?:ql)?:\/\//i.test(url)) {
    if (!driverReads(url)) {
      return 'is not a URL the driver can read — check the host, the port and any %-escapes';
    }
    return poolSizeMiss(url);
  }
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(url)?.[1];
  return scheme === undefined
    ? 'is not a postgres:// or postgresql:// URL'
    : `has the scheme ${scheme}:// — cosmo connects to Postgres, with postgres:// or postgresql://`;
}

/** Whether the driver's own URL parse (postgres.js `parseUrl`: the first
 * host of a multi-host list, `%`-decoded, through WHATWG `URL`) takes
 * `url`. When it doesn't, its `TypeError` carries the whole string — the
 * password with it — into CI logs and crash reports (B156), so the check
 * runs first and the refusal names the setting, never the text. */
function driverReads(url: string): boolean {
  try {
    const authority = url.slice(url.indexOf('://') + 3).split(/[?/]/)[0];
    const host = decodeURIComponent(
      authority.slice(authority.indexOf('@') + 1),
    );
    const parsed = new URL(url.replace(host, host.split(',')[0]));
    decodeURIComponent(parsed.username);
    decodeURIComponent(parsed.password);
    return true;
  } catch {
    return false;
  }
}

/** A `?max=` the pool cannot be sized by. The driver coerces it to a
 * number (fork v3.8.10; before, `?max=20` built a pool of one connection,
 * B209); a value that is not a positive integer would size the pool by
 * `NaN` or a fraction, so it is refused, named, before a connection opens. */
function poolSizeMiss(url: string): string | undefined {
  const query = url.indexOf('?');
  if (query === -1) return undefined;
  const max = new URLSearchParams(url.slice(query + 1)).get('max');
  return max === null || /^[1-9][0-9]*$/.test(max)
    ? undefined
    : `has ?max=${max} — the pool size must be a positive integer`;
}

/** The first URL in a connection member the driver would misread, as the
 * path it sits at and what is wrong with it. A driver instance is not a
 * URL and passes. */
function urlMiss(kind: Kind, value: unknown, at: string): string | undefined {
  const nodes = kind === 'nodes' ? value as unknown[] : [value];
  const index = nodes.findIndex((node) => nodeMiss(node) !== undefined);
  if (index === -1) return undefined;
  return `\`${kind === 'nodes' ? `${at}[${index}]` : at}\` ${
    nodeMiss(nodes[index])
  }`;
}

/** What is wrong with one connection node: a URL the driver would misread,
 * or an instance of a driver that is not cosmo's fork (B163). Upstream
 * `postgres` type-checked against a hand-built client only after a cast,
 * then failed a live query with `Cannot read properties of undefined
 * (reading 'resumed')`; `pnpm add postgres` installs it, since pnpm does not
 * hoist the fork cosmo depends on. The fork's own options carry
 * `subscribe_raw`. A fork before v3.8.7 has no `sql.stats()`, which
 * `$metrics()` reads, nor the `startedAt` every statement's timing reads
 * (B181) — and before v3.8.6 no `cancellable()`, which every statement under
 * a signal calls (B169). */
function nodeMiss(node: unknown): string | undefined {
  if (typeof node === 'string') return connectionUrlMiss(node);
  if (!isSql(node)) return undefined;
  const options = (node as { options: Record<string, unknown> }).options;
  const install =
    'install it (pnpm add postgres@github:ibrahimthecosmic/postgres#v3.8.18) and build the instance from it, or hand createClient the connection URL';
  if (!('subscribe_raw' in options)) {
    return `is a postgres() instance from upstream postgres, not cosmo's driver fork — ${install}`;
  }
  return typeof (node as { stats?: unknown }).stats === 'function'
    ? undefined
    : `is a postgres() instance from a release of cosmo's driver fork before v3.8.7 — ${install}`;
}

/** Returns the expectation the value failed, or undefined. */
function kindMiss(kind: Kind, value: unknown): string | undefined {
  switch (kind) {
    case 'object':
    case 'named':
    case 'artifact':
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
      return Number.isFinite(value) && (value as number) >= 0 &&
          (value as number) <= MAX_TIMER_MS
        ? undefined
        : `must be a non-negative number of milliseconds, ${TIMER_BOUND}`;
    case 'deadline':
      return Number.isInteger(value) && (value as number) > 0 &&
          (value as number) <= MAX_TIMER_MS
        ? undefined
        : `must be a positive integer of milliseconds, ${TIMER_BOUND} — leave it out for no limit`;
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
    case 'urls':
      return typeof value === 'string' ||
          (Array.isArray(value) &&
            value.every((url) => typeof url === 'string'))
        ? undefined
        : 'must be a ws:// or wss:// URL, or a list of them';
    case 'connection':
      return isNode(value) || isRecord(value)
        ? undefined
        : 'must be a connection URL, a postgres() instance, or { primary, replicas }';
    default:
      return undefined;
  }
}

/** What arrived, for a message — except a string where a connection URL
 * can sit, which is described and never repeated: it carries credentials,
 * and `replicas: 'postgres://u:secret@…'` put the password in the message
 * (backlog B72). */
function arrived(value: unknown, url: boolean): string {
  return url && typeof value === 'string' && value !== ''
    ? 'a string'
    : showValue(value);
}

function checkGroup(prefix: string, record: Rec, spec: Group): void {
  for (const key of Object.keys(record)) {
    const member = spec.keys.get(key);
    if (member === undefined) {
      const near = nearestName(key, spec.keys.keys());
      throw new CosmoError({
        reason: 'invalid-option',
        message: `cosmo: createClient: unknown option '${prefix}${key}'${
          near === undefined ? '' : ` (did you mean '${prefix}${near}'?)`
        }`,
      });
    }
    const value = record[key];
    if (value === undefined) continue;
    const miss = kindMiss(member.kind, value);
    const connection = member.kind === 'node' || member.kind === 'nodes' ||
      member.kind === 'connection';
    if (miss !== undefined) {
      // An array of nodes names the element that is not one: `replicas:
      // [process.env.A!]` with the variable unset is an `undefined` there,
      // and "got an array" said nothing (B131).
      const nodes = member.kind === 'nodes' && Array.isArray(value)
        ? value as unknown[]
        : [];
      const index = nodes.findIndex((node) => !isNode(node));
      throw new CosmoError({
        reason: 'invalid-option',
        message: index === -1
          ? `cosmo: createClient: \`${prefix}${key}\` ${miss}, got ${
            arrived(value, connection)
          }`
          : `cosmo: createClient: \`${prefix}${key}[${index}]\` ${NODE}, got ${
            arrived(nodes[index], true)
          }`,
      });
    }
    if (connection) {
      const url = urlMiss(member.kind, value, `${prefix}${key}`);
      if (url !== undefined) {
        throw new CosmoError({
          reason: 'invalid-option',
          message: `cosmo: createClient: ${url}`,
        });
      }
    }
    // The connection's two other forms are not key sets; every group that
    // has one is entered as the record it is.
    if (member.group !== undefined && isRecord(value)) {
      checkGroup(`${prefix}${key}.`, value as Rec, member.group);
    }
  }
  for (const [key, why] of spec.required) {
    if (record[key] === undefined) {
      throw new CosmoError({
        reason: 'invalid-option',
        message: `cosmo: createClient: \`${prefix}${key}\` is required${why}`,
      });
    }
  }
}

/** Every member of the option schema, depth first, as its dotted path and
 * kind, with whether it carries a group — what the sweep test walks to put
 * an unknown key at every depth (B413). */
export function optionMembers(): {
  path: string;
  kind: string;
  grouped: boolean;
}[] {
  const out: { path: string; kind: string; grouped: boolean }[] = [];
  const walk = (prefix: string, spec: Group): void => {
    for (const [key, member] of spec.keys) {
      out.push({
        path: `${prefix}${key}`,
        kind: member.kind,
        grouped: member.group !== undefined,
      });
      if (member.group !== undefined) {
        walk(`${prefix}${key}.`, member.group);
      }
    }
  };
  walk('', OPTIONS);
  return out;
}

/** The one intake step, run at the top of `createClient`. */
export function validateClientOptions(options: unknown): void {
  if (!isRecord(options)) {
    // `createClient(process.env.DATABASE_URL)` is the likely string here.
    throw new CosmoError({
      reason: 'invalid-option',
      message: `cosmo: createClient: the options must be an object, got ${
        arrived(options, true)
      }`,
    });
  }
  checkGroup('', options as Rec, OPTIONS);
}
