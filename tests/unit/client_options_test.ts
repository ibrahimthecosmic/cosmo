// `createClient` intake (src/client/options.ts, src/client/schema.ts): the
// options object and the artifact are read once, at the edge, before a pool
// is opened or a timer is armed. Backlog B70.
//
// Everything here is a refusal at construction, or a construction that has
// to go through: the driver instances are lazy (postgres.js opens no socket
// until a query is awaited) and nothing here awaits one.
import postgres from 'postgres';
import { test } from '../runtime.ts';
import { assert, assertEq, assertThrowsMessage, METADATA } from './util.ts';
import { createClient } from '../../src/client/mod.ts';
import { optionMembers } from '../../src/client/options.ts';
import type { CosmoMetadata } from '../../src/types/metadata.ts';

const URL = 'postgres://unit:unit@127.0.0.1:1/unit';

/** The untyped view: every case here is input the type layer already
 * rejects, so the suite reaches the runtime the way a JS consumer, a
 * `cosmo.json`-driven seed module or a hand-edited artifact does. */
const build = (options: unknown): unknown => createClient(options as never);

/** One row: what a caller passes, and the fragment the refusal must
 * carry. */
type Row = [label: string, options: unknown, expected: string];

function table(name: string, rows: Row[]): void {
  for (const [label, options, expected] of rows) {
    assertThrowsMessage(() => build(options), expected, `${name}: ${label}`);
  }
}

/** The artifact as a doctoring harness sees it — every path reachable, no
 * member required (the point of each case is a member that is not there). */
// deno-lint-ignore no-explicit-any
type Loose = any;

function doctored(mutate: (artifact: Loose) => void): CosmoMetadata {
  const copy = structuredClone(METADATA);
  mutate(copy);
  return copy as unknown as CosmoMetadata;
}

function artifacts(name: string, rows: [string, (a: Loose) => void, string][]) {
  for (const [label, mutate, expected] of rows) {
    assertThrowsMessage(
      () => build({ connection: URL, metadata: doctored(mutate) }),
      expected,
      `${name}: ${label}`,
    );
  }
}

// ---------------------- the options object ----------------------

test('client options: the options themselves must be an object', () => {
  table('options container', [
    [
      'createClient() — the property read that used to greet a JS caller',
      undefined,
      'cosmo: createClient: the options must be an object, got undefined',
    ],
    [
      'createClient(null)',
      null,
      'cosmo: createClient: the options must be an object, got null',
    ],
    [
      "createClient('postgres://…') — the URL alone, described and not repeated: it carries the password",
      URL,
      'cosmo: createClient: the options must be an object, got a string',
    ],
  ]);
});

test('client options: the two required members are stated, not crashed on', () => {
  table('required', [
    [
      'no connection',
      { metadata: METADATA },
      'cosmo: createClient: `connection` is required — a connection URL, a postgres() instance, or { primary, replicas }',
    ],
    [
      'no metadata — this died reading `publication` off undefined',
      { connection: URL },
      'cosmo: createClient: `metadata` is required — the artifact `cosmo generate` emitted (docs/schema-workflow/cosmo-generate.md)',
    ],
    [
      'metadata: undefined is the same as absent',
      { connection: URL, metadata: undefined },
      'cosmo: createClient: `metadata` is required',
    ],
  ]);
});

test('client options: an unknown option is named, with the nearest one', () => {
  table('unknown option', [
    [
      'metadat',
      { connection: URL, metadat: METADATA },
      "cosmo: createClient: unknown option 'metadat' (did you mean 'metadata'?)",
    ],
    [
      'subscription — nothing is that close',
      { connection: URL, metadata: METADATA, subscription: {} },
      "cosmo: createClient: unknown option 'subscription'",
    ],
    [
      'a prototype name is a name like any other',
      { connection: URL, metadata: METADATA, constructor: 1 },
      "cosmo: createClient: unknown option 'constructor'",
    ],
    [
      'throtle, one level in — the knob that reads as configured and is not',
      { connection: URL, metadata: METADATA, subscribe: { throtle: 50 } },
      "cosmo: createClient: unknown option 'subscribe.throtle' (did you mean 'subscribe.throttle'?)",
    ],
    [
      'maxEntires, two levels in',
      {
        connection: URL,
        metadata: METADATA,
        cache: { reads: { ttl: 1, models: [], maxEntires: 5 } },
      },
      "cosmo: createClient: unknown option 'cache.reads.maxEntires' (did you mean 'cache.reads.maxEntries'?)",
    ],
    [
      'cooldwn on the connection',
      {
        connection: { primary: URL, replicas: [], cooldwn: 1 },
        metadata: METADATA,
      },
      "cosmo: createClient: unknown option 'connection.cooldwn' (did you mean 'connection.cooldown'?)",
    ],
  ]);
});

test('client options: `connection` is one of its three forms', () => {
  table('connection', [
    [
      'connection: 5 — this died reading `options` off a number',
      { connection: 5, metadata: METADATA },
      'cosmo: createClient: `connection` must be a connection URL, a postgres() instance, or { primary, replicas }, got 5',
    ],
    [
      "connection: '' — an empty URL is not a URL",
      { connection: '', metadata: METADATA },
      'cosmo: createClient: `connection` must be a connection URL, a postgres() instance, or { primary, replicas }, got ""',
    ],
    [
      'a function that is not a driver instance',
      { connection: () => 1, metadata: METADATA },
      'cosmo: createClient: `connection` must be a connection URL, a postgres() instance, or { primary, replicas }, got a function',
    ],
    [
      '{ primary } with no replicas — this died in `replicas.map`',
      { connection: { primary: URL }, metadata: METADATA },
      'cosmo: createClient: `connection.replicas` is required — the { primary, replicas } form routes reads to standbys; a single node is the URL on its own (docs/read-replicas.md)',
    ],
    [
      '{ replicas } with no primary',
      { connection: { replicas: [URL] }, metadata: METADATA },
      'cosmo: createClient: `connection.primary` is required — the { primary, replicas } form names the writable node',
    ],
    [
      'primary: 5',
      { connection: { primary: 5, replicas: [] }, metadata: METADATA },
      'cosmo: createClient: `connection.primary` must be a connection URL or a postgres() instance, got 5',
    ],
    [
      "replicas: 'url' — one node, unbracketed; the URL is described, never repeated, because it carries the password",
      { connection: { primary: URL, replicas: URL }, metadata: METADATA },
      'cosmo: createClient: `connection.replicas` must be an array of connection URLs or postgres() instances, got a string',
    ],
    [
      'replicas: [5]',
      { connection: { primary: URL, replicas: [5] }, metadata: METADATA },
      'cosmo: createClient: `connection.replicas[0]` must be a connection URL or a postgres() instance, got 5',
    ],
    [
      "replicas: [URL, process.env.B!] with B unset — the element is named, not 'an array' (B131)",
      {
        connection: { primary: URL, replicas: [URL, undefined] },
        metadata: METADATA,
      },
      'cosmo: createClient: `connection.replicas[1]` must be a connection URL or a postgres() instance, got undefined',
    ],
    [
      'cooldown: -1 would park a failed node into the past',
      {
        connection: { primary: URL, replicas: [], cooldown: -1 },
        metadata: METADATA,
      },
      'cosmo: createClient: `connection.cooldown` must be a non-negative number of milliseconds, at most 2147483647 (about 24.8 days, the longest a timer runs), got -1',
    ],
    [
      'lsnInterval: 0 is a poll loop with no wait in it',
      {
        connection: { primary: URL, replicas: [], lsnInterval: 0 },
        metadata: METADATA,
      },
      'cosmo: createClient: `connection.lsnInterval` must be a positive integer, got 0',
    ],
  ]);
});

test('client options: every member carries the container its key means', () => {
  table('containers', [
    [
      'metadata: 5',
      { connection: URL, metadata: 5 },
      'cosmo: createClient: `metadata` must be an object, got 5',
    ],
    [
      "custom: 'x' — indexed per character by the config lookup",
      { connection: URL, metadata: METADATA, custom: 'x' },
      'cosmo: createClient: `custom` must be an object, got "x"',
    ],
    [
      'scalars: 5',
      { connection: URL, metadata: METADATA, scalars: 5 },
      'cosmo: createClient: `scalars` must be an object, got 5',
    ],
    [
      "defaultLang: '' — the fallback chain's second step, empty",
      { connection: URL, metadata: METADATA, defaultLang: '' },
      'cosmo: createClient: `defaultLang` must be a non-empty string, got ""',
    ],
    [
      "onQuery: 'x' — called once per statement, and not callable",
      { connection: URL, metadata: METADATA, onQuery: 'x' },
      'cosmo: createClient: `onQuery` must be a function, got "x"',
    ],
    [
      'cache: true — the spelling that reads like "cache on" and was ignored',
      { connection: URL, metadata: METADATA, cache: true },
      'cosmo: createClient: `cache` must be an object, got true',
    ],
    [
      // The check is opt-in and nothing else turns it on, so a value that is
      // not a boolean is a check the caller believes is running (B78).
      "verifySchema: 'true'",
      { connection: URL, metadata: METADATA, verifySchema: 'true' },
      'cosmo: createClient: `verifySchema` must be true or false, got "true"',
    ],
    [
      "cache.shadow: 'yes'",
      { connection: URL, metadata: METADATA, cache: { shadow: 'yes' } },
      'cosmo: createClient: `cache.shadow` must be true or false, got "yes"',
    ],
    [
      'cache.reads: true',
      { connection: URL, metadata: METADATA, cache: { reads: true } },
      'cosmo: createClient: `cache.reads` must be an object, got true',
    ],
    [
      'cache.reads with no ttl',
      {
        connection: URL,
        metadata: METADATA,
        cache: { reads: { models: ['user'] } },
      },
      'cosmo: createClient: `cache.reads.ttl` is required — an entry no mark ever reaches must still expire (docs/read-cache.md)',
    ],
    [
      'cache.reads with no models',
      { connection: URL, metadata: METADATA, cache: { reads: { ttl: 1 } } },
      'cosmo: createClient: `cache.reads.models` is required — a model absent from it never caches',
    ],
    [
      'subscribe: 5',
      { connection: URL, metadata: METADATA, subscribe: 5 },
      'cosmo: createClient: `subscribe` must be an object, got 5',
    ],
    [
      'subscribe.publication: 5',
      { connection: URL, metadata: METADATA, subscribe: { publication: 5 } },
      'cosmo: createClient: `subscribe.publication` must be a string, got 5',
    ],
    [
      'subscribe.slot: 5 — a number passed the slot-name regex as "5"',
      { connection: URL, metadata: METADATA, subscribe: { slot: 5 } },
      'cosmo: createClient: `subscribe.slot` must be a string, got 5',
    ],
    [
      'subscribe.relay: 5',
      { connection: URL, metadata: METADATA, subscribe: { relay: 5 } },
      'cosmo: createClient: `subscribe.relay` must be an object, got 5',
    ],
    [
      'subscribe.emitUnchanged: 1',
      { connection: URL, metadata: METADATA, subscribe: { emitUnchanged: 1 } },
      'cosmo: createClient: `subscribe.emitUnchanged` must be true or false, got 1',
    ],
    [
      "subscribe.selfWrite: 'no' read as true, which is the opposite",
      { connection: URL, metadata: METADATA, subscribe: { selfWrite: 'no' } },
      'cosmo: createClient: `subscribe.selfWrite` must be true or false, got "no"',
    ],
  ]);
});

test('client options: subscribe.relay is a closed key set (B413)', () => {
  const relay = (value: unknown) => ({
    connection: URL,
    metadata: METADATA,
    subscribe: { relay: value },
  });
  table('relay', [
    [
      '{ url, tokn } — connected with no token, answered 401 forever',
      relay({ url: 'ws://relay:7433', tokn: 's' }),
      "cosmo: createClient: unknown option 'subscribe.relay.tokn' (did you mean 'subscribe.relay.token'?)",
    ],
    [
      'token: 5',
      relay({ url: 'ws://relay:7433', token: 5 }),
      'cosmo: createClient: `subscribe.relay.token` must be a string, got 5',
    ],
    [
      "matching: 'false' — truthy, so matching was asked for",
      relay({ url: 'ws://relay:7433', matching: 'false' }),
      'cosmo: createClient: `subscribe.relay.matching` must be true or false, got "false"',
    ],
    [
      'url: null — a raw TypeError reading .length',
      relay({ url: null }),
      'cosmo: createClient: `subscribe.relay.url` must be a ws:// or wss:// URL, or a list of them, got null',
    ],
    [
      'url: [5]',
      relay({ url: [5] }),
      'cosmo: createClient: `subscribe.relay.url` must be a ws:// or wss:// URL, or a list of them',
    ],
    [
      'no url',
      relay({ token: 's' }),
      "cosmo: createClient: `subscribe.relay.url` is required — the relay's ws:// or wss:// URL",
    ],
  ]);
});

test('client options: custom and scalars name what the artifact has (B413)', () => {
  const meta = doctored((artifact) => {
    const columns = artifact.models.user.columns;
    columns.score = {
      column: 'score',
      pgType: 'integer',
      decode: 'number',
      nullable: true,
      auto: false,
      generated: false,
      custom: 'app',
    };
    columns.slug = {
      column: 'slug',
      pgType: 'text',
      decode: 'string',
      nullable: true,
      auto: false,
      generated: false,
      custom: 'sql',
    };
  });
  const resolve = () => [];
  const sqlOf = () => 'x';
  const good = {
    user: {
      resolvers: { score: { resolve } },
      expressions: { slug: { sql: sqlOf } },
    },
  };
  const client = (custom: unknown, scalars?: unknown) => ({
    connection: URL,
    metadata: meta,
    custom,
    ...(scalars === undefined ? {} : { scalars }),
  });
  table('custom', [
    [
      'a model key that is no model',
      client({ ...good, usr: {} }),
      "cosmo: custom['usr'] is not a model in the metadata (did you mean 'user'?) — keys are model keys",
    ],
    [
      'a model key far from any model',
      client({ ...good, zzzzzzzz: {} }),
      "cosmo: custom['zzzzzzzz'] is not a model in the metadata — keys are model keys",
    ],
    [
      'an entry that is not an object',
      client({ ...good, post: 5 }),
      "cosmo: custom['post'] is an object of { resolvers, expressions }",
    ],
    [
      'a key beside resolvers / expressions',
      client({ user: { ...good.user, resolver: {} } }),
      "cosmo: custom['user'] has an unknown key 'resolver' (did you mean 'resolvers'?)",
    ],
    [
      'resolvers that is not an object',
      client({ user: { ...good.user, resolvers: [] } }),
      "cosmo: custom['user'].resolvers is an object keyed by Custom column",
    ],
    [
      'a resolver for a column that is not Custom',
      client({
        user: {
          ...good.user,
          resolvers: { score: { resolve }, bogus: { resolve } },
        },
      }),
      "cosmo: custom['user'].resolvers['bogus'] is not a Custom column of user",
    ],
    [
      'a resolver for a typo of the Custom column',
      client({
        user: { ...good.user, resolvers: { scor: { resolve } } },
      }),
      "cosmo: custom['user'].resolvers['scor'] is not a Custom column of user (did you mean 'score'?)",
    ],
    [
      'an expression on a model with no CustomSql column',
      client({ ...good, post: { expressions: { title: { sql: sqlOf } } } }),
      "cosmo: custom['post'].expressions['title'] is not a CustomSql column of post (post has none)",
    ],
    [
      'a resolver that is not an object',
      client({ user: { ...good.user, resolvers: { score: resolve } } }),
      "cosmo: custom['user'].resolvers['score'] must be an object",
    ],
    [
      'a stray key in a resolver',
      client({
        user: { ...good.user, resolvers: { score: { resolve, dep: {} } } },
      }),
      "cosmo: custom['user'].resolvers['score'] has an unknown key 'dep' (did you mean 'deps'?) — it takes `deps`, `resolve`",
    ],
    [
      'a stray key far from any the entry takes',
      client({
        user: { ...good.user, resolvers: { score: { resolve, zzzzzz: 1 } } },
      }),
      "cosmo: custom['user'].resolvers['score'] has an unknown key 'zzzzzz' — it takes `deps`, `resolve`",
    ],
    [
      'a stray key in an expression',
      client({
        user: { ...good.user, expressions: { slug: { sql: sqlOf, read: [] } } },
      }),
      "cosmo: custom['user'].expressions['slug'] has an unknown key 'read' (did you mean 'reads'?)",
    ],
    [
      'a scalars entry with a stray key',
      client(good, {
        ltree: { parse: String, serialize: String, parser: String },
      }),
      "cosmo: scalars['ltree'] has an unknown key 'parser' (did you mean 'parse'?)",
    ],
    [
      'a scalars entry missing serialize',
      client(good, { ltree: { parse: String } }),
      "cosmo: scalars['ltree'] needs parse and serialize functions",
    ],
  ]);
  // The complete configuration passes, an empty entry for a model with no
  // custom column among it.
  build(client({ ...good, post: {} }));
});

test('client options: no object-valued member ships without its key set (B413)', () => {
  const members = optionMembers();
  // An `'object'` member is a nested key set: it must carry its group, or
  // an unknown key inside it is taken. The artifact and the name-keyed
  // members are closed by buildSchema (the test above, and the artifact
  // tests below).
  for (const { path, kind, grouped } of members) {
    assert(
      kind !== 'object' || grouped,
      `\`${path}\` is an object with no group — close its key set`,
    );
  }
  // An unknown key at every depth is refused, by its full path.
  const groups = members.filter((member) => member.grouped);
  assert(groups.length >= 5, 'the walk reached the nested groups');
  for (
    const { path } of ['', ...groups.map((g) => g.path)].map((p) => ({
      path: p,
    }))
  ) {
    const options: Record<string, unknown> = {
      connection: URL,
      metadata: METADATA,
    };
    let at = options;
    for (const key of path === '' ? [] : path.split('.')) {
      const next: Record<string, unknown> = {};
      at[key] = next;
      at = next;
    }
    at.zzBogus = 1;
    const where = path === '' ? 'zzBogus' : `${path}.zzBogus`;
    assertThrowsMessage(
      () => build(options),
      `cosmo: createClient: unknown option '${where}'`,
      `an unknown key at ${path || 'the top level'}`,
    );
  }
});

test('client options: a number that arms a timer or a cap is in range', () => {
  table('numbers', [
    [
      'throttle: -1 — the live path then ran on a negative timer',
      { connection: URL, metadata: METADATA, subscribe: { throttle: -1 } },
      'cosmo: createClient: `subscribe.throttle` must be a non-negative number of milliseconds, at most 2147483647 (about 24.8 days, the longest a timer runs), got -1',
    ],
    [
      "throttle: 'x'",
      { connection: URL, metadata: METADATA, subscribe: { throttle: 'x' } },
      'cosmo: createClient: `subscribe.throttle` must be a non-negative number of milliseconds, at most 2147483647 (about 24.8 days, the longest a timer runs), got "x"',
    ],
    [
      'throttle: Infinity is a window that never ends',
      {
        connection: URL,
        metadata: METADATA,
        subscribe: { throttle: Infinity },
      },
      'cosmo: createClient: `subscribe.throttle` must be a non-negative number of milliseconds, at most 2147483647 (about 24.8 days, the longest a timer runs), got Infinity',
    ],
    [
      'queryTimeout: 0 — every statement would time out at once (B196)',
      { connection: URL, metadata: METADATA, queryTimeout: 0 },
      'cosmo: createClient: `queryTimeout` must be a positive integer of milliseconds, at most 2147483647 (about 24.8 days, the longest a timer runs) — leave it out for no limit, got 0',
    ],
    [
      'queryTimeout: MAX_SAFE_INTEGER, "no limit", failed every query at once (B385)',
      {
        connection: URL,
        metadata: METADATA,
        queryTimeout: Number.MAX_SAFE_INTEGER,
      },
      'cosmo: createClient: `queryTimeout` must be a positive integer of milliseconds, at most 2147483647 (about 24.8 days, the longest a timer runs) — leave it out for no limit, got 9007199254740991',
    ],
    [
      'throttle: 30 days, past what a timer keeps (B385)',
      {
        connection: URL,
        metadata: METADATA,
        subscribe: { throttle: 2_592_000_000 },
      },
      'cosmo: createClient: `subscribe.throttle` must be a non-negative number of milliseconds, at most 2147483647 (about 24.8 days, the longest a timer runs), got 2592000000',
    ],
    [
      'concurrency: 0 — no refresh would ever be admitted',
      { connection: URL, metadata: METADATA, subscribe: { concurrency: 0 } },
      'cosmo: createClient: `subscribe.concurrency` must be a positive integer, got 0',
    ],
    [
      'concurrency: 2.5',
      { connection: URL, metadata: METADATA, subscribe: { concurrency: 2.5 } },
      'cosmo: createClient: `subscribe.concurrency` must be a positive integer, got 2.5',
    ],
    [
      'membershipCap: -1',
      { connection: URL, metadata: METADATA, subscribe: { membershipCap: -1 } },
      'cosmo: createClient: `subscribe.membershipCap` must be a non-negative integer, got -1',
    ],
    [
      'keyedRefreshCap: 1.5',
      {
        connection: URL,
        metadata: METADATA,
        subscribe: { keyedRefreshCap: 1.5 },
      },
      'cosmo: createClient: `subscribe.keyedRefreshCap` must be a non-negative integer, got 1.5',
    ],
    [
      "selfWriteCap: '256'",
      {
        connection: URL,
        metadata: METADATA,
        subscribe: { selfWriteCap: '256' },
      },
      'cosmo: createClient: `subscribe.selfWriteCap` must be a non-negative integer, got "256"',
    ],
  ]);
});

test('client options: what a good configuration carries passes through', () => {
  const sql = postgres(URL);
  assert(build({ connection: URL, metadata: METADATA }) !== undefined, 'a URL');
  assert(
    build({ connection: sql, metadata: METADATA }) !== undefined,
    'a postgres() instance',
  );
  assert(
    build({
      connection: { primary: sql, replicas: [URL], cooldown: 0, lsnTimeout: 0 },
      metadata: METADATA,
    }) !== undefined,
    'the replica form, with its knobs at their floor',
  );
  assert(
    build({
      connection: URL,
      metadata: METADATA,
      defaultLang: 'en',
      onQuery: () => {},
      custom: {},
      scalars: {},
      cache: { statements: 8, shadow: false },
      subscribe: {
        publication: 'cosmo',
        throttle: 0,
        concurrency: 1,
        emitUnchanged: true,
        membership: false,
        membershipCap: 0,
        keyedRefreshCap: 0,
        selfWrite: false,
        selfWriteCap: 0,
      },
    }) !== undefined,
    'every knob at a legal value, including the zeros that turn a path off',
  );
  assert(
    build({
      connection: URL,
      metadata: METADATA,
      subscribe: { throttle: undefined, slot: undefined },
    }) !== undefined,
    'an undefined member is the same as an absent one',
  );
});

// ---------------------- the artifact ----------------------

test('artifact: the envelope carries both of its records', () => {
  artifacts('envelope', [
    [
      'no models — this died in Object.entries(undefined)',
      (a) => delete a.models,
      'cosmo: invalid metadata — the artifact has no models',
    ],
    [
      'no enums',
      (a) => delete a.enums,
      'cosmo: invalid metadata — the artifact has no enums',
    ],
    [
      'models: an array',
      (a) => a.models = [],
      'cosmo: invalid metadata — the artifact.models must be an object',
    ],
  ]);
});

test('artifact: a model states every member the client reads', () => {
  artifacts('model members', [
    [
      'no columns',
      (a) => delete a.models.user.columns,
      'cosmo: invalid metadata — user has no columns',
    ],
    [
      'no relations',
      (a) => delete a.models.user.relations,
      'cosmo: invalid metadata — user has no relations',
    ],
    [
      'no replicaIdentity — the matcher reads it per change',
      (a) => delete a.models.user.replicaIdentity,
      'cosmo: invalid metadata — user has no replicaIdentity',
    ],
    [
      "table: ''",
      (a) => a.models.user.table = '',
      'cosmo: invalid metadata — user.table must be a non-empty string',
    ],
    [
      'kind: a spelling nothing produces',
      (a) => a.models.user.kind = 'tabel',
      'cosmo: invalid metadata — user.kind must be one of table, view, materializedView, partitionedTable',
    ],
    [
      "replicaIdentity: 'index:' names no index",
      (a) => a.models.user.replicaIdentity = 'index:',
      "cosmo: invalid metadata — user.replicaIdentity must be 'default', 'full', 'nothing' or 'index:<name>'",
    ],
  ]);
});

test('artifact: a member that names a column names one the model declares', () => {
  artifacts('column references', [
    [
      'primaryKey names a column that is not there — cursor pagination and ' +
      'every unique selector then pointed at nothing',
      (a) => a.models.user.primaryKey = ['nope'],
      'cosmo: invalid metadata — user.primaryKey names "nope", which the model does not declare',
    ],
    [
      "primaryKey: 'id' — the single-column spelling that is not a list",
      (a) => a.models.user.primaryKey = 'id',
      'cosmo: invalid metadata — user.primaryKey must be an array of column names',
    ],
    [
      'uniques: a bare property name where the group belongs',
      (a) => a.models.user.uniques = { email: 'email' },
      'cosmo: invalid metadata — user.uniques must be an object of column-name arrays',
    ],
    [
      'uniques: a group naming a column that is not there',
      (a) => a.models.user.uniques = { g: ['nope'] },
      'cosmo: invalid metadata — user.uniques names "nope", which the model does not declare',
    ],
    [
      'uniques: an array of groups instead of a record of them',
      (a) => a.models.user.uniques = [['id']],
      'cosmo: invalid metadata — user.uniques must be an object of column-name arrays',
    ],
    [
      'deletedAt names a column that is not there — every read would filter ' +
      'on it',
      (a) => a.models.user.deletedAt = 'nope',
      'cosmo: invalid metadata — user.deletedAt must name a column the model declares',
    ],
    [
      'partitionKey names a column that is not there',
      (a) => a.models.user.partitionKey = ['nope'],
      'cosmo: invalid metadata — user.partitionKey names "nope", which the model does not declare',
    ],
  ]);
});

test('artifact: a column states its decode, and it is one this library has', () => {
  artifacts('columns', [
    [
      'no decode — this died in `decode.startsWith`',
      (a) => delete a.models.user.columns.id.decode,
      'cosmo: invalid metadata — user.id has no decode',
    ],
    [
      'decode: a misspelling decoded every value as text, silently',
      (a) => a.models.user.columns.id.decode = 'numbr',
      'cosmo: invalid metadata — user.id.decode is not a decode family this library knows',
    ],
    [
      'decode: 5',
      (a) => a.models.user.columns.id.decode = 5,
      'cosmo: invalid metadata — user.id.decode is not a decode family',
    ],
    [
      'decode: a range flavor that is not one',
      (a) => a.models.user.columns.id.decode = 'range:nope',
      'cosmo: invalid metadata — user.id.decode is not a decode family',
    ],
    [
      'decode: range:toString — a plain object answers for it (B50)',
      (a) => a.models.user.columns.id.decode = 'range:toString',
      'cosmo: invalid metadata — user.id.decode is not a decode family',
    ],
    [
      'decode: a scalarList of nothing known',
      (a) => a.models.user.columns.id.decode = 'scalarList:nope',
      'cosmo: invalid metadata — user.id.decode is not a decode family',
    ],
    [
      'column: 5',
      (a) => a.models.user.columns.id.column = 5,
      'cosmo: invalid metadata — user.id.column must be a string',
    ],
    [
      "nullable: 'no' — a string that reads as true",
      (a) => a.models.user.columns.id.nullable = 'no',
      'cosmo: invalid metadata — user.id.nullable must be true or false',
    ],
    [
      'no auto — every create would require the serial key',
      (a) => delete a.models.user.columns.id.auto,
      'cosmo: invalid metadata — user.id has no auto',
    ],
  ]);
});

test('artifact: a relation carries its kind, its join, and both halves of a through', () => {
  artifacts('relations', [
    [
      'onDelete: a spelling nothing produces (B320)',
      (a) => a.models.user.relations.posts.onDelete = 'restrict',
      'cosmo: invalid metadata — user.posts.onDelete must be one of cascade, setNull, setDefault',
    ],
    [
      'kind: a spelling nothing produces',
      (a) => a.models.user.relations.posts.kind = 'hasLots',
      'cosmo: invalid metadata — user.posts.kind must be one of hasOne, hasMany, belongsTo, hasOneThrough, hasManyThrough',
    ],
    [
      'pairs: []',
      (a) => a.models.user.relations.posts.pairs = [],
      'cosmo: invalid metadata — user.posts.pairs must be a non-empty array of [property, property] pairs',
    ],
    [
      'pairs: one half of a pair',
      (a) => a.models.user.relations.posts.pairs = [['id']],
      'cosmo: invalid metadata — user.posts.pairs must be a non-empty array of [property, property] pairs',
    ],
    [
      'a through relation with no through model',
      (a) => delete a.models.post.relations.tags.through,
      'cosmo: invalid metadata — post.tags has no through',
    ],
    [
      'a through relation with no far join',
      (a) => delete a.models.post.relations.tags.targetPairs,
      'cosmo: invalid metadata — post.tags has no targetPairs',
    ],
  ]);
});

test('artifact: one table belongs to one model', () => {
  artifacts('table claims', [
    [
      'two models on one table — the error-to-model lookup answered for ' +
      'whichever was registered last',
      (a) => a.models.post.table = 'users',
      'cosmo: invalid metadata — post and user are both public.users — a table belongs to one model',
    ],
    [
      "a model's own table claimed by another's i18n shadow",
      (a) => a.models.article.i18n.table = 'users',
      'cosmo: invalid metadata — article and user are both public.users',
    ],
  ]);
});

test('artifact: the i18n shadow states the two columns that join it', () => {
  artifacts('i18n', [
    [
      'no langColumn',
      (a) => delete a.models.article.i18n.langColumn,
      'cosmo: invalid metadata — article.i18n has no langColumn',
    ],
    [
      'parentColumn: 5',
      (a) => a.models.article.i18n.parentColumn = 5,
      'cosmo: invalid metadata — article.i18n.parentColumn must be a non-empty string',
    ],
  ]);
});

test('artifact: the fixture itself, and the shapes a real artifact carries', () => {
  // The pass has to accept what `generate` emits: an `index:` replica
  // identity, a compound key, a polymorphic discriminator, a through
  // relation, an i18n shadow and a Custom column (no DB column, no type).
  assert(
    build({
      connection: URL,
      metadata: doctored((a) => {
        a.models.user.replicaIdentity = 'index:users_pkey';
        a.models.user.columns.nameLength = {
          column: '',
          pgType: '',
          decode: 'number',
          nullable: false,
          auto: false,
          generated: false,
          custom: 'app',
        };
      }),
      custom: { user: { resolvers: { nameLength: { resolve: () => [] } } } },
    }) !== undefined,
    'the fixture builds',
  );
});

// ---------------------- names the driver interpolates (B72) ----------------------

const PUBLICATION_RULE =
  'is not a name the replication stream can read: use lowercase letters, digits and underscores, 1–63 characters';

test('client options: a publication is a name the replication stream can read', () => {
  const withPublication = (publication: unknown) => ({
    connection: URL,
    metadata: METADATA,
    subscribe: { publication },
  });
  table('subscribe.publication', [
    [
      'MyPub — created quoted, looked for as mypub; the fork reconnected forever',
      withPublication('MyPub'),
      `cosmo: createClient: subscribe.publication "MyPub" ${PUBLICATION_RULE}`,
    ],
    [
      'a,b — read as the list of a and b',
      withPublication('a,b'),
      `cosmo: createClient: subscribe.publication "a,b" ${PUBLICATION_RULE}`,
    ],
    [
      "it's — the quote ended START_REPLICATION's option string",
      withPublication("it's"),
      `subscribe.publication "it's" ${PUBLICATION_RULE}`,
    ],
    [
      '64 characters — CREATE truncates past 63, and no lookup finds it',
      withPublication('p'.repeat(64)),
      PUBLICATION_RULE,
    ],
    [
      'empty',
      withPublication(''),
      `subscribe.publication "" ${PUBLICATION_RULE}`,
    ],
  ]);
  // The artifact's name is checked too, whether or not an option overrides
  // it: it is hand-editable like any member.
  artifacts('artifact publication', [
    [
      'a hand-edited name',
      (a) => {
        a.publication = 'MyPub';
      },
      `cosmo: invalid metadata — publication "MyPub" ${PUBLICATION_RULE} (set cosmo.json#publication and re-run \`cosmo generate\`)`,
    ],
    [
      'not a string',
      (a) => {
        a.publication = 5;
      },
      `cosmo: invalid metadata — publication 5 ${PUBLICATION_RULE}`,
    ],
  ]);
  assertThrowsMessage(
    () =>
      build({
        connection: URL,
        metadata: doctored((a) => {
          a.publication = 'Bad';
        }),
        subscribe: { publication: 'good' },
      }),
    'cosmo: invalid metadata — publication "Bad"',
    'an override does not launder the artifact',
  );
  // The names both readings agree on build, from either source.
  for (const name of ['cosmo', 'app_pub', '123', '_x', 'p'.repeat(63)]) {
    build(withPublication(name));
    build({
      connection: URL,
      metadata: doctored((a) => {
        a.publication = name;
      }),
    });
  }
});

test('client options: a connection URL is a Postgres URL, described and never repeated', () => {
  table('connection URL', [
    [
      'mysql:// — dialled as Postgres, and failed as a DNS lookup',
      { connection: 'mysql://root:secret@db/app', metadata: METADATA },
      'cosmo: createClient: `connection` has the scheme mysql:// — cosmo connects to Postgres, with postgres:// or postgresql://',
    ],
    [
      'no scheme at all — it died in the driver’s `new URL`',
      { connection: 'localhost', metadata: METADATA },
      'cosmo: createClient: `connection` is not a postgres:// or postgresql:// URL',
    ],
    [
      'the primary of the replica form',
      {
        connection: { primary: 'redis://h', replicas: [] },
        metadata: METADATA,
      },
      'cosmo: createClient: `connection.primary` has the scheme redis://',
    ],
    [
      'one replica among several, by its index',
      {
        connection: { primary: URL, replicas: [URL, 'http://h/x'] },
        metadata: METADATA,
      },
      'cosmo: createClient: `connection.replicas[1]` has the scheme http://',
    ],
  ]);
  let message = '';
  try {
    build({ connection: 'mysql://root:secret@db/app', metadata: METADATA });
  } catch (error) {
    message = (error as Error).message;
  }
  assert(
    message.includes('mysql://') && !message.includes('secret'),
    `the password stays out of the message: ${message}`,
  );
  // Past the scheme, the URL is read the way the driver reads it: its
  // multi-host form is no WHATWG URL but passes, and the scheme is
  // case-insensitive.
  for (
    const connection of [
      'postgresql://u@h/d',
      'POSTGRES://u@h/d',
      'postgres://u@h1:5432,h2:5433/d',
      'postgres://u:p%40ss@h/d',
      'postgres://h',
    ]
  ) {
    build({ connection, metadata: METADATA });
  }
  // What the driver's own parse throws on, with the URL in its message
  // (B156): a malformed port, a bad escape in the host or the password.
  for (
    const connection of [
      'postgres://postgres:PWSECRET@127.0.0.1:notaport/x',
      'postgres://postgres:PWSECRET@h%zz/x',
      'postgres://postgres:PW%zzSECRET@h/x',
      'postgres://postgres:PWSECRET@[::1/x',
    ]
  ) {
    let refusal = '';
    try {
      build({ connection, metadata: METADATA });
    } catch (error) {
      refusal = (error as Error).message;
    }
    assertEq(
      refusal,
      'cosmo: createClient: `connection` is not a URL the driver can read — check the host, the port and any %-escapes',
      connection,
    );
  } // The pool size from the URL (B209): a positive integer passes and
  // reaches the driver as a number; anything else is refused, named.
  const sized = build({
    connection: 'postgres://u@h/d?max=20&sslmode=disable',
    metadata: METADATA,
  });
  assertEq(
    (sized as { $metrics(): { pool: { max: unknown } } }).$metrics().pool.max,
    20,
    'pool max from the URL',
  );
  for (const max of ['0', '-1', '2.5', 'twenty', '']) {
    let refusal = '';
    try {
      build({ connection: `postgres://u@h/d?max=${max}`, metadata: METADATA });
    } catch (error) {
      refusal = (error as Error).message;
    }
    assertEq(
      refusal,
      `cosmo: createClient: \`connection\` has ?max=${max} — the pool size must be a positive integer`,
      max,
    );
  }
});

test('client options: an instance of upstream postgres is refused by name (B163)', () => {
  // Upstream's instance: a function with options, none of the fork's.
  const upstream = Object.assign(() => {}, { options: { host: ['h'] } });
  const message =
    "is a postgres() instance from upstream postgres, not cosmo's driver fork — install it (pnpm add postgres@github:ibrahimthecosmic/postgres#v3.8.18) and build the instance from it, or hand createClient the connection URL";
  assertThrowsMessage(
    () => createClient({ connection: upstream, metadata: METADATA } as never),
    `cosmo: createClient: \`connection\` ${message}`,
    'the connection',
  );
  assertThrowsMessage(
    () =>
      createClient({
        connection: { primary: URL, replicas: [URL, upstream] },
        metadata: METADATA,
      } as never),
    `cosmo: createClient: \`connection.replicas[1]\` ${message}`,
    'a replica',
  );
});

test('client options: an instance of the fork before v3.8.7 is refused (B169, B181)', () => {
  // The fork's options, but no `stats()`.
  const older = Object.assign(() => {}, {
    options: { subscribe_raw: false },
  });
  assertThrowsMessage(
    () => createClient({ connection: older, metadata: METADATA } as never),
    "cosmo: createClient: `connection` is a postgres() instance from a release of cosmo's driver fork before v3.8.7 — install it (pnpm add postgres@github:ibrahimthecosmic/postgres#v3.8.18) and build the instance from it, or hand createClient the connection URL",
    'the connection',
  );
  // The installed fork passes.
  const current = postgres('postgres://unit:unit@127.0.0.1:1/unit');
  createClient({ connection: current, metadata: METADATA });
});

test('client: a model the artifact lacks says what to do (B162)', async () => {
  const client = createClient({
    connection: 'postgres://unit:unit@127.0.0.1:1/unit',
    metadata: METADATA,
  }) as unknown as Record<string, Record<string, () => unknown>>;
  assertThrowsMessage(
    () => client.task.findMany(),
    "cosmo: no model 'task' in the metadata artifact — if its table is in the database, register it in the entry file's `Models` and re-run `cosmo generate`",
    'an unregistered model',
  );
  // What probes ask any object stays undefined: the client is no thenable,
  // and a stand-in is not either.
  assert(client.then === undefined, 'no then');
  assert(client.task.then === undefined, 'a stand-in is no thenable');
  assert(client.$nothing === undefined, '$-names are the client’s own');
  assert(typeof client.user.findMany === 'function', 'a real model');
  assert((await Promise.resolve(client)) === client, 'awaitable as a value');
});
